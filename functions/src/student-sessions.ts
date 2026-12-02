import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { requireId } from "./attendance";
import { actorHasPermission, resolveAcademyActor, type AcademyActor } from "./lib/academy-access";
import {
  isSessionBasedStudent,
  seoulDateString,
  SESSION_CHARGE_MAX,
  SESSION_MESSAGES,
  SESSION_WRITE_PERMISSIONS,
} from "./lib/attendance-rules";
import { sessionLogsCol, SessionLedgerTx } from "./lib/session-ledger";

/**
 * 3-C 회차 쓰기 서버화(C7·C8) — 계획 `docs/stage3-handoff/3-C-plan.md` ★12·★28~★30, Q5.
 * 학생 문서의 `sessionBalance`·`extraSessionDates`·`sentSessionPaymentReminder`와 `sessionLogs`는 서버만 쓴다(규칙 잠금).
 * - `updateStudentSessions`: 충전(+n, 충전 로그)·회차 기록 취소(옛 수동 = +1, 충전 = −n, 자동 차감 = 거부)·
 *   원비 설정 [초기화](원비·회차 필드 삭제) — 함수 수를 늘리지 않게 하나로 묶음.
 * - `applyDefaultTuition`: 학원 기본 납부 방식 저장 + 모든 원생 일괄 적용(예전 클라이언트 batch 그대로).
 * 권한: 회차 쓰기 = 원장·`lessons.attendance`·`billing.invoices`(원생 관리만 직원 제외 — ★29),
 * [초기화]·[일괄 적용]은 지금처럼 원생 관리·청구서 권한이 열되 회차 정보가 있는 원생이 있으면 회차 쓰기 권한이 있어야.
 */

const TUITION_EDIT_PERMISSIONS = ["operations.students", "billing.invoices"] as const;

function canWriteSessions(actor: AcademyActor): boolean {
  return actor.kind === "owner" || actorHasPermission(actor, SESSION_WRITE_PERMISSIONS);
}

function canEditTuition(actor: AcademyActor): boolean {
  return actor.kind === "owner" || actorHasPermission(actor, TUITION_EDIT_PERMISSIONS);
}

function ledgerRole(actor: AcademyActor): "owner" | "teacher" {
  return actor.kind === "owner" ? "owner" : "teacher";
}

/** 학생 문서에 회차 정보(잔여·초과 날짜)가 있는지 — [초기화]·[일괄 적용(매월)]이 지우게 되는 값 */
export function hasSessionFields(data: FirebaseFirestore.DocumentData | undefined): boolean {
  return data?.sessionBalance !== undefined || data?.extraSessionDates !== undefined;
}

const ACTIONS = ["charge", "cancel_log", "clear_tuition"] as const;
type Action = (typeof ACTIONS)[number];

export const updateStudentSessions = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const studentId = requireId(data.studentId);
  const action = (ACTIONS as readonly unknown[]).includes(data.action) ? (data.action as Action) : null;
  if (!action) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");

  const db = admin.firestore();
  const actor = await resolveAcademyActor(db, academyId, request.auth.uid);
  if (!actor) throw new HttpsError("permission-denied", SESSION_MESSAGES.writePermission);
  const studentRef = db.doc(`academies/${academyId}/students/${studentId}`);
  const ledgerActor = { uid: actor.uid, role: ledgerRole(actor), via: "billing_tab" };

  if (action === "charge") {
    const count = data.count;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > SESSION_CHARGE_MAX) {
      throw new HttpsError("invalid-argument", SESSION_MESSAGES.chargeCount);
    }
    if (!canWriteSessions(actor)) throw new HttpsError("permission-denied", SESSION_MESSAGES.writePermission);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(studentRef);
      if (!snap.exists) throw new HttpsError("not-found", "학생을 찾을 수 없습니다.");
      if (!isSessionBasedStudent(snap.data())) throw new HttpsError("failed-precondition", SESSION_MESSAGES.notSessionBased);
      const ledger = new SessionLedgerTx(db, tx, academyId, studentId, snap.data(), ledgerActor);
      const logId = ledger.charge(count);
      // 충전하면 납부 안내 상태 초기화(예전 클라이언트 충전과 같음)
      ledger.commit({
        sentSessionPaymentReminder: FieldValue.delete(),
        tuitionReminderConfirmedAt: FieldValue.delete(),
        tuitionReminderConfirmedByUid: FieldValue.delete(),
      });
      return { ok: true as const, logId, sessionBalance: ledger.currentBalance };
    });
  }

  if (action === "cancel_log") {
    const logId = requireId(data.logId);
    if (!canWriteSessions(actor)) throw new HttpsError("permission-denied", SESSION_MESSAGES.writePermission);
    const logRef = sessionLogsCol(db, academyId, studentId).doc(logId);
    return db.runTransaction(async (tx) => {
      const [snap, logSnap] = await tx.getAll(studentRef, logRef);
      if (!snap!.exists) throw new HttpsError("not-found", "학생을 찾을 수 없습니다.");
      if (!logSnap!.exists) throw new HttpsError("not-found", SESSION_MESSAGES.logNotFound);
      const log = logSnap!.data()!;
      // ★12 자동 차감(반 출결·개별 수업)은 출결에서만 되돌린다(출결과 어긋나지 않게)
      if (log.source === "class_attendance" || log.source === "lesson_record") {
        throw new HttpsError("failed-precondition", SESSION_MESSAGES.autoLogCancel);
      }
      const isCharge = log.kind === "charge";
      const delta = isCharge && typeof log.delta === "number" ? log.delta : -1;
      // 옛 수동 기록은 수업 날짜가 없음 — 기록 시각의 서울 날짜(예전 클라이언트 취소와 같음)
      const recordedAt = log.recordedAt instanceof Timestamp ? seoulDateString(log.recordedAt.toDate()) : null;
      const ledger = new SessionLedgerTx(db, tx, academyId, studentId, snap!.data(), ledgerActor);
      ledger.cancelLog(logId, delta, isCharge ? null : recordedAt);
      ledger.commit();
      return { ok: true as const, sessionBalance: ledger.currentBalance };
    });
  }

  // clear_tuition — 원비 설정 [초기화](예전 클라이언트 onClear와 같은 필드)
  if (!canEditTuition(actor)) throw new HttpsError("permission-denied", "이 작업을 할 권한이 없습니다.");
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(studentRef);
    if (!snap.exists) throw new HttpsError("not-found", "학생을 찾을 수 없습니다.");
    if (hasSessionFields(snap.data()) && !canWriteSessions(actor)) {
      throw new HttpsError("permission-denied", SESSION_MESSAGES.clearPermission);
    }
    tx.update(studentRef, {
      tuitionType: FieldValue.delete(),
      tuitionDueDayOfMonth: FieldValue.delete(),
      tuitionAmount: FieldValue.delete(),
      sentTuitionReminders: FieldValue.delete(),
      weeklySessionCount: FieldValue.delete(),
      pricePerSession: FieldValue.delete(),
      sessionBalance: FieldValue.delete(),
      extraSessionDates: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { ok: true as const };
  });
});

