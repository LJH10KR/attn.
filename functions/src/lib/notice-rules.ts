import { createHash } from "node:crypto";
import { HttpsError } from "firebase-functions/v2/https";
import { seoulDateString } from "./attendance-rules";

/**
 * 공지(3-E)의 판단 규칙 — Firestore를 읽지 않는 순수 함수만(단위 테스트 `functions/test/notices.test.mjs`).
 * 대상 계산·현황·"관리할 수 있음"·고정 보이기·다시 알리기 한도는 모든 콜러블·보내기가 여기 것을 쓴다.
 */

export const NOTICE_TITLE_MAX = 50;
export const NOTICE_BODY_MAX = 2000;
export const NOTICE_MAX_RECIPIENTS = 5000;
export const NOTICE_MAX_CLASSES = 100;
export const NOTICE_MAX_PINS = 10;
export const NOTICE_REALERT_GAP_MS = 60 * 60 * 1000;
export const NOTICE_REALERT_DAILY_MAX = 3;
export const NOTICE_UNREAD_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const NOTICE_DISPATCH_GIVE_UP_MS = 60 * 60 * 1000;
export const NOTICE_PAGE_SIZE = 20;
/** 읽음 수 한 번에 — 목록 20 + 고정 10 */
export const NOTICE_COUNT_MAX_IDS = NOTICE_PAGE_SIZE + NOTICE_MAX_PINS;
/** 게시 알림의 요청 ID — 화면이 만드는 ID(8자 이상)와 겹치지 않는다 */
export const PUBLISH_REQUEST_ID = "publish";

export type NoticeTargetKind = "all" | "class" | "student";
export type NoticeAlertKind = "publish" | "remind" | "renotify";

export const MSG_NOTICE_NOT_VIEWABLE = "볼 수 없는 공지예요. 삭제되었거나 대상이 아닐 수 있어요.";
export const MSG_NOTICE_FORBIDDEN = "이 작업을 할 권한이 없습니다.";
export const MSG_NOTICE_DELETING = "삭제 중인 공지예요. [삭제 마저 하기]를 눌러 주세요.";
export const MSG_ALREADY_PUBLISHED = "이미 게시된 공지예요. 고친 내용은 [수정]에서 저장해 주세요.";
export const MSG_STALE_UPDATE = "그 사이 공지가 바뀌었어요. 다시 불러온 뒤 저장해 주세요.";
export const MSG_NO_RECIPIENTS = "대상 원생이 없어요. 대상을 다시 골라 주세요.";
export const MSG_TOO_MANY_RECIPIENTS = `한 공지의 대상은 ${NOTICE_MAX_RECIPIENTS.toLocaleString("ko-KR")}명까지예요.`;
export const MSG_PIN_LIMIT = `상단 고정은 ${NOTICE_MAX_PINS}개까지예요. 다른 고정을 먼저 풀어 주세요.`;
export const MSG_PIN_PERSONAL = "개인별 공지는 상단에 고정할 수 없어요.";
export const MSG_NO_UNREAD = "안 읽은 학부모가 없어요.";
export const MSG_REMIND_GAP = "마지막으로 알린 지 1시간이 지나야 다시 알릴 수 있어요.";
export const MSG_REALERT_DAILY = `다시 알리기는 공지 하나에 하루 ${NOTICE_REALERT_DAILY_MAX}번까지예요.`;

const invalid = (message = "요청이 올바르지 않습니다.") => new HttpsError("invalid-argument", message);

/** 문서 경로·주소가 되는 ID(`noticeId`·`requestId`) — `_`는 `{noticeId}_{…}` 구분자라 쓰지 않는다 */
const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

export function isClientId(raw: unknown): raw is string {
  return typeof raw === "string" && CLIENT_ID_RE.test(raw);
}

export function parseClientId(raw: unknown): string {
  if (!isClientId(raw)) throw invalid();
  return raw;
}

/** 원생·반 ID 목록 — 빈 값·`/`·개수 확인 후 중복 없이 정렬 */
export function parseDocIdList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw) || raw.length > max) throw invalid();
  const out = new Set<string>();
  for (const x of raw) {
    const id = typeof x === "string" ? x.trim() : "";
    if (!id || id.includes("/") || id === "." || id === "..") throw invalid();
    out.add(id);
  }
  return [...out].sort();
}

export function parseNoticeTitle(raw: unknown): string {
  const title = typeof raw === "string" ? raw.replace(/\s*[\r\n]+\s*/g, " ").trim() : "";
  if (!title) throw invalid("제목을 입력해 주세요.");
  if (title.length > NOTICE_TITLE_MAX) throw invalid(`제목은 ${NOTICE_TITLE_MAX}자까지예요.`);
  return title;
}

/** 줄바꿈을 `\n`으로 맞춘 뒤 길이를 센다(화면 `maxLength`와 같은 기준) */
export function parseNoticeBody(raw: unknown): string {
  const body = typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").trim() : "";
  if (!body) throw invalid("본문을 입력해 주세요.");
  if (body.length > NOTICE_BODY_MAX) throw invalid(`본문은 ${NOTICE_BODY_MAX.toLocaleString("ko-KR")}자까지예요.`);
  return body;
}

