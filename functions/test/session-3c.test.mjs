/**
 * 3-C 회차 자동 차감·개별 수업·미등원 날 반 결석 판단 단위 테스트(`src/lib/attendance-rules.ts` 3-C 절).
 * 두 attendance-rules.ts 비교는 `attendance-cancel.test.mjs`에 있다.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ARRIVAL_ABSENCE_CLASS_MAX,
  arrivalAbsenceClassTargets,
  arrivalAbsentClassRecordsMessage,
  arrivalTransition,
  classAbsenceReason,
  extraSessionCount,
  extraSessionDatesLabel,
  hasRecentLesson,
  isLessonDuration,
  isNotifyEnabled,
  isSessionBasedStudent,
  LESSON_DURATION_PRESETS,
  LESSON_MESSAGES,
  LESSON_RECENT_WINDOW_MS,
  lessonCancelPushBody,
  lessonEndTime,
  lessonInputBlock,
  lessonPushBody,
  lessonTimeLabel,
  nextExtraSessionDates,
  notifyTypeFor,
  readExtraSessionDates,
  readNotifySettings,
  resendStateMatches,
  SESSION_MESSAGES,
  SESSION_REASON_HINT,
  sessionLedgerAction,
  seoulDateTimeMs,
  sessionUnitsOf,
} from "../lib/lib/attendance-rules.js";

const cls = (status, reason = null) => ({ layer: "class", status, reason });

describe("회차 단위(★1) — 상태 × 사유", () => {
  it("반 출결: 출석·지각 1, 결석 기타 1, 질병·학원 사정 0, 사유 없는 결석(예전) 1", () => {
    assert.equal(sessionUnitsOf(cls("present")), 1);
    assert.equal(sessionUnitsOf(cls("late")), 1);
    assert.equal(sessionUnitsOf(cls("absent", "general")), 1);
    assert.equal(sessionUnitsOf(cls("absent", "illness")), 0);
    assert.equal(sessionUnitsOf(cls("absent", "academy")), 0);
    assert.equal(sessionUnitsOf(cls("absent", null)), 1);
  });
  it("개별 수업은 늘 1, 기록 없음 0", () => {
    assert.equal(sessionUnitsOf({ layer: "lesson" }), 1);
    assert.equal(sessionUnitsOf(null), 0);
  });
});

describe("장부 동작(★1·★2) — 표시 유무 × 이전·다음 단위 × 원비 유형", () => {
  const act = (deducted, prevUnits, nextUnits, sessionBased) =>
    sessionLedgerAction({ deducted, prevUnits, nextUnits, sessionBased });
  it("표시 없음: 0 → 1 이고 회차제일 때만 차감", () => {
    assert.equal(act(false, 0, 1, true), "deduct");
    assert.equal(act(false, 0, 1, false), "none"); // 월정액
    assert.equal(act(false, 1, 1, true), "none"); // 배포 전 출석을 지각·기타 결석으로(C10 소급 없음)
    assert.equal(act(false, 1, 0, true), "none"); // 배포 전 출석을 질병 결석으로 — 되돌릴 것 없음
    assert.equal(act(false, 0, 0, true), "none");
  });
  it("표시 있음: 0이 되면 되돌림, 1이면 그대로(원비 유형이 바뀌어도)", () => {
    assert.equal(act(true, 1, 0, true), "revert");
    assert.equal(act(true, 1, 0, false), "revert");
    assert.equal(act(true, 1, 1, true), "keep"); // 출석 ↔ 지각, 출석 → 기타 결석
    assert.equal(act(true, 1, 1, false), "keep");
  });
  it("조합 예 — 상태·사유 전환", () => {
    const step = (deducted, prev, next) =>
      act(deducted, sessionUnitsOf(prev), sessionUnitsOf(next), true);
    assert.equal(step(false, null, cls("present")), "deduct"); // 새 출석
    assert.equal(step(false, null, cls("absent", "illness")), "none"); // 새 질병 결석
    assert.equal(step(true, cls("present"), cls("late")), "keep");
    assert.equal(step(true, cls("absent", "general"), cls("absent", "illness")), "revert"); // 기타 → 질병
    assert.equal(step(false, cls("absent", "academy"), cls("absent", "general")), "deduct"); // 학원 사정 → 기타
    assert.equal(step(true, cls("present"), cls("absent", "academy")), "revert"); // 출석 → 학원 사정 결석
    assert.equal(step(true, cls("late"), null), "revert"); // 취소·지우기
  });
});

describe("회차제 판정(★3·Q1) — 주당 횟수 1~7", () => {
  it("weeklySessionCount 기준(tuitionType과 무관)", () => {
    assert.equal(isSessionBasedStudent({ weeklySessionCount: 2 }), true);
    assert.equal(isSessionBasedStudent({ weeklySessionCount: 7, tuitionType: "monthly_fixed" }), true);
    assert.equal(isSessionBasedStudent({ tuitionType: "session_based" }), false);
    assert.equal(isSessionBasedStudent({ weeklySessionCount: 0 }), false);
    assert.equal(isSessionBasedStudent({ weeklySessionCount: 8 }), false);
    assert.equal(isSessionBasedStudent({ weeklySessionCount: 1.5 }), false);
    assert.equal(isSessionBasedStudent(null), false);
  });
});

describe("초과 수업(★7·★8)", () => {
  it("초과 횟수 = max(0, −잔여)", () => {
    assert.equal(extraSessionCount(-3), 3);
    assert.equal(extraSessionCount(0), 0);
    assert.equal(extraSessionCount(5), 0);
    assert.equal(extraSessionCount(undefined), 0);
  });
  it("같은 날 두 번 차감 → 그 날짜 두 번(arrayUnion처럼 합치지 않음)", () => {
    let list = nextExtraSessionDates([], -1, { add: "2026-12-01" });
    list = nextExtraSessionDates(list, -2, { add: "2026-12-01" });
    assert.deepEqual(list, ["2026-12-01", "2026-12-01"]);
    assert.equal(extraSessionDatesLabel(list), "12월 1일 ×2");
  });
  it("되돌림은 그 날짜 하나만 빼고, 잔여 ≥ 0이면 비움", () => {
    const list = ["2026-11-30", "2026-12-01", "2026-12-01"];
    assert.deepEqual(nextExtraSessionDates(list, -2, { remove: "2026-12-01" }), ["2026-11-30", "2026-12-01"]);
    assert.deepEqual(nextExtraSessionDates(list, 0, { remove: "2026-12-01" }), []);
  });
  it("부분 충전은 오래된 날짜부터 버려 남은 초과 횟수만큼만 남김", () => {
    assert.deepEqual(nextExtraSessionDates(["2026-11-28", "2026-11-30", "2026-12-01"], -1), ["2026-12-01"]);
  });
  it("목록이 짧아도 날짜를 지어내지 않음(잔여가 기준)", () => {
    assert.deepEqual(nextExtraSessionDates([], -2), []);
    assert.deepEqual(nextExtraSessionDates(["2026-12-01"], -3, { add: null }), ["2026-12-01"]);
  });
  it("문서 값 읽기·표시 순서", () => {
    assert.deepEqual(readExtraSessionDates(["2026-12-01", 3, null]), ["2026-12-01"]);
    assert.deepEqual(readExtraSessionDates("x"), []);
    assert.equal(extraSessionDatesLabel(["2026-12-02", "2026-11-30"]), "11월 30일, 12월 2일");
  });
});

describe("미등원 날 반 결석 대상(C2-b ★24)", () => {
  const sched = (weekday) => [{ weekday, start: "15:00", end: "16:00" }];
  const classes = [
    { id: "a", ended: false, schedule: sched(1) },
    { id: "b", ended: true, schedule: sched(1) },
    { id: "c", ended: false, schedule: sched(2) },
    { id: "d", ended: false, schedule: sched(1) },
    { id: "e", ended: false, schedule: sched(1) },
  ];
  it("종강·다른 요일·휴강·이미 기록 있는 반은 빼고 고름", () => {
    const got = arrivalAbsenceClassTargets(classes, 1, new Set(["d"]), new Set(["e"]));
    assert.deepEqual(got.map((t) => t.cls.id), ["a"]);
    assert.deepEqual(got[0].slots.map((s) => s.start), ["15:00"]);
  });
  it("기본 사유 — 이전 반 결석 사유 → 미등원 사유 → 기타", () => {
    assert.equal(classAbsenceReason("academy", "illness"), "academy");
    assert.equal(classAbsenceReason(null, "illness"), "illness");
    assert.equal(classAbsenceReason(null, undefined), "general");
  });
  it("상한 150", () => {
    assert.equal(ARRIVAL_ABSENCE_CLASS_MAX, 150);
  });
});

describe("등원 → 미등원(★22) — 출석·지각만 셈", () => {
  it("count는 출석·지각 수(결석만 있으면 0을 넘겨 허용)", () => {
    const present = { status: "present", billed: false };
    assert.equal(arrivalTransition(present, "absent", 0), "ok");
    assert.equal(arrivalTransition(present, "absent", 1), "has_class_records");
    assert.equal(arrivalAbsentClassRecordsMessage(2), "오늘 수업 출석·지각 기록이 2건 있어 미등원으로 바꿀 수 없습니다.");
  });
});

describe("개별 수업 입력(★15·★17)", () => {
  it("길이 10~240 정수, 선택지 30~60분 5분 단위", () => {
    assert.equal(isLessonDuration(10), true);
    assert.equal(isLessonDuration(240), true);
    assert.equal(isLessonDuration(9), false);
    assert.equal(isLessonDuration(241), false);
    assert.equal(isLessonDuration(50.5), false);
    assert.deepEqual([...LESSON_DURATION_PRESETS], [30, 35, 40, 45, 50, 55, 60]);
  });
  it("끝 시각·표시 — 24:00까지, 넘으면 null", () => {
    assert.equal(lessonEndTime("15:10", 50), "16:00");
    assert.equal(lessonEndTime("23:00", 60), "24:00");
    assert.equal(lessonEndTime("23:30", 60), null);
    assert.equal(lessonTimeLabel("15:10", 50), "15:10~16:00");
  });
  it("판단 순서: 시각 형식 → 길이 → 자정 → 오늘 지금 이후", () => {
    const now = new Date("2026-12-01T16:00:00+09:00");
    const base = { date: "2026-12-01", today: "2026-12-01", startTime: "15:10", durationMinutes: 50, now };
    assert.equal(lessonInputBlock(base), null);
    assert.equal(lessonInputBlock({ ...base, startTime: "25:00" }), "time");
    assert.equal(lessonInputBlock({ ...base, durationMinutes: 300 }), "duration");
    assert.equal(lessonInputBlock({ ...base, startTime: "23:50", durationMinutes: 30 }), "midnight");
    assert.equal(lessonInputBlock({ ...base, startTime: "16:01" }), "future_time");
    assert.equal(lessonInputBlock({ ...base, startTime: "16:00" }), null);
    // 지난 날짜는 늦은 시각도 허용
    assert.equal(lessonInputBlock({ ...base, date: "2026-11-30", startTime: "20:00" }), null);
  });
  it("두 번 누름 — 같은 시작 시각이거나 10분 안에 만든 기록", () => {
    const now = Date.parse("2026-12-01T16:00:00+09:00");
    assert.equal(hasRecentLesson([], "15:10", now), false);
    assert.equal(hasRecentLesson([{ startTime: "15:10", createdAtMs: now - 3_600_000 }], "15:10", now), true);
    assert.equal(hasRecentLesson([{ startTime: "14:00", createdAtMs: now - 60_000 }], "15:10", now), true);
    assert.equal(
      hasRecentLesson([{ startTime: "14:00", createdAtMs: now - LESSON_RECENT_WINDOW_MS }], "15:10", now),
      false,
    );
    assert.equal(hasRecentLesson([{ startTime: "14:00", createdAtMs: null }], "15:10", now), false);
  });
});

describe("개별 수업 알림(★19)", () => {
  const at = new Date("2026-12-01T16:02:00+09:00");
  it("문구", () => {
    assert.equal(
      lessonPushBody("김하늘", "present", "15:10", 50, at),
      "김하늘 학생이 수업에 출석하였습니다. (15:10~16:00 / 알림 전송 시각 16:02)",
    );
    assert.equal(
      lessonPushBody("김하늘", "late", "15:10", 50, at, 10),
      "김하늘 학생이 수업에 지각하였습니다(10분). (15:10~16:00 / 알림 전송 시각 16:02)",
    );
    assert.equal(
      lessonCancelPushBody("김하늘", "present", "15:10", 50, at),
      "김하늘 학생의 수업 출석 기록(15:10~16:00)이 취소되었습니다. (알림 전송 시각 16:02)",
    );
  });
  it("종류 = 수업 출석·지각, 취소 = 원래 종류 && 정정", () => {
    assert.equal(notifyTypeFor({ context: "lesson", kind: "present" }), "classPresent");
    assert.equal(notifyTypeFor({ context: "lesson", kind: "late" }), "classLate");
    const settings = readNotifySettings({ classPresent: true, correction: false });
    assert.equal(isNotifyEnabled(settings, { context: "lesson", kind: "present" }), true);
    assert.equal(isNotifyEnabled(settings, { context: "lesson", kind: "present", action: "cancel" }), false);
    assert.equal(isNotifyEnabled(readNotifySettings({ classLate: false }), { context: "lesson", kind: "late" }), false);
  });
  it("다시 보내기 — 기록이 지금도 그 상태(취소면 기록 없음)", () => {
    const item = (kind, action = "record") => ({ context: "lesson", kind, action });
    const now = (lessonStatus) => ({ arrival: null, classStatus: null, lessonStatus });
    assert.equal(resendStateMatches(item("present"), now("present")), true);
    assert.equal(resendStateMatches(item("present"), now("late")), false);
    assert.equal(resendStateMatches(item("present"), now(null)), false);
    assert.equal(resendStateMatches(item("late", "cancel"), now(null)), true);
    assert.equal(resendStateMatches(item("late", "cancel"), now("late")), false);
  });
});

describe("S1 등원도 함께 — 등원 시각 = 수업 시작 시각", () => {
  it("서울 날짜 + 시작 \"HH:mm\" → 그 시각(오늘·지난 날짜 같음)", () => {
    assert.equal(seoulDateTimeMs("2026-12-01", "15:10"), Date.parse("2026-12-01T15:10:00+09:00"));
    assert.equal(seoulDateTimeMs("2026-11-30", "00:00"), Date.parse("2026-11-30T00:00:00+09:00"));
  });
});

describe("고정 문구", () => {
  it("회차·개별 수업·C2-a", () => {
    assert.equal(SESSION_MESSAGES.autoLogCancel, "출결 기록에서 생긴 차감입니다. 출결관리나 학생 출결 탭에서 정정해 주세요.");
    assert.equal(SESSION_MESSAGES.writePermission, "회차는 원장이나 출결·청구서 권한이 있는 직원만 바꿀 수 있습니다.");
    assert.equal(LESSON_MESSAGES.duration, "수업 길이는 10~240분으로 입력해 주세요.");
    assert.equal(LESSON_MESSAGES.midnight, "수업이 자정을 넘을 수 없습니다.");
    assert.equal(LESSON_MESSAGES.absentDay, "미등원으로 기록된 날입니다. 등원 기록을 먼저 바꿔 주세요.");
    assert.equal(SESSION_REASON_HINT, "질병·학원 사정은 회차를 차감하지 않습니다. 병명 등 자세한 내용은 메모에 적어 주세요.");
  });
});
