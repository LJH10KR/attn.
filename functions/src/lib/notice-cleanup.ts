import * as admin from "firebase-admin";
import { FieldValue, type DocumentReference } from "firebase-admin/firestore";
import { batchDeleteRefs, chunkArray, deleteQueryDocs } from "./firestore-cleanup";
import {
  noticeBellRef,
  noticePinsRef,
  noticeReceiptsCol,
  noticesCol,
  readNotice,
  studentsCol,
  toNoticeStudent,
} from "./notice-access";
import { mapLimit, matchNoticeChildren } from "./notice-rules";
import { readUidList } from "./parent-recipients";

/**
 * 공지가 얽힌 지우기(3-E 6장). `parent-links.ts`를 가져오지 않는다(그쪽이 이 파일을 쓴다).
 */

const CONCURRENCY = 20;

const userBells = (db: admin.firestore.Firestore, uid: string) => db.collection(`users/${uid}/dashboardBellItems`);

/** 그 계정의 벨 중 이 학원 것 전부(종류 무관) */
export async function deleteAcademyBellsForUser(
  db: admin.firestore.Firestore,
  uid: string,
  academyId: string,
): Promise<void> {
  if (!uid || uid.includes("/")) return;
  await deleteQueryDocs(db, userBells(db, uid).where("academyId", "==", academyId));
}

/** 학원 삭제 — 계정이 남는 사람(다른 학원·관리자)의 그 학원 벨. `recursiveDelete`는 `users/`까지 가지 않는다(R3) */
export async function deleteAcademyBellsForUsers(
  db: admin.firestore.Firestore,
  academyId: string,
  uids: Iterable<string>,
): Promise<void> {
  await mapLimit([...new Set(uids)], CONCURRENCY, (uid) => deleteAcademyBellsForUser(db, uid, academyId));
}

/**
 * 공지 하나를 끝까지 지움 — `deletingAt` + 고정 목록(보내기·열기가 이때부터 멈춤) → 벨 → 기록 → 글.
 * 중간에 끊겨도 다시 부르면 이어서 지운다. 알림 기록은 남는다.
 */
export async function deleteNoticeCompletely(
  db: admin.firestore.Firestore,
  academyId: string,
  noticeId: string,
): Promise<void> {
  const ref = noticesCol(db, academyId).doc(noticeId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    tx.set(noticePinsRef(db, academyId), { ids: FieldValue.arrayRemove(noticeId) }, { merge: true });
    if (snap.exists) tx.update(ref, { deletingAt: FieldValue.serverTimestamp(), pinned: false });
  });
  const receipts = await noticeReceiptsCol(db, academyId).where("noticeId", "==", noticeId).get();
  await batchDeleteRefs(
    db,
    receipts.docs.map((d) => noticeBellRef(db, String(d.get("parentUid")), academyId, noticeId)),
  );
  await batchDeleteRefs(db, receipts.docs.map((d) => d.ref));
  await ref.delete();
}

/** 학부모 계정 삭제·탈퇴 — 연결을 모두 해제한 뒤, 학부모 문서를 지우기 전에(R3) */
export async function deleteParentNoticeData(
  db: admin.firestore.Firestore,
  academyId: string,
  parentUid: string,
  authUid: string,
): Promise<void> {
  await deleteQueryDocs(db, noticeReceiptsCol(db, academyId).where("parentUid", "==", parentUid));
  await deleteAcademyBellsForUser(db, authUid, academyId);
}

/**
 * 원생 삭제 — 대상·기록에서 원생 ID를 뺀다. 원생이 없어져 비는 개인별 공지는 글 전체를 지운다.
 * 원생 문서를 지우기 **전과 후에 한 번씩** 부른다(그 사이 게시된 개인별 공지).
 */
