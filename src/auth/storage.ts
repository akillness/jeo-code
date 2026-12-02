import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import {
  clearConfigReadCache,
  readGlobalConfig,
  readRawGlobalConfig,
  saveConfigPatch,
  type Config,
  type OAuthEntry,
  type StoredOAuth,
} from "../agent/state";
import { jeoEnv } from "../util/env";
import { OAUTH_FLOW_REGISTRY } from "./flows";
import { classifyRefreshFailure, mergeRefreshedOAuth, OAUTH_REFRESH_SKEW_MS } from "./token-refresh";

/** Providers with an interactive OAuth login + refresh flow. */
export type OAuthProvider = "anthropic" | "openai" | "gemini" | "antigravity" | "kimi" | "perplexity";
/** Every provider jeo resolves a credential for: OAuth-capable ∪ API-key-only. */
export type AuthProvider =
  | OAuthProvider
  | "xai"
  | "groq"
  | "deepseek"
  | "mistral"
  | "openrouter"
  | "together"
  | "cerebras"
  | "fireworks"
  | "nvidia"
  | "alibaba-coding-plan"
  | "huggingface"
  | "nanogpt"
  | "qwen-portal"
  | "synthetic"
  | "venice"
  | "zenmux"
  | "qianfan"
  | "xiaomi"
  | "xiaomi-token-plan-ams"
  | "xiaomi-token-plan-cn"
  | "xiaomi-token-plan-sgp"
  | "minimax-code"
  | "minimax-code-cn"
  | "zai"
  | "minimax"
  | "tencent"
  | "deepinfra"
  | "litellm";

export const OAUTH_PROVIDERS: readonly OAuthProvider[] = ["anthropic", "openai", "gemini", "antigravity", "kimi", "perplexity"];
/** API-key-only providers (no OAuth flow) — resolved from config.providers / `<NAME>_API_KEY`. */
export const API_KEY_ONLY_PROVIDERS: readonly AuthProvider[] = [
  "xai",
  "groq",
  "deepseek",
  "mistral",
  "openrouter",
  "together",
  "cerebras",
  "fireworks",
  "nvidia",
  "alibaba-coding-plan",
  "huggingface",
  "nanogpt",
  "qwen-portal",
  "synthetic",
  "venice",
  "zenmux",
  "qianfan",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "minimax-code",
  "minimax-code-cn",
  "zai",
  "minimax",
  "tencent",
  "deepinfra",
  "litellm",
];

/** Narrow an AuthProvider to the OAuth-capable subset (xai has no OAuth flow). */
export function isOAuthProvider(p: AuthProvider): p is OAuthProvider {
  return (OAUTH_PROVIDERS as readonly string[]).includes(p);
}

export type Credential =
  | { kind: "oauth"; provider: AuthProvider; token: string; projectId?: string }
  | { kind: "api_key"; provider: AuthProvider; token: string }
  | { kind: "none"; provider: AuthProvider };

export interface AuthSnapshot {
  apiKey: string | undefined;
  oauth: string | undefined;
  /** Present only when the stored OAuth is a refreshable {@link StoredOAuth}. */
  oauthExpires?: number;
  oauthHasRefresh?: boolean;
  oauthEmail?: string;
}

export interface RefreshResult {
  refreshed: boolean;
  reason: string;
  credential: Credential;
}

export interface ResolveCredentialOptions {
  forceRefresh?: boolean;
  /** Let `antigravity` borrow the Gemini CLI login when it has no login of its own. */
  allowGeminiFallback?: boolean;
  preferKind?: "oauth" | "api_key";
}

const LockFileSchema = z.object({
  pid: z.number().int().positive().optional(),
  nonce: z.string().min(1).optional(),
  acquiredAt: z.number().optional(),
  createdAt: z.number().optional(),
});

const GeminiCredsSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  id_token: z.string().optional(),
  expiry_date: z.union([z.number(), z.string()]).optional(),
});

const JwtIdentitySchema = z.object({
  email: z.string().optional(),
  "https://api.openai.com/auth": z
    .object({
      chatgpt_account_id: z.string().optional(),
    })
    .optional(),
  "https://api.openai.com/profile": z
    .object({
      email: z.string().optional(),
    })
    .optional(),
});

