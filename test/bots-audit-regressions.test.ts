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
import { isDbTurnStopRequested, registerDbActiveTurn, tryAcquireLease } from "../src/bots/state-db";
import { hasStoredDiscordBinding, resolveLinkedPersonaStrict, upsertChannelBinding, getChannelBinding } from "../src/bots/discord-bridge";
import { assertSafeImportPath, redactBotText } from "../src/bots/redact";
import { BotMcpManager, connectBotMcpForSlug } from "../src/bots/mcp-client";
import { assertCleanMcpUrl, saveBotToolsFile } from "../src/bots/mcp-schema";
import { buildSchedulerPlist, createAutomation, isCronDue, isValidCronExpression, listAutomations, runSingleAutomation } from "../src/bots/scheduler";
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
});
