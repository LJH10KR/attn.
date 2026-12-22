/**
 * 3-D 교차 검토 X1 — `kioskExit` 동시 요청에도 끄기 비밀번호 추측이 "기기별 5번 → 15분"으로 막히는지.
 * 에뮬레이터 HTTP는 같은 함수를 하나씩 처리해 경합을 못 잡으므로, 빌드된 핸들러(`functions/lib/kiosk.js`)를
 * 한 프로세스에서 `Promise.all`로 동시에 부른다(운영 Cloud Run 인스턴스 하나가 동시 80건을 처리하는 모양).
 * Firestore 에뮬레이터만 있으면 된다 — `npm run test:functions`(앞서 `npm --prefix functions run build`) 안에서 돈다.
 *
 * 고치기 전(f52df19): 요청 수만큼(약 30건) 비밀번호가 검증된다(경합 중단 여부는 실행마다 다름).
 * 고친 뒤: 틀린 비밀번호 동시 30건 + 이어서 잠길 때까지 보내도 검증은 누계 5건 이하, 잠긴 뒤엔 맞는 비밀번호도 거부(검증 0건)되고 기기 등록이 남는다.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(fileURLToPath(new URL("../../functions/package.json", import.meta.url)));
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "demo-attn" });
const { Timestamp } = require("firebase-admin/firestore");
const { kioskExit } = require("./lib/kiosk.js");
const passwordHash = require("./lib/lib/password-hash.js");
const { hashPassword } = passwordHash;

// 비밀번호를 실제로 "검증"한 횟수 — 잠금이 검증 전에 지켜지는지의 직접 지표(경합으로 중단된 요청은 결과 코드만으론 구분이 안 된다)
let verifications = 0;
const realVerify = passwordHash.verifyPassword;
passwordHash.verifyPassword = (...args) => {
  verifications += 1;
  return realVerify(...args);
};

const db = admin.firestore();
const A = "o78_a1";
const PW = "482915";
const D = "11111111-2222-4333-8444-555555555555";
const N = 30;

await db.doc(`academies/${A}`).set({ ownerUid: "owner-x", name: "경합 확인 학원", status: "active" });
await db.doc(`academies/${A}/secrets/kiosk`).set({ passwordHash: await hashPassword(PW), passwordVersion: 1, deviceIds: [D] });
await db.doc(`academies/${A}/kioskDevices/${D}`).set({ name: "키오스크 1", createdAt: Timestamp.now(), lastUsedAt: Timestamp.now() });

const req = (password) => ({
  auth: { uid: `kiosk_${A}`, token: { role: "kiosk", kioskAcademyId: A } },
  data: { deviceId: D, password },
  rawRequest: { headers: {} },
  acceptsStreaming: false,
});

const wrongs = [];
for (let i = 0; wrongs.length < N; i += 1) {
  const pw = String(100000 + ((i * 7919) % 899999));
  if (pw !== PW) wrongs.push(pw);
}
// 1) 틀린 비밀번호만 동시에 N건 — 실행 순서와 상관없는 불변식: 검증은 5건 이하
const settled = await Promise.allSettled(wrongs.map((pw) => kioskExit.run(req(pw))));

const label = (r) => {
  if (r.status === "fulfilled") return "끄기 성공";
  const e = r.reason;
  if (e?.details?.reason === "kiosk_exit_locked") return "잠금 거부";
  if (e?.code === "permission-denied") return "검증됨-틀림";
  return `기타(${e?.code ?? e?.message})`; // 경합으로 중단된 요청 등 — 검증하지 않았다
};
const counts = {};
for (const r of settled) counts[label(r)] = (counts[label(r)] ?? 0) + 1;
console.log(`kioskExit 틀린 비밀번호 동시 ${N}건:`, JSON.stringify(counts), `/ 비밀번호 검증 ${verifications}건`);
assert.ok(verifications <= 5, `비밀번호가 ${verifications}건 검증됨 — 기기별 한도(5)를 넘음`);
assert.ok((counts["검증됨-틀림"] ?? 0) <= 5, `검증된 틀린 시도 ${counts["검증됨-틀림"]}건 — 한도(5)를 넘음`);

// 2) 동시 묶음에서 경합으로 중단된 요청은 시도로 세지 않았으므로, 잠길 때까지 하나씩 더 보낸다 — 누계 검증은 여전히 5건 이하
let locked = false;
for (let i = 0; i < 10 && !locked; i += 1) {
  const pw = wrongs[i];
  await kioskExit.run(req(pw)).then(
    () => assert.fail("틀린 비밀번호로 끄기 성공"),
    (e) => {
      locked = e?.details?.reason === "kiosk_exit_locked";
    },
  );
}
assert.ok(locked, "틀린 시도를 계속하면 잠긴다");
assert.ok(verifications <= 5, `누계 검증 ${verifications}건 — 한도(5)를 넘음`);
const deviceDoc = await db.doc(`academies/${A}/kioskDevices/${D}`).get();
assert.ok(deviceDoc.get("exitLockedUntil")?.toMillis() > Date.now(), "기기 문서에 잠금(15분)이 기록됨");

// 3) 잠긴 뒤에는 맞는 비밀번호도 거부 — 검증하지 않고, 기기 등록은 그대로
const before = verifications;
await assert.rejects(kioskExit.run(req(PW)), (e) => e?.details?.reason === "kiosk_exit_locked");
assert.equal(verifications, before, "잠금 중에는 비밀번호를 검증하지도 않는다");
assert.equal((await db.doc(`academies/${A}/kioskDevices/${D}`).get()).exists, true, "기기 등록이 남아 있다");
assert.deepEqual((await db.doc(`academies/${A}/secrets/kiosk`).get()).get("deviceIds"), [D]);

console.log("kiosk-exit-race.smoke OK");
process.exit(0);
