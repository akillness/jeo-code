/**
 * Pure argument parsers and validators for `jeo bots` / `/bots` subcommands.
 */

import type { BotAccessMode, BotThinkingLevel } from "../bots";

export function parseValueFlag(args: string[], i: number, flag: string): { value: string; nextIndex: number } {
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

export function parseAccessMode(raw: string): BotAccessMode {
  if (raw === "readonly" || raw === "worktree-write" || raw === "full") return raw;
  throw new Error(`Invalid access mode '${raw}'. Expected readonly | worktree-write | full.`);
}

export function parseThinking(raw: string): BotThinkingLevel {
  if (raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh" || raw === "max") return raw;
  throw new Error(`Invalid thinking level '${raw}'. Expected low | medium | high | xhigh | max.`);
}

export function splitCsv(raw: string): string[] {
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

export interface ParsedNewBotArgs {
  name: string;
  workspace: string;
  templateId?: string;
  purpose?: string;
  model?: string;
  thinkingLevel?: BotThinkingLevel;
  accessMode: BotAccessMode;
  toolsAllow?: string[];
  skillsAllow?: string[];
}

export function parseNewBotArgs(args: string[], cwd: string, prefix: string): ParsedNewBotArgs {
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
  return { name, workspace, templateId, purpose, model, thinkingLevel, accessMode, toolsAllow, skillsAllow };
}

export interface ParsedEditBotArgs {
  slug: string;
  patch: Record<string, unknown>;
  workspaceRaw?: string;
  newSoul?: string;
}

export function parseEditBotArgs(args: string[], prefix: string): ParsedEditBotArgs {
  const slug = args[1];
  if (!slug) throw new Error(`Usage: ${prefix} edit <slug> [options]`);
  const patch: Record<string, unknown> = {};
  let workspaceRaw: string | undefined;
  let newSoul: string | undefined;
  for (let i = 2; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--name" || a.startsWith("--name=")) {
      const p = parseValueFlag(args, i, "--name");
      patch.name = p.value;
      i = p.nextIndex;
    } else if (a === "--workspace" || a.startsWith("--workspace=")) {
      const p = parseValueFlag(args, i, "--workspace");
      workspaceRaw = p.value;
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
  return { slug, patch, workspaceRaw, newSoul };
}

export interface ParsedAskBotArgs {
  slug: string;
  prompt: string;
  chatId?: string;
  newChat: boolean;
}

export function parseAskBotArgs(args: string[], prefix: string): ParsedAskBotArgs {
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
  return { slug, prompt, chatId, newChat };
}
