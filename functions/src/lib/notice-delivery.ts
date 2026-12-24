import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { countUserDashboardBellItems } from "../app-badge-count";
import {
  loadAudienceSources,
  noticeBellRef,
  noticeReceiptRef,
  noticeReceiptsCol,
  noticesCol,
  readNotice,
  readNoticeAccessInTx,
} from "./notice-access";
import {
  computeNoticeAudience,
  mapLimit,
  noticeAlertBody,
  noticeHref,
  NOTICE_DISPATCH_GIVE_UP_MS,
  type NoticeAlertKind,
} from "./notice-rules";
import { sendParentAppPush } from "./parent-push";
import { readUidList } from "./parent-recipients";
import { isRetriableError } from "./trigger-retry";

const SEND_CONCURRENCY = 20;

/** 보내기 한 번 — `dispatchId`는 `noticeDispatches` 문서 ID(공지를 넘어 고유) */
export type NoticeSendJob = {
  noticeId: string;
  dispatchId: string;
  seq: number;
  kind: NoticeAlertKind;
};

export type NoticePush = typeof sendParentAppPush;

/** 지금 이 공지를 받는 계정 — 여기서 정한 뒤에도 `deliverToAccount`가 계정마다 다시 확인한다(R2) */
export async function computeRecipients(
  db: admin.firestore.Firestore,
  academyId: string,
  noticeId: string,
): Promise<string[]> {
  const notice = readNotice(await noticesCol(db, academyId).doc(noticeId).get());
  if (!notice || notice.deleting) return [];
  const { students, activeParentUids } = await loadAudienceSources(db, academyId, notice.recipientStudentIds);
  return [...computeNoticeAudience(notice.recipientStudentIds, students, activeParentUids).accounts.keys()];
}

/**
 * 계정 하나에 보내기(R2) — 트랜잭션에서 지금 문서를 다시 읽어 판단하고, 보낼 때만 기록·벨을 쓴 뒤 푸시.
 * 대상 자녀가 없음·`seq`가 다름·이미 보냄·이미 읽음이면 아무것도 하지 않는다.
 * 벨을 쓴 뒤 푸시 전에 멈추면 그 계정은 벨만 남는다(중복보다 누락).
 */
export async function deliverToAccount(
  db: admin.firestore.Firestore,
  academyId: string,
  uid: string,
  job: NoticeSendJob,
  push: NoticePush = sendParentAppPush,
): Promise<boolean> {
  const receiptRef = noticeReceiptRef(db, academyId, job.noticeId, uid);
  const body = await db.runTransaction(async (tx) => {
    const access = await readNoticeAccessInTx(tx, db, academyId, job.noticeId, uid);
    if (access.state !== "ok" || access.targetChildIds.length === 0 || access.notice.seq !== job.seq) return null;
    const receipt = await tx.get(receiptRef);
    if (readUidList(receipt.get("sentDispatchIds")).includes(job.dispatchId)) return null;
    if (receipt.get("readSeq") === job.seq) return null;
    const text = noticeAlertBody(job.kind, access.notice.title);
    tx.set(
      receiptRef,
      {
        noticeId: job.noticeId,
        parentUid: uid,
        studentIds: FieldValue.arrayUnion(...access.targetChildIds),
        sentDispatchIds: FieldValue.arrayUnion(job.dispatchId),
      },
      { merge: true },
    );
    tx.set(noticeBellRef(db, uid, academyId, job.noticeId), {
      kind: "notice",
      academyId,
      noticeId: job.noticeId,
      alertKind: job.kind,
      body: text,
      href: noticeHref(academyId, job.noticeId),
      createdAt: FieldValue.serverTimestamp(),
    });
    return text;
  });
  if (body === null) return false;
  const badge = await countUserDashboardBellItems(db, uid).catch(() => null);
  await push(db, uid, {
    body,
    type: "notice",
    url: noticeHref(academyId, job.noticeId),
    academyId,
    ...(badge === null ? {} : { appBadgeCount: String(badge) }),
  });
  return true;
}

