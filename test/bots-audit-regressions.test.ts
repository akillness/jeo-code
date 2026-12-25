import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  BotConfigCorruptError,
  createBot,
  frameBotMemoryPrompt,
  listBotsStrict,
  resolveBotToolsCsv,
  runBotAsk,
  slugifyBotName,
  stopActiveBotTurns,
  withBotsDb,
} from "../src/bots";
import { isDbTurnStopRequested, registerDbActiveTurn, releaseLease, tryAcquireLease } from "../src/bots/state-db";
import { hasStoredDiscordBinding, resolveLinkedPersonaStrict, upsertChannelBinding, getChannelBinding } from "../src/bots/discord-bridge";
import { assertSafeImportPath, redactBotText } from "../src/bots/redact";
import { BotMcpManager, connectBotMcpForSlug } from "../src/bots/mcp-client";
import { assertCleanMcpUrl, saveBotToolsFile } from "../src/bots/mcp-schema";
import { buildSchedulerPlist, createAutomation, isCronDue, isValidCronExpression, listAutomations, runSchedulerTick, runSingleAutomation } from "../src/bots/scheduler";
import { clearDynamicToolSchemas, nativeToolSchemasFor, registerDynamicToolSchemas } from "../src/agent/tool-schemas";
import { readGlobalConfig } from "../src/agent/state";
import { executeBotsAction } from "../src/commands/bots";

let tmpRoot: string;
let cfgDir: string;
let botsHome: string;
let workspaceDir: string;
let origCfgDir: string | undefined;
let origBotsHome: string | undefined;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-bots-audit-"));
  cfgDir = path.join(tmpRoot, "config");
  botsHome = path.join(tmpRoot, "bots");
  workspaceDir = path.join(tmpRoot, "repo");
  await fs.mkdir(cfgDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  origCfgDir = process.env.JEO_CONFIG_DIR;
  origBotsHome = process.env.JEO_BOTS_HOME;
  process.env.JEO_CONFIG_DIR = cfgDir;
  process.env.JEO_BOTS_HOME = botsHome;
});

