"use client";

import { FirebaseError } from "firebase/app";
import { collection, doc, onSnapshot, orderBy, query } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useCallback, useEffect, useRef, useState } from "react";
import { PinPadModal } from "@/components/academy/pin-pad-modal";
import { SettingsAccordionItem } from "@/components/ui/settings-accordion-item";
import { SlideSwitch } from "@/components/ui/slide-switch";
import { academyKioskSettingsPath, academyPath, type AcademyKioskSettingsPublic } from "@/lib/firebase/attn-schema";
import { getFirebaseDb, getFirebaseFunctions } from "@/lib/firebase/client-app";

type DeviceRow = { id: string; name: string; createdAtMs: number | null; lastUsedAtMs: number | null };

const MAX_DEVICES = 3;

function msg(err: unknown, fallback: string): string {
  if (err instanceof FirebaseError && err.message) return err.message;
  return fallback;
}

function whenLabel(ms: number | null): string {
  if (!ms) return "기록 없음";
  return new Date(ms).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Seoul" });
}

function toMs(v: unknown): number | null {
  return v && typeof (v as { toMillis?: unknown }).toMillis === "function" ? (v as { toMillis: () => number }).toMillis() : null;
}

/**
 * 전체설정 › 출석 키오스크(3-D) — 원장·전체설정 권한. 키오스크 주소·학원 ID, 비밀번호(6자리) 설정·변경,
 * 출첵번호 사용, 번호 채우기, 기기 목록(최대 3대)·기기별 로그아웃. 설정·기기는 Firestore를 읽고(규칙: `settings.general`),
 * 쓰기는 모두 서버 함수가 한다.
 */
