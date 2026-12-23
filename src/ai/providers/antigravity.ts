import { randomUUID } from "node:crypto";
import type { Credential } from "../../auth";
import type { CallOptions, Message, ProviderAdapter } from "../types";
import { readSse } from "../sse";
import { providerHttpError, ProviderStreamError, fetchWithArtifactFailSafe } from "./errors";
import { serializeToolCalls, sanitizeGeminiToolParameters, sanitizeAntigravityClaudeToolParameters } from "../../agent/tool-schemas";
import { sanitizeJsonStrings } from "../../util/sanitize-json";
import { geminiThinkingConfig, type GeminiThinkingConfig } from "./gemini";
import { saveConfigPatch } from "../../agent/state";

const ANTIGRAVITY_DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const ANTIGRAVITY_SANDBOX_ENDPOINT = "https://daily-cloudcode-pa.sandbox.googleapis.com";


/** Anthropic-style thinking budget for Claude served via CCA. gemini's budget fn
 *  returns undefined for claude ids, which left antigravity Claude with NO thinking
 *  requested (the opus "no reasoning" gap). Mirrors anthropic's effort→budget tiers —
 *  low/medium/high ALL think (reasoning at every level); only an
 *  UNSET effort stays non-thinking. */
function antigravityClaudeThinkingBudget(effort: CallOptions["reasoningEffort"]): number | undefined {
  switch (effort) {
    case "low": return 4000;
    case "medium": return 10000;
    case "high":
    case "xhigh": return 24000;
    case "max": return 32000;
    default: return undefined;
  }
}

const ENDPOINTS = [ANTIGRAVITY_DAILY_ENDPOINT, ANTIGRAVITY_SANDBOX_ENDPOINT] as const;

export function getAntigravityUserAgent(): string {
  const version = process.env.PI_AI_ANTIGRAVITY_VERSION || "2.23.1";
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;
  return `antigravity/hub/${version} ${os}/${arch}`;
}

