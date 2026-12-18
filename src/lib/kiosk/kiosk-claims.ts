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

export const KIOSK_PATH = "/kiosk";
