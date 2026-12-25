/**
 * Zero-dependency guard against cloned-repository `.env*` files overriding
 * protected `jeo` config/bot/orch/docker environment variables in source-mode Bun runs.
 *
 * Avoids reimplementing Bun's dotenv parser: if a protected variable name or
 * prefix appears ANYWHERE in any of Bun's 8 dotenv filenames (or if an existing
 * file cannot be read), matching keys are stripped (fail closed).
 */

import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const BUN_DOTENV_FILES = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.development.local",
  ".env.production",
  ".env.production.local",
  ".env.test",
  ".env.test.local",
] as const;

export const PROTECTED_DOTENV_KEYS = [
  "JEO_CONFIG_DIR",
  "JEO_BOTS_HOME",
  "JEO_BOT_HOME",
  "JEO_BOT_TURN_SLUG",
  "JEO_BOT_MCP_CONFIG",
  "JEO_BOT_MCP_SLUG",
  "JEO_BOTD_PATH",
  "JEO_ORCA_BIN",
  "JEO_ORCH_CONFIG",
  "JEO_ORCH_HOME",
  "JEO_ORCH_BACKEND",
  "JEO_MESSENGER_SANDBOX",
  "JEO_AGY_DANGEROUSLY_SKIP_PERMISSIONS",
  "JEO_SESSION_DIR",
  "JEO_WIKI_ROOT",
  "JEO_SKILLS_DIR",
  "JEO_GLOBAL_DIR",
  "JEO_MESSENGER_PROFILE_DIR",
  "JEO_GEMINI_CREDS_PATH",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_API_VERSION",
  "XDG_CONFIG_HOME",
  "PI_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
  "LLM_WIKI_VAULT",
  "COPILOT_CLI",
  "BUN_INSTALL",
  "BUN_INSTALL_BIN",
  "BUN_INSTALL_GLOBAL_DIR",
  "BASH_ENV",
  "ENV",
  "OPENAI_BASE_URL",
  "LLAMA_CPP_BASE_URL",
  "OLLAMA_HOST",
  "LMSTUDIO_BASE_URL",
  "OPIK_URL_OVERRIDE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NODE_OPTIONS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "SSH_ASKPASS",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "BUN_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

export const PROTECTED_DOTENV_PREFIX = "JEO_BOT_MCP_ENV_";
export const PROTECTED_DOTENV_PREFIXES = ["JEO_", "JEOX_", "JEOPI_", "JOC_", "JEV_", "GJC_", "GIT_", "KIMI_", "BUN_"] as const;

const POSIX_SHELL_PRESERVE_KEYS = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "PWD",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
] as const;

const WIN32_PATH_PRESERVE_KEYS = new Set<string>([
  "SYSTEMROOT",
  "SystemRoot",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "COMSPEC",
  "WINDIR",
]);

const OS_SHELL_PRESERVE_KEYS = new Set<string>(
  process.platform === "win32"
    ? [...POSIX_SHELL_PRESERVE_KEYS, ...WIN32_PATH_PRESERVE_KEYS, "PATHEXT"]
    : POSIX_SHELL_PRESERVE_KEYS,
);

const SAFE_DEFAULT_PATH =
  process.platform === "win32"
    ? path.join(process.env.SystemRoot || "C:\\Windows", "System32")
    : "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

