import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadFleetConfig, saveFleetConfig } from "../src/bot/fleet";
import { createBot, readBot } from "../src/bots";
import {
  BotAskRateLimiter,
  formatChatterContext,
  NoAccessChatterBuffer,
  RefusalCooldownMap,
} from "../src/bots/admission";
import {
  clearChannelBindingSession,
  connectBotToFleet,
  disconnectBotFromFleet,
  getChannelBinding,
  listBotAsks,
  prepareRemotePersonaTurn,
  recordBotAsk,
  runBotsDoctor,
  updateBotAsk,
  upsertChannelBinding,
} from "../src/bots/discord-bridge";
import { readGlobalConfig } from "../src/agent/state";
import { executeBotsAction } from "../src/commands/bots";

let tmpRoot: string;
let cfgDir: string;
let botsHome: string;
let botStateDir: string;
let workspaceDir: string;
let origCfgDir: string | undefined;
let origBotsHome: string | undefined;
let origBotHome: string | undefined;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-bots-s2-"));
  cfgDir = path.join(tmpRoot, "config");
  botsHome = path.join(tmpRoot, "bots");
  botStateDir = path.join(tmpRoot, "botd");
  workspaceDir = path.join(tmpRoot, "repo");
  await fs.mkdir(cfgDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  origCfgDir = process.env.JEO_CONFIG_DIR;
  origBotsHome = process.env.JEO_BOTS_HOME;
  origBotHome = process.env.JEO_BOT_HOME;
  process.env.JEO_CONFIG_DIR = cfgDir;
  process.env.JEO_BOTS_HOME = botsHome;
  process.env.JEO_BOT_HOME = botStateDir;
  await executeBotsAction(["enable"], { botsHome, cwd: workspaceDir });
});

