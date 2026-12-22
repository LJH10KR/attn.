"use client";

import { FirebaseError } from "firebase/app";
import { httpsCallable } from "firebase/functions";
import { useCallback, useEffect, useState } from "react";
import { AbsenceRecordModal } from "@/components/academy/absence-record-modal";
import { AttendanceReasonSheet } from "@/components/academy/attendance/attendance-reason-sheet";
import { LessonEditDialog } from "@/components/academy/attendance/lesson-edit-dialog";
import { formatRecordDate, seoulDateString } from "@/lib/academy/attendance-records";
import {
  loadClassCancellations,
  loadStudentAttendance,
  loadStudentClassAttendance,
  loadStudentLessons,
  type StudentAttendanceRow,
  type StudentCancellationRow,
  type StudentClassAttendanceRow,
  type StudentLessonRow,
} from "@/lib/academy/student-detail/attendance-source";
import { classRecordLabel } from "@/lib/academy/attendance-labels";
import { formatSeoulHHmm, lessonTimeLabel } from "@/lib/academy/attendance-rules";
import { ABSENCE_REASON_LABELS } from "@/lib/firebase/attn-schema";
import { getFirebaseFunctions } from "@/lib/firebase/client-app";

function roleLabel(role: string): string {
  if (role === "teacher") return "선생님";
  if (role === "owner") return "원장";
  if (role === "academy") return "학원";
  if (role === "student_kiosk") return "키오스크";
  return "";
}

function currentYearMonth(): { year: number; month: number } {
  const [y, m] = seoulDateString().split("-").map(Number);
  return { year: y!, month: m! };
}

