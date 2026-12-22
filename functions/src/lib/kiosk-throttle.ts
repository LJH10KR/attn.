import { FieldValue, Timestamp } from "firebase-admin/firestore";

/**
 * 키오스크 오입력 제한(3-D) — 기기 문서(`kioskDevices/{id}`)의 카운터. 판단은 Firestore 없는 순수 함수(단위 테스트).
 * - 번호 찾기(`number*`): 그 기기에서 **연속 실패 5번 → 30초 대기**, 성공하면 초기화(결정 Q9).
 * - 끄기 비밀번호(`exit*`): 연속 실패 5번 → 15분(학원 로그인 잠금과 따로 — 남이 잠가 둔 시간에 끄지 못하는 일 방지, Q4).
 */

export type AttemptRule = { maxFailures: number; lockMs: number };
export const NUMBER_RULE: AttemptRule = { maxFailures: 5, lockMs: 30_000 };
export const EXIT_RULE: AttemptRule = { maxFailures: 5, lockMs: 15 * 60_000 };

export type AttemptState = { failures: number; lockedUntilMs: number | null };
export const NO_ATTEMPTS: AttemptState = { failures: 0, lockedUntilMs: null };

/** 지금 잠겨 있으면 남은 시간(ms), 아니면 0 */
export function lockRemainingMs(state: AttemptState, now: number): number {
  return state.lockedUntilMs !== null && state.lockedUntilMs > now ? state.lockedUntilMs - now : 0;
}

/** 틀렸을 때의 다음 상태 — 잠금이 풀렸으면 처음부터 세고, 한도에 닿으면 잠그면서 횟수를 0으로 */
export function afterMiss(state: AttemptState, now: number, rule: AttemptRule): AttemptState {
  const base = state.lockedUntilMs !== null && state.lockedUntilMs <= now ? NO_ATTEMPTS : state;
  const failures = base.failures + 1;
  if (failures >= rule.maxFailures) return { failures: 0, lockedUntilMs: now + rule.lockMs };
  return { failures, lockedUntilMs: base.lockedUntilMs };
}

export type AttemptDecision =
  /** 이번 시도를 검증해도 된다 — `next`를 검증 전에 저장(한도에 닿는 시도면 이미 잠긴 상태), `locksNow`면 틀렸을 때 잠금 응답 */
  | { allowed: true; next: AttemptState; locksNow: boolean }
  /** 잠겨 있다 — 비밀번호를 검증하지 않고 거부(쓰지 않음) */
  | { allowed: false; retryAfterMs: number };

/**
 * 시도 **전에** 부르는 판단(동시 요청으로 한도를 넘겨 대입하지 못하게 — `login-throttle.ts`의 `beginLoginAttempt`와 같은 방식).
 * 잠금 중이면 맞는 비밀번호도 거부하고, 아니면 이번 시도를 센 상태를 돌려준다. 한도에 닿는 시도는 검증 결과와 상관없이 이미 잠근다
 * (그 시도가 맞으면 끄기 성공 — 기기 문서가 지워진다 — 틀리면 잠금 응답). 한도는 기기별 `maxFailures`번의 검증이다.
 */
export function beginAttempt(state: AttemptState, now: number, rule: AttemptRule): AttemptDecision {
  const remaining = lockRemainingMs(state, now);
  if (remaining > 0) return { allowed: false, retryAfterMs: remaining };
  const next = afterMiss(state, now, rule);
  return { allowed: true, next, locksNow: next.lockedUntilMs !== null && next.lockedUntilMs > now };
}

export function isLockedNow(state: AttemptState, now: number): boolean {
  return lockRemainingMs(state, now) > 0;
}

export function readAttemptState(data: FirebaseFirestore.DocumentData | undefined, prefix: "number" | "exit"): AttemptState {
  const failures = data?.[`${prefix}Failures`];
  const locked = data?.[`${prefix}LockedUntil`];
  return {
    failures: typeof failures === "number" && Number.isInteger(failures) && failures > 0 ? failures : 0,
    lockedUntilMs: locked instanceof Timestamp ? locked.toMillis() : null,
  };
}

export function attemptFields(state: AttemptState, prefix: "number" | "exit") {
  return {
    [`${prefix}Failures`]: state.failures,
    [`${prefix}LockedUntil`]: state.lockedUntilMs === null ? FieldValue.delete() : Timestamp.fromMillis(state.lockedUntilMs),
  };
}
