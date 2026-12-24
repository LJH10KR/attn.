"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { NoticeBody } from "@/components/notice/notice-body";
import { NoticeEditSheet } from "@/components/notice/notice-compose-sheet";
import { NightSendWarning, NoticeConfirmDialog } from "@/components/notice/notice-confirm-dialog";
import { ModalPortal } from "@/components/ui/modal-portal";
import { studentNameWithStatus } from "@/lib/academy/student-profile";
import {
  deleteNotice,
  getStaffNotice,
  isNotFound,
  isUnknownOutcome,
  noticeErrorMessage,
  remindUnreadNotice,
  setNoticePinned,
  type StaffNoticeItem,
  type StaffNoticeStatus,
} from "@/lib/notice/notice-api";
import { isNightSendTime, noticeDateTime, noticeTargetSummary, renotifiedLabel } from "@/lib/notice/notice-format";
import { useBodyScrollLock } from "@/lib/ui/use-body-scroll-lock";

/** 다시 알리기 요청 ID — 공지·종류마다 따로, 결과를 모르면 같은 값(화면이 보관) */
export type NoticeRequestIds = {
  get: (noticeId: string, kind: "remind" | "renotify") => string;
  clear: (noticeId: string, kind: "remind" | "renotify") => void;
};

type Detail = StaffNoticeItem & { body: string };

const secondaryButton =
  "flex-1 rounded-2xl border border-neutral-300/70 py-2.5 text-xs font-medium text-neutral-700 disabled:opacity-50 dark:border-white/15 dark:text-neutral-200";

