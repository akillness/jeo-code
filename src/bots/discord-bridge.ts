/**
 * Stage 2: Opt-in Discord persona binding between `/bots` personas (`~/.jeo/bots/<slug>/`)
 * and `/bot` transport profiles (`~/.jeo/bot/fleet.json`).
 *
 * Invariants:
 * - `~/.jeo/bot/fleet.json` is strictly READ-ONLY from `/bots` (never mutated with persona fields).
 * - Remote turns require `config.sandbox` OR explicit `remoteAllowFullControl: true`.
 * - Corrupt persona configs or disabled-after-linking bots FAIL CLOSED (never fall back to legacy unrestricted mode).
 * - Durable `channel_bindings` and `bot_asks` live in `<botsHome>/state.db`.
 */

import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { loadFleetConfig, listEffectiveProfiles, resolveBotStateDir } from "../bot/fleet";
import { readGlobalConfig, type Config } from "../agent/state";
import { assertValidBotWorkspace, isBotSchedulerEnabled, isBotsEnabled } from "./gate";
import {
  botSessionDir,
  frameBotMemoryPrompt,
  listBots,
  listBotsStrict,
  readBot,
  readBotMemory,
  readBotSoul,
  updateBot,
} from "./store";
import { buildBotChildEnv, collectMcpEnvRefTransfers, resolveBotToolsCsv } from "./runner";
import {
  botsDbPath,
  withBotsDb,
  type BotAskRow,
  type ChannelBindingRow,
} from "./state-db";
import { BOT_SLUG_RE, type BotRecord } from "./types";
import { ensureBotWorktree } from "./worktree";
import type { BotsActionResult } from "../commands/bots";

function clearFleetBindings(botsHome: string, fleetBotId: string): void {
  if (!fsSync.existsSync(botsDbPath(botsHome))) return;
  withBotsDb(botsHome, db => {
    db.query("DELETE FROM channel_bindings WHERE fleet_bot_id = ?").run(fleetBotId);
  });
}

export async function connectBotToFleet(
  botsHome: string,
  slug: string,
  fleetBotId: string,
  opts: { allowFullControl?: boolean; stateDir?: string; env?: Record<string, string | undefined> } = {},
): Promise<BotRecord> {
  const effective = await listEffectiveProfiles(resolveBotStateDir(opts.stateDir), { env: opts.env });
  const existsInFleet = effective.profiles.some(p => p.id === fleetBotId);
  if (!existsInFleet) {
    const fleet = await loadFleetConfig(opts.stateDir);
    if (!fleet.bots.some(b => b.id === fleetBotId)) {
      throw new Error(
        `Fleet bot '${fleetBotId}' was not found in ~/.jeo/bot/fleet.json or discovered Discord configs. Register it with \`jeo bot add ${fleetBotId} ...\` first.`,
      );
    }
  }

  const allBots = await listBotsStrict(botsHome);
  const conflict = allBots.find(b => b.slug !== slug && b.fleetBotId === fleetBotId);
  if (conflict) {
    throw new Error(
      `Fleet bot '${fleetBotId}' is already linked to persona '${conflict.slug}'. Disconnect it first with \`jeo bots disconnect ${conflict.slug}\`.`,
    );
  }

  const existing = await readBot(botsHome, slug);
  if (existing.fleetBotId && existing.fleetBotId !== fleetBotId) {
    clearFleetBindings(botsHome, existing.fleetBotId);
  }
  clearFleetBindings(botsHome, fleetBotId);

  const updated = await updateBot(botsHome, slug, () => ({
    fleetBotId,
    remoteAllowFullControl: opts.allowFullControl ? true : undefined,
  }));
  // Record a sentinel binding immediately so missing bot.json still fails closed before first turn (N7).
  upsertChannelBinding(botsHome, {
    fleetBotId,
    channelId: "__connected__",
    slug: updated.slug,
    sessionId: null,
  });
  return updated;
}

export async function disconnectBotFromFleet(botsHome: string, slug: string): Promise<BotRecord> {
  const existing = await readBot(botsHome, slug);
  if (existing.fleetBotId) {
    clearFleetBindings(botsHome, existing.fleetBotId);
  }
  return updateBot(botsHome, slug, () => ({
    fleetBotId: undefined,
    remoteAllowFullControl: undefined,
  }));
}

