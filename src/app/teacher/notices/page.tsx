"use client";

import { onAuthStateChanged } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { useBootOverlay } from "@/components/boot/boot-overlay";
import { DashboardBottomScrim } from "@/components/dashboard/dashboard-bottom-scrim";
import { DashboardRoleHeader } from "@/components/dashboard/dashboard-role-header";
import { RoleDashboardBootShell } from "@/components/dashboard/role-dashboard-boot-shell";
import { StaffNoticesScreen } from "@/components/notice/staff-notices-screen";
import { teacherBottomTabs } from "@/components/teacher/teacher-tabs";
import { useRoleLogout } from "@/lib/auth/use-role-logout";
import { getFirebaseAuth, getFirebaseDb } from "@/lib/firebase/client-app";
import { resolveTeacherActivationState } from "@/lib/firebase/resolve-session-dashboard";
import { useAuthProfile } from "@/lib/firebase/use-auth-profile";
import { academyLabelForGreeting } from "@/lib/ui/dashboard-greetings";
import { buildDashboardHeaderProfile } from "@/lib/ui/dashboard-header-profile";

type Member = {
  academyId: string;
  academyName: string | null;
  displayName: string | null;
  phone: string | null;
  googleLinked: boolean;
  googleEmail: string | null;
};

export default function TeacherNoticesPage() {
  const router = useRouter();
  const { hide: hideBootOverlay } = useBootOverlay();
  const { profile: authProfile } = useAuthProfile();
  const { logout: onLogout, logoutBusy, logoutModal } = useRoleLogout({ redirectTo: "/login/teacher", role: "teacher" });
  const [member, setMember] = useState<Member | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => hideBootOverlay(), [hideBootOverlay]);

  useEffect(() => {
    let cancelled = false;
    const unsub = onAuthStateChanged(getFirebaseAuth(), async (user) => {
      if (!user) {
        router.replace("/login/teacher");
        return;
      }
      try {
        const state = await resolveTeacherActivationState(user, { bypassCache: true });
        if (cancelled) return;
        if (!state.anyActive || !state.primaryAcademyId) {
          const q = new URLSearchParams({ state: state.primaryStatus ?? "unknown" });
          if (state.primaryAcademyId) q.set("academyId", state.primaryAcademyId);
          router.replace(state.primaryStatus === "pending_setup" ? "/teacher/setup" : `/teacher/session?${q.toString()}`);
          return;
        }
        const academyId = state.primaryAcademyId;
        const db = getFirebaseDb();
        // 상단 표시용 — 못 읽어도 화면은 연다
        const [academy, staff] = await Promise.all([
          getDoc(doc(db, "academies", academyId)).catch(() => null),
          getDoc(doc(db, "academies", academyId, "staff", user.uid)).catch(() => null),
        ]);
        if (cancelled) return;
        const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
        const s = staff?.data();
        setMember({
          academyId,
          academyName: str(academy?.data()?.name),
          displayName: str(s?.displayName),
          phone: str(s?.phone),
          googleLinked: s?.googleLinked === true,
          googleEmail: str(s?.googleEmail),
        });
      } catch {
        if (!cancelled) setError("선생님 정보를 불러오지 못했습니다.");
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [router]);

  const profile = useMemo(
    () =>
      buildDashboardHeaderProfile(
        authProfile,
        member
          ? {
              displayName: member.displayName,
              phone: member.phone,
              googleLinked: member.googleLinked,
              googleEmail: member.googleEmail,
            }
          : undefined,
      ),
    [authProfile, member],
  );

  if (!member && !error) {
    return (
      <RoleDashboardBootShell loadingLabel="공지 화면 확인 중" footerHint="선생님 계정과 연결 정보를 확인하는 중입니다." />
    );
  }

  return (
    <div className="min-h-[100dvh] bg-background px-4 pb-28">
      <div className="mx-auto max-w-lg">
        <DashboardRoleHeader
          title="선생님 공지"
          affiliationLabel={academyLabelForGreeting(member?.academyName, member?.academyId)}
          includeSettingsAction
          onSettingsAction={() => router.push("/teacher/settings")}
          onHomeAction={() => router.push("/")}
          showBell={false}
          bottomTabs={teacherBottomTabs((p) => router.push(p), "notices")}
          onLogoutAction={() => void onLogout()}
          logoutBusy={logoutBusy}
          profile={profile}
        />
        <div className="mt-[26px]">
          <h2 className="mb-3 text-sm font-semibold text-foreground">공지</h2>
          {member ? (
            <StaffNoticesScreen key={member.academyId} academyId={member.academyId} />
          ) : (
            <p className="rounded-2xl bg-red-500/10 px-3 py-2 text-center text-xs text-red-800" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
      <DashboardBottomScrim />
      {logoutModal}
    </div>
  );
}
