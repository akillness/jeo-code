/**
 * Discord slash command registration, safe token-redacted probes, and REST fallback
 * helpers for `jeo bot` (honoring `Retry-After` on HTTP 429).
 */

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DISCORD_API } from "../messenger/discord";
import { resolveMessengerToken } from "../messenger/config";
import { isRecord } from "../messenger/types";
import type { BotdClient } from "./daemon-client";
import { expandBotPath, type BotProfile } from "./fleet";

export interface DiscordSlashCommandOption {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  options?: DiscordSlashCommandOption[];
}

export interface DiscordSlashCommandDefinition {
  name: string;
  description: string;
  options: DiscordSlashCommandOption[];
}

/** Default `/jeo` Discord application slash commands registered by `jeo bot discord commands`. */
export const DEFAULT_DISCORD_BOT_COMMANDS: readonly DiscordSlashCommandDefinition[] = [
  {
    name: "jeo",
    description: "Interact with the jeo coding agent",
    options: [
      {
        type: 1, // SUB_COMMAND
        name: "status",
        description: "Show bot daemon and active worker status",
      },
      {
        type: 1,
        name: "run",
        description: "Send a prompt to the jeo agent",
        options: [
          {
            type: 3, // STRING
            name: "prompt",
            description: "Task or question for jeo",
            required: true,
          },
        ],
      },
      {
        type: 1,
        name: "stop",
        description: "Stop the currently running task in this channel",
      },
      {
        type: 1,
        name: "model",
        description: "Switch the model for subsequent runs",
        options: [
          {
            type: 3,
            name: "model",
            description: "Model identifier (e.g. claude-sonnet-4-5, agy/...)",
            required: true,
          },
        ],
      },
      {
        type: 1,
        name: "reset",
        description: "Reset the conversation context for this channel",
      },
    ],
  },
];

export interface TokenPresenceReport {
  present: boolean;
  source: "env" | "file" | "none";
  envName?: string;
  filePath?: string;
  fileModeOctal?: string;
  length: number;
}

function candidateTokenEnvNames(profile?: Pick<BotProfile, "tokenEnv">): string[] {
  const names: string[] = [];
  if (profile?.tokenEnv) names.push(profile.tokenEnv);
  for (const fallback of ["JEO_DISCORD_BOT_TOKEN", "JEOPI_DISCORD_BOT_TOKEN", "DISCORD_BOT_TOKEN"]) {
    if (!names.includes(fallback)) names.push(fallback);
  }
  return names;
}

function candidateTokenFiles(profile?: Pick<BotProfile, "tokenFile">): string[] {
  const files: string[] = [];
  if (profile?.tokenFile) files.push(path.resolve(expandBotPath(profile.tokenFile)));
  const defaultFile = path.join(os.homedir(), ".jeo", "discord", "discord-token");
  if (!files.includes(defaultFile)) files.push(defaultFile);
  return files;
}

/**
 * Inspect token presence without ever returning the raw token string.
 */
export function probeDiscordTokenPresence(
  profile?: Pick<BotProfile, "tokenEnv" | "tokenFile">,
  env: Record<string, string | undefined> = process.env,
): TokenPresenceReport {
  for (const name of candidateTokenEnvNames(profile)) {
    const val = resolveMessengerToken(name, env)?.trim();
    if (val) {
      return { present: true, source: "env", envName: name, length: val.length };
    }
  }
  for (const filePath of candidateTokenFiles(profile)) {
    try {
      const stat = fsSync.statSync(filePath);
      if (!stat.isFile()) continue;
      const content = fsSync.readFileSync(filePath, "utf8").trim();
      if (content.length > 0) {
        return {
          present: true,
          source: "file",
          filePath,
          fileModeOctal: (stat.mode & 0o777).toString(8).padStart(4, "0"),
          length: content.length,
        };
      }
    } catch {
      continue;
    }
  }
  return { present: false, source: "none", length: 0 };
}

async function resolveTokenSecretInternal(
  profile?: Pick<BotProfile, "tokenEnv" | "tokenFile">,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  for (const name of candidateTokenEnvNames(profile)) {
    const val = resolveMessengerToken(name, env)?.trim();
    if (val) return val;
  }
  for (const filePath of candidateTokenFiles(profile)) {
    try {
      const content = (await fs.readFile(filePath, "utf8")).trim();
      if (content) return content;
    } catch {
      continue;
    }
  }
  return null;
}

function redactSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join("[REDACTED_TOKEN]") : text;
}

async function discordRestJson(
  url: string,
  token: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
    const resp = await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: reqSignal,
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    if (resp.status === 429 && attempt < 3) {
      let seconds = Number(resp.headers.get("retry-after"));
      if (!Number.isFinite(seconds) || seconds <= 0) {
        try {
          const body = (await resp.json()) as { retry_after?: unknown };
          if (typeof body?.retry_after === "number" && body.retry_after > 0) seconds = body.retry_after;
        } catch {
          seconds = 1;
        }
      } else {
        await resp.body?.cancel();
      }
      const waitMs = Math.min(Math.max(seconds * 1000, 250), 30_000);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      continue;
    }
    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => "");
      throw new Error(redactSecret(`Discord API HTTP ${resp.status}: ${bodyText.slice(0, 200)}`, token));
    }
    if (resp.status === 204) return undefined;
    return await resp.json();
  }
  throw new Error("Discord API rate limit retries exhausted");
}

