"use client";

/**
 * 학부모 웹 푸시의 기기 쪽 — 이 기기의 등록 확인·등록·끄기·앞 계정 끊기·앱 안 메시지(3-F-1).
 * 기기에 기록 하나를 두고, 평소 앱을 켜면 서버의 등록 문서 1건만 읽고 끝난다. 푸시 SDK는 등록할 때만 들인다.
 */
import { doc, getDocFromServer } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import {
  getFirebaseApp,
  getFirebaseAuth,
  getFirebaseDb,
  getFirebaseFunctions,
} from "@/lib/firebase/client-app";
import { getFirebaseWebVapidKey, isFirebaseEmulatorEnabled, isWebPushConfigured } from "@/lib/firebase/config";
import { isForegroundPushType } from "@/lib/firebase/foreground-push";

/** 기기 기록(`localStorage`) — 등록돼 있음 / 이 계정이 설정에서 끔 */
type DeviceRecord =
  | { uid: string; token: string; endpoint: string; docId: string; at: number; off?: undefined }
  | { uid: string; off: true };

export type ParentPushDeviceState = "on" | "off" | "blocked" | "unsupported";

export const PARENT_PUSH_CHANGE_EVENT = "attn-push-change";

const RECORD_KEY = "attn_push";
/** 끄기·로그아웃마다 올라가는 번호 — 그 전에 시작한 등록은 스스로 접는다(다른 창에서 끈 것도 보이게 저장) */
const STOP_KEY = "attn_push_stop";
const LOCK = "attn-push";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const RECHECK_MS = 60 * 60 * 1000;
const JOB_LIMIT_MS = 30_000;
const REGISTER_CALL_MS = 20_000;
const STOP_LOCK_WAIT_MS = 3_000;
const STOP_STEP_MS = 5_000;

/** 로그아웃이 끝날 때까지 새 등록을 막음 */
let loggingOut = false;
/** 마지막으로 성공한 확인 시각(계정별) — 화면으로 돌아왔을 때만 봄 */
const checkedAt = new Map<string, number>();

function supported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window &&
    "locks" in navigator
  );
}

function usable(): boolean {
  return supported() && !isFirebaseEmulatorEnabled() && isWebPushConfigured();
}

/** 저장소를 못 읽으면 던진다 — "기록 없음"이 아니라 "확인 못 함" */
function readRecord(): DeviceRecord | null {
  const raw = localStorage.getItem(RECORD_KEY);
  return raw === null ? null : (JSON.parse(raw) as DeviceRecord);
}

function writeRecord(record: DeviceRecord | null): void {
  if (record) localStorage.setItem(RECORD_KEY, JSON.stringify(record));
  else localStorage.removeItem(RECORD_KEY);
  window.dispatchEvent(new Event(PARENT_PUSH_CHANGE_EVENT));
}

function stopNumber(): string {
  try {
    return localStorage.getItem(STOP_KEY) ?? "0";
  } catch {
    return "0";
  }
}

async function deviceSubscription(): Promise<PushSubscription | null> {
  /** `serviceWorker.ready`는 등록이 없으면 끝나지 않으므로 쓰지 않음 */
  const reg = await navigator.serviceWorker.getRegistration("/");
  return (await reg?.pushManager.getSubscription()) ?? null;
}

function within<T>(job: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error("push-timeout"));
    }, ms);
    job.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

class Abandoned extends Error {}

type Job = { uid: string; expired: () => boolean; stale: () => boolean; live: () => void };

/**
 * 한 번에 하나(`attn-push` 잠금), 30초 상한. 요청한 뒤 끄기·로그아웃·계정 변경이 있었거나
 * 시간을 넘긴 작업은 `live()`에서 멈춘다 — 무엇을 바꾸기 직전마다 부른다.
 */
async function runJob(uid: string, run: (job: Job) => Promise<void>): Promise<boolean> {
  const stop = stopNumber();
  let expired = false;
  const job: Job = {
    uid,
    expired: () => expired,
    stale: () =>
      expired || loggingOut || stopNumber() !== stop || getFirebaseAuth().currentUser?.uid !== uid,
    live: () => {
      if (job.stale()) throw new Abandoned();
    },
  };
  try {
    await navigator.locks.request(LOCK, () =>
      within(
        (async () => {
          job.live();
          await run(job);
        })(),
        JOB_LIMIT_MS,
        () => {
          expired = true;
        },
      ),
    );
    return true;
  } catch (e) {
    if (e instanceof Abandoned) return false;
    throw e;
  }
}

