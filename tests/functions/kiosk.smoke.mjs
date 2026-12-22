/**
 * 3-D 키오스크 스모크 — `npm run test:functions` (Auth·Firestore·Functions 에뮬레이터)
 * 로그인(실패 문구 하나·학원 ID 정리·잠금)·기기 3대(재로그인 자리 재사용·동시 로그인·기기별 로그아웃·끄기·비밀번호 변경 → 전체 로그아웃)·
 * 찾기 목록·번호 찾기(오입력 5번 → 30초)·D8 분기 8칸(등원·하원 알림·기록의 기기 이름)·출첵번호(발급·재발급 권한·반납·채우기·동시 채우기)·
 * 학부모 응답·키오스크 토큰으로 다른 함수 거부·고아 보고를 확인한다.
 */
import assert from "node:assert/strict";
import { initializeApp as initAdmin } from "firebase-admin/app";
import { getAuth as adminAuth } from "firebase-admin/auth";
import { getFirestore as adminDb, Timestamp } from "firebase-admin/firestore";
import { initializeApp } from "firebase/app";
import {
  connectAuthEmulator,
  EmailAuthProvider,
  getAuth,
  linkWithCredential,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  signOut,
} from "firebase/auth";
import { connectFirestoreEmulator, doc as clientDoc, getDoc as clientGetDoc, getFirestore as clientDb, setDoc as clientSetDoc } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";

const PROJECT = "demo-attn";
initAdmin({ projectId: PROJECT });
const db = adminDb();
const A = "o9_a5";
const B = "o9_a6";
const PW = "482915";
const FAIL = "학원 ID 또는 비밀번호가 맞지 않습니다.";

const mkUser = (email, extra = {}) => adminAuth().createUser({ email, password: "pass1234", emailVerified: true, ...extra });
const owner = await mkUser("owner-k@t.dev");
const ownerB = await mkUser("owner-kb@t.dev");
const general = await mkUser("k-general@t.dev");
const attStaff = await mkUser("k-att@t.dev");
const teacher = await mkUser("k-teacher@t.dev");
const parent = await mkUser("k-parent@t.dev");
const adminUser = await mkUser("k-admin@t.dev");
await adminAuth().setCustomUserClaims(adminUser.uid, { admin: true });

await db.doc(`academies/${A}`).set({ ownerUid: owner.uid, name: "키오스크 학원", status: "active" });
await db.doc(`academies/${B}`).set({ ownerUid: ownerB.uid, name: "다른 학원", status: "active" });
const staff = (u, permissions, acad = A) =>
  db.doc(`academies/${acad}/staff/${u.uid}`).set({
    authUid: u.uid, displayName: u.email, status: "active", roleId: "x", permissions, employmentStatus: "employed",
  });
await staff(general, ["settings.general"]);
await staff(attStaff, ["lessons.attendance"]);
await staff(teacher, []);
await db.doc(`academies/${A}/parents/${parent.uid}`).set({ authUid: parent.uid, displayName: "학부모", status: "active" });

const student = (id, extra = {}) =>
  db.doc(`academies/${A}/students/${id}`).set({
    name: id.toUpperCase(), status: "enrolled", grade: "e3", gradeYear: new Date().getFullYear(), guardians: [], guardianPhones: [],
    parentUids: [], classIds: [], teacherUids: [], ...extra,
  });
await student("s1", {
  name: "김하나", phone: "010-1111-2222", parentUids: [parent.uid],
  guardians: [{ id: "g1", relationId: "mother", name: "이엄마", phone: "010-3333-4444", isPrimary: true, linkedParentUid: null }],
});
await student("s2", { name: "김하나", guardians: [{ id: "g2", relationId: "father", name: "박아빠", phone: "010-5555-6666", isPrimary: true, linkedParentUid: null }] });
await student("s3", { name: "휴원생", status: "on_leave", parentUids: [parent.uid] });
await student("s4", { name: "처음등원", parentUids: [parent.uid] });
await student("s5", { name: "미등원생", parentUids: [parent.uid] });
await student("s6", { name: "하원생", parentUids: [parent.uid] });
await student("s7", { name: "기록구분", parentUids: [parent.uid] });
await student("s8", { name: "알림꺼짐", parentUids: [parent.uid] });

const app = initializeApp({ projectId: PROJECT, apiKey: "fake" });
const auth = getAuth(app);
connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
const fns = getFunctions(app, "asia-northeast3");
connectFunctionsEmulator(fns, "127.0.0.1", 5001);
const fdb = clientDb(app);
connectFirestoreEmulator(fdb, "127.0.0.1", 8080);
const call = (name, data) => httpsCallable(fns, name)(data).then((r) => r.data);
const as = async (u) => {
  await signOut(auth);
  await signInWithEmailAndPassword(auth, u.email, "pass1234");
};
const reason = (r) => (e) => e.details?.reason === r;
const secretDoc = async (acad = A) => (await db.doc(`academies/${acad}/secrets/kiosk`).get()).data();
const deviceDocs = async (acad = A) => (await db.collection(`academies/${acad}/kioskDevices`).get()).docs;
const numberOf = async (id) => (await db.doc(`academies/${A}/students/${id}/serverSecrets/checkInNumber`).get()).get("number");
const arrivalDoc = async (sid, acad = A) =>
  (await db.doc(`academies/${acad}/students/${sid}/attendanceRecords/${TODAY}`).get()).data();
