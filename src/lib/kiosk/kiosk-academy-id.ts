/**
 * 키오스크 로그인 학원 ID 정리 — 서버 `normalizeKioskAcademyId`(`functions/src/lib/kiosk-auth.ts`)와 같은 규칙.
 * 태블릿 자판의 대문자·앞뒤 공백, 둘째 기호 화면의 "-"·공백, 맨 앞 숫자 0(영문 o 오타)을 구제하고 형식(`o3_a1`)이 아니면 null.
 */
const ACADEMY_ID_RE = /^o[1-9]\d*_a[1-9]\d*$/;

export function normalizeKioskAcademyId(raw: string): string | null {
  let v = raw.trim().toLowerCase().replace(/[-\s]+/g, "_");
  if (v.startsWith("0")) v = `o${v.slice(1)}`;
  return ACADEMY_ID_RE.test(v) ? v : null;
}
