"use client";

import { useEffect, useState } from "react";
import { ModalPortal } from "@/components/ui/modal-portal";
import {
  ABSENCE_REASON_LABELS,
  ABSENCE_REASONS,
  ARRIVAL_ABSENCE_SCHEDULE_HINT,
  dateLabel,
  SESSION_REASON_HINT,
  type AbsenceReason,
} from "@/lib/academy/attendance-rules";

/**
 * 3-C 미등원 처리 창(C2-a·C2-b·P3) — 사유 3개(기본 기타) + 안내 한 줄 + "그날 수업 N개도 결석으로 기록"(기본 체크).
 * 오늘 미등원(원생 카드·출결관리), 지난 날짜 정정(출결관리·상세 시트)이 함께 쓴다. 기간 결석 창은 같은 안내·체크를 따로 가진다.
 * 서버가 사유·딸린 결석·알림을 처리하고, 실패 문구는 `onSubmitAction`이 돌려줘 창 안에 보여 준다(창은 열린 채).
 */
export function ArrivalAbsentDialog({
  studentName,
  date,
  past,
  /** 그날 수업 있는 반 수(알면) — 모르면 null("그날 수업도 결석으로 기록") */
  classCount,
  initialReason = "general",
  onSubmitAction,
  onCloseAction,
}: {
  studentName: string;
  date: string;
  past: boolean;
  classCount: number | null;
  initialReason?: AbsenceReason;
  onSubmitAction: (v: { reason: AbsenceReason; classAbsences: boolean }) => Promise<string | null>;
  onCloseAction: () => void;
}) {
  const [reason, setReason] = useState<AbsenceReason>(initialReason);
  const [classAbsences, setClassAbsences] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onCloseAction();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCloseAction]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    const message = await onSubmitAction({ reason, classAbsences });
    setBusy(false);
    if (message) setError(message);
  };

  const checkLabel =
    classCount === null
      ? "그날 수업도 결석으로 기록"
      : classCount > 0
        ? `그날 수업 ${classCount}개도 결석으로 기록`
        : "그날 수업도 결석으로 기록(수업 있는 반 없음)";

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[250] flex items-end justify-center bg-black/40 sm:items-center"
        role="presentation"
        onClick={() => (busy ? undefined : onCloseAction())}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="arrival-absent-title"
          className="w-full max-w-lg rounded-t-3xl bg-white p-5 pb-sheet-5 shadow-2xl sm:rounded-3xl"
          onClick={(e) => e.stopPropagation()}
        >
          <h2 id="arrival-absent-title" className="break-keep text-base font-semibold text-foreground">
            {studentName} 미등원 처리
          </h2>
          <p className="mt-0.5 text-xs text-neutral-500">{dateLabel(date)}{past ? " · 지난 날짜 정정" : " · 오늘"}</p>

          <p className="mt-4 text-[11px] font-medium text-neutral-600">미등원 사유</p>
          <div className="mt-1.5 grid grid-cols-3 gap-1.5">
            {ABSENCE_REASONS.map((r) => (
              <button
                key={r}
                type="button"
                aria-pressed={reason === r}
                disabled={busy}
                onClick={() => setReason(r)}
                className={`rounded-xl border px-2 py-2 text-xs font-medium disabled:opacity-50 ${
                  reason === r
                    ? r === "general"
                      ? "border-neutral-700 bg-neutral-800 text-white"
                      : "border-amber-500 bg-amber-500 text-white"
                    : "border-neutral-300/80 bg-white text-neutral-800"
                }`}
              >
                {ABSENCE_REASON_LABELS[r]}
              </button>
            ))}
          </div>
          <p className="mt-1.5 break-keep text-[11px] text-neutral-500">{SESSION_REASON_HINT}</p>

          <label className="mt-4 flex items-start gap-2 text-xs text-neutral-800">
            <input
              type="checkbox"
              checked={classAbsences}
              disabled={busy}
              onChange={(e) => setClassAbsences(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0"
            />
            <span className="break-keep">{checkLabel}</span>
          </label>
          {classAbsences ? (
            <p className="mt-1 break-keep pl-6 text-[11px] text-neutral-500">
              {past ? ARRIVAL_ABSENCE_SCHEDULE_HINT : "수업 결석 알림은 가지 않고, 미등원 알림 1건만 갑니다. 회차제는 사유 기타인 수업마다 1회씩 차감됩니다."}
            </p>
          ) : null}
          {past ? (
            <p className="mt-2 break-keep text-[11px] text-neutral-500">학부모 알림은 가지 않고 정정 기록이 남습니다.</p>
          ) : null}

          {error ? (
            <p role="alert" className="mt-3 break-keep rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-800">
              {error}
            </p>
          ) : null}

          <div className="mt-4 flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onCloseAction}
              className="flex-1 rounded-2xl border border-neutral-200 py-3 text-sm font-medium disabled:opacity-50"
            >
              닫기
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void submit()}
              className="flex-1 rounded-2xl bg-neutral-800 py-3 text-sm font-medium text-white disabled:opacity-50"
            >
              {busy ? "처리 중…" : "미등원 처리"}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
