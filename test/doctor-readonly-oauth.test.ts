import { test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

let cfgDir = "";
const savedCfgDir = process.env.JEO_CONFIG_DIR;
const savedFetch = globalThis.fetch;
const CRED_ENV = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_OAUTH_TOKEN",
  "GEMINI_API_KEY", "GEMINI_BASE_URL", "GEMINI_OAUTH_TOKEN",
  "PERPLEXITY_API_KEY", "PERPLEXITY_OAUTH_TOKEN",
];
const savedCredEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  cfgDir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-doctor-ro-"));
  process.env.JEO_CONFIG_DIR = cfgDir;
  for (const k of CRED_ENV) {
    savedCredEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(async () => {
  globalThis.fetch = savedFetch;
  if (savedCfgDir === undefined) delete process.env.JEO_CONFIG_DIR;
  else process.env.JEO_CONFIG_DIR = savedCfgDir;
  for (const k of CRED_ENV) {
    if (savedCredEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedCredEnv[k];
  }
  if (cfgDir) await fs.rm(cfgDir, { recursive: true, force: true });
});

test("runDoctorCommand is strictly read-only and never deletes expired OAuth entries", async () => {
  const cfgPath = path.join(cfgDir, "config.json");
  const initialConfig = {
    providers: {},
    oauth: {
      anthropic: {
        access: "expired-anthropic-access",
        refresh: "revoked-anthropic-refresh",
        expires: Date.now() - 60 * 60 * 1000,
        email: "user@example.com",
      },
      openai: {
        access: "expired-openai-access",
        expires: Date.now() - 60 * 60 * 1000,
      },
    },
    defaultModel: "claude-sonnet-4-6",
  };
  await fs.writeFile(cfgPath, JSON.stringify(initialConfig, null, 2), "utf-8");

  const fetchedUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchedUrls.push(String(input));
    // Even if a refresh endpoint would return invalid_grant, doctor must never call it.
    return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  }) as typeof fetch;

  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => lines.push(a.join(" "));
  try {
    const { runDoctorCommand } = await import("../src/commands/doctor");
    await runDoctorCommand(["--json"]);
  } finally {
    console.log = orig;
  }

  const report = JSON.parse(lines.join("\n"));
  const anthropic = report.providers.find((p: any) => p.name === "anthropic");
  const openai = report.providers.find((p: any) => p.name === "openai");
  expect(anthropic.credential).toBe("oauth");
  expect(anthropic.status).toBe("fail");
  expect(anthropic.detail).toContain("expired");
  expect(openai.credential).toBe("oauth");
  expect(openai.status).toBe("fail");
  expect(openai.detail).toContain("expired");

  // Config file on disk must be byte-for-byte unchanged — no deletion, no rewrite!
  const after = JSON.parse(await fs.readFile(cfgPath, "utf-8"));
  expect(after.oauth.anthropic).toEqual(initialConfig.oauth.anthropic);
  expect(after.oauth.openai).toEqual(initialConfig.oauth.openai);
  expect(fetchedUrls.some(u => u.includes("token") || u.includes("oauth"))).toBe(false);
});
