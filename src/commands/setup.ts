import { qualifyModelId } from "../ai/model-manager";
import { listProviderModels } from "../ai/model-discovery";
import { writeModelCache } from "../ai/model-cache";
import { pickMidTierModelFromList, selectProviderMidTierModel } from "../ai/mid-tier";
import type { ProviderName } from "../ai/types";
import { createInterface } from "node:readline/promises";
import { saveGlobalConfig, readGlobalConfig, readRawGlobalConfig, type Config } from "../agent/state";
import {
  interactiveLogin,
  loginOAuth,
  hasOAuthConfigured,
  OAUTH_FLOW_REGISTRY,
  openInBrowser,
  type AuthProvider,
  type OAuthProvider,
  type OAuthController,
} from "../auth";
import {
  normalizeBaseUrl,
  chooseDefaultModel,
  recommendedModelsFor,
  buildSetupSummary,
} from "./setup-helpers";

/** Print a model choice's advisory warning + "did you mean" suggestions, if any. */
function reportModelChoice(r: { warning?: string; suggestions: string[] }): void {
  if (r.warning) console.log(`  ${r.warning}`);
  if (r.suggestions.length) console.log(`  Did you mean: ${r.suggestions.join(", ")}?`);
}

type ProviderChoice = "anthropic" | "openai" | "gemini" | "antigravity" | "kimi" | "ollama" | "lmstudio" | "openai-compatible" | "perplexity";

const LOCAL_FALLBACK_MODELS: Record<"ollama" | "lmstudio" | "openai-compatible", string> = {
  ollama: "ollama/llama3.1:8b",
  lmstudio: "lmstudio/local-model",
  "openai-compatible": "openai/local-model",
};

const DEFAULT_BASE_URLS: Partial<Record<ProviderChoice, string>> = {
  ollama: "http://localhost:11434",
  lmstudio: "http://localhost:1234/v1",
  "openai-compatible": "http://localhost:8000/v1",
};

async function listOllamaModels(baseUrl: string): Promise<string[]> {
  try {
    const r = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return [];
    const data = (await r.json()) as { models?: { name: string }[] };
    return (data.models ?? []).map(m => m.name);
  } catch {
    return [];
  }
}

