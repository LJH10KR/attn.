"use client";

import { httpsCallable } from "firebase/functions";
import { useCallback, useState } from "react";
import {
  attendanceActionErrorMessage,
  attendanceActionMessage,
  attendanceCancelMessage,
  describeNotifyResult,
  linkedAbsenceNote,
  type AttendanceActionResult,
  type AttendanceCancelResult,
  type DepartureResult,
} from "@/lib/academy/attendance-records";
import {
  ARRIVAL_STATUS_LABELS,
  CLASS_STATUS_LABELS,
  type AbsenceReason,
  type AttendanceStatus,
  type ClassStatus,
} from "@/lib/academy/attendance-rules";
import { getFirebaseFunctions } from "@/lib/firebase/client-app";

export type ArrivalVia = "teacher_my_classes" | "student_list" | "student_detail" | "class_detail" | "attendance_screen";
export type ClassVia = "teacher_my_classes" | "class_detail" | "attendance_screen";
/** 등원 취소 경로(2-J, 3-A: 원생 카드·원장 출결 화면) */
export type ArrivalCancelVia = "teacher_my_classes" | "student_detail" | "student_list" | "attendance_screen";

/**
 * 등원·반 출결 버튼 호출(2-I) — 한 번에 하나만 처리, 결과는 `onDone(message, ok, result)`로 화면에 넘긴다.
 * 3-A B1: 기록 함수에 항상 화면 날짜(`date`)를 보낸다 — 화면이 자정을 넘긴 채 열려 있으면 서버가 거부(새로고침 안내).
 * `busyKey`: `${studentId}:${classId|"arrival"}:${status|"arrive"|"cancel"}`
 */
