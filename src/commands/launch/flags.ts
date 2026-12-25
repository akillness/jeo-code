import * as fs from "node:fs";
import * as path from "node:path";
import { type ProviderName, type ModelRole, type ThinkLevel, catalogMetadata, PROVIDER_NAMES } from "../../ai";
import { JEOX_TOOL_PROTOCOL_LINE } from "../../agent/jeox-tool";

export interface LaunchFlags {
  list: boolean;
  resume: boolean;
  resumeId?: string;
  /** True when `--resume`/`-r` was given with NO value at cold startup:
   *  triggers the interactive session picker instead of silently resuming latest. */
  resumeInteractive: boolean;
  noSession: boolean;
  noTui: boolean;
  /** Explicit step cap from --max-steps; 0 = dynamic (process-driven budget that
   *  keeps extending while the turn shows progress — no hardcoded step ceiling). */
  maxSteps: number;
  message: string;
  tmux: boolean;
  worktree?: string;
  model?: string;
  provider?: ProviderName;
  modelRole?: ModelRole;
  thinking?: ThinkLevel;
  /** Optional session override for prompt routing (`--route` / `--no-route`). Undefined = follow config (off by default). */
  route?: boolean;
  errors: string[];
  print?: boolean;
  literalPrompt?: boolean;
  literalWorker?: boolean;
  appendSystemPromptRaw?: string;
  appendSystemPrompt?: string;
  noSkills: boolean;
  skills?: string;
  noTools: boolean;
  tools?: string;
  systemPromptRaw?: string;
  systemPrompt?: string;
}

function takeValue(args: string[], index: number, inlinePrefix: string): { value?: string; nextIndex: number } {
  const current = args[index]!;
  if (current.startsWith(inlinePrefix)) return { value: current.slice(inlinePrefix.length), nextIndex: index };
  const next = args[index + 1];
  if (next && !next.startsWith("-")) return { value: next, nextIndex: index + 1 };
  return { nextIndex: index };
}

export function isProviderName(input: string | undefined): input is ProviderName {
  // Validate against the canonical registry, not a hand-maintained subset — the
  // old 5-name list silently rejected every OpenAI-compat provider (groq,
  // deepseek, openrouter, …) at `/agents <role> provider <name>`.
  return input !== undefined && (PROVIDER_NAMES as readonly string[]).includes(input);
}

export function isThinkingLevel(input: string | undefined): input is ThinkLevel {
  return input === "low" || input === "medium" || input === "high" || input === "xhigh" || input === "max";
}


export function fastThinkingLevelForModel(modelId: string): ThinkLevel | undefined {
  const supported = catalogMetadata(modelId)?.thinking ?? [];
  if (supported.includes("low")) return "low";
  // Digit-count agnostic (gemini-10+ / 2.6+ stay reasoning) — mirrors the gates in
  // gemini.ts and inferCatalogMetadata. Last resort for prefixed ids (models/gemini-…)
  // the catalog lookup above misses; catalogued ids already returned via thinking caps.
  const g = modelId.toLowerCase().match(/gemini-(\d+)(?:\.(\d+))?/);
  if (g && (Number(g[1]) >= 3 || (Number(g[1]) === 2 && Number(g[2] ?? 0) >= 5))) return "low";
  return undefined;
}

