"use client";

import { useState } from "react";
import { performLogout } from "@/lib/auth/perform-logout";
import { getFirebaseAuth } from "@/lib/firebase/client-app";
import { kioskAcademyIdOf } from "@/lib/kiosk/kiosk-claims";
import { kioskErrorMessage, requestKioskLogin, signInKioskToken } from "@/lib/kiosk/kiosk-api";
import { normalizeKioskAcademyId } from "@/lib/kiosk/kiosk-academy-id";
import { readKioskDevice, writeKioskDevice } from "@/lib/kiosk/kiosk-storage";

const LOGIN_FAILED = "학원 ID 또는 비밀번호가 맞지 않습니다.";

type Props = {
  /** 이 기기가 기억한 학원 ID(로그아웃·끄기 뒤에도 남음) */
  rememberedAcademyId: string | null;
  notice: string | null;
  /** 같은 브라우저에 다른 계정(원장·직원·학부모)이 로그인돼 있을 때 그 표시 이름 */
  otherAccountLabel: string | null;
};

/**
 * 키오스크 로그인 — 학원 ID(`o3_a1`, 일반 자판) + 비밀번호 6자리. 기기가 학원 ID를 기억하면 비밀번호만 받는다.
 * 순서: 서버 로그인(기기 등록) → **응답을 받자마자 학원 ID·기기 ID 저장**(중간에 끊겨도 다시 시도가 자리를 또 먹지 않게)
 * → 다른 계정 로그아웃 → 키오스크 토큰으로 로그인. 로그인이 성공해야 다른 계정을 로그아웃한다.
 */
export function KioskLogin({ rememberedAcademyId, notice, otherAccountLabel }: Props) {
  const [editingId, setEditingId] = useState(!rememberedAcademyId);
  const [academyInput, setAcademyInput] = useState(rememberedAcademyId ?? "");
  const [password, setPassword] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setError(null);
    const academyId = normalizeKioskAcademyId(academyInput);
    if (!academyId) {
      setError(LOGIN_FAILED);
      return;
    }
    if (!/^\d{6}$/.test(password)) {
      setError("비밀번호는 숫자 6자리입니다.");
      return;
    }
    setBusy(true);
    try {
      const stored = readKioskDevice();
      const res = await requestKioskLogin({
        academyId,
        password,
        deviceId: stored && stored.academyId === academyId ? stored.deviceId : null,
        deviceName: deviceName.trim() || undefined,
      });
      writeKioskDevice({ academyId: res.academyId, deviceId: res.deviceId, deviceName: res.deviceName });
      const auth = getFirebaseAuth();
      const current = auth.currentUser;
      if (current && !(await kioskAcademyIdOf(current))) {
        const claims = await current.getIdTokenResult().then((t) => t.claims).catch(() => null);
        await performLogout({ role: claims?.role === "parent" ? "parent" : "generic" });
      }
      await signInKioskToken(res.customToken);
    } catch (err) {
      setError(kioskErrorMessage(err, "로그인하지 못했습니다. 잠시 뒤 다시 시도해 주세요."));
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto flex min-h-[100dvh] w-full max-w-md flex-col justify-center px-6 py-10">
      <h1 className="text-center text-2xl font-bold text-foreground">attn. 출석 키오스크</h1>
      <p className="mt-2 text-center text-sm text-neutral-500">학원에서 정한 키오스크 비밀번호로 로그인해 주세요.</p>

      {notice ? <p className="mt-5 rounded-2xl bg-amber-50 px-4 py-3 text-center text-sm text-amber-900 break-keep">{notice}</p> : null}
      {otherAccountLabel ? (
        <p className="mt-5 rounded-2xl bg-neutral-100 px-4 py-3 text-center text-sm text-neutral-700 break-keep" data-kiosk-other-account>
          이 기기의 <span className="font-semibold">{otherAccountLabel}</span> 계정은 로그아웃됩니다.
        </p>
      ) : null}

      <form
        className="mt-6 space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div>
          <label htmlFor="kiosk-academy-id" className="mb-1 block text-sm font-medium text-foreground">
            학원 ID
          </label>
          {editingId ? (
            <input
              id="kiosk-academy-id"
              type="text"
              inputMode="text"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="off"
              placeholder="예: o3_a1"
              value={academyInput}
              onChange={(e) => setAcademyInput(e.target.value)}
              className="h-12 w-full rounded-2xl border border-neutral-300 bg-white px-4 text-lg outline-none focus:border-[#222]"
            />
          ) : (
            <div className="flex h-12 items-center justify-between rounded-2xl border border-neutral-200 bg-neutral-50 px-4">
              <span className="text-lg font-semibold">{academyInput}</span>
              <button type="button" onClick={() => setEditingId(true)} className="text-sm text-neutral-500 underline">
                바꾸기
              </button>
            </div>
          )}
        </div>
        <div>
          <label htmlFor="kiosk-password" className="mb-1 block text-sm font-medium text-foreground">
            키오스크 비밀번호 (숫자 6자리)
          </label>
          <input
            id="kiosk-password"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={6}
            value={password}
            onChange={(e) => setPassword(e.target.value.replace(/\D/g, "").slice(0, 6))}
            className="h-12 w-full rounded-2xl border border-neutral-300 bg-white px-4 text-lg tracking-[0.4em] outline-none focus:border-[#222]"
          />
        </div>
        <div>
          <label htmlFor="kiosk-device-name" className="mb-1 block text-sm font-medium text-neutral-600">
            기기 이름 (선택)
          </label>
          <input
            id="kiosk-device-name"
            type="text"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
            maxLength={20}
            placeholder="비워 두면 키오스크 1~3"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            className="h-11 w-full rounded-2xl border border-neutral-200 bg-white px-4 text-base outline-none focus:border-[#222]"
          />
        </div>
        {error ? <p className="text-center text-sm text-red-600 break-keep" role="alert">{error}</p> : null}
        <button
          type="submit"
          disabled={busy}
          className="h-12 w-full rounded-2xl bg-[#222] text-base font-semibold text-white disabled:opacity-50"
        >
          {busy ? "로그인 중…" : "로그인"}
        </button>
      </form>
    </main>
  );
}
