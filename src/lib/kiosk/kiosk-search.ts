/**
 * 키오스크 찾기 — 서버가 준 목록(이름·학년·전화 끝 4자리·보호자 첫 글자)에서 기기가 맞춘다. 번호 찾기는 서버가 한다.
 * 3-D D4: 학부모 이름 검색은 없다(보호자 이름 전체를 기기로 보내지 않음). 화면 의존 없는 순수 함수(단위 테스트).
 * 전화 찾기는 끝 4자리를 **다** 쳐야 결과가 나온다(1~3자리로 재원생 목록을 훑지 못하게 — D4 "찾은 결과만", 교차 검토 X10).
 */
export type KioskStudent = {
  id: string;
  name: string;
  gradeLabel: string;
  last4: string;
  hint: string;
};

export type KioskSearchMode = "number" | "name" | "phone";

export const KIOSK_MAX_RESULTS = 40;
/** 전화 찾기는 끝 4자리를 모두 쳐야 결과가 나온다 */
export const KIOSK_PHONE_DIGITS = 4;

export function normalizeKioskQuery(q: string): string {
  return q.trim().toLowerCase().replace(/\s+/g, "");
}

export function matchesKioskStudent(row: KioskStudent, query: string, mode: Exclude<KioskSearchMode, "number">): boolean {
  const nq = normalizeKioskQuery(query);
  if (!nq) return false;
  if (mode === "name") return normalizeKioskQuery(row.name).includes(nq);
  const digits = nq.replace(/\D/g, "");
  return digits.length === KIOSK_PHONE_DIGITS && row.last4 === digits;
}

export function searchKioskStudents(
  rows: readonly KioskStudent[],
  query: string,
  mode: Exclude<KioskSearchMode, "number">,
): KioskStudent[] {
  return rows.filter((r) => matchesKioskStudent(r, query, mode)).slice(0, KIOSK_MAX_RESULTS);
}

/** 결과 카드의 보조 줄 — 동명이인을 구분할 학년·전화 끝 4자리·보호자 첫 글자 */
export function kioskStudentSubtitle(row: KioskStudent): string {
  const parts: string[] = [];
  if (row.gradeLabel) parts.push(row.gradeLabel);
  if (row.last4) parts.push(`전화 끝 ${row.last4}`);
  if (row.hint) parts.push(`보호자 ${row.hint}○○`);
  return parts.join(" · ");
}
