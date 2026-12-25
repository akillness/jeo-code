/**
 * Stage 5: Opt-in local bot automation scheduler (cron / interval / one-shot).
 *
 * Policy note: `jeo routine init` remains a pure GitHub Actions workflow generator
 * with zero local scheduling. `/bots scheduler` is an EXPLICIT double-gated opt-in
 * local service requiring BOTH:
 *   1. `config.bots.enabled === true`
 *   2. `config.bots.schedulerEnabled === true`
 *
 * Zero timers, sockets, or launchd agents are ever created unless opted in.
 */

import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { validateCron } from "../util/routine-template";
import { readGlobalConfig, type Config } from "../agent/state";
import {
  assertValidBotWorkspace,
  BotSchedulerDisabledError,
  BotsDisabledError,
  isBotSchedulerEnabled,
  isBotsEnabled,
  setBotSchedulerEnabled,
} from "./gate";
import { isQuietReply, runBotAsk, type RunBotAskOptions } from "./runner";
import { readBot } from "./store";
import {
  hasActiveLease,
  releaseLease,
  tryAcquireLease,
  withBotsDb,
  type BotAutomationRow,
  type BotAutomationRunRow,
} from "./state-db";
import type { BotsActionResult } from "../commands/bots";

export const BOTS_SCHEDULER_LAUNCHD_LABEL = "dev.jeo.bots-scheduler";
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
export const DEFAULT_SCHEDULER_MAX_CONCURRENT = 2;
export const VALID_DELIVERY_MODES = ["always", "on_change", "on_error", "silent", "discord"] as const;
export type AutomationDeliveryMode = (typeof VALID_DELIVERY_MODES)[number];
const AUTO_LEASE_TTL_MS = 10 * 60_000;

function isValidDeliveryMode(raw: string): raw is AutomationDeliveryMode {
  return (VALID_DELIVERY_MODES as readonly string[]).includes(raw);
}

function matchCronField(field: string, value: number, min: number, max: number, normalizeSunday = false): boolean {
  const parts = field.split(",");
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) return false;
    const [rangePart, stepStr] = trimmed.split("/");
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) return false;
    if (rangePart === "*") {
      if ((value - min) % step === 0 && value >= min && value <= max) return true;
      continue;
    }
    if (rangePart?.includes("-")) {
      const [loS, hiS] = rangePart.split("-");
      const lo = Number(loS);
      const hi = Number(hiS);
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > (normalizeSunday ? 7 : max) || lo > hi) return false;
      const cmp = normalizeSunday && value === 0 && hi === 7 && lo > 0 ? 7 : value;
      if (cmp >= lo && cmp <= hi && (cmp - lo) % step === 0) return true;
      continue;
    }
    let single = Number(rangePart);
    if (normalizeSunday && single === 7) single = 0;
    if (!Number.isInteger(single) || single < min || single > max) return false;
    if (value === single) return true;
  }
  return false;
}

export function isValidCronExpression(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  if (!validateCron(expr) && !fields.every(f => /^(?:\*(?:\/\d+)?|[0-9,\-\/]+)$/.test(f))) {
    return false;
  }
  const bounds: ReadonlyArray<[number, number]> = [
    [0, 59], // minute
    [0, 23], // hour
    [1, 31], // day of month
    [1, 12], // month
    [0, 7],  // day of week (0 or 7 = Sun)
  ];
  return fields.every((f, idx) => {
    const [min, max] = bounds[idx]!;
    return f.split(",").every(part => {
      const [rangePart, stepStr] = part.split("/");
      if (stepStr !== undefined && (!/^\d+$/.test(stepStr) || Number(stepStr) <= 0)) return false;
      if (rangePart === "*") return true;
      if (rangePart?.includes("-")) {
        const [a, b] = rangePart.split("-");
        if (!/^\d+$/.test(a ?? "") || !/^\d+$/.test(b ?? "")) return false;
        return Number(a) >= min && Number(b) <= max && Number(a) <= Number(b);
      }
      if (!/^\d+$/.test(rangePart ?? "")) return false;
      const n = Number(rangePart);
      return n >= min && n <= max;
    });
  });
}

/**
 * Standard Vixie-cron match: supports `7` as Sunday and uses OR semantics when
 * BOTH day-of-month and day-of-week are restricted (not `*`).
 */
