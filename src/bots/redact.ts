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

// Fast O(N) substring pre-filter + linear delimiters prevents ReDoS while matching long env var names & padded separators.
const SECRET_LINE_HINT_RE = /(?:key|token|secret|credential|pass|pwd|authorization|bearer)/i;
const SECRET_LINE_RE =
  /(?:api[_ -]?key|access[_-]?token|refresh[_-]?token|bot[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret(?:[_-]?(?:access[_-]?)?key|[_-]?token)?|credentials?|passphrase|password|passwd|pwd|authorization|bearer|token)["']?[ \t]{0,16}(?:[:=][ \t]*\S+|[ \t]{1,16}(?:is[ \t]{1,16})?(?!are\b|for\b|to\b|from\b|in\b|of\b|not\b|or\b|and\b|file\b|ref\b|name\b|path\b|env\b|here\b|below\b|above\b|check\b|policy\b|guard\b|must\b|should\b|will\b|can\b|never\b|only\b)\S+)/i;

const SECRET_SHAPE_RE =
  /(?:sk-ant-[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|rk_(?:live|test)_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[bpas]-[A-Za-z0-9-]{8,}|gh[opusr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|tvly-[A-Za-z0-9_-]{12,}|[MN][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}|(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}|Bearer\s+[A-Za-z0-9._~+/-]{16,})/i;

const URL_USERINFO_RE = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)[^@\s/]+@/gi;

function scrubUrlQueries(line: string): { line: string; count: number } {
  if (!line.includes("?")) return { line, count: 0 };
  let count = 0;
  const out = line.replace(/\S+/g, token => {
    if (!token.includes("?") || !token.includes("://")) return token;
    const lower = token.toLowerCase();
    let cursor = 0;
    let res = "";
    let changed = false;
    while (cursor < token.length) {
      const iHttp = lower.indexOf("http://", cursor);
      const iHttps = lower.indexOf("https://", cursor);
      let start = -1;
      let schemeLen = 0;
      if (iHttp !== -1 && (iHttps === -1 || iHttp < iHttps)) {
        start = iHttp;
        schemeLen = 7;
      } else if (iHttps !== -1) {
        start = iHttps;
        schemeLen = 8;
      }
      if (start === -1) break;
      const bodyStart = start + schemeLen;
      let i = bodyStart;
      while (i < token.length && token[i] !== "?" && token[i] !== "#") i++;
      if (i >= token.length) break;
      if (token[i] === "#" || i === bodyStart) {
        res += token.slice(cursor, i + 1);
        cursor = i + 1;
        continue;
      }
      let end = i + 1;
      while (end < token.length && token[end] !== "#" && token[end] !== ")") end++;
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

    if ((SECRET_LINE_HINT_RE.test(rawLine) && SECRET_LINE_RE.test(rawLine)) || SECRET_SHAPE_RE.test(rawLine)) {
      redactedLines++;
      out.push(REDACTED_LINE_MARKER);
      continue;
    }

    let line = rawLine;
    if (line.includes("://")) {
      if (line.includes("@") && URL_USERINFO_RE.test(line)) {
        scrubbedUrls++;
        URL_USERINFO_RE.lastIndex = 0;
        line = line.replace(URL_USERINFO_RE, "$1");
      }
      URL_USERINFO_RE.lastIndex = 0;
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
