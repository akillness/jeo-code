/**
 * OpenAI ChatGPT/Codex OAuth path — the Codex subscription backend.
 *
 * ChatGPT/Codex OAuth tokens are rejected by `api.openai.com/v1/chat/completions`
 * (that endpoint wants an `OPENAI_API_KEY`). The Codex CLI instead routes through
 * `https://chatgpt.com/backend-api/codex/responses` using the Responses API schema,
 * authenticated by the OAuth bearer + the `chatgpt-account-id` claimed in the JWT.
 * This module builds that request and parses its SSE so an OAuth-only ChatGPT/Codex
 * login can actually serve a turn (verified end-to-end against a live ChatGPT account).
 *
 * Note: this backend is undocumented and unstable; it can change without notice.
 */
import type { Credential } from "../../auth";
import type { CallOptions, Message } from "../types";
import { readSse } from "../sse";
import { providerHttpError, fetchWithArtifactFailSafe, ProviderStreamError } from "./errors";
import { serializeAccumulatedToolCalls } from "../../agent/tool-schemas";
import { sanitizeJsonStrings } from "../../util/sanitize-json";
import { clampThinkingLevel } from "../model-catalog";
import os from "node:os";
import pkg from "../../../package.json";

export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";

export const VALID_REASONING_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

const CODEX_ORIGINATOR = "codex_cli_rs";

/** Codex-CLI-shaped User-Agent (`originator/version (platform release; arch)`).
 *  Sent on BOTH the OAuth and api-key paths — without it Bun's default UA leaks to the backend. */
export function codexUserAgent(): string {
  return `${CODEX_ORIGINATOR}/${pkg.version} (${os.platform()} ${os.release()}; ${os.arch()})`;
}

/** Extract `chatgpt_account_id` from a ChatGPT/Codex OAuth access JWT. */
export function extractChatgptAccountId(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf-8")) as {
      ["https://api.openai.com/auth"]?: { chatgpt_account_id?: unknown };
    };
    const id = payload["https://api.openai.com/auth"]?.chatgpt_account_id;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}


type ResponsesInputItem = Record<string, unknown>;

/** True when an assistant turn can replay stateless reasoning: it has structured toolUse AND
 *  a same-model OpenAI reasoning item (id + encrypted_content) captured this session. */
export function responsesNativizable(m: Message, modelKey: string): boolean {
  return !!m.toolUse?.length
    && !!m.reasoningArtifacts?.some(a => a.provider === "openai" && a.model === modelKey && !!a.itemId && !!a.encrypted);
}

/** Build the Responses `input` array, reconstructing native reasoning + function_call +
 *  function_call_output items for same-model OpenAI turns (stateless reasoning replay).
 *  stripArtifacts (fail-safe) or a non-matching model ⇒ the plain output_text/input_text shape. */