function optionalInt(raw: unknown, min: number, max: number): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new HttpsError("invalid-argument", "입력 값이 올바르지 않습니다.");
  }
  return raw;
}

const BATCH_SIZE = 400;

/**
 * 원장·원생 관리·청구서 권한 — 학원 기본 납부 방식 저장 + 모든 원생 일괄 적용(예전 `default-tuition-type-modal` 일괄 적용).
 * 매월로 일괄 적용하면 원생의 회차 필드를 지운다 → 회차 정보가 있는 원생이 있으면 회차 쓰기 권한이 있어야(★29).
 */
export const applyDefaultTuition = onCall({ timeoutSeconds: 120 }, async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const type = data.type === "monthly_fixed" || data.type === "session_based" ? data.type : null;
  if (!type) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  const dueDay = optionalInt(data.dueDay, 1, 31);
  const amount = optionalInt(data.amount, 0, 100_000_000);
  const weeklyCount = optionalInt(data.weeklyCount, 1, 7);
  const price = optionalInt(data.price, 0, 100_000_000);
  if (type === "monthly_fixed" && dueDay === undefined) {
    throw new HttpsError("invalid-argument", "일괄 적용 시 납부 기준일을 입력해 주세요.");
  }
  if (type === "session_based" && weeklyCount === undefined) {
    throw new HttpsError("invalid-argument", "일괄 적용 시 주간 수업 횟수를 입력해 주세요.");
  }

  const db = admin.firestore();
  const actor = await resolveAcademyActor(db, academyId, request.auth.uid);
  if (!actor || !canEditTuition(actor)) throw new HttpsError("permission-denied", "이 작업을 할 권한이 없습니다.");
  const students = await db.collection(`academies/${academyId}/students`).get();
  if (type === "monthly_fixed" && !canWriteSessions(actor) && students.docs.some((d) => hasSessionFields(d.data()))) {
    throw new HttpsError("permission-denied", SESSION_MESSAGES.clearPermission);
  }

  await db.doc(`academies/${academyId}/meta/sessionTuitionSettings`).set(
    {
      defaultTuitionType: type,
      ...(type === "monthly_fixed"
        ? {
          ...(dueDay !== undefined ? { defaultTuitionDueDayOfMonth: dueDay } : {}),
          ...(amount !== undefined ? { defaultTuitionAmount: amount } : {}),
          defaultWeeklySessionCount: FieldValue.delete(),
          defaultPricePerSession: FieldValue.delete(),
        }
        : {
          ...(weeklyCount !== undefined ? { defaultWeeklySessionCount: weeklyCount } : {}),
          ...(price !== undefined ? { defaultPricePerSession: price } : {}),
          defaultTuitionDueDayOfMonth: FieldValue.delete(),
          defaultTuitionAmount: FieldValue.delete(),
        }),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true },
  );

  const updates: Record<string, unknown> =
    type === "monthly_fixed"
      ? {
        tuitionType: FieldValue.delete(),
        tuitionDueDayOfMonth: dueDay,
        ...(amount !== undefined ? { tuitionAmount: amount } : {}),
        weeklySessionCount: FieldValue.delete(),
        pricePerSession: FieldValue.delete(),
        sessionBalance: FieldValue.delete(),
        extraSessionDates: FieldValue.delete(),
        sentSessionPaymentReminder: FieldValue.delete(),
        tuitionReminderConfirmedAt: FieldValue.delete(),
        tuitionReminderConfirmedByUid: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      }
      : {
        tuitionType: FieldValue.delete(),
        weeklySessionCount: weeklyCount,
        ...(price !== undefined ? { pricePerSession: price } : {}),
        tuitionDueDayOfMonth: FieldValue.delete(),
        tuitionAmount: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      };
  for (let i = 0; i < students.docs.length; i += BATCH_SIZE) {
    const batch = db.batch();
    for (const d of students.docs.slice(i, i + BATCH_SIZE)) batch.update(d.ref, updates);
    await batch.commit();
  }
  return { ok: true as const, appliedCount: students.size };
});