function antigravityModelId(model: string): string {
  return model.replace(/^antigravity\//, "");
}

/** The thinkingConfig actually requested for an Antigravity turn — Claude-via-CCA uses an
 *  Anthropic-style numeric budget, native Gemini goes through geminiThinkingConfig
 *  (gemini-3.x → thinkingLevel enum, 2.5/latest → numeric budget; in-name depth markers
 *  like `-high`/`-low` honoured). Centralised so the request builder and the streaming
 *  start-signal stay in agreement. */
function antigravityThinkingConfig(options: CallOptions): GeminiThinkingConfig | undefined {
  const model = antigravityModelId(options.model);
  if (model.toLowerCase().includes("claude")) {
    const budget = antigravityClaudeThinkingBudget(options.reasoningEffort);
    return budget === undefined ? undefined : { includeThoughts: true, thinkingBudget: budget };
  }
  return geminiThinkingConfig(model, options.reasoningEffort);
}

/** True when this turn requested thinking (a thinkingLevel or a positive budget). */
function antigravityThinkingActive(options: CallOptions): boolean {
  const cfg = antigravityThinkingConfig(options);
  return cfg !== undefined && ("thinkingLevel" in cfg || cfg.thinkingBudget > 0);
}

function projectIdFor(credential: Credential): string | undefined {
  if (credential.kind === "oauth" && credential.projectId) return credential.projectId;
  return process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID || undefined;
}

// In-process cache of lazily discovered project ids, keyed by access token so a
// rotated token re-discovers. Persisted to the stored gemini OAuth record too,
// so the next process start skips discovery entirely.
const discoveredProjects = new Map<string, string>();

export interface ResolveProjectOptions {
  discover?: (accessToken: string) => Promise<string>;
  persist?: (projectId: string) => Promise<void>;
  /** Turn abort — threaded into discovery fetches so a stalled loadCodeAssist
   *  can never hang the first OAuth turn forever (round-5 #2). */
  signal?: AbortSignal;
}

/**
 * Resolve the Cloud Code Assist project id for an Antigravity call:
 * stored credential → env → lazy loadCodeAssist/onboardUser discovery.
 * A discovered id is persisted onto the stored gemini OAuth record so users who
 * logged in before discovery existed are healed without re-login.
 */
export async function resolveAntigravityProjectId(
  credential: Credential,
  opts: ResolveProjectOptions = {},
): Promise<string> {
  if (credential.kind !== "oauth") {
    throw new Error("Antigravity provider requires Google/Gemini CLI OAuth credentials. Run `jeo auth login gemini`.");
  }
  const direct = projectIdFor(credential);
  if (direct) return direct;
  const cached = discoveredProjects.get(credential.token);
  if (cached) return cached;

  const discover = opts.discover ?? (async (token: string) => {
    const { discoverGoogleProjectId, ANTIGRAVITY_DISCOVERY_METADATA } = await import("../../auth/flows/google-project");
    // This function's SOLE callers are fetchAntigravity/ccaTurn — every discovery
    // it performs exists to serve an Antigravity/Cloud-Code-Assist turn, so it must
    // ALWAYS identify itself to Google as Antigravity (metadata + User-Agent),
    // regardless of which OAuth STORAGE SLOT the token came from (a dedicated
    // antigravity login vs a plain gemini-cli token used as fallback — the common
    // case for users who only ran `jeo auth login gemini`, the documented default).
    // Previously this branched on `credential.provider === "antigravity"` and sent
    // gemini-cli identity (User-Agent `GeminiCLI/…`, metadata `pluginType: GEMINI`)
    // for the fallback case. Root-caused live: Google's `loadCodeAssist` now REJECTS
    // that identity for gemini-cli-individual accounts it has migrated to Antigravity
    // (`ineligibleTiers[].reasonCode: "UNSUPPORTED_CLIENT"`, message "please migrate
    // to the Antigravity suite of products") — the response omits `currentTier`/
    // `cloudaicompanionProject` entirely, so discovery falls through into onboarding,
    // which then fails after 5 polls with "did not return a provisioned project id"
    // even though the SAME account resolves its EXISTING project instantly (0 polls)
    // once the request honestly identifies as Antigravity. This was the actual
    // observed "stops/hangs on Antigravity Gemini" symptom for any account without a
    // dedicated antigravity OAuth login: a deterministic, fast-failing (not literally
    // infinite) but 100%-reproducible discovery break, not a timeout/network hang.
    return discoverGoogleProjectId(token, {
      metadata: { ...ANTIGRAVITY_DISCOVERY_METADATA },
      extraHeaders: { "User-Agent": getAntigravityUserAgent() },
      alwaysOnboard: true,
      signal: opts.signal,
    });
  });
  let projectId: string;
  try {
    projectId = await discover(credential.token);
  } catch (err) {
    throw new Error(
      `Antigravity project auto-discovery failed: ${(err as Error)?.message ?? err}. ` +
      "Set GOOGLE_CLOUD_PROJECT(_ID) or re-run `jeo auth login gemini`.",
    );
  }
  discoveredProjects.set(credential.token, projectId);

  const persist = opts.persist ?? (async (id: string) => {
    const owner = credential.provider === "antigravity" ? "antigravity" : "gemini";
    await saveConfigPatch(raw => {
      const stored = raw.oauth?.[owner];
      if (!stored || typeof stored === "string" || stored.access !== credential.token || stored.projectId) return {};
      return { oauth: { ...raw.oauth, [owner]: { ...stored, projectId: id } } };
    });
  });
  try {
    await persist(projectId);
  } catch {
    // Persistence is best-effort; the in-process cache still serves this session.
  }
  return projectId;
}

export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

type CcaPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { id?: string; name: string; args?: Record<string, unknown> }; thoughtSignature?: string }
  | { functionResponse: { id?: string; name: string; response: Record<string, unknown> } };

