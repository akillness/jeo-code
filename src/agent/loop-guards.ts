/**
 * Intermediate-judgment guards for the agent loop — the mid-run "should this turn
 * continue, correct itself, or stop" decisions that run between model calls.
 *
 * This module provides a named `GuardState` taxonomy and pure,
 * independently-testable classifier functions. `engine.ts` owns the control
 * flow (history mutation, `step++`, `continue`, `return finish(...)`);
 * only the judgment is handled here, keeping classification separate from
 * runtime actions without changing behavior.
 */

/**
 * Named taxonomy of the loop's intermediate judgments.
 * Each member names one decision the loop can reach mid-turn.
 */
export type GuardState =
  | "ok" // proceed: emit / execute the tool call as-is
  | "repeat_correct" // exact-repeat detected → ONE corrective bounce (skip execution)
  | "repeat_stop" // exact-repeat survived the correction → consolidate-stop
  | "cycle_correct" // A↔B alternation detected → ONE corrective bounce
  | "cycle_stop" // cycle survived the correction → consolidate-stop
  | "consecutive_failure_stop" // MAX_FAILURES different-but-failing steps → stop
  | "invalid_tool_stop" // MAX_INVALID_CALLS replies with no usable tool field → stop
  | "parse_salvage" // repeated non-JSON prose → salvage the text as the final answer
  | "context_overflow_retry" // provider reported context overflow → ONE trim + retry
  | "refusal_retry" // safety refusal → context-reset ladder, then unbounded backoff resends
  | "done_unverified" // mutated files, no verification signal → pushback on done
  | "done_stale_verification" // verified, then mutated again → re-verify before done
  | "done_hook_failing" // post-turn hook still failing → pushback on done
  | "done_empty_summary" // done called with empty reason → request summary before finishing
  | "done_ok"; // done accepted — the turn is finished

/**
 * Bounded thresholds for every loop guard — the single, named source of truth.
 * Kept in one frozen object so the limits are discoverable and testable instead of
 * sprinkled as bare literals through the loop body.
 */
/**
 * Prefix of the launch-level `onBeforeDone` nudge that merely restates the mutation-verification gate. The engine's
 * own `classifyDoneGate` already blocks (and explains) that case, so the engine must not count the restatement as an
 * independent block — otherwise the shell-only correction cap could never apply in the interactive loop.
 */
export const MUTATION_NUDGE_PREFIX = "Cannot finish: a workspace mutation from this session still lacks a successful, non-stale verification.";

export const GUARD_LIMITS = Object.freeze({
  /** Identical step repeats tolerated before a consolidated stop (with corrections en route). */
  MAX_REPEAT: 4,
  /** Consecutive different-but-failing steps before the turn stops. */
  MAX_FAILURES: 5,
  /** Rejected completion attempts that may request a correction before stopping incomplete. */
  MAX_DONE_CORRECTIONS: 3,
  /** Empty-summary `done` bounces allowed before falling back to a no-tools wrap-up call. */
  MAX_EMPTY_DONE_CORRECTIONS: 2,
  /** Same, when the only mutation evidence is a shell/computer snapshot bracket (no built-in mutator
   *  succeeded). An unrelated process writing in the cwd looks identical to the command's own writes, so
   *  one correction states the paths and asks for verification; a second full-history retry only burns tokens. */
  MAX_SHELL_ONLY_DONE_CORRECTIONS: 1,
  /** Context-mutating refusal-ladder rungs (resend → reset → guidance strip) before
   *  recovery switches to unbounded backoff resends; refusal recovery is never terminal. */
  MAX_REFUSAL_RETRIES: 3,
  /** First post-ladder refusal backoff wait (ms); doubles per attempt. */
  REFUSAL_BACKOFF_BASE_MS: 2_000,
  /** Ceiling on the post-ladder refusal backoff wait (ms). */
  REFUSAL_BACKOFF_MAX_MS: 30_000,
  /** Replies with no usable `tool`/`tools` field before the turn stops. */
  MAX_INVALID_CALLS: 3,
  /** Consecutive non-JSON parse failures before the prose is salvaged as the answer. */
  MAX_PARSE_BOUNCES: 2,
  /** Recent-signature window scanned for an A↔B (≤2 distinct calls) cycle. */
  CYCLE_WINDOW: 6,
  /** Hard ceiling on consecutive identical CUA poll actions (screenshot/wait/scroll) even if the screen changes (anti-video-loop). */
  MAX_CUA_SAME_POLL: 8,
  /** Hard ceiling on consecutive identical CUA clicks at the same coords even if the screen changes. */
  MAX_CUA_SAME_CLICK: 5,
  /** Mid-stream transient-network drops (Bun/undici socket-closed, ECONNRESET, stream
   *  idle, 5xx, …) tolerated per turn before surfacing a terminal error. Distinct from
   *  the refusal ladder: these are infra/transport faults, not content-classifier trips,
   *  so a bounded retry (not unbounded backoff) is correct — a persistent failure past
   *  this many attempts is a real outage worth surfacing, not spinning on forever. */
  MAX_TRANSIENT_NETWORK_RETRIES: 5,
  /** Reactive output-budget exhaustion retries per step (raise maxTokens / lower reasoning effort / chunk). */
  MAX_OUTPUT_BUDGET_RETRIES: 2,
  /** First transient-network retry wait (ms); doubles per attempt. */
  TRANSIENT_NETWORK_BACKOFF_BASE_MS: 1_000,
  /** Ceiling on the transient-network retry wait (ms). */
  TRANSIENT_NETWORK_BACKOFF_MAX_MS: 15_000,
});

/**
 * Recognized standalone verification commands. Matching the full command prevents
 * filenames, prose, and shell output from impersonating verification evidence.
 *
 * Two tables share one argument grammar: TEST_CORES run tests and print a pass summary, so output can
 * corroborate them; SILENT_CORES (type checkers, linters, formatters in check mode, builds) report only through
 * their exit status and print little or nothing on success.
 */
// Argument tail: plain tokens (including safe Windows path backslashes in non-flag tokens) or balanced quoted
// strings (`pytest -k "foo and bar"`); `$`, backticks and escape backslashes never appear inside it.
const WIN_PATH_TOKEN = String.raw`(?:[A-Za-z]:)?[\p{L}\p{N}_.:@+*?,=-]+(?:\\[\p{L}\p{N}_.~()-]+)+`;
const PLAIN_ARG_TOKEN = String.raw`(?:${WIN_PATH_TOKEN}|[\p{L}\p{N}_./:@+*?,=-]+)`;
const QUOTED_PATH_SAFE = String.raw`(?:"(?:[^"$\x60\\\r\n]|\\[\p{L}\p{N}_.~()-])*"|'(?:[^'$\x60\\\r\n]|\\[\p{L}\p{N}_.~()-])*')`;
const ARG = String.raw`(?:\s+(?:${PLAIN_ARG_TOKEN}|${QUOTED_PATH_SAFE}))*`;
const PM_VALUE = String.raw`[A-Za-z0-9_./:@+*?,~^-]+`;
// Workspace / directory selection that may sit between a package manager and its script.
const PM_OPT = String.raw`(?:\s+(?:-r|--recursive|--workspaces|--silent|-s|--quiet|-q)|\s+(?:--filter|-F|--prefix|--cwd|-C|--workspace|-w|--dir)(?:=|\s+)${PM_VALUE})*`;
const PM = String.raw`(?:(?:bun|npm|pnpm|yarn)${PM_OPT}|yarn\s+workspace\s+[A-Za-z0-9_./@-]+)(?:\s+(?:run|exec|x|dlx))?${PM_OPT}`;
// make/just/rake/gradle/mvn take TARGETS (further commands), not script arguments: `make ci deploy` would run
// `deploy`. Their tails are therefore a closed grammar: any flag (judged by TASK_DENY below) together with the value a
// value-taking flag consumes, NAME=VALUE, and allow-listed targets. Any other bare token rejects the command.
const TARGETS = ["test", "tests", "check", "ci", "verify", "lint", "typecheck", "type-check", "vet", "clean", "build", "compile", "all", "unit", "integration", "e2e", "coverage", "format-check", "spec"];
const BUILD_TEST_TARGETS = ["test", "tests", "ci", "verify", "spec", "unit", "integration", "e2e", "coverage"];
const BUILD_SILENT_TARGETS = ["check", "lint", "typecheck", "type-check", "vet", "build", "compile", "format-check"];
// NAME=VALUE: never an update/snapshot/skip switch and never one of make's program-selecting variables.
const ASSIGN = String.raw`(?![A-Za-z0-9_]*(?:UPDATE|SNAPSHOT|GOLDEN|SKIP|IGNORE)[A-Za-z0-9_]*=)(?!(?:SHELL|MAKE|MAKEFLAGS|MAKEFILES)=)[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_./:@+,%=-]*`;
const TASK_VALUE = String.raw`[A-Za-z0-9_./:@+*?,~^#!%=-]`;
const QUOTED_VALUE = String.raw`(?:${TASK_VALUE}+|"[^"$\x60\\\r\n]*"|'[^'$\x60\\\r\n]*')`;
const DOTNET_PROJECT = String.raw`(?!-)[A-Za-z0-9_~-]*[./][A-Za-z0-9_./~-]*`;
interface TaskSpec {
  /** Flags that consume the next token (or `=value`) as their argument, as a regex alternation. */
  value: string;
  /** Flags whose argument is an OPTIONAL number (`make -j` vs `make -j 4`). */
  numeric?: string;
  /** Whether bare `NAME=VALUE` tokens are accepted (make, just, rake). */
  assign?: boolean;
  /** Whether targets may carry a Gradle project path (`:app:test`); only the LAST segment must be allow-listed. */
  path?: boolean;
  /** Value token shape; defaults to unquoted TASK_VALUE. */
  token?: string;
}
const MAKE_SPEC: TaskSpec = { value: "-C|--directory|-f|--file|--makefile|-I|--include-dir", numeric: "-j|--jobs|-l|--load-average|--max-load", assign: true };
const JUST_SPEC: TaskSpec = { value: "-f|--justfile|-d|--working-directory", assign: true };
const RAKE_SPEC: TaskSpec = { value: "-f|--rakefile|-I|--libdir|-R|--rakelibdir", numeric: "-j|--jobs", assign: true };
const GRADLE_SPEC: TaskSpec = { value: "-p|--project-dir|-b|--build-file|-c|--settings-file|-g|--gradle-user-home|--tests|--max-workers|--console|--warning-mode|--project-cache-dir", path: true };
const MVN_SPEC: TaskSpec = { value: "-pl|--projects|-f|--file|-T|--threads|-P|--activate-profiles|-s|--settings|-gs|--global-settings|-t|--toolchains|-rf|--resume-from|-l|--log-file" };
const DOTNET_SPEC: TaskSpec = { value: "-c|--configuration|-f|--framework|-v|--verbosity|-l|--logger|--filter|-r|--runtime|-a|--arch|--os|-s|--settings" };
/**
 * One flag token: a value-taking flag with its argument, an optional-number flag, any other `-x`/`--long[=v]` flag, or
 * (if enabled) NAME=VALUE. The generic alternative excludes the exact names handled by the first two, so every token
 * has ONE parse (`-C test` consumes `test` as the directory) and matching stays linear. Whether a flag is acceptable is
 * decided afterwards by TASK_DENY on the whole command, never by this grammar.
 */
