import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  classifyModelSize,
  extractNumericVersion,
  isChatCapableModelId,
  pickMidTierModelFromList,
  selectAuthenticatedMidTierModels,
  selectProviderMidTierModel,
} from "../src/ai/mid-tier";
import {
  recordLiveCodexModels,
  recordLiveProviderModels,
  registerLiveModelMetadata,
  resetLiveCodexModels,
  resetLiveKimiCodeModels,
  resetLiveModelMetadata,
  resetLiveProviderModels,
  setAntigravityAccountScope,
} from "../src/ai/model-catalog";
import { listProviderModels } from "../src/ai/model-discovery";
import { clearCustomProviders, setCustomProviders } from "../src/ai/providers/custom-providers";
import { clearConfigReadCache, type Config } from "../src/agent/state";
import { resolveStartupDefaultModel } from "../src/agent/session-model";
import {
  addEvalCase,
  initEvalSuite,
  resolveCrossLabJudgeModel,
  runEvalSuite,
} from "../src/agent/self-improve/eval";
import { runAgentsSlash } from "../src/commands/launch/agents-slash";

const ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GEMINI_API_KEY",
  "XAI_API_KEY",
  "KIMI_API_KEY",
  "GROQ_API_KEY",
  "ANTHROPIC_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_OAUTH_TOKEN",
  "GEMINI_OAUTH_TOKEN",
  "JEO_DEFAULT_MODEL",
  "JEO_CONFIG_DIR",
];

let savedEnv: Record<string, string | undefined> = {};
let tmpDir: string | undefined;

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jeo-mid-tier-"));
  process.env.JEO_CONFIG_DIR = tmpDir;
  clearConfigReadCache();
  resetLiveCodexModels();
  resetLiveKimiCodeModels();
  resetLiveModelMetadata();
  resetLiveProviderModels();
  clearCustomProviders();
});

afterEach(() => {
  clearConfigReadCache();
  resetLiveCodexModels();
  resetLiveKimiCodeModels();
  resetLiveModelMetadata();
  resetLiveProviderModels();
  clearCustomProviders();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
});

