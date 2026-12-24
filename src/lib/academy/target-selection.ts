/**
 * 대상 고르기(전체/반별/개인별)의 계산 — 화면의 미리 보기용(실제 대상은 서버가 다시 정함).
 * 공지(3-E)가 먼저 쓰고 4단계 청구서가 다시 쓴다. 특정 기능의 말·상태를 넣지 않는다.
 */
import type { StudentStatus } from "@/lib/academy/student-profile";

export type TargetKind = "all" | "class" | "student";

export type TargetValue = {
  kind: TargetKind;
  classIds: string[];
  studentIds: string[];
  includeOnLeave: boolean;
};

export type TargetStudent = {
  id: string;
  name: string;
  status: StudentStatus;
  classIds: readonly string[];
  /** 연결된 보호자 계정의 참조 번호 — 같은 번호 = 같은 계정, 빈 배열 = 앱 미연결 */
  parentRefs: readonly number[];
};

export const EMPTY_TARGET: TargetValue = { kind: "all", classIds: [], studentIds: [], includeOnLeave: false };

/**
 * 처음 대상 — 미리 고를 반이 있으면 "반별"로 시작하고, 목록에 그 반이 있을 때만 고른다.
 * 목록에 없어도 "전체"로 넓히지 않는다. `classes`가 null = 아직 못 받음.
 */
export function initialTarget(
  allowAll: boolean,
  presetClassId: string | undefined,
  classes: readonly { id: string }[] | null,
): TargetValue {
  if (!presetClassId) return { ...EMPTY_TARGET, kind: allowAll ? "all" : "class" };
  const found = classes?.some((c) => c.id === presetClassId) ?? false;
  return { ...EMPTY_TARGET, kind: "class", classIds: found ? [presetClassId] : [] };
}

/** 목록을 받았는데 미리 고를 반이 거기 없음 — 받는 중·불러오기 실패(`null`)는 아님 */
export function isPresetClassMissing(
  presetClassId: string | undefined,
  classes: readonly { id: string }[] | null,
): boolean {
  return Boolean(presetClassId) && classes !== null && !classes.some((c) => c.id === presetClassId);
}

/** 지금 조건에서 고를 수 있는 원생 — 재원(+"휴원생 포함") */
export function selectableStudents<S extends TargetStudent>(students: readonly S[], includeOnLeave: boolean): S[] {
  return students.filter((s) => s.status === "enrolled" || (includeOnLeave && s.status === "on_leave"));
}

/** 지금 선택에 드는 원생 */
export function resolveTargetStudents<S extends TargetStudent>(students: readonly S[], value: TargetValue): S[] {
  const base = selectableStudents(students, value.includeOnLeave);
  if (value.kind === "all") return base;
  if (value.kind === "class") {
    const classes = new Set(value.classIds);
    return base.filter((s) => s.classIds.some((c) => classes.has(c)));
  }
  const picked = new Set(value.studentIds);
  return base.filter((s) => picked.has(s.id));
}

export type TargetPreview<S extends TargetStudent> = {
  students: S[];
  /** 연결된 보호자 계정 수(형제는 한 번) */
  parentCount: number;
  /** 연결된 보호자 계정이 없는 원생 */
  unconnected: S[];
};

export function previewTarget<S extends TargetStudent>(students: readonly S[], value: TargetValue): TargetPreview<S> {
  const chosen = resolveTargetStudents(students, value);
  return {
    students: chosen,
    parentCount: new Set(chosen.flatMap((s) => s.parentRefs)).size,
    unconnected: chosen.filter((s) => s.parentRefs.length === 0),
  };
}

/** "휴원생 포함"을 바꿈 — 끄면 골라 둔 휴원생도 선택에서 뺀다 */
export function setIncludeOnLeave(
  students: readonly TargetStudent[],
  value: TargetValue,
  includeOnLeave: boolean,
): TargetValue {
  if (includeOnLeave) return { ...value, includeOnLeave };
  const onLeave = new Set(students.filter((s) => s.status === "on_leave").map((s) => s.id));
  return { ...value, includeOnLeave, studentIds: value.studentIds.filter((id) => !onLeave.has(id)) };
}
