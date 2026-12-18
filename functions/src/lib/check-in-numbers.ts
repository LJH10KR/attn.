import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

/**
 * 출첵번호(3-D) — 학원 안에서 겹치지 않는 4자리 무작위(1000~9999, 앞자리 0 없음).
 * - 번호표 `academies/{id}/checkInNumbers/{번호}` = `{studentId}` — 문서 ID가 번호라 겹침을 문서 존재로 막고 번호 찾기가 문서 한 건 읽기.
 * - 역방향 `students/{id}/serverSecrets/checkInNumber` = `{number}`(서버만) — **둘은 항상 같은 트랜잭션에서 쓴다.**
 *   발급·재발급·반납이 모두 이 단일 문서 읽기로 시작하므로 같은 원생에게 일이 겹쳐도 한쪽이 충돌·재시도되어 번호가 둘 생기지 않는다.
 * - 학생 문서 본문에는 두지 않는다(선생님도 학생 문서를 읽음). 쓰기는 서버만.
 */

export const CHECK_IN_NUMBER_MIN = 1000;
export const CHECK_IN_NUMBER_MAX = 9999;
export const CHECK_IN_CANDIDATES = 12;
const MAX_ATTEMPTS = 3;

export type CheckInNumberVia = "auto" | "reissue" | "backfill";

/** 서로 다른 후보 `count`개(범위 안 정수, 문자열) — `rng`는 [0,1) */
export function drawCheckInNumbers(count: number, rng: () => number = Math.random): string[] {
  const span = CHECK_IN_NUMBER_MAX - CHECK_IN_NUMBER_MIN + 1;
  const picked = new Set<string>();
  const limit = Math.min(count, span);
  while (picked.size < limit) {
    picked.add(String(CHECK_IN_NUMBER_MIN + Math.min(span - 1, Math.floor(rng() * span))));
  }
  return [...picked];
}

/** 후보 중 이미 쓰는 번호가 아닌 첫 번째 — 없으면 null */
export function pickFreeNumber(candidates: readonly string[], taken: ReadonlySet<string>): string | null {
  return candidates.find((n) => !taken.has(n)) ?? null;
}

export function isCheckInNumber(raw: unknown): raw is string {
  return typeof raw === "string" && /^[1-9]\d{3}$/.test(raw);
}

export function checkInTicketRef(db: admin.firestore.Firestore, academyId: string, number: string) {
  return db.doc(`academies/${academyId}/checkInNumbers/${number}`);
}

export function checkInPointerRef(db: admin.firestore.Firestore, academyId: string, studentId: string) {
  return db.doc(`academies/${academyId}/students/${studentId}/serverSecrets/checkInNumber`);
}

/** 출첵번호 사용 여부 — 값이 없으면 켬(새 학원 기본) */
export async function getCheckInNumberEnabled(db: admin.firestore.Firestore, academyId: string): Promise<boolean> {
  const snap = await db.doc(`academies/${academyId}/meta/kioskSettings`).get();
  return snap.get("checkInNumberEnabled") !== false;
}

export type IssueResult =
  | { kind: "missing" }
  | { kind: "existing"; number: string }
  | { kind: "issued"; number: string };

/**
 * 번호 발급 — `replace` 거짓이면 이미 있을 때 그대로(멱등), 참이면 새 번호로 바꿈(재발급).
 * 트랜잭션은 읽기가 먼저 — 후보 12개를 한 번에 읽고 빈 번호에 만든다. 모두 차 있으면 새 후보로 다시(최대 3번).
 */
export async function issueCheckInNumber(
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
  via: CheckInNumberVia,
  opts: { replace?: boolean; rng?: () => number } = {},
): Promise<IssueResult> {
  const studentRef = db.doc(`academies/${academyId}/students/${studentId}`);
  const pointerRef = checkInPointerRef(db, academyId, studentId);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const result = await db.runTransaction(async (tx): Promise<IssueResult | { kind: "full" }> => {
      const [studentSnap, pointerSnap] = await tx.getAll(studentRef, pointerRef);
      if (!studentSnap!.exists) return { kind: "missing" };
      const existingRaw = pointerSnap!.get("number");
      const existing = isCheckInNumber(existingRaw) ? existingRaw : null;
      if (existing && !opts.replace) return { kind: "existing", number: existing };
      const candidates = drawCheckInNumbers(CHECK_IN_CANDIDATES, opts.rng).filter((n) => n !== existing);
      const snaps = await tx.getAll(...candidates.map((n) => checkInTicketRef(db, academyId, n)));
      const taken = new Set(snaps.filter((s) => s.exists).map((s) => s.id));
      const free = pickFreeNumber(candidates, taken);
      if (!free) return { kind: "full" };
      if (existing) tx.delete(checkInTicketRef(db, academyId, existing));
      tx.create(checkInTicketRef(db, academyId, free), { studentId, createdAt: FieldValue.serverTimestamp(), createdVia: via });
      tx.set(pointerRef, { number: free, updatedAt: FieldValue.serverTimestamp() });
      return { kind: "issued", number: free };
    });
    if (result.kind !== "full") return result;
  }
  throw new HttpsError("resource-exhausted", "출첵번호를 만들지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
}

/** 멱등 발급 — 이미 있으면 그대로, 학생 문서가 없으면 null */
export async function ensureCheckInNumber(
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
  via: CheckInNumberVia = "auto",
): Promise<{ number: string; created: boolean } | null> {
  const r = await issueCheckInNumber(db, academyId, studentId, via);
  return r.kind === "missing" ? null : { number: r.number, created: r.kind === "issued" };
}

/** 학생 삭제 때 — 번호표 문서 참조(역방향 문서를 먼저 읽음). 번호가 없으면 빈 배열 */
export async function checkInTicketRefsForStudent(
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
): Promise<admin.firestore.DocumentReference[]> {
  const snap = await checkInPointerRef(db, academyId, studentId).get();
  const n = snap.get("number");
  return isCheckInNumber(n) ? [checkInTicketRef(db, academyId, n)] : [];
}
