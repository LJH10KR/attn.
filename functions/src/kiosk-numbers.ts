import * as admin from "firebase-admin";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { requireId } from "./attendance";
import { assertPermission } from "./lib/academy-access";
import { checkInPointerRef, ensureCheckInNumber, isCheckInNumber, issueCheckInNumber } from "./lib/check-in-numbers";
import { chunkArray } from "./lib/firestore-cleanup";

/**
 * 출첵번호 관리(3-D) — 재발급·채우기는 원장·전체설정(`settings.general`)만. 선생님은 지정·수정·보기 모두 불가(D5).
 */

/** 분실 때 새 무작위 번호로 바꾼다(번호가 없으면 새로 만든다) */
export const reissueCheckInNumber = onCall(async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const studentId = requireId(data.studentId);
  const db = admin.firestore();
  await assertPermission(db, academyId, request.auth.uid, request.auth.token, "settings.general");
  const r = await issueCheckInNumber(db, academyId, studentId, "reissue", { replace: true });
  if (r.kind === "missing") throw new HttpsError("not-found", "원생 정보를 찾을 수 없습니다.");
  return { ok: true as const, number: r.number };
});

const BACKFILL_BATCH = 300;
const BACKFILL_CONCURRENCY = 5;

/**
 * 번호가 없는 재원 원생에게 번호를 채운다 — 멱등, 한 번에 최대 300명(`remaining`이 0이 될 때까지 같은 버튼 반복).
 * `dryRun: true`면 세기만. 배포 때 기존 원생 채우기도 이 함수(설정 카드 버튼).
 */
export const backfillCheckInNumbers = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const data = (request.data ?? {}) as Record<string, unknown>;
  const academyId = requireId(data.academyId);
  const dryRun = data.dryRun === true;
  const db = admin.firestore();
  await assertPermission(db, academyId, request.auth.uid, request.auth.token, "settings.general");

  const students = await db.collection(`academies/${academyId}/students`).where("status", "==", "enrolled").select().get();
  const missing: string[] = [];
  for (const part of chunkArray(students.docs, 300)) {
    const pointers = await db.getAll(...part.map((d) => checkInPointerRef(db, academyId, d.id)));
    pointers.forEach((p, i) => {
      if (!isCheckInNumber(p.get("number"))) missing.push(part[i]!.id);
    });
  }
  if (dryRun) return { ok: true as const, issued: 0, remaining: missing.length };

  let issued = 0;
  for (const part of chunkArray(missing.slice(0, BACKFILL_BATCH), BACKFILL_CONCURRENCY)) {
    const results = await Promise.all(part.map((id) => ensureCheckInNumber(db, academyId, id, "backfill")));
    issued += results.filter((r) => r?.created).length;
  }
  return { ok: true as const, issued, remaining: Math.max(0, missing.length - issued) };
});
