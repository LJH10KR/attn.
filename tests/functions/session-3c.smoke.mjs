/**
 * 3-C 회차 자동 차감·개별 수업·미등원 날 반 결석·회차 쓰기 서버화 스모크 — `npm run test:functions`
 * 계획 `docs/stage3-handoff/3-C-plan.md`(★1~★30, 기획 보강 P1·P2).
 * 반 출결 출석·지각·기타 결석 −1 / 질병·학원 사정 0 / 월정액 0 / 출석↔지각 그대로 / 사유·상태 바꾸기·오늘 취소·지난 날짜 정정·일괄,
 * 배포 전 기록(표시 없음) 소급 없음, 잔여 0 → 마이너스·초과 날짜(같은 날 2회), 동시성(두 반 동시 출석),
 * 개별 수업(등원 함께·두 번 누름·하루 여러 번·월정액 추가 수업·취소 되돌림·권한·지난 날짜·미등원 날 거부),
 * C2-b 미등원 → 딸린 결석(이미 있는 반·종강·휴강 제외, 알림 1건)·사유 따라감·P1 등원 전환·미등원 취소·지난 날짜·앞으로의 날짜,
 * P2 휴강 때 딸린 결석 지우기, 회차 기록(자동 로그 수동 취소 거부·옛 로그 취소·충전·충전 취소·권한), [초기화]·[일괄 적용],
 * 학부모 출결 기록에 개별 수업, 학생 삭제 cascade를 확인한다.
 */
import assert from "node:assert/strict";
import { initializeApp as initAdmin } from "firebase-admin/app";
import { getAuth as adminAuth } from "firebase-admin/auth";
import { getFirestore as adminDb, Timestamp } from "firebase-admin/firestore";
import { initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword, signOut } from "firebase/auth";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";

const PROJECT = "demo-attn";
initAdmin({ projectId: PROJECT });
const db = adminDb();
const A = "o9_s3c";

const SEOUL_WEEKDAY = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const now = new Date();
const TODAY = now.toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
const shift = (days) =>
  new Date(Date.parse(`${TODAY}T12:00:00+09:00`) + days * 86400000).toLocaleDateString("en-CA", {
    timeZone: "Asia/Seoul",
  });
