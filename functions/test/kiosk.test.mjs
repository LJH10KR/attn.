/**
 * 3-D 키오스크 단위 테스트 — 출첵번호 발급·오입력 제한·로그인 형식·비밀번호·결과 문구·찾기 목록 한 줄 (`npm test`, 빌드 후 lib/ 대상)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CHECK_IN_NUMBER_MAX,
  CHECK_IN_NUMBER_MIN,
  drawCheckInNumbers,
  isCheckInNumber,
  pickFreeNumber,
} from "../lib/lib/check-in-numbers.js";
import {
  afterMiss,
  beginAttempt,
  EXIT_RULE,
  isLockedNow,
  lockRemainingMs,
  NO_ATTEMPTS,
  NUMBER_RULE,
  readAttemptState,
} from "../lib/lib/kiosk-throttle.js";
import {
  academyIdOfKioskUid,
  isKioskToken,
  isKioskUid,
  isWeakKioskPassword,
  kioskUid,
  normalizeKioskAcademyId,
} from "../lib/lib/kiosk-auth.js";
import {
  ALREADY_LEFT_MESSAGE,
  DEPARTURE_KIOSK_NO_ARRIVAL_MESSAGE,
  KIOSK_ALREADY_ARRIVED_MESSAGE,
  KIOSK_OUTCOME_MESSAGES,
  KIOSK_OUTCOMES,
} from "../lib/lib/attendance-rules.js";
import { kioskStudentRow } from "../lib/kiosk.js";

/** 시드 고정 난수(결정적 테스트) */
function seeded(seed) {
  let x = seed;
  return () => {
    x = (x * 1664525 + 1013904223) % 4294967296;
    return x / 4294967296;
  };
}

describe("출첵번호 후보·선택", () => {
  it("범위 1000~9999, 서로 다른 후보 12개, 앞자리 0 없음", () => {
    for (let i = 1; i <= 50; i += 1) {
      const c = drawCheckInNumbers(12, seeded(i));
      assert.equal(c.length, 12);
      assert.equal(new Set(c).size, 12);
      for (const n of c) {
        assert.ok(isCheckInNumber(n), n);
        assert.ok(Number(n) >= CHECK_IN_NUMBER_MIN && Number(n) <= CHECK_IN_NUMBER_MAX);
      }
    }
  });
  it("난수가 0과 1에 가까워도 범위를 벗어나지 않는다", () => {
    assert.deepEqual(drawCheckInNumbers(1, () => 0), ["1000"]);
    assert.deepEqual(drawCheckInNumbers(1, () => 0.9999999999), ["9999"]);
  });
  it("이미 쓰는 번호는 건너뛰고 모두 차면 null", () => {
    assert.equal(pickFreeNumber(["1111", "2222", "3333"], new Set(["1111", "2222"])), "3333");
    assert.equal(pickFreeNumber(["1111", "2222"], new Set(["1111", "2222"])), null);
    assert.equal(pickFreeNumber([], new Set()), null);
  });
  it("번호 형식 검사", () => {
    for (const ok of ["1000", "9999", "4821"]) assert.ok(isCheckInNumber(ok));
    for (const bad of ["0999", "123", "12345", "abcd", "", 1234, null]) assert.ok(!isCheckInNumber(bad));
  });
  it("학원 하나에 9000개를 모두 발급하면 겹치지 않고 마지막은 후보가 소진된다", () => {
    const taken = new Set();
    let issued = 0;
    const rng = seeded(7);
    for (let i = 0; i < 9000; i += 1) {
      let free = null;
      for (let attempt = 0; attempt < 400 && !free; attempt += 1) free = pickFreeNumber(drawCheckInNumbers(12, rng), taken);
      if (!free) break;
      assert.ok(!taken.has(free));
      taken.add(free);
      issued += 1;
    }
    assert.ok(issued >= 8900, `발급 ${issued}`);
  });
});