const TODAY = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
const notifs = async (sid, context) =>
  (await db.collection(`academies/${A}/attendanceNotifications`).where("studentId", "==", sid).get()).docs
    .map((d) => d.data())
    .filter((n) => !context || n.context === context);
const clearLoginLock = () => db.doc(`academies/${A}/secrets/kiosk`).update({ loginFailures: 0, loginLockedUntil: null });

// ───────── 로그인 전: 실패 문구는 하나 ─────────
await signOut(auth);
const failures = [];
for (const data of [
  { academyId: A, password: PW }, // 비밀번호를 아직 안 정한 학원
  { academyId: "o9_a99", password: PW }, // 없는 학원
  { academyId: "hello", password: PW }, // 형식 아님
  { academyId: A, password: "12ab" }, // 비밀번호 형식 아님
]) {
  await assert.rejects(call("kioskLogin", data), (e) => {
    failures.push(e.message);
    return e.message === FAIL && e.code === "functions/permission-denied";
  });
}
assert.equal(new Set(failures).size, 1);

// ───────── 비밀번호 설정 권한·약한 값 ─────────
for (const u of [attStaff, teacher]) {
  await as(u);
  await assert.rejects(call("setKioskPassword", { academyId: A, password: PW }), /권한/);
  await assert.rejects(call("updateKioskSettings", { academyId: A, checkInNumberEnabled: false }), /권한/);
  await assert.rejects(call("reissueCheckInNumber", { academyId: A, studentId: "s1" }), /권한/);
  await assert.rejects(call("backfillCheckInNumbers", { academyId: A }), /권한/);
  await assert.rejects(call("removeKioskDevice", { academyId: A, deviceId: "00000000-0000-4000-8000-000000000000" }), /권한/);
}
await as(owner);
for (const weak of ["123456", "000000", "654321"]) {
  await assert.rejects(call("setKioskPassword", { academyId: A, password: weak }), /너무 쉬운/);
}
await assert.rejects(call("setKioskPassword", { academyId: A, password: "12345" }), /숫자 6자리/);
await assert.rejects(call("setKioskPassword", { academyId: A, password: "abcdef" }), /숫자 6자리/);
await as(general); // 전체설정 권한 직원도 가능
await call("setKioskPassword", { academyId: A, password: PW });
let sec = await secretDoc();
assert.equal(sec.passwordVersion, 1);
assert.deepEqual(sec.deviceIds, []);
assert.equal(typeof sec.passwordHash.hash, "string");
assert.equal(JSON.stringify(sec).includes(PW), false, "평문 비밀번호는 저장되지 않는다");
assert.equal((await db.doc(`academies/${A}/meta/kioskSettings`).get()).get("passwordSet"), true);

// ───────── 로그인 성공 — 학원 ID 정리(P2)·클레임·기기 등록 ─────────
await signOut(auth);
await assert.rejects(call("kioskLogin", { academyId: A, password: "111222" }), (e) => e.message === FAIL);
const login1 = await call("kioskLogin", { academyId: " O9_A5 ", password: PW }); // 태블릿 자판의 대문자·공백
assert.equal(login1.academyId, A);
assert.equal(login1.deviceName, "키오스크 1");
assert.equal(login1.academyName, "키오스크 학원");
const login0 = await call("kioskLogin", { academyId: "09_a5", password: PW, deviceName: "  입구   태블릿  " }); // 맨 앞 0 → o
assert.equal(login0.academyId, A);
assert.equal(login0.deviceName, "입구 태블릿", "기기 이름은 공백을 정리해 저장");
assert.notEqual(login0.deviceId, login1.deviceId);
assert.deepEqual((await secretDoc()).deviceIds, [login1.deviceId, login0.deviceId]);
const dev1 = { deviceId: login1.deviceId };
await signInWithCustomToken(auth, login1.customToken);
const claims = (await auth.currentUser.getIdTokenResult()).claims;
assert.equal(auth.currentUser.uid, `kiosk_${A}`);
assert.equal(claims.role, "kiosk");
assert.equal(claims.kioskAcademyId, A);
assert.equal(claims.academyId, undefined, "academyId 클레임을 쓰지 않는다");
assert.equal(claims.membershipStatus, undefined);
// 같은 기기가 다시 로그인하면 자리를 다시 쓴다(이름 유지, 기기 수 그대로)
const login1b = await call("kioskLogin", { academyId: A, password: PW, deviceId: login1.deviceId, deviceName: "바꾼 이름" });
assert.equal(login1b.deviceId, login1.deviceId);
assert.equal(login1b.deviceName, "키오스크 1");
assert.equal((await secretDoc()).deviceIds.length, 2);

