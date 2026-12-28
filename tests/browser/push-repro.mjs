/**
 * 학부모 푸시의 브라우저 동작(3-F-1) — `npm run test:push-browser`. 설치된 Chrome과 저장소의 node_modules만 쓴다
 * (의존성 추가 없음, 127.0.0.1만, FCM·운영에 접속하지 않음). `CHROME_PATH`로 Chrome 위치를 바꿀 수 있다.
 *
 * 진짜: `web-push.ts`·`client-app.ts`·`perform-logout.ts`·`push-account-guard.tsx`·서비스 워커 본문,
 *       `@firebase/app`·`functions`·`messaging`·`installations`, 서비스 워커 등록·IndexedDB·Web Locks.
 * 가짜: 로그인(`firebase/auth`), Firestore 읽기, 서버 함수, FCM·설치 응답, 기기 푸시 구독, 알림 권한.
 * 시간 상한(30초 등)만 줄여서 내려준다. 1시간·7일은 `Date.now`를 앞당긴다.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "../..");
const require = createRequire(path.join(repo, "package.json"));
const ts = require("typescript");
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 내려줄 파일

/** 시험에서만 바꾸는 것 — 바꿀 줄이 정확히 하나가 아니면 실패 */
const EDITS = {
  "lib/firebase/web-push.ts": [
    ["const JOB_LIMIT_MS = 30_000;", "const JOB_LIMIT_MS = 2_500;"],
    ["const REGISTER_CALL_MS = 20_000;", "const REGISTER_CALL_MS = 1_500;"],
    ["const STOP_LOCK_WAIT_MS = 3_000;", "const STOP_LOCK_WAIT_MS = 300;"],
    ["const STOP_STEP_MS = 5_000;", "const STOP_STEP_MS = 500;"],
  ],
  /* 대조군: `__nomute`면 푸시 토큰을 막지 않음(원래 문제가 시험에 잡히는지) */
  "lib/firebase/mute-functions-push-token.ts": [["if (inner) ", "if (inner && !globalThis.__nomute) "]],
};

function moduleSource(rel) {
  const file = [".ts", ".tsx"].map((ext) => path.join(repo, "src", rel + ext)).find((f) => fs.existsSync(f));
  if (!file) return null;
  let code = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  for (const [from, to] of EDITS[path.relative(path.join(repo, "src"), file).replaceAll("\\", "/")] ?? []) {
    assert.equal(code.split(from).length, 2, `바꿀 줄이 하나가 아님: ${from}`);
    code = code.replace(from, to);
  }
  return ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
}

