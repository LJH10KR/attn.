"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { NoticeCreateSheet } from "@/components/notice/notice-compose-sheet";
import { StaffNoticeSheet, type NoticeRequestIds } from "@/components/notice/staff-notice-sheet";
import {
  deleteNotice,
  getNoticeReadCounts,
  isNotFound,
  listStaffNotices,
  noticeErrorMessage,
  type NoticeReadCount,
  type StaffNoticeItem,
  type StaffNoticeList,
} from "@/lib/notice/notice-api";
import { noticeDate, noticeTargetSummary, renotifiedLabel } from "@/lib/notice/notice-format";

const glassCard = "glass-card";
/** 읽음 수 한 번에 — 목록 20 + 고정 10(서버 한도) */
const COUNT_CHUNK = 30;

type ReadCounts = Record<string, NoticeReadCount>;

export type NoticePreset = { classId?: string; title?: string };

/**
 * 직원 공지 화면(원장·공지 권한 = 학원 메뉴, 선생님 = 하단 탭) — 무엇을 할 수 있는지는 응답의 `manager`·`manageable`로 연다.
 * 읽음 수는 목록을 불러올 때(열 때·게시 뒤·[새로고침]·[더 보기])만 부른다 — 화면으로 돌아올 때마다 부르지 않는다.
 */
