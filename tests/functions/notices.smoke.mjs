/**
 * 3-E 공지 스모크 — `npm run test:functions` (Auth·Firestore·Functions 에뮬레이터)
 *
 * 순서를 정하는 시험(R2·R4·R7)은 동시에 던지지 않고, 컴파일된 라이브러리의 단계를 따로 부른다:
 * 수신자 계산 → (연결 해제·삭제와 트리거 끝) → 계정별 보내기, 대상 계산 → 원생 삭제 → 게시 커밋.
 * 순서 시험의 공지는 알림 기록 없이 Admin으로 만든다(에뮬레이터 트리거가 먼저 보내지 않게).
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithCustomToken, signInWithEmailAndPassword } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";

// 컴파일된 functions 라이브러리를 functions 쪽 firebase-admin과 함께 쓴다(FieldValue·Timestamp 인스턴스가 같아야 함)
const requireFn = createRequire(new URL("../../functions/package.json", import.meta.url));
const fadmin = requireFn("firebase-admin");
const { FieldValue, Timestamp } = requireFn("firebase-admin/firestore");
const delivery = requireFn("./lib/lib/notice-delivery.js");
const publish = requireFn("./lib/lib/notice-publish.js");
const access = requireFn("./lib/lib/notice-access.js");
const cleanup = requireFn("./lib/lib/notice-cleanup.js");
const rules = requireFn("./lib/lib/notice-rules.js");

const PROJECT = "demo-attn";
fadmin.initializeApp({ projectId: PROJECT });
const db = fadmin.firestore();
const A = "o50_a1";
const B = "o51_a1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, label, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > until) throw new Error(`기다리다 멈춤: ${label}`);
    await sleep(250);
  }
}

// ---------- 계정·기기 ----------
let appSeq = 0;
function device() {
  const app = initializeApp({ projectId: PROJECT, apiKey: "fake" }, `notice-${++appSeq}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  const fns = getFunctions(app, "asia-northeast3");
  connectFunctionsEmulator(fns, "127.0.0.1", 5001);
  return { auth, call: (name, data) => httpsCallable(fns, name)(data).then((r) => r.data) };
}
async function login(key) {
  const email = `${key.toLowerCase()}-50@t.dev`;
  const user = await fadmin.auth().createUser({ email, password: "pass1234", emailVerified: true });
  const d = device();
  await signInWithEmailAndPassword(d.auth, email, "pass1234");
  return { uid: user.uid, call: d.call };
}
const rejects = async (promise, code, pattern, label) => {
  await assert.rejects(
    promise,
    (e) => e.code === `functions/${code}` && (!pattern || pattern.test(e.message)),
    label,
  );
};

// ---------- 학원 준비 ----------
const owner = await login("owner");
const notices = await login("notices");
const logOnly = await login("logonly");
const teacher = await login("teacher");
const teacher2 = await login("teacher2");
const noPerm = await login("noperm");

async function seedStaff(academyId, account, displayName, permissions) {
  await db.doc(`academies/${academyId}/staff/${account.uid}`).set({
    authUid: account.uid, displayName, status: "active", roleId: "x", permissions,
  });
}
await db.doc(`academies/${A}`).set({ ownerUid: owner.uid, name: "공지 학원", status: "active" });
await seedStaff(A, notices, "공지 담당", ["lessons.notices"]);
await seedStaff(A, logOnly, "기록 담당", ["lessons.notificationLog"]);
await seedStaff(A, teacher, "김선생", []);
await seedStaff(A, teacher2, "박선생", []);
await seedStaff(A, noPerm, "권한 없음", []);
const classDoc = (id, name, teacherUids, status = "active") =>
  db.doc(`academies/${A}/classes/${id}`).set({ name, teacherUids, status, schedule: [] });
await classDoc("c1", "가반", [teacher.uid]);
await classDoc("c2", "나반", [teacher2.uid]);
await classDoc("cEnd", "종강반", [teacher.uid], "ended");

const teacherOf = { c1: teacher.uid, c2: teacher2.uid };
/** 연결된 보호자 항목 — 연결 해제 함수는 `guardians[].linkedParentUid`를 본다 */
const links = (parents) => {
  const guardians = parents.map((p, i) => ({
    id: `g_${i}`, relationId: null, name: null, phone: `010-5000-000${i}`, isPrimary: i === 0, linkedParentUid: p.uid,
  }));
  return { guardians, guardianPhones: guardians.map((g) => g.phone.replaceAll("-", "")), parentUids: parents.map((p) => p.uid) };
};
const relink = (studentId, parents) => db.doc(`academies/${A}/students/${studentId}`).update(links(parents));
async function seedStudent(id, { name = id, status = "enrolled", classIds = [], parents = [], academyId = A } = {}) {
  await db.doc(`academies/${academyId}/students/${id}`).set({
    name,
    status,
    classIds,
    teacherUids: classIds.map((c) => teacherOf[c]).filter(Boolean),
    ...links(parents),
  });
}
async function seedParent(account, displayName, { status = "active", academyId = A } = {}) {
  await db.doc(`academies/${academyId}/parents/${account.uid}`).set({ authUid: account.uid, displayName, status });
}
const parentDoc = async (account, academyId = A) =>
  (await db.doc(`academies/${academyId}/parents/${account.uid}`).get()).data();
/** 연결 요약 트리거가 그 값을 맞춤 = 학부모 문서의 `linkedStudentIds`(벨 정리는 그 뒤라 이것만으로는 끝이 아님) */
const linked = async (account, ids, academyId = A) => {
  const want = JSON.stringify([...ids].sort());
  let got = "";
  await waitFor(async () => {
    got = JSON.stringify([...((await parentDoc(account, academyId))?.linkedStudentIds ?? [])].sort());
    return got === want;
  }, `linkedStudentIds ${want}`).catch((e) => {
    throw new Error(`${e.message} (지금 ${got})`);
  });
};

const p1 = await login("p1");
const p2 = await login("p2");
const p3 = await login("p3");
const p4 = await login("p4");
const pOff = await login("poff");
for (const [p, n] of [[p1, "엄마1"], [p2, "아빠1"], [p3, "엄마3"], [p4, "엄마4"]]) await seedParent(p, n);
await seedParent(pOff, "비활성", { status: "inactive" });
await seedStudent("s1", { name: "하나", classIds: ["c1", "c2"], parents: [p1, p2] });
await seedStudent("s2", { name: "두리", classIds: ["c2"], parents: [p1] });
await seedStudent("s3", { name: "휴원이", status: "on_leave", classIds: ["c1"], parents: [p3] });
await seedStudent("s4", { name: "넷째", parents: [p4, pOff] });
await seedStudent("s5", { name: "미연결", classIds: ["c1"] });
await seedStudent("s6", { name: "퇴원이", status: "withdrawn", classIds: ["c1"] });
await linked(p1, ["s1", "s2"]);
await linked(p4, ["s4"]);

