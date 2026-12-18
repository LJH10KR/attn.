/**
 * 3-D 스모크 공용 — 원장이 키오스크 비밀번호를 정하고 한 기기를 로그인시킨다.
 * 반환: `enter()`(이 클라이언트를 키오스크 토큰으로 로그인), `kcall(name, data)`(기기 ID를 붙여 부름), `login`(kioskLogin 응답)
 */
export async function openKioskSession({ call, as, owner, signOut, auth, signInWithCustomToken, academyId, password = "482915" }) {
  await as(owner);
  await call("setKioskPassword", { academyId, password });
  await signOut(auth);
  const login = await call("kioskLogin", { academyId, password });
  return {
    login,
    deviceId: login.deviceId,
    enter: async () => {
      await signOut(auth);
      await signInWithCustomToken(auth, login.customToken);
    },
    kcall: (name, data = {}) => call(name, { deviceId: login.deviceId, ...data }),
  };
}
