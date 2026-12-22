/**
 * Binary wire protocol (`jeo-botd-v1`) shared with `native/jeo-botd/src/wire.rs`.
 *
 * Frame layout: `[u32 BE len][u8 kind][payload]`
 * where `len` is the byte length of `[kind][payload]` (so `1 <= len <= MAX_FRAME_BYTES = 16 MiB`).
 */

import { z } from "zod";

export const PROTOCOL_VERSION = "jeo-botd-v1" as const;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const FRAME_LENGTH_BYTES = 4;
export const FRAME_HEADER_BYTES = 5;

export const KIND_CMD_JSON = 0x01 as const;
export const KIND_EVT_JSON = 0x81 as const;
export const KIND_EVT_DATA = 0x82 as const;

export const BOTD_METHODS = [
  "status",
  "metrics",
  "bots.list",
  "bots.add",
  "bots.remove",
  "bots.start",
  "bots.stop",
  "bots.restart",
  "discord.send",
  "discord.edit",
  "discord.progress",
  "discord.interaction_reply",
  "discord.register_commands",
  "discord.test",
  "worker.spawn",
  "worker.stop",
  "worker.list",
  "events.replay",
  "handover.prepare",
  "shutdown",
] as const;

export type BotdMethod = (typeof BOTD_METHODS)[number];

export const BOTD_EVENTS = [
  "bot.state",
  "discord.message",
  "discord.interaction",
  "discord.dropped",
  "discord.progress",
  "worker.exit",
  "health.canary",
  "queue.overflow",
  "controller.evicted",
] as const;

export type BotdEventName = (typeof BOTD_EVENTS)[number];

export interface DecodedFrame {
  kind: number;
  payload: Buffer;
}

/** Encode a single `[u32 BE len][u8 kind][payload]` binary frame (`len = 1 + payload.length`). */
export function encodeFrame(kind: number, payload: Uint8Array | string): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
  const bodyLen = body.byteLength + 1;
  if (bodyLen > MAX_FRAME_BYTES) {
    throw new Error(`jeo-botd frame length exceeds MAX_FRAME_BYTES (${bodyLen} > ${MAX_FRAME_BYTES})`);
  }
  const frame = Buffer.allocUnsafe(FRAME_LENGTH_BYTES + bodyLen);
  frame.writeUInt32BE(bodyLen, 0);
  frame.writeUInt8(kind & 0xff, FRAME_LENGTH_BYTES);
  body.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

/** Encode a JSON command/RPC envelope as a `KIND_CMD_JSON` frame. */
export function encodeJsonCommand(message: RpcRequest): Buffer {
  return encodeFrame(KIND_CMD_JSON, JSON.stringify(message));
}

