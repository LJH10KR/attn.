"use client";

import { onAuthStateChanged } from "firebase/auth";
import { useEffect } from "react";
import { getFirebaseAuth } from "@/lib/firebase/client-app";
import { isFirebaseConfigured } from "@/lib/firebase/config";
import { dropForeignPush } from "@/lib/firebase/web-push";

/**
 * 이 기기에 앞 계정의 푸시 구독이 남아 있으면 끊는다(3-F-1) — 어느 화면·역할이든.
 * 로그인한 계정이 있을 때만: `null`은 저장소를 못 연 때에도 나오므로 끊지 않는다.
 */
export function PushAccountGuard() {
  useEffect(() => {
    if (!isFirebaseConfigured()) return;
    return onAuthStateChanged(getFirebaseAuth(), (user) => {
      if (user) void dropForeignPush(user.uid);
    });
  }, []);
  return null;
}