export function parseFlags(args: string[], cwd: string = process.cwd()): LaunchFlags {
  const flags: LaunchFlags = { list: false, resume: false, resumeInteractive: false, noSession: false, noTui: false, maxSteps: 0, message: "", tmux: false, errors: [], print: false, noSkills: false, noTools: false };
  const rest: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (a === "--list") {
      flags.list = true;
    } else if (a === "-p" || a === "--print") {
      flags.print = true;
      flags.noTui = true;
    } else if (a === "--tmux") {
      flags.tmux = true;
    } else if (a === "--worktree") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        flags.worktree = next;
        i++;
      }
    } else if (a.startsWith("--worktree=")) {
      flags.worktree = a.slice("--worktree=".length);
    } else if (a === "--no-session") {
      flags.noSession = true;
    } else if (a === "--no-tui") {
      flags.noTui = true;
    } else if (a === "--route") {
      flags.route = true;
    } else if (a === "--no-route") {
      flags.route = false;
    } else if (a === "--max-steps" || a.startsWith("--max-steps=")) {
      const { value, nextIndex } = takeValue(args, i, "--max-steps=");
      const n = parseInt(value ?? "", 10);
      if (Number.isFinite(n) && n > 0) flags.maxSteps = n;
      i = nextIndex;
    } else if (a === "--model" || a.startsWith("--model=")) {
      const { value, nextIndex } = takeValue(args, i, "--model=");
      if (value) flags.model = value;
      else flags.errors.push("--model requires a value");
      i = nextIndex;
    } else if (a === "--provider" || a.startsWith("--provider=")) {
      const { value, nextIndex } = takeValue(args, i, "--provider=");
      const normalized = value?.toLowerCase();
      if (isProviderName(normalized)) flags.provider = normalized;
      else flags.errors.push("--provider must be one of: anthropic, openai, gemini, ollama");
      i = nextIndex;
    } else if (a === "--thinking" || a.startsWith("--thinking=")) {
      const { value, nextIndex } = takeValue(args, i, "--thinking=");
      const normalized = value?.toLowerCase();
      if (isThinkingLevel(normalized)) flags.thinking = normalized;
      else flags.errors.push("--thinking must be one of: low, medium, high, xhigh, max");
      i = nextIndex;
    } else if (a === "--smol" || a === "--slow" || a === "--plan") {
      flags.modelRole = a.slice(2) as ModelRole;
    } else if (a === "--continue" || a === "-c") {
      // Always silently resume the MOST RECENT session (no picker for --continue/-c).
      flags.resume = true;
      flags.resumeInteractive = false;
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        flags.resumeId = next;
        i++;
      }
    } else if (a.startsWith("--continue=") || a.startsWith("-c=")) {
      flags.resume = true;
      flags.resumeInteractive = false;
      const eqIdx = a.indexOf("=");
      flags.resumeId = a.slice(eqIdx + 1);
    } else if (a === "--resume" || a === "-r") {
      // Value present -> resolve as id/prefix directly; no value -> interactive picker.
      flags.resume = true;
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        flags.resumeId = next;
        flags.resumeInteractive = false;
        i++;
      } else {
        flags.resumeId = undefined;
        flags.resumeInteractive = true;
      }
    } else if (a.startsWith("--resume=")) {
      flags.resume = true;
      flags.resumeInteractive = false;
      const eqIdx = a.indexOf("=");
      flags.resumeId = a.slice(eqIdx + 1);
    } else if (a === "--append-system-prompt" || a.startsWith("--append-system-prompt=")) {
      const { value, nextIndex } = takeValue(args, i, "--append-system-prompt=");
      if (value) flags.appendSystemPromptRaw = value;
      else flags.errors.push("--append-system-prompt requires a value");
      i = nextIndex;
    } else if (a === "--no-skills") {
      flags.noSkills = true;
    } else if (a === "--skills" || a.startsWith("--skills=")) {
      const { value, nextIndex } = takeValue(args, i, "--skills=");
      if (value) flags.skills = value;
      else flags.errors.push("--skills requires a value");
      i = nextIndex;
    } else if (a === "--literal-prompt") {
      flags.literalPrompt = true;
    } else if (a === "--literal-worker") {
      flags.literalWorker = true;
      flags.literalPrompt = true;
    } else if (a === "--no-tools") {
      flags.noTools = true;
    } else if (a === "--tools" || a.startsWith("--tools=")) {
      const { value, nextIndex } = takeValue(args, i, "--tools=");
      if (value) flags.tools = value;
      else flags.errors.push("--tools requires a value");
      i = nextIndex;
    } else if (a === "--system-prompt" || a.startsWith("--system-prompt=")) {
      const { value, nextIndex } = takeValue(args, i, "--system-prompt=");
      if (value) flags.systemPromptRaw = value;
      else flags.errors.push("--system-prompt requires a value");
      i = nextIndex;
    } else {
      rest.push(a);
    }
  }
  flags.message = rest.join(" ").trim();

  if (flags.print && !flags.message) {
    flags.errors.push("-p/--print requires a message argument");
  }

  if (flags.appendSystemPromptRaw) {
    if (flags.appendSystemPromptRaw.startsWith("@")) {
      const filePath = flags.appendSystemPromptRaw.slice(1);
      const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
      try {
        flags.appendSystemPrompt = fs.readFileSync(absPath, "utf8");
      } catch (err) {
        flags.errors.push(`failed to read system prompt file: ${(err as Error).message}`);
      }
    } else {
      flags.appendSystemPrompt = flags.appendSystemPromptRaw;
    }
  }
  if (flags.systemPromptRaw) {
    if (flags.systemPromptRaw.startsWith("@")) {
      const filePath = flags.systemPromptRaw.slice(1);
      const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
      try {
        flags.systemPrompt = fs.readFileSync(absPath, "utf8");
      } catch (err) {
        flags.errors.push(`failed to read system prompt file: ${(err as Error).message}`);
      }
    } else {
      flags.systemPrompt = flags.systemPromptRaw;
    }
  }

  return flags;
}