// ───────── 키오스크 함수: 기기 확인 ─────────
await assert.rejects(call("kioskListStudents", {}), reason("kiosk_signed_out"));
await assert.rejects(call("kioskListStudents", { deviceId: "not-a-device" }), reason("kiosk_signed_out"));
await assert.rejects(call("kioskListStudents", { deviceId: "00000000-0000-4000-8000-000000000000" }), reason("kiosk_signed_out"));
const list = await call("kioskListStudents", dev1);
assert.equal(list.academyName, "키오스크 학원");
assert.equal(list.deviceName, "키오스크 1");
assert.equal(list.numberEnabled, true, "출첵번호는 새 학원 기본 켬");
assert.deepEqual(list.students.map((s) => s.id).sort(), ["s1", "s2", "s4", "s5", "s6", "s7", "s8"], "재원만(s3 휴원 제외)");
const row1 = list.students.find((s) => s.id === "s1");
assert.deepEqual(Object.keys(row1).sort(), ["gradeLabel", "hint", "id", "last4", "name"]);
assert.equal(row1.last4, "2222");
assert.equal(row1.hint, "이");
assert.equal(list.students.find((s) => s.id === "s2").last4, "6666", "원생 번호가 없으면 대표 보호자 번호");
assert.equal(JSON.stringify(list).includes("010"), false, "전화번호 전체는 보내지 않는다");
assert.equal(JSON.stringify(list).includes("박아빠"), false, "보호자 전체 이름은 보내지 않는다");
const lastUsed1 = (await db.doc(`academies/${A}/kioskDevices/${login1.deviceId}`).get()).get("lastUsedAt").toMillis();
assert.ok(Date.now() - lastUsed1 < 60_000);

// ───────── 출첵번호 채우기·권한·재발급 ─────────
await as(owner);
const dry = await call("backfillCheckInNumbers", { academyId: A, dryRun: true });
assert.equal(dry.remaining, 7);
assert.equal(dry.issued, 0);
assert.equal((await call("backfillCheckInNumbers", { academyId: A })).issued, 7);
assert.deepEqual(await call("backfillCheckInNumbers", { academyId: A }), { ok: true, issued: 0, remaining: 0 }, "멱등");
const nums = {};
for (const id of ["s1", "s2", "s4", "s5", "s6", "s7", "s8"]) nums[id] = await numberOf(id);
assert.equal(new Set(Object.values(nums)).size, 7);
for (const [id, n] of Object.entries(nums)) {
  assert.match(n, /^[1-9]\d{3}$/);
  assert.equal((await db.doc(`academies/${A}/checkInNumbers/${n}`).get()).get("studentId"), id);
}
assert.equal(await numberOf("s3"), undefined, "휴원 원생은 채우기 대상 아님(재원만)");

// ───────── 번호 찾기 + 오입력 제한(연속 5번 → 30초, 성공하면 초기화) ─────────
await signInWithCustomToken(auth, login1.customToken);
const unusedNumber = () => {
  for (let n = 1000; n < 9999; n += 1) if (!Object.values(nums).includes(String(n))) return String(n);
};
const miss = unusedNumber();
const found = await call("kioskFindByNumber", { ...dev1, number: nums.s1 });
assert.equal(found.status, "found");
assert.equal(found.student.id, "s1");
assert.deepEqual(Object.keys(found.student).sort(), ["gradeLabel", "hint", "id", "last4", "name"]);
for (let i = 0; i < 3; i += 1) assert.equal((await call("kioskFindByNumber", { ...dev1, number: miss })).status, "not_found");
assert.equal((await call("kioskFindByNumber", { ...dev1, number: nums.s2 })).status, "found", "성공하면 연속 실패 초기화");
for (let i = 0; i < 4; i += 1) assert.equal((await call("kioskFindByNumber", { ...dev1, number: miss })).status, "not_found", `초기화 뒤 ${i + 1}번째 실패는 잠기지 않음`);
const fifth = await call("kioskFindByNumber", { ...dev1, number: miss });
assert.equal(fifth.status, "locked", "연속 5번째 실패에서 잠금");
assert.equal(fifth.retryAfterSec, 30);
const locked = await call("kioskFindByNumber", { ...dev1, number: nums.s1 });
assert.equal(locked.status, "locked", "잠금 중엔 맞는 번호도 대기");
assert.ok(locked.retryAfterSec >= 1 && locked.retryAfterSec <= 30);
// 다른 기기(login0)는 영향 없음 — 기기별
assert.equal((await call("kioskFindByNumber", { deviceId: login0.deviceId, number: nums.s1 })).status, "found");
// 30초가 지났다고 보고 잠금 시각을 과거로
await db.doc(`academies/${A}/kioskDevices/${login1.deviceId}`).update({ numberLockedUntil: Timestamp.fromMillis(Date.now() - 1000) });
assert.equal((await call("kioskFindByNumber", { ...dev1, number: nums.s1 })).status, "found");
// 재원이 아닌 원생의 번호는 없는 번호와 같은 응답
await db.doc(`academies/${A}/students/s8`).update({ status: "withdrawn" });
assert.equal((await call("kioskFindByNumber", { ...dev1, number: nums.s8 })).status, "not_found");
await db.doc(`academies/${A}/students/s8`).update({ status: "enrolled" });
await assert.rejects(call("kioskFindByNumber", { ...dev1, number: "12" }), /4자리/);
await assert.rejects(call("kioskFindByNumber", { ...dev1, number: "0123" }), /4자리/);
await db.doc(`academies/${A}/kioskDevices/${login1.deviceId}`).update({ numberFailures: 0, numberLockedUntil: null });

