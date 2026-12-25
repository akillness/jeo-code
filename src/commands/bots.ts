/**
 * CLI & shared controller for `jeo bots ...` (opt-in Orca-style AI bot personas).
 *
 * Strictly default-off: when `config.bots.enabled !== true`, zero files/DBs/daemons
 * are created or probed, and only `status`, `enable`, and `help` succeed.
 */

import * as path from "node:path";
import { readGlobalConfig } from "../agent/state";
import {
  appendBotMemoryFact,
  assertBotsEnabled,
  assertValidBotWorkspace,
  BOT_TEMPLATES,
  BotsDisabledError,
  createBot,
  expandBotsPath,
  forgetBotMemoryFact,
  isBotSchedulerEnabled,
  isBotsEnabled,
  listActiveBotSlugs,
  listBots,
  listBotChats,
  readBot,
  readBotMemory,
  readBotRoster,
  readBotSoul,
  removeBot,
  resolveBotsHome,
  runBotAsk,
  setBotsEnabled,
  stopActiveBotTurns,
  updateBot,
  withBotsDb,
  deleteBotStateRows,
  writeBotSoul,
  type BotAccessMode,
  type BotThinkingLevel,
} from "../bots";

export interface BotsActionResult {
  lines: string[];
  json?: unknown;
  exitCode?: number;
}

export interface BotsActionOptions {
  botsHome?: string;
  cwd?: string;
  prefix?: string;
  env?: Record<string, string | undefined>;
}

export function botsUsageLines(prefix = "jeo bots"): string[] {
  return [
    `Usage: ${prefix} <subcommand> [options] [--json]`,
    `  status                                      Show opt-in gate, home path, and bot counts`,
    `  enable | disable                            Toggle global bots.enabled (keeps files when disabled)`,
    `  new <name> [--workspace <dir>] [--template <id>] [--purpose "..."]`,
    `      [--model <id>] [--thinking <lvl>] [--access readonly|worktree-write|full]`,
    `      [--tools <csv>] [--skills <csv>]        Create a new bot persona (defaults to readonly)`,
    `  list                                        List bots and SOUL.md specialties`,
    `  show <slug>                                 Show bot config, SOUL.md, and MEMORY.md summary`,
    `  edit <slug> [--name <n>] [--workspace <dir>] [--model <id|none>] [--thinking <lvl|none>]`,
    `      [--access readonly|worktree-write|full] [--soul "..."] [--tools <csv|none>]`,
    `  pause <slug> | resume <slug>                Pause or resume a bot persona`,
    `  remove <slug>                               Delete a bot persona and its state`,
    `  ask <slug> "<prompt>" [--chat <id>|new]     Run a turn against the bot's isolated session`,
    `  chats <slug>                                List durable chats for a bot`,
    `  stop [<slug>]                               Stop active bot turn(s)`,
    `  memory <slug> [list|add "<fact>" [--force]|forget "<query>"]`,
    `                                              Inspect or update fenced durable MEMORY.md`,
    `  connect <slug> --fleet <bot-id> [--allow-full-control]`,
    `                                              Link persona to a jeo-botd Discord fleet bot`,
    `  disconnect <slug>                           Unlink persona from Discord fleet bot`,
    `  asks [<slug>]                               Show recent Discord/remote ask queue`,
    `  import [sources|scan <path>|plan <path> --workspace <dir>|apply <planId>]`,
    `                                              Secret-redacted import from Orca/OpenClaw/Hermes`,
    `  room [create|list|show|send|stop|remove]    Local multi-bot group rooms with hop caps & Stop fence`,
    `  tools <slug> [list|add|rm|test]             Per-bot isolated MCP servers (stdio/http relay)`,
    `  automations <slug> [list|add|pause|resume|run-now|rm]`,
    `                                              Manage local bot cron/interval automations`,
    `  runs [<slug>]                               Inspect recent automation runs`,
    `  scheduler [status|enable|disable|start|install|uninstall]`,
    `                                              Opt-in local scheduler (separate from GHA jeo routine)`,
    `  doctor                                      Audit opt-in gate, workspaces, sandbox, and Discord overlaps`,
    `  help                                        Show this usage`,
  ];
}

function parseValueFlag(args: string[], i: number, flag: string): { value: string; nextIndex: number } {
  const cur = args[i]!;
  if (cur.startsWith(`${flag}=`)) {
    const val = cur.slice(flag.length + 1);
    if (!val) throw new Error(`${flag} requires a value`);
    return { value: val, nextIndex: i };
  }
  const val = args[i + 1];
  if (val === undefined) throw new Error(`${flag} requires a value`);
  return { value: val, nextIndex: i + 1 };
}