describe("Dynamic mid-tier model selection from authenticated lists", () => {
  test("pickMidTierModelFromList selects mid-tier across Anthropic, Gemini, Antigravity, Codex, Ollama, OpenRouter, and unclassified lists", () => {
    expect(
      pickMidTierModelFromList([
        "claude-haiku-4-5",
        "claude-sonnet-4-5",
        "claude-sonnet-5-5",
        "claude-opus-5-5",
      ]),
    ).toBe("claude-sonnet-5-5");

    expect(
      pickMidTierModelFromList([
        "gemini-2.5-flash",
        "gemini-2.5-pro",
        "gemini-3-flash",
        "gemini-3.1-pro-high",
      ]),
    ).toBe("gemini-3.1-pro-high");

    expect(
      pickMidTierModelFromList(
        [
          "antigravity/model-a",
          "antigravity/model-b",
          "antigravity/model-c",
          "antigravity/model-d",
        ],
        {
          provider: "antigravity",
          displayNames: {
            "antigravity/model-a": "Vertex Model (Low)",
            "antigravity/model-b": "Vertex Model (Medium)",
            "antigravity/model-c": "Vertex Model (High)",
            "antigravity/model-d": "Vertex Model (xHigh)",
          },
        },
      ),
    ).toBe("antigravity/model-b");

    expect(
      pickMidTierModelFromList([
        "custom/text-embedding-3-small",
        "custom/tts-1",
        "custom/m-1",
        "custom/m-2",
        "custom/m-3",
      ]),
    ).toBe("custom/m-2");

    expect(
      pickMidTierModelFromList(["custom/v-1", "custom/v-2", "custom/v-3", "custom/v-4", "custom/v-5"]),
    ).toBe("custom/v-3");

    expect(
      pickMidTierModelFromList(["gpt-5.4-mini", "gpt-5.4", "gpt-5.5"], { provider: "openai" }),
    ).toBe("gpt-5.5");

    expect(
      pickMidTierModelFromList(
        ["ollama/qwen2.5:3b", "ollama/qwen2.5:14b", "ollama/llama3.1:405b"],
        { provider: "ollama" },
      ),
    ).toBe("ollama/qwen2.5:14b");

    // OpenRouter slash-nested model IDs
    expect(
      pickMidTierModelFromList(
        [
          "openai/gpt-4o-audio-preview",
          "openai/gpt-4o-mini",
          "anthropic/claude-opus-4.6",
          "anthropic/claude-sonnet-4.6",
        ],
        { provider: "openrouter" },
      ),
    ).toBe("openrouter/anthropic/claude-sonnet-4.6");

    expect(classifyModelSize("gpt-7-medium")).toBe("mid");
    expect(classifyModelSize("gpt-7-small")).toBe("small");
    expect(classifyModelSize("gpt-7-large")).toBe("large");
  });

  test("regression: decimal parameter sizes, OpenAI -pro, uncataloged newer versions, non-chat filters, and displayName precedence", () => {
    // Decimal parameter sizes stay intact instead of splitting on '.'
    expect(classifyModelSize("qwen2.5:0.5b")).toBe("small");
    expect(classifyModelSize("qwen2.5:1.5b")).toBe("small");
    expect(classifyModelSize("qwen2.5:7b")).toBe("small");
    expect(classifyModelSize("qwen3-coder:480b")).toBe("large");
    expect(
      pickMidTierModelFromList(["qwen2.5:0.5b", "qwen2.5:1.5b", "qwen2.5:7b"], { provider: "ollama" }),
    ).toBe("ollama/qwen2.5:7b");
    expect(
      pickMidTierModelFromList(["qwen2.5:0.5b", "qwen2.5:14b", "qwen3-coder:480b"], { provider: "ollama" }),
    ).toBe("ollama/qwen2.5:14b");

    // OpenAI -pro (gpt-5.4-pro, o3-pro) is large/research tier, not mid-tier
    expect(classifyModelSize("gpt-5.4-pro")).toBe("large");
    expect(classifyModelSize("o3-pro")).toBe("large");
    expect(
      pickMidTierModelFromList(["gpt-5.4-mini", "gpt-5.4", "gpt-5.4-pro"], { provider: "openai" }),
    ).toBe("gpt-5.4");

    // Newer uncataloged live model beats older dated catalog model
    expect(
      pickMidTierModelFromList(["claude-sonnet-5-5", "claude-sonnet-6"], { provider: "anthropic" }),
    ).toBe("claude-sonnet-6");

    // Snapshot dates do not inflate numeric versions
    expect(extractNumericVersion("gpt-4o-2024-08-06")).toEqual([4]);
    expect(extractNumericVersion("gpt-4.5")).toEqual([4, 5]);
    expect(
      pickMidTierModelFromList(["gpt-4o-mini", "gpt-4o-2024-08-06", "gpt-4.5"], { provider: "openai" }),
    ).toBe("gpt-4.5");
    expect(
      pickMidTierModelFromList(["deepseek-v4-pro-202606", "deepseek-v4.1-pro"]),
    ).toBe("deepseek-v4.1-pro");
    expect(extractNumericVersion("kimi-k2-0711-preview")).toEqual([2]);
    expect(extractNumericVersion("kimi-k2.7-code")).toEqual([2, 7]);
    expect(
      pickMidTierModelFromList(["kimi-lite", "kimi-k2-0711-preview", "kimi-k2.7-code"], { provider: "kimi" }),
    ).toBe("kimi-k2.7-code");
    expect(extractNumericVersion("gemini-3.8-flash", "Gemini 3.8 Flash")).toEqual([3, 8]);
    expect(extractNumericVersion("qwen2.5:7b")).toEqual([2, 5]);
    expect(extractNumericVersion("o3")).toEqual([3]);

    // Non-chat filtering covers image/embed/guard/bge models
    expect(isChatCapableModelId("gpt-image-1")).toBe(false);
    expect(isChatCapableModelId("nomic-embed-text")).toBe(false);
    expect(isChatCapableModelId("bge-m3")).toBe(false);
    expect(isChatCapableModelId("llama-guard-3:8b")).toBe(false);

    // Explicit model ID tier wins over descriptive displayName words; opaque IDs still honor (Medium)
    expect(classifyModelSize("claude-opus-4-6", undefined, "Claude Opus 4.6 (Standard)")).toBe("large");
    expect(classifyModelSize("antigravity/opaque-1", undefined, "Vertex (Medium)")).toBe("mid");

    // models.dev live metadata overlays on older models must not invert generation precedence
    registerLiveModelMetadata(
      {
        "gemini-2.5-pro": {
          thinking: ["low", "medium", "high", "max"],
          contextTokens: 1_048_576,
          maxOutputTokens: 65_536,
          source: "models.dev",
        },
        "gpt-4o-2024-08-06": {
          contextTokens: 128_000,
          maxOutputTokens: 16_384,
          source: "models.dev",
        },
      },
      "models.dev",
    );
    expect(pickMidTierModelFromList(["gemini-2.5-pro", "gemini-3.1-pro-high"])).toBe("gemini-3.1-pro-high");
    expect(
      pickMidTierModelFromList(["gpt-4o-mini", "gpt-4o-2024-08-06", "gpt-4.5"], { provider: "openai" }),
    ).toBe("gpt-4.5");
  });

  test("selectAuthenticatedMidTierModels and resolveStartupDefaultModel respect auth, live lists, unregistered custom providers, Kimi/OpenAI OAuth, and expired OAuth", async () => {
    const geminiCfg: Config = {
      providers: { gemini: "gem-key" },
      defaultModel: "claude-sonnet-4-6",
      thinkingLevel: "medium",
    };
    const startupGemini = await resolveStartupDefaultModel(geminiCfg);
    expect(startupGemini.model).toBe("gemini-3.1-pro-high");
    expect(startupGemini.fellBackFrom).toBe("claude-sonnet-4-6");

    // Unregistered custom provider (no prior setCustomProviders call) must NOT double-prefix
    const customCfg: Config = {
      providers: {},
      defaultModel: "claude-sonnet-4-6",
      thinkingLevel: "medium",
      customProviders: {
        mygw: {
          baseUrl: "https://gw.example/v1",
          models: ["gw-nano", "gw-medium", "gw-ultra"],
        },
      },
    };
    expect(selectProviderMidTierModel("mygw", { config: customCfg, requireAuth: true })).toBe(
      "mygw/gw-medium",
    );
    setCustomProviders(customCfg.customProviders);
    const startupCustom = await resolveStartupDefaultModel(customCfg);
    expect(startupCustom.model).toBe("mygw/gw-medium");

    // Live-discovered models take precedence over static catalog for unseen IDs
    const liveOpenAICfg: Config = {
      providers: { openai: "sk-openai-live" },
      defaultModel: "claude-sonnet-4-6",
      thinkingLevel: "medium",
    };
    recordLiveProviderModels("openai", ["gpt-7-small", "gpt-7-medium", "gpt-7-large"], {
      source: "api_key",
    });
    expect(selectAuthenticatedMidTierModels(liveOpenAICfg)[0]).toEqual({
      provider: "openai",
      model: "gpt-7-medium",
      source: "live",
    });
    expect((await resolveStartupDefaultModel(liveOpenAICfg)).model).toBe("gpt-7-medium");

    // Kimi OAuth-only selects only Kimi Code servable models (never kimi-thinking-preview)
    const kimiOAuthCfg: Config = {
      providers: {},
      oauth: { kimi: { access: "k-tok", refresh: "k-ref", expires: Date.now() + 3_600_000 } },
      defaultModel: "claude-sonnet-4-6",
      thinkingLevel: "medium",
    };
    expect(selectProviderMidTierModel("kimi", { config: kimiOAuthCfg, requireAuth: true })).toBe(
      "kimi-for-coding",
    );

    // OpenAI OAuth-only stays within CODEX_MODELS
    const openaiOAuthCfg: Config = {
      providers: {},
      oauth: { openai: { access: "oa-tok", refresh: "oa-ref", expires: Date.now() + 3_600_000 } },
      defaultModel: "claude-sonnet-4-6",
      thinkingLevel: "medium",
    };
    expect(selectProviderMidTierModel("openai", { config: openaiOAuthCfg, requireAuth: true })).toBe(
      "gpt-5.5",
    );

    // Expired OAuth without refresh token is NOT authenticated
    const expiredOAuthCfg: Config = {
      providers: {},
      oauth: {
        anthropic: { access: "dead-tok", expires: Date.now() - 60_000 },
        antigravity: { access: "dead-agy", expires: Date.now() - 60_000 },
      },
      defaultModel: "claude-sonnet-4-6",
      thinkingLevel: "medium",
    };
    expect(selectAuthenticatedMidTierModels(expiredOAuthCfg)).toEqual([]);

    // Unauthenticated config must NOT collapse to offline local providers
    const emptyCfg: Config = {
      providers: {},
      defaultModel: "claude-sonnet-4-6",
      thinkingLevel: "medium",
    };
    expect(selectAuthenticatedMidTierModels(emptyCfg)).toEqual([]);
    expect((await resolveStartupDefaultModel(emptyCfg)).model).toBe("claude-sonnet-4-6");
  });

  test("Antigravity & empty live OpenAI never fabricate static catalog rows; includeLocal & includeCliSession respected", () => {
    const cfg: Config = {
      providers: { anthropic: "sk-ant" },
      oauth: { antigravity: { access: "tok", refresh: "ref", expires: Date.now() + 3_600_000 } },
      defaultModel: "claude-sonnet-4-6",
      thinkingLevel: "medium",
    };

    // Authoritative empty live response for antigravity/openai must NOT fall back to static MODEL_CATALOG
    expect(
      selectProviderMidTierModel("antigravity", {
        config: cfg,
        liveModels: [{ provider: "antigravity", models: [], ok: true, source: "oauth" }],
        requireAuth: true,
      }),
    ).toBeUndefined();
    expect(
      selectProviderMidTierModel("openai", {
        config: { providers: { openai: "sk-oa" }, defaultModel: "gpt-5.5", thinkingLevel: "medium" },
        liveModels: [{ provider: "openai", models: [], ok: true, source: "api_key" }],
        requireAuth: true,
      }),
    ).toBeUndefined();

    // Live Antigravity with displayNames selects the (Medium) model
    expect(
      selectProviderMidTierModel("antigravity", {
        config: cfg,
        liveModels: [
          {
            provider: "antigravity",
            models: ["antigravity/x-1", "antigravity/x-2", "antigravity/x-3"],
            displayNames: {
              "antigravity/x-1": "Gemini Next (Low)",
              "antigravity/x-2": "Gemini Next (Medium)",
              "antigravity/x-3": "Gemini Next (xHigh)",
            },
            ok: true,
            source: "oauth",
          },
        ],
        requireAuth: true,
      }),
    ).toBe("antigravity/x-2");

    // includeLocal: false excludes ollama even when present in liveModels; agy excluded unless includeCliSession: true
    const withLocalAndAgy = selectAuthenticatedMidTierModels(cfg, {
      excludeProvider: "anthropic",
      includeLocal: false,
      includeCliSession: false,
      liveModels: [
        { provider: "ollama", models: ["ollama/qwen2.5:14b"], ok: true, source: "keyless" },
        { provider: "agy", models: ["agy/cli-1"], ok: true, source: "cli_session" },
      ],
    });
    expect(withLocalAndAgy).toEqual([]);

    // Rehydrated live antigravity catalog works with valid account scope
    setAntigravityAccountScope("acct-agy-1");
    recordLiveProviderModels(
      "antigravity",
      ["antigravity/new-low", "antigravity/new-medium", "antigravity/new-xhigh"],
      { source: "oauth", accountId: "acct-agy-1" },
    );
    expect(selectProviderMidTierModel("antigravity", { config: cfg, requireAuth: true })).toBe(
      "antigravity/new-medium",
    );
  });

  test("listProviderModels uses unsaved in-memory opts.config.providers API key before saving to disk", async () => {
    let seenHeader: string | null = null;
    const result = await listProviderModels("anthropic", {
      config: {
        providers: { anthropic: "unsaved-setup-api-key" },
        defaultModel: "claude-sonnet-4-6",
        thinkingLevel: "medium",
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenHeader = headers.get("x-api-key");
        return new Response(
          JSON.stringify({ data: [{ id: "claude-haiku-4-5" }, { id: "claude-sonnet-5-5" }] }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(seenHeader).toBe("unsaved-setup-api-key");
    expect(result.ok).toBe(true);
    expect(result.source).toBe("api_key");
    expect(pickMidTierModelFromList(result.models, { provider: "anthropic" })).toBe("claude-sonnet-5-5");
  });

  test("resolveCrossLabJudgeModel & runEvalSuite resolve servable non-Anthropic worker & cross-lab mid-tier judge", async () => {
    // 1. Custom + Anthropic (custom unseen model list)
    const cfgCustom: Config = {
      providers: { anthropic: "sk-ant" },
      defaultModel: "claude-sonnet-5-5",
      customProviders: {
        acme: {
          baseUrl: "https://acme.example/v1",
          models: ["acme-mini", "acme-standard", "acme-opus"],
        },
      },
    };
    setCustomProviders(cfgCustom.customProviders);
    const judgeCustom = await resolveCrossLabJudgeModel("claude-sonnet-5-5", cfgCustom);
    expect(judgeCustom.crossLab).toBe(true);
    expect(judgeCustom.workerProvider).toBe("anthropic");
    expect(judgeCustom.judgeProvider).toBe("acme");
    expect(judgeCustom.model).toBe("acme/acme-standard");

    // 2. OAuth-only accounts: Antigravity + OpenAI Codex OAuth
    clearCustomProviders();
    setAntigravityAccountScope("acct-2");
    recordLiveProviderModels("antigravity", ["antigravity/live-alpha-medium"], {
      source: "oauth",
      accountId: "acct-2",
    });
    recordLiveCodexModels(["gpt-5.4-mini", "gpt-5.4", "gpt-5.5"], "codex-acct");
    const oauthCfg: Config = {
      providers: {},
      oauth: {
        antigravity: { access: "agy-tok", refresh: "r1", expires: Date.now() + 3_600_000 },
        openai: { access: "oa-tok", refresh: "r2", expires: Date.now() + 3_600_000, accountId: "codex-acct" },
      },
      defaultModel: "claude-sonnet-4-6",
      thinkingLevel: "medium",
    };
    const oauthJudge = await resolveCrossLabJudgeModel(undefined, oauthCfg);
    expect(oauthJudge.crossLab).toBe(true);
    expect(oauthJudge.workerProvider).not.toBe(oauthJudge.judgeProvider);
    expect(["antigravity", "openai"]).toContain(oauthJudge.workerProvider);
    expect(["antigravity", "openai"]).toContain(oauthJudge.judgeProvider);

    // 3. runEvalSuite with omitted workerModel + OpenAI-only config respects servability (no false anthropic assumption)
    await fsp.writeFile(
      path.join(tmpDir!, "config.json"),
      JSON.stringify({
        providers: { openai: "sk-openai-only" },
        defaultModel: "claude-sonnet-4-6", // unservable under openai-only
        thinkingLevel: "medium",
      }),
    );
    clearConfigReadCache();
    await initEvalSuite(tmpDir!, "demo-eval", { questions: ["Accurate?"] });
    await addEvalCase(tmpDir!, "demo-eval", { caseId: "c1", input: "hi", great: "hello" });

    const seenModels: Array<string | undefined> = [];
    const evalResult = await runEvalSuite(tmpDir!, "demo-eval", {
      runsPerCase: 1,
      judgeModel: "gpt-5.5",
      persist: false,
      llmCall: async (_msgs, opts) => {
        seenModels.push(opts.model);
        if (opts.jsonMode) return JSON.stringify({ results: [{ index: 1, verdict: "PASS", reason: "ok" }] });
        return "hello";
      },
    });
    expect(evalResult.judge.workerProvider).toBe("openai");
    expect(evalResult.judge.judgeProvider).toBe("openai");
    expect(evalResult.judge.crossLab).toBe(false);
    expect(seenModels[0]).toBe("gpt-5.4");
  });

  test("/agents <role> provider <name> chooses mid-tier model from live displayNames instead of index 0", async () => {
    const configPath = path.join(tmpDir!, "config.json");
    await fsp.writeFile(
      configPath,
      JSON.stringify({
        defaultModel: "antigravity/low-1",
        oauth: { antigravity: { access: "tok", refresh: "ref", expires: Date.now() + 3_600_000 } },
      }),
    );
    clearConfigReadCache();

    const logs: string[] = [];
    const savedLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };
    try {
      await runAgentsSlash("/agents executor provider antigravity", {
        sessionModel: undefined,
        sessionThinking: undefined,
        lastPickIndex: [],
        getLiveModels: async () => [
          {
            provider: "antigravity",
            ok: true,
            source: "oauth",
            models: ["antigravity/low-1", "antigravity/med-2", "antigravity/xhigh-3"],
            displayNames: {
              "antigravity/low-1": "Argon (Low)",
              "antigravity/med-2": "Argon (Medium)",
              "antigravity/xhigh-3": "Argon (xHigh)",
            },
          },
        ],
        pickLiveProviderModel: async () => undefined,
        setRoleThinking: async () => true,
        pickFromOptions: async () => undefined,
        pickThinkingLevel: async () => undefined,
      });
    } finally {
      console.log = savedLog;
    }

    const updated = JSON.parse(await fsp.readFile(configPath, "utf-8")) as {
      subagents?: { executor?: { model?: string } };
    };
    expect(updated.subagents?.executor?.model).toBe("antigravity/med-2");
    expect(logs.join("\n")).toContain("antigravity/med-2");
  });
});