/** 서비스 워커 본문 = `route.ts`의 `GET()`이 돌려주는 것 그대로 */
async function serviceWorkerBody() {
  const source = fs.readFileSync(path.join(repo, "src/app/api/fcm-sw/route.ts"), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  const NextResponse = class {
    constructor(body) {
      this.body = body;
    }
  };
  new Function("exports", "require", "module", code)(mod.exports, () => ({ NextResponse }), mod);
  return (await mod.exports.GET()).body;
}

const STUBS = {
  auth: `const auth = window.__auth;
export const getAuth = () => auth;
export const connectAuthEmulator = () => {};
export const onAuthStateChanged = (a, cb) => a.onAuthStateChanged(cb);
export const signOut = (a) => a.signOut();`,
  firestore: `export const initializeFirestore = () => ({});
export const connectFirestoreEmulator = () => {};
export const doc = (_db, ...segments) => segments.join("/");
export const getDocFromServer = (p) => window.__read(p);`,
  react: `export const useEffect = (run) => { run(); };`,
};

const esm = (name) => `/nm/@firebase/${name}/dist/esm/index.esm.js`;
const IMPORT_MAP = {
  imports: {
    "@/": "/src/",
    react: "/stub/react",
    "firebase/auth": "/stub/auth",
    "firebase/firestore": "/stub/firestore",
    "firebase/app": esm("app"),
    "firebase/functions": esm("functions"),
    "firebase/messaging": esm("messaging"),
    "@firebase/app": esm("app"),
    "@firebase/component": esm("component"),
    "@firebase/logger": esm("logger"),
    "@firebase/installations": esm("installations"),
    "@firebase/messaging": esm("messaging"),
    "@firebase/functions": esm("functions"),
    "@firebase/util": "/nm/@firebase/util/dist/index.esm.js",
    idb: "/nm/idb/build/index.js",
  },
};

/** 화면에 먼저 깔리는 가짜들(모듈이 아니라 그대로 실행) */
function fakes() {
  const VAPID = "BAppKeyAppKeyAppKeyAppKeyAppKeyAppKeyAppKeyAppKeyAppKeyAppKeyAppKeyAppKeyAppKeyAppKeyA";
  window.process = {
    env: {
      NEXT_PUBLIC_FIREBASE_API_KEY: "k",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo",
      NEXT_PUBLIC_FIREBASE_APP_ID: "1:1:web:1",
      NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "1",
      NEXT_PUBLIC_FIREBASE_VAPID_KEY: VAPID,
    },
  };
  const LS = {
    get: (k, d) => {
      const v = localStorage.getItem(k);
      return v === null ? d : JSON.parse(v);
    },
    set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = () => wait(5 + Math.random() * 25);
  const realNow = Date.now.bind(Date);
  window.__skew = 0;
  Date.now = () => realNow() + window.__skew;
  window.__perm = "granted";
  Object.defineProperty(Notification, "permission", { get: () => window.__perm, configurable: true });
  Notification.requestPermission = async () => window.__perm;
  if (new URLSearchParams(location.search).get("unsupported")) delete window.PushManager;

  /* 멈춤: hang.fcm(FCM 응답)·hang.on(등록 함수)·hang.off(끄기 함수). `__release("fcm")`처럼 종류를 주면 그것만 풂 */
  const hang = {};
  let held = [];
  window.__hang = hang;
  window.__release = (kind) => {
    const mine = (k) => !kind || k === kind;
    held.filter(([k]) => mine(k)).forEach(([, r]) => r());
    held = held.filter(([k]) => !mine(k));
    Object.keys(hang).filter(mine).forEach((k) => delete hang[k]);
  };
  const stuck = (kind) => (hang[kind] ? new Promise((r) => held.push([kind, r])) : null);

  const count = { reads: 0, on: 0, off: 0 };
  const calls = [];
  window.__count = count;
  window.__calls = calls;

  const listeners = new Set();
  const user = (uid) => uid && { uid, getIdToken: async () => "t", getIdTokenResult: async () => ({ claims: {} }) };
  window.__auth = {
    currentUser: user(localStorage.getItem("h_uid")) || null,
    languageCode: "",
    authStateReady: async () => {},
    onAuthStateChanged(cb) {
      listeners.add(cb);
      queueMicrotask(() => listeners.has(cb) && cb(this.currentUser));
      return () => listeners.delete(cb);
    },
    async signOut() {
      this.currentUser = null;
      localStorage.removeItem("h_uid");
      listeners.forEach((cb) => cb(null));
    },
  };
  window.__login = (uid) => {
    window.__auth.currentUser = user(uid);
    localStorage.setItem("h_uid", uid);
    listeners.forEach((cb) => cb(window.__auth.currentUser));
  };

  /* 서버: 알림 설정과 등록 문서 — 새로고침해도 남음 */
  const server = () => LS.get("h_srv", { on: {}, subs: {} });
  const save = (s) => LS.set("h_srv", s);
  window.__server = server;
  window.__setServer = save;
  window.__read = async (p) => {
    count.reads++;
    await rnd();
    if (window.__offline) throw new Error("unavailable");
    const [, uid, , docId] = p.split("/");
    const s = server();
    const data = docId ? s.subs[uid]?.[docId] && { token: s.subs[uid][docId] } : { pushNotificationsEnabled: s.on[uid] };
    return { exists: () => !!data, data: () => data || undefined };
  };

  /* 기기 푸시 구독(scope별) */
  const keyBytes = (s) => new TextEncoder().encode(s.padEnd(16, "0")).buffer;
  const makeSub = (scope, id) => ({
    endpoint: "https://push.example/" + id,
    getKey: (k) => keyBytes(k + id),
    unsubscribe: async () => {
      await rnd();
      const subs = LS.get("h_subs", {});
      if (subs[scope] === id) {
        delete subs[scope];
        LS.set("h_subs", subs);
      }
      return true;
    },
  });
  Object.defineProperty(ServiceWorkerRegistration.prototype, "pushManager", {
    configurable: true,
    get() {
      const scope = new URL(this.scope).pathname;
      const current = () => {
        const id = LS.get("h_subs", {})[scope];
        return id ? makeSub(scope, id) : null;
      };
      return {
        getSubscription: async () => current(),
        subscribe: async () => {
          await rnd();
          if (current()) return current();
          const n = LS.get("h_subSeq", 0) + 1;
          LS.set("h_subSeq", n);
          LS.set("h_subs", { ...LS.get("h_subs", {}), [scope]: "E" + n });
          return makeSub(scope, "E" + n);
        },
      };
    },
  });

  const reaches = (token) => {
    const id = LS.get("h_tokSub", {})[token];
    return !!id && !LS.get("h_dead", []).includes(token) && Object.values(LS.get("h_subs", {})).includes(id);
  };
  /** 이 계정 앞으로 보내면 이 기기에 오는 등록 문서 수 */
  window.__delivers = (uid) => Object.values(server().subs[uid] || {}).filter(reaches).length;
  window.__docs = (uid) => Object.values(server().subs[uid] || {});

  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = init.method || "GET";
    if (url.includes("firebaseinstallations")) {
      await rnd();
      const authToken = { token: "a.b.c", expiresIn: "604800s" };
      return json(url.includes("authTokens") ? authToken : { fid: "cAAAAAAAAAAAAAAAAAAAAA", refreshToken: "r", authToken });
    }
    if (url.includes("fcmregistrations")) {
      const token = url.split("/").pop();
      await rnd();
      await stuck("fcm");
      if (method === "DELETE") {
        LS.set("h_dead", [...LS.get("h_dead", []), token]);
        return json({});
      }
      if (method === "PATCH") return json({ token });
      const id = JSON.parse(init.body).web.endpoint.split("/").pop();
      const n = LS.get("h_tokSeq", 0) + 1;
      LS.set("h_tokSeq", n);
      /* 나쁜 가정(\`h_last\`): 같은 구독에 새 토큰이 나가면 앞 토큰은 모두 죽음 */
      if (LS.get("h_last", false)) {
        const earlier = Object.entries(LS.get("h_tokSub", {})).filter(([, sub]) => sub === id);
        LS.set("h_dead", [...LS.get("h_dead", []), ...earlier.map(([t]) => t)]);
      }
      LS.set("h_tokSub", { ...LS.get("h_tokSub", {}), ["T" + n]: id });
      return json({ token: "T" + n });
    }
    if (url.includes("cloudfunctions.net")) {
      const name = url.split("/").pop();
      const d = JSON.parse(init.body).data || {};
      const uid = window.__auth.currentUser?.uid;
      calls.push({ name, header: new Headers(init.headers).get("Firebase-Instance-ID-Token") });
      if (name !== "syncParentPushSubscription") return json({ result: {} });
      count[d.enabled ? "on" : "off"]++;
      await rnd();
      if (window.__offline || window.__failSync) throw new TypeError("Failed to fetch");
      /* 서버(push.ts)와 같은 순서 */
      const s = server();
      const docs = (s.subs[uid] ||= {});
      if (d.enabled) {
        if (d.previousToken && d.previousToken !== d.fcmToken) delete docs["d-" + d.previousToken];
        docs["d-" + d.fcmToken] = d.fcmToken;
        s.on[uid] = true;
      } else if (d.fcmToken) {
        delete docs["d-" + d.fcmToken];
        if (!d.logout && !Object.keys(docs).length) s.on[uid] = false;
      } else {
        localStorage.setItem("h_tokenlessOff", "1");
      }
      save(s);
      await stuck(d.enabled ? "on" : "off");
      return json({ result: window.__oldServer ? { ok: true } : { ok: true, docId: "d-" + d.fcmToken } });
    }
    return realFetch(input, init);
  };
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>push</title>
<script>(${fakes.toString()})();</script>
<script type="importmap">${JSON.stringify(IMPORT_MAP)}</script>
<script type="module">
  const wp = await import("@/lib/firebase/web-push");
  const { performLogout } = await import("@/lib/auth/perform-logout");
  const { PushAccountGuard } = await import("@/components/push/push-account-guard");
  const { getFirebaseFunctions } = await import("@/lib/firebase/client-app");
  const { httpsCallable } = await import("firebase/functions");
  PushAccountGuard(); // 루트 레이아웃
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  window.h = {
    wp,
    performLogout,
    sleep,
    call: (name) => httpsCallable(getFirebaseFunctions(), name)({}),
    /** 푸시 잠금을 쥔 작업이 없을 때까지 */
    idle: async () => {
      for (;;) {
        await sleep(60);
        const q = await navigator.locks.query();
        if (!q.held.length && !q.pending.length) return;
      }
    },
    visible: async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await window.h.idle();
    },
    record: () => JSON.parse(localStorage.getItem("attn_push")),
    sub: async () => (await (await navigator.serviceWorker.getRegistration("/"))?.pushManager.getSubscription())?.endpoint ?? null,
    reset: () => Object.assign(window.__count, { reads: 0, on: 0, off: 0 }),
    counts: () => [window.__count.reads, window.__count.on + window.__count.off],
    sdkLoaded: () => performance.getEntriesByType("resource").some((e) => e.name.includes("@firebase/messaging/")),
  };
</script>`;

const js = (res, body) => {
  res.setHeader("content-type", "text/javascript; charset=utf-8");
  res.end(body);
};

// ---------------------------------------------------------------- Chrome

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "attn-push-browser-"));
let chrome;
let server;
let ws;
let failed = 0;

function cleanup(code) {
  try {
    ws?.close();
  } catch {
    /* 이미 닫힘 */
  }
  server?.close();
  server?.closeAllConnections?.();
  const done = () => {
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* 임시 폴더라 남아도 됨 */
    }
    process.exit(code);
  };
  if (!chrome || chrome.exitCode !== null) return done();
  chrome.once("exit", done);
  chrome.kill();
  setTimeout(done, 3000).unref();
}

const waiting = new Map();
const registrations = new Map();
let seq = 0;
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });

async function start() {
  const swBody = await serviceWorkerBody();
  server = http.createServer((req, res) => {
    const p = new URL(req.url, "http://127.0.0.1").pathname;
    if (p === "/") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      return res.end(PAGE);
    }
    if (p === "/firebase-messaging-sw.js") {
      res.setHeader("cache-control", "no-store");
      return js(res, swBody);
    }
    if (p.startsWith("/stub/") && STUBS[p.slice(6)]) return js(res, STUBS[p.slice(6)]);
    if (p.startsWith("/src/")) {
      const code = moduleSource(p.slice(5));
      if (code !== null) return js(res, code);
    }
    if (p.startsWith("/nm/")) {
      const base = path.join(repo, "node_modules");
      const f = path.resolve(base, p.slice(4));
      if (f.startsWith(base + path.sep) && fs.existsSync(f)) {
        res.setHeader("cache-control", "max-age=600");
        return js(res, fs.readFileSync(f));
      }
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  chrome = spawn(
    CHROME,
    ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
      "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { stdio: "ignore" },
  );
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  await sleep(150);
  const [port, wsPath] = fs.readFileSync(portFile, "utf8").trim().split("\n");
  ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (message) => {
    const d = JSON.parse(message.data);
    if (d.id) {
      const w = waiting.get(d.id);
      waiting.delete(d.id);
      if (d.error) w.reject(new Error(`${w.method}: ${d.error.message}`));
      else w.resolve(d.result);
    } else if (d.method === "ServiceWorker.workerRegistrationUpdated") {
      /* 크롬 내장 확장의 워커도 같이 오므로 주소로 고름 */
      for (const r of d.params.registrations) if (!r.isDeleted) registrations.set(new URL(r.scopeURL).origin, r.registrationId);
    }
  };
  return `http://127.0.0.1:${server.address().port}`;
}