export async function resolveLinkedPersona(botsHome: string, fleetBotId: string): Promise<BotRecord | null> {
  const allBots = await listBots(botsHome);
  return allBots.find(b => b.fleetBotId === fleetBotId) ?? null;
}

/** Strict variant for `jeo bot serve`: throws `BotConfigCorruptError` if any persona file is damaged (H6). */
export async function resolveLinkedPersonaStrict(botsHome: string, fleetBotId: string): Promise<BotRecord | null> {
  const allBots = await listBotsStrict(botsHome);
  return allBots.find(b => b.fleetBotId === fleetBotId) ?? null;
}

/**
 * Strictly read-only check used when `bots.enabled !== true` so disabling `/bots`
 * blocks previously linked Discord bots instead of dropping them into unrestricted legacy mode (H6).
 * Never creates any directory or SQLite DB!
 */
export function hasStoredDiscordBinding(botsHome: string, fleetBotId: string): boolean {
  const dbFile = botsDbPath(botsHome);
  if (fsSync.existsSync(dbFile)) {
    try {
      const db = new Database(dbFile, { readonly: true });
      try {
        const row = db
          .query<{ c: number }, [string]>("SELECT COUNT(*) as c FROM channel_bindings WHERE fleet_bot_id = ?")
          .get(fleetBotId);
        if ((row?.c ?? 0) > 0) return true;
      } finally {
        db.close();
      }
    } catch {
      // Unreadable state.db while checking bindings -> fail closed.
      return true;
    }
  }
  if (fsSync.existsSync(botsHome)) {
    try {
      for (const entry of fsSync.readdirSync(botsHome, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || !BOT_SLUG_RE.test(entry.name)) continue;
        const cfgFile = path.join(botsHome, entry.name, "bot.json");
        if (!fsSync.existsSync(cfgFile)) continue;
        const parsed = JSON.parse(fsSync.readFileSync(cfgFile, "utf8")) as { fleetBotId?: unknown };
        if (parsed?.fleetBotId === fleetBotId) return true;
      }
    } catch {
      // Corrupt persona JSON -> fail closed.
      return true;
    }
  }
  return false;
}

export function getChannelBinding(
  botsHome: string,
  fleetBotId: string,
  channelId: string,
  slug?: string,
): ChannelBindingRow | null {
  return withBotsDb(botsHome, db => {
    if (slug) {
      return (
        db
          .query<ChannelBindingRow, [string, string, string]>(
            "SELECT * FROM channel_bindings WHERE fleet_bot_id = ? AND channel_id = ? AND slug = ?",
          )
          .get(fleetBotId, channelId, slug) ?? null
      );
    }
    return (
      db
        .query<ChannelBindingRow, [string, string]>(
          "SELECT * FROM channel_bindings WHERE fleet_bot_id = ? AND channel_id = ?",
        )
        .get(fleetBotId, channelId) ?? null
    );
  });
}

export function upsertChannelBinding(
  botsHome: string,
  input: {
    fleetBotId: string;
    channelId: string;
    slug: string;
    sessionId?: string | null;
    model?: string | null;
    /** Only persist `model` override on explicit `/jeo model` switch so `bots edit --model` stays effective (M3). */
    explicitModelSwitch?: boolean;
  },
): ChannelBindingRow {
  const now = new Date().toISOString();
  const nextModel = input.explicitModelSwitch ? (input.model ?? null) : null;
  return withBotsDb(botsHome, db => {
    db.query(
      `INSERT INTO channel_bindings (fleet_bot_id, channel_id, slug, session_id, model, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(fleet_bot_id, channel_id) DO UPDATE SET
         slug = excluded.slug,
         session_id = CASE
           WHEN channel_bindings.slug != excluded.slug THEN excluded.session_id
           WHEN excluded.session_id IS NOT NULL THEN excluded.session_id
           ELSE channel_bindings.session_id
         END,
         model = CASE
           WHEN channel_bindings.slug != excluded.slug THEN excluded.model
           WHEN excluded.model IS NOT NULL THEN excluded.model
           ELSE channel_bindings.model
         END,
         updated_at = excluded.updated_at`,
    ).run(input.fleetBotId, input.channelId, input.slug, input.sessionId ?? null, nextModel, now);
    return db
      .query<ChannelBindingRow, [string, string]>(
        "SELECT * FROM channel_bindings WHERE fleet_bot_id = ? AND channel_id = ?",
      )
      .get(input.fleetBotId, input.channelId)!;
  });
}

