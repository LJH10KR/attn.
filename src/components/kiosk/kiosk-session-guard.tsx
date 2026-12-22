"use client";

import { onIdTokenChanged } from "firebase/auth";
import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";
import { getFirebaseAuth } from "@/lib/firebase/client-app";
import { isFirebaseConfigured } from "@/lib/firebase/config";
import { KIOSK_PATH, kioskAcademyIdFromClaims } from "@/lib/kiosk/kiosk-claims";

/**
 * 키오스크 전용 로그인(3-D)으로 들어온 기기를 `/kiosk` 밖으로 못 나가게 한다 — 루트 레이아웃 한 곳.
 * 페이지마다 로그인 판단이 따로라(`/`·`/login*`·`/owner`·`/teacher`·`/parent`·`/join`·`/signup`…) 각각 고칠 수 없고,
 * middleware는 Firebase 세션을 못 본다. 로그인·가입·약관을 포함한 모든 주소에서 `/kiosk`로 돌려보낸다(나가기 = 끄기).
 * 로그인 상태가 아닌 기기·일반 계정에서는 아무 일도 하지 않는다(토큰 읽기만).
 */
export function KioskSessionGuard() {
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (!isFirebaseConfigured()) return;
    if (pathname === KIOSK_PATH || pathname.startsWith(`${KIOSK_PATH}/`)) return;
    let cancelled = false;
    const unsub = onIdTokenChanged(getFirebaseAuth(), (user) => {
      if (!user) return;
      void user
        .getIdTokenResult()
        .then(({ claims }) => {
          if (!cancelled && kioskAcademyIdFromClaims(claims)) router.replace(KIOSK_PATH);
        })
        .catch(() => undefined);
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [pathname, router]);

  return null;
}
