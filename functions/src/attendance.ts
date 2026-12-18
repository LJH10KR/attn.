import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import {
  sendStudentAttendanceNotificationCore,
  type AttendanceNotifyOutcome,
  type AttendanceSender,
} from "./attendance-send-core";
import { actorHasPermission, resolveAcademyActor, type AcademyActor } from "./lib/academy-access";
import { correctionActorOf, staffDocRef, studentNameOf, writeCorrectionTx } from "./lib/attendance-corrections";
import {
  attendedCount,
  linkedCounts,
  createLinkedAbsencesTx,
  deleteLinkedAbsencesTx,
  readAbsenceTargetsTx,
  readDayClassDocsTx,
  splitLinked,
  type AbsenceTarget,
  type DayClassDoc,
} from "./attendance-linked";
import {
  deductionLedgerId as deductionLedgerIdOf,
  ledgerActionFor,
  readLedgerLogs,
  SessionLedgerTx,
  type LedgerActor,
} from "./lib/session-ledger";
import {
  arrivalAbsentClassRecordsMessage,
  classAbsenceReason,
  isAbsenceReason,
  type AbsenceReason,
  ARRIVAL_CANCEL_REASON_LOCKED_MESSAGE,
  arrivalCancelBlock,
  arrivalCancelClassRecordsMessage,
  arrivalCancelPushBody,
  arrivalPushBody,
  arrivalTransition,
  CANCEL_NOT_TODAY_MESSAGE,
  classCancelPushBody,
  classAttendanceBlock,
  classAttendanceDocId,
  classCancellationDocId,
  classPushBody,
  classStatusOf,
  BATCH_LATE_ROW_MESSAGE,
  CLASS_ATTENDANCE_BLOCK_MESSAGES,
  departureLockTodayMessage,
  isLateMinutes,
  LATE_MINUTES_MESSAGE,
  RECORD_NOT_TODAY_MESSAGE,
  reasonForStatus,
  seoulDateString,
  slotsOnWeekday,
  weekdayOfDate,
  type ArrivalSnapshot,
  type AttendanceStatus,
  type ClassStatus,
  type SessionUnitRecord,
} from "./lib/attendance-rules";
import { isClassStatus } from "./lib/class-teachers";
import { readSchedule } from "./lib/class-schedule";
import { readUidList } from "./lib/parent-recipients";
import { isActiveStudent } from "./lib/student-profile";

/**
 * 2-I 등원·반 출결 — 결정 `docs/stage2-handoff/2-I-decisions.md`, 계획 `2-I-plan.md`.
 * - 등원 기록: `students/{sid}/attendanceRecords/{date}`(present=등원, absent=미등원, 원비 차감 근거)
 * - 반 출결: `attendance/{date}_{classId}_{studentId}`(present=출석, absent=결석)
 * 알림은 상태가 실제로 바뀔 때만 보낸다(같은 상태 다시 누르기 = 기록·알림 그대로).
 */

/** 기록용 경로 — 권한·조건 판단에는 쓰지 않는다(3-A: 원장 출결 화면 `attendance_screen`, 일괄은 서버 내부 `attendance_batch`) */
const ARRIVAL_VIA = ["teacher_my_classes", "student_list", "student_detail", "class_detail", "attendance_screen"] as const;
const CLASS_VIA = ["teacher_my_classes", "class_detail", "attendance_screen"] as const;
/** 2-J 취소 경로(3-A: 원생 카드 `student_list`, 원장 출결 화면) */
const ARRIVAL_CANCEL_VIA = ["teacher_my_classes", "student_detail", "student_list", "attendance_screen"] as const;
const CLASS_CANCEL_VIA = ["teacher_my_classes", "class_detail", "attendance_screen"] as const;
export type AttendanceVia =
  | (typeof ARRIVAL_VIA)[number]
  | (typeof CLASS_VIA)[number]
  | "kiosk"
  | "absence_period"
  | "attendance_batch";

/** 오늘 반 출결 경로 → 정정 이력 경로(★2 지각 분만 바꾸기) */
function classCorrectionVia(
  via: AttendanceVia,
): "teacher_my_classes" | "class_detail" | "attendance_screen" | "attendance_batch" {
  return via === "teacher_my_classes" || via === "class_detail" || via === "attendance_batch" ? via : "attendance_screen";
}

export function parseVia<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "string" && (allowed as readonly string[]).includes(raw)) return raw as T;
  throw new HttpsError("invalid-argument", "요청 경로가 올바르지 않습니다.");
}

export function requireId(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.includes("/")) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  return s;
}

/**
 * 오늘 기록 함수의 선택 입력 날짜(3-A B1) — 주면 서울 오늘과 같아야 한다.
 * 화면이 자정을 넘긴 채 열려 있으면 화면 날짜(D)와 서버 오늘(D+1)이 달라 기록이 엉뚱한 날에 들어가는 것을 막는다.
 */
export function assertRecordDate(raw: unknown, today: string): void {
  if (raw === undefined || raw === null) return;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  }
  if (raw !== today) throw new HttpsError("failed-precondition", RECORD_NOT_TODAY_MESSAGE);
}

