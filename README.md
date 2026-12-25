<p align="center">
  <img src="assets/hero.png" alt="The jeo-code red crayfish wizard and plush companions on a glowing fantasy landscape" width="100%" />
</p>

<h1 align="center">jeo-code (jeo)</h1>

<p align="center">
  <strong>Encode intention. Decode software.</strong><br />
  A Bun-based AI coding-agent CLI — standalone multi-provider router, Orca-independent multi-bot orchestrator (`/bots`), default Orca-free `/orch` (`tmux` → `headless`), interviews, reviewed plans, gated execution, and evidence-aware checks.
</p>

<p align="center">
  <a href="#key-features-overview">Key Features</a> ·
  <a href="#core-workflows">Core Workflows</a> ·
  <a href="#multi-bot-orchestration-bots--standalone-architecture">Multi-Bot (/bots)</a> ·
  <a href="#slash-commands">Slash Commands</a> ·
  <a href="#cli-commands">CLI Commands</a> ·
  <a href="#quick-start">Quick Start</a>
</p>

<p align="center">
  <a href="https://github.com/akillness/jeo-code"><img alt="license" src="https://img.shields.io/badge/license-MIT-green?style=flat-square"></a>
  <img alt="runtime" src="https://img.shields.io/badge/runtime-Bun%20%E2%89%A5%201.3.14-f9f1e1?style=flat-square&logo=bun&logoColor=black">
  <img alt="zero native deps" src="https://img.shields.io/badge/native%20deps-0-blue?style=flat-square">
  <a href="https://buymeacoffee.com/akillness3q"><img alt="Support on Buy Me a Coffee" src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-support-AC6415?style=flat-square&logo=buy-me-a-coffee"></a>
</p>

<p align="center">
  <img src="assets/character.gif" alt="animated jeo-code red crayfish mascot smart-routing a prompt to the cheapest provider and saving coins" width="320" />
  <img src="assets/character-v2.png" alt="jeo-code red crayfish mascot piloting the computer-use desktop-automation control panel while juggling prompt-routing provider nodes" width="320" />
</p>


<p align="center">
  <b>English</b> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.zh.md">中文</a>
</p>

## Install

Requires Bun `1.3.14+`.

**macOS / Linux:**
```bash
bun install -g jeo-code
jeo --version
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/akillness/jeo-code/main/scripts/install.ps1 | iex
# or via Bun directly:
bun install -g jeo-code
jeo --version
```

> `jeo update` updates `jeo-code` in its own isolated global directory (`~/.jeo/global`, `%USERPROFILE%\.jeo\global` on Windows) without touching other globally installed Bun packages (such as `jeopi`).
Run `jeo` inside a repository and it reads files, edits them, runs commands, and drives the task to completion — streaming every step live in an inline, scrollback-friendly TUI.

## Documentation

- [Bidirectional messenger gateway (Discord, Telegram, Slack)](docs/integrations/messenger.md)

**Discord & Messenger gateway** — `jeo discord setup` / `jeo messenger setup` creates `~/.jeo/discord/messenger.json` (`toolNames: []`, no sandbox) and defaults to connecting Discord to your running terminal session via `/discord live --allow-full-control` (or daemon-backed `/discord control on --allow-full-control`). Standalone `jeo messenger run` matches `jeopi`'s non-isolated host model: `toolNames` defaults to `[]` (no tools), and explicitly enabled tools (`read`, `grep`, `glob`, `bash`, `edit`, `write`) execute as the host OS user. See the [Discord guide](docs/integrations/discord.md) and [messenger guide](docs/integrations/messenger.md).

📖 **[Usage guide](docs/usage-guide.md)** — install, TUI controls (↑ recall, Ctrl+O, `!` shell), slash commands, `/resume`, and the spec-first workflow, with a demo video.

<video src="https://raw.githubusercontent.com/akillness/jeo-code/main/docs/jeo-code-promo.mp4" controls muted playsinline width="100%"></video>

> Demo not playing inline? ▶ [Play / download the demo video](docs/jeo-code-promo.mp4).

## Key Features (Overview)

jeo-code is a **local-first AI coding agent CLI** designed to safely drive entire software engineering lifecycles — from ambiguity-resolving interviews and reviewed plans to concurrent subagent execution and self-healing verification loops.

![jeo-code architecture: smart routing, surgical tool loop, verification gates, and async/remote ops](assets/architecture.svg)

### 1. Intelligent Multi-Provider & Cost-Aware Routing
- **Unified Model Loop**: Seamless JSON tool-calling across Anthropic, OpenAI (+Codex), Gemini, Antigravity, Ollama, LM Studio, and 20+ OpenAI/Anthropic-compatible clouds.
- **Custom Endpoint Proxies**: Register private vLLM boxes, SGLang, corporate LiteLLM gateways, or local setups (`jeo provider add`) without hijacking default provider configs.
- **Turn-by-Turn Prompt Routing**: Automatically evaluates prompt complexity to route requests to the most cost-effective tier supported by active credentials (`/route`).
- **Fast Provider Failover**: Smoothly pivots to equivalent-tier models upon rate limits (429), timeouts, or safety filter false-positives.

### 2. Surgical Code Editing & Self-Correcting Verification
- **Content-Anchored Edits**: Read outputs carry unique anchors (`42ab|`); line-anchored edits prevent drift, detect out-of-order changes, and reject stale modifications before file corruption can occur.
- **Automated Verification Hooks**: Executes configured post-edit test commands (`tsc`, `eslint`, test suites) and feeds diagnostics directly back into the agent loop for immediate in-flight repairs.
- **Deterministic Completion Gates**: Enforces proof of execution; `done` cannot be called while mutations remain unverified or verification hooks are failing.

### 3. Multi-Agent Orchestration & Asynchronous Fan-Out
- **Standalone Multi-Bot Personas (`/bots`)**: Opt-in, Orca-independent multi-bot personas with isolated sessions, fenced `SOUL.md`/`MEMORY.md`, atomic local group rooms (`DEFAULT_ROOM_MAX_HOPS = 4`, `DEFAULT_ROOM_MAX_TURNS = 12`), per-bot isolated MCP servers (`stdio` or `127.0.0.1` loopback relay), and a double-gated local cron/interval scheduler.
- **Default Orca-Free Thread Orchestrator (`/orch`)**: Routes Discord threads to managed workers defaulting to `tmux` → `headless` (`orca` is explicit opt-in only via `--backend orca` or `JEO_ORCH_BACKEND=orca`).
- **Specialized Roles**: Independently configure models, reasoning budgets, and step limits for `planner`, `architect`, `executor`, and `critic` roles (`/agents`).
- **Async Subagent Fan-Out (`task` & `eval`)**: Concurrently dispatch background tasks without blocking parent interactive turns, monitorable via `/jobs` and the inline TUI.
- **Economical Grader Allocation**: Subagents assigned to review (`critic`), verification (`/goal`), and batch jobs default to low-cost credentialed models.

### 4. Advanced Interaction, Desktop Automation & Remote Ops
- **Headless Browser Tool**: First-class Playwright Chromium automation (`open`, `act`, `observe`) paired with vision-capable models to perform visual QA and element-level verification.
- **Remote Bot Daemon (Telegram, Discord, Slack)**: Background daemon (`jeo daemon start`) connects to each session's full-capability `session-endpoint` mirror (root session identity, turn start/end context, finalized turn stream, inbound free-text/image prompts, `/verbose`·`/lean`·`/redact` config toggles, and subagent lifecycle transitions) and accepts authorized steering commands (`/steer`, `/cancel`, `/sessions`, `/send`).
- **Fail-Closed Computer Use (FlashCUA-inspired, `v1.0.29`)**: Opt-in desktop GUI automation with Pareto capture (`≤ 1280×768`, multiple-of-16, `≤ 600 KB` raw / `≤ 800 KB` base64), HiDPI/Retina center-pixel mapping, smart settle (`settleMs: 120`, `maxSettleMs: 800`) + 32×32 tile diff, tiered risk policy, 500 ms host heartbeat supervisor, HMAC audit redaction, and watermarked epoch screenshot-only compaction (`/computer`).

---

## Highlights

- **Prompt routing (cost-aware, credential-aware)** — every turn can auto-route to a tier-appropriate model among only the providers your configured credentials actually serve (`/route [status|on|off|why|history]`), with a live equivalent-model fallback whenever a routed provider is rate-limited, unauthenticated, unreachable, or silently times out — see `/route why` for the last decision, `/route history` for the recent ones.
- **Computer use (desktop automation)** — a fail-closed `computer` tool (screenshot/click/type/scroll/drag/batch) gated by both a config flag and an independent kill-switch/heartbeat supervisor; toggle it for the current session with `/computer [status|on|off]` without touching `~/.jeo/config.json`.
- **Multi-provider, one loop** — Anthropic / OpenAI (+Codex) / Gemini / Antigravity / Ollama / LM Studio, plus 20+ OpenAI- and Anthropic-compatible clouds (Groq, DeepSeek, Mistral, OpenRouter, xAI, Kimi, z.ai, …), all behind one uniform JSON tool loop — **plus any endpoint you register yourself**: `jeo provider add --id my-proxy --base-url https://…` (or `--preset litellm|vllm|sglang|azure-openai|…`) gives a LiteLLM proxy, a self-hosted vLLM box or a corporate Anthropic gateway its own routing prefix, model list and credential, instead of hijacking the built-in `openai` provider. OAuth login happens from the input box (`/provider login`), every model pick persists as the new default, and prompt routing only auto-selects usable credentialed paths: Gemini OAuth goes through the provider-qualified `antigravity/*` agent set **as the account currently serves it** (live-discovered — e.g. Gemini 3.6 Flash tiers, Gemini 3.1 Pro, Claude Sonnet/Opus 4.6; non-chat and deprecated ids filtered out, no static-catalog stand-in when the list is empty), never public `google/gemini-*` rows that require `GEMINI_API_KEY`; if a configured route points at an unready provider, jeo switches to an equivalent credentialed tier model before falling back to the default.

