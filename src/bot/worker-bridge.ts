/**
 * Reusable bridge connecting a `jeo-botd` event stream (`discord.message`,
 * `discord.interaction`) to an attached agent handler (used by both live TUI
 * `/bot attach --allow-full-control` and headless `jeo bot serve`).
 */

import { isRecord } from "../messenger/types";
import type { BotdClient } from "./daemon-client";
import type { EventEnvelope } from "./protocol";

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i;

export interface WorkerAttachment {
  url?: string;
  filename?: string;
  contentType?: string;
  size?: number;
}

export interface WorkerPromptRequest {
  kind: "message" | "interaction";
  botId: string;
  channelId: string;
  senderId: string;
  messageId?: string;
  interactionId?: string;
  applicationId?: string;
  interactionToken?: string;
  commandName?: string;
  subcommand?: string;
  text: string;
  attachments: WorkerAttachment[];
}

export interface WorkerPromptContext {
  signal: AbortSignal;
  progress: (text: string) => void;
}

export interface WorkerBridgeOptions {
  client: BotdClient;
  botId?: string;
  model?: string;
  getModel?: (channelKey?: string) => string | undefined;
  progressThrottleMs?: number;
  onPrompt: (req: WorkerPromptRequest, ctx: WorkerPromptContext) => Promise<string>;
  onStopRequested?: (botId: string, channelId: string) => Promise<void> | void;
  onStatusQuery?: (req: WorkerPromptRequest) => Promise<string> | string;
  onModelSwitch?: (req: WorkerPromptRequest, model: string) => Promise<string> | string;
  onReset?: (req: WorkerPromptRequest) => Promise<string> | string;
  onEvicted?: (data: Record<string, unknown>) => void;
  onStatus?: (message: string) => void;
  onError?: (message: string) => void;
}

export interface WorkerBridge {
  readonly active: boolean;
  start(): void;
  stop(): Promise<void>;
  /** Exposed for focused unit tests of event handling without a live UDS socket. */
  handleEvent(evt: EventEnvelope): Promise<void>;
}

/** Surrogate-safe UTF-16 reply chunker for Discord message/interaction limits. */
export function splitReplyChunks(text: string, maxLen = 1950): string[] {
  const limit = Math.max(1, maxLen);
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end = Math.max(start + 1, end - 1);
      }
      // Prefer a natural newline/space boundary inside the second half of the chunk.
      const half = start + Math.floor((end - start) / 2);
      const nl = text.lastIndexOf("\n", end - 1);
      if (nl >= half) end = nl + 1;
      else {
        const sp = text.lastIndexOf(" ", end - 1);
        if (sp >= half) end = sp + 1;
      }
      const tailCode = text.charCodeAt(end - 1);
      if (end < text.length && tailCode >= 0xd800 && tailCode <= 0xdbff) {
        end = Math.max(start + 1, end - 1);
      }
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function formatUnsupportedAgyImageMessage(model?: string): string {
  const label = model ? `\`${model}\`` : "the active `agy/*` model";
  return (
    `Image attachments are not supported on ${label}. ` +
    `Please send a text description of the image, or switch to a multimodal model (e.g. \`/model\`) and resend.`
  );
}

export function hasImageAttachment(attachments: readonly WorkerAttachment[]): boolean {
  return attachments.some(att => {
    if (att.contentType && att.contentType.toLowerCase().startsWith("image/")) return true;
    if (att.filename && IMAGE_EXT_RE.test(att.filename)) return true;
    if (att.url) {
      const clean = att.url.split("?")[0] ?? "";
      if (IMAGE_EXT_RE.test(clean)) return true;
    }
    return false;
  });
}

export function isUnsupportedAgyImageError(
  error: unknown,
  model?: string,
  attachments: readonly WorkerAttachment[] = [],
): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const mentionsImage = /image|attachment|multimodal|vision|media/i.test(message);
  const mentionsUnsupported = /not supported|unsupported|does not support|cannot (?:process|read|accept)/i.test(
    message,
  );
  if (!mentionsImage) return false;
  if (mentionsUnsupported) return true;
  return Boolean(model?.startsWith("agy/")) && hasImageAttachment(attachments);
}