/** 취소 요청의 날짜(2-J ★2) — 형식이 틀리면 invalid-argument, 서울 오늘이 아니면 거부 */
function requireTodayDate(raw: unknown, today: string): string {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  }
  if (raw !== today) throw new HttpsError("failed-precondition", CANCEL_NOT_TODAY_MESSAGE);
  return raw;
}

export function parseStatus(raw: unknown): AttendanceStatus {
  if (raw === "present" || raw === "absent") return raw;
  throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
}

/**
 * 반 출결 상태 + 지각 분(3-B B1) — 지각이면 분(1~180 정수)이 꼭 있어야 하고, 다른 상태에는 분을 받지 않는다.
 */
export function parseClassStatusInput(
  rawStatus: unknown,
  rawMinutes: unknown,
): { status: ClassStatus; lateMinutes: number | null } {
  if (rawStatus === "late") {
    if (!isLateMinutes(rawMinutes)) throw new HttpsError("invalid-argument", LATE_MINUTES_MESSAGE);
    return { status: "late", lateMinutes: rawMinutes };
  }
  if (rawMinutes !== undefined && rawMinutes !== null) {
    throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  }
  return { status: parseStatus(rawStatus), lateMinutes: null };
}

/** 휴강 문서(3-B) — `classCancellations/{date}_{classId}` */
export function classCancellationRef(db: admin.firestore.Firestore, academyId: string, date: string, classId: string) {
  return db.doc(`academies/${academyId}/classCancellations/${classCancellationDocId(date, classId)}`);
}

export function arrivalRecordRef(
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
  date: string,
) {
  return db.doc(`academies/${academyId}/students/${studentId}/attendanceRecords/${date}`);
}

export function classAttendanceCol(db: admin.firestore.Firestore, academyId: string) {
  return db.collection(`academies/${academyId}/attendance`);
}

/** 그날(들) 반 출결 기록 수 — 등원→미등원·기간 결석·기록 삭제 판단(트랜잭션 안에서도 사용) */
export function classAttendanceOnDatesQuery(
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
  dates: readonly string[],
) {
  const col = classAttendanceCol(db, academyId).where("studentId", "==", studentId);
  return dates.length === 1 ? col.where("date", "==", dates[0]) : col.where("date", "in", [...dates]);
}

export function isBilledRecord(data: FirebaseFirestore.DocumentData | undefined): boolean {
  return typeof data?.billedInvoicePeriod === "string" && data.billedInvoicePeriod.length > 0;
}

export function arrivalSnapshotOf(snap: FirebaseFirestore.DocumentSnapshot): ArrivalSnapshot {
  if (!snap.exists) return null;
  return {
    status: snap.get("status") === "absent" ? "absent" : "present",
    billed: isBilledRecord(snap.data()),
    departed: snap.get("departed") === true,
  };
}

/** 미등원·삭제로 바뀔 때 함께 지우는 하원 필드(3-B ★5 — 하원이 있으면 먼저 거부하므로 방어용) */
export const DEPARTURE_FIELDS_DELETE = {
  departed: FieldValue.delete(),
  leftAt: FieldValue.delete(),
  leftAtManual: FieldValue.delete(),
  leftByUid: FieldValue.delete(),
  leftByRole: FieldValue.delete(),
  leftSource: FieldValue.delete(),
  leftVia: FieldValue.delete(),
  leftKioskDeviceId: FieldValue.delete(),
  leftKioskDeviceName: FieldValue.delete(),
} as const;

/**
 * 등원 기록의 키오스크 기기(3-D) — 기록자(`recordedBy…`)를 덮어쓰는 쓰기는 이 필드도 함께 맞춘다:
 * 키오스크면 기기, 아니면 지움(merge 쓰기라 키오스크가 쓴 값이 직원 기록에 남아 "키오스크 · 키오스크 1"로 잘못 보이지 않게, P4).
 */
export function arrivalDeviceFields(sender: { device?: { id: string; name: string } }) {
  return sender.device
    ? { kioskDeviceId: sender.device.id, kioskDeviceName: sender.device.name }
    : { kioskDeviceId: FieldValue.delete(), kioskDeviceName: FieldValue.delete() };
}

function formatDateLabel(dateStr: string): string {
  const [, m, d] = dateStr.split("-").map(Number);
  return `${m}월 ${d}일`;
}

export function billedLockError(dates: string[], period: string): HttpsError {
  const [, m] = period.split("-").map(Number);
  return new HttpsError(
    "failed-precondition",
    `${dates.map(formatDateLabel).join(", ")} 기록은 ${m}월 청구서 결석 차감에 반영되어 있어 변경할 수 없습니다. ` +
      "청구서에서 해당 차감을 먼저 삭제해 주세요.",
  );
}

/**
 * 3-C ★4 반 출결 한 건의 회차 차감·되돌림(트랜잭션 안, 모든 읽기 뒤) — 원본 문서에 합칠 `sessionDeduction` 필드를 돌려준다.
 * `next`가 null(기록 지우기)이면 되돌림만 하고 필드는 쓸 일이 없다.
 */
