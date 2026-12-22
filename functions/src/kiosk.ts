import * as crypto from "node:crypto";
import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { requireId, writeArrival, sendArrivalNotification } from "./attendance";
import { recordDepartureCore } from "./attendance-departure";
import type { AttendanceSender } from "./attendance-send-core";
import { assertFreshAppCheck, ONE_SHOT_APP_CHECK_OPTIONS } from "./lib/app-check";
import { assertPermission } from "./lib/academy-access";
import { academyDeletionRef } from "./lib/academy-deletion-state";
import { seoulDateString, KIOSK_OUTCOME_MESSAGES, type KioskOutcome } from "./lib/attendance-rules";
import { getCheckInNumberEnabled, checkInTicketRef, isCheckInNumber } from "./lib/check-in-numbers";
import {
  assertKioskSession,
  isDeviceId,
  isWeakKioskPassword,
  KIOSK_DEVICE_LIMIT_MESSAGE,
  KIOSK_LOGIN_FAILED_MESSAGE,
  KIOSK_MAX_DEVICES,
  KIOSK_SIGNED_OUT_MESSAGE,
  KIOSK_PASSWORD_RE,
  KIOSK_WEAK_PASSWORD_MESSAGE,
  kioskDeviceRef,
  kioskSecretRef,
  kioskSettingsRef,
  kioskUid,
  normalizeKioskAcademyId,
  readDeviceIds,
} from "./lib/kiosk-auth";
import {
  afterMiss,
  attemptFields,
  beginAttempt,
  EXIT_RULE,
  isLockedNow,
  lockRemainingMs,
  NO_ATTEMPTS,
  NUMBER_RULE,
  readAttemptState,
} from "./lib/kiosk-throttle";
import { verifyLoginPasswordThrottled } from "./lib/login-throttle";
import {
  hasLoginSecret,
  hashPassword,
  simulatePasswordCheck,
  verifyPassword,
} from "./lib/password-hash";
import { batchDeleteRefs } from "./lib/firestore-cleanup";
import { displayGrade, gradeLabel, isActiveStudent, kstYear } from "./lib/student-profile";

/**
 * 출석 키오스크(3-D) — 학원 화면 밖 전용 주소(`/kiosk`)의 전용 로그인.
 * 학원당 Auth 계정 1개(`kiosk_{학원ID}`) + 기기 최대 3대 등록. 키오스크 함수는 `assertKioskSession`(토큰 + 기기 등록)을 거친다.
 * 설계·결정: `docs/stage3-handoff/3-D-plan.md`.
 */

const FIRESTORE_LEGACY_KIOSK_FIELDS_DELETE = {
  exitPinHash: FieldValue.delete(),
  exitPinFailedAttempts: FieldValue.delete(),
  exitPinLockedAt: FieldValue.delete(),
  requireStudentCheckInPin: FieldValue.delete(),
} as const;

const DEVICE_NAME_MAX = 20;

export type KioskSettingsPublic = { checkInNumberEnabled: boolean; passwordSet: boolean };

function readSettings(snap: FirebaseFirestore.DocumentSnapshot): KioskSettingsPublic {
  return { checkInNumberEnabled: snap.get("checkInNumberEnabled") !== false, passwordSet: snap.get("passwordSet") === true };
}

async function loginFailed(password: unknown): Promise<never> {
  await simulatePasswordCheck(typeof password === "string" ? password : "");
  throw new HttpsError("permission-denied", KIOSK_LOGIN_FAILED_MESSAGE);
}

/** 끄기 잠금 문구(학원 로그인 잠금 문구와 따로) */
function exitLockedMessage(retryAfterMs: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60000));
  return `비밀번호를 여러 번 틀려 끄기가 잠시 잠겼습니다. ${minutes}분 뒤에 다시 시도해 주세요. 급하면 전체설정 › 출석 키오스크에서 이 기기를 로그아웃하세요.`;
}

function cleanDeviceName(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, DEVICE_NAME_MAX) : "";
}

function firstFreeDeviceName(used: ReadonlySet<string>): string {
  for (let i = 1; i <= KIOSK_MAX_DEVICES + 1; i += 1) {
    const name = `키오스크 ${i}`;
    if (!used.has(name)) return name;
  }
  return "키오스크";
}