export async function removeStudentFromNotices(
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
): Promise<void> {
  const notices = await noticesCol(db, academyId).where("recipientStudentIds", "array-contains", studentId).get();
  await mapLimit(notices.docs, CONCURRENCY, async (doc) => {
    const emptiedPersonal = await db.runTransaction(async (tx) => {
      const notice = readNotice(await tx.get(doc.ref));
      if (!notice) return false;
      const rest = notice.recipientStudentIds.filter((id) => id !== studentId);
      if (notice.targetKind === "student" && rest.length === 0) return true;
      tx.update(doc.ref, { recipientStudentIds: rest });
      return false;
    });
    if (emptiedPersonal) await deleteNoticeCompletely(db, academyId, doc.id);
  });

  const receipts = await noticeReceiptsCol(db, academyId).where("studentIds", "array-contains", studentId).get();
  await mapLimit(receipts.docs, CONCURRENCY, async (doc) => {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(doc.ref);
      if (!snap.exists) return;
      let rest = readUidList(snap.get("studentIds")).filter((id) => id !== studentId);
      const parentUid = String(snap.get("parentUid"));
      const noticeId = String(snap.get("noticeId"));
      // 비면 지금 값으로 다시 본다 — 보낸 뒤에 연결된 형제도 대상이면 읽음·벨을 남긴다
      if (rest.length === 0) {
        rest = (await targetChildIdsInTx(tx, db, academyId, noticeId, parentUid)).filter((id) => id !== studentId);
      }
      if (rest.length > 0) {
        tx.update(doc.ref, { studentIds: rest });
        return;
      }
      tx.delete(doc.ref);
      tx.delete(noticeBellRef(db, parentUid, academyId, noticeId));
    });
  });
}

/** 그 계정의 지금 대상 자녀(재원·휴원, 연결 중) — 공지가 없거나 삭제 중이면 없음. 트랜잭션의 읽기 단계에서 부른다 */
async function targetChildIdsInTx(
  tx: FirebaseFirestore.Transaction,
  db: admin.firestore.Firestore,
  academyId: string,
  noticeId: string,
  parentUid: string,
): Promise<string[]> {
  const notice = readNotice(await tx.get(noticesCol(db, academyId).doc(noticeId)));
  if (!notice || notice.deleting) return [];
  const children = await tx.get(studentsCol(db, academyId).where("parentUids", "array-contains", parentUid));
  return matchNoticeChildren(
    { ...notice, recipientStudentIds: new Set(notice.recipientStudentIds) },
    children.docs.map(toNoticeStudent),
  ).targetChildIds;
}

/**
 * 원생–보호자 연결이 끊긴 계정의 벨(R7) — 지금 값을 다시 읽어 맞춘다(같은 이벤트가 여러 번 와도 같은 결과).
 * 공지 벨 먼저(하나씩), 그다음 출결 벨(수백 개까지 쌓이므로 400개씩).
 * - 공지 벨: **지금** 대상 자녀가 하나도 없으면 지움(기록의 `studentIds`는 믿지 않음).
 * - 그 원생의 출결 벨: 그 사이 다시 연결됐으면 남기고, 아니면 지움 — 확인과 지우기는 묶음마다 한 트랜잭션.
 */
export async function cleanupBellsAfterUnlink(
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
  removedUids: readonly string[],
): Promise<void> {
  await mapLimit(removedUids, CONCURRENCY, async (uid) => {
    if (!uid || uid.includes("/")) return;
    const bells = await userBells(db, uid).where("academyId", "==", academyId).get();
    const attendance: DocumentReference[] = [];
    for (const bell of bells.docs) {
      if (bell.get("kind") === "notice") {
        const noticeId = String(bell.get("noticeId") ?? "");
        if (!noticeId) continue;
        await db.runTransaction(async (tx) => {
          if ((await targetChildIdsInTx(tx, db, academyId, noticeId, uid)).length === 0) tx.delete(bell.ref);
        });
      } else if (bell.get("studentId") === studentId) {
        attendance.push(bell.ref);
      }
    }
    for (const refs of chunkArray(attendance, 400)) {
      await db.runTransaction(async (tx) => {
        const student = await tx.get(studentsCol(db, academyId).doc(studentId));
        if (readUidList(student.get("parentUids")).includes(uid)) return;
        for (const ref of refs) tx.delete(ref);
      });
    }
  });
}