export function applyClassLedger(
  tx: FirebaseFirestore.Transaction,
  db: admin.firestore.Firestore,
  p: {
    academyId: string;
    studentId: string;
    date: string;
    classId: string;
    className: string;
    recordPath: string;
    prevData: FirebaseFirestore.DocumentData | undefined;
    prev: SessionUnitRecord;
    next: SessionUnitRecord;
    studentData: FirebaseFirestore.DocumentData | undefined;
    logs: ReadonlyMap<string, boolean>;
    actor: LedgerActor;
  },
): Record<string, unknown> {
  const { action, ledgerId } = ledgerActionFor({
    prevData: p.prevData, prev: p.prev, next: p.next, studentData: p.studentData,
  });
  if (action === "none" || action === "keep") return {};
  const ledger = new SessionLedgerTx(db, tx, p.academyId, p.studentId, p.studentData, p.actor);
  let field: Record<string, unknown>;
  if (action === "revert") {
    ledger.revert(ledgerId!, p.logs.get(ledgerId!) === true, p.date);
    field = { sessionDeduction: FieldValue.delete() };
  } else {
    field = {
      sessionDeduction: ledger.deduct({
        source: "class_attendance", lessonDate: p.date, classId: p.classId, className: p.className, sourcePath: p.recordPath,
      }),
    };
  }
  ledger.commit();
  return field;
}

/** 처리한 사람 → 기록자 역할(원장 = academy_dashboard, 활성 직원 = teacher_dashboard — 지금과 같음) */
export function senderForActor(actor: { kind: "owner" | "staff"; uid: string }): AttendanceSender {
  return actor.kind === "owner"
    ? { role: "owner", actorUid: actor.uid, source: "academy_dashboard" }
    : { role: "teacher", actorUid: actor.uid, source: "teacher_dashboard" };
}

function studentName(data: Record<string, unknown>): string {
  return typeof data.name === "string" && data.name ? data.name : "학생";
}

type ArrivalMode = "button" | "kiosk";

export type ArrivalResult = {
  /** 기록 상태가 바뀌었는지 */
  changed: boolean;
  /** 차감 잠금으로 기록을 그대로 둔 키오스크 체크인(알림은 보냄, ★8) */
  billedKept: boolean;
  /** 처리 뒤(또는 그대로인) 상태 */
  status: AttendanceStatus;
  /** 3-C C2-b: 미등원과 함께 만든 반 결석 수 */
  classAbsences?: number;
  /** 3-C P1: 미등원 → 등원으로 바꾸며 지운 딸린 결석 수 */
  removedClassAbsences?: number;
};

/**
 * 등원 기록 쓰기(트랜잭션) — 버튼·키오스크 공용.
 * - button: 같은 상태 그대로, 차감 잠금이면 거부, 등원→미등원은 그날 반 출석·지각 0건일 때만(3-C ★22)
 * - kiosk: 이미 등원이면 그대로, 차감 잠금이면 기록 그대로(알림은 호출한 쪽이 보냄)
 * 3-A ★3·B3: 문서 전체를 덮지 않고 부분 갱신 — 메모(`note`)·정정 표시는 유지, 등원이면 사유를 지우고
 * 미등원이면 사유 "기타"(이전 사유가 있으면 유지 — 3-C: 고른 사유가 있으면 그 사유) + 등원 시각(`arrivedAt`·`arrivedAtManual`)을 지운다.
 * 3-C: 미등원 + `classAbsences`면 그날 수업 있는 반마다 결석(딸린 결석, C2-b ★24),
 * 미등원 → 등원이면 딸린 결석을 지우고 회차를 되돌린다(P1). 반 결석 알림은 없다.
 */
