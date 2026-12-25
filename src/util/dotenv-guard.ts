/**
 * Zero-dependency guard against cloned-repository `.env*` files overriding
 * protected `jeo` config/bot environment variables in source-mode Bun runs.
 *
 * Avoids reimplementing Bun's dotenv parser: if a protected variable name
 * appears ANYWHERE in any of Bun's 8 dotenv filenames (or if an existing file
 * cannot be read), it is treated as tainted (fail closed).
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
  "JEO_ORCH_HOME",
  "JEO_SKILLS_DIR",
  "JEO_GLOBAL_DIR",
  "JEO_MESSENGER_PROFILE_DIR",
  "JEO_GEMINI_CREDS_PATH",
] as const;

export const PROTECTED_DOTENV_PREFIX = "JEO_BOT_MCP_ENV_";

/**
 * Return protected keys referenced anywhere in `<cwd>/.env*`, or `all` if an
 * existing dotenv file cannot be read (fail closed).
 */
export function findDotEnvTaintedKeys(
  cwd: string,
  keys: readonly string[] = PROTECTED_DOTENV_KEYS,
  prefix: string = PROTECTED_DOTENV_PREFIX,
): { taintedKeys: Set<string>; taintedPrefix: boolean; unreadable: boolean } {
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
      taintedPrefix = true;
      continue;
    }
    for (const k of keys) {
      if (content.includes(k)) taintedKeys.add(k);
    }
    if (prefix && content.includes(prefix)) {
      taintedPrefix = true;
    }
  }
  return { taintedKeys, taintedPrefix, unreadable };
}

export function stripDotEnvTaintedVars(
  cwd: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string[] {
  const { taintedKeys, taintedPrefix } = findDotEnvTaintedKeys(cwd);
  if (taintedKeys.size === 0 && !taintedPrefix) return [];
  const removed: string[] = [];
  for (const k of Object.keys(env)) {
    if (taintedKeys.has(k) || (taintedPrefix && k.startsWith(PROTECTED_DOTENV_PREFIX))) {
      delete env[k];
      removed.push(k);
    }
  }
  return removed;
}