/**
 * 연결을 해제하고 **그 해제의** 벨 정리 트리거가 끝날 때까지. 요약(`linkedStudentIds`)은 밀려 있던 시드 트리거가 먼저
 * 맞출 수 있어 신호가 못 된다 — 그 원생의 출결 벨 모양 표시를 두고(ID `zz…`라 공지 벨 뒤에 처리) 지워지기를 기다린다.
 */
async function unlinkAndSettle(account, studentId) {
  const signal = db.doc(`users/${account.uid}/dashboardBellItems/zz-signal-${studentId}`);
  await signal.set({ kind: "arrival", academyId: A, studentId });
  await owner.call("unlinkParentFromStudent", { academyId: A, parentUid: account.uid, studentId });
  await waitFor(async () => !(await signal.get()).exists, `${studentId} 해제 벨 정리`);
}

// ---------- 공용 ----------
const nid = () => `n-${randomUUID().slice(0, 18)}`;
const noticeDoc = async (id, academyId = A) => (await db.doc(`academies/${academyId}/notices/${id}`).get()).data();
const bellRef = (account, id, academyId = A) =>
  db.doc(`users/${account.uid}/dashboardBellItems/notice_${academyId}_${id}`);
const bell = async (account, id, academyId = A) => (await bellRef(account, id, academyId).get()).data();
const receipt = async (account, id, academyId = A) =>
  (await db.doc(`academies/${academyId}/noticeReceipts/${id}_${account.uid}`).get()).data();
const dispatchDoc = async (id, requestId = "publish", academyId = A) =>
  (await db.doc(`academies/${academyId}/noticeDispatches/${id}_${requestId}`).get()).data();
const done = (id, requestId = "publish", academyId = A) =>
  waitFor(async () => Boolean((await dispatchDoc(id, requestId, academyId))?.doneAt), `${id}_${requestId} doneAt`);

/** 게시하고 보내기(트리거)가 끝날 때까지 */
async function post(account, target, { title = "안내", body = "본문", pinned = false, academyId = A } = {}) {
  const noticeId = nid();
  await account.call("publishNotice", { academyId, noticeId, title, body, target, pinned });
  await done(noticeId, "publish", academyId);
  return noticeId;
}
const ALL = { kind: "all" };
const classes = (...classIds) => ({ kind: "class", classIds });
const studentsTarget = (...studentIds) => ({ kind: "student", studentIds });

/** 알림 기록 없이 Admin으로 만든 공지(순서 시험용 — 트리거가 보내지 않음) */
async function seedNotice(studentIds, { title = "순서", kind = "student", classIds = [], pinned = false, academyId = A, at = Date.now() } = {}) {
  const id = nid();
  const now = Timestamp.fromMillis(at);
  await db.doc(`academies/${academyId}/notices/${id}`).set({
    title, body: "본문", targetKind: kind, classIds, classNames: [], includeOnLeave: false,
    recipientStudentIds: studentIds, listKeys: [`author:${owner.uid}`, ...(kind === "all" ? ["all"] : [])], pinned,
    authorUid: owner.uid, authorName: "원장", authorAsAcademy: true,
    publishedAt: now, editedAt: null, notifiedAt: now, seq: 1, lastAlertAt: now, alertDay: "2000-01-01", alertDayCount: 0,
    contentHash: "seed",
  });
  return id;
}
const job = (noticeId, { kind = "publish", seq = 1, tag = "seed" } = {}) => ({
  noticeId, dispatchId: `${noticeId}_${tag}`, seq, kind,
});
const noPush = async () => true;
const deliver = (account, j, push = noPush) => delivery.deliverToAccount(db, A, account.uid, j, push);
const open = (account, noticeId, academyId = A) => account.call("getParentNotice", { academyId, noticeId });
const list = (account, data = {}) => account.call("listParentNotices", data);
const counts = (account, ids) => account.call("getNoticeReadCounts", { academyId: A, noticeIds: ids }).then((r) => r.counts);
/** 시간 제한을 지나간 것처럼 마지막 알림 시각을 앞당김 */
const passHour = (id) =>
  db.doc(`academies/${A}/notices/${id}`).update({ lastAlertAt: Timestamp.fromMillis(Date.now() - 61 * 60_000) });

// ========== 1. 게시 — 대상 계정 ==========
const all1 = await post(owner, ALL, { title: "전체 안내" });
assert.deepEqual((await noticeDoc(all1)).recipientStudentIds, ["s1", "s2", "s4", "s5"], "재원만(휴원·퇴원 제외)");
assert.equal((await dispatchDoc(all1)).sentCount, 3, "p1(형제 합쳐 1)·p2·p4");
assert.equal((await bell(p1, all1)).body, "새 공지사항이 있어요: 전체 안내");
assert.equal((await bell(p1, all1)).href, `/parent/notices?academy=${A}&notice=${all1}`);
assert.deepEqual((await receipt(p1, all1)).studentIds.sort(), ["s1", "s2"]);
assert.ok(await bell(p2, all1));
assert.ok(await bell(p4, all1));
assert.equal(await bell(p3, all1), undefined, "휴원 자녀만 둔 계정은 제외");
assert.equal(await bell(pOff, all1), undefined, "비활성 계정 제외");
const allLeave = await post(owner, { kind: "all", includeOnLeave: true });
assert.ok(await bell(p3, allLeave), "휴원생 포함");
const overlap = await post(owner, classes("c1", "c2"));
assert.deepEqual((await noticeDoc(overlap)).recipientStudentIds, ["s1", "s2", "s5"], "겹치는 반은 한 번씩");
assert.deepEqual((await noticeDoc(overlap)).classNames, ["가반", "나반"]);
await rejects(owner.call("publishNotice", { academyId: A, noticeId: nid(), title: "t", body: "b", target: classes("cEnd") }), "failed-precondition", /종강/);
await rejects(owner.call("publishNotice", { academyId: A, noticeId: nid(), title: "t", body: "b", target: studentsTarget("s6") }), "failed-precondition", /대상 원생이 없어요/);

// ========== 2. 개인별 — 다른 계정에는 없음, 형식 ==========
const solo = await post(owner, studentsTarget("s2"), { title: "두리 안내" });
assert.ok(await bell(p1, solo));
assert.equal(await bell(p2, solo), undefined);
await rejects(open(p2, solo), "not-found", /볼 수 없는 공지/);
assert.equal((await list(p2)).items.some((n) => n.id === solo), false, "다른 학부모의 목록에도 없음");
await rejects(open(p2, nid()), "not-found", /볼 수 없는 공지/, "없는 글과 같은 문구");
for (const [data, pattern] of [
  [{ title: "가".repeat(51) }, /50자/],
  [{ body: "가".repeat(2001) }, /2,000자/],
  [{ target: studentsTarget("s1"), pinned: true }, /고정할 수 없어요/],
  [{ target: studentsTarget("s1/x") }, /올바르지/],
  [{ target: classes("c1/x") }, /올바르지/],
  [{ noticeId: "a/b-cdefgh" }, /올바르지/],
]) {
  await rejects(
    owner.call("publishNotice", { academyId: A, noticeId: nid(), title: "t", body: "b", target: ALL, ...data }),
    "invalid-argument",
    pattern,
  );
}