export function buildResponsesInput(messages: Message[], modelKey: string, stripArtifacts = false): ResponsesInputItem[] {
  const nonSystem = messages.filter(m => m.role !== "system");
  const items: ResponsesInputItem[] = [];
  const plain = (m: Message): ResponsesInputItem => ({
    role: m.role,
    content: [
      { type: m.role === "assistant" ? "output_text" : "input_text", text: m.content },
      ...(m.role !== "assistant" && m.images?.length
        ? m.images.map(img => ({
            type: "input_image",
            image_url: `data:${img.mediaType};base64,${img.data}`,
            ...(img.detail ? { detail: img.detail } : {}),
          }))
        : []),
    ],
  });
  nonSystem.forEach((m, i) => {
    if (!stripArtifacts && m.role === "assistant" && responsesNativizable(m, modelKey)) {
      for (const a of m.reasoningArtifacts!) {
        if (a.provider === "openai" && a.model === modelKey && a.itemId && a.encrypted) {
          items.push({ type: "reasoning", id: a.itemId, encrypted_content: a.encrypted, summary: [] });
        }
      }
      for (const tu of m.toolUse!) {
        items.push({ type: "function_call", call_id: tu.id, name: tu.tool, arguments: JSON.stringify(tu.arguments) });
      }
      return;
    }
    if (!stripArtifacts && m.role === "user" && m.toolResults?.length && i > 0
        && nonSystem[i - 1].role === "assistant" && responsesNativizable(nonSystem[i - 1], modelKey)) {
      for (const tr of m.toolResults) items.push({ type: "function_call_output", call_id: tr.id, output: tr.output });
      if (m.toolResultExtra) items.push({ role: "user", content: [{ type: "input_text", text: m.toolResultExtra }] });
      if (m.images?.length) {
        items.push({
          role: "user",
          content: m.images.map(img => ({
            type: "input_image",
            image_url: `data:${img.mediaType};base64,${img.data}`,
            ...(img.detail ? { detail: img.detail } : {}),
          })),
        });
      }
      return;
    }
    items.push(plain(m));
  });
  return items;
}
/** Build the Codex Responses request (url + headers + body) for an OAuth credential. */
export function codexResponsesRequest(
  messages: Message[],
  options: CallOptions,
  credential: Credential,
  stripArtifacts = false,
): { url: string; headers: Record<string, string>; body: string } {
  const model = options.model.startsWith("openai/") ? options.model.slice(7) : options.model;
  const token = credential.kind === "none" ? "" : credential.token;
  const systemPrompt = options.systemPrompt ?? messages.find(m => m.role === "system")?.content;
  const input = buildResponsesInput(messages, options.model, stripArtifacts);
  const promptCacheKey = normalizePromptCacheKey(options.sessionKey);
  const payload: Record<string, unknown> = {
    model,
    instructions: systemPrompt ?? "You are a helpful coding assistant.",
    input,
    stream: true, // the Codex backend only streams
    store: false,
    // Provider-side prompt caching: key the cache on the stable session id
    // so an agent loop replaying the same history each step re-reads a cached prefix.
    ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
  };
  if (options.tools?.length) {
    // Responses API function tools (flat shape). tool_choice "auto" keeps prose + `done`.
    payload.tools = options.tools.map(t => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters, strict: false }));
    payload.tool_choice = "auto";
  }
  // Map thinkingLevel → reasoning effort for Codex/Responses reasoning models,
  // clamped per model (live Codex `/models` → models.dev → catalog → family) so
  // unsupported tiers (e.g. `max` on gpt-5.4 or `xhigh` on gpt-5.1) never 400.
  if (options.reasoningEffort && options.reasoningEffort !== "none" && VALID_REASONING_EFFORTS.has(options.reasoningEffort)) {
    const effort = clampThinkingLevel(model, options.reasoningEffort, ["low", "medium", "high"]);
    // `summary: "auto"` makes the backend stream reasoning-summary deltas so the live
    // frame can show the model's thinking instead of a frozen "calling model (Ns)…".
    payload.reasoning = { effort, summary: "auto" };
  }
  // Cap the response length on the PUBLIC Responses API only. The ChatGPT/Codex
  // OAuth backend 400s on this parameter ({"detail":"Unsupported parameter: max_output_tokens"}),
  // so the cap is applied inside the api_key branch below.
  // OAuth → the undocumented ChatGPT/Codex backend (codex headers + account-id).
  // API key → the public OpenAI Responses API (`/v1/responses`) with a plain Bearer.
  // Both speak the same Responses schema (the body above), so only url+headers differ.
  if (credential.kind === "api_key") {
    if (options.maxTokens) payload.max_output_tokens = options.maxTokens;
    const base = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    // Stateless reasoning replay (public Responses API): ask for encrypted reasoning content
    // so it can be captured and threaded back into a later `input` (store stays false).
    payload.include = ["reasoning.encrypted_content"];
    return {
      url: `${base}/responses`,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, accept: "text/event-stream", "user-agent": codexUserAgent() },
      body: JSON.stringify(sanitizeJsonStrings(payload)),
    };
  }
  const accountId = extractChatgptAccountId(token);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    "OpenAI-Beta": "responses=experimental",
    originator: CODEX_ORIGINATOR,
    "user-agent": codexUserAgent(),
    accept: "text/event-stream",
  };
  if (accountId) headers["chatgpt-account-id"] = accountId;
  // Correlation headers: the Codex backend keys its prompt cache on the
  // session/conversation pair; x-client-request-id aids server-side tracing.
  if (promptCacheKey) {
    headers.session_id = promptCacheKey;
    headers.conversation_id = promptCacheKey;
    headers["x-client-request-id"] = promptCacheKey;
  }
  return { url: CODEX_RESPONSES_URL, headers, body: JSON.stringify(sanitizeJsonStrings(payload)) };
}

