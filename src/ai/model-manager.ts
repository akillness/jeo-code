import { providerRegistry } from "./provider-registry";
import { OAUTH_FLOW_REGISTRY } from "../auth/flows";
import { readGlobalConfig } from "../agent/state";
import {
  resolveCredential,
  rotateCredential,
  hasUnblockedPoolSibling,
  getOAuthPoolSize,
  wrapAndRefreshOAuthPool,
  refreshOAuthToken,
  hasOAuthConfigured,
  normalizeOAuthPool,
  apiKeyPoolFor,
  isOAuthProvider,
  type AuthProvider,
  type Credential,
  type RotateCredentialResult,
  type WrapPoolResult,
} from "../auth";
import "./register-providers"; // side-effect: registers built-in adapters into providerRegistry
import type { CallOptions, Message, ProviderAdapter, ProviderName } from "./types";
import { expandAlias, resolveModelId, effectiveAliasesFor, BUILTIN_ALIASES } from "./model-registry";
import { findCatalogEntry, type ModelCatalogEntry } from "./model-catalog-compat";
import { toProviderModel, CODEX_MODELS, KIMI_CODE_MODELS, findCatalogModel, isCodexModel, isKimiCodeModel, findLiveCatalogModel, hasConfirmedCodexCatalog, isLiveProviderModel, setKimiAccountScope, clampThinkingLevel, type ThinkLevel } from "./model-catalog";
import { xaiCredential } from "./providers/xai";
import { allCompatNames, isOpenAICompatProvider } from "./providers/openai-compatible-catalog";
import { customProviderDef, resolveCustomApiKey } from "./providers/custom-providers";
import {
  withRetry,
  defaultRetryable,
  withConnectionContext,
  isConnectionError,
  isRateLimitError,
  isUsageLimitError,
  isStreamIdleError,
  ConnectionContextError,
  type RetryOptions,
} from "../util/retry";
import { jeoEnv } from "../util/env";
import { logOpsEvent } from "../util/ops-log";
import type { Config } from "../agent/state";
import { listProviderModels } from "./model-discovery";
import type { ProviderModelsResult } from "./model-discovery";
import { kimiOauthAccountScope, openAIOauthAccountScope } from "./model-cache";
import { createUsageAttempt, currentUsageScope, type UsageAttempt } from "../agent/usage-ledger";




export function resolveProvider(model: string): ProviderName {
  // Catalog is authoritative for known ids (correct even when heuristics would
  // misroute a future/edge id); heuristics handle everything uncatalogued.
  const entry = findCatalogEntry(model);
  if (entry) return entry.provider;
  // Live-discovered rows carry an ALREADY-CORRECT `.provider` tag (set at discovery
  // time by `recordLiveProviderModels`, itself passed the real provider by the
  // caller) — this must win over the substring heuristics below, which only
  // recognize brand names present in the id string (grok/kimi/gpt/gemini) and
  // silently misroute anything else (a future provider rename, or a brand-neutral
  // id from an OpenAI-compatible aggregator like Groq/OpenRouter/Together) to the
  // final `anthropic` fallthrough.
  const liveEntry = findLiveCatalogModel(model);
  if (liveEntry) return liveEntry.provider;
  const m = (model ?? "").toLowerCase();
  // Explicit `<provider>/` prefixes ALWAYS win over substring heuristics — a model id
  // can legitimately contain another provider's name (e.g. `synthetic/hf:moonshotai/Kimi-K2.5`
  // or `openrouter/openai/gpt-4o-mini`), so prefix routing is resolved first.
  if (m.startsWith("ollama/")) return "ollama";
  if (m.startsWith("lmstudio/")) return "lmstudio";
  if (m.startsWith("llama-cpp/")) return "llama-cpp";
  if (m.startsWith("antigravity/")) return "antigravity";
  if (m.startsWith("agy/")) return "agy";
  if (m.startsWith("xai/")) return "xai";
  if (m.startsWith("kimi/")) return "kimi";
  // Built-ins FIRST, then user-registered custom providers: a custom id can never be a
  // built-in name (`assertValidProviderId` reserves them), but ordering keeps routing
  // deterministic even for a hand-edited config that predates that check.
  for (const p of allCompatNames()) if (m.startsWith(`${p}/`)) return p;
  if (m.startsWith("openai/")) return "openai";
  if (m.startsWith("google/")) return "gemini";
  // Loose substring heuristics for BARE (unprefixed) ids only.
  if (m.includes("grok")) return "xai";
  if (m.includes("kimi") || m.includes("moonshot")) return "kimi";
  if (m.includes("gpt") || /(^|\/)o\d/.test(m)) return "openai";
  if (m.includes("gemini")) return "gemini";
  return "anthropic";
}
// Static routing prefixes for the built-in (non-catalog) providers. Catalog
// OpenAI-compatible providers use `<name>/` directly (see providerIdPrefix).
const STATIC_ID_PREFIX: Partial<Record<ProviderName, string>> = {
  anthropic: "anthropic/",
  openai: "openai/",
  gemini: "google/",
  antigravity: "antigravity/",
  agy: "agy/",
  ollama: "ollama/",
  lmstudio: "lmstudio/",
  "llama-cpp": "llama-cpp/",
  xai: "xai/",
  kimi: "kimi/",
};
function providerIdPrefix(provider: ProviderName): string {
  return isOpenAICompatProvider(provider) ? `${provider}/` : (STATIC_ID_PREFIX[provider] ?? `${provider}/`);
}

/**
 * Pin-time provider qualification: when a picked live model id would route to a
 * DIFFERENT provider than the list it came from (e.g. ollama's `qwen2.5:0.5b` → anthropic,
 * ollama's `gpt-oss:20b` → openai), prefix it so resolveProvider routes correctly.
 * Adapters strip these prefixes on the wire. Ids that already route correctly
 * (catalog ids, aliases, prefixed ids) pass through unchanged.
 */
export function qualifyModelId(model: string, provider: ProviderName): string {
  const id = (model ?? "").trim();
  if (!id) return id;
  return resolveProvider(id) === provider ? id : `${providerIdPrefix(provider)}${id}`;
}

/**
 * Wire id for a (possibly provider-qualified) model id: a catalog canonical maps
 * to the exact provider id (claude-sonnet-4-5 → claude-sonnet-4-5-20250929);
 * live/provider/prefixed ids pass through unchanged (adapters strip prefixes).
 */
export function providerModelFor(model: string): string {
  if (
    model.startsWith("ollama/") ||
    model.startsWith("openai/") ||
    model.startsWith("anthropic/") ||
    model.startsWith("google/") ||
    model.startsWith("antigravity/") ||
    model.startsWith("lmstudio/") ||
    model.startsWith("llama-cpp/") ||
    model.startsWith("xai/") ||
    model.startsWith("agy/") ||
    model.startsWith("kimi/") ||
    isOpenAICompatProvider(model.split("/")[0])
  ) {
    return model;
  }
  return toProviderModel(model, resolveProvider(model));
}

/** Map the configured thinking level to a default max-token budget. */
export function thinkingMaxTokens(level?: ThinkLevel): number {
  if (level === "low") return 8000;
  if (level === "high") return 24000;
  if (level === "xhigh") return 31999;
  if (level === "max") return 64000;
  return 16000;
}

/** Default cap for the catalog-derived output budget. 64k covers every real coding
 *  turn (large writes + deep adaptive thinking) while staying clear of the admission
 *  429 risk that a blanket 128k `max_tokens` carries on low-tier API keys. */
const DEFAULT_MAX_OUTPUT_CAP = 64_000;

/** Output-token budget for a call: the model's CATALOG max-output,
 *  capped by JEO_MAX_OUTPUT_TOKENS (default 64k) — NOT the thinking-level table.
 *
 *  Rationale: on Anthropic adaptive-thinking models (Sonnet/Fable/Mythos 5, Opus 4.6+)
 *  thinking tokens are spent INSIDE `max_tokens`. Deriving `max_tokens` from the
 *  thinking level (4k–32k) makes thinking and the visible reply compete for the same
 *  small budget, so a deep-thinking step dies with `stop_reason=max_tokens` and no
 *  content ("output budget exhausted" dead turns). The thinking level keeps steering
 *  DEPTH via reasoningEffort/output_config; it no longer constrains output size.
 *  Uncatalogued models (local/live ids) keep the legacy thinking-table budget. */