export function clearChannelBindingSession(botsHome: string, fleetBotId: string, channelId: string): boolean {
  const now = new Date().toISOString();
  return withBotsDb(botsHome, db => {
    const res = db
      .query("UPDATE channel_bindings SET session_id = NULL, updated_at = ? WHERE fleet_bot_id = ? AND channel_id = ? AND session_id IS NOT NULL")
      .run(now, fleetBotId, channelId);
    return res.changes > 0;
  });
}

export function recordBotAsk(
  botsHome: string,
  input: {
    slug: string;
    fleetBotId?: string;
    channelId?: string;
    senderId?: string;
    prompt: string;
    status?: string;
  },
): BotAskRow {
  const id = `ask-${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  return withBotsDb(botsHome, db => {
    db.query(
      `INSERT INTO bot_asks (id, slug, fleet_bot_id, channel_id, sender_id, prompt, reply, status, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
    ).run(id, input.slug, input.fleetBotId ?? null, input.channelId ?? null, input.senderId ?? null, input.prompt, input.status ?? "pending", now, now);
    return db.query<BotAskRow, [string]>("SELECT * FROM bot_asks WHERE id = ?").get(id)!;
  });
}

export function updateBotAsk(
  botsHome: string,
  id: string,
  patch: { status: string; reply?: string | null; error?: string | null },
): void {
  const now = new Date().toISOString();
  withBotsDb(botsHome, db => {
    db.query(
      "UPDATE bot_asks SET status = ?, reply = COALESCE(?, reply), error = COALESCE(?, error), updated_at = ? WHERE id = ?",
    ).run(patch.status, patch.reply ?? null, patch.error ?? null, now, id);
  });
}

export function listBotAsks(botsHome: string, slug?: string, limit = 20): BotAskRow[] {
  return withBotsDb(botsHome, db => {
    if (slug) {
      return db
        .query<BotAskRow, [string, number]>(
          "SELECT * FROM bot_asks WHERE slug = ? ORDER BY created_at DESC LIMIT ?",
        )
        .all(slug, limit);
    }
    return db
      .query<BotAskRow, [number]>("SELECT * FROM bot_asks ORDER BY created_at DESC LIMIT ?")
      .all(limit);
  });
}

export interface PreparedRemotePersonaTurn {
  matched: true;
  allowed: boolean;
  refusalReason?: "bot_paused" | "sandbox_required";
  refusalMessage?: string;
  persona: BotRecord;
  cwd?: string;
  sessionDir?: string;
  sessionId?: string;
  model?: string;
  toolsCsv?: string;
  appendix?: string;
  childEnv?: Record<string, string>;
}

/**
 * Resolve & validate a linked `/bots` persona for an incoming `jeo bot serve` turn.
 * Returns `null` when no persona is linked to `fleetBotId`.
 * Throws `BotConfigCorruptError` if any persona `bot.json` is damaged (fail closed).
 */