// Google Antigravity (Gemini 2.5 / 3+) strictly requires thoughtSignature on functionCall parts
// in multi-turn tool calling (HTTP 400 "Function call is missing a thought_signature in functionCall parts").
// Claude served via Cloud Code Assist also translates functionCall/functionResponse to Anthropic
// tool_use/tool_result and requires matching `id` fields on both.
// When a same-model signature is captured, replay it on the first functionCall;
// otherwise, supply the official Google sentinel SKIP_THOUGHT_SIGNATURE to bypass strict validation.
function antigravityContents(messages: Message[], options?: CallOptions, stripArtifacts = false): { role: "user" | "model"; parts: CcaPart[] }[] {
  const targetModel = options?.model ? antigravityModelId(options.model) : undefined;
  const isClaude = targetModel ? targetModel.toLowerCase().includes("claude") : false;
  const nonSystem = messages.filter(m => m.role !== "system");
  const contents: { role: "user" | "model"; parts: CcaPart[] }[] = [];
  nonSystem.forEach((m, i) => {
    const role = m.role === "assistant" ? "model" : "user";
    let parts: CcaPart[];
    if (m.role === "assistant" && m.toolUse?.length) {
      const authenticSig = stripArtifacts ? undefined : (
        m.reasoningArtifacts?.find(a =>
          (a.provider === "antigravity" || a.provider === "gemini") &&
          (!targetModel || antigravityModelId(a.model) === targetModel) &&
          !!a.thoughtSignature
        )?.thoughtSignature
      );
      const sig = authenticSig || SKIP_THOUGHT_SIGNATURE;
      parts = m.toolUse.map((tu, idx) => {
        const p: CcaPart = {
          functionCall: {
            ...(tu.id ? { id: tu.id } : {}),
            name: tu.tool,
            args: tu.arguments ?? {},
          },
        };
        if (idx === 0) p.thoughtSignature = sig;
        return p;
      });
    } else if (
      m.role === "user" &&
      m.toolResults?.length &&
      i > 0 &&
      nonSystem[i - 1].role === "assistant" &&
      nonSystem[i - 1].toolUse?.length
    ) {
      const prevToolUse = nonSystem[i - 1].toolUse ?? [];
      parts = m.toolResults.map(tr => ({
        functionResponse: {
          ...(tr.id ? { id: tr.id } : {}),
          name: prevToolUse.find(tu => tu.id === tr.id)?.tool ?? "tool",
          response: { output: tr.output },
        },
      }));
      for (const img of m.images ?? []) {
        parts.push({ inlineData: { mimeType: img.mediaType, data: img.data } });
      }
      if (m.toolResultExtra) parts.push({ text: m.toolResultExtra });
    } else {
      const imgParts: CcaPart[] = m.images?.map(img => ({ inlineData: { mimeType: img.mediaType, data: img.data } })) ?? [];
      parts = m.content
        ? [...imgParts, { text: m.content }]
        : (imgParts.length > 0 ? imgParts : [{ text: isClaude ? " " : m.content }]);
    }
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts });
  });
  return contents;
}

function sessionId(messages: Message[]): string {
  const first = messages.find(m => m.role === "user")?.content ?? `${Date.now()}`;
  let hash = 0n;
  for (const ch of new TextEncoder().encode(first)) hash = (hash * 131n + BigInt(ch)) & ((1n << 63n) - 1n);
  return `-${hash.toString()}`;
}

export function antigravityRequest(messages: Message[], options: CallOptions, credential: Credential, endpoint = ANTIGRAVITY_DAILY_ENDPOINT, projectId?: string, stripArtifacts = false): { url: string; headers: Record<string, string>; body: string } {
  if (credential.kind !== "oauth") throw new Error("Antigravity provider requires Google/Gemini CLI OAuth credentials.");
  const project = projectId ?? projectIdFor(credential);
  if (!project) {
    throw new Error(
      "Antigravity needs a Google Cloud projectId and auto-discovery has not run yet. " +
      "Set GOOGLE_CLOUD_PROJECT(_ID) or re-run `jeo auth login gemini`.",
    );
  }
  const model = antigravityModelId(options.model);
  const systemPrompt = options.systemPrompt ?? messages.find(m => m.role === "system")?.content;
  const generationConfig: Record<string, unknown> = {};
  if (options.temperature !== undefined) generationConfig.temperature = options.temperature;
  const isClaude = model.toLowerCase().includes("claude");
  // Upstream Antigravity strips maxOutputTokens for non-Claude models; do the same.
  if (isClaude) generationConfig.maxOutputTokens = options.maxTokens ?? 4000;
  // Apply the thinking config. CCA emits `thought` parts ONLY when thinkingConfig has
  // includeThoughts set. Gemini scales via geminiThinkingConfig (level enum on 3.x,
  // numeric budget otherwise); Claude-via-CCA needs an Anthropic-style budget (gemini's
  // fn returns undefined for claude) PLUS the interleaved-thinking beta header below —
  // without both, antigravity Claude (e.g. opus) never streamed reasoning while native
  // sonnet did.
  const agThinking = antigravityThinkingConfig(options);
  const claudeThinkingOn = isClaude && agThinking !== undefined;
  if (agThinking !== undefined) {
    generationConfig.thinkingConfig = agThinking;
    // Claude (via CCA) enforces max_tokens > thinking.budget_tokens — bump the output cap
    // above the budget (mirrors the native Anthropic provider) or CCA returns HTTP 400.
    if (claudeThinkingOn && "thinkingBudget" in agThinking) {
      generationConfig.maxOutputTokens = Math.max((options.maxTokens ?? 4000), agThinking.thinkingBudget + 1024);
    }
  }

  const request: Record<string, unknown> = {
    contents: antigravityContents(messages, options, stripArtifacts),
    sessionId: sessionId(messages),
  };
  if (systemPrompt) request.systemInstruction = { parts: [{ text: systemPrompt }] };
  if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig;
  if (options.tools?.length) {
    // NATIVE tool-calling: Gemini functionDeclarations through the CCA proxy. AUTO mode
    // keeps prose answers + the `done` tool both reachable.
    const sanitizeParameters = isClaude ? sanitizeAntigravityClaudeToolParameters : sanitizeGeminiToolParameters;
    request.tools = [{ functionDeclarations: options.tools.map(t => ({ name: t.name, description: t.description, parameters: sanitizeParameters(t.parameters) })) }];
    request.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
  }

  const body = JSON.stringify(sanitizeJsonStrings({
    project,
    model,
    request,
    requestType: "agent",
    userAgent: "antigravity",
    requestId: `agent-${randomUUID()}`,
  }));
  return {
    url: `${endpoint}/v1internal:streamGenerateContent?alt=sse`,
    headers: {
      authorization: `Bearer ${credential.token}`,
      "content-type": "application/json",
      accept: "text/event-stream",
      "User-Agent": getAntigravityUserAgent(),
      // Claude reasoning over CCA requires the Anthropic interleaved-thinking beta.
      ...(claudeThinkingOn ? { "anthropic-beta": "interleaved-thinking-2025-05-14" } : {}),
    },
    body,
  };
}