export interface DiscordHealthReport {
  ok: boolean;
  botId?: string;
  botTag?: string;
  sessionStartLimitRemaining?: number;
  sessionStartLimitTotal?: number;
  resetAfterMs?: number;
  error?: string;
}

export async function probeDiscordHealth(opts: {
  profile?: Pick<BotProfile, "tokenEnv" | "tokenFile" | "apiBaseUrl">;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
} = {}): Promise<DiscordHealthReport> {
  const token = await resolveTokenSecretInternal(opts.profile, opts.env);
  if (!token) {
    return { ok: false, error: "Discord bot token not configured" };
  }
  const base = opts.profile?.apiBaseUrl?.replace(/\/+$/, "") || DISCORD_API;
  try {
    const me = await discordRestJson(`${base}/users/@me`, token, {}, opts.fetch, opts.signal);
    const gw = await discordRestJson(`${base}/gateway/bot`, token, {}, opts.fetch, opts.signal);
    const botId = isRecord(me) && typeof me.id === "string" ? me.id : undefined;
    const username = isRecord(me) && typeof me.username === "string" ? me.username : undefined;
    const discriminator =
      isRecord(me) && typeof me.discriminator === "string" && me.discriminator !== "0"
        ? `#${me.discriminator}`
        : "";
    const limit = isRecord(gw) && isRecord(gw.session_start_limit) ? gw.session_start_limit : undefined;
    return {
      ok: true,
      botId,
      botTag: username ? `${username}${discriminator}` : undefined,
      sessionStartLimitRemaining: typeof limit?.remaining === "number" ? limit.remaining : undefined,
      sessionStartLimitTotal: typeof limit?.total === "number" ? limit.total : undefined,
      resetAfterMs: typeof limit?.reset_after === "number" ? limit.reset_after : undefined,
    };
  } catch (err) {
    return { ok: false, error: redactSecret(err instanceof Error ? err.message : String(err), token) };
  }
}

export async function registerDiscordCommands(opts: {
  client?: BotdClient;
  botId?: string;
  applicationId?: string;
  profile?: Pick<BotProfile, "id" | "tokenEnv" | "tokenFile" | "apiBaseUrl">;
  guildId?: string;
  commands?: readonly DiscordSlashCommandDefinition[];
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ via: "rust-botd" | "rest-fallback"; count: number; applicationId?: string }> {
  const commands = opts.commands ?? DEFAULT_DISCORD_BOT_COMMANDS;
  const botId = opts.botId ?? opts.profile?.id ?? "discord-default";
  const token = await resolveTokenSecretInternal(opts.profile, opts.env);
  const base = opts.profile?.apiBaseUrl?.replace(/\/+$/, "") || DISCORD_API;
  let appId = opts.applicationId;

  if (opts.client?.connected) {
    if (!appId && token) {
      const app = await discordRestJson(`${base}/oauth2/applications/@me`, token, {}, opts.fetch, opts.signal);
      appId = isRecord(app) && typeof app.id === "string" ? app.id : undefined;
    }
    if (!appId) {
      throw new Error("Discord applicationId is required for discord.register_commands");
    }
    await opts.client.call("discord.register_commands", {
      botId,
      applicationId: appId,
      ...(opts.guildId ? { guildId: opts.guildId } : {}),
      commands,
    });
    return { via: "rust-botd", count: commands.length, applicationId: appId };
  }

  if (!token) throw new Error("Discord bot token not found; configure tokenEnv or tokenFile first");
  if (!appId) {
    const app = await discordRestJson(`${base}/oauth2/applications/@me`, token, {}, opts.fetch, opts.signal);
    appId = isRecord(app) && typeof app.id === "string" ? app.id : undefined;
  }
  if (!appId) throw new Error("Discord returned no application id for /oauth2/applications/@me");
  const url = opts.guildId
    ? `${base}/applications/${encodeURIComponent(appId)}/guilds/${encodeURIComponent(opts.guildId)}/commands`
    : `${base}/applications/${encodeURIComponent(appId)}/commands`;
  await discordRestJson(url, token, { method: "PUT", body: JSON.stringify(commands) }, opts.fetch, opts.signal);
  return { via: "rest-fallback", count: commands.length, applicationId: appId };
}

export async function sendDiscordRelayMessage(opts: {
  client?: BotdClient;
  botId: string;
  channelId: string;
  content: string;
  profile?: Pick<BotProfile, "tokenEnv" | "tokenFile" | "apiBaseUrl">;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ via: "rust-botd" | "rest-fallback" }> {
  if (opts.client?.connected) {
    await opts.client.call("discord.send", {
      botId: opts.botId,
      channelId: opts.channelId,
      content: opts.content,
      allowedMentionsNone: true,
    });
    return { via: "rust-botd" };
  }
  const token = await resolveTokenSecretInternal(opts.profile, opts.env);
  if (!token) throw new Error("Discord bot token not found; configure tokenEnv or tokenFile first");
  const base = opts.profile?.apiBaseUrl?.replace(/\/+$/, "") || DISCORD_API;
  const safeContent = redactSecret(opts.content, token).slice(0, 2000);
  await discordRestJson(
    `${base}/channels/${encodeURIComponent(opts.channelId)}/messages`,
    token,
    {
      method: "POST",
      body: JSON.stringify({ content: safeContent, allowed_mentions: { parse: [], replied_user: false } }),
    },
    opts.fetch,
    opts.signal,
  );
  return { via: "rest-fallback" };
}
