"use client";

import { onAuthStateChanged } from "firebase/auth";
import { useCallback, useEffect, useState } from "react";
import { useBootOverlay } from "@/components/boot/boot-overlay";
import { KioskHome } from "@/components/kiosk/kiosk-home";
import { KioskLogin } from "@/components/kiosk/kiosk-login";
import { getFirebaseAuth } from "@/lib/firebase/client-app";
import { isFirebaseConfigured } from "@/lib/firebase/config";
import { kioskAcademyIdOf } from "@/lib/kiosk/kiosk-claims";
import { signOutKiosk } from "@/lib/kiosk/kiosk-api";
import { forgetKioskDeviceId, readKioskDevice } from "@/lib/kiosk/kiosk-storage";

type Phase = { kind: "boot" } | { kind: "login" } | { kind: "home"; deviceId: string };

/**
 * `/kiosk` — 학원 화면 밖 전용 주소. 로그인 상태(키오스크 토큰 + 이 기기에 저장된 기기 ID)에 따라 로그인 화면·첫 화면.
 * 키오스크 토큰으로 로그인된 기기는 다른 모든 주소에서 여기로 돌아온다(`KioskSessionGuard`) — 나가기 = 끄기(비밀번호).
 */
export function KioskApp() {
  const { hide } = useBootOverlay();
  const [phase, setPhase] = useState<Phase>({ kind: "boot" });
  const [notice, setNotice] = useState<string | null>(null);
  const [otherAccount, setOtherAccount] = useState<string | null>(null);
  const [remembered, setRemembered] = useState<string | null>(null);

  useEffect(() => {
    hide();
  }, [hide]);

  useEffect(() => {
    if (!isFirebaseConfigured()) return;
    let cancelled = false;
    const unsub = onAuthStateChanged(getFirebaseAuth(), (user) => {
      void (async () => {
        const stored = readKioskDevice();
        setRemembered(stored?.academyId ?? null);
        if (!user) {
          if (cancelled) return;
          setOtherAccount(null);
          setPhase({ kind: "login" });
          return;
        }
        const kioskAcademyId = await kioskAcademyIdOf(user);
        if (cancelled) return;
        if (kioskAcademyId) {
          if (stored && stored.academyId === kioskAcademyId && stored.deviceId) {
            setOtherAccount(null);
            setPhase({ kind: "home", deviceId: stored.deviceId });
          } else {
            // 이 기기에 기기 ID가 없다(저장소를 지움 등) — 서버 쪽 자리와 맞지 않으므로 다시 로그인
            await signOutKiosk().catch(() => undefined);
          }
          return;
        }
        setOtherAccount(user.displayName || user.email || "다른");
        setPhase({ kind: "login" });
      })();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const handleSignedOut = useCallback(() => {
    forgetKioskDeviceId();
    setNotice("이 기기는 로그아웃되었습니다. 다시 로그인해 주세요.");
    void signOutKiosk().catch(() => undefined);
  }, []);

  const handleExited = useCallback(() => {
    forgetKioskDeviceId();
    setNotice("키오스크를 껐습니다.");
    void signOutKiosk().catch(() => undefined);
  }, []);

  if (!isFirebaseConfigured()) {
    return <p className="p-8 text-center text-sm text-neutral-600">Firebase 설정이 필요합니다.</p>;
  }
  if (phase.kind === "boot") {
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-background">
        <p className="text-sm text-neutral-500">불러오는 중…</p>
      </div>
    );
  }
  if (phase.kind === "login") {
    return <KioskLogin rememberedAcademyId={remembered} notice={notice} otherAccountLabel={otherAccount} />;
  }
  return <KioskHome deviceId={phase.deviceId} onSignedOut={handleSignedOut} onExited={handleExited} />;
}
