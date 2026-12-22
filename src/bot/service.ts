/**
 * macOS launchd service management strictly for `dev.jeo.botd`.
 * Never touches `dev.jeopi.*` or `dev.jeo.messenger.*`.
 */

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expandBotPath, resolveBotPaths } from "./fleet";

export const BOTD_LAUNCHD_LABEL = "dev.jeo.botd";
const LEGACY_DISCORD_LAUNCHD_LABEL = "dev.jeo.messenger.discord";

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function botdLaunchdPlistPath(home = os.homedir()): string {
  return path.join(path.resolve(expandBotPath(home)), "Library", "LaunchAgents", `${BOTD_LAUNCHD_LABEL}.plist`);
}

function guiDomain(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  return `gui/${uid}`;
}

async function execLaunchctl(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

export function buildBotdLaunchdPlist(opts: {
  binaryPath: string;
  stateDir?: string;
  homeDir?: string;
  pathEnv?: string;
}): string {
  const paths = resolveBotPaths(opts.stateDir);
  const homeDir = path.resolve(expandBotPath(opts.homeDir ?? os.homedir()));
  const pathEnv =
    opts.pathEnv ??
    [
      path.join(homeDir, ".bun", "bin"),
      path.join(homeDir, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ].join(":");

  const args = [
    path.resolve(opts.binaryPath),
    "--socket",
    paths.socketPath,
    "--token-file",
    paths.tokenFile,
    "--pid-file",
    paths.pidFile,
    "--state-dir",
    paths.stateDir,
    "--fleet",
    paths.fleetFile,
  ];
  const argsXml = args.map(a => `    <string>${xmlEscape(a)}</string>`).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(BOTD_LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(paths.stateDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(paths.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(paths.logFile)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(homeDir)}</string>
    <key>JEO_BOT_HOME</key>
    <string>${xmlEscape(paths.stateDir)}</string>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
  </dict>
</dict>
</plist>
`;
}

export interface LaunchdStatus {
  installed: boolean;
  loaded: boolean;
  plistPath: string;
  pid?: number;
  detail: string;
}

export async function getBotdLaunchdStatus(home = os.homedir()): Promise<LaunchdStatus> {
  const plistPath = botdLaunchdPlistPath(home);
  const installed = fsSync.existsSync(plistPath);
  if (process.platform !== "darwin") {
    return { installed, loaded: false, plistPath, detail: "launchd is only available on macOS" };
  }
  const target = `${guiDomain()}/${BOTD_LAUNCHD_LABEL}`;
  const res = await execLaunchctl(["print", target]);
  if (res.exitCode === 0) {
    const pidMatch = res.stdout.match(/\bpid\s*=\s*(\d+)/);
    const stateMatch = res.stdout.match(/\bstate\s*=\s*([^\n]+)/);
    const pid = pidMatch ? Number.parseInt(pidMatch[1]!, 10) : undefined;
    const state = stateMatch ? stateMatch[1]!.trim() : "loaded";
    return { installed, loaded: true, plistPath, pid, detail: `${state} (${pid ? `pid=${pid}` : "no pid"})` };
  }
  return {
    installed,
    loaded: false,
    plistPath,
    detail: installed ? "plist installed, service not loaded" : "not installed",
  };
}

export async function installBotdLaunchdService(opts: {
  binaryPath: string;
  stateDir?: string;
  homeDir?: string;
  load?: boolean;
  pathEnv?: string;
}): Promise<{ plistPath: string; loaded: boolean; detail: string }> {
  const paths = resolveBotPaths(opts.stateDir);
  await fs.mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  const homeDir = path.resolve(expandBotPath(opts.homeDir ?? os.homedir()));
  const plistPath = botdLaunchdPlistPath(homeDir);
  await fs.mkdir(path.dirname(plistPath), { recursive: true });
  const xml = buildBotdLaunchdPlist({
    binaryPath: opts.binaryPath,
    stateDir: paths.stateDir,
    homeDir,
    pathEnv: opts.pathEnv,
  });
  await fs.writeFile(plistPath, xml, "utf8");

  if (process.platform !== "darwin" || opts.load === false) {
    return {
      plistPath,
      loaded: false,
      detail: process.platform !== "darwin" ? "plist written (non-macOS)" : "plist written (load skipped)",
    };
  }

  const domain = guiDomain();
  const target = `${domain}/${BOTD_LAUNCHD_LABEL}`;
  await execLaunchctl(["bootout", target]).catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 200));
  const boot = await execLaunchctl(["bootstrap", domain, plistPath]);
  if (boot.exitCode !== 0) {
    return {
      plistPath,
      loaded: false,
      detail: `plist written, launchctl bootstrap failed: ${(boot.stderr || boot.stdout).trim()}`,
    };
  }
  return { plistPath, loaded: true, detail: `installed and loaded ${target}` };
}

export async function uninstallBotdLaunchdService(home = os.homedir()): Promise<{ removed: boolean; detail: string }> {
  const plistPath = botdLaunchdPlistPath(home);
  if (process.platform === "darwin") {
    const target = `${guiDomain()}/${BOTD_LAUNCHD_LABEL}`;
    await execLaunchctl(["bootout", target]).catch(() => undefined);
  }
  let removed = false;
  try {
    await fs.unlink(plistPath);
    removed = true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  return {
    removed,
    detail: removed ? `unloaded and removed ${plistPath}` : `service unloaded (${plistPath} was not present)`,
  };
}

export async function startBotdLaunchdService(home = os.homedir()): Promise<{ ok: boolean; detail: string }> {
  if (process.platform !== "darwin") return { ok: false, detail: "launchd is only available on macOS" };
  const plistPath = botdLaunchdPlistPath(home);
  const domain = guiDomain();
  const target = `${domain}/${BOTD_LAUNCHD_LABEL}`;
  const kick = await execLaunchctl(["kickstart", "-k", target]);
  if (kick.exitCode === 0) return { ok: true, detail: `started ${target}` };
  if (fsSync.existsSync(plistPath)) {
    const boot = await execLaunchctl(["bootstrap", domain, plistPath]);
    if (boot.exitCode === 0) return { ok: true, detail: `bootstrapped ${target}` };
    return { ok: false, detail: `launchctl failed: ${(boot.stderr || boot.stdout).trim()}` };
  }
  return { ok: false, detail: `service not installed (${plistPath})` };
}

export async function stopBotdLaunchdService(): Promise<{ ok: boolean; detail: string }> {
  if (process.platform !== "darwin") return { ok: false, detail: "launchd is only available on macOS" };
  const target = `${guiDomain()}/${BOTD_LAUNCHD_LABEL}`;
  const res = await execLaunchctl(["bootout", target]);
  if (res.exitCode === 0) return { ok: true, detail: `stopped ${target}` };
  return { ok: true, detail: `${target} was not loaded` };
}

export async function restartBotdLaunchdService(home = os.homedir()): Promise<{ ok: boolean; detail: string }> {
  if (process.platform !== "darwin") return { ok: false, detail: "launchd is only available on macOS" };
  const target = `${guiDomain()}/${BOTD_LAUNCHD_LABEL}`;
  const kick = await execLaunchctl(["kickstart", "-k", target]);
  if (kick.exitCode === 0) return { ok: true, detail: `restarted ${target}` };
  return await startBotdLaunchdService(home);
}

/** Read-only check for legacy `dev.jeo.messenger.discord` launchd agent (for `doctor` warnings). */
export async function detectLegacyDiscordLaunchd(home = os.homedir()): Promise<{
  label: string;
  plistExists: boolean;
  loaded: boolean;
}> {
  const plistPath = path.join(
    path.resolve(expandBotPath(home)),
    "Library",
    "LaunchAgents",
    `${LEGACY_DISCORD_LAUNCHD_LABEL}.plist`,
  );
  const plistExists = fsSync.existsSync(plistPath);
  if (process.platform !== "darwin") {
    return { label: LEGACY_DISCORD_LAUNCHD_LABEL, plistExists, loaded: false };
  }
  const res = await execLaunchctl(["print", `${guiDomain()}/${LEGACY_DISCORD_LAUNCHD_LABEL}`]);
  return { label: LEGACY_DISCORD_LAUNCHD_LABEL, plistExists, loaded: res.exitCode === 0 };
}

const MAX_LOG_TAIL_BYTES = 64 * 1024;

export async function readBotdLogs(lines = 50, stateDir?: string): Promise<string[]> {
  const { logFile } = resolveBotPaths(stateDir);
  let handle: fs.FileHandle | undefined;
  let raw: string;
  let truncated = false;
  try {
    handle = await fs.open(logFile, "r");
    const stat = await handle.stat();
    const readSize = Math.min(stat.size, MAX_LOG_TAIL_BYTES);
    const offset = Math.max(0, stat.size - readSize);
    truncated = offset > 0;
    if (readSize === 0) return [];
    const buf = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await handle.read(buf, 0, readSize, offset);
    raw = buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
  if (truncated) {
    const firstNewline = raw.indexOf("\n");
    if (firstNewline >= 0) raw = raw.slice(firstNewline + 1);
  }
  const all = raw.split(/\r?\n/);
  while (all.length > 0 && all[all.length - 1] === "") all.pop();
  const limit = Number.isFinite(lines) && lines > 0 ? Math.min(lines, 500) : 50;
  return all.slice(-limit);
}
