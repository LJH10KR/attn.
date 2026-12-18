import { collection, getDocs, orderBy, query, where } from "firebase/firestore";
import { classStatusOf, type ClassStatus } from "@/lib/academy/attendance-rules";
import {
  academyClassAttendancePath,
  academyClassCancellationsPath,
  academyLessonRecordsPath,
  academyStudentAttendanceRecordsPath,
  isAbsenceReason,
  type AbsenceReason,
} from "@/lib/firebase/attn-schema";
import { getFirebaseDb } from "@/lib/firebase/client-app";

/**
 * 학생 상세 출결 탭의 데이터 출처(2-I) — 등원 기록(학생 하위 `attendanceRecords`, 날짜당 1건)과
 * 반 출결(`attendance`, 날짜 × 반, `studentId ==` + 날짜 범위 — 인덱스 studentId ASC·date DESC).
 * 읽기 권한: `lessons.attendance`·`billing.invoices`(규칙, 출결 탭과 같음).
 */

/** 등원 기록 한 건(present = 등원, absent = 미등원) */
export type StudentAttendanceRow = {
  /** 서울 기준 YYYY-MM-DD */
  date: string;
  status: "present" | "absent";
  reason: AbsenceReason | null;
  note: string;
  recordedByRole: string;
  /** 3-D 키오스크로 등원한 기록의 기기 이름("키오스크 1") — 직원 기록·직원이 다시 쓴 기록은 빈 문자열 */
  kioskDeviceName: string;
  /** 결석 차감이 반영된 청구서(YYYY-MM) — 있으면 수정·삭제 잠금 */
  billedInvoicePeriod: string | null;
  /** 등원 시각(2-I 이후 기록만) */
  arrivedAtMs: number | null;
  /** 3-A 지난 날짜 정정·사유 바꾸기를 거친 기록 */
  corrected: boolean;
  /** 3-B 하원(★16 읽기만) — `leftAtMs` null = 시각 없음 */
  departed: boolean;
  leftAtMs: number | null;
};

/** 반 출결 한 건 */
export type StudentClassAttendanceRow = {
  date: string;
  classId: string;
  className: string;
  /** 3-B 지각 포함 */
  status: ClassStatus;
  lateMinutes: number | null;
  slots: { start: string; end: string }[];
  /** 3-A 수업 결석 사유·코멘트·정정 표시 */
  reason: AbsenceReason | null;
  comment: string;
  corrected: boolean;
  /** 3-C 이 기록으로 회차 1회를 차감함 */
  hasSessionDeduction: boolean;
  /** 3-C 미등원에 딸린 결석 — 미등원을 지우면 함께 지워짐 */
  withArrival: boolean;
};

/** 3-C 개별 수업 한 건(`lessonRecords`, `studentId ==` + 날짜 범위 — 색인 studentId ASC·date DESC) */
export type StudentLessonRow = {
  id: string;
  date: string;
  startTime: string;
  durationMinutes: number;
  status: "present" | "late";
  lateMinutes: number | null;
  memo: string;
  billing: "session" | "extra";
  hasSessionDeduction: boolean;
  corrected: boolean;
};

/** `from`~`to`(YYYY-MM-DD, 양 끝 포함) 기록, 최근 날짜부터 */
export async function loadStudentAttendance(
  academyId: string,
  studentId: string,
  range: { from: string; to: string },
): Promise<StudentAttendanceRow[]> {
  const snap = await getDocs(
    query(
      collection(getFirebaseDb(), academyStudentAttendanceRecordsPath(academyId, studentId)),
      where("date", ">=", range.from),
      where("date", "<=", range.to),
      orderBy("date", "desc"),
    ),
  );
  return snap.docs.map((d) => {
    const x = d.data();
    return {
      date: typeof x.date === "string" ? x.date : d.id,
      status: x.status === "absent" ? "absent" : "present",
      reason: isAbsenceReason(x.reason) ? x.reason : null,
      note: typeof x.note === "string" ? x.note : "",
      recordedByRole: typeof x.recordedByRole === "string" ? x.recordedByRole : "",
      kioskDeviceName: typeof x.kioskDeviceName === "string" ? x.kioskDeviceName : "",
      billedInvoicePeriod:
        typeof x.billedInvoicePeriod === "string" && x.billedInvoicePeriod ? x.billedInvoicePeriod : null,
      arrivedAtMs: x.arrivedAt && typeof x.arrivedAt.toMillis === "function" ? x.arrivedAt.toMillis() : null,
      corrected: x.correctedAt != null,
      departed: x.departed === true,
      leftAtMs: x.departed === true && x.leftAt && typeof x.leftAt.toMillis === "function" ? x.leftAt.toMillis() : null,
    };
  });
}

