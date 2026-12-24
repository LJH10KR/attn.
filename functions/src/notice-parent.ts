import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { academyDeletionRef } from "./lib/academy-deletion-state";
import { assertNotKiosk } from "./lib/kiosk-auth";
import {
  compareByNotified,
  loadPinnedNotices,
  noticeBellRef,
  noticeReceiptRef,
  noticeReceiptsCol,
  noticesCol,
  getAllByIds,
  orderByNotified,
  parseNoticeCursor,
  readNotice,
  readNoticeAccessInTx,
  studentsCol,
  toNoticeStudent,
  type NoticeCursor,
  type NoticeRecord,
} from "./lib/notice-access";
import {
  chunkIds,
  isChildStatus,
  matchNoticeChildren,
  MSG_NOTICE_NOT_VIEWABLE,
  NOTICE_PAGE_SIZE,
  NOTICE_UNREAD_WINDOW_MS,
  parseClientId,
  type ChildMatch,
  type NoticeStudent,
} from "./lib/notice-rules";

/**
 * 공지(3-E) 학부모 콜러블. 학원은 토큰 클레임이 아니라 그 계정의 `active` 학부모 문서에서 찾는다(최대 5곳, Q1).
 * 응답에는 자기 자녀 이름만 — 대상 원생·반·인원·작성자 uid는 주지 않는다.
 */

const MAX_ACADEMIES = 5;
const PREVIEW_LENGTH = 80;

type Membership = {
  academyId: string;
  academyName: string;
  children: NoticeStudent[];
  childNames: Map<string, string>;
};

async function loadMemberships(db: admin.firestore.Firestore, uid: string) {
  const snap = await db.collectionGroup("parents").where("authUid", "==", uid).limit(10).get();
  const mine = snap.docs.filter((d) => d.id === uid);
  const activeIds = mine
    .filter((d) => d.get("status") === "active")
    .map((d) => d.ref.parent.parent!.id)
    .slice(0, MAX_ACADEMIES);
  const pending = mine.some((d) => d.get("status") === "pending_approval");

  const loaded = await Promise.all(
    activeIds.map(async (academyId): Promise<Membership | null> => {
      const [academy, deletion] = await db.getAll(db.doc(`academies/${academyId}`), academyDeletionRef(db, academyId));
      if (!academy!.exists || deletion!.exists) return null;
      const students = await studentsCol(db, academyId).where("parentUids", "array-contains", uid).get();
      const children = students.docs.map(toNoticeStudent).filter((c) => isChildStatus(c.status));
      return {
        academyId,
        academyName: String(academy!.get("name") ?? ""),
        children,
        childNames: new Map(students.docs.map((d) => [d.id, String(d.get("name") ?? "")])),
      };
    }),
  );
  return { memberships: loaded.filter((m): m is Membership => m !== null), hasActive: activeIds.length > 0, pending };
}

/** 그 학원에서 자녀가 대상인 공지 — 자녀 30명씩 */
async function queryTargeted(
  db: admin.firestore.Firestore,
  m: Membership,
  build: (q: FirebaseFirestore.Query) => FirebaseFirestore.Query,
): Promise<{ docs: NoticeRecord[]; sizes: number[] }> {
  const ids = m.children.map((c) => c.id);
  if (ids.length === 0) return { docs: [], sizes: [] };
  const snaps = await Promise.all(
    chunkIds(ids, 30).map((part) =>
      build(noticesCol(db, m.academyId).where("recipientStudentIds", "array-contains-any", part)).get(),
    ),
  );
  const byId = new Map(snaps.flatMap((s) => s.docs).map((d) => [d.id, readNotice(d)!]));
  return { docs: [...byId.values()], sizes: snaps.map((s) => s.size) };
}

/** 계정의 읽음 기록 — 공지 ID → 읽은 `seq` */
async function loadReadSeqs(
  db: admin.firestore.Firestore,
  academyId: string,
  uid: string,
  noticeIds: readonly string[],
): Promise<Map<string, unknown>> {
  const receipts = await getAllByIds(db, noticeReceiptsCol(db, academyId), noticeIds.map((id) => `${id}_${uid}`));
  return new Map(noticeIds.map((id, i) => [id, receipts[i]?.get("readSeq") as unknown]));
}

const matchFor = (notice: NoticeRecord, m: Membership): ChildMatch =>
  matchNoticeChildren({ ...notice, recipientStudentIds: new Set(notice.recipientStudentIds) }, m.children);

function toParentFields(notice: NoticeRecord, academyId: string, academyName: string) {
  return {
    academyId,
    academyName,
    id: notice.id,
    title: notice.title,
    authorName: notice.authorAsAcademy ? academyName : notice.authorName,
    publishedAtMs: notice.publishedAtMs,
    notifiedAtMs: notice.notifiedAtMs,
    editedAtMs: notice.editedAtMs,
    pinned: notice.pinned,
  };
}

function toParentItem(notice: NoticeRecord, m: Membership, match: ChildMatch, readSeq: unknown) {
  const targeted = match.targetChildIds.length > 0;
  return {
    ...toParentFields(notice, m.academyId, m.academyName),
    preview: notice.body.slice(0, PREVIEW_LENGTH),
    childNames: (targeted ? match.targetChildIds : match.pinnedChildIds).map((id) => m.childNames.get(id) ?? ""),
    unread: targeted && readSeq !== notice.seq,
  };
}