function taskFlag(spec: TaskSpec): string {
  const token = QUOTED_VALUE;
  const names = spec.numeric ? `${spec.value}|${spec.numeric}` : spec.value;
  const alts = [
    String.raw`(?:${spec.value})(?:=|\s+)${token}`,
    String.raw`(?!(?:${names})(?=[=\s]|$))--?[A-Za-z][\w.:-]*(?:=${TASK_VALUE}*)?`,
  ];
  if (spec.numeric) alts.push(String.raw`(?:${spec.numeric})(?:(?:=|\s+)\d+(?:\.\d+)?)?`);
  if (spec.assign) alts.push(ASSIGN);
  return alts.join("|");
}
/**
 * `head (flag | non-primary target)* PRIMARY (flag | allow-listed target)*`. The leading run excludes the primary
 * targets so the split point is unique; every token after `head` must be a flag, NAME=VALUE or an allow-listed target.
 */
function taskCore(head: string, spec: TaskSpec, primary: readonly string[]): string {
  const flag = taskFlag(spec);
  const pre = spec.path ? String.raw`(?:(?!-)[\w.-]*:)*` : "";
  const rest = TARGETS.filter(target => !primary.includes(target)).join("|");
  return String.raw`${head}(?:\s+(?:${flag}|${pre}(?:${rest})))*\s+${pre}(?:${primary.join("|")})(?:\s+(?:${flag}|${pre}(?:${TARGETS.join("|")})))*`;
}
const PRETTIER = String.raw`(?:(?:npx|bunx)\s+|(?:pnpm|npm|yarn|bun)\s+(?:exec|x|dlx)\s+)?prettier`;
const TEST_CORES: readonly string[] = [
  String.raw`${PM}\s+(?:test|tests|spec|vitest|jest|unit-test|e2e)(?::[\w-]+)?`,
  String.raw`(?:npx|bunx)\s+(?:vitest|jest|pytest)`,
  String.raw`(?:(?:npx|bunx)|(?:pnpm|npm|yarn|bun)\s+(?:exec|x|dlx))\s+playwright\s+test`,
  String.raw`(?:vitest|jest|pytest|phpunit|playwright\s+test)`,
  String.raw`(?:bundle\s+exec\s+)?rspec`,
  String.raw`(?:python(?:3(?:\.\d+)?)?|uv)\s+(?:(?:-m\s+)?pytest|-m\s+unittest)`,
  String.raw`node\s+--test`,
  String.raw`deno\s+test`,
  String.raw`cargo\s+test`,
  String.raw`go\s+test`,
  String.raw`swift\s+test`,
  String.raw`(?:flutter|dart)\s+test`,
  String.raw`mix\s+test`,
  String.raw`ctest`,
];
const SILENT_CORES: readonly string[] = [
  String.raw`${PM}\s+(?:typecheck|type-check|lint|build|check|verify|tsc|eslint|format-check|format:check)(?::[\w-]+)?`,
  String.raw`(?:npx|bunx)\s+(?:tsc|eslint|pyright|oxlint)`,
  String.raw`(?:(?:npx|bunx)|(?:pnpm|npm|yarn|bun)\s+(?:exec|x|dlx))\s+(?:pyright|oxlint|biome\s+(?:check|ci)|turbo\s+(?:run\s+)?(?:test|tests|typecheck|type-check|lint|build|check|verify))`,
  String.raw`(?:tsc|eslint|mypy|flake8|staticcheck|pyright|oxlint|ruff\s+check|golangci-lint\s+run|biome\s+(?:check|ci))`,
  String.raw`turbo\s+(?:run\s+)?(?:test|tests|typecheck|type-check|lint|build|check|verify)`,
  String.raw`(?:python(?:3(?:\.\d+)?)?|uv)\s+-m\s+(?:py_compile|mypy|flake8|pyright|ruff\s+check)`,
  String.raw`node\s+(?:--check|-c)`,
  String.raw`deno\s+(?:check|lint)`,
  String.raw`cargo\s+(?:check|build|clippy)`,
  String.raw`cargo\s+fmt(?=(?:\s+\S+)*\s+--check(?:\s|$))`,
  String.raw`go\s+(?:vet|build)`,
  String.raw`swift\s+build`,
  String.raw`(?:flutter|dart)\s+analyze`,
  String.raw`zig\s+(?:test|build\s+test)`,
  String.raw`${PRETTIER}(?=(?:\s+\S+)*\s+(?:--check|-c|--list-different|-l)(?:\s|$))`,
];
// Task-runner cores carry their own closed tail (see taskCore); VERIFY_SIGNAL_RE must not append ARG to them.
const STRICT_TEST_CORES: readonly string[] = [
  taskCore("make", MAKE_SPEC, BUILD_TEST_TARGETS),
  taskCore("just", JUST_SPEC, BUILD_TEST_TARGETS),
  taskCore(String.raw`(?:bundle\s+exec\s+)?rake`, RAKE_SPEC, ["test", "tests", "spec"]),
  taskCore("(?:gradle|gradlew)", GRADLE_SPEC, ["test"]),
  taskCore("(?:mvn|mvnw)", MVN_SPEC, ["test", "verify"]),
  String.raw`dotnet\s+test(?:\s+(?:${taskFlag(DOTNET_SPEC)}|${DOTNET_PROJECT}))*`,
];
const STRICT_SILENT_CORES: readonly string[] = [
  taskCore("make", MAKE_SPEC, BUILD_SILENT_TARGETS),
  taskCore("just", JUST_SPEC, BUILD_SILENT_TARGETS),
  taskCore("(?:gradle|gradlew)", GRADLE_SPEC, ["check", "build"]),
  String.raw`dotnet\s+build(?:\s+(?:${taskFlag(DOTNET_SPEC)}|${DOTNET_PROJECT}))*`,
];
// Loose cores match case-insensitively; the task-runner cores stay case-sensitive because their flags differ by case
// (`mvn -B` batch vs `-b` builder, `-P` profile vs `-p`, `make -C` vs `-c`): `i` would let one swallow the target.
/** Anchored match of every recognized verifier core (test runners and silent checkers) with its tail. */
export const VERIFY_SIGNAL_RE = new RegExp(`^(?:(?i:${[...TEST_CORES, ...SILENT_CORES].join("|")})${ARG}|${[...STRICT_TEST_CORES, ...STRICT_SILENT_CORES].join("|")})$`, "u");
/** Cores that run tests and print a pass summary: the only ones whose output can stand in for a trustworthy exit status. */
const TEST_CORE_RE = new RegExp(`^(?:(?i:${TEST_CORES.join("|")})${ARG}|${STRICT_TEST_CORES.join("|")})$`, "u");
// `-x test` (gradle skip) and `-u` (jest update) are lowercase-only: mvn's `-X` (debug) and `-U` (update dependencies) are not them.
const NONEXECUTING_VERIFY_FLAG_RE = /(?:^|\s)(?:--help|-h|--version|-version|--list(?:-tests|Tests)?|-list|--collect-only|--co|--show-?config|--show-settings|--show-files|--init|--dry(?:=\S+)?|--dry-run|--no-run|--passWithNoTests|--if-present|-DskipTests|-Dmaven\.test\.skip|-Dmaven\.test\.failure\.ignore|-Dtest\.failure\.ignore|-DfailIfNoTests|-Dsurefire\.failIfNoSpecifiedTests|(?-i:-x)\s+test)(?=$|\s|=)/i;
const MUTATING_VERIFY_FLAG_RE = /(?:^|\s)(?:--fix|--fix-only|--unsafe-fixes|--add-noqa|--install-types|--apply(?:-unsafe)?|--createstub|-fix|--write|--update|(?-i:-u)|--update[-_]snapshots?|--updateSnapshots?|--snapshot[-_]updates?)(?=$|\s|=)/i;
// Judged on the first script token after any manager options, so `pnpm --filter web test:fix` is still caught.
const MUTATING_VERIFY_SCRIPT_RE = /^(?:bun|npm|pnpm|yarn)\b(?:\s+\S+)*?\s+[\w-]+:[^\s]*(?:fix|update|write|deploy|publish)[^\s]*/i;
// Any short-flag cluster containing `w` (`-w`, `-cw`, `-wc`) writes files; `--write` is caught by MUTATING_VERIFY_FLAG_RE.
const PRETTIER_WRITE_RE = new RegExp(String.raw`^${PRETTIER}\b.*(?:^|\s)-[A-Za-z]*w[A-Za-z]*(?=\s|$)`, "i");
// Per-tool flag deny-list, judged on the command text with quotes turned into spaces. The same letter means different
// things per tool (`-t` touches in make, selects toolchains in mvn; `-i` ignores errors in make, logs in gradle), so
// each tool has its own list. Denied: dry-run / listing / touch / "what if" modes and anything that skips tests, masks a
// failing exit status, or rewrites lock files. make/just/rake may bundle short flags (`-kn`), so those match clusters.
const PROP_DENY_RE = /(?:^|\s)(?:-D|-P|--define|--project-prop|--system-prop|--activate-profiles|-p:)\s*\S*?(?:skip|ignore|failure|dry.?run|update|snapshot|golden|exec=true)/i;
const TASK_DENY: readonly { head: RegExp; deny: readonly RegExp[] }[] = [
  { head: /^make\b/, deny: [/(?:^|\s)(?:-[A-Za-z]*[ntqiWo][A-Za-z]*|--(?:dry-run|just-print|recon|touch|question|what-if|new-file|assume-new|old-file|assume-old|ignore-errors|eval))(?=\s|=|$)/] },
  { head: /^just\b/, deny: [/(?:^|\s)(?:-[A-Za-z]*[nlse][A-Za-z]*|--(?:dry-run|list|show|evaluate|edit|init|dump|summary|choose|fmt|variables|changelog|completions|command))(?=\s|=|$)/] },
  { head: /^(?:bundle\s+exec\s+)?rake\b/, deny: [/(?:^|\s)(?:-[A-Za-z]*[nTPDWperEhHV][A-Za-z]*|--(?:dry-run|tasks|prereqs|describe|where|execute|execute-print|execute-continue|require|help|version))(?=\s|=|$)/] },
  { head: /^(?:gradle|gradlew)\b/, deny: [/(?:^|\s)(?:-[mta](?=\s|$)|-[xI]\S*|--(?:dry-run|exclude-task|continuous|init-script|scan|write-locks|update-locks|write-verification-metadata|refresh-dependencies|export-keys|no-rebuild)(?=\s|=|$))/, PROP_DENY_RE] },
  { head: /^(?:mvn|mvnw)\b/, deny: [/(?:^|\s)(?:-v|--version|-h|--help|-fn|--fail-never)(?=\s|=|$)/, PROP_DENY_RE] },
  { head: /^dotnet\b/, deny: [/(?:^|\s)(?:-t|--list-tests|-h|--help|-\?)(?=\s|=|$)/, PROP_DENY_RE] },
];

