import { readGlobalConfig } from "../agent/state";
import { describeHooks, type HookReport } from "../agent/hooks";
import { findRetiredPins } from "../ai/model-retirements";
import { apiKeyFor, oauthEntryAccess, snapshotProvider, OAUTH_PROVIDERS, type AuthProvider, type Credential } from "../auth";
import { isPerplexityJweToken, verifyPerplexitySessionToken } from "../auth/flows/perplexity";
import { resolveProvider, describeProvider } from "../ai";
import { describeSearchProviders } from "../ai/provider-status";

import { effectiveCredentialForProvider } from "../ai/model-manager";
import { resolveModelId } from "../ai/model-registry";
import { meter } from "../tui/components/meter";
import { size } from "../tui/terminal";
import { formatForgeBox, scaleForgeWidth } from "../tui/components/forge";
import { renderMarkdownTables } from "../tui/components/markdown-table";
import { supportsUnicode } from "../tui/components/capability";
import { visibleWidth, truncateToWidth } from "../tui/components/width";
import chalk from "chalk";
import { extractChatgptAccountId, CODEX_RESPONSES_URL } from "../ai/providers/openai-responses";
import { resolveTierModel, tierModelPool, cheapestCredentialed } from "../agent/prompt-router";
import { DEFAULT_SIZE_CAP_MS, collectSharedInstallReport, type SharedInstallReport } from "../util/shared-install-report";
import { formatBytes } from "../tui/components/session-picker";
import { compareVersions } from "./update";

interface ProbeResult {
  status: "ok" | "fail" | "skipped";
  detail: string;
  latencyMs?: number;
}

const APP_NAME = "jeo";
const PROBE_TIMEOUT_MS = 4000;

/** Read a provider credential directly from already-loaded config without ever
 *  auto-importing, refreshing, writing, or deleting stored OAuth entries. */
function readOnlyCredential(
  provider: AuthProvider,
  config: Awaited<ReturnType<typeof readGlobalConfig>>,
  opts?: { preferKind?: "oauth" | "api_key" },
): { credential: Credential; oauthExpired: boolean; oauthHasRefresh: boolean } {
  const entry = config.oauth?.[provider];
  const access = oauthEntryAccess(entry);
  const hasOAuth = typeof access === "string" && access.trim().length > 0;
  const storedObj = typeof entry === "object" && entry !== null ? entry : undefined;
  const oauthExpired = Boolean(hasOAuth && storedObj?.expires && storedObj.expires <= Date.now());
  const oauthHasRefresh = Boolean(hasOAuth && storedObj?.refresh);

  if (opts?.preferKind !== "api_key" && hasOAuth && access) {
    return {
      credential: {
        kind: "oauth",
        provider,
        token: access,
        ...(storedObj?.projectId ? { projectId: storedObj.projectId } : {}),
      },
      oauthExpired,
      oauthHasRefresh,
    };
  }
  const key = apiKeyFor(provider, config);
  if (key) {
    return {
      credential: { kind: "api_key", provider, token: key },
      oauthExpired,
      oauthHasRefresh,
    };
  }
  return { credential: { kind: "none", provider }, oauthExpired, oauthHasRefresh };
}

async function timedFetch(url: string, init: RequestInit): Promise<{ res: Response; latencyMs: number }> {
  const start = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    return { res, latencyMs: Math.round(performance.now() - start) };
  } finally {
    clearTimeout(timer);
  }
}

const NO_OPENAI_CREDENTIAL_DETAIL = "no credential (run 'jeo setup' or 'jeo auth login openai')";