function parseAttachments(raw: unknown): WorkerAttachment[] {
  const items = Array.isArray(raw) ? raw : isRecord(raw) ? Object.values(raw) : [];
  const out: WorkerAttachment[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    out.push({
      ...(typeof item.url === "string" ? { url: item.url } : {}),
      ...(typeof item.filename === "string" ? { filename: item.filename } : {}),
      ...(typeof item.contentType === "string"
        ? { contentType: item.contentType }
        : typeof item.content_type === "string"
          ? { contentType: item.content_type }
          : {}),
      ...(typeof item.size === "number" ? { size: item.size } : {}),
    });
  }
  return out;
}

function parseInteractionOptions(raw: unknown): { subcommand?: string; values: Record<string, unknown> } {
  if (Array.isArray(raw)) {
    const first = raw[0];
    if (isRecord(first) && first.type === 2 && typeof first.name === "string") {
      const inner = parseInteractionOptions(first.options);
      return {
        subcommand: inner.subcommand ? `${first.name} ${inner.subcommand}` : first.name,
        values: inner.values,
      };
    }
    if (isRecord(first) && first.type === 1 && typeof first.name === "string") {
      const nested: Record<string, unknown> = {};
      if (Array.isArray(first.options)) {
        for (const item of first.options) {
          if (isRecord(item) && typeof item.name === "string" && "value" in item) {
            nested[item.name] = item.value;
          }
        }
      }
      return { subcommand: first.name, values: nested };
    }
    const flat: Record<string, unknown> = {};
    for (const item of raw) {
      if (isRecord(item) && typeof item.name === "string" && "value" in item) {
        flat[item.name] = item.value;
      }
    }
    return { values: flat };
  }
  return { values: isRecord(raw) ? raw : {} };
}

function parseEventToRequest(evt: EventEnvelope): WorkerPromptRequest | null {
  const d = evt.data;
  const botId = typeof d.botId === "string" ? d.botId : typeof d.bot_id === "string" ? d.bot_id : "";
  const channelId =
    typeof d.channelId === "string" ? d.channelId : typeof d.channel_id === "string" ? d.channel_id : "";
  const senderId =
    typeof d.authorId === "string"
      ? d.authorId
      : typeof d.senderId === "string"
        ? d.senderId
        : typeof d.userId === "string"
          ? d.userId
          : typeof d.user_id === "string"
            ? d.user_id
            : "";
  if (!botId || !channelId) return null;

  if (evt.event === "discord.message") {
    const text = typeof d.content === "string" ? d.content : typeof d.text === "string" ? d.text : "";
    const messageId =
      typeof d.id === "string"
        ? d.id
        : typeof d.messageId === "string"
          ? d.messageId
          : typeof d.message_id === "string"
            ? d.message_id
            : undefined;
    return {
      kind: "message",
      botId,
      channelId,
      senderId,
      messageId,
      text,
      attachments: parseAttachments(d.attachments),
    };
  }

  if (evt.event === "discord.interaction") {
    const interactionId =
      typeof d.interactionId === "string"
        ? d.interactionId
        : typeof d.id === "string"
          ? d.id
          : undefined;
    const applicationId =
      typeof d.applicationId === "string"
        ? d.applicationId
        : typeof d.application_id === "string"
          ? d.application_id
          : undefined;
    const interactionToken =
      typeof d.token === "string"
        ? d.token
        : typeof d.interactionToken === "string"
          ? d.interactionToken
          : undefined;
    const commandName =
      typeof d.commandName === "string"
        ? d.commandName
        : typeof d.command === "string"
          ? d.command
          : typeof d.name === "string"
            ? d.name
            : undefined;
    const parsedOpts = parseInteractionOptions(d.options);
    const subcommand = typeof d.subcommand === "string" ? d.subcommand : parsedOpts.subcommand;
    const promptOpt = typeof parsedOpts.values.prompt === "string" ? parsedOpts.values.prompt : undefined;
    const modelOpt = typeof parsedOpts.values.model === "string" ? parsedOpts.values.model : undefined;
    const text =
      typeof d.text === "string"
        ? d.text
        : promptOpt ?? (subcommand === "model" && modelOpt ? `/model ${modelOpt}` : subcommand ?? commandName ?? "");
    const resolvedAtts =
      d.resolvedAttachments !== undefined
        ? d.resolvedAttachments
        : isRecord(d.resolved)
          ? d.resolved.attachments
          : undefined;
    const attachments = [
      ...parseAttachments(d.attachments),
      ...parseAttachments(resolvedAtts),
    ];
    return {
      kind: "interaction",
      botId,
      channelId,
      senderId,
      interactionId,
      applicationId,
      interactionToken,
      commandName,
      subcommand,
      text,
      attachments,
    };
  }

  return null;
}

