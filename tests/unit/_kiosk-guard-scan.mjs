/**
 * 키오스크 계약 테스트(`kiosk-callable-guard.test.mjs`)의 소스 검사기 — 소스 문자열만 받는 순수 함수라
 * 같은 검사기를 "실제 소스"와 "일부러 틀린 예제(픽스처)" 양쪽에 돌려 검사기가 빈틈 없이 잡는지 확인한다(3-D 교차 검토 X4).
 * 파일 이름이 `.test.mjs`가 아니라서 `node --test tests/unit/*.test.mjs`가 따로 돌리지 않는다.
 */

/** 줄 주석·블록 주석을 지운다 — 문자열·템플릿 리터럴 안의 `//`(주소 등)는 남긴다. 줄 수는 유지 */
export function stripComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") i += 1;
    } else if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === "`") {
      // 템플릿 리터럴 — `${ ... }` 안은 코드지만 안에 주석이 있는 경우는 없다고 보고 통째로 둔다
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === "$" && src[j + 1] === "{") depth += 1;
        else if (src[j] === "}" && depth > 0) depth -= 1;
        else if (src[j] === "`" && depth === 0) break;
        j += 1;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** 본문에 있으면 "이 핸들러는 보호가 있다" — 모두 단어 경계(앞이 식별자 글자·`.`이면 다른 이름) */
const GUARD_NAMES = [
  "assertPermission",
  "resolveAcademyActor",
  "assertArrivalAccess",
  "assertCorrectionActor",
  "assertAdmin",
  "assertNotKiosk",
  "assertKioskSession",
];
const callOf = (name) => new RegExp(`(?<![\\w.$])${name}\\s*\\(`);
export const GUARD_PATTERNS = [
  ...GUARD_NAMES.map(callOf),
  /\btoken\??\.admin\b/,
  /request\.auth\??\.token\??\.admin|\.admin !== true|\.admin === true/,
];

/** 함수 본문이 끝나는 곳 — 줄 맨 앞에서 시작하는 다음 최상위 선언(`const`·`let` 포함) */
const BOUNDARY = /\n(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|const|let|class|type|interface|enum)\s/g;

export function findHandlers(strippedSrc) {
  const out = [];
  const re = /export\s+const\s+(\w+)\s*=\s*onCall\s*[<(]/g;
  let m;
  while ((m = re.exec(strippedSrc))) {
    BOUNDARY.lastIndex = m.index + m[0].length;
    const b = BOUNDARY.exec(strippedSrc);
    out.push({ name: m[1], body: strippedSrc.slice(m.index, b ? b.index : strippedSrc.length) });
  }
  return out;
}

/** `onCall<`·`onCall(` 호출 수(import 줄의 `onCall`은 뒤에 `<`·`(`가 없어 세지 않는다) */
export function countOnCall(strippedSrc) {
  return (strippedSrc.match(/\bonCall\s*[<(]/g) ?? []).length;
}

const READS_AUTH = /\brequest\??\.auth\b|\{[^}]*\bauth\b[^}]*\}\s*=\s*request\b|=\s*request\s*;/;

/**
 * @param {{ path: string, src: string }[]} files functions/src의 .ts 파일들
 * @param {{ PUBLIC: Set<string>, INDIRECT: Record<string, string> }} config
 * @returns {{ problems: string[], handlers: { name: string, path: string }[] }}
 */
export function analyze(files, config) {
  const { PUBLIC, INDIRECT } = config;
  const problems = [];
  const handlers = [];
  const stripped = files.map((f) => ({ path: f.path, src: stripComments(f.src) }));

  for (const f of stripped) {
    const found = findHandlers(f.src);
    const calls = countOnCall(f.src);
    if (found.length !== calls) {
      problems.push(`${f.path}: onCall 호출 ${calls}개 ≠ "export const X = onCall(" 모양으로 찾은 핸들러 ${found.length}개`);
    }
    if (/\bonCall\s+as\s+\w+/.test(f.src) || /import\s*\*\s*as\s+\w+\s+from\s*["']firebase-functions(?:\/v2(?:\/https)?)?["']/.test(f.src)) {
      problems.push(`${f.path}: onCall 별칭·네임스페이스 import는 쓸 수 없다(검사기가 못 찾음)`);
    }
    for (const h of found) {
      handlers.push({ name: h.name, path: f.path });
      if (/\bmode:\s*["']kiosk["']/.test(h.body) && !callOf("assertKioskSession").test(h.body)) {
        problems.push(`${h.name} (${f.path}): 키오스크 모드(mode: "kiosk") 호출이 있는데 assertKioskSession이 없다`);
      }
      if (PUBLIC.has(h.name)) {
        if (READS_AUTH.test(h.body) && !callOf("assertNotKiosk").test(h.body)) {
          problems.push(`${h.name} (${f.path}): request.auth를 읽는 공개 함수에 assertNotKiosk가 없다`);
        }
        continue;
      }
      const ok =
        GUARD_PATTERNS.some((re) => re.test(h.body)) ||
        Object.keys(INDIRECT).some((call) => new RegExp(`(?<![\\w.$])${call.replace(/\(/, "\\s*\\(")}`).test(h.body));
      if (!ok) problems.push(`${h.name} (${f.path}): 키오스크 토큰 차단이 없다`);
    }
  }

  const names = new Set(handlers.map((h) => h.name));
  for (const p of PUBLIC) if (!names.has(p)) problems.push(`공개 허용 목록의 ${p}: 그런 함수가 없다(이름 오타·삭제)`);

  // 보호된 도우미(INDIRECT)의 정의 본문이 보호 토큰을 가진다
  const all = stripped.map((f) => f.src).join("\n");
  for (const [call, def] of Object.entries(INDIRECT)) {
    const defRe = new RegExp(`${def.replace(/ /g, "\\s+")}\\s*\\(`);
    const m = defRe.exec(all);
    if (!m) {
      problems.push(`도우미 ${call}: 정의(${def})를 찾지 못함`);
      continue;
    }
    BOUNDARY.lastIndex = m.index + m[0].length;
    const b = BOUNDARY.exec(all);
    const body = all.slice(m.index, b ? b.index : all.length);
    if (!GUARD_PATTERNS.some((re) => re.test(body))) problems.push(`도우미 ${call}(${def}) 본문에 키오스크 차단이 없다`);
  }
  return { problems, handlers };
}