/**
 * 저장소가 빈 새 브라우저 하나. `realNotifications`는 기본 컨텍스트 — 새 컨텍스트(시크릿 창 방식)는
 * 알림을 띄우지 않으므로 서비스 워커 상황만 씀(그 상황 하나뿐이라 저장소가 비어 있음).
 */
async function open(origin, query = "", realNotifications = false) {
  const browserContextId = realNotifications
    ? undefined
    : (await send("Target.createBrowserContext")).browserContextId;
  await send("Browser.grantPermissions", { origin, permissions: ["notifications"], browserContextId });
  const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId);
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  /** `async () => {…}` 를 화면에서 실행 */
  const run = (fn, ...args) => evaluate(`(${fn})(...${JSON.stringify(args)})`);
  const ready = async () => {
    for (let i = 0; i < 300; i++) {
      try {
        if (await evaluate("!!window.h && !window.__old")) return;
      } catch {
        /* 화면을 바꾸는 중 */
      }
      await sleep(30);
    }
    throw new Error("화면이 준비되지 않음");
  };
  await send("Page.navigate", { url: `${origin}/${query}` }, sessionId);
  await ready();
  const reload = async () => {
    await evaluate("window.__old = true");
    await send("Page.reload", {}, sessionId);
    await ready();
  };
  const close = async () => {
    const tokenless = await evaluate('localStorage.getItem("h_tokenlessOff")').catch(() => null);
    if (browserContextId) await send("Target.disposeBrowserContext", { browserContextId });
    assert.equal(tokenless, null, "토큰 없는 끄기를 보냄(서버가 모든 기기를 지움)");
  };
  return { run, evaluate, reload, close, sessionId };
}