export async function writeArrival(
  db: admin.firestore.Firestore,
  params: {
    academyId: string;
    studentId: string;
    status: AttendanceStatus;
    sender: AttendanceSender;
    via: AttendanceVia;
    mode: ArrivalMode;
    date: string;
    /** 3-C 미등원 사유(창에서 고름, 없으면 지금처럼) */
    reason?: AbsenceReason;
    /** 3-C C2-b "그날 수업도 결석으로 기록" */
    classAbsences?: boolean;
  },
): Promise<ArrivalResult> {
  const { academyId, studentId, status, sender, via, mode, date } = params;
  const ref = arrivalRecordRef(db, academyId, studentId, date);
  const studentRef = db.doc(`academies/${academyId}/students/${studentId}`);

  return db.runTransaction(async (tx) => {
    const [snap, studentSnap] = await tx.getAll(ref, studentRef);
    const prev = arrivalSnapshotOf(snap!);

    if (mode === "kiosk") {
      if (prev?.status === "present") return { changed: false, billedKept: false, status: "present" };
      if (prev?.billed) return { changed: false, billedKept: true, status: prev.status };
    }

    // 상태가 바뀔 때만 그날 반 출결을 본다(미등원으로 = 출석·지각 수, 미등원에서 = 딸린 결석) — 읽기는 쓰기보다 먼저
    const changing = !prev || prev.status !== status;
    const dayDocs: DayClassDoc[] =
      changing && (status === "absent" || prev?.status === "absent")
        ? await readDayClassDocsTx(tx, db, academyId, studentId, [date])
        : [];
    const attended = status === "absent" ? attendedCount(dayDocs) : 0;
    const transition = arrivalTransition(prev, status, attended);
    if (transition === "unchanged") return { changed: false, billedKept: false, status };
    if (transition === "billed") throw billedLockError([date], snap!.get("billedInvoicePeriod") as string);
    if (transition === "has_class_records") {
      throw new HttpsError("failed-precondition", arrivalAbsentClassRecordsMessage(attended));
    }
    if (transition === "has_departure") throw new HttpsError("failed-precondition", departureLockTodayMessage(false));

    const studentData = studentSnap!.exists ? studentSnap!.data()! : null;
    // P1 미등원 → 등원: 딸린 결석을 지우고 되돌림
    const linked = studentData && status === "present" && prev?.status === "absent" ? splitLinked(dayDocs).linked : [];
    const reason = status === "absent" ? params.reason ?? reasonForStatus(status, snap!.get("reason")) : null;
    const targets: AbsenceTarget[] =
      studentData && status === "absent" && params.classAbsences === true
        ? await readAbsenceTargetsTx(tx, db, academyId, studentData, [date], dayDocs)
        : [];
    const logs = await readLedgerLogs(tx, db, academyId, studentId, linked.map((d) => d.ledgerId));

    let created = 0;
    let removed = 0;
    if (studentData && (linked.length > 0 || targets.length > 0)) {
      const ledger = new SessionLedgerTx(db, tx, academyId, studentId, studentData, {
        uid: sender.actorUid, role: sender.role, via,
      });
      removed = deleteLinkedAbsencesTx(tx, db, ledger, { academyId, studentId, docs: linked, logs, correction: null });
      created = createLinkedAbsencesTx(tx, db, ledger, {
        academyId, studentId, studentData, targets, reason: reason ?? "general",
        writer: { uid: sender.actorUid, role: sender.role, source: sender.source },
        correction: null,
      });
      ledger.commit();
    }

    tx.set(
      ref,
      {
        date,
        status,
        reason: reason ?? FieldValue.delete(),
        arrivedAt: status === "present" ? FieldValue.serverTimestamp() : FieldValue.delete(),
        arrivedAtManual: FieldValue.delete(),
        ...(status === "absent" ? DEPARTURE_FIELDS_DELETE : {}),
        academyId,
        studentId,
        recordedByUid: sender.actorUid,
        recordedByRole: sender.role,
        source: sender.source,
        ...arrivalDeviceFields(sender),
        via,
        statusChangedAt: FieldValue.serverTimestamp(),
        ...(snap!.exists && snap!.get("createdAt") ? {} : { createdAt: FieldValue.serverTimestamp() }),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return { changed: true, billedKept: false, status, classAbsences: created, removedClassAbsences: removed };
  });
}

/** 등원·미등원 알림(상태가 바뀐 경우·키오스크 차감 잠금) */
export function sendArrivalNotification(
  db: admin.firestore.Firestore,
  params: {
    academyId: string;
    studentId: string;
    status: AttendanceStatus;
    sender: AttendanceSender;
    studentData: Record<string, unknown>;
    date: string;
    /** 3-C 미등원 사유(알림 기록용, 없으면 기타) */
    reason?: AbsenceReason;
  },
): Promise<AttendanceNotifyOutcome> {
  const { academyId, studentId, status, sender, studentData, date } = params;
  return sendStudentAttendanceNotificationCore(db, {
    academyId,
    studentId,
    kind: status,
    sender,
    studentData,
    body: arrivalPushBody(studentName(studentData), status, new Date()),
    notify: { context: "arrival" },
    limit: "daily_change",
    date,
    ...(status === "absent" ? { reason: params.reason ?? "general" } : {}),
  });
}

/**
 * 등원 처리 권한 — 원장, 출결 권한 직원, 담당 선생님(학생 teacherUids). 학생 문서가 없으면 not-found.
 * 반환: 학생 데이터와 처리한 사람
 */
export async function assertArrivalAccess(
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
  callerUid: string,
  /** 거부 문구의 동작(3-B 하원은 "하원 처리") */
  what = "등원 처리",
): Promise<{ studentData: Record<string, unknown>; sender: AttendanceSender }> {
  const studentSnap = await db.doc(`academies/${academyId}/students/${studentId}`).get();
  if (!studentSnap.exists) throw new HttpsError("not-found", "학생을 찾을 수 없습니다.");
  const studentData = studentSnap.data() as Record<string, unknown>;
  const actor = await resolveAcademyActor(db, academyId, callerUid);
  if (!actor) throw new HttpsError("permission-denied", `${what.replace(" 처리", "")}을 기록할 권한이 없습니다.`);
  if (
    actor.kind === "staff" &&
    !actorHasPermission(actor, "lessons.attendance") &&
    !readUidList(studentData.teacherUids).includes(callerUid)
  ) {
    throw new HttpsError("permission-denied", `담당 반 학생만 ${what}할 수 있습니다.`);
  }
  if (!isActiveStudent(studentData)) {
    throw new HttpsError("failed-precondition", "재원 중인 원생만 출결을 기록할 수 있습니다.");
  }
  return { studentData, sender: senderForActor(actor) };
}

export type RecordOutcome = {
  ok: true;
  status: AttendanceStatus | ClassStatus;
  changed: boolean;
  notification: AttendanceNotifyOutcome | null;
  /** 3-B 지각 분(반 출결 late) */
  lateMinutes?: number | null;
  /** 3-B ★2 — 지각 분만 바꿈(알림 없음, 정정 이력) */
  minutesOnly?: boolean;
  /** 3-C C2-b 미등원과 함께 만든 반 결석 수 / P1 등원으로 바꾸며 지운 딸린 결석 수 */
  classAbsences?: number;
  removedClassAbsences?: number;
};

/** 3-C 미등원 사유 입력(선택) — 미등원일 때만 */
export function parseArrivalReason(raw: unknown, status: AttendanceStatus): AbsenceReason | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isAbsenceReason(raw) || status !== "absent") throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  return raw;
}