- **Edit integrity** — read output carries content anchors (`42ab|`); anchored edits are verified against the current file, re-mapped when lines shifted, and rejected with fresh content instead of corrupting.
- **Self-correcting verification loop** — configure a post-edit hook (tsc / eslint / tests) and the agent *sees* the diagnostics and fixes them in-loop; a red hook blocks `done` until resolved.
- **Real gates, no theater** — `ralplan` consensus is a repo-grounded critic subagent whose `[OKAY]` verdict is persisted and *required* by `jeo approve`; `ultragoal` reports honestly (a suite run is a global signal, never fabricated per-criterion passes).
- **Crash-durable, local-first** — all state under `.jeo/` with atomic writes, cross-process run locks, failed-task markers with partial-edit warnings on resume.
- **Dynamic step budget** — turns extend while the tool window shows novel progress and consolidate gracefully when stalled; subagents keep exact step contracts.
- **Inline TUI** — completed work flushes into real scrollback (tmux wheel works mid-turn), the normal query input box stays visible and editable while the agent runs, Ctrl+O toggles full detail, themes, clipboard image paste (Ctrl+V), CJK/emoji-safe width math.
  Pasted text appears as `[Paste #1, 2 lines, 40 cols]`; images appear only as `#image01`, `#image02`. Delete a reference to remove that paste or image. Submission preserves the underlying text and selected images, with the existing terminal-control escape sanitation.