async function probeOpenAi(credential: Credential, baseUrl: string | undefined): Promise<ProbeResult> {
  if (credential.kind === "none" && !baseUrl) {
    return { status: "skipped", detail: NO_OPENAI_CREDENTIAL_DETAIL };
  }
  // ChatGPT/Codex OAuth can't use api.openai.com — verify the Codex backend instead.
  // A deliberately-unsupported model returns 400 *after* auth but *before* any generation,
  // so it confirms connectivity + credentials without burning subscription credit.
  if (credential.kind === "oauth") {
    const accountId = extractChatgptAccountId(credential.token);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${credential.token}`,
      "OpenAI-Beta": "responses=experimental",
      originator: "codex_cli_rs",
      accept: "text/event-stream",
    };
    if (accountId) headers["chatgpt-account-id"] = accountId;
    try {
      const { res, latencyMs } = await timedFetch(CODEX_RESPONSES_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "jeo-doctor-probe", input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }], stream: true, store: false }),
      });
      if (res.ok || res.status === 400) return { status: "ok", detail: "POST codex/responses (Codex backend reachable)", latencyMs };
      if (res.status === 401 || res.status === 403) return { status: "fail", detail: `Codex auth rejected (${res.status})`, latencyMs };
      return { status: "fail", detail: `POST codex/responses ${res.status}`, latencyMs };
    } catch (err) {
      return { status: "fail", detail: `network error: ${(err as Error).message}` };
    }
  }
  const base = (baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const token = credential.kind === "api_key" ? credential.token : "no-key";
  try {
    const { res, latencyMs } = await timedFetch(`${base}/models`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) return { status: "ok", detail: `GET ${base}/models 200`, latencyMs };
    return { status: "fail", detail: `GET ${base}/models ${res.status}`, latencyMs };
  } catch (err) {
    return { status: "fail", detail: `network error: ${(err as Error).message}` };
  }
}

async function probeGemini(credential: Credential): Promise<ProbeResult> {
  if (credential.kind === "none") {
    return { status: "skipped", detail: "no credential (run 'jeo setup' or 'jeo auth login gemini')" };
  }
  // OAuth tokens are served via Cloud Code Assist (the REAL call path) — probe
  // loadCodeAssist there; the public generativelanguage list rejects them.
  if (credential.kind === "oauth") {
    const { getGeminiCliHeaders } = await import("../ai/providers/gemini");
    try {
      const { res, latencyMs } = await timedFetch("https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential.token}`,
          "content-type": "application/json",
          ...getGeminiCliHeaders(),
        },
        body: JSON.stringify({ metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" } }),
      });
      if (res.ok) return { status: "ok", detail: "POST cloudcode-pa /v1internal:loadCodeAssist 200 (Cloud Code Assist)", latencyMs };
      return { status: "fail", detail: `POST cloudcode-pa /v1internal:loadCodeAssist ${res.status}`, latencyMs };
    } catch (err) {
      return { status: "fail", detail: `network error: ${(err as Error).message}` };
    }
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${credential.token}`;
  try {
    const { res, latencyMs } = await timedFetch(url, { headers: {} });
    if (res.ok) return { status: "ok", detail: "GET /v1beta/models 200", latencyMs };
    return { status: "fail", detail: `GET /v1beta/models ${res.status}`, latencyMs };
  } catch (err) {
    return { status: "fail", detail: `network error: ${(err as Error).message}` };
  }
}

async function probeAnthropic(credential: Credential): Promise<ProbeResult> {
  if (credential.kind === "none") {
    return { status: "skipped", detail: "no credential (run 'jeo setup' or 'jeo auth login anthropic')" };
  }
  // GET /v1/models verifies auth without burning credit and without depending on a
  // (possibly retired) model id — the old 1-token POST 404'd whenever the probe model
  // was deprecated.
  const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
  if (credential.kind === "oauth") {
    headers.authorization = `Bearer ${credential.token}`;
    headers["anthropic-beta"] = "oauth-2025-04-20";
  } else {
    headers["x-api-key"] = credential.token;
  }
  try {
    const { res, latencyMs } = await timedFetch("https://api.anthropic.com/v1/models?limit=1", { headers });
    if (res.ok) return { status: "ok", detail: "GET /v1/models 200", latencyMs };
    if (res.status === 401 || res.status === 403) {
      return { status: "fail", detail: `auth rejected (${res.status})`, latencyMs };
    }
    return { status: "fail", detail: `GET /v1/models ${res.status}`, latencyMs };
  } catch (err) {
    return { status: "fail", detail: `network error: ${(err as Error).message}` };
  }
}

async function probeOllama(baseUrl: string): Promise<ProbeResult> {
  const base = baseUrl.replace(/\/$/, "");
  try {
    const { res, latencyMs } = await timedFetch(`${base}/api/tags`, { method: "GET" });
    if (res.ok) return { status: "ok", detail: `GET ${base}/api/tags 200`, latencyMs };
    return { status: "fail", detail: `GET ${base}/api/tags ${res.status}`, latencyMs };
  } catch (err) {
    return { status: "fail", detail: `network error: ${(err as Error).message}` };
  }
}

async function probeLmStudio(baseUrl: string): Promise<ProbeResult> {
  const base = baseUrl.replace(/\/$/, "");
  try {
    const { res, latencyMs } = await timedFetch(`${base}/models`, { method: "GET" });
    if (res.ok) return { status: "ok", detail: `GET ${base}/models 200`, latencyMs };
    return { status: "fail", detail: `GET ${base}/models ${res.status}`, latencyMs };
  } catch (err) {
    return { status: "fail", detail: `network error: ${(err as Error).message}` };
  }
}

function colorStatus(status: ProbeResult["status"], label: string): string {
  if (status === "ok") return chalk.green(label);
  if (status === "skipped") return chalk.yellow(label);
  return chalk.red(label);
}

/**
 * Build the "Provider connectivity" table as a box-drawn GFM table (jeo's forge/
 * markdown-table renderer — the same component that boxes tables in assistant
 * output) sized to the LIVE terminal width, so it never hard-wraps on a narrow
 * terminal. The old layout used a fixed 75-col separator and fixed `padEnd`
 * columns that broke (wrapped mid-row) on anything narrower than ~80 cols and
 * never shrank OR grew with the terminal. Only the free-text Detail column is
 * width-capped; the other columns size naturally off their own short, fixed-
 * shape content.
 */
function providerTableLines(
  probes: { name: string; credKind: string; result: ProbeResult }[],
  cols: number,
  unicode: boolean,
): string[] {
  const escape = (s: string) => s.replace(/\|/g, "\\|");
  const statusLabel = (s: ProbeResult["status"]) => (s === "ok" ? "OK" : s === "skipped" ? "SKIP" : "FAIL");
  const header = ["Provider", "Credential", "Status", "Latency", "Detail"];
  const rows = probes.map(p => {
    const latency = p.result.latencyMs !== undefined ? `${p.result.latencyMs}ms` : "—";
    // Visual latency bar (relative to a 2s baseline) for OK probes.
    const bar = p.result.status === "ok" && p.result.latencyMs !== undefined ? ` ${meter(p.result.latencyMs, 2000, 12)}` : "";
    return [
      escape(p.name),
      escape(p.credKind),
      colorStatus(p.result.status, statusLabel(p.result.status)),
      latency,
      escape(p.result.detail) + bar,
    ];
  });
  // 5 columns → fixed box-drawing overhead (borders + 1-space padding on each side)
  // is `3*5 + 1 = 16` display columns; whatever's left over after the other four
  // columns' natural (content-driven) widths goes to Detail.
  const colWidth = (i: number) => Math.max(visibleWidth(header[i]!), ...rows.map(r => visibleWidth(r[i]!)));
  const overhead = 16;
  const fixedWidth = colWidth(0) + colWidth(1) + colWidth(2) + colWidth(3);
  const minDetailWidth = 8;
  // Provider/Credential/Status/Latency are fixed-shape and can't shrink below their
  // own content width — a grid table can't fit under `overhead + fixedWidth +
  // minDetailWidth` cols no matter how tight Detail is capped. Below that floor, fall
  // back to a stacked one-block-per-provider list (each line truncated to `cols`)
  // instead of drawing a table that overflows and tears the terminal.
  if (cols < overhead + fixedWidth + minDetailWidth) {
    const out: string[] = [];
    for (const p of probes) {
      const latency = p.result.latencyMs !== undefined ? `${p.result.latencyMs}ms` : "—";
      const head = `${p.name} · ${p.credKind} · [${colorStatus(p.result.status, statusLabel(p.result.status))}] ${latency}`;
      out.push(truncateToWidth(head, cols));
      out.push(truncateToWidth(`  ${p.result.detail}`, cols));
    }
    return out;
  }
  const detailBudget = Math.max(minDetailWidth, cols - overhead - fixedWidth);
  const md = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map(r => `| ${r.join(" | ")} |`),
  ].join("\n");
  return renderMarkdownTables(md, { unicode, maxColWidth: detailBudget }).split("\n");
}

