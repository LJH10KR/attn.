import * as admin from "firebase-admin";
import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { academyDeletionRef } from "./academy-deletion-state";
import { ACADEMY_ATTN_ID_RE } from "./attn-id";

/**
 * 키오스크 전용 로그인(3-D) 공용 — 계정·토큰·기기 확인.
 * - 학원당 Auth 계정 1개 `kiosk_{학원ID}`, 커스텀 토큰 클레임 `{ role: "kiosk", kioskAcademyId }`만
 *   (`academyId`·`membershipStatus`를 쓰지 않아 `role`/`academyId`로 판단하는 기존 코드에 우연히 맞지 않는다).
 * - 클레임은 `setCustomUserClaims`로 저장하지 않으므로 `listUsers().customClaims`에 없다 → 계정 판별은 uid 접두.
 * - 비밀번호·기기 목록은 `academies/{id}/secrets/kiosk`(서버 전용), 기기 상세는 `kioskDevices/{기기ID}`.
 */

export const KIOSK_UID_PREFIX = "kiosk_";
export const KIOSK_MAX_DEVICES = 3;
/** 마지막 사용 시각은 이 간격보다 오래됐을 때만 갱신 */
export const KIOSK_LAST_USED_REFRESH_MS = 5 * 60 * 1000;

export const KIOSK_LOGIN_FAILED_MESSAGE = "학원 ID 또는 비밀번호가 맞지 않습니다.";
export const KIOSK_DEVICE_LIMIT_MESSAGE =
  "이미 키오스크 3대가 등록되어 있습니다. 설정에서 기기를 로그아웃한 뒤 다시 시도해 주세요.";
export const KIOSK_SIGNED_OUT_MESSAGE = "이 기기는 로그아웃되었습니다. 다시 로그인해 주세요.";
export const KIOSK_FORBIDDEN_MESSAGE = "키오스크 계정으로는 할 수 없는 작업입니다.";

export function kioskUid(academyId: string): string {
  return `${KIOSK_UID_PREFIX}${academyId}`;
}

export function isKioskUid(uid: string): boolean {
  return uid.startsWith(KIOSK_UID_PREFIX);
}

/** `kiosk_` 접두를 뗀 학원 ID — 키오스크 uid가 아니면 null */
export function academyIdOfKioskUid(uid: string): string | null {
  return isKioskUid(uid) && uid.length > KIOSK_UID_PREFIX.length ? uid.slice(KIOSK_UID_PREFIX.length) : null;
}

/**
 * 키오스크 계정의 토큰인가 — 클레임(`kioskAcademyId`) **또는** uid 접두(`kiosk_`).
 * 키오스크 세션에서 이메일·Google 로그인 수단을 연결(`linkWithCredential`)하면 같은 uid의 클레임 없는 세션이 생기므로
 * 클레임만 보면 그 세션이 통과한다(3-D 교차 검토 X2). `kiosk_` uid는 `kioskLogin`만 만든다(다른 `createUser`는 모두 자동 uid).
 * 키오스크 함수(`assertKioskSession`)는 지금처럼 클레임이 있어야만 통과한다.
 */
export function isKioskToken(token: unknown): boolean {
  const t = token as { kioskAcademyId?: unknown; uid?: unknown } | null | undefined;
  if (typeof t?.kioskAcademyId === "string" && t.kioskAcademyId.length > 0) return true;
  return typeof t?.uid === "string" && isKioskUid(t.uid);
}

/** 키오스크 토큰이면 거부 — 로그인만 보는 함수·`assertPermission`에서 쓴다 */
export function assertNotKiosk(token: unknown): void {
  if (isKioskToken(token)) throw new HttpsError("permission-denied", KIOSK_FORBIDDEN_MESSAGE);
}

/**
 * 학원 ID 입력 정리 — 태블릿 자판의 대문자·앞뒤 공백, 맨 앞 숫자 0(영문 o 오타)을 구제하고
 * 실제 형식 `o{n}_a{m}`이 아니면 null(화면·서버 모두 같은 함수 규칙: 아니면 같은 실패 문구).
 */
export function normalizeKioskAcademyId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // 태블릿 자판은 "_"가 둘째 기호 화면에 있어 "-"·공백으로 치기 쉽다 → "_"로
  let v = raw.trim().toLowerCase().replace(/[-\s]+/g, "_");
  if (v.startsWith("0")) v = `o${v.slice(1)}`;
  return ACADEMY_ATTN_ID_RE.test(v) ? v : null;
}

