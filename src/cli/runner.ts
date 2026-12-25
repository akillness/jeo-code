export interface CommandSpec {
  readonly name: string;
  readonly summary: string;
  readonly usage?: string;
  readonly loader: () => Promise<(args: string[]) => Promise<void>>;
}

export const COMMANDS: readonly CommandSpec[] = [
  {
    name: "launch",
    summary: "Interactive coding agent (chat + tools). Default when no subcommand is given.",
    usage: "launch [\"one-shot request\"] [--resume [id]] [--list] [--tmux] [--worktree <path>]",
    loader: async () => {
      const m = await import("../commands/launch");
      return args => m.runLaunchCommand(args);
    },
  },
  {
    name: "setup",
    summary: "Configure LLM providers (API key / OAuth / local) + default model.",
    loader: async () => {
      const m = await import("../commands/setup");
      return async () => m.runSetupCommand();
    },
  },
  {
    name: "auth",
    summary: "Real OAuth (PKCE) login + token storage with auto-refresh.",
    usage: "auth [status|login|logout|refresh|import] [provider] [--token <bearer>] [--import]",
    loader: async () => {
      const m = await import("../commands/auth");
      return args => m.runAuthCommand(args);
    },
  },
  {
    name: "provider",
    summary: "Register and probe OpenAI/Anthropic-compatible providers (custom endpoints + presets).",
    usage: "provider [list|add|remove|presets|test] [--id <id>] [--base-url <url>] [--preset <name>]",
    loader: async () => {
      const m = await import("../commands/provider");
      return args => m.runProviderCommand(args);
    },
  },
  {
    name: "export",
    summary: "Export a saved session transcript to Markdown (or --json).",
    usage: "export [id] [--json] [--system]",
    loader: async () => {
      const m = await import("../commands/export");
      return args => m.runExportCommand(args);
    },
  },
  {
    name: "deep-interview",
    summary: "Execute Socratic requirements interview (locks tools while ambiguity > 20%).",
    usage: 'deep-interview "<initial idea>"',
    loader: async () => {
      const m = await import("../commands/deep-interview");
      return args => m.runDeepInterviewCommand(args);
    },
  },
  {
    name: "ralplan",
    summary: "Create planning blueprint (Planner/Architect/Critic).",
    loader: async () => {
      const m = await import("../commands/ralplan");
      return async () => m.runRalplanCommand();
    },
  },
  {
    name: "approve",
    summary: "Approve a planning blueprint.",
    usage: "approve <plan-path>",
    loader: async () => {
      const m = await import("../commands/approve");
      return args => m.runApproveCommand(args);
    },
  },
  {
    name: "team",
    summary: "Execute the planning blueprint (Executor subagent tools).",
    usage: "team [--strict-mutations]",
    loader: async () => {
      const m = await import("../commands/team");
      return args => m.runTeamCommand(args);
    },
  },
  {
    name: "ultragoal",
    summary: "Verify goals and run acceptance checks.",
    loader: async () => {
      const m = await import("../commands/ultragoal");
      return async () => m.runUltragoalCommand();
    },
  },
  {
    name: "doctor",
    summary: "Probe provider connectivity + credentials. Reports if default model is reachable.",
    loader: async () => {
      const m = await import("../commands/doctor");
      return args => m.runDoctorCommand(args);
    },
  },
  {
    name: "mcp",
    summary: "Run jeo as an MCP stdio server (subcommand: serve|tools).",
    usage: "mcp [serve|tools]",
    loader: async () => {
      const m = await import("../commands/mcp");
      return args => m.runMcpCommand(args);
    },
  },
  {
    name: "serve",
    summary: "Run inbound HTTP Agent Server (OpenAI-compatible & GoalFlow workflows).",
    usage: "serve [--port <number>] [--host <string>] [--model <model>] [--workflow <coding|spec-first>] [--auto-approve]",
    loader: async () => {
      const m = await import("../commands/serve");
      return args => m.runServeCommand(args);
    },
  },
  {
    name: "jeox",
    summary: "Manage & query the per-repo code-graph + FTS5 DB (.jeo/db/jeo.db) via jeo-mem.",
    usage: "jeox <build|who-calls|what-calls|where-defined|impact|query|scope|status|mcp> [arg] [--repo DIR]",
    loader: async () => {
      const m = await import("../commands/jeox");
      return args => m.runJeoxCommand(args);
    },
  },

  {
    name: "notify",
    summary: "Configure/inspect Telegram, Discord, and Slack notification channels.",
    usage: "notify [setup|status|health|test] [--provider telegram|discord|slack] [--token-env NAME] [--app-token-env NAME] [--chat-id ID|--channel-id ID] [--allowed-user-ids IDS]",
    loader: async () => {
      const m = await import("../commands/notify");
      return args => m.runNotifyCommand(args);
    },
  },
  {
    name: "messenger",
    summary: "Run or configure the bidirectional Discord, Telegram, and Slack agent gateway.",
    usage: "messenger [setup|check|run|update] [--config <file>] [--channel ID] [--user ID] [--tools LIST] [--artifacts] [--service] [--no-dm]",
    loader: async () => {
      const m = await import("../commands/messenger");
      return args => m.runMessengerCommand(args);
    },
  },
  {
    name: "discord",
    summary: "Configure or run Discord integration (defaults to connecting a running terminal session).",
    usage: "discord [setup|check|run|update] [--config <file>] [--channel ID] [--user ID] [--tools LIST] [--artifacts] [--service] [--no-dm]",
    loader: async () => {
      const m = await import("../commands/messenger");
      return args => m.runMessengerCommand(args.length ? args : ["setup"]);
    },
  },
  {
    name: "daemon",
    summary: "Manage the shared Telegram/Discord/Slack notification daemon.",
    usage: "daemon [status|start|stop|reload]",
    loader: async () => {
      const m = await import("../commands/daemon");
      return args => m.runDaemonCommand(args);
    },
  },
  {
    name: "orch",
    summary: "Run or manage the multi-project Discord thread orchestrator and Orca recursive improvement daemon.",
    usage: "orch [status|routes|init|link|unlink|assign|unassign|threads|pause|resume|stop|retry|approve|deny|tick [--dry-run]|daemon [install|uninstall|status]|ledger]",

    loader: async () => {
      const m = await import("../commands/orch");
      return args => m.runOrch(args);
    },
  },
  {
    name: "bot",
    summary: "Manage the Rust-backed jeo-botd multi-bot daemon, Discord slash commands, and live worker bridge.",
    usage: "bot [status|start|stop|restart|list|add|remove|discord|serve|daemon|logs|build|doctor|version] [--json]",
    loader: async () => {
      const m = await import("../commands/bot");
      return args => m.runBotCommand(args);
    },
  },
  {
    name: "bots",
    summary: "Manage opt-in Orca-style AI bot personas, memory, rooms, MCP tools, and local automations.",
    usage: "bots [status|enable|disable|new|list|show|edit|ask|chats|stop|pause|resume|remove|memory|connect|disconnect|asks|import|room|tools|automations|runs|scheduler|doctor] [--json]",
    loader: async () => {
      const m = await import("../commands/bots");
      return args => m.runBotsCommand(args);
    },
  },
  {
    name: "routine",
    summary: "Generate a GitHub Actions workflow that runs jeo headlessly on a schedule or repo event.",
    usage: 'routine init --trigger <schedule|issues|pull_request> --prompt "<task>" [--cron <expr>] [--name <name>] [--out <path>] [--no-pr] [--force] [--dry-run] [--json]',
    loader: async () => {
      // Dynamic import: lazy-loaded command registry entry (CommandSpec.loader
      // contract), matching every other entry in this array — avoids eagerly
      // importing all ~25 command modules at CLI startup.
      const m = await import("../commands/routine");
      return args => m.runRoutineCommand(args);
    },
  },

  {
    name: "skills",
    summary: "List bundled workflow skills, or sync them into ~/.jeo/skills (jeo skills <name> for details).",
    usage: "skills [list|read <name>|sync [--check|--force] [dir]|--write [dir]|lesson <skill> <failure|anti-pattern> \"<title>\" \"<detail>\"|eval <skill>] [--json]",
    loader: async () => {
      const m = await import("../commands/skills");
      return args => m.runSkillsCommand(args);
    },
  },
  {
    name: "resume",
    summary: "Resume the latest interactive session (or 'jeo resume <id>').",
    usage: "resume [id]",
    loader: async () => {
      const m = await import("../commands/resume");
      return args => m.runResumeCommand(args);
    },
  },
  {
    name: "chat",
    summary: "Single-shot streaming chat (no tools) — renders the reply token-by-token.",
    usage: "chat \"<message>\"",
    loader: async () => {
      const m = await import("../commands/chat");
      return args => m.runChatCommand(args);
    },
  },
  {
    name: "evolve",
    summary: "Preview the evolution TUI identity (ASCII art + track + meter per stage).",
    usage: "evolve [--step N] [--max M] [--animate] [--no-color]",
    loader: async () => {
      const m = await import("../commands/evolve");
      return args => m.runEvolveCommand(args);
    },
  },
  {
    name: "memory-distill",
    summary: "(internal) Background session-memory distillation worker spawned on exit.",
    usage: "memory-distill <payload.json>",
    loader: async () => {
      const m = await import("../agent/memory");
      return args => m.runMemoryDistillCommand(args);
    },
  },
  {
    name: "memory-migrate",
    summary: "Migrate a legacy MEMORY.md into the OKF concept bundle (one-shot, idempotent).",
    usage: "memory-migrate",
    loader: async () => {
      const m = await import("../commands/memory-migrate");
      return args => m.runMemoryMigrateCommand(args);
    },
  },
  {
    name: "notify-daemon-run",
    summary: "(internal) Foreground notification worker, spawned by 'jeo daemon start'.",
    usage: "notify-daemon-run",
    loader: async () => {
      const m = await import("../agent/notify/telegram-daemon");
      return async () => m.runNotifyDaemonForeground();
    },
  },

  {
    name: "state",
    summary: "Read or update workflow state receipts under .jeo/state (gjc-state parity).",
    usage: "state [deep-interview|ralplan|team|ultragoal] <read|write|clear|handoff|recovery> [--input '<json>'] [--to <skill>] [--json]",
    loader: async () => {
      const m = await import("../commands/state");
      return args => m.runStateCommand(args);
    },
  },
  {
    name: "session",
    summary: "List, attach, or remove jeo-managed tmux sessions.",
    usage: "session [list|attach <name>|rm <name>] [--json]",
    loader: async () => {
      const m = await import("../commands/session");
      return args => m.runSessionCommand(args);
    },
  },
  {
    name: "update",
    summary: "Update jeo-code to the latest npm release (bare = install; --check only checks).",
    usage: "update [--check|--install] [--json] [--strict] [--version <semver>] [--allow-unlocked-global]",
    loader: async () => {
      const m = await import("../commands/update");
      return args => m.runUpdateCommand(args);
    },
  },
  {
    name: "whats-new",
    summary: "Show the release notes bundled with the installed jeo-code version.",
    usage: "whats-new [--all] [--json]",
    loader: async () => {
      const m = await import("../commands/whats-new");
      return args => m.runWhatsNewCommand(args);
    },
  },
  {
    name: "ooo-seed",
    summary: "Generate an immutable ooo seed from a specification (spec-first automation).",
    usage: "ooo-seed [args]",
    loader: async () => {
      const m = await import("../commands/ooo-seed");
      return args => m.runOooSeedCommand(args);
    },
  },
  {
    name: "status",
    summary: "Show credential-free session, workflow contract, goal, daemon, and performance status.",
    usage: "status [--json] [--session <id>]",
    loader: async () => {
      const m = await import("../commands/status");
      return args => m.runStatusCommand(args);
    },
  },
  {
    name: "evolve-core",
    summary: "Run Harness² Propose–Probe–Compose self-evolution in an isolated worktree (Dev Mode).",
    usage: "evolve-core [--domain <name>] [--target <path>] [--dry-run]",
    loader: async () => {
      const m = await import("../commands/evolve-core");
      return args => m.runEvolveCoreCommand(args);
    },
  },
  {
    name: "autopilot",
    summary: "Autonomous build loop (autopilot × autoresearch ratchet).",
    usage: "autopilot <subcommand> [flags]",
    loader: async () => {
      const m = await import("../autopilot");
      return args => Promise.resolve(m.runAutopilot(args));
    },
  },
  {
    name: "ledger",
    summary: "Cross-plan append-only ledger (ledger / review / cleanup).",
    usage: "ledger <subcommand> [flags]",
    loader: async () => {
      const m = await import("../ledger");
      return args => Promise.resolve(m.runLedger(args));
    },
  },
  {
    name: "computer",
    summary: "Execute desktop automation actions (screenshot, click, type, keypress, scroll, drag, wait, batch).",
    usage: "computer <action> [args]",
    loader: async () => {
      const m = await import("../commands/computer");
      return args => m.runComputerCommand(args);
    },
  },
  {
    name: "taste",
    summary: "Manage taste.md criteria, rejection log, hidden rule extraction, and no-rewrite editor critic.",
    usage: "taste [init|show|log|extract|review] [flags]",
    loader: async () => {
      const m = await import("../commands/taste");
      return args => m.runTasteCommand(args);
    },
  },
  {
    name: "eval-suite",
    summary: "Run binary PASS/FAIL eval suites, blind A/B comparisons, and Karpathy skill ratchets.",
    usage: "eval-suite [init|add-case|run|ratchet|ab] [flags]",
    loader: async () => {
      const m = await import("../commands/eval-suite");
      return args => m.runEvalSuiteCommand(args);
    },
  },
  {
    name: "dream",
    summary: "Run nightly Dream Review, manage .jeo/proposed/ queue, progressive trust, and memory audit.",
    usage: "dream [run|list|approve|reject|trust|audit|schedule] [flags]",
    loader: async () => {
      const m = await import("../commands/dream");
      return args => m.runDreamCommand(args);
    },
  },
];