export function resolveMaxOutputTokens(
  model?: string,
  level?: ThinkLevel,
): number {
  const meta = model ? findCatalogEntry(expandAlias(model, BUILTIN_ALIASES)) : undefined;
  if (!meta) return thinkingMaxTokens(level);
  const envCap = Number(jeoEnv("MAX_OUTPUT_TOKENS"));
  const cap = Number.isFinite(envCap) && envCap > 0 ? envCap : DEFAULT_MAX_OUTPUT_CAP;
  return Math.min(findCatalogModel(meta.id)?.maxOutputTokens ?? cap, cap);
}

/** Map the session thinking level to a provider reasoning-effort tier.
 *  When `model` is provided, clamps the level to the highest effort `model`
 *  actually supports (per live metadata → catalog → family inference) so
 *  unsupported tiers (e.g. `xhigh` on `claude-opus-4-6`, `max` on `gpt-5.4`)
 *  never reach the wire. Only an unset level returns undefined (/fast). */
export function thinkingToReasoningEffort(
  level?: ThinkLevel,
  model?: string,
): ThinkLevel | undefined {
  if (!level) return undefined;
  return model ? clampThinkingLevel(model, level) : level;
}

/** Describe a model id: alias expansion + the provider it routes to. For `/model` + diagnostics.
 *  Pass an already-read `config` to skip a redundant readGlobalConfig() on the turn hot path. */
export async function describeModel(
  input: string,
  config?: { modelAliases?: Record<string, string> },
): Promise<{ input: string; resolved: string; provider: ProviderName }> {
  const resolved = await resolveModelId(input, config);
  return { input, resolved, provider: resolveProvider(resolved) };
}

export type ModelRole = "smol" | "medium" | "high" | "xhigh" | "slow" | "plan";

/** Resolve a model role tier (smol/medium/high/xhigh/slow/plan) → configured tier model, else defaultModel. */
export function resolveRoleModel(
  role: ModelRole,
  config: {
    defaultModel: string;
    roles?: {
      smol?: string;
      medium?: string;
      high?: string;
      xhigh?: string;
      slow?: string;
      plan?: string;
    };
  },
): string {
  return config.roles?.[role] || config.defaultModel;
}

export interface ModelDescription {
  input: string;
  resolved: string;
  provider: ProviderName;
  /** Catalog metadata when the resolved id is known (context window, reasoning…). */
  entry?: ModelCatalogEntry;
  /** Alias names that expand to the resolved id. */
  aliases: string[];
}

/**
 * Rich model description for the `/model` panel + diagnostics: alias expansion,
 * routed provider, catalog metadata (context window, reasoning, recommended),
 * and the reverse-alias list. Falls back gracefully for uncatalogued ids.
 */
export async function describeModelDetailed(input: string): Promise<ModelDescription> {
  const { resolved, provider } = await describeModel(input);
  return {
    input,
    resolved,
    provider,
    entry: findCatalogEntry(resolved),
    aliases: await effectiveAliasesFor(resolved),
  };
}

export interface ModelManager {
  call(messages: Message[], options?: Partial<CallOptions>): Promise<string>;
  stream(messages: Message[], options?: Partial<CallOptions>): AsyncIterable<string>;
  resolveProvider: typeof resolveProvider;
}


/**
 * Build retry options from a config `retry` budget. `requestMaxRetries`
 * counts retries (not the initial request), so total `withRetry` attempts =
 * requestMaxRetries + 1. When unset, the `withRetry` defaults apply (3 attempts),
 * but rate-limit (429) errors get a more generous budget + a backoff floor so a
 * transient per-minute window can clear instead of the very first 429 instantly
 * exhausting auto-retry. A server-directed retry delay is honored IN FULL — no
 * default ceiling — because a generic 429 is retried forever, not treated as fatal
 * past some arbitrary budget (even a multi-hour Anthropic rate-limit
 * window is retried, not bailed on); `rateLimitMaxServerDelayMs` remains available
 * as an explicit opt-in for a caller that truly cannot wait that long. Explicit
 * config (`requestMaxRetries`/`maxDelayMs`) always wins and disables the matching
 * rate-limit default. `maxDelayMs` caps per-attempt backoff when provided.
 */
const DEFAULT_RATE_LIMIT_RETRIES = 6; // total attempts for 429 (initial + 5 retries)
// 429 floor when the server sends no Retry-After. Escalates per attempt inside
// withRetry (2s → 4s → 8s → 16s → 30s ≈ 60s total), spanning a per-minute window.
const DEFAULT_RATE_LIMIT_MIN_DELAY_MS = 2000;
export function resolveRetryOptions(retry: Config["retry"], kind: "request" | "stream" = "request"): RetryOptions {
  const opts: RetryOptions = { isRetryable: defaultRetryable };

  let targetRetries: number | undefined;
  if (kind === "request") {
    if (typeof retry?.requestMaxRetries === "number") {
      targetRetries = retry.requestMaxRetries;
    } else if (typeof retry?.maxRetries === "number") {
      targetRetries = retry.maxRetries;
    }
  } else if (kind === "stream") {
    if (typeof retry?.streamMaxRetries === "number") {
      targetRetries = retry.streamMaxRetries;
    } else if (typeof retry?.maxRetries === "number") {
      targetRetries = retry.maxRetries;
    }
  }

  if (typeof targetRetries === "number") {
    opts.retries = targetRetries + 1;
  }

  if (typeof retry?.maxDelayMs === "number") opts.maxDelayMs = retry.maxDelayMs;

  // 429 attempt budget: explicit rateLimitRetries wins; else mirror the resolved
  // budget (no bonus); else the generous default so a transient window can clear.
  if (typeof retry?.rateLimitRetries === "number") {
    opts.rateLimitRetries = retry.rateLimitRetries + 1;
  } else if (typeof targetRetries === "number") {
    opts.rateLimitRetries = targetRetries + 1;
  } else {
    opts.rateLimitRetries = DEFAULT_RATE_LIMIT_RETRIES;
  }

  // 429 backoff floor: explicit wins; else default UNLESS the user pinned maxDelayMs.
  if (typeof retry?.rateLimitMinDelayMs === "number") opts.rateLimitMinDelayMs = retry.rateLimitMinDelayMs;
  else if (typeof retry?.maxDelayMs !== "number") opts.rateLimitMinDelayMs = DEFAULT_RATE_LIMIT_MIN_DELAY_MS;
  // No default `rateLimitMaxServerDelayMs` ceiling: a generic 429 is retried
  // forever, honoring however long the server asks (see the doc comment above). Usage
  // limits fail fast on their own via isUsageLimitError → defaultRetryable, well before a
  // wait is ever computed, so this is safe. An explicit config value is still honored for
  // a caller that truly cannot wait an unbounded server-directed delay.
  if (typeof retry?.rateLimitMaxServerDelayMs === "number") opts.rateLimitMaxServerDelayMs = retry.rateLimitMaxServerDelayMs;

  // Config-driven fail-fast overrides: a status in `failFastStatuses` or a message
  // matching any `failFastPattern` is forced non-retryable, layered on top of the
  // chosen predicate (which still decides everything else). This pins a
  // normally-transient class (e.g. 503) to abort instead of riding the backoff ladder.
  const failFastStatuses = retry?.failFastStatuses;
  const failFastPatterns = retry?.failFastPatterns;
  if ((failFastStatuses && failFastStatuses.length > 0) || (failFastPatterns && failFastPatterns.length > 0)) {
    const base = opts.isRetryable ?? defaultRetryable;
    const statusSet = new Set(failFastStatuses ?? []);
    const lowered = (failFastPatterns ?? []).map(p => p.toLowerCase());
    opts.isRetryable = (err: unknown, attempt: number): boolean => {
      if (err && typeof err === "object") {
        const raw = (err as { status?: unknown }).status;
        const status = typeof raw === "number" ? raw : (typeof raw === "string" ? Number(raw) : NaN);
        if (!Number.isNaN(status) && statusSet.has(status)) return false;
      }
      if (lowered.length > 0) {
        const msg = err instanceof Error
          ? err.message
          : (typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string"
            ? (err as { message: string }).message
            : String(err));
        const lowerMsg = msg.toLowerCase();
        if (lowered.some(p => lowerMsg.includes(p))) return false;
      }
      return base(err, attempt);
    };
  }

  return opts;
}

