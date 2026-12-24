import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";
import { assertPermission } from "./lib/academy-access";
import { classesCol } from "./lib/class-teachers";
import { assertNotKiosk } from "./lib/kiosk-auth";
import {
  compareByNotified,
  getAllByIds,
  loadAudienceSources,
  loadNoticeActor,
  loadPinnedNotices,
  noticeDispatchRef,
  noticePinsRef,
  noticeReceiptsCol,
  noticesCol,
  orderByNotified,
  parseNoticeCursor,
  readNotice,
  studentsCol,
  toAudienceStudent,
  type NoticeActor,
  type NoticeRecord,
} from "./lib/notice-access";
import { deleteNoticeCompletely } from "./lib/notice-cleanup";
import { refreshNoticeBellTitles } from "./lib/notice-delivery";
import {
  assertPinRoom,
  assertPublishScope,
  checkExistingPublish,
  commitNotice,
  readLivePinIdsInTx,
  resolvePublishTarget,
} from "./lib/notice-publish";
import {
  canManageNotice,
  canViewNotice,
  chunkIds,
  computeNoticeAudience,
  isChildStatus,
  mapLimit,
  MSG_NOTICE_DELETING,
  MSG_NOTICE_FORBIDDEN,
  MSG_NOTICE_NOT_VIEWABLE,
  MSG_NO_UNREAD,
  MSG_PIN_PERSONAL,
  MSG_STALE_UPDATE,
  nextRealertState,
  NOTICE_COUNT_MAX_IDS,
  NOTICE_PAGE_SIZE,
  parseClientId,
  parseNoticeBody,
  parseNoticeTarget,
  parseNoticeTitle,
  publishContentHash,
  PUBLISH_REQUEST_ID,
  teacherListKeys,
  type AudienceStudent,
} from "./lib/notice-rules";
import { readUidList } from "./lib/parent-recipients";
import { displayGrade, gradeLabel, normalizeStudentStatus } from "./lib/student-profile";

/**
 * 공지(3-E) 직원 콜러블. 관리자급 = 원장·`lessons.notices`, 선생님 = 담당 반·원생.
 * "관리할 수 있음"은 `canManageNotice` 하나로 판단한다.
 */

const NOTICE_ID_FIELD = "noticeId";
const UNREAD_COUNT_CONCURRENCY = 40;
const DISPATCH_LOG_LIMIT = 100;
const DELETED_TITLE = "삭제된 공지";

function requireUid(request: CallableRequest): string {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  return request.auth.uid;
}

function requireAcademyId(raw: unknown): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!id || id.includes("/")) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  return id;
}

/** 없는 글과 볼 수 없는 글은 같은 오류 */
const notViewable = () => new HttpsError("not-found", MSG_NOTICE_NOT_VIEWABLE);

/** 관리할 수 있음 — 없는 글·볼 수 없는 글은 같은 오류, 볼 수는 있으면 권한 안내 */
function assertCanManage(notice: NoticeRecord | null, actor: NoticeActor): asserts notice is NoticeRecord {
  if (!notice) throw notViewable();
  if (canManageNotice(notice, actor)) return;
  throw canViewNotice(notice, actor) ? new HttpsError("permission-denied", MSG_NOTICE_FORBIDDEN) : notViewable();
}

/** 수정·다시 알리기·고정 — 삭제 중이면 거부 */
function assertManageable(notice: NoticeRecord | null, actor: NoticeActor): asserts notice is NoticeRecord {
  assertCanManage(notice, actor);
  if (notice.deleting) throw new HttpsError("failed-precondition", MSG_NOTICE_DELETING, { reason: "notice_deleting" });
}

/** 같은 요청 ID를 다른 종류의 알림에 다시 쓰면 거부(성공으로 답하면 보내지 않은 채 끝남) */
function assertDispatchKind(dispatch: FirebaseFirestore.DocumentSnapshot, kind: "remind" | "renotify"): void {
  if (dispatch.get("kind") !== kind) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
}

