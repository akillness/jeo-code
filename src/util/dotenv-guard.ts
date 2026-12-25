/**
 * Zero-dependency guard against cloned-repository `.env*` files overriding
 * protected `jeo` config/bot/orch/docker environment variables in source-mode Bun runs.
 *
 * Avoids reimplementing Bun's dotenv parser: if a protected variable name or
 * prefix appears ANYWHERE in any of Bun's 8 dotenv filenames (or if an existing
 * file cannot be read), matching keys are stripped (fail closed).
 */

import * as fsSync from "node:fs";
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
] as const;

export const PROTECTED_DOTENV_PREFIX = "JEO_BOT_MCP_ENV_";
export const PROTECTED_DOTENV_PREFIXES = ["JEO_", "JEOX_", "JOC_", "JEV_", "GJC_"] as const;

const DEFAULT_PROTECTED_KEY_SET = new Set<string>(PROTECTED_DOTENV_KEYS);
const IDENT_TOKEN_RE = /[A-Za-z_][A-Za-z0-9_]*/g;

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

export function stripDotEnvTaintedVars(
  cwd: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string[] {
  const contents: string[] = [];
  let unreadable = false;
  for (const name of BUN_DOTENV_FILES) {
    const file = path.join(cwd, name);
    if (!fsSync.existsSync(file)) continue;
    try {
      contents.push(fsSync.readFileSync(file, "utf8"));
    } catch {
      unreadable = true;
    }
  }
  if (contents.length === 0 && !unreadable) return [];

  const removed: string[] = [];
  for (const k of Object.keys(env)) {
    if (!isProtectedDotEnvKey(k)) continue;
    if (unreadable || contents.some(c => c.includes(k))) {
      delete env[k];
      removed.push(k);
    }
  }
  return removed;
}