type CcaUsage = { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number };
function emitCcaUsage(usage: CcaUsage, options: { onUsage?: (u: { inputTokens?: number; outputTokens?: number }) => void; onUsageSnapshot?: (u: { inputUncachedTokens?: number; cacheReadTokens?: number; outputTokens?: number; reasoningTokens?: number }) => void }): void {
  const cached = usage.cachedContentTokenCount;
  const inputUncachedTokens = usage.promptTokenCount !== undefined ? Math.max(0, usage.promptTokenCount - (cached ?? 0)) : undefined;
  const outputTokens = usage.candidatesTokenCount;
  const reasoningTokens = usage.thoughtsTokenCount;
  options.onUsage?.({ inputTokens: usage.promptTokenCount, outputTokens: (outputTokens ?? 0) + (reasoningTokens ?? 0) });
  options.onUsageSnapshot?.({
    ...(inputUncachedTokens !== undefined ? { inputUncachedTokens } : {}),
    ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  });
}
interface CcaChunk {
  response?: {
    candidates?: { content?: { parts?: { text?: string; thought?: boolean; thoughtSignature?: string; thought_signature?: string; functionCall?: { name?: string; args?: Record<string, unknown> } }[] }; finishReason?: string }[];
    usageMetadata?: CcaUsage;
  };
  /** A `google.rpc.Status`-shaped in-band error line, sibling of `response` — see
   *  `gemini.ts`'s identical field for the full rationale (silently swallowed here
   *  before this fix, which for a turn that had already streamed some text meant an
   *  early, error-free, TRUNCATED stop: "안티그라비티 모델이 중간에 멈추는" report). */
  error?: { code?: number; message?: string; status?: string };
}
/** Throw a {@link ProviderStreamError} for an in-band error line — no-op when absent. */
function throwIfGoogleStreamError(chunk: CcaChunk): void {
  const err = chunk.error;
  if (!err) return;
  throw new ProviderStreamError("Antigravity", err.message ?? "unknown error", err.status, err.code);
}
/** When Antigravity (Cloud Code Assist) returns HTTP 200 with no text, surface the
 *  real cause (safety block / RECITATION / etc.) instead of a silent, reason-free
 *  empty response — mirrors gemini.ts's `blockedReason` (same message wording, so
 *  `defaultRetryable`'s "returned no content" transient-empty-200 branch and
 *  `isRefusalError`'s `finishReason=` matcher both apply consistently). */
function finishReasonOf(chunk: CcaChunk): string | undefined {
  const finish = chunk.response?.candidates?.[0]?.finishReason;
  if (finish && finish !== "STOP") return `finishReason=${finish}`;
  return undefined;
}

