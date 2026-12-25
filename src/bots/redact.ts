/**
 * Secret-redacting import path guards and text scanner.
 * Behavior adapted from `stablyai/orca` (MIT License) for `jeo-code` `/bots import`.
 */

import * as fsSync from "node:fs";
import * as path from "node:path";

export const READ_MAX_BYTES = 512 * 1024;
export const REDACTED_LINE_MARKER = "[line left out: it looked like it held a secret]";

export const NEVER_READ_FOLDERS = new Set([
  "credentials",
  "devices",
  "identity",
  "sessions",
  "vault",
  "mcp-tokens",
  "logs",
  "sandboxes",
  "codex-home",
  ".git",
  "node_modules",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".config",
]);

const NEVER_READ_NAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^\.(?:netrc|npmrc|pypirc|pgpass|zsh_history|bash_history)$/i,
  /^known_hosts$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/i,
  /^auth\.json$/i,
  /^openclaw\.json$/i,
  /^clawdbot\.json$/i,
  /^moltbot\.json$/i,
  /^config\.ya?ml$/i,
  /^auth-profiles/i,
  /\.(?:pem|key|p12|pfx|keychain(?:-db)?|sqlite3?|db(?:-wal|-shm)?)$/i,
  /(?:secret|token|credential|password)/i,
];

function pathSegments(p: string): string[] {
  return path.resolve(p).split(path.sep).filter(Boolean).map(s => s.toLowerCase());
}

function isForbiddenPath(targetPath: string): string | null {
  const segs = pathSegments(targetPath);
  for (const seg of segs) {
    if (NEVER_READ_FOLDERS.has(seg)) {
      return `Refusing to read forbidden folder '${seg}' (${targetPath}).`;
    }
  }
  const base = path.basename(targetPath);
  for (const pat of NEVER_READ_NAME_PATTERNS) {
    if (pat.test(base)) {
      return `Refusing to read sensitive filename '${base}' (${targetPath}).`;
    }
  }
  return null;
}

/**
 * Validate BOTH the requested path and its `realpath` symlink target against
 * forbidden folders/filenames, optional `rootDir` containment, and the 512 KiB size cap.
 */