export type NoticeTarget = {
  kind: NoticeTargetKind;
  classIds: string[];
  studentIds: string[];
  includeOnLeave: boolean;
};

export function parseNoticeTarget(raw: unknown): NoticeTarget {
  const t = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const kind = t.kind;
  if (kind !== "all" && kind !== "class" && kind !== "student") throw invalid("대상을 골라 주세요.");
  const classIds = kind === "class" ? parseDocIdList(t.classIds, NOTICE_MAX_CLASSES) : [];
  const studentIds = kind === "student" ? parseDocIdList(t.studentIds, NOTICE_MAX_RECIPIENTS) : [];
  if (kind === "class" && classIds.length === 0) throw invalid("반을 골라 주세요.");
  if (kind === "student" && studentIds.length === 0) throw invalid("원생을 골라 주세요.");
  return { kind, classIds, studentIds, includeOnLeave: t.includeOnLeave === true };
}

/** 게시 입력의 해시(R4) — 같은 `noticeId`로 다시 온 요청이 같은 글인지. 대상 계산 결과가 아니라 입력 */
export function publishContentHash(input: {
  title: string;
  body: string;
  target: NoticeTarget;
  pinned: boolean;
}): string {
  const { title, body, target, pinned } = input;
  return createHash("sha256")
    .update(JSON.stringify([title, body, target.kind, target.classIds, target.studentIds, target.includeOnLeave, pinned]))
    .digest("hex");
}

/** 학부모 앱에 보이는 자녀 — 재원·휴원 */
export function isChildStatus(status: string): boolean {
  return status === "enrolled" || status === "on_leave";
}

/** 게시 대상이 될 수 있는 상태 — 재원(+"휴원생 포함") */
export function isTargetableStatus(status: string, includeOnLeave: boolean): boolean {
  return status === "enrolled" || (includeOnLeave && status === "on_leave");
}

export type NoticeStudent = { id: string; status: string; classIds: readonly string[] };

/** 게시 때 고정하는 대상 원생 */
export function resolveRecipientStudentIds(students: readonly NoticeStudent[], target: NoticeTarget): string[] {
  const classes = new Set(target.classIds);
  const picked = new Set(target.studentIds);
  const out = new Set<string>();
  for (const s of students) {
    if (!isTargetableStatus(s.status, target.includeOnLeave)) continue;
    if (target.kind === "class" && !s.classIds.some((c) => classes.has(c))) continue;
    if (target.kind === "student" && !picked.has(s.id)) continue;
    out.add(s.id);
  }
  return [...out].sort();
}

export type AudienceStudent = { id: string; status: string; parentUids: readonly string[] };

export type NoticeAudience = {
  /** 지금 이 공지를 받는 학부모 계정 → 대상 자녀 ID */
  accounts: Map<string, string[]>;
  /** 대상 원생 중 `active` 계정이 하나도 없는 원생 */
  unconnected: string[];
};

/**
 * "그 공지를 받은 학부모"(결정 2-1) — 대상 원생 중 지금 재원·휴원인 원생에 지금 연결된 `active` 계정.
 * 보내기·현황·"읽음 9 / 12"의 분자와 분모가 모두 이 함수를 쓴다.
 */
export function computeNoticeAudience(
  recipientStudentIds: readonly string[],
  students: ReadonlyMap<string, AudienceStudent>,
  activeParentUids: ReadonlySet<string>,
): NoticeAudience {
  const accounts = new Map<string, string[]>();
  const unconnected: string[] = [];
  for (const id of recipientStudentIds) {
    const s = students.get(id);
    if (!s || !isChildStatus(s.status)) continue;
    const uids = s.parentUids.filter((uid) => activeParentUids.has(uid));
    if (uids.length === 0) unconnected.push(id);
    for (const uid of uids) {
      const list = accounts.get(uid);
      if (list) list.push(id);
      else accounts.set(uid, [id]);
    }
  }
  return { accounts, unconnected };
}

/** 선생님 범위 — 담당 반(종강 제외)과 그 원생 */
export type TeacherScope = { classIds: ReadonlySet<string>; studentIds: ReadonlySet<string> };

export type NoticeViewer = { uid: string; manager: boolean; scope: TeacherScope };

export type NoticeScopeFields = {
  targetKind: NoticeTargetKind;
  classIds: readonly string[];
  recipientStudentIds: readonly string[];
  authorUid: string;
};

/**
 * 수정·두 가지 다시 알리기·삭제·현황·읽음 수(R6). 관리자급(원장·`lessons.notices`)이면 모두.
 * 아니면 자기 글이면서 **대상 종류부터** 본다 — 전체는 거부(빈 `classIds`의 `every`가 참이 되지 않게).
 */
