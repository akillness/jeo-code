import type { Credential } from "../../auth";
import type { CallOptions, Message, ProviderAdapter } from "../types";
import { readSse } from "../sse";
import { providerHttpError, fetchWithArtifactFailSafe, ProviderStreamError } from "./errors";
import { jeoEnv } from "../../util/env";
import { serializeToolCalls, sanitizeGeminiToolParameters } from "../../agent/tool-schemas";
import { sanitizeJsonStrings } from "../../util/sanitize-json";
import { clampThinkingLevel, type ThinkLevel } from "../model-catalog";

/** Gemini 2.5+/latest models think by default and BILL thought tokens against
 *  `maxOutputTokens` — a small-budget call can burn its entire budget on thoughts
 *  and return MAX_TOKENS with zero text (observed live on `gemini-flash-latest`).
 *  Pin an explicit budget: off unless reasoning was requested. Pro-class models
 *  cannot disable thinking (API minimum 128), so they keep a floor instead of 0.
 *  Older models (1.5/2.0) reject `thinkingConfig` entirely → undefined (omit). */
export function geminiThinkingBudget(model: string, effort?: CallOptions["reasoningEffort"], maxTokens?: number): number | undefined {
  const m = model.toLowerCase();
  // Reasoning-capable when Gemini >= 2.5 (any 2.5+ minor) or major >= 3 (digit-count
  // agnostic so gemini-10+ never silently loses thinking the way opus-4-8 did), plus
  // the rolling *-latest aliases. Mirrors `inferCatalogMetadata` in model-catalog.ts.
  const ver = m.match(/gemini-(\d+)(?:\.(\d+))?/);
  const major = ver ? Number(ver[1]) : 0;
  const minor = ver ? Number(ver[2] ?? 0) : 0;
  const thinkingCapable = (major >= 3 || (major === 2 && minor >= 5)) || /flash-latest|pro-latest/.test(m);
  if (!thinkingCapable) return undefined;
  const floor = m.includes("pro") ? 128 : 0; // pro-class cannot fully disable thinking
  const cleanEffort = effort && effort !== "none" ? effort : undefined;
  const effectiveEffort = cleanEffort ?? geminiNamedEffort(m);
  let budget: number;
  switch (effectiveEffort) {
    // low/medium/high/xhigh/max ALL enable thinking with scaling depth — reasoning works at
    // every thinking level. Only an UNSET effort
    // (and no in-name depth marker) falls through to the floor.
    // Tier values are thinking-token budgets per effort level (24575 = Gemini 2.5 cap).
    case "low": budget = 4096; break;
    case "medium": budget = 8192; break;
    case "high": budget = 16384; break;
    case "xhigh":
    case "max": budget = 24575; break;
    default: budget = floor;
  }
  if (typeof maxTokens === "number") budget = Math.min(budget, Math.max(floor, maxTokens - 1024));
  return budget;
}

/** In-name thinking depth marker. An UNSET effort normally falls to the floor (off for
 *  flash-class). But when the model VARIANT name itself encodes a depth — `-xhigh`/`-high`/`-low`
 *  (e.g. gemini-4-hydrogen-xhigh, gemini-3-pro-high) or an explicit `-thinking` suffix
 *  (gemini-2.5-flash-thinking) — that selection IS the user's thinking opt-in. Unmarked ids
 *  (gemini-3-flash, gemini-2.5-flash) keep the off-by-default behavior (parity with the other
 *  providers + the documented thought-token burn protection). Expects a lowercased id. */
function geminiNamedEffort(m: string): ThinkLevel | undefined {
  return m.includes("-xhigh") ? "xhigh"
    : m.includes("-high") ? "high"
    : m.includes("-medium") ? "medium"
    : m.includes("-low") ? "low"
    : m.includes("thinking") ? "medium"
    : undefined;
}

/** Gemini 3.x and 4.x+ are driven by the `thinkingLevel` ENUM, not a numeric budget
 *  (Gemini 2.5 stays on the numeric thinkingBudget). */
