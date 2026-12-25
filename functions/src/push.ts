import * as crypto from "node:crypto";
import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { PUSH_MAX_SUBSCRIPTIONS_PER_USER, syncParentPushSummary } from "./push-subscription-delivery";
import { actorHasPermission, resolveAcademyActor } from "./lib/academy-access";
import { readUidList } from "./lib/parent-recipients";
import { assertNotKiosk } from "./lib/kiosk-auth";

/** 구독 문서 이름 — 토큰 해시 */
function subscriptionId(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 48);
}

function readToken(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * 학부모 푸시 구독 동기화 — 토큰 저장/삭제는 Admin만 수행한다. 켜기·끄기 모두 **이 기기 문서**만 다룬다.
 * - 켜기: 이 기기 문서를 쓰고 `previousToken`의 문서를 지운 뒤 문서 이름(`docId`)을 돌려준다. 기기 상한만 둔다.
 * - 끄기(`fcmToken`): 이 기기만. 설정에서 마지막 기기를 끄면 계정 설정도 끄고, 로그아웃(`logout`)이면 둔다.
 * - 끄기(토큰 없음 — 옛 앱): 모든 기기를 지우고 설정을 끈다.
 */
export const syncParentPushSubscription = onCall(async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  }
  assertNotKiosk(request.auth.token);
  const uid = request.auth.uid;
  const enabled = Boolean(request.data?.enabled);
  const fcmToken = readToken(request.data?.fcmToken);
  if (enabled && fcmToken.length < 80) {
    throw new HttpsError("invalid-argument", "유효한 FCM 토큰이 필요합니다.");
  }

  const db = admin.firestore();
  const userRef = db.doc(`users/${uid}`);
  const subsRef = userRef.collection("pushSubscriptions");

  if (!enabled) {
    const logout = Boolean(request.data?.logout);
    // `users/{uid}`가 없으면 새로 만들지 않는다(2-N: 탈퇴 직후 아직 유효한 토큰의 로그아웃 정리가 지운 문서를 다시 만들던 문제)
    const { pushEnabled, remaining } = await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      const subs = await tx.get(subsRef);
      const targets = fcmToken ? subs.docs.filter((d) => d.id === subscriptionId(fcmToken)) : subs.docs;
      const remaining = subs.size - targets.length;
      const keepSetting = fcmToken !== "" && (logout || remaining > 0);
      targets.forEach((d) => tx.delete(d.ref));
      if (userSnap.exists && !keepSetting) {
        tx.update(userRef, { pushNotificationsEnabled: false, updatedAt: FieldValue.serverTimestamp() });
      }
      return { pushEnabled: keepSetting && userSnap.get("pushNotificationsEnabled") === true, remaining };
    });
    await syncParentPushSummary(db, uid, { pushEnabled, pushTokenCount: remaining });
    return { ok: true as const, pushNotificationsEnabled: pushEnabled };
  }

  const docId = subscriptionId(fcmToken);
  const previousToken = readToken(request.data?.previousToken);
  const batch = db.batch();
  batch.set(subsRef.doc(docId), { token: fcmToken, platform: "web", updatedAt: FieldValue.serverTimestamp() });
  // 주 1회 갱신은 대개 같은 토큰 — 방금 쓴 문서를 지우면 안 됨
  if (previousToken && previousToken !== fcmToken) batch.delete(subsRef.doc(subscriptionId(previousToken)));
  batch.set(userRef, { pushNotificationsEnabled: true, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  await batch.commit();

  const subs = (await subsRef.get()).docs;
  const excess = subs
    .filter((d) => d.id !== docId)
    .sort((a, b) => (a.get("updatedAt")?.toMillis() ?? 0) - (b.get("updatedAt")?.toMillis() ?? 0))
    .slice(0, Math.max(0, subs.length - PUSH_MAX_SUBSCRIPTIONS_PER_USER));
  await Promise.all(excess.map((d) => d.ref.delete()));
  await syncParentPushSummary(db, uid, { pushEnabled: true, pushTokenCount: subs.length - excess.length });

  return { ok: true as const, pushNotificationsEnabled: true, docId };
});

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * 출석/결석 알림 전송 기록 조회
 * - admin: academyId 없이 전체 최근 기록 가능(collectionGroup)
 * - owner/academy: 해당 academyId 전체 기록 조회 가능
 * - teacher: 본인(senderUid==uid) 전송 기록만 조회 가능
 */
