"use client";

import { useEffect, useState } from "react";
import { ModalPortal } from "@/components/ui/modal-portal";
import {
  dateLabel,
  formatSeoulHHmm,
  isLateMinutes,
  isLessonDuration,
  LATE_MINUTES_MAX,
  LATE_MINUTES_MESSAGE,
  LATE_MINUTES_MIN,
  LESSON_DURATION_MAX,
  LESSON_DURATION_MIN,
  LESSON_DURATION_PRESETS,
  LESSON_MEMO_MAX_LENGTH,
  lessonEndTime,
  lessonInputBlock,
  lessonTimeLabel,
  seoulDateString,
} from "@/lib/academy/attendance-rules";
import { useLessonActions, type LessonVia } from "@/lib/academy/use-lesson-actions";

export type EditableLesson = {
  id: string;
  date: string;
  startTime: string;
  durationMinutes: number;
  status: "present" | "late";
  lateMinutes: number | null;
  memo: string | null;
  billing: "session" | "extra";
  hasSessionDeduction: boolean;
};

/**
 * 3-C 개별 수업 바꾸기·지우기 창 — 원장·출결 권한(서버가 날짜와 상관없이 정정 기록을 남기고 학부모 알림은 없음).
 * 시작 시각·길이·상태(출석/지각 분)·메모를 바꿔도 회차는 그대로(단위는 늘 1회). 지우면 차감된 회차 1회를 되돌린다.
 * 오늘 기록 지우기는 학부모에게 취소 알림이 간다(수업 출석·지각 종류와 정정 알림이 켜진 경우).
 */