export async function prepareRemotePersonaTurn(opts: {
  botsHome: string;
  fleetBotId: string;
  channelId: string;
  senderId: string;
  cfg: Config;
  serveAllowFullControl?: boolean;
  env?: Record<string, string | undefined>;
}): Promise<PreparedRemotePersonaTurn | null> {
  const persona = await resolveLinkedPersonaStrict(opts.botsHome, opts.fleetBotId);
  if (!persona) return null;

  if (persona.paused) {
    return {
      matched: true,
      allowed: false,
      refusalReason: "bot_paused",
      refusalMessage: `Bot persona '${persona.slug}' is currently paused.`,
      persona,
    };
  }

  const sandboxReady = Boolean(opts.cfg.sandbox);
  const fullControlAck = Boolean(persona.remoteAllowFullControl || opts.serveAllowFullControl);
  if (!sandboxReady && !fullControlAck) {
    return {
      matched: true,
      allowed: false,
      refusalReason: "sandbox_required",
      refusalMessage:
        `Refusing unsandboxed remote turn for persona '${persona.slug}'. ` +
        `Configure \`sandbox\` in ~/.jeo/config.json, or re-link with \`jeo bots connect ${persona.slug} --fleet ${opts.fleetBotId} --allow-full-control\`.`,
      persona,
    };
  }

  const env = opts.env ?? process.env;
  const validWs = await assertValidBotWorkspace(persona.workspacePath, opts.botsHome, env);
  const turnCwd =
    persona.accessMode === "worktree-write"
      ? (await ensureBotWorktree(validWs, persona.slug, `discord-${opts.channelId}`, opts.botsHome)).worktreePath
      : validWs;

  const sDir = botSessionDir(opts.botsHome, persona.slug);
  await fs.mkdir(sDir, { recursive: true, mode: 0o700 });

  const binding = getChannelBinding(opts.botsHome, opts.fleetBotId, opts.channelId, persona.slug);
  const soul = await readBotSoul(opts.botsHome, persona.slug);
  const mem = await readBotMemory(opts.botsHome, persona.slug);
  const appendix = frameBotMemoryPrompt(persona, soul, mem.lines);
  const toolsCsv = resolveBotToolsCsv(persona);
  const mcpTransfer = await collectMcpEnvRefTransfers(opts.botsHome, persona, env);
  const childEnv = buildBotChildEnv(env, {
    JEO_SESSION_DIR: sDir,
    JEO_BOTS_HOME: opts.botsHome,
    JEO_BOT_TURN_SLUG: persona.slug,
    ...(mcpTransfer.hasTools ? mcpTransfer.transfers : {}),
  });

  return {
    matched: true,
    allowed: true,
    persona,
    cwd: turnCwd,
    sessionDir: sDir,
    sessionId: binding?.session_id ?? undefined,
    model: binding?.model ?? persona.model ?? opts.cfg.bots?.defaultModel,
    toolsCsv,
    appendix,
    childEnv,
  };
}

export interface DiscordStackCollision {
  stack: string;
  severity: "warn" | "info";
  detail: string;
}

/**
 * Check all 4 Discord integration stacks (`dev.jeo.messenger.discord`,
 * `dev.jeo.thread-orchestrator`, `notifications.discord`) without modifying them.
 */
export function detectDiscordStackCollisions(opts: { homeDir?: string; cfg?: Config | null } = {}): DiscordStackCollision[] {
  const home = opts.homeDir ?? os.homedir();
  const launchAgents = path.join(home, "Library", "LaunchAgents");
  const collisions: DiscordStackCollision[] = [];

  const messengerPlist = path.join(launchAgents, "dev.jeo.messenger.discord.plist");
  if (fsSync.existsSync(messengerPlist)) {
    collisions.push({
      stack: "dev.jeo.messenger.discord",
      severity: "warn",
      detail: `plist exists at ${messengerPlist}`,
    });
  }

  const orchPlist = path.join(launchAgents, "dev.jeo.thread-orchestrator.plist");
  const orchHome = path.join(home, ".jeo", "thread-orchestrator");
  if (fsSync.existsSync(orchPlist) || fsSync.existsSync(path.join(orchHome, "config.json"))) {
    collisions.push({
      stack: "orch",
      severity: "warn",
      detail: `thread-orchestrator detected (plist=${fsSync.existsSync(orchPlist)}, config=${fsSync.existsSync(path.join(orchHome, "config.json"))})`,
    });
  }

  if (opts.cfg?.notifications?.discord?.botToken || opts.cfg?.notifications?.discord?.channelId) {
    collisions.push({
      stack: "notifications.discord",
      severity: "info",
      detail: "configured in ~/.jeo/config.json notifications.discord (verify it does not share a bot token with jeo-botd)",
    });
  }

  return collisions;
}

