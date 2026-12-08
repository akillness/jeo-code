/**
 * Live model discovery — query a provider's `models` endpoint with the resolved
 * credential (OAuth bearer or API key) and return the model ids the account can
 * actually use. This powers the TUI `/model` and `/provider` flows, so users
 * pick from the real, logged-in catalog instead of a static alias guess.
 *
 * Network access is injectable (`fetchImpl`) and every call is timeout-bounded so
 * the TUI never hangs; failures degrade to a tagged result, never a throw.
 */
import { readGlobalConfig, type Config } from "../agent/state";
import { resolveCredential, type AuthProvider, type Credential } from "../auth";
import { listAgyModels } from "../agent/antigravity-cli";
import type { ProviderName } from "./types";
import { allProviderNames } from "./provider-status";
import {
  catalogByProvider,
  normalizeThinkingLevels,
  recordLiveCodexModels,
  recordLiveKimiCodeModels,
  recordLiveProviderModels,
  registerLiveModelMetadata,
  setOpenAIOauthAccountScope,
  setAntigravityAccountScope,
  setKimiAccountScope,
  THINK_LEVELS,
  type LiveModelMetadata,
} from "./model-catalog";
import { extractChatgptAccountId } from "./providers/openai-responses";
import { getStoredOAuth } from "../auth/storage";
import { openaiCompatDef } from "./providers/openai-compatible-catalog";
import { antigravityAccountScope, kimiOauthAccountScope, openAIOauthAccountScope } from "./model-cache";
import { getAntigravityUserAgent, resolveAntigravityProjectId } from "./providers/antigravity";
import { discoverGoogleProjectId, ANTIGRAVITY_DISCOVERY_METADATA } from "../auth/flows/google-project";
import { getKimiCommonHeaders } from "../auth/flows/kimi";
import { customProviderDef, resolveCustomApiKey } from "./providers/custom-providers";
export interface ProviderModelsResult {
  provider: ProviderName;
  /** Discovered model ids (provider-qualified where the router expects it). */
  models: string[];
  ok: boolean;
  /** How the request authenticated (for display). */
  source: "oauth" | "api_key" | "keyless" | "cli_session" | "none";
  /** Opaque OAuth account scope for account-specific cache rows. */
  accountId?: string;
  /** Actual custom endpoint queried, for endpoint-scoped persistent caches. */
  baseUrl?: string;
  /** Present on failure: a short, human-readable reason. */
  error?: string;
  /** True when the live endpoint was unusable and ids came from the static catalog. */
  fallback?: boolean;
  /** Display names from the same live response, keyed by callable model id. */
  displayNames?: Record<string, string>;
  /** Per-model capability metadata extracted from the live response (effort levels, token limits). */
  metadata?: Record<string, LiveModelMetadata>;
}

export interface DiscoveryOptions {
  baseUrl?: string;
  /** Injectable fetch (tests). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout; default 5000ms. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Working directory and executable override for the externally managed agy CLI. */
  cwd?: string;
  executable?: string;
  /** Cap returned ids; OpenAI and Antigravity default to the full account list. */
  limit?: number;
  /** Config snapshot used for provider base URLs. */
  config?: Config;
  /**
   * Narrowly scoped for the post-login report (`jeo auth login openai`): keep
   * the just-stored OAuth credential even when an unrelated `providers.openai`
   * API key is also configured, so the report reflects the account that was
   * JUST logged in rather than silently swapping to the API key. Does not
   * change single-provider discovery's API-key preference. `discoverModels`
   * queries both OpenAI catalogs when both credentials are configured.
   */
  preferOAuth?: boolean;
  /**
   * Query the ChatGPT Codex OAuth catalog even when a custom OpenAI base URL
   * (config `openaiBaseUrl` or `OPENAI_BASE_URL`) is configured. A stored
   * subscription is an independent catalog that lives at ChatGPT, never at
   * the proxy — without this, a proxy-configured machine silently drops the
   * OAuth credential, probes the proxy keyless, and surfaces zero models
   * despite a valid login. Implies `preferOAuth` for OpenAI. Used by
   * `discoverModels`' second pass and the post-login report; has no effect
   * on other providers.
   */
  codexCatalog?: boolean;
}

