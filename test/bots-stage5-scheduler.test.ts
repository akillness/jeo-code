import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createBot, updateBot } from "../src/bots";
import { setBotsEnabled, setBotSchedulerEnabled } from "../src/bots/gate";
import {
  checkAutomationPreflight,
  createAutomation,
  isAutomationDue,
  isCronDue,
  isValidCronExpression,
  listAutomations,
  runSchedulerTick,
  runSingleAutomation,
} from "../src/bots/scheduler";
import { readGlobalConfig } from "../src/agent/state";

let tmpRoot: string;
let cfgDir: string;
let botsHome: string;
let workspaceDir: string;
let origCfgDir: string | undefined;
let origBotsHome: string | undefined;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-bots-s5-"));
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
  if (origCfgDir === undefined) delete process.env.JEO_CONFIG_DIR;
  else process.env.JEO_CONFIG_DIR = origCfgDir;
  if (origBotsHome === undefined) delete process.env.JEO_BOTS_HOME;
  else process.env.JEO_BOTS_HOME = origBotsHome;
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("Stage 5: Opt-in local bot automation scheduler", () => {
  test("validates and matches cron expressions including steps, lists, and ranges", () => {
    expect(isValidCronExpression("*/5 9-17 * * 1,3,5")).toBe(true);
    expect(isValidCronExpression("bad cron")).toBe(false);
    expect(isValidCronExpression("60 * * * *")).toBe(false);

    // 2026-12-21 is a Monday (day=1)
    const mon0915 = new Date(2026, 11, 21, 9, 15, 0);
    const mon0916 = new Date(2026, 11, 21, 9, 16, 0);
    const tue0915 = new Date(2026, 11, 22, 9, 15, 0);
    expect(isCronDue("*/5 9-17 * * 1,3,5", mon0915)).toBe(true);
    expect(isCronDue("*/5 9-17 * * 1,3,5", mon0916)).toBe(false);
    expect(isCronDue("*/5 9-17 * * 1,3,5", tue0915)).toBe(false);
  });

  test("enforces Orca-order preflight: bots_disabled -> scheduler_disabled -> bot_not_found -> bot_paused -> workspace_invalid", async () => {
    expect((await checkAutomationPreflight({ cfg: await readGlobalConfig(), botsHome, slug: "ghost" }))).toMatchObject({
      ok: false,
      code: "bots_disabled",
    });

    await setBotsEnabled(true);
    expect((await checkAutomationPreflight({ cfg: await readGlobalConfig(), botsHome, slug: "ghost" }))).toMatchObject({
      ok: false,
      code: "scheduler_disabled",
    });

    await setBotSchedulerEnabled(true);
    expect((await checkAutomationPreflight({ cfg: await readGlobalConfig(), botsHome, slug: "ghost" }))).toMatchObject({
      ok: false,
      code: "bot_not_found",
    });

    const bot = await createBot(botsHome, { name: "Sched Bot", workspacePath: workspaceDir });
    await updateBot(botsHome, bot.slug, () => ({ paused: true }));
    expect((await checkAutomationPreflight({ cfg: await readGlobalConfig(), botsHome, slug: bot.slug }))).toMatchObject({
      ok: false,
      code: "bot_paused",
    });

    await updateBot(botsHome, bot.slug, () => ({ paused: false, workspacePath: botsHome }));
    expect((await checkAutomationPreflight({ cfg: await readGlobalConfig(), botsHome, slug: bot.slug }))).toMatchObject({
      ok: false,
      code: "workspace_invalid",
    });
  });

  test("on_change suppresses duplicate output, NO_REPLY suppresses delivery, once disables itself, and 5 failures auto-pause", async () => {
    await setBotsEnabled(true);
    await setBotSchedulerEnabled(true);
    const cfg = await readGlobalConfig();
    const bot = await createBot(botsHome, { name: "Auto Bot", workspacePath: workspaceDir });

    const delivered: string[] = [];
    const auto = createAutomation(botsHome, {
      slug: bot.slug,
      name: "Change Watcher",
      everyMs: 1_000,
      prompt: "Check state",
      deliveryMode: "on_change",
      maxFailures: 5,
    });

    // First run delivers
    const r1 = await runSingleAutomation({
      botsHome,
      cfg,
      automation: auto,
      executor: async () => ({ text: "state-A", exitCode: 0 }),
      deliver: async ({ text }) => {
        delivered.push(text);
        return "sent";
      },
    });
    expect("status" in r1 && r1.delivered).toBe(1);

    // Same output suppresses delivery
    const autoAfter1 = listAutomations(botsHome, bot.slug)[0]!;
    const r2 = await runSingleAutomation({
      botsHome,
      cfg,
      automation: autoAfter1,
      force: true,
      executor: async () => ({ text: "state-A", exitCode: 0 }),
      deliver: async ({ text }) => {
        delivered.push(text);
        return "sent";
      },
    });
    expect("status" in r2 && r2.delivered).toBe(0);

    // NO_REPLY suppresses delivery
    const autoAfter2 = listAutomations(botsHome, bot.slug)[0]!;
    const r3 = await runSingleAutomation({
      botsHome,
      cfg,
      automation: autoAfter2,
      force: true,
      executor: async () => ({ text: "NO_REPLY", exitCode: 0 }),
      deliver: async ({ text }) => {
        delivered.push(text);
        return "sent";
      },
    });
    expect("status" in r3 && r3.status).toBe("quiet");
    expect(delivered).toEqual(["state-A"]);

    // 5 consecutive failures auto-pause automation
    for (let i = 0; i < 5; i++) {
      const latest = listAutomations(botsHome, bot.slug).find(a => a.id === auto.id)!;
      await runSingleAutomation({
        botsHome,
        cfg,
        automation: latest,
        force: true,
        executor: async () => {
          throw new Error(`boom-${i}`);
        },
      });
    }
    const pausedRow = listAutomations(botsHome, bot.slug).find(a => a.id === auto.id)!;
    expect(pausedRow.enabled).toBe(0);
    expect(pausedRow.pause_reason).toBe("failure_streak");

    // One-shot disables itself after running via runSchedulerTick
    const onceAuto = createAutomation(botsHome, {
      slug: bot.slug,
      name: "One Shot",
      onceAt: new Date(Date.now() - 1_000).toISOString(),
      prompt: "Ping once",
      deliveryMode: "always",
    });
    expect(isAutomationDue(onceAuto, new Date())).toBe(true);
    const tick = await runSchedulerTick({
      botsHome,
      cfg,
      executor: async () => ({ text: "once-done", exitCode: 0 }),
    });
    expect(tick.ran).toBe(1);
    const afterOnce = listAutomations(botsHome, bot.slug).find(a => a.id === onceAuto.id)!;
    expect(afterOnce.enabled).toBe(0);
    expect(afterOnce.pause_reason).toBe("completed_once");
  });
});
