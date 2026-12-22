"use client";

import type { User } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { resolveStaffLanding } from "@/lib/academy/staff-landing";
import { isRoleLoginPath } from "@/lib/auth/login-routes";
import { KIOSK_PATH, kioskAcademyIdFromClaims } from "@/lib/kiosk/kiosk-claims";
import { activationPathFromState, type RoleActivationState } from "./activation-path";
import {
  getFirebaseDbAfterAuthReady,
  getFirebaseFunctions,
} from "./client-app";
import { isActivationMirrorClientReadEnabled } from "./config";
import { confirmGoogleEmailIfLinked } from "./google-email-verification";
import {
  COLLECTIONS,
  USER_ACTIVATION_MIRROR_DOC_ID,
  USER_ACTIVATION_MIRROR_SCHEMA_VERSION,
  USER_SERVER_MIRROR_COLLECTION,
} from "./attn-schema";
import { fetchIsOwner, upsertOwnerProfile } from "./owner-profile";

export type SessionRedirectResult = "redirected" | "stay";

const ACTIVATION_CACHE_TTL_MS = 45_000;
const SESSION_DECISION_CACHE_TTL_MS = 3_000;

export type { RoleActivationState };

type ActivationCacheEntry = {
  state: RoleActivationState;
  cachedAt: number;
};

const teacherActivationCacheByUid = new Map<string, ActivationCacheEntry>();
const parentActivationCacheByUid = new Map<string, ActivationCacheEntry>();
const teacherActivationInFlightByUid = new Map<string, Promise<RoleActivationState>>();
const parentActivationInFlightByUid = new Map<string, Promise<RoleActivationState>>();
const sessionDecisionInFlightByUid = new Map<string, Promise<string | null>>();
const recentSessionDecisionByUid = new Map<
  string,
  { path: string | null; cachedAt: number }
>();

/**
 * uid별 캐시 세대 — `clearSessionDecisionCaches` 때마다 올린다. 비우기 전에 시작된 요청은 끝나도
 * 세대가 달라 캐시에 넣지 않는다(옛 판단이 다시 들어오지 않게).
 */
const cacheGenerationByUid = new Map<string, number>();

function cacheGeneration(uid: string): number {
  return cacheGenerationByUid.get(uid) ?? 0;
}

/**
 * 그 uid의 세션 판단 캐시를 모두 비운다 — 활성 상태 캐시(선생님·학부모), 3초 세션 판단 캐시, 진행 중 요청.
 * 첫 로그인처럼 계정 상태가 막 바뀐 뒤 부른다(남겨 두면 `/`이 옛 "첫 로그인 전" 판단으로 설정 화면에 보냄).
 */
export function clearSessionDecisionCaches(uid: string): void {
  teacherActivationCacheByUid.delete(uid);
  parentActivationCacheByUid.delete(uid);
  recentSessionDecisionByUid.delete(uid);
  teacherActivationInFlightByUid.delete(uid);
  parentActivationInFlightByUid.delete(uid);
  sessionDecisionInFlightByUid.delete(uid);
  cacheGenerationByUid.set(uid, cacheGeneration(uid) + 1);
}

/** 진행 중 맵에서 이 요청일 때만 지움(비운 뒤 새로 시작된 요청을 지우지 않게) */
function deleteInFlightIfSame<T>(map: Map<string, Promise<T>>, uid: string, task: Promise<T>): void {
  if (map.get(uid) === task) map.delete(uid);
}

function isCacheFresh(
  entry: ActivationCacheEntry | undefined,
  maxAgeMs: number,
): entry is ActivationCacheEntry {
  if (!entry) return false;
  return Date.now() - entry.cachedAt <= maxAgeMs;
}

async function tryReadActivationRoleFromMirror(
  user: User,
  role: "teacher" | "parent",
): Promise<RoleActivationState | null> {
  try {
    const db = await getFirebaseDbAfterAuthReady();
    const ref = doc(
      db,
      COLLECTIONS.users,
      user.uid,
      USER_SERVER_MIRROR_COLLECTION,
      USER_ACTIVATION_MIRROR_DOC_ID,
    );
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    const data = snap.data();
    if (data.schemaVersion !== USER_ACTIVATION_MIRROR_SCHEMA_VERSION) return null;
    const slice = data[role];
    if (!slice || typeof slice !== "object") return null;
    return normalizeActivationState(
      slice as {
        anyActive?: boolean;
        primaryStatus?: string | null;
        primaryAcademyId?: string | null;
      },
    );
  } catch {
    return null;
  }
}

