"use client";

import { useEffect, type ReactNode } from "react";
import { ModalPortal } from "@/components/ui/modal-portal";

/** 공지 화면의 확인 창(게시·다시 알리기·삭제) */
export function NoticeConfirmDialog({
  title,
  children,
  confirmLabel,
  danger = false,
  busy = false,
  onConfirmAction,
  onCloseAction,
}: {
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirmAction: () => void;
  onCloseAction: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!busy) onCloseAction();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busy, onCloseAction]);

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[230] flex items-end justify-center bg-black/45 sm:items-center"
        role="presentation"
        onClick={() => (busy ? undefined : onCloseAction())}
      >
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="notice-confirm-title"
          className="max-h-[85dvh] w-full max-w-lg overflow-y-auto rounded-t-3xl bg-white p-5 pb-sheet-5 shadow-2xl sm:rounded-3xl dark:bg-neutral-900"
          onClick={(e) => e.stopPropagation()}
          data-notice-confirm
        >
          <h2 id="notice-confirm-title" className="break-keep text-base font-semibold text-foreground">
            {title}
          </h2>
          {children ? <div className="mt-2 space-y-2 break-keep text-sm text-neutral-600">{children}</div> : null}
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onCloseAction}
              className="flex-1 rounded-2xl border border-neutral-200 py-3 text-sm font-medium disabled:opacity-50"
            >
              취소
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onConfirmAction}
              className={`flex-1 rounded-2xl py-3 text-sm font-medium text-white disabled:opacity-50 ${
                danger ? "bg-red-600" : "bg-[#222] dark:bg-neutral-100 dark:text-neutral-950"
              }`}
              data-notice-confirm-ok
            >
              {busy ? "처리하는 중…" : confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

/** 밤 9시~아침 8시 안내(결정 14) */
export function NightSendWarning() {
  return (
    <p className="rounded-xl bg-amber-500/12 px-3 py-2 text-xs text-amber-950" data-night-warning>
      밤 시간이에요. 지금 바로 알림이 갑니다.
    </p>
  );
}