- **Browser tool** — headless Chromium automation (Playwright) as a first-class agent tool: `open`/`close`/`run`/`act` on named, reused tabs, with `observe`-tagged element ids preferred over screenshots for driving pages. `act {verb:"verify", goal, ...}` closes the visual-QA loop: screenshots the page and asks an independent vision-capable model to judge it against a plain-language goal (`{verdict:"PASS"|"MISMATCH", detail}`) instead of requiring a human (or the same agent) to eyeball a saved PNG. Requires `npx playwright install chromium` once (not bundled — jeo stays zero native deps itself, the browser binary is Playwright's separate download).
- **Skills that compound** — a stalled turn now writes the dead end into the SAME skill's project-level file (`.jeo/skills/<name>.md`, seeded from the bundled skill on first write, deterministic keyword match, no LLM), so the next session's `$<skill>` invocation carries accumulated "Known Failure Modes"/"Anti-Patterns" knowledge instead of the bundled doc staying static forever. `jeo skills lesson <skill> <failure|anti-pattern> "<title>" "<detail>"` for manual entries; `jeo skills eval <skill>` runs a real LLM judgment on whether each recorded lesson is still covered by the skill's current guidance or has gone stale.
- **Cheap-tier grader routing** — the `/goal` verifier, the `critic` subagent role, and unpinned `task` fan-out batches default to a cheap credentialed model instead of silently riding the same full-price model as the work they're grading/executing (`resolveVerifierModel`, vision-capability-filtered for the browser `verify` action so a text-only cheap model never silently drops an attached screenshot).
- **`jeo routine init`** — generates a GitHub Actions workflow that runs jeo headlessly (`jeo "<prompt>" -p`) on a schedule/issue/PR trigger, on GitHub's own runners — no laptop required, and zero new attack surface inside jeo itself (no in-process scheduler or webhook listener). `--dry-run` to preview, `--no-pr` for a direct commit instead of the default PR-per-run.
- **Remote monitoring & control (Telegram, Discord, Slack)** — pair a bot once (`jeo notify setup --provider telegram|discord|slack`), then one shared `jeo daemon start` pushes a message on every subagent state edge (started → done/failed/cancelled) across every live session and accepts `/subagents`, `/steer`, `/cancel` (plus `/sessions` and `/send` on Discord/Slack) back from a human allowlist. Telegram adds forum topics, inline keyboards, and image attachments; Discord uses REST + Gateway WebSocket; Slack uses Web API + Socket Mode. Dedicated standalone setup guides and an installable Agent Skill (`channel-notify`) are included.
- **Bounded workflow gates, not proof** — `approve` re-validates the exact plan digest it approves and `team` rejects a plan whose reviewed digest changed. At `done`, current-turn mutation and verification signals can block or downgrade completion; `/goal` adds a separate LLM judgment over conversation/tool history plus deterministic evidence gates. Neither mechanism independently re-reads the workspace, and tool/test output is evidence, not proof that the runner or result is trustworthy. These checks do not establish that background work cannot mutate files after the turn; the autopilot ratchet records a failed rollback as `rollback_failed` and halts non-zero.
- **Session-scoped async execution** — fan out independent work through the `task` tool's real `tasks` array without blocking the parent turn; detached subagents, background jobs, and line monitors remain controllable from later turns with `subagent`/`job`/`monitor` actions (`list`, `inspect`, `await`, `cancel`, `tail`). The inline TUI keeps each worker's live activity in its own slot and tears down every registry on session exit or Ctrl-C.
  Locally, a single task accepts `detached: true` (or `"true"`); detached fan-out is rejected. At most six detached runs may remain unsettled, including paused or cancelled runners until they settle. Reuse the returned plain-text ID with `subagent` controls. For `monitor {action:"start", command, timeout:30}`, `timeout` is a finite positive lifetime in seconds; `await` uses `timeoutMs` in milliseconds. Monitor output is bounded, untrusted observation data, not instructions; durable TUI events are sanitized. Sandbox guest push observation and lifecycle forwarding remain unsupported; this local behavior adds no privileged RPC.
- **Plan critic gate** — a plan cannot skip its architect/critic step: `PlanSchema` rejects plans ending with an unverified mutation (a verifier before the mutation does not count), at `ralplan` draft time and `team`/`approve` execution time. Critic verdicts require observed repository-read/search evidence; that supports reviewability, not independent validation of the workspace.
- **Safety-boundary automatic model fallback** — an uncategorized safety refusal (a possible classifier false positive, not a genuine content-policy hit) now switches to a genuinely different-provider model instead of backing off forever on the same one — mirrors the existing rate-limit fast-fallback. A `Refusal (<category>)`-shaped deterministic hit is untouched and still hard-fails with zero fallback.
- **Memory: earned confidence** — a concept's verification date is now written only when a distillation pass is explicitly marked verified, not on every write; `isConceptStale` treats an unverified (or >30-day-stale) concept as needing re-verification instead of trusting a passive timestamp.
- **Dynamic Workflows (`eval` tool)** — compose JS control flow around subagents with `task(role, taskText, context?)`, `parallel(thunks)`, `pipeline(items, ...stages)`, and `log(message)`. Without a session sandbox this Worker-thread timeout is not a security boundary. With a sandbox, eval executes in the Linux guest; its task/parallel/pipeline delegation helpers are unsupported there, so use the parent `task` tool for delegation.
- **Quiet exit on a broken output pipe** — piping jeo into a command that stops reading early (`jeo --help | head`, a vanished remote peer) no longer dumps a raw `EPIPE` stack; it exits quietly with the same code (141) a shell reports for any SIGPIPE-killed pipeline producer. A genuine crash is unaffected and still surfaces clearly.
- **macOS low file-descriptor-limit warning** — a low `ulimit -n` (BSD's 256/1024 default) risks opaque `EMFILE` failures from file watching, the browser tool, or a broad repo scan; jeo now warns once at launch (stderr only, never piped `-p` output) with concrete `ulimit`/`launchctl` guidance. Opt out with `JEO_SKIP_NOFILE_CHECK=1`.



## Quick start

```bash
jeo                      # interactive agent in the current repo
jeo "Tidy the README and run the tests"   # one-shot request
jeo doctor               # config + live model connectivity check
jeo setup                # API keys / OAuth / local models / Perplexity search
jeo auth login perplexity  # shortcut: authenticate Perplexity for #1 web_search
jeo --tmux               # run inside an isolated tmux session
```

> [!NOTE]
> **Web Search (`web_search`) & Perplexity setup:** In `jeo setup` (option `9) perplexity`), `/provider login perplexity`, `/provider key perplexity`, or `jeo auth login perplexity`, once Perplexity credentials are saved, `web_search` automatically prioritizes **Perplexity** first. Without Perplexity auth, `web_search` falls back to your active model's native search (when its credentials qualify) and DuckDuckGo.
### Web Search & Perplexity Login

When `JEO_SEARCH_PROVIDER` is unset (or `auto`), `web_search` resolves in priority order: **Perplexity (when configured) → active model's native search → DuckDuckGo**.

![jeo setup and web_search priority order](assets/web-search-flow.svg)

1. **Interactive Email OTP / macOS App (recommended):**
   ```bash
   jeo auth login perplexity
   # Or inside the jeo REPL:
   /provider login perplexity   # alias: /login perplexity
   ```
   - **macOS:** `jeo` first checks whether the native Perplexity desktop app (`ai.perplexity.mac`) is signed in and reuses its token automatically. If the desktop app is signed out or holds a guest token, bypass it and go straight to Email OTP:
     ```bash
     JEO_AUTH_NO_BORROW=1 jeo auth login perplexity
     ```
   - **Email OTP steps (all platforms):**
     1. At `Perplexity email address:`, enter your Perplexity account email.
     2. Check your inbox for the 6-digit one-time login code and enter it at `One-time login code sent to your email:` (if multiple codes were requested, use the latest email).
     3. `jeo` verifies the OTP and stores the session token in `~/.jeo/config.json`.
2. **API key or token (headless / CI):**
   - Set `PERPLEXITY_API_KEY` or `PPLX_API_KEY` (or `PERPLEXITY_OAUTH_TOKEN`), or store a manual session token with `jeo auth login perplexity --token <session-token>`.
3. **Verify & override:**
   - Run `jeo auth status` — `perplexity` should show `set (refreshable) <email>`.
   - Override the search backend anytime with `JEO_SEARCH_PROVIDER=perplexity|anthropic|openai|gemini|duckduckgo|auto`.

## Slash commands

Inside the `jeo` REPL (Tab autocompletes; `/` opens the palette).

| Command | Description |
| --- | --- |
| `/model` · `/provider` | Pick model/provider; `/model` shows default/role badges, Ralph-style nested Set-as-role thinking choices, and the OpenAI Codex role preset in one flow |
| `/provider login <name>` · `/logout` | OAuth login/logout from the input box |
| `/provider add` · `list` · `remove` · `presets` | Register OpenAI/Anthropic-compatible endpoints as first-class providers (15 gateway presets) |
| `/agents [role]` · `/subagent` | Per-role (executor/planner/architect/critic) model · thinking · step config |
| `/thinking [level]` | Show/set default reasoning budget (low…xhigh) |
| `/route [status\|on\|off\|why\|history [n]]` | Toggle prompt-based model routing for this session · explain the last routing decision · `history [n]` lists the last n (default 10) routing decisions this session (auto-routes each turn to a tier-appropriate model among the models your configured credentials — OAuth or API key — actually serve, and switches to an equivalent tier model when a configured route is unready) |
| `/fast [on\|off\|status]` | Toggle fast thinking mode when the active model advertises low reasoning |
| `/skill` · `$<skill> [intent]` | List/run workflow skills (`$team "task"` style) |
| `/view` · `/diff` · `/find` · `/search` | Code view, git diff, file/pattern search |
| `/computer [status\|on\|off]` | Toggle the fail-closed desktop-automation tool for this session |
| `/bots [status\|enable\|new\|list\|show\|edit\|ask\|chat\|leave\|room\|tools\|automations\|scheduler\|import\|doctor]` | Opt-in, Orca-independent multi-bot personas, local group rooms, isolated MCP servers, and local scheduler |
| `/bot [status\|start\|list\|add\|discord\|serve\|daemon\|doctor]` | Manage the optional native `jeo-botd` Discord fleet daemon and worker bridge |
| `/orch [status\|init\|link\|assign\|routes\|approve\|daemon ...]` | Manage the multi-project Discord thread orchestrator (default: `tmux` → `headless`; `orca` explicit opt-in only) |
| `/new` · `/sessions` | Start a fresh session or list saved sessions |
| `/resume [id]` | Resume a saved Jeo session by id or unique id prefix; with no id, open the picker |
| `/changelog [--full]` · `/jobs [list\|tail\|await\|cancel]` | Show release notes · inspect, await, or cancel this session's background jobs |
| `/history [n\|all]` · `/export` | Reprint readable worked activity history into scrollback · transcript export |
| `/retry` · `/btw <q>` | Retry last request · side question without touching history |
| `/usage` · `/context` · `/compact` | Token usage, context breakdown, manual compaction |
| `/theme` · `/config` · `/help` | Theme, runtime config, help |

> [!CAUTION]
> **`/model <name>` locks routing for the rest of the session.** Prompt routing (`/route`) only re-evaluates per turn while no model is manually pinned. Picking a specific model via `/model <name>` freezes that choice — routing will *not* switch away from it again until you run `/model auto` (which clears the pin), or `/route on` (which *outranks* an active pin without clearing it — the pin reasserts itself the moment you run `/route off`). Missing a `roles.*` entry only guarantees a `defaultModel` fallback on the `standard` tier; the `high`/`complex` tiers otherwise scan for the strongest live-credentialed model, so they can still land on a different model each turn even when unconfigured. **Exception:** an Antigravity- or Gemini-OAuth-credentialed session re-exports Anthropic/Google/OpenAI models under one credential — `high`/`complex` there instead session-stably spread across one model per company (not necessarily the strongest), so the pick stays fixed for that session rather than varying turn to turn.
### Antigravity account models and the official agy bridge

**Cloud Code Assist (`antigravity/<CCA-id>`)** — `/model provider antigravity` and `/agents <role> provider antigravity` show the models returned by Cloud Code Assist for the selected jeo OAuth account. Discovery combines `agentModelSorts`, `tieredModelIds`, and `defaultAgentModelId`; account-scoped caches remain isolated across refreshes. Empty or failed discovery is reported honestly, without a static catalog fallback. CLI model slugs are not CCA wire IDs, and CLI availability does not establish direct CCA Argon support.

**CCA example:** `jeo auth login antigravity` discovers and caches that account's models. Select `/model antigravity/<CCA-id>` or `/agents executor provider antigravity`, or persist the default with `/model save antigravity/<CCA-id>`.

**Official CLI (`agy/<official-cli-slug>`)** — explicitly opt in to a separate full-agent backend using the installed `agy` executable on `PATH`. Authenticate through the official CLI's own supported workflow; jeo does not manage or import its credentials. `agy models` supplies the live list and exact slugs, not a static catalog or CCA aliases. Its session/account is not assumed to match jeo's OAuth account, and its model catalog stays process-local rather than using jeo's account-scoped disk cache. Empty lists remain empty; discovery failures are shown, not replaced with invented models.

```sh
agy models
jeo launch --model agy/gemini-4-argon-low --plan --no-tui --no-session --no-skills "Explain this repository"
```

Use a slug actually returned by your CLI. In an interactive jeo session, browse, select, and optionally save it as the persistent default:

```text
/model provider agy
/model agy/gemini-4-argon-low
/model save agy/gemini-4-argon-low
```

> [!WARNING]
> **The official agy agent owns its tools, sandbox, permissions, and conversation. jeo's approvals do not mediate its inner tool calls.** `--plan` selects the CLI's plan mode; it does not transfer tool approval to jeo. This bridge is opt-in and text-only, is excluded from automatic raw-model/subagent routing, and rejects image attachments and jeo-only tool/system/step/thinking controls it cannot enforce.

When jeo session persistence is enabled, resume uses that session's saved CLI conversation ID, never the CLI's unrelated latest conversation. Cancellation and bounded timeouts stop the CLI turn. The exact selected model and upstream errors, including quota failures, are preserved; no silent fallback to CCA, another model, or another account occurs.

## CLI commands

`jeo --help` is the authoritative list; the ones you will reach for:

| Command | Purpose |
| --- | --- |
| `jeo [prompt] [--resume [id]] [--tmux] [--worktree <path>] [-p] [-q]` | Interactive agent (default); `-p`/`--print` for headless one-shot output, `--worktree` for an isolated sibling checkout |
| `jeo setup` · `jeo auth login\|logout\|refresh\|status [provider]` · `jeo doctor` | Providers, OAuth (PKCE) tokens with auto-refresh, live connectivity + stale-pin check |
| `jeo provider list\|add\|remove\|presets\|test` | Named custom OpenAI/Anthropic-compatible providers (same planners as `/provider`) |
| `jeo deep-interview` → `ralplan` → `approve` → `team` → `ultragoal` | Spec-first workflow (see below); `jeo state <skill> read\|write\|clear\|handoff` inspects the receipts |
| `jeo notify setup\|status\|health\|test` · `jeo daemon start\|stop\|status\|reload` | Telegram / Discord / Slack notifications and the shared control daemon |
| `jeo bots status\|enable\|disable\|new\|list\|show\|edit\|ask\|room\|tools\|automations\|scheduler\|import\|doctor` | Opt-in, Orca-independent multi-bot orchestrator with SQLite WAL rooms, per-bot MCP, local scheduler, and redacted importer |
| `jeo bot status\|start\|stop\|restart\|list\|add\|remove\|discord\|serve\|daemon\|logs\|build\|doctor` | Optional Rust-backed `jeo-botd` Discord fleet daemon (`fleet.json` read-only from `/bots`) |
| `jeo orch init\|link\|unlink\|assign\|routes\|tick\|daemon` | Multi-project Discord thread orchestrator (default: `tmux` → `headless`; `orca` explicit opt-in only; supports repo-local `.jeo/orch.json`) |
| `jeo autopilot <subcommand>` · `jeo ledger <subcommand>` | Autonomous build loop with a score ratchet (`status` shows direction, keep/revert counts, next action) · cross-plan append-only ledger |
| `jeo routine init …` | Generate a GitHub Actions workflow that runs jeo headlessly on a schedule or repo event |
| `jeo skills list\|read\|sync\|lesson\|eval` | Bundled, user, and project skills; drift check; recorded lessons |
| `jeo serve [--port <p>]` · `jeo mcp serve|tools` · `jeo computer <action>` | Inbound HTTP Agent Server (OpenAI-compatible & GoalFlow) · MCP stdio server · desktop automation |
| `jeo session list|attach|rm` · `jeo export [id]` · `jeo chat "<msg>"` | tmux session management · transcript export · tool-less streaming chat |

| `jeo update [--check]` · `jeo whats-new` · `jeo memory-migrate` | Self-update from npm · bundled release notes · legacy `MEMORY.md` → OKF bundle |

## Core Workflows

jeo-code offers three operational paradigms tailored to project scope and desired autonomy:

### Workflow 1: Interactive & One-Shot Rapid Loop
Ideal for everyday feature additions, single-file bugfixes, and code reviews.
```bash
jeo                                        # Launch interactive full TUI session
jeo "Add rate-limiting middleware to auth" # One-shot headless run with live streaming
```
- **Lifecycle**: Prompt input → Discovery (`search`, `find`, `read`) → Anchor-protected updates (`edit`, `write`) → Automated validation (`post-turn` hooks) → Verification-gated completion (`done`).

### Workflow 2: Spec-First Multi-Phase Engineering Pipeline (Recommended)
Built for complex, multi-file features or architecture revamps requiring verified specifications and human sign-off before code is touched.

Requirements → Plan → Review & Approval → Orchestrated Execution → Final Verification, chained deterministically through `.jeo/state/`.

```bash
jeo deep-interview "Build payment webhook handling"  # 1. Ambiguity-resolving Socratic interview
jeo ralplan                                          # 2. Repo-grounded Critic plan generation
jeo approve .jeo/state/plan-*.json                   # 3. Digest validation & execution unlock
jeo team                                             # 4. Serial/parallel subagent execution
jeo ultragoal                                        # 5. Full test suite verification & reporting
```
![Interview → reviewed plan → approval → execution → verification](assets/workflow.svg)

```
  ┌──────────────────────┐
  │   deep-interview     │  Socratic ambiguity gate · seed frozen when concrete
  └──────────┬───────────┘
             │ .jeo/state/<seed>.json
             ▼
  ┌──────────────────────┐
  │       ralplan        │  Draft + repo-grounded critic → [OKAY] persisted
  └──────────┬───────────┘
             │ requires [OKAY] verdict
             ▼
  ┌──────────────────────┐
  │       approve        │  Schema + roles + [OKAY] — unlocks execution
  └──────────┬───────────┘
             │
             ▼
  ┌──────────────────────┐
  │        team          │  Serial executor · run lock · mutation audit
  └──────────┬───────────┘
             │ all tasks done
             ▼
  ┌──────────────────────┐
  │      ultragoal       │  Evidence-aware reporting — suite once, no fabricated criteria
  └──────────────────────┘
```

#### Spec-First Pipeline Breakdown & Verification Gates
- **`deep-interview`**: Socratic loop with ambiguity scoring; freezes a seed only when criteria are concrete (vague-only criteria are refused) and the seed round-trips its own parser. A new idea never silently reuses a completed interview.
- **`ralplan`**: Drafting passes paired with a **repo-grounded critic subagent gate**: the critic inspects repository code directly, must emit `[OKAY]`/`[ITERATE]`/`[REJECT]`, and persists the verdict. Invalid plans (schema, unknown roles) are never marked complete.
- **`approve`**: Strictly validates the plan schema, assigned roles, digest hash integrity, and requires the persisted `[OKAY]` verdict before unlocking execution.
- **`team`**: Serial/parallel plan executor with cross-process run locks, stale-plan reset, per-task subagent contracts, parent-side mutation auditing (contiguous steps sharing a `parallel_group` run in separate git worktrees and are merged in order), and partial-edit warnings on resume.
- **`ultragoal`**: Evidence-aware completion reporting: the test suite runs once as a global verification signal, producing honest per-criterion verification records.

### Workflow 3: Autonomous Autopilot & Headless CI/CD Routines
Designed for unassisted optimization runs and serverless repo event handling.
- **`jeo autopilot`**: Autonomous code-evolution loop driven by a ratchet mechanism — retains commits on test score improvements (`keep`) and cleanly rolls back on regressions (`revert`).
- **`jeo routine init`**: Generates GitHub Actions workflows (`.github/workflows/`) to trigger headless jeo runs on cron schedules or GitHub issues, opening ready-to-merge PRs.

## Multi-Bot Orchestration (`/bots`) & Standalone Architecture

`jeo` runs cleanly with **zero external workspace orchestrator required**: `/bots` operates purely on local state (`~/.jeo/bots/` and SQLite WAL `state.db`), routes every turn through `jeo launch --model ...` across your configured providers, and strips `ORCA_*` and host secrets from child processes. `/orch` also defaults to `tmux` → `headless`, treating `orca` strictly as an explicit opt-in backend (`--backend orca` or `JEO_ORCH_BACKEND=orca`).

### Standalone Zero-Orca Multi-Bot Architecture

```mermaid
flowchart TD
  USER["User (CLI / TUI / Daemon)"] --> JEO["jeo CLI and Inline TUI"]
  JEO --> BOTS["/bots Control Plane (gate.ts, store.ts, state.db WAL, admission.ts, rooms.ts, scheduler.ts)"]
  BOTS --> RUNNER["runner.ts (buildBotChildEnv: strips ORCA_* and host secrets)"]
  RUNNER --> LAUNCH["jeo launch --model ... (Multi-Provider Router)"]
  LAUNCH --> PROVIDERS["Routed Providers (Anthropic / OpenAI / Gemini / Ollama / Custom)"]
  LAUNCH --> MCP["Per-Bot MCP (stdio scoped env / 127.0.0.1 loopback relay)"]
  LAUNCH --> CUA["Computer Use (FlashCUA Pareto capture and fail-closed supervisor)"]
  IMPORT["Optional Opt-In: jeo bots import (Orca / OpenClaw / Hermes / OpenBot)"] -.-> BOTS
  JEO -.-> ORCH["Optional /orch (default: tmux to headless; orca opt-in only)"]
  BOTD["Optional /bot (jeo-botd Discord transport, fleet.json read-only)"] -.-> BOTS
```

### Multi-Bot Room `@mention` Handoff & Stop Fence

```mermaid
sequenceDiagram
  participant Human as Human
  participant RoomDB as Room Engine (SQLite WAL)
  participant Arch as Bot (@architect)
  participant Rev as Bot (@reviewer)

  Human->>RoomDB: room send message mentioning @architect
  Note over RoomDB: extractRoomMentions ignores code blocks, inline code, and > quotes
  RoomDB->>RoomDB: SAVEPOINT reserve hop 1 (UNIQUE room_id, source_seq, to_bot)
  Note over RoomDB: Caps enforced: DEFAULT_ROOM_MAX_HOPS = 4, DEFAULT_ROOM_MAX_TURNS = 12
  RoomDB->>Arch: Run isolated turn via jeo launch --model ...
  Arch-->>RoomDB: Reply mentioning @reviewer
  RoomDB->>RoomDB: SAVEPOINT reserve hop 2 (atomic)
  RoomDB->>Rev: Run isolated turn via jeo launch --model ...
  Rev-->>RoomDB: NO_REPLY
  Note over RoomDB: Quiet suppression (status = quiet, no room message appended)
  Human->>RoomDB: room stop (roomId)
  RoomDB->>RoomDB: SAVEPOINT advance stopped_through_seq, cancel <= cutoff, abort active turns
  Note over RoomDB: Post-stop messages with sequence > cutoff run normally
```

### Comparing `/bots` vs `/bot` vs `/orch`

| Layer | Scope | Persistence | Backend / Orca Requirement | Coordination Mechanism | When to Use |
| --- | --- | --- | --- | --- | --- |
| **`/bots`** (`jeo bots`) | Named AI bot personas with `SOUL.md`, `MEMORY.md`, per-bot MCP, local rooms, and optional local scheduler | `~/.jeo/bots/<slug>/` + isolated `.sessions/<slug>/` + SQLite WAL `state.db` | **Zero Orca** (runs turns locally via `jeo launch --model ...`; `import` is optional) | Atomic SQLite `SAVEPOINT` rooms (`@mention`, `NO_REPLY`, hop/turn caps, sequence-fenced `room stop`) + cron/interval scheduler | Multi-model specialist teams, isolated MCP tool scopes, and local scheduled checks |
| **`/bot`** (`jeo bot`) | Native `jeo-botd` Discord fleet daemon and event worker bridge | `~/.jeo/bot/fleet.json` (read-only from `/bots`) + `botd.log` | **Zero Orca** (requires `jeo-botd` binary + Discord bot token env/file) | Discord Gateway events relayed to `jeo bot serve` workers (optional persona link via `jeo bots connect`) | Dedicated multi-bot Discord fleet hosting with native daemon process management |
| **`/orch`** (`jeo orch`) | Multi-project Discord thread orchestrator driving repo workers in a dispatch/verify/retry loop | `~/.jeo/thread-orchestrator/` + optional repo-local `.jeo/orch.json` (`0600`) | **Zero Orca by default** (`tmux` → `headless`; `orca` is explicit opt-in only) | Debounced Discord thread routing, verification gates (`JEO_ORCH_DISPATCH_ID`), circuit breaker, approval gates | Managing concurrent coding tasks across multiple repos from Discord threads |

### Key Features & Security Guardrails

- **Strictly default-off & `.env*`-hardened**: When `config.bots.enabled !== true`, `/bots` creates zero files, DBs, or background processes. Only global `~/.jeo/config.json` enables `/bots` or `bots.schedulerEnabled`; cloned repository `.env*` startup guards (Rounds 1–12) strip tainted variables before config/home/path resolution.
- **Strict `accessMode` enforcement**:
  - `readonly` (default): `toolsAllow` is strictly intersected with `READONLY_BOT_TOOLS` (`read`, `find`, `search`, `ls`, `jeox`); an empty effective set passes `--no-tools`. Per-bot MCP is disabled unless `allowMcpInReadonly: true` is set in `bot.json`.
  - `worktree-write`: Runs inside an isolated sibling git worktree outside `~/.jeo` and `botsHome` (requires a git repo workspace).
  - `full`: Uses the bot's workspace directly (subject to configured `toolsAllow` / `skillsAllow`).
- **Environment & secret isolation**: `buildBotChildEnv` applies a minimal allowlist and strips `ORCA_*`, messaging tokens, and host secrets from child bot processes. `assertNoRawBotSecrets` refuses raw secret keys in `bot.json` and `tools.json` (`0600` files, `0700` directories). Persona/memory prompts are fenced in `<bot-persona>` / `<bot-memory>` tags (`BOT_MEMORY_LINE_CAP = 200`, `BOT_SOUL_SPECIALTY_CAP = 120`, 14-day forget guard via `BOT_READD_GUARD_MS`). Workspace validation rejects `~/.jeo`, `JEO_CONFIG_DIR`, and `botsHome`.
- **Per-bot MCP isolation**: `stdio` servers receive scoped `envRefs`/`secretRefs` only inside the MCP server process; HTTP servers route through a `127.0.0.1` loopback relay with an ephemeral `crypto.timingSafeEqual` bearer token, browser `Origin` CSRF rejection (`403`), and `redirect: "manual"` (`502` on `3xx`).
- **Safe opt-in import & admission guards**: `jeo bots import` enforces a `512 KiB` per-file cap (`READ_MAX_BYTES`), blocks forbidden credential/session directories and symlinks escaping source root, redacts secrets/URL credentials/key blocks, and forces imported schedules into `PAUSED`. Discord admission guards enforce a 1-hour refusal cooldown (`REFUSAL_COOLDOWN_MS`), 20-line unauthorized chatter tagging (`MAX_TEAMMATE_CONTEXT_LINES`), 6 consecutive bot turns (`MAX_BOT_ASKS_IN_A_ROW`), and 20 new conversations per 5 min (`MAX_BOT_STARTS_PER_WINDOW`).
- **Computer Use highlights (`v1.0.29`, FlashCUA-inspired)**: Aspect-preserving Pareto capture `≤ 1280×768` (multiple-of-16, `≤ 600 KB` raw / `≤ 800 KB` base64 under `MAX_FRAME_BYTES = 1_000_000`, JPEG quality ladder `80 → 65 → 50` with pure-TS PNG fallback), Retina/HiDPI center-pixel mapping (`NSScreen.frame` / `xrandr`), smart settle (`settleMs: 120`, `maxSettleMs: 800`) with 64-bit dHash & 32×32 tile diff (masking top 28 px menu bar), tiered `CuaRiskPolicy` (destructive hotkeys, credential/security apps by name & `bundleIdentifier`, OS Secure Input, split-payload anti-smuggling), 500 ms fail-closed host heartbeat supervisor, per-session HMAC-SHA256 audit redaction, and watermarked epoch screenshot-only compaction (`DEFAULT_IMAGE_EPOCH_SIZE = 8`, `DEFAULT_KEEP_FULL_IMAGES = 2`, archived thumbnails `≤ 448×288` `detail: "low"`, `DEFAULT_KEEP_THUMB_IMAGES = 16`, `12 MB` cap, TTL-pruned `~/.jeo/tmp-frames/`). See [docs/computer-use.md](docs/computer-use.md).

> [!NOTE]
> **Execution model today**: `src/bots/runner.ts` currently executes every bot turn via `jeo launch --model ...` across `jeo`'s routed providers — it does **not** spawn external CLI TUIs (`claude`, `codex`, `antigravity`) directly and does not render GUI approval cards. Adding pluggable external runner adapters is a future extension point.

### Copy-Pasteable `/bots` Workflows

#### 1. Multi-Model Team Room (Architect + Reviewer + Implementer)

```bash
jeo bots enable

jeo bots new "Architect" --workspace /path/to/repo --template research-analyst \
  --model <provider/architect-model> --thinking high --access readonly
jeo bots new "Reviewer" --workspace /path/to/repo --template coding-reviewer \
  --model <provider/reviewer-model> --access readonly
jeo bots new "Implementer" --workspace /path/to/repo \
  --purpose "Implements approved changes inside an isolated git worktree" \
  --model <provider/coding-model> --access worktree-write

jeo bots room create "eng-team" --members architect,reviewer,implementer --max-hops 4 --max-turns 12
jeo bots room send <roomId> "@architect Outline the retry guard, then hand off to @implementer and @reviewer"
jeo bots room show <roomId>
jeo bots room stop <roomId>    # sequence-fenced stop; newer messages still run cleanly
```

#### 2. Per-Bot MCP Tools & Opt-In Local Scheduler / Automations

```bash
# Attach isolated per-bot MCP servers (HTTP loopback relay or stdio scoped env)
jeo bots tools reviewer add docs --url https://mcp.example.com/mcp
jeo bots tools reviewer add local-fs --stdio npx --arg -y --arg @modelcontextprotocol/server-filesystem --arg /path/to/repo
jeo bots tools reviewer list
jeo bots tools reviewer test     # connects cleanly to verify advertised tools
# Note: readonly bots skip MCP at turn time unless allowMcpInReadonly: true is set in bot.json.

# Double-gated local scheduler (requires both bots.enabled and bots.schedulerEnabled)
jeo bots scheduler enable
jeo bots automations reviewer add --name "Weekday Triage" --cron "0 9 * * 1-5" \
  --prompt "Review recent changes and summarize risks" --delivery on_change
jeo bots automations reviewer list
jeo bots automations reviewer run-now <autoId>
jeo bots runs reviewer
jeo bots scheduler status
jeo bots scheduler start         # foreground loop (or `jeo bots scheduler install` on macOS launchd)
```

#### 3. Optional Secret-Redacted Import (Works With Zero Orca Installed)

```bash
jeo bots import sources          # returns empty list cleanly when no Orca/OpenClaw/Hermes/OpenBot dirs exist
jeo bots import plan /path/to/exported-bot --workspace /path/to/repo --name "Imported Assistant"
jeo bots import apply <planId>   # creates readonly bot; any imported schedules start PAUSED
jeo bots doctor                  # audits opt-in gate, workspaces, sandbox, and Discord stack overlaps
```

## Verification hooks (self-correction)

Enable hooks once globally (`"hooks": { "enabled": true }` in `~/.jeo/config.json`), then add a post-edit check per project; the agent sees failures and fixes them before it may call `done`:

```jsonc
// .jeo/hooks.json
{
  "enabled": true,
  "hooks": [
    { "event": "post-turn", "match": { "tool": "edit|write" }, "run": "bun x tsc --noEmit" }
  ]
}
```

Non-zero hook output is appended to the tool result the model reads (deduped per batch); a still-red hook triggers a `done` pushback naming the hook.

### Prompt and turn hooks, and the user registry

Two more events fire once per turn, beside the tool-loop events:

| Event | When | Payload (stdin JSON) | Hook output |
| ----- | ---- | -------------------- | ----------- |
| `pre-prompt` | before the model sees a typed prompt | `{event, hook_event_name: "UserPromptSubmit", session_id, cwd, prompt}` | stdout text, or JSON `hookSpecificOutput.additionalContext` / `additionalContext` / `context`, is appended to the prompt message as a `[pre-prompt hook context]` block (the prompt card and history title keep your own words) |
| `turn-end` | after the final reply | `{event, hook_event_name: "Stop", session_id, cwd, prompt, response, last_assistant_message, done, steps, model}` | ignored |

Both are advisory: a non-zero exit, timeout or abort prints a notice and never blocks the prompt (default timeouts 10 s / 30 s). `$skill` runs and messenger-literal sessions skip them; `pre-prompt` is skipped for an `agy/` model (the official CLI owns its prompt) while `turn-end` still runs. A `pre-tool` hook may also exit 0 and print `{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"…"}}` to veto (`ask` counts as deny) or `additionalContext` to append to that tool's result; plain stdout stays ignored. Every payload also carries `hook_event_name`, `session_id` and `cwd` (tool events add `tool_name`/`tool_input`), so Claude Code / Codex hook scripts run unmodified — host sessions only; sandboxed hooks get the legacy payload.

**User registry.** `~/.jeo/hooks.json` (same shape as `.jeo/hooks.json`; follows `JEO_CONFIG_DIR`) is a hooks-only file for tools that install hooks for you, such as jeo-skills' prompt routing and knowledge pipeline, kept apart from `config.json` so credentials are never rewritten. Precedence: `"hooks": { "enabled": false }` in `config.json` disables everything; a project `.jeo/hooks.json` with `"enabled": false` opts that project out; otherwise the registry runs, with no `hooks.enabled: true` needed, ahead of configured hooks. A project's own `hooks` list still replaces the `config.json` list, never the registry, and project / `config.json` hooks still run only with `hooks.enabled: true`. Sandboxed sessions skip the registry.

`jeo doctor` prints a `[hooks]` line (and `hooks` in `--json`) with what runs right now, and warns when the registry or project file is unreadable, an entry was dropped as invalid, or a kill switch or project opt-out is silencing everything.

## Memory flow

`jeo` keeps a **local-first, distilled project memory** under `.jeo/memory/` (no remote backend, zero native deps). Past sessions are distilled into an [OKF](docs/okf_mem/) concept bundle, and the next session injects only the relevant, budget-bounded slice back into the system prompt — hardened as DATA, never as instructions. Disable everything with `JEO_NO_MEMORY=1`.

**Migration (`jeo memory-migrate`, one-shot · idempotent).** A legacy single-doc `MEMORY.md` is converted losslessly into the bundle: `## heading → type`, each bullet → a typed concept, indented lines → body; `index.md`/`log.md` are rebuilt and the original is renamed to `MEMORY.md.bak`. Re-running is a no-op once the bundle has concepts. **Rollback:** `JEO_MEMORY_LEGACY=1` ignores the bundle and reads `MEMORY.md`/`.bak` through the same injection-hardening (`JEO_NO_MEMORY=1` still wins over everything).
## Works beside your existing agent or bot

| Tool or bot | Recommended jeo command | Boundary |
| ----------- | ----------------------- | -------- |
| Codex CLI | `jeo --tmux --worktree <name>` or `jeo` | `--worktree` names a jeo-managed sibling git worktree (basename → new branch); for an existing path, `cd` there first. |
| Claude Code | `jeo --tmux` or `jeo --tmux --worktree <name>` | jeo does not become a Claude Code extension. |
| OpenCode | `jeo` or `jeo --tmux` | External-runner workflow only. |
| Claw Code | `jeo --tmux --worktree <name>` | jeo does not install into or replace Claw Code. |
| External controller / bot | `jeo mcp serve` (MCP stdio server) | External controllers drive jeo over the MCP tool contract, not scrollback scraping. |

`--worktree <name>` runs jeo in an isolated sibling git worktree (reused if the path exists, else created on a branch named after the basename) so risky or reviewable work never touches your main checkout. `jeo mcp serve` exposes jeo's tools to any MCP-capable controller over stdio (`jeo mcp tools` lists them). Add `-q`/`--quiet` (or `JEO_QUIET=1`) to suppress startup banners, the welcome animation, release notes, and resume hints so jeo runs cleanly beside another agent or is driven by a bot — `-p`/`--print` implies quiet.

## Remote monitoring & control (Telegram, Discord & Slack)

Opt-in: one shared daemon watches every live `jeo` session on the machine and pushes a message on each **subagent state edge** (started → completed/failed/cancelled), plus the session identity header, turn start/finish summaries, and the finalized turn text — never repeated "still running" pings. Allowlisted humans can list, send, steer, and cancel from the chat; every control is relayed to the local session and reported as **acknowledged (accepted, not completed)** or **not acknowledged** — the daemon never claims a command ran.

![jeo-code remote monitoring and bidirectional messenger bridge](assets/remote-channels.svg)

### Discord sessions & live terminal connection

- **Running terminal session (default):** run `jeo discord setup` (or `jeo messenger setup`) once, then run `/discord live --allow-full-control` inside any running `jeo` terminal session (or use `jeo notify setup --provider discord` + `jeo daemon start` + `/discord control on --allow-full-control` — no sandbox required). Both modes expose the live session's active tools, approval policy, and working directory; use `/discord status`, `/discord relay <channel-id|off>`, `/discord stop`, or `/discord control off` to inspect or revoke access.
- **Standalone gateway (`jeo messenger run`):** runs one persistent session per Discord thread or DM (`toolNames: []` by default, no sandbox). Enabling tools (`--tools read,grep,glob,bash,edit,write`) grants local machine authority to allowlisted users (`cwd` is a starting directory, not a chroot or filesystem jail). Optional `~/.jeo/config.json` `sandbox` isolation remains supported for general `jeo` sessions (`/sandbox status|approve|deny|revoke`).

### Multi-project Discord Thread Orchestrator (`jeo orch` / `/orch`)

Route active Discord threads across multiple repositories to IDLE `jeo` workers running on managed workers (defaulting to `tmux` → `headless` with zero Orca required; `orca` is explicit opt-in only via `--backend orca` or `JEO_ORCH_BACKEND=orca`), running a recursive **dispatch → verification gates → auto-retry / pass** loop without interrupting BUSY workers. Rapid human messages are debounce-coalesced, live feedback arriving mid-run is captured into the next cycle, consecutive identical verification failures trip a circuit breaker (`PAUSED_NEEDS_HUMAN`), and risky operations pause behind an approval gate (`!orch approve` / `!orch deny`) with owner DM alerts.

<p align="center">
  <img src="assets/orch-flow.png" alt="jeo orch — Discord Thread Orchestrator & Recursive Orca Loop architecture" width="100%" />
</p>

All guild IDs, channel IDs, owners, token paths, Orca binary paths, and verification gates are fully configurable — no hardcoded server IDs or personal paths. Each repository can keep its own private, gitignored **`.jeo/orch.json`** (`0600`) that is live-reloaded on every tick without duplicating routes into `~/.jeo/thread-orchestrator/routes.json`:

```bash
# 1. Configure globally or link a repo-local .jeo/orch.json (auto-detected when run with no flags)
jeo orch init --guild <guild-id> --owner <user-id> [--dm <dm-channel-id>] [--orca-bin /path/to/orca]
jeo orch link ./.jeo/orch.json           # or set JEO_ORCH_CONFIG=/path/to/.jeo/orch.json

# 2. Register a project route (add --local to write into <repo>/.jeo/orch.json and link it)
jeo orch assign --id my-app --parent <channel-id> --repo /path/to/repo --keywords api,auth --gate 'unit=bun test' --local

# 3. Run a single poll cycle or install the background macOS launchd daemon
jeo orch tick
jeo orch daemon install                  # manage from REPL via /orch status|routes|approve|daemon
```

```jsonc
// <repo>/.jeo/orch.json (ignored by .gitignore, written with 0600 permissions)
{
  "guildId": "<discord-guild-id>",
  "ownerUserIds": ["<owner-user-id>"],
  "route": {
    "id": "my-app",
    "name": "My App",
    "parentChannelIds": ["<parent-channel-id>"],
    "titleKeywords": ["api", "auth"],
    "repoPath": ".",
    "maxIterations": 5,
    "verificationGates": [{ "name": "test", "command": "bun test" }]
  }
}
```

An empty gate list cannot verify a turn. Configure a gate for each required outcome: unit tests do not prove that a service cutover happened or that a UI flow worked. Each gate runs in the worker's worktree by default. For run-specific evidence, have the responsible system record the dispatch ID shown in the worker prompt. A project check should compare that receipt to the gate environment variable `JEO_ORCH_DISPATCH_ID` **and** validate the actual outcome; a matching ID alone is not proof.

New native dispatches also require a terminal result with the matching ID. A manually opened Orca tab without the worker status sidecar cannot verify a turn, even if its screen looks idle. Use an orchestrator-launched worker.

Detailed standalone guides:
- 📖 [Channel Integrations Overview](docs/integrations/README.md) — Feature matrix and architecture overview
- 📱 [Telegram Integration Guide](docs/integrations/telegram.md) — Built-in background daemon, interactive BotFather pairing, forum topics, and `/steer` commands
- 🎮 [Discord Integration Guide](docs/integrations/discord.md) — Webhooks for instant channel updates, Discord Bot for bidirectional interactions, and embed formats
- 💬 [Slack Integration Guide](docs/integrations/slack.md) — Incoming Webhooks for workspace notifications, Slack App / Socket Mode for team collaboration, and Block Kit cards
- 🧩 [Agent Skills Installation Guide](docs/integrations/agent-skills.md) — Install channel notification capabilities into `jeo`, Claude Code, Cursor, Codex, and other agents

```bash
jeo notify setup  [--provider telegram|discord|slack] [--token-env NAME] [--app-token-env NAME] [--chat-id ID | --channel-id ID] [--allowed-user-ids ID,ID,...]
jeo notify status [--provider …]   # masked token, destination, allowlist, daemon state (stopped / stale / initializing / initialized / pairing)
jeo notify health [--provider …]   # read-only: bot identity + destination access, nothing sent
jeo notify test   [--provider …]   # sends one real test message
jeo daemon start|stop|status|reload   # the shared daemon has no provider selector
```

| | Telegram (default) | Discord | Slack |
| --- | --- | --- | --- |
| Credentials | bot token (`JEO_TELEGRAM_BOT_TOKEN` or `--token-env`) | bot token (`JEO_DISCORD_BOT_TOKEN` or `--token-env`) + **Message Content** intent | bot `xoxb` token (`JEO_SLACK_BOT_TOKEN` or `--token-env`) + app `xapp` token (`SLACK_APP_TOKEN` or `--app-token-env`), Socket Mode enabled |
| Destination | private chat via challenge pairing (send the displayed `/start jeo_<code>` to the bot within 120 s) or explicit `--chat-id`; groups need `--allowed-user-ids` | explicit `--channel-id` (text channel, DM, announcement, or an existing thread) | explicit `--channel-id` (`C…`) the bot has joined; workspace is pinned to the token's team |
| Allowlist | optional for a private chat, required for groups | required (human user IDs; bots are ignored) | required (human user IDs) |
| Transport | direct Bot API `getUpdates` long-poll, one poll owner per bot token | REST for sends, Gateway WebSocket for inbound | Web API for sends, Socket Mode WebSocket for inbound |
| Extras | forum topics, inline cancel buttons, image attachments, optional per-session topics (`notifications.telegram.perSessionTopics`, private chat with Threaded Mode only) | session replies, public channel reply threads, and staged attachments; see the [Discord guide](docs/integrations/discord.md) for limits and local control | reply in a session notification's thread to send that session text (24 h); registered Slack slash commands or `@bot /command` both work |
| Commands | `/subagents` `/steer <session> <subagent> <msg>` `/cancel <session> <subagent>` `/help` | `/sessions` `/subagents` `/send <session> <text>` `/steer …` `/cancel …` `/help` | same as Discord |

What the words mean, because they are not interchangeable:

- **Setup** validates bot identity and destination access with the official API (Telegram `getMe`, Discord bot + channel lookup, Slack `auth.test`/`bots.info`/`conversations.info` and a Socket Mode URL) and stores the result in `~/.jeo/config.json` under `notifications.<provider>` — **plaintext**; keep that file private. It does not send a message and does not open a socket.
- **`initialized`** (`jeo daemon status`) means the daemon process owns its lock and has started its transports; it is not proof of a successful Telegram poll, Discord Gateway handshake, or Slack Socket Mode connection. Use `notify health` / `notify test` for that.
- **Changing a token or destination** resets the allowlist for Discord and Slack (you must pass `--allowed-user-ids` again) and the per-session topic map for Telegram; re-running setup with the exact same credentials and destination keeps them.
- **Remote commands are literal text** (`/subagents`, …) authorized to the configured chat/channel and allowlist; Slack additionally accepts the same names as registered slash commands. Discord terminal control defaults off and requires local `/discord control on --allow-full-control` in a sandbox session; `/discord control off` revokes it. The sandbox and human grant rules above apply. Never put credentials in chat.
- **Retries are bounded per provider**: Telegram honours a 429 `retry_after` cooldown (clamped 1 s–1 h) with separate poll backoff; Discord and Slack retry at most 3 times on 429 using the server's `Retry-After`, and never re-send a POST whose outcome is unknown (the platform may already have it).
- **Orphan recovery**: if a daemon crashes, its lock becomes `stale`; the next `jeo daemon start` reclaims it. `jeo daemon stop` refuses to signal a recycled PID when the host can report process start times, and says so when it cannot.
- **Verified so far**: Telegram end to end (real send, polling, clean shutdown). Discord and Slack are implemented behind the same daemon with offline transport/wiring tests and code, security, and type reviews; live connectivity has not been exercised against real bot/app credentials.

```
┌─────────────────────┐        ┌──────────────────┐        ┌───────────────────────────┐
│   interactive turn  │◄──ws──►│  notify daemon   │◄──────►│ Telegram Bot API (poll)   │
│  SubagentRegistry   │  (one  │   (singleton)    │        │ Discord REST + Gateway WS │
│  session endpoint   │  per   │                  │        │ Slack Web API + Socket WS │
└─────────────────────┘ session└──────────────────┘        └───────────────────────────┘
```

### Discord setup, workflow-gate reruns, and model settings

#### Pick the integration that matches the job

- `jeo notify` sends local session and subagent updates to Discord and accepts allowlisted session controls. A webhook is outbound-only; it cannot receive controls.
- `jeo messenger` is a separate bidirectional remote coding gateway with persistent Discord thread/DM sessions. Use it when you need to send work to an agent from Discord.

#### Configure Discord session notifications

Create a Discord bot, enable **Message Content Intent**, invite it with the `bot` scope, and grant only View Channel, Send Messages, Read Message History, and Send Messages in Threads as needed. Do not grant Administrator. Keep `JEO_DISCORD_BOT_TOKEN` loaded from a secret manager or private environment; pass the environment-variable name, never the token value:

```bash
# Replace the destination and user IDs with Discord Snowflake IDs.
jeo notify setup --provider discord --token-env JEO_DISCORD_BOT_TOKEN \
  --channel-id "CHANNEL_ID" --allowed-user-ids "USER_ID"
jeo notify health --provider discord       # network check; sends nothing
jeo notify test --provider discord         # sends one real test message
jeo daemon start
jeo daemon status
```

`health` checks bot identity and destination access; `test` is the delivery proof. `initialized` in daemon status only means transports started, not that the Discord Gateway is connected. Setup stores the bot token in plaintext under `~/.jeo/config.json`; protect that file and re-supply `--allowed-user-ids` when changing a token or destination. Use `/sessions`, `/subagents`, `/send`, `/steer`, and `/cancel` only from the configured destination and allowlisted human IDs. These chat controls do not approve a plan or rerun a workflow gate. See [Discord integration](docs/integrations/discord.md).

#### Configure two-way Discord coding sessions

Create a Discord Bot with Message Content Intent and the messenger permissions View Channel, Send Messages, Read Message History, Add Reactions, Attach Files, Create Public Threads, and Send Messages in Threads. Keep the human/channel allowlists explicit.

```bash
# macOS/Linux: installs and starts a user service; setup probes the Gateway.
jeo messenger setup --config ~/.jeo/discord/messenger.json --service \
  --tools read,find,search
jeo messenger check --config ~/.jeo/discord/messenger.json
```

`check` validates the local profile without network calls. Send a DM or mention the bot in the configured request channel to verify a real conversation. On Windows, omit `--service` and use the generated `.cmd` launcher. The native Discord sandbox is the default on macOS/Linux; Windows needs the documented Docker sandbox. Do not run a second gateway for the same bot. Messenger sessions share the selected workspace, so review the [sandbox and session rules](docs/integrations/messenger.md) before enabling write or shell tools. Setup keeps the bot token in a private sidecar, not the JSON config.

By default, Discord messenger setup can grant a broad tool list when `toolNames` is absent. Set `--tools` deliberately: `read,find,search` is read-only; add `edit,write` only for remote code changes. Add `bash` only when command execution is necessary and the authorized users are trusted. The sandbox is still required; a tool allowlist is not a substitute for it.

#### Re-run only the gate that needs new evidence

Run these commands from the project root; inspect receipts with `jeo state <skill> read`:

```bash
jeo deep-interview "Describe the goal and acceptance criteria"
jeo ralplan                         # critic verdict: [OKAY], [ITERATE], or [REJECT]
jeo approve <plan-path>             # use the exact current plan path
jeo team
jeo ultragoal
```

- `[ITERATE]`: change the plan for every critic finding, rerun `jeo ralplan`, and approve only after a fresh `[OKAY]`. Editing the plan after approval invalidates that approval; rerun `ralplan` and approve the current plan again. `[REJECT]` blocks execution; revisit requirements instead of forcing approval.
- `jeo team` failure: inspect the working tree for partial edits, then rerun `jeo team`; persisted state keeps completed tasks and resumes pending work. Do not delete or hand-edit workflow state to simulate a pass.
- `jeo ultragoal` failure: fix the implementation or verifier, then rerun `jeo ultragoal` for fresh evidence. Each invocation runs the global suite once; criterion-specific checks without observed evidence remain unresolved. A chat acknowledgement is not a gate verdict.

For manual artifact verification, dispatch `.github/workflows/release-verify.yml` with `ref` set to an exact 40-hex-character commit SHA, not a branch or tag. The workflow has read-only repository permissions, uses Bun 1.3.14, installs a packed package into an independent prefix, checks the installed executable and dependency layout, and runs the installed executable through the tmux battery. It does not publish to npm; source smoke results are not evidence of a completed workflow run.

#### Choose default, role, and Discord-specific models

Authenticate providers with `jeo setup`, `/provider login <provider>` where supported, or provider API-key environment variables. Use `/model` to choose a discovered model; `jeo --model provider/model-id` overrides one launch. `jeo models` lists, searches, and refreshes provider catalogs. Check the resolved setup with `jeo doctor`.

Global defaults live in `~/.jeo/config.json`:

```json
{
  "defaultModel": "provider/model-id",
  "roles": {
    "smol": "provider/fast-model-id",
    "slow": "provider/reasoning-model-id",
    "plan": "provider/planner-model-id"
  },
  "subagents": {
    "critic": { "model": "provider/review-model-id" }
  }
}
```

`JEO_DEFAULT_MODEL=provider/model-id` is the environment alternative. Prompt-based routing is opt-in (`routing.enabled: true` or `/route on`). A manually pinned `/model <name>` holds the session model; use `/model auto` to clear that pin.

The Discord messenger can pin a model without changing other platforms by adding this fragment to its existing `platforms.discord` object:

```json
{
  "platforms": {
    "discord": {
      "model": "provider/model-id",
      "usageFallbackModel": "provider/fallback-model-id"
    }
  }
}
```

Both models must be present in live discovery and have usable local credentials. `usageFallbackModel` requires `model` and is tried for a persistent usage/quota failure at any step of the turn, continuing from the existing conversation history without replaying earlier tool calls; it does not cover authentication errors or transient rate limits. When no fallback absorbs a provider rate or usage limit, Discord returns a direct limit notice instead of a generic error. Preserve the existing token and allowlists when editing this fragment. See [model and provider configuration](docs/usage-guide.md) and the [messenger model notes](docs/integrations/messenger.md#discord-model).


### Install as an Agent Skill

Install channel notification capabilities into `jeo` or any other AI coding agent using the standard [Agent Skills](https://agentskills.io) CLI:

```bash
# Install channel-notify skill into the current repository:
npx skills add akillness/jeo-code --skill channel-notify

# Or install globally across all your projects:
npx skills add akillness/jeo-code --skill channel-notify -g
```

Once installed, agents can automatically broadcast status updates during tasks:
```bash
# One-shot invocation in jeo:
jeo $channel-notify "All 47 tests passed. Ready for review."

# In Claude Code:
/channel-notify "Build #108 succeeded. PR: https://github.com/..."
```

## Routines (GitHub Actions)

```bash
jeo routine init --trigger schedule --cron "0 7 * * *" --prompt "Re-run the eval suite and post a digest" --dry-run
jeo routine init --trigger issues --prompt "Triage this issue" --name "issue-triage"
```

Generates a GitHub Actions workflow (`.github/workflows/<name>.yml`) that installs jeo and runs it headlessly (`jeo "<prompt>" -p`) on `schedule` / `issues` / `pull_request`, always with `workflow_dispatch` for a manual run, on GitHub-hosted runners. GitHub handles triggering; routines add no in-process scheduler or webhook listener. Session sandboxing is an explicit, separate configuration with the local prerequisites above, not something routine generation installs. Defaults to opening a PR for changes (`peter-evans/create-pull-request`, no-op for an empty diff); `--no-pr` commits to the triggering branch. `--dry-run` prints YAML without writing; an existing `--out` requires `--force`. Set the `ANTHROPIC_API_KEY` (or `--api-key-env <VAR>`) repository secret before the first real run.

## Local models

```bash
ollama pull qwen2.5:0.5b
export JEO_DEFAULT_MODEL=ollama/qwen2.5:0.5b
jeo doctor && jeo
```

## Configuration

- Global config: `~/.jeo/config.json` (model picks are MRU-persisted)
- Project state: `<project>/.jeo/`; sandbox session transcripts stay outside the workspace (see Discord session boundaries above).

```bash
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... GEMINI_API_KEY=...
JEO_DEFAULT_MODEL=...           # e.g. ollama/qwen2.5:0.5b
OLLAMA_HOST=http://localhost:11434
JEO_TUI_THEME=cosmic            # cosmic/matrix/solar/red-claw/blue-crab/mono/aurora/synthwave/sakura/gruvbox-dark
JEO_TUI_ALT_SCREEN=1            # legacy alt-screen turn (default: inline scrollback)
JEO_STEP_BASE=24                # dynamic step budget: rolling base
JEO_STEP_HARD_CAP=600           # absolute termination guarantee
JEO_STREAM_MAX_MS=1800000       # overall stream deadline (default 30min; bounds slow-drip streams, not active ones); 0 disables
JEO_STREAM_IDLE_MS=300000       # per-chunk idle cap (default 300s); raise for slow/local backends silent before first token
JEO_CALL_TIMEOUT_MS=1800000     # non-streaming call wall cap (default 30min; compaction/subagents/goal-verify)
JEO_TURN_MAX_MS=1800000         # turn stall budget: max time WITHOUT tool progress (default 30min); 0 disables
JEO_TOOL_OUTPUT_MAX=4000        # model-visible tool output cap (full output spills to artifacts)
```

Retry behavior is tunable via `retry` in `~/.jeo/config.json` (`requestMaxRetries`, `streamMaxRetries`, `rateLimitRetries`, `failFastStatuses`, …). The step budget is dynamic by default — it extends while recent tool calls show novel progress and consolidates with a wrap-up when stalled; `--max-steps N` restores a bounded flow.

### Custom providers

```jsonc
{
  "customProviders": {
    "my-proxy": {
      "baseUrl": "https://gateway.internal/v1",
      "protocol": "openai",          // or "anthropic" (/v1/messages wire format)
      "apiKeyEnv": "MY_PROXY_API_KEY", // default: <ID>_API_KEY
      "models": ["fast", "smart"]      // offline pick-list; live /models supersedes it
    }
  }
}
```

Manage it from the shell (`jeo provider add|list|remove|presets|test`) or the input box
(`/provider add …`). `jeo provider test <id>` probes the endpoint and reports the
credential source and endpoint health *separately*, exiting non-zero on failure so
provisioning scripts can gate on it.

### Subagent fan-out concurrency

```jsonc
{ "subagentConcurrency": 2 }   // default 6, clamped to 1..16
```

Four concurrent Anthropic streams trip a Tier-1 rate limit immediately, turning a
fan-out into a backoff storm that is *slower* than running sequentially. Lower this on a
rate-limited account; raise it when the provider has headroom. It bounds both the `task`
tool's `tasks[]` batch and the `eval` tool's `parallel`/`pipeline` helpers.

## Skill migration and bundled skill inspection

When moving a workflow into jeo, inspect the bundled defaults before installing or overwriting anything:

```bash
jeo skills list                 # bundled + user + project skills, with discovery dirs
jeo skills read ralplan         # print one skill's full SKILL.md
jeo skills sync --check         # report drift vs ~/.jeo/skills (non-zero exit on drift)
```

`jeo skills sync` installs the bundled workflow skills (deep-interview, deep-dive, ralplan, team, ultragoal) into `~/.jeo/skills` and **preserves existing local files by default** — a differing local copy is reported as `preserved`, never clobbered. If `--check` flags a missing or different file, compare it with `jeo skills read <name>` first; use `jeo skills sync --force` only when you intentionally want to replace local default workflow skill files. Target a different dir with a trailing path argument (or `JEO_CONFIG_DIR`), and add `--json` for the structured `SkillSyncResult`.

## Development

jeo is pure TypeScript on Bun with **zero native dependencies**, so the global `jeo` command can run this checkout's source directly — no build step, hot to every edit.

```bash
bun install
bun run dev:link            # symlink `jeo` -> <repo>/src/cli.ts into ~/.local/bin
bun run dev:doctor          # report whether global `jeo` runs this source (linked/drift/missing)
```

`dev:link` refuses to proceed if another `jeo` shadows the managed link earlier on `PATH` (override the destination with `JEO_DEV_LINK_DIR`) and runs a `--version` smoke test. `dev:doctor` exits non-zero when the resolved `jeo` is a compiled binary or an installed copy rather than this source. Run from source without linking via `bun src/cli.ts --help`. Bundled workflow skills live in source at `src/prompts/skills/<name>/SKILL.md`; verify with `bun run typecheck` and `bun test`.

## Publishing


CI publishes via `.github/workflows/npm-publish.yml` — triggered by a published GitHub release, or manually with `workflow_dispatch` (optional dry-run). The workflow runs the browser hard gate, typecheck, the test suite (browser tool tests in their own process), `pack:check`, a packed-tarball boot smoke, then `npm publish --provenance`.

Publishing uses **npm trusted publishing (OIDC)** — there is no `NPM_TOKEN` secret to rotate, leak, or exempt from 2FA (npm restricts bypass-2FA tokens from Aug 2026 and ends direct publishing with them in Jan 2027). One-time setup on npmjs.com: package `jeo-code` → Settings → Trusted Publisher → GitHub Actions, owner `akillness`, repository `jeo-code`, workflow `npm-publish.yml`, environment blank. The job needs `permissions.id-token: write` and npm ≥ 11.5.1 (the workflow upgrades npm itself).

## Changelog

<!-- CHANGELOG:START (auto-generated from CHANGELOG.md — run `bun run changelog:sync`) -->
- **[1.0.30]** (2026-12-25) — Add opt-in, Orca-independent /bots multi-agent persona system (Stages 1–5) with Rounds 1–12 security hardening and standalone runtime verification.
- **[1.0.29]** (2026-12-25) — Fix stale Linux `xdotool` drag test assertion (`mousemove --`) and publish the Computer Use P0 Core release to npm (forward-only from `v1.0.28`).
- **[1.0.28]** (2026-12-25) — Computer Use P0 Core (FlashCUA-inspired Pareto capture, HiDPI/multi-monitor coords, smart settle, epoch screenshot compaction, hardened risk policy & sandbox framing) plus `@types/bun` 1.5 typecheck fix.
- **[1.0.27]** (2026-12-23) — Prevent and automatically recover from `finish_reason=length` / `max_output_tokens` / `stop_reason=max_tokens` / `MAX_TOKENS` output-budget exhaustion turns.
- **[1.0.26]** (2026-12-23) — Enforce routing default-off everywhere (including `ralplan` consensus critic failover, fresh `jeo setup` configs, `jeo status`, and explicit `--route`/`--no-route` launch flags).

See [CHANGELOG.md](CHANGELOG.md) for the full history.
<!-- CHANGELOG:END -->
