import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { academyDeletionRef } from "./academy-deletion-state";
import { seoulDateString } from "./attendance-rules";
import { classesCol } from "./class-teachers";
import {
  getAllByIds,
  noticeDispatchRef,
  noticePinsRef,
  noticesCol,
  readNotice,
  studentsCol,
  toNoticeStudent,
  type NoticeActor,
} from "./notice-access";
import {
  chunkIds,
  isTargetableStatus,
  MSG_ALREADY_PUBLISHED,
  MSG_NOTICE_FORBIDDEN,
  MSG_NO_RECIPIENTS,
  MSG_PIN_LIMIT,
  MSG_TOO_MANY_RECIPIENTS,
  noticeListKeys,
  NOTICE_MAX_PINS,
  NOTICE_MAX_RECIPIENTS,
  PUBLISH_REQUEST_ID,
  resolveRecipientStudentIds,
  type NoticeStudent,
  type NoticeTarget,
} from "./notice-rules";
import { readUidList } from "./parent-recipients";

/**
 * 게시(3-E) — ① 대상 계산(`resolvePublishTarget`) ② 커밋 트랜잭션(`commitNotice`). 나눠 둔 것은
 * "대상을 읽은 뒤 원생이 지워짐" 같은 순서를 테스트로 만들기 위해.
 */

export type PublishInput = {
  noticeId: string;
  title: string;
  body: string;
  target: NoticeTarget;
  pinned: boolean;
  contentHash: string;
};

export type PublishTarget = { recipientStudentIds: string[]; classNames: string[] };

const alreadyPublished = () => new HttpsError("failed-precondition", MSG_ALREADY_PUBLISHED, { reason: "already_published" });

/**
 * 같은 `noticeId`로 다시 온 요청(R4) — 작성자·입력 해시가 같으면 성공, 다르면 거부.
 * 글이 없는데 게시 기록만 있으면 지운 글이다(되살리지 않음).
 */
export function checkExistingPublish(
  noticeSnap: FirebaseFirestore.DocumentSnapshot,
  dispatchSnap: FirebaseFirestore.DocumentSnapshot,
  authorUid: string,
  contentHash: string,
): "new" | "done" {
  const notice = readNotice(noticeSnap);
  if (notice) {
    if (notice.authorUid !== authorUid) throw new HttpsError("permission-denied", MSG_NOTICE_FORBIDDEN);
    if (notice.contentHash === contentHash && !notice.deleting) return "done";
    throw alreadyPublished();
  }
  if (dispatchSnap.exists) throw alreadyPublished();
  return "new";
}

/** 선생님 자격 — 담당 반·담당 원생만. 전체 대상·고정은 거부 */
export function assertPublishScope(actor: NoticeActor, target: NoticeTarget, pinned: boolean): void {
  if (actor.manager) return;
  const allowed =
    !pinned &&
    ((target.kind === "class" && target.classIds.every((c) => actor.scope.classIds.has(c))) ||
      (target.kind === "student" && target.studentIds.every((s) => actor.scope.studentIds.has(s))));
  if (!allowed) throw new HttpsError("permission-denied", MSG_NOTICE_FORBIDDEN);
}

async function loadCandidates(
  db: admin.firestore.Firestore,
  academyId: string,
  target: NoticeTarget,
): Promise<NoticeStudent[]> {
  const col = studentsCol(db, academyId);
  if (target.kind === "student") {
    return (await getAllByIds(db, col, target.studentIds)).filter((d) => d.exists).map(toNoticeStudent);
  }
  if (target.kind === "all") {
    return (await col.select("status", "classIds").get()).docs.map(toNoticeStudent);
  }
  const snaps = await Promise.all(
    chunkIds(target.classIds, 30).map((ids) => col.where("classIds", "array-contains-any", ids).select("status", "classIds").get()),
  );
  return snaps.flatMap((s) => s.docs.map(toNoticeStudent));
}

/** 게시 대상 원생을 고정 — 종강·없는 반, 대상 0명, 5,000명 초과는 거부 */
export async function resolvePublishTarget(
  db: admin.firestore.Firestore,
  academyId: string,
  target: NoticeTarget,
): Promise<PublishTarget> {
  let classNames: string[] = [];
  if (target.kind === "class") {
    const classes = await getAllByIds(db, classesCol(db, academyId), target.classIds);
    if (classes.some((c) => !c.exists || c.get("status") === "ended")) {
      throw new HttpsError("failed-precondition", "종강했거나 없는 반이 있어요. 대상을 다시 골라 주세요.");
    }
    classNames = classes.map((c) => String(c.get("name") ?? ""));
  }
  const recipientStudentIds = resolveRecipientStudentIds(await loadCandidates(db, academyId, target), target);
  if (recipientStudentIds.length === 0) throw new HttpsError("failed-precondition", MSG_NO_RECIPIENTS);
  if (recipientStudentIds.length > NOTICE_MAX_RECIPIENTS) {
    throw new HttpsError("failed-precondition", MSG_TOO_MANY_RECIPIENTS);
  }
  return { recipientStudentIds, classNames };
}