await rejects(open(pOff, all1), "not-found", /볼 수 없는 공지/, "비활성 계정은 열 수 없음");
assert.equal(await receipt(pOff, all1), undefined);

// ========== 3. 읽음·현황 ==========
const c1n = await post(owner, classes("c1"), { title: "가반 안내" });
assert.deepEqual(await counts(owner, [c1n]), { [c1n]: { read: 0, total: 2, unconnected: 1 } });
const opened = await open(p1, c1n);
assert.equal(opened.notice.body, "본문");
assert.deepEqual(opened.notice.childNames, ["하나"]);
assert.equal(opened.notice.authorName, "공지 학원");
assert.equal(JSON.stringify(opened).includes("s5"), false, "학부모 응답에 다른 원생 ID 없음");
assert.deepEqual(await counts(owner, [c1n]), { [c1n]: { read: 1, total: 2, unconnected: 1 } });
assert.equal(await bell(p1, c1n), undefined, "읽은 계정의 벨만 지움");
assert.ok(await bell(p2, c1n));
const status = (await owner.call("getStaffNotice", { academyId: A, noticeId: c1n, withStatus: true })).status;
assert.deepEqual([status.read, status.total], [1, 2]);
assert.deepEqual(status.unconnected, ["미연결"]);
assert.deepEqual(status.accounts.map((a) => [a.parentName, a.read]).sort(), [["아빠1", false], ["엄마1", true]]);

// ========== 4. 안 읽은 학부모에게 다시 알리기 ==========
await rejects(owner.call("remindUnreadNotice", { academyId: A, noticeId: c1n, requestId: nid() }), "failed-precondition", /1시간/);
await passHour(c1n);
const r1 = nid();
assert.deepEqual(await owner.call("remindUnreadNotice", { academyId: A, noticeId: c1n, requestId: r1 }), { ok: true, targetCount: 1 });
await done(c1n, r1);
assert.equal((await dispatchDoc(c1n, r1)).sentCount, 1);
assert.equal((await bell(p2, c1n)).body, "아직 읽지 않은 공지가 있어요: 가반 안내");
assert.equal(await bell(p1, c1n), undefined, "읽은 계정에는 보내지 않음");
assert.deepEqual(
  await owner.call("remindUnreadNotice", { academyId: A, noticeId: c1n, requestId: r1 }),
  { ok: true, targetCount: 1 },
  "같은 요청 ID는 60분 안이어도 성공",
);
assert.equal((await noticeDoc(c1n)).alertDayCount, 1, "두 번 세지 않음");
await rejects(
  owner.call("updateNotice", { academyId: A, noticeId: c1n, title: "가반 안내", body: "본문", renotify: true, requestId: r1 }),
  "invalid-argument",
  /올바르지/,
  "다시 알리기에 쓴 ID를 수정 알림에 다시 쓰면 거부",
);

// ========== 5. 수정 ==========
await owner.call("updateNotice", { academyId: A, noticeId: c1n, title: "가반 안내(정정)", body: "본문2" });
assert.equal((await receipt(p1, c1n)).readSeq, 1, "알림 없는 수정은 읽음 유지");
assert.equal((await bell(p2, c1n)).body, "아직 읽지 않은 공지가 있어요: 가반 안내(정정)", "남은 벨 제목만 바뀜(종류 유지)");
const u1 = nid();
const renotify = { academyId: A, noticeId: c1n, title: "가반 안내(2차)", body: "본문3", renotify: true, requestId: u1 };
await owner.call("updateNotice", renotify);
await done(c1n, u1);
assert.equal((await bell(p1, c1n)).body, "공지사항이 수정되었어요: 가반 안내(2차)", "읽었던 계정도 다시");
assert.deepEqual(await counts(owner, [c1n]), { [c1n]: { read: 0, total: 2, unconnected: 1 } });
assert.equal((await noticeDoc(c1n)).alertDayCount, 2);
await owner.call("updateNotice", renotify);
assert.equal((await noticeDoc(c1n)).seq, 2, "같은 요청은 한 번만");
await rejects(owner.call("updateNotice", { ...renotify, title: "다른 제목" }), "failed-precondition", /바뀌었어요/);
await passHour(c1n);
const r2 = nid();
await owner.call("remindUnreadNotice", { academyId: A, noticeId: c1n, requestId: r2 });
await done(c1n, r2);
await passHour(c1n);
await rejects(owner.call("remindUnreadNotice", { academyId: A, noticeId: c1n, requestId: nid() }), "resource-exhausted", /하루/);
await rejects(owner.call("updateNotice", { ...renotify, title: "4번째", requestId: nid() }), "resource-exhausted", /하루/);
await open(p1, c1n);
await open(p2, c1n);
await db.doc(`academies/${A}/notices/${c1n}`).update({ alertDayCount: 0 });
await rejects(owner.call("remindUnreadNotice", { academyId: A, noticeId: c1n, requestId: nid() }), "failed-precondition", /안 읽은 학부모가 없어요/);
assert.equal((await noticeDoc(c1n)).alertDayCount, 0, "받을 계정이 없으면 횟수를 쓰지 않음");

// ========== 6. 같은 게시 두 번(R4) ==========
const dup = nid();
const dupData = { academyId: A, noticeId: dup, title: "한 번만", body: "b", target: ALL };
await Promise.all([owner.call("publishNotice", dupData), owner.call("publishNotice", dupData)]);
await done(dup);
await owner.call("publishNotice", dupData);
assert.equal((await db.collection(`academies/${A}/noticeDispatches`).where("noticeId", "==", dup).get()).size, 1);
assert.equal((await dispatchDoc(dup)).sentCount, 3);
await rejects(owner.call("publishNotice", { ...dupData, title: "고친 제목" }), "failed-precondition", /이미 게시된/);
assert.equal((await noticeDoc(dup)).title, "한 번만", "원본 유지");
await rejects(notices.call("publishNotice", dupData), "permission-denied", undefined, "다른 작성자의 같은 ID");

