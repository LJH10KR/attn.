import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { academyOptionsRef, readOptionItems } from "./academy-options";
import { assertPermission } from "./lib/academy-access";
import { academyAcceptsWrites } from "./lib/academy-deletion-state";
import { academySeqMetaPath, formatStudentAttnId } from "./lib/attn-id";
import { ensureCheckInNumber } from "./lib/check-in-numbers";
import { deleteStudentDocs } from "./lib/firestore-cleanup";
import { cleanupBellsAfterUnlink, removeStudentFromNotices } from "./lib/notice-cleanup";
import { parseOptionalKrPhone } from "./lib/kr-phone";
import { parentDocRef, refreshParentLinkSummary, syncStudentPaymentParents } from "./lib/parent-links";
import { autoLinkNewGuardianPhones, newGuardianPhoneKeys } from "./lib/parent-auto-link";
import { changedLinkedGuardianPhones, phoneNoticeActionFor } from "./lib/parent-phone-change";
import { sendParentAppPush } from "./lib/parent-push";
import { readUidList } from "./lib/parent-recipients";
import {
  deriveGuardianFields,
  parseGuardiansInput,
  readGuardians,
} from "./lib/student-guardians";
import { isStudentStatus, kstYear, type StudentStatus } from "./lib/student-profile";
import { newStudentDocFields, parseStudentName, parseStudentSchool, resolveGrade } from "./lib/student-create";
import { isRetriableError, MAX_TRIGGER_RETRY_AGE_MS, triggerEventAgeMs } from "./lib/trigger-retry";

/**
 * 운영 › 원생 관리 — `academies/{academyId}/students/{studentId}`의 원생 정보.
 * 원생은 학부모 계정 없이 먼저 존재하고, 보호자는 `guardians[]` 연락처 목록이다.
 * 학생 문서의 클라이언트 생성·원생 정보 수정은 규칙에서 막혀 있으며 이 함수들만 쓴다.
 * 파생 필드(`guardianPhones`·`parentUids`·`teacherUids`)와 `classIds`·`linkedParentUid`는 받지 않는다.
 * 학원 내부 메모는 학부모가 읽는 학생 문서가 아니라 `studentNotes/{studentId}`에 둔다.
 * 원비·회차 필드는 4단계까지 기존 화면이 규칙 범위 안에서 직접 쓴다.
 */

const MAX_MEMO_LENGTH = 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function requireString(raw: unknown, message: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.includes("/")) {
    throw new HttpsError("invalid-argument", message);
  }
  return s;
}

/** "YYYY-MM-DD" 또는 빈 값 — 실존 날짜만 */
function parseOptionalDate(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "string" || !DATE_RE.test(raw)) {
    throw new HttpsError("invalid-argument", "최초 등원일 형식이 올바르지 않습니다.");
  }
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    throw new HttpsError("invalid-argument", "최초 등원일 형식이 올바르지 않습니다.");
  }
  return raw;
}

function parseStatus(raw: unknown): StudentStatus {
  if (isStudentStatus(raw)) return raw;
  throw new HttpsError("invalid-argument", "원생 상태가 올바르지 않습니다.");
}

/** 3-D: 재원(enrolled) 원생이면 출첵번호를 보장한다 — 실패는 기록만 하고 저장 결과는 그대로 */
async function ensureNumberQuietly(
  db: admin.firestore.Firestore,
  academyId: string,
  studentId: string,
  status: string,
): Promise<void> {
  if (status !== "enrolled") return;
  try {
    await ensureCheckInNumber(db, academyId, studentId, "auto");
  } catch (e) {
    logger.error("saveStudent: 출첵번호 발급 실패", { academyId, studentId, e });
  }
}