// ── Verifier command grammar ──────────────────────────────────────────────────
// The done-gate trusts the shell's exit status of a verifier. A form whose status is NOT the verifier's own can
// report success while the verifier failed, so it is "weak": it counts ONLY when the OUTPUT shows positive pass
// evidence AND no failure marker (see verificationProducedEvidence). Direct forms keep tool success + evidence.
//
// command    := "(" body ")" | body                       one outer subshell level, always weak; `2>&1` tokens removed
// body       := ( (set|cd) ";" )* [cdSeg "&&"] pipeline ( "&&" pipeline )* [ ("||" | ";") trailer ]
// pipeline   := verifierSeg ( "|" display )*              display := tail [-N | -n N] | tee [-a]   (never a file, never head)
// trailer    := true | ":" | echo <plain words>           echo only at the top level; its text must hold no digit/pass/ok/success
// verifierSeg:= prefix* core | (bash|sh|zsh|dash) -c "<body>"   nested -c is judged on the inner body, one level deep
// prefix     := `NAME=VALUE`, `env [-u NAME]... [NAME=VALUE]...`, `timeout N[s|m]`, `time [-p]`,
//               `uv|poetry|pipenv run`, `rtk [test]`      each propagates the verifier's exit status
// core       := first `/`-bearing token replaced by its basename, then VERIFY_SIGNAL_RE with no
//               non-executing / mutating flag, no mutating script, and no short no-op form.
// Weak = any pipe, `||`/`;` trailer, `set`/`cd ;` prefix or subshell. A weak form is recognized only when EVERY core
// is a test runner (TEST_CORE_RE): a silent linter has no output to corroborate it, and `grep`/`awk`/`sed`/`sort`/
// `cut`/`head` stages, `rm`, `git commit`, installers or any other command never qualify as display or trailer.
// make/just/rake/gradle/mvn/dotnet cores use a closed tail (see taskCore): any flag not on that tool's TASK_DENY list,
// its value, NAME=VALUE and allow-listed targets; any other bare target (deploy, install, publish, db:drop) rejects.
// Only plain tokens or balanced quotes are accepted: `$`, backticks, backslashes, redirections and grouping
// outside the single subshell are rejected before any stage is read.
const STDERR_MERGE_RE = /(^|\s)2>&1(?=\s|$)/g;
const ASSIGN_PREFIX_RE = /^([A-Za-z_][A-Za-z0-9_]*)=[A-Za-z0-9_./:@+,=%-]*\s+/;
const ENV_PREFIX_RE = /^env(?:\s+-u\s+[A-Za-z_][A-Za-z0-9_]*)*(?:\s+([A-Za-z_][A-Za-z0-9_]*)=[A-Za-z0-9_./:@+,=%-]*)*\s+/;
const TIMEOUT_PREFIX_RE = /^timeout\s+\d+[sm]?\s+/;
const RUNNER_PREFIX_RE = /^(?:uv|poetry|pipenv)\s+run\s+/;
const RTK_PREFIX_RE = /^rtk\s+(?:test\s+)?/;
const TIME_PREFIX_RE = /^time\s+(?:-p\s+)?/;
const CD_SEGMENT_RE = /^cd\s+(?:(?:[A-Za-z]:)?[\p{L}\p{N}_./:@+,=~-]+(?:\\[\p{L}\p{N}_.~-]+)*\\?|"(?:[^"$`\\\r\n]|\\[\p{L}\p{N}_.~()\s-])*"|'(?:[^'$`\\\r\n]|\\[\p{L}\p{N}_.~()\s-])*')$/u;
const SET_STMT_RE = /^set(?:\s+(?:-[A-Za-z]+|-o\s+pipefail|pipefail))+$/;
const BINARY_PATH_RE = /^((?:[A-Za-z]:)?[\p{L}\p{N}_.@+\\/-]*[\\/][\p{L}\p{N}_.@+/-]*|[\p{L}\p{N}_.@+-]+\.(?:exe|cmd|bat))(?=\s|$)/iu;
const SHELL_C_RE = /^(?:ba|z|da)?sh\s+(?:-o\s+pipefail\s+)?-[elux]*c\s+(?:"([^"]*)"|'([^']*)')$/;
const POWERSHELL_C_RE = /^(?:powershell|pwsh)(?:\.exe)?(?:\s+(?:-NoProfile|-NoP|-NoLogo|-NoL|-NonInteractive|-NonI|-Sta|-Mta|-(?:ExecutionPolicy|EP|Exec)\s+[A-Za-z]+))*\s+-(?:Command|c)\s+(?:"([^"]*)"|'([^']*)')$/i;

