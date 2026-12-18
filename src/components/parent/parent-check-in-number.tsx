/** 학부모 앱 자녀 카드 — 학원 키오스크에서 쓰는 출첵번호(학원이 켜 둔 경우만, 3-D). 학부모는 번호를 바꿀 수 없다(재발급은 학원). */
export function ParentCheckInNumber({ number }: { number: string }) {
  return (
    <p className="mt-2 flex items-center gap-1.5 text-[12px] text-neutral-600 dark:text-neutral-300" data-parent-check-in-number>
      <span>출첵번호</span>
      <span className="rounded-[8px] bg-neutral-900/[0.06] px-2 py-0.5 text-sm font-semibold tracking-widest text-foreground dark:bg-white/10">
        {number}
      </span>
    </p>
  );
}