/** 3-C C2-b 체크 입력(선택, 없으면 false — 옛 앱 그대로) */
export function parseClassAbsencesFlag(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== "boolean") throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  return raw;
}

/**
 * 오늘 등원/미등원 처리 — `recordStudentArrival`·일괄(`recordAttendanceBatch`) 공용.
 * `date`는 화면이 본 날짜(B1) — 서울 오늘이 아니면 거부한다(일괄은 항상 넘김).
 */
export async function recordArrivalCore(
  db: admin.firestore.Firestore,
  params: {
    academyId: string;
    studentId: string;
    status: AttendanceStatus;
    via: AttendanceVia;
    callerUid: string;
    date?: unknown;
    reason?: AbsenceReason;
    classAbsences?: boolean;
  },
): Promise<RecordOutcome> {
  const { academyId, studentId, status, via, callerUid, reason, classAbsences } = params;
  const date = seoulDateString();
  assertRecordDate(params.date, date);
  const { studentData, sender } = await assertArrivalAccess(db, academyId, studentId, callerUid);
  const result = await writeArrival(db, {
    academyId, studentId, status, sender, via, mode: "button", date, reason, classAbsences,
  });
  if (!result.changed) return { ok: true, status, changed: false, notification: null };
  const notification = await sendArrivalNotification(db, { academyId, studentId, status, sender, studentData, date, reason });
  return {
    ok: true, status, changed: true, notification,
    ...linkedCounts(result.classAbsences ?? 0, result.removedClassAbsences ?? 0),
  };
}

/** 원장·출결 권한 직원·담당 선생님 — 오늘 등원/미등원(선택 입력 `date` = 화면 날짜, B1) */
export const recordStudentArrival = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const studentId = requireId(data.studentId);
  const status = parseStatus(data.status);
  const via = parseVia(data.via, ARRIVAL_VIA, "student_detail");
  const reason = parseArrivalReason(data.reason, status);
  const classAbsences = parseClassAbsencesFlag(data.classAbsences);
  return recordArrivalCore(admin.firestore(), {
    academyId,
    studentId,
    status,
    via,
    callerUid: request.auth.uid,
    date: data.date,
    reason,
    classAbsences,
  });
});

/**
 * 오늘 반 출석/결석 처리 — `recordClassAttendance`·일괄 공용. `actor`는 호출한 쪽이 `resolveAcademyActor`로 구한 값.
 * - A11: 그 반 선생님 확인은 트랜잭션 안에서 읽은 반 문서로(확인 직후 선생님에서 빠지는 경합 없음).
 * - ★3: 부분 갱신 — 코멘트·정정 표시 유지, 출석이면 사유를 지우고 결석이면 사유 "기타"(이전 결석 사유가 있으면 유지).
 */
