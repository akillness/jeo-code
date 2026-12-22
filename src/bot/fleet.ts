/**
 * Fleet configuration (`~/.jeo/bot/fleet.json`) and secret-free Discord auto-discovery.
 *
 * Raw bot tokens are NEVER stored in `fleet.json`; only `tokenEnv` or `tokenFile`
 * references are persisted, and files are written atomically with mode `0o600`.
 */

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { isEnoent, isRecord } from "../messenger/types";

export interface BotPaths {
  stateDir: string;
  socketPath: string;
  tokenFile: string;
  pidFile: string;
  fleetFile: string;
  logFile: string;
}

export function expandBotPath(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function resolveBotStateDir(override?: string): string {
  const raw = override?.trim() || process.env.JEO_BOT_HOME?.trim() || path.join(os.homedir(), ".jeo", "bot");
  return path.resolve(expandBotPath(raw));
}

export function resolveBotPaths(stateDir?: string): BotPaths {
  const dir = resolveBotStateDir(stateDir);
  return {
    stateDir: dir,
    socketPath: path.join(dir, "botd.sock"),
    tokenFile: path.join(dir, "botd.token"),
    pidFile: path.join(dir, "botd.pid"),
    fleetFile: path.join(dir, "fleet.json"),
    logFile: path.join(dir, "botd.log"),
  };
}

export const BotProfileSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "Bot id must be 1-64 alphanumeric/._- characters"),
    platform: z.literal("discord"),
    enabled: z.boolean().default(true),
    tokenEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "tokenEnv must be a valid environment variable name")
      .optional(),
    tokenFile: z.string().min(1).optional(),
    allowedUserIds: z.array(z.string().min(1)).default([]),
    allowedChannelIds: z.array(z.string().min(1)).default([]),
    allowDm: z.boolean().default(false),
    mentionOnly: z.boolean().default(true),
    gatewayUrl: z.string().url().optional(),
    apiBaseUrl: z.string().url().optional(),
    model: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    configPath: z.string().min(1).optional(),
    workerCommand: z.array(z.string().min(1)).optional(),
  })
  .strict();

export type BotProfile = z.infer<typeof BotProfileSchema>;

export const FleetConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    bots: z.array(BotProfileSchema).default([]),
  })
  .strict();

export type FleetConfig = z.infer<typeof FleetConfigSchema>;

function assertNoRawSecrets(value: unknown): void {
  if (!isRecord(value)) return;
  if ("token" in value || "botToken" in value || "secret" in value) {
    throw new Error("Refusing to persist raw secret field in fleet.json; use tokenEnv or tokenFile instead.");
  }
  if (Array.isArray(value.bots)) {
    for (const bot of value.bots) assertNoRawSecrets(bot);
  }
}

async function writeFileAtomicPrivate(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(tmpPath, 0o600).catch(() => undefined);
  await fs.rename(tmpPath, targetPath);
  await fs.chmod(targetPath, 0o600).catch(() => undefined);
}