/** 최근 30일 대상 공지 중 안 읽은 수 — 고정으로만 보는 글은 세지 않음 */
async function countUnread(db: admin.firestore.Firestore, m: Membership, uid: string, nowMs: number): Promise<number> {
  const since = Timestamp.fromMillis(nowMs - NOTICE_UNREAD_WINDOW_MS);
  const { docs } = await queryTargeted(db, m, (q) => q.where("notifiedAt", ">=", since).orderBy("notifiedAt", "desc"));
  const live = docs.filter((n) => !n.deleting && matchFor(n, m).targetChildIds.length > 0);
  if (live.length === 0) return 0;
  const reads = await loadReadSeqs(db, m.academyId, uid, live.map((n) => n.id));
  return live.filter((n) => reads.get(n.id) !== n.seq).length;
}

async function loadPage(db: admin.firestore.Firestore, m: Membership, cursor: NoticeCursor | null) {
  const { docs, sizes } = await queryTargeted(db, m, (q) => orderByNotified(q, cursor).limit(NOTICE_PAGE_SIZE + 1));
  return { rows: docs.map((notice) => ({ notice, m })), more: sizes.some((s) => s > NOTICE_PAGE_SIZE) };
}

export const listParentNotices = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const cursor = parseNoticeCursor(data.cursor);
  const db = admin.firestore();

  const { memberships, hasActive, pending } = await loadMemberships(db, uid);
  if (!hasActive && !pending) throw new HttpsError("permission-denied", "학부모 계정으로만 볼 수 있어요.");
  const accountStatus = hasActive ? "active" : "pending_approval";
  const unreadCounts = await Promise.all(memberships.map((m) => countUnread(db, m, uid, Date.now())));
  const unreadCount = unreadCounts.reduce((a, b) => a + b, 0);
  if (data.summaryOnly === true) return { accountStatus, pinned: [], items: [], nextCursor: null, unreadCount };

  const pages = await Promise.all(memberships.map((m) => loadPage(db, m, cursor)));
  const merged = pages.flatMap((p) => p.rows).sort((a, b) => compareByNotified(a.notice, b.notice));
  const page = merged.slice(0, NOTICE_PAGE_SIZE);
  const last = page[page.length - 1];
  const hasMore = merged.length > NOTICE_PAGE_SIZE || pages.some((p) => p.more);

  const pinnedRows = cursor
    ? []
    : (
      await Promise.all(
        memberships.map(async (m) => (await loadPinnedNotices(db, m.academyId)).map((notice) => ({ notice, m }))),
      )
    )
      .flat()
      .sort((a, b) => compareByNotified(a.notice, b.notice));

  const toItems = async (rows: { notice: NoticeRecord; m: Membership }[]) => {
    const reads = new Map<string, unknown>();
    await Promise.all(
      memberships.map(async (m) => {
        const ids = rows.filter((r) => r.m === m).map((r) => r.notice.id);
        for (const [id, seq] of await loadReadSeqs(db, m.academyId, uid, ids)) reads.set(`${m.academyId}/${id}`, seq);
      }),
    );
    return rows.flatMap(({ notice, m }) => {
      const match = matchFor(notice, m);
      if (match.targetChildIds.length === 0 && match.pinnedChildIds.length === 0) return [];
      return [toParentItem(notice, m, match, reads.get(`${m.academyId}/${notice.id}`))];
    });
  };

  const [pinned, items] = await Promise.all([
    toItems(pinnedRows),
    toItems(page.filter((r) => !r.notice.pinned && !r.notice.deleting)),
  ]);
  return {
    accountStatus,
    pinned,
    items,
    nextCursor: hasMore && last ? { at: last.notice.notifiedAtMs, id: last.notice.id } : null,
    unreadCount,
  };
});

/**
 * 공지 열기(R2) — 지금 대상 자녀가 있으면 읽음 기록, 고정으로만 보이면 기록 없이 내용, 둘 다 아니면 거부.
 * 어느 쪽이든 이 공지의 벨은 지운다. 판단·읽음·벨·응답은 같은 트랜잭션의 값.
 */
export const getParentNotice = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  assertNotKiosk(request.auth?.token);
  const data = request.data ?? {};
  const academyId = typeof data.academyId === "string" ? data.academyId.trim() : "";
  if (!academyId || academyId.includes("/")) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  const noticeId = parseClientId(data.noticeId);
  const db = admin.firestore();

  const bellRef = noticeBellRef(db, uid, academyId, noticeId);
  const receiptRef = noticeReceiptRef(db, academyId, noticeId, uid);
  const detail = await db.runTransaction(async (tx) => {
    const access = await readNoticeAccessInTx(tx, db, academyId, noticeId, uid);
    if (access.state === "blocked") return null;
    if (access.state === "notice_gone") {
      tx.delete(bellRef);
      return null;
    }
    const { notice, targetChildIds, pinnedChildIds } = access;
    const targeted = targetChildIds.length > 0;
    if (!targeted && pinnedChildIds.length === 0) {
      tx.delete(bellRef);
      return null;
    }
    if (targeted) {
      const receipt = await tx.get(receiptRef);
      tx.set(
        receiptRef,
        {
          noticeId,
          parentUid: uid,
          studentIds: FieldValue.arrayUnion(...targetChildIds),
          ...(receipt.get("readSeq") === notice.seq ? {} : { readSeq: notice.seq, readAt: FieldValue.serverTimestamp() }),
        },
        { merge: true },
      );
    }
    tx.delete(bellRef);
    return {
      ...toParentFields(notice, academyId, access.academyName),
      body: notice.body,
      targeted,
      childNames: (targeted ? targetChildIds : pinnedChildIds).map((id) => access.childNames.get(id) ?? ""),
    };
  });
  if (!detail) throw new HttpsError("not-found", MSG_NOTICE_NOT_VIEWABLE);
  return { notice: detail };
});