function textOf(chunk: CcaChunk): string {
  return chunk.response?.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text ?? "").join("") ?? "";
}

/** Native thinking text (`thought` parts) — kept separate so it never pollutes the JSON tool call. */
function thoughtOf(chunk: CcaChunk): string {
  return chunk.response?.candidates?.[0]?.content?.parts?.filter(p => p.thought).map(p => p.text ?? "").join("") ?? "";
}

/** Native Gemini functionCall parts (Cloud Code Assist) → {tool, arguments}. */
function functionCallsOf(chunk: CcaChunk): { tool: string; arguments: Record<string, unknown> }[] {
  const parts = chunk.response?.candidates?.[0]?.content?.parts ?? [];
  const out: { tool: string; arguments: Record<string, unknown> }[] = [];
  for (const p of parts) {
    if (p.functionCall && typeof p.functionCall.name === "string") {
      out.push({ tool: p.functionCall.name, arguments: (p.functionCall.args ?? {}) as Record<string, unknown> });
    }
  }
  return out;
}

/** Emit each NEW thoughtSignature seen on this chunk's parts as a replay artifact (Gemini
 *  binds it to the functionCall part — replayed to keep cross-step thought context). `seen`
 *  dedups across the streamed chunks of one turn. */
function captureAntigravitySignatures(chunk: CcaChunk, options: CallOptions, seen: Set<string>): void {
  for (const p of chunk.response?.candidates?.[0]?.content?.parts ?? []) {
    const sig = p.thoughtSignature ?? p.thought_signature;
    if (sig && typeof sig === "string" && !seen.has(sig)) {
      seen.add(sig);
      options.onReasoningArtifact?.({ provider: "antigravity", model: options.model, thoughtSignature: sig });
    }
  }
}

async function fetchAntigravity(messages: Message[], options: CallOptions, credential: Credential, stripArtifacts = false): Promise<Response> {
  // Resolve the project id up front: stored credential → env → lazy
  // loadCodeAssist/onboardUser discovery (persisted for future sessions).
  const projectId = await resolveAntigravityProjectId(credential, { signal: options.signal });
  for (let i = 0; i < ENDPOINTS.length; i++) {
    const { url, headers, body } = antigravityRequest(messages, options, credential, ENDPOINTS[i]!, projectId, stripArtifacts);
    const res = await fetch(url, { method: "POST", headers, body, signal: options.signal });
    if (res.ok) return res;
    if ((res.status === 404 || res.status === 503) && i < ENDPOINTS.length - 1) {
      await res.body?.cancel().catch(() => {});
      continue;
    }
    return res;
  }
  throw new Error("No Antigravity endpoints configured.");
}

async function fetchAntigravityFailSafe(messages: Message[], options: CallOptions, credential: Credential): Promise<Response> {
  const response = await fetchWithArtifactFailSafe(
    strip => fetchAntigravity(messages, options, credential, strip),
    (status, body) => status === 400 && /thoughtsignature|thought_signature|functioncall|function_call|signature/i.test(body),
  );
  if (!response.ok) throw await providerHttpError("Antigravity", response);
  return response;
}