// ========== 7. 고정·나중에 온 원생 ==========
const pins = [];
for (let i = 0; i < 9; i++) pins.push(await seedNotice(["s5"], { kind: "all", pinned: true, title: `고정 ${i}` }));
await db.doc(`academies/${A}/noticeMeta/pins`).set({ ids: [...pins, "n-missing-0000"] });
const tenth = { academyId: A, noticeId: nid(), title: "고정 열번째", body: "b", target: ALL, pinned: true };
await owner.call("publishNotice", tenth);
await done(tenth.noticeId);
assert.equal((await db.doc(`academies/${A}/noticeMeta/pins`).get()).get("ids").length, 10, "없는 글은 빼고 센다");
await owner.call("publishNotice", tenth);
await rejects(owner.call("publishNotice", { ...tenth, noticeId: nid() }), "resource-exhausted", /10개까지/);
await rejects(owner.call("setNoticePinned", { academyId: A, noticeId: all1, pinned: true }), "resource-exhausted", /10개까지/);
await owner.call("setNoticePinned", { academyId: A, noticeId: pins[0], pinned: false });
await owner.call("setNoticePinned", { academyId: A, noticeId: all1, pinned: true });
await rejects(owner.call("setNoticePinned", { academyId: A, noticeId: solo, pinned: true }), "invalid-argument", /개인별/);
for (const id of pins) await cleanup.deleteNoticeCompletely(db, A, id);
await owner.call("setNoticePinned", { academyId: A, noticeId: all1, pinned: false });

const p6 = await login("p6");
await seedParent(p6, "새 학부모");
const pinC1 = await seedNotice(["s5"], { kind: "class", classIds: ["c1"], pinned: true, title: "가반 고정" });
const pinC2 = await seedNotice(["s2"], { kind: "class", classIds: ["c2"], pinned: true, title: "나반 고정(기존)" });
await db.doc(`academies/${A}/noticeMeta/pins`).set({ ids: [tenth.noticeId, pinC1, pinC2] });
await seedStudent("s7", { name: "새 원생", classIds: ["c2"], parents: [p6] });
await linked(p6, ["s7"]);
const late = await list(p6);
assert.deepEqual(
  late.pinned.map((n) => [n.id, n.unread]).sort(),
  [[tenth.noticeId, false], [pinC2, false]].sort(),
  "나중에 온 원생은 고정한 전체·지금 반 글만",
);
await rejects(open(p6, pinC1), "not-found", /볼 수 없는 공지/, "다른 반 고정 글");
assert.equal((await open(p6, pinC2)).notice.targeted, false);
assert.deepEqual(late.items, []);
assert.equal(late.unreadCount, 0);
assert.equal((await open(p6, tenth.noticeId)).notice.targeted, false);
assert.equal(await receipt(p6, tenth.noticeId), undefined, "고정으로 본 것은 읽음 기록 없음");
assert.equal((await counts(owner, [tenth.noticeId]))[tenth.noticeId].total, 3, "현황에도 없음");
await owner.call("setNoticePinned", { academyId: A, noticeId: pinC2, pinned: false });
await rejects(open(p6, pinC2), "not-found", /볼 수 없는 공지/, "고정을 풀면 안 보임");
assert.equal((await list(p6)).pinned.some((n) => n.id === pinC2), false);
for (const id of [pinC1, pinC2]) await cleanup.deleteNoticeCompletely(db, A, id);

// 게시 뒤에 연결된 보호자는 안 읽음으로 나타남
const p7 = await login("p7");
await seedParent(p7, "나중 연결");
await relink("s5", [p7]);
await linked(p7, ["s5"]);
const p7list = await list(p7);
assert.ok(p7list.items.some((n) => n.id === c1n && n.unread), "나중에 연결돼도 대상 원생이면 보임");
assert.equal((await list(p7, { summaryOnly: true })).unreadCount, p7list.unreadCount);
assert.ok(p7list.unreadCount > 0);
assert.deepEqual((await counts(owner, [c1n]))[c1n], { read: 2, total: 3, unconnected: 0 }, "현황에 안 읽음으로 늘어남");
await db.doc(`academies/${A}/parents/${p7.uid}`).update({ status: "inactive" });
await rejects(open(p7, c1n), "not-found", /볼 수 없는 공지/, "비활성이 되면 거부");
assert.deepEqual((await counts(owner, [c1n]))[c1n], { read: 2, total: 2, unconnected: 1 }, "비활성은 현황에서 빠짐");
await db.doc(`academies/${A}/parents/${p7.uid}`).update({ status: "active" });

// ========== 8. 선생님 범위·권한 ==========
const targets = await teacher.call("getNoticeTargets", { academyId: A });
assert.deepEqual(targets.classes.map((c) => c.id), ["c1"]);
assert.deepEqual(targets.students.map((s) => s.id).sort(), ["s1", "s3", "s5"]);
assert.equal(JSON.stringify(targets).includes(p1.uid), false, "보호자 uid는 주지 않음");
assert.equal(targets.students.find((s) => s.id === "s1").parentRefs.length, 2);
const tn = await post(teacher, classes("c1"), { title: "선생님 안내" });
assert.equal((await noticeDoc(tn)).authorName, "김선생");
assert.equal((await noticeDoc(tn)).authorAsAcademy, false);
assert.equal((await open(p2, tn)).notice.authorName, "김선생");
for (const target of [ALL, classes("c2"), classes("c1", "c2"), studentsTarget("s2")]) {
  await rejects(teacher.call("publishNotice", { academyId: A, noticeId: nid(), title: "t", body: "b", target }), "permission-denied");
}
await rejects(teacher.call("publishNotice", { academyId: A, noticeId: nid(), title: "t", body: "b", target: classes("c1"), pinned: true }), "permission-denied");
await rejects(teacher.call("setNoticePinned", { academyId: A, noticeId: tn, pinned: true }), "permission-denied");

const tsolo = await post(teacher, studentsTarget("s1"), { title: "선생님 개인 안내" });
assert.deepEqual((await noticeDoc(tsolo)).recipientStudentIds, ["s1"], "담당 원생에게는 개인별 게시");
assert.equal(typeof (await counts(teacher, [tsolo]))[tsolo].total, "number");

const pinnedOther = await post(owner, classes("c2"), { pinned: true, title: "나반 고정" });
const tlist = await teacher.call("listStaffNotices", { academyId: A });
const tids = [...tlist.pinned, ...tlist.items].map((n) => n.id);
assert.ok(tids.includes(tn) && tids.includes(c1n), "자기 글·담당 반 글");
assert.equal(tids.includes(solo), false, "남의 개인별 글은 없음");
assert.equal(tids.includes(pinnedOther), false, "담당이 아닌 반의 고정 글은 없음");
assert.ok(tlist.pinned.some((n) => n.id === tenth.noticeId), "전체 고정 글은 보임");
assert.equal(tlist.manager, false);
assert.equal(JSON.stringify(tlist).includes("s5"), false, "목록에 대상 원생 ID 없음");
assert.equal(tlist.items.find((n) => n.id === c1n).manageable, false);
assert.equal(tlist.items.find((n) => n.id === c1n).recipientCount, null, "관리할 수 없는 글은 인원도 없음");
assert.equal(tlist.pinned.find((n) => n.id === tenth.noticeId).recipientCount, null);
assert.equal(typeof tlist.items.find((n) => n.id === tn).recipientCount, "number");
assert.deepEqual(Object.keys(await counts(teacher, [tn, c1n, solo, nid()])), [tn], "읽음 수는 관리할 수 있는 글만");
await rejects(counts(teacher, Array.from({ length: 31 }, nid)), "invalid-argument");