export const listAttendanceNotifications = onCall(async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  }
  assertNotKiosk(request.auth.token);
  const { uid, token } = request.auth;
  const academyId =
    typeof request.data?.academyId === "string" ? request.data.academyId.trim() : "";
  const limit = clampInt(request.data?.limit, 40, 1, 100);

  const db = admin.firestore();
  const isAdmin = Boolean(token && (token as Record<string, unknown>).admin === true);

  if (!isAdmin && !academyId) {
    throw new HttpsError("invalid-argument", "academyId가 필요합니다.");
  }

  let mode: "admin_all" | "academy_all" | "teacher_own";
  if (isAdmin && !academyId) {
    mode = "admin_all";
  } else if (isAdmin) {
    mode = "academy_all";
  } else {
    // 원장·포털·알림 기록 권한 직원은 학원 전체, 그 외 활성 직원은 본인 전송 기록만
    const actor = await resolveAcademyActor(db, academyId, uid);
    if (!actor) {
      throw new HttpsError("permission-denied", "알림 전송 기록을 조회할 권한이 없습니다.");
    }
    mode = actorHasPermission(actor, "lessons.notificationLog") ? "academy_all" : "teacher_own";
  }

  const snaps =
    mode === "admin_all"
      ? await db.collectionGroup("attendanceNotifications").orderBy("createdAt", "desc").limit(limit).get()
      : mode === "teacher_own"
        ? await db
          .collection(`academies/${academyId}/attendanceNotifications`)
          .where("senderUid", "==", uid)
          .orderBy("createdAt", "desc")
          .limit(limit)
          .get()
        : await db.collection(`academies/${academyId}/attendanceNotifications`).orderBy("createdAt", "desc").limit(limit).get();

  // 1단계: 원본 데이터 직렬화
  const rawItems = snaps.docs.map((d) => {
    const x = d.data() as {
      academyId?: unknown;
      kind?: unknown;
      context?: unknown;
      startTime?: unknown;
      durationMinutes?: unknown;
      classId?: unknown;
      className?: unknown;
      action?: unknown;
      reason?: unknown;
      date?: unknown;
      lateMinutes?: unknown;
      muted?: unknown;
      resend?: unknown;
      origin?: unknown;
      studentId?: unknown;
      studentName?: unknown;
      parentUids?: unknown;
      senderRole?: unknown;
      senderUid?: unknown;
      senderDeviceName?: unknown;
      source?: unknown;
      createdAt?: unknown;
    };
    return {
      id: d.id,
      academyId: typeof x.academyId === "string" ? x.academyId : "",
      kind: (x.kind === "absent" ? "absent" : x.kind === "late" ? "late" : x.kind === "left" ? "left" : "present") as
        | "present"
        | "late"
        | "absent"
        | "left",
      // 2-I 이전 기록은 context 없음 = 등원 맥락(3-B: 하원 departure, 3-C: 개별 수업 lesson)
      context: (x.context === "class"
        ? "class"
        : x.context === "departure"
          ? "departure"
          : x.context === "lesson"
            ? "lesson"
            : "arrival") as "arrival" | "class" | "departure" | "lesson",
      startTime: typeof x.startTime === "string" ? x.startTime : null,
      durationMinutes: typeof x.durationMinutes === "number" ? x.durationMinutes : null,
      classId: typeof x.classId === "string" ? x.classId : null,
      className: typeof x.className === "string" ? x.className : null,
      // 2-J 기록 취소 정정 알림 — 없는 문서는 기록 알림
      action: (x.action === "cancel" ? "cancel" : "record") as "record" | "cancel",
      reason: typeof x.reason === "string" ? x.reason : null,
      // 3-B: 기록 날짜(다시 보내기 조건), 지각 분, 알림 꺼짐(학원 설정), 다시 알림, 기간 결석 요약
      date: typeof x.date === "string" ? x.date : null,
      lateMinutes: typeof x.lateMinutes === "number" ? x.lateMinutes : null,
      muted: x.muted === true,
      resend: x.resend === true,
      origin: typeof x.origin === "string" ? x.origin : null,
      studentId: typeof x.studentId === "string" ? x.studentId : "",
      studentName: typeof x.studentName === "string" ? x.studentName : "",
      parentUids: readUidList(x.parentUids),
      senderRole: typeof x.senderRole === "string" ? x.senderRole : "",
      senderUid: typeof x.senderUid === "string" ? x.senderUid : "",
      /** 3-D 키오스크 기기 이름(키오스크가 처리한 기록만) */
      senderDeviceName: typeof x.senderDeviceName === "string" ? x.senderDeviceName : "",
      source: typeof x.source === "string" ? x.source : "",
      createdAtMillis:
        x.createdAt && typeof (x.createdAt as { toMillis?: unknown }).toMillis === "function"
          ? (x.createdAt as { toMillis: () => number }).toMillis()
          : null,
    };
  });

  // 2단계: display name 배치 조회 — 중복 제거 후 병렬 fetch
  const teacherKeys: { academyId: string; uid: string }[] = [];
  const ownerKeys: string[] = [];
  const parentKeys: { academyId: string; uid: string }[] = [];
  const teacherKeySet = new Set<string>();
  const ownerKeySet = new Set<string>();
  const parentKeySet = new Set<string>();

  for (const item of rawItems) {
    const isKiosk = item.source === "student_kiosk" || item.senderRole === "student_kiosk";
    if (!isKiosk && item.senderUid && item.academyId) {
      if (item.senderRole === "teacher") {
        const key = `${item.academyId}:${item.senderUid}`;
        if (!teacherKeySet.has(key)) {
          teacherKeySet.add(key);
          teacherKeys.push({ academyId: item.academyId, uid: item.senderUid });
        }
      } else if (item.senderRole === "owner") {
        if (!ownerKeySet.has(item.senderUid)) {
          ownerKeySet.add(item.senderUid);
          ownerKeys.push(item.senderUid);
        }
      }
    }
    for (const parentUid of item.academyId ? item.parentUids : []) {
      const key = `${item.academyId}:${parentUid}`;
      if (!parentKeySet.has(key)) {
        parentKeySet.add(key);
        parentKeys.push({ academyId: item.academyId, uid: parentUid });
      }
    }
  }

  const [teacherSnaps, ownerSnaps, parentSnaps] = await Promise.all([
    Promise.all(teacherKeys.map((k) => db.doc(`academies/${k.academyId}/staff/${k.uid}`).get())),
    Promise.all(ownerKeys.map((uid) => db.doc(`users/${uid}`).get())),
    Promise.all(parentKeys.map((k) => db.doc(`academies/${k.academyId}/parents/${k.uid}`).get())),
  ]);

  const teacherNameMap = new Map<string, string>();
  teacherKeys.forEach((k, i) => {
    const name = teacherSnaps[i]?.get("displayName");
    if (typeof name === "string" && name) teacherNameMap.set(`${k.academyId}:${k.uid}`, name);
  });
  const ownerNameMap = new Map<string, string>();
  ownerKeys.forEach((uid, i) => {
    const name = ownerSnaps[i]?.get("displayName");
    if (typeof name === "string" && name) ownerNameMap.set(uid, name);
  });
  const parentNameMap = new Map<string, string>();
  parentKeys.forEach((k, i) => {
    const name = parentSnaps[i]?.get("displayName");
    if (typeof name === "string" && name) parentNameMap.set(`${k.academyId}:${k.uid}`, name);
  });

  // 3단계: display name 합성
  const items = rawItems.map((item) => {
    let senderDisplayName: string;
    if (item.source === "student_kiosk" || item.senderRole === "student_kiosk") {
      senderDisplayName = item.senderDeviceName ? `키오스크 · ${item.senderDeviceName}` : "키오스크";
    } else if (item.senderRole === "teacher") {
      senderDisplayName = teacherNameMap.get(`${item.academyId}:${item.senderUid}`) ?? "선생님";
    } else if (item.senderRole === "owner") {
      senderDisplayName = ownerNameMap.get(item.senderUid) ?? "오너";
    } else if (item.senderRole === "academy") {
      senderDisplayName = "학원";
    } else {
      senderDisplayName = item.senderRole || "알 수 없음";
    }
    // 받은 보호자 이름들(여러 명이면 쉼표로)
    const parentDisplayName =
      item.parentUids
        .map((uid) => parentNameMap.get(`${item.academyId}:${uid}`) ?? "학부모")
        .join(", ") || "학부모";
    return { ...item, senderDisplayName, parentDisplayName };
  });

  return { ok: true as const, items };
});