// ── 로그인 ────────────────────────────────────────────────────────────────────

/**
 * 키오스크 Auth 계정에 연결된 로그인 수단(이메일·Google 등)이 있으면 풀어 둔다(교차 검토 X2 보강 — 방어는 uid 접두 판별이 본체).
 * 키오스크 계정은 커스텀 토큰으로만 로그인한다. 실패해도 로그인은 막지 않는다(계정이 아직 없으면 처음 로그인이라 연결된 것도 없다).
 */
async function unlinkKioskSignInMethods(uid: string): Promise<void> {
  try {
    const user = await admin.auth().getUser(uid);
    const providers = user.providerData.map((p) => p.providerId);
    if (providers.length > 0) {
      await admin.auth().updateUser(uid, { providersToUnlink: providers });
      logger.warn("kioskLogin: 키오스크 계정에 연결된 로그인 수단을 해제", { uid, providers });
    }
  } catch (e) {
    if ((e as { code?: string })?.code !== "auth/user-not-found") logger.warn("kioskLogin: 연결된 로그인 수단 확인 실패", { uid, e });
  }
}

/**
 * 키오스크 로그인 — 로그인 없이 부르므로 App Check 1회용 토큰(2-L·2-M과 같게). 학원 ID(`o3_a1`) + 6자리 비밀번호.
 * 실패 응답은 하나(없는 학원·삭제 중·비밀번호 미설정·틀린 비밀번호 구분 불가, 같은 비용). 잠금(5번 → 15분)은 새 로그인만.
 */
export const kioskLogin = onCall(ONE_SHOT_APP_CHECK_OPTIONS, async (request) => {
  assertFreshAppCheck(request);
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = normalizeKioskAcademyId(data.academyId);
  const password = typeof data.password === "string" ? data.password.trim() : "";
  if (!academyId || !KIOSK_PASSWORD_RE.test(password)) return loginFailed(password);

  const db = admin.firestore();
  const secretRef = kioskSecretRef(db, academyId);
  const [academySnap, deletionSnap, secretSnap] = await db.getAll(
    db.doc(`academies/${academyId}`),
    academyDeletionRef(db, academyId),
    secretRef,
  );
  if (!academySnap!.exists || deletionSnap!.exists || !hasLoginSecret(secretSnap!.data())) return loginFailed(password);
  const version0 = (secretSnap!.get("passwordVersion") as number | undefined) ?? 0;

  await verifyLoginPasswordThrottled(db, secretRef, password, KIOSK_LOGIN_FAILED_MESSAGE);

  // 기기 등록 — 기준은 `secrets/kiosk.deviceIds` 하나(같은 문서를 읽고 쓰므로 동시 로그인이 직렬화된다)
  const requestedDeviceId = isDeviceId(data.deviceId) ? data.deviceId : null;
  const wantedName = cleanDeviceName(data.deviceName);
  const device = await db.runTransaction(async (tx) => {
    const fresh = await tx.get(secretRef);
    if (!fresh.exists || ((fresh.get("passwordVersion") as number | undefined) ?? 0) !== version0) {
      throw new HttpsError("aborted", "비밀번호가 바뀌었습니다. 다시 시도해 주세요.");
    }
    const rawIds = readDeviceIds(fresh.data());
    const rawSnaps = rawIds.length > 0 ? await tx.getAll(...rawIds.map((id) => kioskDeviceRef(db, academyId, id))) : [];
    // 기기 문서가 없는 ID는 설정 화면에 보이지 않아 지울 수 없는 빈 자리 — 세지 않고 이 저장에서 함께 정리한다
    const ids = rawIds.filter((_, i) => rawSnaps[i]!.exists);
    const deviceSnaps = rawSnaps.filter((s) => s.exists);
    const pruned = ids.length !== rawIds.length;
    const used = new Set(deviceSnaps.flatMap((s) => (typeof s.get("name") === "string" ? [s.get("name") as string] : [])));
    if (requestedDeviceId && ids.includes(requestedDeviceId)) {
      // 이미 등록된 기기가 다시 로그인 — 그 자리를 다시 쓴다(이름 유지)
      const snap = deviceSnaps[ids.indexOf(requestedDeviceId)]!;
      const name = snap.exists && typeof snap.get("name") === "string" ? (snap.get("name") as string) : wantedName || firstFreeDeviceName(used);
      tx.set(
        kioskDeviceRef(db, academyId, requestedDeviceId),
        snap.exists
          ? { lastUsedAt: FieldValue.serverTimestamp() }
          : { name, createdAt: FieldValue.serverTimestamp(), lastUsedAt: FieldValue.serverTimestamp() },
        { merge: true },
      );
      if (pruned) tx.update(secretRef, { deviceIds: ids });
      return { id: requestedDeviceId, name };
    }
    if (ids.length >= KIOSK_MAX_DEVICES) {
      throw new HttpsError("failed-precondition", KIOSK_DEVICE_LIMIT_MESSAGE, { reason: "kiosk_device_limit" });
    }
    const id = crypto.randomUUID();
    const name = wantedName && !used.has(wantedName) ? wantedName : firstFreeDeviceName(used);
    tx.update(secretRef, { deviceIds: [...ids, id] }); // 빈 자리를 뺀 목록 + 새 기기
    tx.set(kioskDeviceRef(db, academyId, id), {
      name,
      createdAt: FieldValue.serverTimestamp(),
      lastUsedAt: FieldValue.serverTimestamp(),
    });
    return { id, name };
  });

  await unlinkKioskSignInMethods(kioskUid(academyId));
  const customToken = await admin.auth().createCustomToken(kioskUid(academyId), { role: "kiosk", kioskAcademyId: academyId });
  const academyName = academySnap!.get("name");
  return {
    ok: true as const,
    customToken,
    academyId,
    deviceId: device.id,
    deviceName: device.name,
    academyName: typeof academyName === "string" ? academyName : "",
  };
});