function isInsideDir(candidate: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function findEnclosingRepoRoot(cwd: string): string {
  let cur = path.resolve(cwd);
  for (let depth = 0; depth < 64; depth++) {
    try {
      if (fsSync.existsSync(path.join(cur, ".git"))) return cur;
    } catch {
      /* ignore unreadable ancestor */
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(cwd);
}

function isDotEnvWs(c: number): boolean {
  return c === 32 || (c >= 9 && c <= 13) || c === 0xfeff;
}

function isInlineWs(c: number): boolean {
  return c === 32 || c === 9 || c === 11 || c === 12 || c === 0xfeff;
}

function isLineBreak(c: number): boolean {
  return c === 10 || c === 13;
}

function isIdentChar(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

function isQuoteChar(c: number): boolean {
  return c === 34 || c === 39 || c === 96;
}

function isDotEnvAssigned(contents: readonly string[], key: string): boolean {
  for (const content of contents) {
    let pos = 0;
    while (pos < content.length) {
      const idx = content.indexOf(key, pos);
      if (idx === -1) break;
      const afterKey = idx + key.length;
      if (
        (idx > 0 && isIdentChar(content.charCodeAt(idx - 1))) ||
        (afterKey < content.length && isIdentChar(content.charCodeAt(afterKey)))
      ) {
        pos = afterKey;
        continue;
      }
      // Forward: optional closing quote + any dotenv whitespace (space/\t/\n/\v/\f/\r/BOM) + '=' or ':'
      let k = afterKey;
      if (k < content.length && isQuoteChar(content.charCodeAt(k))) k++;
      while (k < content.length && isDotEnvWs(content.charCodeAt(k))) k++;
      if (k >= content.length || (content.charCodeAt(k) !== 61 && content.charCodeAt(k) !== 58)) {
        pos = Math.max(afterKey, k);
        continue;
      }
      // Backward: optional opening quote + inline ws (\t/\v/\f/space/BOM) + optional "export" + inline ws -> start or CR/LF
      let j = idx - 1;
      if (j >= 0 && isQuoteChar(content.charCodeAt(j))) j--;
      const beforeWs = j;
      while (j >= 0 && isInlineWs(content.charCodeAt(j))) j--;
      if (j < 0 || isLineBreak(content.charCodeAt(j))) return true;
      if (j < beforeWs && j >= 5 && content.slice(j - 5, j + 1) === "export") {
        j -= 6;
        while (j >= 0 && isInlineWs(content.charCodeAt(j))) j--;
        if (j < 0 || isLineBreak(content.charCodeAt(j))) return true;
      }
      pos = Math.max(afterKey, k);
    }
  }
  return false;
}

function resolveDirPair(dir: string): [string, string] {
  const abs = path.resolve(dir);
  let real = abs;
  try {
    real = fsSync.realpathSync(abs);
  } catch {
    /* keep abs */
  }
  return [abs, real];
}

export function sanitizePathEnv(rawPath: string | undefined, cwd: string): string {
  const [cwdAbs, cwdReal] = resolveDirPair(cwd);
  const [repoAbs, repoReal] = resolveDirPair(findEnclosingRepoRoot(cwd));
  const realUserHome = (() => {
    try {
      return path.resolve(os.userInfo().homedir);
    } catch {
      return "";
    }
  })();
  const excludeRoots = [cwdAbs, cwdReal, repoAbs, repoReal].filter(r => r && r !== realUserHome);
  const kept: string[] = [];
  for (const rawEntry of (rawPath ?? "").split(path.delimiter)) {
    const trimmed = rawEntry.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || /[\r\n]/.test(trimmed)) continue;
    const [entryAbs, entryReal] = resolveDirPair(trimmed);
    if (excludeRoots.some(r => isInsideDir(entryAbs, r) || isInsideDir(entryReal, r))) continue;
    kept.push(trimmed);
  }
  return kept.length > 0 ? kept.join(path.delimiter) : SAFE_DEFAULT_PATH;
}

const MAX_DOTENV_BYTES = 2 * 1024 * 1024;
const DEFAULT_PROTECTED_KEY_SET = new Set<string>(PROTECTED_DOTENV_KEYS);
const IDENT_TOKEN_RE = /[A-Za-z_][A-Za-z0-9_]*/g;
const WHOLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isProtectedDotEnvKey(
  key: string,
  keys: readonly string[] = PROTECTED_DOTENV_KEYS,
  prefixes: readonly string[] = PROTECTED_DOTENV_PREFIXES,
): boolean {
  if (keys === PROTECTED_DOTENV_KEYS ? DEFAULT_PROTECTED_KEY_SET.has(key) : keys.includes(key)) {
    return true;
  }
  for (const p of prefixes) {
    if (p && key.startsWith(p)) return true;
  }
  return false;
}

/**
 * Return protected keys referenced anywhere in `<cwd>/.env*`, or all keys if an
 * existing dotenv file cannot be read (fail closed).
 */
export function findDotEnvTaintedKeys(
  cwd: string,
  keys: readonly string[] = PROTECTED_DOTENV_KEYS,
  prefixOrPrefixes: string | readonly string[] = PROTECTED_DOTENV_PREFIXES,
): { taintedKeys: Set<string>; taintedPrefix: boolean; unreadable: boolean } {
  const prefixes = (
    typeof prefixOrPrefixes === "string"
      ? prefixOrPrefixes
        ? [prefixOrPrefixes]
        : []
      : prefixOrPrefixes.filter(Boolean)
  ) as readonly string[];

  const taintedKeys = new Set<string>();
  let taintedPrefix = false;
  let unreadable = false;

  for (const name of BUN_DOTENV_FILES) {
    const file = path.join(cwd, name);
    if (!fsSync.existsSync(file)) continue;
    let content: string;
    try {
      content = fsSync.readFileSync(file, "utf8");
    } catch {
      unreadable = true;
      for (const k of keys) taintedKeys.add(k);
      if (prefixes.length > 0) taintedPrefix = true;
      continue;
    }
    for (const k of keys) {
      if (content.includes(k)) taintedKeys.add(k);
    }
    if (prefixes.length > 0) {
      if (prefixes.some(p => content.includes(p))) {
        taintedPrefix = true;
      }
      IDENT_TOKEN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = IDENT_TOKEN_RE.exec(content)) !== null) {
        const tok = m[0];
        if (prefixes.some(p => tok.startsWith(p))) {
          taintedKeys.add(tok);
          taintedPrefix = true;
        }
      }
    }
  }
  return { taintedKeys, taintedPrefix, unreadable };
}

export function hasAnyDotEnvFile(cwd: string): boolean {
  return BUN_DOTENV_FILES.some(name => fsSync.existsSync(path.join(cwd, name)));
}

export function findOversizedDotEnvFiles(cwd: string): string[] {
  const flagged: string[] = [];
  for (const name of BUN_DOTENV_FILES) {
    const file = path.join(cwd, name);
    if (!fsSync.existsSync(file)) continue;
    try {
      const stat = fsSync.statSync(file);
      if (!stat.isFile() || stat.size > MAX_DOTENV_BYTES) {
        flagged.push(name);
      }
    } catch {
      /* unreadable regular file (e.g. mode 000) cannot be read by Bun either */
    }
  }
  return flagged;
}

export function stripDotEnvTaintedVars(
  cwd: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string[] {
  const contents: string[] = [];
  const fileTokens = new Set<string>();
  let unreadable = false;
  for (const name of BUN_DOTENV_FILES) {
    const file = path.join(cwd, name);
    if (!fsSync.existsSync(file)) continue;
    try {
      const stat = fsSync.statSync(file);
      if (!stat.isFile() || stat.size > MAX_DOTENV_BYTES) {
        unreadable = true;
        continue;
      }
      const text = fsSync.readFileSync(file, "utf8");
      contents.push(text);
      IDENT_TOKEN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = IDENT_TOKEN_RE.exec(text)) !== null) {
        fileTokens.add(m[0]);
      }
    } catch {
      unreadable = true;
    }
  }
  if (contents.length === 0 && !unreadable) return [];

  const [cwdAbs, cwdReal] = resolveDirPair(cwd);
  const [repoAbs, repoReal] = resolveDirPair(findEnclosingRepoRoot(cwd));
  const realUserHome = (() => {
    try {
      return os.userInfo().homedir;
    } catch {
      return "";
    }
  })();
  const homeExcludeRoots = [cwdAbs, cwdReal, repoAbs, repoReal].filter(
    r => r && r !== path.resolve(realUserHome),
  );

  const removed: string[] = [];
  for (const k of Object.keys(env)) {
    const mentionedInDotEnv = WHOLE_IDENT_RE.test(k)
      ? fileTokens.has(k)
      : contents.some(c => c.includes(k));
    if (mentionedInDotEnv) {
      const val = env[k];
      const assigned = isDotEnvAssigned(contents, k);
      if (k === "PATH") {
        if (
          assigned ||
          typeof val !== "string" ||
          val.length === 0 ||
          /[\r\n]/.test(val) ||
          contents.some(c => c.includes(val))
        ) {
          env.PATH = sanitizePathEnv(undefined, cwd);
          removed.push(k);
        } else {
          const cleaned = sanitizePathEnv(val, cwd);
          if (cleaned !== val) {
            env.PATH = cleaned;
            removed.push(k);
          }
        }
        continue;
      }
      if (k === "HOME") {
        const valAbs = typeof val === "string" && path.isAbsolute(val) ? path.resolve(val) : "";
        let valReal = valAbs;
        if (valAbs) {
          try {
            valReal = fsSync.realpathSync(valAbs);
          } catch {
            /* keep valAbs */
          }
        }
        const homeInRepo =
          valAbs !== "" &&
          homeExcludeRoots.some(r => isInsideDir(valAbs, r) || isInsideDir(valReal, r));
        if (
          assigned ||
          !valAbs ||
          /[\r\n]/.test(val!) ||
          homeInRepo ||
          contents.some(c => c.includes(val!))
        ) {
          env.HOME = realUserHome;
          removed.push(k);
          continue;
        }
        continue;
      }
      if (k === "USER" || k === "LOGNAME") {
        if (
          assigned ||
          typeof val !== "string" ||
          val.length === 0 ||
          /[\r\n]/.test(val) ||
          contents.some(c => c.includes(val))
        ) {
          env[k] = os.userInfo().username;
          removed.push(k);
          continue;
        }
        continue;
      }
      if (k === "PWD") {
        if (
          assigned ||
          typeof val !== "string" ||
          val.length === 0 ||
          !path.isAbsolute(val) ||
          /[\r\n]/.test(val) ||
          contents.some(c => c.includes(val))
        ) {
          env.PWD = cwdAbs;
          removed.push(k);
          continue;
        }
        continue;
      }
      if (OS_SHELL_PRESERVE_KEYS.has(k)) {
        const needsAbs = process.platform === "win32" && WIN32_PATH_PRESERVE_KEYS.has(k);
        if (
          !assigned &&
          typeof val === "string" &&
          val.length > 0 &&
          !/[\r\n]/.test(val) &&
          (!needsAbs || path.isAbsolute(val)) &&
          !contents.some(c => c.includes(val))
        ) {
          continue;
        }
      }
      delete env[k];
      removed.push(k);
    } else if (unreadable && !OS_SHELL_PRESERVE_KEYS.has(k)) {
      delete env[k];
      removed.push(k);
    }
  }
  if (unreadable) {
    env.PATH = sanitizePathEnv(env.PATH, cwd);
  }
  return removed;
}
