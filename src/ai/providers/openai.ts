import type { Credential } from "../../auth";
import type { CallOptions, Message, ProviderAdapter } from "../types";
import { readSse } from "../sse";
import { providerHttpError, ProviderHttpError, ProviderStreamError } from "./errors";
import { isConnectionError, isTransientStreamDropError } from "../../util/retry";
import { codexResponsesCall, codexResponsesStream, ResponsesIncompleteError } from "./openai-responses";
import { serializeToolCalls, serializeAccumulatedToolCalls, parseToolCallArgsJson } from "../../agent/tool-schemas";
import { sanitizeJsonStrings } from "../../util/sanitize-json";
import { createThinkSplitter, stripLeakedReasoningTags } from "../think-tags";
import { buildToolCallJsonSchema } from "./local-capabilities";
import { clampThinkingLevel } from "../model-catalog";

/** True for OpenAI reasoning models (o-series + gpt-5+ / gpt-daybreak family).
 *  Digit-count agnostic (gpt-6/o10 stay reasoning). Strips the `openai/` routing prefix first. */
export function isOpenAIReasoningModel(model: string): boolean {
  const m = model.startsWith("openai/") ? model.slice(7) : model;
  const gptMajor = m.match(/^gpt-(\d+)/);
  return /^o\d/.test(m) || /^gpt-daybreak/.test(m) || (gptMajor ? Number(gptMajor[1]) >= 5 : false);
}

/** Write the backend-specific param that turns NATIVE reasoning ON, so the
 *  model streams thinking we can surface. Mutates `payload`. "openai" needs no param here
 *  (handled by `reasoning_effort` for true o-series/gpt-5 models). */
export function applyCompatThinking(
  payload: Record<string, unknown>,
  format: CallOptions["reasoningFormat"],
  effort: NonNullable<CallOptions["reasoningEffort"]>,
): void {
  switch (format) {
    case "openrouter":
      payload.reasoning = { effort };
      break;
    case "qwen":
      payload.enable_thinking = true;
      break;
    case "zai":
      payload.thinking = { type: "enabled" };
      break;
    // "openai" / undefined: no extra param (reasoning_effort path covers real OpenAI models).
  }
}

export function openaiRequest(messages: Message[], options: CallOptions, credential: Credential, stream: boolean): { url: string; headers: Record<string, string>; body: string } {
  const model = options.model.startsWith("openai/") ? options.model.slice(7) : options.model;
  const systemPrompt = options.systemPrompt ?? messages.find(m => m.role === "system")?.content;
  const openaiMessages: { role: string; content: unknown }[] = [];
  if (systemPrompt) openaiMessages.push({ role: "system", content: systemPrompt });
  for (const msg of messages) {
    if (msg.role === "system") continue;
    // Image attachments (clipboard paste) use the content-parts form with data URLs;
    // text-only messages keep the plain-string form every OpenAI-compat server accepts.
    const content = msg.images?.length
      ? [
          ...(msg.content ? [{ type: "text", text: msg.content }] : []),
          ...msg.images.map(img => ({
            type: "image_url",
            image_url: {
              url: `data:${img.mediaType};base64,${img.data}`,
              ...(img.detail ? { detail: img.detail } : {}),
            },
          })),
        ]
      : msg.content;
    openaiMessages.push({ role: msg.role, content });
  }
  // Reasoning models (o-series, gpt-5+ family) take max_completion_tokens + reasoning_effort
  // and reject temperature; classic chat models (gpt-4o, …) take max_tokens + temperature.
  // Digit-count agnostic (gpt-6/o10 stay reasoning) — mirrors inferCatalogMetadata.
  const isReasoning = isOpenAIReasoningModel(model);
  // A custom baseUrl means a local / OpenAI-compatible backend (LM Studio, llama.cpp, vLLM,
  // Ollama's OpenAI shim, …). Local reasoning models (DeepSeek-R1, Qwen3, …) routinely burn
  // thousands of tokens INSIDE <think> before emitting the answer, so the cloud-tuned 4000
  // default truncates them at finish_reason=length with an EMPTY content. There's no
  // per-token cost locally, so give them real headroom to both think and answer.
  const isLocalEndpoint = Boolean(options.baseUrl || (process.env.OPENAI_BASE_URL && !/\bapi\.openai\.com\b/.test(process.env.OPENAI_BASE_URL)));
  const defaultMaxTokens = isLocalEndpoint ? 16000 : isReasoning ? 32000 : 4000;
  const payload: Record<string, unknown> = {
    model,
    messages: openaiMessages,
  };
  if (isReasoning) {
    payload.max_completion_tokens = options.maxTokens ?? defaultMaxTokens;
    if (options.reasoningEffort && options.reasoningEffort !== "none") {
      payload.reasoning_effort = clampThinkingLevel(model, options.reasoningEffort, ["low", "medium", "high"]);
    }
  } else {
    payload.temperature = options.temperature ?? 0.2;
    payload.max_tokens = options.maxTokens ?? defaultMaxTokens;
  }

  // Enable NATIVE reasoning per the backend's thinking format so the model
  // actually emits reasoning (otherwise OpenRouter/Qwen/z.ai stay silent and the TUI has
  // nothing to show). `reasoning_effort` (OpenAI-style) only suits o-series/gpt-5; other
  // backends need their own param. Gated on a requested effort (off → no thinking).
  if (options.reasoningEffort && options.reasoningEffort !== "none" && !isReasoning) {
    const compatEffort = clampThinkingLevel(options.model, options.reasoningEffort, ["low", "medium", "high"]);
    applyCompatThinking(payload, options.reasoningFormat, compatEffort);
  }
  if (stream) {
    payload.stream = true;
    payload.stream_options = { include_usage: true };
  }
  const tier = options.toolCallingTier;
  const sendNativeTools = Boolean(options.tools?.length) && tier !== "structured" && tier !== "prose";
  if (sendNativeTools) {
    payload.tools = options.tools!.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    payload.tool_choice = "auto";
  }
  if (options.grammar) {
    payload.grammar = options.grammar;
  } else if (options.jsonSchema || (tier === "structured" && options.tools?.length)) {
    const schema = options.jsonSchema ?? buildToolCallJsonSchema(options.tools);
    payload.response_format = {
      type: "json_schema",
      json_schema: { name: "jeo_tool_call", schema },
    };
  } else if (options.jsonMode && !sendNativeTools && tier !== "prose") {
    payload.response_format = { type: "json_object" };
  }
  const base = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
  return {
    url: `${base}/chat/completions`,
    headers: { "content-type": "application/json", ...(credential.kind === "none" ? {} : { Authorization: `Bearer ${credential.token}` }) },
    body: JSON.stringify(sanitizeJsonStrings(payload)),
  };
}