describe("번호 오입력 제한 — 연속 5번 실패 → 30초, 성공하면 초기화", () => {
  const t0 = 1_000_000;
  it("4번 틀려도 잠기지 않고 5번째에 30초 잠금(횟수는 0으로)", () => {
    let s = NO_ATTEMPTS;
    for (let i = 1; i <= 4; i += 1) {
      s = afterMiss(s, t0 + i, NUMBER_RULE);
      assert.equal(s.failures, i);
      assert.ok(!isLockedNow(s, t0 + i));
    }
    s = afterMiss(s, t0 + 5, NUMBER_RULE);
    assert.equal(s.failures, 0);
    assert.equal(s.lockedUntilMs, t0 + 5 + 30_000);
    assert.ok(isLockedNow(s, t0 + 10));
    assert.equal(lockRemainingMs(s, t0 + 5 + 10_000), 20_000);
  });
  it("잠금이 풀리면 처음부터 센다", () => {
    const locked = afterMiss({ failures: 4, lockedUntilMs: null }, t0, NUMBER_RULE);
    assert.ok(!isLockedNow(locked, t0 + 30_001));
    const next = afterMiss(locked, t0 + 31_000, NUMBER_RULE);
    assert.deepEqual(next, { failures: 1, lockedUntilMs: null });
  });
  it("끄기 비밀번호는 5번 → 15분", () => {
    let s = NO_ATTEMPTS;
    for (let i = 0; i < 5; i += 1) s = afterMiss(s, t0, EXIT_RULE);
    assert.equal(s.lockedUntilMs, t0 + 15 * 60_000);
  });
  it("문서에서 읽기 — 깨진 값은 기록 없음", () => {
    assert.deepEqual(readAttemptState(undefined, "number"), NO_ATTEMPTS);
    assert.deepEqual(readAttemptState({ numberFailures: "x", numberLockedUntil: 5 }, "number"), NO_ATTEMPTS);
    assert.deepEqual(readAttemptState({ numberFailures: 3 }, "number"), { failures: 3, lockedUntilMs: null });
    assert.deepEqual(readAttemptState({ exitFailures: 2 }, "number"), NO_ATTEMPTS);
  });
});

describe("시도 전 판단 beginAttempt — 검증 전에 시도 수를 올려 동시 요청이 한도를 넘지 못한다(X1)", () => {
  const t0 = 5_000_000;
  it("끄기: 시도 1~4는 검증하고 5번째 시도는 검증하되 이미 잠근다(틀리면 잠금 응답)", () => {
    let s = NO_ATTEMPTS;
    for (let i = 1; i <= 4; i += 1) {
      const d = beginAttempt(s, t0, EXIT_RULE);
      assert.ok(d.allowed && !d.locksNow, `시도 ${i}`);
      assert.equal(d.next.failures, i);
      s = d.next;
    }
    const fifth = beginAttempt(s, t0, EXIT_RULE);
    assert.ok(fifth.allowed && fifth.locksNow);
    assert.deepEqual(fifth.next, { failures: 0, lockedUntilMs: t0 + 15 * 60_000 });
  });
  it("잠겨 있으면 거부(쓰지 않음) — 맞는 비밀번호도 마찬가지", () => {
    const d = beginAttempt({ failures: 0, lockedUntilMs: t0 + 60_000 }, t0, EXIT_RULE);
    assert.deepEqual(d, { allowed: false, retryAfterMs: 60_000 });
  });
  it("잠금이 풀리면 처음부터", () => {
    const d = beginAttempt({ failures: 0, lockedUntilMs: t0 - 1 }, t0, EXIT_RULE);
    assert.ok(d.allowed && !d.locksNow);
    assert.deepEqual(d.next, { failures: 1, lockedUntilMs: null });
  });
  it("같은 상태에서 순서대로 읽고 쓰면(트랜잭션 직렬화) 검증 가능 횟수는 정확히 5", () => {
    let s = NO_ATTEMPTS;
    let verified = 0;
    for (let i = 0; i < 30; i += 1) {
      const d = beginAttempt(s, t0, EXIT_RULE);
      if (!d.allowed) continue;
      verified += 1;
      s = d.next;
    }
    assert.equal(verified, 5);
  });
});