/** Normalize the prompt-cache key: well-formed unicode, ≤64 chars
 *  verbatim, longer keys hashed to a stable compact form. */
export function normalizePromptCacheKey(sessionKey: string | undefined): string | undefined {
  if (!sessionKey || sessionKey.length === 0) return undefined;
  const wellFormed = sessionKey.toWellFormed();
  if (wellFormed.length <= 64) return wellFormed;
  return `pc_${Bun.hash(wellFormed).toString(36)}`;
}

export interface ResponsesEvent {
  delta?: string;
  /** Reasoning-summary text delta (`response.reasoning_summary_text.delta` and the
   *  Codex backend's `reasoning_text` variant) — streamed live as the model thinks. */
  reasoningDelta?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  error?: string;
  /** OpenAI's structured error `code` (e.g. `server_error`, `rate_limit_exceeded`) —
   *  carried separately from the human-readable message so callers can classify
   *  retryability without parsing prose (round: in-band SSE error retry fix). */
  errorCode?: string;
  /** `response.incomplete` cause (e.g. max_output_tokens). */
  incompleteReason?: string;
  completed?: boolean;
  /** NATIVE function_call output items (accumulated by the caller across SSE events). */
  toolCallName?: string;
  toolCallArgsDelta?: string;
  toolCallArgsDone?: string;
  toolCallIndex?: number;
  /** A completed reasoning item carrying its id + encrypted_content (stateless replay capture). */
  reasoningItem?: { id: string; encrypted: string };
}