export function kioskSecretRef(db: admin.firestore.Firestore, academyId: string) {
  return db.doc(`academies/${academyId}/secrets/kiosk`);
}

export function kioskDeviceRef(db: admin.firestore.Firestore, academyId: string, deviceId: string) {
  return db.doc(`academies/${academyId}/kioskDevices/${deviceId}`);
}

export function kioskSettingsRef(db: admin.firestore.Firestore, academyId: string) {
  return db.doc(`academies/${academyId}/meta/kioskSettings`);
}

/** 기기 ID 형식(`crypto.randomUUID`) — 경로에 쓰므로 반드시 검사 */
const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isDeviceId(raw: unknown): raw is string {
  return typeof raw === "string" && DEVICE_ID_RE.test(raw);
}

export function readDeviceIds(secret: FirebaseFirestore.DocumentData | undefined): string[] {
  const raw = secret?.deviceIds;
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
}

function signedOut(code: "unauthenticated" | "permission-denied"): HttpsError {
  return new HttpsError(code, KIOSK_SIGNED_OUT_MESSAGE, { reason: "kiosk_signed_out" });
}

export type KioskSession = {
  academyId: string;
  uid: string;
  device: { id: string; name: string };
};

/**
 * 키오스크 서버 함수의 첫 줄(3-D ★8) — 클레임 + **`secrets/kiosk.deviceIds`에 그 기기 ID가 있는지**(기기 기준은 이 배열 하나,
 * 기기 문서는 이름·카운터용) + 학원·삭제 표시. 학원 ID는 토큰에서만 읽는다(화면이 보낸 값을 믿지 않음).
 * 기기가 없으면 `reason: "kiosk_signed_out"` — 화면이 로그인 화면으로 보낸다.
 */
export async function assertKioskSession(
  db: admin.firestore.Firestore,
  request: { auth?: { uid: string; token: unknown } | null },
  deviceIdRaw: unknown,
): Promise<KioskSession> {
  const auth = request.auth;
  if (!auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const claimed = (auth.token as { kioskAcademyId?: unknown } | undefined)?.kioskAcademyId;
  if (typeof claimed !== "string" || !claimed || auth.uid !== kioskUid(claimed)) {
    throw new HttpsError("permission-denied", "키오스크 계정만 사용할 수 있습니다.");
  }
  const academyId = claimed;
  if (!isDeviceId(deviceIdRaw)) throw signedOut("unauthenticated");
  const deviceId = deviceIdRaw;

  const [academySnap, deletionSnap, secretSnap, deviceSnap] = await db.getAll(
    db.doc(`academies/${academyId}`),
    academyDeletionRef(db, academyId),
    kioskSecretRef(db, academyId),
    kioskDeviceRef(db, academyId, deviceId),
  );
  if (!academySnap!.exists) throw signedOut("permission-denied");
  if (deletionSnap!.exists) {
    throw new HttpsError("failed-precondition", "이 학원은 삭제하는 중이에요. 잠시 뒤 학원 목록을 확인해 주세요.", {
      reason: "academy_deleting",
    });
  }
  if (!readDeviceIds(secretSnap!.data()).includes(deviceId) || !deviceSnap!.exists) throw signedOut("unauthenticated");

  const lastUsed = deviceSnap!.get("lastUsedAt");
  if (!(lastUsed instanceof Timestamp) || Date.now() - lastUsed.toMillis() > KIOSK_LAST_USED_REFRESH_MS) {
    await deviceSnap!.ref.update({ lastUsedAt: Timestamp.now() }).catch(() => undefined);
  }
  const name = deviceSnap!.get("name");
  return { academyId, uid: auth.uid, device: { id: deviceId, name: typeof name === "string" ? name : "키오스크" } };
}

export const KIOSK_PASSWORD_RE = /^\d{6}$/;
export const KIOSK_WEAK_PASSWORD_MESSAGE = "너무 쉬운 비밀번호입니다. 다른 6자리 숫자를 입력해 주세요.";

/** 전부 같은 숫자(000000)·연속 오름차순/내림차순(123456·654321) — 6자리 숫자라 흔한 값만 막는다(Q3) */
export function isWeakKioskPassword(pw: string): boolean {
  if (!KIOSK_PASSWORD_RE.test(pw)) return false;
  const d = [...pw].map(Number);
  if (d.every((x) => x === d[0])) return true;
  const diffs = d.slice(1).map((x, i) => x - d[i]!);
  return diffs.every((x) => x === 1) || diffs.every((x) => x === -1);
}