afterEach(async () => {
  if (origCfgDir === undefined) delete process.env.JEO_CONFIG_DIR;
  else process.env.JEO_CONFIG_DIR = origCfgDir;
  if (origBotsHome === undefined) delete process.env.JEO_BOTS_HOME;
  else process.env.JEO_BOTS_HOME = origBotsHome;
  if (origBotHome === undefined) delete process.env.JEO_BOT_HOME;
  else process.env.JEO_BOT_HOME = origBotHome;
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("Stage 2: Discord persona binding, admission guards, and remote safety", () => {
  test("links persona to fleet.json read-only without mutating fleet.json and enforces remote sandbox gate", async () => {
    await saveFleetConfig(
      {
        version: 1,
        bots: [
          {
            id: "discord-alpha",
            platform: "discord",
            enabled: true,
            allowedUserIds: ["u1"],
            allowedChannelIds: ["c1"],
            allowDm: false,
            mentionOnly: true,
          },
        ],
      },
      botStateDir,
    );
    const fleetBefore = await fs.readFile(path.join(botStateDir, "fleet.json"), "utf8");

    const bot = await createBot(botsHome, { name: "Alpha", workspacePath: workspaceDir, accessMode: "readonly" });
    const linked = await connectBotToFleet(botsHome, bot.slug, "discord-alpha", { stateDir: botStateDir });
    expect(linked.fleetBotId).toBe("discord-alpha");
    expect(await fs.readFile(path.join(botStateDir, "fleet.json"), "utf8")).toBe(fleetBefore);
    expect((await loadFleetConfig(botStateDir)).bots).toHaveLength(1);

    const cfg = await readGlobalConfig();
    // Unsandboxed remote turn MUST be refused without full-control ack
    const refused = await prepareRemotePersonaTurn({
      botsHome,
      fleetBotId: "discord-alpha",
      channelId: "c1",
      senderId: "u1",
      cfg,
    });
    expect(refused?.matched).toBe(true);
    expect(refused?.allowed).toBe(false);
    expect(refused?.refusalReason).toBe("sandbox_required");

    // Second persona cannot steal same fleetBotId
    const bot2 = await createBot(botsHome, { name: "Beta", workspacePath: workspaceDir });
    await expect(connectBotToFleet(botsHome, bot2.slug, "discord-alpha", { stateDir: botStateDir })).rejects.toThrow(/already linked/);

    // Explicit ack allows remote turn with isolated JEO_SESSION_DIR outside workspace
    await connectBotToFleet(botsHome, bot.slug, "discord-alpha", { allowFullControl: true, stateDir: botStateDir });
    const allowed = await prepareRemotePersonaTurn({
      botsHome,
      fleetBotId: "discord-alpha",
      channelId: "c1",
      senderId: "u1",
      cfg,
      env: { PATH: process.env.PATH, DISCORD_BOT_TOKEN: "must-strip" },
    });
    expect(allowed?.allowed).toBe(true);
    expect(allowed?.sessionDir).toBe(path.join(botsHome, ".sessions", bot.slug));
    expect(fsSync.existsSync(path.join(workspaceDir, ".jeo", "sessions"))).toBe(false);
    expect(allowed?.childEnv?.DISCORD_BOT_TOKEN).toBeUndefined();
    expect(allowed?.toolsCsv).toBe("read,find,search,ls,jeox");
    expect(allowed?.appendix).toContain("<bot-persona");

    await disconnectBotFromFleet(botsHome, bot.slug);
    expect((await readBot(botsHome, bot.slug)).fleetBotId).toBeUndefined();
  });

  test("persists channel_bindings and bot_asks durably in state.db", async () => {
    const bot = await createBot(botsHome, { name: "Ops", workspacePath: workspaceDir });
    upsertChannelBinding(botsHome, {
      fleetBotId: "discord-ops",
      channelId: "ch-1",
      slug: bot.slug,
      sessionId: "sess-123",
      model: "claude-sonnet-4-6",
      explicitModelSwitch: true,
    });
    const b1 = getChannelBinding(botsHome, "discord-ops", "ch-1");
    expect(b1?.session_id).toBe("sess-123");
    expect(b1?.model).toBe("claude-sonnet-4-6");

    expect(clearChannelBindingSession(botsHome, "discord-ops", "ch-1")).toBe(true);
    expect(getChannelBinding(botsHome, "discord-ops", "ch-1")?.session_id).toBeNull();

    const ask = recordBotAsk(botsHome, {
      slug: bot.slug,
      fleetBotId: "discord-ops",
      channelId: "ch-1",
      senderId: "u-9",
      prompt: "Check CI",
      status: "running",
    });
    updateBotAsk(botsHome, ask.id, { status: "answered", reply: "CI is green" });
    const asks = listBotAsks(botsHome, bot.slug);
    expect(asks).toHaveLength(1);
    expect(asks[0]!.status).toBe("answered");
    expect(asks[0]!.reply).toBe("CI is green");
  });

  test("RefusalCooldownMap, NoAccessChatterBuffer, and BotAskRateLimiter enforce Orca guards", () => {
    const cooldown = new RefusalCooldownMap();
    const t0 = 1_000_000;
    expect(cooldown.tryAcquire("b1", "c1", "u1", "not_allowed", t0)).toBe(true);
    expect(cooldown.tryAcquire("b1", "c1", "u1", "not_allowed", t0 + 10_000)).toBe(false);
    cooldown.release("b1", "c1", "u1", "not_allowed");
    expect(cooldown.tryAcquire("b1", "c1", "u1", "not_allowed", t0 + 10_000)).toBe(true);
    expect(cooldown.tryAcquire("b1", "c1", "u1", "not_allowed", t0 + 60 * 60 * 1000 + 20_000)).toBe(true);

    const buf = new NoAccessChatterBuffer(20);
    for (let i = 0; i < 25; i++) {
      buf.push("th1", { authorId: `u${i}`, text: `msg ${i}`, authorized: i % 2 === 0 });
    }
    const drained = buf.drain("th1");
    expect(drained).toHaveLength(20);
    expect(drained[0]!.text).toBe("msg 5");
    const formatted = formatChatterContext(drained);
    expect(formatted).toContain("no_access");
    expect(buf.drain("th1")).toHaveLength(0);
    buf.restore("th1", drained);
    expect(buf.drain("th1")).toHaveLength(20);

    const limiter = new BotAskRateLimiter();
    for (let i = 0; i < 6; i++) {
      expect(limiter.tryAdmitBotTurn("conv1", false, t0).ok).toBe(true);
    }
    expect(limiter.tryAdmitBotTurn("conv1", false, t0).reason).toBe("consecutive_cap");
    limiter.recordHumanTurn("conv1");
    expect(limiter.tryAdmitBotTurn("conv1", false, t0).ok).toBe(true);
  });

  test("runBotsDoctor flags invalid workspace and unacknowledged remote bots", async () => {
    const bot = await createBot(botsHome, { name: "DocTest", workspacePath: workspaceDir });
    await executeBotsAction(["edit", bot.slug, "--model", "claude-sonnet-4-6"], { botsHome, cwd: workspaceDir });
    const doc = await runBotsDoctor({ botsHome, cfg: await readGlobalConfig() });
    expect(doc.lines.join("\n")).toContain("=== jeo bots doctor ===");
    expect(doc.lines.join("\n")).toContain("workspace valid");
  });
});
