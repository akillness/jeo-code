/**
 * macOS launchd plist generation and bootout helpers for the opt-in `/bots` scheduler.
 */

import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const BOTS_SCHEDULER_LAUNCHD_LABEL = "dev.jeo.bots-scheduler";

export function schedulerPlistPath(home = os.homedir()): string {
  return path.join(home, "Library", "LaunchAgents", `${BOTS_SCHEDULER_LAUNCHD_LABEL}.plist`);
}

function xmlEscape(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function isJsRuntimeBinary(execPath: string): boolean {
  const base = path.basename(execPath).toLowerCase();
  return base === "bun" || base === "bun.exe" || base === "node" || base === "node.exe" || base === "deno" || base === "deno.exe";
}

export function buildSchedulerPlist(
  botsHome: string,
  opts: { execPath?: string; entryPath?: string; homeDir?: string; configDir?: string; pathEnv?: string } = {},
): string {
  const execPath = opts.execPath ?? process.execPath;
  const homeDir = opts.homeDir ?? os.homedir();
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

  const programArgs: string[] = [execPath];
  if (isJsRuntimeBinary(execPath)) {
    const rawEntry = opts.entryPath ?? process.argv[1];
    if (!rawEntry) {
      throw new Error("Cannot install launchd scheduler from a JS runtime without a resolved CLI entry script.");
    }
    const realEntry = fsSync.existsSync(rawEntry) ? fsSync.realpathSync(rawEntry) : rawEntry;
    programArgs.push("--no-env-file", realEntry);
  }
  programArgs.push("bots", "scheduler", "start", "--daemon");

  const argsXml = programArgs.map(a => `    <string>${xmlEscape(a)}</string>`).join("\n");
  const envEntries = [
    `    <key>JEO_BOTS_HOME</key>\n    <string>${xmlEscape(botsHome)}</string>`,
    `    <key>PATH</key>\n    <string>${xmlEscape(pathEnv)}</string>`,
    ...(opts.configDir ? [`    <key>JEO_CONFIG_DIR</key>\n    <string>${xmlEscape(opts.configDir)}</string>`] : []),
  ].join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${BOTS_SCHEDULER_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(path.join(botsHome, "scheduler.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(path.join(botsHome, "scheduler.log"))}</string>
</dict>
</plist>
`;
}

export function bootoutSchedulerLaunchd(): void {
  if (process.platform !== "darwin") return;
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  Bun.spawnSync(["launchctl", "bootout", `gui/${uid}/${BOTS_SCHEDULER_LAUNCHD_LABEL}`], { stdout: "ignore", stderr: "ignore" });
}
