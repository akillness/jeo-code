import type { Config } from "../agent/state";
import { apiKeyFor, hasOAuthConfigured, oauthEntryDead, type AuthProvider } from "../auth";
import {
  MODEL_CATALOG,
  catalogMetadata,
  compareReleaseDate,
  findLiveCatalogModel,
  liveProviderCatalogModels,
  type CatalogModel,
} from "./model-catalog";
import type { ProviderModelsResult } from "./model-discovery";
import { modelServableWithConfig, qualifyModelId } from "./model-manager";
import { allCompatProviders, openaiCompatDef } from "./providers/openai-compatible-catalog";
import {
  customProviderDef,
  normalizeProviderId,
  stripProviderPrefix,
  toCustomProviderDef,
} from "./providers/custom-providers";
import type { ProviderName } from "./types";

export type ModelSizeClass = "small" | "mid" | "large";

const MID_TOKENS = new Set(["medium", "mid", "standard", "balanced"]);
const LARGE_TOKENS = new Set(["xhigh", "max", "opus", "ultra", "fable", "mythos", "large", "heavy"]);
const SMALL_TOKENS = new Set(["haiku", "mini", "nano", "lite", "small", "tiny", "low", "fast"]);
const MID_FAMILY_TOKENS = new Set(["sonnet", "pro", "plus"]);
const PARAM_SIZE_RE = /^(?:a)?(\d+(?:\.\d+)?)b$/;

const NON_CHAT_MODEL_RE =
  /(?:^|[-_/:.])(text-embedding|embedding|embed|gpt-image|image|tts|whisper|dall-e|moderation|omni-moderation|realtime|audio|imagen|veo|sora|lyria|transcribe|aqa|nano-banana|rerank|babbage|davinci|guard|bge)(?:[-_/:.]|$)/i;

function tokenizeForClassification(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[-_/ ():,]+|(?<!\d)\.(?!\d)/)
    .filter(Boolean);
}

function classifyTokens(tokens: readonly string[]): ModelSizeClass | null {
  const isOpenAiFamily = tokens.includes("gpt") || tokens.some(t => /^o\d+$/.test(t));

  // Explicit tier modifiers win before family names so e.g. `gemini-3.8-flash-medium`
  // or `gemini-4-hydrogen-low` classifies by its tier rather than base family.
  for (const t of tokens) {
    if (MID_TOKENS.has(t)) return "mid";
  }
  for (const t of tokens) {
    if (LARGE_TOKENS.has(t)) return "large";
    if (isOpenAiFamily && t === "pro") return "large";
  }
  for (const t of tokens) {
    if (SMALL_TOKENS.has(t)) return "small";
  }
  for (const t of tokens) {
    if (MID_FAMILY_TOKENS.has(t)) return "mid";
  }
  for (const t of tokens) {
    if (t === "flash") return "small";
  }
  for (const t of tokens) {
    const m = PARAM_SIZE_RE.exec(t);
    if (!m) continue;
    const b = Number(m[1]);
    if (!Number.isFinite(b) || b <= 0) continue;
    if (b <= 9) return "small";
    if (b <= 80) return "mid";
    return "large";
  }
  return null;
}

/**
 * Classify a model id (and optional catalog metadata / live display name) into
 * `small`, `mid`, `large`, or `null` (when naming gives no size signal).
 */
export function classifyModelSize(
  id: string,
  meta?: CatalogModel,
  displayName?: string,
): ModelSizeClass | null {
  if (meta?.sizeClass) return meta.sizeClass;
  const trimmed = id.trim();
  if (!trimmed) return null;
  const bare = trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1) : trimmed;

  const explicitDisplayTier = displayName?.match(/\((low|medium|high|xhigh)\)\s*$/i)?.[1]?.toLowerCase();
  if (explicitDisplayTier === "low") return "small";
  if (explicitDisplayTier === "medium") return "mid";
  if (explicitDisplayTier === "xhigh") return "large";

  const bareSize = classifyTokens(tokenizeForClassification(bare));
  if (bareSize) return bareSize;

  if (displayName) {
    return classifyTokens(tokenizeForClassification(displayName));
  }
  return null;
}

/** True when `id` looks like a chat/completion model rather than embedding/audio/image-gen/moderation. */
export function isChatCapableModelId(id: string): boolean {
  const trimmed = id.trim();
  if (!trimmed) return false;
  return !NON_CHAT_MODEL_RE.test(trimmed);
}

