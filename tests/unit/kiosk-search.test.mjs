/**
 * 3-D 키오스크 화면 순수 함수 — 이름·전화 찾기(`src/lib/kiosk/kiosk-search.ts`)와 학원 ID 정리(`kiosk-academy-id.ts`) — `npm run test:unit`
 * 서버 `normalizeKioskAcademyId`(functions/src/lib/kiosk-auth.ts)와 같은 입력에 같은 결과인지도 본다.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchesKioskStudent, searchKioskStudents, kioskStudentSubtitle } from "../../src/lib/kiosk/kiosk-search.ts";
import { normalizeKioskAcademyId } from "../../src/lib/kiosk/kiosk-academy-id.ts";

const row = (id, name, last4 = "", gradeLabel = "초3", hint = "") => ({ id, name, last4, gradeLabel, hint });
const ROWS = [
  row("s1", "김하늘", "2222", "초3", "이"),
  row("s2", "김하늘", "4444", "초5", "박"),
  row("s3", "이서준", "6666", "초1", "최"),
  row("s4", "박 지우", "", "중1", ""),
];

describe("이름 찾기", () => {
  it("부분 일치, 공백·대소문자 무시, 동명이인은 모두", () => {
    assert.deepEqual(searchKioskStudents(ROWS, "김하", "name").map((r) => r.id), ["s1", "s2"]);
    assert.deepEqual(searchKioskStudents(ROWS, "박지우", "name").map((r) => r.id), ["s4"]);
    assert.deepEqual(searchKioskStudents(ROWS, " 서준 ", "name").map((r) => r.id), ["s3"]);
  });
  it("빈 입력은 결과 없음, 학부모 이름 검색은 없다(보호자는 첫 글자만 받음)", () => {
    assert.deepEqual(searchKioskStudents(ROWS, "", "name"), []);
    assert.deepEqual(searchKioskStudents(ROWS, "   ", "name"), []);
    assert.deepEqual(searchKioskStudents(ROWS, "이", "name").map((r) => r.id), ["s3"], "보호자 첫 글자 '이'가 아니라 이름 '이서준'만 맞는다");
  });
});

describe("전화 끝 4자리 찾기 — 4자리를 다 쳐야 결과(X10)", () => {
  it("4자리가 맞는 학생만 나오고, 없는 번호·전화 없는 학생은 안 나옴", () => {
    assert.deepEqual(searchKioskStudents(ROWS, "2222", "phone").map((r) => r.id), ["s1"]);
    assert.deepEqual(searchKioskStudents(ROWS, "4444", "phone").map((r) => r.id), ["s2"]);
    assert.deepEqual(searchKioskStudents(ROWS, "9999", "phone"), []);
    assert.equal(matchesKioskStudent(ROWS[3], "1234", "phone"), false);
  });
  it("1~3자리는 맞는 학생이 있어도 결과 없음(재원생 목록을 훑지 못하게)", () => {
    for (const q of ["2", "22", "222", "4", "44", "444", "6", "66", "666"]) {
      assert.deepEqual(searchKioskStudents(ROWS, q, "phone"), [], `"${q}"`);
    }
    assert.equal(matchesKioskStudent(ROWS[0], "2", "phone"), false);
    assert.equal(matchesKioskStudent(ROWS[0], "", "phone"), false);
  });
  it("4자리를 다 치면 나온다(숫자 아닌 글자·공백은 무시, 4자리를 넘으면 결과 없음)", () => {
    assert.equal(matchesKioskStudent(ROWS[0], "2222", "phone"), true);
    assert.equal(matchesKioskStudent(ROWS[0], " 22 22 ", "phone"), true);
    assert.equal(matchesKioskStudent(ROWS[0], "12222", "phone"), false);
  });
  it("결과는 최대 40명", () => {
    const many = Array.from({ length: 60 }, (_, i) => row(`m${i}`, `학생${i}`, "1234"));
    assert.equal(searchKioskStudents(many, "1234", "phone").length, 40);
  });
});

describe("결과 카드 보조 줄 — 동명이인 구분", () => {
  it("학년 · 전화 끝 · 보호자 첫 글자", () => {
    assert.equal(kioskStudentSubtitle(ROWS[0]), "초3 · 전화 끝 2222 · 보호자 이○○");
    assert.equal(kioskStudentSubtitle(ROWS[3]), "중1");
    assert.equal(kioskStudentSubtitle(row("x", "이름")), "초3");
  });
});

describe("학원 ID 정리(P2) — 서버와 같은 규칙", () => {
  it('" O3_A1 "·"03_a1"·"o3-a1"·"o3 a1" → o3_a1', () => {
    for (const raw of [" O3_A1 ", "03_a1", "o3-a1", "o3 a1", "O3_a1\n"]) assert.equal(normalizeKioskAcademyId(raw), "o3_a1", raw);
  });
  it("형식이 아니면 null", () => {
    for (const bad of ["", "o3", "o0_a1", "o3_a0", "o3_a1_s1", "x3_a1", "../o3_a1", "o3_a1/x"]) assert.equal(normalizeKioskAcademyId(bad), null, bad);
  });
});