/** 원생 추가(studentId 없음)·수정 */
export const saveStudent = onCall(async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  }
  const callerUid = request.auth.uid;
  const academyId = requireString(request.data?.academyId, "학원 ID가 필요합니다.");
  const studentIdRaw = request.data?.studentId;
  const studentId =
    studentIdRaw === undefined || studentIdRaw === null || studentIdRaw === ""
      ? null
      : requireString(studentIdRaw, "원생 정보가 올바르지 않습니다.");

  const name = parseStudentName(request.data?.name);
  const school = parseStudentSchool(request.data?.school);
  const phone = parseOptionalKrPhone(request.data?.phone);
  const status = parseStatus(request.data?.status ?? "enrolled");
  const firstAttendedOn = parseOptionalDate(request.data?.firstAttendedOn);
  const memoRaw = request.data?.memo;
  const memo = typeof memoRaw === "string" ? memoRaw.trim() : null;
  if (memo !== null && memo.length > MAX_MEMO_LENGTH) {
    throw new HttpsError("invalid-argument", `메모는 ${MAX_MEMO_LENGTH}자 이하로 입력해 주세요.`);
  }

  const db = admin.firestore();
  await assertPermission(db, academyId, callerUid, request.auth.token, "operations.students");

  const optionsSnap = await academyOptionsRef(db, academyId).get();
  const relationIds = new Set(readOptionItems(optionsSnap.get("guardianRelations")).map((o) => o.id));
  const nowYear = kstYear();
  const studentsCol = db.collection(`academies/${academyId}/students`);

  const profile = {
    name,
    school: school || null,
    phone,
    firstAttendedOn,
  };

  if (!studentId) {
    const guardians = parseGuardiansInput(request.data?.guardians, [], relationIds);
    const grade = resolveGrade(request.data?.grade, null, nowYear);
    const ref = studentsCol.doc();
    const attnId = await db.runTransaction(async (tx) => {
      const seqRef = db.doc(academySeqMetaPath(academyId));
      const seqSnap = await tx.get(seqRef);
      const next = (seqSnap.get("nextStudentSeq") as number) || 1;
      const newAttnId = formatStudentAttnId(academyId, next);
      tx.set(seqRef, { nextStudentSeq: next + 1 }, { merge: true });
      tx.create(ref, newStudentDocFields({ attnId: newAttnId, profile, grade, status, guardians, callerUid }));
      if (memo) {
        tx.set(db.doc(`academies/${academyId}/studentNotes/${ref.id}`), {
          memo,
          updatedByUid: callerUid,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      return newAttnId;
    });
    await ensureNumberQuietly(db, academyId, ref.id, status);
    return { ok: true as const, studentId: ref.id, attnId };
  }

  const ref = studentsCol.doc(studentId);
  const { attnId, noticeParentUids } = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      throw new HttpsError("not-found", "원생 정보를 찾을 수 없습니다.");
    }
    // 보호자 목록을 보내지 않으면 그대로 둔다([]만 전부 삭제). 연결(linkedParentUid)은 이 트랜잭션에서 읽은 값에서만 이어받는다
    const guardiansRaw = request.data?.guardians;
    const before = readGuardians(snap.get("guardians"));
    const guardians =
      guardiansRaw === undefined || guardiansRaw === null ? null : parseGuardiansInput(guardiansRaw, before, relationIds);
    const guardiansPatch = guardians ? { guardians, ...deriveGuardianFields(guardians) } : {};
    // 2-L L3-1-2(★4) — 연결된 칸 번호가 바뀌면 그 학부모 문서에 번호 확인 안내(계정 번호와 같아졌으면 안내 삭제)
    const linkedChanges = guardians ? changedLinkedGuardianPhones(before, guardians) : [];
    const parentSnaps = await Promise.all(linkedChanges.map((c) => tx.get(parentDocRef(db, academyId, c.uid))));
    const grade = resolveGrade(
      request.data?.grade,
      { grade: snap.get("grade"), gradeYear: snap.get("gradeYear") },
      nowYear,
    );
    const statusChanged = snap.get("status") !== status;
    tx.update(ref, {
      ...profile,
      ...grade,
      status,
      ...(statusChanged ? { statusChangedAt: FieldValue.serverTimestamp() } : {}),
      ...guardiansPatch,
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (memo !== null) {
      tx.set(db.doc(`academies/${academyId}/studentNotes/${studentId}`), {
        memo,
        updatedByUid: callerUid,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    const notified: string[] = [];
    linkedChanges.forEach((c, i) => {
      const p = parentSnaps[i]!;
      if (!p.exists) return;
      const field = `phoneNotice.byStudent.${studentId}`;
      if (phoneNoticeActionFor(p.get("phone"), c.phone) === "clear") {
        if (p.get(field) !== undefined) {
          tx.update(p.ref, { [field]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() });
        }
        return;
      }
      tx.update(p.ref, {
        [field]: { studentName: name, phone: c.phone, changedAt: FieldValue.serverTimestamp() },
        updatedAt: FieldValue.serverTimestamp(),
      });
      notified.push(typeof p.get("authUid") === "string" && p.get("authUid") ? (p.get("authUid") as string) : p.id);
    });
    const existingAttnId = snap.get("attnId");
    return { attnId: typeof existingAttnId === "string" ? existingAttnId : "", noticeParentUids: notified };
  });
  // 커밋 뒤 그 학부모에게 푸시 1회(실패 무시, 번호는 넣지 않음) — 앱을 열면 안내 창
  await Promise.all(
    noticeParentUids.map((recipientUid) =>
      sendParentAppPush(db, recipientUid, {
        body: `학원에서 ${name} 학생의 보호자 번호를 바꿨어요. 앱을 열어 지금 쓰는 번호를 확인해 주세요.`,
        type: "parent_phone_notice",
        url: "/parent",
        academyId,
        studentId,
      }),
    ),
  );
  // 재원이 된(또는 재원인) 원생에게 출첵번호 — 멱등, 실패해도 저장은 유지(전체설정 › 출석 키오스크 › 번호 채우기로 메움)
  await ensureNumberQuietly(db, academyId, studentId, status);
  return { ok: true as const, studentId, attnId, phoneNoticeCount: noticeParentUids.length };
});

/** 원생 삭제 — 학생 문서·하위 기록·메모 */
export const deleteAcademyStudent = onCall({ timeoutSeconds: 120 }, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  }
  const academyId = requireString(request.data?.academyId, "요청이 올바르지 않습니다.");
  const studentId = requireString(request.data?.studentId, "요청이 올바르지 않습니다.");

  const db = admin.firestore();
  await assertPermission(db, academyId, request.auth.uid, request.auth.token, "operations.students");

  const snap = await db.doc(`academies/${academyId}/students/${studentId}`).get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "학생 정보를 찾을 수 없습니다.");
  }

  // 3-E: 공지 대상·읽음 기록에서 먼저 빼고, 원생 문서를 지운 뒤 한 번 더(그 사이 게시된 개인별 공지)
  await removeStudentFromNotices(db, academyId, studentId);
  await deleteStudentDocs(db, academyId, [studentId]);
  await removeStudentFromNotices(db, academyId, studentId).catch((e) =>
    logger.warn("deleteAcademyStudent: 공지 대상 마무리 실패", { academyId, studentId, e }),
  );
  return { ok: true };
});

