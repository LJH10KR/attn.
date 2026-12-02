import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import {
  ARRIVAL_ABSENCE_CLASS_MAX,
  ARRIVAL_ABSENCE_CLASS_MAX_MESSAGE,
  arrivalAbsenceClassTargets,
  classAttendanceDocId,
  classCancellationDocId,
  classStatusOf,
  isSessionBasedStudent,
  sessionUnitsOf,
  weekdayOfDate,
  type AbsenceReason,
  type ClassStatus,
} from "./lib/attendance-rules";
import {
  classStateOf,
  writeCorrectionTx,
  type CorrectionActor,
  type CorrectionVia,
} from "./lib/attendance-corrections";
import { readSchedule } from "./lib/class-schedule";
import { isClassStatus } from "./lib/class-teachers";
import { readUidList } from "./lib/parent-recipients";
import { deductionLedgerId, ledgerActionFor, type SessionLedgerTx } from "./lib/session-ledger";

/**
 * 3-C 미등원에 딸린 반 결석(C2-b) — 계획 `docs/stage3-handoff/3-C-plan.md` ★21~★25, 기획 보강 P1·P2.
 * - 미등원과 함께 만든(또는 미등원 날에 만든) 반 결석은 `withArrival: true` — 미등원 사유를 따라가고
 *   미등원을 지우거나 등원으로 바꾸면(P1) 함께 지워지며, 휴강을 기록하면(P2) 함께 지워진다. 회차는 같은 트랜잭션에서.
 * - 반 결석 알림은 보내지 않는다(미등원 알림 하나 — C2-b).
 * 이 파일은 `attendance.ts`를 부르지 않는다(서로 부르지 않게 경로를 직접 만든다).
 */

export function classRecordRef(db: admin.firestore.Firestore, academyId: string, date: string, classId: string, studentId: string) {
  return db.doc(`academies/${academyId}/attendance/${classAttendanceDocId(date, classId, studentId)}`);
}

/**
 * 그 원생의 그날(들) 수업 기록 — 반 출결 + 개별 수업(3-C: 개별 수업도 그날 등원이 먼저라 미등원·등원 기록 지우기를 막는다).
 * 개별 수업은 `kind: "lesson"`(출석·지각, 딸린 결석 아님). `in`은 30개까지라 나눠 조회(트랜잭션 안).
 */
export async function readDayClassDocsTx(
  tx: FirebaseFirestore.Transaction,
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
  dates: readonly string[],
): Promise<DayClassDoc[]> {
  const out: DayClassDoc[] = [];
  const classCol = db.collection(`academies/${academyId}/attendance`).where("studentId", "==", studentId);
  const lessonCol = db.collection(`academies/${academyId}/lessonRecords`).where("studentId", "==", studentId);
  for (let i = 0; i < dates.length; i += 30) {
    const chunk = dates.slice(i, i + 30);
    const onDates = (q: FirebaseFirestore.Query) =>
      chunk.length === 1 ? q.where("date", "==", chunk[0]) : q.where("date", "in", chunk);
    const [classSnap, lessonSnap] = [await tx.get(onDates(classCol)), await tx.get(onDates(lessonCol))];
    out.push(...classSnap.docs.map(toDayClassDoc), ...lessonSnap.docs.map(toDayLessonDoc));
  }
  return out;
}

function toDayLessonDoc(d: FirebaseFirestore.QueryDocumentSnapshot): DayClassDoc {
  const data = d.data();
  return {
    kind: "lesson",
    ref: d.ref,
    data,
    date: typeof data.date === "string" ? data.date : "",
    classId: "",
    className: "개별 수업",
    status: data.status === "late" ? "late" : "present",
    reason: null,
    withArrival: false,
    ledgerId: deductionLedgerId(data),
  };
}

export type DayClassDoc = {
  /** 반 출결 / 3-C 개별 수업 */
  kind: "class" | "lesson";
  ref: FirebaseFirestore.DocumentReference;
  data: FirebaseFirestore.DocumentData;
  date: string;
  classId: string;
  className: string;
  status: ClassStatus;
  reason: string | null;
  withArrival: boolean;
  ledgerId: string | null;
};

export function toDayClassDoc(d: FirebaseFirestore.QueryDocumentSnapshot): DayClassDoc {
  const data = d.data();
  const status = classStatusOf(data.status);
  return {
    kind: "class",
    ref: d.ref,
    data,
    date: typeof data.date === "string" ? data.date : "",
    classId: typeof data.classId === "string" ? data.classId : "",
    className: typeof data.className === "string" && data.className ? data.className : "반",
    status,
    reason: status === "absent" && typeof data.reason === "string" ? data.reason : null,
    withArrival: status === "absent" && data.withArrival === true,
    ledgerId: deductionLedgerId(data),
  };
}

