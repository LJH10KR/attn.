/**
 * 3-F-1 학부모 푸시 스모크 — `npm run test:functions`(Firestore 에뮬레이터만 있으면 됨).
 * 컴파일된 함수·라이브러리를 이 프로세스에서 직접 부르고, FCM은 `messaging().sendEachForMulticast`를 바꿔 끼운다.
 * - 등록: 두 기기, `previousToken`(같은 토큰 갱신 포함), 상한 5, 이 기기만 끄기, 로그아웃은 설정 유지, 옛 앱의 끄기.
 * - 보낸 결과: 성공이면 쓰기 0, 무효면 삭제 + 요약 개수, 일시 오류면 유지, `Urgency`.
 * - 출결 알림: 결과 4가지(sent·no_token·failed·parent_opt_out)와 읽기 횟수(설정 확인~결과 반영 3~5).
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("에뮬레이터가 아님 — 중단");

const requireFn = createRequire(new URL("../../functions/package.json", import.meta.url));
const fadmin = requireFn("firebase-admin");
const firestore = requireFn("firebase-admin/firestore");
const { Timestamp } = firestore;
/* 다른 프로젝트 id — 함께 뜬 함수 에뮬레이터의 학부모 트리거가, Auth 계정 없이 만든 시험 계정의 등록을 지우지 않게 */
fadmin.initializeApp({ projectId: "demo-attn-push" });
const db = fadmin.firestore();
const { syncParentPushSubscription } = requireFn("./lib/push.js");
const { sendParentAppPush } = requireFn("./lib/lib/parent-push.js");
const { sendStudentAttendanceNotificationCore } = requireFn("./lib/attendance-send-core.js");

// ---------- 가짜 FCM ----------
const messaging = fadmin.messaging();
assert.equal(fadmin.messaging(), messaging, "라이브러리가 쓰는 것과 같은 인스턴스여야 함");
let sends = [];
/** 토큰 → "invalid" | "unavailable" (없으면 성공) */
const fcm = new Map();
messaging.sendEachForMulticast = async (message) => {
  sends.push(message);
  const responses = message.tokens.map((t) => {
    const kind = fcm.get(t);
    if (!kind) return { success: true, messageId: "m" };
    const code = kind === "invalid" ? "messaging/registration-token-not-registered" : "messaging/server-unavailable";
    return { success: false, error: { code } };
  });
  const successCount = responses.filter((r) => r.success).length;
  return { responses, successCount, failureCount: responses.length - successCount };
};

const A = "o60_a1";
const tok = (name) => `${name}:`.padEnd(140, "x");
const sync = (uid, data) => syncParentPushSubscription.run({ auth: { uid, token: {} }, data });
const on = (uid, name, previous) =>
  sync(uid, { enabled: true, fcmToken: tok(name), ...(previous ? { previousToken: tok(previous) } : {}) });
const subs = async (uid) => (await db.collection(`users/${uid}/pushSubscriptions`).get()).docs;
const tokens = async (uid) => (await subs(uid)).map((d) => d.get("token").split(":")[0]).sort();
const setting = async (uid) => (await db.doc(`users/${uid}`).get()).get("pushNotificationsEnabled");
const parentDoc = (uid) => db.doc(`academies/${A}/parents/${uid}`);
const summary = async (uid) => {
  const d = await parentDoc(uid).get();
  return [d.get("pushEnabled"), d.get("pushTokenCount")];
};
async function parent(uid) {
  await db.doc(`users/${uid}`).set({ displayName: uid });
  await parentDoc(uid).set({ authUid: uid, status: "active" });
}
/** uid에 닿는 문서들의 갱신 시각 — 무엇이 쓰였는지 비교용 */
async function stamps(uid) {
  const out = {};
  const [user, p, list] = await Promise.all([db.doc(`users/${uid}`).get(), parentDoc(uid).get(), subs(uid)]);
  for (const d of [user, p, ...list]) if (d.exists) out[d.ref.path] = d.updateTime.toMillis() + ":" + d.updateTime.nanoseconds;
  return out;
}
const changed = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);

// ---------- 등록 ----------
await parent("p1");
const first = await on("p1", "phone");
assert.equal(first.docId.length, 48);
assert.equal(first.pushNotificationsEnabled, true);
assert.equal((await db.doc(`users/p1/pushSubscriptions/${first.docId}`).get()).get("token"), tok("phone"));
await on("p1", "pc");
assert.deepEqual(await tokens("p1"), ["pc", "phone"]);
assert.deepEqual(await summary("p1"), [true, 2]);
// 새 앱의 첫 등록은 `previousToken: null`로 간다(함수 직렬화가 undefined를 null로)
await sync("p1", { enabled: true, fcmToken: tok("pc"), previousToken: null });
// 한 기기가 여러 번 켜도 다른 기기는 남음(토큰이 그대로)
for (let i = 0; i < 4; i++) await on("p1", "pc");
assert.deepEqual(await tokens("p1"), ["pc", "phone"]);