// 출첵번호 끄기 — 번호 찾기 거부, 목록은 numberEnabled false
await as(general);
const upd = await call("updateKioskSettings", { academyId: A, checkInNumberEnabled: false });
assert.equal(upd.settings.checkInNumberEnabled, false);
await signInWithCustomToken(auth, login1.customToken);
assert.equal((await call("kioskListStudents", dev1)).numberEnabled, false);
await assert.rejects(call("kioskFindByNumber", { ...dev1, number: nums.s1 }), /사용하지 않는/);
await as(general);
await call("updateKioskSettings", { academyId: A, checkInNumberEnabled: true });
await signInWithCustomToken(auth, login1.customToken);

// ───────── D8 분기 + 알림 + 기록의 기기 ─────────
const kc = (studentId, action, dev = dev1) => call("kioskCheckIn", { ...dev, studentId, action });
// 기록 없음: [하원] → 안내(알림·기록 없음), [등원] → 등원 완료
let r = await kc("s4", "depart");
assert.equal(r.outcome, "depart_no_arrival");
assert.equal(r.message, "오늘 등원 기록이 없어 하원 처리할 수 없습니다. 선생님께 말씀해 주세요.");
assert.equal(await arrivalDoc("s4"), undefined);
assert.equal((await notifs("s4")).length, 0);
r = await kc("s4", "arrive");
assert.equal(r.outcome, "arrived");
assert.equal(r.message, "등원 완료");
assert.equal(r.studentName, "처음등원");
assert.ok(Math.abs(r.at - Date.now()) < 60_000);
let a = await arrivalDoc("s4");
assert.equal(a.status, "present");
assert.equal(a.via, "kiosk");
assert.equal(a.recordedByRole, "student_kiosk");
assert.equal(a.recordedByUid, `kiosk_${A}`, "기록자 = 키오스크 계정");
assert.equal(a.source, "student_kiosk");
assert.equal(a.kioskDeviceId, login1.deviceId);
assert.equal(a.kioskDeviceName, "키오스크 1");
assert.equal(a.lateMinutes, undefined, "지각 자동 판정 없음");
assert.equal(a.late, undefined);
let ns = await notifs("s4", "arrival");
assert.equal(ns.length, 1);
assert.equal(ns[0].senderRole, "student_kiosk");
assert.equal(ns[0].senderDeviceName, "키오스크 1");
{
  await as(owner);
  const log = await call("listAttendanceNotifications", { academyId: A, limit: 100 });
  const item = log.items.find((x) => x.studentId === "s4" && x.context === "arrival");
  assert.equal(item.senderDeviceName, "키오스크 1");
  assert.equal(item.senderDisplayName, "키오스크 · 키오스크 1", "알림 기록에 기기 이름");
  await signInWithCustomToken(auth, login1.customToken);
}
// 등원한 학생: [등원] → 이미 등원(알림 그대로)
r = await kc("s4", "arrive");
assert.equal(r.outcome, "already_arrived");
assert.equal(r.message, "이미 등원 기록이 있습니다.");
assert.equal((await notifs("s4", "arrival")).length, 1);
// 등원한 학생: [하원] → 하원 완료 + 하원 알림
r = await kc("s4", "depart");
assert.equal(r.outcome, "departed");
assert.equal(r.message, "하원 완료");
a = await arrivalDoc("s4");
assert.equal(a.departed, true);
assert.equal(a.leftVia, "kiosk");
assert.equal(a.leftSource, "student_kiosk");
assert.equal(a.leftKioskDeviceName, "키오스크 1");
assert.equal((await notifs("s4", "departure")).length, 1);
// 하원한 학생: [하원] → 이미 하원, [등원] → 이미 등원 — 새 알림 없음
r = await kc("s4", "depart");
assert.equal(r.outcome, "already_departed");
assert.equal(r.message, "이미 하원 처리되었습니다.");
r = await kc("s4", "arrive");
assert.equal(r.outcome, "already_arrived");
assert.equal((await notifs("s4", "departure")).length, 1);
assert.equal((await notifs("s4", "arrival")).length, 1);
// 미등원인 날: [하원] → 안내, [등원] → 등원으로 바뀜
await db.doc(`academies/${A}/students/s5/attendanceRecords/${TODAY}`).set({
  date: TODAY, status: "absent", reason: "general", academyId: A, studentId: "s5", recordedByUid: owner.uid, recordedByRole: "owner", source: "academy_dashboard",
});
r = await kc("s5", "depart");
assert.equal(r.outcome, "depart_no_arrival");
assert.equal((await arrivalDoc("s5")).status, "absent");
r = await kc("s5", "arrive");
assert.equal(r.outcome, "arrived");
assert.equal((await arrivalDoc("s5")).status, "present");
// 재원이 아니거나 없는 학생
assert.equal((await kc("s3", "arrive")).outcome, "not_enrolled");
assert.equal((await kc("nope", "depart")).outcome, "not_enrolled");
await assert.rejects(call("kioskCheckIn", { ...dev1, studentId: "s6", action: "both" }), /요청이 올바르지/);
// 출결 설정에서 하원 알림을 꺼 두면 하원은 처리되지만 학부모 알림은 나가지 않는다
await db.doc(`academies/${A}/meta/attendanceSettings`).set({ notify: { departure: false } });
await kc("s6", "arrive");
r = await kc("s6", "depart");
assert.equal(r.outcome, "departed");
assert.equal((await arrivalDoc("s6")).departed, true);
assert.ok((await notifs("s6", "departure")).every((n) => n.muted === true), "꺼 둔 종류는 알림 없음(기록만 muted)");
await db.doc(`academies/${A}/meta/attendanceSettings`).delete();