/**
 * Whether the bundled adapter can serve this provider+model over OAuth end-to-end.
 * OpenAI OAuth (ChatGPT/Codex) only serves Codex models, so any other OpenAI model
 * must use an API key. Kimi OAuth (Kimi Code subscription) only serves the Kimi Code
 * catalog (api.kimi.com/coding) — Moonshot API-platform ids (kimi-latest, moonshot-v1-*)
 * need a KIMI_API_KEY. Gemini OAuth no longer masquerades as gemini-cli against Cloud
 * Code Assist, so it never serves google/gemini-* models on its own — a GEMINI_API_KEY
 * is required (the SAME models remain OAuth-only reachable via antigravity/*). A
 * provider whose OAuth backend is not verified end-to-end cannot serve any model over
 * OAuth. Everything else (Anthropic Messages, Antigravity Cloud Code Assist) is served
 * end-to-end.
 */
export function oauthServesModel(provider: AuthProvider, model: string): boolean {
  if (provider === "openai") {
    // `isCodexModel` checks the maintained CODEX_MODELS list PLUS any id observed
    // live this session (model-catalog.ts) — closes the "picker shows a model the
    // account's own endpoint just confirmed, call-time gate rejects it anyway" drift
    // window that opens every time OpenAI ships a new Codex model between releases.
    return isCodexModel(model);
  }
  if (provider === "kimi") {
    return isKimiCodeModel(model);
  }
  if (isOAuthProvider(provider) && OAUTH_FLOW_REGISTRY[provider].verifiedEndToEnd === false) return false;
  return true;
}

/**
 * Whether jeo's STORED credentials can actually serve `model` — the shared
 * model-LEVEL gate behind auto-routing candidacy (prompt-router's
 * `isAutoSelectCandidate`) and launch.ts's routing veto. Mirrors `resolveCall`'s
 * real rules instead of the provider-level "any credential exists" check that
 * let OAuth-only OpenAI route to non-Codex models (then fail at call time with
 * "set OPENAI_API_KEY" — the exact key-demand-despite-OAuth bug):
 * - local providers (ollama/lmstudio) are keyless — always servable;
 * - antigravity is OAuth-ONLY (its own login or the gemini OAuth fallback);
 *   an `providers.antigravity` API key cannot serve calls (resolveCall throws);
 * - an API key serves the provider's FULL catalog (API keys are never
 *   model-scoped);
 * - OAuth serves exactly what `oauthServesModel` says it serves end-to-end
 *   (openai→Codex ids only, kimi→Kimi Code ids only, gemini→nothing);
 * - a configured OpenAI base URL is the keyless local-proxy path — any model.
 */
export function modelServableWithConfig(
  provider: ProviderName,
  model: string,
  config: Partial<Pick<Config, "providers" | "providerPools" | "oauth" | "openaiBaseUrl">>,
): boolean {
  if (provider === "agy") return false;
  if (provider === "ollama" || provider === "lmstudio" || provider === "llama-cpp") return true;
  if (provider === "antigravity") return hasOAuthConfigured(config.oauth?.antigravity) || hasOAuthConfigured(config.oauth?.gemini);
  const custom = customProviderDef(provider);
  if (custom) return !custom.requiresApiKey || !!resolveCustomApiKey(custom);
  if (provider === "openai" && config.openaiBaseUrl) return true;
  const auth = provider as AuthProvider;
  if (apiKeyPoolFor(auth, { providers: config.providers ?? {}, providerPools: config.providerPools }).length > 0) return true;
  if (hasOAuthConfigured(config.oauth?.[auth])) return oauthServesModel(auth, model);
  return false;
}

/**
 * Pick the credential to actually use for a provider call / live discovery.
 * OAuth is the user's explicit login, so it wins whenever the bundled adapter can
 * serve the requested model over OAuth — even when an API key is also configured
 * (e.g. a leftover env var). Only when OAuth cannot serve the model do we fall back
 * to the API key, and only then surface the OAuth-incompatibility error.
 */
export function effectiveCredentialForProvider(
  provider: AuthProvider,
  credential: Credential,
  config: Pick<Config, "providers" | "providerPools">,
  model: string,
): Credential {
  if (credential.kind === "oauth") {
    if (oauthServesModel(provider, model)) return credential;
    const keys = apiKeyPoolFor(provider, config);
    if (keys[0]) return { kind: "api_key", provider, token: keys[0] };
    if (isOAuthProvider(provider) && OAUTH_FLOW_REGISTRY[provider].verifiedEndToEnd === false) {
      const hint = provider === "gemini"
        ? " Or use an antigravity/* model instead — the SAME Gemini models served OAuth-only via Cloud Code Assist (run 'jeo auth login antigravity')."
        : "";
      throw new Error(
        `Provider '${provider}' has only an OAuth token, but its OAuth backend is not compatible with the bundled adapter. Set ${provider.toUpperCase()}_API_KEY (or run 'jeo setup') to use ${model}.${hint}`,
      );
    }
  }
  return credential;
}

interface Resolved {
  adapter: ProviderAdapter;
  callOptions: CallOptions;
  credential: Credential;
  retry: RetryOptions;
  /** The resolved provider + effective base URL, threaded through so a raw
   *  pre-response connection failure (see `isConnectionError`) can be enriched
   *  with "which provider/URL was unreachable" before it reaches the user —
   *  the bare fetch error carries neither. */
  provider: ProviderName;
  baseUrl: string | undefined;
}

const codexCatalogInFlight = new Map<string, Promise<ProviderModelsResult>>();
const kimiCatalogInFlight = new Map<string, Promise<ProviderModelsResult>>();