export function isCronDue(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const minOk = matchCronField(fields[0]!, date.getMinutes(), 0, 59);
  const hourOk = matchCronField(fields[1]!, date.getHours(), 0, 23);
  const monOk = matchCronField(fields[3]!, date.getMonth() + 1, 1, 12);
  if (!minOk || !hourOk || !monOk) return false;

  // In standard Vixie cron, fields starting with `*` (including `*/2`) are treated as unrestricted for DOM/DOW OR semantics (R12).
  const domWild = fields[2]!.startsWith("*");
  const dowWild = fields[4]!.startsWith("*");
  const domOk = matchCronField(fields[2]!, date.getDate(), 1, 31);
  const dowOk = matchCronField(fields[4]!, date.getDay(), 0, 6, true);
  if (!domWild && !dowWild) return domOk || dowOk;
  return domOk && dowOk;
}

export function isAutomationDue(row: BotAutomationRow, now = new Date()): boolean {
  if (!row.enabled) return false;
  const lastMs = row.last_run_at ? Date.parse(row.last_run_at) : 0;
  const nowMs = now.getTime();

  if (row.schedule_kind === "cron") {
    if (!row.cron_expr || !isCronDue(row.cron_expr, now)) return false;
    const lastMinute = lastMs > 0 ? Math.floor(lastMs / 60_000) : -1;
    const nowMinute = Math.floor(nowMs / 60_000);
    return nowMinute > lastMinute;
  }

  if (row.schedule_kind === "interval") {
    if (!row.every_ms || row.every_ms <= 0) return false;
    return nowMs - lastMs >= row.every_ms;
  }

  if (row.schedule_kind === "once") {
    if (!row.once_at) return false;
    const dueMs = Date.parse(row.once_at);
    return Number.isFinite(dueMs) && nowMs >= dueMs && lastMs === 0;
  }

  return false;
}

export type PreflightResult =
  | { ok: true; botSlug: string; workspacePath: string }
  | { ok: false; code: "bots_disabled" | "scheduler_disabled" | "bot_not_found" | "bot_paused" | "workspace_invalid"; message: string };