// 직원이 다시 쓰면 키오스크 기기 표시가 남지 않는다(P4)
await kc("s7", "arrive");
assert.equal((await arrivalDoc("s7")).kioskDeviceName, "키오스크 1");
await as(owner);
await call("recordStudentArrival", { academyId: A, studentId: "s7", status: "absent" });
let s7 = await arrivalDoc("s7");
assert.equal(s7.status, "absent");
assert.equal(s7.recordedByRole, "owner");
assert.equal(s7.kioskDeviceName, undefined);
assert.equal(s7.kioskDeviceId, undefined);
await call("recordStudentArrival", { academyId: A, studentId: "s7", status: "present" });
await signInWithCustomToken(auth, login1.customToken);
await kc("s7", "depart"); // 키오스크 하원 → 하원 기기 표시
assert.equal((await arrivalDoc("s7")).leftKioskDeviceName, "키오스크 1");
await as(owner);
await call("cancelStudentDeparture", { academyId: A, studentId: "s7", date: TODAY });
s7 = await arrivalDoc("s7");
assert.equal(s7.departed, undefined);
assert.equal(s7.leftKioskDeviceName, undefined, "하원 취소 때 기기 표시도 함께 지움");
await call("recordStudentDeparture", { academyId: A, studentId: "s7" }); // 직원이 하원 처리
assert.equal((await arrivalDoc("s7")).leftKioskDeviceName, undefined);
assert.equal((await arrivalDoc("s7")).leftByRole, "owner");

// ───────── 재발급 권한·번호 반납 ─────────
await as(general);
const reissued = await call("reissueCheckInNumber", { academyId: A, studentId: "s1" });
assert.match(reissued.number, /^[1-9]\d{3}$/);
assert.notEqual(reissued.number, nums.s1);
assert.equal(await numberOf("s1"), reissued.number);
assert.equal((await db.doc(`academies/${A}/checkInNumbers/${nums.s1}`).get()).exists, false, "옛 번호표는 사라진다");
assert.equal((await db.doc(`academies/${A}/checkInNumbers/${reissued.number}`).get()).get("studentId"), "s1");
await assert.rejects(call("reissueCheckInNumber", { academyId: A, studentId: "nobody" }), /찾을 수 없습니다/);
// 번호가 없는 학생은 같은 호출로 만든다
const made = await call("reissueCheckInNumber", { academyId: A, studentId: "s3" });
assert.match(made.number, /^[1-9]\d{3}$/);
await signInWithCustomToken(auth, login1.customToken);
assert.equal((await call("kioskFindByNumber", { ...dev1, number: nums.s1 })).status, "not_found", "옛 번호는 더 이상 찾지 못한다");
assert.equal((await call("kioskFindByNumber", { ...dev1, number: reissued.number })).student.id, "s1");
nums.s1 = reissued.number;

// ───────── 학부모 응답에 번호 ─────────
await as(parent);
let kids = await call("listParentChildrenStudents", { academyId: A });
assert.equal(kids.kiosk.checkInNumberEnabled, true);
assert.equal(kids.students.find((s) => s.id === "s1").checkInNumber, nums.s1);
assert.equal(kids.students.find((s) => s.id === "s3").checkInNumber, made.number, "휴원 자녀도 번호가 보인다");
assert.equal("hasCheckInPin" in kids.students[0], false, "옛 PIN 필드 없음");
await as(general);
await call("updateKioskSettings", { academyId: A, checkInNumberEnabled: false });
await as(parent);
kids = await call("listParentChildrenStudents", { academyId: A });
assert.equal(kids.kiosk.checkInNumberEnabled, false);
assert.equal(kids.students.find((s) => s.id === "s1").checkInNumber, undefined, "끄면 학부모 앱에 번호가 없다");
await as(general);
await call("updateKioskSettings", { academyId: A, checkInNumberEnabled: true });

