import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import { countUserDashboardBellItems } from "../app-badge-count";
import { applyMulticastDeliveryResults, PUSH_WEBPUSH, readPushTargets } from "../push-subscription-delivery";

export type ParentPushOutcome = {
  /** 받은 기기 수 */
  sent: number;
  /** 일시 오류로 못 받은 기기 수(무효 토큰은 세지 않음) */
  failed: number;
  /** 보낼 곳이 없었던 이유 — 등록이 모두 죽어 있었어도 `no_token` */
  skip: "parent_opt_out" | "no_token" | null;
};

/**
 * 학부모 앱 푸시 1회(2-L L-3, 3-F-1부터 출결도) — 구독 토큰으로 멀티캐스트 한 번, 재시도 작업 없음.
 * 알림을 끈 계정·토큰이 없는 계정은 보내지 않는다. 실패해도 던지지 않는다(호출한 저장은 이미 끝남).
 * 배지 수는 보낼 토큰이 있을 때만 센다. 본문에 전화번호를 넣지 않는다.
 */
export async function sendParentAppPush(
  db: admin.firestore.Firestore,
  recipientUid: string,
  data: { body: string; type: string; url: string; academyId: string } & Record<string, string>,
): Promise<ParentPushOutcome> {
  try {
    const userRef = db.doc(`users/${recipientUid}`);
    const userSnap = await userRef.get();
    if (!userSnap.exists || userSnap.get("pushNotificationsEnabled") !== true) {
      return { sent: 0, failed: 0, skip: "parent_opt_out" };
    }
    const targets = readPushTargets(await userRef.collection("pushSubscriptions").get());
    if (targets.length === 0) return { sent: 0, failed: 0, skip: "no_token" };
    const badge = await countUserDashboardBellItems(db, recipientUid).catch(() => null);
    const resp = await admin.messaging().sendEachForMulticast({
      tokens: targets.map((t) => t.token),
      data: {
        title: "attn.",
        recipientUid,
        ...data,
        ...(badge === null ? {} : { appBadgeCount: String(badge) }),
      },
      webpush: PUSH_WEBPUSH,
    });
    const removed = await applyMulticastDeliveryResults({
      db,
      recipientUid,
      targets,
      responses: resp.responses,
      logContext: `sendParentAppPush(${data.type})`,
    });
    const sent = resp.successCount;
    const failed = resp.failureCount - removed;
    return { sent, failed, skip: sent + failed > 0 ? null : "no_token" };
  } catch (e) {
    logger.warn("sendParentAppPush 실패(무시)", { recipientUid, type: data.type, e });
    return { sent: 0, failed: 1, skip: null };
  }
}