export function matchSkillGlob(pattern: string, name: string): boolean {
  const p = pattern.toLowerCase();
  const n = name.toLowerCase();
  if (!p.includes("*")) {
    return p === n;
  }
  const escaped = p.replace(/[.+^${}()|[\\\]]/g, "\\$&");
  const regexStr = "^" + escaped.replace(/\*/g, ".*") + "$";
  const regex = new RegExp(regexStr);
  return regex.test(n);
}

export function filterToolMap(
  tools: Record<string, any>,
  allowlist: string[]
): Record<string, any> {
  const result: Record<string, any> = {};
  for (const name of allowlist) {
    if (name in tools) {
      result[name] = tools[name];
    }
  }
  return result;
}

export const TOOL_DESCRIPTIONS: Record<string, string> = {
  read: "read   {filePath, lineRange?, raw?, summary?} — read a file; lines are prefixed `LINEhh|` (hh = 2-char content anchor; the | is a separator, not file bytes); summary:true emits TS/JS AST declarations with exact recovery ranges",
  write: "write  {filePath, content}         — create/overwrite a file",
  edit: "edit   {filePath, editBlock}       — ≔A..B replace lines (append read anchors for safety: ≔12ab..15cd — rejected with fresh content if the lines changed); ≔A+ insert after line A; ≔$ append EOF (payload on next line). NEVER copy the `LINEhh|` prefixes into SEARCH blocks or payloads",
  bash: "bash   {command, timeoutMs?, cwd?, env?} — run a shell command (cwd: subdir; env: extra vars)",
  find: "find   {globPattern}               — find files by name",
  search: "search {pattern, globPattern?, ignoreCase?, context?, maxMatches?} — grep (context: N lines around each match)",
  ls: "ls     {dirPath}                   — list a directory's entries (dirs first)",
  jeox: JEOX_TOOL_PROTOCOL_LINE,
  computer: "computer {action, x?, y?, text?, key?, deltaX?, deltaY?, duration?, actions?} — desktop automation (screenshot, click, double_click, move, drag, scroll, type, keypress, wait, batch)",
  sandbox_request: "sandbox_request {host, mode:'ro'|'rw'} requests additional session filesystem access; {action:'status'} reports requests, active grants and guest mount paths. Only direct terminal or authenticated remote /sandbox controls can approve, deny, or revoke access.",
};

export function buildToolProtocol(
  allowedTools: Set<string>,
  extraTools?: ReadonlyArray<{ name: string; description: string }>,
): string {
  const lines: string[] = ["You have these tools (call exactly ONE per step):"];
  let num = 1;
  for (const name of ["read", "write", "edit", "bash", "find", "search", "ls", "jeox", "computer", "sandbox_request"]) {
    if (allowedTools.has(name)) {
      lines.push(`${num}. ${TOOL_DESCRIPTIONS[name]}`);
      num++;
    }
  }
  if (extraTools && extraTools.length > 0) {
    for (const extra of extraTools) {
      lines.push(`${num}. ${extra.description}`);
      num++;
    }
  }
  lines.push(`${num}. done   {reason}                     — REQUIRED: call when the task is fully implemented AND verified; always include a non-empty \`reason\` (shown directly to the user as your final reply)`);
  lines.push("");
  lines.push("Reply with STRICT JSON only — no code fences. You MAY include an optional leading");
  lines.push('"reasoning" string (one short sentence on your plan, shown live to the user) before "tool":');
  lines.push('{ "reasoning": "<one short sentence>", "tool": "<name>", "arguments": { ... } }');
  const locateRule = allowedTools.has("jeox")
    ? "Locate before you open: prefer jeox (where-defined/who-calls/impact/search) for symbol & call-graph lookup, or search/find first, then read the hit, instead of guessing paths."
    : "Locate before you open: search/find first, then read the hit, instead of guessing paths.";
  lines.push(`Tool calibration: scale calls to difficulty — one for a known fact, a few for a normal task, more only when evidence is genuinely missing. ${locateRule}`);
  return lines.join("\n");
}