/** Resolve an unknown Kimi subscription model against the current account only. */
async function discoverKimiModel(model: string, config: Config, credential: Credential, signal?: AbortSignal): Promise<boolean> {
  const scope = await kimiOauthAccountScope(credential);
  setKimiAccountScope(scope);
  if (!scope) return false;
  if (isKimiCodeModel(model)) return true;
  let discovery = kimiCatalogInFlight.get(scope);
  if (!discovery) {
    discovery = listProviderModels("kimi", { config, preferOAuth: true });
    kimiCatalogInFlight.set(scope, discovery);
    void discovery.finally(() => kimiCatalogInFlight.delete(scope)).catch(() => {});
  }
  let result: ProviderModelsResult;
  if (signal) {
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      signal.throwIfAborted();
      result = await Promise.race([discovery, aborted.promise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  } else {
    result = await discovery;
  }
  if (await kimiOauthAccountScope() !== scope) return false;
  return result.ok && result.source === "oauth" && result.accountId === scope && isKimiCodeModel(model);
}

/** Async counterpart for startup and routing gates with account-scoped discovery. */
export async function modelServableWithDiscovery(provider: ProviderName, model: string, config: Config): Promise<boolean> {
  if (provider === "openai") {
    if (config.openaiBaseUrl || config.providers?.openai) return modelServableWithConfig(provider, model, config);
    const credential = await resolveCredential("openai");
    if (credential.kind !== "oauth") return modelServableWithConfig(provider, model, config);
    const scope = await openAIOauthAccountScope(credential);
    if (!scope) return false;
    if (isCodexModel(model, scope)) return true;
    if (hasConfirmedCodexCatalog(scope)) return false;
    let discovery = codexCatalogInFlight.get(scope);
    if (!discovery) {
      discovery = listProviderModels("openai", { config, codexCatalog: true });
      codexCatalogInFlight.set(scope, discovery);
      void discovery.finally(() => codexCatalogInFlight.delete(scope)).catch(() => {});
    }
    const result = await discovery;
    if (await openAIOauthAccountScope() !== scope) return false;
    return result.ok && result.source === "oauth" && result.accountId === scope
      && hasConfirmedCodexCatalog(scope) && isCodexModel(model, scope);
  }
  if (provider !== "kimi") return modelServableWithConfig(provider, model, config);
  const credential = await resolveCredential("kimi");
  if (credential.kind !== "oauth") {
    setKimiAccountScope(undefined);
    return modelServableWithConfig(provider, model, config);
  }
  const scope = await kimiOauthAccountScope(credential);
  setKimiAccountScope(scope);
  if (modelServableWithConfig(provider, model, config)) return true;
  return discoverKimiModel(model, config, credential);
}

/**
 * The credential to actually use for a provider call. A configured local OpenAI-compatible base
 * URL must use the standard /chat/completions path, but the openai adapter dispatches on
 * `credential.kind === "oauth"` → the hardcoded Codex backend, which drops the base URL. So when a
 * base URL is set we downgrade an OAuth credential to the configured api key, else keyless — making
 * discovery (which honors the base URL) and execution agree. All other cases pass through unchanged.
 */
export function credentialForCall(
  provider: ProviderName,
  effective: Credential,
  config: Pick<Config, "providers">,
  baseUrl: string | undefined,
): Credential {
  const isLocalOpenAi = provider === "openai" && !!baseUrl;
  if (isLocalOpenAi && effective.kind === "oauth") {
    return config.providers.openai
      ? { kind: "api_key", provider: "openai", token: config.providers.openai }
      : { kind: "none", provider: "openai" };
  }
  return effective;
}

export async function resolveCall(options: Partial<CallOptions>, kind: "request" | "stream" = "request"): Promise<Resolved> {
  const config = await readGlobalConfig();
  const aliases = { ...((config as { modelAliases?: Record<string, string> }).modelAliases ?? {}) };
  const model = expandAlias(options.model ?? config.defaultModel, { ...BUILTIN_ALIASES, ...aliases });
  const provider = resolveProvider(model);
  if (provider === "agy") {
    throw new Error("agy models are full-agent CLI sessions, not raw LLM calls; run the selected agy model through the explicit CLI bridge.");
  }
  const adapter = providerRegistry.get(provider)!;

  let baseUrl =
    options.baseUrl ??
    (provider === "openai" ? config.openaiBaseUrl : undefined) ??
    (provider === "ollama" ? config.ollamaBaseUrl : undefined) ??
    (provider === "lmstudio" ? config.lmstudioBaseUrl : undefined) ??
    (provider === "llama-cpp" ? config.llamaCppBaseUrl : undefined);

  const callOptions: CallOptions = {
    // Map a catalog canonical (e.g. claude-3-5-sonnet) to the exact wire id the
    // provider accepts (claude-3-5-sonnet-20241022); live/provider ids pass through.
    model: providerModelFor(model),
    systemPrompt: options.systemPrompt,
    temperature: options.temperature ?? 0.2,
    maxTokens: options.maxTokens ?? resolveMaxOutputTokens(model, config.thinkingLevel),
    jsonMode: options.jsonMode,
    baseUrl,
    numCtx: options.numCtx ?? (provider === "ollama" ? (config as { ollamaNumCtx?: number }).ollamaNumCtx : undefined),
    onUsage: options.onUsage,
    signal: options.signal,
    reasoningEffort: options.reasoningEffort === "none"
      ? undefined
      : thinkingToReasoningEffort(options.reasoningEffort ?? config.thinkingLevel, model),
    onReasoning: options.onReasoning,
    onReasoningStart: options.onReasoningStart,
    onReasoningArtifact: options.onReasoningArtifact,
    tools: options.tools,
    grammar: options.grammar,
    jsonSchema: options.jsonSchema,
    toolCallingTier: options.toolCallingTier,
    sessionKey: options.sessionKey,
  };
  const retry: RetryOptions = { ...resolveRetryOptions(config.retry, kind), ...(options.onRetry ? { onRetry: options.onRetry } : {}), ...(callOptions.signal ? { signal: callOptions.signal } : {}) };

  const customEarly = customProviderDef(provider);
  if (customEarly) {
    const key = resolveCustomApiKey(customEarly);
    if (!key && customEarly.requiresApiKey) {
      throw new Error(`No credential for provider '${provider}'. Set ${customEarly.apiKeyEnv}.`);
    }
    const credential: Credential = key
      ? { kind: "api_key", provider: provider as AuthProvider, token: key }
      : { kind: "none", provider: provider as AuthProvider };
    const customAdapter = providerRegistry.get(provider) ?? adapter;
    return { adapter: customAdapter, callOptions, credential, retry, provider, baseUrl: baseUrl ?? customEarly.baseUrl };
  }

  if (provider === "ollama" || provider === "lmstudio" || provider === "llama-cpp") {
    const llamaKey = provider === "llama-cpp" ? process.env.LLAMA_CPP_API_KEY?.trim() : undefined;
    const credential: Credential = llamaKey
      ? { kind: "api_key", provider: "openai", token: llamaKey }
      : { kind: "none", provider: "openai" };
    return { adapter, callOptions, credential, retry, provider, baseUrl };
  }

  if (provider === "xai") {
    const cred = await resolveCredential("xai", { sessionKey: options.sessionKey });
    if (cred.kind !== "api_key") throw new Error("No credential for provider 'xai'. Set XAI_API_KEY (or providers.xai in config).");
    return { adapter, callOptions, credential: xaiCredential(cred.token), retry, provider, baseUrl };
  }

  if (provider === "antigravity") {
    // Prefer the dedicated Antigravity login (its client is what the agent
    // backend authorizes); fall back to a plain gemini OAuth token ONLY when
    // no dedicated Antigravity login is configured, so gemini-cli tokens never
    // mix into an active Antigravity OAuth pool during rotation.
    const allowGeminiFallback = normalizeOAuthPool(config.oauth?.antigravity).length === 0;
    const credential = await resolveCredential("antigravity", {
      sessionKey: options.sessionKey,
      allowGeminiFallback,
      model: callOptions.model,
    });
    if (credential.kind !== "oauth") {
      throw new Error("Antigravity models use Google OAuth. Run 'jeo auth login antigravity' (recommended) or 'jeo auth login gemini', then retry — the Google Cloud projectId is discovered automatically.");
    }
    return { adapter, callOptions, credential, retry, provider, baseUrl };
  }

  const custom = customProviderDef(provider);
  if (custom) {
    const key = resolveCustomApiKey(custom);
    if (!key && custom.requiresApiKey) {
      throw new Error(`No credential for provider '${provider}'. Set ${custom.apiKeyEnv}.`);
    }
    const credential: Credential = key
      ? { kind: "api_key", provider: provider as AuthProvider, token: key }
      : { kind: "none", provider: provider as AuthProvider };
    return { adapter, callOptions, credential, retry, provider, baseUrl: baseUrl ?? custom.baseUrl };
  }

  const credentialProvider = provider as AuthProvider;
  const credential = await resolveCredential(credentialProvider, { sessionKey: options.sessionKey });
  if (provider === "kimi") {
    const scope = await kimiOauthAccountScope(credential);
    setKimiAccountScope(scope);
    if (credential.kind === "oauth" && !baseUrl && !config.providers.kimi && !isKimiCodeModel(model)) {
      options.signal?.throwIfAborted();
      await discoverKimiModel(model, config, credential, options.signal);
      options.signal?.throwIfAborted();
      if (await kimiOauthAccountScope() !== scope) throw new Error("Kimi credential changed during model discovery; retry the request.");
    }
  }
  // Discover unknown OAuth models before rejecting them. A subscription catalog
  // is also independent of a configured OpenAI-compatible endpoint.
  if (provider === "openai" && credential.kind === "oauth"
    && ((!baseUrl && !oauthServesModel("openai", model))
      || (baseUrl && !config.providers.openai && options.baseUrl === undefined
        && !isLiveProviderModel("openai", model, { openaiBaseUrl: baseUrl })))) {
    options.signal?.throwIfAborted();
    const accountScope = await openAIOauthAccountScope(credential);
    if (accountScope && !hasConfirmedCodexCatalog(accountScope)) {
      let discovery = codexCatalogInFlight.get(accountScope);
      if (!discovery) {
        // One caller's cancellation must not cancel another agent's catalog read.
        discovery = listProviderModels("openai", { config, codexCatalog: true });
        codexCatalogInFlight.set(accountScope, discovery);
        void discovery.finally(() => codexCatalogInFlight.delete(accountScope)).catch(() => {});
      }
      const signal = options.signal;
      if (signal) {
        const aborted = Promise.withResolvers<never>();
        const onAbort = () => aborted.reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          signal.throwIfAborted();
          await Promise.race([discovery, aborted.promise]);
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      } else {
        await discovery;
      }
    }
    options.signal?.throwIfAborted();
    if (await openAIOauthAccountScope() !== accountScope) {
      throw new Error("OpenAI credential changed during model discovery; retry the request.");
    }
    // Never infer cloud eligibility from the bundled snapshot when discovery fails.
    if (accountScope && hasConfirmedCodexCatalog(accountScope) && isCodexModel(model, accountScope)) {
      baseUrl = undefined;
      callOptions.baseUrl = undefined;
    }
  }
  let effective = provider === "kimi" && baseUrl && credential.kind === "oauth"
    ? (config.providers.kimi ? { kind: "api_key" as const, provider: "kimi" as const, token: config.providers.kimi } : { kind: "none" as const, provider: "kimi" as const })
    : effectiveCredentialForProvider(credentialProvider, credential, config, model);
  if (credential.kind === "oauth" && effective.kind === "api_key" && apiKeyPoolFor(credentialProvider, config).length > 1) {
    const pooledKey = await resolveCredential(credentialProvider, { sessionKey: options.sessionKey, preferKind: "api_key" });
    if (pooledKey.kind === "api_key") effective = pooledKey;
  }
  const isLocalOpenAi = provider === "openai" && !!baseUrl;
  if (provider === "openai" && effective.kind === "oauth" && !isLocalOpenAi && !oauthServesModel("openai", model)) {
    throw new Error(
      `OpenAI OAuth 자격증명은 Codex 모델(${CODEX_MODELS.join("/")})만 지원. OPENAI_API_KEY를 설정하거나 모델을 변경하세요`
    );
  }
  if (provider === "kimi" && effective.kind === "oauth" && !oauthServesModel("kimi", model)) {
    throw new Error(
      `Kimi OAuth (Kimi Code subscription) serves only the Kimi Code models (${KIMI_CODE_MODELS.join(", ")}). Set KIMI_API_KEY for Moonshot API models, or pick a Kimi Code model with /model.`,
    );
  }
  if (effective.kind === "none" && !isLocalOpenAi && !(provider === "kimi" && baseUrl)) {
    throw new Error(
      `No credential for provider '${provider}'. Run 'jeo setup', 'jeo auth login', or set ${provider.toUpperCase()}_API_KEY / ${provider.toUpperCase()}_OAUTH_TOKEN.`
    );
  }
  return { adapter, callOptions, credential: credentialForCall(provider, effective, config, baseUrl), retry, provider, baseUrl };
}

/** Hard wall-clock cap for a single NON-streaming provider request (service-readiness: a
 *  blackholed/unreachable provider must not hang the agent or `jeo team`). Unlike the
 *  streaming idle watchdog, this path collects an opaque buffered body (`response.json()`,
 *  or an internally-streamed collect in codexResponsesCall / antigravity.call) and exposes
 *  no per-chunk signal — so a wall clock is the only lever and a wire heartbeat cannot help.
 *  Raised 120s → 300s → 30min across two rounds of the SAME false-failure: non-interactive
 *  turns (callLlm WITHOUT onToken — compaction, ralplan, deep-interview, memory distill,
 *  goal-verify, and subagent/autopilot engine steps) route here, and a HIGH/XHIGH reasoning
 *  effort completion (GPT-5.5/o3-class) legitimately exceeds 300s — OpenAI's own guidance is
 *  that xhigh trades latency for depth deliberately. Too-tight, it aborts an alive call, the
 *  attempt budget exhausts, and the turn STOPS — exactly the false-failure the streaming
 *  watchdog guards, on the path the wire heartbeat never reaches. 30min matches both
 *  `turnMaxMs()`'s own vetted stall-budget default AND the OBSERVED ~20-30min infra-side
 *  connection-duration cap on OpenAI's Codex/ChatGPT backend (see socket-closed handling
 *  above) — genuinely dead connections still fail fast via TCP/TLS errors well before this;
 *  this wall clock exists only for the "server accepted the request and went silent" case. */
const DEFAULT_CALL_TIMEOUT_MS = 30 * 60_000;

/** Per-chunk idle cap for streaming: a stream that emits NOTHING for this long is
 *  aborted, but a healthy long generation (chunks keep arriving) runs unbounded —
 *  unlike a single wall-clock cap that would kill a long-but-active stream.
 *  Set to 300s (not 120s): the wire-level heartbeat already re-arms this watchdog on
 *  ANY bytes (keepalive/ping) from remote providers, so this cap now only bites the
 *  GENUINELY-silent case — chiefly local backends (Ollama / llama.cpp) whose model
 *  load + prompt-eval before the first token emits zero bytes and no keepalive, and
 *  can easily exceed 120s on modest hardware or a large context. A too-tight cap there
 *  aborts an alive-but-quiet generation, retries re-incur the same slow first byte, the
 *  attempt budget exhausts, and the turn STOPS — the exact false-failure this guards.
 *  Opt-in override via JEO_STREAM_IDLE_MS for reasoning/local workloads whose silent
 *  phase runs longer still; Ctrl-C remains the interactive escape for a truly dead one. */
const STREAM_IDLE_TIMEOUT_MS = 300_000;

/** Combine two abort signals into one — neither the caller's cancel nor the timeout
 *  is ever silently dropped. `AbortSignal.any` is native on every Bun this CLI runs on
 *  (shipped in Bun 1.1.13; `src/cli.ts` hard-enforces `engines.bun: ">=1.3.14"` at
 *  process start, so a manual polyfill fallback would be permanently unreachable). */
function composeAbort(a: AbortSignal | undefined, b: AbortSignal): AbortSignal {
  return a ? AbortSignal.any([a, b]) : b;
}

/** Compose the caller's signal (if any) with a fresh per-attempt timeout whose
 *  timer is cleared on `cleanup()` so completed calls do not leak timers. */
function withTimeoutScope(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; cleanup: () => void } {
  if (signal?.aborted) return { signal, cleanup: () => {} };
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => {
    timeoutCtrl.abort(new DOMException(`The operation timed out after ${ms} ms`, "TimeoutError"));
  }, ms);
  return {
    signal: composeAbort(signal, timeoutCtrl.signal),
    cleanup: () => clearTimeout(timer),
  };
}

/**
 * Stream wrapper that retries ONLY the initial connection — before any chunk is
 * yielded — so a transient 429/5xx on stream connect recovers (the non-streaming
 * call path already retried; the stream path previously had no retry). A failure
 * after the first token propagates (retrying would duplicate emitted output).
 */
export interface StreamIdleOptions {
  /** Abort + reject if no chunk arrives within this many ms (per-chunk, not total). */
  idleMs: number;
  /** Optional OVERALL wall-clock deadline (epoch ms) — round-14, architect #7.
   *  Default absent: per-chunk idle alone keeps long ACTIVE generations alive.
   *  Non-interactive contexts opt in (JEO_STREAM_MAX_MS) so a slow-drip stream
   *  (one token every idleMs-ε) cannot run unbounded. */
  deadlineAt?: number;
  /** Epoch-ms of the most recent stream ACTIVITY, including reasoning/thinking deltas
   *  that are routed to onReasoning and never yielded as a chunk. A long "thinking"
   *  phase that streams thought tokens keeps bumping this, so the per-chunk idle
   *  watchdog re-arms instead of falsely aborting an actively-reasoning stream. Absent
   *  → only a yielded chunk counts as activity (legacy behaviour). */
  lastActivityAt?: () => number;
  resolveIdleMs?: () => number;
  onIdle?: () => void;
}

/** Handle returned by {@link idleWatchdog}: races a single `next()` promise against
 *  the idle/overall timer without accumulating reaction closures across chunks. */
export interface StreamWatchdogHandle {
  race: <T>(nextPromise: Promise<T>) => Promise<T>;
  cleanup: () => void;
  touch: () => void;
}

/** One watchdog per stream attempt. Reused across `iter.next()` calls so a busy
 *  stream does not allocate a Promise+timer pair per yielded chunk and completed
 *  chunks retain zero reaction closures on the watchdog.
 *
 *  Idle measurement fallback: when the caller has no `lastActivityAt` (the common
 *  case — most providers never wire reasoning-progress tracking), idle time MUST be
 *  measured against the last moment a chunk actually arrived, not against `Date.now()`
 *  re-sampled on every internal re-arm — the latter makes `now - lastAct` collapse to
 *  ~0 forever, so the idle timer can never fire and a genuinely stalled stream hangs
 *  forever instead of timing out. `touch()` (called by the consumer after each
 *  received chunk) advances this fallback baseline; `lastActivityAt`, when provided,
 *  takes precedence once it advances past `attemptStartedAt` (preventing a stale
 *  timestamp from a prior failed retry attempt from aborting retry #2 in 0ms). */
function idleWatchdog(idle: StreamIdleOptions): StreamWatchdogHandle {
  let timer: Timer | undefined;
  const attemptStartedAt = Date.now();
  let lastChunkAt = attemptStartedAt;
  let stopped = false;
  let idleErr: Error | undefined;
  let waiter: ((err: Error) => void) | undefined;

  const fail = (err: Error) => {
    if (stopped || idleErr) return;
    idleErr = err;
    timer = undefined;
    const notify = waiter;
    waiter = undefined;
    notify?.(err);
  };

  const arm = () => {
    if (stopped || idleErr) return;
    const now = Date.now();
    const overallRemaining = idle.deadlineAt !== undefined ? idle.deadlineAt - now : Infinity;
    if (overallRemaining <= 0) {
      idle.onIdle?.();
      fail(new Error(`stream exceeded the overall deadline (JEO_STREAM_MAX_MS) — slow-drip stream aborted`));
      return;
    }
    const effectiveIdleMs = idle.resolveIdleMs ? idle.resolveIdleMs() : idle.idleMs;
    const lastAct = idle.lastActivityAt ? Math.max(attemptStartedAt, idle.lastActivityAt()) : lastChunkAt;
    const idleRemaining = effectiveIdleMs - (now - lastAct);
    const wait = Math.min(idleRemaining, overallRemaining);
    if (wait <= 0) {
      idle.onIdle?.();
      fail(new Error(`stream idle for ${effectiveIdleMs}ms (no chunk) — provider sent no token within the idle window (load or long thinking); retrying. Raise JEO_STREAM_IDLE_MS or lower the thinking level if this persists.`));
      return;
    }
    timer = setTimeout(arm, wait);
  };
  arm();

  return {
    race<T>(nextPromise: Promise<T>): Promise<T> {
      if (idleErr) {
        nextPromise.catch(() => {});
        return Promise.reject(idleErr);
      }
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onIdleError = (err: Error) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        waiter = onIdleError;
        nextPromise.then(
          val => {
            if (settled) return;
            settled = true;
            if (waiter === onIdleError) waiter = undefined;
            resolve(val);
          },
          err => {
            if (settled) return;
            settled = true;
            if (waiter === onIdleError) waiter = undefined;
            reject(err);
          },
        );
      });
    },
    cleanup: () => {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      waiter = undefined;
    },
    touch: () => {
      lastChunkAt = Date.now();
    },
  };
}