function stripDateStamps(text: string): string {
  return text
    .replace(/(?:^|[-_ ])20\d{2}-\d{2}-\d{2}(?=$|[-_ ])/g, " ")
    .replace(/(?:^|[-_ ])20\d{6}(?=$|[-_ ])/g, " ")
    .replace(/(?:^|[-_ ])20\d{2}(?:0[1-9]|1[0-2])(?=$|[-_ ])/g, " ")
    .replace(/(?:^|[-_ ])(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?=(?:[-_ ](?:preview|latest)|$))/gi, " ");
}

function parseVersionsFromText(text: string): number[] {
  const cleaned = stripDateStamps(text);
  const parts: number[] = [];
  const tokenRe = /(?:^|[-_/ (:a-z])(\d+(?:\.\d+)*)/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(cleaned)) !== null) {
    const rawNum = match[1]!;
    const after = cleaned[tokenRe.lastIndex] ?? "";
    // Skip parameter-size / context-window annotations like 70b, 8b, 128k, 1m.
    if (/^[bkmt]/i.test(after)) continue;
    // Skip 8-digit snapshot dates if attached without separator.
    if (/^\d{8}$/.test(rawNum)) continue;
    for (const seg of rawNum.split(".")) {
      const n = Number(seg);
      if (Number.isFinite(n)) parts.push(n);
    }
  }
  return parts;
}

/** Extract major/minor numeric version components while ignoring snapshot dates and parameter sizes. */
export function extractNumericVersion(id: string, displayName?: string): number[] {
  const trimmed = id.trim();
  const bare = trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1) : trimmed;
  const bareVersions = parseVersionsFromText(bare);
  if (bareVersions.length > 0) return bareVersions;
  return displayName ? parseVersionsFromText(displayName) : [];
}

