import { NextResponse } from "next/server";

/**
 * 푸시를 받는 서비스 워커 스크립트 — Firebase SDK 없이 `push`를 직접 처리한다(3-F-1).
 * `next.config.ts`에서 `/firebase-messaging-sw.js`로 리라이트합니다.
 */
export async function GET() {
  const body = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

const ATTN_BADGE_CACHE = "attn-app-badge-v1";

function attnBadgeStorageKey(uid) {
  return "https://attn.local/app-badge/" + encodeURIComponent(uid || "default");
}

async function attnReadPersistedBadge(uid) {
  try {
    const cache = await caches.open(ATTN_BADGE_CACHE);
    const res = await cache.match(attnBadgeStorageKey(uid));
    if (!res) return 0;
    const n = parseInt(await res.text(), 10);
    return Number.isNaN(n) || n < 0 ? 0 : n;
  } catch (e) {
    return 0;
  }
}

async function attnWritePersistedBadge(uid, count) {
  try {
    const cache = await caches.open(ATTN_BADGE_CACHE);
    const n = Math.max(0, Math.floor(count || 0));
    await cache.put(attnBadgeStorageKey(uid), new Response(String(n)));
  } catch (e) {
    // ignore
  }
}

function attnApplyAppBadge(count) {
  try {
    if (typeof self.navigator === "undefined" || !self.navigator) return;
    const n = Math.max(0, Math.floor(count || 0));
    if (typeof self.navigator.setAppBadge !== "function") return;
    if (n > 0) {
      self.navigator.setAppBadge(n);
    } else if (typeof self.navigator.clearAppBadge === "function") {
      self.navigator.clearAppBadge();
    }
  } catch (e) {
    // ignore
  }
}

/** \`visible\` = 보이는 창이 있는지(Promise) — 수를 싣지 않은 푸시는 앱을 보고 있으면 올리지 않음 */
async function attnResolveBadgeFromPushData(data, visible) {
  const uid = typeof data.recipientUid === "string" ? data.recipientUid : "";
  let count = null;
  if (data.appBadgeCount !== undefined && data.appBadgeCount !== "") {
    const parsed = parseInt(String(data.appBadgeCount), 10);
    if (!Number.isNaN(parsed) && parsed >= 0) count = parsed;
  }
  if (count === null) {
    if (await visible) return;
    const prev = uid ? await attnReadPersistedBadge(uid) : 0;
    const incRaw = data.badgeIncrement;
    const inc = parseInt(String(incRaw != null ? incRaw : "1"), 10);
    const step = !Number.isNaN(inc) && inc > 0 ? inc : 1;
    count = prev + step;
  }
  if (uid) await attnWritePersistedBadge(uid, count);
  attnApplyAppBadge(count);
}

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || msg.type !== "ATTN_BADGE_SYNC") return;
  const uid = typeof msg.recipientUid === "string" ? msg.recipientUid : "";
  const raw = msg.count;
  const parsed = typeof raw === "number" ? raw : parseInt(String(raw || 0), 10);
  const n = Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
  if (uid) {
    attnWritePersistedBadge(uid, n);
  }
  attnApplyAppBadge(n);
});

/* iOS는 푸시마다 알림을 띄워야 구독이 유지되므로, 내용을 못 읽어도 창 조회·배지를 기다리지 않고 띄운다 */
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data.json().data || {};
  } catch (e) {
    // 모양이 달라도 알림은 띄움
  }
  const shown = self.registration.showNotification(data.title || "attn.", {
    body: data.body || "새 알림이 있어요",
    icon: "/icon.png",
    data,
  });
  const windows = self.clients
    .matchAll({ type: "window", includeUncontrolled: true })
    .then((all) => all.filter((w) => w.visibilityState === "visible"))
    .catch(() => []);
  event.waitUntil(
    Promise.all([
      shown,
      windows.then((visible) => visible.forEach((w) => w.postMessage({ type: "ATTN_PUSH", data }))),
      attnResolveBadgeFromPushData(data, windows.then((visible) => visible.length > 0)),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetPath = typeof data.url === "string" && data.url ? data.url : "/parent";

  event.waitUntil(
    (async () => {
      const targetUrl = new URL(targetPath, self.location.origin).href;
      const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of allClients) {
        try {
          if (new URL(client.url).origin !== self.location.origin) continue;
          await client.focus();
          if ("navigate" in client) {
            try {
              await client.navigate(targetUrl);
            } catch (e) {
              // navigate 미지원 브라우저 — focus만으로도 충분
            }
          }
          return;
        } catch (e) {
          // 다음 client로 계속 시도
        }
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});
`;
  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      // SW 스크립트가 오래 캐시되면 설정·Firebase 버전 변경 후에도 구버전이 남을 수 있음
      "Cache-Control": "no-store",
      "Service-Worker-Allowed": "/",
    },
  });
}
