/**
 * 학부모 푸시의 기기 쪽 약속(3-F-1) — `npm run test:unit`. 브라우저 동작은 `npm run test:push-browser`.
 * 실제 `firebase/functions`로, 함수 호출이 푸시 토큰을 받거나 지우지 않는지 확인한다.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { deleteApp, initializeApp } from "firebase/app";
import { getFunctions, httpsCallable } from "firebase/functions";
import { muteFunctionsPushToken } from "../../src/lib/firebase/mute-functions-push-token.ts";

const SRC = path.join(import.meta.dirname, "../../src");
const read = (rel) => readFileSync(path.join(SRC, rel), "utf8");

describe("함수 호출에 푸시 토큰을 붙이지 않음", () => {
  const realFetch = globalThis.fetch;
  const headers = [];
  let app;
  let functions;
  let asked = 0;

  before(() => {
    globalThis.self ??= globalThis;
    globalThis.Notification = { permission: "granted" };
    globalThis.fetch = async (_url, init) => {
      headers.push(new Headers(init.headers).get("Firebase-Instance-ID-Token"));
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    };
    app = initializeApp({ apiKey: "k", projectId: "demo", appId: "1:1:web:1" }, "push-client");
    functions = getFunctions(app, "asia-northeast3");
    functions.contextProvider.messaging = {
      getToken: async () => {
        asked += 1;
        return "push-token";
      },
    };
  });
  after(async () => {
    globalThis.fetch = realFetch;
    delete globalThis.Notification;
    await deleteApp(app);
  });

  it("SDK 안쪽 모양이 그대로 — 바뀌면 여기서 알게 됨", () => {
    assert.equal(typeof functions.contextProvider?.getMessagingToken, "function");
  });

  it("막기 전에는 호출마다 토큰을 받아 붙이고(원인), 막은 뒤에는 묻지도 않음", async () => {
    await httpsCallable(functions, "any")({});
    assert.deepEqual([asked, headers.at(-1)], [1, "push-token"]);
    muteFunctionsPushToken(functions);
    await httpsCallable(functions, "any")({});
    assert.deepEqual([asked, headers.at(-1)], [1, null]);
  });

  it("앱의 함수는 모두 `getFirebaseFunctions()`를 거치고, 거기서 막음", () => {
    const users = sources().filter((f) => /\bgetFunctions\(/.test(read(f)));
    assert.deepEqual(users, ["lib/firebase/client-app.ts"]);
    assert.match(read("lib/firebase/client-app.ts"), /muteFunctionsPushToken\(functions\)/);
  });
});

function sources() {
  return readdirSync(SRC, { recursive: true })
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => /\.tsx?$/.test(f));
}

describe("푸시 SDK는 등록할 때만", () => {
  it("`firebase/messaging`은 `web-push.ts`의 동적 import 하나", () => {
    const found = sources().flatMap((f) =>
      [...read(f).matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']@?firebase\/messaging[^"']*["']/g)].map(
        (m) => `${f}: ${m[0]}`,
      ),
    );
    assert.deepEqual(found, ['lib/firebase/web-push.ts: import("firebase/messaging"']);
  });

  it("서비스 워커는 Firebase SDK 없이 push를 직접 처리", () => {
    const sw = read("app/api/fcm-sw/route.ts");
    assert.doesNotMatch(sw, /importScripts|gstatic|firebase\.messaging|onBackgroundMessage/);
    assert.match(sw, /addEventListener\("push"/);
    assert.match(sw, /showNotification/);
  });
});