export function geminiUsesThinkingLevel(model: string): boolean {
  const ver = model.toLowerCase().match(/gemini-(\d+)(?:\.(\d+))?/);
  return !!ver && Number(ver[1]) >= 3;
}

/** Effort → Google `thinkingLevel` enum value, clamped to what `model` actually supports
 *  (gemini-4-hydrogen / gemini-4-neon reach XHIGH; gemini-3.x / gemini-4-carbon / argon
 *  cap at HIGH; gemini-3-pro-preview supports LOW/HIGH). */
export function geminiThinkingLevel(
  effort: ThinkLevel,
  model?: string,
): "LOW" | "MEDIUM" | "HIGH" | "XHIGH" {
  const clamped = model ? clampThinkingLevel(model, effort, ["low", "medium", "high"]) : effort;
  switch (clamped) {
    case "low": return "LOW";
    case "medium": return "MEDIUM";
    case "high": return "HIGH";
    case "xhigh":
    case "max": return "XHIGH";
    default: return "MEDIUM";
  }
}

/** The `thinkingConfig` object for a Gemini request, or undefined to omit it entirely:
 *  gemini-3.x/4.x+ → thinkingLevel enum (numeric budgets are NOT sent — level XOR
 *  budget, never both); with no effort requested (and no in-name marker) the config is
 *  omitted so the model keeps its default (thinking not enabled → no config).
 *  Other thinking-capable models (2.5) → numeric thinkingBudget; pre-2.5 → undefined. */
export type GeminiThinkingConfig =
  | { includeThoughts: true; thinkingLevel: "LOW" | "MEDIUM" | "HIGH" | "XHIGH" }
  | { includeThoughts: true; thinkingBudget: number };

export function geminiThinkingConfig(model: string, effort?: CallOptions["reasoningEffort"], maxTokens?: number): GeminiThinkingConfig | undefined {
  const cleanEffort: ThinkLevel | undefined = effort && effort !== "none" ? effort : undefined;
  if (geminiUsesThinkingLevel(model)) {
    const effective = cleanEffort ?? geminiNamedEffort(model.toLowerCase());
    if (effective === undefined) return undefined;
    return { includeThoughts: true, thinkingLevel: geminiThinkingLevel(effective, model) };
  }
  const budget = geminiThinkingBudget(model, cleanEffort, maxTokens);
  return budget === undefined ? undefined : { includeThoughts: true, thinkingBudget: budget };
}

/** True when this turn was asked to think (a thinkingLevel or a positive budget) — lets
 *  the streaming paths fire onReasoningStart so the UI shows the thinking phase even
 *  before/without any `thought` parts arrive (the Gemini/CCA analog of Anthropic's
 *  content_block_start thinking signal, which is why reasoning otherwise appeared
 *  "not to run" on gemini/antigravity). */
