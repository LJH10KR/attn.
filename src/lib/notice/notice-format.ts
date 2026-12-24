/** 공지 화면(3-E)의 표시 규칙 — 순수 함수만(단위 테스트 `tests/unit/notice-screen.test.mjs`). 시각은 모두 서울 기준 */

export const NOTICE_TITLE_MAX = 50;
export const NOTICE_BODY_MAX = 2000;
/** 알림 기록에서 이 시간이 지나도록 끝나지 않은 보내기는 "확인 필요" */
export const NOTICE_DISPATCH_STALE_MS = 60 * 60 * 1000;

const SEOUL = "Asia/Seoul";

function seoulParts(ms: number): { year: string; month: string; day: string; hour: string; minute: string } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: SEOUL,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute") };
}

/** "12/24" — 올해가 아니면 "2025/12/24" */
export function noticeDate(ms: number, nowMs: number = Date.now()): string {
  const p = seoulParts(ms);
  const md = `${Number(p.month)}/${Number(p.day)}`;
  return p.year === seoulParts(nowMs).year ? md : `${p.year}/${md}`;
}

/** "12/24 18:05" */
export function noticeDateTime(ms: number, nowMs: number = Date.now()): string {
  const p = seoulParts(ms);
  return `${noticeDate(ms, nowMs)} ${p.hour}:${p.minute}`;
}

/** 수정하고 다시 알린 글만(알림 없는 수정은 `notifiedAtMs`가 그대로) */
export function renotifiedLabel(publishedAtMs: number, notifiedAtMs: number, nowMs: number = Date.now()): string | null {
  return notifiedAtMs === publishedAtMs ? null : `${noticeDate(notifiedAtMs, nowMs)} 수정해 다시 알림`;
}

/** 밤 9시~아침 8시 — 게시·다시 알리기 전에 확인 */
export function isNightSendTime(ms: number): boolean {
  const hour = Number(seoulParts(ms).hour);
  return hour >= 21 || hour < 8;
}

export type NoticeTextPart = { kind: "text" | "link"; value: string };

/** 본문에서 `http`·`https` 주소만 링크로 — 한글·공백에서 끊고, 끝의 문장 부호는 뺀다 */
export function splitNoticeLinks(body: string): NoticeTextPart[] {
  const parts: NoticeTextPart[] = [];
  const re = /https?:\/\/[^\s<>"'`ㄱ-ㅎㅏ-ㅣ가-힣]+/gi;
  let last = 0;
  for (const m of body.matchAll(re)) {
    let url = m[0];
    for (;;) {
      const tail = url.slice(-1);
      const unbalanced = (open: string, close: string) =>
        tail === close && url.split(open).length < url.split(close).length;
      if (".,;:!?…·".includes(tail) || unbalanced("(", ")") || unbalanced("[", "]") || unbalanced("{", "}")) {
        url = url.slice(0, -1);
      } else break;
    }
    // "https://"만 남으면 글자로
    if (!/^https?:\/\/[^/]/i.test(url)) continue;
    if (m.index > last) parts.push({ kind: "text", value: body.slice(last, m.index) });
    parts.push({ kind: "link", value: url });
    last = m.index + url.length;
  }
  if (last < body.length) parts.push({ kind: "text", value: body.slice(last) });
  return parts;
}

export function parentNoticeKey(notice: { academyId: string; id: string }): string {
  return `${notice.academyId}/${notice.id}`;
}

/**
 * 학부모 목록을 받는 동안 연 공지 — 목록을 요청한 뒤에 **여는 데 성공한** 것만 읽음으로 덮는다.
 * `opened` = 공지 키 → 여는 데 성공한 순번, `since` = 목록을 요청할 때의 순번.
 */
export function markOpenedSince<T extends { academyId: string; id: string; unread: boolean }>(
  items: readonly T[],
  opened: ReadonlyMap<string, number>,
  since: number,
): T[] {
  return items.map((n) => ((opened.get(parentNoticeKey(n)) ?? 0) > since ? { ...n, unread: false } : n));
}

/** 직원 화면의 대상 요약 — 개인별은 인원만(볼 수 없으면 "개인별") */
export function noticeTargetSummary(notice: {
  targetKind: "all" | "class" | "student";
  classNames: readonly string[];
  recipientCount: number | null;
  includeOnLeave: boolean;
}): string {
  const base =
    notice.targetKind === "all"
      ? "전체 원생"
      : notice.targetKind === "class"
        ? notice.classNames.join(", ") || "반별"
        : notice.recipientCount === null
          ? "개인별"
          : `원생 ${notice.recipientCount}명`;
  return notice.includeOnLeave && notice.targetKind !== "student" ? `${base} · 휴원생 포함` : base;
}

export type NoticeDispatchState = "sent" | "sending" | "check" | "failed";

export function noticeDispatchState(
  row: { done: boolean; failed: boolean; createdAtMs: number | null },
  nowMs: number,
): NoticeDispatchState {
  if (row.failed) return "failed";
  if (row.done) return "sent";
  return row.createdAtMs !== null && nowMs - row.createdAtMs >= NOTICE_DISPATCH_STALE_MS ? "check" : "sending";
}

export function noticeDispatchKindLabel(kind: string): string {
  if (kind === "remind") return "안 읽은 학부모에게 다시 알림";
  if (kind === "renotify") return "수정해 다시 알림";
  return "게시";
}

/** 휴강 → [공지로 알리기] — 반과 제목이 채워진 작성 화면의 학원 아래 경로 */
export function cancellationNoticeSubPath(classId: string, className: string, date: string): string {
  const q = new URLSearchParams({ new: "1", classId, title: cancellationNoticeTitle(className, date) });
  return `lessons/notices?${q.toString()}`;
}

/** 휴강 → [공지로 알리기]의 제목 채움값 — `date`는 `YYYY-MM-DD` */
export function cancellationNoticeTitle(className: string, date: string): string {
  const [, month, day] = date.split("-");
  return `${className} ${Number(month)}/${Number(day)} 휴강 안내`.slice(0, NOTICE_TITLE_MAX);
}
