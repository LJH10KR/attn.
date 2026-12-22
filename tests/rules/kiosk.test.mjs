/**
 * 3-D 키오스크 규칙 테스트 — 키오스크 전용 토큰(`kioskAcademyId` 클레임)은 어떤 문서도 읽고 쓰지 못하고,
 * 번호표(`checkInNumbers`)·기기 목록(`kioskDevices`)은 원장·전체설정 권한만 읽는다(선생님·학부모 거부).
 */
import { after, before, beforeEach, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { assertFails, assertSucceeds, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, deleteDoc, doc, getDoc, getDocs, query, setDoc, updateDoc, where } from "firebase/firestore";

const ACADEMY = "o1_a1";
const OWNER = "owner-uid";
const KIOSK_UID = `kiosk_${ACADEMY}`;
const KIOSK_CLAIMS = { role: "kiosk", kioskAcademyId: ACADEMY };
const STAFF = {
  "staff-general": ["settings.general"],
  "staff-attendance": ["lessons.attendance"],
  "staff-students": ["operations.students"],
  "staff-teacher": [],
};
const PARENT = "parent-uid";
const STUDENT = "student-1";

let testEnv;
const dbAs = (uid, claims) => testEnv.authenticatedContext(uid, claims).firestore();
const P = (...segments) => ["academies", ACADEMY, ...segments].join("/");

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: "demo-attn",
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
  });
});
after(async () => {
  await testEnv?.cleanup();
});
beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, P()), { ownerUid: OWNER, name: "테스트 학원" });
    for (const [uid, permissions] of Object.entries(STAFF)) {
      await setDoc(doc(db, P("staff", uid)), { authUid: uid, status: "active", roleId: "custom", permissions });
    }
    await setDoc(doc(db, P("parents", PARENT)), { authUid: PARENT, status: "active" });
    await setDoc(doc(db, P("students", STUDENT)), {
      name: "학생", status: "enrolled", parentUids: [PARENT], teacherUids: ["staff-teacher"], guardians: [],
    });
    await setDoc(doc(db, P("students", STUDENT, "attendanceRecords", "2026-12-18")), { status: "present", academyId: ACADEMY });
    await setDoc(doc(db, P("checkInNumbers", "1234")), { studentId: STUDENT });
    await setDoc(doc(db, P("kioskDevices", "dev-1")), { name: "키오스크 1" });
    await setDoc(doc(db, P("meta", "kioskSettings")), { checkInNumberEnabled: true, passwordSet: true });
    await setDoc(doc(db, P("secrets", "kiosk")), { passwordHash: {}, deviceIds: ["dev-1"] });
    await setDoc(doc(db, P("students", STUDENT, "serverSecrets", "checkInNumber")), { number: "1234" });
    await setDoc(doc(db, `users/${KIOSK_UID}`), { note: "있어도 못 읽는다" });
    await setDoc(doc(db, `users/${KIOSK_UID}/pushSubscriptions/s1`), { token: "x" });
    await setDoc(doc(db, `users/${KIOSK_UID}/dashboardBellItems/b1`), { kind: "x" });
    await setDoc(doc(db, "users/plain-uid"), { note: "일반 사용자" });
  });
});