const inFlightRefresh = new Map<string, Promise<RefreshResult>>();
const heldLockNonces = new Map<string, string>();

function resolveConfigDir(): string {
  return jeoEnv("CONFIG_DIR") || path.join(os.homedir(), ".jeo");
}

function getLockPath(provider: AuthProvider): string {
  return path.join(resolveConfigDir(), `oauth-${provider}.lock`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
    return code === "EPERM";
  }
}

type LockHolderStatus =
  | { status: "missing" }
  | { status: "corrupt" }
  | { status: "live"; pid: number; timestamp?: number }
  | { status: "dead"; pid?: number; timestamp?: number };

async function inspectLockHolder(lockPath: string): Promise<LockHolderStatus> {
  let content: string;
  try {
    content = await fs.readFile(lockPath, "utf-8");
    if (content.length === 0) {
      // Brief grace window in case a concurrent locker just created the file and is mid-write.
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 20);
      await promise;
      content = await fs.readFile(lockPath, "utf-8");
    }
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : undefined;
    if (code === "ENOENT") return { status: "missing" };
    return { status: "corrupt" };
  }

  try {
    const parsed = LockFileSchema.safeParse(JSON.parse(content));
    if (!parsed.success) return { status: "corrupt" };
    const timestamp = parsed.data.acquiredAt ?? parsed.data.createdAt;
    const pid = parsed.data.pid;
    if (typeof pid === "number") {
      return isPidAlive(pid)
        ? { status: "live", pid, timestamp }
        : { status: "dead", pid, timestamp };
    }
    return { status: "dead", timestamp };
  } catch {
    return { status: "corrupt" };
  }
}

async function tryCreateLockFile(lockPath: string): Promise<string | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(lockPath, "wx");
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : undefined;
    if (code === "EEXIST") return null;
    throw err;
  }
  const nonce = randomUUID();
  try {
    const info = JSON.stringify({ pid: process.pid, nonce, acquiredAt: Date.now() });
    await handle.writeFile(info, "utf-8");
    await handle.close();
    heldLockNonces.set(lockPath, nonce);
    return nonce;
  } catch (err) {
    await handle.close().catch(() => {});
    await fs.unlink(lockPath).catch(() => {});
    throw err;
  }
}

async function breakStaleLock(lockPath: string, timeoutMs: number, forceAtDeadline: boolean): Promise<void> {
  const breakerPath = `${lockPath}.breaking`;
  const breakerNonce = await tryCreateLockFile(breakerPath);
  if (!breakerNonce) {
    // Clean up an abandoned breaker file older than timeoutMs.
    try {
      const stat = await fs.stat(breakerPath);
      if (stat.mtimeMs + timeoutMs < Date.now()) {
        await fs.unlink(breakerPath).catch(() => {});
      }
    } catch {}
    return;
  }
  try {
    const holder = await inspectLockHolder(lockPath);
    const now = Date.now();
    if (holder.status === "dead") {
      if (forceAtDeadline || (typeof holder.timestamp === "number" && holder.timestamp + timeoutMs < now)) {
        await fs.unlink(lockPath).catch(() => {});
      }
    } else if (holder.status === "corrupt") {
      try {
        const stat = await fs.stat(lockPath);
        if (forceAtDeadline || stat.mtimeMs + timeoutMs < now) {
          await fs.unlink(lockPath).catch(() => {});
        }
      } catch {}
    }
  } finally {
    await fs.unlink(breakerPath).catch(() => {});
  }
}

