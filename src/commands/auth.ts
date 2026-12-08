import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { readGlobalConfig, type StoredOAuth } from "../agent/state";
import { jeoEnv } from "../util/env";
import { listProviderModels } from "../ai/model-discovery";
import { writeModelCache } from "../ai/model-cache";
import { pickMidTierModelFromList } from "../ai/mid-tier";
import { isPerplexityJweToken, verifyPerplexitySessionToken } from "../auth/flows/perplexity";
import {
  OAUTH_FLOWS,
  OAUTH_FLOW_REGISTRY,
  openInBrowser,
  interactiveLogin,
  loginOAuth,
  logoutOAuth,
  refreshOAuthToken,
  snapshotProvider,
  setApiKey,
  setOauthCredential,
  isOAuthProvider,
  OAUTH_PROVIDERS,
  API_KEY_ONLY_PROVIDERS,
  type AuthProvider,
  type OAuthController,
} from "../auth";

export async function runAuthCommand(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "status") return runAuthStatus();
  if (sub === "login") return runAuthLogin(args.slice(1));
  if (sub === "import") return runAuthImport(args.slice(1));
  if (sub === "logout") return runAuthLogout(args[1] as AuthProvider | undefined);
  if (sub === "refresh") return runAuthRefresh(args[1] as AuthProvider | undefined);
  console.log(`Unknown auth subcommand: ${sub}\nUsage: jeo auth [login|logout|refresh|status|import] [provider] [--token <bearer>] [--import]`);
  process.exitCode = 1;
}

// Every loginable provider: OAuth-capable ∪ API-key-only (keyless ollama/lmstudio excluded).
const CLOUD_PROVIDERS: readonly AuthProvider[] = [...OAUTH_PROVIDERS, ...API_KEY_ONLY_PROVIDERS];

/** True (and prints an error + sets exit code) when `p` is given but not a known provider. */
function rejectInvalidProvider(p: string | undefined): boolean {
  if (p !== undefined && !(CLOUD_PROVIDERS as readonly string[]).includes(p)) {
    console.log(`Unknown provider '${p}'. Use one of: ${CLOUD_PROVIDERS.join(", ")}.`);
    process.exitCode = 1;
    return true;
  }
  return false;
}

function fmtExpiry(expires?: number): string {
  if (!expires) return "";
  const ms = expires - Date.now();
  if (ms <= 0) return " (expired — will auto-refresh)";
  const mins = Math.round(ms / 60000);
  if (mins < 60) return ` (expires in ${mins}m)`;
  return ` (expires in ${Math.round(mins / 60)}h)`;
}

async function runAuthStatus(): Promise<void> {
  const cfg = await readGlobalConfig();
  console.log("\n=== jeo auth status ===");
  console.log("Provider     API key   OAuth");
  for (const p of CLOUD_PROVIDERS) {
    const snap = await snapshotProvider(p);
    const key = p === "antigravity" ? "—" : (snap.apiKey ? "set" : "—");
    let oauth = "—";
    if (p === "antigravity") {
      const fallback = snap.oauth ? snap : await snapshotProvider("gemini");
      if (fallback.oauth) {
        oauth = snap.oauth
          ? `set (refreshable)${fmtExpiry(snap.oauthExpires)}${snap.oauthEmail ? ` <${snap.oauthEmail}>` : ""}`
          : "via gemini fallback";
      }
    } else if (snap.oauth) {
      oauth = snap.oauthHasRefresh ? "set (refreshable)" : "set (manual)";
      oauth += fmtExpiry(snap.oauthExpires);
      if (snap.oauthEmail) oauth += ` <${snap.oauthEmail}>`;
    }
    console.log(`  ${p.padEnd(11)} ${key.padEnd(9)} ${oauth}`);
  }
  console.log(`\nDefault model: ${cfg.defaultModel}`);
  console.log(`Ollama base:   ${cfg.ollamaBaseUrl ?? "—"}`);
  console.log(`OpenAI base:   ${cfg.openaiBaseUrl ?? "(api.openai.com/v1)"}`);
}