/** 이 기기를 등록. `fresh`면 기기 구독부터 새로 */
async function register(job: Job, fresh: boolean): Promise<void> {
  await navigator.serviceWorker.register("/firebase-messaging-sw.js", { scope: "/" });
  const reg = await navigator.serviceWorker.ready;
  const record = readRecord();
  const mine = record && record.uid === job.uid && !record.off ? record : null;
  const sub = await reg.pushManager.getSubscription();
  /** 시작할 때부터 있어 그대로 쓰는 구독의 주소 — 그만두더라도 끊지 않는다(7일 갱신) */
  let kept: string | null = sub?.endpoint ?? null;
  if (sub && (fresh || !mine)) {
    job.live();
    await sub.unsubscribe();
    kept = null;
  }
  try {
    const { getMessaging, getToken } = await import("firebase/messaging");
    job.live();
    const token = await getToken(getMessaging(getFirebaseApp()), {
      vapidKey: getFirebaseWebVapidKey(),
      serviceWorkerRegistration: reg,
    });
    if (!token) throw new Error("no-token");
    const endpoint = (await reg.pushManager.getSubscription())?.endpoint;
    if (!endpoint) throw new Error("no-subscription");
    job.live();
    const sync = httpsCallable<object, { docId: string }>(getFirebaseFunctions(), "syncParentPushSubscription", {
      timeout: REGISTER_CALL_MS,
    });
    const { data } = await sync({ enabled: true, fcmToken: token, previousToken: mine?.token });
    job.live();
    /* 문서 이름을 모르면 다음에 확인할 수 없으므로 "켜짐"으로 남기지 않는다(함수가 옛 판일 때) */
    if (!data.docId) throw new Error("no-doc-id");
    writeRecord({ uid: job.uid, token, endpoint, docId: data.docId, at: Date.now() });
  } catch (e) {
    /*
     * 늦게 끝난 등록: 자기가 만든 구독만 해지(그 사이 새 기록이 쓰는 것은 그대로).
     * 시간을 넘긴 작업은 해지하지 않는다 — 잠금이 이미 풀려 지금 구독이 다음 등록의 것일 수 있다(남은 구독은 다음 확인이 끊음).
     */
    if (job.stale()) {
      const now = await reg.pushManager.getSubscription();
      const used = readRecord();
      if (now && !job.expired() && now.endpoint !== kept && (!used || used.off || used.endpoint !== now.endpoint)) {
        await now.unsubscribe();
      }
      throw new Abandoned();
    }
    throw e;
  }
}

/** 로그인한 계정의 것이 아닌 구독을 끊는다. 다른 계정의 "끔" 기록은 남긴다 */
async function cutForeign(job: Job): Promise<void> {
  const record = readRecord();
  const sub = await deviceSubscription();
  const foreign = record !== null && record.uid !== job.uid;
  if (sub && (foreign || !record || record.off)) {
    job.live();
    await sub.unsubscribe();
  }
  if (foreign && !record.off) {
    job.live();
    writeRecord(null);
  }
}

/** 계정의 알림 설정. 켠 적이 없거나 계정이 지워졌으면 undefined */
async function accountPush(uid: string): Promise<boolean | undefined> {
  const snap = await getDocFromServer(doc(getFirebaseDb(), "users", uid));
  return snap.data()?.pushNotificationsEnabled;
}

async function check(job: Job): Promise<void> {
  await cutForeign(job);
  const record = readRecord();
  const mine = record && record.uid === job.uid ? record : null;
  if (mine?.off || Notification.permission !== "granted") return;
  if (!mine) {
    if (await accountPush(job.uid)) await register(job, true);
    return;
  }
  const same = (await deviceSubscription())?.endpoint === mine.endpoint;
  if (same) {
    const snap = await getDocFromServer(doc(getFirebaseDb(), "users", job.uid, "pushSubscriptions", mine.docId));
    if (snap.exists()) {
      if (Date.now() - mine.at >= WEEK_MS) await register(job, false);
      return;
    }
  }
  /* 이 기기에서 켰으면 이 기기에서 끄거나 로그아웃할 때까지 계속 — 다른 기기에서 꺼 계정 설정이 꺼졌어도. 지워진 계정만 그만둠 */
  if ((await accountPush(job.uid)) !== undefined) {
    /* 문서가 사라졌으면 구독부터 새로(서버가 지운 토큰을 다시 올리지 않게) */
    await register(job, same);
  } else {
    job.live();
    await (await deviceSubscription())?.unsubscribe();
    job.live();
    writeRecord(null);
  }
}

function recentlyChecked(uid: string): boolean {
  return Date.now() - (checkedAt.get(uid) ?? 0) < RECHECK_MS;
}

/** 성공하면 확인 시각을 남긴다 — 잠금 안에서 남겨, 바로 뒤에 줄 선 확인이 보게 */
function runAndMark(uid: string, run: (job: Job) => Promise<void>): Promise<boolean> {
  return runJob(uid, async (job) => {
    await run(job);
    job.live();
    checkedAt.set(uid, Date.now());
  });
}

/**
 * 앱을 켤 때(로그인 확인마다)·돌아왔을 때(`onReturn` — 1시간 안에 확인했으면 건너뜀).
 * 실패하면 아무것도 바꾸지 않고 다음에 다시.
 */
export async function checkParentPush(uid: string, onReturn = false): Promise<void> {
  if (loggingOut || !usable() || (onReturn && recentlyChecked(uid))) return;
  try {
    await runAndMark(uid, async (job) => {
      if (onReturn && recentlyChecked(uid)) return;
      await check(job);
    });
  } catch {
    /* 오프라인·시간 초과 등 */
  }
}