/** 응답에 붙일 딸린 결석 수 — 0이면 넣지 않음(예전 응답 모양 그대로) */
export function linkedCounts(created: number, removed: number): { classAbsences?: number; removedClassAbsences?: number } {
  return {
    ...(created > 0 ? { classAbsences: created } : {}),
    ...(removed > 0 ? { removedClassAbsences: removed } : {}),
  };
}

/** 출석·지각 수(★22 — 등원→미등원 거부 판단) */
export function attendedCount(docs: readonly DayClassDoc[]): number {
  return docs.filter((d) => d.status !== "absent").length;
}

/** 딸린 결석 / 딸리지 않은 기록 */
export function splitLinked(docs: readonly DayClassDoc[]): { linked: DayClassDoc[]; others: DayClassDoc[] } {
  return { linked: docs.filter((d) => d.withArrival), others: docs.filter((d) => !d.withArrival) };
}

export type AbsenceTarget = { date: string; classId: string; className: string; slots: { start: string; end: string }[] };

/**
 * C2-b 대상 반 읽기(트랜잭션 안) — 원생의 지금 반 문서·그날 휴강 문서를 문서 ID로 읽고
 * 종강 아님·그 요일 수업·휴강 아님·그날 그 반 출결 없음(`recorded`)인 반을 날짜마다 고른다(★24). 상한 150건.
 */
export async function readAbsenceTargetsTx(
  tx: FirebaseFirestore.Transaction,
  db: admin.firestore.Firestore,
  academyId: string,
  studentData: FirebaseFirestore.DocumentData,
  dates: readonly string[],
  recorded: readonly DayClassDoc[],
): Promise<AbsenceTarget[]> {
  const classIds = readUidList(studentData.classIds);
  if (classIds.length === 0 || dates.length === 0) return [];
  const classRefs = classIds.map((id) => db.doc(`academies/${academyId}/classes/${id}`));
  const cancelRefs = dates.flatMap((date) =>
    classIds.map((id) => db.doc(`academies/${academyId}/classCancellations/${classCancellationDocId(date, id)}`)),
  );
  const snaps = await tx.getAll(...classRefs, ...cancelRefs);
  const classSnaps = snaps.slice(0, classRefs.length);
  const cancelSnaps = snaps.slice(classRefs.length);
  const classes = classSnaps.flatMap((s) => {
    if (!s.exists) return [];
    const c = s.data()!;
    return [{
      id: s.id,
      name: typeof c.name === "string" && c.name ? c.name : "반",
      ended: isClassStatus(c.status) && c.status === "ended",
      schedule: readSchedule(c.schedule),
    }];
  });
  const out: AbsenceTarget[] = [];
  dates.forEach((date, di) => {
    const cancelled = new Set(
      classIds.filter((_, ci) => cancelSnaps[di * classIds.length + ci]?.exists === true),
    );
    const recordedIds = new Set(recorded.filter((r) => r.date === date && r.kind === "class").map((r) => r.classId));
    for (const { cls, slots } of arrivalAbsenceClassTargets(classes, weekdayOfDate(date), cancelled, recordedIds)) {
      out.push({ date, classId: cls.id, className: cls.name, slots: slots.map((s) => ({ start: s.start, end: s.end })) });
    }
  });
  if (out.length > ARRIVAL_ABSENCE_CLASS_MAX) {
    throw new HttpsError("failed-precondition", ARRIVAL_ABSENCE_CLASS_MAX_MESSAGE);
  }
  return out;
}

/** 지난 날짜 반 출결 정정 이력(딸린 결석 만들기·바꾸기·지우기) — 오늘·앞으로의 날짜는 남기지 않음(오늘 버튼과 같음) */
export type LinkedCorrection = {
  by: CorrectionActor;
  via: CorrectionVia;
  studentName: string;
  today: string;
  /** 사유 따라가기를 날짜와 상관없이 남김(`updateAttendanceDetails` — 사유 바꾸기는 오늘도 이력) */
  allDates?: boolean;
};

export type LinkedWriter = { uid: string; role: "owner" | "teacher" | "academy" | "student_kiosk"; source: string };