// 볼 수는 있으나 관리 불가 → 권한 안내, 볼 수 없는 글 = 없는 글
await rejects(teacher.call("updateNotice", { academyId: A, noticeId: c1n, title: "t", body: "b" }), "permission-denied");
assert.equal((await teacher.call("getStaffNotice", { academyId: A, noticeId: c1n, withStatus: true })).status, null);
for (const id of [solo, nid()]) {
  await rejects(teacher.call("getStaffNotice", { academyId: A, noticeId: id }), "not-found", /볼 수 없는 공지/);
  await rejects(teacher.call("updateNotice", { academyId: A, noticeId: id, title: "t", body: "b" }), "not-found", /볼 수 없는 공지/);
  await rejects(teacher.call("deleteNotice", { academyId: A, noticeId: id }), "not-found", /볼 수 없는 공지/);
}
assert.ok((await noticeDoc(solo)).title);

for (const name of ["getNoticeTargets", "publishNotice"]) {
  await rejects(noPerm.call(name, { academyId: A, noticeId: nid(), title: "t", body: "b", target: classes("c1") }), "permission-denied");
}
assert.deepEqual((await noPerm.call("listStaffNotices", { academyId: A })).items, [], "담당도 권한도 없으면 자기 글만");
await rejects(logOnly.call("publishNotice", { academyId: A, noticeId: nid(), title: "t", body: "b", target: ALL }), "permission-denied");
await rejects(teacher.call("listNoticeDispatches", { academyId: A }), "permission-denied");
await rejects(notices.call("listNoticeDispatches", { academyId: A }), "permission-denied", undefined, "공지 권한만으로는 알림 기록 없음");
await rejects(p1.call("listStaffNotices", { academyId: A }), "permission-denied");

const kiosk = device();
await signInWithCustomToken(
  kiosk.auth,
  await fadmin.auth().createCustomToken(`kiosk_${A}`, { role: "kiosk", kioskAcademyId: A }),
);
for (const name of [
  "getNoticeTargets", "publishNotice", "updateNotice", "remindUnreadNotice", "deleteNotice", "setNoticePinned",
  "listStaffNotices", "getNoticeReadCounts", "getStaffNotice", "listNoticeDispatches", "listParentNotices", "getParentNotice",
]) {
  await rejects(kiosk.call(name, { academyId: A, noticeId: all1 }), "permission-denied", undefined, `키오스크 ${name}`);
}

// 알림 기록 — 개인별 제목은 가림
const log = (await logOnly.call("listNoticeDispatches", { academyId: A })).items;
assert.equal(log.find((x) => x.noticeId === solo).title, "개인별 공지");
assert.equal(log.find((x) => x.noticeId === tn).senderName, "김선생");
assert.equal((await owner.call("listNoticeDispatches", { academyId: A })).items.find((x) => x.noticeId === solo).title, "두리 안내");

// 권한이 빠진 작성자 — 내용은 보이고 관리는 거부
await db.doc(`academies/${A}/classes/c1`).update({ teacherUids: [teacher.uid, notices.uid] });
const mine = await post(notices, ALL, { title: "권한 있을 때" });
await db.doc(`academies/${A}/staff/${notices.uid}`).update({ permissions: [] });
const lost = await notices.call("getStaffNotice", { academyId: A, noticeId: mine, withStatus: true });
assert.equal(lost.status, null);
assert.equal(lost.notice.recipientCount, null, "권한이 빠지면 자기 전체 공지의 인원도 없음");
await rejects(notices.call("updateNotice", { academyId: A, noticeId: mine, title: "t", body: "b" }), "permission-denied");
await rejects(notices.call("remindUnreadNotice", { academyId: A, noticeId: mine, requestId: nid() }), "permission-denied");
await rejects(notices.call("deleteNotice", { academyId: A, noticeId: mine }), "permission-denied");
assert.deepEqual(await counts(notices, [mine]), {});
await db.doc(`academies/${A}/staff/${notices.uid}`).update({ permissions: ["lessons.notices"] });
await db.doc(`academies/${A}/classes/c1`).update({ teacherUids: [teacher.uid] });

await db.doc(`academies/${A}/classes/c1`).update({ teacherUids: [] });
await rejects(teacher.call("updateNotice", { academyId: A, noticeId: tn, title: "t", body: "b" }), "permission-denied", undefined, "담당에서 빠진 뒤 자기 글");
assert.equal((await teacher.call("getStaffNotice", { academyId: A, noticeId: tn, withStatus: true })).status, null);
assert.deepEqual(await counts(teacher, [tn]), {});
await db.doc(`academies/${A}/classes/c1`).update({ teacherUids: [teacher.uid] });

// ========== 9. 순서: 수신자 계산 → 해제·삭제와 트리거 끝 → 계정별 보내기(R2) ==========
const q = await login("q");
const q2 = await login("q2");
await seedParent(q, "순서1");
await seedParent(q2, "순서2");
await seedStudent("t1", { name: "티원", parents: [q, q2] });
await seedStudent("t2", { name: "티투", parents: [q] }); // 대상 아님 — q가 계속 active
await linked(q, ["t1", "t2"]);
await linked(q2, ["t1"]);

const ord1 = await seedNotice(["t1"]);
assert.deepEqual((await delivery.computeRecipients(db, A, ord1)).sort(), [q.uid, q2.uid].sort());
await unlinkAndSettle(q, "t1");
await linked(q, ["t2"]);
assert.equal((await parentDoc(q)).status, "active");
assert.equal(await deliver(q, job(ord1)), false, "해제된 계정에는 보내지 않음");
assert.equal(await bell(q, ord1), undefined);
assert.equal(await receipt(q, ord1), undefined);
assert.equal(await deliver(q2, job(ord1)), true);
assert.ok(await bell(q2, ord1));

// 옛 링크로 열기 — 거부, 읽음 기록 없음, 남아 있던 벨은 지움
await bellRef(q, ord1).set({ kind: "notice", academyId: A, noticeId: ord1, body: "남은 벨" });
await rejects(open(q, ord1), "not-found", /볼 수 없는 공지/);
assert.equal(await receipt(q, ord1), undefined);
assert.equal(await bell(q, ord1), undefined);

// 원생 삭제
await seedStudent("t3", { name: "티쓰리", parents: [q] });
await linked(q, ["t2", "t3"]);
const ord2 = await seedNotice(["t3", "t1"]);
assert.ok((await delivery.computeRecipients(db, A, ord2)).includes(q.uid));
await owner.call("deleteAcademyStudent", { academyId: A, studentId: "t3" });
await linked(q, ["t2"]);
assert.equal(await deliver(q, job(ord2)), false, "지워진 원생의 보호자에게는 보내지 않음");
assert.equal(await receipt(q, ord2), undefined);