/** 3-B 그 달 휴강 한 건(학생 상세 출결 탭 — 읽기만) */
export type StudentCancellationRow = { date: string; classId: string; className: string };

/**
 * `from`~`to` 학원 휴강 중 이 원생 반(`classIds`)만 — `date` 범위 하나(자동 단일 필드 색인).
 * 읽기 권한: `lessons.attendance`·`billing.invoices`(규칙, 출결 탭과 같음).
 */
export async function loadClassCancellations(
  academyId: string,
  classIds: ReadonlySet<string>,
  range: { from: string; to: string },
): Promise<StudentCancellationRow[]> {
  if (classIds.size === 0) return [];
  const snap = await getDocs(
    query(
      collection(getFirebaseDb(), academyClassCancellationsPath(academyId)),
      where("date", ">=", range.from),
      where("date", "<=", range.to),
    ),
  );
  return snap.docs.flatMap((d) => {
    const x = d.data();
    if (typeof x.classId !== "string" || !classIds.has(x.classId) || typeof x.date !== "string") return [];
    return [{ date: x.date, classId: x.classId, className: typeof x.className === "string" && x.className ? x.className : "반" }];
  });
}

/** `from`~`to` 반 출결, 최근 날짜부터(같은 날은 반 이름순) */
export async function loadStudentClassAttendance(
  academyId: string,
  studentId: string,
  range: { from: string; to: string },
): Promise<StudentClassAttendanceRow[]> {
  const snap = await getDocs(
    query(
      collection(getFirebaseDb(), academyClassAttendancePath(academyId)),
      where("studentId", "==", studentId),
      where("date", ">=", range.from),
      where("date", "<=", range.to),
      orderBy("date", "desc"),
    ),
  );
  return snap.docs
    .map((d) => {
      const x = d.data();
      const slots = Array.isArray(x.slots)
        ? x.slots.flatMap((s: unknown) => {
            const o = s as { start?: unknown; end?: unknown } | null;
            return o && typeof o.start === "string" && typeof o.end === "string" ? [{ start: o.start, end: o.end }] : [];
          })
        : [];
      return {
        date: typeof x.date === "string" ? x.date : "",
        classId: typeof x.classId === "string" ? x.classId : "",
        className: typeof x.className === "string" && x.className ? x.className : "반",
        status: classStatusOf(x.status),
        lateMinutes: x.status === "late" && typeof x.lateMinutes === "number" ? x.lateMinutes : null,
        slots,
        reason: isAbsenceReason(x.reason) ? x.reason : null,
        comment: typeof x.comment === "string" ? x.comment : "",
        corrected: x.correctedAt != null,
        hasSessionDeduction: x.sessionDeduction != null,
        withArrival: x.status === "absent" && x.withArrival === true,
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date) || a.className.localeCompare(b.className, "ko"));
}

/**
 * 3-C 개별 수업, 최근 날짜부터(같은 날은 시작 시각순) — 읽기 권한: 출결·청구서 권한 또는 담당 선생님(규칙, `studentId ==` 조건 필수).
 * 색인: lessonRecords COLLECTION (studentId ASC, date DESC) — `firestore.indexes.json`.
 */
export async function loadStudentLessons(
  academyId: string,
  studentId: string,
  range: { from: string; to: string },
): Promise<StudentLessonRow[]> {
  const snap = await getDocs(
    query(
      collection(getFirebaseDb(), academyLessonRecordsPath(academyId)),
      where("studentId", "==", studentId),
      where("date", ">=", range.from),
      where("date", "<=", range.to),
      orderBy("date", "desc"),
    ),
  );
  return snap.docs
    .flatMap((d) => {
      const x = d.data();
      if (typeof x.date !== "string" || typeof x.startTime !== "string" || typeof x.durationMinutes !== "number") return [];
      const status: "present" | "late" = x.status === "late" ? "late" : "present";
      return [{
        id: d.id,
        date: x.date,
        startTime: x.startTime,
        durationMinutes: x.durationMinutes,
        status,
        lateMinutes: status === "late" && typeof x.lateMinutes === "number" ? x.lateMinutes : null,
        memo: typeof x.memo === "string" ? x.memo : "",
        billing: x.billing === "extra" ? ("extra" as const) : ("session" as const),
        hasSessionDeduction: x.sessionDeduction != null,
        corrected: x.correctedAt != null,
      }];
    })
    .sort((a, b) => b.date.localeCompare(a.date) || a.startTime.localeCompare(b.startTime));
}