// ── 원장 설정(전체설정 권한) ─────────────────────────────────────────────────

/** 키오스크 비밀번호 설정·변경 — 모든 기기 로그아웃(기기 등록 삭제 + 토큰 폐기). 중간에 실패하면 같은 호출을 다시 하면 끝난다 */
export const setKioskPassword = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const password = typeof data.password === "string" ? data.password.trim() : "";
  if (!KIOSK_PASSWORD_RE.test(password)) {
    throw new HttpsError("invalid-argument", "키오스크 비밀번호는 숫자 6자리여야 합니다.");
  }
  if (isWeakKioskPassword(password)) throw new HttpsError("invalid-argument", KIOSK_WEAK_PASSWORD_MESSAGE);

  const db = admin.firestore();
  await assertPermission(db, academyId, request.auth.uid, request.auth.token, "settings.general");

  const passwordHash = await hashPassword(password);
  const secretRef = kioskSecretRef(db, academyId);
  // ① 비밀번호 + 기기 기준(deviceIds)·기기 문서 삭제를 한 트랜잭션에서
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(secretRef);
    const ids = readDeviceIds(snap.data());
    const version = ((snap.get("passwordVersion") as number | undefined) ?? 0) + 1;
    tx.set(
      secretRef,
      {
        passwordHash,
        passwordVersion: version,
        passwordUpdatedAt: FieldValue.serverTimestamp(),
        passwordUpdatedByUid: request.auth!.uid,
        loginFailures: 0,
        loginLockedUntil: FieldValue.delete(),
        deviceIds: [],
      },
      { merge: true },
    );
    for (const id of ids) tx.delete(kioskDeviceRef(db, academyId, id));
  });
  // 안전망: 지금 기준(deviceIds)에 없는 남은 기기 문서만 정리 — 그 사이 새로 로그인한 기기는 건드리지 않는다
  // 컬렉션을 **먼저** 읽고 기준(deviceIds)을 나중에 읽는다 — 그 사이 로그인한 기기는 기준에 있으므로 지우지 않는다(교차 검토 X6)
  const deviceDocs = (await db.collection(`academies/${academyId}/kioskDevices`).get()).docs;
  const liveIds = new Set(readDeviceIds((await secretRef.get()).data()));
  const strays = deviceDocs.filter((d) => !liveIds.has(d.id));
  await batchDeleteRefs(db, strays.map((d) => d.ref));
  // ② 설정 표시 + 옛 종료 PIN 필드 정리
  await kioskSettingsRef(db, academyId).set(
    {
      passwordSet: true,
      passwordUpdatedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      ...FIRESTORE_LEGACY_KIOSK_FIELDS_DELETE,
    },
    { merge: true },
  );
  // ③ 새 토큰 발급을 막는 안전망 — 기기별 로그아웃에는 쓰지 않는다(uid를 3대가 공유)
  await admin.auth().revokeRefreshTokens(kioskUid(academyId)).catch((e: { code?: string }) => {
    if (e?.code !== "auth/user-not-found") throw e;
  });
  return { ok: true as const };
});

