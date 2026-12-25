/**
 * Functions SDK는 함수를 부를 때마다 옵션 없이 `messaging.getToken()`을 불러, 서버에 등록한 FCM 토큰을
 * 지우고 새로 만든다(3-F-1). 호출에 푸시 토큰을 붙일 일이 없으므로 그 조회를 막는다.
 * import 없는 파일로 둔다 — `tests/unit/push-client.test.mjs`가 실제 SDK로 확인한다.
 */
export function muteFunctionsPushToken(functions: object): void {
  const inner = (functions as { contextProvider?: { getMessagingToken?: () => Promise<undefined> } })
    .contextProvider;
  if (inner) inner.getMessagingToken = async () => undefined;
}