/** `iter.next()`, racing the stream-attempt watchdog AND (when set) the overall deadline.
 *  The watchdog re-arms while reasoning activity (idle.lastActivityAt) keeps advancing,
 *  so a model that streams thinking tokens for longer than idleMs before emitting visible
 *  text is NOT mistaken for a stalled stream — only a genuinely silent stream aborts. */
async function nextMaybeIdle(iter: AsyncIterator<string>, watchdog?: StreamWatchdogHandle): Promise<IteratorResult<string>> {
  if (!watchdog) return iter.next();
  return watchdog.race(iter.next());
}

/** Overall stream wall-clock from the environment. Defaults to the same hard bound as
 *  callTimeoutMs() (DEFAULT_CALL_TIMEOUT_MS, 30min) so the streaming path has parity with
 *  the non-streaming call()/fallback path — a stream that stays connected and keeps
 *  emitting SOMETHING (SSE keepalives, reasoning deltas) re-arms the per-chunk idle
 *  watchdog forever and would otherwise never resolve or reject. Bug fix: this previously
 *  defaulted to 300s (DEFAULT_CALL_TIMEOUT_MS's OLD value, before it too was raised) —
 *  that false-failed any HIGH/XHIGH-reasoning-effort model (GPT-5.5/o3-class) whose
 *  ACTIVELY-emitting completion legitimately ran past 5 minutes, killing a healthy
 *  generation with "stream exceeded the overall deadline" despite continuous activity.
 *  JEO_STREAM_MAX_MS explicitly set to a positive number overrides the default; explicitly
 *  set to 0 disables the overall deadline entirely (mirrors JEO_TURN_MAX_MS's own
 *  0-disables convention) for advanced users with genuinely long-running reasoning models. */
