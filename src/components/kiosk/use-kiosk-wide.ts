"use client";

import { useEffect, useState } from "react";

/** 가로 태블릿 2단 판단 — globals.css `kiosk-wide` 변형과 같은 조건(높이 500px 이상: 7~8인치 태블릿 가로 포함, 휴대폰 가로는 제외) */
export const KIOSK_WIDE_QUERY = "(orientation: landscape) and (min-width: 900px) and (min-height: 500px)";

export function useKioskWide(): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(KIOSK_WIDE_QUERY);
    const sync = () => setWide(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return wide;
}