export function KioskSettingsCard({ academyId }: { academyId: string }) {
  const [settings, setSettings] = useState<AcademyKioskSettingsPublic>({ checkInNumberEnabled: true, passwordSet: false });
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [pwOpen, setPwOpen] = useState<null | "new" | "confirm">(null);
  const [pwError, setPwError] = useState<string | null>(null);
  const firstPw = useRef("");
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  useEffect(() => {
    const db = getFirebaseDb();
    const unsubSettings = onSnapshot(
      doc(db, academyKioskSettingsPath(academyId)),
      (snap) =>
        setSettings({ checkInNumberEnabled: snap.get("checkInNumberEnabled") !== false, passwordSet: snap.get("passwordSet") === true }),
      (err) => setLoadError(msg(err, "키오스크 설정을 불러오지 못했습니다.")),
    );
    const unsubDevices = onSnapshot(
      query(collection(db, `${academyPath(academyId)}/kioskDevices`), orderBy("createdAt", "asc")),
      (snap) => {
        setLoadError(null);
        setDevices(
          snap.docs.map((d) => ({
            id: d.id,
            name: typeof d.get("name") === "string" ? (d.get("name") as string) : "키오스크",
            createdAtMs: toMs(d.get("createdAt")),
            lastUsedAtMs: toMs(d.get("lastUsedAt")),
          })),
        );
      },
      (err) => setLoadError(msg(err, "기기 목록을 불러오지 못했습니다.")),
    );
    return () => {
      unsubSettings();
      unsubDevices();
    };
  }, [academyId]);

  const call = useCallback(
    async <T,>(name: string, data: Record<string, unknown>, fallback: string): Promise<T | null> => {
      setBusy(true);
      setNotice(null);
      try {
        const res = await httpsCallable(getFirebaseFunctions(), name)({ academyId, ...data });
        return res.data as T;
      } catch (err) {
        setNotice(msg(err, fallback));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [academyId],
  );

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(`${label}을(를) 복사했습니다.`);
    } catch {
      setNotice(`${label}: ${text}`);
    }
  };

  const onPasswordComplete = async (pw: string) => {
    if (pwOpen === "new") {
      firstPw.current = pw;
      setPwError(null);
      setPwOpen("confirm");
      return;
    }
    if (pw !== firstPw.current) {
      setPwError("처음 입력한 비밀번호와 달라요. 처음부터 다시 입력해 주세요.");
      firstPw.current = "";
      setPwOpen("new");
      return;
    }
    setPwOpen(null);
    const ok = await call("setKioskPassword", { password: pw }, "비밀번호를 저장하지 못했습니다.");
    if (ok) setNotice("키오스크 비밀번호를 저장했어요. 이전에 로그인한 기기는 모두 로그아웃됩니다.");
    firstPw.current = "";
  };

  const removeDevice = async (d: DeviceRow) => {
    if (!window.confirm(`'${d.name}' 기기를 로그아웃할까요? 그 기기는 다음에 누를 때 로그인 화면으로 돌아갑니다.`)) return;
    const ok = await call("removeKioskDevice", { deviceId: d.id }, "기기를 로그아웃하지 못했습니다.");
    if (ok) setNotice(`'${d.name}' 기기를 로그아웃했어요.`);
  };

  const backfill = async () => {
    const r = await call<{ issued: number; remaining: number }>("backfillCheckInNumbers", {}, "번호를 채우지 못했습니다.");
    if (!r) return;
    if (r.issued === 0 && r.remaining === 0) setNotice("재원 원생 모두에게 출첵번호가 있어요.");
    else setNotice(`${r.issued}명에게 출첵번호를 만들었어요.${r.remaining > 0 ? ` 남은 ${r.remaining}명은 한 번 더 눌러 주세요.` : ""}`);
  };

  const kioskUrl = `${origin}/kiosk`;

  return (
    <>
      <SettingsAccordionItem title="출석 키오스크">
        <p className="break-keep text-xs text-neutral-500 dark:text-neutral-400">
          학원 입구의 태블릿에서 아래 주소를 열고 학원 ID와 키오스크 비밀번호로 로그인하면, 학생이 번호·이름·전화로 직접 등원·하원을 누릅니다. 기기는 최대 {MAX_DEVICES}대까지 등록돼요.
        </p>
        {loadError ? <p className="text-xs text-red-600 dark:text-red-400">{loadError}</p> : null}
        {notice ? <p className="text-sm text-neutral-700 dark:text-neutral-300" role="status">{notice}</p> : null}

        <dl className="space-y-2 text-sm">
          <div className="flex items-center justify-between gap-2">
            <dt className="text-neutral-500">키오스크 주소</dt>
            <dd className="flex items-center gap-2">
              <span className="font-medium break-all">{kioskUrl}</span>
              <button type="button" onClick={() => void copy(kioskUrl, "주소")} className="shrink-0 rounded-lg border border-neutral-200 px-2 py-1 text-xs">
                복사
              </button>
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-neutral-500">학원 ID</dt>
            <dd className="flex items-center gap-2">
              <span className="font-medium">{academyId}</span>
              <button type="button" onClick={() => void copy(academyId, "학원 ID")} className="shrink-0 rounded-lg border border-neutral-200 px-2 py-1 text-xs">
                복사
              </button>
            </dd>
          </div>
        </dl>

        <div className="space-y-2 border-t border-neutral-200/70 pt-3 dark:border-white/10">
          <p className="text-sm font-medium">키오스크 비밀번호</p>
          {settings.passwordSet ? null : (
            <p className="text-xs text-amber-700 dark:text-amber-300">비밀번호를 정하면 키오스크를 쓸 수 있어요.</p>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              firstPw.current = "";
              setPwError(null);
              setPwOpen("new");
            }}
            className="rounded-2xl bg-[#222] px-4 py-3 text-sm font-medium text-white disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-950"
          >
            {settings.passwordSet ? "비밀번호 변경" : "비밀번호 설정"}
          </button>
          {settings.passwordSet ? (
            <p className="text-xs text-neutral-500">바꾸면 로그인돼 있던 모든 키오스크 기기가 로그아웃돼요.</p>
          ) : null}
        </div>

        <div className="space-y-2 border-t border-neutral-200/70 pt-3 dark:border-white/10">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium">출첵번호 사용</span>
            <SlideSwitch
              checked={settings.checkInNumberEnabled}
              disabled={busy}
              ariaLabel="출첵번호 사용"
              onCheckedChangeAction={(next) => void call("updateKioskSettings", { checkInNumberEnabled: next }, "저장하지 못했습니다.")}
            />
          </div>
          <p className="break-keep text-xs text-neutral-500">
            켜면 키오스크에서 4자리 번호로도 찾고, 학부모 앱 자녀 카드에 번호가 보여요. 번호는 재원 원생에게 자동으로 만들어지고 원장·전체설정 권한만 볼 수 있어요(학생 상세).
          </p>
          <button type="button" disabled={busy} onClick={() => void backfill()} className="rounded-xl border border-neutral-200 px-3 py-2 text-xs font-medium disabled:opacity-50">
            번호 없는 원생에게 번호 채우기
          </button>
        </div>

        <div className="space-y-2 border-t border-neutral-200/70 pt-3 dark:border-white/10">
          <p className="text-sm font-medium">
            키오스크 기기 ({devices.length}/{MAX_DEVICES})
          </p>
          {devices.length === 0 ? (
            <p className="text-xs text-neutral-500">등록된 기기가 없어요.</p>
          ) : (
            <ul className="space-y-2" data-kiosk-device-list>
              {devices.map((d) => (
                <li key={d.id} className="flex items-center justify-between gap-3 rounded-2xl border border-neutral-200/70 px-3 py-2 dark:border-white/10">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{d.name}</p>
                    <p className="text-[11px] text-neutral-500">
                      등록 {whenLabel(d.createdAtMs)} · 마지막 사용 {whenLabel(d.lastUsedAtMs)}
                    </p>
                  </div>
                  <button type="button" disabled={busy} onClick={() => void removeDevice(d)} className="shrink-0 rounded-xl border border-neutral-300 px-3 py-1.5 text-xs font-medium disabled:opacity-50">
                    로그아웃
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="break-keep text-[11px] text-neutral-500">
            키오스크 등원·하원 알림은 ⚙ 출결 설정의 알림 종류(등원·하원)를 따릅니다. 4대째 기기가 로그인하려면 위에서 기기를 로그아웃해 주세요.
          </p>
        </div>
      </SettingsAccordionItem>

      <PinPadModal
        open={pwOpen !== null}
        length={6}
        phaseKey={pwOpen ?? "closed"}
        title={pwOpen === "confirm" ? "비밀번호 다시 입력" : settings.passwordSet ? "새 키오스크 비밀번호" : "키오스크 비밀번호 설정"}
        description={pwOpen === "confirm" ? "확인을 위해 한 번 더 입력해 주세요." : "숫자 6자리를 입력해 주세요. 000000·123456처럼 쉬운 숫자는 쓸 수 없어요."}
        error={pwError}
        onCloseAction={() => setPwOpen(null)}
        onCompleteAction={(pw) => void onPasswordComplete(pw)}
      />
    </>
  );
}
