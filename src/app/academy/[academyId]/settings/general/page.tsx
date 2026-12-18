"use client";

import { useAcademyShell } from "@/components/academy/academy-shell";
import { KioskSettingsCard } from "@/components/academy/kiosk-settings-card";
import { SlideSwitch } from "@/components/ui/slide-switch";
import { SettingsAccordionItem } from "@/components/ui/settings-accordion-item";
import { OwnerTuitionSettingsCard } from "@/components/owner/owner-tuition-settings-card";
import { OwnerSessionTuitionSettingsCard } from "@/components/owner/owner-session-tuition-settings-card";
import { OwnerAbsenceDeductionSettingsCard } from "@/components/owner/owner-absence-deduction-settings-card";
import { useAcademyOnboarding } from "@/lib/academy/use-academy-onboarding";

/** 2-M 홈 "시작하기" 체크리스트 다시 켜기·숨기기 — 원장만(체크리스트가 원장 전용) */
function OnboardingSettingItem({ academyId }: { academyId: string }) {
  const { view, error, busy, act } = useAcademyOnboarding(academyId, true);
  return (
    <SettingsAccordionItem title="시작하기 안내">
      <p className="break-keep text-xs text-neutral-500 dark:text-neutral-400">
        홈 맨 위에 반·원생·학부모·직원 준비 단계를 보여 주는 체크리스트예요. 다 끝내거나 숨기면 사라지고, 여기서 다시 켤 수 있어요.
      </p>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-neutral-800 dark:text-neutral-200">홈에 시작하기 체크리스트 보이기</span>
        <SlideSwitch
          checked={view?.settingOn ?? false}
          disabled={busy || !view}
          ariaLabel="홈에 시작하기 체크리스트 보이기"
          onCheckedChangeAction={(next) => void act(next ? "show" : "hide")}
        />
      </div>
      {view ? (
        <p className="text-[11px] text-neutral-500" data-onboarding-setting-progress>
          준비 {view.doneCount}/4 단계 완료
        </p>
      ) : null}
      {error ? <p className="text-xs text-red-600">{error}</p> : null}
    </SettingsAccordionItem>
  );
}

/** 설정 › 전체설정 — 권한(`settings.general`) 확인은 학원 공통 레이아웃이 한다 */
export default function AcademyGeneralSettingsPage() {
  const { academyId, permissions } = useAcademyShell();
  const busy = false;

  return (
    <>
      <div className="space-y-4">
        {permissions.actor === "owner" ? <OnboardingSettingItem academyId={academyId} /> : null}

        <KioskSettingsCard academyId={academyId} />

        {/* 기본 납부 방식 — 규칙상 수납(청구서)·원생 관리 권한만 읽고 쓴다 */}
        {permissions.can(["billing.invoices", "operations.students"]) ? (
          <OwnerSessionTuitionSettingsCard
            academyId={academyId}
            academyName=""
            disabled={busy}
            defaultCollapsed
          />
        ) : null}

        <OwnerTuitionSettingsCard
          academyId={academyId}
          academyName=""
          disabled={busy}
          defaultCollapsed
        />

        <OwnerAbsenceDeductionSettingsCard
          academyId={academyId}
          disabled={busy}
          defaultCollapsed
        />
      </div>
    </>
  );
}