export function canManageNotice(notice: NoticeScopeFields, viewer: NoticeViewer): boolean {
  if (viewer.manager) return true;
  if (notice.authorUid !== viewer.uid) return false;
  if (notice.targetKind === "class") {
    return notice.classIds.length > 0 && notice.classIds.every((c) => viewer.scope.classIds.has(c));
  }
  if (notice.targetKind === "student") {
    return notice.recipientStudentIds.length > 0 && notice.recipientStudentIds.every((s) => viewer.scope.studentIds.has(s));
  }
  return false;
}

/** 직원이 내용을 볼 수 있음 — 관리자급 · 쓴 사람 · 선생님은 전체(담당이 있을 때)·담당 반 공지(개인별은 안 보임) */
export function canViewNotice(notice: NoticeScopeFields, viewer: NoticeViewer): boolean {
  if (viewer.manager || notice.authorUid === viewer.uid) return true;
  if (viewer.scope.classIds.size === 0) return false;
  if (notice.targetKind === "all") return true;
  return notice.targetKind === "class" && notice.classIds.some((c) => viewer.scope.classIds.has(c));
}

/** 직원 목록 조회용 키 — 개인별 공지는 작성자 키만 */
export function noticeListKeys(authorUid: string, kind: NoticeTargetKind, classIds: readonly string[]): string[] {
  const keys = [`author:${authorUid}`];
  if (kind === "all") keys.push("all");
  if (kind === "class") keys.push(...classIds.map((c) => `class:${c}`));
  return keys;
}

/** 선생님(관리자급 아님)이 목록에서 볼 키 — `canViewNotice`와 같은 범위 */
export function teacherListKeys(uid: string, classIds: ReadonlySet<string>): string[] {
  const keys = [`author:${uid}`];
  if (classIds.size > 0) keys.push("all", ...[...classIds].sort().map((c) => `class:${c}`));
  return keys;
}

export type ChildMatch = {
  /** 게시 때 고정한 대상에 든 자녀 — 읽음·현황·안 읽은 수에 들어간다 */
  targetChildIds: string[];
  /** 대상 자녀가 없고 고정이라 보이는 자녀(결정 3) — 읽음 기록 없음 */
  pinnedChildIds: string[];
};

export type NoticeVisibilityFields = {
  targetKind: NoticeTargetKind;
  classIds: readonly string[];
  includeOnLeave: boolean;
  recipientStudentIds: ReadonlySet<string>;
  pinned: boolean;
};

export function matchNoticeChildren(notice: NoticeVisibilityFields, children: readonly NoticeStudent[]): ChildMatch {
  const visible = children.filter((c) => isChildStatus(c.status));
  const targetChildIds = visible.filter((c) => notice.recipientStudentIds.has(c.id)).map((c) => c.id);
  if (targetChildIds.length > 0 || !notice.pinned || notice.targetKind === "student") {
    return { targetChildIds, pinnedChildIds: [] };
  }
  const classes = new Set(notice.classIds);
  const pinnedChildIds = visible
    .filter((c) => isTargetableStatus(c.status, notice.includeOnLeave))
    .filter((c) => notice.targetKind === "all" || c.classIds.some((x) => classes.has(x)))
    .map((c) => c.id);
  return { targetChildIds: [], pinnedChildIds };
}

export type RealertState = { lastAlertAtMs: number; alertDay: string; alertDayCount: number };

/**
 * 다시 알리기 한도 — 안 읽은 학부모에게(`remind`)는 마지막 알림(게시 포함)에서 1시간, 하루 3번은 두 가지를 합쳐
 * (서울 날짜, 게시는 세지 않음). 통과하면 저장할 다음 값.
 */
export function nextRealertState(
  state: RealertState,
  kind: Exclude<NoticeAlertKind, "publish">,
  nowMs: number,
): RealertState {
  if (kind === "remind" && nowMs - state.lastAlertAtMs < NOTICE_REALERT_GAP_MS) {
    throw new HttpsError("failed-precondition", MSG_REMIND_GAP, { reason: "remind_gap" });
  }
  const today = seoulDateString(new Date(nowMs));
  const used = state.alertDay === today ? state.alertDayCount : 0;
  if (used >= NOTICE_REALERT_DAILY_MAX) {
    throw new HttpsError("resource-exhausted", MSG_REALERT_DAILY, { reason: "realert_daily" });
  }
  return { lastAlertAtMs: nowMs, alertDay: today, alertDayCount: used + 1 };
}

/** 벨·푸시 문구 — 본문은 넣지 않는다 */
export function noticeAlertBody(kind: NoticeAlertKind, title: string): string {
  if (kind === "remind") return `아직 읽지 않은 공지가 있어요: ${title}`;
  if (kind === "renotify") return `공지사항이 수정되었어요: ${title}`;
  return `새 공지사항이 있어요: ${title}`;
}

export function noticeBellId(academyId: string, noticeId: string): string {
  return `notice_${academyId}_${noticeId}`;
}

export function noticeHref(academyId: string, noticeId: string): string {
  return `/parent/notices?academy=${encodeURIComponent(academyId)}&notice=${encodeURIComponent(noticeId)}`;
}

export function chunkIds<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** 동시 실행 수를 제한한 map — 결과 순서는 입력 순서 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}