/**
 * 한 번의 보내기 — 계정 20개씩, 한 계정의 오류는 모아 두고 나머지를 끝까지 돈다.
 * 다시 하면 될 오류가 있으면 마지막에 던진다(트리거 재시도 — 보낸 계정은 `sentDispatchIds`로 건너뜀).
 */
export async function sendToRecipients(
  db: admin.firestore.Firestore,
  academyId: string,
  recipientUids: readonly string[],
  job: NoticeSendJob,
  deliver: typeof deliverToAccount = deliverToAccount,
): Promise<void> {
  const errors: unknown[] = [];
  await mapLimit(recipientUids, SEND_CONCURRENCY, async (uid) => {
    try {
      await deliver(db, academyId, uid, job);
    } catch (e) {
      errors.push(e);
      logger.warn("notice send: 계정 하나 실패", { academyId, noticeId: job.noticeId, uid, e });
    }
  });
  const retriable = errors.find(isRetriableError);
  if (retriable) throw retriable;
}

/**
 * 트리거 본체 — 이벤트 값이 아니라 **지금** 알림 기록 문서를 읽고, 끝난 기록이면 바로 끝낸다.
 * 1시간 넘게 지난 이벤트는 실패로 표시. 마무리는 `update`(지워진 문서를 되살리지 않음).
 */
export async function runNoticeDispatch(
  db: admin.firestore.Firestore,
  academyId: string,
  dispatchId: string,
  eventAgeMs: number,
  deliver: typeof deliverToAccount = deliverToAccount,
): Promise<void> {
  const ref = db.doc(`academies/${academyId}/noticeDispatches/${dispatchId}`);
  const snap = await ref.get();
  if (!snap.exists || snap.get("doneAt") || snap.get("failedAt")) return;
  if (eventAgeMs > NOTICE_DISPATCH_GIVE_UP_MS) {
    await ref.update({ failedAt: FieldValue.serverTimestamp() });
    logger.error("notice dispatch: 오래된 이벤트 — 포기", { academyId, dispatchId, eventAgeMs });
    return;
  }
  const noticeId = String(snap.get("noticeId") ?? "");
  const kind = snap.get("kind") as NoticeAlertKind;
  const seq = Number(snap.get("seq"));
  const recipients = await computeRecipients(db, academyId, noticeId);
  await sendToRecipients(db, academyId, recipients, { noticeId, dispatchId, seq, kind }, deliver);
  const sent = await noticeReceiptsCol(db, academyId)
    .where("sentDispatchIds", "array-contains", dispatchId)
    .count()
    .get();
  await ref.update({ doneAt: FieldValue.serverTimestamp(), sentCount: sent.data().count });
}

/**
 * 알림 없이 제목을 고쳤을 때 남아 있는 벨 문구(R8) — 글 저장이 끝난 뒤 부른다.
 * 벨마다 트랜잭션에서 지금 제목과 그 벨의 `alertKind`를 읽어 `update`(지운 벨은 되살리지 않고 `createdAt` 유지).
 */
export async function refreshNoticeBellTitles(
  db: admin.firestore.Firestore,
  academyId: string,
  noticeId: string,
): Promise<void> {
  const receipts = await noticeReceiptsCol(db, academyId).where("noticeId", "==", noticeId).select("parentUid").get();
  await mapLimit(receipts.docs, SEND_CONCURRENCY, async (receipt) => {
    const uid = String(receipt.get("parentUid") ?? "");
    if (!uid) return;
    await db.runTransaction(async (tx) => {
      const [noticeSnap, bell] = await tx.getAll(
        noticesCol(db, academyId).doc(noticeId),
        noticeBellRef(db, uid, academyId, noticeId),
      );
      const notice = readNotice(noticeSnap!);
      if (!notice || notice.deleting || !bell!.exists) return;
      const body = noticeAlertBody(bell!.get("alertKind") as NoticeAlertKind, notice.title);
      if (bell!.get("body") !== body) tx.update(bell!.ref, { body });
    });
  });
}