export function StaffNoticesScreen({ academyId }: { academyId: string }) {
  const [list, setList] = useState<StaffNoticeList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moreBusy, setMoreBusy] = useState(false);
  const [counts, setCounts] = useState<ReadCounts>({});
  const [countsError, setCountsError] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [creating, setCreating] = useState<NoticePreset | null>(null);
  const [open, setOpen] = useState<{ id: string; message?: string } | null>(null);
  const [finishing, setFinishing] = useState<string | null>(null);
  const listSeqRef = useRef(0);
  const countsRef = useRef<ReadCounts>({});
  countsRef.current = counts;

  const requestIdsRef = useRef(new Map<string, string>());
  const requestIds = useMemo<NoticeRequestIds>(
    () => ({
      get: (noticeId, kind) => {
        const key = `${noticeId}/${kind}`;
        let id = requestIdsRef.current.get(key);
        if (!id) {
          id = crypto.randomUUID();
          requestIdsRef.current.set(key, id);
        }
        return id;
      },
      clear: (noticeId, kind) => void requestIdsRef.current.delete(`${noticeId}/${kind}`),
    }),
    [],
  );

  /** 읽음 수는 관리할 수 있는 글만, 30개씩. 그 사이 목록을 다시 불렀으면 버린다 */
  const loadCounts = useCallback(
    async (items: readonly StaffNoticeItem[], seq: number) => {
      const ids = items.filter((n) => n.manageable && !n.deleting).map((n) => n.id);
      setCountsError(false);
      for (let i = 0; i < ids.length; i += COUNT_CHUNK) {
        try {
          const res = await getNoticeReadCounts(academyId, ids.slice(i, i + COUNT_CHUNK));
          if (seq !== listSeqRef.current) return;
          setCounts((c) => ({ ...c, ...res.counts }));
        } catch {
          if (seq === listSeqRef.current) setCountsError(true);
          return;
        }
      }
    },
    [academyId],
  );

  /** `all` = 처음·[새로고침]·게시 뒤(전부 다시 셈), `missing` = 수정·고정·삭제 뒤(모르는 것만) */
  const load = useCallback(
    async (mode: "all" | "missing", recount?: string) => {
      const seq = ++listSeqRef.current;
      setBusy(true);
      setError(null);
      try {
        const res = await listStaffNotices(academyId, null);
        if (seq !== listSeqRef.current) return;
        setList(res);
        setBusy(false);
        const shown = [...res.pinned, ...res.items];
        if (mode === "all") {
          setCounts({});
          await loadCounts(shown, seq);
        } else {
          await loadCounts(
            shown.filter((n) => n.id === recount || !countsRef.current[n.id]),
            seq,
          );
        }
      } catch (e) {
        if (seq !== listSeqRef.current) return;
        setBusy(false);
        setError(noticeErrorMessage(e, "공지를 불러오지 못했어요."));
      }
    },
    [academyId, loadCounts],
  );

  useEffect(() => {
    void load("all");
  }, [load]);

  // 휴강 → [공지로 알리기]: `?new=1&classId=…&title=…`. 목록을 받은 뒤(권한을 안 뒤) 한 번만
  const presetHandledRef = useRef(false);
  useEffect(() => {
    if (presetHandledRef.current || !list) return;
    presetHandledRef.current = true;
    const params = new URLSearchParams(window.location.search);
    if (params.get("new") !== "1") return;
    const preset = { classId: params.get("classId") ?? undefined, title: params.get("title") ?? undefined };
    window.history.replaceState(window.history.state, "", window.location.pathname);
    setCreating(preset);
  }, [list]);

  const loadMore = async () => {
    if (!list?.nextCursor) return;
    const seq = listSeqRef.current;
    setMoreBusy(true);
    setError(null);
    try {
      const next = await listStaffNotices(academyId, list.nextCursor);
      if (seq !== listSeqRef.current) return;
      const have = new Set([...list.pinned, ...list.items].map((n) => n.id));
      const added = next.items.filter((n) => !have.has(n.id));
      setList((l) => (l ? { ...l, items: [...l.items, ...added], nextCursor: next.nextCursor } : l));
      await loadCounts(added, seq);
    } catch (e) {
      if (seq === listSeqRef.current) setError(noticeErrorMessage(e, "공지를 더 불러오지 못했어요."));
    } finally {
      setMoreBusy(false);
    }
  };

  const finishDelete = async (id: string) => {
    setFinishing(id);
    try {
      await deleteNotice(academyId, id);
      setToast("공지를 삭제했어요.");
    } catch (e) {
      setToast(isNotFound(e) ? "공지를 삭제했어요." : noticeErrorMessage(e, "삭제하지 못했어요. 다시 눌러 주세요."));
    }
    setFinishing(null);
    void load("missing");
  };

  const onStatus = useCallback((id: string, next: NoticeReadCount) => setCounts((c) => ({ ...c, [id]: next })), []);

  const rows = list ? [...list.pinned, ...list.items] : [];

  return (
    <div className="space-y-3" data-staff-notices>
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => void load("all")}
          disabled={busy}
          className="rounded-[8px] border border-neutral-300/80 bg-white/70 px-3 py-2 text-[11px] font-medium text-neutral-800 disabled:opacity-50"
          data-notice-refresh
        >
          {busy ? "불러오는 중…" : "새로고침"}
        </button>
        <button
          type="button"
          onClick={() => {
            setToast(null);
            setCreating({});
          }}
          disabled={!list}
          className="rounded-[8px] bg-[#222] px-4 py-2 text-xs font-medium text-white disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-950"
          data-notice-new
        >
          공지 쓰기
        </button>
      </div>

      {toast ? (
        <p role="status" className="break-keep rounded-2xl bg-emerald-500/10 px-3 py-2 text-center text-xs text-emerald-900">
          {toast}
        </p>
      ) : null}
      {error ? (
        <div className="rounded-2xl bg-red-500/10 px-3 py-2 text-center text-xs text-red-800" role="alert">
          <p className="break-keep">{error}</p>
          <button type="button" className="mt-1 underline" onClick={() => void load("all")}>
            다시 시도
          </button>
        </div>
      ) : null}
      {countsError ? (
        <p className="break-keep text-center text-[11px] text-red-700">읽음 수를 불러오지 못했어요. [새로고침]을 눌러 주세요.</p>
      ) : null}

      {!list ? (
        busy ? <p className={`py-12 text-center text-sm text-neutral-500 ${glassCard}`}>불러오는 중…</p> : null
      ) : rows.length === 0 && !list.nextCursor ? (
        <p className={`break-keep px-4 py-12 text-center text-sm text-neutral-500 ${glassCard}`}>아직 올린 공지가 없어요.</p>
      ) : (
        <>
          <ul className="space-y-2">
            {rows.map((n) => {
              const renotified = renotifiedLabel(n.publishedAtMs, n.notifiedAtMs);
              const count = counts[n.id];
              return (
                <li key={n.id} className={`p-4 ${glassCard}`}>
                  <button
                    type="button"
                    onClick={() => {
                      // 앞의 결과 안내("게시했어요")는 다른 글을 여는 순간 지움
                      setToast(null);
                      setOpen({ id: n.id });
                    }}
                    className="block w-full text-left"
                    data-notice-row={n.id}
                  >
                    <span className="flex items-start gap-2">
                      <span className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">{n.title}</span>
                      {n.deleting ? (
                        <span className="shrink-0 rounded-full bg-red-500/15 px-2 py-0.5 text-[10px] font-semibold text-red-800">
                          삭제 중
                        </span>
                      ) : n.pinned ? (
                        <span className="shrink-0 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
                          고정
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-1 block break-keep text-[11px] text-neutral-500">
                      {[
                        noticeTargetSummary(n),
                        n.authorName,
                        noticeDate(n.publishedAtMs),
                        renotified,
                        !renotified && n.editedAtMs ? "수정됨" : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                    {n.manageable && !n.deleting ? (
                      <span className="mt-1 block text-xs text-neutral-700" data-notice-counts={n.id}>
                        {count ? (
                          <>
                            읽음 <span className="font-semibold">{count.read}</span> / {count.total}명
                            {count.unconnected > 0 ? <span className="text-neutral-500"> · 앱 미연결 {count.unconnected}명</span> : null}
                          </>
                        ) : countsError ? null : (
                          <span className="text-neutral-400">읽음 …</span>
                        )}
                      </span>
                    ) : null}
                  </button>
                  {n.deleting && n.manageable ? (
                    <button
                      type="button"
                      disabled={finishing !== null}
                      onClick={() => void finishDelete(n.id)}
                      className="mt-2 rounded-[8px] bg-red-600 px-3 py-1.5 text-[11px] font-medium text-white disabled:opacity-50"
                    >
                      {finishing === n.id ? "삭제하는 중…" : "삭제 마저 하기"}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {list.nextCursor ? (
            <button
              type="button"
              onClick={() => void loadMore()}
              disabled={moreBusy}
              className="w-full rounded-2xl border border-neutral-300/70 bg-white/60 py-2.5 text-xs font-medium text-neutral-700 disabled:opacity-50"
            >
              {moreBusy ? "불러오는 중…" : "더 보기"}
            </button>
          ) : null}
        </>
      )}

      {creating && list ? (
        <NoticeCreateSheet
          academyId={academyId}
          manager={list.manager}
          preset={creating}
          onCloseAction={(reload) => {
            setCreating(null);
            if (reload) void load("all");
          }}
          onPublishedAction={() => {
            setCreating(null);
            setToast("공지를 게시했어요. 알림은 잠시 뒤 도착해요.");
            void load("all");
          }}
          onOpenExistingAction={(noticeId, message) => {
            setCreating(null);
            setOpen({ id: noticeId, message });
            void load("all");
          }}
        />
      ) : null}

      {open && list ? (
        <StaffNoticeSheet
          key={open.id}
          academyId={academyId}
          noticeId={open.id}
          manager={list.manager}
          initialMessage={open.message}
          requestIds={requestIds}
          onCloseAction={() => setOpen(null)}
          onStatusAction={onStatus}
          onChangedAction={({ recount, deleted, message }) => {
            if (deleted) {
              setOpen(null);
              setToast(message ?? null);
            }
            void load("missing", recount);
          }}
        />
      ) : null}
    </div>
  );
}