function StatusPanel({ status, showStudents }: { status: StaffNoticeStatus; showStudents: boolean }) {
  // 원생 이름 순 — 같은 집의 두 보호자가 나란히
  const accounts = [...status.accounts]
    .map((a) => ({ ...a, childNames: [...a.childNames].sort((x, y) => x.localeCompare(y, "ko")) }))
    .sort(
      (a, b) =>
        a.childNames.join(",").localeCompare(b.childNames.join(","), "ko") || a.parentName.localeCompare(b.parentName, "ko"),
    );
  const students = [...status.students].sort((a, b) => a.name.localeCompare(b.name, "ko"));
  return (
    <div className="space-y-3" data-notice-status>
      <p className="text-sm font-semibold text-foreground">
        읽음 {status.read} / {status.total}명
      </p>
      {status.unconnected.length > 0 ? (
        <div className="rounded-2xl bg-neutral-500/10 px-3 py-2 text-xs text-neutral-700">
          <p className="font-medium">앱 미연결 원생 {status.unconnected.length}명</p>
          <p className="mt-1 break-keep">
            {[...status.unconnected].sort((a, b) => a.localeCompare(b, "ko")).join(", ")}
          </p>
        </div>
      ) : null}
      {accounts.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-neutral-300 py-8 text-center text-xs text-neutral-500">
          지금 이 공지를 받는 학부모가 없어요.
        </p>
      ) : (
        <ul className="space-y-1.5">
          {accounts.map((a, i) => (
            <li
              key={i}
              className="flex items-center justify-between gap-2 rounded-2xl border border-neutral-200/80 bg-white/40 px-3 py-2 dark:border-white/10 dark:bg-white/[0.04]"
            >
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium text-foreground">{a.childNames.join(", ")}</span>
                <span className="block truncate text-[11px] text-neutral-500">{a.parentName || "학부모"}</span>
              </span>
              <span className={`shrink-0 text-[11px] ${a.read ? "text-emerald-700" : "font-semibold text-red-700"}`}>
                {a.read ? (a.readAtMs ? `${noticeDateTime(a.readAtMs)} 읽음` : "읽음") : "안 읽음"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {showStudents && students.length > 0 ? (
        <p className="break-keep text-[11px] text-neutral-500">
          대상 원생 ·{" "}
          {students.map((s) => studentNameWithStatus(s.name, s.status)).join(", ")}
        </p>
      ) : null}
    </div>
  );
}

export function StaffNoticeSheet({
  academyId,
  noticeId,
  manager,
  initialMessage,
  requestIds,
  onCloseAction,
  onChangedAction,
  onStatusAction,
}: {
  academyId: string;
  noticeId: string;
  manager: boolean;
  initialMessage?: string | null;
  requestIds: NoticeRequestIds;
  onCloseAction: () => void;
  /** 목록을 다시 불러야 함 — `recount`는 읽음 수를 다시 셀 글 */
  onChangedAction: (change: { recount?: string; deleted?: boolean; message?: string }) => void;
  /** 현황을 읽었을 때 목록의 숫자도 맞춤 */
  onStatusAction: (noticeId: string, counts: { read: number; total: number; unconnected: number }) => void;
}) {
  useBodyScrollLock(true);
  const [notice, setNotice] = useState<Detail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<"body" | "status">("body");
  const [status, setStatus] = useState<StaffNoticeStatus | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(
    initialMessage ? { text: initialMessage, ok: false } : null,
  );
  const [confirm, setConfirm] = useState<"remind" | "delete" | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const statusSeqRef = useRef(0);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setNotice((await getStaffNotice(academyId, noticeId, false)).notice);
    } catch (e) {
      setLoadError(noticeErrorMessage(e, "공지를 불러오지 못했어요."));
    }
  }, [academyId, noticeId]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadStatus = useCallback(async () => {
    const seq = ++statusSeqRef.current;
    setStatusBusy(true);
    setStatusError(null);
    try {
      const res = await getStaffNotice(academyId, noticeId, true);
      if (seq !== statusSeqRef.current) return;
      setNotice(res.notice);
      setStatus(res.status);
      if (res.status) {
        onStatusAction(noticeId, {
          read: res.status.read,
          total: res.status.total,
          unconnected: res.status.unconnected.length,
        });
      }
    } catch (e) {
      if (seq === statusSeqRef.current) setStatusError(noticeErrorMessage(e, "읽음 현황을 불러오지 못했어요."));
    } finally {
      if (seq === statusSeqRef.current) setStatusBusy(false);
    }
  }, [academyId, noticeId, onStatusAction]);

  const openStatus = () => {
    setTab("status");
    if (!status) void loadStatus();
  };

  useEffect(() => {
    if (confirm || editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseAction();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirm, editing, onCloseAction]);

  const remind = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const { targetCount } = await remindUnreadNotice(academyId, noticeId, requestIds.get(noticeId, "remind"));
      requestIds.clear(noticeId, "remind");
      setMessage({ text: `안 읽은 학부모 ${targetCount}명에게 다시 알렸어요.`, ok: true });
    } catch (e) {
      setMessage({
        text: isUnknownOutcome(e)
          ? "결과를 확인하지 못했어요. 다시 눌러도 두 번 가지 않아요."
          : noticeErrorMessage(e, "다시 알리지 못했어요."),
        ok: false,
      });
    }
    setBusy(false);
    setConfirm(null);
  };

  const remove = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await deleteNotice(academyId, noticeId);
      onChangedAction({ deleted: true, message: "공지를 삭제했어요." });
      return;
    } catch (e) {
      // 끝난 삭제를 다시 부르면 not-found — 지워진 것
      if (isNotFound(e)) {
        onChangedAction({ deleted: true, message: "공지를 삭제했어요." });
        return;
      }
      setMessage({
        text: isUnknownOutcome(e)
          ? "삭제 결과를 확인하지 못했어요. [삭제 마저 하기]가 보이면 눌러 주세요."
          : noticeErrorMessage(e, "삭제하지 못했어요."),
        ok: false,
      });
      // 중간에 끊겼으면 "삭제 중"으로 보임
      void load();
      onChangedAction({});
    }
    setBusy(false);
    setConfirm(null);
  };

  const togglePin = async () => {
    if (!notice) return;
    setBusy(true);
    setMessage(null);
    try {
      await setNoticePinned(academyId, noticeId, !notice.pinned);
      setNotice({ ...notice, pinned: !notice.pinned });
      onChangedAction({});
    } catch (e) {
      setMessage({ text: noticeErrorMessage(e, "고정을 바꾸지 못했어요."), ok: false });
    }
    setBusy(false);
  };

  const renotified = notice ? renotifiedLabel(notice.publishedAtMs, notice.notifiedAtMs) : null;
  const showStatusTab = Boolean(notice?.manageable && !notice.deleting);

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[160] flex flex-col bg-background"
        role="dialog"
        aria-modal="true"
        aria-labelledby="staff-notice-title"
        data-staff-notice={noticeId}
      >
        <header className="shrink-0 border-b border-neutral-200/80 px-4 pb-3 pt-[max(1rem,env(safe-area-inset-top))]">
          <div className="mx-auto flex max-w-lg items-center justify-between gap-2">
            <h1 id="staff-notice-title" className="min-w-0 truncate text-lg font-semibold text-foreground">
              공지
            </h1>
            <button type="button" onClick={onCloseAction} className="shrink-0 text-sm text-neutral-500" data-notice-close>
              닫기
            </button>
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-lg space-y-3 px-4 py-4">
            {message ? (
              <p
                role="status"
                className={`break-keep rounded-2xl px-3 py-2 text-center text-xs ${
                  message.ok ? "bg-emerald-500/10 text-emerald-900" : "bg-amber-500/12 text-amber-950"
                }`}
                data-notice-message
              >
                {message.text}
              </p>
            ) : null}

            {loadError ? (
              <div className="rounded-2xl bg-red-500/10 px-3 py-6 text-center text-xs text-red-800" role="alert">
                <p className="break-keep">{loadError}</p>
                <button type="button" className="mt-2 underline" onClick={() => void load()}>
                  다시 시도
                </button>
              </div>
            ) : !notice ? (
              <p className="py-12 text-center text-sm text-neutral-500">불러오는 중…</p>
            ) : (
              <>
                <div>
                  <h2 className="break-words text-base font-semibold text-foreground">{notice.title}</h2>
                  <p className="mt-1 break-keep text-[11px] text-neutral-500">
                    {[
                      noticeTargetSummary(notice),
                      `작성 ${notice.authorName}`,
                      noticeDateTime(notice.publishedAtMs),
                      renotified,
                      !renotified && notice.editedAtMs ? "수정됨" : null,
                      notice.pinned ? "상단 고정" : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  {notice.deleting ? (
                    <p className="mt-2 break-keep rounded-2xl bg-red-500/10 px-3 py-2 text-xs text-red-800">
                      삭제 중이에요. 학부모에게는 보이지 않아요. [삭제 마저 하기]를 눌러 주세요.
                    </p>
                  ) : null}
                </div>

                {showStatusTab ? (
                  <div className="flex gap-1 rounded-2xl bg-black/[0.04] p-1" role="tablist" aria-label="공지 보기">
                    {(["body", "status"] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        role="tab"
                        aria-selected={tab === t}
                        onClick={() => (t === "status" ? openStatus() : setTab("body"))}
                        className={`flex-1 rounded-xl py-2 text-xs font-medium ${
                          tab === t ? "bg-white text-foreground shadow-sm" : "text-neutral-500"
                        }`}
                        data-notice-tab={t}
                      >
                        {t === "body" ? "내용" : "읽음 현황"}
                      </button>
                    ))}
                  </div>
                ) : null}

                {tab === "status" && showStatusTab ? (
                  <>
                    {statusError ? (
                      <p className="break-keep rounded-2xl bg-red-500/10 px-3 py-2 text-center text-xs text-red-800" role="alert">
                        {statusError}
                      </p>
                    ) : null}
                    {status ? <StatusPanel status={status} showStudents={notice.targetKind === "student"} /> : null}
                    {status || !statusBusy ? (
                      <button
                        type="button"
                        disabled={statusBusy}
                        onClick={() => void loadStatus()}
                        className="w-full rounded-[8px] border border-neutral-300/80 bg-white/70 py-2 text-[11px] font-medium text-neutral-800 disabled:opacity-50"
                        data-notice-status-reload
                      >
                        {statusBusy ? "불러오는 중…" : status ? "새로고침" : "다시 시도"}
                      </button>
                    ) : (
                      <p className="py-8 text-center text-xs text-neutral-500">불러오는 중…</p>
                    )}
                  </>
                ) : (
                  <div className="rounded-2xl border border-neutral-200/80 bg-white/40 p-4 dark:border-white/10 dark:bg-white/[0.04]">
                    <NoticeBody body={notice.body} />
                  </div>
                )}
              </>
            )}
          </div>
        </main>

        {notice?.manageable ? (
          <footer className="shrink-0 border-t border-neutral-200/80 px-4 pb-sheet-4 pt-3">
            <div className="mx-auto max-w-lg space-y-2">
              {notice.deleting ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void remove()}
                  className="w-full rounded-2xl bg-red-600 py-3 text-sm font-medium text-white disabled:opacity-50"
                  data-notice-finish-delete
                >
                  {busy ? "삭제하는 중…" : "삭제 마저 하기"}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirm("remind")}
                    className="w-full rounded-2xl bg-[#222] py-3 text-sm font-medium text-white disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-950"
                    data-notice-remind
                  >
                    안 읽은 학부모에게 다시 알리기
                  </button>
                  <div className="flex gap-2">
                    <button type="button" disabled={busy} onClick={() => setEditing(true)} className={secondaryButton} data-notice-edit>
                      수정
                    </button>
                    {manager && notice.targetKind !== "student" ? (
                      <button type="button" disabled={busy} onClick={() => void togglePin()} className={secondaryButton} data-notice-pin>
                        {notice.pinned ? "고정 해제" : "상단 고정"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirm("delete")}
                      className={`${secondaryButton} !text-red-600`}
                      data-notice-delete
                    >
                      삭제
                    </button>
                  </div>
                </>
              )}
            </div>
          </footer>
        ) : null}
      </div>

      {confirm === "remind" ? (
        <NoticeConfirmDialog
          title="안 읽은 학부모에게 다시 알릴까요?"
          confirmLabel="다시 알리기"
          busy={busy}
          onConfirmAction={() => void remind()}
          onCloseAction={() => setConfirm(null)}
        >
          <p>아직 공지를 열지 않은 학부모 계정에만 알림이 가요. 1시간에 한 번, 하루 3번까지예요.</p>
          {isNightSendTime(Date.now()) ? <NightSendWarning /> : null}
        </NoticeConfirmDialog>
      ) : null}
      {confirm === "delete" ? (
        <NoticeConfirmDialog
          title="공지를 삭제할까요?"
          confirmLabel="삭제"
          danger
          busy={busy}
          onConfirmAction={() => void remove()}
          onCloseAction={() => setConfirm(null)}
        >
          <p>학부모 앱과 알림에서 사라져요. 알림 기록에는 &lsquo;삭제된 공지&rsquo;로 남아요.</p>
        </NoticeConfirmDialog>
      ) : null}

      {editing && notice ? (
        <NoticeEditSheet
          academyId={academyId}
          notice={{ id: notice.id, title: notice.title, body: notice.body }}
          requestId={{
            get: () => requestIds.get(noticeId, "renotify"),
            clear: () => requestIds.clear(noticeId, "renotify"),
          }}
          onCloseAction={(reload) => {
            setEditing(false);
            if (reload) {
              setStatus(null);
              setTab("body");
              void load();
              onChangedAction({ recount: noticeId });
            }
          }}
          onSavedAction={(renotified) => {
            setEditing(false);
            setMessage({ text: renotified ? "저장하고 다시 알렸어요." : "저장했어요.", ok: true });
            setStatus(null);
            setTab("body");
            void load();
            onChangedAction(renotified ? { recount: noticeId } : {});
          }}
        />
      ) : null}
    </ModalPortal>
  );
}