/** Round-5 #1: surface the finish_reason when a 200 carries no text — an empty
 *  reply only bounces in the JSON loop (billed) until the step budget dies. */
function emptyCompletionError(finishReason: string | undefined): Error {
  const hint = finishReason === "length"
    ? " — output budget exhausted before any text (often reasoning tokens); raise maxTokens or lower reasoning effort"
    : "";
  return new Error(`OpenAI returned no content${finishReason ? ` (finish_reason=${finishReason})` : ""}${hint}.`);
}

function assertNormalFinish(finishReason: string | undefined): void {
  if (finishReason && finishReason !== "stop" && finishReason !== "tool_calls" && finishReason !== "function_call") {
    const hint = finishReason === "length" ? " — output budget exhausted; raise maxTokens or lower reasoning effort" : "";
    throw new Error(`OpenAI response incomplete (finish_reason=${finishReason})${hint}.`);
  }
}

/** Recover a usable answer from the reasoning channel when `content` came back empty.
 *  Local OpenAI-compatible servers (LM Studio, llama.cpp, …) running reasoning models
 *  frequently route the ENTIRE reply — including the `{"tool":…}` JSON tool call — into
 *  `reasoning_content`/`reasoning` (or an inline `<think>…</think>` block) and leave
 *  `content` empty, which would otherwise kill the turn with "OpenAI returned no content".
 *
 *  Strips leaked think/scaffolding markup after a normal completion.
 *  Returns "" when nothing is recoverable. */
function recoverFromReasoning(reasoning: string): string {
  if (!reasoning) return "";
  return stripLeakedReasoningTags(reasoning);
}

/** A 400 caused by the request's `tools` array, not by the conversation. Many local
 *  OpenAI-compatible servers (LM Studio, llama.cpp, older vLLM) ship GGUF chat templates
 *  with no tool-calling support; given a `tools` array they fail to render the prompt
 *  (LM Studio: `Error rendering prompt with jinja template …`) and 400 the whole turn.
 *  jeo ALSO states the JSON-in-prose tool protocol in every system prompt, so we can drop
 *  native tools and let the model drive tools via canonical JSON rather than dying. Gated
 *  on the request actually carrying tools (a 400 without tools is a real error) plus an
 *  error body that points at the template/tools/function machinery. */
