import { Suspense } from "react";
import { ParentNoticesScreen } from "@/components/parent/parent-notices-screen";

export default function ParentNoticesPage() {
  return (
    <Suspense fallback={<div className="min-h-[100dvh] bg-background" />}>
      <ParentNoticesScreen />
    </Suspense>
  );
}
