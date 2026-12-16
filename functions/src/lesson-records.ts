import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import {
  sendStudentAttendanceNotificationCore,
  type AttendanceNotifyOutcome,
  type AttendanceSender,
} from "./attendance-send-core";
import {
  arrivalRecordRef,
  arrivalSnapshotOf,
  parseVia,
  requireId,
  sendArrivalNotification,
  senderForActor,
} from "./attendance";
import { actorHasPermission, resolveAcademyActor, type AcademyActor } from "./lib/academy-access";
import {
  correctionActorFromTx,
  lessonStateOf,
  staffDocRef,
  studentNameOf,
  writeCorrectionTx,
  type CorrectionActor,
  type CorrectionVia,
  type LessonState,
} from "./lib/attendance-corrections";
import {
  CLASS_ATTENDANCE_BLOCK_MESSAGES,
  classCorrectionBlockMessage,
  CORRECTION_DATE_MESSAGES,
  CORRECTION_PERMISSION_MESSAGE,
  hasRecentLesson,
  isLateMinutes,
  isSessionBasedStudent,
  isValidDateString,
  LATE_MINUTES_MESSAGE,
  LESSON_MEMO_MAX_LENGTH,
  LESSON_MESSAGES,
  lessonCancelPushBody,
  lessonInputBlock,
  lessonPushBody,
  seoulDateString,
  seoulDateTimeMs,
  type LessonInputBlock,
} from "./lib/attendance-rules";
import { readUidList } from "./lib/parent-recipients";
import { deductionLedgerId, readLedgerLogs, SessionLedgerTx } from "./lib/session-ledger";
import { isActiveStudent } from "./lib/student-profile";

/**
 * 3-C 개별 수업 기록 — 결정 `docs/stage3-handoff/3-C-decisions.md` 1-2(L2·L3), 계획 `3-C-plan.md` ★13~★20.
 * `academies/{id}/lessonRecords/{auto}` — 반 없이 원생 × 수업 한 번(하루 여러 번 가능), 상태는 출석·지각만.
 * - 회차제 원생 = 만들 때 1회 차감(`billing: "session"`), 월정액 = "추가 수업"으로 기록만(`billing: "extra"`, 4단계 청구).
 * - 오늘 만들기·취소 = 원장·출결 권한·담당 선생님(재원), 알림(수업 출석·지각 종류).
 *   지난 날짜 만들기·지우기와 모든 바꾸기 = 원장·출결 권한, 알림 없음, 정정 이력(layer lesson).
 * - 그날 등원이 먼저(등원 함께 체크면 같은 트랜잭션에서 등원 기록), 미등원 날은 거부.
 * - 공용 로직 `recordLessonCore`(mode button | kiosk) — 3-D 키오스크 연동 "함께"가 부를 자리(★20).
 */

const LESSON_VIA = ["attendance_screen", "student_detail", "teacher_my_classes", "billing_tab"] as const;
type LessonVia = (typeof LESSON_VIA)[number] | "kiosk";

export function lessonRecordsCol(db: admin.firestore.Firestore, academyId: string) {
  return db.collection(`academies/${academyId}/lessonRecords`);
}

/** 정정 이력 경로 — 결제 탭은 학생 상세로 */
function correctionViaOf(via: LessonVia): CorrectionVia {
  return via === "attendance_screen" || via === "teacher_my_classes" ? via : "student_detail";
}

function recorderRole(actor: AcademyActor): "owner" | "teacher" {
  return actor.kind === "owner" ? "owner" : "teacher";
}

function canAllOf(actor: AcademyActor): boolean {
  return actor.kind === "owner" || actorHasPermission(actor, "lessons.attendance");
}

function inputError(block: LessonInputBlock): HttpsError {
  if (block === "duration") return new HttpsError("invalid-argument", LESSON_MESSAGES.duration);
  if (block === "midnight") return new HttpsError("invalid-argument", LESSON_MESSAGES.midnight);
  if (block === "future_time") return new HttpsError("failed-precondition", LESSON_MESSAGES.futureTime);
  return new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
}

function parseMemo(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  return raw.trim().slice(0, LESSON_MEMO_MAX_LENGTH) || null;
}

function parseLessonStatus(rawStatus: unknown, rawMinutes: unknown): { status: "present" | "late"; lateMinutes: number | null } {
  if (rawStatus === "late") {
    if (!isLateMinutes(rawMinutes)) throw new HttpsError("invalid-argument", LATE_MINUTES_MESSAGE);
    return { status: "late", lateMinutes: rawMinutes };
  }
  if (rawStatus !== "present" || (rawMinutes !== undefined && rawMinutes !== null)) {
    throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  }
  return { status: "present", lateMinutes: null };
}