export interface DoctorDeps {
  /** Produces the shared bun global report; tests inject it, the default scans the real machine (memoized). */
  sharedInstall?: () => SharedInstallReport | Promise<SharedInstallReport>;
}

const SHARED_INSTALL_TTL_MS = 30_000;
let sharedInstallMemo: { key: string; at: number; report: SharedInstallReport } | undefined;

/** The real scan, memoized for 30 s per environment so repeated doctor runs in one process walk the global dir once. */
function defaultSharedInstall(): SharedInstallReport {
  const key = [process.env.HOME, process.env.BUN_INSTALL, process.env.BUN_INSTALL_GLOBAL_DIR, process.env.XDG_CONFIG_HOME, process.env.PATH, process.platform].join("|");
  if (sharedInstallMemo?.key === key && Date.now() - sharedInstallMemo.at < SHARED_INSTALL_TTL_MS) return sharedInstallMemo.report;
  const report = collectSharedInstallReport();
  sharedInstallMemo = { key, at: Date.now(), report };
  return report;
}

const ORPHAN_KIND_NOTE: Record<"directory" | "symlink" | "dangling-symlink", string> = {
  directory: "possible orphan",
  symlink: "possible orphan, symlink",
  "dangling-symlink": "possible orphan, dangling symlink",
};

