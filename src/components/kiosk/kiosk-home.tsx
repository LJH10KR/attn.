"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PinPadModal } from "@/components/academy/pin-pad-modal";
import { KioskHangulKeyboard } from "@/components/kiosk/kiosk-hangul-keyboard";
import { KioskNumericKeypad } from "@/components/kiosk/kiosk-numeric-keypad";
import { KioskResultScreen, KioskStudentWindow } from "@/components/kiosk/kiosk-student-window";
import { useKioskWide } from "@/components/kiosk/use-kiosk-wide";
import { appendHangulJamo, backspaceHangul } from "@/lib/hangul/kiosk-hangul-input";
import {
  exitKiosk,
  findKioskStudentByNumber,
  KioskSignedOutError,
  kioskErrorMessage,
  loadKioskRoster,
  type KioskCheckInResult,
  type KioskNumberResult,
  type KioskRoster,
} from "@/lib/kiosk/kiosk-api";
import { KIOSK_PHONE_DIGITS, searchKioskStudents, kioskStudentSubtitle, type KioskSearchMode, type KioskStudent } from "@/lib/kiosk/kiosk-search";

/** 목록을 새로 받는 간격 — 첫 화면에서 마지막 수신 뒤 15분(원생 추가·퇴원이 그날 안에 반영) */
const ROSTER_REFRESH_MS = 15 * 60 * 1000;
/** 검색 결과가 없을 때 목록을 다시 받는 최소 간격(1분에 한 번) */
const MISS_RELOAD_MS = 60 * 1000;

const MODE_LABELS: Record<KioskSearchMode, string> = { number: "번호", name: "이름", phone: "전화" };

type Props = {
  deviceId: string;
  /** 서버가 이 기기를 로그아웃된 것으로 봄 */
  onSignedOut: () => void;
  /** 끄기(비밀번호 확인 + 기기 등록 삭제)가 끝남 */
  onExited: () => void;
};

/**
 * 키오스크 첫 화면 — 찾기(번호·이름·전화) → 원생을 누르면 [등원][하원] 창 → 결과 5초.
 * 번호는 서버가 확인(번호 목록을 기기로 보내지 않음), 이름·전화는 받아 둔 목록에서 기기가 맞춘다.
 * 이 화면은 users 문서·벨·푸시를 읽는 컴포넌트를 올리지 않는다(키오스크 토큰은 규칙을 통과하지 못함).
 */