const DEFAULT_TIMEOUT = 5000;
const DEFAULT_LIMIT = 100;
// The Codex models endpoint REQUIRES `client_version` (HTTP 400 without it) and
// GATES the list by it — old versions get `{"models":[]}`. Keep this high enough
// to receive the full current list (verified live 2026-06-12: 0.46→[], 0.99→gpt-5.4,
// 1.0/2.0→full gpt-5.5 set). On drift the catalog fallback keeps Codex usable.
const CODEX_CLIENT_VERSION = "2.0.0";
export const CODEX_MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`;
const ANTIGRAVITY_MODELS_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";

function anthropicHeaders(cred: Credential): Record<string, string> {
  if (cred.kind === "oauth") {
    // NOTE: The oauth-2025-04-20 beta is for the messages endpoint, not the models endpoint.
    // The models endpoint does not support this beta, so we omit it here to avoid
    // potential 400/403 errors. The fallback to catalog ensures Anthropic models
    // are always available even if the live endpoint fails.
    return { authorization: `Bearer ${cred.token}`, "anthropic-version": "2023-06-01" };
  }
  if (cred.kind === "api_key") {
    return { "x-api-key": cred.token, "anthropic-version": "2023-06-01" };
  }
  return {};
}

function authProviderFor(provider: ProviderName): AuthProvider | undefined {
  // Local providers (ollama/lmstudio/llama-cpp) are keyless and do not resolve through the
  // auth core. API-key providers (incl. xai/kimi) DO — so discovery sends their key.
  if (provider === "ollama" || provider === "lmstudio" || provider === "llama-cpp") return undefined;
  // A user-registered custom provider id is not in the `AuthProvider` literal union,
  // but `withEnvOverlay` publishes its key into the SAME `config.providers` map that
  // `resolveCredential` reads — so the lookup is keyed identically. Same cast the
  // model-manager's generic credential path already makes.
  return provider as AuthProvider;
}

/** Build the discovery request (url + headers) for a provider/credential. */
export function discoveryRequest(
  provider: ProviderName,
  cred: Credential | undefined,
  baseUrl?: string,
  oauthAccountId?: string,
  opts?: { forceCodexCatalog?: boolean },
): { url: string; headers: Record<string, string>; method?: "GET" | "POST"; body?: string } {
  // Catalog-driven compat providers: OpenAI `${base}/models` (Bearer) or Anthropic
  // `${base}/v1/models` (x-api-key). Both return { data: [{ id }] }.
  const compat = openaiCompatDef(provider);
  if (compat) {
    const base = (baseUrl ?? compat.baseUrl).replace(/\/$/, "");
    const token = cred?.kind === "api_key" || cred?.kind === "oauth" ? cred.token : "";
    if (compat.protocol === "anthropic") {
      return { url: `${base}/v1/models`, headers: { "anthropic-version": "2023-06-01", ...(token ? { "x-api-key": token } : {}) } };
    }
    return { url: `${base}/models`, headers: token ? { Authorization: `Bearer ${token}` } : {} };
  }
  switch (provider) {
    case "anthropic":
      return { url: "https://api.anthropic.com/v1/models", headers: anthropicHeaders(cred!) };
    case "openai": {
      const token = cred?.kind === "oauth" || cred?.kind === "api_key" ? cred.token : "";
      if (cred?.kind === "oauth" && (opts?.forceCodexCatalog || (!baseUrl && !process.env.OPENAI_BASE_URL))) {
        const accountId = extractChatgptAccountId(token) || oauthAccountId;
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          "OpenAI-Beta": "responses=experimental",
          originator: "codex_cli_rs",
        };
        if (accountId) headers["chatgpt-account-id"] = accountId;
        return { url: CODEX_MODELS_URL, headers };
      }
      const base = (baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
      return { url: `${base}/models`, headers: token ? { Authorization: `Bearer ${token}` } : {} };
    }
    case "gemini": {
      const oauth = cred?.kind === "oauth" ? cred.token : undefined;
      const apiKey = cred?.kind === "api_key" ? cred.token : undefined;
      // pageSize=1000: the DEFAULT page is 50 models WITH a nextPageToken — the
      // single-shot fetch silently dropped everything past page 1 (verified live:
      // 50+token vs 55 total). listProviderModels also follows nextPageToken.
      const url = oauth
        ? "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000"
        : `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${apiKey ?? ""}`;
      return { url, headers: oauth ? { authorization: `Bearer ${oauth}` } : {} };
    }
    case "antigravity": {
      const token = cred?.kind === "oauth" ? cred.token : "";
      return {
        url: ANTIGRAVITY_MODELS_URL,
        headers: token ? { authorization: `Bearer ${token}`, "content-type": "application/json", "User-Agent": getAntigravityUserAgent() } : {},
        method: "POST",
        body: JSON.stringify(cred?.kind === "oauth" && cred.projectId ? { project: cred.projectId } : {}),
      };
    }
    case "ollama": {
      const base = (baseUrl ?? "http://localhost:11434").replace(/\/$/, "");
      return { url: `${base}/api/tags`, headers: {} };
    }
    case "lmstudio": {
      const base = (baseUrl ?? "http://localhost:1234/v1").replace(/\/$/, "");
      return { url: `${base}/models`, headers: {} };
    }
    case "llama-cpp": {
      const rawBase = (baseUrl ?? process.env.LLAMA_CPP_BASE_URL ?? "http://localhost:8080/v1").replace(/\/+$/, "");
      const base = rawBase.endsWith("/v1") ? rawBase : `${rawBase}/v1`;
      const token = cred?.kind === "api_key" ? cred.token : (process.env.LLAMA_CPP_API_KEY?.trim() ?? "");
      return { url: `${base}/models`, headers: token ? { Authorization: `Bearer ${token}` } : {} };
    }
    case "xai": {
      const token = cred?.kind === "api_key" ? cred.token : "";
      return { url: "https://api.x.ai/v1/models", headers: token ? { Authorization: `Bearer ${token}` } : {} };
    }
    case "kimi": {
      if (baseUrl) {
        const token = cred?.kind === "api_key" ? cred.token : "";
        return { url: `${baseUrl.replace(/\/+$/, "")}/models`, headers: token ? { Authorization: `Bearer ${token}` } : {} };
      }
      if (cred?.kind === "oauth") {
        return {
          url: "https://api.kimi.com/coding/v1/models",
          headers: {
            ...getKimiCommonHeaders(),
            Authorization: `Bearer ${cred.token}`,
          },
        };
      }
      const token = cred?.kind === "api_key" ? cred.token : "";
      return { url: "https://api.moonshot.ai/v1/models", headers: token ? { Authorization: `Bearer ${token}` } : {} };
    }
  }
  // Unreachable: every ProviderName is a switch case or catalog-handled above.
  throw new Error(`discoveryRequest: unhandled provider '${provider}'`);
}

/**
 * OpenAI `/v1/models` lists every model family — embeddings, audio/tts, image, moderation,
 * realtime — jeo uses chat/completions and Responses. Drop the families that cannot serve a
 * chat turn so pickers never offer a model that fails at call time.
 */
function isOpenAiChatModel(id: string): boolean {
  return !/(^|[-/])(text-embedding|embedding|tts|whisper|dall-e|moderation|omni-moderation|davinci|babbage|computer-use|realtime|audio|image|sora|transcribe|instruct)([-/]|$)/i.test(id)
    && !/^codex([-/]|$)/i.test(id);
}

/**
 * Gemini exposes generateContent for image/tts/embedding variants too, but those emit
 * audio/image/vectors — not a usable text turn for a coding chat. Drop them by family.
 */
function isGeminiChatModel(id: string): boolean {
  return !/(^|[-/])(embedding|aqa|tts|image|imagen|veo|lyria|nano-banana|deep-research|computer-use|antigravity)([-/]|$)/i.test(id);
}

type CodexReasoningLevelRow = string | { effort?: string; description?: string };
type CodexModelRow = {
  slug?: string;
  id?: string;
  visibility?: string;
  supported_in_api?: boolean;
  priority?: number;
  supported_reasoning_levels?: CodexReasoningLevelRow[];
  context_window?: number;
};
type AntigravityModelRow = { slug?: string; id?: string; name?: string; displayName?: string; isInternal?: boolean; model?: string };

/** Extract per-model capability metadata (supported thinking/effort levels and
 *  token limits) from a live provider `/models` response body when the provider
 *  exposes it (Anthropic `capabilities.effort`, OpenAI Codex
 *  `supported_reasoning_levels`, OpenRouter `reasoning.supported_efforts`,
 *  Gemini token limits). Pure and side-effect free. */
export function parseModelsMetadata(provider: ProviderName, body: unknown): Record<string, LiveModelMetadata> {
  const out: Record<string, LiveModelMetadata> = {};
  if (!body || typeof body !== "object") return out;

  if (provider === "anthropic") {
    const rows = (body as { data?: unknown }).data;
    if (!Array.isArray(rows)) return out;
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const row = raw as {
        id?: unknown;
        max_input_tokens?: unknown;
        max_tokens?: unknown;
        capabilities?: {
          effort?: Record<string, unknown> & { supported?: unknown };
          thinking?: { supported?: unknown };
        };
      };
      if (typeof row.id !== "string" || !row.id.trim()) continue;
      const id = row.id.trim();
      const entry: LiveModelMetadata = { source: "provider" };
      const effort = row.capabilities?.effort;
      if (effort && typeof effort === "object") {
        if (effort.supported === true) {
          const levels: string[] = [];
          for (const lvl of THINK_LEVELS) {
            const cap = effort[lvl];
            if (cap && typeof cap === "object" && (cap as { supported?: unknown }).supported === true) {
              levels.push(lvl);
            }
          }
          if (levels.length > 0) entry.thinking = normalizeThinkingLevels(levels);
        } else if (effort.supported === false && row.capabilities?.thinking?.supported === false) {
          entry.thinking = [];
        }
      }
      if (typeof row.max_input_tokens === "number" && row.max_input_tokens > 0) {
        entry.contextTokens = row.max_input_tokens;
      }
      if (typeof row.max_tokens === "number" && row.max_tokens > 0) {
        entry.maxOutputTokens = row.max_tokens;
      }
      if (entry.thinking !== undefined || entry.contextTokens !== undefined || entry.maxOutputTokens !== undefined) {
        out[id] = entry;
      }
    }
    return out;
  }

  if (provider === "openai") {
    const models = (body as { models?: unknown }).models;
    if (!Array.isArray(models)) return out;
    for (const raw of models) {
      if (!raw || typeof raw !== "object") continue;
      const row = raw as CodexModelRow;
      const id = (row.slug ?? row.id ?? "").trim();
      if (!id) continue;
      const entry: LiveModelMetadata = { source: "provider" };
      if (Array.isArray(row.supported_reasoning_levels)) {
        const rawEfforts = row.supported_reasoning_levels
          .map(item => (typeof item === "string" ? item : item?.effort ?? ""))
          .filter(Boolean);
        entry.thinking = normalizeThinkingLevels(rawEfforts);
      }
      if (typeof row.context_window === "number" && row.context_window > 0) {
        entry.contextTokens = row.context_window;
      }
      if (entry.thinking !== undefined || entry.contextTokens !== undefined) {
        out[id] = entry;
      }
    }
    return out;
  }

  if (provider === "openrouter") {
    const rows = (body as { data?: unknown }).data;
    if (!Array.isArray(rows)) return out;
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const row = raw as {
        id?: unknown;
        context_length?: unknown;
        top_provider?: { max_completion_tokens?: unknown };
        reasoning?: { supported_efforts?: unknown };
      };
      if (typeof row.id !== "string" || !row.id.trim()) continue;
      const id = `openrouter/${row.id.trim()}`;
      const entry: LiveModelMetadata = { source: "provider" };
      if (Array.isArray(row.reasoning?.supported_efforts)) {
        const rawEfforts = row.reasoning.supported_efforts.filter((v): v is string => typeof v === "string");
        const normalized = normalizeThinkingLevels(rawEfforts);
        if (normalized.length > 0) entry.thinking = normalized;
      }
      if (typeof row.context_length === "number" && row.context_length > 0) {
        entry.contextTokens = row.context_length;
      }
      const maxOut = row.top_provider?.max_completion_tokens;
      if (typeof maxOut === "number" && maxOut > 0) {
        entry.maxOutputTokens = maxOut;
      }
      if (entry.thinking !== undefined || entry.contextTokens !== undefined || entry.maxOutputTokens !== undefined) {
        out[id] = entry;
      }
    }
    return out;
  }

  if (provider === "gemini") {
    const rows = (body as { models?: unknown }).models;
    if (!Array.isArray(rows)) return out;
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const row = raw as {
        name?: unknown;
        inputTokenLimit?: unknown;
        outputTokenLimit?: unknown;
        thinking?: unknown;
      };
      if (typeof row.name !== "string" || !row.name.trim()) continue;
      const id = row.name.trim().replace(/^models\//, "");
      const entry: LiveModelMetadata = { source: "provider" };
      if (row.thinking === false) entry.thinking = [];
      if (typeof row.inputTokenLimit === "number" && row.inputTokenLimit > 0) {
        entry.contextTokens = row.inputTokenLimit;
      }
      if (typeof row.outputTokenLimit === "number" && row.outputTokenLimit > 0) {
        entry.maxOutputTokens = row.outputTokenLimit;
      }
      if (entry.thinking !== undefined || entry.contextTokens !== undefined || entry.maxOutputTokens !== undefined) {
        out[id] = entry;
      }
    }
    return out;
  }

  return out;
}

function normalizeAntigravityModelId(id: string): string {
  return id.replace(/^models\//, "").replace(/^antigravity\//, "");
}

/** Parse a provider's models response body into normalized, chat-capable model ids. */
export function parseModelsBody(provider: ProviderName, body: unknown, opts: { openaiCompatible?: boolean } = {}): string[] {
  const data = body as {
    data?: { id?: string }[];
    models?: ({ name?: string; supportedGenerationMethods?: string[] } & CodexModelRow)[];
  };
  if (openaiCompatDef(provider)) {
    // Catalog OpenAI-compatible: { data: [{ id }] }. Prefix-qualify so the router
    // maps the id back to this provider (the ids alone don't heuristically route).
    return (data.data ?? []).map(m => (m.id ? `${provider}/${m.id}` : "")).filter(Boolean);
  }
  if (provider === "ollama") {
    return (data.models ?? []).map(m => `ollama/${m.name ?? ""}`).filter(s => s !== "ollama/");
  }
  if (provider === "lmstudio") {
    // LM Studio is OpenAI-compatible: { data: [{ id }] }. Qualify with the routing prefix.
    return (data.data ?? []).map(m => `lmstudio/${m.id ?? ""}`).filter(s => s !== "lmstudio/");
  }
  if (provider === "llama-cpp") {
    return (data.data ?? []).map(m => `llama-cpp/${m.id ?? ""}`).filter(s => s !== "llama-cpp/");
  }
  if (provider === "xai") {
    // xAI is OpenAI-compatible: { data: [{ id }] }. Grok ids route to xai by name, so no prefix.
    return (data.data ?? []).map(m => m.id ?? "").filter(Boolean);
  }
  if (provider === "kimi") {
    // Moonshot is OpenAI-compatible: { data: [{ id }] }. kimi/moonshot ids route by name.
    return (data.data ?? []).map(m => m.id ?? "").filter(Boolean);
  }
  if (provider === "antigravity") {
    // fetchAvailableModels keys the map by the CALLABLE model id (e.g.
    // "gemini-3-flash"); the entry's `model` field is an internal enum
    // (MODEL_PLACEHOLDER_*) and must never be surfaced. The response's OWN
    // metadata decides what to show — no hard-coded model lists:
    // Agent sorts and tiered model ids are complementary chat offerings, not
    // interchangeable allowlists. Include both plus the declared default and
    // named non-recommended chat models; exclude explicit non-chat roles and
    // unnamed unreferenced rows.
    const payload = body as {
      models?: Record<string, AntigravityModelRow> | AntigravityModelRow[];
      agentModelSorts?: { groups?: { modelIds?: string[] }[] }[];
      tieredModelIds?: Record<string, string[]>;
      defaultAgentModelId?: string;
      tabModelIds?: string[];
      imageGenerationModelIds?: string[];
      audioTranscriptionModelIds?: string[];
      commitMessageModelIds?: string[];
      mqueryModelIds?: string[];
      /** Array of ids OR an object keyed by deprecated id. */
      deprecatedModelIds?: string[] | Record<string, unknown>;
    };
    const roleIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map(normalizeAntigravityModelId) : []);
    const deprecated = Array.isArray(payload.deprecatedModelIds)
      ? roleIds(payload.deprecatedModelIds)
      : Object.keys(payload.deprecatedModelIds ?? {}).map(normalizeAntigravityModelId);
    const agentIds = new Set(
      (Array.isArray(payload.agentModelSorts) ? payload.agentModelSorts : [])
        .flatMap(sort => (Array.isArray(sort?.groups) ? sort.groups : []))
        .flatMap(group => roleIds(group?.modelIds)),
    );
    for (const ids of Object.values(payload.tieredModelIds ?? {})) {
      for (const id of roleIds(ids)) agentIds.add(id);
    }
    if (typeof payload.defaultAgentModelId === "string") agentIds.add(normalizeAntigravityModelId(payload.defaultAgentModelId));
    const hasChatModelMetadata = Array.isArray(payload.agentModelSorts)
      || payload.tieredModelIds !== undefined || payload.defaultAgentModelId !== undefined;
    const explicitNonChat = new Set([
      ...roleIds(payload.tabModelIds),
      ...roleIds(payload.imageGenerationModelIds),
      ...roleIds(payload.audioTranscriptionModelIds),
      ...deprecated,
    ]);
    const nonChat = new Set([
      ...explicitNonChat,
      ...roleIds(payload.commitMessageModelIds),
      ...roleIds(payload.mqueryModelIds),
    ]);
    const rawModels = payload.models;
    const entries = Array.isArray(rawModels)
      ? rawModels.map(model => [model?.slug ?? model?.id ?? model?.name ?? "", model] as const)
      : Object.entries(rawModels ?? {});
    return entries
      .map(([id, model]) => [typeof id === "string" ? normalizeAntigravityModelId(id) : "", model] as const)
      .filter(([id, model]) =>
        id.length > 0 &&
        model?.isInternal !== true &&
        !explicitNonChat.has(id) &&
        (hasChatModelMetadata
          ? agentIds.size > 0 && (agentIds.has(id) || (!nonChat.has(id) && typeof model?.displayName === "string" && model.displayName.trim().length > 0))
          : !nonChat.has(id)))
      .map(([id]) => `antigravity/${id}`);
  }
  if (provider === "gemini") {
    // Keep only models the generateContent endpoint can serve (skip embeddings/tts/aqa/etc).
    // When the list omits supportedGenerationMethods, keep the id (be permissive).
    return (data.models ?? [])
      .filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
      .map(m => (m.name ?? "").replace(/^models\//, ""))
      .filter(id => id && isGeminiChatModel(id));
  }
  if (provider === "openai" && data.models?.some(m => m.slug || m.id)) {
    return data.models
      // supported_in_api describes API-key availability, not ChatGPT entitlement.
      // Codex's ChatGPT picker uses visibility, including subscription-only rows.
      .filter(m => m.visibility === undefined || m.visibility === "list")
      .map(m => m.slug ?? m.id ?? "")
      // Review-only entries (e.g. codex-auto-review) are not chat-turn models.
      .filter(id => id && !/(^|[-/])auto-review([-/]|$)/i.test(id));
  }
  // anthropic / openai: { data: [{ id }] }
  const ids = (data.data ?? []).map(m => m.id ?? "").filter(Boolean);
  return provider === "openai" && !opts.openaiCompatible ? ids.filter(isOpenAiChatModel) : ids;
}

/**
 * When a provider is authenticated (oauth/api_key) but the live `models` endpoint
 * is unusable — e.g. ChatGPT/Codex OAuth tokens are rejected by `api.openai.com/v1/models`,
 * or a provider (Tencent MaaS) simply has no `/v1/models` route — surface the static
 * catalog ids so the provider's models still appear in pickers.
 * Keyless/not-logged-in results, and api_key *auth rejections* (a bad key), are
 * returned unchanged so they stay honest failures.
 */
export function catalogOr(result: ProviderModelsResult): ProviderModelsResult {
  if (result.ok && result.models.length > 0) return result;
  // OpenAI has live list endpoints for both auth modes. Neither a failed request
  // nor an authoritative empty list establishes access to the static snapshot.
  // Argon CLI catalogs are live, process-local, and never synthesized from jeo's static catalog.
  if (result.provider === "agy") return result;
  if (result.provider === "openai") return result;
  // Antigravity's available models depend on the Cloud Code Assist agent backend
  // and must never be faked from a hard-coded catalog.
  if (result.provider === "antigravity") return result;
  // No catalog-fallback for oauth-sourced gemini failures: OAuth can LIST but
  // not SERVE gemini models (see listProviderModels' gemini gate).
  if (result.provider === "gemini" && result.source === "oauth") return result;
  if (result.provider === "kimi" && result.source === "oauth") return result;
  // Other OAuth providers fall back to their static catalog. API-key providers
  // only fall back when the provider has NO
  // models-list endpoint at all (HTTP 404 / not found) — never for an auth
  // rejection, so a wrong key stays a failure instead of fabricating catalog rows.
  const eligible = result.source === "oauth"
    || (result.source === "api_key" && isMissingModelsEndpoint(result.error));
  if (!eligible) return result;
  const ids = catalogByProvider(result.provider).map(m => m.providerModel);
  if (ids.length === 0) return result;
  return { ...result, models: ids, ok: true, fallback: true };
}

/**
 * True when a discovery error means the models-list endpoint itself is absent
 * (HTTP 404 / "not found") rather than an auth/key or transient network problem.
 */
function isMissingModelsEndpoint(error: string | undefined): boolean {
  if (!error) return false;
  return /(^|\D)404(\D|$)/.test(error) || /not found/i.test(error);
}

/** Discover the live model list for one provider. Never throws. */
export async function listProviderModels(
  provider: ProviderName,
  opts: DiscoveryOptions = {},
): Promise<ProviderModelsResult> {
  if (provider === "agy") {
    try {
      const models = await listAgyModels({ cwd: opts.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, executable: opts.executable });
      const unique = [...new Set(models)];
      recordLiveProviderModels("agy", unique, { source: "cli_session", replace: true });
      return { provider: "agy", models: unique, ok: true, source: "cli_session" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { provider: "agy", models: [], ok: false, source: "cli_session", error: message };
    }
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const limit = opts.limit ?? (provider === "openai" || provider === "antigravity" || provider === "kimi" ? Number.POSITIVE_INFINITY : DEFAULT_LIMIT);
  let baseUrl = opts.baseUrl;
  if (provider === "ollama" || provider === "lmstudio" || provider === "llama-cpp") {
    const config = opts.config ?? await readGlobalConfig();
    baseUrl ??= provider === "ollama"
      ? config.ollamaBaseUrl
      : provider === "lmstudio"
        ? config.lmstudioBaseUrl
        : config.llamaCppBaseUrl;
    baseUrl ??= provider === "ollama"
      ? "http://localhost:11434"
      : provider === "lmstudio"
        ? "http://localhost:1234/v1"
        : (process.env.LLAMA_CPP_BASE_URL ?? "http://localhost:8080/v1");
  }
  // An explicit Codex-catalog request (discoverModels' second pass, the
  // post-login report) ignores every custom base URL: the subscription
  // catalog lives at ChatGPT, never at the proxy. Function-scoped (not
  // block-scoped) so the request builder below can see it.
  const forceCodexCatalog = provider === "openai" && !!opts.codexCatalog;

  let cred: Credential | undefined;
  let oauthAccountId: string | undefined;
  let oauthCatalogScope: string | undefined;
  let source: ProviderModelsResult["source"] = "keyless";
  const custom = customProviderDef(provider);
  if (provider === "xai") {
    // xAI (Grok) is API-key only and not an OAuth AuthProvider: resolve its key
    // directly from config/env instead of the AuthProvider credential store.
    const key = (opts.config ?? (await readGlobalConfig())).providers?.xai;
    if (!key) return { provider, models: [], ok: false, source: "none", error: "not logged in" };
    cred = { kind: "api_key", provider: "openai", token: key };
    source = "api_key";
  } else if (custom) {
    baseUrl ??= custom.baseUrl;
    const key = resolveCustomApiKey(custom);
    if (!key && custom.requiresApiKey) {
      return { provider, models: [], ok: false, source: "none", error: `No credential for provider '${provider}'. Set ${custom.apiKeyEnv}.` };
    }
    cred = key ? { kind: "api_key", provider: provider as AuthProvider, token: key } : { kind: "none", provider: provider as AuthProvider };
    source = key ? "api_key" : "keyless";
  } else if (provider === "llama-cpp") {
    const envKey = process.env.LLAMA_CPP_API_KEY?.trim();
    if (envKey) {
      cred = { kind: "api_key", provider: "openai", token: envKey };
      source = "api_key";
    }
  } else if (provider !== "ollama" && provider !== "lmstudio") {
    const authProvider = authProviderFor(provider);
    const raw = await resolveCredential(authProvider!);
    cred = raw;
    source = cred.kind === "oauth" ? "oauth" : cred.kind === "api_key" ? "api_key" : "none";
    const config = opts.config ?? (await readGlobalConfig());
    if (provider === "openai" && !forceCodexCatalog) baseUrl = (baseUrl ?? config.openaiBaseUrl ?? process.env.OPENAI_BASE_URL)?.replace(/\/+$/, "");

    if (provider === "antigravity") {
      // Antigravity lists models from the LIVE Cloud Code Assist endpoint
      // (v1internal:fetchAvailableModels) — never from a hard-coded catalog.
      // A gemini-cli OAuth token is tried as a fallback credential for the
      // list call; if the backend rejects it the failure is surfaced honestly.
      if (cred.kind !== "oauth") {
        const gemini = await resolveCredential("gemini");
        if (gemini.kind === "oauth") {
          cred = gemini;
          source = "oauth";
        }
      }
      if (cred.kind !== "oauth") {
        setAntigravityAccountScope(undefined);
        return { provider, models: [], ok: false, source, error: "not logged in with Antigravity OAuth" };
      }
    }

    const prov = authProvider!;
    // Antigravity's list endpoint accepts ONLY OAuth (the request builder sends
    // no api-key header), so never swap its credential to an api_key.
    // `preferOAuth` (post-login report only) skips this swap so the report
    // reflects the freshly stored OAuth credential, not an unrelated key.
    // `codexCatalog` implies the same (plus base-URL immunity above).
    const cfgKey = typeof config.providers?.[prov] === "string" ? config.providers[prov]!.trim() : "";
    if (provider !== "antigravity" && cfgKey && !opts.preferOAuth && !forceCodexCatalog) {
      // An API key is the broader, documented path — prefer it for live discovery
      // (also covers unsaved/rotated in-memory keys passed via opts.config during jeo setup).
      cred = { kind: "api_key", provider: prov, token: cfgKey };
      source = "api_key";
    }
    if (provider === "openai" && baseUrl && cred.kind === "oauth" && !forceCodexCatalog) {
      // Subscription credentials belong to ChatGPT, not a configured proxy.
      const key = config.providers?.openai;
      cred = key ? { kind: "api_key", provider: "openai", token: key } : { kind: "none", provider: "openai" };
      source = key ? "api_key" : "keyless";
    }
    if (provider === "kimi" && baseUrl && cred.kind === "oauth") {
      const key = config.providers?.kimi;
      cred = key ? { kind: "api_key", provider: "kimi", token: key } : { kind: "none", provider: "kimi" };
      source = key ? "api_key" : "keyless";
    }
    if (provider === "openai" && source === "oauth" && cred.kind === "oauth") {
      const stored = await getStoredOAuth("openai").catch(() => undefined);
      const jwtAccountId = extractChatgptAccountId(cred.token);
      oauthAccountId = jwtAccountId || (stored?.access === cred.token ? stored.accountId : undefined);
      oauthCatalogScope = await openAIOauthAccountScope(cred);
      setOpenAIOauthAccountScope(oauthCatalogScope);
    }
    if (provider === "kimi" && source === "oauth" && cred.kind === "oauth") {
      oauthCatalogScope = await kimiOauthAccountScope(cred);
      setKimiAccountScope(oauthCatalogScope);
    }
    // Gemini models are exposed ONLY under API-key auth: a gemini OAuth token can
    // still list models from generativelanguage.googleapis.com, but it can no
    // longer SERVE them (the gemini-cli/Cloud Code Assist masquerade was removed
    // — see OAUTH_FLOW_REGISTRY.gemini.verifiedEndToEnd), so surfacing them in
    // pickers sells models every call would reject. The API-key swap above
    // already ran, so reaching here with an oauth credential means NO key exists.
    if (provider === "gemini" && cred.kind === "oauth") {
      return { provider, models: [], ok: false, source, error: "OAuth cannot serve gemini models — set GEMINI_API_KEY, or use antigravity/* (Cloud Code Assist)" };
    }
    const isLocalOpenAi = provider === "openai" && !!baseUrl;
    if (provider === "kimi" && baseUrl && source === "none") source = "keyless";
    if (isLocalOpenAi && source === "none") source = "keyless";
    if (source === "none" && !isLocalOpenAi) {
      return { provider, models: [], ok: false, source, error: "not logged in" };
    }
  }

  const scope = { ...(oauthCatalogScope ? { accountId: oauthCatalogScope } : {}), ...(baseUrl ? { baseUrl } : {}) };
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT;
  let signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
  let initialAntigravityScope: string | undefined;
  try {
    if (provider === "antigravity" && cred?.kind === "oauth") {
      initialAntigravityScope = await antigravityAccountScope(cred);
      scope.accountId = initialAntigravityScope;
      try {
        const projectId = await resolveAntigravityProjectId(cred, {
          signal,
          discover: token => discoverGoogleProjectId(token, {
            fetchImpl,
            metadata: { ...ANTIGRAVITY_DISCOVERY_METADATA },
            extraHeaders: { "User-Agent": getAntigravityUserAgent() },
            alwaysOnboard: true,
            signal,
            requestTimeoutMs: timeout,
          }),
        });
        cred = { ...cred, projectId };
      } catch (error) {
        // The OAuth models endpoint also accepts {}. Project lookup is optional
        // for listing, so an onboarding failure must not hide account models.
        if (opts.signal?.aborted) throw error;
      }
      signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
      scope.accountId = await antigravityAccountScope(cred);
      const currentScope = await antigravityAccountScope();
      if (currentScope !== scope.accountId && currentScope !== initialAntigravityScope) {
        return { provider, models: [], ok: false, source, error: "account changed during model discovery", ...scope };
      }
      setAntigravityAccountScope(scope.accountId);
    }
    const { url, headers, method, body: requestBody } = discoveryRequest(provider, cred, baseUrl, oauthAccountId, forceCodexCatalog ? { forceCodexCatalog: true } : undefined);
    const res = await fetchImpl(url, { method: method ?? "GET", headers, body: requestBody, signal });
    if (!res.ok) {
      const reason = res.status === 401 || res.status === 403 ? "auth rejected" : `HTTP ${res.status}`;
      return { provider, models: [], ok: false, source, error: reason, ...scope };
    }
    const body = await res.json();
    if (provider === "openai") {
      const payload = body as { models?: unknown; data?: unknown } | null;
      const rows = Array.isArray(payload?.models) ? payload.models : payload?.data;
      if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== "object"
        || ![row.slug, row.id].some(id => typeof id === "string" && id.trim().length > 0))) {
        return { provider, models: [], ok: false, source, error: "invalid models response", ...scope };
      }
    }
    if (provider === "antigravity") {
      const payload = body as ({ models?: unknown; agentModelSorts?: unknown } & Record<string, unknown>) | null;
      const models = payload?.models;
      const rows = models && typeof models === "object" ? Object.entries(models) : undefined;
      const sorts = payload?.agentModelSorts;
      const invalidSorts = sorts !== undefined && (!Array.isArray(sorts) || sorts.some(sort =>
        !sort || typeof sort !== "object" || !Array.isArray(sort.groups) || sort.groups.some((group: { modelIds?: unknown } | null) =>
          !group || !Array.isArray(group.modelIds) || group.modelIds.some(id => typeof id !== "string" || !normalizeAntigravityModelId(id).trim()))));
      const invalidRoles = ["tabModelIds", "imageGenerationModelIds", "audioTranscriptionModelIds", "commitMessageModelIds", "mqueryModelIds"].some(field => {
        const ids = payload?.[field];
        return ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !normalizeAntigravityModelId(id).trim()));
      });
      const deprecated = payload?.deprecatedModelIds;
      const invalidDeprecated = deprecated !== undefined && (Array.isArray(deprecated)
        ? deprecated.some(id => typeof id !== "string" || !normalizeAntigravityModelId(id).trim())
        : !deprecated || typeof deprecated !== "object" || Object.keys(deprecated).some(id => !normalizeAntigravityModelId(id).trim()));
      const tiered = payload?.tieredModelIds;
      const invalidTiered = tiered !== undefined && (!tiered || typeof tiered !== "object" || Array.isArray(tiered)
        || Object.values(tiered).some(ids => !Array.isArray(ids) || ids.some(id => typeof id !== "string" || !normalizeAntigravityModelId(id).trim())));
      const defaultId = payload?.defaultAgentModelId;
      const invalidDefault = defaultId !== undefined && (typeof defaultId !== "string" || !normalizeAntigravityModelId(defaultId).trim());
      if (!rows || rows.some(([id, row]) => {
        if (!row || typeof row !== "object" || Array.isArray(row)) return true;
        const modelId = Array.isArray(models) ? row.slug ?? row.id ?? row.name : id;
        return typeof modelId !== "string" || !normalizeAntigravityModelId(modelId).trim();
      }) || invalidSorts || invalidRoles || invalidDeprecated || invalidTiered || invalidDefault) {
        return { provider, models: [], ok: false, source, error: "invalid models response", ...scope };
      }
    }
    if (provider === "kimi" && source === "oauth") {
      const data = (body as { data?: unknown } | null)?.data;
      if (!Array.isArray(data) || data.some(row => !row || typeof row !== "object" || typeof row.id !== "string" || !row.id.trim())) {
        return { provider, models: [], ok: false, source, error: "invalid models response", ...scope };
      }
    }
    let ids = parseModelsBody(provider, body, { openaiCompatible: provider === "openai" && !!baseUrl });
    const metadata: Record<string, LiveModelMetadata> = parseModelsMetadata(provider, body);
    const displayNames: Record<string, string> = {};
    if (provider === "antigravity" && body && typeof body === "object" && "models" in body && body.models && typeof body.models === "object") {
      for (const [key, row] of Object.entries(body.models)) {
        if (!row || typeof row !== "object" || !("displayName" in row) || typeof row.displayName !== "string" || !row.displayName.trim()) continue;
        const rawId: string = Array.isArray(body.models) ? ("slug" in row && typeof row.slug === "string" ? row.slug : "id" in row && typeof row.id === "string" ? row.id : "name" in row && typeof row.name === "string" ? row.name : "") : key;
        const id = `antigravity/${normalizeAntigravityModelId(rawId)}`;
        if (ids.includes(id)) displayNames[id] = row.displayName;
      }
    }
    // Gemini paginates: follow nextPageToken (bounded) so the available list is
    // COMPLETE — page 1 alone silently dropped the newest models (round-15).
    if (provider === "gemini") {
      let pageToken = (body as { nextPageToken?: string })?.nextPageToken;
      for (let page = 0; pageToken && page < 4; page++) {
        const pagedUrl = `${url}&pageToken=${encodeURIComponent(pageToken)}`;
        const pageRes = await fetchImpl(pagedUrl, { method: "GET", headers, signal });
        if (!pageRes.ok) break; // partial list beats a hard failure
        const pageBody = await pageRes.json() as { nextPageToken?: string };
        ids = ids.concat(parseModelsBody(provider, pageBody));
        Object.assign(metadata, parseModelsMetadata(provider, pageBody));
        pageToken = pageBody.nextPageToken;
      }
    }
    const allModels = [...new Set(ids)].sort();
    const models = allModels.slice(0, limit);
    if (provider === "openai" && source === "oauth" && !baseUrl) {
      if (await openAIOauthAccountScope() !== oauthCatalogScope) {
        return { provider, models: [], ok: false, source, error: "account changed during model discovery", ...scope };
      }
      setOpenAIOauthAccountScope(oauthCatalogScope);
    }
    if (provider === "antigravity") {
      const currentScope = await antigravityAccountScope();
      if (currentScope !== scope.accountId && currentScope !== initialAntigravityScope) {
        return { provider, models: [], ok: false, source, error: "account changed during model discovery", ...scope };
      }
      setAntigravityAccountScope(scope.accountId);
    }
    if (provider === "kimi" && source === "oauth") {
      if (await kimiOauthAccountScope() !== oauthCatalogScope) {
        return { provider, models: [], ok: false, source, error: "account changed during model discovery", ...scope };
      }
      setKimiAccountScope(oauthCatalogScope);
    }
    // Record live ids for routing supplements. For OpenAI OAuth, keep the
    // existing Codex allow-list widening separate: API-key/custom-base discovery
    // must not make OAuth Codex calls accept unrelated API models.
    recordLiveProviderModels(provider, allModels, {
      source,
      baseUrl,
      replace: provider === "openai" || provider === "antigravity" || (provider === "kimi" && source === "oauth"),
      ...(source === "oauth" && scope.accountId ? { accountId: scope.accountId } : {}),
    });
    if (provider === "openai" && source === "oauth" && !baseUrl) recordLiveCodexModels(allModels, oauthCatalogScope);
    if (provider === "kimi" && source === "oauth") recordLiveKimiCodeModels(allModels, oauthCatalogScope);
    if (Object.keys(metadata).length > 0) registerLiveModelMetadata(metadata, "provider");
    return {
      provider,
      models,
      ok: true,
      source,
      ...(Object.keys(displayNames).length ? { displayNames } : {}),
      ...(Object.keys(metadata).length ? { metadata } : {}),
      ...scope,
    };
  } catch (err) {
    const msg = signal.aborted || (err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError" ? "timeout" : "unreachable";
    return { provider, models: [], ok: false, source, error: msg, ...scope };
  }
}

/** Live reachability probe for a KEYLESS local provider (ollama/lmstudio) — the
 *  narrow gap `describeProvider` leaves open: it reports these as `ready: true`
 *  unconditionally (keyless means "no credential needed", not "server is up"), so
 *  a routing decision that lands on a downed local server previously sailed past
 *  every readiness check and only failed at call time with a raw, unhelpful
 *  connection error (see `friendlyProviderError`'s `ConnectionContextError`
 *  branch for the same failure surfaced OUTSIDE this proactive check, e.g. an
 *  explicit `/model ollama/...` pin). Reuses `listProviderModels`'s tested
 *  fetch/timeout/error handling — never throws. `timeoutMs` defaults short
 *  (1500ms, well under `listProviderModels`'s 5000ms default): a live loopback
 *  service answers in single-digit ms, so this stays cheap on the turn hot path
 *  and still fails fast on a genuinely unreachable host. */
export async function isLocalProviderReachable(
  // Accepts any ProviderName: `ProviderName` now includes user-registered custom ids,
  // so a `provider === "ollama" || provider === "lmstudio"` guard no longer narrows to
  // the two literals at call sites. The probe itself is protocol-generic.
  provider: ProviderName,
  baseUrl: string | undefined,
  opts: Pick<DiscoveryOptions, "timeoutMs" | "fetchImpl"> = {},
): Promise<boolean> {
  const result = await listProviderModels(provider, { baseUrl, timeoutMs: opts.timeoutMs ?? 1500, fetchImpl: opts.fetchImpl, limit: 1 });
  return result.ok;
}

/**
 * Discover live models across providers. By default only queries providers that
 * are logged in / reachable (skips `none` cloud providers); ollama is always
 * probed. Runs in parallel.
 */
export async function discoverModels(
  opts: DiscoveryOptions & { providers?: ProviderName[]; config?: Config; catalogFallback?: boolean } = {},
): Promise<ProviderModelsResult[]> {
  const cfg = opts.config ?? (await readGlobalConfig());
  const providers = opts.providers ?? [...allProviderNames()];
  const agyExplicit = opts.providers?.includes("agy") ?? false;
  const agyDefault = typeof cfg.defaultModel === "string" && cfg.defaultModel.trim().toLowerCase().startsWith("agy/");
  const useFallback = opts.catalogFallback !== false;
  const results = await Promise.all(
    providers.map(async (p): Promise<ProviderModelsResult[]> => {
      if (p === "agy" && !agyExplicit && !agyDefault) {
        return [{ provider: "agy", models: [], ok: false, source: "none", error: "official CLI discovery requires explicit selection" }];
      }
      const discoveryOpts = {
        ...opts,
        config: cfg,
        baseUrl: p === "ollama" ? (cfg.ollamaBaseUrl ?? opts.baseUrl) : p === "lmstudio" ? (cfg.lmstudioBaseUrl ?? opts.baseUrl) : p === "llama-cpp" ? (cfg.llamaCppBaseUrl ?? opts.baseUrl) : p === "openai" ? (cfg.openaiBaseUrl ?? opts.baseUrl) : opts.baseUrl,
      };
      const primary = await listProviderModels(p, discoveryOpts);
      // A stored ChatGPT subscription is a second, independent catalog: the
      // primary pass may have covered an API key or a custom proxy (or failed
      // keyless against one) without ever asking the Codex endpoint. Whenever
      // the primary pass did NOT already return the OAuth catalog, query it as
      // an additional result so logged-in subscription models stay visible —
      // otherwise a proxy-configured machine shows zero OpenAI models despite
      // a valid login. The Codex pass ignores any custom base URL by construction.
      if (p === "openai" && primary.source !== "oauth") {
        const credential = await resolveCredential("openai");
        if (credential.kind === "oauth") {
          return [primary, await listProviderModels(p, { ...discoveryOpts, baseUrl: undefined, preferOAuth: true, codexCatalog: true })];
        }
      }
      if (p === "kimi" && !discoveryOpts.baseUrl && primary.source !== "oauth") {
        const credential = await resolveCredential("kimi");
        if (credential.kind === "oauth") {
          return [primary, await listProviderModels(p, { ...discoveryOpts, preferOAuth: true })];
        }
      }
      return [primary];
    }),
  );
  const flat = results.flat();
  return useFallback ? flat.map(catalogOr) : flat;
}