export interface ResponsesUsageSnapshot {
  inputUncachedTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

/** Parse one Responses SSE `data:` payload plus optional granular usage snapshot. */
export function parseResponsesEventWithSnapshot(data: string): { event: ResponsesEvent; usageSnapshot?: ResponsesUsageSnapshot } {
  let o: {
    type?: string;
    delta?: unknown;
    arguments?: string;
    item?: { type?: string; name?: string; arguments?: string; id?: string; encrypted_content?: string };
    output_index?: number;
    response?: {
      usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens?: number; output_tokens_details?: { reasoning_tokens?: number } };
      error?: { message?: string; code?: string };
      incomplete_details?: { reason?: string };
    };
    error?: { message?: string; code?: string };
  };
  try {
    o = JSON.parse(data);
  } catch {
    return { event: {} };
  }
  if (o.type === "response.output_item.added" && o.item?.type === "function_call") {
    return {
      event: {
        toolCallName: o.item.name,
        ...(typeof o.item.arguments === "string" && o.item.arguments.length > 0 ? { toolCallArgsDone: o.item.arguments } : {}),
        toolCallIndex: o.output_index,
      },
    };
  }
  if (o.type === "response.function_call_arguments.done" && typeof o.arguments === "string") {
    return { event: { toolCallArgsDone: o.arguments, toolCallIndex: o.output_index } };
  }
  if (o.type === "response.output_item.done" && o.item?.type === "function_call") {
    return {
      event: {
        ...(o.item.name ? { toolCallName: o.item.name } : {}),
        ...(typeof o.item.arguments === "string" ? { toolCallArgsDone: o.item.arguments } : {}),
        toolCallIndex: o.output_index,
      },
    };
  }
  // A completed reasoning item carries the encrypted_content we replay later (needs the
  // request's `include: ["reasoning.encrypted_content"]`). Captured on output_item.done.
  if (o.type === "response.output_item.done" && o.item?.type === "reasoning" && o.item.id && o.item.encrypted_content) {
    return { event: { reasoningItem: { id: o.item.id, encrypted: o.item.encrypted_content } } };
  }
  if (o.type === "response.function_call_arguments.delta" && typeof o.delta === "string") {
    return { event: { toolCallArgsDelta: o.delta, toolCallIndex: o.output_index } };
  }
  if (o.type === "response.output_text.delta" && typeof o.delta === "string") return { event: { delta: o.delta } };
  // Reasoning-summary streaming: surface the model's thinking live. Accept the
  // documented `response.reasoning_summary_text.delta` and the Codex backend's
  // `response.reasoning_text.delta` (any reasoning*.delta variant) uniformly.
  if (typeof o.delta === "string" && /^response\.reasoning[a-z_]*\.delta$/.test(o.type ?? "")) {
    return { event: { reasoningDelta: o.delta } };
  }
  // `response.incomplete` (max_output_tokens / content filter) also carries usage — don't drop it.
  if (o.type === "response.completed" || o.type === "response.incomplete") {
    const raw = o.response?.usage;
    const cached = raw?.input_tokens_details?.cached_tokens;
    const inputUncachedTokens = raw?.input_tokens !== undefined ? Math.max(0, raw.input_tokens - (cached ?? 0)) : undefined;
    const reasoningTokens = raw?.output_tokens_details?.reasoning_tokens;
    return {
      event: {
        ...(raw ? { usage: { inputTokens: raw.input_tokens, outputTokens: raw.output_tokens } } : {}),
        ...(o.type === "response.completed" ? { completed: true } : {}),
        ...(o.type === "response.incomplete" ? { incompleteReason: o.response?.incomplete_details?.reason ?? "incomplete" } : {}),
      },
      ...(raw ? {
        usageSnapshot: {
          ...(inputUncachedTokens !== undefined ? { inputUncachedTokens } : {}),
          ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
          ...(raw.output_tokens !== undefined ? { outputTokens: raw.output_tokens } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        },
      } : {}),
    };
  }
  if (o.type === "response.failed" || o.type === "error") {
    const e = o.response?.error ?? o.error;
    return { event: { error: e?.message ?? "Codex response failed", errorCode: e?.code } };
  }
  return { event: {} };
}

/** Parse one Responses SSE `data:` payload into a delta / usage / error. */
export function parseResponsesEvent(data: string): ResponsesEvent {
  return parseResponsesEventWithSnapshot(data).event;
}

/** Extract granular usage snapshot (uncached input, cache read, reasoning) from a Responses SSE event. */
export function parseResponsesUsageSnapshot(data: string): ResponsesUsageSnapshot | undefined {
  return parseResponsesEventWithSnapshot(data).usageSnapshot;
}

/** Accumulate Responses function_call name + streamed argument fragments by output index. */
function accumulateResponsesToolCall(acc: Map<number, { name: string; args: string }>, ev: ResponsesEvent): void {
  if (ev.toolCallName !== undefined) {
    const i = ev.toolCallIndex ?? 0;
    const b = acc.get(i) ?? { name: "", args: "" };
    b.name = ev.toolCallName;
    acc.set(i, b);
  }
  if (ev.toolCallArgsDelta) {
    const i = ev.toolCallIndex ?? 0;
    const b = acc.get(i) ?? { name: "", args: "" };
    b.args += ev.toolCallArgsDelta;
    acc.set(i, b);
  }
  if (ev.toolCallArgsDone !== undefined && ev.toolCallArgsDone.length > 0) {
    const i = ev.toolCallIndex ?? 0;
    const b = acc.get(i) ?? { name: "", args: "" };
    if (!b.args.trim()) {
      b.args = ev.toolCallArgsDone;
    } else {
      let existingParses = false;
      try { JSON.parse(b.args); existingParses = true; } catch { /* fall through */ }
      if (!existingParses) {
        try { JSON.parse(ev.toolCallArgsDone); b.args = ev.toolCallArgsDone; } catch { /* keep existing */ }
      }
    }
    acc.set(i, b);
  }
}


/** Round-5 #1: no-text completions surface their cause instead of returning "". */
function emptyCompletionError(reason: string | undefined): Error {
  const hint = reason === "max_output_tokens"
    ? " — output budget exhausted before any text (often reasoning tokens); raise maxTokens or lower reasoning effort"
    : "";
  return new Error(`OpenAI Codex returned no content${reason ? ` (${reason})` : ""}${hint}.`);
}

/** Fetch the Responses endpoint with a reasoning-artifact fail-safe (see fetchWithArtifactFailSafe). */
function fetchResponses(messages: Message[], options: CallOptions, credential: Credential): Promise<Response> {
  return fetchWithArtifactFailSafe(
    strip => {
      const { url, headers, body } = codexResponsesRequest(messages, options, credential, strip);
      return fetch(url, { method: "POST", headers, body, signal: options.signal });
    },
    (status, body) => status === 400 && /reasoning|encrypted_content/i.test(body),
  );
}

export class ResponsesIncompleteError extends Error {
  constructor(reason: string) {
    const hint = reason === "max_output_tokens" ? " — output budget exhausted; raise maxTokens or lower reasoning effort" : "";
    super(`OpenAI Codex response incomplete (finish_reason=${reason})${hint}.`);
    this.name = "ResponsesIncompleteError";
  }
}

/** Non-streaming call over the Codex backend (collects the streamed output). */
export async function codexResponsesCall(messages: Message[], options: CallOptions, credential: Credential): Promise<string> {
  const response = await fetchResponses(messages, options, credential);
  if (!response.ok) throw await providerHttpError("OpenAI", response);
  if (!response.body) return "";
  let out = "";
  let incompleteReason: string | undefined;
  let completed = false;
  const toolAcc = new Map<number, { name: string; args: string }>();
  for await (const data of readSse(response.body)) {
    const { event: ev, usageSnapshot } = parseResponsesEventWithSnapshot(data);
    if (ev.delta) out += ev.delta;
    if (ev.reasoningDelta) options.onReasoning?.(ev.reasoningDelta);
    if (ev.reasoningItem) options.onReasoningArtifact?.({ provider: "openai", model: options.model, itemId: ev.reasoningItem.id, encrypted: ev.reasoningItem.encrypted });
    accumulateResponsesToolCall(toolAcc, ev);
    if (ev.usage) options.onUsage?.(ev.usage);
    if (usageSnapshot) options.onUsageSnapshot?.(usageSnapshot);
    if (ev.incompleteReason) incompleteReason = ev.incompleteReason;
    if (ev.completed) completed = true;
    if (ev.error) throw new ProviderStreamError("OpenAI Codex", ev.error, ev.errorCode);
  }
  if (incompleteReason) throw new ResponsesIncompleteError(incompleteReason);
  if (!completed && (out || toolAcc.size)) throw new ResponsesIncompleteError("missing_terminal_event");
  // Prefer a native tool call (re-serialized to canonical JSON) over any stray text.
  const envelope = serializeAccumulatedToolCalls(toolAcc, out);
  if (envelope) return envelope;
  if (!out) throw emptyCompletionError(incompleteReason);
  return out;
}

/** Streaming call over the Codex backend. */
export async function* codexResponsesStream(
  messages: Message[],
  options: CallOptions,
  credential: Credential,
): AsyncGenerator<string> {
  const response = await fetchResponses(messages, options, credential);
  if (!response.ok) throw await providerHttpError("OpenAI", response, "(stream)");
  if (!response.body) return;
  let yieldedAny = false;
  let streamedText = "";
  let incompleteReason: string | undefined;
  let completed = false;
  const toolAcc = new Map<number, { name: string; args: string }>();
  for await (const data of readSse(response.body, options.onStreamActivity)) {
    const { event: ev, usageSnapshot } = parseResponsesEventWithSnapshot(data);
    if (ev.reasoningDelta) options.onReasoning?.(ev.reasoningDelta);
    if (ev.reasoningItem) options.onReasoningArtifact?.({ provider: "openai", model: options.model, itemId: ev.reasoningItem.id, encrypted: ev.reasoningItem.encrypted });
    if (ev.delta) {
      yieldedAny = true;
      streamedText += ev.delta;
      yield ev.delta;
    }
    accumulateResponsesToolCall(toolAcc, ev);
    if (ev.usage) options.onUsage?.(ev.usage);
    if (usageSnapshot) options.onUsageSnapshot?.(usageSnapshot);
    if (ev.incompleteReason) incompleteReason = ev.incompleteReason;
    if (ev.completed) completed = true;
    if (ev.error) throw new ProviderStreamError("OpenAI Codex", ev.error, ev.errorCode);
  }
  if (incompleteReason) throw new ResponsesIncompleteError(incompleteReason);
  if (!completed && (yieldedAny || toolAcc.size)) throw new ResponsesIncompleteError("missing_terminal_event");
  // Native tool calls have no output_text deltas — yield the re-serialized envelope once.
  const envelope = serializeAccumulatedToolCalls(toolAcc, streamedText);
  if (envelope) { yieldedAny = true; yield envelope; }
  if (!yieldedAny) throw emptyCompletionError(incompleteReason);
}