export function KioskHome({ deviceId, onSignedOut, onExited }: Props) {
  const wide = useKioskWide();
  const [roster, setRoster] = useState<KioskRoster | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<KioskSearchMode | null>(null);
  const [query, setQuery] = useState("");
  const [numberResult, setNumberResult] = useState<KioskNumberResult | null>(null);
  const [numberBusy, setNumberBusy] = useState(false);
  const [lockLeft, setLockLeft] = useState(0);
  const [selected, setSelected] = useState<KioskStudent | null>(null);
  const [result, setResult] = useState<KioskCheckInResult | null>(null);
  const [exitOpen, setExitOpen] = useState(false);
  const [exitError, setExitError] = useState<string | null>(null);
  const [exitBusy, setExitBusy] = useState(false);

  const lastLoadedAt = useRef(0);
  const lastMissReloadAt = useRef(0);
  const loadingRef = useRef(false);
  const numberReq = useRef(0);

  const numberEnabled = roster?.numberEnabled ?? false;
  const tabs: KioskSearchMode[] = numberEnabled ? ["number", "name", "phone"] : ["name", "phone"];
  const activeMode: KioskSearchMode = mode && tabs.includes(mode) ? mode : numberEnabled ? "number" : "phone";

  const handleError = useCallback(
    (err: unknown): boolean => {
      if (err instanceof KioskSignedOutError) {
        onSignedOut();
        return true;
      }
      return false;
    },
    [onSignedOut],
  );

  const reload = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    try {
      const next = await loadKioskRoster(deviceId);
      setRoster(next);
      setLoadError(null);
      lastLoadedAt.current = Date.now();
    } catch (err) {
      if (!handleError(err)) setLoadError(kioskErrorMessage(err, "원생 목록을 불러오지 못했습니다."));
    } finally {
      loadingRef.current = false;
    }
  }, [deviceId, handleError]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 첫 화면에서 15분이 지나면 새로 받는다(창·결과가 떠 있는 동안은 건너뜀)
  const busyOverlay = Boolean(selected || result || exitOpen);
  useEffect(() => {
    const check = () => {
      if (busyOverlay || document.visibilityState === "hidden") return;
      if (Date.now() - lastLoadedAt.current > ROSTER_REFRESH_MS) void reload();
    };
    const iv = window.setInterval(check, 30_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(iv);
      document.removeEventListener("visibilitychange", check);
    };
  }, [busyOverlay, reload]);

  const resetSearch = useCallback(() => {
    setQuery("");
    setNumberResult(null);
    setMode(null);
  }, []);

  // 번호 4자리가 차면 서버에 확인
  useEffect(() => {
    if (activeMode !== "number" || query.length !== 4) return;
    const req = (numberReq.current += 1);
    setNumberBusy(true);
    findKioskStudentByNumber(deviceId, query)
      .then((r) => {
        if (numberReq.current !== req) return;
        setNumberResult(r);
        if (r.status === "locked") setLockLeft(r.retryAfterSec);
      })
      .catch((err) => {
        if (numberReq.current !== req) return;
        if (!handleError(err)) setNumberResult(null);
        if (!(err instanceof KioskSignedOutError)) setLoadError(kioskErrorMessage(err, "번호를 확인하지 못했습니다."));
      })
      .finally(() => {
        if (numberReq.current === req) setNumberBusy(false);
      });
  }, [activeMode, query, deviceId, handleError]);

  // 번호 오입력 대기 카운트다운(서버가 정한 시간)
  useEffect(() => {
    if (lockLeft <= 0) return;
    const t = window.setTimeout(() => setLockLeft((n) => n - 1), 1000);
    return () => window.clearTimeout(t);
  }, [lockLeft]);

  const trimmed = query.trim();
  // 전화 찾기는 4자리를 다 쳐야 결과가 나온다 — 그 전에는 "결과 없음"이 아니라 안내
  const phoneIncomplete = activeMode === "phone" && trimmed.length > 0 && trimmed.replace(/\D/g, "").length < KIOSK_PHONE_DIGITS;
  const showNameResults = activeMode !== "number" && trimmed.length > 0 && !phoneIncomplete;
  const textResults = useMemo(
    () => (showNameResults && roster ? searchKioskStudents(roster.students, trimmed, activeMode as "name" | "phone") : []),
    [roster, trimmed, activeMode, showNameResults],
  );

  // 결과가 없으면 목록을 새로 받아 본다(방금 추가한 원생도 바로 찾아지게) — 1분에 한 번까지
  useEffect(() => {
    if (!showNameResults || !roster || textResults.length > 0) return;
    if (Date.now() - lastMissReloadAt.current < MISS_RELOAD_MS) return;
    lastMissReloadAt.current = Date.now();
    void reload();
  }, [showNameResults, roster, textResults.length, reload]);

  const switchMode = (next: KioskSearchMode) => {
    if (next === activeMode) return;
    setMode(next);
    setQuery("");
    setNumberResult(null);
  };

  const appendDigit = useCallback(
    (d: string) => {
      if (activeMode === "number") {
        setNumberResult(null);
        setQuery((prev) => (prev.length >= 4 ? d : prev + d).slice(0, 4));
      } else {
        setQuery((prev) => (prev + d).replace(/\D/g, "").slice(0, 4));
      }
    },
    [activeMode],
  );
  const backspaceDigit = useCallback(() => {
    setNumberResult(null);
    setQuery((prev) => prev.slice(0, -1));
  }, []);

  const onResult = (r: KioskCheckInResult) => {
    setSelected(null);
    setResult(r);
  };
  const finishResult = useCallback(() => {
    setResult(null);
    resetSearch();
  }, [resetSearch]);

  const confirmExit = async (password: string) => {
    setExitBusy(true);
    setExitError(null);
    try {
      await exitKiosk(deviceId, password);
      setExitOpen(false);
      onExited();
    } catch (err) {
      if (err instanceof KioskSignedOutError) {
        onSignedOut();
        return;
      }
      setExitError(kioskErrorMessage(err, "비밀번호를 확인하지 못했습니다."));
    } finally {
      setExitBusy(false);
    }
  };

  const keypad =
    activeMode === "name" ? (
      <KioskHangulKeyboard
        inline={wide}
        onJamoAction={(j) => setQuery((p) => appendHangulJamo(p, j))}
        onSpaceAction={() => setQuery((p) => `${p} `)}
        onBackspaceAction={() => setQuery((p) => backspaceHangul(p))}
      />
    ) : (
      <KioskNumericKeypad inline={wide} onDigitAction={appendDigit} onBackspaceAction={backspaceDigit} />
    );

  const placeholder = activeMode === "number" ? "출첵번호 4자리" : activeMode === "phone" ? "전화번호 끝 4자리" : "학생 이름";
  const academyTitle = roster?.academyName || "출석 키오스크";

  const inputPanel = (
    <div>
      <div className="flex rounded-full border border-white/55 bg-white/40 p-1 backdrop-blur-md" role="tablist" aria-label="찾는 방법">
        {tabs.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={activeMode === id}
            onClick={() => switchMode(id)}
            className={`flex-1 rounded-full py-2.5 text-sm font-medium transition md:py-3.5 md:text-lg [@media(max-height:640px)]:md:py-2 ${
              activeMode === id ? "bg-white text-foreground shadow-sm" : "text-neutral-500 hover:text-neutral-700"
            }`}
          >
            {MODE_LABELS[id]}
          </button>
        ))}
      </div>
      <div className="mt-3 flex items-center gap-2 rounded-full border border-white/65 bg-white/70 px-4 py-2.5 md:py-4 [@media(max-height:640px)]:md:py-2">
        <input
          aria-label="찾기"
          type="text"
          readOnly
          inputMode="none"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder={placeholder}
          value={query}
          onChange={() => {}}
          onFocus={(e) => e.currentTarget.blur()}
          className="h-9 min-w-0 flex-1 cursor-default bg-transparent text-base text-foreground outline-none placeholder:text-neutral-400 md:h-11 md:text-2xl"
        />
        {query.length > 0 ? (
          <button
            type="button"
            aria-label="지우기"
            onClick={() => {
              setQuery("");
              setNumberResult(null);
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-neutral-300/55 bg-white/70 text-neutral-700 md:h-10 md:w-10"
          >
            ✕
          </button>
        ) : null}
      </div>
      {activeMode === "name" ? (
        <p className="mt-2 text-center text-xs text-neutral-500">학생 이름으로 찾아 주세요.</p>
      ) : null}
      {wide ? <div className="mt-4">{keypad}</div> : null}
    </div>
  );

  const studentCard = (row: KioskStudent) => (
    <li key={row.id}>
      <button
        type="button"
        onClick={() => setSelected(row)}
        className="glass-tile glass-tile-hover flex w-full flex-col items-start gap-0.5 rounded-2xl px-4 py-3.5 text-left md:px-6 md:py-5"
      >
        <span className="text-base font-semibold text-foreground md:text-2xl">{row.name}</span>
        <span className="text-xs text-neutral-500 md:text-base">{kioskStudentSubtitle(row) || "연락처 없음"}</span>
      </button>
    </li>
  );

  let results: React.ReactNode;
  if (activeMode === "number") {
    if (numberBusy) results = <p className="py-12 text-center text-sm text-neutral-500">확인 중…</p>;
    else if (numberResult?.status === "found") results = <ul className="flex flex-col gap-2">{studentCard(numberResult.student)}</ul>;
    else if (numberResult?.status === "not_found") results = <p className="py-12 text-center text-sm text-neutral-600">일치하는 번호가 없습니다. 다시 입력해 주세요.</p>;
    else if (numberResult?.status === "locked" || lockLeft > 0)
      results = (
        <p className="py-12 text-center text-sm text-amber-700 break-keep" role="status">
          번호를 여러 번 잘못 입력했습니다. {lockLeft > 0 ? `${lockLeft}초 뒤` : "잠시 뒤"}에 다시 입력해 주세요.
        </p>
      );
    else results = <p className="py-12 text-center text-sm text-neutral-400">출첵번호 4자리를 눌러 주세요.</p>;
  } else if (showNameResults) {
    results =
      textResults.length === 0 ? (
        <p className="py-12 text-center text-sm text-neutral-500">검색 결과가 없습니다.</p>
      ) : (
        <ul className="flex flex-col gap-2">{textResults.map(studentCard)}</ul>
      );
  } else if (phoneIncomplete) {
    results = <p className="py-12 text-center text-sm text-neutral-400">전화번호 끝 4자리를 모두 눌러 주세요.</p>;
  } else {
    results = null;
  }

  // 첫 목록을 받기 전에는 탭·입력을 보이지 않는다 — 번호 사용 여부(roster.numberEnabled)를 모른 채 "번호 끈 학원" 모양으로 보이다가
  // 목록이 오면 [번호] 탭·기본 탭이 바뀌어 그사이 친 숫자가 번호 찾기로 넘어가는 일을 막는다(첫 호출은 cold start로 몇 초 걸릴 수 있음)
  if (!roster) {
    return (
      <div className="flex min-h-[100dvh] flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <p className="text-lg font-semibold text-foreground">출석 키오스크</p>
        {loadError ? (
          <>
            <p className="max-w-xs text-sm text-red-600 break-keep" role="alert">{loadError}</p>
            <button type="button" onClick={() => void reload()} className="h-11 rounded-2xl bg-[#222] px-6 text-sm font-semibold text-white">
              다시 불러오기
            </button>
          </>
        ) : (
          <p className="text-sm text-neutral-500" role="status">불러오는 중…</p>
        )}
        <button type="button" onClick={() => { setExitError(null); setExitOpen(true); }} className="mt-6 rounded-md px-2 py-1 text-[11px] text-neutral-400 hover:text-neutral-600">
          끄기
        </button>
        <PinPadModal
          open={exitOpen}
          length={6}
          phaseKey={exitOpen ? "exit" : "closed"}
          title="키오스크 끄기"
          description="키오스크 비밀번호 6자리를 입력해 주세요."
          error={exitError}
          busy={exitBusy}
          busyTitle="키오스크를 끄는 중…"
          busyDescription="잠시만 기다려 주세요."
          onCloseAction={() => {
            if (!exitBusy) setExitOpen(false);
          }}
          onCompleteAction={(pw) => void confirmExit(pw)}
        />
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] bg-background">
      <header className="mx-auto flex w-full max-w-lg items-center justify-between px-4 pb-1 pt-4 md:max-w-2xl kiosk-wide:max-w-6xl kiosk-wide:px-8">
        <div className="min-w-0">
          <p className="truncate text-base font-semibold text-foreground md:text-xl">{academyTitle}</p>
          <p className="truncate text-xs text-neutral-500">출석 키오스크{roster?.deviceName ? ` · ${roster.deviceName}` : ""}</p>
        </div>
        {/* 원생이 눌러 끄기 잠금에 걸리지 않게 눈에 덜 띄는 구석 작은 버튼 */}
        <button
          type="button"
          onClick={() => {
            setExitError(null);
            setExitOpen(true);
          }}
          className="shrink-0 rounded-md px-2 py-1 text-[11px] text-neutral-400 hover:text-neutral-600"
        >
          끄기
        </button>
      </header>

      {loadError ? (
        <p className="mx-auto mt-2 max-w-lg px-4 text-center text-sm text-red-600 break-keep" role="alert">
          {loadError}{" "}
          <button type="button" onClick={() => void reload()} className="underline">
            다시 불러오기
          </button>
        </p>
      ) : null}

      {wide ? (
        <div className="mx-auto grid h-[calc(100dvh-4.5rem)] max-w-6xl grid-cols-2 gap-8 px-8 pb-4 pt-3">
          <section className="overflow-y-auto">{inputPanel}</section>
          <section className="overflow-y-auto rounded-3xl bg-white/30 p-3">{results}</section>
        </div>
      ) : (
        <>
          <main className="mx-auto w-full max-w-lg px-4 pt-3 md:max-w-2xl">
            {inputPanel}
            <div className="mt-4 pb-[22rem]">{results}</div>
          </main>
          {!selected && !result && !exitOpen ? (
            <div className="fixed inset-x-0 bottom-0 z-30 mx-auto max-w-lg md:max-w-2xl">{keypad}</div>
          ) : null}
        </>
      )}

      {selected ? (
        <KioskStudentWindow
          deviceId={deviceId}
          student={selected}
          onClose={() => setSelected(null)}
          onResult={onResult}
          onSignedOut={onSignedOut}
        />
      ) : null}
      {result ? <KioskResultScreen result={result} onDone={finishResult} /> : null}

      <PinPadModal
        open={exitOpen}
        length={6}
        phaseKey={exitOpen ? "exit" : "closed"}
        title="키오스크 끄기"
        description="키오스크 비밀번호 6자리를 입력해 주세요."
        error={exitError}
        busy={exitBusy}
        busyTitle="키오스크를 끄는 중…"
        busyDescription="잠시만 기다려 주세요."
        onCloseAction={() => {
          if (!exitBusy) setExitOpen(false);
        }}
        onCompleteAction={(pw) => void confirmExit(pw)}
      />
    </div>
  );
}