async function runAuthLogin(rest: string[]): Promise<void> {
  const tokenIdx = rest.indexOf("--token");
  const manualToken = tokenIdx >= 0 ? rest[tokenIdx + 1] : undefined;
  const isImport = rest.includes("--import");
  // `--replace` was the login-pool opt-out. A login always replaces the stored one now, so the
  // flag is still skipped here (never mistaken for the provider name) but has no effect.
  const provider = rest.find(
    (a, i) => a !== "--token" && rest[i - 1] !== "--token" && a !== "--import" && a !== "--replace",
  ) as AuthProvider | undefined;

  if (rejectInvalidProvider(provider)) return;

  if (isImport) {
    if (provider !== "gemini") {
      console.log("[FAILED] Import is only supported for 'gemini' provider.");
      process.exitCode = 1;
      return;
    }
    return runAuthImport(["gemini"]);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const chosen = provider ?? (await selectProvider(rl));
  if (!chosen) {
    rl.close();
    return;
  }
  // API-key-only providers: `--token <key>` stores the key; there is no OAuth flow to run.
  if ((API_KEY_ONLY_PROVIDERS as readonly string[]).includes(chosen)) {
    rl.close();
    if (manualToken) {
      await setApiKey(chosen, manualToken.trim());
      console.log(`[SUCCESS] Stored ${chosen.toUpperCase()}_API_KEY in ~/.jeo/config.json.`);
    } else {
      console.log(
        `Provider '${chosen}' is API-key only (no OAuth flow). Set ${chosen.toUpperCase()}_API_KEY, or run 'jeo auth login ${chosen} --token <key>'.`,
      );
    }
    return;
  }

  // Non-interactive paste path (`--token`): store as a manual bearer (no refresh metadata).
  if (manualToken) {
    rl.close();
    const trimmed = manualToken.trim();
    let verifiedEmail: string | undefined;
    if (chosen === "perplexity" && isPerplexityJweToken(trimmed)) {
      const verified = await verifyPerplexitySessionToken(trimmed);
      if (!verified.valid) {
        console.log("[FAILED] Perplexity session token is expired or logged out; run 'jeo auth login perplexity' to authenticate.");
        process.exitCode = 1;
        return;
      }
      verifiedEmail = verified.email;
    }
    if (verifiedEmail) await setOauthCredential(chosen, { access: trimmed, email: verifiedEmail });
    else await loginOAuth(chosen, trimmed);
    console.log(`[SUCCESS] Stored manual OAuth bearer for ${chosen}${verifiedEmail ? ` (${verifiedEmail})` : ""} (no auto-refresh).`);
    if (LIVE_MODEL_REPORT_PROVIDERS.has(chosen)) await reportLiveModels(chosen);
    return;
  }

  try {
    const { email } = await interactiveOAuthLogin(chosen, rl, console.log);
    console.log(`\n[SUCCESS] OAuth login complete for ${chosen}${email ? ` (${email})` : ""}.`);
    console.log("Stored access + refresh tokens in ~/.jeo/config.json; jeo will auto-refresh on expiry.");
    if (LIVE_MODEL_REPORT_PROVIDERS.has(chosen)) await reportLiveModels(chosen);
  } catch (err) {
    console.log(`\n[FAILED] ${(err as Error).message}`);
    console.log("Tip: paste the redirect URL when prompted, or use 'jeo auth login <provider> --token <bearer>'.");
    process.exitCode = 1;
  } finally {
    rl.close();
  }
}

const LIVE_MODEL_REPORT_PROVIDERS = new Set<AuthProvider>(["openai", "anthropic", "gemini", "antigravity", "kimi"]);

async function reportLiveModels(provider: AuthProvider): Promise<void> {
  // Gemini OAuth authenticates Antigravity Cloud Code Assist rather than public generativelanguage.
  const targetProvider: AuthProvider = provider === "gemini" ? "antigravity" : provider;
  try {
    const result = await listProviderModels(
      targetProvider,
      targetProvider === "openai" ? { preferOAuth: true, codexCatalog: true } : { preferOAuth: true },
    );
    if (result.ok) {
      await writeModelCache([result]);
      console.log(`Live ${targetProvider} models (${result.models.length}): ${result.models.join(", ")}`);
      if (result.models.length > 0) {
        const suggested = pickMidTierModelFromList(result.models, {
          provider: targetProvider,
          displayNames: result.displayNames,
        });
        if (suggested) console.log(`Suggested default (mid-tier): ${suggested}`);
      }
    } else {
      console.log(`[WARN] Could not verify live ${targetProvider} models: ${result.error ?? "unknown error"} (non-fatal — login succeeded).`);
    }
  } catch (err) {
    console.log(`[WARN] Could not verify live ${targetProvider} models: ${(err as Error).message} (non-fatal — login succeeded).`);
  }
}

async function runAuthImport(rest: string[]): Promise<void> {
  const provider = rest.find(a => a !== "--import") as AuthProvider | undefined;
  if (!provider) {
    console.log("Usage: jeo auth import <provider>");
    process.exitCode = 1;
    return;
  }
  if (rejectInvalidProvider(provider)) return;
  if (provider !== "gemini") {
    console.log("[FAILED] Import is only supported for 'gemini' provider.");
    process.exitCode = 1;
    return;
  }

  try {
    const credsPath = jeoEnv("GEMINI_CREDS_PATH") || path.join(os.homedir(), ".gemini", "oauth_creds.json");
    let content: string;
    try {
      content = await fs.readFile(credsPath, "utf-8");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`[FAILED] Failed to read Gemini credentials file: ${msg}`);
      process.exitCode = 1;
      return;
    }

    let creds: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(content);
      if (!parsed || typeof parsed !== "object") throw new Error("Expected JSON object");
      creds = parsed as Record<string, unknown>;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`[FAILED] Failed to parse Gemini credentials JSON: ${msg}`);
      process.exitCode = 1;
      return;
    }

    if (typeof creds.access_token !== "string" || !creds.access_token) {
      console.log("[FAILED] Missing access_token in Gemini credentials.");
      process.exitCode = 1;
      return;
    }

    let email: string | undefined;
    if (typeof creds.id_token === "string") {
      const parts = creds.id_token.split(".");
      if (parts.length >= 2) {
        try {
          const base64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
          const payload: unknown = JSON.parse(atob(base64));
          if (payload && typeof payload === "object" && "email" in payload && typeof payload.email === "string") {
            email = payload.email;
          }
        } catch {}
      }
    }

    let expires =
      typeof creds.expiry_date === "number"
        ? creds.expiry_date
        : typeof creds.expiry_date === "string"
          ? parseInt(creds.expiry_date, 10)
          : undefined;
    if (expires !== undefined && Number.isNaN(expires)) expires = undefined;

    const imported: StoredOAuth = {
      access: creds.access_token,
      refresh: typeof creds.refresh_token === "string" ? creds.refresh_token : undefined,
      expires,
      email,
    };

    await setOauthCredential("gemini", imported);

    console.log("[SUCCESS] Imported OAuth credentials for gemini (also usable as Antigravity fallback).");
    if (email) {
      console.log(`Account email: ${email}`);
    }
    const expiryMsg = expires ? fmtExpiry(expires) : "";
    console.log(`Expiry status:${expiryMsg || " valid"}`);
    await reportLiveModels("antigravity");
  } catch (err: unknown) {
    console.log(`[FAILED] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

/** Prompt object the OAuth manual-code fallback needs (a readline interface satisfies it). */
export interface OAuthPrompt {
  question(query: string, options?: { signal?: AbortSignal }): Promise<string>;
}

/**
 * Run the interactive OAuth login flow for a provider using an existing prompt
 * (readline) interface. Shared by `jeo auth login` and the REPL `/provider login`.
 */
export async function interactiveOAuthLogin(
  provider: AuthProvider,
  prompt: OAuthPrompt,
  log: (s: string) => void = console.log,
): Promise<{ email?: string }> {
  if (!isOAuthProvider(provider)) {
    throw new Error(
      `Provider '${provider}' is API-key only (no OAuth flow) — set ${provider.toUpperCase()}_API_KEY or run 'jeo auth login ${provider} --token <key>'.`,
    );
  }
  const flow = OAUTH_FLOW_REGISTRY[provider];
  log(`\n=== OAuth login — ${flow.label} ===`);
  if (!flow.verifiedEndToEnd && flow.note) log(`Note: ${flow.note}`);
  for (const line of OAUTH_FLOWS[provider].instructions) log("  " + line);
  log("");

  const ac = new AbortController();
  const ctrl: OAuthController = {
    signal: ac.signal,
    onAuth: ({ url, instructions }) => {
      log(`Opening browser:\n  ${url}\n`);
      if (instructions) log(instructions + "\n");
      void openInBrowser(url);
    },
    onProgress: msg => log(`  … ${msg}`),
    onManualCodeInput: async (label?: string) =>
      (await prompt.question(label ?? "Paste redirect URL or code (or wait for the browser callback): ", { signal: ac.signal })).trim(),
  };
  try {
    return await interactiveLogin(provider, ctrl);
  } finally {
    ac.abort();
  }
}

async function runAuthLogout(provider?: AuthProvider): Promise<void> {
  if (rejectInvalidProvider(provider)) return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const chosen = provider ?? (await selectProvider(rl, "logout"));
  rl.close();
  if (!chosen) return;
  const removed = await logoutOAuth(chosen);
  console.log(removed ? `[SUCCESS] Removed OAuth token for ${chosen}.` : `No OAuth token stored for ${chosen}.`);
}

async function runAuthRefresh(provider?: AuthProvider): Promise<void> {
  if (!provider) {
    console.log("Usage: jeo auth refresh <provider>");
    process.exitCode = 1;
    return;
  }
  if (rejectInvalidProvider(provider)) return;
  const result = await refreshOAuthToken(provider);
  console.log(result.refreshed ? `[SUCCESS] Refreshed ${provider} OAuth token.` : `[SKIP] ${provider}: ${result.reason}.`);
}

async function selectProvider(
  rl: ReturnType<typeof createInterface>,
  action = "login",
): Promise<AuthProvider | null> {
  console.log(`\nWhich provider do you want to ${action}?`);
  console.log("  1) anthropic   (real PKCE OAuth, verified end-to-end)");
  console.log("  2) openai      (real PKCE OAuth, Codex backend)");
  console.log("  3) gemini      (real Google OAuth, Cloud Code Assist)");
  console.log("  4) antigravity (Google Cloud Code Assist OAuth)");
  console.log("  5) kimi        (Kimi Code OAuth device authorization)");
  console.log("  6) perplexity  (Perplexity Pro/Max web search OAuth / email OTP)");
  const ans = (await rl.question("Choose [1-6]: ")).trim();
  const map: Record<string, AuthProvider> = {
    "1": "anthropic",
    "2": "openai",
    "3": "gemini",
    "4": "antigravity",
    "5": "kimi",
    "6": "perplexity",
  };
  const p = map[ans];
  if (!p) {
    console.log("Invalid choice.");
    return null;
  }
  return p;
}