export function useAttendanceActions(
  academyId: string | null,
  onDone: (message: string, ok: boolean, studentId: string, result: AttendanceActionResult | null) => void,
) {
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const markArrival = useCallback(
    async (
      studentId: string,
      status: AttendanceStatus,
      via: ArrivalVia,
      date: string,
      studentName?: string,
      /** 3-C 미등원 창에서 고른 사유·"그날 수업도 결석으로 기록" */
      opts?: { reason?: AbsenceReason; classAbsences?: boolean },
    ): Promise<string | null> => {
      if (!academyId) return "학원 정보를 찾을 수 없습니다.";
      setBusyKey(`${studentId}:arrival:${status}`);
      const label = ARRIVAL_STATUS_LABELS[status];
      const who = studentName ? `${studentName} ` : "";
      try {
        const res = await httpsCallable(getFirebaseFunctions(), "recordStudentArrival")({
          academyId,
          studentId,
          status,
          via,
          date,
          ...(status === "absent" && opts?.reason ? { reason: opts.reason } : {}),
          ...(status === "absent" && opts?.classAbsences ? { classAbsences: true } : {}),
        });
        const data = res.data as AttendanceActionResult;
        onDone(`${who}${attendanceActionMessage(label, data)}${linkedAbsenceNote(data)}`, true, studentId, data);
        return null;
      } catch (e) {
        const message = attendanceActionErrorMessage(e);
        onDone(message, false, studentId, null);
        return message;
      } finally {
        setBusyKey(null);
      }
    },
    [academyId, onDone],
  );

  const markClass = useCallback(
    async (
      classId: string,
      className: string,
      studentId: string,
      status: ClassStatus,
      via: ClassVia,
      date: string,
      studentName?: string,
      /** 3-B 지각일 때만(1~180) */
      lateMinutes?: number,
    ) => {
      if (!academyId) return;
      setBusyKey(`${studentId}:${classId}:${status}`);
      const label = `${className} ${CLASS_STATUS_LABELS[status]}${status === "late" && lateMinutes ? ` ${lateMinutes}분` : ""}`;
      const who = studentName ? `${studentName} ` : "";
      try {
        const res = await httpsCallable(getFirebaseFunctions(), "recordClassAttendance")({
          academyId,
          classId,
          studentId,
          status,
          via,
          date,
          ...(status === "late" ? { lateMinutes } : {}),
        });
        const data = res.data as AttendanceActionResult;
        const text = data.minutesOnly
          ? `${className} 지각 시간을 ${data.lateMinutes ?? lateMinutes}분으로 바꿨습니다. 학부모 알림은 가지 않습니다.`
          : attendanceActionMessage(label, data);
        onDone(`${who}${text}`, true, studentId, data);
      } catch (e) {
        onDone(attendanceActionErrorMessage(e), false, studentId, null);
      } finally {
        setBusyKey(null);
      }
    },
    [academyId, onDone],
  );

  /**
   * 반 출석·결석 취소(2-J) — 확인 창이 부른다. 성공하면 `onDone`으로 결과 문구를 넘기고 null,
   * 실패하면 확인 창 안에 보여 줄 문구를 돌려준다(창은 열린 채).
   */
  const cancelClass = useCallback(
    async (params: {
      classId: string;
      className: string;
      studentId: string;
      status: ClassStatus;
      date: string;
      via: ClassVia;
      studentName?: string;
    }): Promise<string | null> => {
      if (!academyId) return "학원 정보를 찾을 수 없습니다.";
      const { classId, className, studentId, status, date, via, studentName } = params;
      setBusyKey(`${studentId}:${classId}:cancel`);
      const who = studentName ? `${studentName} ` : "";
      try {
        const res = await httpsCallable(getFirebaseFunctions(), "cancelClassAttendance")({
          academyId,
          classId,
          studentId,
          date,
          via,
        });
        const data = res.data as AttendanceCancelResult;
        const label = `${className} ${CLASS_STATUS_LABELS[data.cancelled ?? status]}`;
        onDone(`${who}${attendanceCancelMessage(label, data)}`, true, studentId, null);
        return null;
      } catch (e) {
        return attendanceActionErrorMessage(e, CANCEL_FALLBACK);
      } finally {
        setBusyKey(null);
      }
    },
    [academyId, onDone],
  );

  /** 등원·미등원 기록 취소(2-J) — `cancelClass`와 같은 방식 */
  const cancelArrival = useCallback(
    async (params: {
      studentId: string;
      status: AttendanceStatus;
      date: string;
      via: ArrivalCancelVia;
      studentName?: string;
    }): Promise<string | null> => {
      if (!academyId) return "학원 정보를 찾을 수 없습니다.";
      const { studentId, status, date, via, studentName } = params;
      setBusyKey(`${studentId}:arrival:cancel`);
      const who = studentName ? `${studentName} ` : "";
      try {
        const res = await httpsCallable(getFirebaseFunctions(), "cancelStudentArrival")({
          academyId,
          studentId,
          date,
          via,
        });
        const data = res.data as AttendanceCancelResult;
        const label = ARRIVAL_STATUS_LABELS[data.cancelled === "absent" || (!data.cancelled && status === "absent") ? "absent" : "present"];
        onDone(`${who}${attendanceCancelMessage(label, data)}`, true, studentId, null);
        return null;
      } catch (e) {
        return attendanceActionErrorMessage(e, CANCEL_FALLBACK);
      } finally {
        setBusyKey(null);
      }
    },
    [academyId, onDone],
  );

  /** 3-B 오늘 하원(H2·H3) — 이미 하원이면 서버 문구("이미 하원 처리되었습니다.") */
  const markDeparture = useCallback(
    async (studentId: string, via: DepartureVia, date: string, studentName?: string) => {
      if (!academyId) return;
      setBusyKey(`${studentId}:departure:record`);
      const who = studentName ? `${studentName} ` : "";
      try {
        const res = await httpsCallable(getFirebaseFunctions(), "recordStudentDeparture")({
          academyId,
          studentId,
          via,
          date,
        });
        const data = res.data as DepartureResult;
        const text = data.changed === false
          ? data.message || "이미 하원 처리되었습니다."
          : `하원으로 기록했습니다.${describeNotifyResult(data.notification ?? null)}`;
        onDone(`${who}${text}`, true, studentId, null);
      } catch (e) {
        onDone(attendanceActionErrorMessage(e), false, studentId, null);
      } finally {
        setBusyKey(null);
      }
    },
    [academyId, onDone],
  );

  /** 3-B 오늘 하원 기록 취소(정정 알림) — `cancelClass`와 같은 방식 */
  const cancelDeparture = useCallback(
    async (params: { studentId: string; date: string; via: DepartureVia; studentName?: string }): Promise<string | null> => {
      if (!academyId) return "학원 정보를 찾을 수 없습니다.";
      const { studentId, date, via, studentName } = params;
      setBusyKey(`${studentId}:departure:cancel`);
      const who = studentName ? `${studentName} ` : "";
      try {
        const res = await httpsCallable(getFirebaseFunctions(), "cancelStudentDeparture")({
          academyId,
          studentId,
          date,
          via,
        });
        const data = res.data as AttendanceCancelResult;
        onDone(`${who}${attendanceCancelMessage("하원", data)}`, true, studentId, null);
        return null;
      } catch (e) {
        return attendanceActionErrorMessage(e, CANCEL_FALLBACK);
      } finally {
        setBusyKey(null);
      }
    },
    [academyId, onDone],
  );

  return { busyKey, markArrival, markClass, cancelClass, cancelArrival, markDeparture, cancelDeparture };
}

/** 3-B 하원 경로(서버 `DEPARTURE_VIA`) */
export type DepartureVia = "teacher_my_classes" | "attendance_screen";

const CANCEL_FALLBACK = "기록을 취소하지 못했습니다. 잠시 후 다시 시도해 주세요.";

export type RowBusy = "present" | "late" | "absent" | "arrive" | "cancel" | "depart" | "cancel_depart" | null;

/** `useAttendanceActions().busyKey`(`학생:반|arrival|departure:상태`) → 이 줄의 처리 중 버튼 */
export function rowBusyFor(busyKey: string | null, studentId: string, classId: string): RowBusy {
  if (!busyKey) return null;
  if (busyKey === `${studentId}:arrival:cancel`) return "cancel";
  if (busyKey.startsWith(`${studentId}:arrival:`)) return "arrive";
  if (busyKey === `${studentId}:departure:record`) return "depart";
  if (busyKey === `${studentId}:departure:cancel`) return "cancel_depart";
  if (busyKey === `${studentId}:${classId}:cancel`) return "cancel";
  if (busyKey === `${studentId}:${classId}:present`) return "present";
  if (busyKey === `${studentId}:${classId}:late`) return "late";
  if (busyKey === `${studentId}:${classId}:absent`) return "absent";
  return null;
}