const wdOf = (date) =>
  SEOUL_WEEKDAY[new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", weekday: "short" }).format(new Date(`${date}T12:00:00+09:00`))];
const Y1 = shift(-1);
const F7 = shift(7); // 다음 주 같은 요일
const WD = wdOf(TODAY);
const WD_Y1 = wdOf(Y1);
const nowMin = (() => {
  const [h, m] = now.toLocaleTimeString("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).split(":").map(Number);
  return h * 60 + m;
})();
/** 지금보다 N분 전(오늘 0시 아래로는 내려가지 않음) */
const ago = (min) => {
  const t = Math.max(0, nowMin - min);
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

const mkUser = (email) => adminAuth().createUser({ email, password: "pass1234", emailVerified: true });
const owner = await mkUser("owner-s3c@t.dev");
const attStaff = await mkUser("s3c-att@t.dev");
const billStaff = await mkUser("s3c-bill@t.dev");
const studentsStaff = await mkUser("s3c-stu@t.dev");
const tA = await mkUser("s3c-ta@t.dev");
const tOther = await mkUser("s3c-to@t.dev");
const parent = await mkUser("s3c-parent@t.dev");

await db.doc(`academies/${A}`).set({ ownerUid: owner.uid, name: "회차 학원", status: "active" });
const staff = (u, permissions) =>
  db.doc(`academies/${A}/staff/${u.uid}`).set({
    authUid: u.uid, displayName: u.email, status: "active", roleId: "x", permissions, employmentStatus: "employed",
  });
await staff(attStaff, ["lessons.attendance"]);
await staff(billStaff, ["billing.invoices"]);
await staff(studentsStaff, ["operations.students"]);
await staff(tA, []);
await staff(tOther, []);
await db.doc(`academies/${A}/parents/${parent.uid}`).set({ authUid: parent.uid, displayName: "보호자", status: "active" });

const slots = [{ weekday: WD, start: "15:00", end: "16:00" }, ...(WD_Y1 !== WD ? [{ weekday: WD_Y1, start: "15:00", end: "16:00" }] : [])];
const cls = (name, extra) => ({ name, status: "active", sortOrder: 0, roomId: null, capacity: null, teacherUids: [tA.uid], schedule: slots, ...extra });
await db.doc(`academies/${A}/classes/cA`).set(cls("A반", {}));
await db.doc(`academies/${A}/classes/cB`).set(cls("B반", { schedule: slots.map((s) => ({ ...s, start: "16:00", end: "17:00" })) }));
await db.doc(`academies/${A}/classes/cEnd`).set(cls("끝난반", { status: "ended" }));
await db.doc(`academies/${A}/classes/cHol`).set(cls("휴강반", {}));
await db.doc(`academies/${A}/classes/cOff`).set(cls("다른요일반", { schedule: [{ weekday: (WD % 7) + 1 === WD_Y1 ? ((WD + 1) % 7) + 1 : (WD % 7) + 1, start: "10:00", end: "11:00" }] }));
await db.doc(`academies/${A}/classes/cP`).set(cls("P반", {}));
await db.doc(`academies/${A}/classes/cQ`).set(cls("Q반", {}));

const SESSION = { weeklySessionCount: 2, pricePerSession: 30000 };
const student = (id, extra) =>
  db.doc(`academies/${A}/students/${id}`).set({
    name: id.toUpperCase(), status: "enrolled", grade: "e3", gradeYear: 2026, guardians: [], guardianPhones: [],
    parentUids: [parent.uid], classIds: ["cA", "cB"], teacherUids: [tA.uid], ...extra,
  });
for (const id of ["s1", "s4", "s5", "s6", "s7", "s9", "s10", "s11", "s14", "s15", "s18"]) await student(id, { ...SESSION, sessionBalance: 5 });
await student("s2", {}); // 월정액(주당 횟수 없음)
await student("s8", { ...SESSION, sessionBalance: 0 });
await student("s12", { ...SESSION, sessionBalance: 5, classIds: ["cA", "cB", "cEnd", "cHol", "cOff"] });
await student("s13", { ...SESSION, sessionBalance: 5 });
await student("s20", { ...SESSION, sessionBalance: 5 });
await student("s16", { ...SESSION, sessionBalance: 5, classIds: ["cP"] });
await student("s17", { ...SESSION, sessionBalance: 5, classIds: ["cQ"] });
await student("s19", { ...SESSION, sessionBalance: 5, classIds: [], teacherUids: [] }); // 반 없는 원생

const app = initializeApp({ projectId: PROJECT, apiKey: "fake" });
const auth = getAuth(app);
connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
const fns = getFunctions(app, "asia-northeast3");
connectFunctionsEmulator(fns, "127.0.0.1", 5001);
const call = (name, data) => httpsCallable(fns, name)(data).then((r) => r.data);
const as = async (u) => {
  await signOut(auth);
  await signInWithEmailAndPassword(auth, u.email, "pass1234");
};

const stu = async (sid) => (await db.doc(`academies/${A}/students/${sid}`).get()).data();
const bal = async (sid) => (await stu(sid)).sessionBalance;
const logs = async (sid) =>
  (await db.collection(`academies/${A}/students/${sid}/sessionLogs`).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const classRef = (classId, sid, date = TODAY) => db.doc(`academies/${A}/attendance/${date}_${classId}_${sid}`);
const classDoc = async (classId, sid, date = TODAY) => (await classRef(classId, sid, date).get()).data();
const arrivalDoc = async (sid, date = TODAY) =>
  (await db.doc(`academies/${A}/students/${sid}/attendanceRecords/${date}`).get()).data();
const notifs = async (sid) =>
  (await db.collection(`academies/${A}/attendanceNotifications`).where("studentId", "==", sid).get()).docs.map((d) => d.data());
const corrections = async (sid) =>
  (await db.collection(`academies/${A}/attendanceCorrections`).where("studentId", "==", sid).get()).docs
    .map((d) => d.data())
    .sort((a, b) => a.at.toMillis() - b.at.toMillis());
const lessons = async (sid) =>
  (await db.collection(`academies/${A}/lessonRecords`).where("studentId", "==", sid).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const arrive = (sid, extra = {}) => call("recordStudentArrival", { academyId: A, studentId: sid, status: "present", date: TODAY, ...extra });
const absent = (sid, extra = {}) => call("recordStudentArrival", { academyId: A, studentId: sid, status: "absent", date: TODAY, ...extra });
const mark = (classId, sid, status, extra = {}) =>
  call("recordClassAttendance", { academyId: A, classId, studentId: sid, status, date: TODAY, ...extra });
const cancelClass = (classId, sid) => call("cancelClassAttendance", { academyId: A, classId, studentId: sid, date: TODAY });
const details = (data) => call("updateAttendanceDetails", { academyId: A, via: "attendance_screen", ...data });
const fixArrival = (sid, date, status, extra = {}) =>
  call("correctStudentArrival", { academyId: A, studentId: sid, date, status, ...extra });
const fixClass = (classId, sid, date, status, extra = {}) =>
  call("correctClassAttendance", { academyId: A, classId, studentId: sid, date, status, ...extra });
const lesson = (sid, extra = {}) =>
  call("recordLessonRecord", {
    academyId: A, studentId: sid, date: TODAY, startTime: ago(120), durationMinutes: 50, status: "present", ...extra,
  });
const sessions = (sid, action, extra = {}) => call("updateStudentSessions", { academyId: A, studentId: sid, action, ...extra });

// ── 1. 반 출결 자동 차감(C1·C5) ──
await as(attStaff);
await arrive("s1");
await mark("cA", "s1", "present");
assert.equal(await bal("s1"), 4, "출석 −1");
let l1 = await logs("s1");
assert.equal(l1.length, 1);
assert.equal(l1[0].source, "class_attendance");
assert.equal(l1[0].kind, "deduct");
assert.equal(l1[0].classId, "cA");
assert.equal(l1[0].className, "A반");
assert.equal(l1[0].lessonDate, TODAY);
assert.equal(l1[0].wasExtra, false);
assert.equal(l1[0].balanceAfter, 4);
assert.equal(l1[0].sourcePath, `academies/${A}/attendance/${TODAY}_cA_s1`);
assert.equal((await classDoc("cA", "s1")).sessionDeduction.ledgerId, l1[0].id, "원본 기록에 차감 표시");
await mark("cA", "s1", "late", { lateMinutes: 10 });
assert.equal(await bal("s1"), 4, "출석 → 지각 그대로");
await mark("cA", "s1", "absent");
assert.equal(await bal("s1"), 4, "지각 → 결석(기타) 그대로");
assert.equal((await classDoc("cA", "s1")).reason, "general");
await details({ layer: "class", classId: "cA", studentId: "s1", date: TODAY, reason: "illness" });
assert.equal(await bal("s1"), 5, "기타 → 질병 되돌림");
assert.equal((await logs("s1")).length, 0, "되돌린 로그는 지움");
assert.equal((await classDoc("cA", "s1")).sessionDeduction, undefined);
await details({ layer: "class", classId: "cA", studentId: "s1", date: TODAY, reason: "academy" });
assert.equal(await bal("s1"), 5, "질병 → 학원 사정 0회 그대로");
await details({ layer: "class", classId: "cA", studentId: "s1", date: TODAY, reason: "general" });
assert.equal(await bal("s1"), 4, "학원 사정 → 기타 차감");
await mark("cA", "s1", "present");
assert.equal(await bal("s1"), 4, "결석(기타) → 출석 그대로");
assert.equal((await cancelClass("cA", "s1")).changed, true);
assert.equal(await bal("s1"), 5, "오늘 취소 → 되돌림");
assert.equal(await classDoc("cA", "s1"), undefined);
await mark("cB", "s1", "late", { lateMinutes: 5 });
assert.equal(await bal("s1"), 4, "지각 −1");

// 월정액 0
await arrive("s2");
await mark("cA", "s2", "present");
assert.equal((await stu("s2")).sessionBalance, undefined, "월정액 — 회차 필드 없음");
assert.equal((await logs("s2")).length, 0);
assert.equal((await classDoc("cA", "s2")).sessionDeduction, undefined);

// ── 2. 지난 날짜 정정(C4)·일괄 ──
await fixArrival("s4", Y1, "present");
await fixClass("cA", "s4", Y1, "present");
assert.equal(await bal("s4"), 4, "지난 날짜 정정도 차감");
assert.equal((await logs("s4"))[0].lessonDate, Y1, "차감 날짜 = 수업 날짜");
await fixClass("cA", "s4", Y1, "absent", { reason: "illness" });
assert.equal(await bal("s4"), 5, "질병 결석으로 정정 → 되돌림");
await fixClass("cA", "s4", Y1, "absent", { reason: "general" });
assert.equal(await bal("s4"), 4);
await fixClass("cA", "s4", Y1, null);
assert.equal(await bal("s4"), 5, "지우기 → 되돌림");

await arrive("s5");
await arrive("s6");
const batch = await call("recordAttendanceBatch", {
  academyId: A, classId: "cA", date: TODAY, mode: "today", action: "class_present", studentIds: ["s5", "s6"],
});
assert.equal(batch.counts.changed, 2);
assert.equal(await bal("s5"), 4, "일괄 출석 −1");
assert.equal(await bal("s6"), 4);
await call("recordAttendanceBatch", {
  academyId: A, classId: "cA", date: TODAY, mode: "today", action: "class_absent", studentIds: ["s5"],
});
assert.equal(await bal("s5"), 4, "일괄 결석(기타) 그대로");

// ── 3. 배포 전 기록(표시 없음) — 소급 없음(C10·★2) ──
await arrive("s7");
await classRef("cA", "s7").set({ academyId: A, date: TODAY, classId: "cA", studentId: "s7", status: "present", className: "A반", slots: [] });
await mark("cA", "s7", "late", { lateMinutes: 3 });
await mark("cA", "s7", "absent");
await details({ layer: "class", classId: "cA", studentId: "s7", date: TODAY, reason: "illness" });
assert.equal(await bal("s7"), 5, "표시 없는 옛 출석을 바꿔도 소급 차감·되돌림 없음");
await details({ layer: "class", classId: "cA", studentId: "s7", date: TODAY, reason: "general" });
assert.equal(await bal("s7"), 4, "0회(질병) → 1회(기타)는 새 사실 → 차감");

// ── 4. 잔여 0 → 마이너스·초과(C6·★7·★8) ──
await arrive("s8");
await mark("cA", "s8", "present");
await mark("cB", "s8", "present");
let s8 = await stu("s8");
assert.equal(s8.sessionBalance, -2, "잔여 0에서도 차감 → 마이너스");
assert.deepEqual(s8.extraSessionDates, [TODAY, TODAY], "같은 날 두 번 = 날짜 두 번");
assert.ok((await logs("s8")).every((l) => l.wasExtra === true));
await cancelClass("cB", "s8");
s8 = await stu("s8");
assert.equal(s8.sessionBalance, -1);
assert.deepEqual(s8.extraSessionDates, [TODAY], "되돌림 → 초과 1");

// ── 5. 동시성 — 같은 원생 두 반 동시 출석 ──
await arrive("s9");
await Promise.all([mark("cA", "s9", "present"), mark("cB", "s9", "present")]);
assert.equal(await bal("s9"), 3, "두 반 동시 출석 → 정확히 −2");
assert.equal((await logs("s9")).length, 2);

// ── 6. 개별 수업(★13~★20) ──
await as(attStaff);
await assert.rejects(lesson("s10"), /아직 등원 처리되지 않았습니다/);
const ls1 = await lesson("s10", { arriveToo: true, memo: "  보강  " });
assert.equal(ls1.changed, true);
assert.equal(ls1.billing, "session");
assert.equal(ls1.deducted, true);
assert.equal(ls1.arrivalCreated, true);
assert.equal((await arrivalDoc("s10")).status, "present", "등원도 함께");
// S1 등원 시각 = 그 수업 시작 시각(직접 입력 표시) — 수업이 끝난 뒤 기록해도 등원이 수업보다 늦지 않음
const seoulMs = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+09:00`);
const a10 = await arrivalDoc("s10");
assert.equal(a10.arrivedAt.toMillis(), seoulMs(TODAY, ago(120)), "등원 시각 = 수업 시작 시각");
assert.equal(a10.arrivedAtManual, true);
assert.equal(await bal("s10"), 4);
let lr = (await lessons("s10"))[0];
assert.equal(lr.durationMinutes, 50);
assert.equal(lr.status, "present");
assert.equal(lr.memo, "보강");
assert.equal(lr.billing, "session");
assert.equal(lr.sessionDeduction.ledgerId, (await logs("s10")).find((l) => l.source === "lesson_record").id);
const ln = (await notifs("s10")).filter((n) => n.context === "lesson");
assert.equal(ln.length, 1, "수업 출석 알림 1건");
assert.match(ln[0].body, /^S10 학생이 수업에 출석하였습니다\. \(\d\d:\d\d~\d\d:\d\d \/ 알림 전송 시각/);
assert.equal(ln[0].lessonRecordId, ls1.lessonRecordId);
assert.equal((await notifs("s10")).filter((n) => n.context === "arrival").length, 1, "등원 알림 따로 1건");
// 두 번 누름 확인
await assert.rejects(lesson("s10"), (e) => /방금 기록한 수업이 있습니다/.test(e.message) && e.details?.reason === "recent_lesson");
assert.equal(await bal("s10"), 4, "확인 전에는 기록 없음");
await lesson("s10", { confirmRecent: true });
await assert.rejects(lesson("s10", { startTime: ago(60) }), /방금 기록한 수업이 있습니다/, "10분 안에 만든 기록");
await lesson("s10", { startTime: ago(60), status: "late", lateMinutes: 5, confirmRecent: true });
assert.equal(await bal("s10"), 2, "하루 여러 번 = 회마다 −1");
assert.equal((await lessons("s10")).length, 3);
// 입력 오류
await assert.rejects(lesson("s10", { durationMinutes: 300, confirmRecent: true }), /수업 길이는 10~240분으로 입력해 주세요/);
await assert.rejects(lesson("s10", { status: "late", confirmRecent: true }), /지각 시간은/);
// 바꾸기(원장·출결) — 회차 그대로, 정정 이력
const lateOne = (await lessons("s10")).find((x) => x.status === "late");
assert.equal((await call("updateLessonRecord", { academyId: A, lessonRecordId: lateOne.id, lateMinutes: 15, durationMinutes: 40 })).changed, true);
assert.equal(await bal("s10"), 2, "바꾸기는 회차 그대로");
const lc = (await corrections("s10")).filter((c) => c.layer === "lesson");
assert.equal(lc.at(-1).action, "update");
assert.equal(lc.at(-1).after.lateMinutes, 15);
// 오늘 취소 → 되돌림 + 정정 알림
assert.equal((await call("cancelLessonRecord", { academyId: A, lessonRecordId: lateOne.id, date: TODAY })).changed, true);
assert.equal(await bal("s10"), 3);
const lcan = (await notifs("s10")).filter((n) => n.context === "lesson" && n.action === "cancel");
assert.equal(lcan.length, 1);
assert.match(lcan[0].body, /^S10 학생의 수업 지각 기록\(\d\d:\d\d~\d\d:\d\d\)이 취소되었습니다\./);
// 월정액 = 추가 수업(차감 없음)
const ls2 = await lesson("s2", { confirmRecent: true });
assert.equal(ls2.billing, "extra");
assert.equal(ls2.deducted, false);
assert.equal((await stu("s2")).sessionBalance, undefined);
assert.equal((await lessons("s2"))[0].billing, "extra");
// 미등원 날 거부
await absent("s11");
await assert.rejects(lesson("s11", { arriveToo: true }), /미등원으로 기록된 날입니다/);
// 권한: 담당 선생님 오늘 허용·지난 날짜 거부, 담당 아님 거부, 반 없는 원생은 원장·출결 권한만
await as(tA);
await arrive("s13");
assert.equal((await lesson("s13")).changed, true, "담당 선생님 오늘");
await assert.rejects(lesson("s13", { date: Y1, arriveToo: true }), /지난 날짜 수업 기록과 수정은 원장이나 출결 권한/);
await assert.rejects(call("updateLessonRecord", { academyId: A, lessonRecordId: (await lessons("s13"))[0].id, memo: "x" }), /원장이나 출결 권한/);
await as(tOther);
await assert.rejects(lesson("s13", { confirmRecent: true }), /담당 원생만 수업을 기록할 수 있습니다/);
await assert.rejects(lesson("s19", { arriveToo: true }), /담당 원생만/);
await as(attStaff);
assert.equal((await lesson("s19", { arriveToo: true })).changed, true, "반 없는 원생 — 출결 권한");
// 지난 날짜 — 알림 없음·정정 이력(등원 함께 포함)
await as(owner);
const before19 = (await notifs("s19")).length;
const lsPast = await lesson("s19", { date: Y1, startTime: "15:00", arriveToo: true });
assert.equal(lsPast.notification, null);
assert.equal((await notifs("s19")).length, before19, "지난 날짜 알림 없음");
const c19 = await corrections("s19");
assert.ok(c19.some((c) => c.layer === "arrival" && c.action === "create" && c.date === Y1));
assert.equal((await arrivalDoc("s19", Y1)).arrivedAt.toMillis(), seoulMs(Y1, "15:00"), "S1 지난 날짜도 등원 시각 = 수업 시작 시각");
assert.ok(c19.some((c) => c.layer === "lesson" && c.action === "create" && c.lessonRecordId === lsPast.lessonRecordId));
assert.equal((await call("cancelLessonRecord", { academyId: A, lessonRecordId: lsPast.lessonRecordId, date: Y1 })).changed, true);
assert.equal((await notifs("s19")).length, before19, "지난 날짜 지우기 알림 없음");
assert.equal((await corrections("s19")).at(-1).action, "delete");

// ── 7. C2-b 미등원 → 딸린 결석(★21~★25) ──
await as(owner);
await call("setClassCancellation", { academyId: A, classId: "cHol", date: TODAY, cancelled: true });
const notifsBefore12 = (await notifs("s12")).length;
const ab12 = await absent("s12", { classAbsences: true, reason: "general" });
assert.equal(ab12.classAbsences, 2, "A·B반만(종강·휴강·다른 요일 제외)");
assert.equal(await bal("s12"), 3, "기타 → 반마다 −1");
for (const c of ["cA", "cB"]) {
  const d = await classDoc(c, "s12");
  assert.equal(d.status, "absent");
  assert.equal(d.reason, "general");
  assert.equal(d.withArrival, true);
  assert.equal(d.via, "arrival_absent");
}
assert.equal(await classDoc("cEnd", "s12"), undefined);
assert.equal(await classDoc("cHol", "s12"), undefined);
assert.equal(await classDoc("cOff", "s12"), undefined);
assert.equal((await notifs("s12")).length - notifsBefore12, 1, "알림은 미등원 하나");
assert.ok((await notifs("s12")).every((n) => n.context !== "class"));
// 미등원 사유를 바꾸면 딸린 결석이 따라감
await details({ layer: "arrival", studentId: "s12", date: TODAY, reason: "illness" });
assert.equal((await classDoc("cA", "s12")).reason, "illness");
assert.equal(await bal("s12"), 5, "질병 → 반마다 되돌림");
await details({ layer: "arrival", studentId: "s12", date: TODAY, reason: "general" });
assert.equal(await bal("s12"), 3);
// P1 미등원 → 등원: 딸린 결석 지우고 되돌림
const p1 = await arrive("s12");
assert.equal(p1.removedClassAbsences, 2);
assert.equal(await classDoc("cA", "s12"), undefined);
assert.equal(await classDoc("cB", "s12"), undefined);
assert.equal(await bal("s12"), 5, "P1 — 반 결석 0·잔여 원래대로");
assert.equal((await notifs("s12")).filter((n) => n.context === "class").length, 0, "반 결석 알림 없음");

// 개별 수업이 있는 날은 미등원으로 바꾸지 않음(개별 수업도 그날 등원이 먼저)
await assert.rejects(absent("s13"), /오늘 수업 출석·지각 기록이 1건 있어 미등원으로 바꿀 수 없습니다/);

// 이미 반 출결이 있는 반은 그대로 / 미등원 취소 = 딸린 결석 함께 지움, 딸리지 않은 기록은 막음
await arrive("s20");
await mark("cB", "s20", "absent");
const b20 = await bal("s20");
assert.equal(b20, 4, "B반 결석(기타) −1");
await mark("cA", "s20", "present");
await assert.rejects(absent("s20", { classAbsences: true }), /오늘 수업 출석·지각 기록이 1건 있어 미등원으로 바꿀 수 없습니다/);
await cancelClass("cA", "s20");
const ab20 = await absent("s20", { classAbsences: true });
assert.equal(ab20.classAbsences, 1, "B반은 이미 결석 기록 → A반만");
assert.equal((await classDoc("cB", "s20")).withArrival, undefined, "기존 결석은 딸리지 않음");
assert.equal(await bal("s20"), b20 - 1);
await assert.rejects(
  call("cancelStudentArrival", { academyId: A, studentId: "s20", date: TODAY }),
  /오늘 수업 출결이 1건 있어 등원 기록을 취소할 수 없습니다/,
);
await cancelClass("cB", "s20");
const beforeCancel20 = (await notifs("s20")).length;
assert.equal((await call("cancelStudentArrival", { academyId: A, studentId: "s20", date: TODAY })).changed, true);
assert.equal(await classDoc("cA", "s20"), undefined, "미등원 취소 → 딸린 결석도 지움");
assert.equal(await bal("s20"), b20 + 1, "B반 되돌림 + A반 되돌림");
const newN = (await notifs("s20")).slice(0).filter((n) => n.action === "cancel");
assert.equal((await notifs("s20")).length - beforeCancel20, 1, "미등원 취소 알림 1건만(딸린 결석 취소 알림 없음)");
assert.ok(newN.some((n) => n.context === "arrival"));

// 지난 날짜 C2-b → 등원으로 정정(P1) — 정정 이력
const ab14 = await fixArrival("s14", Y1, "absent", { classAbsences: true });
assert.equal(ab14.classAbsences, 2);
assert.equal(await bal("s14"), 3);
assert.ok((await corrections("s14")).some((c) => c.layer === "class" && c.action === "create" && c.classId === "cA"));
assert.equal((await fixArrival("s14", Y1, "present")).removedClassAbsences, 2);
assert.equal(await bal("s14"), 5);
assert.ok((await corrections("s14")).some((c) => c.layer === "class" && c.action === "delete" && c.classId === "cB"));

// 기간 결석 — 앞으로의 날짜 포함(Q3), 알림은 요약 1건
const before15 = (await notifs("s15")).length;
const per = await call("recordStudentAbsences", {
  academyId: A, studentId: "s15", dates: [F7], reason: "general", notifyParent: true, classAbsences: true,
});
assert.equal(per.classAbsences, 2);
assert.equal(await bal("s15"), 3);
assert.equal((await classDoc("cA", "s15", F7)).withArrival, true);
assert.equal((await notifs("s15")).length - before15, 1);
// 다시 저장(질병) → 딸린 결석 따라감
await call("recordStudentAbsences", { academyId: A, studentId: "s15", dates: [F7], reason: "illness", classAbsences: true });
assert.equal((await classDoc("cB", "s15", F7)).reason, "illness");
assert.equal(await bal("s15"), 5);

// ── 8. P2 휴강 — 딸린 결석만 있으면 지우고 되돌린 뒤 휴강, 딸리지 않은 기록은 거부 ──
await absent("s16", { classAbsences: true });
assert.equal(await bal("s16"), 4);
assert.equal((await call("setClassCancellation", { academyId: A, classId: "cP", date: TODAY, cancelled: true })).changed, true);
assert.equal(await classDoc("cP", "s16"), undefined);
assert.equal(await bal("s16"), 5, "휴강 → 딸린 결석 되돌림");
assert.ok((await corrections("s16")).some((c) => c.layer === "class" && c.action === "delete" && c.classId === "cP"));
await arrive("s17");
await mark("cQ", "s17", "present");
await assert.rejects(
  call("setClassCancellation", { academyId: A, classId: "cQ", date: TODAY, cancelled: true }),
  /Q반 수업 출결 기록이 1건 있어 휴강으로 기록할 수 없습니다/,
);

// ── 9. 회차 기록·충전 서버화(C7·C8) ──
await as(owner);
await assert.rejects(sessions("s1", "cancel_log", { logId: (await logs("s1"))[0].id }), /출결 기록에서 생긴 차감입니다/);
// 옛 클라이언트 수동 로그(출처 없음) 취소 = +1
await db.collection(`academies/${A}/students/s18/sessionLogs`).doc("old").set({
  recordedAt: Timestamp.now(), recordedByUid: owner.uid, wasExtra: false,
});
assert.equal((await sessions("s18", "cancel_log", { logId: "old" })).sessionBalance, 6);
await as(studentsStaff);
await assert.rejects(sessions("s18", "charge", { count: 4 }), /회차는 원장이나 출결·청구서 권한/);
await as(billStaff);
await db.doc(`academies/${A}/students/s18`).update({ sentSessionPaymentReminder: true });
const ch = await sessions("s18", "charge", { count: 4 });
assert.equal(ch.sessionBalance, 10);
const chLog = (await logs("s18")).find((l) => l.kind === "charge");
assert.equal(chLog.delta, 4);
assert.equal(chLog.source, "charge");
assert.equal((await stu("s18")).sentSessionPaymentReminder, undefined, "충전 → 납부 안내 상태 초기화");
await assert.rejects(sessions("s18", "charge", { count: 0 }), /충전 횟수는 1~999회/);
await assert.rejects(sessions("s2", "charge", { count: 2 }), /회차 방식 원생만/);
assert.equal((await sessions("s18", "cancel_log", { logId: chLog.id })).sessionBalance, 6, "충전 취소 = −n");
// [초기화] — 회차 정보가 있으면 원생 관리만 직원 거부
await as(studentsStaff);
await assert.rejects(sessions("s18", "clear_tuition"), /남은 회차 정보가 있어/);
await as(billStaff);
await sessions("s18", "clear_tuition");
const s18 = await stu("s18");
assert.equal(s18.sessionBalance, undefined);
assert.equal(s18.weeklySessionCount, undefined);

// ── 10. 학부모 출결 기록에 개별 수업 ──
await as(parent);
const hist = await call("getStudentAttendanceHistory", { academyId: A, studentId: "s10" });
const today10 = hist.days.find((d) => d.date === TODAY);
assert.equal(today10.lessons.length, 2);
assert.ok(today10.lessons.every((x) => typeof x.startTime === "string" && x.durationMinutes > 0));
assert.equal(today10.lessons[0].memo, undefined, "메모는 보내지 않음");

// ── 11. 학생 삭제 cascade — 개별 수업도 ──
await as(owner);
await call("deleteAcademyStudent", { academyId: A, studentId: "s10" });
assert.equal((await lessons("s10")).length, 0);

// ── 12. [일괄 적용(매월)] — 회차 필드가 있는 원생이 있으면 원생 관리만 직원 거부, 원장은 모두 지움 ──
await as(studentsStaff);
await assert.rejects(call("applyDefaultTuition", { academyId: A, type: "monthly_fixed", dueDay: 10 }), /남은 회차 정보가 있어/);
await as(owner);
const ap = await call("applyDefaultTuition", { academyId: A, type: "monthly_fixed", dueDay: 10, amount: 200000 });
assert.ok(ap.appliedCount > 10);
const s1 = await stu("s1");
assert.equal(s1.sessionBalance, undefined);
assert.equal(s1.weeklySessionCount, undefined);
assert.equal(s1.tuitionDueDayOfMonth, 10);
assert.equal((await db.doc(`academies/${A}/meta/sessionTuitionSettings`).get()).get("defaultTuitionType"), "monthly_fixed");

await signOut(auth);
console.log("SMOKE OK session-3c");
process.exit(0);