/**
 * 보호자 연결이 바뀐 학생 — `parentUids`가 바뀐 계정마다 학부모 요약(`linkedStudentIds`·`pending_approval ↔ active`)을,
 * 학생 결제 문서의 `parentUids`를 현재 값에 맞춘다. 연결·해제·계정 삭제·원생 저장 등 모든 경로가 여기를 거친다.
 * 두 작업 모두 "현재 값에 맞추기"라 같은 이벤트가 재시도로 여러 번 와도 결과가 같다.
 * 학생이 삭제되면 결제는 그대로 둔다(실제로 낸 납부 기록이라 학부모 앱 결제 내역에 남김).
 */
export const onAcademyStudentParentLinksWritten = onDocumentWritten(
  { document: "academies/{academyId}/students/{studentId}", region: "asia-northeast3", retry: true },
  async (event) => {
    const before = readUidList(event.data?.before?.get("parentUids"));
    const after = readUidList(event.data?.after?.get("parentUids"));
    const changed = [
      ...before.filter((uid) => !after.includes(uid)),
      ...after.filter((uid) => !before.includes(uid)),
    ];
    // 2-L ★3 — 새로 생긴 보호자 번호(원생 추가·번호 입력·번호 변경, 2-M 여러 명 저장 포함). 연결 쓰기는 번호 목록을 바꾸지 않아
    // 자동 연결이 이 트리거를 다시 깨워도 여기서 빈 목록 → 멈춤(재시도도 연결 "already"·벨 결정 ID로 한 번만)
    const newKeys = event.data?.after?.exists
      ? newGuardianPhoneKeys(event.data?.before?.get("guardianPhones"), event.data.after.get("guardianPhones"))
      : [];
    if (changed.length === 0 && newKeys.length === 0) return;

    const { academyId, studentId } = event.params;
    const eventAgeMs = triggerEventAgeMs(event.time);
    if (eventAgeMs > MAX_TRIGGER_RETRY_AGE_MS) {
      logger.error("onAcademyStudentParentLinksWritten: 오래된 이벤트 — 처리하지 않음", { academyId, studentId, eventAgeMs });
      return;
    }

    const db = admin.firestore();
    // 2-N B2 — 학원 삭제가 학생을 지워 생긴 이벤트는 할 일 없음(학부모 요약·결제·자동 연결을 다시 쓰지 않게)
    if (!(await academyAcceptsWrites(db, academyId))) return;
    const removed = before.filter((uid) => !after.includes(uid));
    // 3-E R7: 연결이 끊긴 계정의 벨 정리는 아래 작업과 따로 감싼다(한쪽이 실패해도 다른 쪽은 실행) — 원생이 지워진 이벤트에서도
    let bellError: unknown = null;
    if (removed.length > 0) {
      try {
        await cleanupBellsAfterUnlink(db, academyId, studentId, removed);
      } catch (e) {
        if (isRetriableError(e)) bellError = e;
        else logger.error("onAcademyStudentParentLinksWritten: 벨 정리 실패(재시도 안 함)", { academyId, studentId, e });
      }
    }
    try {
      for (const uid of changed) {
        await refreshParentLinkSummary(db, academyId, uid);
      }
      if (changed.length > 0 && event.data?.after?.exists) {
        await syncStudentPaymentParents(db, academyId, studentId);
      }
      if (newKeys.length > 0) {
        await autoLinkNewGuardianPhones(db, academyId, studentId, newKeys);
      }
    } catch (e) {
      if (isRetriableError(e)) {
        logger.warn("onAcademyStudentParentLinksWritten: 일시 오류 — 재시도", { academyId, studentId, e });
        throw e;
      }
      logger.error("onAcademyStudentParentLinksWritten: 처리 실패(재시도 안 함)", { academyId, studentId, e });
    }
    if (bellError) {
      logger.warn("onAcademyStudentParentLinksWritten: 벨 정리 일시 오류 — 재시도", { academyId, studentId, e: bellError });
      throw bellError;
    }
  },
);
