/**
 * 3-E 공지 단위 테스트 — 대상·현황·관리할 수 있음·고정 보이기·다시 알리기 한도·형식 (`npm test`, 빌드 후 lib/ 대상)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  canManageNotice,
  canViewNotice,
  computeNoticeAudience,
  isClientId,
  matchNoticeChildren,
  nextRealertState,
  noticeAlertBody,
  noticeBellId,
  noticeListKeys,
  parseDocIdList,
  parseNoticeBody,
  parseNoticeTarget,
  parseNoticeTitle,
  publishContentHash,
  resolveRecipientStudentIds,
  teacherListKeys,
} from "../lib/lib/notice-rules.js";

const student = (id, status, classIds = [], parentUids = []) => ({ id, status, classIds, parentUids });

describe("게시 대상", () => {
  const students = [
    student("s1", "enrolled", ["c1", "c2"]),
    student("s2", "enrolled", ["c2"]),
    student("s3", "on_leave", ["c1"]),
    student("s4", "withdrawn", ["c1"]),
    student("s5", "prospect", ["c1"]),
  ];
  const target = (over) => ({ kind: "all", classIds: [], studentIds: [], includeOnLeave: false, ...over });

  it("전체 — 재원만, '휴원생 포함'이면 휴원까지", () => {
    assert.deepEqual(resolveRecipientStudentIds(students, target()), ["s1", "s2"]);
    assert.deepEqual(resolveRecipientStudentIds(students, target({ includeOnLeave: true })), ["s1", "s2", "s3"]);
  });
  it("반별 — 겹치는 반을 골라도 한 번씩", () => {
    assert.deepEqual(resolveRecipientStudentIds(students, target({ kind: "class", classIds: ["c1", "c2"] })), ["s1", "s2"]);
  });
  it("개인별 — 고른 원생 중 대상이 될 수 있는 상태만", () => {
    assert.deepEqual(resolveRecipientStudentIds(students, target({ kind: "student", studentIds: ["s2", "s4", "s9"] })), ["s2"]);
  });
});

describe("현황 — 받는 계정", () => {
  const students = new Map(
    [
      student("s1", "enrolled", [], ["p1", "p2"]),
      student("s2", "enrolled", [], ["p1"]),
      student("s3", "enrolled", [], ["pOff"]),
      student("s4", "withdrawn", [], ["p3"]),
      student("s5", "on_leave", [], []),
    ].map((s) => [s.id, s]),
  );
  const active = new Set(["p1", "p2", "p3"]);

  it("계정마다 대상 자녀, 비활성 계정 제외, 미연결 원생", () => {
    const audience = computeNoticeAudience(["s1", "s2", "s3", "s4", "s5", "gone"], students, active);
    assert.deepEqual([...audience.accounts], [["p1", ["s1", "s2"]], ["p2", ["s1"]]]);
    assert.deepEqual(audience.unconnected, ["s3", "s5"]);
  });
});

describe("관리할 수 있음·볼 수 있음", () => {
  const scope = { classIds: new Set(["c1", "c2"]), studentIds: new Set(["s1", "s2"]) };
  const teacher = { uid: "t1", manager: false, scope };
  const manager = { uid: "m1", manager: true, scope: { classIds: new Set(), studentIds: new Set() } };
  const notice = (over) => ({ targetKind: "class", classIds: ["c1"], recipientStudentIds: ["s1"], authorUid: "t1", ...over });

  it("관리자급은 모두", () => {
    assert.equal(canManageNotice(notice({ authorUid: "x", targetKind: "all", classIds: [] }), manager), true);
  });
  it("전체 공지는 작성자라도 관리자급이 아니면 거부(빈 classIds가 통과하지 않음)", () => {
    assert.equal(canManageNotice(notice({ targetKind: "all", classIds: [] }), teacher), false);
  });
  it("반별 — 자기 글이고 반이 모두 담당일 때만", () => {
    assert.equal(canManageNotice(notice(), teacher), true);
    assert.equal(canManageNotice(notice({ classIds: ["c1", "c9"] }), teacher), false);
    assert.equal(canManageNotice(notice({ classIds: [] }), teacher), false);
    assert.equal(canManageNotice(notice({ authorUid: "x" }), teacher), false);
  });
  it("개인별 — 원생이 모두 담당일 때만(빈 목록 거부)", () => {
    const personal = { targetKind: "student", classIds: [] };
    assert.equal(canManageNotice(notice({ ...personal, recipientStudentIds: ["s1", "s2"] }), teacher), true);
    assert.equal(canManageNotice(notice({ ...personal, recipientStudentIds: ["s1", "s9"] }), teacher), false);
    assert.equal(canManageNotice(notice({ ...personal, recipientStudentIds: [] }), teacher), false);
  });
  it("보기 — 자기 글, 담당이 있으면 전체·담당 반. 남의 개인별은 안 보임", () => {
    const other = { authorUid: "x" };
    assert.equal(canViewNotice(notice({ ...other, targetKind: "all" }), teacher), true);
    assert.equal(canViewNotice(notice({ ...other, classIds: ["c2", "c9"] }), teacher), true);
    assert.equal(canViewNotice(notice({ ...other, classIds: ["c9"] }), teacher), false);
    assert.equal(canViewNotice(notice({ ...other, targetKind: "student" }), teacher), false);
    const none = { uid: "t1", manager: false, scope: { classIds: new Set(), studentIds: new Set() } };
    assert.equal(canViewNotice(notice(), none), true);
    assert.equal(canViewNotice(notice({ ...other, targetKind: "all" }), none), false);
  });
  it("목록 키가 보기 범위와 같음", () => {
    assert.deepEqual(noticeListKeys("t1", "class", ["c1", "c2"]), ["author:t1", "class:c1", "class:c2"]);
    assert.deepEqual(noticeListKeys("t1", "all", []), ["author:t1", "all"]);
    assert.deepEqual(noticeListKeys("t1", "student", []), ["author:t1"]);
    assert.deepEqual(teacherListKeys("t1", scope.classIds), ["author:t1", "all", "class:c1", "class:c2"]);
    assert.deepEqual(teacherListKeys("t1", new Set()), ["author:t1"]);
  });
});

describe("학부모에게 보이기", () => {
  const children = [student("a", "enrolled", ["c1"]), student("b", "on_leave", ["c2"]), student("c", "withdrawn", ["c1"])];
  const notice = (over) => ({
    targetKind: "all",
    classIds: [],
    includeOnLeave: false,
    recipientStudentIds: new Set(),
    pinned: false,
    ...over,
  });

  it("대상 자녀는 재원·휴원 중 명단에 든 자녀(퇴원 제외)", () => {
    assert.deepEqual(matchNoticeChildren(notice({ recipientStudentIds: new Set(["b", "c"]) }), children).targetChildIds, ["b"]);
  });
  it("고정 아니면 나중에 온 자녀는 못 봄", () => {
    assert.deepEqual(matchNoticeChildren(notice(), children), { targetChildIds: [], pinnedChildIds: [] });
  });
  it("고정 전체 — 재원, 휴원은 '휴원생 포함' 글만", () => {
    assert.deepEqual(matchNoticeChildren(notice({ pinned: true }), children).pinnedChildIds, ["a"]);
    assert.deepEqual(matchNoticeChildren(notice({ pinned: true, includeOnLeave: true }), children).pinnedChildIds, ["a", "b"]);
  });
  it("고정 반별 — 지금 그 반인 자녀", () => {
    assert.deepEqual(matchNoticeChildren(notice({ pinned: true, targetKind: "class", classIds: ["c1"] }), children).pinnedChildIds, ["a"]);
    assert.deepEqual(matchNoticeChildren(notice({ pinned: true, targetKind: "class", classIds: ["c9"] }), children).pinnedChildIds, []);
  });
  it("고정 개인별은 없음", () => {
    assert.deepEqual(matchNoticeChildren(notice({ pinned: true, targetKind: "student" }), children).pinnedChildIds, []);
  });
});

describe("다시 알리기 한도", () => {
  const at = (iso) => Date.parse(iso);
  const state = (over) => ({ lastAlertAtMs: at("2026-12-24T01:00:00Z"), alertDay: "2026-12-24", alertDayCount: 0, ...over });

  it("안 읽은 학부모에게는 마지막 알림에서 1시간", () => {
    assert.throws(() => nextRealertState(state(), "remind", at("2026-12-24T01:59:59Z")), { code: "failed-precondition" });
    assert.equal(nextRealertState(state(), "remind", at("2026-12-24T02:00:00Z")).alertDayCount, 1);
  });
  it("수정하고 다시 알림은 간격이 없음", () => {
    assert.equal(nextRealertState(state(), "renotify", at("2026-12-24T01:00:01Z")).alertDayCount, 1);
  });
  it("하루 3번 — 두 가지를 합쳐", () => {
    const full = state({ alertDayCount: 3 });
    assert.throws(() => nextRealertState(full, "remind", at("2026-12-24T05:00:00Z")), { code: "resource-exhausted" });
    assert.throws(() => nextRealertState(full, "renotify", at("2026-12-24T05:00:00Z")), { code: "resource-exhausted" });
  });
  it("날짜는 서울 기준(UTC 15시에 넘어감)", () => {
    const full = state({ alertDayCount: 3 });
    assert.throws(() => nextRealertState(full, "renotify", at("2026-12-24T14:59:59Z")), { code: "resource-exhausted" });
    const next = nextRealertState(full, "renotify", at("2026-12-24T15:00:00Z"));
    assert.deepEqual([next.alertDay, next.alertDayCount], ["2026-12-25", 1]);
  });
});

describe("형식", () => {
  it("요청 ID — 영문·숫자·-, 8~64자", () => {
    assert.equal(isClientId("abcDEF12-"), true);
    for (const bad of ["short12", "a".repeat(65), "has_under1", "has/slash1", 12345678, undefined]) {
      assert.equal(isClientId(bad), false, String(bad));
    }
  });
  it("ID 목록 — 빈 값·/·개수 거부, 중복 제거·정렬", () => {
    assert.deepEqual(parseDocIdList(["b", "a", "b"], 10), ["a", "b"]);
    for (const bad of [["a/b"], [""], [1], "a", ["a", "b", "c"]]) {
      assert.throws(() => parseDocIdList(bad, 2), { code: "invalid-argument" }, JSON.stringify(bad));
    }
  });
  it("제목 1~50자, 줄바꿈은 빈칸", () => {
    assert.equal(parseNoticeTitle(" 안내\r\n말씀 "), "안내 말씀");
    assert.equal(parseNoticeTitle("가".repeat(50)).length, 50);
    for (const bad of ["", "   ", "가".repeat(51)]) assert.throws(() => parseNoticeTitle(bad), { code: "invalid-argument" });
  });
  it("본문 1~2,000자 — \\r\\n을 \\n으로 맞춘 뒤 셈", () => {
    assert.equal(parseNoticeBody(`${"가".repeat(999)}\r\n${"나".repeat(1000)}`).length, 2000);
    assert.throws(() => parseNoticeBody("가".repeat(2001)), { code: "invalid-argument" });
    assert.throws(() => parseNoticeBody("\n\n"), { code: "invalid-argument" });
  });
  it("대상 — 반·원생을 고르지 않으면 거부", () => {
    assert.throws(() => parseNoticeTarget({ kind: "class", classIds: [] }), { code: "invalid-argument" });
    assert.throws(() => parseNoticeTarget({ kind: "student" }), { code: "invalid-argument" });
    assert.throws(() => parseNoticeTarget({ kind: "nope" }), { code: "invalid-argument" });
    assert.deepEqual(parseNoticeTarget({ kind: "all", classIds: ["x"] }).classIds, []);
  });
  it("게시 해시 — 같은 입력이면 같고(대상 순서 무관), 내용·대상·고정이 다르면 다름", () => {
    const input = (over = {}) => ({
      title: "t",
      body: "b",
      target: parseNoticeTarget({ kind: "class", classIds: ["c2", "c1"] }),
      pinned: false,
      ...over,
    });
    const base = publishContentHash(input());
    assert.equal(publishContentHash(input({ target: parseNoticeTarget({ kind: "class", classIds: ["c1", "c2"] }) })), base);
    for (const over of [{ title: "t2" }, { body: "b2" }, { pinned: true }, { target: parseNoticeTarget({ kind: "all" }) }]) {
      assert.notEqual(publishContentHash(input(over)), base);
    }
  });
  it("벨 ID·문구", () => {
    assert.equal(noticeBellId("o1_a1", "n1"), "notice_o1_a1_n1");
    assert.equal(noticeAlertBody("publish", "휴원"), "새 공지사항이 있어요: 휴원");
    assert.equal(noticeAlertBody("remind", "휴원"), "아직 읽지 않은 공지가 있어요: 휴원");
    assert.equal(noticeAlertBody("renotify", "휴원"), "공지사항이 수정되었어요: 휴원");
  });
});