// 주 1회 갱신: 같은 토큰 + previousToken이 같아도 방금 쓴 문서가 남음, 쓰기 2~3
const beforeRefresh = await stamps("p1");
await on("p1", "phone", "phone");
assert.deepEqual(await tokens("p1"), ["pc", "phone"], "같은 토큰 갱신이 문서를 지우면 안 됨");
const refreshWrites = changed(beforeRefresh, await stamps("p1"));
assert.ok(refreshWrites.length >= 2 && refreshWrites.length <= 3, `갱신 쓰기 ${refreshWrites}`);
console.log(`주 1회 갱신의 쓰기: ${refreshWrites.length}`);

// 새 토큰 + previousToken → 앞 문서 삭제
await on("p1", "phone2", "phone");
assert.deepEqual(await tokens("p1"), ["pc", "phone2"]);
assert.deepEqual(await summary("p1"), [true, 2]);

// ---------- 끄기 ----------
assert.deepEqual(await sync("p1", { enabled: false, fcmToken: tok("pc"), logout: false }), { ok: true, pushNotificationsEnabled: true });
assert.deepEqual(await tokens("p1"), ["phone2"], "이 기기만");
assert.equal(await setting("p1"), true);
assert.deepEqual(await summary("p1"), [true, 1]);
// 마지막 기기 로그아웃 — 설정은 그대로
assert.deepEqual(await sync("p1", { enabled: false, fcmToken: tok("phone2"), logout: true }), { ok: true, pushNotificationsEnabled: true });
assert.deepEqual(await tokens("p1"), []);
assert.equal(await setting("p1"), true);
assert.deepEqual(await summary("p1"), [true, 0]);
// 설정에서 마지막 기기를 끔 — 계정 설정도 끔
await on("p1", "phone");
assert.deepEqual(await sync("p1", { enabled: false, fcmToken: tok("phone"), logout: false }), { ok: true, pushNotificationsEnabled: false });
assert.equal(await setting("p1"), false);
assert.deepEqual(await summary("p1"), [false, 0]);
// 옛 앱(토큰 없음) — 모두 지우고 끔
await on("p1", "phone");
await on("p1", "pc");
assert.deepEqual(await sync("p1", { enabled: false }), { ok: true, pushNotificationsEnabled: false });
assert.deepEqual(await tokens("p1"), []);
assert.equal(await setting("p1"), false);
assert.deepEqual(await summary("p1"), [false, 0]);
// users 문서가 없으면 끄기가 만들지 않음
for (const data of [{ enabled: false }, { enabled: false, fcmToken: tok("z"), logout: true }]) {
  assert.deepEqual(await sync("ghost", data), { ok: true, pushNotificationsEnabled: false });
  assert.equal((await db.doc("users/ghost").get()).exists, false);
}

// 상한 5 — 가장 오래전에 등록한 것부터(나이로는 지우지 않음)
await parent("p2");
const old = Timestamp.fromMillis(Date.now() - 90 * 24 * 60 * 60 * 1000);
await on("p2", "d1");
await (await subs("p2"))[0].ref.update({ updatedAt: old });
for (const n of ["d2", "d3", "d4", "d5"]) await on("p2", n);
assert.deepEqual(await tokens("p2"), ["d1", "d2", "d3", "d4", "d5"], "90일 된 것도 상한 안이면 남음");
await on("p2", "d6");
assert.deepEqual(await tokens("p2"), ["d2", "d3", "d4", "d5", "d6"]);
assert.deepEqual(await summary("p2"), [true, 5]);

// ---------- 보낸 결과 ----------
const push = (uid) => sendParentAppPush(db, uid, { body: "b", type: "notice", url: "/parent/notices", academyId: A });
await parent("p3");
await on("p3", "a");
await on("p3", "b");
let before = await stamps("p3");
sends = [];
assert.deepEqual(await push("p3"), { sent: 2, failed: 0, skip: null });
assert.deepEqual(changed(before, await stamps("p3")), [], "성공이면 쓰기 0");
assert.deepEqual(sends[0].webpush, { headers: { Urgency: "high" } });
assert.equal(sends[0].data.recipientUid, "p3");
assert.equal(sends[0].data.appBadgeCount, "0");