// 퇴원(연결은 그대로)
const ord3 = await seedNotice(["t2"]);
assert.deepEqual(await delivery.computeRecipients(db, A, ord3), [q.uid]);
await db.doc(`academies/${A}/students/t2`).update({ status: "withdrawn" });
assert.equal(await deliver(q, job(ord3)), false);
await db.doc(`academies/${A}/students/t2`).update({ status: "enrolled" });

// ========== 10. 한 계정 오류 — 나머지는 도착, 다시 돌리면 남은 계정만 ==========
const err = await seedNotice(["s1", "s4"], { kind: "all" });
const uids = await delivery.computeRecipients(db, A, err);
assert.deepEqual([...uids].sort(), [p1.uid, p2.uid, p4.uid].sort());
const pushed = [];
const countingPush = async (_db, uid) => {
  pushed.push(uid);
  return true;
};
await assert.rejects(
  delivery.sendToRecipients(db, A, uids, job(err), (d, a, uid, j) => {
    if (uid === p2.uid) throw Object.assign(new Error("일시 오류"), { code: 14 });
    return delivery.deliverToAccount(d, a, uid, j, countingPush);
  }),
  /일시 오류/,
);
assert.deepEqual([...pushed].sort(), [p1.uid, p4.uid].sort());
assert.equal(await bell(p2, err), undefined);
await delivery.sendToRecipients(db, A, uids, job(err), (d, a, uid, j) => delivery.deliverToAccount(d, a, uid, j, countingPush));
assert.deepEqual([...pushed].sort(), [p1.uid, p2.uid, p4.uid].sort(), "계정마다 한 번씩만");

// 같은 알림 기록을 다시 실행해도 보내지 않음, 1시간 넘은 이벤트는 실패 표시
const manual = db.doc(`academies/${A}/noticeDispatches/${err}_manual-0001`);
await manual.set({ noticeId: err, kind: "publish", seq: 1, doneAt: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp() });
await sleep(4000); // 생성 트리거가 doneAt을 보고 끝날 때까지
await manual.update({ doneAt: FieldValue.delete() });
let delivered = 0;
const counting = (d, a, uid, j) => delivery.deliverToAccount(d, a, uid, j, async () => ((delivered += 1), true));
await delivery.runNoticeDispatch(db, A, `${err}_manual-0001`, 1000, counting);
assert.equal(delivered, 3);
await delivery.runNoticeDispatch(db, A, `${err}_manual-0001`, 1000, counting);
await manual.update({ doneAt: FieldValue.delete() });
await delivery.runNoticeDispatch(db, A, `${err}_manual-0001`, 1000, counting);
assert.equal(delivered, 3, "sentDispatchIds로 건너뜀");
await manual.update({ doneAt: FieldValue.delete() });
await delivery.runNoticeDispatch(db, A, `${err}_manual-0001`, 2 * 60 * 60_000, counting);
assert.ok((await manual.get()).get("failedAt"));
assert.equal((await manual.get()).get("doneAt"), undefined);

// ========== 11. 다시 알림과 열기가 겹쳐도 — 새 seq가 안 읽음이면 벨이 남음 ==========
for (let i = 0; i < 5; i++) {
  const id = await seedNotice(["t2"]);
  await deliver(q, job(id));
  const ref = db.doc(`academies/${A}/notices/${id}`);
  const bump = ref.update({ seq: 2 }).then(() => deliver(q, job(id, { kind: "renotify", seq: 2, tag: "again" })));
  await Promise.all([bump, open(q, id)]);
  const read = (await receipt(q, id)).readSeq;
  if (read !== 2) assert.ok(await bell(q, id), "안 읽었으면 벨이 있어야 함");
}

// ========== 12. 개인별 게시 — 대상 계산 뒤 원생이 지워지면 거부 ==========
await seedStudent("t4", { name: "티포" });
const actor = await access.loadNoticeActor(db, A, owner.uid);
const target = rules.parseNoticeTarget(studentsTarget("t4"));
const resolved = await publish.resolvePublishTarget(db, A, target);
await db.doc(`academies/${A}/students/t4`).delete();
const gone = nid();
await assert.rejects(
  publish.commitNotice(db, A, actor, { noticeId: gone, title: "t", body: "b", target, pinned: false, contentHash: "h" }, resolved),
  /대상 원생이 없어요/,
);
assert.equal(await noticeDoc(gone), undefined);
assert.equal(await dispatchDoc(gone), undefined);

// ========== 13. 원생 삭제 — 개인별 대상에서 빠지고, 비면 글째 ==========
const r = await login("r");
await seedParent(r, "형제 부모");
await seedStudent("u1", { name: "유일", parents: [r] });
await seedStudent("u2", { name: "유이" });
await seedStudent("u3", { name: "유삼" });
await linked(r, ["u1"]);
const trio = await post(owner, studentsTarget("u1", "u2", "u3"), { title: "세 명" });
assert.equal(JSON.stringify(await open(r, trio)).includes("유이"), false, "응답에 다른 대상 이름 없음");
await relink("u2", [r]); // 보낸 뒤 연결된 형제
await linked(r, ["u1", "u2"]);
await db.doc(`academies/${A}/attendanceNotifications/an-u1`).set({ studentId: "u1", studentName: "유일" });
for (const sid of ["u1", "u2"]) {
  await db.doc(`users/${r.uid}/dashboardBellItems/att-${sid}`).set({
    kind: "arrival", academyId: A, studentId: sid, studentName: sid === "u1" ? "유일" : "유이",
  });
}
await owner.call("deleteAcademyStudent", { academyId: A, studentId: "u1" });
assert.deepEqual((await noticeDoc(trio)).recipientStudentIds, ["u2", "u3"]);
assert.equal((await db.doc(`academies/${A}/attendanceNotifications/an-u1`).get()).exists, false);
const kept = await receipt(r, trio);
assert.deepEqual(kept.studentIds, ["u2"], "지금 대상인 형제로 바꿔 남김");
assert.equal(kept.readSeq, 1, "읽음 유지");
await waitFor(async () => !(await db.doc(`users/${r.uid}/dashboardBellItems/att-u1`).get()).exists, "지운 원생의 출결 벨");
assert.equal((await db.doc(`users/${r.uid}/dashboardBellItems/att-u2`).get()).exists, true, "형제 것은 남음");
const leftovers = JSON.stringify([
  await noticeDoc(trio),
  ...(await db.collection(`academies/${A}/noticeReceipts`).where("noticeId", "==", trio).get()).docs.map((d) => d.data()),
  ...(await db.collection(`academies/${A}/noticeDispatches`).where("noticeId", "==", trio).get()).docs.map((d) => d.data()),
  ...(await db.collection(`users/${r.uid}/dashboardBellItems`).get()).docs.map((d) => d.data()),
]);
for (const word of ['"u1"', "유일"]) assert.equal(leftovers.includes(word), false, `지운 원생(${word})이 남지 않음`);
const trioItem = (await owner.call("listStaffNotices", { academyId: A })).items.find((n) => n.id === trio);
assert.equal(trioItem.recipientCount, 2);
await owner.call("deleteAcademyStudent", { academyId: A, studentId: "u2" });
assert.equal(await receipt(r, trio), undefined);
await owner.call("deleteAcademyStudent", { academyId: A, studentId: "u3" });
assert.equal(await noticeDoc(trio), undefined, "대상이 비면 개인별 글은 지움");
assert.equal((await db.collection(`academies/${A}/noticeReceipts`).where("noticeId", "==", trio).get()).size, 0);