function parseFlag(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== "boolean") throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  return raw;
}

export type LessonRecordOutcome = {
  ok: true;
  changed: boolean;
  lessonRecordId: string | null;
  billing: "session" | "extra" | null;
  deducted: boolean;
  arrivalCreated: boolean;
  /** 키오스크: 방금 같은 기록이 있어 만들지 않음 */
  recent?: boolean;
  notification: AttendanceNotifyOutcome | null;
  arrivalNotification: AttendanceNotifyOutcome | null;
};

/**
 * 개별 수업 만들기(★14~★18) — 버튼(권한 검사)·키오스크(호출한 쪽이 확인, 3-D) 공용.
 * 날짜·시각·길이는 여기서 검사한다.
 */
export async function recordLessonCore(
  db: admin.firestore.Firestore,
  p: {
    mode: "button" | "kiosk";
    academyId: string;
    studentId: string;
    date: string;
    startTime: unknown;
    durationMinutes: unknown;
    status: "present" | "late";
    lateMinutes: number | null;
    memo: string | null;
    arriveToo: boolean;
    confirmRecent: boolean;
    via: LessonVia;
    /** button: 호출한 사람(권한 검사), kiosk: 기록자(키오스크) */
    callerUid?: string;
    kioskSender?: AttendanceSender;
  },
): Promise<LessonRecordOutcome> {
  const { academyId, studentId, date, status, lateMinutes, memo, via } = p;
  const today = seoulDateString();
  if (date > today) throw new HttpsError("failed-precondition", CORRECTION_DATE_MESSAGES.future);
  const block = lessonInputBlock({ date, today, startTime: p.startTime, durationMinutes: p.durationMinutes });
  if (block) throw inputError(block);
  const startTime = p.startTime as string;
  const durationMinutes = p.durationMinutes as number;
  const past = date < today;

  let actor: AcademyActor | null = null;
  let sender: AttendanceSender;
  if (p.mode === "button") {
    actor = await resolveAcademyActor(db, academyId, p.callerUid!);
    if (!actor) throw new HttpsError("permission-denied", LESSON_MESSAGES.notAssigned);
    if (past && !canAllOf(actor)) throw new HttpsError("permission-denied", LESSON_MESSAGES.pastPermission);
    sender = senderForActor(actor);
  } else {
    sender = p.kioskSender!;
  }
  const canAll = actor ? canAllOf(actor) : true;

  const studentRef = db.doc(`academies/${academyId}/students/${studentId}`);
  const arrivalRef = arrivalRecordRef(db, academyId, studentId, date);
  const staffRef = past && actor?.kind === "staff" ? staffDocRef(db, academyId, actor.uid) : null;
  const col = lessonRecordsCol(db, academyId);

  const out = await db.runTransaction(async (tx) => {
    const [studentSnap, arrivalSnap, staffSnap] = await tx.getAll(studentRef, arrivalRef, ...(staffRef ? [staffRef] : []));
    const by: CorrectionActor | null = past && actor ? correctionActorFromTx(actor, staffSnap ?? null, LESSON_MESSAGES.pastPermission) : null;
    if (!studentSnap!.exists) throw new HttpsError("not-found", "학생을 찾을 수 없습니다.");
    const student = studentSnap!.data()!;
    if (!canAll && !readUidList(student.teacherUids).includes(actor!.uid)) {
      throw new HttpsError("permission-denied", LESSON_MESSAGES.notAssigned);
    }
    if (!past && !isActiveStudent(student)) throw new HttpsError("failed-precondition", LESSON_MESSAGES.inactive);

    const arrival = arrivalSnapshotOf(arrivalSnap!);
    if (arrival?.status === "absent") throw new HttpsError("failed-precondition", LESSON_MESSAGES.absentDay);
    if (!arrival && !p.arriveToo) {
      throw new HttpsError(
        "failed-precondition",
        past ? classCorrectionBlockMessage("not_arrived", date) : CLASS_ATTENDANCE_BLOCK_MESSAGES.not_arrived,
      );
    }

    // ★17 두 번 누름 — 같은 원생·같은 날 시작 시각이 같거나 10분 안에 만든 기록
    const sameDay = await tx.get(col.where("studentId", "==", studentId).where("date", "==", date));
    const existing = sameDay.docs.map((d) => ({
      startTime: typeof d.get("startTime") === "string" ? (d.get("startTime") as string) : null,
      createdAtMs: (d.get("createdAt") as { toMillis?: () => number } | undefined)?.toMillis?.() ?? null,
    }));
    if (!p.confirmRecent && hasRecentLesson(existing, startTime, Date.now())) {
      if (p.mode === "kiosk") return { recent: true as const };
      const last = existing.reduce((a, b) => ((b.createdAtMs ?? 0) > (a.createdAtMs ?? 0) ? b : a), existing[0]!);
      throw new HttpsError("failed-precondition", LESSON_MESSAGES.recent, {
        reason: "recent_lesson",
        startTime: last.startTime,
      });
    }

    const ref = col.doc();
    const billing: "session" | "extra" = isSessionBasedStudent(student) ? "session" : "extra";
    let deduction: Record<string, unknown> = {};
    if (billing === "session") {
      const ledger = new SessionLedgerTx(db, tx, academyId, studentId, student, {
        uid: sender.actorUid, role: sender.role, via,
      });
      deduction = {
        sessionDeduction: ledger.deduct({
          source: "lesson_record", lessonDate: date, lessonRecordId: ref.id, durationMinutes, sourcePath: ref.path,
        }),
      };
      ledger.commit();
    }

    // ★16 등원도 함께 — 오늘은 서버 시각(등원 알림 따로), 지난 날짜는 시각 없음·정정 이력
    const arrivalCreated = !arrival;
    if (arrivalCreated) {
      tx.set(arrivalRef, {
        date,
        status: "present",
        // S1: "등원도 함께"로 만드는 등원 시각 = 그 수업 시작 시각(직접 입력 표시, 오늘·지난 날짜 모두) —
        // 수업이 끝난 뒤 기록해도 등원이 수업보다 늦게 보이지 않게. 이미 등원 기록이 있으면 손대지 않는다.
        arrivedAt: Timestamp.fromMillis(seoulDateTimeMs(date, startTime)),
        arrivedAtManual: true,
        academyId,
        studentId,
        recordedByUid: sender.actorUid,
        recordedByRole: sender.role,
        source: sender.source,
        via: via === "kiosk" ? "kiosk" : "lesson_record",
        statusChangedAt: FieldValue.serverTimestamp(),
        ...(past ? { correctedAt: FieldValue.serverTimestamp(), correctedByUid: sender.actorUid } : {}),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (by) {
        writeCorrectionTx(tx, db, {
          academyId, date, studentId, studentName: studentNameOf(student), classId: null, className: null,
          layer: "arrival", action: "create", before: null,
          after: { status: "present", reason: null, note: null, arrivedAt: Timestamp.fromMillis(seoulDateTimeMs(date, startTime)) },
          via: correctionViaOf(via), by,
        });
      }
    }

    const state: LessonState = { status, lateMinutes, startTime, durationMinutes, memo };
    tx.create(ref, {
      academyId,
      studentId,
      date,
      startTime,
      durationMinutes,
      status,
      ...(status === "late" ? { lateMinutes } : {}),
      ...(memo ? { memo } : {}),
      billing,
      ...deduction,
      recordedByUid: sender.actorUid,
      recordedByRole: sender.role,
      source: sender.source,
      via,
      ...(past ? { correctedAt: FieldValue.serverTimestamp(), correctedByUid: sender.actorUid } : {}),
      statusChangedAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (by) {
      writeCorrectionTx(tx, db, {
        academyId, date, studentId, studentName: studentNameOf(student), classId: null, className: null,
        layer: "lesson", action: "create", before: null, after: state, lessonRecordId: ref.id,
        via: correctionViaOf(via), by,
      });
    }
    return { recent: false as const, id: ref.id, billing, deducted: billing === "session", arrivalCreated, student };
  });

  if (out.recent) {
    return {
      ok: true, changed: false, lessonRecordId: null, billing: null, deducted: false, arrivalCreated: false,
      recent: true, notification: null, arrivalNotification: null,
    };
  }
  let arrivalNotification: AttendanceNotifyOutcome | null = null;
  let notification: AttendanceNotifyOutcome | null = null;
  if (!past) {
    if (out.arrivalCreated) {
      arrivalNotification = await sendArrivalNotification(db, {
        academyId, studentId, status: "present", sender, studentData: out.student, date,
      });
    }
    notification = await sendStudentAttendanceNotificationCore(db, {
      academyId,
      studentId,
      kind: status,
      sender,
      studentData: out.student,
      body: lessonPushBody(studentNameOf(out.student), status, startTime, durationMinutes, new Date(), lateMinutes),
      notify: { context: "lesson", lessonRecordId: out.id, startTime, durationMinutes },
      limit: "daily_change",
      date,
      lateMinutes,
    });
  }
  return {
    ok: true, changed: true, lessonRecordId: out.id, billing: out.billing, deducted: out.deducted,
    arrivalCreated: out.arrivalCreated, notification, arrivalNotification,
  };
}

/** 원장·출결 권한·담당 선생님(오늘) — 개별 수업 기록 만들기(지난 날짜는 원장·출결 권한) */
export const recordLessonRecord = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const studentId = requireId(data.studentId);
  if (!isValidDateString(data.date)) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  const { status, lateMinutes } = parseLessonStatus(data.status, data.lateMinutes);
  return recordLessonCore(admin.firestore(), {
    mode: "button",
    academyId,
    studentId,
    date: data.date,
    startTime: data.startTime,
    durationMinutes: data.durationMinutes,
    status,
    lateMinutes,
    memo: parseMemo(data.memo) ?? null,
    arriveToo: parseFlag(data.arriveToo),
    confirmRecent: parseFlag(data.confirmRecent),
    via: parseVia(data.via, LESSON_VIA, "student_detail"),
    callerUid: request.auth.uid,
  });
});

/**
 * 원장·출결 권한 — 개별 수업 바꾸기(시작 시각·길이·상태·지각 분·메모, 날짜 상관없이). 알림 없음·정정 이력.
 * 단위는 늘 1회라 회차는 바뀌지 않는다(★14).
 */
export const updateLessonRecord = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const lessonRecordId = requireId(data.lessonRecordId);
  const statusInput =
    data.status === undefined ? undefined : data.status === "late" || data.status === "present" ? data.status : null;
  if (statusInput === null) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  if (data.lateMinutes !== undefined && data.lateMinutes !== null && !isLateMinutes(data.lateMinutes)) {
    throw new HttpsError("invalid-argument", LATE_MINUTES_MESSAGE);
  }
  const memo = parseMemo(data.memo);
  const via = parseVia(data.via, LESSON_VIA, "attendance_screen");

  const db = admin.firestore();
  const actor = await resolveAcademyActor(db, academyId, request.auth.uid);
  if (!actor || !canAllOf(actor)) throw new HttpsError("permission-denied", CORRECTION_PERMISSION_MESSAGE);
  const ref = lessonRecordsCol(db, academyId).doc(lessonRecordId);
  const staffRef = actor.kind === "staff" ? staffDocRef(db, academyId, actor.uid) : null;

  return db.runTransaction(async (tx) => {
    const [snap, staffSnap] = await tx.getAll(ref, ...(staffRef ? [staffRef] : []));
    const by = correctionActorFromTx(actor, staffSnap ?? null, CORRECTION_PERMISSION_MESSAGE);
    if (!snap!.exists) throw new HttpsError("not-found", LESSON_MESSAGES.notFound);
    const prev = lessonStateOf(snap!.data())!;
    const date = snap!.get("date") as string;
    const studentId = snap!.get("studentId") as string;
    const studentSnap = await tx.get(db.doc(`academies/${academyId}/students/${studentId}`));

    const status = statusInput ?? prev.status;
    const lateMinutes =
      status === "late"
        ? (typeof data.lateMinutes === "number" ? data.lateMinutes : prev.lateMinutes)
        : null;
    if (status === "late" && !isLateMinutes(lateMinutes)) throw new HttpsError("invalid-argument", LATE_MINUTES_MESSAGE);
    const startTime = data.startTime === undefined ? prev.startTime : data.startTime;
    const durationMinutes = data.durationMinutes === undefined ? prev.durationMinutes : data.durationMinutes;
    const timeChanged = startTime !== prev.startTime || durationMinutes !== prev.durationMinutes;
    if (timeChanged) {
      const block = lessonInputBlock({ date, today: seoulDateString(), startTime, durationMinutes });
      if (block) throw inputError(block);
    }
    const next: LessonState = {
      status,
      lateMinutes,
      startTime: startTime as string,
      durationMinutes: durationMinutes as number,
      memo: memo === undefined ? prev.memo : memo,
    };
    if (JSON.stringify(next) === JSON.stringify(prev)) return { ok: true as const, changed: false };
    tx.update(ref, {
      status,
      lateMinutes: status === "late" ? lateMinutes : FieldValue.delete(),
      startTime: next.startTime,
      durationMinutes: next.durationMinutes,
      memo: next.memo ?? FieldValue.delete(),
      ...(status !== prev.status ? { statusChangedAt: FieldValue.serverTimestamp() } : {}),
      correctedAt: FieldValue.serverTimestamp(),
      correctedByUid: actor.uid,
      updatedAt: FieldValue.serverTimestamp(),
    });
    writeCorrectionTx(tx, db, {
      academyId, date, studentId, studentName: studentNameOf(studentSnap.data()), classId: null, className: null,
      layer: "lesson", action: "update", before: prev, after: next, lessonRecordId, via: correctionViaOf(via), by,
    });
    return { ok: true as const, changed: true };
  });
});

