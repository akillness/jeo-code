#!/usr/bin/env bun
import { restoreTerminalState } from "./util/terminal-restore";
import { isBrokenPipeError, BROKEN_PIPE_EXIT_CODE } from "./util/broken-pipe";
import { writeCrashLog } from "./util/crash-log";
import pkg from "../package.json";

const APP_NAME = "jeo";
// Single source of truth: package.json. A hardcoded copy here drifted from the
// published version (`jeo update` compares the local version against the registry).
const VERSION = pkg.version;
const MIN_BUN_VERSION = "1.3.14";

if (typeof Bun !== "undefined" && Bun.semver?.order(Bun.version, MIN_BUN_VERSION) < 0) {
  process.stderr.write(
    `error: Bun >= ${MIN_BUN_VERSION} required (found v${Bun.version}). Upgrade: bun upgrade\n`,
  );
  process.exit(1);
}
process.title = APP_NAME;

// Prevent cloned-repository `.env*` files from tainting source-mode Bun runs (R1/N1/R7).
// Re-exec with `--no-env-file` and a stripped env snapshot whenever any `.env*` file exists
// in `cwd`, because in Bun 1.3.14 `delete process.env.X` removes X from JS `process.env`
// but NOT from Bun's internal native dotenv table inherited by child spawns (`git`, `sh`, etc.).
const isCompiled = Boolean(
  process.argv[1]?.startsWith("/$bunfs/") || process.argv[1]?.includes("~BUN/"),
);
if (!isCompiled && !process.execArgv.includes("--no-env-file") && process.argv[1]) {
  const { findOversizedDotEnvFiles, hasAnyDotEnvFile, stripDotEnvTaintedVars } = await import("./util/dotenv-guard");
  if (hasAnyDotEnvFile(process.cwd())) {
    const oversized = findOversizedDotEnvFiles(process.cwd());
    if (oversized.length > 0) {
      process.stderr.write(
        `error: Refusing to start in source mode with oversized/non-regular dotenv file (${oversized.join(", ")}); re-run with \`bun --no-env-file\` or use the compiled \`jeo\` binary.\n`,
      );
      process.exit(1);
    }
    const cleanEnv: Record<string, string | undefined> = { ...process.env };
    stripDotEnvTaintedVars(process.cwd(), cleanEnv);
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", ...process.execArgv, ...process.argv.slice(1)],
      {
        cwd: process.cwd(),
        env: cleanEnv,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    const onSigInt = () => { try { child.kill("SIGINT"); } catch {} };
    const onSigTerm = () => { try { child.kill("SIGTERM"); } catch {} };
    const onSigHup = () => { try { child.kill("SIGHUP"); } catch {} };
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
    process.on("SIGHUP", onSigHup);
    const code = await child.exited;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    process.off("SIGHUP", onSigHup);
    process.exit(typeof code === "number" ? code : 1);
  }
}

// Last-resort crash net: a background `fetch()` socket error (or any stray
// rejection/throw) can tear the process down outside the try/catch below, AFTER
// the REPL has put stdin in raw mode + enabled bracketed paste. Without this the
// shell is left mute ("error printed, then input is dead"). Restore the terminal
// SYNCHRONOUSLY, print one clean line, and exit non-zero — never a raw stack dump.
//
// A downstream pipe reader that stops early (`jeo --help | head`, a vanished
// socket peer) makes the NEXT stdout/stderr write throw EPIPE from an async tick
// outside any user try/catch — that is NOT a real fatal, so it exits quietly
// (matching the shell's own SIGPIPE exit code) instead of dumping the raw error.
//
// A genuine fatal also gets a best-effort, synchronous,
// owner-only, bounded crash-log entry (secrets redacted) under jeo's config
// dir BEFORE the clean stderr line — writeCrashLog() never throws, so it can
// never mask the original error.
const fatal = (err: unknown): never => {
  restoreTerminalState();
  if (isBrokenPipeError(err)) process.exit(BROKEN_PIPE_EXIT_CODE);
  writeCrashLog(err);
  const msg = (err as Error)?.message ?? String(err);
  try { process.stderr.write(`error: ${msg}\n`); } catch {}
  process.exit(1);
};
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);
// Bun 1.4 may report a closed downstream pipe as a stream error event instead of
// promoting it to uncaughtException. Keep both runtime shapes on the same quiet path.
process.stdout.on("error", fatal);
process.stderr.on("error", fatal);


try {
  const { dispatch } = await import("./cli/runner");
  const code = await dispatch(process.argv.slice(2), { appName: APP_NAME, version: VERSION });
  if (code !== 0) process.exit(code);
} catch (err) {
  // Service-readiness: never surface a raw stack trace to users; clean error + non-zero exit.
  restoreTerminalState();
  if (isBrokenPipeError(err)) process.exit(BROKEN_PIPE_EXIT_CODE);
  try { process.stderr.write(`error: ${(err as Error)?.message ?? String(err)}\n`); } catch {}
  process.exit(1);
}
