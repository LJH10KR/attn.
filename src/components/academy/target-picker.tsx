"use client";

import { useMemo } from "react";
import { StudentMultiSelect } from "@/components/academy/student-multi-select";
import { SlideSwitch } from "@/components/ui/slide-switch";
import {
  selectableStudents,
  setIncludeOnLeave,
  type TargetKind,
  type TargetStudent,
  type TargetValue,
} from "@/lib/academy/target-selection";

/**
 * 대상 고르기(전체 / 반별 / 개인별 · 휴원생 포함) — 공지(3-E)가 먼저 쓰고 4단계 청구서가 다시 쓴다.
 * 원생 목록은 부모가 준다(문서를 직접 읽지 않음). 특정 기능의 말·상태를 넣지 않는다.
 */
const KIND_LABELS: Record<TargetKind, string> = { all: "전체", class: "반별", student: "개인별" };

export function TargetPicker({
  students,
  classes,
  value,
  onChangeAction,
  allowedKinds,
  disabled = false,
}: {
  students: readonly (TargetStudent & { grade?: string | null })[];
  classes: readonly { id: string; name: string }[];
  value: TargetValue;
  onChangeAction: (next: TargetValue) => void;
  allowedKinds: readonly TargetKind[];
  disabled?: boolean;
}) {
  const sorted = useMemo(
    () => [...students].sort((a, b) => a.name.localeCompare(b.name, "ko")).map((s) => ({ ...s, gradeLabel: s.grade })),
    [students],
  );
  const selectable = useMemo(() => selectableStudents(sorted, value.includeOnLeave), [sorted, value.includeOnLeave]);
  const hasHiddenOnLeave = !value.includeOnLeave && students.some((s) => s.status === "on_leave");

  const toggleClass = (id: string) =>
    onChangeAction({
      ...value,
      classIds: value.classIds.includes(id) ? value.classIds.filter((c) => c !== id) : [...value.classIds, id],
    });

  return (
    <div className="space-y-3">
      <div className="flex gap-1 rounded-2xl bg-black/[0.04] p-1" role="radiogroup" aria-label="대상 종류">
        {allowedKinds.map((kind) => (
          <button
            key={kind}
            type="button"
            role="radio"
            aria-checked={value.kind === kind}
            disabled={disabled}
            onClick={() => onChangeAction({ ...value, kind })}
            className={`flex-1 rounded-xl py-2 text-xs font-medium transition ${
              value.kind === kind ? "bg-white text-foreground shadow-sm" : "text-neutral-500"
            }`}
            data-target-kind={kind}
          >
            {KIND_LABELS[kind]}
          </button>
        ))}
      </div>

      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-neutral-700">휴원생 포함</span>
        <SlideSwitch
          checked={value.includeOnLeave}
          onCheckedChangeAction={(next) => onChangeAction(setIncludeOnLeave(students, value, next))}
          disabled={disabled}
          ariaLabel="휴원생 포함"
        />
      </div>

      {value.kind === "class" ? (
        classes.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-neutral-300 py-6 text-center text-xs text-neutral-500">
            고를 수 있는 반이 없어요.
          </p>
        ) : (
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="반 고르기">
            {classes.map((c) => {
              const active = value.classIds.includes(c.id);
              return (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={active}
                  disabled={disabled}
                  onClick={() => toggleClass(c.id)}
                  className={`max-w-full truncate rounded-full border px-3 py-1.5 text-xs font-medium ${
                    active ? "border-[#222] bg-[#222] text-white" : "border-neutral-300/70 bg-white/60 text-neutral-700"
                  }`}
                  data-target-class={c.id}
                >
                  {c.name} {selectable.filter((s) => s.classIds.includes(c.id)).length}
                </button>
              );
            })}
          </div>
        )
      ) : null}

      {value.kind === "student" ? (
        <>
          {hasHiddenOnLeave ? (
            <p className="break-keep text-[11px] text-neutral-500">
              휴원생은 &lsquo;휴원생 포함&rsquo;을 켜면 보여요.
            </p>
          ) : null}
          <StudentMultiSelect
            students={selectable}
            selectedIds={value.studentIds}
            onChangeAction={(studentIds) => onChangeAction({ ...value, studentIds })}
            statusChips={false}
            gradeFilter={false}
            classes={classes}
            searchPlaceholder="이름으로 검색"
            disabled={disabled}
          />
        </>
      ) : null}
    </div>
  );
}