// ───────── 기기 3대 제한 ─────────
await signOut(auth);
const login3 = await call("kioskLogin", { academyId: A, password: PW });
assert.equal(login3.deviceName, "키오스크 2", "비어 있는 첫 번호");
assert.equal((await secretDoc()).deviceIds.length, 3);
await assert.rejects(call("kioskLogin", { academyId: A, password: PW }), (e) => {
  return reason("kiosk_device_limit")(e) && /이미 키오스크 3대가 등록되어 있습니다\. 설정에서 기기를 로그아웃한 뒤 다시 시도해 주세요\./.test(e.message);
});
assert.equal((await deviceDocs()).length, 3);
// 틀린 비밀번호엔 한도 안내가 나오지 않는다
await assert.rejects(call("kioskLogin", { academyId: A, password: "999111" }), (e) => e.message === FAIL);
// 등록된 기기가 다시 로그인하면 한도와 상관없이 성공
const again = await call("kioskLogin", { academyId: A, password: PW, deviceId: login3.deviceId });
assert.equal(again.deviceId, login3.deviceId);
// 기기별 로그아웃 → 그 기기의 다음 요청에서 로그아웃 처리, 다른 기기는 계속
await as(general);
await call("removeKioskDevice", { academyId: A, deviceId: login0.deviceId });
assert.equal((await db.doc(`academies/${A}/kioskDevices/${login0.deviceId}`).get()).exists, false);
assert.deepEqual((await secretDoc()).deviceIds.sort(), [login1.deviceId, login3.deviceId].sort());
await signInWithCustomToken(auth, login1.customToken);
await assert.rejects(call("kioskListStudents", { deviceId: login0.deviceId }), reason("kiosk_signed_out"));
await assert.rejects(call("kioskCheckIn", { deviceId: login0.deviceId, studentId: "s6", action: "arrive" }), reason("kiosk_signed_out"));
assert.equal((await call("kioskListStudents", dev1)).students.length, 7, "다른 기기는 계속 동작(토큰 폐기 아님)");
// 비운 자리를 새 기기가 쓴다 — 동시에 두 대가 로그인하면 한 대만 성공
await signOut(auth);
const racers = await Promise.allSettled([
  call("kioskLogin", { academyId: A, password: PW }),
  call("kioskLogin", { academyId: A, password: PW }),
]);
assert.equal(racers.filter((x) => x.status === "fulfilled").length, 1, "자리가 1개 남았을 때 동시 로그인은 한 대만");
assert.equal(racers.filter((x) => x.status === "rejected" && reason("kiosk_device_limit")(x.reason)).length, 1);
assert.equal((await secretDoc()).deviceIds.length, 3);
assert.equal((await deviceDocs()).length, 3);
const login4 = racers.find((x) => x.status === "fulfilled").value;

// ───────── 키오스크 끄기: 비밀번호, 기기별 오입력 잠금 ─────────
await signInWithCustomToken(auth, login4.customToken);
const dev4 = { deviceId: login4.deviceId };
await assert.rejects(call("kioskExit", { ...dev4, password: "12" }), /6자리/);
for (let i = 0; i < 4; i += 1) await assert.rejects(call("kioskExit", { ...dev4, password: "999111" }), (e) => /맞지 않습니다/.test(e.message));
await assert.rejects(call("kioskExit", { ...dev4, password: "999111" }), reason("kiosk_exit_locked"));
await assert.rejects(
  call("kioskExit", { ...dev4, password: PW }),
  (e) => reason("kiosk_exit_locked")(e) && /끄기가 잠시 잠겼습니다/.test(e.message) && /이 기기를 로그아웃하세요/.test(e.message) && !/로그인에 여러 번/.test(e.message),
  "잠금 중엔 맞는 비밀번호도 거부(끄기 전용 문구)",
);
// 학원 로그인 잠금과 따로 — 새 기기 로그인은 영향 없음(자리가 없을 뿐)
assert.equal((await secretDoc()).loginFailures ?? 0, 0);
await db.doc(`academies/${A}/kioskDevices/${login4.deviceId}`).update({ exitLockedUntil: Timestamp.fromMillis(Date.now() - 1000) });
assert.deepEqual(await call("kioskExit", { ...dev4, password: PW }), { ok: true });
assert.equal((await db.doc(`academies/${A}/kioskDevices/${login4.deviceId}`).get()).exists, false);
assert.ok(!(await secretDoc()).deviceIds.includes(login4.deviceId), "끄면 deviceIds에서 빠진다");
await assert.rejects(call("kioskListStudents", dev4), reason("kiosk_signed_out"));
// 끄기 3번 뒤 새 기기가 들어올 수 있다
for (const d of [login1, login3]) {
  await signInWithCustomToken(auth, d.customToken);
  assert.deepEqual(await call("kioskExit", { deviceId: d.deviceId, password: PW }), { ok: true });
}
assert.deepEqual((await secretDoc()).deviceIds, []);
assert.equal((await deviceDocs()).length, 0);
await signOut(auth);
const login5 = await call("kioskLogin", { academyId: A, password: PW });
assert.equal(login5.deviceName, "키오스크 1");

// ───────── 비밀번호 변경 → 모든 기기 로그아웃 ─────────
const login6 = await call("kioskLogin", { academyId: A, password: PW });
await signInWithCustomToken(auth, login5.customToken);
assert.equal((await call("kioskListStudents", { deviceId: login5.deviceId })).students.length, 7);
await as(owner);
await call("setKioskPassword", { academyId: A, password: "735901" });
assert.equal((await secretDoc()).passwordVersion, 2);
assert.deepEqual((await secretDoc()).deviceIds, []);
assert.equal((await deviceDocs()).length, 0, "기기 문서도 한 번에 지워진다");
await signInWithCustomToken(auth, login5.customToken);
await assert.rejects(call("kioskCheckIn", { deviceId: login5.deviceId, studentId: "s6", action: "arrive" }), reason("kiosk_signed_out"));
await assert.rejects(call("kioskListStudents", { deviceId: login6.deviceId }), reason("kiosk_signed_out"));
await signOut(auth);
await assert.rejects(call("kioskLogin", { academyId: A, password: PW }), (e) => e.message === FAIL, "옛 비밀번호는 통하지 않는다");
const login7 = await call("kioskLogin", { academyId: A, password: "735901" });
assert.equal(login7.deviceName, "키오스크 1");

