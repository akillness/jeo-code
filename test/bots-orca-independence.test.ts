import { afterEach, describe, expect, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli.ts");
const ORCA_LEAK_RE = /\borca\b|orca-cli|ORCA_|\.orca|Application Support\/orca|stablyai/i;

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function buildZeroOrcaEnv(overrides: {
  homeDir: string;
  configDir?: string;
  sessionDir?: string;
  botsHome?: string;
}): Promise<{ env: Record<string, string>; strippedPath: string }> {
  const rawPath = process.env.PATH ?? "/usr/bin:/bin";
  const safeParts: string[] = [];
  for (const part of rawPath.split(path.delimiter)) {
    if (!part) continue;
    const hasOrca =
      fsSync.existsSync(path.join(part, "orca")) ||
      fsSync.existsSync(path.join(part, "orca.exe"));
    if (!hasOrca) safeParts.push(part);
  }

  const bunDir = path.dirname(process.execPath);
  const bunDirHasOrca =
    fsSync.existsSync(path.join(bunDir, "orca")) ||
    fsSync.existsSync(path.join(bunDir, "orca.exe"));
  if (bunDirHasOrca) {
    const safeBin = await makeTempDir("jeo-safe-bin-");
    const linkPath = path.join(safeBin, path.basename(process.execPath));
    await fs.symlink(process.execPath, linkPath);
    safeParts.unshift(safeBin);
  } else if (!safeParts.includes(bunDir)) {
    safeParts.unshift(bunDir);
  }

  const strippedPath = safeParts.join(path.delimiter);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^ORCA_/i.test(k)) continue;
    if (k === "JEO_ORCA_BIN" || k === "JEO_BOTS_HOME" || k === "JEO_CONFIG_DIR" || k === "JEO_SESSION_DIR") {
      continue;
    }
    env[k] = v;
  }

  env.HOME = overrides.homeDir;
  env.PATH = strippedPath;
  if (!overrides.configDir) {
    // Child runs against an isolated temp HOME to verify the default ~/.jeo/ path
    // without tripping bun test's protective NODE_ENV=test guard on real ~/.jeo/.
    delete env.NODE_ENV;
  } else {
    env.JEO_CONFIG_DIR = overrides.configDir;
  }
  if (overrides.sessionDir) env.JEO_SESSION_DIR = overrides.sessionDir;
  if (overrides.botsHome) env.JEO_BOTS_HOME = overrides.botsHome;

  return { env, strippedPath };
}