async function listOpenAiCompatibleModels(baseUrl: string, apiKey?: string): Promise<string[]> {
  try {
    const r = await fetch(`${baseUrl}/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) return [];
    const data = (await r.json()) as { data?: { id: string }[] };
    return (data.data ?? []).map(m => m.id);
  } catch {
    return [];
  }
}

export async function runSetupCommand(): Promise<void> {
  // `setup` is interactive; on a non-TTY (piped/CI) stdin readline can't prompt and
  // would reject with a cryptic "readline was closed". Fail with clear guidance instead.
  if (!process.stdin.isTTY) {
    console.log(
      "jeo setup needs an interactive terminal (TTY).\n" +
      "Non-interactive options: set env vars (ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / PERPLEXITY_API_KEY, JEO_DEFAULT_MODEL, OLLAMA_HOST),\n" +
      "run 'jeo auth login <anthropic|openai|gemini|antigravity|kimi|perplexity>' for OAuth, or edit ~/.jeo/config.json directly. Verify with 'jeo doctor'.",
    );
    return;
  }
  const current = await readGlobalConfig();
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  console.log("\n=== @jeo-code CLI Configuration (jeo setup) ===");
  console.log("Configure providers, API keys / OAuth tokens, and default model.\n");

  console.log("Available provider types:");
  console.log("  1) anthropic           — Claude (API key or OAuth bearer)");
  console.log("  2) openai              — GPT (API key or OAuth bearer)");
  console.log("  3) gemini              — Google AI Studio (API key or OAuth bearer)");
  console.log("  4) antigravity         — Google Cloud Code Assist (OAuth)");
  console.log("  5) kimi                — Kimi / Moonshot (API key or Kimi Code OAuth)");
  console.log("  6) ollama              — local Ollama (no auth)");
  console.log("  7) lmstudio            — local LM Studio (OpenAI-compatible)");
  console.log("  8) openai-compatible   — custom OpenAI-compatible (vLLM, llama-cpp-server, ...)");
  console.log("  9) perplexity          — Perplexity Pro/Max or API key (web_search #1 priority)");
  console.log(" 10) skip                — keep existing values, just change defaults\n");

  const sel = (await rl.question("Configure which provider? [1-10]: ")).trim();
  const map: Record<string, ProviderChoice | "skip"> = {
    "1": "anthropic", "2": "openai", "3": "gemini",
    "4": "antigravity", "5": "kimi",
    "6": "ollama",    "7": "lmstudio", "8": "openai-compatible",
    "9": "perplexity",
    "10": "skip",
  };
  const choice = map[sel] ?? "skip";

  // Build the persisted config from the RAW on-disk state (NOT the env-overlaid
  // `current`), so `jeo setup` never bakes env-only values — OAuth bearer tokens
  // (*_OAUTH_TOKEN), JEO_DEFAULT_MODEL, JEO_*_MODEL roles, OLLAMA_HOST/OPENAI_BASE_URL —
  // permanently into ~/.jeo/config.json. `current` is still used for display defaults.
  const next: Config = JSON.parse(JSON.stringify(await readRawGlobalConfig())) as Config;
  next.providers = next.providers || {};
  next.oauth = next.oauth || {};

  if (choice === "anthropic" || choice === "openai" || choice === "gemini" || choice === "antigravity" || choice === "kimi" || choice === "perplexity") {
    const authPrompt = choice === "perplexity"
      ? "Auth mode: (o)auth (macOS app / email OTP), (t)oken paste, or api (k)ey? [o]: "
      : "Auth mode: (b)rowser OAuth login, (t)oken paste, or api (k)ey? [b]: ";
    const authMode = (await rl.question(authPrompt)).trim().toLowerCase();
    if (authMode === "t") {
      const tok = await rl.question(`${choice} OAuth bearer token: `);
      if (tok.trim()) {
        await loginOAuth(choice, tok.trim());
        const updatedRaw = await readRawGlobalConfig();
        if (updatedRaw.oauth?.[choice]) next.oauth[choice] = updatedRaw.oauth[choice];
      }
    } else if (authMode === "k") {
      const key = await rl.question(`${choice} API key [${current.providers[choice] ? "********" : "None"}]: `);
      if (key.trim()) next.providers[choice] = key.trim();
    } else {
      const flow = OAUTH_FLOW_REGISTRY[choice as OAuthProvider];
      if (!flow.verifiedEndToEnd && flow.note) console.log(`Note: ${flow.note}`);
      // Abort the pending "Paste redirect URL…" question once the flow settles —
      // otherwise it survives the SUCCESS/FAILED result, reprints its prompt, and
      // QUEUES IN FRONT of the API-key fallback question below (setup looked hung).
      const ac = new AbortController();
      const ctrl: OAuthController = {
        signal: ac.signal,
        onAuth: ({ url, instructions }) => {
          console.log(`Opening browser:\n  ${url}\n`);
          if (instructions) console.log(instructions + "\n");
          void openInBrowser(url);
        },
        onProgress: msg => console.log(`  … ${msg}`),
        onManualCodeInput: async (label?: string) =>
          (await rl.question(label ?? "Paste redirect URL or code (or wait for the browser callback): ", { signal: ac.signal })).trim(),
      };
      try {
        let email: string | undefined;
        try {
          ({ email } = await interactiveLogin(choice as OAuthProvider, ctrl));
        } finally {
          // Must fire BEFORE the catch's API-key question below, or that
          // question queues behind the stale paste prompt.
          ac.abort();
        }
        const updatedRaw = await readRawGlobalConfig();
        if (updatedRaw.oauth?.[choice]) next.oauth[choice] = updatedRaw.oauth[choice];
        console.log(`[SUCCESS] OAuth login complete for ${choice}${email ? ` (${email})` : ""}.`);
      } catch (err) {
        console.log(`[FAILED] OAuth login: ${(err as Error).message}`);
        console.log("Falling back — you can paste an API key instead.");
        const key = await rl.question(`${choice} API key [skip]: `);
        if (key.trim()) next.providers[choice] = key.trim();
      }
    }
    const choseOAuth = authMode !== "k";
    if (choice === "perplexity") {
      console.log("\nPerplexity configured — web_search will prioritize Perplexity automatically.");
    } else {
      // Gemini OAuth authenticates Antigravity Cloud Code Assist rather than public generativelanguage.
      const probeProvider: ProviderName =
        choice === "gemini" && choseOAuth && !next.providers.gemini
          ? "antigravity"
          : (choice as ProviderName);
      const openAiCodexOnly =
        probeProvider === "openai" && hasOAuthConfigured(next.oauth.openai) && !next.providers.openai;
      const preferOAuth =
        choseOAuth && hasOAuthConfigured(next.oauth[choice] ?? (probeProvider === "antigravity" ? next.oauth.gemini : undefined));
      console.log(`\nProbing authenticated ${probeProvider}${openAiCodexOnly ? " Codex OAuth" : ""} models …`);
      const live = await listProviderModels(probeProvider, {
        config: next,
        preferOAuth,
        codexCatalog: openAiCodexOnly,
        timeoutMs: 4000,
      }).catch(() => null);

      let fallbackModel: string;
      if (live?.ok && live.models.length > 0) {
        await writeModelCache([live]).catch(() => {});
        fallbackModel =
          pickMidTierModelFromList(live.models, {
            provider: probeProvider,
            displayNames: live.displayNames,
          }) ?? qualifyModelId(live.models[0]!, probeProvider);
        console.log(`Authenticated ${probeProvider} models (${live.models.length}):`);
        for (const m of live.models.slice(0, 10)) {
          const suffix = qualifyModelId(m, probeProvider) === fallbackModel ? "  [recommended mid-tier default]" : "";
          console.log(`  - ${m}${suffix}`);
        }
      } else {
        const recommended = recommendedModelsFor(probeProvider, 5, { codex: openAiCodexOnly });
        fallbackModel =
          selectProviderMidTierModel(probeProvider, { config: next, requireAuth: true }) ??
          (probeProvider !== "antigravity"
            ? selectProviderMidTierModel(probeProvider, { config: next, requireAuth: false })
            : undefined) ??
          recommended[0]?.split(" ")[0] ??
          "";
        console.log(`\nRecommended ${probeProvider}${openAiCodexOnly ? " Codex OAuth" : ""} models:`);
        for (const m of recommended) console.log(`  - ${m}`);
      }
      const dm = await rl.question(`Default model for ${probeProvider} [${fallbackModel}]: `);
      const rawInput = dm.trim();
      const qualified = rawInput ? qualifyModelId(rawInput, probeProvider) : fallbackModel;
      const picked = chooseDefaultModel(qualified, probeProvider);
      reportModelChoice(picked);
      next.defaultModel = picked.model || fallbackModel;
    }
  } else if (choice === "ollama") {
    const url = await rl.question(`Ollama base URL [${current.ollamaBaseUrl || DEFAULT_BASE_URLS.ollama}]: `);
    next.ollamaBaseUrl = normalizeBaseUrl(url, current.ollamaBaseUrl || DEFAULT_BASE_URLS.ollama!);
    console.log(`Probing models at ${next.ollamaBaseUrl} …`);
    const models = await listOllamaModels(next.ollamaBaseUrl!);
    if (models.length) {
      const suggested = pickMidTierModelFromList(models, { provider: "ollama" }) ?? `ollama/${models[0]}`;
      console.log("Detected local Ollama models:");
      models.slice(0, 20).forEach(m => console.log(`  - ${m}`));
      const def = await rl.question(`Default model (ollama/<name>) [${suggested}]: `);
      const rawInput = def.trim();
      const qualified = rawInput ? qualifyModelId(rawInput, "ollama") : suggested;
      next.defaultModel = qualified;
      reportModelChoice(chooseDefaultModel(next.defaultModel, "ollama"));
    } else {
      console.log("  (no models detected — Ollama not reachable, defaulting to llama3.1:8b)");
      const rawInput = (await rl.question(`Default model [${LOCAL_FALLBACK_MODELS.ollama}]: `)).trim();
      const qualified = rawInput ? qualifyModelId(rawInput, "ollama") : LOCAL_FALLBACK_MODELS.ollama;
      const picked = chooseDefaultModel(qualified, "ollama");
      reportModelChoice(picked);
      next.defaultModel = picked.model || LOCAL_FALLBACK_MODELS.ollama;
    }
  } else if (choice === "lmstudio") {
    const dflt = DEFAULT_BASE_URLS.lmstudio!;
    const url = normalizeBaseUrl(await rl.question(`LM Studio base URL [${current.lmstudioBaseUrl || dflt}]: `), current.lmstudioBaseUrl || dflt);
    console.log(`Probing models at ${url} …`);
    const models = await listOpenAiCompatibleModels(url);
    if (models.length) {
      const suggested = pickMidTierModelFromList(models, { provider: "lmstudio" }) ?? `lmstudio/${models[0]}`;
      console.log("Detected local LM Studio models:");
      models.slice(0, 20).forEach(m => console.log(`  - ${m}`));
      const def = await rl.question(`Default model (lmstudio/<name>) [${suggested}]: `);
      const rawInput = def.trim();
      const qualified = rawInput ? qualifyModelId(rawInput, "lmstudio") : suggested;
      next.defaultModel = qualified;
      reportModelChoice(chooseDefaultModel(next.defaultModel, "lmstudio"));
    } else {
      console.log("  (no models detected — LM Studio not reachable, defaulting to local-model)");
      const rawInput = (await rl.question(`Default model [${LOCAL_FALLBACK_MODELS.lmstudio}]: `)).trim();
      const qualified = rawInput ? qualifyModelId(rawInput, "lmstudio") : LOCAL_FALLBACK_MODELS.lmstudio;
      const picked = chooseDefaultModel(qualified, "lmstudio");
      reportModelChoice(picked);
      next.defaultModel = picked.model || LOCAL_FALLBACK_MODELS.lmstudio;
    }
    next.lmstudioBaseUrl = url;
  } else if (choice === "openai-compatible") {
    const dflt = DEFAULT_BASE_URLS[choice]!;
    const url = normalizeBaseUrl(await rl.question(`Base URL [${dflt}]: `), dflt);
    const key = (await rl.question(`API key (optional, blank for none): `)).trim();
    // Reuse the openai slot for compat (loop.ts treats OpenAI URL when openai key is set).
    // To not collide, keep an explicit override field via env-style.
    next.providers.openai = key || next.providers.openai;
    process.env.OPENAI_BASE_URL = url; // session hint
    console.log(`Probing models at ${url} …`);
    const models = await listOpenAiCompatibleModels(url, key);
    if (models.length) {
      const suggested = pickMidTierModelFromList(models, { provider: "openai" }) ?? `openai/${models[0]}`;
      console.log("Detected models:");
      models.slice(0, 20).forEach(m => console.log(`  - ${m}`));
      const def = await rl.question(`Default model (openai/<name>) [${suggested}]: `);
      const rawInput = def.trim();
      const qualified = rawInput ? qualifyModelId(rawInput, "openai") : suggested;
      next.defaultModel = qualified;
      reportModelChoice(chooseDefaultModel(next.defaultModel, "openai"));
    } else {
      console.log("  (no models detected — endpoint not reachable yet)");
      const rawInput = (await rl.question(`Default model [${LOCAL_FALLBACK_MODELS[choice]}]: `)).trim();
      const qualified = rawInput ? qualifyModelId(rawInput, "openai") : LOCAL_FALLBACK_MODELS[choice];
      const picked = chooseDefaultModel(qualified, "openai");
      reportModelChoice(picked);
      next.defaultModel = picked.model || LOCAL_FALLBACK_MODELS[choice];
    }
    // Persist base URL by writing it to the config via a non-typed field — adopt a small extension.
    (next as Config & { openaiBaseUrl?: string }).openaiBaseUrl = url;
  }

  const level = (await rl.question(`Thinking level (low/medium/high) [${current.thinkingLevel || "medium"}]: `)).trim();
  next.thinkingLevel = (level || current.thinkingLevel || "medium") as "low" | "medium" | "high";

  rl.close();

  // Drop empty oauth/providers to keep config tidy.
  if (next.oauth && Object.keys(next.oauth).length === 0) delete next.oauth;
  // Prompt routing defaults to off unless explicitly enabled by the user.
  next.routing = { ...(next.routing ?? {}), enabled: next.routing?.enabled === true };

  await saveGlobalConfig(next);
  console.log("\n[SUCCESS] Configuration saved to ~/.jeo/config.json");
  for (const line of buildSetupSummary(next)) console.log(line);
  console.log("");
}
