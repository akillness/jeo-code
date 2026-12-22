import { describe, expect, test } from "bun:test";
import {
  BOTD_EVENTS,
  BOTD_METHODS,
  BotdMetricsSchema,
  BotdStatusSchema,
  BotSummarySchema,
  encodeFrame,
  encodeJsonCommand,
  EventEnvelopeSchema,
  FrameDecoder,
  HelloParamsSchema,
  HelloResultSchema,
  KIND_CMD_JSON,
  KIND_EVT_DATA,
  KIND_EVT_JSON,
  MAX_FRAME_BYTES,
  parseEventEnvelope,
  parseRpcResponse,
  PROTOCOL_VERSION,
  RpcRequestSchema,
  RpcResponseSchema,
} from "../src/bot/protocol";
import { DEFAULT_DISCORD_BOT_COMMANDS } from "../src/bot/discord-bridge";
import { computeDiscordReconnectDelay, DiscordRateLimiter } from "../src/messenger/discord";

describe("jeo-botd-v1 wire protocol", () => {
  test("roundtrips binary frames for command and event kinds", () => {
    const decoder = new FrameDecoder();
    const cmdPayload = JSON.stringify({ id: "r1", method: "status" });
    const evtPayload = JSON.stringify({
      seq: 1,
      tsMs: 1_700_000_000_000,
      event: "discord.message",
      priority: "normal",
      data: { botId: "b1", channelId: "c1", text: "hello" },
    });

    const f1 = encodeFrame(KIND_CMD_JSON, cmdPayload);
    const f2 = encodeFrame(KIND_EVT_JSON, evtPayload);
    const f3 = encodeFrame(KIND_EVT_DATA, new Uint8Array([1, 2, 3, 4]));

    expect(f1.readUInt32BE(0)).toBe(Buffer.byteLength(cmdPayload, "utf8") + 1);
    expect(f1.readUInt8(4)).toBe(KIND_CMD_JSON);

    const decoded = decoder.push(Buffer.concat([f1, f2, f3]));
    expect(decoded).toHaveLength(3);
    expect(decoded[0]!.kind).toBe(KIND_CMD_JSON);
    expect(decoded[0]!.payload.toString("utf8")).toBe(cmdPayload);
    expect(decoded[1]!.kind).toBe(KIND_EVT_JSON);
    expect(parseEventEnvelope(decoded[1]!.payload).event).toBe("discord.message");
    expect(decoded[2]!.kind).toBe(KIND_EVT_DATA);
    expect([...decoded[2]!.payload]).toEqual([1, 2, 3, 4]);
    expect(decoder.pendingBytes).toBe(0);
  });

  test("handles fragmented partial chunks cleanly", () => {
    const decoder = new FrameDecoder();
    const frame = encodeJsonCommand({ id: "frag-1", method: "bots.list", params: { detailed: true } });

    const out = [];
    for (let i = 0; i < frame.byteLength; i += 2) {
      out.push(...decoder.push(frame.subarray(i, Math.min(i + 2, frame.byteLength))));
    }
    expect(out).toHaveLength(1);
    expect(out[0]!.kind).toBe(KIND_CMD_JSON);
    expect(RpcRequestSchema.parse(JSON.parse(out[0]!.payload.toString("utf8")))).toEqual({
      id: "frag-1",
      method: "bots.list",
      params: { detailed: true },
    });
    expect(decoder.pendingBytes).toBe(0);
  });

  test("rejects zero-length and oversized frames exceeding MAX_FRAME_BYTES (16 MiB)", () => {
    expect(MAX_FRAME_BYTES).toBe(16 * 1024 * 1024);
    expect(() => encodeFrame(KIND_CMD_JSON, Buffer.alloc(MAX_FRAME_BYTES))).toThrow(/MAX_FRAME_BYTES/);

    const decoder = new FrameDecoder();
    const zero = Buffer.alloc(4);
    zero.writeUInt32BE(0, 0);
    expect(() => decoder.push(zero)).toThrow(/zero-length/);

    const header = Buffer.alloc(5);
    header.writeUInt32BE(MAX_FRAME_BYTES + 1, 0);
    header.writeUInt8(KIND_CMD_JSON, 4);
    expect(() => decoder.push(header)).toThrow(/MAX_FRAME_BYTES/);
    expect(decoder.pendingBytes).toBe(0);
  });

  test("validates RPC, handshake, event, status, metrics, and bot summary schemas", () => {
    expect(PROTOCOL_VERSION).toBe("jeo-botd-v1");
    expect(BOTD_METHODS).toContain("discord.interaction_reply");
    expect(BOTD_METHODS).toContain("handover.prepare");
    expect(BOTD_EVENTS).toContain("queue.overflow");
    expect(BOTD_EVENTS).toContain("health.canary");
    expect(BOTD_EVENTS).toContain("discord.progress");
    expect(BOTD_EVENTS).toContain("controller.evicted");

    expect(
      HelloParamsSchema.parse({
        protocol: PROTOCOL_VERSION,
        token: "secret-token",
        client: "test",
        claimController: true,
        subscribe: true,
        resumeSeq: 0,
      }).protocol,
    ).toBe("jeo-botd-v1");

    expect(() => HelloParamsSchema.parse({ protocol: "wrong-v0", token: "t", client: "c" })).toThrow();

    expect(
      HelloResultSchema.parse({
        protocol: "jeo-botd-v1",
        version: "0.1.0",
        pid: 1234,
        startIdentity: "abc",
        controllerEpoch: 2,
        replayed: 0,
        seq: 10,
        uptimeMs: 500,
      }).pid,
    ).toBe(1234);

    expect(parseRpcResponse(JSON.stringify({ id: "r1", ok: true, result: { ok: true } }))).toEqual({
      id: "r1",
      ok: true,
      result: { ok: true },
    });
    expect(RpcResponseSchema.parse({ id: "r2", ok: false, error: "boom" }).ok).toBe(false);
    expect(RpcResponseSchema.parse({ type: "response", id: "r3", ok: false, error: { code: "unauthorized", message: "bad token" } }).ok).toBe(false);
    expect(
      EventEnvelopeSchema.parse({
        seq: 3,
        tsMs: 1234,
        event: "bot.state",
        priority: "high",
        data: { botId: "discord-default", state: "connected" },
      }).seq,
    ).toBe(3);

    expect(BotSummarySchema.parse({ id: "discord-default", platform: "discord", connected: true }).id).toBe(
      "discord-default",
    );
    expect(
      BotSummarySchema.parse({
        id: "discord-nulls",
        platform: "discord",
        accountId: null,
        username: null,
        lastError: null,
        startedAtMs: null,
        apiBaseUrl: null,
        gatewayUrl: null,
        model: null,
        cwd: null,
      }).id,
    ).toBe("discord-nulls");
    expect(BotdStatusSchema.parse({ pid: 42, uptimeMs: 1000, rssBytes: 1024 }).pid).toBe(42);
    expect(BotdMetricsSchema.parse({ wsHeartbeatsSent: 5, rest429s: 1, eventsDroppedAllowlist: 2 }).wsHeartbeatsSent).toBe(5);
  });

  test("DEFAULT_DISCORD_BOT_COMMANDS defines /jeo with status, run, stop, model, reset", () => {
    expect(DEFAULT_DISCORD_BOT_COMMANDS).toHaveLength(1);
    const root = DEFAULT_DISCORD_BOT_COMMANDS[0]!;
    expect(root.name).toBe("jeo");
    const subNames = root.options.map(o => o.name);
    expect(subNames).toEqual(["status", "run", "stop", "model", "reset"]);
    for (const opt of root.options) {
      expect(opt.type).toBe(1);
    }
    const runOpt = root.options.find(o => o.name === "run")!;
    expect(runOpt.options?.[0]).toMatchObject({ type: 3, name: "prompt", required: true });
    const modelOpt = root.options.find(o => o.name === "model")!;
    expect(modelOpt.options?.[0]).toMatchObject({ type: 3, name: "model", required: true });
  });

  test("computeDiscordReconnectDelay jitters ±20% and honors retryAfterMs floor", () => {
    expect(computeDiscordReconnectDelay(5_000, undefined, 0)).toBe(4_000);
    expect(computeDiscordReconnectDelay(5_000, undefined, 0.5)).toBe(5_000);
    expect(computeDiscordReconnectDelay(5_000, undefined, 1)).toBe(6_000);
    expect(computeDiscordReconnectDelay(5_000, 12_000, 0)).toBe(12_000);
    expect(computeDiscordReconnectDelay(5_000, undefined, undefined)).toBe(5_000);
  });

  test("DiscordRateLimiter tracks per-bucket remaining=0, method/channel isolation, and global 429 cooldowns", () => {
    const limiter = new DiscordRateLimiter();
    const postChA = DiscordRateLimiter.routeKey("https://discord.com/api/v10/channels/123456/messages", "POST");
    const getChA = DiscordRateLimiter.routeKey("https://discord.com/api/v10/channels/123456/messages", "GET");
    const postChB = DiscordRateLimiter.routeKey("https://discord.com/api/v10/channels/789012/messages", "POST");
    const patchMsg1 = DiscordRateLimiter.routeKey("https://discord.com/api/v10/channels/123456/messages/111", "PATCH");
    const patchMsg2 = DiscordRateLimiter.routeKey("https://discord.com/api/v10/channels/123456/messages/222", "PATCH");

    expect(postChA).toBe("POST /api/v10/channels/123456/messages");
    expect(getChA).toBe("GET /api/v10/channels/123456/messages");
    expect(postChB).toBe("POST /api/v10/channels/789012/messages");
    expect(patchMsg1).toBe("PATCH /api/v10/channels/123456/messages/:id");
    expect(patchMsg2).toBe(patchMsg1);
    expect(DiscordRateLimiter.routeKey("https://discord.com/api/v10/interactions/999/secret-tok/callback", "POST")).toBe(
      "POST /api/v10/interactions/:id/:token/callback",
    );
    expect(DiscordRateLimiter.routeKey("https://discord.com/api/v10/webhooks/999/secret-tok/messages/@original", "PATCH")).toBe(
      "PATCH /api/v10/webhooks/999/:token/messages/@original",
    );

    const now = 10_000;
    limiter.record(
      postChA,
      new Headers({
        "X-RateLimit-Bucket": "bucket-ch-a-post",
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset-After": "1.5",
      }),
      200,
      now,
    );
    expect(limiter.waitMs(postChA, now)).toBe(1_500);
    // Cooldown on Channel A POST must NOT throttle Channel B POST or Channel A GET.
    expect(limiter.waitMs(postChB, now)).toBe(0);
    expect(limiter.waitMs(getChA, now)).toBe(0);
    expect(limiter.waitMs(postChA, now + 2_000)).toBe(0);

    limiter.record(
      postChA,
      new Headers({
        "X-RateLimit-Global": "true",
        "Retry-After": "2.5",
      }),
      429,
      now,
    );
    expect(limiter.waitMs(DiscordRateLimiter.routeKey("https://discord.com/api/v10/users/@me", "GET"), now)).toBe(2_500);
  });
});