export function streamMaxMs(env?: Record<string, string | undefined>): number | undefined {
  const raw = jeoEnv("STREAM_MAX_MS", env);
  if (raw === undefined || raw === "") return DEFAULT_CALL_TIMEOUT_MS;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_CALL_TIMEOUT_MS;
  return n === 0 ? undefined : n;
}

/** Per-chunk idle cap (ms) from the environment, falling back to a thinking-aware
 *  built-in default (300s baseline, 600s for `high`, 900s for `xhigh`, 1200s for `max`).
 *  Explicit positive `JEO_STREAM_IDLE_MS` always overrides. */
export function streamIdleMs(
  env?: Record<string, string | undefined>,
  reasoningEffort?: CallOptions["reasoningEffort"] | ThinkLevel,
): number {
  const raw = jeoEnv("STREAM_IDLE_MS", env);
  const n = raw !== undefined ? parseInt(raw, 10) : NaN;
  if (Number.isFinite(n) && n > 0) return n;
  if (reasoningEffort === "max") return 1_200_000;
  if (reasoningEffort === "xhigh") return 900_000;
  if (reasoningEffort === "high") return 600_000;
  return STREAM_IDLE_TIMEOUT_MS;
}

function stepDownReasoningEffort(
  effort: CallOptions["reasoningEffort"],
  model?: string,
): CallOptions["reasoningEffort"] {
  let next: ThinkLevel | undefined;
  if (effort === "max") next = "xhigh";
  else if (effort === "xhigh") next = "high";
  else if (effort === "high") next = "medium";
  else if (effort === "medium") next = "low";
  else if (effort === undefined) next = "low";
  else return effort;
  return model ? clampThinkingLevel(model, next) : next;
}

/** Hard wall-clock cap (ms) for a NON-streaming provider call, falling back to the
 *  built-in default. Mirrors streamIdleMs so a slow non-interactive turn (callLlm without
 *  onToken) can relax the cap via JEO_CALL_TIMEOUT_MS without a code change. */
export function callTimeoutMs(env?: Record<string, string | undefined>): number {
  const raw = jeoEnv("CALL_TIMEOUT_MS", env);
  const n = raw !== undefined ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CALL_TIMEOUT_MS;
}

export async function* retryableStream(
  makeIter: () => AsyncIterator<string>,
  retry: RetryOptions,
  idle?: StreamIdleOptions,
): AsyncGenerator<string> {
  let cleanupWatchdog = () => {};
  let touchWatchdog = () => {};
  let iter: AsyncIterator<string> | undefined;
  let iterDone = false;
  try {
    const init = await withRetry(async () => {
      cleanupWatchdog();
      if (iter && !iterDone) {
        await iter.return?.().catch(() => {});
      }
      iter = undefined;
      iterDone = false;
      const it = makeIter();
      iter = it;
      const w = idle ? idleWatchdog(idle) : undefined;
      cleanupWatchdog = w?.cleanup ?? (() => {});
      touchWatchdog = w?.touch ?? (() => {});
      const f = await nextMaybeIdle(it, w);
      if (f.done) iterDone = true;
      else touchWatchdog();
      return { iter: it, first: f, watchdog: w };
    }, retry);
    iter = init.iter;
    const { first, watchdog } = init;
    if (!first.done) {
      yield first.value;
      for (;;) {
        let n: IteratorResult<string>;
        try {
          n = await nextMaybeIdle(iter, watchdog);
        } catch (err) {
          if (isStreamIdleError(err) && err && typeof err === "object") {
            Object.assign(err, { midStreamIdle: true });
          }
          throw err;
        }
        if (n.done) {
          iterDone = true;
          break;
        }
        touchWatchdog();
        yield n.value;
      }
    }
  } finally {
    cleanupWatchdog();
    if (!iterDone) {
      await iter?.return?.().catch(() => {});
    }
  }
}