/** Strip `2>&1` ONLY when it appears outside single or double quotes. */
function stripStderrMergeOutsideQuotes(cmd: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) quote = "";
      out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (
      cmd.startsWith("2>&1", i) &&
      (i === 0 || /\s/.test(cmd[i - 1]!)) &&
      (i + 4 === cmd.length || /\s/.test(cmd[i + 4]!))
    ) {
      i += 3;
      continue;
    }
    out += ch;
  }
  return out.trim();
}
// `head` is not display-only (it closes the pipe early, hiding a later failure) and `tee <file>` could overwrite a
// tracked file through a symlink: a verified call is never snapshot-bracketed, so that write would be invisible.
const DISPLAY_STAGE_RE = /^(?:tail(?:\s+(?:-\d+|-n\s*\d+))?|tee(?:\s+-a)?)$/;
/** Echo text that could read as a pass summary (or contains a count) is refused rather than discounted. */
const ECHO_PASSLIKE_RE = /\d|\bpass(?:ed|ing)?\b|\bok\b|success/i;
const TRAILER_RE = /^(?:true|:|echo((?:\s+(?:[A-Za-z0-9_.,:@%+=\/][A-Za-z0-9_.,:@%+=\/-]*|"[^"$`\\]*"|'[^'$`\\]*'))*))$/;
/** Env names that are the env-form of an update/snapshot flag (parity with MUTATING_VERIFY_FLAG_RE). */
const MUTATING_VERIFY_ENV_RE = /UPDATE|SNAPSHOT|GOLDEN/i;
const ENV_ASSIGNMENT_NAME_RE = /([A-Za-z_][A-Za-z0-9_]*)=/g;

/** Result of {@link parseVerifier}: the verifier invocations and how far the shell's exit status can be trusted. */
export interface VerifierParse {
  /** Normalized verifier invocations (wrapper prefixes, `cd`, pipes and trailers stripped). */
  cores: string[];
  /** True when the shell's exit status IS the verifier's own, so tool success is itself the pass signal. */
  trusted: boolean;
  /** Literal text a trailing `echo` prints; the evidence check discounts it so it cannot fake a pass line. */
  echoed: string | null;
}

interface Chain { cores: string[]; weak: boolean; echoed: string | null }

/**
 * Parse a command as a recognized verification, or null when it is not one. See the grammar above for what is
 * accepted and which forms are weak (`trusted: false`).
 */
export function parseVerifier(cmd: string): VerifierParse | null {
  let command = stripStderrMergeOutsideQuotes(cmd.trim());
  if (!command) return null;
  let wrapped = false;
  if (command.startsWith("(") && command.endsWith(")")) {
    command = command.slice(1, -1).trim();
    wrapped = true;
  }
  const chain = parseChain(command, false);
  if (!chain) return null;
  const weak = wrapped || chain.weak;
  if (weak && !chain.cores.every(core => TEST_CORE_RE.test(core))) return null;
  return { cores: chain.cores, trusted: !weak, echoed: chain.echoed };
}

/**
 * Normalized verifier invocations (cores) of a command, or null when the command is not a
 * recognized verification. Wrapper prefixes and a leading `cd <path> &&` are stripped,
 * so flag/script exclusions are judged on the verifier itself, never on the wrappers.
 */
export function verifierCores(cmd: string): string[] | null {
  return parseVerifier(cmd)?.cores ?? null;
}

/**
 * Return true if the backslash at `index` inside `command` is part of a safe Windows
 * path token (supports Unicode filenames and spaces/parens inside quotes; never inside
 * a flag starting with `-`, never escaping a shell operator, quote, newline, or expansion char).
 */
function isSafeWindowsPathBackslash(command: string, index: number, insideQuote = false): boolean {
  const next = command[index + 1];
  if (!next) return false;
  const prev = command[index - 1];
  if (!prev) return false;
  if (!/[\p{L}\p{N}_.~()-]/u.test(next)) return false;
  if (!/[\p{L}\p{N}_.:\\()-]/u.test(prev) && !(insideQuote && prev === " ")) return false;
  let tokenStart = index;
  while (tokenStart > 0 && !/[\s"'&|;<>()]/.test(command[tokenStart - 1]!)) {
    tokenStart--;
  }
  if (command[tokenStart] === "-") return false;
  return true;
}

/**
 * Split on top-level `&&`, `||`, `|` and `;` while leaving quoted text intact. Rejects anything that could change
 * what runs: expansion, escapes (other than safe Windows path separators), newlines, redirections, grouping and a
 * lone `&` outside quotes.
 */
function splitShell(command: string): { stages: string[]; ops: string[] } | null {
  const stages: string[] = [];
  const ops: string[] = [];
  let start = 0;
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "$" || ch === "`") return null;
    if (ch === "\\" && !isSafeWindowsPathBackslash(command, i, quote !== "")) return null;
    if (quote) {
      if (ch === "\n" || ch === "\r") return null;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      const stage = command.slice(start, i).trim();
      if (stage) {
        stages.push(stage);
        ops.push(";");
      }
      start = i + 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if ("<>(){}".includes(ch)) return null;
    let op: string;
    if (ch === "&") {
      if (command[i + 1] !== "&") return null;
      op = "&&";
    } else if (ch === "|") op = command[i + 1] === "|" ? "||" : "|";
    else if (ch === ";") op = ";";
    else continue;
    stages.push(command.slice(start, i).trim());
    ops.push(op);
    i += op.length - 1;
    start = i + 1;
  }
  if (quote) return null;
  stages.push(command.slice(start).trim());
  return stages.some(stage => !stage) ? null : { stages, ops };
}
function parseChain(command: string, nested: boolean): Chain | null {
  const shell = splitShell(command);
  if (!shell) return null;
  const { stages, ops } = shell;
  const last = stages.length - 1;
  let p = 0;
  let weak = false;
  // `set -e;` / `cd x;` change state only; they cannot mask the next command's status, but are not the verifier's own.
  while (p < last && ops[p] === ";" && (SET_STMT_RE.test(stages[p]) || CD_SEGMENT_RE.test(stages[p]))) { weak = true; p++; }
  if (p < last && ops[p] === "&&" && CD_SEGMENT_RE.test(stages[p])) p++;
  const cores: string[] = [];
  let echoed: string | null = null;
  for (;;) {
    const stage = parseStage(stages[p], nested);
    if (!stage) return null;
    cores.push(...stage.cores);
    if (stage.weak) weak = true;
    p++;
    while (p <= last && ops[p - 1] === "|") {
      if (!DISPLAY_STAGE_RE.test(stages[p])) return null;
      weak = true;
      p++;
    }
    if (p > last) break;
    if (ops[p - 1] === "&&") continue;
    // `||` or `;`: exactly one trailing stage that cannot run anything else.
    if (p !== last) return null;
    const trailer = TRAILER_RE.exec(stages[p]);
    if (!trailer) return null;
    if (trailer[1] !== undefined) {
      if (nested) return null; // only a top-level echo is the tail of the whole output, where it can be discounted
      echoed = [...trailer[1].matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(t => t[1] ?? t[2] ?? t[3]).join(" ");
      if (ECHO_PASSLIKE_RE.test(echoed)) return null;
    }
    weak = true;
    break;
  }
  return { cores, weak, echoed };
}

function parseStage(segment: string, nested: boolean): Chain | null {
  const rest = unwrap(segment);
  if (rest === null) return null;
  const shell = SHELL_C_RE.exec(rest) ?? POWERSHELL_C_RE.exec(rest);
  if (shell) return nested ? null : parseChain(shell[1] ?? shell[2], true);
  const core = verifierCore(rest);
  return core ? { cores: [core], weak: false, echoed: null } : null;
}

/** Normalize a binary path token (POSIX `/` or Windows `\`) and strip `.exe`/`.cmd`/`.bat` suffix. */
function normalizeBinaryPrefix(rest: string): string {
  const bin = BINARY_PATH_RE.exec(rest);
  if (!bin) return rest;
  const raw = bin[1]!;
  const sep = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
  let base = sep >= 0 ? raw.slice(sep + 1) : raw;
  base = base.replace(/\.(?:exe|cmd|bat)$/i, "");
  return base + rest.slice(raw.length);
}

/** Strip exit-code-propagating wrapper prefixes and normalize a path-qualified binary; null on a mutating env. */
function unwrap(segment: string): string | null {
  let rest = segment;
  for (;;) { // terminates: every successful match strictly shortens `rest`
    const assign = ASSIGN_PREFIX_RE.exec(rest);
    if (assign) {
      if (MUTATING_VERIFY_ENV_RE.test(assign[1])) return null;
      rest = rest.slice(assign[0].length);
      continue;
    }
    const env = ENV_PREFIX_RE.exec(rest);
    if (env) {
      if ([...env[0].matchAll(ENV_ASSIGNMENT_NAME_RE)].some(m => MUTATING_VERIFY_ENV_RE.test(m[1]))) return null;
      rest = rest.slice(env[0].length);
      continue;
    }
    const other = TIMEOUT_PREFIX_RE.exec(rest) ?? RUNNER_PREFIX_RE.exec(rest) ?? RTK_PREFIX_RE.exec(rest) ?? TIME_PREFIX_RE.exec(rest);
    if (other) {
      rest = rest.slice(other[0].length);
      continue;
    }
    break;
  }
  return normalizeBinaryPrefix(rest);
}

function verifierCore(rest: string): string | null {
  // Flag exclusions are judged with quote characters turned into spaces: `bun test "--update-snapshots"` must not hide
  // the flag behind a quote. A quoted `-k` expression that merely contains a flag-like word fails closed.
  const flat = rest.replace(/["']/g, " ");
  const shortNoOp = /^(?:(?:npx|bunx|bun|npm|pnpm|yarn)\s+(?:(?:run|exec|x|dlx)\s+)?)?tsc\b.*(?:^|\s)-[vV](?=\s|$)/.test(flat)
    || /^(?:make|just|go)\s+.*(?:^|\s)-n(?=\s|$)/.test(flat)
    || PRETTIER_WRITE_RE.test(flat);
  const task = TASK_DENY.find(entry => entry.head.test(rest));
  return !shortNoOp && VERIFY_SIGNAL_RE.test(rest) && !NONEXECUTING_VERIFY_FLAG_RE.test(flat)
    && !MUTATING_VERIFY_FLAG_RE.test(flat) && !MUTATING_VERIFY_SCRIPT_RE.test(flat)
    && !task?.deny.some(re => re.test(flat)) ? rest : null;
}

/**
 * True only when the command itself is a recognized verifier invocation (or a pure `&&`
 * chain of them, optionally led by `cd <path> &&` and wrapped in exit-code-propagating
 * prefixes — see {@link parseVerifier}, which also admits the weak forms). Output is never what
 * RECOGNIZES a command: arbitrary commands can print words such as "tests passed".
 */
export function isVerificationSignal(cmd: string): boolean {
  return parseVerifier(cmd) !== null;
}

// Output evidence. Every pattern is anchored to a summary position so a test TITLE cannot impersonate a summary.
const PASS_LINE_RES: readonly RegExp[] = [
  // bun "12 pass", mocha "12 passing", jest "Tests: 1 failed, 4 passed", vitest "Tests 5 passed", pytest "== 5 passed",
  // playwright "5 passed (3s)", deno "ok | 3 passed"
  /^[ \t=]*(?:ok[ \t]*\|[ \t]*)?(?:Tests?:?[ \t]+)?(?:\d+ [A-Za-z]+(?:[ \t]*[,|][ \t]*|[ \t]+))*[1-9]\d* pass(?:ed|ing)?\b/,
  /^\s*(?:\u2139|#)\s*pass\s+[1-9]\d*\b/, // node --test
  /^ok\s+\S+\s+(?:\(cached\)|[\d.]+s)/, // go (the `[no tests ...]` forms are excluded by the caller)
  /^\s*--- PASS:/, // go test -v
  /^\s*[1-9]\d* examples?, 0 failures?/, // rspec
  /Tests run:\s*[1-9]\d*,\s*Failures:\s*0,\s*Errors:\s*0/, // maven
  /^\s*Passed!.*\bPassed:\s*[1-9]\d*/, // dotnet
  /^OK \([1-9]\d* tests?,/, // phpunit
  /^[ \t]*Executed [1-9]\d* tests?, with 0 failures\b/, // swift xctest
  /^[ \t]*(?:\u2714|✔)?[ \t]*Test run with [1-9]\d* tests? passed\b/, // swift testing
  /^\+[1-9]\d*: All tests passed!/, // flutter / dart
  /^[ \t]*[1-9]\d* tests?, 0 failures\b/, // mix test
  /^100% tests passed, 0 tests failed out of [1-9]\d*/, // ctest
];
const FAILURE_LINE_RES: readonly RegExp[] = [
  /(?:^|[^\d])[1-9]\d*\s+(?:fail(?:ed|ing|ures?)?|errors?)\b/i,
  /\b(?:Failures|Errors|Failed):\s*[1-9]/,
  /^\s*\(fail\)/,
  /^\s*(?:FAIL|FAILED|ERROR)\b/,
  /^\s*--- FAIL/,
  /^\s*panic:|panicked at/,
  /test result: FAILED|\.\.\. FAILED\b|^failures:\s*$/, // cargo
  /^\s*error: .*(?:target|test).*failed|\bcould not compile\b/i, // cargo: the FAILED line can scroll out of a `tail` window
  /^\[ERROR\]|BUILD (?:FAILED|FAILURE)|^FAILURE:/, // maven / gradle
  /Tests run:.*(?:Failures|Errors): [1-9]/, // maven
  /\b(?:ERRORS|FAILURES)!/, // phpunit
  /^\s*Failed!/, // dotnet
  /^\s*(?:\u2139|#)\s*fail\s+[1-9]/,
  /\bSegmentation fault\b|\bBus error\b|\bKilled\b|\btimed out\b/,
  /\berror TS\d+/,
];
/** A line a runner prints for a test that PASSED: its title may legitimately mention "errors" or "failed". */
const PASSED_TITLE_RE = /^\s*(?:\((?:pass|skip|todo)\)|[\u2713\u2714\u221a])/;
/** Explicit "nothing ran" output; only consulted when no positive pass summary is present. */
const NO_TESTS_RE = /(?:^|[^\d])0 pass(?:ed|ing)?\b|(?:^|[^\d])0 examples?\b|\bno tests? (?:ran|found|to run|executed)\b|\bno test files found\b|\bNo test is available\b|\bcollected 0 items\b|\bRan 0 tests\b|\bTests run:\s*0\b|(?:\u2139|#)\s*pass\s+0\b|\bExecuted 0 tests\b|\b0 tests, 0 failures\b|\bNo tests were found\b/i;
const ANSI_RE = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;

function hasPassSummary(text: string): boolean {
  if (/\bBUILD SUCCESSFUL\b/.test(text) && !/\bNO-SOURCE\b/.test(text)) return true; // gradle prints no counts
  if (/test result: ok\.\s+[1-9]\d* passed/.test(text)) return true;
  return text.split(/\r?\n/).some(line => PASS_LINE_RES.some(re => re.test(line)) && !/\[no tests to run\]|\[no test files\]/i.test(line));
}

/**
 * Drop the text a trailing `echo` printed so it cannot supply (or hide) a pass line. The bash tool joins stdout then
 * stderr, so the echo can sit mid-output: every whole-line occurrence goes, and so does a glued trailing suffix.
 */
function withoutEchoText(text: string, echoed: string | null): string {
  if (!echoed) return text;
  const kept = text.split(/\r?\n/).filter(line => line.trim() !== echoed).join("\n");
  const trimmed = kept.trimEnd();
  return trimmed.endsWith(echoed) ? trimmed.slice(0, trimmed.length - echoed.length) : kept;
}

/**
 * Output-side judgment of a verifier run the caller already knows succeeded (exit 0).
 * - Go and Cargo need real test-run evidence, judged on the verifier cores so a wrapped
 *   `timeout 60 go test ./...` or `cd x && cargo test` still needs it.
 * - A direct test runner whose output says nothing ran (`0 pass`, "no tests ran") is not evidence unless a positive
 *   pass summary is also present; silent linters and empty output stay evidence on tool success alone.
 * - A weak form (see the grammar above) has no trustworthy exit status: it needs a positive pass summary and no
 *   failure marker anywhere in the output.
 */
export function verificationProducedEvidence(cmd: string, output: string): boolean {
  const parsed = parseVerifier(cmd);
  const cores = parsed?.cores ?? [cmd.trim()];
  const text = withoutEchoText(output.replace(ANSI_RE, ""), parsed?.echoed ?? null);
  if (cores.some(c => /^go\s+test(?:\s|$)/.test(c))) {
    const summaries = text.split(/\r?\n/).filter(line => /^(?:ok|\?)\s+/.test(line));
    if (!summaries.some(line => !/\[no tests to run\]|\[no test files\]/i.test(line))) return false;
  }
  if (cores.some(c => /^cargo\s+test(?:\s|$)/.test(c))
    && ![...text.matchAll(/test result: ok\.\s+(\d+) passed/g)].some(match => Number(match[1]) > 0)) return false;
  if (!parsed) return true;
  if (!parsed.trusted) {
    const failed = text.split(/\r?\n/).some(line => !PASSED_TITLE_RE.test(line) && FAILURE_LINE_RES.some(re => re.test(line)));
    return hasPassSummary(text) && !failed;
  }
  return !(cores.some(c => TEST_CORE_RE.test(c)) && !hasPassSummary(text) && NO_TESTS_RE.test(text));
}

// ── Standalone script execution recognition ──────────────────────────────────
// Kept strictly separate from `parseVerifier` / `isVerificationSignal`:
//   - `isVerificationSignal("./run.sh")` stays `false`.
//   - Standalone script executions remain snapshot-bracketed in `engine.ts` so side effects are detected.
//   - A clean, direct execution only ever verifies the EXACT script file(s) it ran (never project-wide).
//   - Weak forms (pipes, `;` trailers, `||`, redirections, `-EncodedCommand`, PowerShell `try/catch` or `; $true`)
//     are strictly rejected.

export type StandaloneScriptRunner =
  | "powershell"
  | "python"
  | "node"
  | "bun"
  | "deno"
  | "tsx"
  | "shell"
  | "ruby"
  | "perl"
  | "php"
  | "batch"
  | "direct";

export interface StandaloneScriptInvocation {
  runner: StandaloneScriptRunner;
  rawPath: string;
  ext: string;
  cdPath?: string;
}

export interface StandaloneScriptParse {
  scripts: StandaloneScriptInvocation[];
}

const SCRIPT_KNOWN_EXT_RE = /\.(ps1|sh|bash|zsh|ksh|bat|cmd|py|pyw|js|jsx|mjs|cjs|ts|tsx|mts|cts|rb|pl|php)$/i;
const DIRECT_PATH_PREFIX_RE = /^(?:\.\.?[\\/]|\/|[A-Za-z]:[\\/])/;
const PS_SAFE_PRELUDE_RE = /^(?:\$ErrorActionPreference\s*=\s*(?:'Stop'|"Stop")|\[Console\]::OutputEncoding\s*=\s*\[System\.Text\.Encoding\]::UTF8|\$OutputEncoding\s*=\s*\[System\.Text\.Encoding\]::UTF8)$/i;
const PS_SET_LOCATION_RE = /^(?:Set-Location|cd)\s+(?:'([^']*)'|"([^"$`\\\r\n]*)"|([\p{L}\p{N}_./:\\~()-]+\\?))$/iu;

/** Tokenize a single direct command segment, allowing quotes and safe Windows path backslashes. */
function tokenizeDirect(segment: string, allowPowerShellCommandArg = false): { value: string; quoted: boolean }[] | null {
  const tokens: { value: string; quoted: boolean }[] = [];
  let i = 0;
  const n = segment.length;
  while (i < n) {
    while (i < n && (segment[i] === " " || segment[i] === "\t")) i++;
    if (i >= n) break;
    const prevLower = tokens.length > 0 && !tokens[tokens.length - 1]!.quoted ? tokens[tokens.length - 1]!.value.toLowerCase() : "";
    const isPsCmdBody = allowPowerShellCommandArg && (prevLower === "-command" || prevLower === "-c");
    const ch = segment[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      const start = i;
      while (i < n && segment[i] !== quote) {
        const c = segment[i]!;
        if (c === "\r" || c === "\n") return null;
        if (c === "`") return null;
        if (c === "$" && quote === '"' && !isPsCmdBody) return null;
        if (c === "\\" && !isSafeWindowsPathBackslash(segment, i, true)) return null;
        i++;
      }
      if (i >= n) return null;
      tokens.push({ value: segment.slice(start, i), quoted: true });
      i++;
      if (i < n && segment[i] !== " " && segment[i] !== "\t") return null;
      continue;
    }
    const start = i;
    while (i < n && segment[i] !== " " && segment[i] !== "\t") {
      const c = segment[i]!;
      if (c === '"' || c === "'" || c === "$" || c === "`" || c === "\r" || c === "\n") return null;
      if ("<>(){}|;".includes(c)) return null;
      if (c === "&") return null;
      if (c === "\\" && !isSafeWindowsPathBackslash(segment, i, false)) return null;
      i++;
    }
    tokens.push({ value: segment.slice(start, i), quoted: false });
  }
  return tokens;
}

/** Check trailing script arguments contain no shell metacharacters, expansions, or batch/PS interpolation. */
function safeScriptArgs(tokens: { value: string; quoted: boolean }[], runner?: StandaloneScriptRunner): boolean {
  for (const tok of tokens) {
    if (tok.value.includes("\r") || tok.value.includes("\n")) return false;
    if (!tok.quoted && /[<>(){}|;&$`]/.test(tok.value)) return false;
    if (tok.quoted) {
      if (tok.value.includes("`") || tok.value.includes("$(")) return false;
      if (runner === "batch" && /%[A-Za-z_][\w]*%/.test(tok.value)) return false;
    }
  }
  return true;
}

function scriptExtOf(rawPath: string): string | null {
  const m = SCRIPT_KNOWN_EXT_RE.exec(rawPath);
  return m ? `.${m[1]!.toLowerCase()}` : null;
}

function stripRunnerBasename(token: string): string {
  const sep = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  const base = sep >= 0 ? token.slice(sep + 1) : token;
  return base.replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}

/**
 * Split a direct `&&` chain for standalone script executions.
 * Rejects `|`, `||`, `;`, `<`, `>`, `(`, `)`, `{`, `}`, `` ` ``, `\r`, `\n`, `$`,
 * and lone `&` EXCEPT when `&` is a PowerShell call operator immediately after start / `&&`.
 */
function splitStrictAndChain(command: string): string[] | null {
  const stages: string[] = [];
  let start = 0;
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\r" || ch === "\n" || ch === "`") return null;
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if ("<>(){}|;".includes(ch)) return null;
    if (ch === "$") return null;
    if (ch === "\\" && !isSafeWindowsPathBackslash(command, i, false)) return null;
    if (ch === "&") {
      if (command[i + 1] === "&") {
        const seg = command.slice(start, i).trim();
        if (!seg) return null;
        stages.push(seg);
        i++;
        start = i + 1;
        continue;
      }
      // Allow a lone `&` ONLY as the leading PowerShell call operator of the current stage.
      const before = command.slice(start, i).trim();
      if (before !== "") return null;
    }
  }
  if (quote) return null;
  const tail = command.slice(start).trim();
  if (!tail) return null;
  stages.push(tail);
  return stages;
}

/**
 * Parse the inner string of PowerShell `-Command` / `-c`.
 * Permits ONLY optional safe prelude statements separated by `;` followed by a single
 * `[&] <path.ps1> [safe args]` invocation — nothing may follow the script invocation.
 */
function parsePowerShellCommandBody(body: string, baseCdPath?: string): StandaloneScriptInvocation | null {
  const trimmed = stripStderrMergeOutsideQuotes(body.trim());
  if (!trimmed || trimmed.includes("\r") || trimmed.includes("\n") || trimmed.includes("`")) return null;
  const parts: string[] = [];
  let start = 0;
  let quote = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ";") {
      parts.push(trimmed.slice(start, i).trim());
      start = i + 1;
      continue;
    }
    if ("<>(){}|".includes(ch)) return null;
    if (ch === "&") {
      const before = trimmed.slice(start, i).trim();
      if (before !== "" || trimmed[i + 1] === "&") return null;
    }
  }
  if (quote) return null;
  parts.push(trimmed.slice(start).trim());
  if (parts.some(p => !p)) return null;

  let cdPath = baseCdPath;
  for (let i = 0; i < parts.length - 1; i++) {
    const stmt = parts[i]!;
    if (PS_SAFE_PRELUDE_RE.test(stmt)) continue;
    const loc = PS_SET_LOCATION_RE.exec(stmt);
    if (loc) {
      cdPath = loc[1] ?? loc[2] ?? loc[3];
      continue;
    }
    return null;
  }
  let last = parts[parts.length - 1]!;
  if (last.startsWith("&")) last = last.slice(1).trim();
  if (!last) return null;
  const tokens = tokenizeDirect(last);
  if (!tokens || tokens.length === 0) return null;
  const rawPath = tokens[0]!.value;
  if (scriptExtOf(rawPath) !== ".ps1") return null;
  if (!safeScriptArgs(tokens.slice(1), "powershell")) return null;
  return { runner: "powershell", rawPath, ext: ".ps1", cdPath };
}

function parseSinglePowerShellWrapper(
  tokens: { value: string; quoted: boolean }[],
  cdPath?: string,
): StandaloneScriptInvocation | null {
  let i = 1;
  let workDir = cdPath;
  let explicitFile = false;
  while (i < tokens.length) {
    const tok = tokens[i]!.value;
    const lower = tok.toLowerCase();
    if (!tokens[i]!.quoted && tok.startsWith("-")) {
      if (/^-(?:encodedcommand|ec|enc|e|encodedarguments|noexit|noe|whatif|help|h|\?|version|v|-help|-version)$/.test(lower)) {
        return null;
      }
      if (/^-(?:noprofile|nop|nologo|nol|noninteractive|noni|sta|mta|login|l)$/.test(lower)) {
        i++;
        continue;
      }
      if (/^-(?:executionpolicy|ep|exec|outputformat|of|inputformat|if|windowstyle|w)$/.test(lower)) {
        if (i + 1 >= tokens.length) return null;
        i += 2;
        continue;
      }
      if (/^-(?:workingdirectory|wd)$/.test(lower)) {
        if (i + 1 >= tokens.length) return null;
        workDir = tokens[i + 1]!.value;
        i += 2;
        continue;
      }
      if (lower === "-file" || lower === "-f") {
        if (i + 1 >= tokens.length) return null;
        explicitFile = true;
        i++;
        break;
      }
      if (lower === "-command" || lower === "-c") {
        if (i + 1 !== tokens.length - 1) return null; // nothing may follow `-Command "..."`
        return parsePowerShellCommandBody(tokens[i + 1]!.value, workDir);
      }
      return null;
    }
    break;
  }
  if (i >= tokens.length) return null;
  const rawPath = tokens[i]!.value;
  const ext = scriptExtOf(rawPath);
  if (ext !== ".ps1") return null;
  if (!explicitFile && !rawPath.toLowerCase().endsWith(".ps1")) return null;
  if (!safeScriptArgs(tokens.slice(i + 1))) return null;
  return { runner: "powershell", rawPath, ext: ".ps1", cdPath: workDir };
}

function parseStandaloneStage(segment: string, cdPath: string | undefined, nested: boolean): StandaloneScriptInvocation | null {
  let trimmed = segment.trim();
  if (!trimmed) return null;
  // Direct PowerShell call operator `& .\fetch_rss.ps1 [args]`.
  let hadCallOp = false;
  if (trimmed.startsWith("&")) {
    hadCallOp = true;
    trimmed = trimmed.slice(1).trim();
    if (!trimmed) return null;
  }

  // Strip safe exit-code-propagating wrapper prefixes (env, timeout, time, uv/poetry/pipenv run, rtk).
  let rest = trimmed;
  if (!hadCallOp) {
    for (;;) {
      const assign = ASSIGN_PREFIX_RE.exec(rest);
      if (assign) {
        if (MUTATING_VERIFY_ENV_RE.test(assign[1]!)) return null;
        rest = rest.slice(assign[0].length);
        continue;
      }
      const env = ENV_PREFIX_RE.exec(rest);
      if (env) {
        if ([...env[0].matchAll(ENV_ASSIGNMENT_NAME_RE)].some(m => MUTATING_VERIFY_ENV_RE.test(m[1]!))) return null;
        rest = rest.slice(env[0].length);
        continue;
      }
      const other = TIMEOUT_PREFIX_RE.exec(rest) ?? RUNNER_PREFIX_RE.exec(rest) ?? RTK_PREFIX_RE.exec(rest) ?? TIME_PREFIX_RE.exec(rest);
      if (other) {
        rest = rest.slice(other[0].length);
        continue;
      }
      break;
    }
  }

  // One level of `bash -c "..."` / `sh -c '...'`.
  if (!hadCallOp && !nested) {
    const shC = SHELL_C_RE.exec(rest);
    if (shC) {
      const inner = parseStandaloneScriptExecutionInner(shC[1] ?? shC[2] ?? "", cdPath, true);
      return inner && inner.length === 1 ? inner[0]! : null;
    }
  }

  const tokens = tokenizeDirect(rest, /^(?:powershell|pwsh)(?:\.exe)?\s/i.test(rest) || /[\\/](?:powershell|pwsh)(?:\.exe)?\s/i.test(rest));
  if (!tokens || tokens.length === 0) return null;
  const first = tokens[0]!.value;

  if (hadCallOp) {
    if (scriptExtOf(first) !== ".ps1") return null;
    if (!safeScriptArgs(tokens.slice(1))) return null;
    return { runner: "powershell", rawPath: first, ext: ".ps1", cdPath };
  }

  const bin = stripRunnerBasename(first);

  // PowerShell wrapper (`powershell`, `powershell.exe`, `pwsh`, `pwsh.exe`).
  if (bin === "powershell" || bin === "pwsh") {
    return parseSinglePowerShellWrapper(tokens, cdPath);
  }

  // Python (`python`, `python3`, `python3.11`, `py`).
  if (/^(?:python(?:3(?:\.\d+)?)?|py)$/.test(bin)) {
    let i = 1;
    while (i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith("-")) {
      const f = tokens[i]!.value;
      if (/^-(?:c|m|i|h|V|-help|-version)$/.test(f)) return null;
      if (/^-(?:u|B|E|s|S|O|OO|I|3(?:\.\d+)?)$/.test(f)) { i++; continue; }
      if (f === "-W" || f === "-X") { if (i + 1 >= tokens.length) return null; i += 2; continue; }
      return null;
    }
    if (i >= tokens.length) return null;
    const rawPath = tokens[i]!.value;
    const ext = scriptExtOf(rawPath);
    if (ext !== ".py" && ext !== ".pyw") return null;
    if (!safeScriptArgs(tokens.slice(i + 1))) return null;
    return { runner: "python", rawPath, ext, cdPath };
  }

  // Node.js.
  if (bin === "node") {
    let i = 1;
    while (i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith("-")) {
      const f = tokens[i]!.value;
      if (/^(?:-e|--eval|-p|--print|-i|-v|-h|--help|--version|-c|--check|--test|--inspect.*)$/.test(f)) return null;
      if (/^(?:--env-file=\S+|--experimental-[\w-]+|--no-warnings|--enable-source-maps)$/.test(f)) { i++; continue; }
      if (f === "--env-file") { if (i + 1 >= tokens.length) return null; i += 2; continue; }
      return null;
    }
    if (i >= tokens.length) return null;
    const rawPath = tokens[i]!.value;
    const ext = scriptExtOf(rawPath);
    if (!ext || ![".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"].includes(ext)) return null;
    if (!safeScriptArgs(tokens.slice(i + 1))) return null;
    return { runner: "node", rawPath, ext, cdPath };
  }

  // Bun (`bun [run] <file.(ts|tsx|mts|cts|js|jsx|mjs|cjs)>`).
  if (bin === "bun") {
    let i = 1;
    if (i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value === "run") i++;
    while (i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith("-")) {
      const f = tokens[i]!.value;
      if (/^(?:-e|--eval|-p|--print|-v|-h|--help|--version|--watch|--hot)$/.test(f)) return null;
      if (/^(?:--env-file=\S+|--smol|--bun)$/.test(f)) { i++; continue; }
      if (f === "--env-file") { if (i + 1 >= tokens.length) return null; i += 2; continue; }
      return null;
    }
    if (i >= tokens.length) return null;
    const rawPath = tokens[i]!.value;
    const ext = scriptExtOf(rawPath);
    if (!ext || ![".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) return null;
    if (!safeScriptArgs(tokens.slice(i + 1))) return null;
    return { runner: "bun", rawPath, ext, cdPath };
  }

  // Deno (`deno run ... <file>`).
  if (bin === "deno" && tokens[1] && !tokens[1].quoted && tokens[1].value === "run") {
    let i = 2;
    while (i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith("-")) {
      const f = tokens[i]!.value;
      if (/^(?:--allow-[\w-]+(?:=\S+)?|-A|--no-prompt|-q|--quiet|--no-check|--env-file(?:=\S+)?)$/.test(f)) { i++; continue; }
      return null;
    }
    if (i >= tokens.length) return null;
    const rawPath = tokens[i]!.value;
    const ext = scriptExtOf(rawPath);
    if (!ext || ![".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) return null;
    if (!safeScriptArgs(tokens.slice(i + 1))) return null;
    return { runner: "deno", rawPath, ext, cdPath };
  }

  // tsx / ts-node (optionally via npx/bunx).
  if ((bin === "npx" || bin === "bunx") && tokens[1] && !tokens[1].quoted && /^(?:tsx|ts-node)$/i.test(tokens[1].value)) {
    const rawPath = tokens[2]?.value;
    const ext = rawPath ? scriptExtOf(rawPath) : null;
    if (!rawPath || !ext || ![".ts", ".tsx", ".mts", ".cts"].includes(ext)) return null;
    if (!safeScriptArgs(tokens.slice(3))) return null;
    return { runner: "tsx", rawPath, ext, cdPath };
  }
  if (bin === "tsx" || bin === "ts-node") {
    const rawPath = tokens[1]?.value;
    const ext = rawPath ? scriptExtOf(rawPath) : null;
    if (!rawPath || !ext || ![".ts", ".tsx", ".mts", ".cts"].includes(ext)) return null;
    if (!safeScriptArgs(tokens.slice(2))) return null;
    return { runner: "tsx", rawPath, ext, cdPath };
  }

  // POSIX shell executing a script file (not `-c` / `-i` / `-v` / `-h`).
  if (/^(?:ba|z|da|a)?sh$/.test(bin)) {
    let i = 1;
    while (i < tokens.length && !tokens[i]!.quoted && tokens[i]!.value.startsWith("-")) {
      const f = tokens[i]!.value;
      if (/^-[euxn]+$/.test(f)) { i++; continue; }
      if (f === "-o" && tokens[i + 1]?.value === "pipefail") { i += 2; continue; }
      return null;
    }
    if (i >= tokens.length) return null;
    const rawPath = tokens[i]!.value;
    const ext = scriptExtOf(rawPath);
    if (!ext || ![".sh", ".bash", ".zsh", ".ksh"].includes(ext)) return null;
    if (!safeScriptArgs(tokens.slice(i + 1))) return null;
    return { runner: "shell", rawPath, ext, cdPath };
  }

  // Ruby / Perl / PHP.
  if (bin === "ruby" || bin === "perl" || bin === "php") {
    const expectedExt = bin === "ruby" ? ".rb" : bin === "perl" ? ".pl" : ".php";
    const rawPath = tokens[1]?.value;
    if (!rawPath || scriptExtOf(rawPath) !== expectedExt) return null;
    if (!safeScriptArgs(tokens.slice(2))) return null;
    return { runner: bin, rawPath, ext: expectedExt, cdPath };
  }

  // Windows batch via `cmd /c <file.(bat|cmd)>`.
  if (bin === "cmd" && tokens[1] && !tokens[1].quoted && tokens[1].value.toLowerCase() === "/c") {
    const rawPath = tokens[2]?.value;
    const ext = rawPath ? scriptExtOf(rawPath) : null;
    if (!rawPath || (ext !== ".bat" && ext !== ".cmd")) return null;
    if (!safeScriptArgs(tokens.slice(3), "batch")) return null;
    return { runner: "batch", rawPath, ext, cdPath };
  }

  // Direct executable script path (`./fetch_rss.ps1`, `.\fetch_rss.ps1`, `/path/run.sh`, `C:\dir\run.py`).
  if (DIRECT_PATH_PREFIX_RE.test(first)) {
    const ext = scriptExtOf(first);
    if (!ext) return null;
    if (!safeScriptArgs(tokens.slice(1))) return null;
    const runner: StandaloneScriptRunner = ext === ".ps1"
      ? "powershell"
      : (ext === ".sh" || ext === ".bash" || ext === ".zsh" || ext === ".ksh")
        ? "shell"
        : (ext === ".py" || ext === ".pyw")
          ? "python"
          : (ext === ".bat" || ext === ".cmd")
            ? "batch"
            : "direct";
    return { runner, rawPath: first, ext, cdPath };
  }

  return null;
}

function parseStandaloneScriptExecutionInner(
  cmd: string,
  baseCdPath: string | undefined,
  nested: boolean,
): StandaloneScriptInvocation[] | null {
  const command = stripStderrMergeOutsideQuotes(cmd.trim());
  if (!command) return null;
  const stages = splitStrictAndChain(command);
  if (!stages || stages.length === 0) return null;

  let start = 0;
  let cdPath = baseCdPath;
  if (stages.length > 1) {
    const cdStage = stages[0]!.replace(/\\(?=$)/, "");
    const cdMatch = CD_SEGMENT_RE.exec(stages[0]!) ?? CD_SEGMENT_RE.exec(cdStage);
    if (cdMatch) {
      const cdToks = tokenizeDirect(cdStage);
      if (!cdToks || cdToks.length !== 2) return null;
      cdPath = cdToks[1]!.value;
      start = 1;
    }
  }
  const scripts: StandaloneScriptInvocation[] = [];
  for (let i = start; i < stages.length; i++) {
    const parsed = parseStandaloneStage(stages[i]!, cdPath, nested);
    if (!parsed) return null;
    scripts.push(parsed);
  }
  return scripts.length > 0 ? scripts : null;
}

/**
 * Parse a direct standalone script execution (e.g. `pwsh -File fetch_rss.ps1`,
 * `powershell -NoProfile -ExecutionPolicy Bypass -File .\fetch_rss.ps1`,
 * `& .\fetch_rss.ps1`, `python3 fetch.py`, `node tool.mjs`, `bash helper.sh`).
 *
 * Returns null for any weak/chained/masked form (`; echo ok`, `; $true`, `|| true`,
 * pipes, redirections, `-EncodedCommand`, `try/catch`, inline `-c`/`-e`).
 */
export function parseStandaloneScriptExecution(cmd: string): StandaloneScriptParse | null {
  const scripts = parseStandaloneScriptExecutionInner(cmd, undefined, false);
  return scripts ? { scripts } : null;
}

export interface ScopedSyntaxCheck {
  kind: "shell_syntax" | "shellcheck" | "json_syntax";
  files: string[];
  cdPath?: string;
}

/**
 * Parse a direct, read-only single-file syntax check (`bash -n <file>`, `shellcheck <file>`,
 * `jq empty <file>`). Kept strictly separate from `parseVerifier` so checking one file
 * (or `/dev/null`) can NEVER clear unrelated or project-wide mutations.
 */
export function parseScopedSyntaxCheck(cmd: string): ScopedSyntaxCheck | null {
  const command = stripStderrMergeOutsideQuotes(cmd.trim());
  if (!command) return null;
  const stages = splitStrictAndChain(command);
  if (!stages || stages.length > 2) return null;
  let cdPath: string | undefined;
  let target = stages[0]!;
  if (stages.length === 2) {
    const cdStage = stages[0]!.replace(/\\(?=$)/, "");
    if (!CD_SEGMENT_RE.test(stages[0]!) && !CD_SEGMENT_RE.test(cdStage)) return null;
    const cdToks = tokenizeDirect(cdStage);
    if (!cdToks || cdToks.length !== 2) return null;
    cdPath = cdToks[1]!.value;
    target = stages[1]!;
  }
  const tokens = tokenizeDirect(target);
  if (!tokens || tokens.length < 2) return null;
  const bin = stripRunnerBasename(tokens[0]!.value);
  const rejectNull = (f: string) => f === "/dev/null" || f.toLowerCase() === "nul";

  if (/^(?:ba|z|da)?sh$/.test(bin) && !tokens[1]!.quoted && tokens[1]!.value === "-n") {
    const files = tokens.slice(2).map(t => t.value);
    if (files.length === 0 || tokens.slice(2).some(t => !t.quoted && t.value.startsWith("-"))) return null;
    if (files.some(rejectNull)) return null;
    return { kind: "shell_syntax", files, cdPath };
  }

  if (bin === "shellcheck") {
    const files: string[] = [];
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (!tok.quoted && tok.value.startsWith("-")) {
        if (/^(?:-V|--version|-h|--help|--list-optional)$/.test(tok.value)) return null;
        if (/^(?:-e|-s|-f|-S|-P|--exclude|--shell|--format|--severity|--source-path)$/.test(tok.value)) {
          if (i + 1 >= tokens.length) return null;
          i++;
          continue;
        }
        if (/^(?:--(?:exclude|shell|format|severity|source-path)=[A-Za-z0-9_.,:/\\-]+|-[xao])$/.test(tok.value)) continue;
        return null;
      }
      files.push(tok.value);
    }
    if (files.length === 0 || files.some(rejectNull)) return null;
    return { kind: "shellcheck", files, cdPath };
  }

  if (bin === "jq" && !tokens[1]!.quoted && tokens[1]!.value === "empty") {
    const files = tokens.slice(2).map(t => t.value);
    if (files.length === 0 || tokens.slice(2).some(t => !t.quoted && t.value.startsWith("-"))) return null;
    if (files.some(rejectNull)) return null;
    return { kind: "json_syntax", files, cdPath };
  }

  return null;
}

const POWERSHELL_ERROR_RECORD_RES: readonly RegExp[] = [
  /\bFullyQualifiedErrorId\s*:/,
  /\bCategoryInfo\s*:/,
  /^\s*At\s+.+\.ps1:\d+\s+char:\d+/m,
  /^\s*위치\s+.+\.ps1:\d+\s+문자:\d+/m,
  /용어가\s+cmdlet/i,
  /\bLine\s+\|\s*\r?\n\s*\d+\s*\|/,
  /^\s*(?:ParserError|RuntimeException|CommandNotFoundException|MethodInvocationException|ParameterBindingException):/m,
  /The term '[^']+' is not recognized as (?:the name of a cmdlet|a name of a cmdlet)/i,
  /cannot be loaded because running scripts is disabled on this system/i,
  /^\s*Write-Error\s*:/m,
];

const PYTHON_ERROR_RES: readonly RegExp[] = [
  /^Traceback \(most recent call last\):/m,
  /^\s*(?:SyntaxError|IndentationError|ModuleNotFoundError|ImportError|FileNotFoundError|PermissionError|ZeroDivisionError|KeyError|ValueError|TypeError|AttributeError|NameError|RuntimeError|OSError):/m,
];

const SHELL_ERROR_RES: readonly RegExp[] = [
  /syntax error near unexpected token/i,
  /:\s*line \d+:.*(?:command not found|syntax error|No such file or directory|Permission denied)/i,
];

const BATCH_ERROR_RES: readonly RegExp[] = [
  /is not recognized as an internal or external command/i,
];

/**
 * Verify a standalone script's stdout/stderr (given exit code 0) did not contain
 * structural interpreter error records (notably PowerShell non-terminating errors
 * in both PS 5.1 NormalView/Korean and PS 7 ConciseView that exit 0).
 * Intentionally avoids flagging generic prose words like "error" or "fail" in normal output.
 */
export function standaloneScriptOutputClean(
  runner: StandaloneScriptRunner,
  ext: string,
  output: string,
): boolean {
  const text = output.replace(ANSI_RE, "");
  const lowerExt = ext.toLowerCase();
  if (runner === "powershell" || lowerExt === ".ps1") {
    return !POWERSHELL_ERROR_RECORD_RES.some(re => re.test(text));
  }
  if (runner === "python" || lowerExt === ".py" || lowerExt === ".pyw") {
    return !PYTHON_ERROR_RES.some(re => re.test(text));
  }
  if (runner === "shell" || [".sh", ".bash", ".zsh", ".ksh"].includes(lowerExt)) {
    return !SHELL_ERROR_RES.some(re => re.test(text));
  }
  if (runner === "batch" || lowerExt === ".bat" || lowerExt === ".cmd") {
    return !BATCH_ERROR_RES.some(re => re.test(text));
  }
  return true;
}

/** Marker that prefixes a candidate answer the completion gate never accepted. */
export const UNVERIFIED_MARKER = "UNVERIFIED";

/**
 * Result text when completion was rejected GUARD_LIMITS.MAX_DONE_CORRECTIONS times. Keeps the
 * model's last candidate answer, never presents it as accepted, and keeps the gate reason.
 */
export function formatRejectedCompletion(candidate: string, corrections: number, rejection: string): string {
  const stop = `Stopped: completion rejected after ${corrections} correction${corrections === 1 ? "" : "s"}. ${rejection}`;
  const answer = candidate.trim();
  if (!answer) return stop;
  return `${UNVERIFIED_MARKER} - the completion gate did not accept this answer; treat it as unconfirmed.\n\n${answer}\n\n${stop}`;
}

/**
 * Result-aware repeat nudge: tells the model WHY repeating the call won't help and what
 * to try instead, tailored to the repeated tool and its last actual result. When the
 * previous attempt FAILED, prepend a reflection directive so the model extracts the
 * lesson and changes tool/arguments instead of retrying the same failing call unchanged.
 */
export function repeatHint(tool: string, prev?: { success: boolean; output: string }): string {
  const out = prev?.output ?? "";
  const empty = !prev || !prev.success || out.trim() === "" || /no match|0 match|no result|not found|no file/i.test(out);
  const failed = prev !== undefined && !prev.success;
  const reflect = failed
    ? "The previous attempt FAILED — don't retry it unchanged; state what its result tells you, then change the tool or its arguments. "
    : "";
  let base: string;
  if (tool === "search" || tool === "find" || tool === "ls") {
    base = empty
      ? `That '${tool}' returned nothing useful and will again — BROADEN it (a looser pattern, a parent directory, or a different tool such as ${tool === "search" ? "find" : "search"}), or call done if this lookup isn't needed.`
      : `That '${tool}' already returned results — open one of the hits with read, or move on; re-running it changes nothing.`;
  } else if (tool === "read") {
    base = `You already read that and its content is unchanged — use what you read, or read a DIFFERENT file.`;
  } else if (tool === "bash") {
    base = `That command already ran with the same output — change the command, or call done.`;
  } else {
    base = `That call's result is unchanged — take a different action, or call done.`;
  }
  return reflect + base;
}

/** Inputs for the done-verification gate. */
export interface DoneGateInput {
  /** A write/edit succeeded this turn. */
  sawMutation: boolean;
  /** The most recent recognized test/build/typecheck/lint command succeeded. */
  sawVerification: boolean;
  /**
   * A mutation landed AFTER the most recent successful verification — so the
   * passing test/build no longer reflects the current tree. Optional; defaults
   * to false, in which case the gate uses the order-insensitive `sawVerification`.
   */
  verificationStale?: boolean;
  /** The run-command of the most recent still-failing post-turn hook, or null. */
  pendingHookFailure: string | null;
  /**
   * Why the host could not measure a shell call's effect on the workspace this turn (snapshot cap or
   * error), when that happened. Such a call is counted as a possible mutation, so the gate says why
   * instead of claiming files were modified.
   */
  unmeasured?: string;
  /**
   * Paths a shell call's before/after snapshot saw change (`modified a.json; added b.txt`), when the evidence
   * came from a shell bracket. Lets the model and user judge whether the command or an unrelated process wrote them.
   */
  shellChanged?: string;
  /** Workspace-detected verification commands to suggest (omit for legacy fallback list). */
  suggestedCommands?: readonly string[];
  /** Currently unverified file paths for context-aware messages. */
  unverifiedPaths?: readonly string[];
  /** Whether the workspace has a recognized build/test runner manifest. */
  hasProjectRunner?: boolean;
}

const DEFAULT_SUGGESTED_HINT =
  "(e.g. a standalone bash call such as 'bun test', 'bun run typecheck', 'tsc --noEmit', 'npm test', 'pytest', 'cargo test', or 'go test ./...')";

/**
 * Format verification command suggestions for completion-gate feedback.
 * When `suggestedCommands` is omitted, keeps the legacy fallback list for backwards compatibility.
 */
export function formatSuggestedCommandsHint(
  suggestedCommands?: readonly string[],
  hasProjectRunner?: boolean,
): string {
  if (suggestedCommands === undefined) return DEFAULT_SUGGESTED_HINT;
  if (suggestedCommands.length > 0) {
    const list = suggestedCommands.map(c => `'${c}'`).join(", ");
    const scratchNote = hasProjectRunner === false
      ? ", or remove temporary scratch files created this turn if no workspace change was intended"
      : "";
    return `(e.g. ${list}${scratchNote})`;
  }
  return "(or remove temporary scratch files created this turn if no workspace change was intended)";
}

/** Verdict from {@link classifyDoneGate}: whether to bounce `done`, and the message. */
export interface DoneGateVerdict {
  state: Extract<GuardState, "done_ok" | "done_unverified" | "done_stale_verification" | "done_hook_failing">;
  /** When true, completion must remain blocked until the condition is resolved. */
  block: boolean;
  /** Corrective message to push back on `done`; empty when `state === "done_ok"`. */
  message: string;
}

/**
 * Classify whether a `done` should be accepted or bounced.
 *
 * A turn that MUTATED files remains blocked while verification is missing/failed,
 * STALE (a passing run predates the last edit), or a post-turn hook is still failing.
 * The caller bounds corrective retries without converting rejection into success.
 */
export function classifyDoneGate(input: DoneGateInput): DoneGateVerdict {
  const hookFailing = input.pendingHookFailure !== null;
  const stale = input.sawVerification && input.verificationStale === true;
  const block = input.sawMutation && (!input.sawVerification || stale || hookFailing);
  if (!block) return { state: "done_ok", block: false, message: "" };
  const hint = formatSuggestedCommandsHint(input.suggestedCommands, input.hasProjectRunner);
  // A reply alone never clears this gate: only a passing verification does, or the budget running out.
  const escape = "Only a passing verification command clears this check; if none applies, the answer is returned labelled UNVERIFIED once the correction budget is spent.";
  const changedNote = input.shellChanged
    ? ` Note: around a shell/computer call the host saw these paths change: ${input.shellChanged}. ` +
      `Something other than your commands may have written them (another process, or your own background job). ${escape}`
    : "";
  const unmeasuredNote = changedNote + (input.unmeasured
    ? ` Note: the host could not measure a shell/computer call's effect on the workspace (${input.unmeasured}), so it is counted as a possible file change. ${escape}`
    : "");
  if (hookFailing) {
    return {
      state: "done_hook_failing",
      block: true,
      message:
        `Your latest mutation left the post-turn hook "${input.pendingHookFailure}" FAILING (non-zero exit) — its diagnostics were shown in the tool result above. ` +
        "Fix the reported problems (the hook re-runs on your next mutation), then call done.",
    };
  }
  if (stale) {
    return {
      state: "done_stale_verification",
      block: true,
      message:
        "You verified earlier, but then modified files again — your last passing test/build no longer reflects the current tree. " +
        `Re-run the narrowest verification command against the latest changes ${hint}, then call done.` +
        unmeasuredNote,
    };
  }
  return {
    state: "done_unverified",
    block: true,
    message:
      "You modified files this turn but have no passing verification (no test/build/typecheck command succeeded, or the latest recognized verification failed). " +
      `Run the narrowest command that proves your change works ${hint}, then call done.` +
      unmeasuredNote,
  };
}

/** Snapshot of a frozen probe run for Harness² Propose–Probe–Compose gating. */
export interface ProbeSummaryInput {
  passedChecks: number;
  totalChecks: number;
  checkStatuses: Record<string, boolean>;
  budgetOk: boolean;
  hasChanges?: boolean;
}

export interface ProbeRegressionVerdict {
  adopt: boolean;
  regressedChecks: string[];
  reason: string;
}

/**
 * Pure c8 Compose gate: decides whether an isolated candidate probe may be
 * composed into the workspace without regressing baseline checks or prompt budget.
 */
export function classifyProbeRegression(
  base: ProbeSummaryInput,
  candidate: ProbeSummaryInput,
): ProbeRegressionVerdict {
  if (candidate.hasChanges === false) {
    return { adopt: false, regressedChecks: [], reason: "no-op: candidate produced no changes" };
  }
  if (!candidate.budgetOk) {
    return {
      adopt: false,
      regressedChecks: [],
      reason: base.budgetOk
        ? "prompt-budget regression: always-on discipline prompt exceeded ceiling"
        : "prompt-budget exceeded ceiling",
    };
  }
  const regressedChecks = Object.entries(base.checkStatuses)
    .filter(([name, passed]) => passed && candidate.checkStatuses[name] === false)
    .map(([name]) => name);
  if (regressedChecks.length > 0) {
    return {
      adopt: false,
      regressedChecks,
      reason: `probe regression in: ${regressedChecks.join(", ")}`,
    };
  }
  if (candidate.passedChecks < base.passedChecks) {
    return {
      adopt: false,
      regressedChecks: [],
      reason: `passed checks decreased (${candidate.passedChecks}/${candidate.totalChecks} < ${base.passedChecks}/${base.totalChecks})`,
    };
  }
  if (base.passedChecks < base.totalChecks && candidate.passedChecks <= base.passedChecks) {
    return {
      adopt: false,
      regressedChecks: [],
      reason: `candidate did not improve failing baseline (${candidate.passedChecks}/${candidate.totalChecks})`,
    };
  }
  return {
    adopt: true,
    regressedChecks: [],
    reason: `probe passed (${candidate.passedChecks}/${candidate.totalChecks}) with prompt budget ok`,
  };
}