export async function recordClassCore(
  db: admin.firestore.Firestore,
  params: {
    actor: AcademyActor;
    academyId: string;
    classId: string;
    studentId: string;
    status: ClassStatus;
    /** 지각일 때만(1~180, 호출한 쪽이 검사) */
    lateMinutes?: number | null;
    via: AttendanceVia;
    date?: unknown;
    /** 일괄(★3·R2): 지각으로 기록된 줄은 트랜잭션 안에서 판단해 건너뜀 */
    skipLate?: boolean;
  },
): Promise<RecordOutcome> {
  const { actor, academyId, classId, studentId, status, via } = params;
  const lateMinutes = status === "late" ? params.lateMinutes ?? null : null;
  const canAll = actor.kind === "owner" || actorHasPermission(actor, "lessons.attendance");
  const sender = senderForActor(actor);
  const date = seoulDateString();
  assertRecordDate(params.date, date);
  const weekday = weekdayOfDate(date);
  const classRef = db.doc(`academies/${academyId}/classes/${classId}`);
  const studentRef = db.doc(`academies/${academyId}/students/${studentId}`);
  const recordRef = classAttendanceCol(db, academyId).doc(classAttendanceDocId(date, classId, studentId));

  const staffRef = actor.kind === "staff" ? staffDocRef(db, academyId, actor.uid) : null;

  const outcome = await db.runTransaction(async (tx) => {
    const [studentSnap, clsSnap, arrivalSnap, recordSnap, cancelSnap, staffSnap] = await tx.getAll(
      studentRef,
      classRef,
      arrivalRecordRef(db, academyId, studentId, date),
      recordRef,
      classCancellationRef(db, academyId, date, classId),
      ...(staffRef ? [staffRef] : []),
    );
    if (!clsSnap!.exists) throw new HttpsError("not-found", "반을 찾을 수 없습니다.");
    if (!canAll && !readUidList(clsSnap!.get("teacherUids")).includes(actor.uid)) {
      throw new HttpsError("permission-denied", "이 반 출결을 기록할 권한이 없습니다.");
    }
    if (!studentSnap!.exists) throw new HttpsError("not-found", "학생을 찾을 수 없습니다.");
    const student = studentSnap!.data() as Record<string, unknown>;
    const cls = clsSnap!.data() as Record<string, unknown>;
    const slots = slotsOnWeekday(readSchedule(cls.schedule), weekday);
    const arrival = arrivalSnapshotOf(arrivalSnap!);
    const block = classAttendanceBlock({
      studentActive: isActiveStudent(student),
      isMember: readUidList(student.classIds).includes(classId),
      classEnded: isClassStatus(cls.status) && cls.status === "ended",
      hasLessonToday: slots.length > 0,
      arrival,
      classCancelled: cancelSnap!.exists,
      next: status,
    });
    if (block) throw new HttpsError("failed-precondition", CLASS_ATTENDANCE_BLOCK_MESSAGES[block]);
    // 3-C ★21 미등원 날의 결석 = 미등원에 딸린 결석(사유 기본 = 미등원 사유)
    const absentDay = arrival?.status === "absent";
    const prevData = recordSnap!.exists ? recordSnap!.data() : undefined;
    const ledgerId = deductionLedgerIdOf(prevData);
    const logs = await readLedgerLogs(tx, db, academyId, studentId, [ledgerId]);

    const className = typeof cls.name === "string" && cls.name ? cls.name : "반";
    const slotTimes = slots.map((s) => ({ start: s.start, end: s.end }));
    const prevStatus = recordSnap!.exists ? classStatusOf(recordSnap!.get("status")) : null;
    if (params.skipLate && prevStatus === "late") {
      throw new HttpsError("failed-precondition", BATCH_LATE_ROW_MESSAGE);
    }
    const prevMinutes =
      recordSnap!.exists && typeof recordSnap!.get("lateMinutes") === "number"
        ? (recordSnap!.get("lateMinutes") as number)
        : null;
    if (prevStatus === status && (status !== "late" || prevMinutes === lateMinutes)) {
      return { changed: false as const, minutesOnly: false as const, student, className, slotTimes };
    }
    // ★2 지각 분만 바꿈 — 알림 없이 기록·정정 이력
    if (prevStatus === "late" && status === "late") {
      tx.update(recordRef, { lateMinutes, via, updatedAt: FieldValue.serverTimestamp() });
      const comment = recordSnap!.get("comment");
      const base = { reason: null, comment: typeof comment === "string" && comment ? comment : null };
      writeCorrectionTx(tx, db, {
        academyId, date, studentId, studentName: studentNameOf(student), classId, className,
        layer: "class", action: "update",
        before: { status: "late", ...base, lateMinutes: prevMinutes },
        after: { status: "late", ...base, lateMinutes },
        via: classCorrectionVia(via),
        by: correctionActorOf(actor, staffSnap ?? null),
      });
      return { changed: true as const, minutesOnly: true as const, student, className, slotTimes };
    }
    const prevReason = recordSnap!.exists ? recordSnap!.get("reason") : null;
    const reason =
      status === "late" || status === "present"
        ? null
        : absentDay
          ? classAbsenceReason(prevStatus === "absent" ? prevReason : null, arrivalSnap!.get("reason"))
          : reasonForStatus("absent", prevStatus === "absent" ? prevReason : null);
    // 3-C ★4 회차 — 같은 트랜잭션에서 차감·되돌림
    const deductionField = applyClassLedger(tx, db, {
      academyId, studentId, date, classId, className, recordPath: recordRef.path,
      prevData, prev: prevStatus ? { layer: "class", status: prevStatus, reason: typeof prevReason === "string" ? prevReason : null } : null,
      next: { layer: "class", status, reason },
      studentData: student, logs, actor: { uid: sender.actorUid, role: sender.role, via },
    });
    tx.set(
      recordRef,
      {
        academyId,
        date,
        classId,
        studentId,
        status,
        lateMinutes: status === "late" ? lateMinutes : FieldValue.delete(),
        reason: reason ?? FieldValue.delete(),
        ...(absentDay ? { withArrival: true } : status !== "absent" ? { withArrival: FieldValue.delete() } : {}),
        ...deductionField,
        className,
        slots: slotTimes,
        markedByUid: sender.actorUid,
        markedByRole: sender.role,
        source: sender.source,
        via,
        statusChangedAt: FieldValue.serverTimestamp(),
        ...(recordSnap!.exists && recordSnap!.get("createdAt") ? {} : { createdAt: FieldValue.serverTimestamp() }),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return { changed: true as const, minutesOnly: false as const, student, className, slotTimes };
  });

  if (!outcome.changed) return { ok: true, status, changed: false, notification: null, lateMinutes };
  if (outcome.minutesOnly) {
    return { ok: true, status, changed: true, notification: null, lateMinutes, minutesOnly: true };
  }
  const notification = await sendStudentAttendanceNotificationCore(db, {
    academyId,
    studentId,
    kind: status,
    sender,
    studentData: outcome.student,
    body: classPushBody(
      studentName(outcome.student), outcome.className, status, outcome.slotTimes, new Date(), lateMinutes,
    ),
    notify: { context: "class", classId, className: outcome.className },
    limit: "daily_change",
    date,
    lateMinutes,
  });
  return { ok: true, status, changed: true, notification, lateMinutes };
}

/** 원장·출결 권한 직원·그 반 선생님 — 오늘 반 출석/지각/결석(선택 입력 `date` = 화면 날짜, B1; 지각은 `lateMinutes`, 3-B) */
export const recordClassAttendance = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const callerUid = request.auth.uid;
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const classId = requireId(data.classId);
  const studentId = requireId(data.studentId);
  const { status, lateMinutes } = parseClassStatusInput(data.status, data.lateMinutes);
  const via = parseVia(data.via, CLASS_VIA, "class_detail");

  const db = admin.firestore();
  const actor = await resolveAcademyActor(db, academyId, callerUid);
  if (!actor) throw new HttpsError("permission-denied", "이 반 출결을 기록할 권한이 없습니다.");
  return recordClassCore(db, { actor, academyId, classId, studentId, status, lateMinutes, via, date: data.date });
});

