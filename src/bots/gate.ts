/**
 * Strict default-off opt-in gate and workspace boundary validation for `/bots`.
 *
 * Invariants:
 * - Only global user config (`~/.jeo/config.json` -> `bots.enabled === true`) may enable `/bots`.
 * - A cloned repository config MUST NEVER enable `/bots`.
 * - `~/.jeo/bots/<slug>/` is strictly data/config/memory/sessions — NEVER a bot's `cwd`,
 *   because `src/agent/sandbox/policy.ts` treats `~/.jeo` as private control state.
 */

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { jeoHomeDir } from "../agent/notify/paths";
import { readGlobalConfig, saveConfigPatch, type Config } from "../agent/state";

export class BotsDisabledError extends Error {
  readonly code = "bots_disabled";
  constructor(message = "Bots are disabled. Enable them globally with `jeo bots enable` or `/bots enable`.") {
    super(message);
    this.name = "BotsDisabledError";
  }
}

export class BotSchedulerDisabledError extends Error {
  readonly code = "scheduler_disabled";
  constructor(message = "Local bot scheduler is disabled. Enable it with `jeo bots scheduler enable` or `/bots scheduler enable`.") {
    super(message);
    this.name = "BotSchedulerDisabledError";
  }
}

export function expandBotsPath(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function isBotsEnabled(cfg?: Pick<Config, "bots"> | null): boolean {
  return cfg?.bots?.enabled === true;
}

export function isBotSchedulerEnabled(cfg?: Pick<Config, "bots"> | null): boolean {
  return cfg?.bots?.enabled === true && cfg?.bots?.schedulerEnabled === true;
}

export async function assertBotsEnabled(cfg?: Config): Promise<Config> {
  const effective = cfg ?? (await readGlobalConfig());
  if (!isBotsEnabled(effective)) {
    throw new BotsDisabledError();
  }
  return effective;
}

export function resolveBotsHome(cfg?: Pick<Config, "bots"> | null, env: Record<string, string | undefined> = process.env): string {
  const envHome = env.JEO_BOTS_HOME?.trim();
  if (envHome) return path.resolve(expandBotsPath(envHome));
  const cfgHome = cfg?.bots?.home?.trim();
  if (cfgHome) return path.resolve(expandBotsPath(cfgHome));
  return path.join(jeoHomeDir(), "bots");
}

/**
 * Check whether any of the given env var names are assigned inside `<cwd>/.env*`
 * so source-mode `bun` auto-loading a cloned repository's `.env` can never hijack
 * bot opt-in gating, config directories, or MCP execution (R1).
 */
export function hasDotEnvOverride(cwd: string, keys: readonly string[]): boolean {
  const keySet = new Set(keys);
  for (const name of [".env", ".env.local", ".env.development", ".env.production"]) {
    const file = path.join(cwd, name);
    if (!fsSync.existsSync(file)) continue;
    try {
      const content = fsSync.readFileSync(file, "utf8");
      for (const rawLine of content.split(/\r?\n/)) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(rawLine);
        if (m && keySet.has(m[1]!)) return true;
      }
    } catch {
      /* ignore unreadable file */
    }
  }
  return false;
}

export async function setBotsEnabled(enabled: boolean): Promise<Config> {
  return saveConfigPatch(raw => ({
    bots: {
      ...(raw.bots ?? {}),
      enabled,
    },
  }));
}

export async function setBotSchedulerEnabled(enabled: boolean): Promise<Config> {
  return saveConfigPatch(raw => ({
    bots: {
      ...(raw.bots ?? {}),
      schedulerEnabled: enabled,
    },
  }));
}

function canonicalizePath(input: string): string {
  const resolved = path.resolve(expandBotsPath(input));
  try {
    return fsSync.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(canonicalizePath(parent), path.basename(resolved));
  }
}

function isSameOrInside(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Reject workspaces inside `~/.jeo`, `JEO_CONFIG_DIR`, or `botsHome` so a bot's
 * data home can never overlap its execution cwd (preventing sandbox policy refusals
 * and accidental exposure of bot credentials/sessions to the LLM).
 */
export async function assertValidBotWorkspace(
  workspacePath: string,
  botsHome: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  if (typeof workspacePath !== "string" || !workspacePath.trim() || /[\0\r\n]/.test(workspacePath)) {
    throw new Error("Bot workspace path must be a non-empty filesystem path.");
  }
  const canonicalWorkspace = canonicalizePath(workspacePath);
  const stat = await fs.stat(canonicalWorkspace).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw new Error(`Bot workspace directory does not exist: ${workspacePath}`);
  }

  const forbiddenRoots = new Set<string>([
    canonicalizePath(path.join(os.homedir(), ".jeo")),
    canonicalizePath(jeoHomeDir()),
    canonicalizePath(botsHome),
  ]);
  const envCfgDir = env.JEO_CONFIG_DIR?.trim();
  if (envCfgDir) forbiddenRoots.add(canonicalizePath(envCfgDir));

  for (const root of forbiddenRoots) {
    if (isSameOrInside(canonicalWorkspace, root) || isSameOrInside(root, canonicalWorkspace)) {
      throw new Error(
        `Bot workspace '${canonicalWorkspace}' overlaps private control state '${root}'. Pick a repo/workspace directory outside ~/.jeo and ${botsHome}.`,
      );
    }
  }
  return canonicalWorkspace;
}
