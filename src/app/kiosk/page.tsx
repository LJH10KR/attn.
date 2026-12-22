import type { Metadata } from "next";
import { KioskApp } from "@/components/kiosk/kiosk-app";

export const metadata: Metadata = { title: "attn. 출석 키오스크" };

/** 출석 키오스크 전용 주소 — 학원 화면(`/academy`) 밖. 로그인·첫 화면은 클라이언트가 정한다 */
export default function KioskPage() {
  return <KioskApp />;
}
