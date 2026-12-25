/**
 * Lazy runtime integration helpers bridging `src/commands/launch.ts` to `/bots`.
 *
 * All `src/bots/*` imports stay dynamic inside functions so importing this module
 * never eagerly loads the opt-in `/bots` control plane when disabled.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "../../agent/state";
import { readGlobalConfig } from "../../agent/state";
import type { ThinkLevel } from "../../ai";
import { SelectList, renderSelectList, type SelectItem } from "../../tui/components/select-list";

export interface ActiveBotChatState {
  slug: string;
  name: string;
  appendix: string;
  toolsAllow?: Set<string>;
  guardRoots: string[];
  prevModel?: string;
  prevThinking?: ThinkLevel;
}

export async function bootstrapBotTurnMcp(opts: {
  cfg: Config;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  botMcpManager: import("../../bots/mcp-client").BotMcpManager | null;
  botTurnReadGuardRoots: string[];
}> {
  const env = opts.env ?? process.env;
  const botTurnSlugEnv = env.JEO_BOT_TURN_SLUG?.trim();
  if (opts.cfg.bots?.enabled !== true || !botTurnSlugEnv || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(botTurnSlugEnv)) {
    return { botMcpManager: null, botTurnReadGuardRoots: [] };
  }

  let botMcpManager: import("../../bots/mcp-client").BotMcpManager | null = null;
  const [{ jeoHomeDir }, { connectBotMcpForSlug }, { hasDotEnvOverride, resolveBotsHome }, { registerDynamicToolSchemas }, osMod] = await Promise.all([
    import("../../agent/notify/paths"),
    import("../../bots/mcp-client"),
    import("../../bots/gate"),
    import("../../agent/tool-schemas"),
    import("node:os"),
  ]);
  const trustedBotsHome = resolveBotsHome(opts.cfg, env);
  // ALWAYS extract & delete transferred MCP secrets and arm read guards, even if `.env*` triggers skip (N2).
  const scopedEnvRefs: Record<string, Record<string, string>> = {};
  for (const k of Object.keys(env)) {
    if (!k.startsWith("JEO_BOT_MCP_ENV_")) continue;
    const tail = k.slice("JEO_BOT_MCP_ENV_".length);
    const sep = tail.indexOf("__");
    if (sep > 0) {
      const srv = tail.slice(0, sep);
      const dest = tail.slice(sep + 2);
      scopedEnvRefs[srv] ??= {};
      if (env[k] !== undefined) scopedEnvRefs[srv]![dest] = env[k]!;
    }
    delete env[k];
  }
  const botTurnReadGuardRoots = [path.join(osMod.homedir(), ".jeo"), jeoHomeDir(), trustedBotsHome];
  // Skip MCP auto-connect if either the workspace or original launch cwd `.env*` overrides config/home/slug (R1/N1).
  const dotEnvHijack =
    hasDotEnvOverride(opts.cwd, ["JEO_CONFIG_DIR", "JEO_BOTS_HOME", "JEO_BOT_TURN_SLUG"]) ||
    (process.cwd() !== opts.cwd && hasDotEnvOverride(process.cwd(), ["JEO_CONFIG_DIR", "JEO_BOTS_HOME", "JEO_BOT_TURN_SLUG"]));
  if (!dotEnvHijack) {
    try {
      botMcpManager = await connectBotMcpForSlug({
        cfg: opts.cfg,
        botsHome: trustedBotsHome,
        slug: botTurnSlugEnv,
        env,
        scopedEnvRefs,
      });
      if (botMcpManager?.nativeSchemas.length) {
        registerDynamicToolSchemas(botMcpManager.nativeSchemas);
      }
    } catch (err) {
      console.error(`[bots/mcp] ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { botMcpManager, botTurnReadGuardRoots };
}

export interface BotsSlashRuntimeContext {
  cwd: string;
  getActiveBotChat: () => ActiveBotChatState | undefined;
  setActiveBotChat: (next: ActiveBotChatState | undefined) => void;
  setActiveBotsStop: (next: (() => Promise<number>) | undefined) => void;
  setCachedBotIds: (ids: string[]) => void;
  getSessionModel: () => string | undefined;
  setSessionModel: (model: string | undefined) => void;
  getSessionThinking: () => ThinkLevel | undefined;
  setSessionThinking: (thinking: ThinkLevel | undefined) => void;
  refreshSessionMemory: (query: string) => Promise<void>;
  pickFromOptions: (title: string, options: Array<{ value: string; label: string; hint?: string }>) => Promise<string | undefined>;
  runSelectPicker: (
    render: (cols: number, rows: number) => string[],
    onKey: (ch: string, key: { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean } | undefined) => boolean | undefined,
  ) => Promise<void>;
  pickModel: (label: string, current?: string) => Promise<string | undefined>;
  pickThinking: (label: string) => Promise<string | undefined>;
}

export async function handleBotsSlashCommand(input: string, ctx: BotsSlashRuntimeContext): Promise<string[]> {
  const refreshBotIdsCache = async (): Promise<void> => {
    const cfgNow = await readGlobalConfig();
    if (cfgNow.bots?.enabled !== true) {
      ctx.setCachedBotIds([]);
      return;
    }
    const botsMod = await import("../../bots");
    const home = botsMod.resolveBotsHome(cfgNow);
    const list = await botsMod.listBots(home);
    ctx.setCachedBotIds(list.map(b => b.slug));
  };
  const leaveActiveBotChatNow = async (): Promise<string[]> => {
    const active = ctx.getActiveBotChat();
    if (!active) return ["Not currently in a bot chat session."];
    const prevSlug = active.slug;
    ctx.setSessionModel(active.prevModel);
    ctx.setSessionThinking(active.prevThinking);
    ctx.setActiveBotChat(undefined);
    await ctx.refreshSessionMemory("");
    return [`Left bot chat '${prevSlug}'. Session persona, model, and tools restored.`];
  };
  await refreshBotIdsCache().catch(() => {});
  const { runBotsSlash } = await import("./bots-slash");
  const botsResult = await runBotsSlash(input, {
    cwd: ctx.cwd,
    hooks: {
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      pickFromOptions: (title, options) => ctx.pickFromOptions(title, options),
      pickTabbed: async <T>(title: string, items: SelectItem<T>[]) => {
        if (!process.stdin.isTTY || !process.stdout.isTTY || items.length === 0) return undefined;
        const list = new SelectList(items);
        let chosen: T | undefined;
        await ctx.runSelectPicker(
          (cols, rows) =>
            renderSelectList(list, {
              title,
              cols,
              rows: Math.max(4, Math.min(rows, 14)),
              unicode: true,
              color: true,
              showTabs: true,
            }),
          (ch, key) => {
            if (key?.name === "up") { list.up(); return false; }
            if (key?.name === "down") { list.down(); return false; }
            if (key?.name === "tab") { list.cycleTab(key.shift ? -1 : 1); return false; }
            if (key?.name === "escape" || (key?.ctrl && key.name === "c")) return true;
            if (key?.name === "return" || key?.name === "enter") {
              chosen = list.selected()?.value;
              return true;
            }
            if (key?.name === "backspace") { list.backspace(); return false; }
            if (ch && ch >= " " && !key?.ctrl && !key?.meta) list.typeChar(ch);
            return false;
          },
        );
        return chosen;
      },
      pickModel: (label, current) => ctx.pickModel(label, current),
      pickThinking: label => ctx.pickThinking(label),
      refreshBotIdsCache,
      enterBotChat: async slug => {
        const cfgNow = await readGlobalConfig();
        const [botsMod, { jeoHomeDir }, osMod] = await Promise.all([
          import("../../bots"),
          import("../../agent/notify/paths"),
          import("node:os"),
        ]);
        await botsMod.assertBotsEnabled(cfgNow);
        const botsHome = botsMod.resolveBotsHome(cfgNow);
        const bot = await botsMod.readBot(botsHome, slug);
        if (bot.paused) {
          return [`Bot '${slug}' is paused. Resume it with \`/bots resume ${slug}\`.`];
        }
        if (bot.accessMode === "worktree-write") {
          return [
            `Bot '${slug}' uses accessMode 'worktree-write' and must run in an isolated git worktree.`,
            `Use \`/bots ask ${slug} "<prompt>"\` so edits happen safely inside its dedicated worktree.`,
          ];
        }
        const validBotWs = await botsMod.assertValidBotWorkspace(bot.workspacePath, botsHome);
        const sessionWs = fs.realpathSync(path.resolve(ctx.cwd));
        if (validBotWs !== sessionWs) {
          return [
            `Bot '${slug}' workspace (${validBotWs}) does not match this session's cwd (${sessionWs}).`,
            `Use \`/bots ask ${slug} "<prompt>"\` to run inside the bot's workspace, or start \`jeo\` from ${validBotWs}.`,
          ];
        }
        const soul = await botsMod.readBotSoul(botsHome, slug);
        const mem = await botsMod.readBotMemory(botsHome, slug);
        const toolsCsv = botsMod.resolveBotToolsCsv(bot);
        const prevActive = ctx.getActiveBotChat();
        const prevModel = prevActive?.prevModel ?? ctx.getSessionModel();
        const prevThinking = prevActive?.prevThinking ?? ctx.getSessionThinking();
        ctx.setActiveBotChat({
          slug: bot.slug,
          name: bot.name,
          appendix: botsMod.frameBotMemoryPrompt(bot, soul, mem.lines),
          toolsAllow:
            toolsCsv === undefined
              ? undefined
              : toolsCsv === ""
                ? new Set<string>()
                : new Set(toolsCsv.split(",").map(s => s.trim()).filter(Boolean)),
          guardRoots: [path.join(osMod.homedir(), ".jeo"), jeoHomeDir(), botsHome],
          prevModel,
          prevThinking,
        });
        ctx.setActiveBotsStop(async () => botsMod.stopActiveBotTurns(undefined, botsHome));
        // Always reset to previous defaults first so switching to a bot with no model clears prior bot's model (R11).
        ctx.setSessionModel(bot.model ?? prevModel);
        ctx.setSessionThinking(bot.thinkingLevel ?? prevThinking);
        await ctx.refreshSessionMemory("");
        return [
          `Entered bot chat: ${bot.slug} (${bot.name}) [access=${bot.accessMode}${bot.model ? ` · model=${bot.model}` : ""}]`,
          `Tools: ${toolsCsv === undefined ? "inherit session tools" : toolsCsv === "" ? "(none)" : toolsCsv}. Memory is fenced as data only. Run \`/bots leave\` to return.`,
        ];
      },
      leaveBotChat: leaveActiveBotChatNow,
    },
  });
  // Leave chat cleanly if bots were disabled or the active bot was paused/removed via CLI OR hub picker (M11, R11).
  const activeAfter = ctx.getActiveBotChat();
  if (activeAfter) {
    const cfgAfter = await readGlobalConfig();
    let shouldLeave = cfgAfter.bots?.enabled !== true;
    if (!shouldLeave) {
      const botsMod = await import("../../bots");
      try {
        const still = await botsMod.readBot(botsMod.resolveBotsHome(cfgAfter), activeAfter.slug);
        if (still.paused) shouldLeave = true;
      } catch {
        shouldLeave = true;
      }
    }
    if (shouldLeave) {
      const left = await leaveActiveBotChatNow();
      botsResult.lines.push(...left);
    }
  }
  return botsResult.lines;
}