/*
 * 2-J 출결 취소 — 결정 `docs/stage2-handoff/2-J-start.md`(J1~J3·확정 표), 계획 `2-J-plan.md` 1장.
 * - 오늘(서울)만(`date` 필수, ★2), 권한은 기록 함수와 같게, 권한 확인은 트랜잭션 안에서(★5).
 * - 취소는 기록 정정이라 반 출결 조건(종강·오늘 수업·재원·반 원생)을 다시 보지 않는다(★8).
 * - 기록이 없으면 `changed: false`(오류 아님). 기록은 알림 제한과 상관없이 먼저 지우고,
 *   정정 알림은 상태 바뀜 알림과 같은 키·하루 10회(`daily_change`)로 보낸다(J2).
 */

type CancelOutcome<S extends string = AttendanceStatus> =
  | { changed: false }
  | { changed: true; cancelled: S; student: Record<string, unknown> };

/** 원장·출결 권한 직원·그 반 선생님 — 오늘 반 출석/결석 기록 취소(문서 삭제 → 미처리) */
export const cancelClassAttendance = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const callerUid = request.auth.uid;
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const classId = requireId(data.classId);
  const studentId = requireId(data.studentId);
  const via = parseVia(data.via, CLASS_CANCEL_VIA, "class_detail");
  const date = requireTodayDate(data.date, seoulDateString());

  const db = admin.firestore();
  const actor = await resolveAcademyActor(db, academyId, callerUid);
  if (!actor) throw new HttpsError("permission-denied", "이 반 출결을 취소할 권한이 없습니다.");
  const sender = senderForActor(actor);
  const canAll = actor.kind === "owner" || actorHasPermission(actor, "lessons.attendance");

  const classRef = db.doc(`academies/${academyId}/classes/${classId}`);
  const studentRef = db.doc(`academies/${academyId}/students/${studentId}`);
  const recordRef = classAttendanceCol(db, academyId).doc(classAttendanceDocId(date, classId, studentId));

  const outcome = await db.runTransaction(async (tx): Promise<CancelOutcome<ClassStatus> & { className?: string }> => {
    const [clsSnap, studentSnap, recordSnap] = await tx.getAll(classRef, studentRef, recordRef);
    // 3-A: 그날 삭제된 반에 남은 기록은 원장·출결 권한만 취소(반 문서가 없으면 그 반 선생님을 알 수 없음)
    if (!clsSnap!.exists && !(canAll && recordSnap!.exists)) {
      throw new HttpsError("not-found", "반을 찾을 수 없습니다.");
    }
    if (!canAll && !readUidList(clsSnap!.get("teacherUids")).includes(callerUid)) {
      throw new HttpsError("permission-denied", "이 반 출결을 취소할 권한이 없습니다.");
    }
    if (!studentSnap!.exists) throw new HttpsError("not-found", "학생을 찾을 수 없습니다.");
    if (!recordSnap!.exists) return { changed: false };
    // 3-C ★4(2-J ★4 교체) — 회차 차감이 연결된 기록은 같은 트랜잭션에서 차감을 되돌린 뒤 삭제
    const prevData = recordSnap!.data();
    const ledgerId = deductionLedgerIdOf(prevData);
    const logs = await readLedgerLogs(tx, db, academyId, studentId, [ledgerId]);
    const cancelled = classStatusOf(recordSnap!.get("status"));
    const currentName = clsSnap!.get("name");
    const snapshotName = recordSnap!.get("className");
    const className =
      typeof currentName === "string" && currentName
        ? currentName
        : typeof snapshotName === "string" && snapshotName
          ? snapshotName
          : "반";
    const reasonRaw = recordSnap!.get("reason");
    applyClassLedger(tx, db, {
      academyId, studentId, date, classId, className, recordPath: recordRef.path, prevData,
      prev: { layer: "class", status: cancelled, reason: typeof reasonRaw === "string" ? reasonRaw : null },
      next: null,
      studentData: studentSnap!.data(), logs, actor: { uid: sender.actorUid, role: sender.role, via },
    });
    tx.delete(recordRef);
    return { changed: true, cancelled, student: studentSnap!.data() as Record<string, unknown>, className };
  });

  if (!outcome.changed) {
    return { ok: true as const, changed: false as const, cancelled: null, notification: null };
  }
  const className = outcome.className ?? "반";
  const notification = await sendStudentAttendanceNotificationCore(db, {
    academyId,
    studentId,
    kind: outcome.cancelled,
    sender,
    studentData: outcome.student,
    body: classCancelPushBody(studentName(outcome.student), className, outcome.cancelled, new Date()),
    notify: { context: "class", classId, className },
    limit: "daily_change",
    date,
    action: "cancel",
    via,
  });
  return { ok: true as const, changed: true as const, cancelled: outcome.cancelled, notification };
});