export function geminiThinkingActive(options: CallOptions): boolean {
  const model = options.model.replace(/^(google|gemini)\//, "");
  const cfg = geminiThinkingConfig(model, options.reasoningEffort, options.maxTokens);
  return cfg !== undefined && ("thinkingLevel" in cfg || cfg.thinkingBudget > 0);
}


/** True when an assistant turn can replay native functionCall + thoughtSignature: it has
 *  structured toolUse AND a same-model Gemini thoughtSignature artifact, AND thinking is on. */
export function geminiNativizable(m: Message, modelKey: string, thinkingEnabled: boolean): boolean {
  return thinkingEnabled
    && !!m.toolUse?.length
    && !!m.reasoningArtifacts?.some(a => (a.provider === "gemini" || a.provider === "antigravity") && a.model === modelKey && !!a.thoughtSignature);
}
/** Shared Gemini request payload (contents + generationConfig + systemInstruction)
 *  used by BOTH the public generativelanguage path (API key) and the Cloud Code
 *  Assist path (OAuth) — only the envelope/endpoint differs. */
export function buildGeminiPayload(messages: Message[], options: CallOptions, stripArtifacts = false): { geminiModel: string; payload: Record<string, unknown> } {
  const resolvedModel = options.model.replace(/^(google|gemini)\//, "");
  let geminiModel = resolvedModel;
  if (!geminiModel || geminiModel.startsWith("claude-")) geminiModel = "gemini-2.0-flash";

  const systemPrompt = options.systemPrompt ?? messages.find(m => m.role === "system")?.content;
  const thinking = geminiThinkingConfig(geminiModel, options.reasoningEffort, options.maxTokens);
  const thinkingEnabled = thinking !== undefined && !stripArtifacts;
  // Gemini requires strictly ALTERNATING user/model turns. jeo histories can carry
  // consecutive same-role messages (a compaction summary prepended before a tool-result,
  // back-to-back tool results, etc.), so coalesce adjacent same-role turns into one
  // content block — otherwise the API rejects the request mid-session. Native
  // functionCall/functionResponse parts (with thoughtSignature) are reconstructed for
  // same-model turns to preserve cross-step thought context; else plain text.
  type GeminiPart = Record<string, unknown>;
  const nonSystem = messages.filter(m => m.role !== "system");
  const contents: { role: string; parts: GeminiPart[] }[] = [];
  nonSystem.forEach((m, i) => {
    const role = m.role === "assistant" ? "model" : "user";
    let parts: GeminiPart[];
    if (m.role === "assistant" && geminiNativizable(m, options.model, thinkingEnabled)) {
      const sig = m.reasoningArtifacts!.find(a => (a.provider === "gemini" || a.provider === "antigravity") && a.model === options.model && a.thoughtSignature)?.thoughtSignature;
      parts = m.toolUse!.map((tu, idx) => {
        const p: GeminiPart = { functionCall: { name: tu.tool, args: tu.arguments } };
        if (idx === 0 && sig) p.thoughtSignature = sig; // bind the turn signature to the first call
        return p;
      });
    } else if (m.role === "user" && m.toolResults?.length && i > 0
        && nonSystem[i - 1].role === "assistant"
        && geminiNativizable(nonSystem[i - 1], options.model, thinkingEnabled)) {
      const prevToolUse = nonSystem[i - 1].toolUse ?? [];
      parts = m.toolResults.map(tr => ({
        functionResponse: { name: prevToolUse.find(tu => tu.id === tr.id)?.tool ?? "tool", response: { output: tr.output } },
      }));
      for (const img of m.images ?? []) parts.push({ inlineData: { mimeType: img.mediaType, data: img.data } });
      if (m.toolResultExtra) parts.push({ text: m.toolResultExtra });
    } else {
      parts = [
        ...(m.images?.map(img => ({ inlineData: { mimeType: img.mediaType, data: img.data } })) ?? []),
        { text: m.content },
      ];
    }
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts });
  });

  const generationConfig: Record<string, unknown> = {
    temperature: options.temperature ?? 0.2,
    maxOutputTokens: options.maxTokens ?? 4000,
  };
  // Function-calling and responseMimeType:json are mutually exclusive in the Gemini
  // API — when native tools are declared, the functionCall parts replace JSON-in-prose.
  if (options.jsonMode && !options.tools?.length) generationConfig.responseMimeType = "application/json";

  // includeThoughts: required for Gemini to STREAM thought summaries (the `thought:true`
  // parts thoughtOf() routes to onReasoning) — without it the model thinks silently.
  if (thinking !== undefined) {
    generationConfig.thinkingConfig = thinking;
    if ("thinkingBudget" in thinking && thinking.thinkingBudget > 0) {
      // Additive budget: the caller's maxTokens is the DESIRED OUTPUT;
      // thought tokens ride ON TOP of it, capped at the model's output limit — otherwise
      // thinking silently eats the visible-answer budget (the MAX_TOKENS empty-reply bug).
      // ponytail: 65536 hard cap — swap in the model's catalog max-output once a cheap
      // per-model lookup is available at this layer.
      generationConfig.maxOutputTokens = Math.min((options.maxTokens ?? 4000) + thinking.thinkingBudget, 65536);
    }
  }

  const payload: Record<string, unknown> = { contents, generationConfig };
  if (systemPrompt) payload.systemInstruction = { parts: [{ text: systemPrompt }] };
  if (options.tools?.length) {
    // NATIVE function-calling: declare the toolset so the
    // model emits functionCall parts instead of hand-formatting the JSON tool protocol
    // (which weaker models mangle — wasted steps + apology prose leaking into replies).
    payload.tools = [{ functionDeclarations: options.tools.map(t => ({ name: t.name, description: t.description, parameters: sanitizeGeminiToolParameters(t.parameters) })) }];
    payload.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
  }
  return { geminiModel, payload };
}

