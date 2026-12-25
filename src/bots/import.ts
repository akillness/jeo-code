/**
 * Stage 3: Two-step secret-redacted bot importer (Orca / OpenClaw / Hermes / OpenBot).
 *
 * Step 1 (`plan`): scans allowed files through `assertSafeImportPath` + `redactBotText`
 *   + `scanBotRiskFindings` and saves an ephemeral redacted plan (`0600`).
 * Step 2 (`apply`): creates the bot atomically with any imported schedules forced PAUSED.
 */

import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { assertValidBotWorkspace, expandBotsPath } from "./gate";
import { assertSafeImportPath, redactBotText, scanBotRiskFindings, type RiskFinding } from "./redact";
import { createBot, writePrivateFileAtomic } from "./store";
import { withBotsDb } from "./state-db";
import type { BotsActionResult } from "../commands/bots";

export interface ImportSourceSummary {
  vendor: "orca" | "openclaw" | "hermes" | "openbot";
  root: string;
  entries: string[];
}

export interface ImportedScheduleDraft {
  name: string;
  cronExpr?: string;
  everyMs?: number;
  prompt: string;
  enabled: false;
}

export interface BotImportPlan {
  planId: string;
  sourcePath: string;
  name: string;
  targetWorkspace: string;
  soul: string;
  memoryLines: string[];
  schedules: ImportedScheduleDraft[];
  redactedLines: number;
  droppedKeyBlocks: number;
  scrubbedUrls: number;
  skippedFiles: Array<{ path: string; reason: string }>;
  risks: RiskFinding[];
  createdAt: string;
}

function plansDir(botsHome: string): string {
  return path.join(botsHome, ".import-plans");
}

function planFilePath(botsHome: string, planId: string): string {
  if (!/^plan-[a-f0-9]{12}$/.test(planId)) {
    throw new Error(`Invalid import plan id '${planId}'.`);
  }
  return path.join(plansDir(botsHome), `${planId}.json`);
}

export function discoverImportSources(homeDir = os.homedir()): ImportSourceSummary[] {
  const candidates: Array<{ vendor: ImportSourceSummary["vendor"]; root: string }> = [
    { vendor: "orca", root: path.join(homeDir, ".orca", "bots") },
    { vendor: "openclaw", root: path.join(homeDir, ".openclaw") },
    { vendor: "hermes", root: path.join(homeDir, ".hermes") },
    { vendor: "openbot", root: path.join(homeDir, ".openbot") },
  ];
  const found: ImportSourceSummary[] = [];
  for (const c of candidates) {
    if (!fsSync.existsSync(c.root)) continue;
    try {
      const entries = fsSync
        .readdirSync(c.root, { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith(".") && !["credentials", "sessions", "vault", "logs"].includes(d.name.toLowerCase()))
        .map(d => d.name)
        .sort();
      found.push({ vendor: c.vendor, root: c.root, entries });
    } catch {
      /* ignore unreadable dirs */
    }
  }
  return found;
}

export async function planBotImport(
  botsHome: string,
  sourceInput: string,
  opts: { targetWorkspace: string; name?: string; env?: Record<string, string | undefined> },
): Promise<BotImportPlan> {
  const safeRoot = assertSafeImportPath(expandBotsPath(sourceInput));
  const validWs = await assertValidBotWorkspace(expandBotsPath(opts.targetWorkspace), botsHome, opts.env);
  const stat = fsSync.statSync(safeRoot);
  const name = opts.name?.trim() || path.basename(safeRoot).replace(/\.[^.]+$/, "") || "Imported Bot";

  let soul = "";
  const memoryLines: string[] = [];
  const schedules: ImportedScheduleDraft[] = [];
  const skippedFiles: Array<{ path: string; reason: string }> = [];
  const risks: RiskFinding[] = [];
  let redactedLines = 0;
  let droppedKeyBlocks = 0;
  let scrubbedUrls = 0;

  const ingestFile = (filePath: string) => {
    try {
      const real = assertSafeImportPath(filePath, { mustBeFile: true, rootDir: stat.isDirectory() ? safeRoot : undefined });
      const raw = fsSync.readFileSync(real, "utf8");
      const red = redactBotText(raw);
      redactedLines += red.redactedLines;
      droppedKeyBlocks += red.droppedKeyBlocks;
      scrubbedUrls += red.scrubbedUrls;
      for (const r of scanBotRiskFindings(red.text)) risks.push(r);

      const base = path.basename(filePath).toLowerCase();
      if (base === "soul.md" || base === "persona.md" || (!soul && base.endsWith(".md") && base !== "memory.md")) {
        soul = red.text.trim();
      } else if (base === "memory.md") {
        for (const line of red.text.split(/\r?\n/)) {
          const clean = line.trim();
          if (clean) memoryLines.push(clean);
        }
      } else if (base === "automations.json" || base === "schedules.json") {
        try {
          const parsed = JSON.parse(red.text);
          const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.automations) ? parsed.automations : [];
          for (const item of list) {
            if (typeof item === "object" && item !== null && typeof item.prompt === "string") {
              schedules.push({
                name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : "Imported automation",
                cronExpr: typeof item.cron === "string" ? item.cron : typeof item.cronExpr === "string" ? item.cronExpr : undefined,
                everyMs: typeof item.everyMs === "number" ? item.everyMs : undefined,
                prompt: item.prompt,
                enabled: false, // Always paused on import
              });
            }
          }
        } catch {
          skippedFiles.push({ path: filePath, reason: "invalid JSON after redaction" });
        }
      }
    } catch (err) {
      skippedFiles.push({ path: filePath, reason: err instanceof Error ? err.message : String(err) });
    }
  };

  if (stat.isFile()) {
    ingestFile(safeRoot);
  } else if (stat.isDirectory()) {
    const entries = await fs.readdir(safeRoot, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(safeRoot, entry.name);
      if (entry.isDirectory()) {
        skippedFiles.push({ path: full, reason: "directory skipped (top-level import only)" });
        continue;
      }
      if (!/\.(?:md|txt|json)$/i.test(entry.name)) continue;
      ingestFile(full);
    }
  }

  const planId = `plan-${crypto.randomBytes(6).toString("hex")}`;
  const plan: BotImportPlan = {
    planId,
    sourcePath: safeRoot,
    name,
    targetWorkspace: validWs,
    soul: soul || `# ${name}\n\nImported assistant persona.`,
    memoryLines: memoryLines.slice(0, 200),
    schedules,
    redactedLines,
    droppedKeyBlocks,
    scrubbedUrls,
    skippedFiles,
    risks,
    createdAt: new Date().toISOString(),
  };

  await writePrivateFileAtomic(planFilePath(botsHome, planId), JSON.stringify(plan, null, 2) + "\n");
  return plan;
}