/**
 * ID 토큰 Custom Claims(`role`/`academyId`/`membershipStatus`)만으로 활성 상태를 판별.
 * 미러 문서(Firestore)·콜러블(Cloud Function)보다 왕복이 없어 가장 빠르다.
 *
 * **`anyActive`가 아닌 결과는 반환하지 않는다.** `setCustomUserClaims()`는 호출 즉시
 * 새 ID 토큰에 반영되지 않고 짧은(수 초) 전파 지연이 있을 수 있어서 — 예: 이메일 인증
 * 직후 강제로 토큰을 새로 받아도 옛 클레임(`pending_email_verification`)이 잠깐 나올 수
 * 있다 — "활성 아님"이라는 부정적 판정을 그대로 신뢰하면 방금 활성화된 사용자를 잘못
 * 튕겨낼 위험이 있다. "active"라는 긍정적 판정만 즉시 신뢰하고(실제 데이터 접근은 어차피
 * 보안 규칙이 라이브 상태로 재검사하니 안전), 그 외 상태는 항상 미러/콜러블로 다시 확인한다.
 */
async function tryReadActivationRoleFromClaims(
  user: User,
  role: "teacher" | "parent",
): Promise<RoleActivationState | null> {
  try {
    const { claims } = await user.getIdTokenResult();
    if (claims.role !== role) return null;
    if (typeof claims.academyId !== "string" || !claims.academyId) return null;
    if (claims.membershipStatus !== "active") return null;
    return normalizeActivationState({
      anyActive: true,
      primaryStatus: "active",
      primaryAcademyId: claims.academyId,
    });
  } catch {
    return null;
  }
}

function normalizeActivationState(data: {
  anyActive?: boolean;
  primaryStatus?: string | null;
  primaryAcademyId?: string | null;
}): RoleActivationState {
  return {
    anyActive: data?.anyActive === true,
    primaryStatus:
      typeof data?.primaryStatus === "string" ? data.primaryStatus : null,
    primaryAcademyId:
      typeof data?.primaryAcademyId === "string" && data.primaryAcademyId
        ? data.primaryAcademyId
        : null,
  };
}

/**
 * Firebase에 남아 있는 세션만으로 사용자의 기본 진입 경로를 결정합니다.
 * (앱 재실행·PWA 복원 시 홈/로그인에서 대시보드로 보낼 때 사용)
 */
export async function redirectIfKnownSessionDashboard(
  user: User,
  replace: (href: string) => void,
): Promise<SessionRedirectResult> {
  const destination = await resolveKnownSessionDashboardPath(user);
  if (destination) {
    replace(destination);
    return "redirected";
  }
  return "stay";
}

async function resolveKnownSessionDashboardPath(user: User): Promise<string | null> {
  const uid = user.uid;
  // 안정성 보호 가드:
  // 1) UID 스코프 캐시만 재사용
  // 2) 짧은 TTL 캐시(SESSION_DECISION_CACHE_TTL_MS)
  // 3) 동일 UID in-flight dedupe
  // 4) fallback 경로(owner 판별) 유지
  const cached = recentSessionDecisionByUid.get(uid);
  if (cached && Date.now() - cached.cachedAt <= SESSION_DECISION_CACHE_TTL_MS) {
    return cached.path;
  }

  const inFlight = sessionDecisionInFlightByUid.get(uid);
  if (inFlight) {
    return inFlight;
  }

  const generation = cacheGeneration(uid);
  const decisionPromise = (async (): Promise<string | null> => {
    const { claims } = await user.getIdTokenResult();
    // 3-D 키오스크 전용 로그인 기기 — 이메일 없는 세션이라 아래 emailVerified 검사가 /login/owner로 보내지 않게 먼저
    if (kioskAcademyIdFromClaims(claims)) return KIOSK_PATH;
    // 2-L 이전 이메일 인증 가입의 남은 학부모 계정(더 이상 만들지 않음) — 안내 화면
    if (claims.membershipStatus === "pending_email_verification") {
      return claims.role === "parent" ? "/parent/session?state=pending_email_verification" : null;
    }

    const authEmail = user.email ?? "";
    const isProvisionInternalEmail = authEmail.includes("@provision.attndot.internal");
    if (!user.emailVerified && !isProvisionInternalEmail) {
      // Google이 연결돼 있고 그 이메일이 계정 이메일과 같으면 서버가 인증으로 바꿈(3-A 후속 F2) — 아니면 인증 창으로
      if (!(await confirmGoogleEmailIfLinked(user))) {
        return "/login/owner";
      }
    }

    /**
     * 선생님·학부모를 오너보다 먼저 본다. 오너 탭으로 한 번 로그인하면 `users`에
     * `platformRole: owner`가 merge되어, 실제로는 선생님만 쓰는 계정도 fetchIsOwner가
     * 참이 될 수 있기 때문이다.
     */
    const [teacherPath, parentPath] = await Promise.all([
      resolveTeacherActivationPath(user),
      resolveParentActivationPath(user),
    ]);

    if (teacherPath) {
      return teacherPath;
    }

    if (parentPath) {
      return parentPath;
    }

    if (await fetchIsOwner(user.uid)) {
      await upsertOwnerProfile(user);
      return "/owner";
    }

    return null;
  })();

  sessionDecisionInFlightByUid.set(uid, decisionPromise);
  try {
    const path = await decisionPromise;
    if (cacheGeneration(uid) === generation) {
      recentSessionDecisionByUid.set(uid, { path, cachedAt: Date.now() });
    }
    return path;
  } finally {
    deleteInFlightIfSame(sessionDecisionInFlightByUid, uid, decisionPromise);
  }
}