describe("키오스크 학원 ID 입력 정리(P2) — 태블릿 자판 대문자·공백·o를 0으로", () => {
  it("\" O3_A1 \"·\"03_a1\"·\"o3_a1\" → o3_a1", () => {
    for (const raw of [" O3_A1 ", "03_a1", "o3_a1", "O3_a1\n", "03_A1"]) assert.equal(normalizeKioskAcademyId(raw), "o3_a1");
  });
  it("\"-\"·공백도 \"_\"로 구제(태블릿 자판의 \"_\"는 둘째 기호 화면)", () => {
    for (const raw of ["o3-a1", "o3 a1", " O3 - A1 ", "03-a1"]) assert.equal(normalizeKioskAcademyId(raw), "o3_a1", raw);
  });
  it("형식이 아니면 null — 같은 실패 문구로 이어진다", () => {
    for (const bad of ["", "o3", "o3_a", "o0_a1", "o3_a0", "o3_a1_s1", "a1_o3", "x3_a1", "../o3_a1", "o3_a1/x", null, 3, undefined]) {
      assert.equal(normalizeKioskAcademyId(bad), null, String(bad));
    }
  });
  it("uid·토큰 판별", () => {
    assert.equal(kioskUid("o3_a1"), "kiosk_o3_a1");
    assert.ok(isKioskUid("kiosk_o3_a1") && !isKioskUid("academy_o3_a1") && !isKioskUid("abc"));
    assert.equal(academyIdOfKioskUid("kiosk_o3_a1"), "o3_a1");
    assert.equal(academyIdOfKioskUid("kiosk_"), null);
    assert.equal(academyIdOfKioskUid("user1"), null);
    assert.ok(isKioskToken({ role: "kiosk", kioskAcademyId: "o3_a1" }));
    assert.ok(!isKioskToken({ role: "teacher", academyId: "o3_a1" }) && !isKioskToken(null) && !isKioskToken({ kioskAcademyId: "" }));
  });
  it("X2: 클레임이 없어도 uid가 kiosk_로 시작하면 키오스크 토큰(연결된 로그인 수단 세션)", () => {
    assert.ok(isKioskToken({ uid: "kiosk_o3_a1" }));
    assert.ok(isKioskToken({ uid: "kiosk_o3_a1", email: "x@t.dev" }));
    assert.ok(isKioskToken({ uid: "kiosk_o3_a1", kioskAcademyId: "o3_a1" }));
    // Firebase 자동 uid·다른 접두는 해당 없음
    for (const uid of ["abc123XYZ", "academy_o3_a1", "kiosk", "xkiosk_o3_a1", "Kiosk_o3_a1", "", undefined, 5]) {
      assert.ok(!isKioskToken({ uid }), String(uid));
    }
  });
});

describe("약한 키오스크 비밀번호(Q3)", () => {
  it("같은 숫자·연속 숫자는 약함, 그 밖의 6자리는 통과", () => {
    for (const w of ["000000", "111111", "999999", "123456", "654321", "234567", "876543", "012345"]) assert.ok(isWeakKioskPassword(w), w);
    for (const ok of ["123457", "135790", "482915", "121212", "100000"]) assert.ok(!isWeakKioskPassword(ok), ok);
    assert.ok(!isWeakKioskPassword("12345")); // 형식은 따로 검사
  });
});

describe("키오스크 결과 문구(D8)", () => {
  it("사용자 결정 문구 그대로", () => {
    assert.equal(KIOSK_ALREADY_ARRIVED_MESSAGE, "이미 등원 기록이 있습니다.");
    assert.equal(DEPARTURE_KIOSK_NO_ARRIVAL_MESSAGE, "오늘 등원 기록이 없어 하원 처리할 수 없습니다. 선생님께 말씀해 주세요.");
    assert.equal(ALREADY_LEFT_MESSAGE, "이미 하원 처리되었습니다.");
  });
  it("모든 결과 코드에 문구가 있다", () => {
    for (const o of KIOSK_OUTCOMES) assert.ok(KIOSK_OUTCOME_MESSAGES[o], o);
    assert.equal(KIOSK_OUTCOME_MESSAGES.depart_no_arrival, DEPARTURE_KIOSK_NO_ARRIVAL_MESSAGE);
    assert.equal(KIOSK_OUTCOME_MESSAGES.already_departed, ALREADY_LEFT_MESSAGE);
  });
});

describe("찾기 목록 한 줄 — 찾기에 필요한 것만", () => {
  const data = {
    name: " 김하늘 ",
    grade: "e5",
    gradeYear: 2026,
    phone: "010-1111-2222",
    guardians: [
      { name: "이엄마", phone: "010-3333-4444", isPrimary: true, relationId: "mother" },
    ],
    memo: "내부 메모",
    parentUids: ["p1"],
    tuitionAmount: 100,
  };
  it("이름·학년·끝 4자리·보호자 첫 글자만 — 전화 전체·메모·연결 정보 없음", () => {
    const row = kioskStudentRow("s1", data, 2026);
    assert.deepEqual(Object.keys(row).sort(), ["gradeLabel", "hint", "id", "last4", "name"]);
    assert.equal(row.name, "김하늘");
    assert.equal(row.last4, "2222");
    assert.equal(row.hint, "이");
    assert.ok(row.gradeLabel.length > 0);
    assert.ok(!JSON.stringify(row).includes("010"));
  });
  it("원생 전화가 없으면 대표 보호자 번호의 끝 4자리", () => {
    assert.equal(kioskStudentRow("s1", { ...data, phone: null }, 2026).last4, "4444");
    assert.equal(kioskStudentRow("s1", { ...data, phone: "  " }, 2026).last4, "4444");
  });
  it("번호가 전혀 없으면 빈 문자열, 이름이 없으면 건너뜀", () => {
    assert.equal(kioskStudentRow("s1", { name: "가나", guardians: [] }, 2026).last4, "");
    assert.equal(kioskStudentRow("s1", { name: "  " }, 2026), null);
  });
});