/** 출첵번호 켜기·끄기 */
export const updateKioskSettings = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  if (typeof data.checkInNumberEnabled !== "boolean") throw new HttpsError("invalid-argument", "변경할 설정이 없습니다.");
  const db = admin.firestore();
  await assertPermission(db, academyId, request.auth.uid, request.auth.token, "settings.general");
  const ref = kioskSettingsRef(db, academyId);
  await ref.set(
    {
      checkInNumberEnabled: data.checkInNumberEnabled,
      updatedAt: FieldValue.serverTimestamp(),
      ...FIRESTORE_LEGACY_KIOSK_FIELDS_DELETE,
    },
    { merge: true },
  );
  return { ok: true as const, settings: readSettings(await ref.get()) };
});

/** 기기별 로그아웃 — 그 기기를 deviceIds에서 빼고 기기 문서를 지움(한 트랜잭션, 토큰 폐기 없음) */
export const removeKioskDevice = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  if (!isDeviceId(data.deviceId)) throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  const deviceId = data.deviceId;
  const db = admin.firestore();
  await assertPermission(db, academyId, request.auth.uid, request.auth.token, "settings.general");
  await removeDeviceTx(db, academyId, deviceId);
  return { ok: true as const };
});

async function removeDeviceTx(db: admin.firestore.Firestore, academyId: string, deviceId: string): Promise<void> {
  const secretRef = kioskSecretRef(db, academyId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(secretRef);
    const ids = readDeviceIds(snap.data());
    if (snap.exists && ids.includes(deviceId)) tx.update(secretRef, { deviceIds: ids.filter((x) => x !== deviceId) });
    tx.delete(kioskDeviceRef(db, academyId, deviceId));
  });
}

// ── 키오스크 기기(로그인된 키오스크 + 등록된 기기) ────────────────────────────

/** 원생 한 줄 — 찾기에 필요한 것만(이름·학년·전화 끝 4자리·대표 보호자 이름 첫 글자) */
export type KioskStudentRow = { id: string; name: string; gradeLabel: string; last4: string; hint: string };

function lastFour(phone: unknown): string {
  const d = typeof phone === "string" ? phone.replace(/\D/g, "") : "";
  return d.length >= 4 ? d.slice(-4) : "";
}

export function kioskStudentRow(id: string, data: FirebaseFirestore.DocumentData, nowYear: number = kstYear()): KioskStudentRow | null {
  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (!name) return null;
  const guardians = Array.isArray(data.guardians) ? (data.guardians as Record<string, unknown>[]) : [];
  const primary = guardians.find((g) => g?.isPrimary === true) ?? guardians[0];
  // 전화 끝 4자리는 원생 번호, 없으면 대표 보호자 번호(지금 키오스크와 같은 규칙)
  const studentPhone = typeof data.phone === "string" && data.phone.trim() ? data.phone : null;
  const last4 = lastFour(studentPhone ?? primary?.phone);
  const guardianName = typeof primary?.name === "string" ? primary.name.trim() : "";
  return {
    id,
    name,
    gradeLabel: gradeLabel(displayGrade(data.grade, data.gradeYear, nowYear)),
    last4,
    hint: guardianName ? Array.from(guardianName)[0]! : "",
  };
}