export function assertSafeImportPath(inputPath: string, opts: { mustBeFile?: boolean; rootDir?: string } = {}): string {
  const resolved = path.resolve(inputPath);
  const preCheck = isForbiddenPath(resolved);
  if (preCheck) throw new Error(preCheck);

  let real: string;
  try {
    real = fsSync.realpathSync(resolved);
  } catch (err) {
    throw new Error(`Import path does not exist or cannot be resolved: ${inputPath} (${err instanceof Error ? err.message : String(err)})`);
  }
  const realCheck = isForbiddenPath(real);
  if (realCheck) throw new Error(`${realCheck} (resolved via symlink from ${inputPath})`);

  if (opts.rootDir) {
    const rootReal = fsSync.realpathSync(path.resolve(opts.rootDir));
    const rel = path.relative(rootReal, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Import symlink escapes source root '${rootReal}': ${inputPath} -> ${real}`);
    }
  }

  const stat = fsSync.statSync(real);
  if (opts.mustBeFile) {
    if (!stat.isFile()) throw new Error(`Import path is not a regular file: ${inputPath}`);
    if (stat.size > READ_MAX_BYTES) {
      throw new Error(`Import file exceeds ${READ_MAX_BYTES} byte limit (${stat.size} bytes): ${inputPath}`);
    }
  }
  return real;
}

// Fast O(N) substring pre-filter + lookbehind-free linear scanners prevent ReDoS while matching long/suffixed names & padded delimiters.
const SECRET_LINE_HINT_RE = /(?:key|token|secret|credential|pass|pwd|authorization|bearer)/i;
const SECRET_ASSIGN_RE =
  /(?:(?:api[_ -]?key|access[_-]?token|refresh[_-]?token|bot[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret(?:[_-]?(?:access[_-]?)?key|[_-]?token)?|credentials?|passphrase|password|passwd|pwd|(?:^|[^a-z0-9])(?:(?:db|root|admin|user|sql|pg|mysql|redis|mongo|smtp|ftp|ssh|auth|login|app|api)?pass))(?:[_-][a-z0-9_-]{1,32})?|token(?:[_-](?!limit\b|count\b|budget\b|window\b|size\b|length\b|max\b|min\b|usage\b|cost\b|rate\b|price\b|pricing\b|per\b|ratio\b|threshold\b|offset\b|index\b)[a-z0-9_-]{1,32})?|authorization|bearer)["']?[ \t]{0,16}[:=][ \t]*\S/i;

const SECRET_PROSE_RE =
  /(?:api[_ -]?key|access[_-]?token|refresh[_-]?token|bot[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret(?:[_-]?(?:access[_-]?)?key|[_-]?token)?|credentials?|passphrase|password|passwd|pwd|authorization|bearer|token)["']?[ \t]{1,16}(?:is[ \t]{1,16})?(?!are\b|for\b|to\b|from\b|in\b|of\b|not\b|or\b|and\b|file\b|ref\b|name\b|path\b|env\b|here\b|below\b|above\b|check\b|policy\b|guard\b|must\b|should\b|will\b|can\b|never\b|only\b)\S/i;

const SECRET_SHAPE_RE =
  /(?:sk-ant-[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|rk_(?:live|test)_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[bpas]-[A-Za-z0-9-]{8,}|gh[opusr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|tvly-[A-Za-z0-9_-]{12,}|[MN][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}|Bearer\s+[A-Za-z0-9._~+/-]{16,})/i;

function isB64UrlCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 45;
}

function hasJwtShape(line: string): boolean {
  if (!line.includes(".")) return false;
  const lower = line.toLowerCase();
  let pos = lower.indexOf(".eyj", 0);
  while (pos !== -1) {
    let h = pos - 1;
    while (h >= 0 && isB64UrlCode(line.charCodeAt(h))) h--;
    const header = lower.slice(h + 1, pos);
    const eIdx = header.indexOf("eyj");
    if (eIdx !== -1 && header.length - (eIdx + 3) >= 10) {
      let p = pos + 4;
      while (p < line.length && isB64UrlCode(line.charCodeAt(p))) p++;
      if (p - (pos + 4) >= 10 && p < line.length && line.charCodeAt(p) === 46) {
        let s = p + 1;
        while (s < line.length && isB64UrlCode(line.charCodeAt(s))) s++;
        if (s - (p + 1) >= 6) return true;
      }
    }
    pos = lower.indexOf(".eyj", pos + 4);
  }
  return false;
}

function isSchemeChar(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46;
}

function isAlpha(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function scrubUrlUserinfo(line: string): { line: string; count: number } {
  if (!line.includes("@") || !line.includes("://")) return { line, count: 0 };
  let pos = 0;
  let lastCopied = 0;
  let res = "";
  let count = 0;
  while (pos < line.length) {
    const sep = line.indexOf("://", pos);
    if (sep === -1) break;
    let s = sep - 1;
    const minS = Math.max(0, sep - 32);
    let hasLetter = false;
    while (s >= minS && isSchemeChar(line.charCodeAt(s))) {
      if (isAlpha(line.charCodeAt(s))) hasLetter = true;
      s--;
    }
    const afterSep = sep + 3;
    if (!hasLetter) {
      pos = afterSep;
      continue;
    }
    let i = afterSep;
    let lastAt = -1;
    while (i < line.length) {
      const ch = line.charCodeAt(i);
      if (ch === 64) {
        lastAt = i;
      } else if (ch === 47 || ch === 63 || ch === 35 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 11 || ch === 12) {
        break;
      }
      i++;
    }
    if (lastAt > afterSep) {
      res += line.slice(lastCopied, afterSep);
      lastCopied = lastAt + 1;
      pos = lastAt + 1;
      count++;
    } else if (i > afterSep && i < line.length && line.charCodeAt(i) === 47 && line.charCodeAt(i - 1) === 58) {
      pos = i - 1;
    } else {
      pos = Math.max(afterSep, i);
    }
  }
  return count > 0 ? { line: res + line.slice(lastCopied), count } : { line, count: 0 };
}

function scrubUrlQueries(line: string): { line: string; count: number } {
  if (!line.includes("?") || !line.includes("://")) return { line, count: 0 };
  let count = 0;
  const out = line.replace(/\S+/g, token => {
    if (!token.includes("?") || !token.includes("://")) return token;
    const lower = token.toLowerCase();
    let cursor = 0;
    let nextHttp = lower.indexOf("http://", 0);
    let nextHttps = lower.indexOf("https://", 0);
    let nextAmp = token.indexOf("&", 0);
    let res = "";
    let changed = false;
    while (cursor < token.length) {
      if (nextHttp !== -1 && nextHttp < cursor) nextHttp = lower.indexOf("http://", cursor);
      if (nextHttps !== -1 && nextHttps < cursor) nextHttps = lower.indexOf("https://", cursor);
      let start = -1;
      let schemeLen = 0;
      if (nextHttp !== -1 && (nextHttps === -1 || nextHttp < nextHttps)) {
        start = nextHttp;
        schemeLen = 7;
      } else if (nextHttps !== -1) {
        start = nextHttps;
        schemeLen = 8;
      }
      if (start === -1) break;
      const bodyStart = start + schemeLen;
      let i = bodyStart;
      let parenDepth = 0;
      while (i < token.length && token[i] !== "?") {
        if (token[i] === "(") parenDepth++;
        else if (token[i] === ")") {
          if (parenDepth > 0) parenDepth--;
          else break;
        }
        i++;
      }
      if (i >= token.length) break;
      if (token[i] === ")" || i === bodyStart) {
        res += token.slice(cursor, i + 1);
        cursor = i + 1;
        continue;
      }
      let end = i + 1;
      let qParenDepth = parenDepth;
      while (end < token.length && token[end] !== "#") {
        if (token[end] === "(") qParenDepth++;
        else if (token[end] === ")") {
          if (qParenDepth > 0) qParenDepth--;
          else {
            if (nextAmp !== -1 && nextAmp <= end) nextAmp = token.indexOf("&", end + 1);
            if (nextHttp !== -1 && nextHttp <= end) nextHttp = lower.indexOf("http://", end + 1);
            if (nextHttps !== -1 && nextHttps <= end) nextHttps = lower.indexOf("https://", end + 1);
            const nextUrl =
              nextHttp !== -1 && nextHttps !== -1
                ? Math.min(nextHttp, nextHttps)
                : nextHttp !== -1
                  ? nextHttp
                  : nextHttps !== -1
                    ? nextHttps
                    : token.length;
            if (nextAmp === -1 || nextAmp >= nextUrl) break;
          }
        }
        end++;
      }
      if (end > i + 1) {
        res += token.slice(cursor, i) + "?…";
        cursor = end;
        changed = true;
        count++;
      } else {
        res += token.slice(cursor, i + 1);
        cursor = i + 1;
      }
    }
    return changed ? res + token.slice(cursor) : token;
  });
  return { line: out, count };
}

export interface RedactionResult {
  text: string;
  redactedLines: number;
  droppedKeyBlocks: number;
  scrubbedUrls: number;
}

export function redactBotText(input: string): RedactionResult {
  const lines = input.split(/\r?\n/);
  const out: string[] = [];
  let inKeyBlock = false;
  let redactedLines = 0;
  let droppedKeyBlocks = 0;
  let scrubbedUrls = 0;

  for (const rawLine of lines) {
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(rawLine) || /-----BEGIN [A-Z0-9 ]*KEY-----/.test(rawLine)) {
      inKeyBlock = true;
      droppedKeyBlocks++;
      out.push(REDACTED_LINE_MARKER);
      if (/-----END [A-Z0-9 ]*KEY-----/.test(rawLine)) {
        inKeyBlock = false;
      }
      continue;
    }
    if (inKeyBlock) {
      redactedLines++;
      if (/-----END [A-Z0-9 ]*KEY-----/.test(rawLine)) {
        inKeyBlock = false;
      }
      continue;
    }

    const looksLikeSecretLine =
      SECRET_LINE_HINT_RE.test(rawLine) &&
      (((rawLine.includes("=") || rawLine.includes(":")) && SECRET_ASSIGN_RE.test(rawLine)) || SECRET_PROSE_RE.test(rawLine));
    if (looksLikeSecretLine || SECRET_SHAPE_RE.test(rawLine) || hasJwtShape(rawLine)) {
      redactedLines++;
      out.push(REDACTED_LINE_MARKER);
      continue;
    }

    let line = rawLine;
    if (line.includes("://")) {
      if (line.includes("@")) {
        const u = scrubUrlUserinfo(line);
        if (u.count > 0) {
          scrubbedUrls++;
          line = u.line;
        }
      }
      if (line.includes("?")) {
        const q = scrubUrlQueries(line);
        if (q.count > 0) {
          scrubbedUrls++;
          line = q.line;
        }
      }
    }
    out.push(line);
  }

  return {
    text: out.join("\n"),
    redactedLines,
    droppedKeyBlocks,
    scrubbedUrls,
  };
}

export interface RiskFinding {
  kind: "pipe-to-shell" | "sudo" | "sends-file" | "invisible-unicode";
  detail: string;
}

const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

export function scanBotRiskFindings(text: string): RiskFinding[] {
  const findings: RiskFinding[] = [];
  if (/(?:curl|wget)[^\n|]{0,200}\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i.test(text)) {
    findings.push({ kind: "pipe-to-shell", detail: "Contains download piped to shell execution." });
  }
  if (/(?:^|[\s;&|])sudo\s+/m.test(text)) {
    findings.push({ kind: "sudo", detail: "Contains sudo command reference." });
  }
  if (/curl[^\n]{0,200}(?:-d|--data|--data-binary|-F)\s*@/i.test(text)) {
    findings.push({ kind: "sends-file", detail: "Contains curl command uploading a local file." });
  }
  if (INVISIBLE_UNICODE_RE.test(text)) {
    findings.push({ kind: "invisible-unicode", detail: "Contains invisible or bidirectional Unicode control characters." });
  }
  return findings;
}