function runCli(args: string[], env: Record<string, string>, cwd: string) {
  const proc = Bun.spawnSync([process.execPath, "--no-env-file", CLI_ENTRY, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function runBunEval(code: string, env: Record<string, string>, cwd: string) {
  const proc = Bun.spawnSync([process.execPath, "--no-env-file", "-e", code], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("/bots zero-Orca standalone independence", () => {
  test("operates cleanly under default ~/.jeo/ with no ~/.orca, no ORCA_* env vars, and no orca on PATH", async () => {
    const homeDir = await makeTempDir("jeo-zero-orca-default-home-");
    const workspaceDir = await makeTempDir("jeo-zero-orca-default-ws-");
    const { env } = await buildZeroOrcaEnv({ homeDir });

    const whichRes = Bun.spawnSync(["/bin/sh", "-c", "command -v orca"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(whichRes.exitCode).not.toBe(0);
    expect(Object.keys(env).filter(k => /^ORCA_/i.test(k))).toHaveLength(0);
    expect(fsSync.existsSync(path.join(homeDir, ".orca"))).toBe(false);

    const statusDisabled = runCli(["bots", "status", "--json"], env, workspaceDir);
    expect(statusDisabled.exitCode).toBe(0);
    const statusJson = JSON.parse(statusDisabled.stdout) as { enabled: boolean; botsHome: string };
    expect(statusJson.enabled).toBe(false);
    expect(statusJson.botsHome).toBe(path.join(homeDir, ".jeo", "bots"));
    expect(fsSync.existsSync(path.join(homeDir, ".jeo", "bots"))).toBe(false);

    const enableRes = runCli(["bots", "enable", "--json"], env, workspaceDir);
    if (enableRes.exitCode !== 0) {
      throw new Error(`bots enable failed (${enableRes.exitCode}): stdout=${enableRes.stdout} stderr=${enableRes.stderr}`);
    }
    expect(enableRes.exitCode).toBe(0);
    expect(JSON.parse(enableRes.stdout).enabled).toBe(true);

    const createRes = runCli(
      ["bots", "new", "Standalone Reviewer", "--workspace", workspaceDir, "--template", "coding-reviewer", "--json"],
      env,
      workspaceDir,
    );
    expect(createRes.exitCode).toBe(0);
    const created = JSON.parse(createRes.stdout) as { ok: boolean; bot: { slug: string } };
    expect(created.ok).toBe(true);
    expect(created.bot.slug).toBe("standalone-reviewer");

    const listRes = runCli(["bots", "list", "--json"], env, workspaceDir);
    expect(listRes.exitCode).toBe(0);
    expect(JSON.parse(listRes.stdout).bots.map((b: { slug: string }) => b.slug)).toEqual(["standalone-reviewer"]);

    const showRes = runCli(["bots", "show", "standalone-reviewer", "--json"], env, workspaceDir);
    expect(showRes.exitCode).toBe(0);
    const shown = JSON.parse(showRes.stdout) as { soul: string };
    expect(shown.soul).not.toMatch(ORCA_LEAK_RE);

    const doctorRes = runCli(["bots", "doctor", "--json"], env, workspaceDir);
    expect(doctorRes.exitCode).toBe(0);
    const doc = JSON.parse(doctorRes.stdout) as { ok: boolean; warnings: number; botsHome: string };
    expect(doc.ok).toBe(true);
    expect(doc.warnings).toBe(0);
    expect(doc.botsHome).toBe(path.join(homeDir, ".jeo", "bots"));

    expect(fsSync.existsSync(path.join(homeDir, ".jeo", "config.json"))).toBe(true);
    expect(fsSync.existsSync(path.join(homeDir, ".jeo", "bots", "standalone-reviewer", "bot.json"))).toBe(true);
    expect(fsSync.existsSync(path.join(homeDir, ".orca"))).toBe(false);
  }, 30_000);

  test("exercises full /bots lifecycle end-to-end with isolated HOME, JEO_CONFIG_DIR, and JEO_SESSION_DIR", async () => {
    const homeDir = await makeTempDir("jeo-zero-orca-home-");
    const configDir = await makeTempDir("jeo-zero-orca-cfg-");
    const sessionDir = await makeTempDir("jeo-zero-orca-sess-");
    const workspaceDir = await makeTempDir("jeo-zero-orca-ws-");
    const { env } = await buildZeroOrcaEnv({ homeDir, configDir, sessionDir });

    const whichRes = Bun.spawnSync(["/bin/sh", "-c", "command -v orca"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(whichRes.exitCode).not.toBe(0);
    expect(Object.keys(env).filter(k => /^ORCA_/i.test(k))).toHaveLength(0);
    expect(fsSync.existsSync(path.join(homeDir, ".orca"))).toBe(false);

    // 1. Disabled by default -> enable
    const s0 = runCli(["bots", "status", "--json"], env, workspaceDir);
    expect(s0.exitCode).toBe(0);
    expect(JSON.parse(s0.stdout).enabled).toBe(false);
    expect(fsSync.existsSync(path.join(configDir, "bots"))).toBe(false);

    expect(runCli(["bots", "enable", "--json"], env, workspaceDir).exitCode).toBe(0);

    // 2. Create, list, show, edit, pause, resume
    expect(
      runCli(["bots", "new", "Code Reviewer", "--workspace", workspaceDir, "--template", "coding-reviewer", "--json"], env, workspaceDir).exitCode,
    ).toBe(0);
    expect(
      runCli(["bots", "new", "Triage Bot", "--workspace", workspaceDir, "--template", "triage-assistant", "--json"], env, workspaceDir).exitCode,
    ).toBe(0);

    const listJson = JSON.parse(runCli(["bots", "list", "--json"], env, workspaceDir).stdout) as { bots: Array<{ slug: string }> };
    expect(listJson.bots.map(b => b.slug)).toEqual(["code-reviewer", "triage-bot"]);

    const showJson = JSON.parse(runCli(["bots", "show", "code-reviewer", "--json"], env, workspaceDir).stdout) as { bot: { slug: string } };
    expect(showJson.bot.slug).toBe("code-reviewer");

    const editRes = runCli(
      ["bots", "edit", "code-reviewer", "--soul", "# Code Reviewer\n\nStandalone isolated auditor.", "--json"],
      env,
      workspaceDir,
    );
    expect(editRes.exitCode).toBe(0);

    expect(JSON.parse(runCli(["bots", "pause", "code-reviewer", "--json"], env, workspaceDir).stdout).bot.paused).toBe(true);
    expect(JSON.parse(runCli(["bots", "resume", "code-reviewer", "--json"], env, workspaceDir).stdout).bot.paused).toBe(false);

    // 3. Memory add / list / forget / 14-day guard / --force
    const memAdd = runCli(["bots", "memory", "code-reviewer", "add", "Standalone fact alpha", "--json"], env, workspaceDir);
    expect(memAdd.exitCode).toBe(0);
    expect(JSON.parse(memAdd.stdout).added).toBe(true);

    const memList = JSON.parse(runCli(["bots", "memory", "code-reviewer", "list", "--json"], env, workspaceDir).stdout) as { lines: string[] };
    expect(memList.lines.some(l => l.includes("Standalone fact alpha"))).toBe(true);

    const memForget = JSON.parse(runCli(["bots", "memory", "code-reviewer", "forget", "alpha", "--json"], env, workspaceDir).stdout) as { removed: string[] };
    expect(memForget.removed.length).toBe(1);

    const memBlocked = runCli(["bots", "memory", "code-reviewer", "add", "Standalone fact alpha", "--json"], env, workspaceDir);
    expect(memBlocked.exitCode).toBe(1);
    expect(JSON.parse(memBlocked.stdout).reason).toBe("forgotten_guard");

    const memForced = runCli(["bots", "memory", "code-reviewer", "add", "Standalone fact alpha", "--force", "--json"], env, workspaceDir);
    expect(memForced.exitCode).toBe(0);
    expect(JSON.parse(memForced.stdout).added).toBe(true);

    // 4. Create room + enable scheduler + create automation via CLI
    const roomCreate = runCli(
      ["bots", "room", "create", "Zero Orca Room", "--members", "code-reviewer,triage-bot", "--max-hops", "3", "--max-turns", "6", "--json"],
      env,
      workspaceDir,
    );
    expect(roomCreate.exitCode).toBe(0);
    const roomId = (JSON.parse(roomCreate.stdout) as { room: { id: string } }).room.id;
    expect(JSON.parse(runCli(["bots", "room", "list", "--json"], env, workspaceDir).stdout).rooms.length).toBe(1);
    expect(JSON.parse(runCli(["bots", "room", "show", roomId, "--json"], env, workspaceDir).stdout).room.id).toBe(roomId);

    expect(JSON.parse(runCli(["bots", "scheduler", "status", "--json"], env, workspaceDir).stdout).enabled).toBe(false);
    expect(runCli(["bots", "scheduler", "enable", "--json"], env, workspaceDir).exitCode).toBe(0);

    const autoCreate = runCli(
      ["bots", "automations", "code-reviewer", "add", "--name", "Daily Check", "--cron", "0 9 * * 1-5", "--prompt", "Audit workspace", "--delivery", "on_change", "--json"],
      env,
      workspaceDir,
    );
    expect(autoCreate.exitCode).toBe(0);
    const autoId = (JSON.parse(autoCreate.stdout) as { automation: { id: string } }).automation.id;
    expect(JSON.parse(runCli(["bots", "automations", "code-reviewer", "list", "--json"], env, workspaceDir).stdout).automations.length).toBe(1);
    expect(runCli(["bots", "automations", "code-reviewer", "pause", autoId, "--json"], env, workspaceDir).exitCode).toBe(0);
    expect(runCli(["bots", "automations", "code-reviewer", "resume", autoId, "--json"], env, workspaceDir).exitCode).toBe(0);

    // 5. Prompt composition, child env stripping, runBotAsk, room handoff/NO_REPLY/stop, scheduler run in zero-Orca process
    const botsHome = path.join(configDir, "bots");
    const driverCode = `
      import * as fsSync from "node:fs";
      import * as path from "node:path";
      import { readGlobalConfig } from ${JSON.stringify(path.join(REPO_ROOT, "src/agent/state.ts"))};
      import { BOT_TEMPLATES, buildBotChildEnv, frameBotMemoryPrompt, readBot, readBotMemory, readBotSoul, resolveBotsHome, runBotAsk } from ${JSON.stringify(path.join(REPO_ROOT, "src/bots/index.ts"))};
      import { sendRoomMessage, stopRoom } from ${JSON.stringify(path.join(REPO_ROOT, "src/bots/rooms.ts"))};
      import { checkAutomationPreflight, listAutomations, runSingleAutomation } from ${JSON.stringify(path.join(REPO_ROOT, "src/bots/scheduler.ts"))};

      const leakRe = /\\borca\\b|orca-cli|ORCA_|\\.orca|Application Support\\/orca|stablyai/i;
      const cfg = await readGlobalConfig();
      const botsHome = resolveBotsHome(cfg, process.env);
      const expectedHome = ${JSON.stringify(botsHome)};
      if (botsHome !== expectedHome) throw new Error("unexpected botsHome: " + botsHome);

      for (const tpl of BOT_TEMPLATES) {
        if (leakRe.test(tpl.soul) || leakRe.test(tpl.description)) {
          throw new Error("template leaked Orca reference: " + tpl.id);
        }
      }

      const bot = await readBot(botsHome, "code-reviewer");
      const soul = await readBotSoul(botsHome, "code-reviewer");
      const mem = await readBotMemory(botsHome, "code-reviewer");
      const composed = frameBotMemoryPrompt(bot, soul, mem.lines, { roomMode: true });
      if (!composed.includes("<bot-persona") || !composed.includes("<bot-memory")) {
        throw new Error("missing persona/memory fences");
      }
      if (leakRe.test(composed)) {
        throw new Error("composed prompt leaked Orca reference: " + composed);
      }

      const stripped = buildBotChildEnv({
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ORCA_AGENT_SESSION_ID: "leak-1",
        ORCA_CLI_COMMAND: "/x/orca",
      });
      if (Object.keys(stripped).some(k => /^ORCA_/i.test(k))) {
        throw new Error("buildBotChildEnv failed to strip ORCA_* keys");
      }

      const askEnvKeys = [];
      const askRes = await runBotAsk({
        slug: "code-reviewer",
        prompt: "Inspect standalone state",
        botsHome,
        env: process.env,
        executor: async spec => {
          askEnvKeys.push(...Object.keys(spec.env).filter(k => /^ORCA_/i.test(k)));
          if (!spec.sessionDir.startsWith(path.join(botsHome, ".sessions", "code-reviewer"))) {
            throw new Error("unexpected sessionDir: " + spec.sessionDir);
          }
          return { text: "ok-standalone-ask", exitCode: 0 };
        },
      });
      if (askRes.reply !== "ok-standalone-ask" || askEnvKeys.length > 0) {
        throw new Error("runBotAsk failed or leaked ORCA_* env");
      }

      const roomRes = await sendRoomMessage(botsHome, ${JSON.stringify(roomId)}, {
        sender: "human",
        text: "Please check @code-reviewer",
        env: process.env,
        executor: async spec => {
          if (spec.bot.slug === "code-reviewer") {
            return { text: "Forwarding to @triage-bot", exitCode: 0 };
          }
          return { text: "NO_REPLY", exitCode: 0 };
        },
      });
      if (roomRes.replies.length !== 2 || roomRes.replies[1].quiet !== true) {
        throw new Error("unexpected room handoff result: " + JSON.stringify(roomRes));
      }
      const stopRes = stopRoom(botsHome, ${JSON.stringify(roomId)});
      if (stopRes.stoppedThroughSeq < roomRes.initialSequence) {
        throw new Error("stopRoom did not advance stoppedThroughSeq");
      }

      const preflight = await checkAutomationPreflight({ cfg, botsHome, slug: "code-reviewer", env: process.env });
      if (!preflight.ok) throw new Error("preflight failed: " + JSON.stringify(preflight));
      const auto = listAutomations(botsHome, "code-reviewer").find(a => a.id === ${JSON.stringify(autoId)});
      if (!auto) throw new Error("automation missing");
      const autoRun = await runSingleAutomation({
        botsHome,
        cfg,
        automation: auto,
        env: process.env,
        force: true,
        executor: async () => ({ text: "scheduled-ok", exitCode: 0 }),
      });
      if ("skipped" in autoRun || autoRun.status !== "ok") {
        throw new Error("automation run failed: " + JSON.stringify(autoRun));
      }
      if (fsSync.existsSync(path.join(process.env.HOME, ".orca"))) {
        throw new Error("~/.orca unexpectedly created");
      }
      console.log(JSON.stringify({ ok: true, askSessionId: askRes.sessionId, roomReplies: roomRes.replies.length, autoRunId: autoRun.id }));
    `;
    const evalRes = runBunEval(driverCode, env, workspaceDir);
    expect(evalRes.stderr).toBe("");
    expect(evalRes.exitCode).toBe(0);
    expect(JSON.parse(evalRes.stdout.trim()).ok).toBe(true);

    // Check recorded chats, runs, and room cleanup via CLI
    expect(JSON.parse(runCli(["bots", "chats", "code-reviewer", "--json"], env, workspaceDir).stdout).chats.length).toBeGreaterThanOrEqual(1);
    const runsJson = JSON.parse(runCli(["bots", "runs", "code-reviewer", "--json"], env, workspaceDir).stdout) as { runs: Array<{ status: string }> };
    expect(runsJson.runs.some(r => r.status === "ok")).toBe(true);
    expect(runCli(["bots", "room", "stop", roomId, "--json"], env, workspaceDir).exitCode).toBe(0);
    expect(runCli(["bots", "room", "remove", roomId, "--json"], env, workspaceDir).exitCode).toBe(0);
    expect(runCli(["bots", "scheduler", "disable", "--json"], env, workspaceDir).exitCode).toBe(0);

    // 6. MCP stdio tool config + live JSON-RPC round-trip
    const mcpServerScript = [
      'let buf = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", chunk => {',
      '  buf += chunk;',
      '  let nl = buf.indexOf("\\n");',
      '  while (nl !== -1) {',
      '    const line = buf.slice(0, nl).trim();',
      '    buf = buf.slice(nl + 1);',
      '    if (line) {',
      '      const m = JSON.parse(line);',
      '      if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "local-ping", version: "1.0.0" } } }) + "\\n");',
      '      else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");',
      '    }',
      '    nl = buf.indexOf("\\n");',
      '  }',
      '});',
    ].join("\n");

    expect(
      runCli(
        ["bots", "tools", "code-reviewer", "add", "local-ping", "--stdio", process.execPath, "--arg", "-e", "--arg", mcpServerScript, "--json"],
        env,
        workspaceDir,
      ).exitCode,
    ).toBe(0);
    expect(Object.keys(JSON.parse(runCli(["bots", "tools", "code-reviewer", "list", "--json"], env, workspaceDir).stdout).servers)).toEqual(["local-ping"]);
    const mcpTest = runCli(["bots", "tools", "code-reviewer", "test", "--json"], env, workspaceDir);
    expect(mcpTest.exitCode).toBe(0);
    const mcpTestJson = JSON.parse(mcpTest.stdout) as { ok: boolean; tools: Array<{ name: string }> };
    expect(mcpTestJson.ok).toBe(true);
    expect(mcpTestJson.tools.map(t => t.name)).toContain("mcp__local-ping__ping");
    expect(runCli(["bots", "tools", "code-reviewer", "rm", "local-ping", "--json"], env, workspaceDir).exitCode).toBe(0);

    // 7. Opt-in importer fails gracefully with zero sources when Orca is absent
    const importSources = runCli(["bots", "import", "sources", "--json"], env, workspaceDir);
    expect(importSources.exitCode).toBe(0);
    expect(JSON.parse(importSources.stdout)).toEqual({ sources: [] });

    // 8. Doctor healthy & disable cleanly; ~/.orca never created
    const docRes = runCli(["bots", "doctor", "--json"], env, workspaceDir);
    expect(docRes.exitCode).toBe(0);
    expect(JSON.parse(docRes.stdout)).toMatchObject({ ok: true, warnings: 0 });
    expect(runCli(["bots", "disable", "--json"], env, workspaceDir).exitCode).toBe(0);
    expect(fsSync.existsSync(path.join(homeDir, ".orca"))).toBe(false);
  }, 30_000);
});