// 첫 번째 빼기와 원생 문서 삭제 사이에 게시된 개인별 글 — 두 번째 빼기가 지움
await seedStudent("x1", { name: "사이" });
await cleanup.removeStudentFromNotices(db, A, "x1");
const between = await seedNotice(["x1"]);
await db.doc(`academies/${A}/students/x1`).delete();
await cleanup.removeStudentFromNotices(db, A, "x1");
assert.equal(await noticeDoc(between), undefined);

// ========== 14. 연결 해제 뒤 벨(R7) ==========
const v = await login("v");
await seedParent(v, "해제 시험");
await seedStudent("v1", { name: "브이1", parents: [v] });
await seedStudent("v2", { name: "브이2", parents: [v] });
await seedStudent("v3", { name: "브이3", parents: [v] }); // 대상 아님 — 계정 유지
await linked(v, ["v1", "v2", "v3"]);
const attBell = (sid) => db.doc(`users/${v.uid}/dashboardBellItems/att-${sid}`);
for (const sid of ["v1", "v2"]) await attBell(sid).set({ kind: "arrival", academyId: A, studentId: sid });
const both = await seedNotice(["v1", "v2"]);
await deliver(v, job(both));
await unlinkAndSettle(v, "v1");
assert.ok(await bell(v, both), "대상 형제가 남으면 공지 벨 유지");
assert.equal((await attBell("v1").get()).exists, false, "해제한 원생의 출결 벨은 지움");
assert.equal((await attBell("v2").get()).exists, true, "형제 것은 남음");
// 해제 직후 다시 연결 — 늦게 처리되는 해제 이벤트가 와도 남음
await cleanup.cleanupBellsAfterUnlink(db, A, "v2", [v.uid]);
assert.ok(await bell(v, both));
assert.equal((await attBell("v2").get()).exists, true);
await unlinkAndSettle(v, "v2");
await linked(v, ["v3"]);
assert.equal(await bell(v, both), undefined, "마지막 대상 자녀가 해제되면 지움");
assert.deepEqual((await counts(owner, [both]))[both], { read: 0, total: 0, unconnected: 2 }, "해제하면 현황에서 빠짐");
await rejects(open(v, both), "not-found", /볼 수 없는 공지/, "해제 뒤 상세 거부");
assert.equal((await attBell("v2").get()).exists, false);
// 나중에 연결된 형제(기록의 studentIds에 없음)가 남으면 유지
await relink("v1", [v]);
await linked(v, ["v1", "v3"]);
const later = await seedNotice(["v1", "v2"]);
await deliver(v, job(later));
await relink("v2", [v]);
await linked(v, ["v1", "v2", "v3"]);
await unlinkAndSettle(v, "v1");
assert.ok(await bell(v, later), "나중에 연결된 형제가 대상이면 남음");

// 출결 벨이 많아도(400개씩 두 묶음) 해제한 원생 것만 모두 지움 — 형제 것은 남음
await relink("v1", [v]);
await linked(v, ["v1", "v2", "v3"]);
const bellsFor = async (sid) =>
  (await db.collection(`users/${v.uid}/dashboardBellItems`).where("studentId", "==", sid).get()).size;
const many1 = db.batch();
for (let i = 0; i < 401; i++) {
  many1.set(db.doc(`users/${v.uid}/dashboardBellItems/many-v1-${i}`), { kind: "arrival", academyId: A, studentId: "v1" });
}
await many1.commit();
for (let i = 0; i < 30; i++) {
  await db.doc(`users/${v.uid}/dashboardBellItems/many-v2-${i}`).set({ kind: "departure", academyId: A, studentId: "v2" });
}
const keptV2 = await bellsFor("v2");
assert.ok(keptV2 >= 30);
await unlinkAndSettle(v, "v1");
await waitFor(async () => (await bellsFor("v1")) === 0, "해제한 원생의 출결 벨 전부");
assert.equal(await bellsFor("v2"), keptV2, "형제의 출결 벨은 그대로");

// ========== 15. 알림 없는 제목 수정 — 벨 종류별 문구, 지운 벨은 되살리지 않음(R8) ==========
const three = await seedNotice(["s1", "s4"], { kind: "all", title: "옛 제목" });
await deliver(p1, job(three));
await deliver(p2, job(three, { kind: "remind", tag: "rm" }));
await deliver(p4, job(three, { kind: "renotify", tag: "rn" }));
const extra = await seedNotice(["s1"], { title: "벨 지움" });
await deliver(p1, job(extra));
await bellRef(p1, extra).delete();
const createdAt = (await bell(p1, three)).createdAt;
await owner.call("updateNotice", { academyId: A, noticeId: three, title: "새 제목", body: "본문" });
assert.equal((await bell(p1, three)).body, "새 공지사항이 있어요: 새 제목");
assert.equal((await bell(p2, three)).body, "아직 읽지 않은 공지가 있어요: 새 제목");
assert.equal((await bell(p4, three)).body, "공지사항이 수정되었어요: 새 제목");
assert.ok((await bell(p1, three)).createdAt.isEqual(createdAt), "createdAt 유지");
await owner.call("updateNotice", { academyId: A, noticeId: extra, title: "또 고침", body: "본문" });
assert.equal(await bell(p1, extra), undefined);

// ========== 16. 삭제 중·삭제 ==========
const del = await post(owner, ALL, { title: "지울 공지" });
await db.doc(`academies/${A}/notices/${del}`).update({ deletingAt: FieldValue.serverTimestamp() });
assert.equal((await list(p1)).items.some((n) => n.id === del), false, "삭제 중은 학부모에게 안 보임");
await rejects(open(p1, del), "not-found", /볼 수 없는 공지/);
assert.equal(await bell(p1, del), undefined);
assert.equal((await owner.call("listStaffNotices", { academyId: A })).items.find((n) => n.id === del).deleting, true);
assert.equal((await teacher.call("listStaffNotices", { academyId: A })).items.some((n) => n.id === del), false);
await rejects(owner.call("updateNotice", { academyId: A, noticeId: del, title: "t", body: "b" }), "failed-precondition", /삭제 중/);
await rejects(owner.call("setNoticePinned", { academyId: A, noticeId: del, pinned: true }), "failed-precondition", /삭제 중/);
await rejects(owner.call("remindUnreadNotice", { academyId: A, noticeId: del, requestId: nid() }), "failed-precondition", /삭제 중/);
await owner.call("deleteNotice", { academyId: A, noticeId: del });
assert.equal(await noticeDoc(del), undefined);
await rejects(open(p2, del), "not-found", /볼 수 없는 공지/, "지운 뒤 옛 링크");
assert.equal((await list(p2)).items.some((n) => n.id === del), false);
assert.equal(await bell(p2, del), undefined);
assert.equal(await receipt(p2, del), undefined);
await rejects(
  owner.call("publishNotice", { academyId: A, noticeId: del, title: "지울 공지", body: "본문", target: ALL }),
  "failed-precondition",
  /이미 게시된/,
  "지운 글은 같은 ID로 되살리지 않음",
);
const delLine = (await owner.call("listNoticeDispatches", { academyId: A })).items.find((x) => x.noticeId === del);
assert.deepEqual([delLine.title, delLine.deleted], ["삭제된 공지", true]);
const dispatchJson = JSON.stringify(
  (await db.collection(`academies/${A}/noticeDispatches`).get()).docs.map((d) => d.data()),
);
for (const word of ["지울 공지", "두리", "하나", p1.uid, p2.uid]) {
  assert.equal(dispatchJson.includes(word), false, `알림 기록에 ${word} 없음`);
}

