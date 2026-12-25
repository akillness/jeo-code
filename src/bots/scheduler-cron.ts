/**
 * Vixie-cron validation and automation due-time evaluation helpers for `/bots` scheduler.
 */

import { validateCron } from "../util/routine-template";
import type { BotAutomationRow } from "./state-db";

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