/**
 * 개별 수업 취소·지우기 — 오늘 = 원장·출결 권한·담당 선생님, 정정(취소) 알림 / 지난 날짜 = 원장·출결 권한, 알림 없음·정정 이력.
 * 회차 차감이 있으면 같은 트랜잭션에서 되돌림. `date`는 화면이 본 기록 날짜(다르면 거부).
 */
export const cancelLessonRecord = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const lessonRecordId = requireId(data.lessonRecordId);
  if (!isValidDateString(data.date)) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  const date = data.date;
  const via = parseVia(data.via, LESSON_VIA, "student_detail");
  const today = seoulDateString();
  const past = date < today;

  const db = admin.firestore();
  const actor = await resolveAcademyActor(db, academyId, request.auth.uid);
  if (!actor) throw new HttpsError("permission-denied", LESSON_MESSAGES.notAssigned);
  const canAll = canAllOf(actor);
  if (past && !canAll) throw new HttpsError("permission-denied", LESSON_MESSAGES.pastPermission);
  const sender = senderForActor(actor);
  const ref = lessonRecordsCol(db, academyId).doc(lessonRecordId);
  const staffRef = past && actor.kind === "staff" ? staffDocRef(db, academyId, actor.uid) : null;

  const out = await db.runTransaction(async (tx) => {
    const [snap, staffSnap] = await tx.getAll(ref, ...(staffRef ? [staffRef] : []));
    const by = past ? correctionActorFromTx(actor, staffSnap ?? null, LESSON_MESSAGES.pastPermission) : null;
    if (!snap!.exists) return { changed: false as const };
    if (snap!.get("date") !== date) throw new HttpsError("failed-precondition", "기록 날짜가 바뀌었습니다. 화면을 새로고침해 주세요.");
    const studentId = snap!.get("studentId") as string;
    const studentSnap = await tx.get(db.doc(`academies/${academyId}/students/${studentId}`));
    const student = studentSnap.data();
    if (!canAll && !readUidList(student?.teacherUids).includes(actor.uid)) {
      throw new HttpsError("permission-denied", LESSON_MESSAGES.notAssigned);
    }
    const ledgerId = deductionLedgerId(snap!.data());
    const logs = await readLedgerLogs(tx, db, academyId, studentId, [ledgerId]);
    if (ledgerId && studentSnap.exists) {
      const ledger = new SessionLedgerTx(db, tx, academyId, studentId, student, {
        uid: actor.uid, role: recorderRole(actor), via,
      });
      ledger.revert(ledgerId, logs.get(ledgerId) === true, date);
      ledger.commit();
    }
    const prev = lessonStateOf(snap!.data())!;
    tx.delete(ref);
    if (by) {
      writeCorrectionTx(tx, db, {
        academyId, date, studentId, studentName: studentNameOf(student), classId: null, className: null,
        layer: "lesson", action: "delete", before: prev, after: null, lessonRecordId, via: correctionViaOf(via), by,
      });
    }
    return { changed: true as const, studentId, student: student ?? null, prev };
  });

  if (!out.changed) return { ok: true as const, changed: false as const, notification: null };
  let notification: AttendanceNotifyOutcome | null = null;
  if (!past && out.student) {
    notification = await sendStudentAttendanceNotificationCore(db, {
      academyId,
      studentId: out.studentId,
      kind: out.prev.status,
      sender,
      studentData: out.student,
      body: lessonCancelPushBody(studentNameOf(out.student), out.prev.status, out.prev.startTime, out.prev.durationMinutes, new Date()),
      notify: {
        context: "lesson", lessonRecordId, startTime: out.prev.startTime, durationMinutes: out.prev.durationMinutes,
      },
      limit: "daily_change",
      date,
      action: "cancel",
      via,
    });
  }
  return { ok: true as const, changed: true as const, notification };
});