export function LessonEditDialog({
  academyId,
  studentName,
  lesson,
  via,
  onDoneAction,
  onCloseAction,
}: {
  academyId: string;
  studentName: string;
  lesson: EditableLesson;
  via: LessonVia;
  onDoneAction: (message: string) => void;
  onCloseAction: () => void;
}) {
  const today = seoulDateString();
  const past = lesson.date < today;
  const [startTime, setStartTime] = useState(lesson.startTime);
  const [duration, setDuration] = useState<number>(lesson.durationMinutes);
  const [durationText, setDurationText] = useState(String(lesson.durationMinutes));
  const [status, setStatus] = useState<"present" | "late">(lesson.status);
  const [lateText, setLateText] = useState(lesson.lateMinutes !== null ? String(lesson.lateMinutes) : "");
  const [memo, setMemo] = useState(lesson.memo ?? "");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { busy, update, cancel } = useLessonActions(academyId);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onCloseAction();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCloseAction]);

  const lateMinutes = lateText.trim() === "" ? NaN : Number(lateText);
  const timeBlock = lessonInputBlock({ date: lesson.date, today, startTime, durationMinutes: duration });
  const lateOk = status === "present" || isLateMinutes(lateMinutes);
  const changed =
    startTime !== lesson.startTime ||
    duration !== lesson.durationMinutes ||
    status !== lesson.status ||
    (status === "late" && lateMinutes !== lesson.lateMinutes) ||
    memo.trim() !== (lesson.memo ?? "");
  const end = isLessonDuration(duration) ? lessonEndTime(startTime, duration) : null;

  const save = async () => {
    if (!lateOk) {
      setError(LATE_MINUTES_MESSAGE);
      return;
    }
    setError(null);
    const o = await update({
      lessonRecordId: lesson.id,
      ...(startTime !== lesson.startTime ? { startTime } : {}),
      ...(duration !== lesson.durationMinutes ? { durationMinutes: duration } : {}),
      status,
      ...(status === "late" ? { lateMinutes } : {}),
      memo: memo.trim(),
      via,
    });
    if (!o.ok) {
      setError(o.message);
      return;
    }
    onDoneAction(
      o.changed
        ? `${studentName} 수업 기록(${lessonTimeLabel(startTime, duration)})을 고쳤습니다. 학부모 알림은 가지 않고 정정 기록이 남습니다.`
        : "바뀐 내용이 없습니다.",
    );
    onCloseAction();
  };

  const remove = async () => {
    setError(null);
    const o = await cancel({ lessonRecordId: lesson.id, date: lesson.date, via });
    if (!o.ok) {
      setError(o.message);
      return;
    }
    onDoneAction(
      `${studentName} 수업 기록(${lessonTimeLabel(lesson.startTime, lesson.durationMinutes)})을 ${past ? "지웠습니다" : "취소했습니다"}.${
        lesson.hasSessionDeduction ? " 회차 1회를 되돌렸습니다." : ""
      }`,
    );
    onCloseAction();
  };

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
          aria-labelledby="lesson-edit-title"
          className="flex max-h-[92dvh] w-full max-w-lg flex-col rounded-t-3xl bg-[#f7f6f2] shadow-2xl sm:rounded-3xl"
          onClick={(e) => e.stopPropagation()}
        >
          <header className="flex shrink-0 items-start justify-between gap-2 px-5 pb-2 pt-4">
            <div className="min-w-0">
              <h2 id="lesson-edit-title" className="truncate text-base font-semibold text-foreground">
                개별 수업 {studentName}
              </h2>
              <p className="text-xs text-neutral-500">
                {dateLabel(lesson.date)} · {lesson.billing === "extra" ? "추가 수업(회차 차감 없음)" : lesson.hasSessionDeduction ? "회차 −1" : "회차제"}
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
            <div className="flex items-center gap-2">
              <label htmlFor="lesson-edit-start" className="w-12 shrink-0 text-[11px] text-neutral-600">
                시작
              </label>
              <input
                id="lesson-edit-start"
                type="time"
                value={startTime}
                max={past ? undefined : formatSeoulHHmm(new Date())}
                disabled={busy}
                onChange={(e) => setStartTime(e.target.value)}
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
                    onClick={() => {
                      setDuration(m);
                      setDurationText(String(m));
                    }}
                    className={`rounded-full border px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
                      duration === m ? "border-violet-600 bg-violet-600 text-white" : "border-neutral-300/80 bg-white text-neutral-800"
                    }`}
                  >
                    {m}분
                  </button>
                ))}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <input
                  type="number"
                  inputMode="numeric"
                  aria-label="수업 길이 직접 입력"
                  min={LESSON_DURATION_MIN}
                  max={LESSON_DURATION_MAX}
                  value={durationText}
                  disabled={busy}
                  onChange={(e) => {
                    const t = e.target.value.replace(/[^0-9]/g, "");
                    setDurationText(t);
                    setDuration(t === "" ? NaN : Number(t));
                  }}
                  className="w-24 rounded-xl border border-neutral-300/80 bg-white px-2.5 py-1.5 text-sm"
                />
                <span className="text-[11px] text-neutral-500">
                  분 ({LESSON_DURATION_MIN}~{LESSON_DURATION_MAX})
                </span>
              </div>
            </div>
            <div className="flex gap-1.5">
              {(["present", "late"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={status === s}
                  disabled={busy}
                  onClick={() => setStatus(s)}
                  className={`flex-1 rounded-xl border px-1.5 py-2 text-xs font-medium disabled:opacity-40 ${
                    status === s
                      ? s === "present"
                        ? "border-emerald-600 bg-emerald-600 text-white"
                        : "border-violet-600 bg-violet-600 text-white"
                      : "border-neutral-300/80 bg-white text-neutral-800"
                  }`}
                >
                  {s === "present" ? "출석" : "지각"}
                </button>
              ))}
            </div>
            {status === "late" ? (
              <div className="flex items-center gap-2">
                <label htmlFor="lesson-edit-late" className="shrink-0 text-[11px] text-neutral-600">
                  늦은 시간
                </label>
                <input
                  id="lesson-edit-late"
                  type="number"
                  inputMode="numeric"
                  min={LATE_MINUTES_MIN}
                  max={LATE_MINUTES_MAX}
                  value={lateText}
                  disabled={busy}
                  onChange={(e) => setLateText(e.target.value.replace(/[^0-9]/g, ""))}
                  className="w-24 rounded-xl border border-neutral-300/80 bg-white px-2.5 py-1.5 text-sm"
                  placeholder="분"
                />
                <span className="text-[11px] text-neutral-500">분</span>
              </div>
            ) : null}
            <div>
              <label htmlFor="lesson-edit-memo" className="text-[11px] text-neutral-600">
                메모
              </label>
              <input
                id="lesson-edit-memo"
                type="text"
                value={memo}
                maxLength={LESSON_MEMO_MAX_LENGTH}
                disabled={busy}
                onChange={(e) => setMemo(e.target.value)}
                className="mt-1 w-full rounded-xl border border-neutral-300/80 bg-white px-2.5 py-1.5 text-sm"
              />
            </div>
            <p className="break-keep text-[11px] text-neutral-500">
              고치면 학부모 알림은 가지 않고 정정 기록이 남습니다. 회차는 그대로예요.
            </p>
            {timeBlock && timeBlock !== "time" ? (
              <p role="alert" className="text-xs text-red-700">
                {timeBlock === "duration"
                  ? `수업 길이는 ${LESSON_DURATION_MIN}~${LESSON_DURATION_MAX}분으로 입력해 주세요.`
                  : timeBlock === "midnight"
                    ? "수업이 자정을 넘을 수 없습니다."
                    : "오늘 기록은 지금보다 늦은 시각으로 고칠 수 없습니다."}
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="break-keep rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-800">
                {error}
              </p>
            ) : null}
            {confirmDelete ? (
              <div className="rounded-2xl border border-red-200 bg-red-50 p-3">
                <p className="break-keep text-xs font-medium text-red-900">
                  이 수업 기록을 {past ? "지울까요" : "취소할까요"}?{" "}
                  {lesson.hasSessionDeduction ? "차감된 회차 1회는 되돌려집니다. " : ""}
                  {past ? "학부모 알림은 가지 않습니다." : "학부모에게 취소 알림이 갑니다."}
                </p>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmDelete(false)}
                    className="flex-1 rounded-xl border border-neutral-300 bg-white py-2 text-xs font-medium"
                  >
                    아니요
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void remove()}
                    className="flex-1 rounded-xl bg-red-600 py-2 text-xs font-medium text-white disabled:opacity-50"
                  >
                    {busy ? "처리 중…" : past ? "지우기" : "기록 취소"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                  className="flex-1 rounded-2xl border border-red-200 py-3 text-sm font-medium text-red-600 disabled:opacity-40"
                >
                  {past ? "지우기" : "기록 취소"}
                </button>
                <button
                  type="button"
                  disabled={busy || !changed || (timeBlock !== null)}
                  onClick={() => void save()}
                  className="flex-1 rounded-2xl bg-[#222] py-3 text-sm font-medium text-white disabled:opacity-40"
                >
                  {busy ? "저장 중…" : "저장"}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
