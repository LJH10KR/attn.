/**
 * 3-D 계약 테스트 — 키오스크 전용 토큰이 다른 서버 함수를 통과하지 못하게 소스를 훑는다(계획 ★21, 교차 검토 X4로 보강).
 * `functions/src`의 모든 `onCall` 핸들러는 아래 중 하나를 포함해야 한다:
 *   ① 권한 도우미(원장·직원 문서로만 통과 → 키오스크 uid는 구조적으로 거부)  ② `assertNotKiosk`  ③ `assertKioskSession`
 *   ④ 위 보호를 가진 공용 도우미 호출(아래 INDIRECT — 도우미 본문도 같은 보호를 가졌는지 따로 확인)
 *   ⑤ 로그인 없이 부르는 함수 허용 목록(PUBLIC) — 단, `request.auth`를 읽는 공개 함수는 `assertNotKiosk` 필수
 * 그 밖에: 주석을 지운 소스로 검사 / `onCall<타입>(`도 셈 / `onCall` 별칭·네임스페이스 import 금지 / 핸들러 본문은 다음 최상위
 * `const`·`let`·함수에서 끝남 / 도우미 이름은 단어 경계 / `mode: "kiosk"` 호출은 `assertKioskSession`이 있는 핸들러에서만 /
 * Next `route.ts`는 `src/app` 전체. 검사기(`_kiosk-guard-scan.mjs`)는 틀린 예제(픽스처)로도 돌려 빈틈 없이 잡는지 확인한다.
 * `onRequest`(functions)와 ID 토큰을 받는 Next API도 확인한다.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { analyze, countOnCall, findHandlers, stripComments } from "./_kiosk-guard-scan.mjs";

const ROOT = new URL("../../", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function walk(dir, filter) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, filter));
    else if (filter(p)) out.push(p);
  }
  return out;
}

/** 이 도우미를 부르면 보호가 있다 — 도우미 정의 본문이 보호 토큰을 갖는지 검사기가 따로 확인.
 * `recordDepartureCore(`는 여기 없다 — 키오스크 모드로도 불리므로 부르는 핸들러가 자기 보호(또는 `assertKioskSession`)를 가져야 한다. */
const INDIRECT = {
  "readUid(": "function readUid",
  "requireUid(": "function requireUid",
  "requireParent(": "function requireParent",
  "assertTeacherAuth(": "async function assertTeacherAuth",
  "assertParentAuth(": "function assertParentAuth",
  "accountScopeFromAuth(": "function accountScopeFromAuth",
  "recordLessonCore(": "export async function recordLessonCore",
  "recordArrivalCore(": "export async function recordArrivalCore",
  "authorize(": "async function authorize",
  "parseInvoiceRequest(": "async function parseInvoiceRequest",
};

/** 로그인 없이(또는 로그인 직전 단계에서) 부르는 함수 — 키오스크 토큰과 무관하게 열려 있는 것 */
const PUBLIC = new Set([
  "signInTeacher", "signInParent", "kioskLogin",
  "findLoginIdsByPhone", "verifyPasswordResetTarget", "resetPasswordWithPhone",
  "registerParentSelfSignup", "registerParentGoogleSignup", "registerStaffSignup",
  "checkParentLoginIdAvailable", "checkStaffSignupLoginId", "getParentSignupAcademyInfo", "getParentSignupGoogleStatus",
  "startPhoneVerification", "checkPhoneVerification",
  "getStaffSignupInfo",
]);
const CONFIG = { PUBLIC, INDIRECT };

const files = walk(join(ROOT, "functions/src"), (p) => p.endsWith(".ts"));
const sources = files.map((f) => ({ path: f.replace(ROOT, ""), src: readFileSync(f, "utf8") }));