/** 찾기용 목록 — 재원(enrolled) 원생만, 이름순. 전화 전체·보호자 전체 이름·연결 정보는 보내지 않는다 */
export const kioskListStudents = onCall(async (request) => {
  const data = (request.data ?? {}) as Record<string, unknown>;
  const db = admin.firestore();
  const session = await assertKioskSession(db, request, data.deviceId);
  const [snap, academySnap, enabled] = await Promise.all([
    db
      .collection(`academies/${session.academyId}/students`)
      .where("status", "==", "enrolled")
      .select("name", "grade", "gradeYear", "phone", "guardians")
      .get(),
    db.doc(`academies/${session.academyId}`).get(),
    getCheckInNumberEnabled(db, session.academyId),
  ]);
  const nowYear = kstYear();
  const students = snap.docs
    .flatMap((d) => {
      const row = kioskStudentRow(d.id, d.data(), nowYear);
      return row ? [row] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name, "ko"));
  const name = academySnap.get("name");
  return {
    ok: true as const,
    academyName: typeof name === "string" ? name : "",
    deviceName: session.device.name,
    numberEnabled: enabled,
    students,
    serverTime: Date.now(),
  };
});

/**
 * 번호로 찾기 — 서버가 번호표 한 건 + 원생 한 건만 읽는다(번호 목록을 기기로 보내지 않음).
 * 기기별 연속 실패 5번 → 30초 대기(서버 기준, 성공하면 초기화). 재원이 아닌 원생은 없는 번호와 같은 응답.
 */
export const kioskFindByNumber = onCall(async (request) => {
  const data = (request.data ?? {}) as Record<string, unknown>;
  const db = admin.firestore();
  const session = await assertKioskSession(db, request, data.deviceId);
  if (!isCheckInNumber(data.number)) throw new HttpsError("invalid-argument", "출첵번호 4자리를 입력해 주세요.");
  const number = data.number;
  if (!(await getCheckInNumberEnabled(db, session.academyId))) {
    throw new HttpsError("failed-precondition", "출첵번호를 사용하지 않는 학원입니다.");
  }
  const deviceRef = kioskDeviceRef(db, session.academyId, session.device.id);
  return db.runTransaction(async (tx) => {
    const now = Date.now();
    const deviceSnap = await tx.get(deviceRef);
    // 읽는 사이 이 기기가 로그아웃(문서 삭제)됐으면 `tx.update`가 internal 오류가 되므로 로그아웃 응답으로
    if (!deviceSnap.exists) throw new HttpsError("unauthenticated", KIOSK_SIGNED_OUT_MESSAGE, { reason: "kiosk_signed_out" });
    const state = readAttemptState(deviceSnap.data(), "number");
    if (isLockedNow(state, now)) {
      return { ok: true as const, status: "locked" as const, retryAfterSec: Math.ceil(lockRemainingMs(state, now) / 1000) };
    }
    const ticketSnap = await tx.get(checkInTicketRef(db, session.academyId, number));
    const studentId = ticketSnap.exists ? ticketSnap.get("studentId") : null;
    const studentSnap = typeof studentId === "string" ? await tx.get(db.doc(`academies/${session.academyId}/students/${studentId}`)) : null;
    const row =
      studentSnap?.exists && isActiveStudent(studentSnap.data()!) ? kioskStudentRow(studentSnap.id, studentSnap.data()!) : null;
    if (row) {
      if (state.failures > 0 || state.lockedUntilMs !== null) tx.update(deviceRef, attemptFields(NO_ATTEMPTS, "number"));
      return { ok: true as const, status: "found" as const, student: row };
    }
    const next = afterMiss(state, now, NUMBER_RULE);
    tx.update(deviceRef, attemptFields(next, "number"));
    if (isLockedNow(next, now)) {
      return { ok: true as const, status: "locked" as const, retryAfterSec: Math.ceil(NUMBER_RULE.lockMs / 1000) };
    }
    return { ok: true as const, status: "not_found" as const };
  });
});

/**
 * [등원]/[하원] — 학생이 직접 고른 버튼대로 처리한다(자동 판단·지각 판정·반 출석 연결 없음).
 * 예상되는 상태(이미 등원·등원 기록 없음 등)는 오류가 아니라 `outcome` 코드 + 서버 문구로 돌려준다(D8).
 */