function compareVersionsAscending(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const da = a[i] ?? 0;
    const db = b[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

interface CandidateEntry {
  id: string;
  meta?: CatalogModel;
  displayName?: string;
  size: ModelSizeClass | null;
  paramBillions?: number;
  version: number[];
}

function extractParamSizeBillions(id: string): number | undefined {
  const trimmed = id.trim();
  const bare = trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1) : trimmed;
  let largest: number | undefined;
  for (const t of tokenizeForClassification(bare)) {
    const m = PARAM_SIZE_RE.exec(t);
    if (!m) continue;
    const b = Number(m[1]);
    if (Number.isFinite(b) && b > 0 && (largest === undefined || b > largest)) {
      largest = b;
    }
  }
  return largest;
}

function thinkingRank(meta?: CatalogModel): number {
  if (!meta || meta.thinking.length === 0) return 0;
  return meta.thinking.includes("xhigh") || meta.thinking.includes("max") ? 2 : 1;
}

function compareCapabilityAscending(a: CandidateEntry, b: CandidateEntry): number {
  if (a.paramBillions !== undefined && b.paramBillions !== undefined && a.paramBillions !== b.paramBillions) {
    return a.paramBillions - b.paramBillions;
  }
  if (a.meta && b.meta) {
    const rA = a.meta.thinking.length > 0 ? 1 : 0;
    const rB = b.meta.thinking.length > 0 ? 1 : 0;
    if (rA !== rB) return rA - rB;
  }
  if (a.meta?.releaseDate && b.meta?.releaseDate) {
    const recency = compareReleaseDate(a.meta.releaseDate, b.meta.releaseDate);
    if (recency !== 0) return recency;
  }
  const ver = compareVersionsAscending(a.version, b.version);
  if (ver !== 0) return ver;
  if (a.meta && b.meta) {
    const tDiff = thinkingRank(a.meta) - thinkingRank(b.meta);
    if (tDiff !== 0) return tDiff;
    if (a.meta.maxOutputTokens !== b.meta.maxOutputTokens) {
      return a.meta.maxOutputTokens - b.meta.maxOutputTokens;
    }
    if (a.meta.contextTokens !== b.meta.contextTokens) {
      return a.meta.contextTokens - b.meta.contextTokens;
    }
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Pick a balanced mid-tier (중간급) model from an arbitrary list of model ids.
 * Prefers explicitly mid-classified models (newest/strongest among mid), falls back
 * to the symmetric middle of unclassified models, then strongest small, then smallest large.
 */
export function pickMidTierModelFromList(
  models: readonly string[],
  opts: { provider?: ProviderName; displayNames?: Record<string, string> } = {},
): string | undefined {
  const dedupedRaw: string[] = [];
  const seenRaw = new Set<string>();
  for (const m of models) {
    const t = typeof m === "string" ? m.trim() : "";
    if (!t || seenRaw.has(t)) continue;
    seenRaw.add(t);
    dedupedRaw.push(t);
  }
  if (dedupedRaw.length === 0) return undefined;

  const chatFiltered = dedupedRaw.filter(isChatCapableModelId);
  const workingRaw = chatFiltered.length > 0 ? chatFiltered : dedupedRaw;

  const seenCanonical = new Set<string>();
  const allEntries: CandidateEntry[] = [];
  const provPrefix = opts.provider ? `${opts.provider.toLowerCase()}/` : "";
  for (const rawId of workingRaw) {
    const id = opts.provider
      ? rawId.toLowerCase().startsWith(provPrefix)
        ? rawId
        : qualifyModelId(rawId, opts.provider)
      : rawId;
    if (!id || seenCanonical.has(id)) continue;
    seenCanonical.add(id);
    const meta = findLiveCatalogModel(id) ?? catalogMetadata(id);
    const displayName = opts.displayNames?.[id] ?? opts.displayNames?.[rawId];
    allEntries.push({
      id,
      meta,
      displayName,
      size: classifyModelSize(id, meta, displayName),
      paramBillions: extractParamSizeBillions(id),
      version: extractNumericVersion(id, displayName),
    });
  }

  const nonLimited = allEntries.filter(e => !e.meta?.limitedAvailability);
  const entries = nonLimited.length > 0 ? nonLimited : allEntries;
  if (entries.length === 0) return undefined;

  const small: CandidateEntry[] = [];
  const mid: CandidateEntry[] = [];
  const large: CandidateEntry[] = [];
  const unclassified: CandidateEntry[] = [];

  for (const entry of entries) {
    if (entry.size === "mid") mid.push(entry);
    else if (entry.size === "small") small.push(entry);
    else if (entry.size === "large") large.push(entry);
    else unclassified.push(entry);
  }

  if (mid.length > 0) {
    mid.sort(compareCapabilityAscending);
    return mid.at(-1)!.id;
  }

  if (unclassified.length > 0) {
    unclassified.sort(compareCapabilityAscending);
    const n = unclassified.length;
    if (n === 1) return unclassified[0]!.id;
    if (n === 2) {
      return small.length > 0 && large.length === 0
        ? unclassified[1]!.id
        : unclassified[0]!.id;
    }
    const low = Math.floor(n / 3);
    const high = n - Math.floor(n / 3);
    const middleSlice = unclassified.slice(low, high);
    const picked = middleSlice[Math.floor(middleSlice.length / 2)] ?? unclassified[Math.floor(n / 2)]!;
    return picked.id;
  }

  if (small.length > 0) {
    small.sort(compareCapabilityAscending);
    return small.at(-1)!.id;
  }

  if (large.length > 0) {
    large.sort(compareCapabilityAscending);
    return large[0]!.id;
  }

  return entries[0]?.id;
}

function hasLiveOAuth(entry: Config["oauth"] extends Partial<Record<AuthProvider, infer E>> ? E : unknown): boolean {
  return hasOAuthConfigured(entry as never) && !oauthEntryDead(entry as never);
}

function hasApiKey(provider: ProviderName, config: Config): boolean {
  return !!apiKeyFor(provider as AuthProvider, { providers: config.providers ?? {} });
}

function effectiveCustomDef(provider: ProviderName, config?: Config) {
  const normalized = normalizeProviderId(provider);
  const registered = customProviderDef(normalized);
  if (registered) return registered;
  const customMap = config?.customProviders ?? {};
  for (const [rawId, raw] of Object.entries(customMap)) {
    if (normalizeProviderId(rawId) !== normalized) continue;
    try {
      return toCustomProviderDef(rawId, raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function hasAnyProviderCredential(provider: ProviderName, config: Config): boolean {
  if (provider === "agy" || provider === "perplexity") return false;
  if (provider === "antigravity") {
    return hasLiveOAuth(config.oauth?.antigravity) || hasLiveOAuth(config.oauth?.gemini);
  }
  const custom = effectiveCustomDef(provider, config);
  if (custom) {
    return !custom.requiresApiKey
      || hasApiKey(custom.name, config)
      || !!custom.literalApiKey
      || !!process.env[custom.apiKeyEnv];
  }
  if (provider === "openai" && config.openaiBaseUrl) return true;
  if (hasApiKey(provider, config)) return true;
  if (provider === "gemini") return false;
  return hasLiveOAuth(config.oauth?.[provider as keyof NonNullable<Config["oauth"]>]);
}

function modelAllowedForConfig(
  provider: ProviderName,
  modelId: string,
  config?: Config,
  requireAuth = true,
  source?: ProviderModelsResult["source"],
): boolean {
  if (!config || !requireAuth) return true;
  if (provider === "gemini" && source === "oauth" && !hasApiKey("gemini", config)) return false;
  if (provider === "antigravity") {
    return hasLiveOAuth(config.oauth?.antigravity) || hasLiveOAuth(config.oauth?.gemini);
  }
  const custom = effectiveCustomDef(provider, config);
  if (custom) {
    return !custom.requiresApiKey
      || hasApiKey(custom.name, config)
      || !!custom.literalApiKey
      || !!process.env[custom.apiKeyEnv];
  }
  if (!hasApiKey(provider, config) && !(provider === "openai" && config.openaiBaseUrl)) {
    if (!LOCAL_PROVIDERS.has(provider) && provider !== "agy") {
      if (!hasLiveOAuth(config.oauth?.[provider as keyof NonNullable<Config["oauth"]>])) {
        return false;
      }
    }
  }
  return modelServableWithConfig(provider, modelId, config);
}

type MidTierSource = "live" | "catalog" | "compat";

function resolveProviderMidTierWithSource(
  provider: ProviderName,
  opts: { config?: Config; liveModels?: readonly ProviderModelsResult[]; requireAuth?: boolean } = {},
): { model: string; source: MidTierSource } | undefined {
  const requireAuth = opts.requireAuth ?? true;
  const config = opts.config;

  // 1. Explicit liveModels snapshot (passed by caller, e.g. post-discovery)
  if (opts.liveModels && opts.liveModels.length > 0) {
    const anyForProvider = opts.liveModels.filter(r => r.provider === provider);
    const matching = anyForProvider.filter(
      r => r.ok && r.models.length > 0 && (!requireAuth || r.source !== "none"),
    );
    if (matching.length > 0) {
      const mergedDisplayNames: Record<string, string> = {};
      const collected: string[] = [];
      for (const r of matching) {
        if (r.displayNames) Object.assign(mergedDisplayNames, r.displayNames);
        for (const m of r.models) {
          if (modelAllowedForConfig(provider, m, config, requireAuth, r.source)) {
            collected.push(m);
          }
        }
      }
      if (collected.length > 0) {
        const picked = pickMidTierModelFromList(collected, {
          provider,
          displayNames: Object.keys(mergedDisplayNames).length > 0 ? mergedDisplayNames : undefined,
        });
        if (picked) return { model: picked, source: "live" };
      }
    }
    // Authoritative empty/non-servable live listing for Antigravity or OpenAI must
    // never fall back to fabricating static MODEL_CATALOG availability.
    if (anyForProvider.length > 0 && (provider === "antigravity" || provider === "openai")) {
      return undefined;
    }
  }

  // 2. Process-local / cache-rehydrated live provider models
  const liveRows = liveProviderCatalogModels(config).filter(
    row => row.provider === provider && modelAllowedForConfig(provider, row.canonical, config, requireAuth),
  );
  if (liveRows.length > 0) {
    const picked = pickMidTierModelFromList(liveRows.map(r => r.canonical), { provider });
    if (picked) return { model: picked, source: "live" };
  }

  // 3. Static MODEL_CATALOG fallback filtered to authenticated/servable entries
  // Antigravity requires live/rehydrated availability when auth is enforced.
  if (!(provider === "antigravity" && requireAuth)) {
    const catalogRows = MODEL_CATALOG.filter(row => {
      if (row.provider !== provider || row.limitedAvailability) return false;
      if (config && requireAuth) {
        if (provider === "openai" && config.openaiBaseUrl) return false;
        if (!modelAllowedForConfig(provider, row.canonical, config, true)) return false;
      }
      return true;
    });
    if (catalogRows.length > 0) {
      const picked = pickMidTierModelFromList(catalogRows.map(r => r.canonical), { provider });
      if (picked) return { model: picked, source: "catalog" };
    }
  }

  // 4. Built-in OpenAI-compatible or user custom provider definitions
  const compat = openaiCompatDef(provider) ?? effectiveCustomDef(provider, config);
  if (compat) {
    if (config && requireAuth) {
      const custom = effectiveCustomDef(provider, config);
      const allowed = custom
        ? modelAllowedForConfig(custom.name, compat.defaultModel, config, true)
        : hasApiKey(provider, config);
      if (!allowed) return undefined;
    }
    const targetProvider = compat.name;
    const rawIds = [stripProviderPrefix(targetProvider, compat.defaultModel), ...(compat.knownModels ?? [])]
      .map(id => id.trim())
      .filter(id => id && id !== `${targetProvider}/`);
    const picked = pickMidTierModelFromList(rawIds, { provider: targetProvider });
    if (picked) return { model: picked, source: "compat" };
  }

  return undefined;
}

/**
 * Select the balanced mid-tier default model for a single provider, strictly
 * preferring live/authenticated models over offline catalog/compat defaults.
 */
export function selectProviderMidTierModel(
  provider: ProviderName,
  opts: { config?: Config; liveModels?: readonly ProviderModelsResult[]; requireAuth?: boolean } = {},
): string | undefined {
  return resolveProviderMidTierWithSource(provider, opts)?.model;
}

const LOCAL_PROVIDERS = new Set<ProviderName>(["ollama", "lmstudio", "llama-cpp"]);

/**
 * Discover every authenticated/live provider available under `config` and return
 * each provider's dynamically selected mid-tier model, ordered with live-confirmed
 * providers first. Never uses a hardcoded provider->model default table.
 */
export function selectAuthenticatedMidTierModels(
  config: Config,
  opts: {
    excludeProvider?: ProviderName;
    liveModels?: readonly ProviderModelsResult[];
    includeLocal?: boolean;
    includeCliSession?: boolean;
  } = {},
): Array<{ provider: ProviderName; model: string; source: MidTierSource }> {
  const includeLocal = opts.includeLocal ?? false;
  const includeCliSession = opts.includeCliSession ?? false;
  const orderedProviders: ProviderName[] = [];
  const seenProviders = new Set<ProviderName>();

  const pushProvider = (p: ProviderName) => {
    if (p === opts.excludeProvider || p === "perplexity" || seenProviders.has(p)) return;
    if (p === "agy" && !includeCliSession) return;
    if (LOCAL_PROVIDERS.has(p) && !includeLocal) return;
    seenProviders.add(p);
    orderedProviders.push(p);
  };

  if (opts.liveModels) {
    for (const r of opts.liveModels) {
      if (r.ok && r.models.length > 0 && r.source !== "none") {
        pushProvider(r.provider);
      }
    }
  }

  for (const row of liveProviderCatalogModels(config)) {
    pushProvider(row.provider);
  }

  for (const [key, val] of Object.entries(config.providers ?? {})) {
    if (typeof val === "string" && val.trim()) pushProvider(key as ProviderName);
  }
  for (const [key, val] of Object.entries(config.oauth ?? {})) {
    if (!hasLiveOAuth(val)) continue;
    const provider = key as ProviderName;
    if (provider === "gemini") {
      // Gemini OAuth authenticates Antigravity Cloud Code Assist rather than public generativelanguage.
      pushProvider("antigravity");
      continue;
    }
    pushProvider(provider);
  }
  if (config.openaiBaseUrl) {
    pushProvider("openai");
  }
  for (const [customId] of Object.entries(config.customProviders ?? {})) {
    const normalized = normalizeProviderId(customId);
    if (hasAnyProviderCredential(normalized, config)) {
      pushProvider(normalized);
    }
  }
  for (const def of allCompatProviders()) {
    if (hasApiKey(def.name, config)) {
      pushProvider(def.name);
    }
  }
  if (includeLocal) {
    pushProvider("ollama");
    pushProvider("lmstudio");
    pushProvider("llama-cpp");
  }

  const liveResults: Array<{ provider: ProviderName; model: string; source: MidTierSource }> = [];
  const otherResults: Array<{ provider: ProviderName; model: string; source: MidTierSource }> = [];

  for (const provider of orderedProviders) {
    const resolved = resolveProviderMidTierWithSource(provider, {
      config,
      liveModels: opts.liveModels,
      requireAuth: true,
    });
    if (!resolved) continue;
    const item = { provider, model: resolved.model, source: resolved.source };
    if (resolved.source === "live") liveResults.push(item);
    else otherResults.push(item);
  }

  return [...liveResults, ...otherResults];
}