/** Human text for the shared install section. Warnings are yellow, an ok lockfile green; paths are never truncated. */
function sharedInstallLines(report: SharedInstallReport): string[] {
  const lines: string[] = [];
  const { manifest, lockfile, leftovers, sizes } = report;
  if (report.skipped !== null) {
    lines.push(`Shared install: no usable bun global (${report.skipped}); lockfile, leftover and size checks skipped.`);
  } else {
    lines.push(`Shared install (${report.globalDir ?? "unknown"}):`);
  }
  if (manifest !== null) lines.push(`  packages:  ${manifest.dependencies} in manifest (${manifest.external} besides jeo-code)`);
  if (lockfile !== null) {
    if (lockfile.status === "ok") {
      const total = manifest?.external ?? lockfile.uncovered.length;
      lines.push(chalk.green(`  bun.lock:  ok (${total - lockfile.uncovered.length} of ${total} covered)`));
    } else if (lockfile.status === "not-required") {
      lines.push("  bun.lock:  not required (jeo-code is the only package)");
    } else if (lockfile.status === "missing") {
      lines.push(chalk.yellow("  bun.lock:  MISSING - jeo update will refuse until it is restored (or pass --allow-unlocked-global)"));
    } else if (lockfile.status === "incomplete") {
      lines.push(chalk.yellow(`  bun.lock:  INCOMPLETE - no resolved entry for: ${lockfile.uncovered.join(", ")}`));
    } else {
      lines.push(chalk.yellow(`  bun.lock:  UNREADABLE${lockfile.detail ? ` (${lockfile.detail})` : ""}`));
    }
  }
  if (report.jeoOnPath.length === 0) {
    lines.push("  jeo on PATH: none found");
  } else {
    const activeVersion = report.jeoOnPath.find(entry => entry.active)?.version ?? null;
    lines.push("  jeo on PATH (first = active):");
    for (const entry of report.jeoOnPath) {
      const marker = entry.active ? "*" : " ";
      const text = `    ${marker} ${entry.path}  ${entry.version ?? "(version unknown)"}${entry.active ? " (active)" : ""}`;
      if (entry.stale && entry.version !== null && activeVersion !== null) {
        const direction = compareVersions(entry.version, activeVersion) < 0 ? "older" : "newer";
        lines.push(chalk.yellow(`${text} [stale: ${direction} than active ${activeVersion}]`));
      } else {
        lines.push(text);
      }
    }
  }
  if (leftovers !== null) {
    if (leftovers.backupFiles.length === 0 && leftovers.possibleOrphans.length === 0 && leftovers.orphanScanComplete) {
      lines.push("  leftovers: none");
    } else {
      lines.push("  leftovers (not touched):");
      for (const file of leftovers.backupFiles) lines.push(chalk.yellow(`    file    ${file}`));
      for (const orphan of leftovers.possibleOrphans) lines.push(chalk.yellow(`    orphan  ${orphan.name} (${ORPHAN_KIND_NOTE[orphan.kind]})`));
      if (!leftovers.orphanScanComplete) lines.push(chalk.yellow("    orphan scan stopped at its cap; no orphans reported"));
    }
  }
  if (sizes !== null) {
    const top = `top ${sizes.top.length}: ${sizes.top.map(p => `${p.name} ${formatBytes(p.bytes)}`).join(", ")}`;
    if (sizes.capped === null) {
      lines.push(`  size: ${formatBytes(sizes.totalBytes)} total${sizes.top.length > 0 ? `; ${top}` : ""}`);
    } else {
      const cap = sizes.capped === "time" ? `time cap (${DEFAULT_SIZE_CAP_MS} ms)` : `entry cap (${sizes.scannedEntries} entries)`;
      lines.push(chalk.yellow(`  size scan stopped at the ${cap}; figures are lower bounds`));
      lines.push(`    at least ${formatBytes(sizes.totalBytes)} scanned${sizes.top.length > 0 ? `; ${top}` : ""}`);
    }
  }
  return lines;
}