/** 학부모 A가 알림을 켠 상태 */
async function registered(page) {
  await page.run(async () => {
    window.__login("A");
    await h.idle();
    await h.wp.registerParentPush("A");
    h.reset();
  });
  assert.equal(await page.run(() => window.__delivers("A")), 1, "준비: 등록");
}

/** 앱을 다시 켜 학부모 화면까지 */
async function launch(page, prepare) {
  await page.reload();
  if (prepare) await page.run(prepare);
  return page.run(async () => {
    h.unwatch = h.wp.watchParentPush();
    await h.idle();
    return { counts: h.counts(), sdk: h.sdkLoaded(), delivers: window.__delivers("A"), record: h.record(), sub: await h.sub() };
  });
}

// ---------------------------------------------------------------- 상황

const measured = [];
const scenarios = [
  ["알림 켜기 → 함수 1, 토큰이 살아 있고 함수에 푸시 토큰이 안 붙음", async (p) => {
    const r = await p.run(async () => {
      window.__login("A");
      await h.idle();
      h.reset();
      await h.wp.registerParentPush("A");
      await h.call("listParentNotices");
      return { counts: h.counts(), state: h.wp.parentPushDeviceState("A"), delivers: window.__delivers("A"), headers: window.__calls.map((c) => c.header) };
    });
    assert.deepEqual(r, { counts: [0, 1], state: "on", delivers: 1, headers: [null, null] });
  }],

  ["대조군: 푸시 토큰을 안 막으면 함수 호출이 등록한 토큰을 망가뜨림", async (p) => {
    await p.evaluate("window.__nomute = true");
    await registered(p);
    const r = await p.run(async () => {
      await h.call("listParentNotices");
      await h.sleep(200);
      return { header: window.__calls.at(-1).header, delivers: window.__delivers("A") };
    });
    assert.ok(r.header !== null || r.delivers === 0, `원래 문제가 재현되지 않음: ${JSON.stringify(r)}`);
  }],

  ["평소 앱 켜기 → 읽기 1, 함수 0, 푸시 SDK를 안 들임", async (p) => {
    await registered(p);
    const r = await launch(p);
    assert.deepEqual([r.counts, r.sdk, r.delivers], [[1, 0], false, 1]);
    measured.push(`평소 앱 켜기: 읽기 ${r.counts[0]} · 함수 ${r.counts[1]}`);
  }],

  ["돌아옴: 1시간 안에는 없음, 지나면 읽기 1. 켜는 중에 돌아와도 한 번만", async (p) => {
    await registered(p);
    await p.reload();
    const r = await p.run(async () => {
      h.wp.watchParentPush();
      await Promise.resolve();
      document.dispatchEvent(new Event("visibilitychange")); // 첫 확인이 도는 중
      await h.idle();
      const launched = h.counts();
      h.reset();
      await h.visible();
      const soon = h.counts();
      window.__skew = 61 * 60 * 1000;
      await h.visible();
      return { launched, soon, later: h.counts() };
    });
    assert.deepEqual(r, { launched: [1, 0], soon: [0, 0], later: [1, 0] });
    measured.push(`돌아옴: 1시간 안 읽기 ${r.soon[0]} · 지난 뒤 읽기 ${r.later[0]}`);
  }],

  ["일주일에 한 번 갱신 → 읽기 1·함수 1, 구독·토큰·문서 그대로", async (p) => {
    await registered(p);
    const before = await p.run(async () => [await h.sub(), window.__docs("A")]);
    const r = await launch(p, () => {
      window.__skew = 8 * 24 * 60 * 60 * 1000;
    });
    assert.deepEqual([r.counts, r.delivers, r.sub, await p.run(() => window.__docs("A"))], [[1, 1], 1, before[0], before[1]]);
    measured.push(`주 1회 갱신: 읽기 ${r.counts[0]} · 함수 ${r.counts[1]}`);
  }],

  ["갱신이 시간 상한을 넘겨도 원래 구독·토큰이 남음", async (p) => {
    await registered(p);
    const before = await p.run(() => h.sub());
    await launch(p, () => {
      window.__skew = 8 * 24 * 60 * 60 * 1000;
      window.__hang.fcm = true;
    });
    const r = await p.run(async () => {
      window.__release();
      await h.sleep(400);
      return { sub: await h.sub(), delivers: window.__delivers("A"), record: h.record() !== null, on: window.__count.on };
    });
    assert.deepEqual(r, { sub: before, delivers: 1, record: true, on: 0 });
  }],

  ["서버가 무효로 보고 문서를 지움 → 읽기 2·함수 1로 새로 등록", async (p) => {
    await registered(p);
    const r = await launch(p, () => window.__setServer({ on: { A: true }, subs: {} }));
    assert.deepEqual([r.counts, r.delivers], [[2, 1], 1]);
    measured.push(`문서가 없을 때: 읽기 ${r.counts[0]} · 함수 ${r.counts[1]}`);
  }],

  ["이 기기의 문서가 사라졌고 다른 기기에서 꺼 계정 설정도 꺼짐 → 직접 끄지 않았으므로 다시 등록", async (p) => {
    await registered(p);
    const r = await launch(p, () => window.__setServer({ on: { A: false }, subs: {} }));
    assert.deepEqual([r.counts, r.delivers, await p.run(() => window.__server().on.A)], [[2, 1], 1, true]);
  }],

  ["문서가 없고 지워진 계정(알림 설정 없음) → 읽기 2·함수 0, 구독을 끊음", async (p) => {
    await registered(p);
    const r = await launch(p, () => window.__setServer({ on: {}, subs: {} }));
    assert.deepEqual([r.counts, r.sub, r.record], [[2, 0], null, null]);
  }],

  ["휴대폰이 구독을 끊음 → 읽기 1·함수 1로 새로 등록", async (p) => {
    await registered(p);
    const r = await launch(p, () => localStorage.setItem("h_subs", "{}"));
    assert.deepEqual([r.counts, r.delivers], [[1, 1], 1]);
  }],

  ["확인 요청이 실패(오프라인) → 아무것도 안 바꿈, 돌아오면 다시", async (p) => {
    await registered(p);
    const before = await p.run(async () => [h.record(), await h.sub()]);
    const r = await launch(p, () => {
      window.__offline = true;
    });
    assert.deepEqual([r.record, r.sub, r.counts, r.delivers], [before[0], before[1], [1, 0], 1]);
    const again = await p.run(async () => {
      window.__offline = false;
      h.reset();
      await h.visible(); // 1시간이 안 지났어도 성공한 적이 없으므로
      return h.counts();
    });
    assert.deepEqual(again, [1, 0]);
  }],

  ["알림 권한이 없음 → 읽기·함수 0", async (p) => {
    await registered(p);
    const r = await launch(p, () => {
      window.__perm = "default";
    });
    assert.deepEqual([r.counts, r.record !== null], [[0, 0], true]);
  }],

  ["등록이 실패하면 다음에 돌아올 때 다시", async (p) => {
    const r = await p.run(async () => {
      window.__setServer({ on: { A: true }, subs: {} });
      window.__failSync = true;
      window.__login("A");
      h.wp.watchParentPush();
      await h.idle();
      const failedRecord = h.record();
      window.__failSync = false;
      await h.visible();
      return { failedRecord, delivers: window.__delivers("A") };
    });
    assert.deepEqual(r, { failedRecord: null, delivers: 1 });
  }],

  ["로그아웃 없이 다른 계정이 로그인 → 앞 계정 구독을 끊음(서버 호출 없음)", async (p) => {
    await registered(p);
    const r = await p.run(async () => {
      window.__login("staff");
      await h.idle();
      return { sub: await h.sub(), record: h.record(), delivers: window.__delivers("A"), counts: h.counts() };
    });
    assert.deepEqual(r, { sub: null, record: null, delivers: 0, counts: [0, 0] });
  }],

  ["알림을 꺼 둔 다른 학부모가 로그인 → 앞 계정 알림이 안 옴", async (p) => {
    await registered(p);
    await p.run(async () => window.__setServer({ ...window.__server(), on: { A: true, B: false } }));
    const r = await launch(p, () => localStorage.setItem("h_uid", "B") || (window.__auth.currentUser = { uid: "B" }));
    assert.deepEqual([r.delivers, r.sub, r.record], [0, null, null]);
  }],

  ["설정에서 끔 → 직원이 로그인해도 끔 기록이 남고, 다시 켜지지 않음", async (p) => {
    await registered(p);
    const r = await p.run(async () => {
      await h.wp.stopParentPush({ logout: false });
      window.__login("staff");
      await h.idle();
      const kept = h.record();
      window.__login("A");
      h.wp.watchParentPush();
      await h.idle();
      return { kept, state: h.wp.parentPushDeviceState("A"), delivers: window.__delivers("A"), docs: window.__docs("A").length, on: window.__count.on };
    });
    assert.deepEqual(r, { kept: { uid: "A", off: true }, state: "off", delivers: 0, docs: 0, on: 0 });
  }],

  ["서버에 못 닿을 때 끔 → 이 기기는 꺼짐, 돌아와도 그대로, 다시 켜면 옴", async (p) => {
    await registered(p);
    const r = await p.run(async () => {
      window.__offline = true;
      await h.wp.stopParentPush({ logout: false });
      const off = { delivers: window.__delivers("A"), state: h.wp.parentPushDeviceState("A") };
      window.__offline = false;
      await h.wp.checkParentPush("A");
      off.afterCheck = window.__delivers("A");
      await h.wp.registerParentPush("A");
      return { off, on: window.__delivers("A") };
    });
    assert.deepEqual(r, { off: { delivers: 0, state: "off", afterCheck: 0 }, on: 1 });
  }],

  ["등록이 도는 중에 끔 → 늦게 끝난 등록이 켜지 않음", async (p) => {
    const r = await p.run(async () => {
      window.__login("A");
      await h.idle();
      window.__hang.fcm = true;
      const job = h.wp.registerParentPush("A");
      await h.sleep(200);
      await h.wp.stopParentPush({ logout: false });
      window.__release();
      await job;
      await h.sleep(400);
      return { sub: await h.sub(), record: h.record(), delivers: window.__delivers("A"), on: window.__count.on };
    });
    assert.deepEqual(r, { sub: null, record: { uid: "A", off: true }, delivers: 0, on: 0 });
  }],

  ["푸시 토큰을 받다 멈춘 채 로그아웃 → 제때 끝나고, 늦게 끝나도 안 켜짐", async (p) => {
    const r = await p.run(async () => {
      window.__login("A");
      await h.idle();
      window.__hang.fcm = true;
      const job = h.wp.registerParentPush("A").catch(() => "error");
      await h.sleep(200);
      const t = performance.now();
      await h.performLogout({ role: "parent" });
      const took = performance.now() - t;
      window.__release();
      await job;
      await h.sleep(400);
      return { quick: took < 1500, signedOut: window.__auth.currentUser === null, sub: await h.sub(), record: h.record(), on: window.__count.on };
    });
    assert.deepEqual(r, { quick: true, signedOut: true, sub: null, record: null, on: 0 });
  }],

  ["등록 함수가 멈춘 채 로그아웃 → 늦게 답이 와도 구독·기록이 없음", async (p) => {
    const r = await p.run(async () => {
      window.__login("A");
      await h.idle();
      window.__hang.on = true;
      const job = h.wp.registerParentPush("A").catch(() => "error");
      while (!window.__count.on) await h.sleep(20);
      await h.performLogout({ role: "parent" });
      window.__release();
      await job;
      await h.sleep(400);
      return { sub: await h.sub(), record: h.record(), delivers: window.__delivers("A") };
    });
    assert.deepEqual(r, { sub: null, record: null, delivers: 0 });
  }],

  ["로그아웃 → 이 기기만 지우고 설정 유지, 같은 화면에서 1시간 안에 다시 로그인하면 등록", async (p) => {
    await registered(p);
    const r = await p.run(async () => {
      window.__setServer({ ...window.__server(), subs: { A: { ...window.__server().subs.A, "d-pc": "pc" } } });
      h.wp.watchParentPush();
      await h.idle();
      await h.performLogout({ role: "parent" });
      const out = { delivers: window.__delivers("A"), docs: window.__docs("A"), on: window.__server().on.A, record: h.record() };
      h.reset();
      window.__login("A");
      await h.idle();
      return { out, delivers: window.__delivers("A"), counts: h.counts() };
    });
    assert.deepEqual(r, { out: { delivers: 0, docs: ["pc"], on: true, record: null }, delivers: 1, counts: [1, 1] });
  }],

  ["로그아웃이 느린 동안 화면으로 돌아와도 다시 켜지지 않음", async (p) => {
    await registered(p);
    const r = await p.run(async () => {
      h.wp.watchParentPush();
      await h.idle();
      h.reset();
      const out = h.performLogout({ role: "parent", beforeSignOut: () => h.sleep(600) });
      await h.sleep(200);
      window.__skew = 2 * 60 * 60 * 1000;
      document.dispatchEvent(new Event("visibilitychange"));
      await out;
      await h.idle();
      return { delivers: window.__delivers("A"), sub: await h.sub(), on: window.__count.on };
    });
    assert.deepEqual(r, { delivers: 0, sub: null, on: 0 });
  }],

  ["저절로 로그아웃(null)으로 시작 → 구독·기록을 안 건드림. 서버가 등록을 지운 뒤 같은 계정이면 다시 등록", async (p) => {
    await registered(p);
    const before = await p.run(async () => [h.record(), await h.sub()]);
    await p.evaluate('localStorage.removeItem("h_uid")');
    await p.reload();
    const r = await p.run(async () => {
      await h.idle();
      const nullState = [h.record(), await h.sub()];
      window.__setServer({ on: { A: true }, subs: {} }); // 비밀번호 재설정
      window.__login("A");
      h.wp.watchParentPush();
      await h.idle();
      return { nullState, delivers: window.__delivers("A") };
    });
    assert.deepEqual(r, { nullState: before, delivers: 1 });
  }],

  ["탈퇴 완료 화면(localOnly, 로그인 없음) → 서버를 안 부르고 구독·기록을 지움", async (p) => {
    await registered(p);
    const r = await p.run(async () => {
      await window.__auth.signOut();
      await h.performLogout({ role: "parent", localOnly: true });
      return { sub: await h.sub(), record: h.record(), off: window.__count.off };
    });
    assert.deepEqual(r, { sub: null, record: null, off: 0 });
  }],

  ["등록한 적 없는 기기의 로그아웃·끄기 → 끄기를 안 보냄", async (p) => {
    const r = await p.run(async () => {
      window.__login("A");
      await h.idle();
      await h.wp.stopParentPush({ logout: false });
      await h.performLogout({ role: "parent" });
      return { off: window.__count.off, record: h.record() };
    });
    assert.deepEqual(r, { off: 0, record: { uid: "A", off: true } });
  }],

  ["다시 등록하는 도중에 앱을 나가도 다음에 켜면 옴(6번)", async (p) => {
    await registered(p);
    for (let i = 0; i < 6; i++) {
      await p.reload();
      await p.run(async (delay) => {
        window.__setServer({ on: { A: true }, subs: {} });
        h.wp.watchParentPush();
        await h.sleep(delay);
      }, i * 35);
      const r = await launch(p);
      assert.deepEqual([r.delivers, r.record !== null], [1, true], `${i * 35}ms에 나감`);
    }
  }],

  ["마지막 토큰만 유효하다고 가정 — 등록 중에 다른 함수를 불러도 옴(10번)", async (p) => {
    await registered(p);
    await p.evaluate('localStorage.setItem("h_last", "true")');
    for (let i = 0; i < 10; i++) {
      await p.reload();
      const r = await p.run(async () => {
        window.__setServer({ on: { A: true }, subs: {} });
        h.wp.watchParentPush();
        const screen = Array.from({ length: 5 }, async () => {
          await h.sleep(Math.random() * 300);
          await h.call("listParentNotices");
        });
        await Promise.all(screen);
        await h.idle();
        await h.call("listParentNotices"); // 등록이 끝난 뒤의 호출도
        await h.sleep(200);
        return { delivers: window.__delivers("A"), withToken: window.__calls.filter((c) => c.header !== null).length };
      });
      assert.deepEqual(r, { delivers: 1, withToken: 0 }, `${i + 1}번째`);
    }
  }],

  ["옛 앱이 만든 구독(기록 없음) → 다른 계정이 로그인하면 끊음", async (p) => {
    await registered(p);
    await p.run(() => localStorage.removeItem("attn_push"));
    const other = await launch(p, () => { localStorage.setItem("h_uid", "B"); window.__auth.currentUser = { uid: "B" }; });
    assert.deepEqual([other.delivers, other.sub], [0, null], "B가 보는 기기에 A의 알림");
  }],
  ["옛 앱이 만든 구독(기록 없음) → 직원 화면(학부모 화면 아님)에서도 끊음", async (p) => {
    await registered(p);
    const r = await p.run(async () => {
      localStorage.removeItem("attn_push");
      window.__login("staff");
      await h.idle();
      return { sub: await h.sub(), delivers: window.__delivers("A") };
    });
    assert.deepEqual(r, { sub: null, delivers: 0 });
  }],
  ["옛 앱이 만든 구독(기록 없음) → 같은 계정이면 끊고 새로 등록", async (p) => {
    await registered(p);
    await p.run(() => localStorage.removeItem("attn_push"));
    const r = await launch(p);
    assert.deepEqual([r.counts, r.delivers, r.record?.uid], [[1, 1], 1, "A"]);
  }],
  ["토큰이 죽어 서버가 문서를 지움 → 새 토큰으로 다시 옴", async (p) => {
    await registered(p);
    const r = await launch(p, () => {
      const dead = JSON.parse(localStorage.getItem("attn_push")).token;
      localStorage.setItem("h_dead", JSON.stringify([dead]));
      window.__setServer({ on: { A: true }, subs: {} });
    });
    assert.deepEqual([r.counts, r.delivers], [[2, 1], 1]);
  }],
  ["휴대폰이 구독을 끊음 → 새로 등록하고 앞 문서는 없앰", async (p) => {
    await registered(p);
    const r = await launch(p, () => localStorage.setItem("h_subs", "{}"));
    assert.deepEqual([r.delivers, await p.run(() => window.__docs("A").length)], [1, 1]);
  }],
  ["A의 등록이 멈춘 사이 B가 로그인 → A의 등록이 B로 나가지 않음", async (p) => {
    const r = await p.run(async () => {
      window.__login("A");
      await h.idle();
      window.__hang.fcm = true;
      const job = h.wp.registerParentPush("A").catch(() => "error");
      await h.sleep(200);
      window.__login("B");
      await h.sleep(50);
      window.__release();
      await job;
      await h.idle();
      await h.sleep(300);
      return { on: window.__count.on, docsB: window.__docs("B").length, docsA: window.__docs("A").length, sub: await h.sub(), record: h.record() };
    });
    assert.deepEqual(r, { on: 0, docsB: 0, docsA: 0, sub: null, record: null });
  }],
  ["등록이 도는 중에 다른 창에서 끔 → 켜지지 않음", async (p) => {
    const r = await p.run(async () => {
      window.__login("A");
      await h.idle();
      window.__hang.fcm = true;
      const job = h.wp.registerParentPush("A").catch(() => "error");
      await h.sleep(200);
      localStorage.setItem("attn_push_stop", "7");
      localStorage.setItem("attn_push", JSON.stringify({ uid: "A", off: true }));
      window.__release();
      await job;
      await h.sleep(300);
      return { on: window.__count.on, sub: await h.sub(), record: h.record() };
    });
    assert.deepEqual(r, { on: 0, sub: null, record: { uid: "A", off: true } });
  }],
  ["다른 계정으로 로그인해 등록 → 앞 계정 앞으로 보내면 안 옴, 새 계정은 옴", async (p) => {
    await registered(p);
    const r = await p.run(async () => {
      window.__login("B");
      await h.idle();
      await h.wp.registerParentPush("B");
      return { A: window.__delivers("A"), B: window.__delivers("B"), record: h.record().uid };
    });
    assert.deepEqual(r, { A: 0, B: 1, record: "B" });
  }],

  ["시간을 넘긴 등록의 답이 다음 등록 도중에 옴 → 새 구독을 끊지 않음", async (p) => {
    const r = await p.run(async () => {
      window.__setServer({ on: { A: true }, subs: {} });
      window.__login("A");
      h.wp.watchParentPush();
      window.__hang.fcm = true;
      await h.idle(); // 첫 등록이 시간 상한을 넘겨 잠금이 풀릴 때까지
      delete window.__hang.fcm;
      window.__hang.on = true;
      document.dispatchEvent(new Event("visibilitychange")); // 앱으로 돌아옴 → 두 번째 등록
      while (!window.__count.on) await h.sleep(20);
      window.__release("fcm"); // 첫 등록의 답이 이제 옴
      await h.sleep(300);
      window.__release();
      await h.idle();
      return { state: h.wp.parentPushDeviceState("A"), delivers: window.__delivers("A") };
    });
    assert.deepEqual(r, { state: "on", delivers: 1 });
  }],
  ["등록 함수의 답에 문서 이름이 없음(함수가 옛 판) → 켜짐으로 남기지 않고, 함수가 바뀌면 다음에 켤 때 등록", async (p) => {
    const old = await p.run(async () => {
      window.__oldServer = true;
      window.__setServer({ on: { A: true }, subs: {} });
      window.__login("A");
      h.wp.watchParentPush();
      await h.idle();
      return { state: h.wp.parentPushDeviceState("A"), record: h.record(), on: window.__count.on };
    });
    assert.deepEqual(old, { state: "off", record: null, on: 1 });
    const r = await launch(p);
    assert.deepEqual([r.delivers, r.record?.uid], [1, "A"]);
  }],

  ["지원하지 않는 브라우저 → 아무 오류 없이 끝나고 로그아웃은 됨", async (p) => {
    const r = await p.run(async () => {
      window.__login("A");
      await h.wp.checkParentPush("A");
      await h.wp.registerParentPush("A");
      await h.wp.dropForeignPush("A");
      const state = h.wp.parentPushDeviceState("A");
      await h.performLogout({ role: "parent" });
      return { state, counts: h.counts(), signedOut: window.__auth.currentUser === null };
    });
    assert.deepEqual(r, { state: "unsupported", counts: [0, 0], signedOut: true });
  }, "?unsupported=1"],

  ["서비스 워커: 알림을 띄우고, 보고 있으면 화면에 넘기며 배지는 실린 수만", async (p) => {
    await p.run(async () => {
      window.__login("A");
      await h.idle();
      window.__got = [];
      h.wp.subscribeForegroundMessages((body, data) => window.__got.push([body, data.type]));
      await navigator.serviceWorker.register("/firebase-messaging-sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
    });
    await send("ServiceWorker.enable", {}, p.sessionId);
    const origin = await p.evaluate("location.origin");
    for (let i = 0; i < 50 && !registrations.has(origin); i++) await sleep(50);
    const push = async (data) => {
      await send("ServiceWorker.deliverPushMessage", { origin, registrationId: registrations.get(origin), data }, p.sessionId);
      await sleep(400);
    };
    const badge = () => p.run(async () => (await (await caches.open("attn-app-badge-v1")).match("https://attn.local/app-badge/A"))?.text() ?? null);
    const shown = () => p.run(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => `${n.title} | ${n.body}`).sort());

    await push(JSON.stringify({ data: { type: "notice", title: "attn.", body: "새 공지", recipientUid: "A" } }));
    assert.equal(await badge(), null, "수 없는 푸시는 보고 있으면 배지를 안 올림");
    await push(JSON.stringify({ data: { type: "attendance", title: "출결", body: "등원", recipientUid: "A", appBadgeCount: "7" } }));
    assert.equal(await badge(), "7");
    await push("모양이 다른 푸시");
    assert.deepEqual(await shown(), ["attn. | 새 공지", "attn. | 새 알림이 있어요", "출결 | 등원"].sort());
    assert.deepEqual(await p.evaluate("window.__got"), [["새 공지", "notice"], ["등원", "attendance"]]);
  }, "", true],
];

const timer = setTimeout(() => {
  console.log("시간 초과");
  cleanup(1);
}, 100_000);

const started = Date.now();
try {
  const origin = await start();
  const only = process.argv[2];
  for (const [name, scenario, query, realNotifications] of scenarios) {
    if (only && !name.includes(only)) continue;
    let page;
    try {
      page = await open(origin, query, realNotifications);
      await scenario(page);
      await page.close();
      console.log(`  ok  ${name}`);
    } catch (e) {
      failed++;
      console.log(`  실패  ${name}\n${e.stack}`);
      await page?.close().catch(() => {});
    }
  }
  console.log(`\n잰 값(기기 쪽)\n${measured.map((m) => "  " + m).join("\n")}`);
  console.log(`\n${failed ? `실패 ${failed}개` : "모두 통과"} — ${((Date.now() - started) / 1000).toFixed(1)}초`);
} catch (e) {
  failed++;
  console.log(e.stack);
}
clearTimeout(timer);
cleanup(failed ? 1 : 0);