export async function acquireLock(provider: AuthProvider, timeoutMs = 5000): Promise<string> {
  const lockPath = getLockPath(provider);
  const dir = path.dirname(lockPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const waitBudgetMs = Math.max(timeoutMs * 2, 1_000);
  const deadline = Date.now() + waitBudgetMs;
  while (true) {
    const acquiredNonce = await tryCreateLockFile(lockPath);
    if (acquiredNonce) return acquiredNonce;

    const holder = await inspectLockHolder(lockPath);

    if (holder.status === "dead" || holder.status === "corrupt") {
      await breakStaleLock(lockPath, timeoutMs, false);
    }

    if (Date.now() >= deadline) {
      const finalHolder = await inspectLockHolder(lockPath);
      if (finalHolder.status === "missing") {
        const retryNonce = await tryCreateLockFile(lockPath);
        if (retryNonce) return retryNonce;
      } else if (finalHolder.status === "live") {
        throw new Error(
          `OAuth lock for ${provider} is held by live process ${finalHolder.pid}; refusing to steal after ${waitBudgetMs}ms (${lockPath})`,
        );
      } else {
        await breakStaleLock(lockPath, timeoutMs, true);
        const stolenNonce = await tryCreateLockFile(lockPath);
        if (stolenNonce) return stolenNonce;
      }
      throw new Error(
        `OAuth lock for ${provider} could not be acquired within ${waitBudgetMs}ms (${lockPath})`,
      );
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 50);
    await promise;
  }
}

export async function releaseLock(provider: AuthProvider, nonce?: string): Promise<void> {
  const lockPath = getLockPath(provider);
  const expectedNonce = nonce ?? heldLockNonces.get(lockPath);
  if (!expectedNonce) return;
  try {
    const content = await fs.readFile(lockPath, "utf-8");
    const parsed = LockFileSchema.safeParse(JSON.parse(content));
    if (parsed.success && parsed.data.nonce === expectedNonce) {
      await fs.unlink(lockPath).catch(() => {});
    }
  } catch {
    // Missing or unreadable lock file — do not unlink another holder's lock.
  } finally {
    if (heldLockNonces.get(lockPath) === expectedNonce) {
      heldLockNonces.delete(lockPath);
    }
  }
}

/** True when `entry` carries a usable (non-blank) access token. */
export function hasOAuthConfigured(entry: OAuthEntry | undefined): boolean {
  const access = oauthEntryAccess(entry);
  return typeof access === "string" && access.trim().length > 0;
}

export function oauthEntryAccess(entry: OAuthEntry | undefined): string | undefined {
  if (!entry) return undefined;
  return typeof entry === "string" ? entry : entry.access;
}

export function oauthEntryDead(entry: OAuthEntry | undefined): boolean {
  if (!entry || typeof entry === "string") return false;
  return !!entry.expires && entry.expires <= Date.now() && !entry.refresh;
}

function extractJwtIdentity(token: string): { email?: string; accountId?: string } {
  const parts = token.split(".");
  if (parts.length < 2) return {};
  try {
    const rawJson = Buffer.from(parts[1]!, "base64url").toString("utf-8");
    const parsed = JwtIdentitySchema.safeParse(JSON.parse(rawJson));
    if (!parsed.success) return {};
    const email = parsed.data.email?.trim() || parsed.data["https://api.openai.com/profile"]?.email?.trim() || undefined;
    const accountId = parsed.data["https://api.openai.com/auth"]?.chatgpt_account_id?.trim() || undefined;
    return { email, accountId };
  } catch {
    return {};
  }
}

/** The stored OAuth entry for `provider`, or undefined when none is usable. */
function storedOAuthEntry(cfg: Pick<Config, "oauth">, provider: AuthProvider): OAuthEntry | undefined {
  const entry = cfg.oauth?.[provider];
  return hasOAuthConfigured(entry) ? entry : undefined;
}

function oauthCredential(provider: AuthProvider, entry: OAuthEntry): Credential {
  if (typeof entry === "string") return { kind: "oauth", provider, token: entry };
  return {
    kind: "oauth",
    provider,
    token: entry.access,
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
  };
}

/** The configured API key for `provider` (trimmed), or undefined when none is set. */
export function apiKeyFor(provider: AuthProvider, cfg: Pick<Config, "providers">): string | undefined {
  const raw = cfg.providers?.[provider];
  const key = typeof raw === "string" ? raw.trim() : "";
  return key || undefined;
}

function apiKeyCredential(provider: AuthProvider, cfg: Pick<Config, "providers">): Credential {
  const key = apiKeyFor(provider, cfg);
  return key ? { kind: "api_key", provider, token: key } : { kind: "none", provider };
}

async function autoImportGeminiIfMissing(cfg: Config): Promise<Config> {
  if (hasOAuthConfigured(cfg.oauth?.gemini)) return cfg;
  const credsOverride = jeoEnv("GEMINI_CREDS_PATH");
  const configDirOverridden = !!jeoEnv("CONFIG_DIR");
  if (!credsOverride && configDirOverridden) return cfg;

  try {
    const credsPath = credsOverride || path.join(os.homedir(), ".gemini", "oauth_creds.json");
    const content = await fs.readFile(credsPath, "utf-8");
    const parsed = GeminiCredsSchema.safeParse(JSON.parse(content));
    if (!parsed.success) return cfg;
    const creds = parsed.data;
    const jwt = creds.id_token ? extractJwtIdentity(creds.id_token) : {};
    let expires =
      typeof creds.expiry_date === "number"
        ? creds.expiry_date
        : typeof creds.expiry_date === "string"
          ? parseInt(creds.expiry_date, 10)
          : undefined;
    if (expires !== undefined && Number.isNaN(expires)) expires = undefined;

    const imported: StoredOAuth = {
      access: creds.access_token,
      refresh: creds.refresh_token,
      expires,
      email: jwt.email,
    };
    await setOauthCredential("gemini", imported);
    console.error("[NOTICE] Transparently imported Gemini OAuth credentials from ~/.gemini/oauth_creds.json");
    return await readGlobalConfig();
  } catch {
    return cfg;
  }
}

/** Collapse concurrent in-process refreshes of one provider's login into a single request. */
function refreshSingleFlight(provider: OAuthProvider, force?: boolean): Promise<RefreshResult> {
  const flightKey = `${resolveConfigDir()}\0${provider}`;
  let refreshPromise = inFlightRefresh.get(flightKey);
  if (!refreshPromise) {
    refreshPromise = refreshStoredOAuth(provider, { force });
    inFlightRefresh.set(flightKey, refreshPromise);
    void refreshPromise
      .finally(() => {
        inFlightRefresh.delete(flightKey);
      })
      .catch(() => {});
  }
  return refreshPromise;
}

/**
 * Refresh the stored OAuth login for `provider` (under the cross-process file lock).
 * A definitive failure (revoked / invalid refresh token) removes the stored login, so
 * the caller falls back to the provider's API key or asks the user to log in again.
 */
export async function refreshStoredOAuth(
  provider: AuthProvider,
  opts?: { force?: boolean },
): Promise<RefreshResult> {
  if (!isOAuthProvider(provider)) {
    return { refreshed: false, reason: "no_oauth_token", credential: await resolveCredential(provider) };
  }
  const lockNonce = await acquireLock(provider);
  try {
    clearConfigReadCache();
    const cfg = await readGlobalConfig();
    const entry = storedOAuthEntry(cfg, provider);
    if (!entry) {
      return { refreshed: false, reason: "no_oauth_token", credential: apiKeyCredential(provider, cfg) };
    }
    if (typeof entry === "string") {
      return { refreshed: false, reason: "manual_token_no_refresh", credential: oauthCredential(provider, entry) };
    }

    if (!opts?.force && entry.expires && entry.expires > Date.now() + OAUTH_REFRESH_SKEW_MS) {
      return { refreshed: true, reason: "already_refreshed", credential: oauthCredential(provider, entry) };
    }

    if (!entry.refresh) {
      return { refreshed: false, reason: "no_refresh_token", credential: oauthCredential(provider, entry) };
    }

    try {
      const fresh = await OAUTH_FLOW_REGISTRY[provider].refresh(entry.refresh);
      const next = mergeRefreshedOAuth(entry, fresh);
      await setOauthCredentialNoLock(provider, next);
      return { refreshed: true, reason: "refreshed", credential: oauthCredential(provider, next) };
    } catch (err) {
      if (classifyRefreshFailure(err) === "definitive") {
        await removeStoredOAuthNoLock(provider);
        return { refreshed: false, reason: "refresh_token_invalid", credential: apiKeyCredential(provider, cfg) };
      }
      return { refreshed: false, reason: "refresh_transient_error", credential: oauthCredential(provider, entry) };
    }
  } finally {
    await releaseLock(provider, lockNonce);
  }
}

/**
 * Resolve the credential for `provider`: its stored OAuth login (auto-refreshed when
 * expired) first, then its API key. Each provider holds exactly one login.
 */
export async function resolveCredential(
  provider: AuthProvider,
  opts?: ResolveCredentialOptions,
): Promise<Credential> {
  let cfg = await readGlobalConfig();
  const allowGeminiFallback = !!opts?.allowGeminiFallback && provider === "antigravity";
  if (provider === "gemini" || allowGeminiFallback) {
    cfg = await autoImportGeminiIfMissing(cfg);
  }

  if (opts?.preferKind !== "api_key") {
    const owner: AuthProvider = allowGeminiFallback && !storedOAuthEntry(cfg, provider) ? "gemini" : provider;
    const entry = storedOAuthEntry(cfg, owner);
    if (entry) {
      const needsRefresh =
        typeof entry !== "string" &&
        !!entry.refresh &&
        (opts?.forceRefresh || (!!entry.expires && entry.expires <= Date.now() + OAUTH_REFRESH_SKEW_MS));
      if (!needsRefresh || !isOAuthProvider(owner)) return oauthCredential(owner, entry);
      try {
        const result = await refreshSingleFlight(owner, opts?.forceRefresh);
        // A non-OAuth result means the login was revoked and removed: use the API key below.
        if (result.credential.kind === "oauth") return result.credential;
      } catch {
        // Lock / IO failure: keep the existing access token; the provider call handles a 401.
        return oauthCredential(owner, entry);
      }
    }
  }

  return apiKeyCredential(provider, cfg);
}

export async function snapshotProvider(provider: AuthProvider): Promise<AuthSnapshot> {
  const cfg = await readGlobalConfig();
  const entry = storedOAuthEntry(cfg, provider);
  const stored = typeof entry === "object" ? entry : undefined;
  const access = oauthEntryAccess(entry);
  const apiKey = apiKeyCredential(provider, cfg);
  return {
    apiKey: apiKey.kind === "api_key" ? apiKey.token : undefined,
    oauth: access,
    oauthExpires: stored?.expires,
    oauthHasRefresh: !!stored?.refresh,
    oauthEmail: stored?.email ?? (access ? extractJwtIdentity(access).email : undefined),
  };
}

/** Read the stored OAuth record (object form only). */
export async function getStoredOAuth(provider: AuthProvider): Promise<StoredOAuth | undefined> {
  const entry = storedOAuthEntry(await readGlobalConfig(), provider);
  return typeof entry === "object" ? entry : undefined;
}

async function removeStoredOAuthNoLock(provider: AuthProvider): Promise<void> {
  await saveConfigPatch(raw => {
    const oauth = { ...(raw.oauth ?? {}) };
    delete oauth[provider];
    return { oauth };
  });
}

/** Persist a plain bearer token as `provider`'s login (replaces any previous login). */
export async function setOauthToken(provider: AuthProvider, token: string): Promise<void> {
  const lockNonce = await acquireLock(provider);
  try {
    await saveConfigPatch(raw => ({ oauth: { ...(raw.oauth ?? {}), [provider]: token } }));
  } finally {
    await releaseLock(provider, lockNonce);
  }
}

/** Persist a full OAuth credential set; the caller already holds the provider lock. */
export async function setOauthCredentialNoLock(provider: AuthProvider, cred: StoredOAuth): Promise<void> {
  await saveConfigPatch(raw => ({ oauth: { ...(raw.oauth ?? {}), [provider]: cred } }));
}

/** Persist a full OAuth credential set (access + refresh + expiry), replacing any previous login. */
export async function setOauthCredential(provider: AuthProvider, cred: StoredOAuth): Promise<void> {
  const lockNonce = await acquireLock(provider);
  try {
    await setOauthCredentialNoLock(provider, cred);
  } finally {
    await releaseLock(provider, lockNonce);
  }
}

/** Remove the stored OAuth login for `provider`. Returns false when there was none. */
export async function clearOauthToken(provider: AuthProvider): Promise<boolean> {
  const raw = await readRawGlobalConfig();
  if (!hasOAuthConfigured(raw.oauth?.[provider])) return false;
  await removeStoredOAuthNoLock(provider);
  return true;
}

export async function setApiKey(provider: AuthProvider, key: string): Promise<void> {
  await saveConfigPatch(raw => ({ providers: { ...(raw.providers ?? {}), [provider]: key } }));
}