/** 화면에 주는 공지 요약 — 대상 원생 ID·작성자 uid는 주지 않는다. 관리할 수 없는 글은 인원도 주지 않음(R6) */
function toStaffItem(notice: NoticeRecord, actor: NoticeActor) {
  const manageable = canManageNotice(notice, actor);
  return {
    id: notice.id,
    title: notice.title,
    targetKind: notice.targetKind,
    classNames: notice.classNames,
    recipientCount: manageable ? notice.recipientStudentIds.length : null,
    includeOnLeave: notice.includeOnLeave,
    pinned: notice.pinned,
    authorName: notice.authorName,
    authorAsAcademy: notice.authorAsAcademy,
    isAuthor: notice.authorUid === actor.uid,
    publishedAtMs: notice.publishedAtMs,
    notifiedAtMs: notice.notifiedAtMs,
    editedAtMs: notice.editedAtMs,
    deleting: notice.deleting,
    manageable,
  };
}

/** 작성 화면의 대상 목록 — 반, 재원·휴원 원생, `active` 보호자의 참조 번호(같은 번호 = 같은 계정) */
export const getNoticeTargets = onCall(async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const academyId = requireAcademyId(request.data?.academyId);
  const db = admin.firestore();
  const actor = await loadNoticeActor(db, academyId, uid);
  if (!actor.manager && actor.scope.classIds.size === 0) {
    throw new HttpsError("permission-denied", MSG_NOTICE_FORBIDDEN);
  }

  const col = studentsCol(db, academyId);
  const [classSnap, studentSnap] = await Promise.all([
    classesCol(db, academyId).get(),
    actor.manager ? col.get() : col.where("teacherUids", "array-contains", uid).get(),
  ]);
  const classes = classSnap.docs
    .filter((d) => d.get("status") !== "ended" && (actor.manager || actor.scope.classIds.has(d.id)))
    .map((d) => ({ id: d.id, name: String(d.get("name") ?? "") }));
  const classIdSet = new Set(classes.map((c) => c.id));

  const students = studentSnap.docs.filter((d) => isChildStatus(normalizeStudentStatus(d.get("status"))));
  const parentUids = [...new Set(students.flatMap((d) => readUidList(d.get("parentUids"))))];
  const parents = await getAllByIds(db, db.collection(`academies/${academyId}/parents`), parentUids);
  const refByUid = new Map<string, number>(
    parents.filter((p) => p.exists && p.get("status") === "active").map((p, i) => [p.id, i]),
  );

  return {
    classes,
    students: students.map((d) => ({
      id: d.id,
      name: String(d.get("name") ?? ""),
      grade: gradeLabel(displayGrade(d.get("grade"), d.get("gradeYear"))),
      status: normalizeStudentStatus(d.get("status")),
      classIds: readUidList(d.get("classIds")).filter((c) => classIdSet.has(c)),
      parentRefs: readUidList(d.get("parentUids")).flatMap((p) => refByUid.get(p) ?? []),
    })),
  };
});

/** 게시 — 확인 순서(R4): 권한 → 형식 → 같은 `noticeId` → 선생님 범위 → 상태(반·대상·고정) */
export const publishNotice = onCall(async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const academyId = requireAcademyId(data.academyId);
  const db = admin.firestore();
  const actor = await loadNoticeActor(db, academyId, uid);

  const noticeId = parseClientId(data[NOTICE_ID_FIELD]);
  const title = parseNoticeTitle(data.title);
  const body = parseNoticeBody(data.body);
  const target = parseNoticeTarget(data.target);
  const pinned = data.pinned === true;
  if (pinned && target.kind === "student") throw new HttpsError("invalid-argument", MSG_PIN_PERSONAL);
  const contentHash = publishContentHash({ title, body, target, pinned });

  const [noticeSnap, dispatchSnap] = await db.getAll(
    noticesCol(db, academyId).doc(noticeId),
    noticeDispatchRef(db, academyId, noticeId, PUBLISH_REQUEST_ID),
  );
  if (checkExistingPublish(noticeSnap!, dispatchSnap!, uid, contentHash) === "done") return { ok: true, noticeId };

  assertPublishScope(actor, target, pinned);
  const resolved = await resolvePublishTarget(db, academyId, target);
  await commitNotice(db, academyId, actor, { noticeId, title, body, target, pinned, contentHash }, resolved);
  return { ok: true, noticeId };
});

