/**
 * 공지 화면(3-E)의 순수 계산 — 대상 고르기·표시 규칙·앱 켠 상태 푸시 거름. `npm run test:unit`.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { studentNameWithStatus } from "../../src/lib/academy/student-profile.ts";
import {
  EMPTY_TARGET,
  initialTarget,
  isPresetClassMissing,
  previewTarget,
  selectableStudents,
  setIncludeOnLeave,
} from "../../src/lib/academy/target-selection.ts";
import { isForegroundPushType } from "../../src/lib/firebase/foreground-push.ts";
import {
  cancellationNoticeSubPath,
  cancellationNoticeTitle,
  isNightSendTime,
  markOpenedSince,
  noticeDate,
  noticeDateTime,
  noticeDispatchKindLabel,
  noticeDispatchState,
  noticeTargetSummary,
  renotifiedLabel,
  splitNoticeLinks,
} from "../../src/lib/notice/notice-format.ts";

const student = (id, status, classIds, parentRefs) => ({ id, name: id, status, classIds, parentRefs });
const STUDENTS = [
  student("a", "enrolled", ["c1"], [1]),
  student("b", "enrolled", ["c1", "c2"], [1]), // a와 형제
  student("c", "enrolled", ["c2"], []), // 앱 미연결
  student("d", "on_leave", ["c1"], [2]),
  student("e", "withdrawn", ["c1"], [3]),
];
const ids = (list) => list.map((s) => s.id);
const seoul = (iso) => Date.parse(`${iso}+09:00`);

describe("대상 고르기", () => {
  it("재원만, 휴원생 포함을 켜면 휴원생까지 — 퇴원생은 늘 제외", () => {
    assert.deepEqual(ids(selectableStudents(STUDENTS, false)), ["a", "b", "c"]);
    assert.deepEqual(ids(selectableStudents(STUDENTS, true)), ["a", "b", "c", "d"]);
  });

  it("전체 — 학부모는 계정 수(형제 한 번), 미연결 원생 목록", () => {
    const p = previewTarget(STUDENTS, EMPTY_TARGET);
    assert.deepEqual(ids(p.students), ["a", "b", "c"]);
    assert.equal(p.parentCount, 1);
    assert.deepEqual(ids(p.unconnected), ["c"]);
  });

  it("반별 — 두 반에 든 원생은 한 번", () => {
    const p = previewTarget(STUDENTS, { ...EMPTY_TARGET, kind: "class", classIds: ["c1", "c2"] });
    assert.deepEqual(ids(p.students), ["a", "b", "c"]);
  });

  it("반을 안 고르면 0명", () => {
    assert.equal(previewTarget(STUDENTS, { ...EMPTY_TARGET, kind: "class" }).students.length, 0);
  });

  it("개인별 — 휴원생 포함을 끄면 골라 둔 휴원생도 빠짐", () => {
    const on = { kind: "student", classIds: [], studentIds: ["a", "d"], includeOnLeave: true };
    assert.deepEqual(ids(previewTarget(STUDENTS, on).students), ["a", "d"]);
    const off = setIncludeOnLeave(STUDENTS, on, false);
    assert.deepEqual(off.studentIds, ["a"]);
    assert.equal(off.includeOnLeave, false);
    assert.deepEqual(setIncludeOnLeave(STUDENTS, off, true).studentIds, ["a"]);
  });
});

describe("처음 대상(휴강 → 공지로 알리기)", () => {
  const classes = [{ id: "c1" }, { id: "c2" }];
  const kindAndClasses = (v) => [v.kind, v.classIds];

  it("반이 목록에 있으면 그 반", () => {
    assert.deepEqual(kindAndClasses(initialTarget(true, "c2", classes)), ["class", ["c2"]]);
    assert.equal(isPresetClassMissing("c2", classes), false);
  });

  it("반이 목록에 없으면 반별·고른 반 없음 — 받는 원생 0명, 안내 줄", () => {
    const v = initialTarget(true, "gone", classes);
    assert.deepEqual(kindAndClasses(v), ["class", []]);
    assert.equal(previewTarget(STUDENTS, v).students.length, 0);
    assert.equal(isPresetClassMissing("gone", classes), true);
  });

  it("목록을 받는 중·불러오기 실패 — 원장도 전체가 아님, 안내 줄 없음", () => {
    assert.deepEqual(kindAndClasses(initialTarget(true, "c1", null)), ["class", []]);
    assert.equal(isPresetClassMissing("c1", null), false);
  });

  it("휴강에서 오지 않음 — 원장·공지 권한은 전체, 선생님은 반별", () => {
    assert.deepEqual(kindAndClasses(initialTarget(true, undefined, classes)), ["all", []]);
    assert.deepEqual(kindAndClasses(initialTarget(false, undefined, classes)), ["class", []]);
    assert.equal(isPresetClassMissing(undefined, classes), false);
  });

  it("선생님이 휴강에서 옴 — 자기 반 목록에 있을 때만 고름", () => {
    assert.deepEqual(kindAndClasses(initialTarget(false, "c1", classes)), ["class", ["c1"]]);
    assert.deepEqual(kindAndClasses(initialTarget(false, "c3", classes)), ["class", []]);
  });
});

describe("원생 상태 표시", () => {
  it("재원은 이름만, 나머지는 상태를 붙임", () => {
    assert.equal(studentNameWithStatus("김", "enrolled"), "김");
    assert.equal(studentNameWithStatus("김", "on_leave"), "김(휴원)");
    assert.equal(studentNameWithStatus("김", "withdrawn"), "김(퇴원)");
    assert.equal(studentNameWithStatus("김", "prospect"), "김(미등록)");
  });
});

describe("학부모 목록의 읽음 덮기", () => {
  const item = (id) => ({ academyId: "A", id, unread: true });
  const unread = (list) => list.map((n) => n.unread);

  it("목록을 요청한 뒤에 여는 데 성공한 것만", () => {
    // 순번 1 = 요청 전에 연 것, 2 = 요청 뒤에 실패한 열기(기록 없음), 3 = 요청 뒤에 성공
    const opened = new Map([["A/before", 1], ["A/after", 3]]);
    const list = [item("before"), item("failed"), item("after")];
    assert.deepEqual(unread(markOpenedSince(list, opened, 1)), [true, true, false]);
    assert.deepEqual(unread(list), [true, true, true]);
  });

  it("전에 열었던 공지가 다시 알려지면 안 읽음 그대로", () => {
    const opened = new Map([["A/n1", 1]]);
    assert.deepEqual(unread(markOpenedSince([item("n1")], opened, 2)), [true]);
  });

  it("같은 ID라도 다른 학원 것은 덮지 않음", () => {
    const opened = new Map([["B/n1", 1]]);
    assert.deepEqual(unread(markOpenedSince([item("n1")], opened, 0)), [true]);
  });
});

describe("표시 규칙", () => {
  it("날짜·시각은 서울 기준, 올해가 아니면 연도", () => {
    const now = seoul("2026-12-24T12:00:00");
    assert.equal(noticeDate(seoul("2026-12-24T00:10:00"), now), "12/24");
    assert.equal(noticeDateTime(seoul("2025-12-31T23:59:00"), now), "2025/12/31 23:59");
  });

  it("수정해 다시 알린 글만 표시", () => {
    const at = seoul("2026-12-23T10:00:00");
    const now = seoul("2026-12-25T00:00:00");
    assert.equal(renotifiedLabel(at, at, now), null);
    assert.equal(renotifiedLabel(at, seoul("2026-12-24T09:00:00"), now), "12/24 수정해 다시 알림");
  });

  it("밤 시간 = 21:00~07:59", () => {
    assert.equal(isNightSendTime(seoul("2026-12-24T20:59:00")), false);
    assert.equal(isNightSendTime(seoul("2026-12-24T21:00:00")), true);
    assert.equal(isNightSendTime(seoul("2026-12-24T00:00:00")), true);
    assert.equal(isNightSendTime(seoul("2026-12-24T07:59:00")), true);
    assert.equal(isNightSendTime(seoul("2026-12-24T08:00:00")), false);
  });

  it("http·https만 링크 — 한글에서 끊고 끝 문장 부호는 뺌", () => {
    const links = (body) => splitNoticeLinks(body).filter((p) => p.kind === "link").map((p) => p.value);
    assert.deepEqual(links("신청: https://forms.gle/abc. 감사합니다"), ["https://forms.gle/abc"]);
    assert.deepEqual(links("(http://a.kr/x)입니다"), ["http://a.kr/x"]);
    assert.deepEqual(links("https://ko.wikipedia.org/wiki/A_(b) 참고"), ["https://ko.wikipedia.org/wiki/A_(b)"]);
    assert.deepEqual(links("javascript:alert(1) www.a.kr https:// 끝"), []);
    const body = "앞 https://a.kr/p에서 확인, 뒤 https://b.kr!";
    assert.equal(splitNoticeLinks(body).map((p) => p.value).join(""), body);
    assert.deepEqual(links(body), ["https://a.kr/p", "https://b.kr"]);
  });

  it("대상 요약", () => {
    const base = { targetKind: "all", classNames: [], recipientCount: 3, includeOnLeave: false };
    assert.equal(noticeTargetSummary(base), "전체 원생");
    assert.equal(noticeTargetSummary({ ...base, includeOnLeave: true }), "전체 원생 · 휴원생 포함");
    assert.equal(noticeTargetSummary({ ...base, targetKind: "class", classNames: ["A반", "B반"] }), "A반, B반");
    assert.equal(noticeTargetSummary({ ...base, targetKind: "student", includeOnLeave: true }), "원생 3명");
    assert.equal(noticeTargetSummary({ ...base, targetKind: "student", recipientCount: null }), "개인별");
  });

  it("알림 기록의 보내기 상태 — 1시간 넘게 안 끝나면 확인 필요", () => {
    const now = seoul("2026-12-24T12:00:00");
    const row = { done: false, failed: false, createdAtMs: now - 59 * 60 * 1000 };
    assert.equal(noticeDispatchState(row, now), "sending");
    assert.equal(noticeDispatchState({ ...row, createdAtMs: now - 60 * 60 * 1000 }, now), "check");
    assert.equal(noticeDispatchState({ ...row, done: true }, now), "sent");
    assert.equal(noticeDispatchState({ ...row, done: true, failed: true }, now), "failed");
    assert.equal(noticeDispatchKindLabel("publish"), "게시");
    assert.equal(noticeDispatchKindLabel("remind"), "안 읽은 학부모에게 다시 알림");
    assert.equal(noticeDispatchKindLabel("renotify"), "수정해 다시 알림");
  });

  it("휴강 → 공지로 알리기 — 반과 제목 채움", () => {
    assert.equal(cancellationNoticeTitle("수학 A", "2026-12-05"), "수학 A 12/5 휴강 안내");
    assert.equal(cancellationNoticeTitle("가".repeat(60), "2026-12-25").length, 50);
    const path = cancellationNoticeSubPath("c1", "A&B반", "2026-12-25");
    const [base, query] = path.split("?");
    assert.equal(base, "lessons/notices");
    const q = new URLSearchParams(query);
    assert.equal(q.get("new"), "1");
    assert.equal(q.get("classId"), "c1");
    assert.equal(q.get("title"), "A&B반 12/25 휴강 안내");
  });
});

describe("앱을 켠 상태의 푸시", () => {
  it("안내 창이 뜨는 종류만 전달 — 휴대폰 변경 안내·공지 포함, 결제 완료는 제외", () => {
    for (const type of ["attendance", "tuition_reminder", "session_payment_reminder", "parent_phone_notice", "notice"]) {
      assert.equal(isForegroundPushType(type), true, type);
    }
    assert.equal(isForegroundPushType("payment_completed"), false);
    assert.equal(isForegroundPushType(undefined), false);
  });
});