/** Human lines for the hook setup. Silent when nothing is configured and nothing is wrong. */
function hookLines(report: HookReport | { error: string }): string[] {
  if ("error" in report) return [chalk.yellow(`[hooks] check failed (${report.error})`)];
  const { gate, registry, project, active, total } = report;
  const lines: string[] = [];
  if (gate === "off") lines.push(chalk.yellow("[hooks] disabled globally (config.json hooks.enabled=false): no hook runs, the registry included."));
  if (project.state === "disabled") lines.push(chalk.yellow(`[hooks] ${project.path} sets enabled:false: no hook runs in this project.`));
  for (const file of [registry, project]) {
    if (file.state === "unreadable") lines.push(chalk.yellow(`[hooks] ${file.path} is not readable JSON: its hooks are ignored.`));
    if (file.invalid > 0) lines.push(chalk.yellow(`[hooks] ${file.path}: ${file.invalid} invalid entr${file.invalid === 1 ? "y" : "ies"} ignored (unknown event, missing run, or bad timeoutMs).`));
  }
  if (project.state === "ok" && project.entries > 0 && gate !== "on") {
    lines.push(chalk.yellow(`[hooks] ${project.path} lists ${project.entries} hook(s) that do not run: project hooks need hooks.enabled=true in config.json.`));
  }
  if (total > 0) {
    const parts = Object.entries(active).map(([event, count]) => `${event} ${count}`).join(", ");
    lines.push(`${chalk.green("[hooks]")} ${total} active (${parts})${registry.state === "ok" ? `; registry ${registry.path}` : ""}`);
  }
  if (lines.length > 0) lines.push("");
  return lines;
}