export function isUnsupportedToolsError(requestBody: string, errorBody: string): boolean {
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(requestBody); } catch { return false; }
  if (!Array.isArray(parsed.tools) || parsed.tools.length === 0) return false;
  return /jinja|template|tool|function[_ ]?call|does not support|not supported/i.test(errorBody);
}

/** Rebuild an OpenAI request body with native tools removed so a backend whose chat
 *  template can't render them stops 400ing. The model still returns a parseable tool
 *  envelope via the JSON-in-prose protocol jeo states in every system prompt. We do NOT
 *  inject `response_format: json_object` — some LM Studio builds reject it ("must be
 *  'json_schema' or 'text'"), and the prompt already mandates strict JSON. Every other
 *  field (stream, stream_options, messages, …) is preserved. */
export function stripNativeTools(requestBody: string): string {
  const parsed = JSON.parse(requestBody) as Record<string, unknown>;
  delete parsed.tools;
  delete parsed.tool_choice;
  return JSON.stringify(parsed);
}


/** A streamed `choices[].delta`. `reasoning` is `unknown` because OpenAI-compatible
 *  servers disagree on its shape: a plain string (OpenRouter/xAI), an object
 *  `{ text|content }`, or absent (the `reasoning_details[]` array carries it instead). */
export interface OpenAIDelta {
  content?: string;
  reasoning_content?: string;
  reasoning_text?: string;
  reasoning?: unknown;
  reasoning_details?: { text?: string; content?: string }[];
  tool_calls?: { index?: number; function?: { name?: string; arguments?: string } }[];
}

/** Pull a reasoning-text delta out of the many OpenAI-compatible shapes. Returns the
 *  first non-empty of: `reasoning_content`, `reasoning_text`, a string/`{text|content}`
 *  `reasoning`, or the concatenated `reasoning_details[].text|content`. */
export function reasoningDeltaOf(delta: OpenAIDelta | undefined): string | undefined {
  if (!delta) return undefined;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return delta.reasoning_content;
  if (typeof delta.reasoning_text === "string" && delta.reasoning_text) return delta.reasoning_text;
  const r = delta.reasoning;
  if (typeof r === "string" && r) return r;
  if (r && typeof r === "object") {
    const o = r as { text?: unknown; content?: unknown };
    if (typeof o.text === "string" && o.text) return o.text;
    if (typeof o.content === "string" && o.content) return o.content;
  }
  if (Array.isArray(delta.reasoning_details)) {
    const t = delta.reasoning_details
      .map(x => (typeof x?.text === "string" ? x.text : typeof x?.content === "string" ? x.content : ""))
      .join("");
    if (t) return t;
  }
  return undefined;
}

function isNetworkOrConnectionError(e: unknown): boolean {
  if (isConnectionError(e) || isTransientStreamDropError(e)) return true;
  if (e instanceof TypeError) return true;
  if (typeof e === "object" && e !== null && "code" in e && typeof e.code === "string") {
    if (["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNABORTED", "ENETUNREACH", "ERR_NETWORK"].includes(e.code)) return true;
  }
  const msg = e instanceof Error ? e.message : (typeof e === "string" ? e : "");
  return /\b(?:fetch failed|failed to fetch|network(?: error)?|econn\w*|etimedout|epipe|socket)\b/i.test(msg);
}

function shouldNotFallbackResponses(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (e instanceof ResponsesIncompleteError || e instanceof ProviderStreamError) return true;
  const errName = e instanceof Error
    ? e.name
    : (typeof e === "object" && e !== null && "name" in e && typeof e.name === "string" ? e.name : undefined);
  if (errName === "AbortError" || errName === "TimeoutError") return true;
  if (isNetworkOrConnectionError(e)) return true;
  if (e instanceof ProviderHttpError) return e.status !== 400 && e.status !== 404;
  return false;
}

