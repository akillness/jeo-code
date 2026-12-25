/**
 * Bot turn execution engine with strict environment allowlist, read-only / worktree
 * isolation, isolated JEO_SESSION_DIR, fenced SOUL/MEMORY injection, cross-process
 * stop signaling via SQLite `bot_active_turns`, and per-turn timeouts.
 */

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { readGlobalConfig } from "../agent/state";
import { assertBotsEnabled, assertValidBotWorkspace, resolveBotsHome } from "./gate";
import { botDir, botSessionDir, frameBotMemoryPrompt, readBot, readBotMemory, readBotSoul } from "./store";
import {
  botsDbPath,
  getBotChat,
  getOrCreateHomeChat,
  isDbTurnStopRequested,
  registerDbActiveTurn,
  requestDbTurnStop,
  unregisterDbActiveTurn,
  upsertBotChat,
  withBotsDb,
} from "./state-db";
import { READONLY_BOT_TOOLS, type BotRecord } from "./types";
import { ensureBotWorktree } from "./worktree";

export const DEFAULT_BOT_TURN_TIMEOUT_MS = 5 * 60_000;
const READONLY_SET = new Set<string>(READONLY_BOT_TOOLS);

const ALLOWED_STATIC_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TERM",
  "TERMINFO",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TZ",
  "NO_COLOR",
  "FORCE_COLOR",
  "COLORTERM",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "JEO_CONFIG_DIR",
  "JEO_BOTS_HOME",
  "JEO_SESSION_DIR",
  "JEO_WIKI_ROOT",
  "JEO_BOT_TURN_SLUG",
  "JEO_NO_MEMORY",
  "JEO_STATIC_MEMORY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "PERPLEXITY_API_KEY",
  "KIMI_API_KEY",
  "MOONSHOT_API_KEY",
  "OLLAMA_HOST",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "JEO_GEMINI_CREDS_PATH",
]);

const ALLOWED_ENV_PREFIXES = ["LC_", "XDG_", "JEO_PROVIDER_"];

/**
 * Build a minimal allowlist environment for child bot turn processes so host secrets
 * (Discord/Telegram/Slack tokens, GitHub/Linear/cloud keys, other bots' MCP secrets)
 * are never inherited by the LLM's `bash` tool.
 */