export function createWorkerBridge(opts: WorkerBridgeOptions): WorkerBridge {
  const throttleMs = opts.progressThrottleMs ?? 1_500;
  let active = false;
  let turnSeq = 0;
  let unsubscribe: (() => void) | null = null;
  const inflight = new Map<string, AbortController>();
  const channelQueues = new Map<string, Promise<void>>();
  const channelStopEpoch = new Map<string, number>();

  const activeModelFor = (channelKey: string): string | undefined =>
    opts.getModel?.(channelKey) ?? opts.model;

  const stop = async (): Promise<void> => {
    if (!active) return;
    active = false;
    unsubscribe?.();
    unsubscribe = null;
    for (const key of channelQueues.keys()) {
      channelStopEpoch.set(key, (channelStopEpoch.get(key) ?? 0) + 1);
    }
    for (const ctrl of inflight.values()) ctrl.abort();
    inflight.clear();
  };

  const reply = async (req: WorkerPromptRequest, content: string): Promise<void> => {
    const safe = content.trim() || "(empty response)";
    if (req.kind === "interaction" && req.interactionToken) {
      const chunks = splitReplyChunks(safe, 1950);
      await opts.client
        .call("discord.interaction_reply", {
          botId: req.botId,
          ...(req.applicationId ? { applicationId: req.applicationId } : {}),
          token: req.interactionToken,
          content: chunks[0]!,
        })
        .catch(err => opts.onError?.(`discord.interaction_reply failed: ${err instanceof Error ? err.message : String(err)}`));
      for (let i = 1; i < chunks.length; i++) {
        await opts.client
          .call("discord.send", {
            botId: req.botId,
            channelId: req.channelId,
            content: chunks[i]!,
            allowedMentionsNone: true,
          })
          .catch(err => opts.onError?.(`discord.send chunk failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      return;
    }
    await opts.client
      .call("discord.send", {
        botId: req.botId,
        channelId: req.channelId,
        ...(req.messageId ? { replyTo: req.messageId } : {}),
        content: safe,
        allowedMentionsNone: true,
      })
      .catch(err => opts.onError?.(`discord.send failed: ${err instanceof Error ? err.message : String(err)}`));
  };

  const makeProgressReporter = (req: WorkerPromptRequest) => {
    if (req.kind === "interaction") {
      return {
        report: (_text: string): void => {},
        cancel: async (): Promise<void> => {},
        dispose: (): void => {},
      };
    }

    const conversationKey = `${req.botId}:${req.channelId}:${req.messageId ?? ++turnSeq}`;
    let lastSentAt = 0;
    let pendingText: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sentAny = false;
    let cancelled = false;

    const flush = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (cancelled || pendingText === null) return;
      const text = pendingText;
      pendingText = null;
      lastSentAt = Date.now();
      sentAny = true;
      void opts.client
        .call("discord.progress", {
          botId: req.botId,
          channelId: req.channelId,
          conversationKey,
          ...(req.messageId ? { replyTo: req.messageId } : {}),
          content: text.slice(0, 1900),
          final: false,
        })
        .catch(() => undefined);
    };

    const report = (text: string): void => {
      if (cancelled) return;
      pendingText = text;
      const elapsed = Date.now() - lastSentAt;
      if (elapsed >= throttleMs) flush();
      else if (!timer) {
        timer = setTimeout(flush, throttleMs - elapsed);
        timer.unref?.();
      }
    };

    const cancel = async (): Promise<void> => {
      if (cancelled) return;
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pendingText = null;
      if (sentAny) {
        await opts.client
          .call("discord.progress", {
            botId: req.botId,
            channelId: req.channelId,
            conversationKey,
            content: "",
            final: true,
            cancel: true,
          })
          .catch(() => undefined);
      }
    };

    const dispose = (): void => {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pendingText = null;
    };

    return { report, cancel, dispose };
  };

  const handleEvent = async (evt: EventEnvelope): Promise<void> => {
    if (evt.event === "controller.evicted") {
      const msg = "Bot controller evicted by another client; stopping worker bridge.";
      opts.onStatus?.(msg);
      opts.onError?.(msg);
      await stop();
      opts.onEvicted?.(evt.data);
      return;
    }

    const req = parseEventToRequest(evt);
    if (!req) return;
    if (opts.botId && req.botId !== opts.botId) return;

    const key = `${req.botId}:${req.channelId}`;
    if (req.kind === "interaction") {
      if (req.subcommand === "stop") {
        channelStopEpoch.set(key, (channelStopEpoch.get(key) ?? 0) + 1);
        const running = inflight.get(key);
        running?.abort();
        await opts.onStopRequested?.(req.botId, req.channelId);
        await reply(req, running ? "Stopped the active run in this channel." : "No active run in this channel.");
        return;
      }
      if (req.subcommand === "status") {
        const msg = opts.onStatusQuery
          ? await opts.onStatusQuery(req)
          : `Bot ${req.botId} channel ${req.channelId}: ${inflight.has(key) ? "running" : "idle"} | model=${activeModelFor(key) ?? "(default)"}`;
        await reply(req, msg);
        return;
      }
      if (req.subcommand === "model") {
        const target = req.text.startsWith("/model ")
          ? req.text.slice("/model ".length).trim()
          : req.text !== "model" && req.text !== req.commandName
            ? req.text.trim()
            : "";
        if (!target) {
          await reply(req, "Usage: /jeo model <model-id>");
          return;
        }
        const msg = opts.onModelSwitch
          ? await opts.onModelSwitch(req, target)
          : "Model switching is not enabled in this worker.";
        await reply(req, msg);
        return;
      }
      if (req.subcommand === "reset") {
        const msg = opts.onReset
          ? await opts.onReset(req)
          : "Session reset is not enabled in this worker.";
        await reply(req, msg);
        return;
      }
    }

    const enqueuedEpoch = channelStopEpoch.get(key) ?? 0;
    const prev = channelQueues.get(key) ?? Promise.resolve();
    const current = prev
      .catch(() => undefined)
      .then(async () => {
        if ((channelStopEpoch.get(key) ?? 0) !== enqueuedEpoch) return;
        const model = activeModelFor(key);

        // Explicit pre-flight guard for unsupported image attachments on agy/* models.
        if (model?.startsWith("agy/") && hasImageAttachment(req.attachments)) {
          opts.onStatus?.(`Skipped image attachment on ${model} (${req.botId}/${req.channelId})`);
          await reply(req, formatUnsupportedAgyImageMessage(model));
          return;
        }

        const controller = new AbortController();
        inflight.set(key, controller);
        const progress = makeProgressReporter(req);
        try {
          const response = await opts.onPrompt(req, {
            signal: controller.signal,
            progress: progress.report,
          });
          if (!controller.signal.aborted) {
            await progress.cancel();
            if (response.trim() !== "NO_REPLY") {
              await reply(req, response);
            }
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          await progress.cancel();
          if (isUnsupportedAgyImageError(err, model, req.attachments)) {
            await reply(req, formatUnsupportedAgyImageMessage(model));
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          opts.onError?.(`Worker error (${key}): ${message}`);
          await reply(req, `Error handling request: ${message.slice(0, 500)}`);
        } finally {
          progress.dispose();
          if (inflight.get(key) === controller) inflight.delete(key);
        }
      });

    channelQueues.set(key, current);
    try {
      await current;
    } finally {
      if (channelQueues.get(key) === current) channelQueues.delete(key);
    }
  };

  return {
    get active() {
      return active;
    },
    start() {
      if (active) return;
      active = true;
      unsubscribe = opts.client.onEvent(evt => {
        void handleEvent(evt);
      });
    },
    stop,
    handleEvent,
  };
}
