"use client";

import type { ReactNode } from "react";

/**
 * 키오스크 자판 틀 — 세로·휴대폰은 화면 아래에 붙이고(`fixed`, 부모가 위치를 잡음),
 * 가로 태블릿(2단)은 왼쪽 열 안에 그대로 놓는다(`inline`). 키 높이는 태블릿에서 더 크게.
 */
export function KioskKeypadShell({ children, inline = false }: { children: ReactNode; inline?: boolean }) {
  if (inline) {
    return <div className="rounded-3xl border border-white/50 bg-white/72 p-3 backdrop-blur-xl dark:border-white/10 dark:bg-neutral-950/70">{children}</div>;
  }
  return (
    <div
      className="border-t border-white/50 bg-white/72 px-3 pt-3 shadow-[0_-8px_32px_-8px_rgba(0,0,0,0.12)] backdrop-blur-xl dark:border-white/10 dark:bg-neutral-950/88 dark:shadow-[0_-8px_32px_-8px_rgba(0,0,0,0.45)]"
      style={{
        paddingBottom: "calc(36px + env(safe-area-inset-bottom, 0px))",
      }}
    >
      {children}
    </div>
  );
}

export function KioskKeypadButton({
  children,
  onClickAction,
  className = "",
  wide = false,
  ariaLabel,
}: {
  children: ReactNode;
  onClickAction: () => void;
  className?: string;
  wide?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={onClickAction}
      className={`flex h-11 items-center justify-center rounded-xl bg-neutral-100 text-base font-medium text-foreground transition active:scale-[0.98] hover:bg-neutral-200 md:h-14 md:text-xl [@media(max-height:640px)]:md:h-10 [@media(max-height:640px)]:md:text-base dark:bg-white/10 dark:hover:bg-white/15 ${wide ? "col-span-3" : ""} ${className}`}
    >
      {children}
    </button>
  );
}
