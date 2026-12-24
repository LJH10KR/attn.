import * as admin from "firebase-admin";
import * as logger from "firebase-functions/logger";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { runNoticeDispatch } from "./lib/notice-delivery";
import { isRetriableError, triggerEventAgeMs } from "./lib/trigger-retry";

/** 게시·다시 알리기의 보내기(3-E) — 콜러블은 알림 기록만 만들고 돌아온다. 일시 오류는 재시도, 1시간 넘으면 포기 */
export const onNoticeDispatchCreated = onDocumentCreated(
  {
    document: "academies/{academyId}/noticeDispatches/{dispatchId}",
    region: "asia-northeast3",
    retry: true,
    timeoutSeconds: 540,
  },
  async (event) => {
    const { academyId, dispatchId } = event.params;
    try {
      await runNoticeDispatch(admin.firestore(), academyId, dispatchId, triggerEventAgeMs(event.time));
    } catch (e) {
      if (isRetriableError(e)) {
        logger.warn("onNoticeDispatchCreated: 일시 오류 — 재시도", { academyId, dispatchId, e });
        throw e;
      }
      logger.error("onNoticeDispatchCreated: 보내기 실패(재시도 안 함)", { academyId, dispatchId, e });
    }
  },
);
