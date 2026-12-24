import * as admin from "firebase-admin";
import { FieldPath, Timestamp, type Transaction } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { actorHasPermission, resolveAcademyActor, type AcademyActor } from "./academy-access";
import { academyDeletionRef } from "./academy-deletion-state";
import {
  chunkIds,
  matchNoticeChildren,
  MSG_NOTICE_FORBIDDEN,
  noticeBellId,
  type AudienceStudent,
  type NoticeStudent,
  type NoticeTargetKind,
  type NoticeViewer,
  type TeacherScope,
} from "./notice-rules";
import { readUidList } from "./parent-recipients";
import { normalizeStudentStatus } from "./student-profile";

/**
 * 공지(3-E)의 문서 경로·읽기 — 새 컬렉션은 모두 서버만 읽고 쓴다(규칙 기본 거부).
 * - `notices/{noticeId}` 공지, `noticeReceipts/{noticeId}_{parentUid}` 계정별 보냄·읽음,
 *   `noticeDispatches/{noticeId}_{요청 ID}` 보내기 = 알림 기록 한 줄, `noticeMeta/pins` 상단 고정.
 */

export function noticesCol(db: admin.firestore.Firestore, academyId: string) {
  return db.collection(`academies/${academyId}/notices`);
}

export function noticeReceiptsCol(db: admin.firestore.Firestore, academyId: string) {
  return db.collection(`academies/${academyId}/noticeReceipts`);
}

export function noticeReceiptRef(db: admin.firestore.Firestore, academyId: string, noticeId: string, parentUid: string) {
  return noticeReceiptsCol(db, academyId).doc(`${noticeId}_${parentUid}`);
}

export function noticeDispatchRef(db: admin.firestore.Firestore, academyId: string, noticeId: string, requestId: string) {
  return db.doc(`academies/${academyId}/noticeDispatches/${noticeId}_${requestId}`);
}

export function noticePinsRef(db: admin.firestore.Firestore, academyId: string) {
  return db.doc(`academies/${academyId}/noticeMeta/pins`);
}

export function noticeBellRef(db: admin.firestore.Firestore, uid: string, academyId: string, noticeId: string) {
  return db.doc(`users/${uid}/dashboardBellItems/${noticeBellId(academyId, noticeId)}`);
}

export function studentsCol(db: admin.firestore.Firestore, academyId: string) {
  return db.collection(`academies/${academyId}/students`);
}

export type NoticeRecord = {
  id: string;
  title: string;
  body: string;
  targetKind: NoticeTargetKind;
  classIds: string[];
  classNames: string[];
  includeOnLeave: boolean;
  recipientStudentIds: string[];
  pinned: boolean;
  authorUid: string;
  authorName: string;
  authorAsAcademy: boolean;
  publishedAtMs: number;
  notifiedAtMs: number;
  editedAtMs: number | null;
  seq: number;
  lastAlertAtMs: number;
  alertDay: string;
  alertDayCount: number;
  contentHash: string;
  deleting: boolean;
};

