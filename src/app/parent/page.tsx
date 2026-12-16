"use client";

import { onAuthStateChanged } from "firebase/auth";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HomeTabIcon } from "@/components/dashboard/attn-tab-logo";
import { DashboardBottomScrim } from "@/components/dashboard/dashboard-bottom-scrim";
import { DashboardNotificationsModal } from "@/components/dashboard/dashboard-notifications-modal";
import { DashboardRoleHeader } from "@/components/dashboard/dashboard-role-header";
import { RoleDashboardBootShell } from "@/components/dashboard/role-dashboard-boot-shell";
import { StudentListSectionSkeleton } from "@/components/dashboard/student-list-section-skeleton";
import { ParentAttendanceHistorySheet } from "@/components/parent/parent-attendance-history-sheet";
import { ParentCheckInPinCard } from "@/components/parent/parent-check-in-pin-card";
import { ParentSessionBalanceCard } from "@/components/parent/parent-session-balance-card";
import { ParentTuitionReminderCard } from "@/components/parent/parent-tuition-reminder-card";
import { ParentPaymentHistory } from "@/components/parent/parent-payment-history";
import {
  PaymentReminderModal,
  type PaymentReminderPayload,
} from "@/components/parent/payment-reminder-modal";
import { IosPwaHintModal } from "@/components/parent/ios-pwa-hint-modal";
import { academyTuitionSettingsPath } from "@/lib/firebase/attn-schema";
import {
  compareParentChildren,
  parentChildClassLine,
  parentChildFromPayload,
  type ParentChildPayload,
  type ParentChildVM,
} from "@/lib/parent/parent-child";
import {
  getFirebaseAuth,
  getFirebaseDb,
  getFirebaseFunctions,
} from "@/lib/firebase/client-app";
import { useAuthProfile } from "@/lib/firebase/use-auth-profile";
import { useParentDashboardBell } from "@/lib/firebase/use-parent-dashboard-bell";
import { setLastDashboardRoleHint } from "@/lib/auth/last-dashboard-role";
import { useBootOverlay } from "@/components/boot/boot-overlay";
import { resolveParentActivationState } from "@/lib/firebase/resolve-session-dashboard";
import { useRoleLogout } from "@/lib/auth/use-role-logout";
import { buildDashboardHeaderProfile } from "@/lib/ui/dashboard-header-profile";
import { academyLabelForGreeting } from "@/lib/ui/dashboard-greetings";
import { isLikelyIos, isStandaloneDisplayMode } from "@/lib/platform/ios-pwa";
import { FirebaseError } from "firebase/app";import { ParentDeclineChildButton } from "@/components/parent/parent-decline-child";
import { PARENT_CHILDREN_CHANGED_EVENT } from "@/components/parent/parent-phone-notice";

const glassCard = "glass-card";

/** src/app/payment/complete/page.tsx가 남기는 결제 결과 크로스탭 신호 — 키를 그대로 공유 */
const PAYMENT_RESULT_STORAGE_KEY = "attn_payment_result";
const PAYMENT_RESULT_TTL_MS = 5 * 60 * 1000;

function isRetryableCallableAuthError(err: unknown): boolean {
  if (!(err instanceof FirebaseError)) return false;
  return (
    err.code === "functions/unauthenticated" ||
    err.code === "functions/permission-denied"
  );
}

type TuitionSettingsState = {
  kakaoPayLink?: string;
  bankName?: string;
  accountNumber?: string;
  accountHolder?: string;
  channelKey?: string;
} | null;

type ParentListPayload = {
  /** 서버가 읽은 계정 상태 — `pending_approval`이면 연결 대기 화면(토큰 클레임이 예전 값이어도) */
  accountStatus?: "active" | "pending_approval";
  students?: ParentChildPayload[];
  kiosk?: { requireStudentCheckInPin?: boolean };
};

