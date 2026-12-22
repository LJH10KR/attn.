"use client";

import { useEffect, useRef, useState } from "react";
import {
  KioskSignedOutError,
  kioskErrorMessage,
  sendKioskCheckIn,
  type KioskCheckInResult,
} from "@/lib/kiosk/kiosk-api";
import { kioskStudentSubtitle, type KioskStudent } from "@/lib/kiosk/kiosk-search";

/** 창에서 아무것도 안 누르면 닫히는 시간(D9) */
export const KIOSK_WINDOW_IDLE_MS = 10_000;
/** 결과 화면이 첫 화면으로 돌아가는 시간(D9) */
export const KIOSK_RESULT_MS = 5_000;

type WindowProps = {
  deviceId: string;
  student: KioskStudent;
  onClose: () => void;
  onResult: (result: KioskCheckInResult) => void;
  onSignedOut: () => void;
};

/**
 * 원생을 누르면 뜨는 창 — [등원][하원] 두 버튼(학생이 직접 고름, 자동 판단 없음).
 * 10초 동안 아무 입력이 없으면 닫힌다(다음 원생이 앞 원생 창을 누르지 않게). 버튼을 누르면 타이머를 멈춘다 —
 * 첫 호출이 몇 초 걸려도 창이 닫혀 결과를 잃고 다시 눌러 "이미 등원"이 뜨는 일이 없게(P3).
 */
export function KioskStudentWindow({ deviceId, student, onClose, onResult, onSignedOut }: WindowProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // 터치가 있을 때마다 `tick`을 올려 타이머를 다시 시작한다. 요청 중에는 타이머를 걸지 않는다.
  useEffect(() => {
    if (busy) return;
    const t = window.setTimeout(() => closeRef.current(), KIOSK_WINDOW_IDLE_MS);
    return () => window.clearTimeout(t);
  }, [busy, tick]);

  const press = async (action: "arrive" | "depart") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onResult(await sendKioskCheckIn(deviceId, student.id, action));
    } catch (err) {
      if (err instanceof KioskSignedOutError) {
        onSignedOut();
        return;
      }
      setError(kioskErrorMessage(err, "처리하지 못했습니다. 다시 눌러 주세요."));
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/45 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`${student.name} 등원·하원`}
      onPointerDownCapture={() => setTick((n) => n + 1)}
    >
      <div className="w-full max-w-md rounded-3xl bg-white p-6 text-center shadow-2xl">
        <p className="text-2xl font-bold text-foreground">{student.name}</p>
        <p className="mt-1 min-h-5 text-sm text-neutral-500">{kioskStudentSubtitle(student)}</p>
        <div className="mt-6 grid grid-cols-2 gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void press("arrive")}
            className="h-28 rounded-3xl bg-[#222] text-2xl font-bold text-white transition active:scale-[0.98] disabled:opacity-50 md:h-36 md:text-3xl"
          >
            등원
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void press("depart")}
            className="h-28 rounded-3xl border-2 border-[#222] bg-white text-2xl font-bold text-[#222] transition active:scale-[0.98] disabled:opacity-50 md:h-36 md:text-3xl"
          >
            하원
          </button>
        </div>
        {busy ? <p className="mt-4 text-sm text-neutral-500">처리 중…</p> : null}
        {error ? <p className="mt-4 text-sm text-red-600 break-keep" role="alert">{error}</p> : null}
        <button type="button" disabled={busy} onClick={onClose} className="mt-5 text-sm text-neutral-500 underline">
          닫기
        </button>
      </div>
    </div>
  );
}

function timeLabel(ms: number): string {
  return new Date(ms).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Seoul" });
}

/** 결과 화면 — 이름·등원/하원·시각을 크게, 5초 뒤 첫 화면. 안내(이미 처리·기록 없음)는 주황 계열 */
export function KioskResultScreen({ result, onDone }: { result: KioskCheckInResult; onDone: () => void }) {
  const [remaining, setRemaining] = useState(Math.round(KIOSK_RESULT_MS / 1000));
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    const interval = window.setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          window.clearInterval(interval);
          queueMicrotask(() => doneRef.current());
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, []);

  const ok = result.outcome === "arrived" || result.outcome === "departed";
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      role="alertdialog"
      aria-modal="true"
      aria-live="assertive"
      data-kiosk-outcome={result.outcome}
    >
      <div className="w-full max-w-lg rounded-[2rem] bg-white p-8 text-center shadow-2xl md:p-12">
        <div
          className={`mx-auto mb-5 flex h-20 w-20 items-center justify-center rounded-full ${ok ? "bg-emerald-100" : "bg-amber-100"}`}
          aria-hidden
        >
          {ok ? (
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none">
              <path d="M5 13l4 4L19 7" stroke="#16a34a" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          ) : (
            <span className="text-4xl font-bold text-amber-600">!</span>
          )}
        </div>
        {result.studentName ? <p className="text-3xl font-bold text-foreground md:text-4xl">{result.studentName}</p> : null}
        <p className={`mt-3 text-2xl font-bold break-keep md:text-3xl ${ok ? "text-emerald-700" : "text-amber-700"}`}>{result.message}</p>
        {ok ? <p className="mt-2 text-lg text-neutral-500">{timeLabel(result.at)}</p> : null}
        <button
          type="button"
          onClick={onDone}
          className="mt-8 h-14 w-full rounded-2xl bg-[#222] text-lg font-semibold text-white"
        >
          확인 ({remaining})
        </button>
      </div>
    </div>
  );
}