function errorStatusOf(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null && "status" in err) {
    const raw = err.status;
    const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (Number.isFinite(n)) return n;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = /\bHTTP\s+(\d{3})\b|\b(401|402|403|429)\b/.exec(msg);
  return match ? Number(match[1] ?? match[2]) : undefined;
}

function isPoolRotatableError(err: unknown): boolean {
  if (isUsageLimitError(err) || isRateLimitError(err)) return true;
  const status = errorStatusOf(err);
  if (status === 401 || status === 402 || status === 403 || status === 429 || status === 529) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /insufficient credit|credit balance|insufficient_balance|billing (?:is )?not enabled|billing_hard_limit|free trial quota|rejected the credential|overloaded_error|too many requests|resource_exhausted/i.test(msg);
}

function isAuthRejectionError(err: unknown): boolean {
  const status = errorStatusOf(err);
  return status === 401 || status === 403;
}

function formatRotationNotice(
  provider: ProviderName,
  rotation: RotateCredentialResult,
): string {
  const fromWho = rotation.fromLabel ? ` (${rotation.fromLabel})` : "";
  const toWho = rotation.toLabel ? ` (${rotation.toLabel})` : "";
  const reason = rotation.reason.replace(/_/g, " ");
  return `[auth-pool] ${provider} account #${rotation.fromIndex + 1}${fromWho} hit ${reason} — rotating to account #${rotation.toIndex + 1}/${rotation.total}${toWho}`;
}

function normalizeRotatedCredential(provider: ProviderName, cred: Credential): Credential {
  if (provider === "xai" && cred.kind === "api_key") {
    return xaiCredential(cred.token);
  }
  return cred;
}

function buildPoolRetryOptions(baseRetry: RetryOptions, canRotateNow: boolean): RetryOptions {
  if (!canRotateNow) return baseRetry;
  const basePred = baseRetry.isRetryable ?? defaultRetryable;
  return {
    ...baseRetry,
    isRetryable: (err, attempt) => {
      if (isPoolRotatableError(err)) return false;
      return basePred(err, attempt);
    },
  };
}


const MAX_OAUTH_POOL_WRAP_CYCLES = 1;

interface PoolLoopState {
  activeCredential: Credential;
  triedTokens: Set<string>;
  refreshedCurrent: boolean;
  wrapCycles: number;
}

function formatWrapNotice(provider: ProviderName, wrap: WrapPoolResult): string {
  const toWho = wrap.toLabel ? ` (${wrap.toLabel})` : "";
  const refreshDetail =
    wrap.refreshedCount > 0 ? `refreshed ${wrap.refreshedCount}` : "reloaded pool from start";
  return `[auth-pool] ${provider} pool exhausted — wrapped to #${wrap.toIndex + 1}/${wrap.total}${toWho} (${refreshDetail})`;
}

async function canRotateOrWrapPool(
  authProvider: AuthProvider,
  state: PoolLoopState,
  opts: { allowGeminiFallback: boolean; model?: string },
): Promise<boolean> {
  if (state.activeCredential.kind === "none") return false;
  if (await hasUnblockedPoolSibling(authProvider, state.activeCredential, opts)) {
    return true;
  }
  if (state.activeCredential.kind === "oauth" && state.wrapCycles < MAX_OAUTH_POOL_WRAP_CYCLES) {
    const poolSize = await getOAuthPoolSize(authProvider, {
      allowGeminiFallback: opts.allowGeminiFallback,
    });
    if (poolSize >= 2) return true;
  }
  return false;
}