export async function applyBotImport(botsHome: string, planId: string) {
  const file = planFilePath(botsHome, planId);
  const raw = await fs.readFile(file, "utf8");
  const plan = JSON.parse(raw) as BotImportPlan;

  const bot = await createBot(botsHome, {
    name: plan.name,
    workspacePath: plan.targetWorkspace,
    soul: plan.soul,
    memory: plan.memoryLines.join("\n"),
    accessMode: "readonly",
    importedFrom: path.basename(plan.sourcePath),
  });

  if (plan.schedules.length > 0) {
    const now = new Date().toISOString();
    withBotsDb(botsHome, db => {
      for (const s of plan.schedules) {
        const autoId = `auto-${crypto.randomUUID().slice(0, 8)}`;
        const kind = s.cronExpr ? "cron" : "interval";
        db.query(
          `INSERT INTO bot_automations (id, slug, name, schedule_kind, cron_expr, every_ms, once_at, prompt, delivery_mode, enabled, pause_reason, consecutive_failures, max_failures, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'on_change', 0, 'imported_paused', 0, 5, ?, ?)`,
        ).run(autoId, bot.slug, s.name, kind, s.cronExpr ?? null, s.everyMs ?? null, s.prompt, now, now);
      }
    });
  }

  await fs.rm(file, { force: true }).catch(() => undefined);
  return { bot, importedSchedules: plan.schedules.length, risks: plan.risks.length };
}

export async function runImportCommand(
  args: string[],
  opts: { botsHome: string; cwd: string; prefix: string; env: Record<string, string | undefined> },
): Promise<BotsActionResult> {
  const sub = (args[0] ?? "sources").toLowerCase();

  if (sub === "sources") {
    const sources = discoverImportSources();
    if (sources.length === 0) {
      return { lines: ["No local Orca/OpenClaw/Hermes/OpenBot directories found."], json: { sources: [] } };
    }
    return {
      lines: sources.map(s => `${s.vendor}: ${s.root} (${s.entries.length} dir(s): ${s.entries.slice(0, 8).join(", ")})`),
      json: { sources },
    };
  }

  if (sub === "scan" || sub === "plan") {
    const sourcePath = args[1];
    let targetWorkspace = opts.cwd;
    let name: string | undefined;
    for (let i = 2; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--workspace") targetWorkspace = args[++i] ?? targetWorkspace;
      else if (a.startsWith("--workspace=")) targetWorkspace = a.slice("--workspace=".length);
      else if (a === "--name") name = args[++i];
      else if (a.startsWith("--name=")) name = a.slice("--name=".length);
    }
    if (!sourcePath) throw new Error(`Usage: ${opts.prefix} import ${sub} <path> [--workspace <dir>] [--name <name>]`);
    const plan = await planBotImport(opts.botsHome, sourcePath, { targetWorkspace, name, env: opts.env });
    const lines = [
      `Import plan ready: ${plan.planId}`,
      `  name: ${plan.name} | workspace: ${plan.targetWorkspace}`,
      `  memory lines: ${plan.memoryLines.length} | schedules (will import PAUSED): ${plan.schedules.length}`,
      `  redactions: ${plan.redactedLines} line(s), ${plan.droppedKeyBlocks} key block(s), ${plan.scrubbedUrls} URL(s) | skipped: ${plan.skippedFiles.length}`,
      ...(plan.risks.length > 0 ? plan.risks.map(r => `  [RISK:${r.kind}] ${r.detail}`) : ["  risks: none"]),
      `Apply explicitly with: ${opts.prefix} import apply ${plan.planId}`,
    ];
    return { lines, json: plan };
  }

  if (sub === "apply") {
    const planId = args[1];
    if (!planId) throw new Error(`Usage: ${opts.prefix} import apply <planId>`);
    const res = await applyBotImport(opts.botsHome, planId);
    return {
      lines: [
        `Imported bot '${res.bot.slug}' (${res.bot.name}) [access=${res.bot.accessMode}].`,
        ...(res.importedSchedules > 0 ? [`Imported ${res.importedSchedules} automation(s) in PAUSED state.`] : []),
      ],
      json: { ok: true, ...res },
    };
  }

  throw new Error(`Unknown import action '${sub}'. Expected sources | scan | plan | apply.`);
}