export async function checkAutomationPreflight(opts: {
  cfg: Config;
  botsHome: string;
  slug: string;
  env?: Record<string, string | undefined>;
}): Promise<PreflightResult> {
  if (!isBotsEnabled(opts.cfg)) {
    return { ok: false, code: "bots_disabled", message: new BotsDisabledError().message };
  }
  if (!isBotSchedulerEnabled(opts.cfg)) {
    return { ok: false, code: "scheduler_disabled", message: new BotSchedulerDisabledError().message };
  }
  let bot;
  try {
    bot = await readBot(opts.botsHome, opts.slug);
  } catch {
    return { ok: false, code: "bot_not_found", message: `Bot '${opts.slug}' not found.` };
  }
  if (bot.paused) {
    return { ok: false, code: "bot_paused", message: `Bot '${opts.slug}' is paused.` };
  }
  try {
    const validWs = await assertValidBotWorkspace(bot.workspacePath, opts.botsHome, opts.env);
    return { ok: true, botSlug: bot.slug, workspacePath: validWs };
  } catch (err) {
    return {
      ok: false,
      code: "workspace_invalid",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function createAutomation(
  botsHome: string,
  input: {
    slug: string;
    name: string;
    cronExpr?: string;
    everyMs?: number;
    onceAt?: string;
    prompt: string;
    deliveryMode?: string;
    deliveryChannelId?: string;
    maxFailures?: number;
    enabled?: boolean;
  },
): BotAutomationRow {
  const mode = input.deliveryMode ?? "on_change";
  if (!isValidDeliveryMode(mode)) {
    throw new Error(`Invalid delivery mode '${mode}'. Expected one of: ${VALID_DELIVERY_MODES.join(", ")}.`);
  }
  if (mode === "discord" && !input.deliveryChannelId?.trim()) {
    throw new Error("deliveryMode 'discord' requires --channel <channelId>.");
  }

  let kind: "cron" | "interval" | "once";
  if (input.cronExpr) {
    if (!isValidCronExpression(input.cronExpr)) {
      throw new Error(`Invalid cron expression '${input.cronExpr}'. Expected 5 fields (e.g. "0 9 * * 1-5" or "*/15 * * * *").`);
    }
    kind = "cron";
  } else if (input.everyMs !== undefined) {
    if (!Number.isFinite(input.everyMs) || input.everyMs < 1_000) {
      throw new Error("--every-ms must be at least 1000ms.");
    }
    kind = "interval";
  } else if (input.onceAt) {
    if (!Number.isFinite(Date.parse(input.onceAt))) {
      throw new Error(`Invalid ISO timestamp for --once: '${input.onceAt}'`);
    }
    kind = "once";
  } else {
    throw new Error("Specify one trigger: --cron <expr>, --every-ms <ms>, or --once <ISO-timestamp>.");
  }

  const id = `auto-${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  return withBotsDb(botsHome, db => {
    db.query(
      `INSERT INTO bot_automations (id, slug, name, schedule_kind, cron_expr, every_ms, once_at, prompt, delivery_mode, delivery_channel_id, enabled, pause_reason, consecutive_failures, max_failures, last_run_at, last_output_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, NULL, NULL, ?, ?)`,
    ).run(
      id,
      input.slug,
      input.name.trim() || id,
      kind,
      input.cronExpr ?? null,
      input.everyMs ?? null,
      input.onceAt ?? null,
      input.prompt,
      mode,
      input.deliveryChannelId?.trim() || null,
      input.enabled === false ? 0 : 1,
      Math.max(1, input.maxFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES),
      now,
      now,
    );
    return db.query<BotAutomationRow, [string]>("SELECT * FROM bot_automations WHERE id = ?").get(id)!;
  });
}

export function listAutomations(botsHome: string, slug?: string): BotAutomationRow[] {
  return withBotsDb(botsHome, db => {
    if (slug) {
      return db.query<BotAutomationRow, [string]>("SELECT * FROM bot_automations WHERE slug = ? ORDER BY created_at DESC").all(slug);
    }
    return db.query<BotAutomationRow, []>("SELECT * FROM bot_automations ORDER BY created_at DESC").all();
  });
}

export function setAutomationEnabled(botsHome: string, id: string, enabled: boolean): boolean {
  const now = new Date().toISOString();
  return withBotsDb(botsHome, db => {
    const res = db
      .query(
        enabled
          ? "UPDATE bot_automations SET enabled = 1, pause_reason = NULL, consecutive_failures = 0, updated_at = ? WHERE id = ?"
          : "UPDATE bot_automations SET enabled = 0, pause_reason = 'manual', updated_at = ? WHERE id = ?",
      )
      .run(now, id);
    return res.changes > 0;
  });
}

export function removeAutomation(botsHome: string, id: string): boolean {
  return withBotsDb(botsHome, db => db.query("DELETE FROM bot_automations WHERE id = ?").run(id).changes > 0);
}

export function listAutomationRuns(botsHome: string, slug?: string, limit = 20): BotAutomationRunRow[] {
  return withBotsDb(botsHome, db => {
    if (slug) {
      return db
        .query<BotAutomationRunRow, [string, number]>("SELECT * FROM bot_automation_runs WHERE slug = ? ORDER BY started_at DESC LIMIT ?")
        .all(slug, limit);
    }
    return db
      .query<BotAutomationRunRow, [number]>("SELECT * FROM bot_automation_runs ORDER BY started_at DESC LIMIT ?")
      .all(limit);
  });
}

function hashNormalizedOutput(text: string): string {
  const norm = text.replace(/\s+/g, " ").trim();
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

export function createDiscordAutomationDeliverer(botsHome: string): RunAutomationOptions["deliver"] {
  return async ({ automation, text }) => {
    if (automation.delivery_mode !== "discord" || !automation.delivery_channel_id) {
      return "recorded";
    }
    const bot = await readBot(botsHome, automation.slug);
    if (!bot.fleetBotId) return "skipped_unlinked_bot";
    const { probeBotd, BotdClient } = await import("../bot/index");
    const probe = await probeBotd();
    if (!probe.running) return "botd_offline";
    const client = await BotdClient.connect({ client: `jeo-bots-sched:${process.pid}`, subscribe: false });
    try {
      await client.call("discord.send", {
        botId: bot.fleetBotId,
        channelId: automation.delivery_channel_id,
        content: text.slice(0, 1900),
        allowedMentionsNone: true,
      });
      return "sent_discord";
    } finally {
      await client.close().catch(() => undefined);
    }
  };
}

export interface RunAutomationOptions {
  botsHome: string;
  cfg: Config;
  automation: BotAutomationRow;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  executor?: RunBotAskOptions["executor"];
  deliver?: (info: { automation: BotAutomationRow; text: string; isError: boolean }) => Promise<string>;
}

let activeAutomationCount = 0;

export async function runSingleAutomation(
  opts: RunAutomationOptions & { force?: boolean; matchedDueAt?: Date },
): Promise<BotAutomationRunRow | { skipped: string }> {
  const auto = opts.automation;
  const leaseKey = `auto:${auto.id}`;
  // Cross-process overlap protection via SQLite lease (M4).
  const acquired = withBotsDb(opts.botsHome, db => tryAcquireLease(db, leaseKey, AUTO_LEASE_TTL_MS));
  if (!acquired) {
    return { skipped: "overlap_running" };
  }
  activeAutomationCount++;

  const runId = `run-${crypto.randomUUID().slice(0, 10)}`;
  const startedAt = new Date().toISOString();
  try {
    // Re-read row after acquiring lease; check against matchedDueAt so catch-up runs are not dropped (R8/N5).
    const fresh = withBotsDb(opts.botsHome, db =>
      db.query<BotAutomationRow, [string]>("SELECT * FROM bot_automations WHERE id = ?").get(auto.id),
    );
    if (!fresh) return { skipped: "automation_not_found" };
    if (!opts.force && !fresh.enabled) return { skipped: "automation_paused" };
    if (!opts.force && !isAutomationDue(fresh, opts.matchedDueAt ?? new Date())) return { skipped: "not_due" };

    const preflight = await checkAutomationPreflight({
      cfg: opts.cfg,
      botsHome: opts.botsHome,
      slug: fresh.slug,
      env: opts.env,
    });
    if (!preflight.ok) {
      return { skipped: preflight.code };
    }

    withBotsDb(opts.botsHome, db => {
      db.query(
        "INSERT INTO bot_automation_runs (id, automation_id, slug, status, output, output_hash, delivered, delivery_status, error, started_at, finished_at) VALUES (?, ?, ?, 'running', NULL, NULL, 0, NULL, NULL, ?, NULL)",
      ).run(runId, fresh.id, fresh.slug, startedAt);
    });

    const deliverFn = opts.deliver ?? createDiscordAutomationDeliverer(opts.botsHome);
    const askRes = await runBotAsk({
      slug: fresh.slug,
      prompt: fresh.prompt,
      chatId: `auto-${fresh.id}`,
      botsHome: opts.botsHome,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      executor: opts.executor,
    });
    const output = askRes.reply;
    const quiet = askRes.quiet || isQuietReply(output);
    const outputHash = hashNormalizedOutput(output);
    const changed = outputHash !== fresh.last_output_hash;

    let shouldDeliver = false;
    if (!quiet) {
      if (auto.delivery_mode === "always" || auto.delivery_mode === "discord") shouldDeliver = true;
      else if (auto.delivery_mode === "on_change") shouldDeliver = changed;
    }

    let delivered = 0;
    let deliveryStatus = quiet ? "suppressed_quiet" : "suppressed_policy";
    if (shouldDeliver && deliverFn) {
      try {
        deliveryStatus = await deliverFn({ automation: auto, text: output, isError: false });
        if (deliveryStatus === "sent" || deliveryStatus === "sent_discord" || deliveryStatus === "recorded") delivered = 1;
      } catch (err) {
        deliveryStatus = `delivery_error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const finishedAt = new Date().toISOString();
    withBotsDb(opts.botsHome, db => {
      db.query(
        "UPDATE bot_automation_runs SET status = ?, output = ?, output_hash = ?, delivered = ?, delivery_status = ?, finished_at = ? WHERE id = ?",
      ).run(quiet ? "quiet" : "ok", output, outputHash, delivered, deliveryStatus, finishedAt, runId);
      db.query(
        `UPDATE bot_automations
         SET consecutive_failures = 0,
             last_run_at = ?,
             last_output_hash = ?,
             enabled = CASE WHEN schedule_kind = 'once' THEN 0 ELSE enabled END,
             pause_reason = CASE WHEN schedule_kind = 'once' THEN 'completed_once' ELSE pause_reason END,
             updated_at = ?
         WHERE id = ?`,
      ).run(finishedAt, outputHash, finishedAt, auto.id);
    });
    return withBotsDb(opts.botsHome, db =>
      db.query<BotAutomationRunRow, [string]>("SELECT * FROM bot_automation_runs WHERE id = ?").get(runId)!,
    );
  } catch (err) {
    const finishedAt = new Date().toISOString();
    const errMsg = err instanceof Error ? err.message : String(err);

    let delivered = 0;
    let deliveryStatus = "not_delivered";
    const deliverFn = opts.deliver ?? createDiscordAutomationDeliverer(opts.botsHome);
    if ((auto.delivery_mode === "on_error" || auto.delivery_mode === "always" || auto.delivery_mode === "discord") && deliverFn) {
      try {
        deliveryStatus = await deliverFn({ automation: auto, text: `Automation '${auto.name}' failed: ${errMsg}`, isError: true });
        if (deliveryStatus === "sent" || deliveryStatus === "sent_discord" || deliveryStatus === "recorded") delivered = 1;
      } catch (dErr) {
        deliveryStatus = `delivery_error: ${dErr instanceof Error ? dErr.message : String(dErr)}`;
      }
    }

    withBotsDb(opts.botsHome, db => {
      db.query(
        "UPDATE bot_automation_runs SET status = 'error', error = ?, delivered = ?, delivery_status = ?, finished_at = ? WHERE id = ?",
      ).run(errMsg, delivered, deliveryStatus, finishedAt, runId);
      // Atomic SQL update preserves manual pauses made while the run was in flight (M6) and disables failed `once` jobs (L4).
      db.query(
        `UPDATE bot_automations
         SET consecutive_failures = consecutive_failures + 1,
             last_run_at = ?,
             enabled = CASE
               WHEN schedule_kind = 'once' THEN 0
               WHEN consecutive_failures + 1 >= max_failures THEN 0
               ELSE enabled
             END,
             pause_reason = CASE
               WHEN schedule_kind = 'once' THEN 'failed_once'
               WHEN enabled = 0 AND pause_reason = 'manual' THEN 'manual'
               WHEN consecutive_failures + 1 >= max_failures THEN 'failure_streak'
               ELSE pause_reason
             END,
             updated_at = ?
         WHERE id = ?`,
      ).run(finishedAt, finishedAt, auto.id);
    });
    return withBotsDb(opts.botsHome, db =>
      db.query<BotAutomationRunRow, [string]>("SELECT * FROM bot_automation_runs WHERE id = ?").get(runId)!,
    );
  } finally {
    activeAutomationCount = Math.max(0, activeAutomationCount - 1);
    try {
      withBotsDb(opts.botsHome, db => releaseLease(db, leaseKey));
    } catch {
      /* ignore */
    }
  }
}

function reapStaleAutomationRuns(botsHome: string): void {
  const now = new Date().toISOString();
  withBotsDb(botsHome, db => {
    const stale = db
      .query<BotAutomationRunRow, []>("SELECT * FROM bot_automation_runs WHERE status = 'running'")
      .all();
    for (const r of stale) {
      if (!hasActiveLease(db, `auto:${r.automation_id}`)) {
        db.query("UPDATE bot_automation_runs SET status = 'error', error = 'stale_lease_reaped', finished_at = ? WHERE id = ?").run(
          now,
          r.id,
        );
      }
    }
  });
}

export async function runSchedulerTick(opts: {
  botsHome: string;
  cfg: Config;
  now?: Date;
  lastTickMs?: number;
  pendingDue?: Map<string, Date>;
  env?: Record<string, string | undefined>;
  executor?: RunBotAskOptions["executor"];
  deliver?: RunAutomationOptions["deliver"];
}): Promise<{ ran: number; skipped: number }> {
  if (!isBotSchedulerEnabled(opts.cfg)) return { ran: 0, skipped: 0 };
  reapStaleAutomationRuns(opts.botsHome);
  const now = opts.now ?? new Date();
  const checkDates: Date[] = [now];
  if (opts.lastTickMs && now.getTime() - opts.lastTickMs > 60_000) {
    const startMin = Math.max(opts.lastTickMs, now.getTime() - 5 * 60_000);
    for (let t = Math.ceil(startMin / 60_000) * 60_000; t < now.getTime(); t += 60_000) {
      checkDates.unshift(new Date(t));
    }
  }
  // Match oldest-last-run jobs first; include pendingDue entries skipped on a full previous tick (N5).
  const matched: Array<{ auto: BotAutomationRow; dueAt: Date }> = [];
  for (const a of listAutomations(opts.botsHome)) {
    const carriedDue = opts.pendingDue?.get(a.id);
    const dueAt =
      (carriedDue && isAutomationDue(a, carriedDue) ? carriedDue : undefined) ??
      checkDates.find(d => isAutomationDue(a, d));
    if (dueAt) matched.push({ auto: a, dueAt });
    else opts.pendingDue?.delete(a.id);
  }
  const eligible: Array<{ auto: BotAutomationRow; dueAt: Date }> = [];
  let leasedSkipped = 0;
  if (matched.length > 0) {
    withBotsDb(opts.botsHome, db => {
      for (const item of matched) {
        if (hasActiveLease(db, `auto:${item.auto.id}`)) {
          leasedSkipped++;
        } else {
          eligible.push(item);
        }
      }
    });
  }
  eligible.sort((x, y) => (x.auto.last_run_at ?? "").localeCompare(y.auto.last_run_at ?? ""));

  const maxConc = Math.max(1, opts.cfg.bots?.maxConcurrent ?? DEFAULT_SCHEDULER_MAX_CONCURRENT);
  const availableSlots = Math.max(0, maxConc - activeAutomationCount);
  if (availableSlots === 0) {
    if (opts.pendingDue) {
      for (const item of eligible) {
        if (!opts.pendingDue.has(item.auto.id)) opts.pendingDue.set(item.auto.id, item.dueAt);
      }
    }
    return { ran: 0, skipped: eligible.length + leasedSkipped };
  }
  const batch = eligible.slice(0, availableSlots);
  const deferred = eligible.slice(availableSlots);
  if (opts.pendingDue) {
    for (const item of batch) opts.pendingDue.delete(item.auto.id);
    for (const item of deferred) {
      if (!opts.pendingDue.has(item.auto.id)) opts.pendingDue.set(item.auto.id, item.dueAt);
    }
  }
  let ran = 0;
  let skipped = deferred.length + leasedSkipped;
  const results = await Promise.all(
    batch.map(({ auto, dueAt }) =>
      runSingleAutomation({
        botsHome: opts.botsHome,
        cfg: opts.cfg,
        automation: auto,
        matchedDueAt: dueAt,
        env: opts.env,
        executor: opts.executor,
        deliver: opts.deliver,
      }),
    ),
  );
  for (const r of results) {
    if ("skipped" in r) skipped++;
    else ran++;
  }
  return { ran, skipped };
}

export async function runBotsSchedulerLoop(opts: { botsHome: string; intervalMs?: number }): Promise<void> {
  const intervalMs = Math.max(1_000, opts.intervalMs ?? 15_000);
  let stopping = false;
  let lastTickMs = Date.now() - 60_000;
  const inFlight = new Set<Promise<unknown>>();
  const pendingDue = new Map<string, Date>();
  const onStop = () => {
    stopping = true;
  };
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);

  console.log(`jeo bots scheduler started (home=${opts.botsHome}, interval=${intervalMs}ms). Press Ctrl+C to stop.`);
  try {
    while (!stopping) {
      const cfg = await readGlobalConfig();
      if (!isBotSchedulerEnabled(cfg)) {
        console.log("Scheduler or bots disabled in config; exiting loop cleanly.");
        break;
      }
      const tickTime = new Date();
      const prev = lastTickMs;
      lastTickMs = tickTime.getTime();
      // Non-blocking tick dispatch so one slow automation never stalls cron evaluation (M5).
      const p = runSchedulerTick({ botsHome: opts.botsHome, cfg, now: tickTime, lastTickMs: prev, pendingDue })
        .catch(err => {
          console.error(`[bots-scheduler] tick error: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          inFlight.delete(p);
        });
      inFlight.add(p);
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    if (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  } finally {
    process.removeListener("SIGINT", onStop);
    process.removeListener("SIGTERM", onStop);
  }
}

export function schedulerPlistPath(home = os.homedir()): string {
  return path.join(home, "Library", "LaunchAgents", `${BOTS_SCHEDULER_LAUNCHD_LABEL}.plist`);
}

function xmlEscape(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function isJsRuntimeBinary(execPath: string): boolean {
  const base = path.basename(execPath).toLowerCase();
  return base === "bun" || base === "bun.exe" || base === "node" || base === "node.exe" || base === "deno" || base === "deno.exe";
}

export function buildSchedulerPlist(
  botsHome: string,
  opts: { execPath?: string; entryPath?: string; homeDir?: string; configDir?: string; pathEnv?: string } = {},
): string {
  const execPath = opts.execPath ?? process.execPath;
  const homeDir = opts.homeDir ?? os.homedir();
  const pathEnv =
    opts.pathEnv ??
    [
      path.join(homeDir, ".bun", "bin"),
      path.join(homeDir, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ].join(":");

  const programArgs: string[] = [execPath];
  if (isJsRuntimeBinary(execPath)) {
    const rawEntry = opts.entryPath ?? process.argv[1];
    if (!rawEntry) {
      throw new Error("Cannot install launchd scheduler from a JS runtime without a resolved CLI entry script.");
    }
    const realEntry = fsSync.existsSync(rawEntry) ? fsSync.realpathSync(rawEntry) : rawEntry;
    programArgs.push("--no-env-file", realEntry);
  }
  programArgs.push("bots", "scheduler", "start", "--daemon");

  const argsXml = programArgs.map(a => `    <string>${xmlEscape(a)}</string>`).join("\n");
  const envEntries = [
    `    <key>JEO_BOTS_HOME</key>\n    <string>${xmlEscape(botsHome)}</string>`,
    `    <key>PATH</key>\n    <string>${xmlEscape(pathEnv)}</string>`,
    ...(opts.configDir ? [`    <key>JEO_CONFIG_DIR</key>\n    <string>${xmlEscape(opts.configDir)}</string>`] : []),
  ].join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${BOTS_SCHEDULER_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(path.join(botsHome, "scheduler.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(path.join(botsHome, "scheduler.log"))}</string>
</dict>
</plist>
`;
}

export function bootoutSchedulerLaunchd(): void {
  if (process.platform !== "darwin") return;
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  Bun.spawnSync(["launchctl", "bootout", `gui/${uid}/${BOTS_SCHEDULER_LAUNCHD_LABEL}`], { stdout: "ignore", stderr: "ignore" });
}

export async function runSchedulerCommand(
  sub: string,
  args: string[],
  opts: { botsHome: string; prefix: string; env: Record<string, string | undefined>; cfg: Config },
): Promise<BotsActionResult> {
  if (sub === "runs") {
    const slug = args[0];
    const runs = listAutomationRuns(opts.botsHome, slug, 20);
    if (runs.length === 0) return { lines: ["No automation runs recorded yet."], json: { runs: [] } };
    return {
      lines: runs.map(r => `${r.id}\t${r.slug}\t${r.status}\t${r.delivery_status ?? "-"}\t${r.started_at}`),
      json: { runs },
    };
  }

  if (sub === "scheduler") {
    const action = (args[0] ?? "status").toLowerCase();
    const daemonFlag = args.includes("--daemon");
    if (action === "status") {
      const plist = schedulerPlistPath();
      const enabled = isBotSchedulerEnabled(opts.cfg);
      return {
        lines: [
          `Local bot scheduler: ${enabled ? "enabled" : "disabled"} (bots.enabled=${isBotsEnabled(opts.cfg)}, bots.schedulerEnabled=${opts.cfg.bots?.schedulerEnabled === true})`,
          `launchd plist (${BOTS_SCHEDULER_LAUNCHD_LABEL}): ${fsSync.existsSync(plist) ? plist : "not installed"}`,
          "Note: `jeo routine init` remains a GitHub Actions generator with zero local scheduling.",
        ],
        json: { enabled, botsEnabled: isBotsEnabled(opts.cfg), schedulerEnabled: opts.cfg.bots?.schedulerEnabled === true, plistExists: fsSync.existsSync(plist) },
      };
    }
    if (action === "enable") {
      await setBotSchedulerEnabled(true);
      return { lines: ["Enabled local bot scheduler (`bots.schedulerEnabled = true`). Run `jeo bots scheduler start` or `install` to execute due jobs."], json: { ok: true, schedulerEnabled: true } };
    }
    if (action === "disable") {
      await setBotSchedulerEnabled(false);
      bootoutSchedulerLaunchd();
      return { lines: ["Disabled local bot scheduler (`bots.schedulerEnabled = false`) and stopped launchd agent if loaded. Existing automations are preserved."], json: { ok: true, schedulerEnabled: false } };
    }
    if (action === "start") {
      if (!isBotSchedulerEnabled(opts.cfg)) {
        if (daemonFlag) {
          return { lines: ["Scheduler disabled; daemon exiting cleanly (0)."], exitCode: 0 };
        }
        throw new BotSchedulerDisabledError();
      }
      await runBotsSchedulerLoop({ botsHome: opts.botsHome });
      return { lines: ["Scheduler stopped."], json: { ok: true } };
    }
    if (action === "install") {
      if (process.platform !== "darwin") throw new Error("launchd installation is only supported on macOS.");
      if (!isBotSchedulerEnabled(opts.cfg)) throw new BotSchedulerDisabledError();
      const plist = schedulerPlistPath();
      await fs.mkdir(path.dirname(plist), { recursive: true });
      await fs.mkdir(opts.botsHome, { recursive: true, mode: 0o700 });
      await fs.writeFile(plist, buildSchedulerPlist(opts.botsHome, { configDir: opts.env.JEO_CONFIG_DIR }), { encoding: "utf8", mode: 0o600 });
      const uid = typeof process.getuid === "function" ? process.getuid() : 501;
      bootoutSchedulerLaunchd();
      const boot = Bun.spawnSync(["launchctl", "bootstrap", `gui/${uid}`, plist], { stdout: "pipe", stderr: "pipe" });
      if (boot.exitCode !== 0) {
        throw new Error(`launchctl bootstrap failed: ${boot.stderr.toString().trim()}`);
      }
      return { lines: [`Installed and started ${BOTS_SCHEDULER_LAUNCHD_LABEL} (${plist}).`], json: { ok: true, plist } };
    }
    if (action === "uninstall") {
      if (process.platform !== "darwin") throw new Error("launchd removal is only supported on macOS.");
      const plist = schedulerPlistPath();
      bootoutSchedulerLaunchd();
      await fs.rm(plist, { force: true }).catch(() => undefined);
      return { lines: [`Uninstalled ${BOTS_SCHEDULER_LAUNCHD_LABEL}.`], json: { ok: true } };
    }
    throw new Error(`Unknown scheduler action '${action}'. Expected status | enable | disable | start | install | uninstall.`);
  }

  // `automations <slug> [list|add|pause|resume|run-now|rm]`
  const slug = args[0];
  const action = (args[1] ?? "list").toLowerCase();
  if (!slug) throw new Error(`Usage: ${opts.prefix} automations <slug> [list|add|pause|resume|run-now|rm]`);
  await readBot(opts.botsHome, slug);

  if (action === "list" || action === "ls") {
    const list = listAutomations(opts.botsHome, slug);
    if (list.length === 0) return { lines: [`No automations configured for '${slug}'.`], json: { automations: [] } };
    return {
      lines: list.map(a => `${a.id}\t${a.enabled ? "on" : `paused(${a.pause_reason ?? "-"})`}\t${a.schedule_kind}:${a.cron_expr ?? a.every_ms ?? a.once_at}\t${a.delivery_mode}\t${a.name}`),
      json: { automations: list },
    };
  }

  if (action === "add") {
    let name = "Automation";
    let cronExpr: string | undefined;
    let everyMs: number | undefined;
    let onceAt: string | undefined;
    let prompt = "";
    let deliveryMode = "on_change";
    let deliveryChannelId: string | undefined;
    for (let i = 2; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--name") name = args[++i] ?? name;
      else if (a === "--cron") cronExpr = args[++i];
      else if (a === "--every-ms") everyMs = Number(args[++i]);
      else if (a === "--once") onceAt = args[++i];
      else if (a === "--prompt") prompt = args[++i] ?? prompt;
      else if (a === "--delivery") deliveryMode = args[++i] ?? deliveryMode;
      else if (a === "--channel") deliveryChannelId = args[++i];
    }
    if (!prompt.trim()) throw new Error(`Usage: ${opts.prefix} automations ${slug} add --name "..." (--cron <expr>|--every-ms <ms>|--once <iso>) --prompt "..."`);
    const created = createAutomation(opts.botsHome, { slug, name, cronExpr, everyMs, onceAt, prompt, deliveryMode, deliveryChannelId });
    return { lines: [`Created automation '${created.id}' (${created.name}) for '${slug}'.`], json: { ok: true, automation: created } };
  }

  if (action === "pause" || action === "resume") {
    const id = args[2];
    if (!id) throw new Error(`Usage: ${opts.prefix} automations ${slug} ${action} <id>`);
    const ok = setAutomationEnabled(opts.botsHome, id, action === "resume");
    return { lines: [ok ? `Automation '${id}' ${action === "resume" ? "resumed" : "paused"}.` : `Automation '${id}' not found.`], json: { ok } };
  }

  if (action === "rm" || action === "remove") {
    const id = args[2];
    if (!id) throw new Error(`Usage: ${opts.prefix} automations ${slug} rm <id>`);
    const ok = removeAutomation(opts.botsHome, id);
    return { lines: [ok ? `Removed automation '${id}'.` : `Automation '${id}' not found.`], json: { ok } };
  }

  if (action === "run-now") {
    const id = args[2];
    if (!id) throw new Error(`Usage: ${opts.prefix} automations ${slug} run-now <id>`);
    const auto = listAutomations(opts.botsHome, slug).find(a => a.id === id);
    if (!auto) throw new Error(`Automation '${id}' not found for '${slug}'.`);
    const res = await runSingleAutomation({ botsHome: opts.botsHome, cfg: opts.cfg, automation: auto, env: opts.env, force: true });
    if ("skipped" in res) {
      return { lines: [`Skipped automation '${id}': ${res.skipped}`], json: res, exitCode: 1 };
    }
    return { lines: [`Ran '${id}': status=${res.status} delivery=${res.delivery_status}`], json: res };
  }

  throw new Error(`Unknown automations action '${action}'. Expected list | add | pause | resume | run-now | rm.`);
}