// ───────── 로그인 실패 잠금(새 로그인만, 등록된 기기는 계속) ─────────
for (let i = 0; i < 5; i += 1) await assert.rejects(call("kioskLogin", { academyId: A, password: "111999" }), (e) => e.message === FAIL);
await assert.rejects(call("kioskLogin", { academyId: A, password: "735901" }), (e) => e.code === "functions/resource-exhausted" && /15분/.test(e.message));
await signInWithCustomToken(auth, login7.customToken);
assert.equal((await call("kioskListStudents", { deviceId: login7.deviceId })).students.length, 7, "잠금 중에도 등록된 기기는 동작");
await clearLoginLock();

// ───────── 보이지 않는 빈 자리(기기 문서 없는 ID)는 세지 않고 스스로 정리 ─────────
await signOut(auth);
const ghostA = "11111111-1111-4111-8111-111111111111";
const ghostB = "22222222-2222-4222-8222-222222222222";
await db.doc(`academies/${A}/secrets/kiosk`).update({ deviceIds: [login7.deviceId, ghostA, ghostB] });
const loginG1 = await call("kioskLogin", { academyId: A, password: "735901" });
assert.deepEqual((await secretDoc()).deviceIds.sort(), [login7.deviceId, loginG1.deviceId].sort(), "없는 기기 문서의 ID는 빠진다");
const loginG2 = await call("kioskLogin", { academyId: A, password: "735901" });
assert.equal((await secretDoc()).deviceIds.length, 3);
await assert.rejects(call("kioskLogin", { academyId: A, password: "735901" }), reason("kiosk_device_limit"));
await as(general);
for (const d of [loginG1, loginG2]) await call("removeKioskDevice", { academyId: A, deviceId: d.deviceId });

// ───────── 다른 학원 기기·토큰으로는 안 된다 ─────────
await as(ownerB);
await call("setKioskPassword", { academyId: B, password: "264813" });
await signOut(auth);
const loginB = await call("kioskLogin", { academyId: B, password: "264813" });
await signInWithCustomToken(auth, login7.customToken);
await assert.rejects(call("kioskListStudents", { deviceId: loginB.deviceId }), reason("kiosk_signed_out"), "다른 학원의 기기 ID");
await signInWithCustomToken(auth, loginB.customToken);
await assert.rejects(call("kioskListStudents", { deviceId: login7.deviceId }), reason("kiosk_signed_out"));
assert.equal((await call("kioskListStudents", { deviceId: loginB.deviceId })).academyName, "다른 학원");

// ───────── 키오스크 토큰으로 다른 함수 거부 ─────────
await signInWithCustomToken(auth, login7.customToken);
const denied = (name, data) => assert.rejects(call(name, data), /키오스크 계정으로는 할 수 없는 작업|권한|키오스크 계정만/, name);
await denied("createAcademyEasy", { name: "키오스크가 만드는 학원" });
assert.equal((await db.collection("academies").where("name", "==", "키오스크가 만드는 학원").get()).size, 0);
await denied("saveStudent", { academyId: A, name: "x", grade: "e1", status: "enrolled" });
await denied("recordStudentArrival", { academyId: A, studentId: "s6", status: "present" });
await denied("updateAttendanceSettings", {
  academyId: A,
  notify: { arrival: true, arrivalAbsent: true, departure: true, classPresent: true, classLate: true, classAbsent: true, correction: true },
});
await denied("setKioskPassword", { academyId: A, password: "381902" });
await denied("updateKioskSettings", { academyId: A, checkInNumberEnabled: false });
await denied("removeKioskDevice", { academyId: A, deviceId: login7.deviceId });
await denied("reissueCheckInNumber", { academyId: A, studentId: "s1" });
await denied("backfillCheckInNumbers", { academyId: A });
await denied("listParentChildrenStudents", { academyId: A });
await denied("getStudentAttendanceHistory", { academyId: A, studentId: "s1" });
await denied("withdrawAccount", {});
await denied("getAccountWithdrawalInfo", {});
await denied("recordOwnerConsent", { consents: {} });
await denied("syncParentPushSubscription", {});
await denied("getTeacherActivationState", {});
await denied("getParentActivationState", {});
await denied("deleteOwnerAcademy", { academyId: A, confirmName: "키오스크 학원" });
await denied("deleteAcademyStudent", { academyId: A, studentId: "s1" });
assert.equal((await adminAuth().getUser(`kiosk_${A}`)).uid, `kiosk_${A}`, "키오스크 계정은 그대로");
assert.equal((await db.doc(`academies/${A}`).get()).exists, true);