export function buildBotChildEnv(
  baseEnv: Record<string, string | undefined>,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (ALLOWED_STATIC_ENV_KEYS.has(k) || ALLOWED_ENV_PREFIXES.some(p => k.startsWith(p))) {
      out[k] = v;
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

export function isQuietReply(text: string): boolean {
  return text.trim() === "NO_REPLY";
}

export function parseLiteralResultStdout(stdout: string): { matched: boolean; text: string; isErrorState?: boolean } {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    for (const prefix of ["JEO_MESSENGER_RESULT ", "JEO_MESSENGER_UNVERIFIED ", "JEO_MESSENGER_LIMIT "] as const) {
      if (line.startsWith(prefix)) {
        try {
          const parsed = JSON.parse(line.slice(prefix.length));
          if (typeof parsed === "string") {
            return { matched: true, text: parsed, isErrorState: prefix !== "JEO_MESSENGER_RESULT " };
          }
        } catch {
          /* continue scanning */
        }
      }
    }
  }
  return { matched: false, text: stdout.trim() };
}

/**
 * Resolve effective `--tools` CSV for a bot:
 * - For `readonly` bots, ANY configured `toolsAllow` is strictly intersected with `READONLY_BOT_TOOLS`.
 * - Returns `""` when explicit `toolsAllow` evaluates to zero tools (caller MUST pass `--no-tools`).
 * - Returns `undefined` ONLY for non-readonly bots with no `toolsAllow` configured.
 */
export function resolveBotToolsCsv(bot: Pick<BotRecord, "accessMode" | "toolsAllow">): string | undefined {
  if (bot.toolsAllow !== undefined) {
    const cleaned = bot.toolsAllow.map(t => t.trim()).filter(Boolean);
    const enforced = bot.accessMode === "readonly" ? cleaned.filter(t => READONLY_SET.has(t)) : cleaned;
    return Array.from(new Set(enforced)).join(",");
  }
  if (bot.accessMode === "readonly") {
    return READONLY_BOT_TOOLS.join(",");
  }
  return undefined;
}

const activeTurns = new Map<string, Set<AbortController>>();

export function registerActiveBotTurn(slug: string, controller: AbortController): () => void {
  let set = activeTurns.get(slug);
  if (!set) {
    set = new Set();
    activeTurns.set(slug, set);
  }
  set.add(controller);
  return () => {
    set?.delete(controller);
    if (set && set.size === 0) activeTurns.delete(slug);
  };
}

export function stopActiveBotTurns(slug?: string, botsHome?: string): number {
  let inProcCount = 0;
  if (slug) {
    const set = activeTurns.get(slug);
    if (set) {
      for (const ac of set) {
        ac.abort(new Error(`Bot '${slug}' turn stopped by user.`));
        inProcCount++;
      }
      activeTurns.delete(slug);
    }
  } else {
    for (const [, set] of activeTurns) {
      for (const ac of set) {
        ac.abort(new Error("Bot turn stopped by user."));
        inProcCount++;
      }
    }
    activeTurns.clear();
  }
  let dbCount = 0;
  if (botsHome && fsSync.existsSync(botsDbPath(botsHome))) {
    try {
      dbCount = withBotsDb(botsHome, db => requestDbTurnStop(db, { slug }));
    } catch {
      /* best effort */
    }
  }
  // Do not double-count in-process turns that also hold a DB row (R10).
  return Math.max(inProcCount, dbCount);
}

export function listActiveBotSlugs(): string[] {
  return [...activeTurns.keys()].sort();
}

export interface RunBotAskOptions {
  slug: string;
  prompt: string;
  chatId?: string;
  newChat?: boolean;
  roomMode?: boolean;
  roomId?: string;
  extraContext?: string;
  botsHome?: string;
  model?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** Internal test seam: override command execution instead of spawning `jeo launch`. */
  executor?: (spec: {
    bot: BotRecord;
    cwd: string;
    sessionDir: string;
    sessionId: string;
    chatId: string;
    env: Record<string, string>;
    args: string[];
    signal: AbortSignal;
  }) => Promise<{ text: string; exitCode: number }>;
}

export interface RunBotAskResult {
  slug: string;
  chatId: string;
  sessionId: string;
  cwd: string;
  reply: string;
  quiet: boolean;
}

function resolveSelfEntry(): string | undefined {
  const candidate = process.argv[1];
  if (candidate && /\.[cm]?[jt]s$/.test(candidate)) {
    try {
      return fsSync.realpathSync(candidate);
    } catch {
      return candidate;
    }
  }
  return undefined;
}

export async function collectMcpEnvRefTransfers(
  botsHome: string,
  bot: BotRecord,
  parentEnv: Record<string, string | undefined>,
): Promise<{ hasTools: boolean; transfers: Record<string, string> }> {
  if (bot.accessMode === "readonly" && bot.allowMcpInReadonly !== true) {
    return { hasTools: false, transfers: {} };
  }
  const toolsJsonPath = path.join(botDir(botsHome, bot.slug), "tools.json");
  const exists = await fs.stat(toolsJsonPath).then(s => s.isFile()).catch(() => false);
  if (!exists) return { hasTools: false, transfers: {} };

  const transfers: Record<string, string> = {};
  try {
    const { loadBotToolsFile } = await import("./mcp-schema");
    const cfg = await loadBotToolsFile(botsHome, bot.slug);
    for (const [serverName, entry] of Object.entries(cfg.servers)) {
      if (!entry.enabled || entry.transport !== "stdio" || !entry.envRefs) continue;
      for (const [destKey, srcVar] of Object.entries(entry.envRefs)) {
        const val = parentEnv[srcVar];
        if (val !== undefined) {
          transfers[`JEO_BOT_MCP_ENV_${serverName}__${destKey}`] = val;
        }
      }
    }
  } catch {
    /* launch.ts validates strictly and reports errors */
  }
  return { hasTools: true, transfers };
}

export async function runBotAsk(opts: RunBotAskOptions): Promise<RunBotAskResult> {
  const cfg = await readGlobalConfig();
  await assertBotsEnabled(cfg);
  const env = opts.env ?? process.env;
  const botsHome = opts.botsHome ?? resolveBotsHome(cfg, env);
  const bot = await readBot(botsHome, opts.slug);
  if (bot.paused) {
    throw new Error(`Bot '${bot.slug}' is paused. Resume it with \`jeo bots resume ${bot.slug}\`.`);
  }

  // Register AbortController and DB turn row BEFORE any async work so early Stop signals are never lost (H4/H5).
  const turnId = `turn-${crypto.randomUUID().slice(0, 12)}`;
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_BOT_TURN_TIMEOUT_MS;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error(`Bot '${bot.slug}' turn timed out after ${timeoutMs}ms.`)), timeoutMs)
      : undefined;
  timer?.unref?.();

  const onExternalAbort = () => controller.abort(opts.signal?.reason ?? new Error("Turn aborted."));
  if (opts.signal?.aborted) {
    if (timer) clearTimeout(timer);
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("Bot turn aborted before start.");
  }
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const unregisterInProc = registerActiveBotTurn(bot.slug, controller);
  withBotsDb(botsHome, db => registerDbActiveTurn(db, { id: turnId, slug: bot.slug, roomId: opts.roomId ?? null }));

  const checkAborted = () => {
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof Error ? controller.signal.reason : new Error(`Bot '${bot.slug}' turn aborted.`);
    }
    const dbStop = withBotsDb(botsHome, db => isDbTurnStopRequested(db, turnId));
    if (dbStop) {
      controller.abort(new Error(`Bot '${bot.slug}' turn stopped by request.`));
      throw controller.signal.reason as Error;
    }
  };

  try {
    checkAborted();
    const validWorkspace = await assertValidBotWorkspace(bot.workspacePath, botsHome, env);
    checkAborted();

    const chatId = opts.newChat
      ? `chat-${crypto.randomUUID().slice(0, 8)}`
      : opts.chatId?.trim() || `home-${bot.slug}`;

    const turnCwd =
      bot.accessMode === "worktree-write"
        ? (await ensureBotWorktree(validWorkspace, bot.slug, chatId, botsHome)).worktreePath
        : validWorkspace;
    checkAborted();

    const sDir = botSessionDir(botsHome, bot.slug);
    await fs.mkdir(sDir, { recursive: true, mode: 0o700 });

    const chatRow = withBotsDb(botsHome, db => {
      if (opts.chatId && !opts.newChat) {
        const existing = getBotChat(db, opts.chatId);
        if (existing && existing.slug === bot.slug) return existing;
      }
      if (!opts.newChat && (!opts.chatId || opts.chatId === `home-${bot.slug}`)) {
        return getOrCreateHomeChat(db, bot.slug, turnCwd);
      }
      return upsertBotChat(db, {
        id: chatId,
        slug: bot.slug,
        title: opts.prompt.trim().slice(0, 60) || "Side Chat",
        isHome: false,
        cwd: turnCwd,
      });
    });

    const effectiveModel = opts.model ?? bot.model ?? cfg.bots?.defaultModel;
    let sessionId = chatRow.session_id;
    if (!sessionId) {
      const { createSession } = await import("../agent/session");
      // Pass explicit directory argument instead of mutating process.env.JEO_SESSION_DIR across awaits (M2).
      const created = await createSession(turnCwd, undefined, effectiveModel, sDir);
      sessionId = created.id;
      withBotsDb(botsHome, db => {
        upsertBotChat(db, {
          id: chatRow.id,
          slug: bot.slug,
          title: chatRow.title,
          sessionId,
          isHome: chatRow.is_home === 1,
          cwd: turnCwd,
        });
      });
    }
    checkAborted();

    const soul = await readBotSoul(botsHome, bot.slug);
    const mem = await readBotMemory(botsHome, bot.slug);
    const personaAppendix = frameBotMemoryPrompt(bot, soul, mem.lines, { roomMode: opts.roomMode });
    const toolsCsv = resolveBotToolsCsv(bot);
    const mcpTransfer = await collectMcpEnvRefTransfers(botsHome, bot, env);

    const toolArgs =
      toolsCsv === undefined
        ? []
        : toolsCsv === ""
          ? ["--no-tools"]
          : ["--tools", toolsCsv];

    const skillArgs =
      bot.skillsAllow === undefined
        ? []
        : bot.skillsAllow.length === 0
          ? ["--no-skills"]
          : ["--skills", bot.skillsAllow.join(",")];

    const launchArgs = [
      "launch",
      "--print",
      "--no-tui",
      "--literal-prompt",
      "--resume",
      sessionId,
      "--append-system-prompt",
      personaAppendix,
      ...(effectiveModel ? ["--model", effectiveModel] : []),
      ...(bot.thinkingLevel ? ["--thinking", bot.thinkingLevel] : []),
      ...toolArgs,
      ...skillArgs,
      "--",
      opts.extraContext ? `${opts.extraContext}\n\n${opts.prompt}` : opts.prompt,
    ];

    const childEnv = buildBotChildEnv(env, {
      JEO_SESSION_DIR: sDir,
      JEO_BOTS_HOME: botsHome,
      JEO_BOT_TURN_SLUG: bot.slug,
      ...(mcpTransfer.hasTools ? mcpTransfer.transfers : {}),
    });

    checkAborted();
    let replyText: string;
    let exitCode = 0;
    if (opts.executor) {
      const res = await opts.executor({
        bot,
        cwd: turnCwd,
        sessionDir: sDir,
        sessionId,
        chatId: chatRow.id,
        env: childEnv,
        args: launchArgs,
        signal: controller.signal,
      });
      replyText = res.text;
      exitCode = res.exitCode;
    } else {
      const sourceEntry = resolveSelfEntry();
      const cmd = [process.execPath, ...(sourceEntry ? ["--no-env-file", sourceEntry] : []), ...launchArgs];
      const proc = Bun.spawn(cmd, {
        cwd: turnCwd,
        env: childEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const killProc = () => {
        try {
          proc.kill("SIGTERM");
        } catch {
          /* already exited */
        }
      };
      controller.signal.addEventListener("abort", killProc, { once: true });
      const stopPoll = setInterval(() => {
        try {
          if (withBotsDb(botsHome, db => isDbTurnStopRequested(db, turnId))) {
            controller.abort(new Error(`Bot '${bot.slug}' turn stopped by request.`));
          }
        } catch {
          /* ignore transient lock */
        }
      }, 500);
      stopPoll.unref?.();
      try {
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        exitCode = code;
        const parsed = parseLiteralResultStdout(stdout);
        if (parsed.matched && (code === 0 || parsed.isErrorState)) {
          replyText = parsed.text || "(empty response)";
        } else if (code !== 0) {
          throw new Error(stderr.trim() || `Bot turn exited with code ${code}`);
        } else {
          replyText = parsed.text || "(empty response)";
        }
      } finally {
        clearInterval(stopPoll);
        controller.signal.removeEventListener("abort", killProc);
      }
    }

    if (exitCode !== 0 && !opts.executor) {
      throw new Error(`Bot '${bot.slug}' exited with code ${exitCode}`);
    }
    return {
      slug: bot.slug,
      chatId: chatRow.id,
      sessionId,
      cwd: turnCwd,
      reply: replyText,
      quiet: isQuietReply(replyText),
    };
  } finally {
    if (timer) clearTimeout(timer);
    unregisterInProc();
    opts.signal?.removeEventListener("abort", onExternalAbort);
    try {
      withBotsDb(botsHome, db => unregisterDbActiveTurn(db, turnId));
    } catch {
      /* ignore cleanup error */
    }
  }
}
