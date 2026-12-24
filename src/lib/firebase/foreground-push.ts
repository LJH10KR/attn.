/**
 * 앱을 켠 상태에서 화면에 전달하는 푸시 종류(`web-push.ts`의 거름) — 학부모 앱 안내 창이 뜨는 것만.
 * `payment_completed`는 지금처럼 거른다(3-E에서 바꾸지 않음).
 */
const FOREGROUND_PUSH_TYPES: readonly string[] = [
  "attendance",
  "tuition_reminder",
  "session_payment_reminder",
  "parent_phone_notice",
  "notice",
];

export function isForegroundPushType(type: string | undefined): boolean {
  return type !== undefined && FOREGROUND_PUSH_TYPES.includes(type);
}