/**
 * Stateful streaming decoder for `[u32 BE len][u8 kind][payload]` frames.
 * Safely handles fragmented chunks, coalesced multi-frame chunks, and oversized frames.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  get pendingBytes(): number {
    return this.buffer.byteLength;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk: Uint8Array): DecodedFrame[] {
    if (chunk.byteLength > 0) {
      this.buffer =
        this.buffer.byteLength === 0
          ? Buffer.from(chunk)
          : Buffer.concat([this.buffer, Buffer.from(chunk)]);
    }

    const frames: DecodedFrame[] = [];
    let offset = 0;

    while (this.buffer.byteLength - offset >= FRAME_LENGTH_BYTES) {
      const bodyLen = this.buffer.readUInt32BE(offset);
      if (bodyLen === 0) {
        this.reset();
        throw new Error("jeo-botd invalid zero-length frame");
      }
      if (bodyLen > MAX_FRAME_BYTES) {
        this.reset();
        throw new Error(`jeo-botd frame exceeds MAX_FRAME_BYTES (${bodyLen} > ${MAX_FRAME_BYTES})`);
      }
      const total = FRAME_LENGTH_BYTES + bodyLen;
      if (this.buffer.byteLength - offset < total) break;
      const kind = this.buffer.readUInt8(offset + FRAME_LENGTH_BYTES);
      const payload = Buffer.from(this.buffer.subarray(offset + FRAME_HEADER_BYTES, offset + total));
      frames.push({ kind, payload });
      offset += total;
    }

    if (offset > 0) {
      this.buffer =
        offset === this.buffer.byteLength
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(offset));
    }

    return frames;
  }
}

export const RpcRequestSchema = z.object({
  id: z.string().min(1),
  method: z.string().min(1),
  params: z.record(z.unknown()).optional(),
});

export type RpcRequest = z.infer<typeof RpcRequestSchema>;

export const RpcResponseSchema = z.object({
  type: z.string().optional(),
  id: z.union([z.string(), z.number()]).transform(String),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z
    .union([
      z.string(),
      z.object({ code: z.string().optional(), message: z.string() }),
    ])
    .optional(),
});

export type RpcResponse = z.infer<typeof RpcResponseSchema>;

export function formatRpcError(error: RpcResponse["error"]): string {
  if (!error) return "jeo-botd RPC failed";
  if (typeof error === "string") return error;
  return error.code ? `${error.code}: ${error.message}` : error.message;
}

export const EventEnvelopeSchema = z.object({
  type: z.string().optional(),
  seq: z.number().int().nonnegative(),
  tsMs: z.number().nonnegative(),
  event: z.string().min(1),
  priority: z.string().min(1),
  data: z.record(z.unknown()),
});

export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

export const HelloParamsSchema = z.object({
  protocol: z.literal(PROTOCOL_VERSION),
  token: z.string().min(1),
  client: z.string().min(1),
  claimController: z.boolean().optional(),
  handoverId: z.string().optional(),
  subscribe: z.boolean().optional(),
  resumeSeq: z.number().int().nonnegative().optional(),
});

export type HelloParams = z.infer<typeof HelloParamsSchema>;

export const HelloResultSchema = z
  .object({
    protocol: z.string(),
    version: z.string(),
    pid: z.number().int().positive(),
    controller: z.boolean().optional(),
    controllerGen: z.number().int().nonnegative().optional(),
    latestSeq: z.number().int().nonnegative().optional(),
    replayedCount: z.number().int().nonnegative().optional(),
    startIdentity: z.string().optional(),
    controllerEpoch: z.number().int().nonnegative().optional(),
    replayed: z.number().int().nonnegative().optional(),
    seq: z.number().int().nonnegative().optional(),
    uptimeMs: z.number().nonnegative().optional(),
  })
  .passthrough();

export type HelloResult = z.infer<typeof HelloResultSchema>;

export const BotSummarySchema = z
  .object({
    id: z.string(),
    platform: z.string(),
    enabled: z.boolean().optional(),
    state: z.string().optional(),
    accountId: z.string().nullish(),
    username: z.string().nullish(),
    connected: z.boolean().optional(),
    lastError: z.string().nullish(),
    startedAtMs: z.number().nullish(),
    lastHeartbeatMs: z.number().nullish(),
    apiBaseUrl: z.string().nullish(),
    gatewayUrl: z.string().nullish(),
    model: z.string().nullish(),
    cwd: z.string().nullish(),
    reconnects: z.number().optional(),
    heartbeats: z.number().optional(),
    droppedAllowlist: z.number().optional(),
    droppedQueue: z.number().optional(),
    rateLimits429: z.number().optional(),
    activeWorkers: z.number().optional(),
  })
  .passthrough();

export type BotSummary = z.infer<typeof BotSummarySchema>;

export const BotdStatusSchema = z
  .object({
    protocol: z.string().optional(),
    version: z.string().optional(),
    pid: z.number().optional(),
    startIdentity: z.string().optional(),
    uptimeMs: z.number().optional(),
    rssBytes: z.number().optional(),
    controllerEpoch: z.number().optional(),
    controllerGen: z.number().optional(),
    controllerAttached: z.boolean().optional(),
    latestSeq: z.number().optional(),
    seq: z.number().optional(),
    botsRunning: z.number().optional(),
    botsTotal: z.number().optional(),
    workersActive: z.number().optional(),
    handoverState: z.string().optional(),
    heartbeats: z.number().optional(),
    rateLimits429: z.number().optional(),
    droppedAllowlist: z.number().optional(),
    droppedQueue: z.number().optional(),
    reconnects: z.number().optional(),
    canaryOk: z.boolean().optional(),
    lastCanaryMs: z.number().optional(),
    canaryLastMs: z.number().optional(),
    bots: z.array(BotSummarySchema).optional(),
    workers: z.array(z.record(z.unknown())).optional(),
  })
  .passthrough();

export type BotdStatus = z.infer<typeof BotdStatusSchema>;

export const BotdMetricsSchema = z
  .object({
    eventsIn: z.number().optional(),
    eventsDroppedAllowlist: z.number().optional(),
    eventsForwarded: z.number().optional(),
    restRequests: z.number().optional(),
    rest429s: z.number().optional(),
    restCooldownMs: z.number().optional(),
    wsReconnects: z.number().optional(),
    wsHeartbeatsSent: z.number().optional(),
    wsHeartbeatAcks: z.number().optional(),
    lastPingMs: z.number().optional(),
    activeWorkers: z.number().optional(),
    workerStarts: z.number().optional(),
    workerStops: z.number().optional(),
    workerRestarts: z.number().optional(),
    workerCrashLoops: z.number().optional(),
    queueDropsProgress: z.number().optional(),
    queueDropsEvents: z.number().optional(),
    startedAtMs: z.number().optional(),
    uptimeMs: z.number().optional(),
    rssBytes: z.number().optional(),
    canaryOk: z.boolean().optional(),
    canaryLastMs: z.number().optional(),
    seq: z.number().optional(),
    activeBots: z.number().optional(),
  })
  .passthrough();

export type BotdMetrics = z.infer<typeof BotdMetricsSchema>;

/** Parse a `KIND_CMD_JSON` payload as an RPC response. */
export function parseRpcResponse(payload: Uint8Array | string): RpcResponse {
  const raw = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  const json: unknown = JSON.parse(raw);
  return RpcResponseSchema.parse(json);
}

/** Parse a `KIND_EVT_JSON` / `KIND_EVT_DATA` payload as an event envelope. */
export function parseEventEnvelope(payload: Uint8Array | string): EventEnvelope {
  const raw = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  const json: unknown = JSON.parse(raw);
  return EventEnvelopeSchema.parse(json);
}
