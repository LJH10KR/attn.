"use client";

import { onAuthStateChanged } from "firebase/auth";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { HomeTabIcon, NoticeTabIcon } from "@/components/dashboard/attn-tab-logo";
import type { DashboardBottomNavTab } from "@/components/dashboard/dashboard-bottom-nav";
import { getFirebaseAuth } from "@/lib/firebase/client-app";
import { listParentNotices } from "@/lib/notice/notice-api";

/**
 * 안 읽은 공지 수(3-E) — `/parent` 레이아웃 한 곳에 두고 탭·홈이 나눠 쓴다.
 * 로그인할 때, 화면으로 돌아올 때, 공지 푸시를 받았을 때 다시 부른다(탭을 옮길 때마다 부르지 않음).
 */
type UnreadValue = {
  count: number;
  /** 공지 화면이 목록 응답의 수를 넣음 */
  setCount: (count: number) => void;
  refresh: () => Promise<void>;
};

const UnreadContext = createContext<UnreadValue | null>(null);

export function useParentNoticeUnread(): UnreadValue {
  const value = useContext(UnreadContext);
  if (!value) throw new Error("useParentNoticeUnread는 학부모 레이아웃 안에서만 쓸 수 있습니다.");
  return value;
}

export function ParentNoticeUnreadProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const active =
    pathname.startsWith("/parent") && !pathname.startsWith("/parent/session") && !pathname.startsWith("/parent/setup");
  const [uid, setUid] = useState<string | null>(null);
  const [count, setCount] = useState(0);
  const seqRef = useRef(0);
  const loadedForRef = useRef<string | null>(null);

  useEffect(
    () =>
      onAuthStateChanged(getFirebaseAuth(), (user) => {
        const next = user?.uid ?? null;
        if (next !== loadedForRef.current) {
          loadedForRef.current = null;
          seqRef.current += 1;
          setCount(0);
        }
        setUid(next);
      }),
    [],
  );

  const set = useCallback((next: number) => {
    seqRef.current += 1;
    setCount(next);
  }, []);

  const refresh = useCallback(async () => {
    if (!getFirebaseAuth().currentUser) return;
    const seq = ++seqRef.current;
    try {
      const res = await listParentNotices({ summaryOnly: true });
      if (seq === seqRef.current) setCount(res.unreadCount);
    } catch {
      /* 학부모가 아니거나 연결 문제 — 숫자 없이 */
    }
  }, []);

  // 공지 화면은 목록을 직접 불러 수를 넣으므로 첫 조회를 건너뛴다
  useEffect(() => {
    if (!active || !uid || loadedForRef.current === uid) return;
    loadedForRef.current = uid;
    if (!pathname.startsWith("/parent/notices")) void refresh();
  }, [active, uid, pathname, refresh]);

  useEffect(() => {
    if (!active || !uid) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [active, uid, refresh]);

  const value = useMemo(() => ({ count, setCount: set, refresh }), [count, set, refresh]);
  return <UnreadContext.Provider value={value}>{children}</UnreadContext.Provider>;
}

/** 학부모 화면 공용 하단 탭(홈·공지) */
export function useParentBottomTabs(current: "home" | "notices"): DashboardBottomNavTab[] {
  const router = useRouter();
  const { count } = useParentNoticeUnread();
  return [
    {
      id: "home",
      label: "홈",
      iconAction: (active: boolean) => <HomeTabIcon active={active} />,
      active: current === "home",
      // 홈·설정에서는 지금처럼 "/"(로그인한 역할의 첫 화면)
      onSelectAction: () => router.push(current === "home" ? "/" : "/parent"),
    },
    {
      id: "notices",
      label: "공지",
      iconAction: (active: boolean) => <NoticeTabIcon active={active} />,
      active: current === "notices",
      onSelectAction: () => router.push("/parent/notices"),
      badgeCount: count,
    },
  ];
}