export async function loadFleetConfig(stateDir?: string): Promise<FleetConfig> {
  const { fleetFile } = resolveBotPaths(stateDir);
  let raw: string;
  try {
    raw = await fs.readFile(fleetFile, "utf8");
  } catch (err) {
    if (isEnoent(err)) return { version: 1, bots: [] };
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  assertNoRawSecrets(parsed);
  return FleetConfigSchema.parse(parsed);
}

export async function saveFleetConfig(config: FleetConfig, stateDir?: string): Promise<string> {
  assertNoRawSecrets(config);
  const validated = FleetConfigSchema.parse(config);
  const { fleetFile } = resolveBotPaths(stateDir);
  await writeFileAtomicPrivate(fleetFile, `${JSON.stringify(validated, null, 2)}\n`);
  return fleetFile;
}

export async function upsertBotProfile(
  profile: BotProfile,
  stateDir?: string,
): Promise<{ config: FleetConfig; created: boolean; fleetFile: string }> {
  assertNoRawSecrets(profile);
  const validated = BotProfileSchema.parse(profile);
  const config = await loadFleetConfig(stateDir);
  const idx = config.bots.findIndex(b => b.id === validated.id);
  const created = idx === -1;
  if (created) config.bots.push(validated);
  else config.bots[idx] = validated;
  const fleetFile = await saveFleetConfig(config, stateDir);
  return { config, created, fleetFile };
}

export async function removeBotProfile(
  id: string,
  stateDir?: string,
): Promise<{ config: FleetConfig; removed: boolean; fleetFile: string }> {
  const config = await loadFleetConfig(stateDir);
  const next = config.bots.filter(b => b.id !== id);
  const removed = next.length !== config.bots.length;
  config.bots = next;
  const fleetFile = removed ? await saveFleetConfig(config, stateDir) : resolveBotPaths(stateDir).fleetFile;
  return { config, removed, fleetFile };
}

export interface DiscoverDiscordOptions {
  discordDir?: string;
  messengerConfigPath?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Read-only auto-discovery of existing `~/.jeo/discord/messenger.json`.
 * Never reads or returns raw token values.
 */
export async function discoverDiscordProfiles(opts: DiscoverDiscordOptions = {}): Promise<BotProfile[]> {
  const discordDir = path.resolve(
    expandBotPath(opts.discordDir ?? path.join(os.homedir(), ".jeo", "discord")),
  );
  const configPath = path.resolve(
    expandBotPath(opts.messengerConfigPath ?? path.join(discordDir, "messenger.json")),
  );
  const env = opts.env ?? process.env;

  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.platforms) || !isRecord(parsed.platforms.discord)) {
    return [];
  }

  const discord = parsed.platforms.discord;
  const tokenEnvRaw = typeof discord.tokenEnv === "string" && discord.tokenEnv.trim() ? discord.tokenEnv.trim() : undefined;
  const candidateTokenFile = path.join(path.dirname(configPath), "discord-token");
  const fallbackTokenFile = path.join(discordDir, "discord-token");
  const tokenFile = fsSync.existsSync(candidateTokenFile)
    ? candidateTokenFile
    : fsSync.existsSync(fallbackTokenFile)
      ? fallbackTokenFile
      : undefined;

  const allowedUserIds = Array.isArray(discord.allowedUserIds)
    ? discord.allowedUserIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
  const allowedChannelIds = Array.isArray(discord.allowedChannelIds)
    ? discord.allowedChannelIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];

  const envName =
    tokenEnvRaw && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnvRaw)
      ? tokenEnvRaw
      : env.JEO_DISCORD_BOT_TOKEN
        ? "JEO_DISCORD_BOT_TOKEN"
        : undefined;

  const profile = BotProfileSchema.parse({
    id: "discord-default",
    platform: "discord",
    enabled: true,
    ...(envName ? { tokenEnv: envName } : {}),
    ...(tokenFile ? { tokenFile } : {}),
    allowedUserIds,
    allowedChannelIds,
    allowDm: allowedUserIds.length > 0,
    mentionOnly: true,
    ...(typeof discord.model === "string" && discord.model.trim() ? { model: discord.model.trim() } : {}),
    ...(typeof parsed.cwd === "string" && parsed.cwd.trim() ? { cwd: parsed.cwd.trim() } : {}),
    configPath,
  });

  return [profile];
}

/**
 * Return configured fleet profiles, supplemented by auto-discovered Discord profiles
 * whose `id` and `configPath` are not already present in `fleet.json`.
 */
export async function listEffectiveProfiles(
  stateDir?: string,
  discoverOpts: DiscoverDiscordOptions = {},
): Promise<{ profiles: BotProfile[]; discoveredIds: string[]; fleetFile: string }> {
  const { fleetFile } = resolveBotPaths(stateDir);
  const fleet = await loadFleetConfig(stateDir);
  const discovered = await discoverDiscordProfiles(discoverOpts);
  const seenIds = new Set(fleet.bots.map(b => b.id));
  const seenConfigs = new Set(fleet.bots.map(b => b.configPath).filter((p): p is string => Boolean(p)));

  const profiles = [...fleet.bots];
  const discoveredIds: string[] = [];
  for (const d of discovered) {
    if (seenIds.has(d.id)) continue;
    if (d.configPath && seenConfigs.has(d.configPath)) continue;
    profiles.push(d);
    discoveredIds.push(d.id);
  }
  return { profiles, discoveredIds, fleetFile };
}

/**
 * Ensure `fleet.json` exists by seeding auto-discovered profiles when missing.
 * Never writes raw secrets; returns whether seeding occurred.
 */
export async function ensureFleetSeeded(
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
  discoverOpts: Omit<DiscoverDiscordOptions, "env"> = {},
): Promise<{ seeded: boolean; fleetFile: string; count: number }> {
  const { fleetFile } = resolveBotPaths(stateDir);
  if (fsSync.existsSync(fleetFile)) {
    const existing = await loadFleetConfig(stateDir);
    return { seeded: false, fleetFile, count: existing.bots.length };
  }
  const effective = await listEffectiveProfiles(stateDir, { ...discoverOpts, env });
  if (effective.profiles.length > 0) {
    await saveFleetConfig({ version: 1, bots: effective.profiles }, stateDir);
    return { seeded: true, fleetFile, count: effective.profiles.length };
  }
  return { seeded: false, fleetFile, count: 0 };
}