export async function runBotsDoctor(opts: {
  botsHome: string;
  cfg?: Config;
  env?: Record<string, string | undefined>;
}): Promise<BotsActionResult> {
  const cfg = opts.cfg ?? (await readGlobalConfig());
  const env = opts.env ?? process.env;
  const lines: string[] = ["=== jeo bots doctor ==="];
  let warnings = 0;

  lines.push(`[OK] Opt-in gate: bots.enabled=${isBotsEnabled(cfg)}, schedulerEnabled=${isBotSchedulerEnabled(cfg)}`);
  lines.push(cfg.sandbox ? "[OK] Global sandbox configured" : "[INFO] Global sandbox not configured (remote bots require --allow-full-control ack)");

  const bots = await listBots(opts.botsHome);
  lines.push(`[OK] Persona count: ${bots.length} (home=${opts.botsHome})`);
  for (const bot of bots) {
    try {
      await assertValidBotWorkspace(bot.workspacePath, opts.botsHome, env);
      lines.push(`[OK] Bot '${bot.slug}': workspace valid (${bot.workspacePath})`);
    } catch (err) {
      warnings++;
      lines.push(`[WARN] Bot '${bot.slug}': ${err instanceof Error ? err.message : String(err)}`);
    }
    if (bot.fleetBotId && !cfg.sandbox && !bot.remoteAllowFullControl) {
      warnings++;
      lines.push(`[WARN] Bot '${bot.slug}' linked to '${bot.fleetBotId}' without sandbox or --allow-full-control ack (remote turns will be refused)`);
    }
  }

  const collisions = detectDiscordStackCollisions({ cfg });
  const warnCollisions = collisions.filter(c => c.severity === "warn");
  if (warnCollisions.length === 0) {
    lines.push("[OK] No conflicting Discord daemon plists detected");
  }
  for (const c of collisions) {
    if (c.severity === "warn") {
      warnings++;
      lines.push(`[WARN] Discord stack overlap: ${c.stack} — ${c.detail}`);
    } else {
      lines.push(`[INFO] Discord stack note: ${c.stack} — ${c.detail}`);
    }
  }

  lines.push(warnings === 0 ? "Doctor result: healthy (0 warnings)." : `Doctor result: ${warnings} warning(s).`);
  return {
    lines,
    json: { ok: warnings === 0, warnings, botsHome: opts.botsHome, botCount: bots.length, collisions },
  };
}

export async function runDiscordBridgeCommand(
  sub: string,
  args: string[],
  opts: { botsHome: string; prefix: string; env: Record<string, string | undefined>; cfg: Config },
): Promise<BotsActionResult> {
  if (sub === "doctor") {
    return runBotsDoctor({ botsHome: opts.botsHome, cfg: opts.cfg, env: opts.env });
  }

  if (sub === "connect") {
    const slug = args[0];
    let fleetBotId = "";
    const allowFullControl = args.includes("--allow-full-control");
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--fleet") fleetBotId = args[++i] ?? "";
      else if (a.startsWith("--fleet=")) fleetBotId = a.slice("--fleet=".length);
    }
    if (!slug || !fleetBotId) {
      throw new Error(`Usage: ${opts.prefix} connect <slug> --fleet <bot-id> [--allow-full-control]`);
    }
    const updated = await connectBotToFleet(opts.botsHome, slug, fleetBotId, { allowFullControl, env: opts.env });
    return {
      lines: [
        `Linked persona '${updated.slug}' → Discord fleet bot '${fleetBotId}'${allowFullControl ? " (full-control acknowledged)" : " (sandbox required)"}.`,
        "fleet.json was left untouched (read-only binding); stale channel bindings cleared.",
      ],
      json: { ok: true, bot: updated },
    };
  }

  if (sub === "disconnect") {
    const slug = args[0];
    if (!slug) throw new Error(`Usage: ${opts.prefix} disconnect <slug>`);
    const updated = await disconnectBotFromFleet(opts.botsHome, slug);
    return {
      lines: [`Disconnected persona '${updated.slug}' from Discord fleet bot.`],
      json: { ok: true, bot: updated },
    };
  }

  if (sub === "asks") {
    const slug = args[0];
    if (slug) await readBot(opts.botsHome, slug);
    const asks = listBotAsks(opts.botsHome, slug, 20);
    if (asks.length === 0) {
      return { lines: ["No remote asks recorded yet."], json: { asks: [] } };
    }
    return {
      lines: asks.map(a => `${a.id}\t${a.slug}\t${a.status}\t${a.channel_id ?? "-"}\t${a.prompt.slice(0, 60)}`),
      json: { asks },
    };
  }

  throw new Error(`Unknown discord bridge command '${sub}'.`);
}
