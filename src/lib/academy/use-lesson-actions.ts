"use client";

import { FirebaseError } from "firebase/app";
import { httpsCallable } from "firebase/functions";
import { useCallback, useState } from "react";
import { attendanceActionErrorMessage, describeNotifyResult, type AttendanceNotifyResult } from "@/lib/academy/attendance-records";
import { getFirebaseFunctions } from "@/lib/firebase/client-app";

/**
 * 3-C 개별 수업 기록·회차 쓰기 호출(서버 `recordLessonRecord`·`updateLessonRecord`·`cancelLessonRecord`·
 * `updateStudentSessions`·`applyDefaultTuition`) — 실패 문구는 서버 문구 그대로.
 */

const FALLBACK = "처리하지 못했습니다. 잠시 후 다시 시도해 주세요.";

export type LessonVia = "attendance_screen" | "student_detail" | "teacher_my_classes" | "billing_tab";

export type RecordLessonInput = {
  studentId: string;
  date: string;
  startTime: string;
  durationMinutes: number;
  status: "present" | "late";
  lateMinutes?: number;
  memo?: string;
  /** 그날 등원 기록이 없으면 함께 기록 */
  arriveToo: boolean;
  /** 방금 같은 원생 기록이 있다는 확인을 받은 뒤 다시 보낼 때 */
  confirmRecent?: boolean;
  via: LessonVia;
};

export type RecordLessonOutcome =
  | {
      ok: true;
      billing: "session" | "extra" | null;
      deducted: boolean;
      arrivalCreated: boolean;
      notification: AttendanceNotifyResult | null;
    }
  | { ok: false; message: string; /** 두 번 누름 확인이 필요한 경우 */ recent: boolean };

export type SimpleOutcome = { ok: true; changed: boolean; notification?: AttendanceNotifyResult | null } | { ok: false; message: string };

export function useLessonActions(academyId: string) {
  const [busy, setBusy] = useState(false);

  const record = useCallback(
    async (p: RecordLessonInput): Promise<RecordLessonOutcome> => {
      setBusy(true);
      try {
        const res = await httpsCallable(getFirebaseFunctions(), "recordLessonRecord")({ academyId, ...p });
        const d = res.data as {
          billing?: "session" | "extra" | null;
          deducted?: boolean;
          arrivalCreated?: boolean;
          notification?: AttendanceNotifyResult | null;
        };
        return {
          ok: true,
          billing: d.billing ?? null,
          deducted: d.deducted === true,
          arrivalCreated: d.arrivalCreated === true,
          notification: d.notification ?? null,
        };
      } catch (e) {
        const recent = e instanceof FirebaseError && (e as { details?: { reason?: string } }).details?.reason === "recent_lesson";
        return { ok: false, message: attendanceActionErrorMessage(e, FALLBACK), recent };
      } finally {
        setBusy(false);
      }
    },
    [academyId],
  );

  const update = useCallback(
    async (p: {
      lessonRecordId: string;
      startTime?: string;
      durationMinutes?: number;
      status?: "present" | "late";
      lateMinutes?: number;
      memo?: string;
      via: LessonVia;
    }): Promise<SimpleOutcome> => {
      setBusy(true);
      try {
        const res = await httpsCallable(getFirebaseFunctions(), "updateLessonRecord")({ academyId, ...p });
        return { ok: true, changed: (res.data as { changed?: boolean }).changed !== false };
      } catch (e) {
        return { ok: false, message: attendanceActionErrorMessage(e, FALLBACK) };
      } finally {
        setBusy(false);
      }
    },
    [academyId],
  );

  const cancel = useCallback(
    async (p: { lessonRecordId: string; date: string; via: LessonVia }): Promise<SimpleOutcome> => {
      setBusy(true);
      try {
        const res = await httpsCallable(getFirebaseFunctions(), "cancelLessonRecord")({ academyId, ...p });
        const d = res.data as { changed?: boolean; notification?: AttendanceNotifyResult | null };
        return { ok: true, changed: d.changed !== false, notification: d.notification ?? null };
      } catch (e) {
        return { ok: false, message: attendanceActionErrorMessage(e, FALLBACK) };
      } finally {
        setBusy(false);
      }
    },
    [academyId],
  );

  return { busy, record, update, cancel };
}

/** 회차 쓰기(충전·회차 기록 취소·원비 초기화) — 원장·출결·청구서 권한(초기화는 원생 관리 포함) */
export async function callStudentSessions(
  academyId: string,
  studentId: string,
  action: "charge" | "cancel_log" | "clear_tuition",
  extra: { count?: number; logId?: string } = {},
): Promise<{ ok: true; sessionBalance?: number } | { ok: false; message: string }> {
  try {
    const res = await httpsCallable(getFirebaseFunctions(), "updateStudentSessions")({ academyId, studentId, action, ...extra });
    return { ok: true, sessionBalance: (res.data as { sessionBalance?: number }).sessionBalance };
  } catch (e) {
    return { ok: false, message: attendanceActionErrorMessage(e, FALLBACK) };
  }
}

/** 학원 기본 납부 방식 저장 + 모든 원생 일괄 적용 */
export async function callApplyDefaultTuition(
  academyId: string,
  p: { type: "monthly_fixed" | "session_based"; dueDay?: number; amount?: number; weeklyCount?: number; price?: number },
): Promise<{ ok: true; appliedCount: number } | { ok: false; message: string }> {
  try {
    const res = await httpsCallable(getFirebaseFunctions(), "applyDefaultTuition")({ academyId, ...p });
    return { ok: true, appliedCount: (res.data as { appliedCount?: number }).appliedCount ?? 0 };
  } catch (e) {
    return { ok: false, message: attendanceActionErrorMessage(e, FALLBACK) };
  }
}

/** 개별 수업 기록 결과 문구 */
export function lessonRecordedMessage(
  name: string,
  timeLabel: string,
  status: "present" | "late",
  lateMinutes: number | undefined,
  out: Extract<RecordLessonOutcome, { ok: true }>,
): string {
  const what = status === "late" ? `수업 지각${lateMinutes ? ` ${lateMinutes}분` : ""}` : "수업 출석";
  const tail = out.billing === "session" ? " · 회차 −1" : out.billing === "extra" ? " · 추가 수업(회차 차감 없음)" : "";
  const arrival = out.arrivalCreated ? " 등원도 함께 기록했습니다." : "";
  return `${name} ${what}(${timeLabel})을 기록했습니다${tail}.${arrival}${describeNotifyResult(out.notification)}`;
}