/**
 * 제목·본문 수정. `renotify`면 `seq`를 올려 모두 안 읽음으로 되돌리고 다시 보낸다(하루 3번).
 * 알림 없이 고치면 남아 있는 벨의 제목만 맞춘다(R8 — 글 저장 뒤).
 */
export const updateNotice = onCall({ timeoutSeconds: 120 }, async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const academyId = requireAcademyId(data.academyId);
  const db = admin.firestore();
  const actor = await loadNoticeActor(db, academyId, uid);

  const noticeId = parseClientId(data[NOTICE_ID_FIELD]);
  const title = parseNoticeTitle(data.title);
  const body = parseNoticeBody(data.body);
  const renotify = data.renotify === true;
  const requestId = renotify ? parseClientId(data.requestId) : null;
  if (requestId === PUBLISH_REQUEST_ID) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");

  const ref = noticesCol(db, academyId).doc(noticeId);
  await db.runTransaction(async (tx) => {
    const notice = readNotice(await tx.get(ref));
    assertManageable(notice, actor);
    const same = notice.title === title && notice.body === body;
    const nowMs = Date.now();
    if (!requestId) {
      if (!same) tx.update(ref, { title, body, editedAt: Timestamp.fromMillis(nowMs) });
      return;
    }
    const dispatchRef = noticeDispatchRef(db, academyId, noticeId, requestId);
    const dispatch = await tx.get(dispatchRef);
    if (dispatch.exists) {
      assertDispatchKind(dispatch, "renotify");
      if (!same) throw new HttpsError("failed-precondition", MSG_STALE_UPDATE, { reason: "stale_update" });
      return;
    }
    const next = nextRealertState(notice, "renotify", nowMs);
    const seq = notice.seq + 1;
    tx.update(ref, {
      title,
      body,
      editedAt: Timestamp.fromMillis(nowMs),
      notifiedAt: Timestamp.fromMillis(nowMs),
      seq,
      lastAlertAt: Timestamp.fromMillis(next.lastAlertAtMs),
      alertDay: next.alertDay,
      alertDayCount: next.alertDayCount,
    });
    tx.create(dispatchRef, {
      noticeId,
      kind: "renotify",
      seq,
      senderUid: uid,
      senderRole: actor.actor.kind,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
  if (!renotify) await refreshNoticeBellTitles(db, academyId, noticeId);
  return { ok: true };
});

/** 안 읽은 학부모에게만 다시 알리기 — 마지막 알림에서 1시간, 하루 3번. 받을 계정이 없으면 횟수를 쓰지 않음 */
export const remindUnreadNotice = onCall(async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const academyId = requireAcademyId(data.academyId);
  const db = admin.firestore();
  const actor = await loadNoticeActor(db, academyId, uid);

  const noticeId = parseClientId(data[NOTICE_ID_FIELD]);
  const requestId = parseClientId(data.requestId);
  if (requestId === PUBLISH_REQUEST_ID) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");

  const ref = noticesCol(db, academyId).doc(noticeId);
  const dispatchRef = noticeDispatchRef(db, academyId, noticeId, requestId);
  const notice = readNotice(await ref.get());
  assertManageable(notice, actor);
  const done = await dispatchRef.get();
  if (done.exists) {
    assertDispatchKind(done, "remind");
    return { ok: true, targetCount: Number(done.get("targetCount") ?? 0) };
  }

  const { students, activeParentUids } = await loadAudienceSources(db, academyId, notice.recipientStudentIds);
  const accounts = [...computeNoticeAudience(notice.recipientStudentIds, students, activeParentUids).accounts.keys()];
  const receipts = await getAllByIds(
    db,
    noticeReceiptsCol(db, academyId),
    accounts.map((p) => `${noticeId}_${p}`),
  );
  const targetCount = receipts.filter((r) => r.get("readSeq") !== notice.seq).length;
  if (targetCount === 0) throw new HttpsError("failed-precondition", MSG_NO_UNREAD, { reason: "no_unread" });

  const sentCount = await db.runTransaction(async (tx) => {
    const current = readNotice(await tx.get(ref));
    assertManageable(current, actor);
    const dispatch = await tx.get(dispatchRef);
    if (dispatch.exists) {
      assertDispatchKind(dispatch, "remind");
      return Number(dispatch.get("targetCount") ?? 0);
    }
    const next = nextRealertState(current, "remind", Date.now());
    tx.update(ref, {
      lastAlertAt: Timestamp.fromMillis(next.lastAlertAtMs),
      alertDay: next.alertDay,
      alertDayCount: next.alertDayCount,
    });
    tx.create(dispatchRef, {
      noticeId,
      kind: "remind",
      seq: current.seq,
      senderUid: uid,
      senderRole: actor.actor.kind,
      targetCount,
      createdAt: FieldValue.serverTimestamp(),
    });
    return targetCount;
  });
  return { ok: true, targetCount: sentCount };
});

export const deleteNotice = onCall({ timeoutSeconds: 120 }, async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const academyId = requireAcademyId(data.academyId);
  const db = admin.firestore();
  const actor = await loadNoticeActor(db, academyId, uid);
  const noticeId = parseClientId(data[NOTICE_ID_FIELD]);

  assertCanManage(readNotice(await noticesCol(db, academyId).doc(noticeId).get()), actor);
  await deleteNoticeCompletely(db, academyId, noticeId);
  return { ok: true };
});

/** 상단 고정·해제 — 관리자급만, 개인별 제외, 10개까지 */
export const setNoticePinned = onCall(async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const academyId = requireAcademyId(data.academyId);
  const db = admin.firestore();
  const actor = await loadNoticeActor(db, academyId, uid);
  if (!actor.manager) throw new HttpsError("permission-denied", MSG_NOTICE_FORBIDDEN);
  const noticeId = parseClientId(data[NOTICE_ID_FIELD]);
  const pinned = data.pinned === true;

  const ref = noticesCol(db, academyId).doc(noticeId);
  await db.runTransaction(async (tx) => {
    const notice = readNotice(await tx.get(ref));
    assertManageable(notice, actor);
    if (pinned && notice.targetKind === "student") throw new HttpsError("invalid-argument", MSG_PIN_PERSONAL);
    const liveIds = await readLivePinIdsInTx(tx, db, academyId, noticeId);
    if (pinned && !notice.pinned) assertPinRoom(liveIds);
    tx.update(ref, { pinned });
    tx.set(noticePinsRef(db, academyId), { ids: pinned ? [...liveIds, noticeId] : liveIds });
  });
  return { ok: true };
});