// ───────── X2: 키오스크 세션에서 이메일 로그인 수단을 연결해도(같은 uid, 클레임 없음) 아무것도 열리지 않는다 ─────────
{
  const LINKED_EMAIL = "kiosk-linked@t.dev";
  await linkWithCredential(auth.currentUser, EmailAuthProvider.credential(LINKED_EMAIL, "pass1234"));
  await signOut(auth);
  const cred = await signInWithEmailAndPassword(auth, LINKED_EMAIL, "pass1234");
  assert.equal(cred.user.uid, `kiosk_${A}`, "같은 uid");
  assert.equal((await cred.user.getIdTokenResult()).claims.kioskAcademyId, undefined, "클레임은 없다(연결 뒤 로그인한 세션)");
  // 이 블록은 정확한 거부 문구로 확인한다(링크·App Check 등 다른 이유로 거부된 것을 통과로 치지 않게)
  const KIOSK_FORBIDDEN = /키오스크 계정으로는 할 수 없는 작업입니다/;
  const deniedAsKiosk = (name, data) => assert.rejects(call(name, data), KIOSK_FORBIDDEN, name);
  await deniedAsKiosk("createAcademyEasy", { name: "연결 세션이 만드는 학원" });
  assert.equal((await db.collection("academies").where("name", "==", "연결 세션이 만드는 학원").get()).size, 0);
  await deniedAsKiosk("getAccountWithdrawalInfo", {});
  await deniedAsKiosk("withdrawAccount", {});
  await deniedAsKiosk("getOwnerConsentState", {});
  await deniedAsKiosk("recordOwnerConsent", { consents: {} });
  await deniedAsKiosk("syncParentPushSubscription", {});
  await deniedAsKiosk("registerStaffSignup", { method: "google", token: "x" });
  await deniedAsKiosk("registerParentGoogleSignup", { token: "x" });
  await deniedAsKiosk("getParentSignupGoogleStatus", { token: "x" });
  await deniedAsKiosk("recordStudentDeparture", { academyId: A, studentId: "s6" });
  await assert.rejects(call("kioskListStudents", { deviceId: login7.deviceId }), /키오스크 계정만 사용할 수 있습니다/, "키오스크 함수도 거부(클레임 필수)");
  await assert.rejects(clientGetDoc(clientDoc(fdb, `users/kiosk_${A}`)), /permission/i, "users 문서 읽기");
  await assert.rejects(clientSetDoc(clientDoc(fdb, `users/kiosk_${A}`), { probe: true }), /permission/i, "users 문서 쓰기");
  assert.equal((await db.doc(`users/kiosk_${A}`).get()).exists, false);
  assert.equal((await adminAuth().getUser(`kiosk_${A}`)).uid, `kiosk_${A}`, "키오스크 계정은 그대로");
  assert.ok((await adminAuth().getUser(`kiosk_${A}`)).providerData.length > 0, "연결된 로그인 수단이 있다(해제 전)");
  // 다음 키오스크 로그인에서 연결된 로그인 수단이 풀린다 — 그 이메일로는 더는 로그인할 수 없다
  await signOut(auth);
  await clearLoginLock();
  const relogin = await call("kioskLogin", { academyId: A, password: "735901" });
  assert.equal(relogin.ok, true);
  assert.deepEqual((await adminAuth().getUser(`kiosk_${A}`)).providerData, [], "연결된 로그인 수단이 풀렸다");
  await assert.rejects(signInWithEmailAndPassword(auth, LINKED_EMAIL, "pass1234"), /invalid-credential|user-not-found|wrong-password/);
}

// ───────── 번호 채우기를 동시에 두 번 → 번호표·역방향 하나씩 ─────────
for (let i = 0; i < 20; i += 1) await student(`c${i}`, { name: `동시${i}` });
await as(owner);
const both = await Promise.all([
  call("backfillCheckInNumbers", { academyId: A }),
  call("backfillCheckInNumbers", { academyId: A }),
]);
assert.equal(both[0].issued + both[1].issued, 20, "같은 원생에게 두 번 만들지 않는다");
const tickets = (await db.collection(`academies/${A}/checkInNumbers`).get()).docs;
const concurrentStudents = tickets.filter((t) => /^c\d+$/.test(t.get("studentId")));
assert.equal(concurrentStudents.length, 20);
assert.equal(new Set(concurrentStudents.map((t) => t.get("studentId"))).size, 20, "원생마다 번호표 하나");
for (const t of concurrentStudents) assert.equal(await numberOf(t.get("studentId")), t.id);
// 학생 삭제 → 번호 반납
const c0n = await numberOf("c0");
await call("deleteAcademyStudent", { academyId: A, studentId: "c0" });
assert.equal((await db.doc(`academies/${A}/checkInNumbers/${c0n}`).get()).exists, false);

// ───────── 관리자 고아 보고: 학원이 있는 키오스크 계정은 쓰임, 학원이 없는 것만 보고 ─────────
await adminAuth().createUser({ uid: "kiosk_o9_a77" });
await as(adminUser);
const scan = await call("adminOrphanData", { mode: "scan" });
assert.ok(!scan.report.unusedAuthUsers.includes(`kiosk_${A}`), "학원이 있는 키오스크 계정은 고아가 아님");
assert.ok(scan.report.unusedAuthUsers.includes("kiosk_o9_a77"), "학원이 없는 키오스크 계정만 보고");
assert.ok(!scan.report.orphanUserDocs.includes(`kiosk_${A}`));

await signOut(auth);
console.log("SMOKE OK kiosk");
process.exit(0);
