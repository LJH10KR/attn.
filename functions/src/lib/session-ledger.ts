import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import {
  nextExtraSessionDates,
  readExtraSessionDates,
  isSessionBasedStudent,
  sessionLedgerAction,
  sessionUnitsOf,
  type SessionLedgerAction,
  type SessionUnitRecord,
} from "./attendance-rules";

/**
 * 3-C 회차 장부(트랜잭션 안) — 계획 `docs/stage3-handoff/3-C-plan.md` ★4·★5·★8·★10.
 * 출결 기록(반 출결·개별 수업)을 쓰는 트랜잭션이 같은 커밋에서 회차를 차감·되돌린다.
 * - 쓰는 순서: 호출한 쪽이 **모든 읽기를 마친 뒤** `deduct`·`revert`를 부르고 마지막에 `commit`.
 * - 학생 문서(`sessionBalance`·`extraSessionDates`)는 commit에서 한 번만 쓴다(여러 반 결석을 한 번에 처리해도 한 번).
 * - 로그는 `students/{id}/sessionLogs/{auto}`(서버만 씀). 원본 기록에는 `sessionDeduction: {ledgerId, at}`.
 * - 되돌림은 로그가 있으면 로그 삭제 + 잔여 +1, 로그가 없으면(데이터 어긋남) 표시만 지움(★5).
 */

export type DeductionSource =
  | {
    source: "class_attendance";
    lessonDate: string;
    classId: string;
    className: string;
    sourcePath: string;
  }
  | {
    source: "lesson_record";
    lessonDate: string;
    lessonRecordId: string;
    durationMinutes: number;
    sourcePath: string;
  };

export type LedgerActor = { uid: string; role: string; via: string };

export function sessionLogsCol(db: admin.firestore.Firestore, academyId: string, studentId: string) {
  return db.collection(`academies/${academyId}/students/${studentId}/sessionLogs`);
}

/** 원본 기록의 차감 표시 → 로그 id(없으면 null) */
export function deductionLedgerId(data: FirebaseFirestore.DocumentData | undefined | null): string | null {
  const d = data?.sessionDeduction as { ledgerId?: unknown } | null | undefined;
  return d && typeof d.ledgerId === "string" && d.ledgerId ? d.ledgerId : null;
}

/** 차감 표시가 있는 기록들의 로그 문서를 트랜잭션에서 읽는다(id → 있음) */
export async function readLedgerLogs(
  tx: FirebaseFirestore.Transaction,
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
  ledgerIds: readonly (string | null)[],
): Promise<Map<string, boolean>> {
  const ids = [...new Set(ledgerIds.filter((x): x is string => typeof x === "string"))];
  const out = new Map<string, boolean>();
  if (ids.length === 0) return out;
  const col = sessionLogsCol(db, academyId, studentId);
  const snaps = await tx.getAll(...ids.map((id) => col.doc(id)));
  snaps.forEach((s, i) => out.set(ids[i]!, s.exists));
  return out;
}

/** 다음 상태로 바뀔 때 할 일(순수 판단 + 차감 표시 유무) */
export function ledgerActionFor(p: {
  prevData: FirebaseFirestore.DocumentData | undefined | null;
  prev: SessionUnitRecord;
  next: SessionUnitRecord;
  studentData: FirebaseFirestore.DocumentData | undefined;
}): { action: SessionLedgerAction; ledgerId: string | null } {
  const ledgerId = deductionLedgerId(p.prevData);
  return {
    ledgerId,
    action: sessionLedgerAction({
      deducted: ledgerId !== null,
      prevUnits: sessionUnitsOf(p.prev),
      nextUnits: sessionUnitsOf(p.next),
      sessionBased: isSessionBasedStudent(p.studentData),
    }),
  };
}

export class SessionLedgerTx {
  private balance: number;
  private extra: string[];
  private changed = false;
  readonly studentRef: FirebaseFirestore.DocumentReference;