/** 직원 목록 — 고정 + 20개. 읽음 수는 `getNoticeReadCounts`가 따로 */
export const listStaffNotices = onCall(async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const academyId = requireAcademyId(data.academyId);
  const db = admin.firestore();
  const actor = await loadNoticeActor(db, academyId, uid);
  const cursor = parseNoticeCursor(data.cursor);

  const col = noticesCol(db, academyId);
  let found: NoticeRecord[];
  let hasMore: boolean;
  if (actor.manager) {
    const snap = await orderByNotified(col, cursor).limit(NOTICE_PAGE_SIZE + 1).get();
    hasMore = snap.size > NOTICE_PAGE_SIZE;
    found = snap.docs.slice(0, NOTICE_PAGE_SIZE).map((d) => readNotice(d)!);
  } else {
    const keys = teacherListKeys(uid, actor.scope.classIds);
    const snaps = await Promise.all(
      chunkIds(keys, 30).map((part) =>
        orderByNotified(col.where("listKeys", "array-contains-any", part), cursor).limit(NOTICE_PAGE_SIZE + 1).get(),
      ),
    );
    const byId = new Map(snaps.flatMap((s) => s.docs).map((d) => [d.id, readNotice(d)!]));
    const merged = [...byId.values()].sort(compareByNotified);
    hasMore = merged.length > NOTICE_PAGE_SIZE || snaps.some((s) => s.size > NOTICE_PAGE_SIZE);
    found = merged.slice(0, NOTICE_PAGE_SIZE);
  }
  const last = found[found.length - 1];

  const shown = (n: NoticeRecord) => canViewNotice(n, actor) && (!n.deleting || canManageNotice(n, actor));
  const pinned = cursor ? [] : (await loadPinnedNotices(db, academyId)).filter(shown);
  return {
    manager: actor.manager,
    pinned: pinned.map((n) => toStaffItem(n, actor)),
    items: found.filter((n) => !n.pinned && shown(n)).map((n) => toStaffItem(n, actor)),
    nextCursor: hasMore && last ? { at: last.notifiedAtMs, id: last.id } : null,
  };
});