/** 설정 카드의 켜기. 실패하면 던진다 */
export async function registerParentPush(uid: string): Promise<void> {
  if (loggingOut || !usable()) return;
  await runAndMark(uid, (job) => register(job, false));
}

/** 로그인한 계정이 있을 때 부른다(루트 레이아웃) — 서버 호출 없음 */
export async function dropForeignPush(uid: string): Promise<void> {
  if (!usable()) return;
  try {
    await runJob(uid, cutForeign);
  } catch {
    /* 다음에 다시 */
  }
}

async function stopNow(logout: boolean, localOnly: boolean): Promise<void> {
  const uid = getFirebaseAuth().currentUser?.uid;
  let record: DeviceRecord | null = null;
  try {
    record = readRecord();
  } catch {
    /* 못 읽어도 구독은 끊음 */
  }
  /* 기기 구독부터 끊으므로 서버에 못 닿아도 더 오지 않음 */
  try {
    await within((async () => (await deviceSubscription())?.unsubscribe())(), STOP_STEP_MS);
  } catch {
    /* 지원 안 함 등 */
  }
  try {
    if (!logout) {
      if (uid) writeRecord({ uid, off: true });
    } else if (!record?.off) {
      writeRecord(null);
    }
  } catch {
    /* 저장소 없음 */
  }
  /* 토큰 없이 끄기를 보내지 않는다 — 서버가 옛 앱으로 보고 모든 기기를 지움 */
  if (localOnly || !record || record.off || record.uid !== uid) return;
  try {
    const sync = httpsCallable(getFirebaseFunctions(), "syncParentPushSubscription");
    await within(sync({ enabled: false, fcmToken: record.token, logout }), STOP_STEP_MS);
  } catch {
    /* 오프라인 — 죽은 등록은 다음에 보낼 때 서버가 지움 */
  }
}

/**
 * 끄기(설정)·로그아웃 — 이 기기만. 던지지 않는다.
 * `localOnly`: 서버를 부르지 않음(회원 탈퇴 완료 화면 — 서버는 이미 정리했고, 부르면 지운 `users/{uid}`가 다시 생김).
 * 로그아웃이면 끝낸 뒤 `resumeParentPush()`를 불러야 다시 등록할 수 있다.
 */
export async function stopParentPush(opts: { logout: boolean; localOnly?: boolean }): Promise<void> {
  if (opts.logout) loggingOut = true;
  checkedAt.clear();
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STOP_KEY, String(Number(stopNumber()) + 1));
  } catch {
    /* 저장소 없음 */
  }
  let started = false;
  const run = () => {
    started = true;
    return stopNow(opts.logout, opts.localOnly ?? false).catch(() => {});
  };
  if (!("locks" in navigator)) return run();
  /* 등록이 멈춰 있어도 3초만 기다리고 진행 */
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(), STOP_LOCK_WAIT_MS);
  try {
    await navigator.locks.request(LOCK, { signal: waiting.signal }, () => {
      clearTimeout(timer);
      return run();
    });
  } catch {
    /* 못 얻음 — 아래에서 잠금 없이 */
  } finally {
    clearTimeout(timer);
  }
  if (!started) await run();
}

export function resumeParentPush(): void {
  loggingOut = false;
}

/** 학부모 화면이 떠 있는 동안 — 로그인 확인마다, 돌아오면 1시간이 지났을 때만 */
export function watchParentPush(): () => void {
  const auth = getFirebaseAuth();
  const unsubAuth = auth.onAuthStateChanged((user) => {
    if (user) void checkParentPush(user.uid);
  });
  const onVisible = () => {
    const uid = auth.currentUser?.uid;
    if (document.visibilityState !== "visible" || !uid) return;
    void checkParentPush(uid, true);
  };
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    unsubAuth();
    document.removeEventListener("visibilitychange", onVisible);
  };
}

/** 설정 카드가 보이는 **이 기기**의 상태 */
export function parentPushDeviceState(uid: string): ParentPushDeviceState {
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  try {
    const record = readRecord();
    return record && record.uid === uid && !record.off && Notification.permission === "granted" ? "on" : "off";
  } catch {
    return "off";
  }
}

/** 앱을 보고 있을 때 서비스 워커가 넘겨주는 푸시 */
export function subscribeForegroundMessages(
  onPayload: (body: string, data: Record<string, string>) => void,
): () => void {
  if (!("serviceWorker" in navigator)) return () => {};
  const onMessage = (event: MessageEvent) => {
    if (event.data?.type !== "ATTN_PUSH") return;
    const data = event.data.data as Record<string, string> | undefined;
    if (!data || !isForegroundPushType(data.type)) return;
    if (typeof data.body === "string" && data.body) onPayload(data.body, data);
  };
  navigator.serviceWorker.addEventListener("message", onMessage);
  navigator.serviceWorker.startMessages();
  return () => navigator.serviceWorker.removeEventListener("message", onMessage);
}