function hasValidToolEnvelopeText(text: string, fnCallCount: number, reason: string | undefined): boolean {
  if (fnCallCount > 0 || (reason !== undefined && reason !== "finishReason=MALFORMED_FUNCTION_CALL")) return false;
  let body = text.trim();
  const fenced = /^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?```$/.exec(body);
  if (fenced) body = fenced[1]!.trim();
  if (!body.startsWith("{") || !body.endsWith("}")) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const obj = parsed as { tool?: unknown; tools?: unknown };
  if (typeof obj.tool === "string" && obj.tool.trim().length > 0) return true;
  return (
    Array.isArray(obj.tools) &&
    obj.tools.length > 0 &&
    obj.tools.every(
      item =>
        !!item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        typeof (item as { tool?: unknown }).tool === "string" &&
        (item as { tool: string }).tool.trim().length > 0,
    )
  );
}

export const antigravityAdapter: ProviderAdapter = {
  name: "antigravity",
  supportsNativeTools: true,
  async call(messages, options, credential) {
    const response = await fetchAntigravityFailSafe(messages, options, credential);
    if (!response.body) return "";
    let out = "";
    let usage: CcaUsage | undefined;
    let lastEmptyReason: string | undefined;
    let terminal = false;
    const fnCalls: { tool: string; arguments: Record<string, unknown> }[] = [];
    const seenSignatures = new Set<string>();
    for await (const data of readSse(response.body)) {
      let chunk: CcaChunk;
      try { chunk = JSON.parse(data); } catch { continue; }
      throwIfGoogleStreamError(chunk);
      captureAntigravitySignatures(chunk, options, seenSignatures);
      const thought = thoughtOf(chunk);
      if (thought) options.onReasoning?.(thought);
      const delta = textOf(chunk);
      if (delta) out += delta;
      lastEmptyReason = finishReasonOf(chunk) ?? lastEmptyReason;
      if (chunk.response?.candidates?.[0]?.finishReason) terminal = true;
      fnCalls.push(...functionCallsOf(chunk));
      if (chunk.response?.usageMetadata) usage = chunk.response.usageMetadata;
    }
    if (usage) emitCcaUsage(usage, options);
    if (lastEmptyReason && (out || fnCalls.length) && !hasValidToolEnvelopeText(out, fnCalls.length, lastEmptyReason)) {
      throw new Error(`Antigravity Cloud Code Assist response incomplete (${lastEmptyReason}).`);
    }
    if (!terminal && (out || fnCalls.length) && !hasValidToolEnvelopeText(out, fnCalls.length, lastEmptyReason)) {
      const snippet = out.trim().slice(0, 200);
      throw new Error(`Antigravity Cloud Code Assist response incomplete (missing finishReason)${snippet ? `: ${snippet}` : "."}`);
    }
    // Prefer a native tool call (re-serialized to canonical JSON) over any stray text.
    const envelope = serializeToolCalls(fnCalls, out);
    if (envelope) return envelope;
    if (!out) throw new Error(`Antigravity Cloud Code Assist returned no content${lastEmptyReason ? ` (${lastEmptyReason})` : ""}.`);
    return out;
  },
  async *stream(messages, options, credential) {
    const response = await fetchAntigravityFailSafe(messages, options, credential);
    if (!response.body) return;
    // Signal the thinking phase up front (parity with anthropic's content_block_start) so the
    // UI shows it even before/without `thought` parts — otherwise reasoning looked dead here.
    if (antigravityThinkingActive(options)) options.onReasoningStart?.();
    let yielded = false;
    let out = "";
    let usage: CcaUsage | undefined;
    let lastEmptyReason: string | undefined;
    let terminal = false;
    const fnCalls: { tool: string; arguments: Record<string, unknown> }[] = [];
    const seenSignatures = new Set<string>();
    for await (const data of readSse(response.body, options.onStreamActivity)) {
      let chunk: CcaChunk;
      try { chunk = JSON.parse(data); } catch { continue; }
      throwIfGoogleStreamError(chunk);
      captureAntigravitySignatures(chunk, options, seenSignatures);
      const thought = thoughtOf(chunk);
      if (thought) options.onReasoning?.(thought);
      const delta = textOf(chunk);
      if (delta) { out += delta; yielded = true; yield delta; }
      lastEmptyReason = finishReasonOf(chunk) ?? lastEmptyReason;
      if (chunk.response?.candidates?.[0]?.finishReason) terminal = true;
      fnCalls.push(...functionCallsOf(chunk));
      if (chunk.response?.usageMetadata) usage = chunk.response.usageMetadata;
    }
    if (usage) emitCcaUsage(usage, options);
    if (lastEmptyReason && (yielded || fnCalls.length) && !hasValidToolEnvelopeText(out, fnCalls.length, lastEmptyReason)) {
      throw new Error(`Antigravity Cloud Code Assist response incomplete (${lastEmptyReason}).`);
    }
    if (!terminal && (yielded || fnCalls.length) && !hasValidToolEnvelopeText(out, fnCalls.length, lastEmptyReason)) {
      const snippet = out.trim().slice(0, 200);
      throw new Error(`Antigravity Cloud Code Assist response incomplete (missing finishReason)${snippet ? `: ${snippet}` : "."}`);
    }
    // Native tool calls have no text deltas — yield the re-serialized envelope once at end.
    const envelope = serializeToolCalls(fnCalls, out);
    if (envelope) { yielded = true; yield envelope; }
    if (!yielded) throw new Error(`Antigravity Cloud Code Assist returned no content${lastEmptyReason ? ` (${lastEmptyReason})` : ""}.`);
  },
};