// ========== 17. 페이지 — 학부모·선생님 ==========
const w = await login("w");
await seedParent(w, "페이지");
await seedStudent("w1", { name: "더블유", parents: [w] });
await linked(w, ["w1"]);
const base = Date.now() - 1_000_000;
const many = [];
for (let i = 0; i < 25; i++) many.push(await seedNotice(["w1"], { at: base + Math.floor(i / 2) }));
const first = await list(w);
assert.equal(first.items.length, 20);
assert.ok(first.nextCursor);
const second = await list(w, { cursor: first.nextCursor });
assert.deepEqual([...first.items, ...second.items].map((n) => n.id).filter((id) => many.includes(id)).sort(), [...many].sort());
assert.equal(new Set([...first.items, ...second.items].map((n) => n.id)).size, first.items.length + second.items.length, "겹침 없음");
assert.equal(second.nextCursor, null);
const tFirst = await teacher.call("listStaffNotices", { academyId: A });
if (tFirst.nextCursor) {
  const tSecond = await teacher.call("listStaffNotices", { academyId: A, cursor: tFirst.nextCursor });
  const ids = [...tFirst.items, ...tSecond.items].map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length);
}

// ========== 18. 학부모 계정 삭제(R3) ==========
const z = await login("z");
await seedParent(z, "탈퇴");
await seedStudent("z1", { name: "지원", parents: [z] });
await linked(z, ["z1"]);
const zn = await seedNotice(["z1"]);
await deliver(z, job(zn));
await db.doc(`users/${z.uid}/dashboardBellItems/att-z`).set({ kind: "arrival", academyId: A, studentId: "z1" });
await db.doc(`users/${z.uid}/dashboardBellItems/other`).set({ kind: "arrival", academyId: "o99_a1", studentId: "x" });
await db.doc(`academies/o99_a1/parents/${z.uid}`).set({ authUid: z.uid, status: "active" }); // 다른 학원 소속 — 계정 유지
await owner.call("deleteParentAccount", { academyId: A, parentUid: z.uid });
assert.equal(await receipt(z, zn), undefined);
assert.deepEqual(
  (await db.collection(`users/${z.uid}/dashboardBellItems`).get()).docs.map((d) => d.id),
  ["other"],
  "이 학원 벨만 모두 지움",
);
await rejects(open(z, zn), "not-found", /볼 수 없는 공지/);
assert.equal(await receipt(z, zn), undefined, "삭제 뒤 열기는 기록을 만들지 않음");

// 본인 탈퇴(withdrawAccount)도 열람 기록·벨이 남지 않음
const y = await login("y");
await seedParent(y, "본인 탈퇴");
await seedStudent("y1", { name: "와이", parents: [y] });
await linked(y, ["y1"]);
const yn = await seedNotice(["y1"]);
await deliver(y, job(yn));
assert.ok(await receipt(y, yn));
assert.deepEqual((await counts(owner, [yn]))[yn], { read: 0, total: 1, unconnected: 0 });
await y.call("withdrawAccount", {});
assert.equal(await receipt(y, yn), undefined);
assert.equal((await db.collection(`users/${y.uid}/dashboardBellItems`).get()).size, 0);
assert.deepEqual((await counts(owner, [yn]))[yn], { read: 0, total: 0, unconnected: 1 });

// ========== 19. 학원 삭제 — 남는 계정의 벨(R3), 두 학원 합치기 ==========
const ownerB = await login("ownerb");
await db.doc(`academies/${B}`).set({ ownerUid: ownerB.uid, name: "둘째 학원", status: "active" });
await seedParent(p1, "엄마1", { academyId: B });
await seedStudent("b1", { name: "둘째 원생", parents: [p1], academyId: B });
await seedStaff(B, teacher, "김선생", []);
await linked(p1, ["b1"], B);
const bn = await post(ownerB, ALL, { title: "둘째 안내", academyId: B });
const merged = await list(p1);
assert.ok(merged.items.some((n) => n.academyId === B && n.id === bn), "두 학원 공지를 합쳐 보여 줌");
assert.ok(merged.items.some((n) => n.academyId === A));
assert.equal(merged.items[0].id, bn, "알린 시각 순");
await db.doc(`users/${p1.uid}/dashboardBellItems/att-b`).set({ kind: "arrival", academyId: B, studentId: "b1" });
await db.doc(`users/${teacher.uid}/dashboardBellItems/att-b`).set({ kind: "arrival", academyId: B });
await db.doc(`users/${p1.uid}/dashboardBellItems/att-a`).set({ kind: "arrival", academyId: A, studentId: "s1" });
const bellsOf = async (account, academyId) =>
  (await db.collection(`users/${account.uid}/dashboardBellItems`).where("academyId", "==", academyId).get()).size;
const beforeA = await bellsOf(p1, A);
assert.ok((await bellsOf(p1, B)) >= 2);
const admin = await login("siteadmin");
await fadmin.auth().setCustomUserClaims(admin.uid, { admin: true });
const adminDev = device();
await signInWithEmailAndPassword(adminDev.auth, "siteadmin-50@t.dev", "pass1234");
await adminDev.call("adminDeleteAcademyCascade", { academyId: B });
for (const name of ["notices", "noticeReceipts", "noticeDispatches", "noticeMeta"]) {
  assert.equal((await db.collection(`academies/${B}/${name}`).get()).size, 0, `지운 학원의 ${name} 0`);
}
assert.equal(await bellsOf(p1, B), 0, "지운 학원의 벨 0(공지·출결)");
assert.equal(await bellsOf(teacher, B), 0);
assert.equal(await bellsOf(p1, A), beforeA, "다른 학원 벨은 그대로");
assert.equal((await list(p1)).items.some((n) => n.academyId === B), false);

console.log("notices smoke OK");
process.exit(0);
