"use client";

import { FirebaseError } from "firebase/app";
import { httpsCallable } from "firebase/functions";
import type { TargetStudent, TargetValue } from "@/lib/academy/target-selection";
import { getFirebaseFunctions } from "@/lib/firebase/client-app";

/**
 * 공지 콜러블(3-E) — 직원 화면은 원생·학부모 문서를 직접 읽지 않고 이것만 쓴다(공지 권한만 있는 직원도 동작).
 */

export type NoticeTargetKind = "all" | "class" | "student";

export type StaffNoticeItem = {
  id: string;
  title: string;
  targetKind: NoticeTargetKind;
  classNames: string[];
  /** 관리할 수 없는 글은 null */
  recipientCount: number | null;
  includeOnLeave: boolean;
  pinned: boolean;
  authorName: string;
  authorAsAcademy: boolean;
  isAuthor: boolean;
  publishedAtMs: number;
  notifiedAtMs: number;
  editedAtMs: number | null;
  deleting: boolean;
  manageable: boolean;
};

export type NoticeCursor = { at: number; id: string };

export type StaffNoticeList = {
  manager: boolean;
  pinned: StaffNoticeItem[];
  items: StaffNoticeItem[];
  nextCursor: NoticeCursor | null;
};

export type NoticeReadCount = { read: number; total: number; unconnected: number };

export type StaffNoticeStatus = {
  read: number;
  total: number;
  accounts: { parentName: string; childNames: string[]; read: boolean; readAtMs: number | null }[];
  unconnected: string[];
  students: { id: string; name: string; status: string }[];
};

export type NoticeTargets = {
  classes: { id: string; name: string }[];
  students: (TargetStudent & { grade: string })[];
};

export type NoticeDispatchRow = {
  id: string;
  noticeId: string;
  kind: string;
  createdAtMs: number | null;
  senderName: string;
  targetCount: number | null;
  sentCount: number | null;
  done: boolean;
  failed: boolean;
  deleted: boolean;
  targetKind: NoticeTargetKind | null;
  title: string;
};

export type ParentNoticeItem = {
  academyId: string;
  academyName: string;
  id: string;
  title: string;
  authorName: string;
  publishedAtMs: number;
  notifiedAtMs: number;
  editedAtMs: number | null;
  pinned: boolean;
  preview: string;
  childNames: string[];
  unread: boolean;
};

export type ParentNoticeDetail = Omit<ParentNoticeItem, "preview" | "unread"> & { body: string; targeted: boolean };

export type ParentNoticeList = {
  accountStatus: "active" | "pending_approval";
  pinned: ParentNoticeItem[];
  items: ParentNoticeItem[];
  nextCursor: NoticeCursor | null;
  unreadCount: number;
};

async function call<T>(name: string, data: object, timeoutMs?: number): Promise<T> {
  const fn = httpsCallable(getFirebaseFunctions(), name, timeoutMs ? { timeout: timeoutMs } : undefined);
  return (await fn(data)).data as T;
}

/** 서버 `timeoutSeconds: 120`과 맞춤 */
const LONG_TIMEOUT_MS = 120_000;

export const listStaffNotices = (academyId: string, cursor: NoticeCursor | null) =>
  call<StaffNoticeList>("listStaffNotices", { academyId, ...(cursor ? { cursor } : {}) });

export const getNoticeReadCounts = (academyId: string, noticeIds: string[]) =>
  call<{ counts: Record<string, NoticeReadCount> }>("getNoticeReadCounts", { academyId, noticeIds });

export const getStaffNotice = (academyId: string, noticeId: string, withStatus: boolean) =>
  call<{ notice: StaffNoticeItem & { body: string }; status: StaffNoticeStatus | null }>("getStaffNotice", {
    academyId,
    noticeId,
    withStatus,
  });

export const getNoticeTargets = (academyId: string) => call<NoticeTargets>("getNoticeTargets", { academyId });

export const publishNotice = (input: {
  academyId: string;
  noticeId: string;
  title: string;
  body: string;
  target: TargetValue;
  pinned: boolean;
}) => call<{ ok: true }>("publishNotice", input);

export const updateNotice = (
  input: { academyId: string; noticeId: string; title: string; body: string } & (
    | { renotify: false }
    | { renotify: true; requestId: string }
  ),
) => call<{ ok: true }>("updateNotice", input, LONG_TIMEOUT_MS);

export const remindUnreadNotice = (academyId: string, noticeId: string, requestId: string) =>
  call<{ targetCount: number }>("remindUnreadNotice", { academyId, noticeId, requestId });

export const deleteNotice = (academyId: string, noticeId: string) =>
  call<{ ok: true }>("deleteNotice", { academyId, noticeId }, LONG_TIMEOUT_MS);

export const setNoticePinned = (academyId: string, noticeId: string, pinned: boolean) =>
  call<{ ok: true }>("setNoticePinned", { academyId, noticeId, pinned });

export const listNoticeDispatches = (academyId: string) =>
  call<{ items: NoticeDispatchRow[] }>("listNoticeDispatches", { academyId });

export const listParentNotices = (params: { cursor?: NoticeCursor | null; summaryOnly?: boolean } = {}) =>
  call<ParentNoticeList>("listParentNotices", {
    ...(params.cursor ? { cursor: params.cursor } : {}),
    ...(params.summaryOnly ? { summaryOnly: true } : {}),
  });

export const getParentNotice = (academyId: string, noticeId: string) =>
  call<{ notice: ParentNoticeDetail }>("getParentNotice", { academyId, noticeId });

const code = (e: unknown): string => (e instanceof FirebaseError ? e.code : "");

/** 서버에 반영됐는지 알 수 없는 실패 — 같은 요청 ID로 다시 보낸다 */
export function isUnknownOutcome(e: unknown): boolean {
  const c = code(e);
  return (
    c === "" ||
    ["functions/deadline-exceeded", "functions/internal", "functions/unavailable", "functions/cancelled", "functions/unknown"].includes(c)
  );
}

export function isNotFound(e: unknown): boolean {
  return code(e) === "functions/not-found";
}

export function isPermissionDenied(e: unknown): boolean {
  return code(e) === "functions/permission-denied";
}

/** `details.reason` — `already_published`·`stale_update`·`remind_gap` 등 */
export function noticeErrorReason(e: unknown): string {
  const details = (e as { details?: { reason?: unknown } } | null)?.details;
  return typeof details?.reason === "string" ? details.reason : "";
}

/** 서버 거부 문구는 그대로, 결과를 모르는 실패는 `fallback` */
export function noticeErrorMessage(e: unknown, fallback: string): string {
  return !isUnknownOutcome(e) && e instanceof Error && e.message ? e.message : fallback;
}
