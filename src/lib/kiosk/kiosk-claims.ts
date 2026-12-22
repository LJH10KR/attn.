import type { User } from "firebase/auth";

/** 키오스크 전용 로그인의 클레임(`{ role: "kiosk", kioskAcademyId }`) — 서버 `kioskLogin`이 커스텀 토큰에 넣는다 */
export function kioskAcademyIdFromClaims(claims: Record<string, unknown> | null | undefined): string | null {
  const id = claims?.kioskAcademyId;
  return typeof id === "string" && id ? id : null;
}

/** 이 사용자가 키오스크 계정이면 그 학원 ID, 아니면 null(토큰 읽기 실패도 null) */
export async function kioskAcademyIdOf(user: User): Promise<string | null> {
  try {
    const { claims } = await user.getIdTokenResult();
    return kioskAcademyIdFromClaims(claims);
  } catch {
    return null;
  }
}

/**
 * 키오스크 계정의 세션인가 — 클레임 **또는** uid 접두(`kiosk_`, 서버 `isKioskToken`과 같은 기준).
 * 화면이 열릴 때 자동으로 로그아웃·정리하는 곳에서, 키오스크 기기를 주소창 이동만으로 로그아웃시키지 않기 위해 쓴다.
 */
export async function isKioskSessionUser(user: User): Promise<boolean> {
  if (user.uid.startsWith("kiosk_")) return true;
  return (await kioskAcademyIdOf(user)) !== null;
}

export const KIOSK_PATH = "/kiosk";