describe("키오스크 토큰 차단 — onCall 계약(실제 소스)", () => {
  const { problems, handlers } = analyze(sources, CONFIG);

  it("찾은 핸들러가 충분하고(100개 이상) 이름이 겹치지 않는다", () => {
    assert.ok(handlers.length >= 100, `찾은 핸들러 ${handlers.length}개`);
    assert.equal(new Set(handlers.map((h) => h.name)).size, handlers.length);
  });

  it("모든 onCall은 보호 토큰·보호된 도우미·공개 허용 목록 중 하나를 가진다(주석 속 이름·뒤쪽 도우미·부분 일치는 세지 않음)", () => {
    const missing = problems.filter((p) => p.endsWith("키오스크 토큰 차단이 없다"));
    assert.deepEqual(missing, [], `키오스크 토큰 차단이 없는 함수:\n${missing.join("\n")}`);
  });

  it("검사기가 찾은 문제가 없다(핸들러 수 일치·별칭 import 금지·공개 함수의 assertNotKiosk·키오스크 모드 호출·도우미 본문)", () => {
    assert.deepEqual(problems, [], problems.join("\n"));
  });

  it("assertPermission 안에서 키오스크 토큰을 한 번 더 거른다(토큰·uid 둘 다)", () => {
    const src = stripComments(readFileSync(join(ROOT, "functions/src/lib/academy-access.ts"), "utf8"));
    const i = src.indexOf("export async function assertPermission");
    const body = src.slice(i);
    assert.ok(body.includes("assertNotKiosk(token)"));
    assert.ok(body.includes("assertNotKiosk({ uid })"));
  });

  it("키오스크 판별은 클레임 또는 uid 접두(`kiosk_`) — 서버·규칙 모두(X2)", () => {
    const auth = stripComments(readFileSync(join(ROOT, "functions/src/lib/kiosk-auth.ts"), "utf8"));
    const fn = auth.slice(auth.indexOf("export function isKioskToken"));
    assert.ok(/kioskAcademyId/.test(fn.slice(0, 400)) && /isKioskUid\(/.test(fn.slice(0, 400)));
    const rules = stripComments(readFileSync(join(ROOT, "firestore.rules"), "utf8"));
    const rf = rules.slice(rules.indexOf("function isKioskToken()"), rules.indexOf("function isSignedIn()"));
    assert.ok(rf.includes("kioskAcademyId") && /request\.auth\.uid\.matches\('\^kiosk_/.test(rf), "firestore.rules isKioskToken()");
  });
});

describe("검사기 자체 — 일부러 틀린 예제는 모두 잡힌다(교차 검토 guard-probe 5모양 + 추가)", () => {
  const IMPORTS = `import { onCall } from "firebase-functions/v2/https";\nimport { assertPermission } from "./lib/academy-access";\n`;
  const check = (src, extraPublic = []) =>
    analyze([{ path: "fixture.ts", src }], { PUBLIC: new Set(extraPublic), INDIRECT }).problems.filter((p) => !p.startsWith("도우미 "));
  const mustFail = (name, src, extraPublic) => it(name, () => assert.ok(check(src, extraPublic).length > 0, "검사기가 못 잡음"));

  it("올바른 예제는 통과", () => {
    const ok = `${IMPORTS}
export const good = onCall(async (request) => {
  await assertPermission(db, "a", request.auth.uid, request.auth.token, "settings.general");
  return { ok: true };
});
export const goodGeneric = onCall<{ a: string }>(async (request) => {
  assertNotKiosk(request.auth?.token);
  return { ok: true };
});
`;
    assert.deepEqual(check(ok), []);
  });
  mustFail("A. 제네릭 타입 인자 `onCall<T>(` 선언에 보호가 없음", `${IMPORTS}
export const probeGeneric = onCall<{ academyId: string }>(async (request) => {
  await db.doc("x").set({ a: request.auth?.uid });
  return { ok: true };
});
`);
  mustFail("B. 보호 이름이 주석에만 있음", `${IMPORTS}
export const probeComment = onCall(async (request) => {
  // TODO: assertPermission( 나중에 넣기
  /* assertNotKiosk( */
  return { uid: request.auth?.uid };
});
`);
  mustFail("C. 핸들러 뒤의 export 아닌 const 도우미에만 보호가 있음", `${IMPORTS}
export const probeTrailing = onCall(async (request) => ({ uid: request.auth?.uid }));
const unrelatedHelper = async () => {
  await assertPermission(db, "a", "u", t, "settings.general");
};
`);
  mustFail("D. onCall 별칭 import", `import { onCall as callable } from "firebase-functions/v2/https";
export const probeAlias = callable(async (request) => ({ uid: request.auth?.uid }));
`);
  mustFail("D2. 네임스페이스 import(https.onCall)", `import * as https from "firebase-functions/v2/https";
export const probeNs = https.onCall(async (request) => ({ uid: request.auth?.uid }));
`);
  mustFail("E. 이름 끝이 `authorize(`인 아무 함수(deauthorize)", `${IMPORTS}
function deauthorize(x) { return x; }
export const probeSuffix = onCall(async (request) => { deauthorize(1); return { uid: request.auth?.uid }; });
`);
  mustFail("F. 객체 메서드 `.authorize(`는 도우미 호출이 아님", `${IMPORTS}
export const probeMethod = onCall(async (request) => { await thing.authorize(request); return { uid: request.auth?.uid }; });
`);
  mustFail("G. request.auth를 읽는 공개 함수에 assertNotKiosk가 없음", `${IMPORTS}
export const pubGoogle = onCall(async (request) => ({ uid: request.auth?.uid }));
`, ["pubGoogle"]);
  mustFail("H. 키오스크 모드 호출이 assertKioskSession 없는 핸들러에 있음", `${IMPORTS}
export const kioskLike = onCall(async (request) => {
  await assertPermission(db, "a", request.auth.uid, request.auth.token, "lessons.attendance");
  return recordDepartureCore(db, { mode: "kiosk", academyId: "a" });
});
`);
  mustFail("I. recordDepartureCore( 호출만으로는 보호로 치지 않음", `${IMPORTS}
export const departOnly = onCall(async (request) => recordDepartureCore(db, { mode: "button", academyId: "a" }));
`);
  it("공개 함수가 request.auth를 읽지 않거나 assertNotKiosk가 있으면 통과", () => {
    assert.deepEqual(check(`${IMPORTS}export const pubA = onCall(async (request) => ({ x: request.data }));\n`, ["pubA"]), []);
    assert.deepEqual(check(`${IMPORTS}export const pubB = onCall(async (request) => { assertNotKiosk(request.auth?.token); return request.auth?.uid; });\n`, ["pubB"]), []);
  });
  it("assertKioskSession이 있으면 키오스크 모드 호출 허용", () => {
    const src = `${IMPORTS}
export const kioskOk = onCall(async (request) => {
  const session = await assertKioskSession(db, request, request.data.deviceId);
  return recordDepartureCore(db, { mode: "kiosk", academyId: session.academyId });
});
`;
    assert.deepEqual(check(src), []);
  });
  it("주석 지우기: 문자열 안의 // 는 남기고 주석만 지운다", () => {
    const out = stripComments('const a = "https://x.y"; // assertPermission(\n/* assertAdmin( */ const b = `//${1}`;');
    assert.ok(out.includes("https://x.y") && out.includes("`//${1}`"));
    assert.ok(!out.includes("assertPermission") && !out.includes("assertAdmin"));
    assert.equal(countOnCall(stripComments("// onCall(\nexport const a = onCall<T>(x);")), 1);
    assert.equal(findHandlers(stripComments("export const a = onCall<T>(x);\nconst h = () => assertPermission();\n"))[0].body.includes("assertPermission"), false);
  });
});

describe("키오스크 토큰 차단 — onCall 밖", () => {
  it("functions에 onRequest가 없다(생기면 이 테스트에서 보호 방식을 정할 것)", () => {
    const withOnRequest = sources.filter((f) => /\bonRequest\b/.test(stripComments(f.src))).map((f) => f.path);
    assert.deepEqual(withOnRequest, []);
  });

  it("ID 토큰을 받는 Next route(src/app 전체)는 원장·직원 문서로 권한을 판단하거나 키오스크 토큰을 거른다", () => {
    const routes = walk(join(ROOT, "src/app"), (p) => /route\.(?:ts|tsx|js|mjs)$/.test(p));
    assert.ok(routes.length >= 4, `route 파일 ${routes.length}개`);
    for (const r of routes) {
      const src = stripComments(readFileSync(r, "utf8"));
      if (!/verifyIdToken|verifySessionCookie/.test(src)) continue;
      assert.ok(
        (src.includes("ownerUid") && src.includes("/staff/")) || src.includes("kioskAcademyId") || src.includes("isKioskToken"),
        `${r.replace(ROOT, "")}: ID 토큰 권한 판단이 원장·직원 문서 기준이 아님`,
      );
    }
  });
});

describe("키오스크 계정 uid·클레임", () => {
  it("키오스크 토큰은 academyId·membershipStatus 클레임을 쓰지 않는다", () => {
    const src = readFileSync(join(ROOT, "functions/src/kiosk.ts"), "utf8");
    const m = src.match(/createCustomToken\(kioskUid\(academyId\), (\{[^}]*\})\)/);
    assert.ok(m, "createCustomToken 호출을 찾지 못함");
    assert.ok(/role: "kiosk"/.test(m[1]) && /kioskAcademyId/.test(m[1]));
    assert.ok(!/\bacademyId:/.test(m[1].replace("kioskAcademyId: academyId", "")) && !/membershipStatus/.test(m[1]));
  });
});