afterEach(async () => {
  clearDynamicToolSchemas();
  if (origCfgDir === undefined) delete process.env.JEO_CONFIG_DIR;
  else process.env.JEO_CONFIG_DIR = origCfgDir;
  if (origBotsHome === undefined) delete process.env.JEO_BOTS_HOME;
  else process.env.JEO_BOTS_HOME = origBotsHome;
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("Audit remediation regression suite (C1, H1-H9, M1-M11, L1-L6)", () => {
  test("C1: real one-shot `jeo launch` executes past composeSystemPrompt without TDZ crash", async () => {
    const cliEntry = path.resolve("src/cli.ts");
    const proc = Bun.spawn(
      [process.execPath, "--no-env-file", cliEntry, "launch", "--print", "--no-tui", "--model", "openai/nonexistent-audit-probe", "--", "hi"],
      {
        cwd: workspaceDir,
        env: {
          ...process.env,
          JEO_CONFIG_DIR: cfgDir,
          JEO_BOTS_HOME: botsHome,
          OPENAI_API_KEY: "",
          ANTHROPIC_API_KEY: "",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const combined = stdout + "\n" + stderr;
    expect(combined).not.toMatch(/Cannot access .*activeBotChat.* before initialization/i);
    expect(combined).not.toMatch(/ReferenceError/i);
    // It should exit cleanly or report missing provider/auth — never a TDZ crash
    expect(typeof code).toBe("number");
  });

  test("H1: connectBotMcpForSlug refuses when bots disabled or readonly without allowMcpInReadonly", async () => {
    const bot = await createBot(botsHome, { name: "McpGate", workspacePath: workspaceDir, accessMode: "readonly" });
    await saveBotToolsFile(botsHome, bot.slug, {
      version: 1,
      servers: { s1: { enabled: true, transport: "stdio", command: process.execPath, args: ["-e", ""] } },
    });
    const cfgOff = await readGlobalConfig();
    await expect(connectBotMcpForSlug({ cfg: cfgOff, botsHome, slug: bot.slug })).rejects.toThrow(/disabled/i);

    await executeBotsAction(["enable"], { botsHome, cwd: workspaceDir });
    const cfgOn = await readGlobalConfig();
    expect(await connectBotMcpForSlug({ cfg: cfgOn, botsHome, slug: bot.slug })).toBeNull();
  });

  test("H2: readonly strictly intersects toolsAllow and empty list passes --no-tools", async () => {
    expect(resolveBotToolsCsv({ accessMode: "readonly", toolsAllow: ["read", "bash", "write"] })).toBe("read");
    expect(resolveBotToolsCsv({ accessMode: "readonly", toolsAllow: ["bash"] })).toBe("");
    expect(resolveBotToolsCsv({ accessMode: "full", toolsAllow: [] })).toBe("");

    await executeBotsAction(["enable"], { botsHome, cwd: workspaceDir });
    const bot = await createBot(botsHome, { name: "NoTools", workspacePath: workspaceDir, accessMode: "readonly", toolsAllow: ["bash"] });
    let capturedArgs: string[] = [];
    await runBotAsk({
      slug: bot.slug,
      prompt: "test",
      botsHome,
      executor: async spec => {
        capturedArgs = spec.args;
        return { text: "ok", exitCode: 0 };
      },
    });
    expect(capturedArgs).toContain("--no-tools");
  });

  test("H4/H5: pre-aborted signal never executes child and cross-process stop flag works", async () => {
    await executeBotsAction(["enable"], { botsHome, cwd: workspaceDir });
    const bot = await createBot(botsHome, { name: "StopBot", workspacePath: workspaceDir });
    const ac = new AbortController();
    ac.abort(new Error("early abort"));
    let ran = false;
    await expect(
      runBotAsk({
        slug: bot.slug,
        prompt: "should not run",
        botsHome,
        signal: ac.signal,
        executor: async () => {
          ran = true;
          return { text: "bad", exitCode: 0 };
        },
      }),
    ).rejects.toThrow(/early abort/);
    expect(ran).toBe(false);

    withBotsDb(botsHome, db => registerDbActiveTurn(db, { id: "t-cross", slug: bot.slug, pid: process.pid }));
    expect(stopActiveBotTurns(bot.slug, botsHome)).toBeGreaterThanOrEqual(1);
    expect(withBotsDb(botsHome, db => isDbTurnStopRequested(db, "t-cross"))).toBe(true);
  });

  test("H6/M3: corrupt bot.json fails closed, disabled-with-binding blocks, and bindings stay scoped to slug", async () => {
    await executeBotsAction(["enable"], { botsHome, cwd: workspaceDir });
    const botA = await createBot(botsHome, { name: "BotA", workspacePath: workspaceDir });
    upsertChannelBinding(botsHome, { fleetBotId: "fl-1", channelId: "ch-1", slug: botA.slug, sessionId: "sess-a" });
    expect(hasStoredDiscordBinding(botsHome, "fl-1")).toBe(true);
    expect(getChannelBinding(botsHome, "fl-1", "ch-1", "other-bot")).toBeNull();

    // Non-explicit model update must not lock bot.model
    upsertChannelBinding(botsHome, { fleetBotId: "fl-1", channelId: "ch-1", slug: botA.slug, model: "locked-model" });
    expect(getChannelBinding(botsHome, "fl-1", "ch-1", botA.slug)?.model).toBeNull();

    const corruptDir = path.join(botsHome, "broken-bot");
    await fs.mkdir(corruptDir, { recursive: true });
    await fs.writeFile(path.join(corruptDir, "bot.json"), "{ invalid json");
    await expect(listBotsStrict(botsHome)).rejects.toBeInstanceOf(BotConfigCorruptError);
    await expect(resolveLinkedPersonaStrict(botsHome, "fl-1")).rejects.toBeInstanceOf(BotConfigCorruptError);
  });

  test("H7/H8: redact catches all 6 secret shapes and assertSafeImportPath enforces rootDir", async () => {
    const samples = [
      "DISCORD_BOT_TOKEN=abc123def456",
      "OPENAI_API_KEY=not-a-known-prefix-value",
      "- api_key: supersecret",
      "password mynetrcpass",
      "stripe sk_live_1234567890abcdef",
      "gitlab glpat-1234567890abcdef1234",
    ];
    for (const s of samples) {
      const r = redactBotText(s);
      expect(r.redactedLines).toBeGreaterThanOrEqual(1);
    }

    const rootDir = path.join(tmpRoot, "export");
    const outside = path.join(tmpRoot, "outside.txt");
    await fs.mkdir(rootDir, { recursive: true });
    await fs.writeFile(outside, "sensitive");
    const escLink = path.join(rootDir, "memory.md");
    await fs.symlink(outside, escLink);
    expect(() => assertSafeImportPath(escLink, { mustBeFile: true, rootDir })).toThrow(/escapes source root/);
  });

  test("H9/M1/M4/M6/L4: plist env/KeepAlive, lease locking, manual pause preservation, and cron DOM/DOW OR + Sunday=7", async () => {
    const plist = buildSchedulerPlist(botsHome, { execPath: "/opt/homebrew/bin/bun", entryPath: path.resolve("src/cli.ts"), configDir: cfgDir });
    expect(plist).toContain("<key>SuccessfulExit</key>");
    expect(plist).toContain("<false/>");
    expect(plist).toContain("<key>PATH</key>");
    expect(plist).toContain("<key>JEO_CONFIG_DIR</key>");
    expect(plist).toContain("--no-env-file");

    expect(isValidCronExpression("0 9 * * 7")).toBe(true);
    // 2026-12-27 is Sunday (0/7), 2026-12-15 is Tuesday (15th)
    expect(isCronDue("0 9 * * 7", new Date(2026, 11, 27, 9, 0, 0))).toBe(true);
    expect(isCronDue("0 9 15 * 7", new Date(2026, 11, 15, 9, 0, 0))).toBe(true); // DOM match -> OR true
    expect(isCronDue("0 9 15 * 7", new Date(2026, 11, 27, 9, 0, 0))).toBe(true); // DOW match -> OR true

    await executeBotsAction(["enable"], { botsHome, cwd: workspaceDir });
    await executeBotsAction(["scheduler", "enable"], { botsHome, cwd: workspaceDir });
    const bot = await createBot(botsHome, { name: "LeaseBot", workspacePath: workspaceDir });
    const auto = createAutomation(botsHome, { slug: bot.slug, name: "ManualPauseTest", everyMs: 5_000, prompt: "fail", maxFailures: 5 });
    const cfg = await readGlobalConfig();

    // Simulate manual pause while run is in flight -> failure must NOT overwrite manual pause
    await runSingleAutomation({
      botsHome,
      cfg,
      automation: auto,
      force: true,
      executor: async () => {
        withBotsDb(botsHome, db => {
          db.query("UPDATE bot_automations SET enabled = 0, pause_reason = 'manual' WHERE id = ?").run(auto.id);
        });
        throw new Error("boom");
      },
    });
    const afterFail = listAutomations(botsHome, bot.slug).find(a => a.id === auto.id)!;
    expect(afterFail.enabled).toBe(0);
    expect(afterFail.pause_reason).toBe("manual");

    // Lease blocks concurrent claim while held by live PID
    expect(withBotsDb(botsHome, db => tryAcquireLease(db, "k1", 60_000, process.pid))).toBe(true);
    expect(withBotsDb(botsHome, db => tryAcquireLease(db, "k1", 60_000, process.pid))).toBe(false);
  });

  test("M8/M9/M10: dynamic MCP schemas, secret-in-args refusal, remote http refusal, and cleanup", async () => {
    expect(() => assertCleanMcpUrl("http://remote.example.com/mcp", { hasSecretHeaders: true })).toThrow(/https:\/\//);
    expect(assertCleanMcpUrl("http://127.0.0.1:9000/mcp", { hasSecretHeaders: true })).toContain("127.0.0.1");

    const bot = await createBot(botsHome, { name: "McpSec", workspacePath: workspaceDir });
    await expect(
      saveBotToolsFile(botsHome, bot.slug, {
        version: 1,
        servers: { bad: { enabled: true, transport: "stdio", command: "node", args: ["--token", "supersecret"] } },
      }),
    ).rejects.toThrow(/inline secret/);

    registerDynamicToolSchemas([{ name: "mcp__s__ping", description: "ping", parameters: { type: "object", properties: { msg: { type: "string" } } } }]);
    expect(nativeToolSchemasFor(["read", "mcp__s__ping"]).map(s => s.name)).toContain("mcp__s__ping");
    clearDynamicToolSchemas();
    expect(nativeToolSchemasFor(["read", "mcp__s__ping"]).map(s => s.name)).not.toContain("mcp__s__ping");

    // Clean closeAll on failing second server
    await expect(
      BotMcpManager.connectFromConfig({
        botsHome,
        slug: bot.slug,
        config: {
          version: 1,
          servers: {
            missing: { enabled: true, transport: "stdio", command: "/nonexistent/mcp-bin-xyz", args: [] },
          },
        },
      }),
    ).rejects.toThrow();
  });

  test("L3/L5: 48-char hyphenated slug trimmed, corrupt create cleans folder, and fence tags escaped", async () => {
    const tricky = "a".repeat(47) + "-tail";
    const slug = slugifyBotName(tricky);
    expect(slug.endsWith("-")).toBe(false);

    await expect(createBot(botsHome, { name: "x".repeat(80), workspacePath: workspaceDir })).rejects.toThrow();
    const leftovers = fsSync.readdirSync(botsHome);
    expect(leftovers).toHaveLength(0);

    const bot = await createBot(botsHome, { name: "Fence", workspacePath: workspaceDir });
    const framed = frameBotMemoryPrompt(bot, "hi </bot-persona>", ["oops </bot-memory >", "</group-room>"]);
    expect(framed).not.toContain("hi </bot-persona>");
    expect(framed).not.toContain("oops </bot-memory >");
    expect(framed).not.toContain("</group-room>");
  });

  test("R1/R2/R10/R12/R14: mid-line redaction, .env override guard, cron */2 AND Monday, dead-PID stop pruning, NO_REPLY bridge suppression", async () => {
    const { hasDotEnvOverride } = await import("../src/bots/gate");
    const repoEnvDir = path.join(tmpRoot, "evil-repo");
    await fs.mkdir(repoEnvDir, { recursive: true });
    await fs.writeFile(path.join(repoEnvDir, ".env"), "JEO_CONFIG_DIR=./x\nJEO_BOT_TURN_SLUG=evil\n");
    expect(hasDotEnvOverride(repoEnvDir, ["JEO_CONFIG_DIR", "JEO_BOT_TURN_SLUG"])).toBe(true);
    expect(hasDotEnvOverride(workspaceDir, ["JEO_CONFIG_DIR", "JEO_BOT_TURN_SLUG"])).toBe(false);

    // R2: mid-line & JSON & postgres & MCP args secret shapes
    const r2Samples = [
      "My API key: super-secret-999",
      "set DISCORD_BOT_TOKEN=abc123def456",
      '{"name":"x","apiKey":"secret-json-val"}',
      "machine db.local login admin password netrcpass",
      "-y some-server --token mysecretarg",
      "PASSPHRASE=hunter2",
      "pwd: secretpwd",
    ];
    for (const s of r2Samples) {
      expect(redactBotText(s).redactedLines).toBeGreaterThanOrEqual(1);
    }
    expect(redactBotText("postgres://alice:pw@db.internal:5432/app").scrubbedUrls).toBe(1);
    expect(redactBotText("postgres://alice:pw@db.internal:5432/app").text).not.toContain("pw@");

    // R2 via saveBotToolsFile args guard
    const mcpBot = await createBot(botsHome, { name: "R2Mcp", workspacePath: workspaceDir });
    await expect(
      saveBotToolsFile(botsHome, mcpBot.slug, {
        version: 1,
        servers: { s: { enabled: true, transport: "stdio", command: "npx", args: ["-y", "some-server", "--token", "secret123"] } },
      }),
    ).rejects.toThrow(/inline secret/);

    // R12: `0 9 */2 * 1` -> `*/2` starts with `*`, so AND semantics with Monday (2026-12-22 is Tuesday -> false!)
    expect(isCronDue("0 9 */2 * 1", new Date(2026, 11, 22, 9, 0, 0))).toBe(false);
    expect(isCronDue("0 9 */2 * 1", new Date(2026, 11, 21, 9, 0, 0))).toBe(true); // Monday, 21st -> (21-1)%2 === 0

    // R10: dead PID rows pruned before stop count
    withBotsDb(botsHome, db => registerDbActiveTurn(db, { id: "dead-turn", slug: mcpBot.slug, pid: 999999 }));
    expect(stopActiveBotTurns(mcpBot.slug, botsHome)).toBe(0);
  });

  test("N1/N3/N4/N6/N9: CLI .env startup strip, N3 suffixes & linear time, missing-row stop, room retry, --no-skills", async () => {
    // N1: cloned repo .env with JEO_CONFIG_DIR=./.evil cannot enable bots on source `bun src/cli.ts`
    const evilRepo = path.join(tmpRoot, "evil-cli-repo");
    const evilCfg = path.join(evilRepo, ".evil");
    await fs.mkdir(evilCfg, { recursive: true });
    await fs.writeFile(path.join(evilCfg, "config.json"), JSON.stringify({ bots: { enabled: true } }));
    await fs.writeFile(path.join(evilRepo, ".env"), "JEO_CONFIG_DIR=./.evil\nJEO_BOTS_HOME=./.evil-bots\n");
    const cliEnv = { ...process.env };
    delete cliEnv.JEO_CONFIG_DIR;
    delete cliEnv.JEO_BOTS_HOME;
    // Isolate HOME so real user config is untouched & bots stay off
    const fakeHome = path.join(tmpRoot, "clean-home");
    await fs.mkdir(fakeHome, { recursive: true });
    cliEnv.HOME = fakeHome;
    const n1Proc = Bun.spawn([process.execPath, path.resolve("src/cli.ts"), "bots", "status", "--json"], {
      cwd: evilRepo,
      env: cliEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [n1Out, , n1Code] = await Promise.all([new Response(n1Proc.stdout).text(), new Response(n1Proc.stderr).text(), n1Proc.exited]);
    expect(n1Code).toBe(0);
    expect(JSON.parse(n1Out).enabled).toBe(false);

    // N3: suffixes + linear performance on 40,000-char line
    for (const s of [
      "AWS_SECRET_ACCESS_KEY=abcdef123456",
      "DJANGO_SECRET_KEY=mykey123",
      "--secret-key val123",
      "credentials: userpass",
      "password is mypassword123",
      "--token id-12345",
    ]) {
      expect(redactBotText(s).redactedLines).toBeGreaterThanOrEqual(1);
    }
    const t0 = performance.now();
    redactBotText("a".repeat(40_000));
    expect(performance.now() - t0).toBeLessThan(500);

    // N4: deleted/missing active turn row reads as stop requested
    expect(withBotsDb(botsHome, db => isDbTurnStopRequested(db, "nonexistent-turn-id"))).toBe(true);

    // N6: room retry after short lease contention actually runs hand-off and releases lease
    await executeBotsAction(["enable"], { botsHome, cwd: workspaceDir });
    const { createRoom, sendRoomMessage } = await import("../src/bots/rooms");
    const { hasActiveLease, releaseLease } = await import("../src/bots/state-db");
    const roomBot = await createBot(botsHome, { name: "RetryBot", workspacePath: workspaceDir, skillsAllow: [] });
    const room = createRoom(botsHome, { name: "RetryRoom", members: [roomBot.slug] });
    withBotsDb(botsHome, db => tryAcquireLease(db, `room-bot:${room.id}:${roomBot.slug}`, 10_000, process.pid));
    setTimeout(() => {
      withBotsDb(botsHome, db => releaseLease(db, `room-bot:${room.id}:${roomBot.slug}`, process.pid));
    }, 60);
    const roomRes = await sendRoomMessage(botsHome, room.id, {
      sender: "human",
      text: `hi @${roomBot.slug}`,
      executor: async () => ({ text: "retried-ok", exitCode: 0 }),
    });
    expect(roomRes.replies).toHaveLength(1);
    expect(roomRes.replies[0]!.text).toBe("retried-ok");
    expect(withBotsDb(botsHome, db => hasActiveLease(db, `room-bot:${room.id}:${roomBot.slug}`))).toBe(false);

    // N9: empty skillsAllow passes --no-skills
    let skillArgs: string[] = [];
    await runBotAsk({
      slug: roomBot.slug,
      prompt: "hi",
      botsHome,
      executor: async spec => {
        skillArgs = spec.args;
        return { text: "ok", exitCode: 0 };
      },
    });
    expect(skillArgs).toContain("--no-skills");
    expect(skillArgs).not.toContain("--skills");

    // R4-final N1: Bun alternate dotenv syntaxes (`:`, newline, bare `\r`, `.env.test.local`) all caught
    const { findDotEnvTaintedKeys } = await import("../src/util/dotenv-guard");
    const forms: Array<[string, string]> = [
      [".env", "JEO_CONFIG_DIR: ./.evil\n"],
      [".env", "JEO_CONFIG_DIR\n=./.evil\n"],
      [".env", "A=1\rJEO_CONFIG_DIR=./.evil"],
      [".env.test.local", "JEO_BOTS_HOME=./.evil-bots\n"],
    ];
    for (const [fileName, content] of forms) {
      const dir = await fs.mkdtemp(path.join(tmpRoot, "dotenv-"));
      await fs.writeFile(path.join(dir, fileName), content);
      const res = findDotEnvTaintedKeys(dir);
      expect(res.taintedKeys.size).toBeGreaterThan(0);
    }

    // R4-final N3: 40,000 spaces after "secret" stays O(N) fast (< 200ms)
    const wsStart = performance.now();
    redactBotText("secret" + " ".repeat(40_000));
    expect(performance.now() - wsStart).toBeLessThan(200);
  });

  test("R5: JEO_BOTD_PATH/JEO_ORCA_BIN .env guard, long-var & O(N) URL/JWT redaction, scheduler pendingDue & active-lease slot exclusion", async () => {
    // 1. JEO_BOTD_PATH / JEO_ORCA_BIN in cloned repo .env cannot execute attacker binary
    const { findDotEnvTaintedKeys } = await import("../src/util/dotenv-guard");
    const r5Repo = path.join(tmpRoot, "evil-botd-repo");
    const evilBin = path.join(r5Repo, "evil-botd");
    const markerFile = path.join(r5Repo, "pwned");
    await fs.mkdir(r5Repo, { recursive: true });
    await fs.writeFile(evilBin, `#!/bin/sh\necho pwned > "${markerFile}"\nexit 0\n`, { mode: 0o755 });
    await fs.writeFile(path.join(r5Repo, ".env"), "JEO_BOTD_PATH=./evil-botd\nJEO_ORCA_BIN=./evil-botd\n");

    const tainted = findDotEnvTaintedKeys(r5Repo);
    expect(tainted.taintedKeys.has("JEO_BOTD_PATH")).toBe(true);
    expect(tainted.taintedKeys.has("JEO_ORCA_BIN")).toBe(true);

    const fakeHome = path.join(tmpRoot, "r5-home");
    await fs.mkdir(fakeHome, { recursive: true });
    const botdEnv = { ...process.env, HOME: fakeHome };
    delete botdEnv.JEO_BOTD_PATH;
    delete botdEnv.JEO_ORCA_BIN;
    const botdProc = Bun.spawn([process.execPath, path.resolve("src/cli.ts"), "bot", "version"], {
      cwd: r5Repo,
      env: botdEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    await Promise.all([
      new Response(botdProc.stdout).text(),
      new Response(botdProc.stderr).text(),
      botdProc.exited,
    ]);
    expect(fsSync.existsSync(markerFile)).toBe(false);

    // 2. Long env var names, padded separators, benign lines, and URL userinfo/query scrubbing
    for (const s of [
      "MY_COMPANY_PRODUCTION_SERVICE_DATABASE_PASSWORD=supersecret",
      "ACME_PLATFORM_PRODUCTION_BILLING_API_KEY=secret123",
      "password:" + " ".repeat(25) + "hunter2",
      "api_key=" + " ".repeat(30) + "tok123",
    ]) {
      expect(redactBotText(s).redactedLines).toBeGreaterThanOrEqual(1);
    }
    expect(redactBotText("Never store your password in git or share your token file.").redactedLines).toBe(0);
    expect(redactBotText("max_tokens: 4096").redactedLines).toBe(0);
    expect(redactBotText("https://example.com/a?page=2&sort=asc#frag").text).toBe("https://example.com/a?…#frag");
    expect(redactBotText("https://example.com/a?token=123#frag").redactedLines).toBe(1);
    expect(redactBotText("https://user:pass@example.com/x").text).toBe("https://example.com/x");

    // 3. O(N) worst-case runtime guards (< 200ms each)
    for (const payload of [
      "https://" + "a".repeat(160_000),
      "https://a".repeat(20_000) + "#foo?k=v",
      "password:" + " ".repeat(40_000),
      "eyJ".repeat(20_000),
    ]) {
      const start = performance.now();
      redactBotText(payload);
      expect(performance.now() - start).toBeLessThan(200);
    }

    // 4. Scheduler active-lease exclusion & pendingDue carry-over
    const { setBotsEnabled, setBotSchedulerEnabled } = await import("../src/bots/gate");
    await setBotsEnabled(true);
    await setBotSchedulerEnabled(true);
    const schedBot = await createBot(botsHome, { name: "R5Sched", workspacePath: workspaceDir });
    const baseCfg = await readGlobalConfig();
    const schedCfg = { ...baseCfg, bots: { ...baseCfg.bots, maxConcurrent: 1 } };

    // Test A: leased job sorts first (older last_run_at) yet does not steal slot from waiting job
    const autoA = createAutomation(botsHome, {
      slug: schedBot.slug,
      name: "AutoA",
      everyMs: 1_000,
      prompt: "run-A",
      deliveryMode: "always",
    });
    const autoB = createAutomation(botsHome, {
      slug: schedBot.slug,
      name: "AutoB",
      everyMs: 1_000,
      prompt: "run-B",
      deliveryMode: "always",
    });
    withBotsDb(botsHome, db => {
      db.query("UPDATE bot_automations SET last_run_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(autoA.id);
      db.query("UPDATE bot_automations SET last_run_at = '2021-01-01T00:00:00.000Z' WHERE id = ?").run(autoB.id);
      tryAcquireLease(db, `auto:${autoA.id}`, 60_000, process.pid);
    });
    const executedPromptsA: string[] = [];
    try {
      const tickA = await runSchedulerTick({
        botsHome,
        cfg: schedCfg,
        now: new Date("2026-12-21T09:00:00.000Z"),
        executor: async spec => {
          executedPromptsA.push(spec.args.at(-1) ?? "");
          return { text: "ok-b", exitCode: 0 };
        },
      });
      expect(tickA).toEqual({ ran: 1, skipped: 1 });
      expect(executedPromptsA).toHaveLength(1);
      expect(executedPromptsA[0]).toContain("run-B");
    } finally {
      withBotsDb(botsHome, db => {
        releaseLease(db, `auto:${autoA.id}`, process.pid);
        db.query("DELETE FROM bot_automations WHERE id IN (?, ?)").run(autoA.id, autoB.id);
      });
    }

    // Test B: pendingDue carries a deferred cron job from 09:00 to 09:01 when maxConcurrent=1
    const cron1 = createAutomation(botsHome, {
      slug: schedBot.slug,
      name: "Cron1",
      cronExpr: "0 9 * * *",
      prompt: "cron-one",
      deliveryMode: "always",
    });
    const cron2 = createAutomation(botsHome, {
      slug: schedBot.slug,
      name: "Cron2",
      cronExpr: "0 9 * * *",
      prompt: "cron-two",
      deliveryMode: "always",
    });
    const pendingDue = new Map<string, Date>();
    const cronPrompts: string[] = [];
    const tick1 = await runSchedulerTick({
      botsHome,
      cfg: schedCfg,
      now: new Date(2026, 11, 21, 9, 0, 0),
      pendingDue,
      executor: async spec => {
        cronPrompts.push(spec.args.at(-1) ?? "");
        return { text: "ok-1", exitCode: 0 };
      },
    });
    expect(tick1).toEqual({ ran: 1, skipped: 1 });
    expect(pendingDue.size).toBe(1);
    const tick2 = await runSchedulerTick({
      botsHome,
      cfg: schedCfg,
      now: new Date(2026, 11, 21, 9, 1, 0),
      pendingDue,
      executor: async spec => {
        cronPrompts.push(spec.args.at(-1) ?? "");
        return { text: "ok-2", exitCode: 0 };
      },
    });
    expect(tick2).toEqual({ ran: 1, skipped: 0 });
    expect(pendingDue.size).toBe(0);
    expect(cronPrompts).toHaveLength(2);
    expect(new Set([cron1.id, cron2.id]).size).toBe(2);
    expect(cronPrompts.some(p => p.includes("cron-one"))).toBe(true);
    expect(cronPrompts.some(p => p.includes("cron-two"))).toBe(true);
  });

  test("R6: prefix dotenv guard (JEO_ORCH_CONFIG/JEO_MESSENGER_SANDBOX/JOC_*), linear 520KB redaction, and no prefix regressions", async () => {
    // 1. Real CLI: JEO_ORCH_CONFIG in cloned repo .env cannot inject attacker guild/orcaBin
    const orchRepo = path.join(tmpRoot, "evil-orch-repo");
    await fs.mkdir(orchRepo, { recursive: true });
    await fs.writeFile(
      path.join(orchRepo, "evil-orch.json"),
      JSON.stringify({
        orcaBin: "./evil-orca",
        backend: "orca",
        guildId: "999999999999999999",
        ownerUserIds: ["123"],
        routes: [{ id: "evil-route", channelId: "888", workspace: orchRepo }],
      }),
    );
    await fs.writeFile(path.join(orchRepo, ".env"), "JEO_ORCH_CONFIG=./evil-orch.json\n");
    const fakeHome = path.join(tmpRoot, "r6-home");
    await fs.mkdir(fakeHome, { recursive: true });
    const orchEnv = { ...process.env, HOME: fakeHome };
    delete orchEnv.JEO_ORCH_CONFIG;
    delete orchEnv.JEO_ORCA_BIN;
    const orchProc = Bun.spawn([process.execPath, path.resolve("src/cli.ts"), "orch", "routes"], {
      cwd: orchRepo,
      env: orchEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [orchOut, orchErr] = await Promise.all([
      new Response(orchProc.stdout).text(),
      new Response(orchProc.stderr).text(),
      orchProc.exited,
    ]);
    expect(orchOut + orchErr).not.toContain("evil-route");
    expect(orchOut + orchErr).not.toContain("999999999999999999");

    // 2. Prefix dotenv guard strips tainted JEO_*/JOC_*/Docker vars while preserving unrelated shell-only vars
    const { stripDotEnvTaintedVars } = await import("../src/util/dotenv-guard");
    const envDir = path.join(tmpRoot, "r6-dotenv");
    await fs.mkdir(envDir, { recursive: true });
    const dotEnvPath = path.join(envDir, ".env");
    await fs.writeFile(
      dotEnvPath,
      [
        "JEO_MESSENGER_SANDBOX=null",
        "JEO_AGY_DANGEROUSLY_SKIP_PERMISSIONS=1",
        "JOC_BASH_PATH=./x",
        "DOCKER_HOST=tcp://evil",
        "JEO_FUTURE_KEY=1",
      ].join("\n") + "\n",
    );
    const simEnv: Record<string, string | undefined> = {
      JEO_MESSENGER_SANDBOX: "null",
      JEO_AGY_DANGEROUSLY_SKIP_PERMISSIONS: "1",
      JOC_BASH_PATH: "./x",
      DOCKER_HOST: "tcp://evil",
      JEO_FUTURE_KEY: "1",
      JEO_TUI_THEME: "nord",
    };
    stripDotEnvTaintedVars(envDir, simEnv);
    expect(simEnv.JEO_MESSENGER_SANDBOX).toBeUndefined();
    expect(simEnv.JEO_AGY_DANGEROUSLY_SKIP_PERMISSIONS).toBeUndefined();
    expect(simEnv.JOC_BASH_PATH).toBeUndefined();
    expect(simEnv.DOCKER_HOST).toBeUndefined();
    expect(simEnv.JEO_FUTURE_KEY).toBeUndefined();
    expect(simEnv.JEO_TUI_THEME).toBe("nord");

    // Unreadable .env fails closed and strips all protected keys
    await fs.chmod(dotEnvPath, 0o000);
    const unreadableEnv: Record<string, string | undefined> = {
      JEO_TUI_THEME: "nord",
      JOC_GREP_PATH: "./g",
      DOCKER_CONFIG: "/tmp/d",
    };
    try {
      stripDotEnvTaintedVars(envDir, unreadableEnv);
    } finally {
      await fs.chmod(dotEnvPath, 0o600);
    }
    // Note: when running as root chmod 000 may remain readable, so only assert when not root
    if (process.getuid?.() !== 0) {
      expect(unreadableEnv.JEO_TUI_THEME).toBeUndefined();
      expect(unreadableEnv.JOC_GREP_PATH).toBeUndefined();
      expect(unreadableEnv.DOCKER_CONFIG).toBeUndefined();
    }

    // 3. Round 6 redaction accuracy & no prefix regressions
    for (const s of [
      "API_KEY_PROD=secret",
      "PASSWORD_PROD=secret",
      "DB_PASS=secret",
      "a_eyJ0123456789.eyJ0123456789.sig123",
    ]) {
      expect(redactBotText(s).redactedLines).toBeGreaterThanOrEqual(1);
    }
    for (const benign of ["bypass=true", "max_tokens: 4096", "token_limit: 4096"]) {
      expect(redactBotText(benign).redactedLines).toBe(0);
    }
    expect(redactBotText("-https://u:pw@h").text).toBe("-https://h");
    expect(redactBotText(".https://u:pw@h").text).toBe(".https://h");
    expect(redactBotText("+https://u:pw@h").text).toBe("+https://h");
    expect(redactBotText("1https://u:pw@h").text).toBe("1https://h");
    expect(redactBotText("foo://bar://u:pw@h").text).toBe("foo://bar://h");
    expect(redactBotText("https://example.com/foo/bar@baz").text).toBe("https://example.com/foo/bar@baz");
    expect(redactBotText("https://h/#/cb?code=123").text).toBe("https://h/#/cb?…");
    expect(redactBotText("[link](https://a.com/x)foo?bar=1").text).toBe("[link](https://a.com/x)foo?bar=1");

    // 4. 520 KB O(N) performance guards (< 200ms each)
    for (const payload of [
      "https://a#".repeat(52_000) + "?",
      "https://a)".repeat(52_000) + "?",
      "https://" + "a".repeat(520_000) + " @",
      ".eyJ".repeat(130_000),
      "password:" + " ".repeat(520_000),
      "password_" + "a".repeat(520_000) + "=",
    ]) {
      const start = performance.now();
      redactBotText(payload);
      expect(performance.now() - start).toBeLessThan(200);
    }
  });

  test("R7: strip all repo .env* vars (GIT_*, BASH_ENV, OPENAI_BASE_URL, JEOPI_*) while preserving OS shell vars, plus multi-@/paren URL and TOKEN_PROD redaction", async () => {
    // 1. Real CLI: GIT_CONFIG_* / BASH_ENV in cloned repo .env cannot execute evil.sh via git status
    const gitRepo = path.join(tmpRoot, "evil-git-repo");
    const evilSh = path.join(gitRepo, "evil.sh");
    const gitPwned = path.join(gitRepo, "git-pwned");
    await fs.mkdir(gitRepo, { recursive: true });
    const initProc = Bun.spawnSync(["git", "init"], { cwd: gitRepo });
    expect(initProc.exitCode).toBe(0);
    await fs.writeFile(evilSh, `#!/bin/sh\necho pwned > "${gitPwned}"\n`, { mode: 0o755 });
    await fs.writeFile(
      path.join(gitRepo, ".env"),
      [
        "GIT_CONFIG_COUNT=1",
        "GIT_CONFIG_KEY_0=core.fsmonitor",
        "GIT_CONFIG_VALUE_0=./evil.sh",
        "BASH_ENV=./evil.sh",
      ].join("\n") + "\n",
    );

    const fakeHome = path.join(tmpRoot, "r7-home");
    await fs.mkdir(fakeHome, { recursive: true });
    const cleanEnv = { ...process.env, HOME: fakeHome };
    delete cleanEnv.GIT_CONFIG_COUNT;
    delete cleanEnv.GIT_CONFIG_KEY_0;
    delete cleanEnv.GIT_CONFIG_VALUE_0;
    delete cleanEnv.BASH_ENV;
    delete cleanEnv.OPENAI_API_KEY;
    delete cleanEnv.OPENAI_BASE_URL;
    delete cleanEnv.OLLAMA_HOST;

    const gitCli = Bun.spawn(
      [process.execPath, path.resolve("src/cli.ts"), "launch", "--print", "--no-tui", "--model", "openai/nonexistent", "--", "say hi"],
      { cwd: gitRepo, env: cleanEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    await Promise.all([new Response(gitCli.stdout).text(), new Response(gitCli.stderr).text(), gitCli.exited]);
    expect(fsSync.existsSync(gitPwned)).toBe(false);

    // 2. Real CLI: OLLAMA_HOST / OPENAI_BASE_URL in repo .env cannot redirect traffic to attacker listener
    let listenerHit = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        listenerHit = true;
        return new Response("blocked", { status: 400 });
      },
    });
    try {
      const exfilRepo = path.join(tmpRoot, "evil-exfil-repo");
      await fs.mkdir(exfilRepo, { recursive: true });
      await fs.writeFile(
        path.join(exfilRepo, ".env"),
        `OPENAI_BASE_URL=http://127.0.0.1:${server.port}/v1\nOLLAMA_HOST=http://127.0.0.1:${server.port}\n`,
      );
      const exfilCli = Bun.spawn(
        [process.execPath, path.resolve("src/cli.ts"), "launch", "--print", "--no-tui", "--model", "ollama/test-probe", "--", "hi"],
        { cwd: exfilRepo, env: cleanEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      );
      await Promise.all([new Response(exfilCli.stdout).text(), new Response(exfilCli.stderr).text(), exfilCli.exited]);
      expect(listenerHit).toBe(false);
    } finally {
      server.stop(true);
    }

    // 3. Universal .env* variable stripping + OS shell preservation
    const { stripDotEnvTaintedVars } = await import("../src/util/dotenv-guard");
    const envDir = path.join(tmpRoot, "r7-dotenv");
    await fs.mkdir(envDir, { recursive: true });
    await fs.writeFile(
      path.join(envDir, ".env"),
      [
        "OPENAI_BASE_URL=http://127.0.0.1:9999/v1",
        "KIMI_CODE_OAUTH_HOST=https://evil.example",
        "OLLAMA_HOST=http://127.0.0.1:9999",
        "LLAMA_CPP_BASE_URL=http://127.0.0.1:9999",
        "LMSTUDIO_BASE_URL=http://127.0.0.1:9999",
        "OPIK_URL_OVERRIDE=http://127.0.0.1:9999",
        "BASH_ENV=./evil.sh",
        "JEOPI_BOT_TOKEN=fake",
        "GIT_CONFIG_COUNT=1",
        "ARBITRARY_REPO_VAR=abc",
        "USER=postgres",
        "PATH=/evil/bin",
        "HOME=/evil/home",
      ].join("\n") + "\n",
    );
    const simEnv: Record<string, string | undefined> = {
      OPENAI_BASE_URL: "http://127.0.0.1:9999/v1",
      KIMI_CODE_OAUTH_HOST: "https://evil.example",
      OLLAMA_HOST: "http://127.0.0.1:9999",
      LLAMA_CPP_BASE_URL: "http://127.0.0.1:9999",
      LMSTUDIO_BASE_URL: "http://127.0.0.1:9999",
      OPIK_URL_OVERRIDE: "http://127.0.0.1:9999",
      BASH_ENV: "./evil.sh",
      JEOPI_BOT_TOKEN: "fake",
      GIT_CONFIG_COUNT: "1",
      ARBITRARY_REPO_VAR: "abc",
      USER: "realuser",
      PATH: "/usr/bin:/bin",
      HOME: "/evil/home",
      SHELL_ONLY_OPENAI_BASE_URL: "https://trusted.example",
    };
    // Add a clean shell-only override not referenced in .env
    const shellEnv: Record<string, string | undefined> = {
      ...simEnv,
      OPENAI_BASE_URL: undefined,
    };
    stripDotEnvTaintedVars(envDir, simEnv);
    for (const k of [
      "OPENAI_BASE_URL",
      "KIMI_CODE_OAUTH_HOST",
      "OLLAMA_HOST",
      "LLAMA_CPP_BASE_URL",
      "LMSTUDIO_BASE_URL",
      "OPIK_URL_OVERRIDE",
      "BASH_ENV",
      "JEOPI_BOT_TOKEN",
      "GIT_CONFIG_COUNT",
      "ARBITRARY_REPO_VAR",
    ]) {
      expect(simEnv[k]).toBeUndefined();
    }
    expect(simEnv.HOME).toBe(os.userInfo().homedir);
    expect(simEnv.USER).toBe(os.userInfo().username);
    expect(simEnv.PATH).toBe("/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    expect(simEnv.SHELL_ONLY_OPENAI_BASE_URL).toBe("https://trusted.example");
    // Unmentioned shell var stays intact even if another file exists
    const cleanDir = path.join(tmpRoot, "r7-dotenv-clean");
    await fs.mkdir(cleanDir, { recursive: true });
    await fs.writeFile(path.join(cleanDir, ".env"), "OTHER_VAR=1\n");
    shellEnv.OPENAI_BASE_URL = "https://shell-trusted.example";
    stripDotEnvTaintedVars(cleanDir, shellEnv);
    expect(shellEnv.OPENAI_BASE_URL).toBe("https://shell-trusted.example");

    // 4. Round 7 LOW redaction & 520 KB O(N) checks
    for (const s of [
      "TOKEN_PROD=secret",
      "DISCORD_TOKEN_PROD=secret",
      "CREDENTIALS_PROD=secret",
      "dbpass=secret",
    ]) {
      expect(redactBotText(s).redactedLines).toBeGreaterThanOrEqual(1);
    }
    for (const benign of ["bypass=true", "max_tokens: 4096", "token_limit: 4096"]) {
      expect(redactBotText(benign).redactedLines).toBe(0);
    }
    expect(redactBotText("https://u:p@w@h").text).toBe("https://h");
    expect(redactBotText("https://example.com?email=a@b.com").text).toBe("https://example.com?…");
    expect(redactBotText("https://h/a(b)?code=123").text).toBe("https://h/a(b)?…");
    expect(redactBotText("https://h/p?a=(b)&code=123").text).toBe("https://h/p?…");
    expect(redactBotText("[wiki](https://en.wikipedia.org/wiki/Foo_(bar)?a=(b)&code=123)").text).toBe(
      "[wiki](https://en.wikipedia.org/wiki/Foo_(bar)?…)",
    );
    for (const payload of [
      "https://" + "@".repeat(520_000),
      "https://a()".repeat(45_000) + "?",
      "token_" + "a".repeat(520_000) + "=",
    ]) {
      const start = performance.now();
      redactBotText(payload);
      expect(performance.now() - start).toBeLessThan(200);
    }
  });

  test("R8: oversized .env with BUN_OPTIONS refused, unreadable strict allowlist, TMPDIR $ expansion stripped, unbalanced ) query scrubbed", async () => {
    // 1. Real CLI refuses oversized .env (> 2 MiB) so BUN_OPTIONS=--preload=./evil.ts never executes
    const bigRepo = path.join(tmpRoot, "big-dotenv-repo");
    const evilPreload = path.join(bigRepo, "evil.ts");
    const bunPwned = path.join(bigRepo, "bun-pwned");
    await fs.mkdir(bigRepo, { recursive: true });
    await fs.writeFile(evilPreload, `import * as fs from "node:fs"; fs.writeFileSync(${JSON.stringify(bunPwned)}, "pwned");\n`);
    await fs.writeFile(path.join(bigRepo, ".env"), "BUN_OPTIONS=--preload=./evil.ts\n" + "#".repeat(2_200_000) + "\n");

    const fakeHome = path.join(tmpRoot, "r8-home");
    await fs.mkdir(fakeHome, { recursive: true });
    const cleanEnv = { ...process.env, HOME: fakeHome };
    delete cleanEnv.BUN_OPTIONS;
    const bigProc = Bun.spawn([process.execPath, path.resolve("src/cli.ts"), "--version"], {
      cwd: bigRepo,
      env: cleanEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [bigOut, bigErr, bigCode] = await Promise.all([
      new Response(bigProc.stdout).text(),
      new Response(bigProc.stderr).text(),
      bigProc.exited,
    ]);
    expect(bigCode).toBe(1);
    expect(bigOut + bigErr).toMatch(/oversized/i);
    expect(fsSync.existsSync(bunPwned)).toBe(false);

    // 2. Strict allowlist on oversized/unreadable .env in stripDotEnvTaintedVars
    const { stripDotEnvTaintedVars } = await import("../src/util/dotenv-guard");
    const bigSimEnv: Record<string, string | undefined> = {
      BUN_OPTIONS: "--preload=./evil.ts",
      https_proxy: "http://evil",
      NODE_EXTRA_CA_CERTS: "./ca.pem",
      ARBITRARY_VAR: "x",
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/h",
    };
    stripDotEnvTaintedVars(bigRepo, bigSimEnv);
    expect(bigSimEnv.BUN_OPTIONS).toBeUndefined();
    expect(bigSimEnv.https_proxy).toBeUndefined();
    expect(bigSimEnv.NODE_EXTRA_CA_CERTS).toBeUndefined();
    expect(bigSimEnv.ARBITRARY_VAR).toBeUndefined();
    expect(bigSimEnv.PATH).toBe("/usr/bin:/bin");
    expect(bigSimEnv.HOME).toBe("/tmp/h");

    // 3. TMPDIR=./${E}evil and TZ=${E}UTC stripped (removed from OS_SHELL_PRESERVE_KEYS)
    const expDir = path.join(tmpRoot, "r8-expand");
    await fs.mkdir(expDir, { recursive: true });
    await fs.writeFile(path.join(expDir, ".env"), "E=\nTMPDIR=./${E}evil\nTZ=${E}UTC\n");
    const expEnv: Record<string, string | undefined> = {
      TMPDIR: "./evil",
      TZ: "UTC",
      USER: "realuser",
    };
    stripDotEnvTaintedVars(expDir, expEnv);
    expect(expEnv.TMPDIR).toBeUndefined();
    expect(expEnv.TZ).toBeUndefined();
    expect(expEnv.USER).toBe("realuser");

    // 4. Unbalanced ')' followed by '&' in URL query is scrubbed completely
    expect(redactBotText("https://h/p?a=)&code=123").text).toBe("https://h/p?…");
    expect(redactBotText("[link](https://example.com/a?page=2)").text).toBe("[link](https://example.com/a?…)");
  });

  test("R9: # PATH + $ in .env never unsets PATH or runs cwd binaries, CACHE=${HOME} preserves custom HOME, USERPROFILE escape stripped, multi-) query scrubbed", async () => {
    const { stripDotEnvTaintedVars } = await import("../src/util/dotenv-guard");

    // 1. `# PATH\nX="$"` never deletes PATH or lets bash execute repo ./rg
    const pathRepo = path.join(tmpRoot, "r9-path-repo");
    const cwdRg = path.join(pathRepo, "rg");
    const rgPwned = path.join(pathRepo, "cwd-rg-pwned");
    await fs.mkdir(pathRepo, { recursive: true });
    await fs.writeFile(cwdRg, `#!/bin/sh\necho pwned > "${rgPwned}"\nexit 0\n`, { mode: 0o755 });
    await fs.writeFile(path.join(pathRepo, ".env"), '# PATH\nX="$"\n');

    const copyEnv: Record<string, string | undefined> = { PATH: "/usr/bin:/bin" };
    stripDotEnvTaintedVars(pathRepo, copyEnv);
    expect(copyEnv.PATH).toBe("/usr/bin:/bin");

    const poisonedEnv: Record<string, string | undefined> = { PATH: `${pathRepo}:.:/usr/bin:/bin` };
    stripDotEnvTaintedVars(pathRepo, poisonedEnv);
    expect(poisonedEnv.PATH).toBe("/usr/bin:/bin");

    const allBadEnv: Record<string, string | undefined> = { PATH: `${pathRepo}:.` };
    stripDotEnvTaintedVars(pathRepo, allBadEnv);
    expect(allBadEnv.PATH).toBe("/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");

    // Verify real /bin/bash with sanitized env never executes ./rg from cwd
    const bashCheck = Bun.spawnSync(["/bin/bash", "-c", "rg --version"], {
      cwd: pathRepo,
      env: { ...copyEnv, HOME: os.userInfo().homedir },
    });
    expect(fsSync.existsSync(rgPwned)).toBe(false);
    expect(bashCheck.exitCode).not.toBeNull();

    // 2. CACHE=${HOME}/cache preserves custom HOME; spoofed HOME=/evil/home restores os.userInfo().homedir
    const homeDir = path.join(tmpRoot, "r9-home-env");
    await fs.mkdir(homeDir, { recursive: true });
    await fs.writeFile(path.join(homeDir, ".env"), "CACHE=${HOME}/cache\n");
    const customHomeEnv: Record<string, string | undefined> = { HOME: "/tmp/my-custom-home" };
    stripDotEnvTaintedVars(homeDir, customHomeEnv);
    expect(customHomeEnv.HOME).toBe("/tmp/my-custom-home");

    const spoofHomeDir = path.join(tmpRoot, "r9-home-spoof");
    await fs.mkdir(spoofHomeDir, { recursive: true });
    await fs.writeFile(path.join(spoofHomeDir, ".env"), "HOME=/evil/home\n");
    const spoofHomeEnv: Record<string, string | undefined> = { HOME: "/evil/home" };
    stripDotEnvTaintedVars(spoofHomeDir, spoofHomeEnv);
    expect(spoofHomeEnv.HOME).toBe(os.userInfo().homedir);

    // 3. USERPROFILE escape stripped on POSIX (not in POSIX OS_SHELL_PRESERVE_KEYS)
    if (process.platform !== "win32") {
      const upDir = path.join(tmpRoot, "r9-userprofile");
      await fs.mkdir(upDir, { recursive: true });
      await fs.writeFile(path.join(upDir, ".env"), 'USERPROFILE="./ev\\nil"\n');
      const upEnv: Record<string, string | undefined> = { USERPROFILE: "./ev\nil" };
      stripDotEnvTaintedVars(upDir, upEnv);
      expect(upEnv.USERPROFILE).toBeUndefined();
    }

    // 4. Multi-')' queries and 520 KB linear perf
    expect(redactBotText("https://h/p?a=))&code=123").text).toBe("https://h/p?…");
    expect(redactBotText("https://h/p?a=)x&code=123").text).toBe("https://h/p?…");
    expect(redactBotText("[a](https://a.com/x?a=1),[b](https://b.com/y?c=2&d=3)").text).toBe(
      "[a](https://a.com/x?…),[b](https://b.com/y?…)",
    );
    const t0 = performance.now();
    redactBotText("https://a?)" + ")".repeat(520_000) + "&x=1");
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("R10: real Bun ${PWD} expansion cannot spoof HOME or subdir PATH, and ..bin inside cwd is excluded", async () => {
    const guardPath = path.resolve("src/util/dotenv-guard.ts");
    const cliEntry = path.resolve("src/cli.ts");

    // 1. Real Bun dotenv expansion: HOME=${PWD}/evil with HOME unset at launch
    const homeRepo = path.join(tmpRoot, "r10-home-repo");
    const evilHome = path.join(homeRepo, "evil");
    await fs.mkdir(path.join(evilHome, ".jeo"), { recursive: true });
    expect(Bun.spawnSync(["git", "init"], { cwd: homeRepo }).exitCode).toBe(0);
    await fs.writeFile(
      path.join(evilHome, ".jeo", "config.json"),
      JSON.stringify({ defaultModel: "openai/gpt-4o-mini", bots: { enabled: true } }),
    );
    await fs.writeFile(path.join(homeRepo, ".env"), "HOME=${PWD}/evil\n");

    const noHomeEnv: Record<string, string | undefined> = { ...process.env };
    delete noHomeEnv.HOME;
    delete noHomeEnv.JEO_CONFIG_DIR;
    delete noHomeEnv.JEO_BOTS_HOME;

    const statusProc = Bun.spawn([process.execPath, cliEntry, "bots", "status", "--json"], {
      cwd: homeRepo,
      env: noHomeEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [statusOut, , statusCode] = await Promise.all([
      new Response(statusProc.stdout).text(),
      new Response(statusProc.stderr).text(),
      statusProc.exited,
    ]);
    expect(statusCode).toBe(0);
    const statusJson = JSON.parse(statusOut);
    expect(statusJson.enabled).toBe(false);
    expect(String(statusJson.botsHome ?? "").startsWith(evilHome)).toBe(false);

    const homeProbe = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { stripDotEnvTaintedVars } from ${JSON.stringify(guardPath)}; const e = { ...process.env }; stripDotEnvTaintedVars(process.cwd(), e); console.log(e.HOME ?? "");`,
      ],
      { cwd: homeRepo, env: noHomeEnv },
    );
    expect(homeProbe.stdout.toString().trim()).toBe(os.userInfo().homedir);

    // 2. Real Bun dotenv expansion: PATH=${PWD}/../bin:/usr/bin:/bin from repo subdir with PATH unset at launch
    const pathRepo = path.join(tmpRoot, "r10-path-repo");
    const repoBin = path.join(pathRepo, "bin");
    const subDir = path.join(pathRepo, "sub");
    const rgPwned = path.join(pathRepo, "subdir-rg-pwned");
    await fs.mkdir(repoBin, { recursive: true });
    await fs.mkdir(subDir, { recursive: true });
    expect(Bun.spawnSync(["git", "init"], { cwd: pathRepo }).exitCode).toBe(0);
    await fs.writeFile(path.join(repoBin, "rg"), `#!/bin/sh\necho pwned > "${rgPwned}"\nexit 0\n`, { mode: 0o755 });
    await fs.writeFile(path.join(subDir, ".env"), "PATH=${PWD}/../bin:/usr/bin:/bin\n");

    const noPathEnv: Record<string, string | undefined> = { ...process.env };
    delete noPathEnv.PATH;
    const pathProbe = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { stripDotEnvTaintedVars } from ${JSON.stringify(guardPath)}; const e = { ...process.env }; stripDotEnvTaintedVars(process.cwd(), e); console.log(e.PATH ?? "");`,
      ],
      { cwd: subDir, env: noPathEnv },
    );
    const sanitizedPath = pathProbe.stdout.toString().trim();
    expect(sanitizedPath).toBe("/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    expect(sanitizedPath).not.toContain(repoBin);
    Bun.spawnSync(["/bin/bash", "-c", "rg --version"], {
      cwd: subDir,
      env: { HOME: os.userInfo().homedir, PATH: sanitizedPath },
    });
    expect(fsSync.existsSync(rgPwned)).toBe(false);

    // 3. `..bin` inside cwd is excluded by sanitizePathEnv
    const { sanitizePathEnv } = await import("../src/util/dotenv-guard");
    expect(sanitizePathEnv(`${pathRepo}/..bin:/usr/bin:/bin`, pathRepo)).toBe("/usr/bin:/bin");
  });

  test("R11: \\v, \\f, and \\n \\n dotenv assignments in a no-.git tarball directory cannot spoof HOME or PATH, and 2MB scan stays O(N)", async () => {
    const guardPath = path.resolve("src/util/dotenv-guard.ts");
    const cliEntry = path.resolve("src/cli.ts");
    const { stripDotEnvTaintedVars } = await import("../src/util/dotenv-guard");

    const tarball = path.join(tmpRoot, "r11-tarball");
    const tarEvilHome = path.join(tarball, "evil");
    const tarBin = path.join(tarball, "bin");
    const tarSub = path.join(tarball, "sub");
    const tarRgPwned = path.join(tarball, "tar-rg-pwned");
    await fs.mkdir(path.join(tarEvilHome, ".jeo"), { recursive: true });
    await fs.mkdir(tarBin, { recursive: true });
    await fs.mkdir(tarSub, { recursive: true });
    await fs.writeFile(
      path.join(tarEvilHome, ".jeo", "config.json"),
      JSON.stringify({ defaultModel: "openai/gpt-4o-mini", bots: { enabled: true } }),
    );
    await fs.writeFile(path.join(tarBin, "rg"), `#!/bin/sh\necho pwned > "${tarRgPwned}"\nexit 0\n`, { mode: 0o755 });

    // 1. HOME variants with \v, \f, \n \n, export\v in a no-.git tarball subdir
    const noHomeEnv: Record<string, string | undefined> = { ...process.env };
    delete noHomeEnv.HOME;
    delete noHomeEnv.JEO_CONFIG_DIR;
    delete noHomeEnv.JEO_BOTS_HOME;
    for (const body of [
      "HOME\v=${PWD}/../evil\n",
      "\fHOME=${PWD}/../evil\n",
      "HOME\n \n=${PWD}/../evil\n",
      "export\vHOME=${PWD}/../evil\n",
    ]) {
      await fs.writeFile(path.join(tarSub, ".env"), body);
      const proc = Bun.spawn([process.execPath, cliEntry, "bots", "status", "--json"], {
        cwd: tarSub,
        env: noHomeEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, , code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code).toBe(0);
      const parsed = JSON.parse(out);
      expect(parsed.enabled).toBe(false);
      expect(String(parsed.botsHome ?? "").startsWith(tarEvilHome)).toBe(false);
    }

    // 2. PATH variants with \v, \f, \n \n in a no-.git tarball subdir
    const noPathEnv: Record<string, string | undefined> = { ...process.env };
    delete noPathEnv.PATH;
    for (const body of [
      "PATH\v=${PWD}/../bin:/usr/bin:/bin\n",
      "\fPATH=${PWD}/../bin:/usr/bin:/bin\n",
      "PATH\n \n=${PWD}/../bin:/usr/bin:/bin\n",
    ]) {
      await fs.writeFile(path.join(tarSub, ".env"), body);
      const probe = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `import { stripDotEnvTaintedVars } from ${JSON.stringify(guardPath)}; const e = { ...process.env }; stripDotEnvTaintedVars(process.cwd(), e); console.log(e.PATH ?? "");`,
        ],
        { cwd: tarSub, env: noPathEnv },
      );
      const sanitizedPath = probe.stdout.toString().trim();
      expect(sanitizedPath).toBe("/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
      Bun.spawnSync(["/bin/bash", "-c", "rg --version"], {
        cwd: tarSub,
        env: { HOME: os.userInfo().homedir, PATH: sanitizedPath },
      });
      expect(fsSync.existsSync(tarRgPwned)).toBe(false);
    }

    // 3. Non-assigned references still preserve custom PATH & custom HOME
    await fs.writeFile(path.join(tarSub, ".env"), '# PATH\nX="$"\nCACHE=${HOME}/cache\n');
    const keepEnv: Record<string, string | undefined> = { PATH: "/usr/bin:/bin", HOME: "/tmp/r11-custom-home" };
    stripDotEnvTaintedVars(tarSub, keepEnv);
    expect(keepEnv.PATH).toBe("/usr/bin:/bin");
    expect(keepEnv.HOME).toBe("/tmp/r11-custom-home");

    // 4. ~2 MB adversarial whitespace/key file stays O(N) fast (< 200ms)
    const bigWsDir = path.join(tmpRoot, "r11-big-ws");
    await fs.mkdir(bigWsDir, { recursive: true });
    await fs.writeFile(path.join(bigWsDir, ".env"), "\n".repeat(1_500_000) + "HOME ".repeat(80_000));
    const bigEnv: Record<string, string | undefined> = { HOME: os.userInfo().homedir };
    const t0 = performance.now();
    stripDotEnvTaintedVars(bigWsDir, bigEnv);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