fcm.set(tok("b"), "unavailable");
assert.deepEqual(await push("p3"), { sent: 1, failed: 1, skip: null });
assert.deepEqual(await tokens("p3"), ["a", "b"], "일시 오류는 유지");
assert.deepEqual(changed(before, await stamps("p3")), []);

fcm.set(tok("b"), "invalid"); // 방금 등록한 것이라도 바로 지움(유예 없음)
assert.deepEqual(await push("p3"), { sent: 1, failed: 0, skip: null });
assert.deepEqual(await tokens("p3"), ["a"]);
assert.deepEqual(await summary("p3"), [true, 1]);
assert.equal(await setting("p3"), true);

// 학원 요약 문서가 없어도(직원 계정 등) 무효 문서는 지워지고 결과는 그대로
await db.doc("users/np").set({ pushNotificationsEnabled: true });
await on("np", "gone");
fcm.set(tok("gone"), "invalid");
assert.deepEqual(await push("np"), { sent: 0, failed: 0, skip: "no_token" });
assert.deepEqual(await tokens("np"), []);

// ---------- 출결 알림 ----------
let studentSeq = 0;
const notify = async (parentUids) => {
  studentSeq += 1;
  return sendStudentAttendanceNotificationCore(db, {
    academyId: A,
    studentId: `s${studentSeq}`,
    kind: "present",
    sender: { role: "owner", actorUid: "owner60", source: "academy_dashboard" },
    studentData: { name: "학생", parentUids },
    body: "등원했어요",
    notify: { context: "arrival" },
    limit: "daily_change",
    date: "2026-12-26",
  });
};

await parent("r1");
await on("r1", "r1a");
sends = [];
assert.deepEqual(await notify(["r1"]), { ok: true, sent: 1, failureCount: 0 });
assert.equal(sends[0].data.url, "/parent");
assert.equal(sends[0].data.type, "attendance");
assert.equal(sends[0].data.status, "present");
assert.equal(sends[0].data.appBadgeCount, "1", "방금 만든 벨까지 센 수");
fcm.set(tok("r1a"), "unavailable");
assert.deepEqual(await notify(["r1"]), { ok: true, sent: 0, reason: "failed", failureCount: 1 });
fcm.set(tok("r1a"), "invalid");
assert.deepEqual(await notify(["r1"]), { ok: true, sent: 0, reason: "no_token", failureCount: 0 }, "모두 죽어 있었음");
assert.deepEqual(await tokens("r1"), []);
assert.deepEqual(await notify(["r1"]), { ok: true, sent: 0, reason: "no_token", failureCount: 0 }, "등록 없음");
await db.doc("users/r1").update({ pushNotificationsEnabled: false });
assert.deepEqual(await notify(["r1"]), { ok: true, sent: 0, reason: "parent_opt_out", failureCount: 0 });
// 보호자 둘 — 한 명이라도 받으면 sent
await parent("r2");
await on("r2", "r2a");
assert.deepEqual(await notify(["r1", "r2"]), { ok: true, sent: 1, failureCount: 0 });

// ---------- 읽기 횟수: 설정 확인 ~ 결과 반영(벨·알림 기록·학원 알림 설정·하루 횟수·보호자 확인은 뺌) ----------
let reads = 0;
const counting = (proto, weigh) => {
  const original = proto.get;
  proto.get = async function (...args) {
    const snap = await original.apply(this, args);
    reads += weigh(snap);
    return snap;
  };
  return () => (proto.get = original);
};
const restore = [
  counting(firestore.DocumentReference.prototype, () => 1),
  counting(firestore.Query.prototype, (s) => Math.max(1, s.size)),
  counting(Object.getPrototypeOf(db.collection("x").count()), () => 1),
];
await parent("m1");
for (const n of [1, 2, 3]) {
  await on("m1", `m${n}`);
  const stampBefore = await stamps("m1");
  reads = 0;
  assert.deepEqual(await push("m1"), { sent: n, failed: 0, skip: null });
  const sendReads = reads;
  assert.equal(sendReads, 2 + n, `기기 ${n}대 읽기`);
  assert.deepEqual(changed(stampBefore, await stamps("m1")), []);
  console.log(`출결 알림(보호자 1명, 기기 ${n}대): 읽기 ${sendReads}, 쓰기 0`);
}
restore.forEach((r) => r());

console.log("SMOKE OK (push)");
process.exit(0);