export async function runDoctorCommand(args: string[] = [], deps: DoctorDeps = {}): Promise<void> {
  const strict = args.includes("--strict");
  const json = args.includes("--json");
  const config = await readGlobalConfig();
  const resolvedModel = await resolveModelId(config.defaultModel);
  const defaultProvider = resolveProvider(resolvedModel);
  const ollamaBase = config.ollamaBaseUrl ?? "http://localhost:11434";
  const lmstudioBase = config.lmstudioBaseUrl ?? "http://localhost:1234/v1";

  // Routing diagnostic (design doc §7 risk #2): routing.enabled without roles.smol
  // used to mean routePrompt()'s LLM-escalation path silently never fired. It no
  // longer unconditionally gives up — it now falls back to the cheapest CREDENTIALED
  // catalog model as the ambiguous-prompt classifier (same live MODEL_CATALOG lookup
  // resolveTierModel's trivial-tier auto-select already uses), and only skips
  // escalation entirely when that fallback ALSO resolves to defaultModel (nothing
  // cheaper is credentialed) or nothing qualifies at all. Mirror that exact condition
  // here so this note stays accurate instead of unconditionally claiming escalation
  // "will never fire" — see prompt-router.ts's warnOnce/SMOL_UNCONFIGURED_WARNING_KEY
  // for the matching runtime-side guard. Surface it here proactively, at onboarding
  // time, instead of only mid-session on the first qualifying turn.
  const routingEnabled = !!config.routing?.enabled;
  const smolConfigured = !!config.roles?.smol;
  const routingNotes: string[] = [];
  if (routingEnabled && !smolConfigured) {
    const escalationFallback = cheapestCredentialed(config);
    if (!escalationFallback || escalationFallback === config.defaultModel) {
      routingNotes.push(
        "routing is enabled but roles.smol is unset — LLM escalation for ambiguous prompts will never fire; heuristic-only tier resolution applies every turn. Set roles.smol to enable escalation.",
      );
    }
  }

  // Proactive credential-readiness check for every model routing could actually pick —
  // mirrors launch.ts's runTurn per-turn veto gate (v0.7.51) but surfaced at onboarding/
  // doctor time instead of only reactively on a session's first qualifying turn. Catches
  // `roles.smol`/`roles.slow`/`routing.tiers.*.model` pointed at a provider the user never
  // logged into (or whose credential was since removed). `standard` only checked when
  // explicitly configured — its unconfigured fallback is `defaultModel`, already covered
  // by the provider-connectivity probes above.
  if (routingEnabled) {
    const tierCandidates: { tier: string; model: string | undefined }[] = [
      { tier: "trivial", model: config.routing?.tiers?.trivial?.model || config.roles?.smol },
      { tier: "standard", model: config.routing?.tiers?.standard?.model || config.roles?.medium || config.roles?.high },
      { tier: "high", model: config.routing?.tiers?.high?.model || config.roles?.high || config.roles?.medium },
      { tier: "complex", model: config.routing?.tiers?.complex?.model || config.roles?.xhigh || config.roles?.slow },
    ];
    for (const { tier, model } of tierCandidates) {
      if (!model) continue;
      const provider = resolveProvider(model);
      const status = await describeProvider(provider, config);
      if (!status.ready) {
        routingNotes.push(
          `routing.tiers.${tier} resolves to '${model}' (${provider}) which has no usable credential — run 'jeo auth login ${provider}' or reconfigure that tier/role for a provider you're logged into.`,
        );
      }
    }
  }

  // Routing PREVIEW (long-term visibility for cross-provider auto-select, v0.7.56):
  // for each tier, show what resolveTierModel() ACTUALLY resolves to right now —
  // explicitly configured, legacy role-tier, auto-selected (cheapest/strongest
  // credentialed, computed live off MODEL_CATALOG), or the defaultModel fallback
  // (no credentialed alternative, or "standard" which never auto-selects). Purely
  // informational — never affects ready/--strict, same contract as routingNotes.
  const routingPreview: { tier: string; model: string; provider: string; source: string }[] = [];
  if (routingEnabled) {
    // Legacy role-tier fallback per tier, mirroring resolveTierModel's OWN precedence
    // (not just the id it happens to already show up under `routing.tiers.*.model`) —
    // so e.g. a `roles.medium`-only config correctly shows "configured", not
    // "auto-selected", for `standard`.

    for (const tier of ["trivial", "standard", "high", "complex"] as const) {
      const legacyRole =
        tier === "trivial" ? config.roles?.smol
        : tier === "standard" ? config.roles?.medium || config.roles?.high
        : tier === "high" ? config.roles?.high || config.roles?.medium
        : config.roles?.xhigh || config.roles?.slow;
      const explicit = config.routing?.tiers?.[tier]?.model || legacyRole;
      const model = resolveTierModel(tier, config);
      const provider = resolveProvider(model);
      // crossProviderPoolPick (prompt-router.ts) is tried BEFORE every tier's own
      // cheapest/strongest/mid-tier fallback, so a non-empty pool always wins over
      // those once the flag is on — `.length > 0` alone is enough to know the pool,
      // not the tier-specific fallback, produced `model`.
      const pooled = !explicit && model !== config.defaultModel && !!config.routing?.crossProviderPool && tierModelPool(tier, config).length > 0;
      const source = explicit
        ? "configured"
        : model === config.defaultModel
          ? "defaultModel"
          : pooled
            ? "auto-selected: cross-provider pool"
            : tier === "trivial"
              ? "auto-selected: cheapest credentialed"
              : tier === "high"
                ? "auto-selected: strongest mid-tier credentialed"
                : "auto-selected: strongest credentialed";
      routingPreview.push({ tier, model, provider, source });
    }
  }


  // --- Gather (probes run concurrently → ~1× the slowest timeout, not N×) ---
  const probes: { name: string; credKind: string; result: ProbeResult }[] = [];
  const cloud = ["anthropic", "openai", "gemini"] as AuthProvider[];
  const cloudProbes = await Promise.all(
    cloud.map(async provider => {
      const raw = readOnlyCredential(provider, config);
      let credential = raw.credential;
      let result: ProbeResult;
      try {
        credential = effectiveCredentialForProvider(
          provider,
          raw.credential,
          config,
          provider === defaultProvider ? config.defaultModel : provider,
        );
        if (credential.kind === "oauth" && raw.oauthExpired) {
          result = {
            status: "fail",
            detail: raw.oauthHasRefresh
              ? `OAuth token expired (refreshable; left untouched by read-only doctor — run a request or 'jeo auth login ${provider}')`
              : `OAuth token expired (no refresh token — run 'jeo auth login ${provider}')`,
          };
        } else if (provider === "openai") result = await probeOpenAi(credential, config.openaiBaseUrl);
        else if (provider === "gemini") result = await probeGemini(credential);
        else result = await probeAnthropic(credential);
      } catch (err) {
        result = { status: "fail", detail: (err as Error).message };
      }
      return { name: provider, credKind: credential.kind, result };
    })
  );
  const [ollamaResult, lmstudioResult] = await Promise.all([
    probeOllama(ollamaBase),
    probeLmStudio(lmstudioBase),
  ]);
  for (const p of cloudProbes) probes.push(p);
  probes.push({ name: "ollama", credKind: "none (local)", result: ollamaResult });
  probes.push({ name: "lmstudio", credKind: "none (local)", result: lmstudioResult });
  if (defaultProvider === "agy") {
    let executable: string | undefined;
    try {
      executable = Bun.which("agy") ?? undefined;
    } catch {
      executable = undefined;
    }
    probes.push({
      name: "agy",
      credKind: "external CLI session",
      result: executable
        ? { status: "skipped", detail: `UNKNOWN — agy CLI available at ${executable}; auth/permissions are externally managed; model generation not probed` }
        : { status: "fail", detail: "agy CLI not found on PATH — install/login with the official agy CLI; jeo does not manage its credentials" },
    });
  }

  const oauthHealth: { provider: string; refreshable: boolean; expiresInMin?: number; email?: string }[] = [];
  for (const p of OAUTH_PROVIDERS) {
    const snap = await snapshotProvider(p);
    if (!snap.oauth) continue;
    oauthHealth.push({
      provider: p,
      refreshable: !!snap.oauthHasRefresh,
      expiresInMin: snap.oauthExpires ? Math.round((snap.oauthExpires - Date.now()) / 60000) : undefined,
      email: snap.oauthEmail,
    });
  }
  const searchStatuses = await describeSearchProviders(config);
  const searchProbes: Array<{ name: string; credential: string; status: "ok" | "fail" | "skipped"; detail: string }> =
    await Promise.all(
      searchStatuses.map(async s => {
        if (s.name === "perplexity" && s.ready && s.kind === "oauth") {
          const perp = readOnlyCredential("perplexity", config, { preferKind: "oauth" });
          if (perp.credential.kind === "oauth" && perp.oauthExpired) {
            return {
              name: s.name,
              credential: s.kind,
              status: "fail" as const,
              detail: "OAuth session expired (left untouched by read-only doctor) — run 'jeo auth login perplexity' to re-authenticate",
            };
          }
          if (perp.credential.kind === "oauth" && isPerplexityJweToken(perp.credential.token)) {
            const verified = await verifyPerplexitySessionToken(perp.credential.token);
            if (!verified.valid) {
              return {
                name: s.name,
                credential: s.kind,
                status: "fail" as const,
                detail: "OAuth session expired or logged out — run 'jeo auth login perplexity' to re-authenticate",
              };
            }
          }
        }
        return {
          name: s.name,
          credential: s.kind,
          status: s.ready ? ("ok" as const) : ("skipped" as const),
          detail: s.label,
        };
      }),
    );

  const defaultProbe = probes.find(p => p.name === defaultProvider);
  const ready = defaultProvider === "agy"
    ? defaultProbe?.result.status === "skipped"
    : defaultProbe?.result.status === "ok";

  // Shared bun global diagnostics: read-only, never affects `ready` or the exit code.
  let sharedInstall: SharedInstallReport | { error: string };
  try {
    sharedInstall = await (deps.sharedInstall ?? defaultSharedInstall)();
  } catch (err) {
    sharedInstall = { error: err instanceof Error ? err.message : String(err) };
  }

  // Hook setup: read-only, never affects `ready` or the exit code.
  let hooks: HookReport | { error: string };
  try {
    hooks = await describeHooks(process.cwd());
  } catch (err) {
    hooks = { error: err instanceof Error ? err.message : String(err) };
  }

  // --- JSON output mode (CI / scripting) ---
  if (json) {
    const report = {
      app: APP_NAME,
      bunVersion: Bun.version,
      defaultModel: { configured: config.defaultModel, resolved: resolvedModel, provider: defaultProvider },
      ollamaBaseUrl: ollamaBase,
      lmstudioBaseUrl: lmstudioBase,
      openaiBaseUrl: config.openaiBaseUrl ?? null,
      terminal: {
        cols: size().cols,
        rows: size().rows,
        colorLevel: chalk.level
      },
      providers: probes.map(p => ({
        name: p.name,
        credential: p.credKind,
        status: p.result.status,
        latencyMs: p.result.latencyMs ?? null,
        detail: p.result.detail,
      })),
      searchProviders: searchProbes,
      oauth: oauthHealth,
      ready,
      hooks,
      ...(routingEnabled ? { routing: { enabled: true, smolConfigured, preview: routingPreview, ...(routingNotes.length ? { notes: routingNotes } : {}) } } : {}),
      sharedInstall,

    };
    console.log(JSON.stringify(report, null, 2));
    if (strict && !ready) process.exit(1);
    return;
  }

  // --- Human output ---
  const termSize = size();
  // LIVE terminal width — every panel below is sized off this, not a fixed guess, so
  // the report reflows (never hard-wraps/tears) whatever the terminal's current size is.
  const cols = Math.max(20, termSize.cols);
  const unicode = supportsUnicode();

  const tuiVerdict = termSize.cols < 40 
    ? `${termSize.cols}x${termSize.rows} ${chalk.red("(too narrow for ASCII art)")}` 
    : `${termSize.cols}x${termSize.rows} ${chalk.green("(ASCII art enabled)")}`;
  const headerLines = [
    `Bun runtime:    v${Bun.version}`,
    `Default model:  ${config.defaultModel}${resolvedModel !== config.defaultModel ? ` → ${resolvedModel}` : ""} → ${defaultProvider}`,
    `Config:         ${process.env.HOME}/.jeo/config.json`,
  ];
  if (config.openaiBaseUrl) headerLines.push(`OpenAI base:    ${config.openaiBaseUrl}`);
  headerLines.push(`Ollama base:    ${ollamaBase}`);
  headerLines.push(`LM Studio base: ${lmstudioBase}`);
  headerLines.push(`Terminal size:  ${tuiVerdict}`);
  headerLines.push(`Color support:  Level ${chalk.level} (${chalk.level > 0 ? chalk.green("enabled") : "disabled"})`);

  console.log("");
  // Forge-style bordered card, width-scaled off the live terminal (same
  // formatForgeBox + scaleForgeWidth the interactive TUI's tool cards use) so the
  // panel reflows cleanly on any width instead of raw unbounded console.log lines.
  // scaleForgeWidth floors at 24 (its own minimum readable card width, shared by
  // every forge card app-wide) — below `24 + 2 border cols`, the box itself would
  // be wider than the terminal, so fall back to plain unboxed lines instead.
  if (cols >= 26) {
    for (const line of formatForgeBox(
      { title: `${APP_NAME} doctor`, lines: headerLines },
      { width: scaleForgeWidth(cols - 2), unicode, color: chalk.level > 0 },
    )) console.log(line);
  } else {
    console.log(`=== ${APP_NAME} doctor ===`);
    for (const line of headerLines) console.log(truncateToWidth(line, cols));
  }
  console.log("");

  console.log("Provider connectivity:");
  for (const line of providerTableLines(probes, cols, unicode)) console.log(line);

  console.log("");
  if (searchProbes.length) {
    console.log("Search providers (web_search #1 priority):");
    for (const s of searchProbes) {
      const label = s.status === "ok" ? "ok" : s.status === "fail" ? "expired" : "not configured";
      const rawBadge = label.padEnd(16);
      const badge = s.status === "ok" ? chalk.green(rawBadge) : s.status === "fail" ? chalk.red(rawBadge) : chalk.yellow(rawBadge);
      console.log(`  ${s.name.padEnd(12)} ${badge} ${s.detail}`);
    }
    console.log("");
  }
  const oauthLines = oauthHealth.map(o => {
    let detail = o.refreshable ? "refreshable" : "manual (no refresh)";
    if (o.expiresInMin !== undefined) detail += o.expiresInMin <= 0 ? ", expired (auto-refresh on next call)" : `, expires in ${o.expiresInMin}m`;
    if (o.email) detail += `, ${o.email}`;
    return `  ${o.provider.padEnd(12)} ${detail}`;
  });
  if (oauthLines.length) {
    console.log("OAuth tokens:");
    for (const line of oauthLines) console.log(line);
    console.log("");
  }
  // Retired-model pins: informational only, but the ONE diagnostic a user cannot get
  // any other way. Alias expansion silently reroutes a sunset id to its successor, so a
  // stale pin keeps working and the user is never told their config is out of date —
  // until the alias is eventually dropped and every turn starts 404-ing. Name the exact
  // config key so the fix is a one-line edit rather than a hunt through three places.
  const retiredPins = findRetiredPins(config as Parameters<typeof findRetiredPins>[0]);
  if (retiredPins.length) {
    for (const pin of retiredPins) {
      console.log(`${chalk.yellow("[model]")} ${pin.location} pins retired '${pin.retired}' — ${pin.note}`);
      console.log(`         update it to '${pin.replacement}'.`);
    }
    console.log("");
  }
  // Routing diagnostic: informational only — never affects ready/strict exit logic.
  if (routingEnabled) {
    if (routingNotes.length) {
      for (const note of routingNotes) console.log(`${chalk.yellow("[routing]")} ${note}`);
    } else {
      console.log(`${chalk.green("[routing]")} enabled, roles.smol configured — LLM escalation available on ambiguous prompts.`);
    }
    console.log("Routing preview (what each tier resolves to right now):");
    for (const p of routingPreview) {
      console.log(`  ${p.tier.padEnd(9)} → ${p.model} (${p.provider}) ${chalk.dim(`[${p.source}]`)}`);
    }

    console.log("");
  }

  if ("error" in sharedInstall) {
    console.log(chalk.yellow(`Shared install: check failed (${sharedInstall.error})`));
  } else {
    for (const line of sharedInstallLines(sharedInstall)) console.log(line);
  }
  console.log("");

  for (const line of hookLines(hooks)) console.log(line);

  // Final verdict
  if (ready) {
    console.log(`${chalk.green("[READY]")} Default model '${config.defaultModel}' is reachable.`);
  } else if (defaultProbe?.result.status === "skipped") {
    console.log(
      `${chalk.red("[NOT READY]")} Default model '${config.defaultModel}' resolves to '${defaultProvider}', ` +
      `but no credential is configured. Run 'jeo setup' or 'jeo auth login ${defaultProvider}'.`
    );
  } else {
    console.log(
      `${chalk.red("[NOT READY]")} Default model '${config.defaultModel}' probe failed: ${defaultProbe?.result.detail ?? "unknown"}.`
    );
  }

  if (strict && !ready) {
    process.exit(1);
  }
}
