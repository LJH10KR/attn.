import * as admin from "firebase-admin";
import { FieldValue, type DocumentReference } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

/** FCM이 토큰을 더 이상 쓸 수 없다고 할 때만 구독을 지운다 — 그 밖의 오류는 일시 오류로 보고 둔다 */
export const FCM_TOKEN_INVALID_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
]);

/** 계정당 기기 상한 — 넘으면 가장 오래전에 등록한 것부터 지운다(나이로는 지우지 않음) */
export const PUSH_MAX_SUBSCRIPTIONS_PER_USER = 5;

/** 절전 중인 기기에 늦게 가는 것을 줄이는 표준 웹 푸시 헤더 — 모든 푸시에 붙인다 */
export const PUSH_WEBPUSH = { headers: { Urgency: "high" } };

export type PushTarget = { token: string; ref: DocumentReference };

/** `pushSubscriptions` 조회 결과 → 보낼 대상(문서 이름이 토큰 해시라 토큰이 겹치지 않음) */
export function readPushTargets(subsSnap: FirebaseFirestore.QuerySnapshot): PushTarget[] {
  return subsSnap.docs.flatMap((d) => {
    const token = d.get("token");
    return typeof token === "string" && token.length > 20 ? [{ token, ref: d.ref }] : [];
  });
}

/**
 * 학부모 관리 화면용 푸시 수신 상태 — 소속 학원의 `parents/{uid}` 문서에 요약을 남긴다
 * (학원 직원은 학부모의 `users` 문서를 읽을 수 없음). 학부모 문서가 없으면(직원 계정 등) 아무것도 안 함.
 * `pushEnabled`를 주지 않으면 개수만 고친다(보내다가 지웠을 때·비밀번호 재설정).
 */
export async function syncParentPushSummary(
  db: admin.firestore.Firestore,
  uid: string,
  summary: { pushEnabled?: boolean; pushTokenCount: number },
): Promise<void> {
  const snaps = await db.collectionGroup("parents").where("authUid", "==", uid).limit(10).get();
  if (snaps.empty) return;
  const fields =
    summary.pushEnabled === undefined ? summary : { ...summary, pushSyncedAt: FieldValue.serverTimestamp() };
  const batch = db.batch();
  for (const d of snaps.docs) batch.update(d.ref, fields);
  await batch.commit();
}

/**
 * 보낸 결과 반영 — 성공은 아무것도 쓰지 않고, 무효 토큰의 문서만 그 자리에서 지운다. 지운 개수를 돌려준다.
 * 지우기·요약이 실패해도 던지지 않는다(이미 보낸 결과가 바뀌면 안 됨). 둘은 따로 커밋한다.
 */
export async function applyMulticastDeliveryResults(params: {
  db: admin.firestore.Firestore;
  recipientUid: string;
  targets: PushTarget[];
  responses: admin.messaging.SendResponse[];
  logContext: string;
}): Promise<number> {
  const { db, recipientUid, targets, responses, logContext } = params;
  const invalid: DocumentReference[] = [];

  responses.forEach((r, i) => {
    const target = targets[i];
    if (r.success || !target) return;
    const code = r.error?.code ?? "";
    const gone = FCM_TOKEN_INVALID_CODES.has(code);
    if (gone) invalid.push(target.ref);
    logger.warn(`${logContext} ${gone ? "removing invalid push subscription" : "push delivery non-fatal error"}`, {
      recipientUid,
      errorCode: code,
      tokenPrefix: `${target.token.slice(0, 8)}…`,
    });
  });

  if (invalid.length === 0) return 0;
  try {
    const batch = db.batch();
    for (const ref of invalid) batch.delete(ref);
    await batch.commit();
    await syncParentPushSummary(db, recipientUid, { pushTokenCount: targets.length - invalid.length });
  } catch (e) {
    logger.warn(`${logContext} invalid subscription cleanup failed`, { recipientUid, e });
  }
  return invalid.length;
}

/**
 * 비밀번호를 문자로 다시 정했거나 학원이 초기화한 계정 — 모든 기기의 등록을 지운다(로그인을 끊는 것과 같게).
 * `pushNotificationsEnabled`는 두어 다시 로그인하면 저절로 새로 등록된다. 실패해도 비밀번호 변경은 성공이다.
 */
export async function removeAllPushSubscriptions(db: admin.firestore.Firestore, uid: string): Promise<void> {
  try {
    const subs = await db.collection(`users/${uid}/pushSubscriptions`).get();
    const batch = db.batch();
    for (const d of subs.docs) batch.delete(d.ref);
    await batch.commit();
    await syncParentPushSummary(db, uid, { pushTokenCount: 0 });
  } catch (e) {
    logger.warn("removeAllPushSubscriptions 실패(무시)", { uid, e });
  }
}