/** 원장·출결 권한 직원·담당 선생님 — 오늘 등원/미등원 기록 취소(문서 삭제 → 기록 없음) */
export const cancelStudentArrival = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const callerUid = request.auth.uid;
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const studentId = requireId(data.studentId);
  const via = parseVia(data.via, ARRIVAL_CANCEL_VIA, "student_detail");
  const date = requireTodayDate(data.date, seoulDateString());

  const db = admin.firestore();
  const actor = await resolveAcademyActor(db, academyId, callerUid);
  if (!actor) throw new HttpsError("permission-denied", "등원 기록을 취소할 권한이 없습니다.");
  const sender = senderForActor(actor);
  const canAll = actor.kind === "owner" || actorHasPermission(actor, "lessons.attendance");

  const studentRef = db.doc(`academies/${academyId}/students/${studentId}`);
  const ref = arrivalRecordRef(db, academyId, studentId, date);

  const outcome = await db.runTransaction(async (tx): Promise<CancelOutcome> => {
    const [studentSnap, snap] = await tx.getAll(studentRef, ref);
    if (!studentSnap!.exists) throw new HttpsError("not-found", "학생을 찾을 수 없습니다.");
    const student = studentSnap!.data() as Record<string, unknown>;
    if (!canAll && !readUidList(student.teacherUids).includes(callerUid)) {
      throw new HttpsError("permission-denied", "담당 반 학생만 등원 기록을 취소할 수 있습니다.");
    }
    if (!snap!.exists) return { changed: false };
    // 반 출결 기록 함수도 이 등원 문서를 읽으므로, 동시에 처리돼도 Firestore가 순서를 맞춘다
    const dayDocs = await readDayClassDocsTx(tx, db, academyId, studentId, [date]);
    const status: AttendanceStatus = snap!.get("status") === "absent" ? "absent" : "present";
    // 3-C ★23 미등원에 딸린 결석은 미등원과 함께 지운다(남은 수 = 딸리지 않은 기록)
    const { linked, others } = status === "absent" ? splitLinked(dayDocs) : { linked: [], others: dayDocs };
    const reasonRaw = snap!.get("reason");
    const block = arrivalCancelBlock({
      status,
      reason: typeof reasonRaw === "string" ? reasonRaw : null,
      billed: isBilledRecord(snap!.data()),
      classRecordCount: others.length,
      departed: snap!.get("departed") === true,
    });
    if (block === "has_class_records") {
      throw new HttpsError("failed-precondition", arrivalCancelClassRecordsMessage(others.length));
    }
    if (block === "has_departure") throw new HttpsError("failed-precondition", departureLockTodayMessage(true));
    if (block === "billed") throw billedLockError([date], snap!.get("billedInvoicePeriod") as string);
    if (block === "reason_locked") throw new HttpsError("failed-precondition", ARRIVAL_CANCEL_REASON_LOCKED_MESSAGE);
    if (linked.length > 0) {
      const logs = await readLedgerLogs(tx, db, academyId, studentId, linked.map((d) => d.ledgerId));
      const ledger = new SessionLedgerTx(db, tx, academyId, studentId, student, {
        uid: sender.actorUid, role: sender.role, via,
      });
      deleteLinkedAbsencesTx(tx, db, ledger, { academyId, studentId, docs: linked, logs, correction: null });
      ledger.commit();
    }
    tx.delete(ref);
    return { changed: true, cancelled: status, student };
  });

  if (!outcome.changed) {
    return { ok: true as const, changed: false as const, cancelled: null, notification: null };
  }
  const notification = await sendStudentAttendanceNotificationCore(db, {
    academyId,
    studentId,
    kind: outcome.cancelled,
    sender,
    studentData: outcome.student,
    body: arrivalCancelPushBody(studentName(outcome.student), outcome.cancelled, new Date()),
    notify: { context: "arrival" },
    limit: "daily_change",
    date,
    action: "cancel",
    via,
  });
  return { ok: true as const, changed: true as const, cancelled: outcome.cancelled, notification };
});
