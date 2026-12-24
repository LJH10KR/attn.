import { HomeTabIcon, NoticeTabIcon } from "@/components/dashboard/attn-tab-logo";
import type { DashboardBottomNavTab } from "@/components/dashboard/dashboard-bottom-nav";

/** 선생님 화면 공용 하단 탭(홈·공지). `homePath`는 [홈]이 가는 곳 */
export function teacherBottomTabs(
  push: (path: string) => void,
  current: "home" | "notices",
  homePath = "/teacher",
): DashboardBottomNavTab[] {
  return [
    {
      id: "home",
      label: "홈",
      iconAction: (active: boolean) => <HomeTabIcon active={active} />,
      active: current === "home",
      onSelectAction: () => push(homePath),
    },
    {
      id: "notices",
      label: "공지",
      iconAction: (active: boolean) => <NoticeTabIcon active={active} />,
      active: current === "notices",
      onSelectAction: () => push("/teacher/notices"),
    },
  ];
}
