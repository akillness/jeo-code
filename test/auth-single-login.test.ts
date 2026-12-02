import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collapseLegacyOAuthPool, parseConfig } from "../src/agent/config-schema.ts";
import { clearConfigReadCache, readGlobalConfig } from "../src/agent/state.ts";
import { OAUTH_FLOW_REGISTRY } from "../src/auth/flows/index.ts";
import { logoutOAuth } from "../src/auth/oauth.ts";
import { refreshOAuthToken } from "../src/auth/refresh.ts";
import { resolveCredential, setOauthCredential, setOauthToken, snapshotProvider } from "../src/auth/storage.ts";

const HOUR = 3_600_000;

/**
 * Each provider holds exactly ONE login. The multi-account login pool (`oauth[p]` arrays,
 * `providerPools`, rotation, cooldown state) is gone; these tests pin the single-login
 * behaviour and that a config written by a pool-era build still loads.
 */
describe("single OAuth login per provider", () => {
  const dirs: string[] = [];
  const prevEnv = { ...process.env };
  const prevOpenAiRefresh = OAUTH_FLOW_REGISTRY.openai.refresh;

  /** Point jeo at an empty config dir; optionally seed config.json with `config`. */
  function isolate(config?: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), "jeo-single-login-"));
    dirs.push(dir);
    process.env.JEO_CONFIG_DIR = dir;
    for (const k of ["OPENAI_OAUTH_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) delete process.env[k];
    mkdirSync(dir, { recursive: true });
    if (config) writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    clearConfigReadCache();
    return dir;
  }

  function diskConfig(dir: string): Record<string, any> {
    return JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"));
  }

  afterEach(() => {
    OAUTH_FLOW_REGISTRY.openai.refresh = prevOpenAiRefresh;
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    Object.assign(process.env, prevEnv);
    clearConfigReadCache();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("collapseLegacyOAuthPool keeps the first usable, non-dead account of a legacy array", () => {
    const live = { access: "tok-live", refresh: "ref-live", expires: Date.now() + HOUR };
    const dead = { access: "tok-dead", expires: Date.now() - HOUR };
    const expiredButRefreshable = { access: "tok-stale", refresh: "ref-stale", expires: Date.now() - HOUR };

    // Non-arrays pass through untouched (the current single-login shapes).
    expect(collapseLegacyOAuthPool("bearer")).toBe("bearer");
    expect(collapseLegacyOAuthPool(live)).toBe(live);
    expect(collapseLegacyOAuthPool(undefined)).toBeUndefined();

    // A dead entry (expired, no refresh token) is skipped in favour of a later live one.
    expect(collapseLegacyOAuthPool([dead, live])).toBe(live);
    // Expired-but-refreshable is NOT dead: order wins.
    expect(collapseLegacyOAuthPool([expiredButRefreshable, live])).toBe(expiredButRefreshable);
    // Entries without an access token are never picked.
    expect(collapseLegacyOAuthPool([{ access: "  " }, "", "tok-string", live])).toBe("tok-string");
    // Every account dead: still surface one so `jeo auth status` shows it as expired.
    expect(collapseLegacyOAuthPool([dead])).toBe(dead);
    // Nothing usable at all.
    expect(collapseLegacyOAuthPool([])).toBeUndefined();
    expect(collapseLegacyOAuthPool([{ access: "" }])).toBeUndefined();
  });

  it("parseConfig accepts a pool-era config (oauth arrays + providerPools) as single logins", () => {
    const parsed = parseConfig({
      defaultModel: "claude-sonnet-4-6",
      providers: { openai: "sk-primary" },
      providerPools: { openai: ["sk-primary", "sk-second"] },
      oauth: {
        openai: [
          { access: "tok-dead", expires: 1 },
          { access: "tok-b", refresh: "ref-b", email: "b@example.com" },
        ],
        anthropic: [],
        gemini: ["plain-bearer"],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.oauth?.openai).toEqual({ access: "tok-b", refresh: "ref-b", email: "b@example.com" });
    expect(parsed.config.oauth?.anthropic).toBeUndefined();
    expect(parsed.config.oauth?.gemini).toBe("plain-bearer");
    expect(parsed.config.providers.openai).toBe("sk-primary");
  });

  it("resolves one credential from a pool-era config.json and rewrites it as a single login", async () => {
    const dir = isolate({
      defaultModel: "claude-sonnet-4-6",
      providers: { openai: "sk-primary" },
      providerPools: { openai: ["sk-primary", "sk-second"] },
      oauth: {
        openai: [
          { access: "tok-a", refresh: "ref-a", expires: Date.now() + HOUR, email: "a@example.com" },
          { access: "tok-b", refresh: "ref-b", expires: Date.now() + HOUR, email: "b@example.com" },
        ],
      },
    });

    expect((await readGlobalConfig()).oauth?.openai).toMatchObject({ access: "tok-a", email: "a@example.com" });
    expect(await resolveCredential("openai")).toEqual({ kind: "oauth", provider: "openai", token: "tok-a" });
    expect(await resolveCredential("openai", { preferKind: "api_key" })).toEqual({ kind: "api_key", provider: "openai", token: "sk-primary" });

    const snap = await snapshotProvider("openai");
    expect(snap).toEqual({
      apiKey: "sk-primary",
      oauth: "tok-a",
      oauthExpires: expect.any(Number),
      oauthHasRefresh: true,
      oauthEmail: "a@example.com",
    });

    // The next login REPLACES the stored one — nothing accumulates into an array.
    await setOauthCredential("openai", { access: "tok-c", refresh: "ref-c", email: "c@example.com" });
    expect(diskConfig(dir).oauth.openai).toEqual({ access: "tok-c", refresh: "ref-c", email: "c@example.com" });
    expect(await resolveCredential("openai")).toEqual({ kind: "oauth", provider: "openai", token: "tok-c" });
  });

  it("a second login replaces the first, and logout falls back to the API key", async () => {
    const dir = isolate({ defaultModel: "claude-sonnet-4-6", providers: { openai: "sk-primary" } });

    await setOauthCredential("openai", { access: "tok-1", refresh: "ref-1", email: "one@example.com" });
    await setOauthCredential("openai", { access: "tok-2", refresh: "ref-2", email: "two@example.com" });
    expect(diskConfig(dir).oauth.openai).toEqual({ access: "tok-2", refresh: "ref-2", email: "two@example.com" });
    expect((await snapshotProvider("openai")).oauthEmail).toBe("two@example.com");

    await setOauthToken("openai", "manual-bearer");
    expect(diskConfig(dir).oauth.openai).toBe("manual-bearer");
    expect(await resolveCredential("openai")).toEqual({ kind: "oauth", provider: "openai", token: "manual-bearer" });

    expect(await logoutOAuth("openai")).toBe(true);
    expect(diskConfig(dir).oauth.openai).toBeUndefined();
    expect(await resolveCredential("openai")).toEqual({ kind: "api_key", provider: "openai", token: "sk-primary" });
    // Nothing left to remove.
    expect(await logoutOAuth("openai")).toBe(false);
  });

  it("logout removes every account of a legacy array at once", async () => {
    const dir = isolate({
      defaultModel: "claude-sonnet-4-6",
      providers: {},
      oauth: { openai: [{ access: "tok-a", refresh: "ref-a" }, { access: "tok-b", refresh: "ref-b" }] },
    });
    expect(await logoutOAuth("openai")).toBe(true);
    expect(diskConfig(dir).oauth.openai).toBeUndefined();
    expect(await resolveCredential("openai")).toEqual({ kind: "none", provider: "openai" });
  });

  it("refreshOAuthToken reports why it skipped without touching the network", async () => {
    let refreshCalls = 0;
    OAUTH_FLOW_REGISTRY.openai.refresh = async () => {
      refreshCalls++;
      throw new Error("refresh must not be called");
    };

    isolate({ defaultModel: "claude-sonnet-4-6", providers: { openai: "sk-primary" } });
    expect(await refreshOAuthToken("openai")).toEqual({
      refreshed: false,
      reason: "no_oauth_token",
      credential: { kind: "api_key", provider: "openai", token: "sk-primary" },
    });

    await setOauthToken("openai", "manual-bearer");
    expect((await refreshOAuthToken("openai", { force: true })).reason).toBe("manual_token_no_refresh");

    await setOauthCredential("openai", { access: "tok-1", expires: Date.now() - HOUR });
    expect((await refreshOAuthToken("openai")).reason).toBe("no_refresh_token");

    await setOauthCredential("openai", { access: "tok-2", refresh: "ref-2", expires: Date.now() + HOUR });
    expect(await refreshOAuthToken("openai")).toEqual({
      refreshed: true,
      reason: "already_refreshed",
      credential: { kind: "oauth", provider: "openai", token: "tok-2" },
    });
    expect(refreshCalls).toBe(0);
  });

  it("an expired login is refreshed in place; a revoked one is removed, a transient failure keeps it", async () => {
    const dir = isolate({ defaultModel: "claude-sonnet-4-6", providers: { openai: "sk-primary" } });
    const expired = { access: "tok-old", refresh: "ref-old", expires: Date.now() - HOUR, email: "a@example.com" };

    // Success: the same slot is rewritten with the fresh tokens (identity fields carried over).
    await setOauthCredential("openai", expired);
    const freshExpiry = Date.now() + HOUR;
    OAUTH_FLOW_REGISTRY.openai.refresh = async refreshToken => {
      expect(refreshToken).toBe("ref-old");
      return { access: "tok-new", refresh: "ref-new", expires: freshExpiry };
    };
    expect(await resolveCredential("openai")).toEqual({ kind: "oauth", provider: "openai", token: "tok-new" });
    expect(diskConfig(dir).oauth.openai).toEqual({ access: "tok-new", refresh: "ref-new", expires: freshExpiry, email: "a@example.com" });

    // Transient failure: the stored login survives and its access token is still returned.
    await setOauthCredential("openai", expired);
    OAUTH_FLOW_REGISTRY.openai.refresh = async () => {
      throw new Error("fetch failed: network timeout");
    };
    expect(await refreshOAuthToken("openai")).toEqual({
      refreshed: false,
      reason: "refresh_transient_error",
      credential: { kind: "oauth", provider: "openai", token: "tok-old" },
    });
    expect(diskConfig(dir).oauth.openai).toEqual(expired);

    // Definitive failure: the dead login is dropped and the API key takes over.
    OAUTH_FLOW_REGISTRY.openai.refresh = async () => {
      throw new Error("HTTP 400 invalid_grant: refresh token revoked");
    };
    expect(await refreshOAuthToken("openai")).toEqual({
      refreshed: false,
      reason: "refresh_token_invalid",
      credential: { kind: "api_key", provider: "openai", token: "sk-primary" },
    });
    expect(diskConfig(dir).oauth.openai).toBeUndefined();
    expect(await resolveCredential("openai")).toEqual({ kind: "api_key", provider: "openai", token: "sk-primary" });
  });
});