/**
 * 목록의 읽음 수 — `{read, total, unconnected}`. 관리할 수 없는 글·없는 글은 응답에서 뺀다.
 * 원생·학부모 원본을 한 번 읽고, 읽음은 계정 30개씩 `count()`(읽음 기록 문서를 내려받지 않음).
 */
export const getNoticeReadCounts = onCall(async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const academyId = requireAcademyId(data.academyId);
  const db = admin.firestore();
  const actor = await loadNoticeActor(db, academyId, uid);
  if (!Array.isArray(data.noticeIds) || data.noticeIds.length > NOTICE_COUNT_MAX_IDS) {
    throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  }
  const ids = [...new Set((data.noticeIds as unknown[]).map(parseClientId))];

  const notices = (await getAllByIds(db, noticesCol(db, academyId), ids))
    .map(readNotice)
    .filter((n): n is NoticeRecord => n !== null && !n.deleting && canManageNotice(n, actor));
  const counts: Record<string, { read: number; total: number; unconnected: number }> = {};
  if (notices.length === 0) return { counts };

  let students: Map<string, AudienceStudent>;
  let activeParentUids: Set<string>;
  if (actor.manager) {
    const [studentSnap, parentSnap] = await Promise.all([
      studentsCol(db, academyId).select("status", "parentUids").get(),
      db.collection(`academies/${academyId}/parents`).where("status", "==", "active").select().get(),
    ]);
    students = new Map(studentSnap.docs.map((d) => [d.id, toAudienceStudent(d)]));
    activeParentUids = new Set(parentSnap.docs.map((d) => d.id));
  } else {
    const recipients = [...new Set(notices.flatMap((n) => n.recipientStudentIds))];
    ({ students, activeParentUids } = await loadAudienceSources(db, academyId, recipients));
  }

  const queries: { id: string; seq: number; uids: string[] }[] = [];
  for (const n of notices) {
    const audience = computeNoticeAudience(n.recipientStudentIds, students, activeParentUids);
    counts[n.id] = { read: 0, total: audience.accounts.size, unconnected: audience.unconnected.length };
    for (const uids of chunkIds([...audience.accounts.keys()], 30)) queries.push({ id: n.id, seq: n.seq, uids });
  }
  const results = await mapLimit(queries, UNREAD_COUNT_CONCURRENCY, async (q) => {
    const snap = await noticeReceiptsCol(db, academyId)
      .where("noticeId", "==", q.id)
      .where("readSeq", "==", q.seq)
      .where("parentUid", "in", q.uids)
      .count()
      .get();
    return { id: q.id, read: snap.data().count };
  });
  for (const r of results) counts[r.id]!.read += r.read;
  return { counts };
});

