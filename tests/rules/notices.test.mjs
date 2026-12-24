/**
 * 3-E 공지 규칙 테스트 — 새 컬렉션(`notices`·`noticeReceipts`·`noticeDispatches`·`noticeMeta`)은
 * 원장을 포함해 누구도 읽고 쓰지 못한다(콜러블로만). 학부모의 공지 벨은 본인이 읽고 지울 수만 있다.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { assertFails, assertSucceeds, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";

const ACADEMY = "o1_a1";
const OWNER = "owner-uid";
const STAFF = {
  "staff-notices": ["lessons.notices"],
  "staff-log": ["lessons.notificationLog"],
  "staff-teacher": [],
};
const PARENT = "parent-uid";
const NOTICE = "notice-0001";
const BELL = `users/${PARENT}/dashboardBellItems/notice_${ACADEMY}_${NOTICE}`;

let testEnv;
const dbAs = (uid, claims) => testEnv.authenticatedContext(uid, claims).firestore();
const P = (...segments) => ["academies", ACADEMY, ...segments].join("/");

const DOCS = {
  [P("notices", NOTICE)]: {
    title: "t",
    recipientStudentIds: ["s1"],
    listKeys: ["author:staff-teacher"],
    authorUid: "staff-teacher",
  },
  [P("noticeReceipts", `${NOTICE}_${PARENT}`)]: { noticeId: NOTICE, parentUid: PARENT },
  [P("noticeDispatches", `${NOTICE}_publish`)]: { noticeId: NOTICE, kind: "publish" },
  [P("noticeMeta", "pins")]: { ids: [NOTICE] },
};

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
    await setDoc(doc(db, "academies/o2_a1"), { ownerUid: "other-owner" });
    await setDoc(doc(db, "academies/o2_a1/staff/other-staff"), {
      authUid: "other-staff",
      status: "active",
      permissions: ["lessons.notices"],
    });
    for (const [path, data] of Object.entries(DOCS)) await setDoc(doc(db, path), data);
    await setDoc(doc(db, BELL), { kind: "notice", academyId: ACADEMY, noticeId: NOTICE });
  });
});

const ACTORS = {
  원장: () => dbAs(OWNER),
  "공지 권한 직원": () => dbAs("staff-notices"),
  "알림 기록 권한 직원": () => dbAs("staff-log"),
  "선생님(작성자)": () => dbAs("staff-teacher"),
  학부모: () => dbAs(PARENT),
  키오스크: () => dbAs(`kiosk_${ACADEMY}`, { role: "kiosk", kioskAcademyId: ACADEMY }),
  "다른 학원 직원": () => dbAs("other-staff"),
  "로그인 안 함": () => testEnv.unauthenticatedContext().firestore(),
};

describe("공지 컬렉션 — 서버만", () => {
  for (const [who, db] of Object.entries(ACTORS)) {
    it(`${who}: 읽기·목록·쓰기·지우기 모두 거부`, async () => {
      for (const path of Object.keys(DOCS)) {
        const col = path.slice(0, path.lastIndexOf("/"));
        await assertFails(getDoc(doc(db(), path)));
        await assertFails(getDocs(collection(db(), col)));
        await assertFails(updateDoc(doc(db(), path), { x: 1 }));
        await assertFails(deleteDoc(doc(db(), path)));
        await assertFails(setDoc(doc(db(), `${col}/new-doc-0001`), { x: 1 }));
      }
    });
  }

  it("내 것만 고르는 조회·collectionGroup 조회도 거부", async () => {
    await assertFails(getDocs(query(collection(dbAs(PARENT), P("noticeReceipts")), where("parentUid", "==", PARENT))));
    await assertFails(
      getDocs(query(collection(dbAs("staff-teacher"), P("notices")), where("authorUid", "==", "staff-teacher"))),
    );
    for (const name of ["notices", "noticeReceipts", "noticeDispatches"]) {
      await assertFails(getDocs(collectionGroup(dbAs(OWNER), name)));
    }
  });
});

describe("공지 벨", () => {
  it("본인은 읽고 지울 수 있고, 만들거나 고치지 못한다. 남은 읽지도 못한다", async () => {
    await assertSucceeds(getDoc(doc(dbAs(PARENT), BELL)));
    await assertFails(updateDoc(doc(dbAs(PARENT), BELL), { body: "x" }));
    await assertFails(setDoc(doc(dbAs(PARENT), `users/${PARENT}/dashboardBellItems/forged`), { kind: "notice" }));
    await assertFails(getDoc(doc(dbAs(OWNER), BELL)));
    await assertSucceeds(deleteDoc(doc(dbAs(PARENT), BELL)));
  });
});