export default function ParentDashboardPage() {
  const router = useRouter();
  const { hide: hideBootOverlay } = useBootOverlay();
  const { profile: authProfile } = useAuthProfile();
  const [ready, setReady] = useState(false);
  const [academyId, setAcademyId] = useState<string | null>(null);
  const [academyName, setAcademyName] = useState<string | null>(null);
  const [memberDisplayName, setMemberDisplayName] = useState<string | null>(null);
  const [memberPhone, setMemberPhone] = useState<string | null>(null);
  const [googleLinked, setGoogleLinked] = useState(false);
  const [googleEmail, setGoogleEmail] = useState<string | null>(null);
  const [students, setStudents] = useState<ParentChildVM[]>([]);
  /** "내 자녀가 아니에요" 처리 뒤 안내(2-L) */
  const [declineNotice, setDeclineNotice] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const { logout: onLogout, logoutBusy, logoutModal } = useRoleLogout({
    redirectTo: "/login/parent",
    role: "parent",
  });
  const [listRefreshBusy, setListRefreshBusy] = useState(false);
  const [authUid, setAuthUid] = useState<string | null>(null);
  const [hideIosPwaHint, setHideIosPwaHint] = useState<boolean | null>(null);
  const [iosAutoModalOpen, setIosAutoModalOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [listInitialLoading, setListInitialLoading] = useState(false);
  /** 승인 대기·연결 대기(연결된 자녀 0명) — 자녀 목록 대신 안내 화면 */
  const [linkWaiting, setLinkWaiting] = useState(false);
  const [kioskRequirePin, setKioskRequirePin] = useState(false);
  const [studentsWithPinMeta, setStudentsWithPinMeta] = useState<ParentChildVM[]>([]);
  /** 3-B 출결 기록 시트를 연 자녀 */
  const [historyChild, setHistoryChild] = useState<{ id: string; name: string } | null>(null);
  const [tuitionSettings, setTuitionSettings] =
    useState<TuitionSettingsState>(null);
  const [reminderPayload, setReminderPayload] = useState<PaymentReminderPayload | null>(null);
  const shownReminderForRef = useRef<Set<string>>(new Set());

  const {
    items: parentBellItems,
    count: parentBellCount,
    error: parentBellError,
    deleteItem: deleteParentBellItem,
    deleteAllItems: deleteAllParentBellItems,
  } = useParentDashboardBell(authUid);

  const parentListLoadedUidRef = useRef<string | null>(null);
  const parentInitGenerationRef = useRef(0);

  // 콜드부팅 스플래시 — 이 페이지가 준비되면(정상 진입 또는 에러 모두 ready=true) 넘겨받는다.
  useEffect(() => {
    if (ready) hideBootOverlay();
  }, [ready, hideBootOverlay]);

  useEffect(() => {
    const auth = getFirebaseAuth();
    let cancelled = false;

    const resetParentListSession = () => {
      parentListLoadedUidRef.current = null;
    };

    const unsub = onAuthStateChanged(auth, async (user) => {
      if (!user) {
        resetParentListSession();
        parentInitGenerationRef.current += 1;
        setStudents([]);
        setListError(null);
        setAcademyId(null);
        setReady(false);
        setAuthUid(null);
        setHideIosPwaHint(null);
        setListInitialLoading(false);
        router.replace("/login/parent");
        return;
      }

      const uid = user.uid;
      setAuthUid(uid);

      if (parentListLoadedUidRef.current === uid) {
        return;
      }

      const gen = ++parentInitGenerationRef.current;
      resetParentListSession();
      setStudents([]);
      setListError(null);
      setListInitialLoading(false);

      try {
        await auth.authStateReady();
        if (
          cancelled ||
          gen !== parentInitGenerationRef.current ||
          auth.currentUser?.uid !== uid
        ) {
          return;
        }

        await user.getIdToken();
        if (
          cancelled ||
          gen !== parentInitGenerationRef.current ||
          auth.currentUser?.uid !== uid
        ) {
          return;
        }

        // 대시보드 진입 체크는 캐시를 건너뛰고 항상 최신 상태를 본다 — 45초짜리 캐시가
        // 옛 상태를 돌려주는 걸 막는다. "클레임 우선 판별"은 "active"만 즉시 신뢰하고
        // 그 외에는 항상 미러/콜러블로 재확인하므로(Custom Claims 전파 지연 대응),
        // 여기서 별도로 토큰을 강제 갱신할 필요는 없다.
        const data = await resolveParentActivationState(user, { bypassCache: true });
        if (
          cancelled ||
          gen !== parentInitGenerationRef.current ||
          auth.currentUser?.uid !== uid
        ) {
          return;
        }
        const waiting = !data?.anyActive && data?.primaryStatus === "pending_approval";
        if ((!data?.anyActive && !waiting) || !data.primaryAcademyId) {
          const q = new URLSearchParams();
          q.set("state", data?.primaryStatus ?? "unknown");
          if (data?.primaryAcademyId) q.set("academyId", data.primaryAcademyId);
          router.replace(`/parent/session?${q.toString()}`);
          return;
        }

        const aid = data.primaryAcademyId;
        setAcademyId(aid);
        setInitError(null);
        setLinkWaiting(waiting);
        setReady(true);
        setLastDashboardRoleHint("parent");
        if (waiting) {
          parentListLoadedUidRef.current = uid;
          return;
        }
        setListInitialLoading(true);

        try {
          const listFn = httpsCallable(
            getFirebaseFunctions(),
            "listParentChildrenStudents",
          );
          let listRes;
          try {
            listRes = await listFn({ academyId: aid });
          } catch (err) {
            if (!isRetryableCallableAuthError(err)) throw err;
            await user.getIdToken(true);
            listRes = await listFn({ academyId: aid });
          }
          if (
            cancelled ||
            gen !== parentInitGenerationRef.current ||
            auth.currentUser?.uid !== uid
          ) {
            return;
          }

          const payload = listRes.data as ParentListPayload;
          const rawList = Array.isArray(payload?.students)
            ? payload.students
            : [];
          const list = rawList.map((s) => parentChildFromPayload(s, { withPaymentReminder: true }));
          list.sort(compareParentChildren);
          setLinkWaiting(payload?.accountStatus === "pending_approval");
          setStudents(list);
          setStudentsWithPinMeta(list);
          setKioskRequirePin(payload?.kiosk?.requireStudentCheckInPin === true);
          setListError(null);
          parentListLoadedUidRef.current = uid;
        } catch {
          if (!cancelled && gen === parentInitGenerationRef.current) {
            setStudents([]);
            setListError(
              "자녀 학생 목록을 불러오지 못했습니다. 잠시 후 새로고침해 주세요.",
            );
          }
        } finally {
          if (!cancelled && gen === parentInitGenerationRef.current) {
            setListInitialLoading(false);
          }
        }
      } catch {
        if (!cancelled && gen === parentInitGenerationRef.current) {
          setInitError("학부모 정보를 불러오지 못했습니다.");
          setReady(true);
        }
      }
    });

    return () => {
      cancelled = true;
      resetParentListSession();
      unsub();
    };
  }, [router]);

  useEffect(() => {
    if (!authUid || !ready) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const db = getFirebaseDb();
        const snap = await getDoc(doc(db, "users", authUid));
        if (cancelled) return;
        setHideIosPwaHint(snap.data()?.attn_hide_ios_pwa_hint === true);
      } catch {
        if (!cancelled) setHideIosPwaHint(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authUid, ready]);

  useEffect(() => {
    if (!ready || !academyId || hideIosPwaHint === null) {
      return;
    }
    if (hideIosPwaHint) {
      return;
    }
    if (!isLikelyIos() || isStandaloneDisplayMode()) {
      return;
    }
    try {
      if (sessionStorage.getItem("attn_ios_auto_hint_dismissed")) {
        return;
      }
    } catch {
      /* ignore */
    }
    setIosAutoModalOpen(true);
  }, [ready, academyId, hideIosPwaHint]);

  const dismissIosAutoModal = useCallback(() => {
    try {
      sessionStorage.setItem("attn_ios_auto_hint_dismissed", "1");
    } catch {
      /* ignore */
    }
    setIosAutoModalOpen(false);
  }, []);

  // 페이지 진입 시 미확인 납부 안내가 있는 학생을 찾아 모달 자동 오픈
  useEffect(() => {
    if (listInitialLoading || !academyId) return;
    const candidate = studentsWithPinMeta.find(
      (s) => s.hasPendingPaymentReminder && !shownReminderForRef.current.has(s.id),
    );
    if (!candidate || candidate.weeklySessionCount == null) return;

    shownReminderForRef.current.add(candidate.id);

    const wc = candidate.weeklySessionCount;
    const balance = candidate.sessionBalance ?? 0;
    // 3-C ★7: 초과 횟수 = max(0, −잔여)(하루 여러 회 차감도 잔여와 맞음)
    const extraCount = Math.max(0, -balance);
    const monthlySessionCount = wc * 4;
    let body: string;
    if (balance <= 0) {
      body = `${candidate.name} 학생의 수업 잔여 횟수가 없습니다`;
      if (extraCount > 0) body += ` (초과 ${extraCount}회 발생)`;
      body += `. 다음 4주 수업(${monthlySessionCount}회)을 위해 납부를 부탁드립니다.`;
    } else {
      body = `${candidate.name} 학생의 잔여 수업이 ${balance}회 남았습니다`;
      body += `. 다음 4주 수업(${monthlySessionCount}회)을 위해 납부를 부탁드립니다.`;
    }
    const debtSessions = Math.max(0, -balance);
    const totalSessions = monthlySessionCount + debtSessions;
    const suggestedAmount =
      candidate.pricePerSession != null
        ? String(totalSessions * candidate.pricePerSession)
        : undefined;

    setReminderPayload({
      body,
      studentName: candidate.name,
      studentId: candidate.id,
      academyId,
      suggestedAmount,
      kakaoPayLink: tuitionSettings?.kakaoPayLink,
      bankName: tuitionSettings?.bankName,
      accountNumber: tuitionSettings?.accountNumber,
      accountHolder: tuitionSettings?.accountHolder,
    });
  }, [studentsWithPinMeta, listInitialLoading, academyId, tuitionSettings]);

  const refreshChildrenList = useCallback(async () => {
    const auth = getFirebaseAuth();
    const user = auth.currentUser;
    const aid = academyId;
    if (!user?.uid || !aid) {
      return;
    }
    setListRefreshBusy(true);
    setListError(null);
    try {
      const listFn = httpsCallable(
        getFirebaseFunctions(),
        "listParentChildrenStudents",
      );
      let listRes;
      try {
        listRes = await listFn({ academyId: aid });
      } catch (err) {
        if (!isRetryableCallableAuthError(err)) throw err;
        await user.getIdToken(true);
        listRes = await listFn({ academyId: aid });
      }
      const payload = listRes.data as ParentListPayload;
      const rawList = Array.isArray(payload?.students) ? payload.students : [];
      // 새로고침 경로는 납부 안내 자동 창 값을 넣지 않는다(기존 동작 — 창이 다시 뜨지 않게)
      const list = rawList.map((s) => parentChildFromPayload(s, { withPaymentReminder: false }));
      list.sort(compareParentChildren);
      setLinkWaiting(payload?.accountStatus === "pending_approval");
      setStudents(list);
      setStudentsWithPinMeta(list);
      setKioskRequirePin(payload?.kiosk?.requireStudentCheckInPin === true);
      setListError(null);
    } catch {
      setListError(
        "자녀 학생 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.",
      );
    } finally {
      setListRefreshBusy(false);
    }
  }, [academyId]);

  // 번호 변경 안내 처리(2-L L-3)로 자녀가 새로 연결되면 목록 다시 받기
  useEffect(() => {
    const onChanged = () => void refreshChildrenList();
    window.addEventListener(PARENT_CHILDREN_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(PARENT_CHILDREN_CHANGED_EVENT, onChanged);
  }, [refreshChildrenList]);

  // PWA에서 모바일 REDIRECTION 결제 시 나이스 결제 페이지가 시스템 브라우저로 열려
  // 결제 완료 후 PWA로 자동 복귀되지 않는다 — /payment/complete가 localStorage에 남긴
  // 결과를 PWA가 다시 포그라운드로 돌아왔을 때(visibilitychange) 읽어 학생 목록을 갱신한다.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      let raw: string | null;
      try {
        raw = localStorage.getItem(PAYMENT_RESULT_STORAGE_KEY);
      } catch {
        return;
      }
      if (!raw) return;

      let parsed: { status?: string; timestamp?: number } | null = null;
      try {
        parsed = JSON.parse(raw) as { status?: string; timestamp?: number };
      } catch {
        parsed = null;
      }

      try {
        localStorage.removeItem(PAYMENT_RESULT_STORAGE_KEY);
      } catch {
        /* ignore */
      }

      const timestamp = typeof parsed?.timestamp === "number" ? parsed.timestamp : 0;
      const isFresh = timestamp > 0 && Date.now() - timestamp <= PAYMENT_RESULT_TTL_MS;
      if (!isFresh) return;

      void refreshChildrenList();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [refreshChildrenList]);

  useEffect(() => {
    if (!academyId) return;
    let cancelled = false;
    void (async () => {
      const db = getFirebaseDb();
      const uid = getFirebaseAuth().currentUser?.uid;

      try {
        const snap = await getDoc(doc(db, "academies", academyId));
        if (cancelled) return;
        const n = snap.data()?.name;
        setAcademyName(typeof n === "string" ? n : null);
      } catch {
        if (!cancelled) setAcademyName(null);
      }

      if (uid) {
        const snap = await getDoc(doc(db, "academies", academyId, "parents", uid));
        if (cancelled) return;
        const d = snap.data();
        setMemberDisplayName(
          typeof d?.displayName === "string" ? d.displayName : null,
        );
        const rawPhone = typeof d?.phone === "string" ? d.phone.trim() : "";
        setMemberPhone(rawPhone || null);
        setGoogleLinked(d?.googleLinked === true);
        setGoogleEmail(
          typeof d?.googleEmail === "string" ? d.googleEmail.trim() || null : null,
        );
      }

      try {
        const snap = await getDoc(doc(db, academyTuitionSettingsPath(academyId)));
        if (cancelled) return;
        if (snap.exists()) {
          const d = snap.data();
          setTuitionSettings({
            kakaoPayLink: typeof d?.kakaoPayLink === "string" && d.kakaoPayLink ? d.kakaoPayLink : undefined,
            bankName: typeof d?.bankName === "string" && d.bankName ? d.bankName : undefined,
            accountNumber: typeof d?.accountNumber === "string" && d.accountNumber ? d.accountNumber : undefined,
            accountHolder: typeof d?.accountHolder === "string" && d.accountHolder ? d.accountHolder : undefined,
            channelKey: typeof d?.channelKey === "string" && d.channelKey ? d.channelKey : undefined,
          });
        } else {
          setTuitionSettings(null);
        }
      } catch {
        if (!cancelled) setTuitionSettings(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [academyId]);

  const headerProfile = useMemo(
    () =>
      buildDashboardHeaderProfile(authProfile, {
        displayName: memberDisplayName,
        phone: memberPhone,
        googleLinked,
        googleEmail,
      }),
    [authProfile, googleEmail, googleLinked, memberDisplayName, memberPhone],
  );

  if (!ready) {
    return (
      <RoleDashboardBootShell
        loadingLabel="학부모 대시보드 확인 중"
        footerHint="학부모 계정과 연결 정보를 확인하는 중입니다."
      />
    );
  }

  if (initError) {
    return (
      <div className="min-h-[100dvh] bg-background px-4 py-10 flex flex-col items-center justify-center">
        <div className={`w-full max-w-[520px] p-8 ${glassCard}`}>
          <p className="text-center text-sm text-neutral-700">{initError}</p>
          <button
            type="button"
            onClick={() => void onLogout()}
            disabled={logoutBusy}
            className="mt-6 w-full rounded-2xl bg-[#222] dark:bg-neutral-100 py-3 text-sm font-medium text-white dark:text-neutral-950 disabled:opacity-60"
          >
            {logoutBusy ? "처리 중…" : "로그아웃"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] bg-background px-4 pb-28">
      <div className="mx-auto max-w-lg">
        <DashboardRoleHeader
          title="학부모 대시보드"
          affiliationLabel={academyLabelForGreeting(academyName, academyId)}
          includeSettingsAction
          onSettingsAction={() => router.push("/parent/settings")}
          onHomeAction={() => router.push("/")}
          onBellClickAction={() => setNotificationsOpen(true)}
          bellBadgeCount={parentBellCount}
          bottomTabs={[
            {
              id: "home",
              label: "홈",
              iconAction: (active: boolean) => <HomeTabIcon active={active} />,
              active: true,
              onSelectAction: () => router.push("/"),
            },
          ]}
          onLogoutAction={() => void onLogout()}
          logoutBusy={logoutBusy}
          profile={headerProfile}
        />
        {/* <p className="mb-4 mt-1 text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
          연결된 자녀 학생 정보를 확인할 수 있습니다.
        </p> */}

        {linkWaiting ? (
          <div className={`mt-[26px] px-5 py-10 text-center ${glassCard}`}>
            <p className="break-keep text-base font-semibold text-foreground">
              {academyName ?? "학원"} 연결 대기 중
            </p>
            <p className="mt-2 break-keep text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
              학원에서 연결을 확인하면 자녀가 표시됩니다.
            </p>
            {listError ? (
              <p className="mt-4 break-keep text-xs text-red-700">{listError}</p>
            ) : null}
            <button
              type="button"
              onClick={() => void refreshChildrenList()}
              disabled={listRefreshBusy || !academyId}
              className="mt-6 rounded-[8px] border border-neutral-300/80 bg-white/70 px-4 py-2.5 text-xs font-medium text-neutral-800 hover:bg-white disabled:opacity-50"
            >
              {listRefreshBusy ? "확인 중…" : "새로고침"}
            </button>
          </div>
        ) : (
        <>
        <div className="mt-[26px] mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">자녀 학생</h2>
          <button
            type="button"
            onClick={() => void refreshChildrenList()}
            disabled={listRefreshBusy || !academyId}
            className="rounded-[8px] border border-neutral-300/80 bg-white/70 px-3 py-2 text-[11px] font-medium text-neutral-800 hover:bg-white disabled:opacity-50"
          >
            {listRefreshBusy ? "불러오는 중…" : "목록 새로고침"}
          </button>
        </div>

        {listError ? (
          <p className="rounded-2xl bg-red-500/10 px-3 py-2 text-center text-xs text-red-800 ring-1 ring-red-500/15">
            {listError}
          </p>
        ) : null}
        {declineNotice ? (
          <p className="mb-2 rounded-2xl bg-emerald-500/10 px-3 py-2 text-center text-xs text-emerald-900" role="status">
            {declineNotice}
          </p>
        ) : null}

        <div className="space-y-2">
          {listInitialLoading ? (
            <StudentListSectionSkeleton
              rows={3}
              label="자녀 학생 목록 불러오는 중"
            />
          ) : students.length === 0 ? (
            <p
              className={`py-12 text-center text-sm text-neutral-500 ${glassCard}`}
            >
              지금 표시할 자녀가 없습니다. 자세한 내용은 학원에 문의해 주세요.
            </p>
          ) : (
            studentsWithPinMeta.map((s) => (
              <div key={s.id} className={`p-4 ${glassCard}`}>
                <p className="font-medium text-foreground">
                  {s.name}
                  <span className="font-normal text-neutral-500">
                    {" "}
                    · {s.gradeLabel || "학년 미입력"}
                  </span>
                </p>
                {s.classes.length > 0 ? (
                  <ul className="mt-0.5 space-y-0.5">
                    {s.classes.map((c, i) => (
                      <li key={`${c.name}-${i}`} className="break-keep text-xs text-neutral-600 dark:text-neutral-400">
                        {parentChildClassLine(c)}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {/* 3-B 자녀 출결 기록(최근 31일) */}
                <button
                  type="button"
                  onClick={() => setHistoryChild({ id: s.id, name: s.name })}
                  className="mr-3 mt-2 inline-flex items-center gap-0.5 rounded-[8px] border border-neutral-300/80 bg-white/70 px-2.5 py-1.5 text-[11px] font-medium text-neutral-800 hover:bg-white dark:bg-white/10 dark:text-neutral-100"
                >
                  출결 기록 <span aria-hidden>›</span>
                </button>
                {kioskRequirePin ? (
                  <ParentCheckInPinCard
                    academyId={academyId!}
                    student={s}
                    onUpdatedAction={() => void refreshChildrenList()}
                  />
                ) : null}
                {!s.billable ? null : s.tuitionDueDayOfMonth ? (
                  <ParentTuitionReminderCard
                    studentId={s.id}
                    studentName={s.name}
                    academyId={academyId!}
                    tuitionDueDayOfMonth={s.tuitionDueDayOfMonth}
                    tuitionAmount={s.tuitionAmount}
                    invoice={s.tuitionInvoice ?? null}
                    settings={tuitionSettings}
                    onRefreshAction={refreshChildrenList}
                  />
                ) : s.weeklySessionCount != null ? (
                  <ParentSessionBalanceCard
                    studentId={s.id}
                    studentName={s.name}
                    academyId={academyId!}
                    weeklySessionCount={s.weeklySessionCount}
                    pricePerSession={s.pricePerSession ?? null}
                    sessionBalance={s.sessionBalance ?? null}
                    extraSessionDates={s.extraSessionDates ?? []}
                    settings={tuitionSettings}
                    onRefreshAction={refreshChildrenList}
                  />
                ) : null}
                <ParentDeclineChildButton
                  studentId={s.id}
                  studentName={s.name}
                  onDeclinedAction={(message) => {
                    setDeclineNotice(message);
                    void refreshChildrenList();
                  }}
                />
              </div>
            ))
          )}
        </div>

        <ParentPaymentHistory academyId={academyId} parentUid={authUid} />
        </>
        )}

        <IosPwaHintModal
          open={iosAutoModalOpen}
          onCloseAction={dismissIosAutoModal}
          onConfirmAction={async (dontShowAgain) => {
            try {
              sessionStorage.setItem("attn_ios_auto_hint_dismissed", "1");
            } catch {
              /* ignore */
            }
            if (!dontShowAgain || !authUid) {
              return;
            }
            await setDoc(
              doc(getFirebaseDb(), "users", authUid),
              { attn_hide_ios_pwa_hint: true },
              { merge: true },
            );
          }}
        />

        <DashboardNotificationsModal
          open={notificationsOpen}
          onClose={() => setNotificationsOpen(false)}
          heading="알림"
          items={parentBellItems}
          emptyLabel={parentBellError ?? "표시할 알림이 없습니다."}
          onDeleteItem={(id) => void deleteParentBellItem(id)}
          onDeleteAll={() => void deleteAllParentBellItems()}
        />
      </div>

      <DashboardBottomScrim />
      {historyChild && academyId ? (
        <ParentAttendanceHistorySheet
          key={historyChild.id}
          academyId={academyId}
          studentId={historyChild.id}
          studentName={historyChild.name}
          onCloseAction={() => setHistoryChild(null)}
        />
      ) : null}
      {logoutModal}
      {reminderPayload ? (
        <PaymentReminderModal
          payload={reminderPayload}
          onConfirmAction={() => setReminderPayload(null)}
        />
      ) : null}
    </div>
  );
}