  constructor(
    private readonly db: admin.firestore.Firestore,
    private readonly tx: FirebaseFirestore.Transaction,
    private readonly academyId: string,
    private readonly studentId: string,
    studentData: FirebaseFirestore.DocumentData | undefined,
    private readonly actor: LedgerActor,
  ) {
    this.studentRef = db.doc(`academies/${academyId}/students/${studentId}`);
    const b = studentData?.sessionBalance;
    this.balance = typeof b === "number" && Number.isInteger(b) ? b : 0;
    this.extra = readExtraSessionDates(studentData?.extraSessionDates);
  }

  /** 1회 차감 — 원본 기록에 넣을 `sessionDeduction` 값을 돌려준다 */
  deduct(src: DeductionSource): { ledgerId: string; at: FirebaseFirestore.FieldValue } {
    const wasExtra = this.balance <= 0;
    const next = this.balance - 1;
    this.extra = nextExtraSessionDates(this.extra, next, { add: wasExtra ? src.lessonDate : null });
    this.balance = next;
    this.changed = true;
    const ref = sessionLogsCol(this.db, this.academyId, this.studentId).doc();
    this.tx.create(ref, {
      kind: "deduct",
      ...src,
      delta: -1,
      wasExtra,
      balanceAfter: next,
      recordedAt: FieldValue.serverTimestamp(),
      recordedByUid: this.actor.uid,
      recordedByRole: this.actor.role,
      via: this.actor.via,
    });
    return { ledgerId: ref.id, at: FieldValue.serverTimestamp() };
  }

  /** 차감 되돌림 — `logExists`는 `readLedgerLogs`로 읽은 값. 원본 기록의 표시는 호출한 쪽이 지운다 */
  revert(ledgerId: string, logExists: boolean, lessonDate: string): void {
    if (!logExists) return;
    const next = this.balance + 1;
    this.extra = nextExtraSessionDates(this.extra, next, { remove: lessonDate });
    this.balance = next;
    this.changed = true;
    this.tx.delete(sessionLogsCol(this.db, this.academyId, this.studentId).doc(ledgerId));
  }

  /** 충전(+n) — 충전 로그(★12·Q5). 납부 안내 상태 초기화는 호출한 쪽 필드로 */
  charge(count: number): string {
    const next = this.balance + count;
    this.extra = nextExtraSessionDates(this.extra, next);
    this.balance = next;
    this.changed = true;
    const ref = sessionLogsCol(this.db, this.academyId, this.studentId).doc();
    this.tx.create(ref, {
      kind: "charge",
      source: "charge",
      delta: count,
      balanceAfter: next,
      recordedAt: FieldValue.serverTimestamp(),
      recordedByUid: this.actor.uid,
      recordedByRole: this.actor.role,
      via: this.actor.via,
    });
    return ref.id;
  }

  /** 로그 하나 취소(옛 수동 = +1, 충전 = −n) — 로그 삭제 */
  cancelLog(ledgerId: string, delta: number, lessonDate: string | null): void {
    const next = this.balance - delta;
    this.extra = nextExtraSessionDates(this.extra, next, { remove: delta < 0 ? lessonDate : null });
    this.balance = next;
    this.changed = true;
    this.tx.delete(sessionLogsCol(this.db, this.academyId, this.studentId).doc(ledgerId));
  }

  get currentBalance(): number {
    return this.balance;
  }

  /** 학생 문서 한 번 갱신(바뀐 것이 있을 때만). `extra`가 비면 필드 삭제 */
  commit(extraFields: Record<string, unknown> = {}): void {
    if (!this.changed && Object.keys(extraFields).length === 0) return;
    this.tx.update(this.studentRef, {
      ...(this.changed
        ? {
          sessionBalance: this.balance,
          extraSessionDates: this.extra.length > 0 ? this.extra : FieldValue.delete(),
        }
        : {}),
      ...extraFields,
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
}
