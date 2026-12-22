/**
 * 이 기기에 남기는 키오스크 정보(localStorage) — 학원 ID는 로그아웃 뒤에도 기억(다음 로그인은 비밀번호만),
 * 기기 ID·이름은 로그인 응답을 받자마자 저장한다(로그인이 중간에 끊겨도 다시 시도가 자리를 또 먹지 않게).
 * 비밀번호는 저장하지 않는다.
 */
const KEY = "attn_kiosk_device_v1";

export type KioskDeviceInfo = { academyId: string; deviceId: string | null; deviceName: string | null };

export function readKioskDevice(): KioskDeviceInfo | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<KioskDeviceInfo>;
    if (typeof v.academyId !== "string" || !v.academyId) return null;
    return {
      academyId: v.academyId,
      deviceId: typeof v.deviceId === "string" && v.deviceId ? v.deviceId : null,
      deviceName: typeof v.deviceName === "string" && v.deviceName ? v.deviceName : null,
    };
  } catch {
    return null;
  }
}

export function writeKioskDevice(info: KioskDeviceInfo): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(info));
  } catch {
    /* 저장할 수 없는 브라우저 — 이 세션에서만 동작 */
  }
}

/** 로그아웃·끄기 — 기기 ID·이름만 지우고 학원 ID는 남긴다 */
export function forgetKioskDeviceId(): void {
  const cur = readKioskDevice();
  if (cur) writeKioskDevice({ academyId: cur.academyId, deviceId: null, deviceName: null });
}