export const openaiAdapter: ProviderAdapter = {
  name: "openai",
  supportsNativeTools: true,
  async call(messages, options, credential) {
    // ChatGPT/Codex OAuth can't use /chat/completions — route to the Codex Responses backend.
    if (credential.kind === "oauth") return codexResponsesCall(messages, options, credential);
    // OpenAI reasoning models (o-series/gpt-5) expose reasoning ONLY via the Responses
    // API — /chat/completions hides it. Use Responses for a real-OpenAI API key (no
    // custom baseUrl); OpenAI-compatible servers (groq/xai/lmstudio/… set baseUrl) keep
    // the chat path + reasoning_content. Fall back to chat if /responses is unavailable.
    if (credential.kind === "api_key" && !options.baseUrl && isOpenAIReasoningModel(options.model)) {
      try {
        return await codexResponsesCall(messages, options, credential);
      } catch (e) {
        if (shouldNotFallbackResponses(e, options.signal)) throw e;
        // /responses unsupported for this model/account — fall through to chat.
      }
    }
    const { url, headers, body } = openaiRequest(messages, options, credential, false);
    let response = await fetch(url, { method: "POST", headers, body, signal: options.signal });
    if (response.status === 400 && options.toolCallingTier === undefined) {
      // Local OpenAI-compatible servers (LM Studio, llama.cpp, …) 400 when a GGUF chat
      // template can't render the `tools` array. Drop native tools and retry once — the
      // model drives tools via the JSON-in-prose protocol jeo always states in the prompt.
      const errBody = await response.clone().text().catch(() => "");
      if (isUnsupportedToolsError(body, errBody)) {
        await response.body?.cancel().catch(() => {});
        response = await fetch(url, { method: "POST", headers, body: stripNativeTools(body), signal: options.signal });
      }
    }
    if (!response.ok) throw await providerHttpError("OpenAI", response);

    const result = (await response.json()) as { choices: { message: { content?: string; reasoning_content?: string; reasoning?: string; tool_calls?: { function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } } };
    if (result.usage) {
      const cached = result.usage.prompt_tokens_details?.cached_tokens;
      const inputUncachedTokens = result.usage.prompt_tokens !== undefined ? Math.max(0, result.usage.prompt_tokens - (cached ?? 0)) : undefined;
      const reasoningTokens = result.usage.completion_tokens_details?.reasoning_tokens;
      options.onUsage?.({ inputTokens: result.usage.prompt_tokens, outputTokens: result.usage.completion_tokens });
      options.onUsageSnapshot?.({
        ...(inputUncachedTokens !== undefined ? { inputUncachedTokens } : {}),
        ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
        ...(result.usage.completion_tokens !== undefined ? { outputTokens: result.usage.completion_tokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      });
    }
    const finishReason = result.choices[0]?.finish_reason;
    assertNormalFinish(finishReason);
    const text = result.choices[0]?.message?.content ?? "";
    // Prefer a native tool call (re-serialized to canonical JSON) over any stray text.
    const envelope = serializeToolCalls(parseOpenaiToolCalls(result.choices[0]?.message?.tool_calls), text);
    if (envelope) return envelope;
    if (text) return text;
    // Recover from the reasoning channel before failing. LM Studio (and other local
    // OpenAI-compatible servers) running reasoning models routinely emit the WHOLE reply —
    // including the `{"tool":…}` JSON — into `reasoning_content`/`reasoning` while leaving
    // `content` empty, which otherwise dies as a dead "returned no content" turn.
    const msg = result.choices[0]?.message;
    const recovered = recoverFromReasoning(msg?.reasoning_content ?? msg?.reasoning ?? "");
    if (recovered) return recovered;
    throw emptyCompletionError(finishReason);
  },
  async *stream(messages, options, credential) {
    if (credential.kind === "oauth") {
      yield* codexResponsesStream(messages, options, credential);
      return;
    }
    // OpenAI reasoning models surface reasoning only via Responses (see call()). Pre-stream
    // fallback: if it fails before any chunk, retry on chat completions (no regression).
    if (credential.kind === "api_key" && !options.baseUrl && isOpenAIReasoningModel(options.model)) {
      let started = false;
      try {
        for await (const chunk of codexResponsesStream(messages, options, credential)) { started = true; yield chunk; }
        return;
      } catch (e) {
        if (started || shouldNotFallbackResponses(e, options.signal)) throw e;
        // else fall through to chat completions below
      }
    }
    const { url, headers, body } = openaiRequest(messages, options, credential, true);
    let response = await fetch(url, { method: "POST", headers, body, signal: options.signal });
    if (response.status === 400) {
      // Compat retry (round-5 #5): some OpenAI-compatible backends (llama.cpp,
      // LM Studio, older vLLM) 400 on the OPTIONAL `stream_options` usage nicety.
      // Retry once without it instead of killing the turn over a nicety.
      const errBody = await response.clone().text().catch(() => "");
      if (/stream_options/i.test(errBody)) {
        await response.body?.cancel().catch(() => {});
        const stripped = JSON.parse(body) as Record<string, unknown>;
        delete stripped.stream_options;
        response = await fetch(url, { method: "POST", headers, body: JSON.stringify(stripped), signal: options.signal });
      } else if (options.toolCallingTier === undefined && isUnsupportedToolsError(body, errBody)) {
        await response.body?.cancel().catch(() => {});
        // A GGUF chat template that can't render the `tools` array (LM Studio jinja error).
        // Drop native tools and retry once — the model drives tools via JSON-in-prose.
        response = await fetch(url, { method: "POST", headers, body: stripNativeTools(body), signal: options.signal });
      }
    }

    if (!response.ok) throw await providerHttpError("OpenAI", response, "(stream)");
    if (!response.body) return;
    let yieldedAny = false;
    let streamedText = "";
    let finishReason: string | undefined;
    let receivedContent = false;
    // Mirror every reasoning delta into a local buffer so a content-less reply can be
    // recovered from the reasoning channel at end-of-stream (see recoverFromReasoning).
    let reasoningBuf = "";
    const captureReasoning = (delta: string) => { reasoningBuf += delta; options.onReasoning?.(delta); };
    // Split inline <think>…</think> (DeepSeek-R1/Qwen-style local models) out of the
    // visible answer and onto the reasoning channel. No-op for models that never emit it.
    const think = createThinkSplitter(captureReasoning);

    const toolAcc = new Map<number, { name: string; args: string }>();
    for await (const data of readSse(response.body, options.onStreamActivity)) {
      let chunk: { choices?: { delta?: OpenAIDelta; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      const raw = chunk.choices?.[0]?.delta?.content;
      if (raw) {
        receivedContent = true;
        const visible = think.push(raw);
        if (visible) {
          yieldedAny = true;
          streamedText += visible;
          yield visible;
        }
      }
      // Structured reasoning channel (separate from `content`, so it bypasses the
      // <think> splitter): handles string fields, an object `reasoning`, and the
      // `reasoning_details[]` array form (OpenRouter/xAI/DeepSeek variants).
      const reason = reasoningDeltaOf(chunk.choices?.[0]?.delta);
      if (reason) captureReasoning(reason);
      const tcs = chunk.choices?.[0]?.delta?.tool_calls;
      if (tcs) {
        for (const tc of tcs) {
          const idx = tc.index ?? 0;
          const b = toolAcc.get(idx) ?? { name: "", args: "" };
          if (tc.function?.name) b.name = tc.function.name;
          if (tc.function?.arguments) b.args += tc.function.arguments;
          toolAcc.set(idx, b);
        }
      }
      if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
      if (chunk.usage) {
        const u = chunk.usage as { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
        const cached = u.prompt_tokens_details?.cached_tokens;
        const inputUncachedTokens = u.prompt_tokens !== undefined ? Math.max(0, u.prompt_tokens - (cached ?? 0)) : undefined;
        const reasoningTokens = u.completion_tokens_details?.reasoning_tokens;
        options.onUsage?.({ inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens });
        options.onUsageSnapshot?.({
          ...(inputUncachedTokens !== undefined ? { inputUncachedTokens } : {}),
          ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
          ...(u.completion_tokens !== undefined ? { outputTokens: u.completion_tokens } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        });
      }
    }
    if (!finishReason && (receivedContent || reasoningBuf || toolAcc.size)) {
      throw new Error("OpenAI response incomplete (missing finish_reason).");
    }
    assertNormalFinish(finishReason);
    const trailing = think.flush();
    if (trailing) { yieldedAny = true; streamedText += trailing; yield trailing; }
    // Native tool calls stream as tool_calls argument fragments — re-serialize once at end.
    const envelope = serializeAccumulatedToolCalls(toolAcc, streamedText);
    if (envelope) { yieldedAny = true; yield envelope; }
    if (!yieldedAny) {
      // Recover from the reasoning channel before failing the turn. Local reasoning models
      // (LM Studio, llama.cpp, …) often stream the whole reply — JSON tool call included —
      // as reasoning/<think> with an empty `content`.
      const recovered = recoverFromReasoning(reasoningBuf);
      if (recovered) { yield recovered; return; }
      throw emptyCompletionError(finishReason);
    }
  },
};

function parseOpenaiToolCalls(toolCalls: { function?: { name?: string; arguments?: string } }[] | undefined): { tool: string; arguments: Record<string, unknown> }[] {
  if (!toolCalls?.length) return [];
  const out: { tool: string; arguments: Record<string, unknown> }[] = [];
  for (const tc of toolCalls) {
    const name = tc.function?.name;
    if (!name) continue;
    out.push({ tool: name, arguments: parseToolCallArgsJson(tc.function?.arguments) });
  }
  return out;
}