function parseAccessMode(raw: string): BotAccessMode {
  if (raw === "readonly" || raw === "worktree-write" || raw === "full") return raw;
  throw new Error(`Invalid access mode '${raw}'. Expected readonly | worktree-write | full.`);
}

function parseThinking(raw: string): BotThinkingLevel {
  if (raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh" || raw === "max") return raw;
  throw new Error(`Invalid thinking level '${raw}'. Expected low | medium | high | xhigh | max.`);
}

function splitCsv(raw: string): string[] {
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

export async function executeBotsAction(rawArgs: string[], opts: BotsActionOptions = {}): Promise<BotsActionResult> {
  const prefix = opts.prefix ?? "jeo bots";
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const jsonFlag = rawArgs.includes("--json");
  const args = rawArgs.filter(a => a !== "--json");
  const sub = (args[0] ?? "status").toLowerCase();

  if (sub === "help" || sub === "--help" || sub === "-h") {
    const lines = botsUsageLines(prefix);
    return { lines, json: jsonFlag ? { usage: lines } : undefined };
  }

  const cfg = await readGlobalConfig();
  const botsHome = opts.botsHome ?? resolveBotsHome(cfg, env);
  const enabled = isBotsEnabled(cfg);

  if (sub === "status") {
    if (!enabled) {
      const msg = "Bots are disabled (off by default). Zero files, DBs, or background processes are active. Run `jeo bots enable` or `/bots enable` to opt in.";
      return {
        lines: [msg, `Templates available: ${BOT_TEMPLATES.map(t => t.id).join(", ")}`],
        json: { enabled: false, schedulerEnabled: false, botsHome, activeSlugs: [] },
      };
    }
    const roster = await readBotRoster(botsHome);
    const active = listActiveBotSlugs();
    const lines = [
      `Bots: enabled | home=${botsHome} | count=${roster.length} | scheduler=${isBotSchedulerEnabled(cfg) ? "enabled" : "disabled"} | activeTurns=${active.length}`,
      ...(roster.length === 0
        ? ["No bots yet. Create one with `jeo bots new <name> --workspace <dir>`."]
        : roster.map(b => `  - ${b.slug} (${b.name}) [${b.paused ? "paused" : "ready"} · ${b.accessMode}${b.model ? ` · ${b.model}` : ""}${b.fleetBotId ? ` · discord:${b.fleetBotId}` : ""}] ${b.specialty}`)),
    ];
    return {
      lines,
      json: { enabled: true, schedulerEnabled: isBotSchedulerEnabled(cfg), botsHome, bots: roster, activeSlugs: active },
    };
  }

  if (sub === "enable") {
    await setBotsEnabled(true);
    return {
      lines: [`Enabled /bots globally in ~/.jeo/config.json (home: ${botsHome}).`],
      json: { ok: true, enabled: true, botsHome },
    };
  }

  if (sub === "disable") {
    stopActiveBotTurns(undefined, botsHome);
    const sched = await import("../bots/scheduler").catch(() => null);
    sched?.bootoutSchedulerLaunchd();
    await setBotsEnabled(false);
    return {
      lines: ["Disabled /bots globally. Existing bot files in ~/.jeo/bots/ are preserved; active turns stopped and scheduler unloaded."],
      json: { ok: true, enabled: false, botsHome },
    };
  }

  try {
    await assertBotsEnabled(cfg);
  } catch (err) {
    if (err instanceof BotsDisabledError) {
      return {
        lines: [`Error (${err.code}): ${err.message}`],
        json: { ok: false, error: err.code, message: err.message },
        exitCode: 1,
      };
    }
    throw err;
  }

  if (sub === "list" || sub === "ls") {
    const roster = await readBotRoster(botsHome);
    if (roster.length === 0) {
      return { lines: ["No bots configured yet."], json: { bots: [] } };
    }
    const lines = roster.map(
      b => `${b.slug}\t${b.name}\t${b.paused ? "paused" : "ready"}\t${b.accessMode}\t${b.model ?? "default"}${b.fleetBotId ? `\tdiscord:${b.fleetBotId}` : ""}\t${b.specialty}`,
    );
    return { lines, json: { bots: roster } };
  }

  if (sub === "new" || sub === "create") {
    let name = "";
    let workspace = cwd;
    let templateId: string | undefined;
    let purpose: string | undefined;
    let model: string | undefined;
    let thinkingLevel: BotThinkingLevel | undefined;
    let accessMode: BotAccessMode = "readonly";
    let toolsAllow: string[] | undefined;
    let skillsAllow: string[] | undefined;
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--workspace" || a.startsWith("--workspace=")) {
        const p = parseValueFlag(args, i, "--workspace");
        workspace = p.value;
        i = p.nextIndex;
      } else if (a === "--template" || a.startsWith("--template=")) {
        const p = parseValueFlag(args, i, "--template");
        templateId = p.value;
        i = p.nextIndex;
      } else if (a === "--purpose" || a.startsWith("--purpose=")) {
        const p = parseValueFlag(args, i, "--purpose");
        purpose = p.value;
        i = p.nextIndex;
      } else if (a === "--model" || a.startsWith("--model=")) {
        const p = parseValueFlag(args, i, "--model");
        model = p.value;
        i = p.nextIndex;
      } else if (a === "--thinking" || a.startsWith("--thinking=")) {
        const p = parseValueFlag(args, i, "--thinking");
        thinkingLevel = parseThinking(p.value);
        i = p.nextIndex;
      } else if (a === "--access" || a.startsWith("--access=")) {
        const p = parseValueFlag(args, i, "--access");
        accessMode = parseAccessMode(p.value);
        i = p.nextIndex;
      } else if (a === "--tools" || a.startsWith("--tools=")) {
        const p = parseValueFlag(args, i, "--tools");
        toolsAllow = splitCsv(p.value);
        i = p.nextIndex;
      } else if (a === "--skills" || a.startsWith("--skills=")) {
        const p = parseValueFlag(args, i, "--skills");
        skillsAllow = splitCsv(p.value);
        i = p.nextIndex;
      } else if (!a.startsWith("--") && !name) {
        name = a;
      } else {
        throw new Error(`Unknown option for new: ${a}`);
      }
    }
    if (!name.trim()) {
      throw new Error(`Usage: ${prefix} new <name> [--workspace <dir>] [--template <id>] [--purpose "..."] [--access readonly|worktree-write|full]`);
    }
    const validWs = await assertValidBotWorkspace(path.resolve(cwd, expandBotsPath(workspace)), botsHome, env);
    const bot = await createBot(botsHome, {
      name,
      workspacePath: validWs,
      templateId,
      description: purpose,
      model,
      thinkingLevel,
      accessMode,
      toolsAllow,
      skillsAllow,
    });
    return {
      lines: [
        `Created bot '${bot.slug}' (${bot.name})`,
        `  workspace: ${bot.workspacePath}`,
        `  access: ${bot.accessMode}${bot.model ? ` | model: ${bot.model}` : ""}`,
        `  data home: ${path.join(botsHome, bot.slug)}`,
      ],
      json: { ok: true, bot },
    };
  }

  if (sub === "show") {
    const slug = args[1];
    if (!slug) throw new Error(`Usage: ${prefix} show <slug>`);
    const bot = await readBot(botsHome, slug);
    const soul = await readBotSoul(botsHome, slug);
    const mem = await readBotMemory(botsHome, slug);
    const lines = [
      `=== Bot: ${bot.slug} (${bot.name}) ===`,
      `status: ${bot.paused ? "paused" : "ready"} | access: ${bot.accessMode} | model: ${bot.model ?? "default"} | thinking: ${bot.thinkingLevel ?? "default"}`,
      `workspace: ${bot.workspacePath}`,
      `discord fleet: ${bot.fleetBotId ?? "(unlinked)"}${bot.remoteAllowFullControl ? " (full-control ack)" : ""}`,
      `memory: ${mem.totalLines} fact(s)${mem.truncated ? ` (showing last ${mem.lines.length})` : ""}${mem.topics.length ? ` | topics: ${mem.topics.join(", ")}` : ""}`,
      "",
      "--- SOUL.md ---",
      soul.trim() || "(empty)",
    ];
    return { lines, json: { bot, soul, memory: mem } };
  }

  if (sub === "edit") {
    const slug = args[1];
    if (!slug) throw new Error(`Usage: ${prefix} edit <slug> [options]`);
    const patch: Record<string, unknown> = {};
    let newSoul: string | undefined;
    for (let i = 2; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--name" || a.startsWith("--name=")) {
        const p = parseValueFlag(args, i, "--name");
        patch.name = p.value;
        i = p.nextIndex;
      } else if (a === "--workspace" || a.startsWith("--workspace=")) {
        const p = parseValueFlag(args, i, "--workspace");
        patch.workspacePath = await assertValidBotWorkspace(path.resolve(cwd, expandBotsPath(p.value)), botsHome, env);
        i = p.nextIndex;
      } else if (a === "--model" || a.startsWith("--model=")) {
        const p = parseValueFlag(args, i, "--model");
        patch.model = p.value === "none" ? undefined : p.value;
        i = p.nextIndex;
      } else if (a === "--thinking" || a.startsWith("--thinking=")) {
        const p = parseValueFlag(args, i, "--thinking");
        patch.thinkingLevel = p.value === "none" ? undefined : parseThinking(p.value);
        i = p.nextIndex;
      } else if (a === "--access" || a.startsWith("--access=")) {
        const p = parseValueFlag(args, i, "--access");
        patch.accessMode = parseAccessMode(p.value);
        i = p.nextIndex;
      } else if (a === "--tools" || a.startsWith("--tools=")) {
        const p = parseValueFlag(args, i, "--tools");
        patch.toolsAllow = p.value === "none" ? undefined : splitCsv(p.value);
        i = p.nextIndex;
      } else if (a === "--skills" || a.startsWith("--skills=")) {
        const p = parseValueFlag(args, i, "--skills");
        patch.skillsAllow = p.value === "none" ? undefined : splitCsv(p.value);
        i = p.nextIndex;
      } else if (a === "--soul" || a.startsWith("--soul=")) {
        const p = parseValueFlag(args, i, "--soul");
        newSoul = p.value;
        i = p.nextIndex;
      } else {
        throw new Error(`Unknown option for edit: ${a}`);
      }
    }
    const updated = await updateBot(botsHome, slug, () => patch);
    if (newSoul !== undefined) await writeBotSoul(botsHome, slug, newSoul);
    return {
      lines: [`Updated bot '${updated.slug}' (${updated.name}) [access=${updated.accessMode}, model=${updated.model ?? "default"}]`],
      json: { ok: true, bot: updated },
    };
  }

  if (sub === "pause" || sub === "resume") {
    const slug = args[1];
    if (!slug) throw new Error(`Usage: ${prefix} ${sub} <slug>`);
    const paused = sub === "pause";
    if (paused) stopActiveBotTurns(slug, botsHome);
    const updated = await updateBot(botsHome, slug, () => ({ paused }));
    return {
      lines: [`Bot '${updated.slug}' is now ${paused ? "paused" : "active"}.`],
      json: { ok: true, bot: updated },
    };
  }

  if (sub === "remove" || sub === "rm") {
    const slug = args[1];
    if (!slug) throw new Error(`Usage: ${prefix} remove <slug>`);
    stopActiveBotTurns(slug, botsHome);
    const removed = await removeBot(botsHome, slug);
    if (removed) {
      withBotsDb(botsHome, db => deleteBotStateRows(db, slug));
    }
    return {
      lines: [removed ? `Removed bot '${slug}'.` : `Bot '${slug}' not found.`],
      json: { ok: removed, slug },
      exitCode: removed ? 0 : 1,
    };
  }

  if (sub === "chats") {
    const slug = args[1];
    if (!slug) throw new Error(`Usage: ${prefix} chats <slug>`);
    await readBot(botsHome, slug);
    const chats = withBotsDb(botsHome, db => listBotChats(db, slug));
    if (chats.length === 0) return { lines: [`No chats recorded yet for '${slug}'.`], json: { chats: [] } };
    return {
      lines: chats.map(c => `${c.id}\t${c.is_home ? "home" : "side"}\t${c.session_id ?? "-"}\t${c.title}`),
      json: { chats },
    };
  }

  if (sub === "ask") {
    const slug = args[1];
    if (!slug) throw new Error(`Usage: ${prefix} ask <slug> "<prompt>" [--chat <id>|new]`);
    let chatId: string | undefined;
    let newChat = false;
    const promptParts: string[] = [];
    for (let i = 2; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--chat" || a.startsWith("--chat=")) {
        const p = parseValueFlag(args, i, "--chat");
        if (p.value === "new") newChat = true;
        else chatId = p.value;
        i = p.nextIndex;
      } else {
        promptParts.push(a);
      }
    }
    const prompt = promptParts.join(" ").trim();
    if (!prompt) throw new Error(`Usage: ${prefix} ask <slug> "<prompt>" [--chat <id>|new]`);
    const res = await runBotAsk({ slug, prompt, chatId, newChat, botsHome, env });
    return {
      lines: [res.quiet ? `(NO_REPLY)` : res.reply],
      json: res,
    };
  }

  if (sub === "stop") {
    const slug = args[1];
    const stopped = stopActiveBotTurns(slug, botsHome);
    return {
      lines: [stopped > 0 ? `Stopped ${stopped} active bot turn(s)${slug ? ` for '${slug}'` : ""}.` : "No active bot turns running."],
      json: { ok: true, stopped },
    };
  }

  if (sub === "memory") {
    const slug = args[1];
    const action = (args[2] ?? "list").toLowerCase();
    if (!slug) throw new Error(`Usage: ${prefix} memory <slug> [list|add "<fact>" [--force]|forget "<query>"]`);
    await readBot(botsHome, slug);
    if (action === "list") {
      const mem = await readBotMemory(botsHome, slug);
      return {
        lines: mem.lines.length > 0 ? mem.lines : [`(no memory facts stored for '${slug}')`],
        json: mem,
      };
    }
    if (action === "add") {
      const force = args.includes("--force");
      const fact = args.slice(3).filter(a => a !== "--force").join(" ").trim();
      if (!fact) throw new Error(`Usage: ${prefix} memory ${slug} add "<fact>" [--force]`);
      const res = await appendBotMemoryFact(botsHome, slug, fact, { source: "owner", force });
      return {
        lines: [
          res.added
            ? `Added memory fact: ${res.line}`
            : res.reason === "forgotten_guard"
              ? "Refused by 14-day forget guard. Pass --force to re-add explicitly."
              : `Not added (${res.reason}).`,
        ],
        json: res,
        exitCode: res.added || res.reason === "duplicate" ? 0 : 1,
      };
    }
    if (action === "forget") {
      const query = args.slice(3).join(" ").trim();
      if (!query) throw new Error(`Usage: ${prefix} memory ${slug} forget "<query>"`);
      const res = await forgetBotMemoryFact(botsHome, slug, query);
      return {
        lines: [
          res.removed.length > 0
            ? `Forgot ${res.removed.length} fact(s) (14-day re-add guard active).`
            : `No matching memory fact found for '${query}'.`,
        ],
        json: res,
      };
    }
    throw new Error(`Unknown memory action '${action}'. Expected list | add | forget.`);
  }

  // Stage 2–5 delegated lazily so Stage 1 stays lean and decoupled.
  if (sub === "connect" || sub === "disconnect" || sub === "asks" || sub === "doctor") {
    const mod = await import("../bots/discord-bridge").catch(() => null);
    if (!mod) return { lines: [`'${sub}' is not yet available.`], exitCode: 1 };
    return mod.runDiscordBridgeCommand(sub, args.slice(1), { botsHome, prefix, env, cfg });
  }

  if (sub === "import") {
    const mod = await import("../bots/import").catch(() => null);
    if (!mod) return { lines: ["'import' is not yet available."], exitCode: 1 };
    return mod.runImportCommand(args.slice(1), { botsHome, cwd, prefix, env });
  }

  if (sub === "room" || sub === "rooms") {
    const mod = await import("../bots/rooms").catch(() => null);
    if (!mod) return { lines: ["'room' is not yet available."], exitCode: 1 };
    return mod.runRoomCommand(args.slice(1), { botsHome, prefix, env });
  }

  if (sub === "tools") {
    const mod = await import("../bots/mcp-client").catch(() => null);
    if (!mod) return { lines: ["'tools' is not yet available."], exitCode: 1 };
    return mod.runToolsCommand(args.slice(1), { botsHome, prefix, env });
  }

  if (sub === "automations" || sub === "runs" || sub === "scheduler") {
    const mod = await import("../bots/scheduler").catch(() => null);
    if (!mod) return { lines: [`'${sub}' is not yet available.`], exitCode: 1 };
    return mod.runSchedulerCommand(sub, args.slice(1), { botsHome, prefix, env, cfg });
  }

  throw new Error(`Unknown bots subcommand '${sub}'. Run \`${prefix} help\` for usage.`);
}

export async function runBotsCommand(args: string[]): Promise<void> {
  const jsonFlag = args.includes("--json");
  try {
    const res = await executeBotsAction(args, { prefix: "jeo bots" });
    if (jsonFlag && res.json !== undefined) {
      console.log(JSON.stringify(res.json, null, 2));
    } else {
      for (const line of res.lines) console.log(line);
    }
    if (res.exitCode && res.exitCode !== 0) process.exitCode = res.exitCode;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (jsonFlag) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    } else {
      console.error(`Error: ${msg}`);
    }
    process.exitCode = 1;
  }
}