describe("키오스크 토큰 — 아무것도 열지 않는다", () => {
  const kiosk = () => dbAs(KIOSK_UID, KIOSK_CLAIMS);

  it("자기 users 문서·하위 컬렉션을 읽고 만들지 못한다(일반 로그인 사용자는 되는 곳)", async () => {
    await assertFails(getDoc(doc(kiosk(), `users/${KIOSK_UID}`)));
    await assertFails(setDoc(doc(kiosk(), `users/${KIOSK_UID}`), { a: 1 }));
    await assertFails(updateDoc(doc(kiosk(), `users/${KIOSK_UID}`), { a: 1 }));
    await assertFails(setDoc(doc(kiosk(), `users/${KIOSK_UID}/pushSubscriptions/s2`), { token: "y" }));
    await assertFails(getDoc(doc(kiosk(), `users/${KIOSK_UID}/dashboardBellItems/b1`)));
    await assertFails(deleteDoc(doc(kiosk(), `users/${KIOSK_UID}/dashboardBellItems/b1`)));
    // 대조: 일반 사용자는 본인 문서를 읽고 쓴다
    await assertSucceeds(getDoc(doc(dbAs("plain-uid"), "users/plain-uid")));
    await assertSucceeds(setDoc(doc(dbAs("plain-uid"), "users/plain-uid"), { note: "수정" }));
  });

  it("X2: 키오스크 클레임이 없어도 uid가 kiosk_ 로 시작하면(키오스크 계정에 로그인 수단을 연결한 세션) 똑같이 거부", async () => {
    const linked = () => dbAs(KIOSK_UID); // 클레임 없음 — 이메일·Google 연결 뒤 로그인한 세션이 이 모양
    await assertFails(getDoc(doc(linked(), `users/${KIOSK_UID}`)));
    await assertFails(setDoc(doc(linked(), `users/${KIOSK_UID}`), { a: 1 }));
    await assertFails(updateDoc(doc(linked(), `users/${KIOSK_UID}`), { a: 1 }));
    await assertFails(setDoc(doc(linked(), `users/${KIOSK_UID}/pushSubscriptions/s2`), { token: "y" }));
    await assertFails(getDoc(doc(linked(), `users/${KIOSK_UID}/dashboardBellItems/b1`)));
    await assertFails(getDoc(doc(linked(), P())));
    await assertFails(getDoc(doc(linked(), P("students", STUDENT))));
    await assertFails(getDocs(collection(linked(), P("students"))));
    await assertFails(getDoc(doc(linked(), P("checkInNumbers", "1234"))));
    await assertFails(getDocs(collection(linked(), P("kioskDevices"))));
    // 다른 학원의 키오스크 uid도 같다
    await assertFails(getDoc(doc(dbAs("kiosk_o9_a9"), P("students", STUDENT))));
  });

  it("학원 문서·원생·출결·번호표·기기·설정·비밀번호 문서 전부 거부", async () => {
    const db = kiosk();
    await assertFails(getDoc(doc(db, P())));
    await assertFails(getDoc(doc(db, P("students", STUDENT))));
    await assertFails(getDocs(collection(db, P("students"))));
    await assertFails(getDoc(doc(db, P("students", STUDENT, "attendanceRecords", "2026-12-18"))));
    await assertFails(getDoc(doc(db, P("checkInNumbers", "1234"))));
    await assertFails(getDocs(query(collection(db, P("checkInNumbers")), where("studentId", "==", STUDENT))));
    await assertFails(getDoc(doc(db, P("kioskDevices", "dev-1"))));
    await assertFails(getDocs(collection(db, P("kioskDevices"))));
    await assertFails(getDoc(doc(db, P("meta", "kioskSettings"))));
    await assertFails(getDoc(doc(db, P("secrets", "kiosk"))));
    await assertFails(getDoc(doc(db, P("students", STUDENT, "serverSecrets", "checkInNumber"))));
    await assertFails(setDoc(doc(db, P("students", STUDENT)), { name: "x" }));
    await assertFails(setDoc(doc(db, P("checkInNumbers", "9999")), { studentId: STUDENT }));
    await assertFails(setDoc(doc(db, P("kioskDevices", "dev-9")), { name: "x" }));
  });

  it("원장 uid와 같은 uid로 키오스크 클레임이 붙어도(위조 가정) 원장 권한이 열리지 않는다", async () => {
    const db = dbAs(OWNER, KIOSK_CLAIMS);
    await assertFails(getDoc(doc(db, P("students", STUDENT))));
    await assertFails(getDoc(doc(db, P("kioskDevices", "dev-1"))));
  });
});

describe("번호표·기기 목록 읽기 권한", () => {
  it("원장·전체설정 권한은 읽고, 선생님·출결 직원·원생관리 직원·학부모는 거부", async () => {
    for (const uid of [OWNER, "staff-general"]) {
      await assertSucceeds(getDoc(doc(dbAs(uid), P("checkInNumbers", "1234"))));
      await assertSucceeds(getDocs(query(collection(dbAs(uid), P("checkInNumbers")), where("studentId", "==", STUDENT))));
      await assertSucceeds(getDocs(collection(dbAs(uid), P("kioskDevices"))));
    }
    for (const uid of ["staff-attendance", "staff-students", "staff-teacher", PARENT, "stranger"]) {
      await assertFails(getDoc(doc(dbAs(uid), P("checkInNumbers", "1234"))));
      await assertFails(getDocs(query(collection(dbAs(uid), P("checkInNumbers")), where("studentId", "==", STUDENT))));
      await assertFails(getDocs(collection(dbAs(uid), P("kioskDevices"))));
      await assertFails(getDoc(doc(dbAs(uid), P("kioskDevices", "dev-1"))));
    }
  });

  it("원장·전체설정도 번호표·기기·비밀번호 문서를 쓰지 못한다(서버만)", async () => {
    for (const uid of [OWNER, "staff-general"]) {
      const db = dbAs(uid);
      await assertFails(setDoc(doc(db, P("checkInNumbers", "5555")), { studentId: STUDENT }));
      await assertFails(deleteDoc(doc(db, P("checkInNumbers", "1234"))));
      await assertFails(setDoc(doc(db, P("kioskDevices", "dev-2")), { name: "x" }));
      await assertFails(deleteDoc(doc(db, P("kioskDevices", "dev-1"))));
      await assertFails(getDoc(doc(db, P("secrets", "kiosk"))));
      await assertFails(getDoc(doc(db, P("students", STUDENT, "serverSecrets", "checkInNumber"))));
    }
  });

  it("선생님은 학생 문서를 읽어도 그 안에서 번호를 얻을 수 없다(번호는 학생 문서에 없음)", async () => {
    const snap = await assertSucceeds(getDoc(doc(dbAs("staff-teacher"), P("students", STUDENT))));
    const data = snap.data();
    for (const key of Object.keys(data)) {
      if (/number|pin/i.test(key)) throw new Error(`학생 문서에 번호 관련 필드: ${key}`);
    }
  });
});