/** 직원 상세 — 내용은 볼 수 있는 사람, 현황(계정·원생 이름)은 관리할 수 있는 사람에게만 */
export const getStaffNotice = onCall(async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const academyId = requireAcademyId(data.academyId);
  const db = admin.firestore();
  const actor = await loadNoticeActor(db, academyId, uid);
  const noticeId = parseClientId(data[NOTICE_ID_FIELD]);

  const notice = readNotice(await noticesCol(db, academyId).doc(noticeId).get());
  if (!notice || !canViewNotice(notice, actor)) throw notViewable();
  const item = toStaffItem(notice, actor);
  if (notice.deleting && !item.manageable) throw notViewable();
  const detail = { ...item, body: notice.body };
  if (data.withStatus !== true || !item.manageable) return { notice: detail, status: null };

  const { studentSnaps, parentSnaps, students, activeParentUids } = await loadAudienceSources(
    db,
    academyId,
    notice.recipientStudentIds,
  );
  const audience = computeNoticeAudience(notice.recipientStudentIds, students, activeParentUids);
  const receipts = await noticeReceiptsCol(db, academyId).where("noticeId", "==", noticeId).get();
  const readAtByUid = new Map(
    receipts.docs
      .filter((r) => r.get("readSeq") === notice.seq)
      .map((r) => [String(r.get("parentUid")), r.get("readAt") as unknown]),
  );
  const studentName = new Map(studentSnaps.map((d) => [d.id, String(d.get("name") ?? "")]));
  const parentName = new Map(parentSnaps.map((d) => [d.id, String(d.get("displayName") ?? "")]));
  const nameOf = (ids: readonly string[]) => ids.map((id) => studentName.get(id) ?? "");
  const accounts = [...audience.accounts].map(([parentUid, childIds]) => {
    const readAt = readAtByUid.get(parentUid);
    return {
      parentName: parentName.get(parentUid) ?? "",
      childNames: nameOf(childIds),
      read: readAtByUid.has(parentUid),
      readAtMs: readAt instanceof Timestamp ? readAt.toMillis() : null,
    };
  });

  return {
    notice: detail,
    status: {
      read: accounts.filter((a) => a.read).length,
      total: accounts.length,
      accounts,
      unconnected: nameOf(audience.unconnected),
      students: studentSnaps.map((d) => ({
        id: d.id,
        name: studentName.get(d.id)!,
        status: normalizeStudentStatus(d.get("status")),
      })),
    },
  };
});

/**
 * 알림 기록의 공지 줄 — `lessons.notificationLog`(원장 포함)만, 최근 100개.
 * 제목은 볼 때 공지에서 읽고, 없으면 "삭제된 공지". 개인별은 원장·`lessons.notices`·작성자에게만 제목.
 */
export const listNoticeDispatches = onCall(async (request) => {
  const uid = requireUid(request);
  assertNotKiosk(request.auth?.token);
  const academyId = requireAcademyId(request.data?.academyId);
  const db = admin.firestore();
  const actor = await assertPermission(db, academyId, uid, request.auth!.token, "lessons.notificationLog");
  const manager = actor.permissions.includes("lessons.notices");

  const snap = await db
    .collection(`academies/${academyId}/noticeDispatches`)
    .orderBy("createdAt", "desc")
    .limit(DISPATCH_LOG_LIMIT)
    .get();
  const noticeIds = [...new Set(snap.docs.map((d) => String(d.get("noticeId") ?? "")))].filter(Boolean);
  const notices = new Map(
    (await getAllByIds(db, noticesCol(db, academyId), noticeIds)).flatMap((d) => {
      const n = readNotice(d);
      return n && !n.deleting ? [[n.id, n] as const] : [];
    }),
  );
  const senderUids = [...new Set(snap.docs.map((d) => String(d.get("senderUid") ?? "")))].filter(Boolean);
  const staff = await getAllByIds(db, db.collection(`academies/${academyId}/staff`), senderUids);
  const staffNames = new Map(staff.filter((d) => d.exists).map((d) => [d.id, String(d.get("displayName") ?? "")]));

  return {
    items: snap.docs.map((d) => {
      const noticeId = String(d.get("noticeId") ?? "");
      const notice = notices.get(noticeId);
      const senderUid = String(d.get("senderUid") ?? "");
      const hidden = notice?.targetKind === "student" && !manager && notice.authorUid !== uid;
      const createdAt = d.get("createdAt");
      return {
        id: d.id,
        noticeId,
        kind: String(d.get("kind") ?? ""),
        createdAtMs: createdAt instanceof Timestamp ? createdAt.toMillis() : null,
        senderName: d.get("senderRole") === "owner" ? "원장" : staffNames.get(senderUid) || "직원",
        targetCount: typeof d.get("targetCount") === "number" ? (d.get("targetCount") as number) : null,
        sentCount: typeof d.get("sentCount") === "number" ? (d.get("sentCount") as number) : null,
        done: Boolean(d.get("doneAt")),
        failed: Boolean(d.get("failedAt")),
        deleted: !notice,
        targetKind: notice?.targetKind ?? null,
        title: !notice ? DELETED_TITLE : hidden ? "개인별 공지" : notice.title,
      };
    }),
  };
});