/**
 * 고정 목록을 트랜잭션에서 읽고 살아 있는 고정 글만 남긴다(없는 글·삭제 중·고정 해제는 세지 않음).
 * `noticeId`는 자기 자신이라 뺀다.
 */
export async function readLivePinIdsInTx(
  tx: FirebaseFirestore.Transaction,
  db: admin.firestore.Firestore,
  academyId: string,
  noticeId: string,
): Promise<string[]> {
  const ids = readUidList((await tx.get(noticePinsRef(db, academyId))).get("ids")).filter((id) => id !== noticeId);
  if (ids.length === 0) return [];
  const snaps = await tx.getAll(...ids.map((id) => noticesCol(db, academyId).doc(id)));
  return snaps
    .map(readNotice)
    .filter((n) => n !== null && n.pinned && !n.deleting)
    .map((n) => n!.id);
}

export function assertPinRoom(liveIds: readonly string[]): void {
  if (liveIds.length >= NOTICE_MAX_PINS) throw new HttpsError("resource-exhausted", MSG_PIN_LIMIT, { reason: "pin_limit" });
}

/**
 * 공지 + 게시 알림 기록(`noticeDispatches/{noticeId}_publish`)을 한 트랜잭션으로.
 * 개인별은 원생 문서를 여기서 다시 읽어 그 사이 없어진 원생을 뺀다(0명이면 거부).
 */
export async function commitNotice(
  db: admin.firestore.Firestore,
  academyId: string,
  actor: NoticeActor,
  input: PublishInput,
  resolved: PublishTarget,
  nowMs: number = Date.now(),
): Promise<void> {
  const ref = noticesCol(db, academyId).doc(input.noticeId);
  const dispatchRef = noticeDispatchRef(db, academyId, input.noticeId, PUBLISH_REQUEST_ID);
  await db.runTransaction(async (tx) => {
    const [academy, deletion, noticeSnap, dispatchSnap, staffSnap] = await tx.getAll(
      db.doc(`academies/${academyId}`),
      academyDeletionRef(db, academyId),
      ref,
      dispatchRef,
      db.doc(`academies/${academyId}/staff/${actor.uid}`),
    );
    if (!academy!.exists || deletion!.exists) {
      throw new HttpsError("failed-precondition", "이 학원은 삭제하는 중이에요.", { reason: "academy_deleting" });
    }
    if (checkExistingPublish(noticeSnap!, dispatchSnap!, actor.uid, input.contentHash) === "done") return;

    let recipients = resolved.recipientStudentIds;
    if (input.target.kind === "student") {
      const students = await tx.getAll(...recipients.map((id) => studentsCol(db, academyId).doc(id)));
      recipients = students
        .filter((s) => s.exists && isTargetableStatus(toNoticeStudent(s).status, input.target.includeOnLeave))
        .map((s) => s.id);
      if (recipients.length === 0) throw new HttpsError("failed-precondition", MSG_NO_RECIPIENTS);
    }
    const pinIds = input.pinned ? await readLivePinIdsInTx(tx, db, academyId, input.noticeId) : null;
    if (pinIds) assertPinRoom(pinIds);

    const now = Timestamp.fromMillis(nowMs);
    const staffName = staffSnap!.get("displayName");
    tx.create(ref, {
      title: input.title,
      body: input.body,
      targetKind: input.target.kind,
      classIds: input.target.classIds,
      classNames: resolved.classNames,
      includeOnLeave: input.target.includeOnLeave,
      recipientStudentIds: recipients,
      listKeys: noticeListKeys(actor.uid, input.target.kind, input.target.classIds),
      pinned: input.pinned,
      authorUid: actor.uid,
      authorName: actor.isOwner ? "원장" : typeof staffName === "string" && staffName ? staffName : "직원",
      authorAsAcademy: actor.manager,
      publishedAt: now,
      editedAt: null,
      notifiedAt: now,
      seq: 1,
      lastAlertAt: now,
      alertDay: seoulDateString(now.toDate()),
      alertDayCount: 0,
      contentHash: input.contentHash,
    });
    tx.create(dispatchRef, {
      noticeId: input.noticeId,
      kind: "publish",
      seq: 1,
      senderUid: actor.uid,
      senderRole: actor.actor.kind,
      createdAt: FieldValue.serverTimestamp(),
    });
    if (pinIds) tx.set(noticePinsRef(db, academyId), { ids: [...pinIds, input.noticeId] });
  });
}
