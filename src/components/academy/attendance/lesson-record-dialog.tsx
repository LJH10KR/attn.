"use client";

import { useEffect, useMemo, useState } from "react";
import { ModalPortal } from "@/components/ui/modal-portal";
import { AttendanceLateDialog } from "@/components/academy/attendance/attendance-late-dialog";
import {
  dateLabel,
  formatSeoulHHmm,
  isLessonDuration,
  LESSON_DURATION_DEFAULT,
  LESSON_DURATION_MAX,
  LESSON_DURATION_MIN,
  LESSON_DURATION_PRESETS,
  LESSON_MEMO_MAX_LENGTH,
  LESSON_MESSAGES,
  lessonEndTime,
  lessonInputBlock,
  seoulDateString,
} from "@/lib/academy/attendance-rules";
import { lessonRecordedMessage, useLessonActions, type LessonVia } from "@/lib/academy/use-lesson-actions";

/**
 * 3-C 개별 수업 기록 창(아래 시트, 390px) — 반 없이 원생 × 수업 한 번. 길이 = 선택 30~60분 + 직접 입력,
 * 시작 시각 = 창을 연 시각(바꿀 수 있음, 오늘은 지금 이전), [출석]/[지각…](지각은 3-B 지각 창과 같은 방식).
 * 길이와 관계없이 1건 = 1회(회차제), 월정액은 "추가 수업"으로 기록만. 하루 여러 번 가능 — 방금 같은 원생 기록이 있으면 한 번 더 확인.
 * 오늘 기록은 학부모 알림(수업 출석·지각 종류), 지난 날짜는 알림 없음 + 정정 기록.
 */

const LAST_DURATION_KEY = "attn.lessonDuration";

function readLastDuration(): number {
  try {
    const v = Number(window.localStorage.getItem(LAST_DURATION_KEY));
    return isLessonDuration(v) ? v : LESSON_DURATION_DEFAULT;
  } catch {
    return LESSON_DURATION_DEFAULT;
  }
}

export type LessonDialogStudent = {
  id: string;
  name: string;
  /** 회차제(weeklySessionCount)면 true — 모르면 undefined(안내 줄을 숨김) */
  sessionBased?: boolean;
  sessionBalance?: number | null;
};