async function advanceCredentialOnError(
  provider: ProviderName,
  authProvider: AuthProvider,
  state: PoolLoopState,
  err: unknown,
  opts: {
    sessionKey?: string;
    allowGeminiFallback: boolean;
    model?: string;
    onNotice?: (message: string) => void;
  },
): Promise<boolean> {
  if (state.activeCredential.kind === "none") return false;

  if (
    isAuthRejectionError(err) &&
    state.activeCredential.kind === "oauth" &&
    !state.refreshedCurrent &&
    isOAuthProvider(state.activeCredential.provider)
  ) {
    state.refreshedCurrent = true;
    const refreshed = await refreshOAuthToken(state.activeCredential.provider, {
      token: state.activeCredential.token,
      force: true,
    }).catch(() => undefined);
    if (
      refreshed?.refreshed &&
      refreshed.credential.kind === "oauth" &&
      refreshed.credential.token !== state.activeCredential.token
    ) {
      state.activeCredential = normalizeRotatedCredential(provider, refreshed.credential);
      if (state.activeCredential.kind !== "none") {
        state.triedTokens.add(state.activeCredential.token);
      }
      return true;
    }
  }

  const rotation = await rotateCredential(authProvider, state.activeCredential, err, {
    sessionKey: opts.sessionKey,
    allowGeminiFallback: opts.allowGeminiFallback,
    model: opts.model,
  });
  if (
    rotation.rotated &&
    rotation.credential.kind !== "none" &&
    !state.triedTokens.has(rotation.credential.token)
  ) {
    state.triedTokens.add(rotation.credential.token);
    state.refreshedCurrent = false;
    state.activeCredential = normalizeRotatedCredential(provider, rotation.credential);
    if (provider === "kimi") {
      setKimiAccountScope(await kimiOauthAccountScope(state.activeCredential));
    }
    opts.onNotice?.(formatRotationNotice(provider, rotation));
    return true;
  }

  if (state.activeCredential.kind === "oauth" && state.wrapCycles < MAX_OAUTH_POOL_WRAP_CYCLES) {
    const poolSize = await getOAuthPoolSize(authProvider, {
      allowGeminiFallback: opts.allowGeminiFallback,
    });
    if (poolSize >= 2) {
      const wrap = await wrapAndRefreshOAuthPool(authProvider, {
        sessionKey: opts.sessionKey,
        allowGeminiFallback: opts.allowGeminiFallback,
        model: opts.model,
        forceRefresh: true,
      });
      if (wrap.wrapped && wrap.credential.kind !== "none") {
        state.wrapCycles++;
        state.triedTokens.clear();
        state.triedTokens.add(wrap.credential.token);
        state.refreshedCurrent = false;
        state.activeCredential = normalizeRotatedCredential(provider, wrap.credential);
        if (provider === "kimi") {
          setKimiAccountScope(await kimiOauthAccountScope(state.activeCredential));
        }
        opts.onNotice?.(formatWrapNotice(provider, wrap));
        return true;
      }
    }
  }

  return false;
}
export function createModelManager(resolve = resolveCall): ModelManager {
  return {
    resolveProvider,
    async call(messages, options = {}) {
      const { adapter, callOptions, credential, retry, provider, baseUrl } = await resolve(options);
      if (credential.kind === "none") {
        const callAttempt = async () => {
          const scope = currentUsageScope();
          const attempt = scope && createUsageAttempt({ ...scope, provider, model: callOptions.model });
          const timeout = withTimeoutScope(callOptions.signal, callTimeoutMs());
          try {
            return await adapter.call(messages, { ...callOptions, onUsageSnapshot: usage => attempt?.onUsage(usage), onUsage: usage => { attempt?.onUsage(usage); callOptions.onUsage?.(usage); }, signal: timeout.signal }, credential);
          } finally {
            timeout.cleanup();
            attempt?.finish();
          }
        };
        return withConnectionContext(() => withRetry(callAttempt, retry), provider, baseUrl);
      }

      const authProvider = provider as AuthProvider;
      const allowGeminiFallback = provider === "antigravity" && credential.provider === "gemini";
      const poolState: PoolLoopState = {
        activeCredential: credential,
        triedTokens: new Set<string>([credential.token]),
        refreshedCurrent: false,
        wrapCycles: 0,
      };

      while (true) {
        const canRotate = await canRotateOrWrapPool(authProvider, poolState, {
          allowGeminiFallback,
          model: callOptions.model,
        });
        const attemptRetry = buildPoolRetryOptions(retry, canRotate);
        const callAttempt = async () => {
          const scope = currentUsageScope();
          const attempt = scope && createUsageAttempt({ ...scope, provider, model: callOptions.model });
          const timeout = withTimeoutScope(callOptions.signal, callTimeoutMs());
          try {
            return await adapter.call(
              messages,
              {
                ...callOptions,
                onUsageSnapshot: usage => attempt?.onUsage(usage),
                onUsage: usage => {
                  attempt?.onUsage(usage);
                  callOptions.onUsage?.(usage);
                },
                signal: timeout.signal,
              },
              poolState.activeCredential,
            );
          } finally {
            timeout.cleanup();
            attempt?.finish();
          }
        };
        try {
          return await withConnectionContext(() => withRetry(callAttempt, attemptRetry), provider, baseUrl);
        } catch (err) {
          if (callOptions.signal?.aborted || !isPoolRotatableError(err)) throw err;
          const advanced = await advanceCredentialOnError(provider, authProvider, poolState, err, {
            sessionKey: callOptions.sessionKey,
            allowGeminiFallback,
            model: callOptions.model,
            onNotice: options.onNotice,
          });
          if (!advanced) throw err;
        }
      }
    },
    async *stream(messages, options = {}) {
      const { adapter, callOptions, credential, retry, provider, baseUrl } = await resolve(options, "stream");
      if (adapter.stream) {
        const streamFn = adapter.stream.bind(adapter);
        const authProvider = provider as AuthProvider;
        const allowGeminiFallback = provider === "antigravity" && credential.provider === "gemini";
        const poolState: PoolLoopState = {
          activeCredential: credential,
          triedTokens: new Set<string>(credential.kind !== "none" ? [credential.token] : []),
          refreshedCurrent: false,
          wrapCycles: 0,
        };

        while (true) {
          const canRotate = await canRotateOrWrapPool(authProvider, poolState, {
            allowGeminiFallback,
            model: callOptions.model,
          });
          const attemptRetry = buildPoolRetryOptions(retry, canRotate);
          const abortRef: { current: AbortController | null } = { current: null };
          let usageAttempt: UsageAttempt | undefined;
          let lastActivityAt = Date.now();
          const bump = () => { lastActivityAt = Date.now(); };
          let currentEffort: CallOptions["reasoningEffort"] = callOptions.reasoningEffort;
          const userOnReasoning = callOptions.onReasoning;
          const userOnReasoningStart = callOptions.onReasoningStart;
          const liveOptions: CallOptions = {
            ...callOptions,
            onReasoning: (delta: string) => { bump(); userOnReasoning?.(delta); },
            onReasoningStart: () => { bump(); userOnReasoningStart?.(); },
            onStreamActivity: bump,
          };
          const userOnRetry = attemptRetry.onRetry;
          const streamRetry: RetryOptions = {
            ...attemptRetry,
            onRetry: (attempt, err, delayMs) => {
              if (isStreamIdleError(err)) {
                const prevEffort = currentEffort;
                currentEffort = stepDownReasoningEffort(currentEffort, callOptions.model);
                logOpsEvent({
                  level: "warn",
                  category: "stream",
                  event: "stream_idle_retry",
                  message: err instanceof Error ? err.message : String(err),
                  data: {
                    provider,
                    model: callOptions.model,
                    attempt,
                    delayMs: Math.round(delayMs),
                    prevReasoningEffort: prevEffort ?? "default",
                    nextReasoningEffort: currentEffort ?? "default",
                  },
                });
              }
              return userOnRetry ? userOnRetry(attempt, err, delayMs) : undefined;
            },
          };
          const makeIter = () => {
            bump();
            usageAttempt?.finish();
            const scope = currentUsageScope();
            usageAttempt = scope ? createUsageAttempt({ ...scope, provider, model: callOptions.model }) : undefined;
            const thisAttempt = usageAttempt;
            const currentAttempt = new AbortController();
            abortRef.current = currentAttempt;
            const signal = composeAbort(callOptions.signal, currentAttempt.signal);
            const onUsage: CallOptions["onUsage"] = usage => { thisAttempt?.onUsage(usage); liveOptions.onUsage?.(usage); };
            return streamFn(
              messages,
              { ...liveOptions, reasoningEffort: currentEffort, onUsageSnapshot: usage => thisAttempt?.onUsage(usage), onUsage, signal },
              poolState.activeCredential,
            )[Symbol.asyncIterator]();
          };
          const maxMs = streamMaxMs();
          let yieldedAny = false;
          try {
            for await (const chunk of retryableStream(makeIter, streamRetry, {
              idleMs: streamIdleMs(undefined, currentEffort),
              resolveIdleMs: () => streamIdleMs(undefined, currentEffort),
              ...(maxMs !== undefined ? { deadlineAt: Date.now() + maxMs } : {}),
              lastActivityAt: () => lastActivityAt,
              onIdle: () => abortRef.current?.abort(),
            })) {
              yieldedAny = true;
              yield chunk;
            }
            return;
          } catch (err) {
            if (!yieldedAny && isStreamIdleError(err)) {
              logOpsEvent({
                level: "error",
                category: "stream",
                event: "stream_idle_exhausted",
                message: err instanceof Error ? err.message : String(err),
                data: { provider, model: callOptions.model, canRotate },
              });
            }
            if (
              yieldedAny ||
              callOptions.signal?.aborted ||
              poolState.activeCredential.kind === "none" ||
              !(isPoolRotatableError(err) || isStreamIdleError(err))
            ) {
              if (isConnectionError(err)) throw new ConnectionContextError(provider, baseUrl, err);
              throw err;
            }
            const advanced = await advanceCredentialOnError(provider, authProvider, poolState, err, {
              sessionKey: callOptions.sessionKey,
              allowGeminiFallback,
              model: callOptions.model,
              onNotice: options.onNotice,
            });
            if (!advanced) {
              if (isConnectionError(err)) throw new ConnectionContextError(provider, baseUrl, err);
              throw err;
            }
          } finally {
            abortRef.current?.abort();
            usageAttempt?.finish();
          }
        }
      } else {
        // Fallback: providers without streaming yield the full response as one chunk.
        const authProvider = provider as AuthProvider;
        const allowGeminiFallback = provider === "antigravity" && credential.provider === "gemini";
        const poolState: PoolLoopState = {
          activeCredential: credential,
          triedTokens: new Set<string>(credential.kind !== "none" ? [credential.token] : []),
          refreshedCurrent: false,
          wrapCycles: 0,
        };

        while (true) {
          const canRotate = await canRotateOrWrapPool(authProvider, poolState, {
            allowGeminiFallback,
            model: callOptions.model,
          });
          const attemptRetry = buildPoolRetryOptions(retry, canRotate);
          const callAttempt = async () => {
            const scope = currentUsageScope();
            const usageAttempt = scope && createUsageAttempt({ ...scope, provider, model: callOptions.model });
            const timeout = withTimeoutScope(callOptions.signal, callTimeoutMs());
            try {
              return await adapter.call(
                messages,
                { ...callOptions, onUsageSnapshot: usage => usageAttempt?.onUsage(usage), onUsage: usage => { usageAttempt?.onUsage(usage); callOptions.onUsage?.(usage); }, signal: timeout.signal },
                poolState.activeCredential,
              );
            } finally {
              timeout.cleanup();
              usageAttempt?.finish();
            }
          };
          try {
            yield await withConnectionContext(() => withRetry(callAttempt, attemptRetry), provider, baseUrl);
            return;
          } catch (err) {
            if (callOptions.signal?.aborted || poolState.activeCredential.kind === "none" || !isPoolRotatableError(err)) {
              throw err;
            }
            const advanced = await advanceCredentialOnError(provider, authProvider, poolState, err, {
              sessionKey: callOptions.sessionKey,
              allowGeminiFallback,
              model: callOptions.model,
              onNotice: options.onNotice,
            });
            if (!advanced) throw err;
          }
        }
      }
    },
  };
}
