/**
 * `/bots` interactive slash command handler for the `jeo` TUI.
 *
 * Uses native `SelectList` (`showTabs: true`) and `pickFromOptions` callbacks
 * when running on an interactive TTY, and clean text output otherwise.
 * Zero daemon/DB probing occurs when `config.bots.enabled !== true`.
 */

import { readGlobalConfig } from "../../agent/state";
import { executeBotsAction } from "../bots";
import type { BotRosterEntry } from "../../bots/types";
import type { SelectItem } from "../../tui/components/select-list";

export interface BotsSlashResult {
  lines: string[];
}

export interface BotsSlashPickerHooks {
  isTTY?: boolean;
  pickFromOptions?: (title: string, options: Array<{ value: string; label: string; hint?: string }>) => Promise<string | undefined>;
  pickTabbed?: <T>(title: string, items: SelectItem<T>[]) => Promise<T | undefined>;
  pickModel?: (label: string, current?: string) => Promise<string | undefined>;
  pickThinking?: (label: string, current?: string) => Promise<string | undefined>;
  enterBotChat?: (slug: string) => Promise<string[]>;
  leaveBotChat?: () => Promise<string[]>;
  refreshBotIdsCache?: () => Promise<void>;
}

export function splitBotsSlashArgs(rest: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

export async function runBotsSlash(
  input: string,
  opts: { botsHome?: string; cwd?: string; hooks?: BotsSlashPickerHooks } = {},
): Promise<BotsSlashResult> {
  const rest = input.slice("/bots".length).trim();
  const args = splitBotsSlashArgs(rest);
  const sub = (args[0] ?? "").toLowerCase();
  const hooks = opts.hooks;
  const interactive = Boolean(hooks?.isTTY && hooks?.pickFromOptions);

  if (sub === "chat") {
    const slug = args[1];
    if (!slug) return { lines: ["Usage: /bots chat <slug>"] };
    if (!hooks?.enterBotChat) {
      return { lines: ["Interactive bot chat mode is only available inside a live `jeo` session."] };
    }
    try {
      const lines = await hooks.enterBotChat(slug);
      return { lines };
    } catch (err) {
      return { lines: [`Error: ${err instanceof Error ? err.message : String(err)}`] };
    }
  }

  if (sub === "leave") {
    if (!hooks?.leaveBotChat) return { lines: ["Not currently in a bot chat session."] };
    const lines = await hooks.leaveBotChat();
    return { lines };
  }

  if (sub === "scheduler" && (args[1] ?? "").toLowerCase() === "start") {
    return {
      lines: [
        "Foreground scheduler cannot run inside the interactive TUI.",
        "Use `/bots scheduler install` for the opt-in launchd agent, or run `jeo bots scheduler start` in a dedicated terminal.",
      ],
    };
  }

  // Bare `/bots` on an interactive TTY opens onboarding or the tabbed hub.
  if (!sub && interactive && hooks?.pickFromOptions) {
    const cfg = await readGlobalConfig();
    if (cfg.bots?.enabled !== true) {
      const choice = await hooks.pickFromOptions("/bots — Opt-in AI Bot Personas (currently disabled)", [
        { value: "enable", label: "Enable /bots and create your first bot", hint: "global config only" },
        { value: "cancel", label: "Cancel", hint: "keep disabled (zero overhead)" },
      ]);
      if (choice !== "enable") return { lines: ["Kept /bots disabled."] };
      await executeBotsAction(["enable"], { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" });
      await hooks.refreshBotIdsCache?.();
      const tpl = await hooks.pickFromOptions("Choose a starter persona template", [
        { value: "coding-reviewer", label: "Code Reviewer", hint: "readonly · code & regression review" },
        { value: "research-analyst", label: "Research Analyst", hint: "readonly · architecture investigation" },
        { value: "release-ops", label: "Release Ops", hint: "readonly · CI & release checks" },
        { value: "triage-assistant", label: "Triage Assistant", hint: "readonly · Q&A & triage" },
      ]);
      if (!tpl) return { lines: ["/bots enabled. Create a bot anytime with `/bots new <name> --workspace <dir>`."] };
      const name = tpl.split("-").map(w => w[0]!.toUpperCase() + w.slice(1)).join(" ");
      const created = await executeBotsAction(
        ["new", name, "--template", tpl, "--workspace", opts.cwd ?? process.cwd(), "--access", "readonly"],
        { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" },
      );
      await hooks.refreshBotIdsCache?.();
      return { lines: created.lines };
    }

    const status = await executeBotsAction(["status"], { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" });
    const roster = ((status.json as { bots?: BotRosterEntry[] } | undefined)?.bots ?? []);
    if (hooks.pickTabbed) {
      const items: SelectItem<string>[] = [
        ...roster.map(b => ({
          value: `bot:${b.slug}`,
          group: "BOTS",
          label: `${b.slug} — ${b.name}`,
          hint: `${b.paused ? "paused" : "● ready"} · ${b.accessMode}${b.model ? ` · ${b.model}` : ""}${b.fleetBotId ? ` · discord:${b.fleetBotId}` : ""}`,
        })),
        { value: "action:new", group: "BOTS", label: "+ New bot persona", hint: "create from template (readonly)" },
        { value: "action:rooms", group: "ROOMS", label: "List group rooms", hint: "/bots room list" },
        { value: "action:automations", group: "AUTOMATIONS", label: "Scheduler status", hint: "/bots scheduler status" },
        { value: "action:runs", group: "AUTOMATIONS", label: "Recent automation runs", hint: "/bots runs" },
        { value: "action:doctor", group: "BOTS", label: "Run /bots doctor", hint: "workspaces · sandbox · Discord" },
      ];
      const selected = await hooks.pickTabbed("/bots Hub (Tab: BOTS / ROOMS / AUTOMATIONS)", items);
      if (!selected) return { lines: status.lines };
      if (selected === "action:rooms") {
        const res = await executeBotsAction(["room", "list"], { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" });
        return { lines: res.lines };
      }
      if (selected === "action:automations") {
        const res = await executeBotsAction(["scheduler", "status"], { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" });
        return { lines: res.lines };
      }
      if (selected === "action:runs") {
        const res = await executeBotsAction(["runs"], { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" });
        return { lines: res.lines };
      }
      if (selected === "action:doctor") {
        const res = await executeBotsAction(["doctor"], { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" });
        return { lines: res.lines };
      }
      if (selected === "action:new") {
        const tpl = await hooks.pickFromOptions("Choose a starter template", [
          { value: "coding-reviewer", label: "Code Reviewer", hint: "readonly" },
          { value: "research-analyst", label: "Research Analyst", hint: "readonly" },
          { value: "release-ops", label: "Release Ops", hint: "readonly" },
          { value: "triage-assistant", label: "Triage Assistant", hint: "readonly" },
        ]);
        if (!tpl) return { lines: ["Cancelled."] };
        const name = tpl.split("-").map(w => w[0]!.toUpperCase() + w.slice(1)).join(" ");
        const res = await executeBotsAction(
          ["new", name, "--template", tpl, "--workspace", opts.cwd ?? process.cwd(), "--access", "readonly"],
          { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" },
        );
        await hooks.refreshBotIdsCache?.();
        return { lines: res.lines };
      }
      if (selected.startsWith("bot:")) {
        const slug = selected.slice(4);
        const bot = roster.find(b => b.slug === slug);
        const action = await hooks.pickFromOptions(`Bot '${slug}' — choose action`, [
          { value: "chat", label: "Chat with bot", hint: "bind persona + fenced memory into this session" },
          { value: "show", label: "Inspect persona & memory", hint: `/bots show ${slug}` },
          { value: "model", label: "Change model", hint: bot?.model ?? "default" },
          { value: "thinking", label: "Change thinking level" },
          { value: bot?.paused ? "resume" : "pause", label: bot?.paused ? "Resume bot" : "Pause bot" },
          { value: "stop", label: "Stop active turns" },
          { value: "remove", label: "Delete bot", hint: "removes folder & state" },
        ]);
        if (!action) return { lines: [] };
        if (action === "chat" && hooks.enterBotChat) return { lines: await hooks.enterBotChat(slug) };
        if (action === "model" && hooks.pickModel) {
          const picked = await hooks.pickModel(slug, bot?.model);
          if (!picked) return { lines: ["Cancelled."] };
          const res = await executeBotsAction(["edit", slug, "--model", picked], { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" });
          return { lines: res.lines };
        }
        if (action === "thinking" && hooks.pickThinking) {
          const lvl = await hooks.pickThinking(slug);
          if (!lvl) return { lines: ["Cancelled."] };
          const res = await executeBotsAction(["edit", slug, "--thinking", lvl === "inherit" ? "none" : lvl], { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" });
          return { lines: res.lines };
        }
        const res = await executeBotsAction([action, slug], { botsHome: opts.botsHome, cwd: opts.cwd, prefix: "/bots" });
        if (action === "remove") await hooks.refreshBotIdsCache?.();
        return { lines: res.lines };
      }
    }
    return { lines: status.lines };
  }

  try {
    const res = await executeBotsAction(args.length > 0 ? args : ["status"], {
      botsHome: opts.botsHome,
      cwd: opts.cwd,
      prefix: "/bots",
    });
    if (["enable", "disable", "new", "create", "remove", "rm", "import"].includes(sub)) {
      await hooks?.refreshBotIdsCache?.();
    }
    return { lines: res.lines };
  } catch (err) {
    return { lines: [`Error: ${err instanceof Error ? err.message : String(err)}`] };
  }
}
