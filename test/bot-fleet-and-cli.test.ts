import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  BotdClient,
  BotProfileSchema,
  createWorkerBridge,
  discoverDiscordProfiles,
  encodeFrame,
  ensureFleetSeeded,
  FrameDecoder,
  isUnsupportedAgyImageError,
  KIND_EVT_DATA,
  KIND_EVT_JSON,
  loadFleetConfig,
  probeDiscordTokenPresence,
  PROTOCOL_VERSION,
  readBotdLogs,
  removeBotProfile,
  resolveBotPaths,
  saveFleetConfig,
  splitReplyChunks,
  upsertBotProfile,
} from "../src/bot/index";
import { executeBotAction, runBotCommand } from "../src/commands/bot";
import { dispatch } from "../src/cli/runner";
import { runBotSlash, splitBotSlashArgs } from "../src/commands/launch/bot-slash";
import { complete, staticCompletionContext } from "../src/tui/components/autocomplete";
import { SLASH_COMMANDS } from "../src/tui/components/slash";

describe("bot fleet config, CLI, /bot slash, autocomplete, and worker bridge", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-bot-test-"));
  });

  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("fleet CRUD persists atomically with mode 0600 and rejects raw secret fields", async () => {
    const profile = BotProfileSchema.parse({
      id: "work-bot",
      platform: "discord",
      enabled: true,
      tokenEnv: "WORK_DISCORD_TOKEN",
      allowedUserIds: ["111222333"],
      allowedChannelIds: ["444555666"],
      allowDm: false,
      mentionOnly: true,
      model: "claude-sonnet-4-5",
    });

    const added = await upsertBotProfile(profile, tmpDir);
    expect(added.created).toBe(true);
    const stat = await fs.stat(added.fleetFile);
    expect(stat.mode & 0o777).toBe(0o600);

    const loaded = await loadFleetConfig(tmpDir);
    expect(loaded.bots).toHaveLength(1);
    expect(loaded.bots[0]?.id).toBe("work-bot");

    const updated = await upsertBotProfile({ ...profile, mentionOnly: false }, tmpDir);
    expect(updated.created).toBe(false);
    expect((await loadFleetConfig(tmpDir)).bots[0]?.mentionOnly).toBe(false);

    const removed = await removeBotProfile("work-bot", tmpDir);
    expect(removed.removed).toBe(true);
    expect((await loadFleetConfig(tmpDir)).bots).toHaveLength(0);

    await expect(
      saveFleetConfig(
        {
          version: 1,
          bots: [{ ...profile, token: "leaked-raw-secret" } as never],
        },
        tmpDir,
      ),
    ).rejects.toThrow(/raw secret|Unrecognized key/i);
  });

  test("auto-discovers ~/.jeo/discord/messenger.json without exposing secrets", async () => {
    const discordDir = path.join(tmpDir, "discord");
    await fs.mkdir(discordDir, { recursive: true });
    const messengerPath = path.join(discordDir, "messenger.json");
    const tokenPath = path.join(discordDir, "discord-token");
    const fakeSecret = "super-secret-discord-token-value-12345";

    await fs.writeFile(tokenPath, fakeSecret, { mode: 0o600 });
    await fs.writeFile(
      messengerPath,
      JSON.stringify({
        cwd: tmpDir,
        sessionDir: path.join(tmpDir, "sessions"),
        toolNames: ["read", "grep"],
        platforms: {
          discord: {
            tokenEnv: "JEO_DISCORD_BOT_TOKEN",
            allowedUserIds: ["100001"],
            allowedChannelIds: ["200002"],
            model: "agy/gemini-3-pro",
          },
        },
      }),
    );

    const discovered = await discoverDiscordProfiles({ discordDir, messengerConfigPath: messengerPath, env: {} });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      id: "discord-default",
      platform: "discord",
      tokenEnv: "JEO_DISCORD_BOT_TOKEN",
      tokenFile: tokenPath,
      allowedUserIds: ["100001"],
      allowedChannelIds: ["200002"],
      model: "agy/gemini-3-pro",
      configPath: messengerPath,
    });
    expect(JSON.stringify(discovered)).not.toContain(fakeSecret);

    const probe = probeDiscordTokenPresence(discovered[0], {});
    expect(probe.present).toBe(true);
    expect(probe.source).toBe("file");
    expect(probe.length).toBe(fakeSecret.length);
    expect(JSON.stringify(probe)).not.toContain(fakeSecret);
  });

  test("splitBotSlashArgs parses quotes and runBotSlash enforces serve and full-control gates", async () => {
    expect(splitBotSlashArgs('add my-bot --cwd "/tmp/my repo" --model \'agy/test\'')).toEqual([
      "add",
      "my-bot",
      "--cwd",
      "/tmp/my repo",
      "--model",
      "agy/test",
    ]);

    const serveRefused = await runBotSlash("/bot serve", { stateDir: tmpDir });
    expect(serveRefused.lines.join("\n")).toContain("cannot run inside the interactive TUI");

    const missingAck = await runBotSlash("/bot attach discord-default", {
      stateDir: tmpDir,
      onAttach: async () => ["should not run"],
    });
    expect(missingAck.lines.join("\n")).toContain("--allow-full-control");

    let attachedId: string | undefined;
    const attached = await runBotSlash("/bot attach discord-default --allow-full-control", {
      stateDir: tmpDir,
      onAttach: async ({ botId, acknowledgeFullControl }) => {
        expect(acknowledgeFullControl).toBe(true);
        attachedId = botId;
        return [`attached ${botId}`];
      },
    });
    expect(attachedId).toBe("discord-default");
    expect(attached.lines).toEqual(["attached discord-default"]);

    let detached = false;
    const detachRes = await runBotSlash("/bot detach", {
      stateDir: tmpDir,
      onDetach: async () => {
        detached = true;
        return ["detached"];
      },
    });
    expect(detached).toBe(true);
    expect(detachRes.lines).toEqual(["detached"]);
  });

  test("registers /bot in SLASH_COMMANDS and completes /bot, /bot discord, /bot daemon, /discord", () => {
    expect(SLASH_COMMANDS).toContain("/bot");
    const ctx = {
      ...staticCompletionContext(),
      liveModels: [],
      aliases: [],
      modelsForProvider: () => [],
    };
    expect(complete("/bot ", ctx).completions).toEqual(
      expect.arrayContaining(["status", "start", "stop", "restart", "list", "add", "remove", "attach", "detach", "discord", "serve", "daemon", "logs", "build", "doctor", "version"]),
    );
    expect(complete("/bot discord ", ctx).completions).toEqual(["status", "setup", "commands", "test", "relay"]);
    expect(complete("/bot daemon ", ctx).completions).toEqual(["status", "install", "uninstall", "start", "stop", "restart"]);
    expect(complete("/discord ", ctx).completions).toEqual(["live", "stop", "status", "relay", "control"]);
    expect(complete("/discord control ", ctx).completions).toEqual(["on", "off"]);
  });

  test("jeo bot --help works via CLI dispatch", async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    let code = -1;
    try {
      code = await dispatch(["bot", "--help"], { appName: "jeo", version: "1.0.0" });
    } finally {
      console.log = orig;
    }
    expect(code).toBe(0);
    expect(logs.join("\n")).toContain("Usage: jeo bot");
  });

  test("worker-bridge catches unsupported image attachments on agy/* models without crashing", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const mockClient = {
      connected: true,
      onEvent: () => () => {},
      call: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params });
        return { ok: true };
      },
    } as unknown as BotdClient;

    let promptInvoked = false;
    const bridge = createWorkerBridge({
      client: mockClient,
      model: "agy/gemini-3-pro",
      onPrompt: async () => {
        promptInvoked = true;
        return "should not execute";
      },
    });

    // Pre-flight guard on message with image attachment
    await bridge.handleEvent({
      seq: 1,
      tsMs: Date.now(),
      event: "discord.message",
      priority: "normal",
      data: {
        botId: "discord-default",
        channelId: "ch-1",
        senderId: "u-1",
        messageId: "m-1",
        text: "What is in this screenshot?",
        attachments: [{ filename: "shot.png", contentType: "image/png", size: 1234 }],
      },
    });

    expect(promptInvoked).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("discord.send");
    expect(String(calls[0]!.params?.content)).toMatch(/Image attachments are not supported/i);
    expect(String(calls[0]!.params?.content)).toContain("agy/gemini-3-pro");

    // Runtime error guard when onPrompt throws an image-unsupported error on agy/*
    const runtimeBridge = createWorkerBridge({
      client: mockClient,
      model: "agy/gemini-3-pro",
      onPrompt: async () => {
        throw new Error("model does not support image input (exit code 1)");
      },
    });
    await runtimeBridge.handleEvent({
      seq: 2,
      tsMs: Date.now(),
      event: "discord.interaction",
      priority: "normal",
      data: {
        botId: "discord-default",
        channelId: "ch-1",
        userId: "u-1",
        id: "ix-1",
        applicationId: "app-1",
        token: "ix-tok",
        commandName: "jeo",
        options: [{ name: "run", type: 1, options: [{ name: "prompt", type: 3, value: "analyze attached image" }] }],
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.method).toBe("discord.interaction_reply");
    expect(calls[1]!.params?.applicationId).toBe("app-1");
    expect(calls[1]!.params?.token).toBe("ix-tok");
    expect(String(calls[1]!.params?.content)).toMatch(/Image attachments are not supported/i);
  });

  test("BotdClient completes hello handshake, RPC correlation, and async event stream over UDS", async () => {
    const paths = resolveBotPaths(tmpDir);
    await fs.writeFile(paths.tokenFile, "unit-test-token", { mode: 0o600 });

    const serverSockets = new Set<net.Socket>();
    const server = net.createServer(sock => {
      serverSockets.add(sock);
      sock.on("close", () => serverSockets.delete(sock));
      const dec = new FrameDecoder();
      sock.on("data", chunk => {
        for (const frame of dec.push(chunk)) {
          const req = JSON.parse(frame.payload.toString("utf8")) as { id: string; method: string; params?: Record<string, unknown> };
          if (req.method === "hello") {
            expect(req.params?.protocol).toBe(PROTOCOL_VERSION);
            expect(req.params?.token).toBe("unit-test-token");
            sock.write(
              encodeFrame(
                KIND_EVT_JSON,
                JSON.stringify({
                  type: "response",
                  id: req.id,
                  ok: true,
                  result: {
                    protocol: PROTOCOL_VERSION,
                    version: "0.1.0",
                    pid: process.pid,
                    controller: true,
                    controllerGen: 1,
                    latestSeq: 0,
                    replayedCount: 0,
                  },
                }),
              ),
            );
            sock.write(
              encodeFrame(
                KIND_EVT_JSON,
                JSON.stringify({
                  type: "event",
                  seq: 1,
                  tsMs: Date.now(),
                  event: "bot.state",
                  priority: "normal",
                  data: { botId: "b1", state: "connected" },
                }),
              ),
            );
          } else if (req.method === "status") {
            sock.write(
              encodeFrame(
                KIND_EVT_JSON,
                JSON.stringify({ type: "response", id: req.id, ok: true, result: { pid: process.pid, latestSeq: 1 } }),
              ),
            );
          }
        }
      });
    });

    await new Promise<void>(resolve => server.listen(paths.socketPath, resolve));
    const events: string[] = [];
    try {
      const client = await BotdClient.connect({
        stateDir: tmpDir,
        subscribe: true,
        claimController: true,
        client: "unit-test",
        onEvent: evt => events.push(evt.event),
      });
      expect(client.hello?.protocol).toBe(PROTOCOL_VERSION);
      const st = await client.call<{ pid: number; latestSeq: number }>("status");
      expect(st.latestSeq).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(events).toContain("bot.state");
      await client.close();
    } finally {
      for (const sock of serverSockets) sock.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("BotdClient handles binary KIND_EVT_DATA frames without tearing down socket", async () => {
    const paths = resolveBotPaths(tmpDir);
    await fs.writeFile(paths.tokenFile, "unit-test-token", { mode: 0o600 });

    const serverSockets = new Set<net.Socket>();
    const server = net.createServer(sock => {
      serverSockets.add(sock);
      sock.on("close", () => serverSockets.delete(sock));
      const dec = new FrameDecoder();
      sock.on("data", chunk => {
        for (const frame of dec.push(chunk)) {
          const req = JSON.parse(frame.payload.toString("utf8")) as { id: string; method: string };
          if (req.method === "hello") {
            sock.write(
              encodeFrame(
                KIND_EVT_JSON,
                JSON.stringify({
                  type: "response",
                  id: req.id,
                  ok: true,
                  result: { protocol: PROTOCOL_VERSION, version: "0.1.0", pid: process.pid },
                }),
              ),
            );
            // Non-JSON raw bytes must NOT crash JSON.parse or close the socket.
            sock.write(encodeFrame(KIND_EVT_DATA, new Uint8Array([0xff, 0x00, 0xfe, 0x01])));
          } else if (req.method === "status") {
            sock.write(
              encodeFrame(
                KIND_EVT_JSON,
                JSON.stringify({ type: "response", id: req.id, ok: true, result: { ok: true } }),
              ),
            );
          }
        }
      });
    });

    await new Promise<void>(resolve => server.listen(paths.socketPath, resolve));
    const binaryChunks: number[][] = [];
    try {
      const client = await BotdClient.connect({
        stateDir: tmpDir,
        client: "binary-test",
        onData: payload => binaryChunks.push([...payload]),
      });
      const res = await client.call<{ ok: boolean }>("status");
      expect(res.ok).toBe(true);
      expect(binaryChunks).toEqual([[0xff, 0x00, 0xfe, 0x01]]);
      await client.close();
    } finally {
      for (const sock of serverSockets) sock.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("worker-bridge handles /jeo status, model, reset, SUB_COMMAND_GROUP, and resolvedAttachments", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const mockClient = {
      connected: true,
      onEvent: () => () => {},
      call: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params });
        return { ok: true };
      },
    } as unknown as BotdClient;

    let currentModel = "claude-sonnet-4-5";
    let resetCount = 0;
    const seenSubcommands: string[] = [];
    let seenAttachmentCount = 0;

    const bridge = createWorkerBridge({
      client: mockClient,
      getModel: () => currentModel,
      onStatusQuery: req => `status:${req.botId}:${currentModel}`,
      onModelSwitch: (_req, next) => {
        currentModel = next;
        return `model:${next}`;
      },
      onReset: () => {
        resetCount++;
        return `reset:${resetCount}`;
      },
      onPrompt: async req => {
        seenSubcommands.push(req.subcommand ?? "");
        seenAttachmentCount = req.attachments.length;
        return `prompt:${req.subcommand}:${req.text}`;
      },
    });

    await bridge.handleEvent({
      seq: 1,
      tsMs: Date.now(),
      event: "discord.interaction",
      priority: "normal",
      data: {
        botId: "b1",
        channelId: "c1",
        applicationId: "a1",
        token: "t1",
        commandName: "jeo",
        options: [{ type: 1, name: "status" }],
      },
    });
    expect(String(calls.at(-1)?.params?.content)).toBe("status:b1:claude-sonnet-4-5");

    await bridge.handleEvent({
      seq: 2,
      tsMs: Date.now(),
      event: "discord.interaction",
      priority: "normal",
      data: {
        botId: "b1",
        channelId: "c1",
        applicationId: "a1",
        token: "t2",
        commandName: "jeo",
        options: [{ type: 1, name: "model", options: [{ type: 3, name: "model", value: "agy/gemini-3-pro" }] }],
      },
    });
    expect(currentModel).toBe("agy/gemini-3-pro");
    expect(String(calls.at(-1)?.params?.content)).toBe("model:agy/gemini-3-pro");

    await bridge.handleEvent({
      seq: 3,
      tsMs: Date.now(),
      event: "discord.interaction",
      priority: "normal",
      data: {
        botId: "b1",
        channelId: "c1",
        applicationId: "a1",
        token: "t3",
        commandName: "jeo",
        options: [{ type: 1, name: "reset" }],
      },
    });
    expect(resetCount).toBe(1);
    expect(String(calls.at(-1)?.params?.content)).toBe("reset:1");

    // SUB_COMMAND_GROUP (type: 2) + resolvedAttachments on a non-agy model
    currentModel = "claude-sonnet-4-5";
    await bridge.handleEvent({
      seq: 4,
      tsMs: Date.now(),
      event: "discord.interaction",
      priority: "normal",
      data: {
        botId: "b1",
        channelId: "c1",
        applicationId: "a1",
        token: "t4",
        commandName: "jeo",
        resolvedAttachments: { "att-1": { filename: "pic.png", content_type: "image/png", size: 99 } },
        options: [
          {
            type: 2,
            name: "admin",
            options: [{ type: 1, name: "inspect", options: [{ type: 3, name: "prompt", value: "check it" }] }],
          },
        ],
      },
    });
    expect(seenSubcommands).toEqual(["admin inspect"]);
    expect(seenAttachmentCount).toBe(1);
    expect(String(calls.at(-1)?.params?.content)).toBe("prompt:admin inspect:check it");
  });

  test("worker-bridge handles controller.evicted by stopping and invoking onEvicted", async () => {
    const mockClient = {
      connected: true,
      onEvent: () => () => {},
      call: async () => ({ ok: true }),
    } as unknown as BotdClient;

    let evictedData: Record<string, unknown> | undefined;
    const bridge = createWorkerBridge({
      client: mockClient,
      onPrompt: async () => "ok",
      onEvicted: data => {
        evictedData = data;
      },
    });
    bridge.start();
    expect(bridge.active).toBe(true);
    await bridge.handleEvent({
      seq: 9,
      tsMs: Date.now(),
      event: "controller.evicted",
      priority: "control",
      data: { controllerGen: 1 },
    });
    expect(bridge.active).toBe(false);
    expect(evictedData).toEqual({ controllerGen: 1 });
  });

  test("worker-bridge serializes overlapping turns, cancels progress before send, skips progress on interactions, and sets allowedMentionsNone", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const mockClient = {
      connected: true,
      onEvent: () => () => {},
      call: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params });
        return { ok: true };
      },
    } as unknown as BotdClient;

    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const bridge = createWorkerBridge({
      client: mockClient,
      progressThrottleMs: 0,
      onPrompt: async (req, ctx) => {
        order.push(`start:${req.messageId ?? req.interactionId}`);
        ctx.progress(`working:${req.messageId ?? req.interactionId}`);
        if (req.messageId === "m1") await firstGate;
        order.push(`end:${req.messageId ?? req.interactionId}`);
        return `reply:${req.messageId ?? req.interactionId}`;
      },
    });

    const p1 = bridge.handleEvent({
      seq: 1,
      tsMs: Date.now(),
      event: "discord.message",
      priority: "normal",
      data: { botId: "b1", channelId: "c1", senderId: "u1", messageId: "m1", text: "first" },
    });
    const p2 = bridge.handleEvent({
      seq: 2,
      tsMs: Date.now(),
      event: "discord.message",
      priority: "normal",
      data: { botId: "b1", channelId: "c1", senderId: "u1", messageId: "m2", text: "second" },
    });

    await new Promise(resolve => setTimeout(resolve, 15));
    expect(order).toEqual(["start:m1"]);
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["start:m1", "end:m1", "start:m2", "end:m2"]);

    // Verify turn-scoped conversationKey, cancel: true before final send, and allowedMentionsNone: true.
    const m1Progress = calls.filter(c => c.method === "discord.progress" && String(c.params?.conversationKey) === "b1:c1:m1");
    expect(m1Progress).toHaveLength(2);
    expect(m1Progress[0]?.params?.cancel).toBeUndefined();
    expect(m1Progress[1]?.params?.cancel).toBe(true);
    expect(m1Progress[1]?.params?.final).toBe(true);

    const cancelIdx = calls.findIndex(c => c.method === "discord.progress" && c.params?.conversationKey === "b1:c1:m1" && c.params?.cancel === true);
    const sendIdx = calls.findIndex(c => c.method === "discord.send" && c.params?.replyTo === "m1");
    expect(cancelIdx).toBeGreaterThanOrEqual(0);
    expect(sendIdx).toBeGreaterThan(cancelIdx);
    expect(calls[sendIdx]?.params?.allowedMentionsNone).toBe(true);

    // Interactions must skip discord.progress completely.
    calls.length = 0;
    await bridge.handleEvent({
      seq: 3,
      tsMs: Date.now(),
      event: "discord.interaction",
      priority: "normal",
      data: {
        botId: "b1",
        channelId: "c1",
        applicationId: "a1",
        token: "ix-tok",
        id: "ix-1",
        commandName: "jeo",
        options: [{ type: 1, name: "run", options: [{ type: 3, name: "prompt", value: "hi" }] }],
      },
    });
    expect(calls.some(c => c.method === "discord.progress")).toBe(false);
    expect(calls[0]?.method).toBe("discord.interaction_reply");
  });

  test("tightened isUnsupportedAgyImageError and getModel dynamic updates work properly", async () => {
    expect(isUnsupportedAgyImageError(new Error("Docker image pull failed"), "agy/gemini-3-pro", [])).toBe(false);
    expect(
      isUnsupportedAgyImageError(
        new Error("image failed"),
        "agy/gemini-3-pro",
        [{ filename: "shot.png", contentType: "image/png" }],
      ),
    ).toBe(true);
    expect(isUnsupportedAgyImageError(new Error("model does not support image input"), "agy/gemini-3-pro", [])).toBe(true);

    let model = "claude-sonnet-4-5";
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const mockClient = {
      connected: true,
      onEvent: () => () => {},
      call: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params });
        return { ok: true };
      },
    } as unknown as BotdClient;

    const bridge = createWorkerBridge({
      client: mockClient,
      getModel: () => model,
      onPrompt: async () => {
        throw new Error("Docker image pull failed");
      },
    });

    model = "agy/gemini-3-pro";
    await bridge.handleEvent({
      seq: 1,
      tsMs: Date.now(),
      event: "discord.message",
      priority: "normal",
      data: { botId: "b1", channelId: "c1", messageId: "m1", text: "build docker", attachments: [] },
    });
    expect(String(calls[0]?.params?.content)).toContain("Docker image pull failed");
    expect(String(calls[0]?.params?.content)).not.toMatch(/Image attachments are not supported/i);
  });

  test("long interaction replies chunk cleanly without splitting UTF-16 surrogate pairs", async () => {
    const prefix = "a".repeat(1949);
    const emoji = "🚀"; // 2 UTF-16 code units
    const longText = `${prefix}${emoji}${"b".repeat(100)}`;
    const chunks = splitReplyChunks(longText, 1950);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join("")).toBe(longText);
    const lastCode = chunks[0]!.charCodeAt(chunks[0]!.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);

    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const mockClient = {
      connected: true,
      onEvent: () => () => {},
      call: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params });
        return { ok: true };
      },
    } as unknown as BotdClient;

    const bridge = createWorkerBridge({
      client: mockClient,
      onPrompt: async () => longText,
    });
    await bridge.handleEvent({
      seq: 1,
      tsMs: Date.now(),
      event: "discord.interaction",
      priority: "normal",
      data: {
        botId: "b1",
        channelId: "c1",
        applicationId: "a1",
        token: "tok",
        commandName: "jeo",
        options: [{ type: 1, name: "run", options: [{ type: 3, name: "prompt", value: "long" }] }],
      },
    });
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[0]?.method).toBe("discord.interaction_reply");
    expect(calls[1]?.method).toBe("discord.send");
    expect(calls[1]?.params?.allowedMentionsNone).toBe(true);
    expect(calls.map(c => String(c.params?.content)).join("")).toBe(longText);
  });

  test("ensureFleetSeeded, merge update on jeo bot add, jeo bot attach CLI message, --state-dir validation, and bounded log tail", async () => {
    // ensureFleetSeeded skips creating fleet.json when no profiles exist
    const emptySeed = await ensureFleetSeeded(tmpDir, {}, { discordDir: path.join(tmpDir, "missing-discord") });
    expect(emptySeed.seeded).toBe(false);

    // ensureFleetSeeded seeds fleet.json from discovered Discord config without raw secrets
    const fakeDiscordDir = path.join(tmpDir, "seed-discord");
    await fs.mkdir(fakeDiscordDir, { recursive: true });
    await fs.writeFile(path.join(fakeDiscordDir, "discord-token"), "tok-never-saved", { mode: 0o600 });
    await fs.writeFile(
      path.join(fakeDiscordDir, "messenger.json"),
      JSON.stringify({
        platforms: { discord: { tokenEnv: "JEO_DISCORD_BOT_TOKEN", allowedUserIds: ["42"], allowedChannelIds: ["99"] } },
      }),
    );
    const seeded = await ensureFleetSeeded(tmpDir, {}, { discordDir: fakeDiscordDir });
    expect(seeded.seeded).toBe(true);
    expect(seeded.count).toBe(1);
    const seededFleet = await loadFleetConfig(tmpDir);
    expect(seededFleet.bots[0]?.id).toBe("discord-default");
    expect(JSON.stringify(seededFleet)).not.toContain("tok-never-saved");

    // jeo bot add creates then merges updates without wiping omitted fields
    await executeBotAction(
      ["add", "ops-bot", "--token-env", "OPS_DISCORD_TOKEN", "--user", "111", "--channel", "222", "--allow-dm", "--model", "claude-sonnet-4-5"],
      { stateDir: tmpDir, env: {} },
    );
    await executeBotAction(["add", "ops-bot", "--model", "agy/gemini-3-pro"], { stateDir: tmpDir, env: {} });
    const fleet = await loadFleetConfig(tmpDir);
    expect(fleet.bots.find(b => b.id === "ops-bot")).toMatchObject({
      id: "ops-bot",
      tokenEnv: "OPS_DISCORD_TOKEN",
      allowedUserIds: ["111"],
      allowedChannelIds: ["222"],
      allowDm: true,
      mentionOnly: true,
      model: "agy/gemini-3-pro",
    });

    // jeo bot attach CLI directs user to /bot attach in interactive TUI
    const attachRes = await executeBotAction(["attach"], { stateDir: tmpDir, env: {} });
    expect(attachRes.exitCode).toBe(1);
    expect(attachRes.lines.join("\n")).toContain("/bot attach");

    // --state-dir missing-value validation emits structured JSON when --json is active
    const logs: string[] = [];
    const origLog = console.log;
    const origExit = process.exitCode;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      process.exitCode = 0;
      await runBotCommand(["status", "--json", "--state-dir"]);
      expect(process.exitCode).toBe(1);
      const parsed = JSON.parse(logs.join("\n")) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain("--state-dir");
    } finally {
      console.log = origLog;
      process.exitCode = origExit ?? 0;
    }

    // readBotdLogs only reads the tail window cleanly (>64 KiB file)
    const paths = resolveBotPaths(tmpDir);
    const bigLines = Array.from({ length: 2000 }, (_, i) => `line-${i}-${"x".repeat(50)}`);
    await fs.writeFile(paths.logFile, `${bigLines.join("\n")}\n`, "utf8");
    const tail = await readBotdLogs(5, tmpDir);
    expect(tail).toEqual(bigLines.slice(-5));
  });
});