export const kioskCheckIn = onCall(async (request) => {
  const data = (request.data ?? {}) as Record<string, unknown>;
  const db = admin.firestore();
  const session = await assertKioskSession(db, request, data.deviceId);
  const studentId = requireId(data.studentId);
  if (data.action !== "arrive" && data.action !== "depart") throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  const action: "arrive" | "depart" = data.action;

  const result = (outcome: KioskOutcome, studentName: string) => ({
    ok: true as const,
    outcome,
    message: KIOSK_OUTCOME_MESSAGES[outcome],
    studentName,
    at: Date.now(),
  });

  const studentSnap = await db.doc(`academies/${session.academyId}/students/${studentId}`).get();
  if (!studentSnap.exists || !isActiveStudent(studentSnap.data()!)) return result("not_enrolled", "");
  const studentData = studentSnap.data() as Record<string, unknown>;
  const studentName = typeof studentData.name === "string" ? studentData.name : "";

  const sender: AttendanceSender = {
    role: "student_kiosk",
    actorUid: session.uid,
    source: "student_kiosk",
    device: session.device,
  };
  const date = seoulDateString();
  const { academyId } = session;

  if (action === "arrive") {
    // 등원 기록(2-I): 이미 등원이면 기록·알림 그대로, 차감 잠금 날짜면 기록은 그대로 두고 등원 알림은 보낸다(안전 알림 우선, ★8).
    // 미등원 날의 [등원]은 등원으로 바뀌고 딸린 결석을 되돌린다(3-C P1).
    const written = await writeArrival(db, { academyId, studentId, status: "present", sender, via: "kiosk", mode: "kiosk", date });
    if (!written.changed && !written.billedKept) return result("already_arrived", studentName);
    await sendArrivalNotification(db, { academyId, studentId, status: "present", sender, studentData, date });
    return result("arrived", studentName);
  }

  const departed = await recordDepartureCore(db, { mode: "kiosk", academyId, studentId, sender, studentData });
  if (departed.blocked) return result("depart_no_arrival", studentName);
  if (departed.alreadyLeft) return result("already_departed", studentName);
  return result("departed", studentName);
});

/**
 * 키오스크 끄기 — 비밀번호 6자리 확인 뒤 이 기기의 등록을 지운다(화면이 로그아웃). 오입력은 기기별로 5번 → 15분.
 * 시도 수는 비밀번호 검증 **전에** 기기 문서 트랜잭션에서 올리고 잠금도 그 안에서 판단한다(동시 요청이 한도를 넘겨 대입하지 못하게,
 * 3-D 교차 검토 X1). 잠금 중이면 맞는 비밀번호도 거부한다. 맞으면 기기 등록과 기기 문서(카운터 포함)를 지운다.
 */
export const kioskExit = onCall(async (request) => {
  const data = (request.data ?? {}) as Record<string, unknown>;
  const db = admin.firestore();
  const session = await assertKioskSession(db, request, data.deviceId);
  const password = typeof data.password === "string" ? data.password.trim() : "";
  if (!KIOSK_PASSWORD_RE.test(password)) throw new HttpsError("invalid-argument", "키오스크 비밀번호는 숫자 6자리입니다.");

  const deviceRef = kioskDeviceRef(db, session.academyId, session.device.id);
  const attempt = await db.runTransaction(async (tx) => {
    const deviceSnap = await tx.get(deviceRef);
    if (!deviceSnap.exists) throw new HttpsError("unauthenticated", KIOSK_SIGNED_OUT_MESSAGE, { reason: "kiosk_signed_out" });
    const decision = beginAttempt(readAttemptState(deviceSnap.data(), "exit"), Date.now(), EXIT_RULE);
    if (decision.allowed) tx.update(deviceRef, attemptFields(decision.next, "exit"));
    return decision;
  });
  if (!attempt.allowed) {
    throw new HttpsError("resource-exhausted", exitLockedMessage(attempt.retryAfterMs), { reason: "kiosk_exit_locked" });
  }
  const secretSnap = await kioskSecretRef(db, session.academyId).get();
  if (!(await verifyPassword(password, secretSnap.get("passwordHash")))) {
    if (attempt.locksNow) {
      throw new HttpsError("resource-exhausted", exitLockedMessage(EXIT_RULE.lockMs), { reason: "kiosk_exit_locked" });
    }
    throw new HttpsError("permission-denied", "비밀번호가 맞지 않습니다.");
  }
  // 맞음 — 기기 문서(시도 수·잠금 포함)를 지우므로 카운터를 따로 되돌릴 필요가 없다
  await removeDeviceTx(db, session.academyId, session.device.id);
  logger.info("kioskExit", { academyId: session.academyId, deviceId: session.device.id });
  return { ok: true as const };
});

