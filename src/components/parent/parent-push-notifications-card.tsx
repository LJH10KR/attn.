"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { getFirebaseAuth } from "@/lib/firebase/client-app";
import {
  isFirebaseEmulatorEnabled,
  isWebPushConfigured,
} from "@/lib/firebase/config";
import {
  PARENT_PUSH_CHANGE_EVENT,
  parentPushDeviceState,
  registerParentPush,
  stopParentPush,
  type ParentPushDeviceState,
} from "@/lib/firebase/web-push";
import { ProcessStatusModal } from "@/components/ui/process-status-modal";

const shellClass = "glass-card overflow-hidden";

export function ParentPushNotificationsCard({
  defaultCollapsed,
}: {
  defaultCollapsed?: boolean;
} = {}) {
  const headingId = useId();
  const panelId = useId();
  const [open, setOpen] = useState(!defaultCollapsed);
  const [uid, setUid] = useState<string | null>(null);
  const [device, setDevice] = useState<ParentPushDeviceState | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<"on" | "off" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const auth = getFirebaseAuth();
    return auth.onAuthStateChanged((u) => setUid(u?.uid ?? null));
  }, []);

  /* 이 기기의 상태 — 기록이 바뀌거나(같은 창·다른 창) 화면으로 돌아오면(권한 변경) 다시 읽음 */
  useEffect(() => {
    if (!uid) {
      setDevice(null);
      return;
    }
    const read = () => setDevice(parentPushDeviceState(uid));
    read();
    window.addEventListener(PARENT_PUSH_CHANGE_EVENT, read);
    window.addEventListener("storage", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      window.removeEventListener(PARENT_PUSH_CHANGE_EVENT, read);
      window.removeEventListener("storage", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [uid]);

  const onToggle = useCallback(
    async (wantOn: boolean) => {
      setError(null);
      if (!uid) return;
      if (isFirebaseEmulatorEnabled()) {
        setError("에뮬레이터에서는 웹 푸시를 사용할 수 없습니다.");
        return;
      }
      if (!isWebPushConfigured()) {
        setError("푸시 설정이 완료되지 않았습니다. VAPID 키가 필요합니다.");
        return;
      }
      setBusy(true);
      setBusyAction(wantOn ? "on" : "off");
      try {
        if (!wantOn) {
          await stopParentPush({ logout: false });
          return;
        }
        /* iOS는 사용자 동작 안에서만 권한을 물을 수 있어, 어떤 await보다 먼저 */
        if ((await Notification.requestPermission()) !== "granted") {
          setError(
            Notification.permission === "denied"
              ? "브라우저에서 알림이 차단되어 있습니다. 설정에서 허용해 주세요."
              : "알림 권한이 필요합니다. 허용 후 다시 시도해 주세요.",
          );
          return;
        }
        await registerParentPush(uid);
      } catch {
        setError("알림을 켜지 못했습니다. 잠시 후 다시 시도해 주세요.");
      } finally {
        setDevice(parentPushDeviceState(uid));
        setBusy(false);
        setBusyAction(null);
      }
    },
    [uid],
  );

  const enabled = device === "on";
  const canAttempt =
    uid && device !== "unsupported" && !isFirebaseEmulatorEnabled() && isWebPushConfigured();
  const prep = device === null;

  const statusLine = prep
    ? "상태를 불러오는 중…"
    : device === "unsupported"
      ? "이 브라우저는 알림을 지원하지 않음"
      : device === "blocked"
        ? "브라우저에서 알림이 차단됨"
        : enabled
          ? "이 기기에서 알림 받기 켜짐"
          : "이 기기에서 알림 받기 꺼짐";

  return (
    <>
    <section className={shellClass} aria-label="출석·결석 웹 푸시 알림">
      <button
        type="button"
        id={headingId}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-start justify-between gap-3 p-4 text-left transition hover:bg-black/[0.03] dark:hover:bg-white/[0.05]"
      >
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">
            출석·결석 알림 (웹 푸시)
          </h2>
          {!open ? (
            <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
              {statusLine}
            </p>
          ) : null}
        </div>
        <svg
          className={`mt-0.5 h-5 w-5 shrink-0 text-neutral-500 transition-transform dark:text-neutral-400 ${open ? "rotate-180" : ""}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open ? (
        <div
          id={panelId}
          role="region"
          aria-labelledby={headingId}
          className="border-t border-neutral-200/80 px-4 pb-4 pt-3 dark:border-white/10"
        >
          <p className="text-[11px] leading-relaxed text-neutral-600 dark:text-neutral-400">
            켜 두면 선생님이 보낸 출석·결석 알림을 브라우저 알림으로 받을 수 있습니다. 끄면 이
            브라우저에서는 푸시를 받지 않으며, 자녀 목록 등 다른 기능은 그대로 이용할 수 있습니다.
          </p>
          {error ? (
            <p className="mt-2 rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-800 dark:text-red-200">
              {error}
            </p>
          ) : null}
          <div className="mt-4 flex items-center justify-between gap-3">
            <span className="text-sm text-neutral-800 dark:text-neutral-200">{statusLine}</span>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              disabled={busy || prep || !canAttempt}
              onClick={() => void onToggle(!enabled)}
              className={`relative h-9 w-[3.25rem] shrink-0 rounded-full transition-colors disabled:opacity-50 ${
                enabled ? "bg-emerald-600" : "bg-neutral-300 dark:bg-neutral-600"
              }`}
            >
              <span
                className={`absolute top-1 left-1 h-7 w-7 rounded-full bg-white shadow transition-transform ${
                  enabled ? "translate-x-4" : "translate-x-0"
                }`}
              />
            </button>
          </div>
          {!isWebPushConfigured() ? (
            <p className="mt-3 text-[10px] text-amber-800 dark:text-amber-200">
              관리자: Firebase 콘솔에서 웹 푸시 인증서(VAPID)를 생성한 뒤{" "}
              <code className="font-mono text-[10px]">
                NEXT_PUBLIC_FIREBASE_VAPID_KEY
              </code>
              를 설정해 주세요.
            </p>
          ) : null}
        </div>
      ) : null}
    </section>

    <ProcessStatusModal
      open={busy}
      title={busyAction === "on" ? "알림 켜는 중…" : "알림 끄는 중…"}
      description="잠시만 기다려 주세요."
      animated
    />
    </>
  );
}