const millis = (v: unknown): number | null => (v instanceof Timestamp ? v.toMillis() : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function readNotice(snap: FirebaseFirestore.DocumentSnapshot): NoticeRecord | null {
  if (!snap.exists) return null;
  const d = snap.data() ?? {};
  const kind = d.targetKind;
  return {
    id: snap.id,
    title: str(d.title),
    body: str(d.body),
    targetKind: kind === "class" || kind === "student" ? kind : "all",
    classIds: readUidList(d.classIds),
    classNames: Array.isArray(d.classNames) ? d.classNames.filter((x): x is string => typeof x === "string") : [],
    includeOnLeave: d.includeOnLeave === true,
    recipientStudentIds: readUidList(d.recipientStudentIds),
    pinned: d.pinned === true,
    authorUid: str(d.authorUid),
    authorName: str(d.authorName),
    authorAsAcademy: d.authorAsAcademy === true,
    publishedAtMs: millis(d.publishedAt) ?? 0,
    notifiedAtMs: millis(d.notifiedAt) ?? 0,
    editedAtMs: millis(d.editedAt),
    seq: typeof d.seq === "number" ? d.seq : 1,
    lastAlertAtMs: millis(d.lastAlertAt) ?? 0,
    alertDay: str(d.alertDay),
    alertDayCount: typeof d.alertDayCount === "number" ? d.alertDayCount : 0,
    contentHash: str(d.contentHash),
    deleting: d.deletingAt != null,
  };
}

export function toNoticeStudent(d: FirebaseFirestore.DocumentSnapshot): NoticeStudent {
  return { id: d.id, status: normalizeStudentStatus(d.get("status")), classIds: readUidList(d.get("classIds")) };
}

export function toAudienceStudent(d: FirebaseFirestore.DocumentSnapshot): AudienceStudent {
  return { id: d.id, status: normalizeStudentStatus(d.get("status")), parentUids: readUidList(d.get("parentUids")) };
}

/** 문서 여러 개를 ID로 — `getAll` 한 번에 300개씩 */
export async function getAllByIds(
  db: admin.firestore.Firestore,
  col: FirebaseFirestore.CollectionReference,
  ids: readonly string[],
): Promise<FirebaseFirestore.DocumentSnapshot[]> {
  const out: FirebaseFirestore.DocumentSnapshot[] = [];
  for (const chunk of chunkIds(ids, 300)) {
    out.push(...(await db.getAll(...chunk.map((id) => col.doc(id)))));
  }
  return out;
}

/** 대상 원생과 그 보호자 중 `active` 계정 — 보내기·현황·선생님 읽음 수(원본 문서만) */
export async function loadAudienceSources(
  db: admin.firestore.Firestore,
  academyId: string,
  studentIds: readonly string[],
): Promise<{
  students: Map<string, AudienceStudent>;
  studentSnaps: FirebaseFirestore.DocumentSnapshot[];
  parentSnaps: FirebaseFirestore.DocumentSnapshot[];
  activeParentUids: Set<string>;
}> {
  const studentSnaps = (await getAllByIds(db, studentsCol(db, academyId), studentIds)).filter((d) => d.exists);
  const students = new Map(studentSnaps.map((d) => [d.id, toAudienceStudent(d)]));
  const uids = [...new Set([...students.values()].flatMap((s) => s.parentUids))];
  const parentSnaps = await getAllByIds(db, db.collection(`academies/${academyId}/parents`), uids);
  const activeParentUids = new Set(parentSnaps.filter((d) => d.exists && d.get("status") === "active").map((d) => d.id));
  return { students, studentSnaps, parentSnaps, activeParentUids };
}

export type NoticeAccess =
  /** 학원이 없거나 삭제 중, 또는 학부모 계정이 `active`가 아님 — 아무것도 건드리지 않음 */
  | { state: "blocked" }
  /** 공지가 없거나 삭제 중 — 열기는 벨을 지움 */
  | { state: "notice_gone" }
  | {
      state: "ok";
      notice: NoticeRecord;
      academyName: string;
      /** 자녀 ID → 이름 */
      childNames: Map<string, string>;
      targetChildIds: string[];
      pinnedChildIds: string[];
    };

/**
 * 보내기·열기 트랜잭션이 함께 쓰는 읽기와 판단(R2) — 트랜잭션 안에서 **지금** 문서를 다시 읽는다.
 * 1. 학원 있음·삭제 표시 없음, 학부모 `active`, 공지 있음·`deletingAt` 없음.
 * 2. 자녀 = `parentUids array-contains uid` 조회(대상 원생을 ID로 하나씩 읽지 않음) 중 재원·휴원.
 * 3. 대상 자녀 / 고정으로만 보임 / 둘 다 아님.
 * 쓰기는 호출 측이 이 뒤에 한다(트랜잭션은 읽기가 먼저).
 */
export async function readNoticeAccessInTx(
  tx: Transaction,
  db: admin.firestore.Firestore,
  academyId: string,
  noticeId: string,
  uid: string,
): Promise<NoticeAccess> {
  const [academy, deletion, parent, noticeSnap] = await tx.getAll(
    db.doc(`academies/${academyId}`),
    academyDeletionRef(db, academyId),
    db.doc(`academies/${academyId}/parents/${uid}`),
    noticesCol(db, academyId).doc(noticeId),
  );
  if (!academy!.exists || deletion!.exists) return { state: "blocked" };
  if (!parent!.exists || parent!.get("status") !== "active") return { state: "blocked" };
  const notice = readNotice(noticeSnap!);
  if (!notice || notice.deleting) return { state: "notice_gone" };
  const childSnap = await tx.get(studentsCol(db, academyId).where("parentUids", "array-contains", uid));
  const children = childSnap.docs.map(toNoticeStudent);
  const match = matchNoticeChildren(
    { ...notice, recipientStudentIds: new Set(notice.recipientStudentIds) },
    children,
  );
  return {
    state: "ok",
    notice,
    academyName: str(academy!.get("name")),
    childNames: new Map(childSnap.docs.map((d) => [d.id, str(d.get("name"))])),
    ...match,
  };
}

export type NoticeActor = NoticeViewer & {
  isOwner: boolean;
  actor: AcademyActor;
};

/** 선생님 범위(원본 문서) — 담당 반(종강 제외, `classContributedTeacherUids`와 같은 뜻)과 담당 원생 */
async function loadTeacherScope(db: admin.firestore.Firestore, academyId: string, uid: string): Promise<TeacherScope> {
  const [classes, students] = await Promise.all([
    db.collection(`academies/${academyId}/classes`).where("teacherUids", "array-contains", uid).get(),
    studentsCol(db, academyId).where("teacherUids", "array-contains", uid).select().get(),
  ]);
  return {
    classIds: new Set(classes.docs.filter((d) => d.get("status") !== "ended").map((d) => d.id)),
    studentIds: new Set(students.docs.map((d) => d.id)),
  };
}

/**
 * 공지의 작업 주체 — 관리자급(원장·`lessons.notices`)이면 선생님 범위를 읽지 않는다.
 * 학원 직원이 아니면 거부. 담당도 권한도 없는 직원은 빈 범위로 통과하고 함수마다 거른다
 * (자기가 쓴 글의 내용은 볼 수 있어야 함 — Q5).
 */
export async function loadNoticeActor(db: admin.firestore.Firestore, academyId: string, uid: string): Promise<NoticeActor> {
  const actor = await resolveAcademyActor(db, academyId, uid);
  if (!actor) throw new HttpsError("permission-denied", MSG_NOTICE_FORBIDDEN);
  const manager = actorHasPermission(actor, "lessons.notices");
  const scope = manager
    ? { classIds: new Set<string>(), studentIds: new Set<string>() }
    : await loadTeacherScope(db, academyId, uid);
  return { uid, actor, isOwner: actor.kind === "owner", manager, scope };
}

export type NoticeCursor = { at: number; id: string };

export function parseNoticeCursor(raw: unknown): NoticeCursor | null {
  if (raw === undefined || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.at !== "number" || !Number.isInteger(c.at) || typeof c.id !== "string" || !c.id || c.id.includes("/")) {
    throw new HttpsError("invalid-argument", "요청이 올바르지 않습니다.");
  }
  return { at: c.at, id: c.id };
}

/** 마지막으로 알린 시각 순(같으면 ID 역순) — 커서도 같은 두 값 */
export function orderByNotified(query: FirebaseFirestore.Query, cursor: NoticeCursor | null): FirebaseFirestore.Query {
  const ordered = query.orderBy("notifiedAt", "desc").orderBy(FieldPath.documentId(), "desc");
  return cursor ? ordered.startAfter(Timestamp.fromMillis(cursor.at), cursor.id) : ordered;
}

export function compareByNotified(a: { notifiedAtMs: number; id: string }, b: { notifiedAtMs: number; id: string }): number {
  if (a.notifiedAtMs !== b.notifiedAtMs) return b.notifiedAtMs - a.notifiedAtMs;
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

/** 고정한 공지들(없는 글·삭제 중 제외), 알린 시각 순 */
export async function loadPinnedNotices(db: admin.firestore.Firestore, academyId: string): Promise<NoticeRecord[]> {
  const ids = readUidList((await noticePinsRef(db, academyId).get()).get("ids"));
  const snaps = await getAllByIds(db, noticesCol(db, academyId), ids);
  return snaps
    .map(readNotice)
    .filter((n): n is NoticeRecord => n !== null && !n.deleting && n.pinned)
    .sort(compareByNotified);
}