export function geminiRequest(messages: Message[], options: CallOptions, credential: Credential, action: "generateContent" | "streamGenerateContent", stripArtifacts = false): { url: string; headers: Record<string, string>; body: string } {
  const { geminiModel, payload } = buildGeminiPayload(messages, options, stripArtifacts);
  const oauth = credential.kind === "oauth" ? credential.token : undefined;
  const apiKey = credential.kind === "api_key" ? credential.token : undefined;
  let url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:${action}`;
  const query = action === "streamGenerateContent" ? "alt=sse" : "";
  if (!oauth) url += `?${query ? query + "&" : ""}key=${encodeURIComponent(apiKey ?? "")}`;
  else if (query) url += `?${query}`;
  const headers: Record<string, string> = oauth
    ? { "content-type": "application/json", authorization: `Bearer ${oauth}` }
    : { "content-type": "application/json" };
  return { url, headers, body: JSON.stringify(sanitizeJsonStrings(payload)) };
}

const CODE_ASSIST_ENDPOINT = "https://cloudcode-pa.googleapis.com";

/** gemini-cli identification headers Cloud Code Assist expects. */
export function getGeminiCliHeaders(modelId?: string): Record<string, string> {
  const version = jeoEnv("GEMINI_CLI_VERSION") || "0.49.0";
  return {
    "User-Agent": `GeminiCLI/${version}/${modelId ?? "gemini-2.5-flash"} (${process.platform}; ${process.arch}; terminal)`,
    "Client-Metadata": "ideType=IDE_UNSPECIFIED,platform=PLATFORM_UNSPECIFIED,pluginType=GEMINI",
  };
}

/**
 * Cloud Code Assist request for a Google OAuth (gemini-cli) credential — the
 * gemini-cli call path. OAuth tokens carry cloud-platform scope and target
 * cloudcode-pa.googleapis.com, NOT the public generativelanguage API, so a
 * plain `jeo auth login gemini` works without any GEMINI_API_KEY. The body
 * wraps the standard payload as `{ project, model, request }`.
 */
export function geminiCliRequest(messages: Message[], options: CallOptions, accessToken: string, projectId: string, stripArtifacts = false): { url: string; headers: Record<string, string>; body: string } {
  const { geminiModel, payload } = buildGeminiPayload(messages, options, stripArtifacts);
  return {
    url: `${CODE_ASSIST_ENDPOINT}/v1internal:streamGenerateContent?alt=sse`,
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "text/event-stream",
      ...getGeminiCliHeaders(geminiModel),
    },
    body: JSON.stringify(sanitizeJsonStrings({ project: projectId, model: geminiModel, request: payload })),
  };
}

/** POST a Gemini request with a reasoning-artifact fail-safe (see fetchWithArtifactFailSafe). */
function geminiFetchFailSafe(
  make: (stripArtifacts: boolean) => { url: string; headers: Record<string, string>; body: string },
  signal?: AbortSignal,
): Promise<Response> {
  return fetchWithArtifactFailSafe(
    strip => {
      const r = make(strip);
      return fetch(r.url, { method: "POST", headers: r.headers, body: r.body, signal });
    },
    (status, body) => status === 400 && /thoughtsignature|thought_signature|functioncall|function_call|signature/i.test(body),
  );
}

interface GeminiChunk {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean; thoughtSignature?: string; thought_signature?: string; functionCall?: { name?: string; args?: Record<string, unknown> } }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number };
  /** A `google.rpc.Status`-shaped in-band error line: Google's streaming endpoints can emit
   *  this as its own SSE `data:` event on an otherwise-live 200 connection (the codebase
   *  already knows this envelope shape from `parseRetryFromBody`'s `"retryDelay"` parsing on
   *  the equivalent non-stream error body) instead of terminating the HTTP response with a
   *  non-2xx status. Previously silently ignored — neither `candidates` nor `promptFeedback`
   *  matches it, so it fell through every existing check with no error and no text, which for
   *  a turn that had already streamed SOME text meant the turn just ended early with a
   *  truncated reply and no error at all: the "모델이 중간에 멈추는" (model stops mid-way) report. */
  error?: { code?: number; message?: string; status?: string };
}

/** Cloud Code Assist wraps each standard chunk under `response`; an in-band error (see
 *  `GeminiChunk.error`) arrives as a SIBLING of `response`, not nested inside it. */
interface CcaChunk {
  response?: GeminiChunk;
  error?: { code?: number; message?: string; status?: string };
}

function textOf(chunk: GeminiChunk): string {
  return chunk.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text ?? "").join("") ?? "";
}

/** Native thinking text (`thought` parts), present only when the model emits thought
 *  summaries. Kept SEPARATE from textOf so thoughts never pollute the JSON tool call. */
function thoughtOf(chunk: GeminiChunk): string {
  return chunk.candidates?.[0]?.content?.parts?.filter(p => p.thought).map(p => p.text ?? "").join("") ?? "";
}

/** Emit each NEW thoughtSignature seen on this chunk's parts as a replay artifact (Gemini
 *  binds it to the functionCall part — replayed to keep cross-step thought context). `seen`
 *  dedups across the streamed chunks of one turn. */
function captureGeminiSignatures(chunk: GeminiChunk, options: CallOptions, seen: Set<string>): void {
  for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
    const sig = p.thoughtSignature ?? p.thought_signature;
    if (sig && typeof sig === "string" && !seen.has(sig)) {
      seen.add(sig);
      options.onReasoningArtifact?.({ provider: "gemini", model: options.model, thoughtSignature: sig });
    }
  }
}
/** Native Gemini functionCall parts → {tool, arguments}. Kept
 *  separate from textOf so the re-serialized canonical JSON envelope drives the loop. */
function geminiFunctionCallsOf(chunk: GeminiChunk): { tool: string; arguments: Record<string, unknown> }[] {
  const parts = chunk.candidates?.[0]?.content?.parts ?? [];
  const out: { tool: string; arguments: Record<string, unknown> }[] = [];
  for (const p of parts) {
    if (p.functionCall && typeof p.functionCall.name === "string") {
      out.push({ tool: p.functionCall.name, arguments: (p.functionCall.args ?? {}) as Record<string, unknown> });
    }
  }
  return out;
}

/** When Gemini returns HTTP 200 with no text, surface the real cause (safety block /
 *  RECITATION / MAX_TOKENS) instead of a silent empty string that downstream JSON
 *  parsing would misreport as "couldn't parse tool call". */
function blockedReason(chunk: GeminiChunk): string | undefined {
  const block = chunk.promptFeedback?.blockReason;
  if (block) return `blockReason=${block}`;
  const finish = chunk.candidates?.[0]?.finishReason;
  if (finish === "MAX_TOKENS") {
    return "finishReason=MAX_TOKENS — output budget exhausted before any text; raise maxTokens or lower the thinking level";
  }
  if (finish && finish !== "STOP") return `finishReason=${finish}`;
  return undefined;
}

/** Throw a {@link ProviderStreamError} for an in-band `google.rpc.Status` error line (see
 *  `GeminiChunk.error`/`CcaChunk.error`) — a no-op when the chunk carries none. Mirrors the
 *  OpenAI Responses `response.failed`/`error` fix: `error.status` (a string enum, e.g.
 *  `"RESOURCE_EXHAUSTED"`/`"UNAVAILABLE"`/`"INTERNAL"`) plays the same "classifier" role our
 *  `code` param plays for OpenAI, and `error.code` (Google's own numeric HTTP-equivalent) is
 *  passed straight through as the explicit status instead of re-derived from a string match. */
function throwIfGoogleStreamError(
  provider: string,
  err: { code?: number; message?: string; status?: string } | undefined,
): void {
  if (!err) return;
  throw new ProviderStreamError(provider, err.message ?? "unknown error", err.status, err.code);
}

function emitGeminiUsage(usage: NonNullable<GeminiChunk["usageMetadata"]>, options: { onUsage?: (u: { inputTokens?: number; outputTokens?: number }) => void; onUsageSnapshot?: (u: { inputUncachedTokens?: number; cacheReadTokens?: number; outputTokens?: number; reasoningTokens?: number }) => void }, includeThoughtsInOnUsage = false): void {
  const cached = usage.cachedContentTokenCount;
  const inputUncachedTokens = usage.promptTokenCount !== undefined ? Math.max(0, usage.promptTokenCount - (cached ?? 0)) : undefined;
  const outputTokens = usage.candidatesTokenCount;
  const reasoningTokens = usage.thoughtsTokenCount;
  options.onUsage?.({
    inputTokens: usage.promptTokenCount,
    outputTokens: includeThoughtsInOnUsage ? (outputTokens ?? 0) + (reasoningTokens ?? 0) : outputTokens,
  });
  options.onUsageSnapshot?.({
    ...(inputUncachedTokens !== undefined ? { inputUncachedTokens } : {}),
    ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  });
}

/**
 * Cloud Code Assist SSE turn for a Google OAuth credential: resolves the
 * projectId (stored → env → lazy loadCodeAssist/onboardUser discovery), POSTs
 * the gemini-cli request, and yields text deltas. Usage is reported ONCE after
 * the stream (thought tokens count as output). Shared by both
 * `call` (concatenates) and `stream` (yields through).
 */
async function* ccaTurn(messages: Message[], options: CallOptions, credential: Credential & { kind: "oauth" }): AsyncGenerator<string> {
  const { resolveAntigravityProjectId } = await import("./antigravity");
  const projectId = await resolveAntigravityProjectId(credential, { signal: options.signal });
  const response = await geminiFetchFailSafe(strip => geminiCliRequest(messages, options, credential.token, projectId, strip), options.signal);
  if (!response.ok) throw await providerHttpError("Gemini (Cloud Code Assist)", response);
  if (!response.body) return;
  if (geminiThinkingActive(options)) options.onReasoningStart?.();
  let lastUsage: GeminiChunk["usageMetadata"];
  let yieldedAny = false;
  let streamedText = "";
  let lastEmptyReason: string | undefined;
  let terminal = false;
  const fnCalls: { tool: string; arguments: Record<string, unknown> }[] = [];
  const seenSigs = new Set<string>();
  for await (const data of readSse(response.body, options.onStreamActivity)) {
    let chunk: CcaChunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    throwIfGoogleStreamError("Gemini (Cloud Code Assist)", chunk.error);
    const inner = chunk.response;
    if (!inner) continue;
    const thought = thoughtOf(inner);
    if (thought) options.onReasoning?.(thought);
    captureGeminiSignatures(inner, options, seenSigs);
    const delta = textOf(inner);
    if (delta) {
      yieldedAny = true;
      streamedText += delta;
      yield delta;
    }
    lastEmptyReason = blockedReason(inner) ?? lastEmptyReason;
    if (inner.candidates?.[0]?.finishReason) terminal = true;
    if (inner.usageMetadata) lastUsage = inner.usageMetadata;
    fnCalls.push(...geminiFunctionCallsOf(inner));
  }
  if (lastEmptyReason && (yieldedAny || fnCalls.length)) throw new Error(`Gemini (Cloud Code Assist) response incomplete (${lastEmptyReason.replace(" before any text", "")}).`);
  if (!terminal && (yieldedAny || fnCalls.length)) throw new Error("Gemini (Cloud Code Assist) response incomplete (missing finishReason).");
  const envelope = serializeToolCalls(fnCalls, streamedText);
  if (envelope) { yieldedAny = true; yield envelope; }
  if (!yieldedAny) {
    throw new Error(`Gemini (Cloud Code Assist) returned no content${lastEmptyReason ? ` (${lastEmptyReason})` : ""}.`);
  }
  if (lastUsage) {
    emitGeminiUsage(lastUsage, options, true);
  }
}

export const geminiAdapter: ProviderAdapter = {
  name: "gemini",
  supportsNativeTools: true,
  async call(messages, options, credential) {
    // OAuth (gemini-cli login) → Cloud Code Assist; no GEMINI_API_KEY required.
    if (credential.kind === "oauth") {
      let out = "";
      for await (const delta of ccaTurn(messages, options, credential)) out += delta;
      return out;
    }
    const response = await geminiFetchFailSafe(strip => geminiRequest(messages, options, credential, "generateContent", strip), options.signal);
    if (!response.ok) throw await providerHttpError("Gemini", response);
    const result = (await response.json()) as GeminiChunk;
    captureGeminiSignatures(result, options, new Set());
    if (result.usageMetadata) {
      emitGeminiUsage(result.usageMetadata, options);
    }
    const reason = blockedReason(result);
    if (reason) {
      const hasContent = !!textOf(result) || geminiFunctionCallsOf(result).length > 0;
      throw new Error(hasContent ? `Gemini response incomplete (${reason.replace(" before any text", "")}).` : `Gemini returned no content (${reason}).`);
    }
    const text = textOf(result);
    const envelope = serializeToolCalls(geminiFunctionCallsOf(result), text);
    if (envelope) return envelope;
    return text;
  },
  async *stream(messages, options, credential) {
    // OAuth (gemini-cli login) → Cloud Code Assist; no GEMINI_API_KEY required.
    if (credential.kind === "oauth") {
      yield* ccaTurn(messages, options, credential);
      return;
    }
    const response = await geminiFetchFailSafe(strip => geminiRequest(messages, options, credential, "streamGenerateContent", strip), options.signal);
    if (!response.ok) throw await providerHttpError("Gemini", response, "(stream)");
    if (!response.body) return;
    if (geminiThinkingActive(options)) options.onReasoningStart?.();
    let lastUsage: GeminiChunk["usageMetadata"];
    let lastEmptyReason: string | undefined;
    let terminal = false;
    let receivedText = false;
    let streamedText = "";
    const fnCalls: { tool: string; arguments: Record<string, unknown> }[] = [];
    const seenSigs = new Set<string>();
    for await (const data of readSse(response.body, options.onStreamActivity)) {
      let chunk: GeminiChunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      throwIfGoogleStreamError("Gemini", chunk.error);
      const thought = thoughtOf(chunk);
      if (thought) options.onReasoning?.(thought);
      captureGeminiSignatures(chunk, options, seenSigs);
      const delta = textOf(chunk);
      if (delta) {
        receivedText = true;
        streamedText += delta;
        yield delta;
      }
      lastEmptyReason = blockedReason(chunk) ?? lastEmptyReason;
      if (chunk.candidates?.[0]?.finishReason) terminal = true;
      // Gemini emits cumulative usageMetadata on most chunks; capture the last and
      // report ONCE after the stream so an accumulating sink can't over-count.
      if (chunk.usageMetadata) lastUsage = chunk.usageMetadata;
      fnCalls.push(...geminiFunctionCallsOf(chunk));
    }
    if (lastEmptyReason) {
      if (receivedText || fnCalls.length) throw new Error(`Gemini response incomplete (${lastEmptyReason.replace(" before any text", "")}).`);
      throw new Error(`Gemini returned no content (${lastEmptyReason}).`);
    }
    if (!terminal && (receivedText || fnCalls.length)) throw new Error("Gemini response incomplete (missing finishReason).");
    const envelope = serializeToolCalls(fnCalls, streamedText);
    if (envelope) yield envelope;
    if (lastUsage) {
      emitGeminiUsage(lastUsage, options);
    }
  },
};
