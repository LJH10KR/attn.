import { FirebaseError } from "firebase/app";
import { signInWithCustomToken, signOut } from "firebase/auth";
import { httpsCallable } from "firebase/functions";
import { getFirebaseAuth, getFirebaseFunctions } from "@/lib/firebase/client-app";
import { ensureAppCheck, oneShotCallable } from "@/lib/firebase/app-check";
import type { KioskStudent } from "./kiosk-search";

/** 서버 `KIOSK_OUTCOMES`(functions/src/lib/attendance-rules.ts)와 같은 코드 — 문구는 서버가 정해 `message`로 준다 */
export type KioskOutcome =
  | "arrived"
  | "already_arrived"
  | "departed"
  | "already_departed"
  | "depart_no_arrival"
  | "not_enrolled";

export type KioskCheckInResult = {
  outcome: KioskOutcome;
  message: string;
  studentName: string;
  /** 서버 시각(ms) */
  at: number;
};

export type KioskRoster = {
  academyName: string;
  deviceName: string;
  numberEnabled: boolean;
  students: KioskStudent[];
};

export type KioskNumberResult =
  | { status: "found"; student: KioskStudent }
  | { status: "not_found" }
  | { status: "locked"; retryAfterSec: number };

export type KioskLoginResult = {
  customToken: string;
  academyId: string;
  deviceId: string;
  deviceName: string;
  academyName: string;
};

/** 서버가 이 기기를 로그아웃된 것으로 본다(기기 삭제·비밀번호 변경·학원 삭제) — 화면이 로그인 화면으로 간다 */
export class KioskSignedOutError extends Error {
  constructor(message = "이 기기는 로그아웃되었습니다. 다시 로그인해 주세요.") {
    super(message);
    this.name = "KioskSignedOutError";
  }
}

export function kioskErrorReason(err: unknown): string | null {
  if (!(err instanceof FirebaseError)) return null;
  const details = (err as FirebaseError & { details?: unknown }).details;
  const reason = (details as { reason?: unknown } | null | undefined)?.reason;
  return typeof reason === "string" ? reason : null;
}

export function kioskErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof KioskSignedOutError) return err.message;
  if (err instanceof FirebaseError && err.message) return err.message;
  return fallback;
}

async function kioskCall<T>(name: string, data: Record<string, unknown>): Promise<T> {
  try {
    const res = await httpsCallable(getFirebaseFunctions(), name)(data);
    return res.data as T;
  } catch (err) {
    if (kioskErrorReason(err) === "kiosk_signed_out") throw new KioskSignedOutError();
    throw err;
  }
}

export function loadKioskRoster(deviceId: string): Promise<KioskRoster> {
  return kioskCall<KioskRoster & { ok: true }>("kioskListStudents", { deviceId });
}

export function findKioskStudentByNumber(deviceId: string, number: string): Promise<KioskNumberResult> {
  return kioskCall<KioskNumberResult>("kioskFindByNumber", { deviceId, number });
}

export function sendKioskCheckIn(deviceId: string, studentId: string, action: "arrive" | "depart"): Promise<KioskCheckInResult> {
  return kioskCall<KioskCheckInResult>("kioskCheckIn", { deviceId, studentId, action });
}

/** 키오스크 끄기 — 서버가 비밀번호를 확인하고 이 기기의 등록을 지운다(호출한 쪽이 이어서 로그아웃) */
export function exitKiosk(deviceId: string, password: string): Promise<void> {
  return kioskCall<void>("kioskExit", { deviceId, password });
}

/** 로그인 — 로그인 없이 부르므로 App Check 1회용 토큰(2-L·2-M과 같게). 토큰을 받는 것까지만(기존 계정 정리·로그인은 호출한 쪽) */
export async function requestKioskLogin(args: {
  academyId: string;
  password: string;
  deviceId: string | null;
  deviceName?: string;
}): Promise<KioskLoginResult> {
  await ensureAppCheck();
  const res = await oneShotCallable<Record<string, unknown>, KioskLoginResult>("kioskLogin")({
    academyId: args.academyId,
    password: args.password,
    ...(args.deviceId ? { deviceId: args.deviceId } : {}),
    ...(args.deviceName ? { deviceName: args.deviceName } : {}),
  });
  return res.data;
}

export async function signInKioskToken(customToken: string): Promise<void> {
  await signInWithCustomToken(getFirebaseAuth(), customToken);
}

export async function signOutKiosk(): Promise<void> {
  await signOut(getFirebaseAuth());
}