/** C2-b 쓰기 — 딸린 결석 만들기(회차제·기타면 반마다 차감) */
export function createLinkedAbsencesTx(
  tx: FirebaseFirestore.Transaction,
  db: admin.firestore.Firestore,
  ledger: SessionLedgerTx,
  p: {
    academyId: string;
    studentId: string;
    studentData: FirebaseFirestore.DocumentData;
    targets: readonly AbsenceTarget[];
    reason: AbsenceReason;
    writer: LinkedWriter;
    correction: LinkedCorrection | null;
  },
): number {
  const sessionBased = isSessionBasedStudent(p.studentData);
  const charge = sessionUnitsOf({ layer: "class", status: "absent", reason: p.reason }) === 1 && sessionBased;
  for (const t of p.targets) {
    const ref = classRecordRef(db, p.academyId, t.date, t.classId, p.studentId);
    const deduction = charge
      ? ledger.deduct({
        source: "class_attendance", lessonDate: t.date, classId: t.classId, className: t.className, sourcePath: ref.path,
      })
      : null;
    tx.set(ref, {
      academyId: p.academyId,
      date: t.date,
      classId: t.classId,
      studentId: p.studentId,
      status: "absent",
      reason: p.reason,
      className: t.className,
      slots: t.slots,
      withArrival: true,
      markedByUid: p.writer.uid,
      markedByRole: p.writer.role,
      source: p.writer.source,
      via: "arrival_absent",
      ...(deduction ? { sessionDeduction: deduction } : {}),
      statusChangedAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (p.correction && t.date < p.correction.today) {
      writeCorrectionTx(tx, db, {
        academyId: p.academyId, date: t.date, studentId: p.studentId, studentName: p.correction.studentName,
        classId: t.classId, className: t.className, layer: "class", action: "create",
        before: null, after: { status: "absent", reason: p.reason, comment: null, lateMinutes: null },
        via: p.correction.via, by: p.correction.by,
      });
    }
  }
  return p.targets.length;
}

/** 딸린 결석 지우기 + 회차 되돌림(★23·P1·P2) */
export function deleteLinkedAbsencesTx(
  tx: FirebaseFirestore.Transaction,
  db: admin.firestore.Firestore,
  ledger: SessionLedgerTx,
  p: {
    academyId: string;
    studentId: string;
    docs: readonly DayClassDoc[];
    logs: ReadonlyMap<string, boolean>;
    correction: LinkedCorrection | null;
  },
): number {
  for (const d of p.docs) {
    if (d.ledgerId) ledger.revert(d.ledgerId, p.logs.get(d.ledgerId) === true, d.date);
    tx.delete(d.ref);
    if (p.correction && (p.correction.allDates === true || d.date < p.correction.today)) {
      writeCorrectionTx(tx, db, {
        academyId: p.academyId, date: d.date, studentId: p.studentId, studentName: p.correction.studentName,
        classId: d.classId, className: d.className, layer: "class", action: "delete",
        before: classStateOf(d.data), after: null, via: p.correction.via, by: p.correction.by,
      });
    }
  }
  return p.docs.length;
}

/** 딸린 결석 사유 바꾸기(미등원 사유를 따라감 — ★23) + 차감·되돌림 */
export function relabelLinkedAbsencesTx(
  tx: FirebaseFirestore.Transaction,
  db: admin.firestore.Firestore,
  ledger: SessionLedgerTx,
  p: {
    academyId: string;
    studentId: string;
    studentData: FirebaseFirestore.DocumentData;
    docs: readonly DayClassDoc[];
    logs: ReadonlyMap<string, boolean>;
    reason: AbsenceReason;
    correction: LinkedCorrection | null;
  },
): number {
  let n = 0;
  for (const d of p.docs) {
    if (d.reason === p.reason) continue;
    const { action, ledgerId } = ledgerActionFor({
      prevData: d.data,
      prev: { layer: "class", status: "absent", reason: d.reason },
      next: { layer: "class", status: "absent", reason: p.reason },
      studentData: p.studentData,
    });
    let deductionField: Record<string, unknown> = {};
    if (action === "revert" && ledgerId) {
      ledger.revert(ledgerId, p.logs.get(ledgerId) === true, d.date);
      deductionField = { sessionDeduction: FieldValue.delete() };
    } else if (action === "deduct") {
      deductionField = {
        sessionDeduction: ledger.deduct({
          source: "class_attendance", lessonDate: d.date, classId: d.classId, className: d.className, sourcePath: d.ref.path,
        }),
      };
    }
    tx.update(d.ref, { reason: p.reason, ...deductionField, updatedAt: FieldValue.serverTimestamp() });
    if (p.correction && (p.correction.allDates === true || d.date < p.correction.today)) {
      const before = classStateOf(d.data);
      writeCorrectionTx(tx, db, {
        academyId: p.academyId, date: d.date, studentId: p.studentId, studentName: p.correction.studentName,
        classId: d.classId, className: d.className, layer: "class", action: "detail",
        before, after: before ? { ...before, reason: p.reason } : null, via: p.correction.via, by: p.correction.by,
      });
    }
    n += 1;
  }
  return n;
}