export function findCommand(name: string): CommandSpec | undefined {
  return COMMANDS.find(c => c.name === name);
}

/** Levenshtein edit distance (small inputs; iterative two-row DP). */
function editDistance(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/** Suggest near-miss command names for an unknown input (prefix match or ≤2 edits). */
export function suggestCommands(name: string): string[] {
  const q = name.toLowerCase();
  if (!q) return [];
  return COMMANDS.map(c => c.name).filter(n => n.startsWith(q) || editDistance(n, q) <= 2);
}

export interface DispatchContext {
  appName: string;
  version: string;
}

export function renderHelp(ctx: DispatchContext): string {
  const lines: string[] = [];
  lines.push("");
  lines.push(`=== @jeo-code CLI (${ctx.appName}) ===`);
  lines.push("Clean, highly optimized AI coding agent using a Socratic spec-first loop.");
  lines.push("");
  lines.push("Usage:");
  lines.push(`  ${ctx.appName} <command> [arguments]`);
  lines.push("");
  lines.push("Commands:");
  const width = Math.max(...COMMANDS.map(c => (c.usage ?? c.name).length));
  for (const c of COMMANDS) {
    const label = (c.usage ?? c.name).padEnd(width);
    lines.push(`  ${label}   ${c.summary}`);
  }
  lines.push("");
  lines.push("Options:");
  lines.push("  -v, --version    Show version.");
  lines.push("  -h, --help       Show help.");
  lines.push("      --model <id>             Use a session model for launch/one-shot.");
  lines.push("      --provider <name>        Start launch on a provider default (anthropic/openai/gemini/antigravity/ollama).");
  lines.push("      --smol|--slow|--plan     Start launch with the configured model role tier.");
  lines.push("      --thinking <level>       Set thinking level (low/medium/high/xhigh/max; auto-clamped per model).");
  lines.push("");
  return lines.join("\n");
}

export function renderCommandHelp(spec: CommandSpec, ctx: DispatchContext): string {
  return [
    "",
    `Usage: ${ctx.appName} ${spec.usage ?? spec.name}`,
    "",
    spec.summary,
    "",
  ].join("\n");
}

const VALUE_FLAGS = new Set(["--worktree", "--model", "--provider", "--thinking", "--max-steps", "--append-system-prompt", "--skills", "--tools", "--system-prompt"]);
const OPTIONAL_UUID_FLAGS = new Set(["--resume", "-r", "--continue", "-c"]);
const VALUE_PREFIXES = ["--worktree=", "--model=", "--provider=", "--thinking=", "--max-steps=", "--append-system-prompt=", "--skills=", "--tools=", "--system-prompt="];
const LAUNCH_ONLY_FLAGS = new Set(["--tmux", "--no-tui", "--no-session", "--list", "--smol", "--slow", "--plan", "-p", "--print", "--no-skills", "--no-tools"]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function flagName(arg: string): string {
  const eq = arg.indexOf("=");
  return eq === -1 ? arg : arg.slice(0, eq);
}


function leadingGlobalFlag(argv: string[], targets: readonly string[]): boolean {
  const wanted = new Set(targets);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    const name = flagName(a);
    if (wanted.has(a) || wanted.has(name)) return true;
    if (LAUNCH_ONLY_FLAGS.has(name)) continue;
    if (VALUE_FLAGS.has(name) || VALUE_PREFIXES.some(prefix => a.startsWith(prefix))) {
      if (!a.includes("=") && argv[i + 1] && !argv[i + 1]!.startsWith("-")) i++;
      continue;
    }
    if (OPTIONAL_UUID_FLAGS.has(name)) {
      if (argv[i + 1] && UUID_REGEX.test(argv[i + 1]!)) i++;
      continue;
    }
    break;
  }
  return false;
}
export async function dispatch(argv: string[], ctx: DispatchContext): Promise<number> {
  const first = argv[0];
  if (process.env.JEO_MESSENGER_SESSION_KEY && first !== "launch") {
    throw new Error("SANDBOX_REQUIRED: messenger workers may only enter the sandboxed launch command");
  }

  if (first === "--version" || first === "-v") {
    console.log(`${ctx.appName} v${ctx.version}`);
    return 0;
  }
  if (first === "--help" || first === "-h") {
    console.log(renderHelp(ctx));
    return 0;
  }
  if (leadingGlobalFlag(argv, ["--version", "-v"])) {
    console.log(`${ctx.appName} v${ctx.version}`);
    return 0;
  }
  if (leadingGlobalFlag(argv, ["--help", "-h"])) {
    console.log(renderHelp(ctx));
    return 0;
  }
  // Bare invocation or a leading global flag (e.g. `jeo`, `jeo --tmux`,
  // `jeo --tmux --worktree <path>`) routes to the interactive agent.
  if (!first || first.startsWith("-")) {
    const run = await findCommand("launch")!.loader();
    await run(argv);
    return 0;
  }

  const spec = findCommand(first);
  if (!spec) {
    console.log(`Unknown command: ${first}`);
    const near = suggestCommands(first);
    if (near.length) console.log(`Did you mean: ${near.join(", ")}?`);
    console.log(renderHelp(ctx));
    return 1;
  }

  // Per-command help: `jeo <cmd> --help`.
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(renderCommandHelp(spec, ctx));
    return 0;
  }

  const run = await spec.loader();
  await run(rest);
  return 0;
}
