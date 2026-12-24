"use client";

import { useAcademyShell } from "@/components/academy/academy-shell";
import { StaffNoticesScreen } from "@/components/notice/staff-notices-screen";

export default function AcademyNoticesPage() {
  const { academyId } = useAcademyShell();
  return <StaffNoticesScreen key={academyId} academyId={academyId} />;
}