export async function resolveTeacherActivationPath(
  user: User,
  opts?: { maxCacheAgeMs?: number; bypassCache?: boolean },
): Promise<string | null> {
  const state = await resolveTeacherActivationState(user, opts);
  // 활성 직원은 볼 수 있는 학원 메뉴가 있으면 학원 5탭(`staff-landing.ts`)
  if (state.anyActive && state.primaryAcademyId) {
    return resolveStaffLanding(user, state.primaryAcademyId);
  }
  return activationPathFromState("teacher", state);
}

export async function resolveTeacherActivationState(
  user: User,
  opts?: { maxCacheAgeMs?: number; bypassCache?: boolean },
): Promise<RoleActivationState> {
  return resolveActivationState(user, "teacher", opts);
}

const ACTIVATION_CACHES = {
  teacher: {
    cache: teacherActivationCacheByUid,
    inFlight: teacherActivationInFlightByUid,
    callable: "getTeacherActivationState",
  },
  parent: {
    cache: parentActivationCacheByUid,
    inFlight: parentActivationInFlightByUid,
    callable: "getParentActivationState",
  },
} as const;

/** 클레임(활성만) → 미러 → 콜러블 순으로 활성 상태 — uid별 캐시·진행 중 요청 공유 */
async function resolveActivationState(
  user: User,
  role: "teacher" | "parent",
  opts?: { maxCacheAgeMs?: number; bypassCache?: boolean },
): Promise<RoleActivationState> {
  const { cache, inFlight, callable } = ACTIVATION_CACHES[role];
  const uid = user.uid;
  const maxAgeMs = opts?.maxCacheAgeMs ?? ACTIVATION_CACHE_TTL_MS;
  if (!opts?.bypassCache) {
    const cached = cache.get(uid);
    if (isCacheFresh(cached, maxAgeMs)) {
      return cached.state;
    }
    const running = inFlight.get(uid);
    if (running) return running;
  }
  const generation = cacheGeneration(uid);
  const remember = (state: RoleActivationState): RoleActivationState => {
    if (cacheGeneration(uid) === generation) cache.set(uid, { state, cachedAt: Date.now() });
    return state;
  };
  const task = (async (): Promise<RoleActivationState> => {
    const fromClaims = await tryReadActivationRoleFromClaims(user, role);
    if (fromClaims) return remember(fromClaims);

    if (isActivationMirrorClientReadEnabled()) {
      const fromMirror = await tryReadActivationRoleFromMirror(user, role);
      // 미러가 "대기·비활성 등 활성 아님"이면 믿지 않고 콜러블로 다시 확인(2-L L-3) — 서버가 문서에서 다시 계산해 클레임·미러를 맞춘다.
      // 늦게 끝난 트리거가 옛 상태를 남겨도 "승인 대기"에 갇히지 않게. 활성·멤버십 없음(null)은 그대로 믿는다(활성 직원·원장 진입 속도 유지).
      if (fromMirror && (fromMirror.anyActive || fromMirror.primaryStatus === null)) return remember(fromMirror);
    }

    const fn = httpsCallable(getFirebaseFunctions(), callable);
    const res = await fn({});
    return remember(
      normalizeActivationState(
        res.data as {
          anyActive?: boolean;
          primaryStatus?: string | null;
          primaryAcademyId?: string | null;
        },
      ),
    );
  })();
  inFlight.set(uid, task);
  try {
    return await task;
  } finally {
    deleteInFlightIfSame(inFlight, uid, task);
  }
}

export async function resolveParentActivationPath(
  user: User,
  opts?: { maxCacheAgeMs?: number; bypassCache?: boolean },
): Promise<string | null> {
  const state = await resolveParentActivationState(user, opts);
  return activationPathFromState("parent", state);
}

export async function resolveParentActivationState(
  user: User,
  opts?: { maxCacheAgeMs?: number; bypassCache?: boolean },
): Promise<RoleActivationState> {
  return resolveActivationState(user, "parent", opts);
}

/** 로그인 페이지에서 자동 리다이렉트를 건너뛸지 (역할 경로·쿼리 안내·강제 체류) */
export function shouldSkipLoginSessionAutoRedirect(
  searchParams: URLSearchParams,
  pathname?: string,
): boolean {
  if (pathname && isRoleLoginPath(pathname)) return true;
  return (
    searchParams.has("stay") ||
    searchParams.has("role") ||
    searchParams.has("msg")
  );
}