function monthKey(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, "0")}`;
}

const smallBtn =
  "rounded-[8px] border border-neutral-300/70 bg-white/70 px-2.5 py-1 text-[11px] font-medium text-neutral-700 hover:bg-white/90 disabled:opacity-40";

/**
 * 출결 탭(2-I) — 월별로 날짜마다 위에 등원/미등원(사유·등원 시각), 아래에 반별 출석/결석.
 * 읽기 `lessons.attendance`·`billing.invoices`, 결석(미등원) 기록·사유 정정·삭제는 `lessons.attendance`(`canRecord`).
 */
export function StudentAttendanceTab({
  academyId,
  studentId,
  studentName,
  classIds = [],
  canRecord,
  onNoticeAction,
}: {
  academyId: string;
  studentId: string;
  studentName: string;
  /** 3-B 휴강 표시용 — 지금 반(기록에 나온 반도 함께 봄) */
  classIds?: readonly string[];
  canRecord: boolean;
  onNoticeAction: (message: string) => void;
}) {
  const [{ year, month }, setYm] = useState(currentYearMonth);
  const [rows, setRows] = useState<StudentAttendanceRow[]>([]);
  const [classRows, setClassRows] = useState<StudentClassAttendanceRow[]>([]);
  const [cancelRows, setCancelRows] = useState<StudentCancellationRow[]>([]);
  const [lessonRows, setLessonRows] = useState<StudentLessonRow[]>([]);
  const [lessonError, setLessonError] = useState<string | null>(null);
  const [lessonEdit, setLessonEdit] = useState<StudentLessonRow | null>(null);
  const classIdsKey = classIds.join("|");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmDate, setConfirmDate] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [editTarget, setEditTarget] = useState<StudentAttendanceRow | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const fetchRows = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const key = monthKey(year, month);
      const range = { from: `${key}-01`, to: `${key}-31` };
      const [arrivals, classes] = await Promise.all([
        loadStudentAttendance(academyId, studentId, range),
        loadStudentClassAttendance(academyId, studentId, range),
      ]);
      setRows(arrivals);
      setClassRows(classes);
      // 3-C 개별 수업 — 실패해도 출결 기록은 보여 준다(색인 준비 전 등)
      setLessonError(null);
      setLessonRows(
        await loadStudentLessons(academyId, studentId, range).catch(() => {
          setLessonError("개별 수업 기록을 불러오지 못했습니다.");
          return [] as StudentLessonRow[];
        }),
      );
      // 3-B 휴강(★16 읽기만) — 지금 반 ∪ 그 달 기록에 나온 반. 실패해도 출결 기록은 보여 준다
      const ids = new Set([...(classIdsKey ? classIdsKey.split("|") : []), ...classes.map((c) => c.classId)]);
      setCancelRows(await loadClassCancellations(academyId, ids, range).catch(() => []));
    } catch (e) {
      setRows([]);
      setClassRows([]);
      setCancelRows([]);
      setLessonRows([]);
      setError(e instanceof Error ? e.message : "출결 기록을 불러오지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }, [academyId, studentId, year, month, classIdsKey]);

  useEffect(() => {
    void fetchRows();
  }, [fetchRows]);

  const now = currentYearMonth();
  const isMaxMonth = year * 12 + month >= now.year * 12 + now.month + 1;

  const goMonth = (delta: -1 | 1) => {
    let y = year;
    let m = month + delta;
    if (m < 1) {
      y -= 1;
      m = 12;
    } else if (m > 12) {
      y += 1;
      m = 1;
    }
    // 미리 입력한 결석(휴원 등)을 볼 수 있도록 다음 달까지 이동 허용
    if (y * 12 + m > now.year * 12 + now.month + 1) return;
    setConfirmDate(null);
    setYm({ year: y, month: m });
  };

  const deleteRecord = async (date: string) => {
    setDeleteBusy(true);
    try {
      await httpsCallable(getFirebaseFunctions(), "deleteStudentAttendanceRecord")({ academyId, studentId, date });
      setRows((prev) => prev.filter((r) => r.date !== date));
      setConfirmDate(null);
      onNoticeAction(`${studentName} ${formatRecordDate(date)} 등원 기록을 삭제했습니다.`);
    } catch (e) {
      setError(e instanceof FirebaseError && e.message ? e.message : "삭제에 실패했습니다.");
    } finally {
      setDeleteBusy(false);
    }
  };

  const absences = rows.filter((r) => r.status === "absent");
  // 날짜 목록 = 등원 기록 ∪ 반 출결 ∪ 휴강(최근 날짜부터)
  const dates = [
    ...new Set([
      ...rows.map((r) => r.date),
      ...classRows.map((c) => c.date),
      ...cancelRows.map((c) => c.date),
      ...lessonRows.map((l) => l.date),
    ]),
  ].sort((a, b) => b.localeCompare(a));
  const rowByDate = new Map(rows.map((r) => [r.date, r]));
  const deductibleCount = absences.filter((r) => r.reason === "illness" || r.reason === "academy").length;
  const billedCount = absences.filter((r) => r.billedInvoicePeriod).length;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => goMonth(-1)} disabled={busy} className={smallBtn} aria-label="이전 달">
            ‹
          </button>
          <span className="min-w-[84px] text-center text-sm font-semibold text-foreground">
            {year}년 {month}월
          </span>
          <button
            type="button"
            onClick={() => goMonth(1)}
            disabled={busy || isMaxMonth}
            className={smallBtn}
            aria-label="다음 달"
          >
            ›
          </button>
        </div>
        {canRecord ? (
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="rounded-[8px] border border-amber-400/70 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-950"
          >
            결석 기록
          </button>
        ) : null}
      </div>
      <p className="text-[11px] text-neutral-500">
        {busy
          ? "불러오는 중…"
          : `미등원 ${absences.length}일 (차감 대상 ${deductibleCount}일, 청구 반영 ${billedCount}일)`}
      </p>

      {error ? <p className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p> : null}
      {lessonError ? <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">{lessonError}</p> : null}

      {busy ? null : dates.length === 0 ? (
        <p className="py-10 text-center text-sm text-neutral-400">이 달의 출결 기록이 없습니다.</p>
      ) : (
        <ul className="space-y-1.5">
          {dates.map((date) => {
            const r = rowByDate.get(date);
            const classesOfDay = classRows.filter((c) => c.date === date);
            const lessonsOfDay = lessonRows.filter((l) => l.date === date);
            const cancelsOfDay = cancelRows.filter((c) => c.date === date);
            const deductible = r?.reason === "illness" || r?.reason === "academy";
            const confirming = confirmDate === date;
            return (
              <li
                key={date}
                className={`rounded-xl px-3 py-2.5 ${
                  deductible ? "bg-amber-50/80 ring-1 ring-amber-200/70" : "bg-white/50"
                }`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-foreground">{formatRecordDate(date)}</span>
                      {r ? (
                        <>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                              r.status === "present"
                                ? "bg-emerald-500/15 text-emerald-900"
                                : "bg-neutral-500/15 text-neutral-800"
                            }`}
                          >
                            {r.status === "present" ? "등원" : "미등원"}
                          </span>
                          {r.status === "present" && r.arrivedAtMs ? (
                            <span className="text-[10px] text-neutral-500">
                              {formatSeoulHHmm(new Date(r.arrivedAtMs))}
                            </span>
                          ) : null}
                          {r.status === "present" && r.departed ? (
                            <span className="text-[10px] text-sky-800">
                              하원{r.leftAtMs ? ` ${formatSeoulHHmm(new Date(r.leftAtMs))}` : ""}
                            </span>
                          ) : null}
                          {r.reason ? (
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                deductible ? "bg-amber-500/25 text-amber-950" : "bg-neutral-500/10 text-neutral-600"
                              }`}
                            >
                              {ABSENCE_REASON_LABELS[r.reason]}
                            </span>
                          ) : null}
                          {r.billedInvoicePeriod ? (
                            <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-900">
                              {Number(r.billedInvoicePeriod.slice(5))}월 청구 반영
                            </span>
                          ) : null}
                          <span className="text-[10px] text-neutral-500">{roleLabel(r.recordedByRole)}{r.recordedByRole === "student_kiosk" && r.kioskDeviceName ? ` · ${r.kioskDeviceName}` : ""}</span>
                          {r.corrected ? <span className="text-[10px] text-sky-800">정정됨</span> : null}
                        </>
                      ) : (
                        <span className="text-[10px] text-neutral-500">등원 기록 없음</span>
                      )}
                    </div>
                    {r?.note ? <p className="mt-0.5 truncate text-[11px] text-neutral-600">{r.note}</p> : null}
                  </div>
                  {canRecord && r ? (
                    <div className="flex shrink-0 gap-1.5">
                      {r.billedInvoicePeriod ? (
                        <>
                          {/* 3-A ★4: 차감 잠금 날도 메모는 저장 가능(사유는 시트에서 잠김) */}
                          {r.status === "absent" ? (
                            <button type="button" className={smallBtn} onClick={() => setEditTarget(r)}>
                              메모
                            </button>
                          ) : null}
                          <span className="self-center text-[10px] text-neutral-500">수정 잠금</span>
                        </>
                      ) : confirming ? (
                        <>
                          <button
                            type="button"
                            disabled={deleteBusy}
                            className={smallBtn}
                            onClick={() => setConfirmDate(null)}
                          >
                            아니요
                          </button>
                          <button
                            type="button"
                            disabled={deleteBusy}
                            className="rounded-[8px] bg-red-500 px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                            onClick={() => void deleteRecord(date)}
                          >
                            {deleteBusy ? "삭제 중…" : "삭제"}
                          </button>
                        </>
                      ) : (
                        <>
                          {r.status === "absent" ? (
                            <button
                              type="button"
                              disabled={deleteBusy}
                              className={smallBtn}
                              onClick={() => setEditTarget(r)}
                            >
                              사유
                            </button>
                          ) : null}
                          {/* 반 출결·개별 수업이 있는 날의 등원 기록은 지울 수 없다(서버도 거부, 2-I ★7) —
                              3-C ★23: 미등원에 딸린 결석만 있으면 함께 지워지므로 막지 않는다 */}
                          {lessonsOfDay.length === 0 && classesOfDay.every((c) => c.withArrival && r.status === "absent") ? (
                            <button
                              type="button"
                              disabled={deleteBusy}
                              className="rounded-[8px] border border-red-200/80 bg-white/70 px-2.5 py-1 text-[11px] font-medium text-red-600 disabled:opacity-40"
                              onClick={() => setConfirmDate(date)}
                            >
                              삭제
                            </button>
                          ) : null}
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
                {cancelsOfDay.length > 0 ? (
                  <p className="mt-1 text-[10px] text-rose-800">
                    휴강 · {cancelsOfDay.map((c) => c.className).join(", ")}
                  </p>
                ) : null}
                {lessonsOfDay.length > 0 ? (
                  <ul className="mt-1.5 space-y-1 border-t border-neutral-200/60 pt-1.5" aria-label="개별 수업">
                    {lessonsOfDay.map((l) => (
                      <li key={l.id} className="flex items-center gap-1.5 text-[11px]">
                        <span className="shrink-0 rounded-full bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800">
                          개별 수업
                        </span>
                        <span className="min-w-0 truncate text-neutral-700">
                          {lessonTimeLabel(l.startTime, l.durationMinutes)} · {l.durationMinutes}분
                        </span>
                        <span
                          className={`ml-auto shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            l.status === "late" ? "bg-violet-500/15 text-violet-900" : "bg-emerald-500/15 text-emerald-900"
                          }`}
                        >
                          {l.status === "late" ? `지각${l.lateMinutes ? ` ${l.lateMinutes}분` : ""}` : "출석"}
                        </span>
                        {l.billing === "extra" ? (
                          <span className="shrink-0 text-[10px] font-medium text-sky-700">추가 수업</span>
                        ) : l.hasSessionDeduction ? (
                          <span className="shrink-0 text-[10px] font-medium text-violet-700">회차 −1</span>
                        ) : null}
                        {l.corrected ? <span className="shrink-0 text-[10px] text-sky-800">정정됨</span> : null}
                        {canRecord ? (
                          <button
                            type="button"
                            className="shrink-0 rounded-[8px] border border-neutral-300/70 bg-white/70 px-1.5 py-0.5 text-[10px] text-neutral-700"
                            onClick={() => setLessonEdit(l)}
                            aria-label="개별 수업 고치기"
                          >
                            고치기
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {classesOfDay.length > 0 ? (
                  <ul className="mt-1.5 space-y-1 border-t border-neutral-200/60 pt-1.5">
                    {classesOfDay.map((c) => (
                      <li key={c.classId} className="text-[11px]">
                        <div className="flex items-center gap-1.5">
                        <span className="min-w-0 truncate text-neutral-700">{c.className}</span>
                        {c.slots.length > 0 ? (
                          <span className="shrink-0 text-[10px] text-neutral-400">
                            {c.slots.map((x) => `${x.start}~${x.end}`).join(", ")}
                          </span>
                        ) : null}
                        <span
                          className={`ml-auto shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                            c.status === "present"
                              ? "bg-emerald-500/15 text-emerald-900"
                              : c.status === "late"
                                ? "bg-violet-500/15 text-violet-900"
                                : "bg-amber-500/20 text-amber-950"
                          }`}
                        >
                          {classRecordLabel(c)}
                        </span>
                        {c.hasSessionDeduction ? (
                          <span className="shrink-0 text-[10px] font-medium text-violet-700">회차 −1</span>
                        ) : null}
                        {c.corrected ? <span className="shrink-0 text-[10px] text-sky-800">정정됨</span> : null}
                        </div>
                        {c.comment ? <p className="truncate pl-1 text-[10px] text-neutral-500">💬 {c.comment}</p> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {editTarget ? (
        // 3-A ★8: 기간 결석 창으로 다시 쓰지 않고 기록을 유지한 채 사유·메모만(updateAttendanceDetails)
        <AttendanceReasonSheet
          academyId={academyId}
          studentId={studentId}
          studentName={studentName}
          date={editTarget.date}
          reason={editTarget.reason}
          note={editTarget.note}
          billed={Boolean(editTarget.billedInvoicePeriod)}
          onCloseAction={() => setEditTarget(null)}
          onSavedAction={(message) => {
            setEditTarget(null);
            onNoticeAction(message);
            void fetchRows();
          }}
        />
      ) : null}
      {lessonEdit ? (
        <LessonEditDialog
          academyId={academyId}
          studentName={studentName}
          lesson={lessonEdit}
          via="student_detail"
          onDoneAction={(message) => {
            onNoticeAction(message);
            void fetchRows();
          }}
          onCloseAction={() => setLessonEdit(null)}
        />
      ) : null}
      {addOpen ? (
        <AbsenceRecordModal
          academyId={academyId}
          studentId={studentId}
          studentName={studentName}
          onClose={() => setAddOpen(false)}
          onSaved={(message) => {
            setAddOpen(false);
            onNoticeAction(message);
            void fetchRows();
          }}
        />
      ) : null}
    </div>
  );
}
