/**
 * 3-D 계약 테스트 — 키오스크 전용 토큰이 다른 서버 함수를 통과하지 못하게 소스를 훑는다(계획 ★21).
 * `functions/src`의 모든 `onCall` 핸들러는 아래 중 하나를 포함해야 한다:
 *   ① 권한 도우미(원장·직원 문서로만 통과 → 키오스크 uid는 구조적으로 거부)  ② `assertNotKiosk`  ③ `assertKioskSession`
 *   ④ 위 보호를 가진 공용 도우미 호출(아래 INDIRECT — 도우미 본문도 같은 보호를 가졌는지 따로 확인)
 *   ⑤ 로그인 없이 부르는 함수 허용 목록(PUBLIC)
 * 새 콜러블이 어느 것도 없으면 이 테스트가 실패한다. `onRequest`(functions)와 ID 토큰을 받는 Next API도 확인한다.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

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

const GUARD_TOKENS = [
  "assertPermission(",
  "resolveAcademyActor(",
  "assertArrivalAccess(",
  "assertCorrectionActor(",
  "assertAdmin(",
  "token.admin",
  "token?.admin",
  "assertNotKiosk(",
  "assertKioskSession(",
];

/** 이 도우미를 부르면 보호가 있다 — 도우미 정의 본문이 보호 토큰을 갖는지 아래에서 다시 확인 */
const INDIRECT = {
  "readUid(": "function readUid",
  "requireUid(": "function requireUid",
  "requireParent(": "function requireParent",
  "assertTeacherAuth(": "async function assertTeacherAuth",
  "assertParentAuth(": "function assertParentAuth",
  "accountScopeFromAuth(": "function accountScopeFromAuth",
  "recordDepartureCore(": "export async function recordDepartureCore",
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

const files = walk(join(ROOT, "functions/src"), (p) => p.endsWith(".ts"));

function handlersOf(src) {
  const out = [];
  const re = /export const (\w+) = onCall\(/g;
  let m;
  const starts = [];
  while ((m = re.exec(src))) starts.push({ name: m[1], at: m.index });
  const boundary = /\n(?:export (?:const|function|async function)|async function|function) /g;
  for (const s of starts) {
    boundary.lastIndex = s.at + 10;
    const b = boundary.exec(src);
    out.push({ name: s.name, body: src.slice(s.at, b ? b.index : src.length) });
  }
  return out;
}

describe("키오스크 토큰 차단 — onCall 계약", () => {
  const found = [];
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const h of handlersOf(src)) found.push({ file: f, ...h });
  }

  it("찾은 핸들러 수 = 소스의 onCall( 호출 수(모양이 다른 선언을 놓치지 않았는지)", () => {
    const calls = files.reduce((n, f) => n + (readFileSync(f, "utf8").match(/\bonCall\(/g) ?? []).length, 0);
    assert.ok(found.length >= 100, `찾은 핸들러 ${found.length}개`);
    assert.equal(found.length, calls, `핸들러 ${found.length}개 ≠ onCall 호출 ${calls}개 — "export const X = onCall(" 모양이 아닌 선언이 있다`);
  });

  it("모든 onCall은 보호 토큰·보호된 도우미·공개 허용 목록 중 하나를 가진다", () => {
    const unguarded = [];
    for (const h of found) {
      if (PUBLIC.has(h.name)) continue;
      const ok =
        GUARD_TOKENS.some((t) => h.body.includes(t)) ||
        Object.keys(INDIRECT).some((t) => h.body.includes(t)) ||
        /request\.auth\??\.token\??\.admin|\.admin !== true|\.admin === true/.test(h.body);
      if (!ok) unguarded.push(`${h.name} (${h.file.replace(ROOT, "")})`);
    }
    assert.deepEqual(unguarded, [], `키오스크 토큰 차단이 없는 함수:\n${unguarded.join("\n")}`);
  });

  it("허용 목록(PUBLIC)의 함수는 실제로 존재한다(이름 오타·삭제 방지)", () => {
    const names = new Set(found.map((h) => h.name));
    const missing = [...PUBLIC].filter((n) => !names.has(n));
    assert.deepEqual(missing, [], `없는 함수 이름: ${missing.join(", ")}`);
  });

  it("보호된 도우미의 본문은 보호 토큰을 가진다", () => {
    const all = files.map((f) => readFileSync(f, "utf8")).join("\n");
    for (const [call, def] of Object.entries(INDIRECT)) {
      if (!def) continue;
      // 정확한 이름 — `function readUid`가 `readUidList`와 맞지 않게 `(`까지
      const defMatch = new RegExp(`${def.replace(/ /g, "\\s+")}\\s*\\(`).exec(all);
      const i = defMatch ? defMatch.index : -1;
      assert.ok(i >= 0, `${def} 정의를 찾지 못함`);
      const next = all.slice(i + 20).search(/\n(?:export )?(?:async )?function |\nexport const /);
      const body = all.slice(i, next < 0 ? undefined : i + 20 + next);
      assert.ok(
        GUARD_TOKENS.some((t) => body.includes(t)) || /assertArrivalAccess|assertPermission|assertNotKiosk/.test(body),
        `${call} 도우미(${def})에 키오스크 차단이 없습니다`,
      );
    }
  });

  it("assertPermission 안에서 키오스크 토큰을 한 번 더 거른다", () => {
    const src = readFileSync(join(ROOT, "functions/src/lib/academy-access.ts"), "utf8");
    const i = src.indexOf("export async function assertPermission");
    assert.ok(src.slice(i).includes("assertNotKiosk(token)"));
  });
});

describe("키오스크 토큰 차단 — onCall 밖", () => {
  it("functions에 onRequest가 없다(생기면 이 테스트에서 보호 방식을 정할 것)", () => {
    const withOnRequest = files.filter((f) => /\bonRequest\(/.test(readFileSync(f, "utf8"))).map((f) => f.replace(ROOT, ""));
    assert.deepEqual(withOnRequest, []);
  });

  it("ID 토큰을 받는 Next API는 원장·직원 문서로 권한을 판단하거나 키오스크 토큰을 거른다", () => {
    const routes = walk(join(ROOT, "src/app/api"), (p) => /route\.ts$/.test(p));
    for (const r of routes) {
      const src = readFileSync(r, "utf8");
      if (!src.includes("verifyIdToken")) continue;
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