export function LessonRecordDialog({
  academyId,
  student,
  initialDate,
  dateEditable,
  /** 그날 등원 기록 상태(알면) — absent면 기록 불가, present면 "등원도 함께" 숨김 */
  arrivalStatus,
  via,
  onRecordedAction,
  onCloseAction,
}: {
  academyId: string;
  student: LessonDialogStudent;
  initialDate: string;
  /** 날짜를 고를 수 있는지(원장·출결 권한) */
  dateEditable: boolean;
  arrivalStatus?: "present" | "absent" | null;
  via: LessonVia;
  onRecordedAction: (message: string) => void;
  onCloseAction: () => void;
}) {
  const today = seoulDateString();
  const [date, setDate] = useState(initialDate);
  const past = date < today;
  const [startTime, setStartTime] = useState(() => (initialDate === today ? formatSeoulHHmm(new Date()) : "15:00"));
  const [duration, setDuration] = useState<number>(LESSON_DURATION_DEFAULT);
  const [durationText, setDurationText] = useState(String(LESSON_DURATION_DEFAULT));
  const [memo, setMemo] = useState("");
  const [arriveToo, setArriveToo] = useState(true);
  const [lateOpen, setLateOpen] = useState(false);
  const [recentAsk, setRecentAsk] = useState<{ status: "present" | "late"; lateMinutes?: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { busy, record } = useLessonActions(academyId);

  // 마지막으로 고른 길이(이 기기) — 처음 한 번만
  useEffect(() => {
    const last = readLastDuration();
    setDuration(last);
    setDurationText(String(last));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy && !lateOpen) onCloseAction();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, lateOpen, onCloseAction]);

  const changeDate = (next: string) => {
    if (!next || next > today) return;
    setDate(next);
    setError(null);
    setRecentAsk(null);
    // 오늘로 돌아오면 지금 시각, 지난 날짜면 시각 기본값 유지
    if (next === today) setStartTime(formatSeoulHHmm(new Date()));
  };

  const durationValid = isLessonDuration(duration);
  const block = useMemo(
    () => lessonInputBlock({ date, today, startTime, durationMinutes: duration }),
    [date, today, startTime, duration],
  );
  const end = durationValid && /^\d\d:\d\d$/.test(startTime) ? lessonEndTime(startTime, duration) : null;
  const absentDay = arrivalStatus === "absent";
  const needsArriveCheck = arrivalStatus === undefined || arrivalStatus === null;
  const noArrivalBlock = arrivalStatus === null && !arriveToo;
  const inputMessage =
    block === "duration"
      ? LESSON_MESSAGES.duration
      : block === "midnight"
        ? LESSON_MESSAGES.midnight
        : block === "future_time"
          ? LESSON_MESSAGES.futureTime
          : null;
  const canSubmit = !busy && !block && !absentDay && !noArrivalBlock;

  const pickDuration = (m: number) => {
    setDuration(m);
    setDurationText(String(m));
    setError(null);
  };

  const submit = async (status: "present" | "late", lateMinutes?: number, confirmRecent = false) => {
    setError(null);
    const out = await record({
      studentId: student.id,
      date,
      startTime,
      durationMinutes: duration,
      status,
      ...(status === "late" ? { lateMinutes } : {}),
      ...(memo.trim() ? { memo: memo.trim() } : {}),
      arriveToo: needsArriveCheck ? arriveToo : false,
      ...(confirmRecent ? { confirmRecent: true } : {}),
      via,
    });
    if (!out.ok) {
      if (out.recent) {
        setRecentAsk({ status, lateMinutes });
        return;
      }
      setError(out.message);
      return;
    }
    try {
      window.localStorage.setItem(LAST_DURATION_KEY, String(duration));
    } catch {
      /* 이 기기에 기억하지 못해도 기록은 그대로 */
    }
    onRecordedAction(
      lessonRecordedMessage(student.name, `${startTime}~${end ?? "24:00"}`, status, lateMinutes, out),
    );
    onCloseAction();
  };

  const sessionLine =
    student.sessionBased === undefined
      ? null
      : student.sessionBased
        ? typeof student.sessionBalance === "number"
          ? `회차제 · 잔여 ${student.sessionBalance}회 → ${student.sessionBalance - 1}회${student.sessionBalance <= 0 ? " (초과 수업)" : ""}`
          : "회차제 · 1회 차감"
        : "월정액 · 추가 수업으로 기록(회차 차감 없음)";

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[240] flex items-end justify-center bg-black/40 sm:items-center"
        role="presentation"
        onClick={() => (busy ? undefined : onCloseAction())}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="lesson-record-title"
          className="flex max-h-[92dvh] w-full max-w-lg flex-col rounded-t-3xl bg-[#f7f6f2] shadow-2xl sm:rounded-3xl"
          onClick={(e) => e.stopPropagation()}
        >
          <header className="flex shrink-0 items-start justify-between gap-2 px-5 pb-2 pt-4">
            <div className="min-w-0">
              <h2 id="lesson-record-title" className="truncate text-base font-semibold text-foreground">
                개별 수업 기록
              </h2>
              <p className="truncate text-xs text-neutral-500">
                {student.name} · {dateLabel(date)} {past ? "· 지난 날짜" : "· 오늘"}
              </p>
            </div>
            <button
              type="button"
              onClick={onCloseAction}
              disabled={busy}
              className="rounded-full px-2 py-1 text-sm text-neutral-500 disabled:opacity-40"
              aria-label="닫기"
            >
              ✕
            </button>
          </header>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 pb-sheet-5">
            {dateEditable ? (
              <div className="flex items-center gap-2">
                <label htmlFor="lesson-date" className="w-12 shrink-0 text-[11px] text-neutral-600">
                  날짜
                </label>
                <input
                  id="lesson-date"
                  type="date"
                  value={date}
                  max={today}
                  disabled={busy}
                  onChange={(e) => changeDate(e.target.value)}
                  className="min-w-0 flex-1 rounded-xl border border-neutral-300/80 bg-white px-2 py-1.5 text-sm"
                />
              </div>
            ) : null}

            <div className="flex items-center gap-2">
              <label htmlFor="lesson-start" className="w-12 shrink-0 text-[11px] text-neutral-600">
                시작
              </label>
              <input
                id="lesson-start"
                type="time"
                value={startTime}
                max={past ? undefined : formatSeoulHHmm(new Date())}
                disabled={busy}
                onChange={(e) => {
                  setStartTime(e.target.value);
                  setError(null);
                  setRecentAsk(null);
                }}
                className="min-w-0 flex-1 rounded-xl border border-neutral-300/80 bg-white px-2 py-1.5 text-sm"
              />
              <span className="shrink-0 text-[11px] text-neutral-500">{end ? `~ ${end}` : ""}</span>
            </div>

            <div>
              <p className="mb-1.5 text-[11px] text-neutral-600">수업 길이</p>
              <div className="flex flex-wrap gap-1.5">
                {LESSON_DURATION_PRESETS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={duration === m}
                    disabled={busy}
                    onClick={() => pickDuration(m)}
                    className={`rounded-full border px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
                      duration === m ? "border-violet-600 bg-violet-600 text-white" : "border-neutral-300/80 bg-white text-neutral-800"
                    }`}
                  >
                    {m}분
                  </button>
                ))}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <label htmlFor="lesson-duration" className="shrink-0 text-[11px] text-neutral-600">
                  직접 입력
                </label>
                <input
                  id="lesson-duration"
                  type="number"
                  inputMode="numeric"
                  min={LESSON_DURATION_MIN}
                  max={LESSON_DURATION_MAX}
                  value={durationText}
                  disabled={busy}
                  onChange={(e) => {
                    const t = e.target.value.replace(/[^0-9]/g, "");
                    setDurationText(t);
                    setDuration(t === "" ? NaN : Number(t));
                    setError(null);
                  }}
                  className="w-24 rounded-xl border border-neutral-300/80 bg-white px-2.5 py-1.5 text-sm"
                  placeholder="분"
                />
                <span className="text-[11px] text-neutral-500">
                  분 ({LESSON_DURATION_MIN}~{LESSON_DURATION_MAX})
                </span>
              </div>
            </div>

            {needsArriveCheck ? (
              <label className="flex items-start gap-2 text-xs text-neutral-700">
                <input
                  type="checkbox"
                  checked={arriveToo}
                  disabled={busy}
                  onChange={(e) => setArriveToo(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0"
                />
                <span className="break-keep">등원 기록이 없으면 등원도 함께 기록{arrivalStatus === null ? "(이 날은 등원 기록 없음)" : ""}</span>
              </label>
            ) : null}

            <div>
              <label htmlFor="lesson-memo" className="text-[11px] text-neutral-600">
                메모 <span className="text-neutral-400">(선택)</span>
              </label>
              <input
                id="lesson-memo"
                type="text"
                value={memo}
                maxLength={LESSON_MEMO_MAX_LENGTH}
                disabled={busy}
                onChange={(e) => setMemo(e.target.value)}
                placeholder="예: 보강 수업"
                className="mt-1 w-full rounded-xl border border-neutral-300/80 bg-white px-2.5 py-1.5 text-sm"
              />
            </div>

            {sessionLine ? (
              <p className="break-keep rounded-xl bg-white/70 px-3 py-2 text-[11px] font-medium text-neutral-700">{sessionLine}</p>
            ) : null}
            <p className="break-keep text-[11px] text-neutral-500">
              {past
                ? "지난 날짜 기록은 학부모 알림이 가지 않고, 정정 기록이 남습니다."
                : "학부모에게 수업 출석(지각) 알림이 갑니다(출결 설정에서 끈 알림은 기록만 남습니다)."}
            </p>

            {absentDay ? (
              <p role="alert" className="break-keep rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-800">
                {LESSON_MESSAGES.absentDay}
              </p>
            ) : null}
            {noArrivalBlock ? (
              <p role="alert" className="break-keep rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-800">
                등원 기록이 없어 기록할 수 없습니다. 등원도 함께 기록을 켜 주세요.
              </p>
            ) : null}
            {inputMessage ? (
              <p role="alert" className="break-keep text-xs text-red-700">
                {inputMessage}
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="break-keep rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-800">
                {error}
              </p>
            ) : null}

            {recentAsk ? (
              <div role="alertdialog" className="rounded-2xl border border-amber-300 bg-amber-50 p-3">
                <p className="break-keep text-xs font-medium text-amber-900">{LESSON_MESSAGES.recent}</p>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setRecentAsk(null)}
                    className="flex-1 rounded-xl border border-neutral-300 bg-white py-2 text-xs font-medium"
                  >
                    아니요
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      const a = recentAsk;
                      setRecentAsk(null);
                      void submit(a.status, a.lateMinutes, true);
                    }}
                    className="flex-1 rounded-xl bg-amber-600 py-2 text-xs font-medium text-white"
                  >
                    한 번 더 기록
                  </button>
                </div>
              </div>
            ) : null}

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                disabled={!canSubmit || recentAsk !== null}
                onClick={() => void submit("present")}
                className="flex-1 rounded-2xl bg-emerald-600 py-3 text-sm font-medium text-white disabled:opacity-40"
              >
                {busy ? "기록 중…" : "출석"}
              </button>
              <button
                type="button"
                disabled={!canSubmit || recentAsk !== null}
                onClick={() => setLateOpen(true)}
                className="flex-1 rounded-2xl bg-violet-700 py-3 text-sm font-medium text-white disabled:opacity-40"
              >
                지각…
              </button>
            </div>
          </div>
        </div>
      </div>

      {lateOpen ? (
        <AttendanceLateDialog
          target={{
            studentId: student.id,
            studentName: student.name,
            classId: "",
            className: "수업",
            current: null,
            isLate: false,
            suggested: null,
          }}
          past={past}
          onSubmitAction={(m) => {
            setLateOpen(false);
            void submit("late", m);
          }}
          onClearAction={() => setLateOpen(false)}
          onCloseAction={() => setLateOpen(false)}
        />
      ) : null}
    </ModalPortal>
  );
}
