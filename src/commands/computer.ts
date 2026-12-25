import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { computerSupervisor } from "../agent/computer-supervisor";
import type { ImageAttachment } from "../ai/types";
import { readGlobalConfig } from "../agent/state";
import { logOpsEvent } from "../util/ops-log";
import {
  displayRegistry,
  formatCliclickPoint,
  imageToDisplayPoint,
  type DisplayBounds,
} from "../agent/cua/coords";
import {
  encodeImageToPareto,
  enforceResultImageBudget,
  isWaylandSession,
  saveExternalFrame,
} from "../agent/cua/capture";
import {
  abortableSleep,
  computeTileDiff,
  floorCentisec,
  smartSettleCapture,
  type FramePixels,
} from "../agent/cua/delta";
import {
  cuaRiskPolicy,
  probeMacSecurityContext,
  redactActionForAudit,
  scrubSecretsFromError,
} from "../agent/cua/risk-policy";

export type ComputerActionName =
  | "screenshot"
  | "screen_info"
  | "click"
  | "right_click"
  | "middle_click"
  | "double_click"
  | "triple_click"
  | "move"
  | "drag"
  | "scroll"
  | "type"
  | "keypress"
  | "wait"
  | "batch";

export interface ComputerAction {
  action: ComputerActionName;
  x?: number;
  y?: number;
  fromX?: number;
  fromY?: number;
  text?: string;
  key?: string;
  deltaX?: number;
  deltaY?: number;
  duration?: number;
  button?: "left" | "right" | "middle";
  modifiers?: string[];
  display?: number;
  captureAfter?: boolean;
  settleMs?: number;
  maxSettleMs?: number;
  coordSpace?: "image" | "display";
  actions?: ComputerAction[];
}

export interface ExecuteComputerOptions {
  enabledOverride?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  cwd?: string;
  captureAfterDefault?: boolean;
  activeApp?: string;
  bundleId?: string;
  secureInputEnabled?: boolean;
  /** Internal flag used when a batch sub-action already passed policy/enabled checks. */
  skipRiskPolicy?: boolean;
}

export interface ComputerActionResult {
  success: boolean;
  output: string;
  error?: string;
  images?: ImageAttachment[];
  diffPct?: number;
  hash?: string;
  dtMs?: number;
  mutationMayHaveOccurred?: boolean;
}

export const MAX_BATCH_ACTIONS = 30;
const MAC_ACCESSIBILITY_WARNING_RE = /accessibility privileges not enabled|not allowed assistive access/i;

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const READ_ONLY_ACTIONS = new Set<string>(["screenshot", "wait", "screen_info"]);
const MUTATING_ACTIONS = new Set<string>([
  "click",
  "right_click",
  "middle_click",
  "double_click",
  "triple_click",
  "move",
  "drag",
  "scroll",
  "type",
  "keypress",
]);

const lastCapturedPixelsByDisplay = new Map<number, FramePixels>();
let lastActionFinishedMs = 0;

/** Reset runtime frame/clock state (used by deterministic tests). */
export function resetComputerRuntimeState(): void {
  lastCapturedPixelsByDisplay.clear();
  lastActionFinishedMs = 0;
  displayRegistry.clear();
  cuaRiskPolicy.clear();
}

function getAuditDir(cwd?: string): string {
  return path.join(cwd ?? process.cwd(), ".jeo");
}

async function logAudit(
  action: ComputerAction,
  success: boolean,
  error?: string,
  opts?: { cwd?: string; durationMs?: number; diffPct?: number },
): Promise<void> {
  const redacted = redactActionForAudit(action);
  const safeError = scrubSecretsFromError(error, action);
  try {
    const auditDir = getAuditDir(opts?.cwd);
    await fs.mkdir(auditDir, { recursive: true });
    const auditPath = path.join(auditDir, "computer-audit.jsonl");
    const logEntry =
      JSON.stringify({
        timestamp: new Date().toISOString(),
        action: redacted,
        success,
        ...(safeError ? { error: safeError } : {}),
        ...(opts?.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
        ...(opts?.diffPct !== undefined ? { diffPct: opts.diffPct } : {}),
      }) + "\n";
    await fs.appendFile(auditPath, logEntry, "utf-8");
  } catch {
    // best-effort
  }
  logOpsEvent({
    level: success ? "info" : "warn",
    category: "computer",
    event: action.action,
    ...(opts?.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
    ...(safeError ? { message: safeError } : {}),
    data: {
      success,
      ...(action.display !== undefined ? { display: action.display } : {}),
      ...(opts?.diffPct !== undefined ? { diffPct: opts.diffPct } : {}),
    },
  });
}

async function runCommand(
  cmd: string[],
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{ success: boolean; stdout: string; stderr: string; aborted?: boolean; timedOut?: boolean }> {
  if (opts?.signal?.aborted) {
    return { success: false, stdout: "", stderr: "Aborted before execution.", aborted: true };
  }
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted = false;
  let timedOut = false;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let resolveAbort!: (res: { success: boolean; stdout: string; stderr: string; aborted: boolean }) => void;

  const killProc = () => {
    try { proc?.kill("SIGKILL"); } catch { /* ignore */ }
  };
  const abortPromise = new Promise<{ success: boolean; stdout: string; stderr: string; aborted: boolean }>(resolve => {
    resolveAbort = resolve;
  });
  const onAbort = () => {
    aborted = true;
    killProc();
    resolveAbort({ success: false, stdout: "", stderr: "Command aborted.", aborted: true });
  };

  try {
    proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    const donePromise = Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ]).then(([stdout, stderr]) => ({
      success: proc!.exitCode === 0 && !aborted && !timedOut,
      stdout,
      stderr: timedOut ? `Command timed out after ${timeoutMs}ms.` : aborted ? "Command aborted." : stderr,
      ...(aborted ? { aborted: true } : {}),
      ...(timedOut ? { timedOut: true } : {}),
    }));
    donePromise.catch(() => {});

    const racers: Promise<{ success: boolean; stdout: string; stderr: string; aborted?: boolean; timedOut?: boolean }>[] = [
      donePromise,
      abortPromise,
    ];
    if (timeoutMs > 0) {
      racers.push(new Promise<{ success: boolean; stdout: string; stderr: string; timedOut: boolean }>(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          killProc();
          resolve({ success: false, stdout: "", stderr: `Command timed out after ${timeoutMs}ms.`, timedOut: true });
        }, timeoutMs);
      }));
    }
    return await Promise.race(racers);
  } catch (err: any) {
    return {
      success: false,
      stdout: "",
      stderr: err?.message || String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", onAbort);
  }
}

function normalizeMacKeyParts(rawKey: string): { modifiers: string[]; key: string } | { error: string } {
  if (rawKey === " ") return { modifiers: [], key: "space" };
  const endsWithSpaceKey = /\+\s$/.test(rawKey);
  const lower = rawKey.trim().toLowerCase();
  if (!lower && !endsWithSpaceKey) return { error: "Missing key name." };
  let key = "";
  let rawMods: string[];
  if (endsWithSpaceKey) {
    rawMods = lower.slice(0, -1).split("+").map(s => s.trim()).filter(Boolean);
    key = "space";
  } else if (lower === "+") {
    rawMods = [];
    key = "+";
  } else if (lower.endsWith("++")) {
    rawMods = lower.slice(0, -2).split("+").map(s => s.trim()).filter(Boolean);
    key = "+";
  } else {
    const parts = lower.split("+").map(s => s.trim()).filter(Boolean);
    key = parts.pop() ?? "";
    rawMods = parts;
  }
  const modMap: Record<string, string> = { command: "cmd", meta: "cmd", super: "cmd", control: "ctrl", option: "alt", opt: "alt" };
  const modifiers = rawMods.map(p => modMap[p] ?? p);
  if (modifiers.some(p => !["cmd", "ctrl", "alt", "shift", "fn"].includes(p))) {
    return { error: "Unknown key modifier." };
  }
  return { modifiers, key };
}

function normalizeLinuxKey(rawKey: string): string {
  if (rawKey === " ") return "space";
  const endsWithSpaceKey = /\+\s$/.test(rawKey);
  const lower = rawKey.trim().toLowerCase();
  if (!lower && !endsWithSpaceKey) return rawKey;
  let key = "";
  let rawMods: string[];
  if (endsWithSpaceKey) {
    rawMods = lower.slice(0, -1).split("+").map(s => s.trim()).filter(Boolean);
    key = "space";
  } else if (lower === "+") {
    rawMods = [];
    key = "+";
  } else if (lower.endsWith("++")) {
    rawMods = lower.slice(0, -2).split("+").map(s => s.trim()).filter(Boolean);
    key = "+";
  } else {
    const parts = lower.split("+").map(s => s.trim()).filter(Boolean);
    key = parts.pop() ?? "";
    rawMods = parts;
  }
  const modMap: Record<string, string> = {
    command: "super",
    cmd: "super",
    meta: "super",
    control: "ctrl",
    option: "alt",
    opt: "alt",
  };
  const keyMap: Record<string, string> = {
    return: "Return",
    enter: "Return",
    escape: "Escape",
    esc: "Escape",
    backspace: "BackSpace",
    delete: "Delete",
    tab: "Tab",
    space: "space",
    arrowup: "Up",
    arrowdown: "Down",
    arrowleft: "Left",
    arrowright: "Right",
    pageup: "Prior",
    pagedown: "Next",
    home: "Home",
    end: "End",
    "+": "plus",
  };
  const mods = rawMods.map(m => modMap[m] ?? m);
  const mappedKey = keyMap[key] ?? (key.length === 1 ? key : rawKey.split("+").pop()!);
  return mods.length ? `${mods.join("+")}+${mappedKey}` : mappedKey;
}

function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildMacKeypressCmd(rawKey: string): { cmd?: string[]; error?: string } {
  const parsed = normalizeMacKeyParts(rawKey);
  if ("error" in parsed) return { error: parsed.error };
  const { modifiers, key } = parsed;
  const aliases: Record<string, string> = {
    return: "return",
    enter: "return",
    escape: "esc",
    esc: "esc",
    backspace: "delete",
    arrowup: "arrow-up",
    arrowdown: "arrow-down",
    arrowleft: "arrow-left",
    arrowright: "arrow-right",
    pageup: "page-up",
    pagedown: "page-down",
  };

  // Single-character modifier chords (e.g. Cmd+C/V/A, Cmd++) use System Events keystroke
  // because `cliclick kd:cmd t:c ku:cmd` frequently misses shortcuts in macOS apps.
  if (key.length === 1 && modifiers.length > 0 && !modifiers.includes("fn")) {
    const asModMap: Record<string, string> = {
      cmd: "command down",
      ctrl: "control down",
      alt: "option down",
      shift: "shift down",
    };
    const modList = modifiers.map(m => asModMap[m]!).join(", ");
    const escaped = escapeAppleScriptString(key);
    return {
      cmd: [
        "/usr/bin/osascript",
        "-e",
        `tell application "System Events" to keystroke "${escaped}" using {${modList}}`,
      ],
    };
  }

  const press = key.length === 1 ? `t:${key}` : `kp:${aliases[key] ?? key}`;
  return {
    cmd: [
      "cliclick",
      ...(modifiers.length ? [`kd:${modifiers.join(",")}`] : []),
      press,
      ...(modifiers.length ? [`ku:${modifiers.join(",")}`] : []),
    ],
  };
}

function resolvePointerPoint(
  rawX: number,
  rawY: number,
  action: ComputerAction,
): { x: number; y: number } | { error: string } {
  if (action.coordSpace !== "display") {
    const geom = displayRegistry.getLastGeometry(action.display);
    if (geom) {
      return imageToDisplayPoint(rawX, rawY, geom);
    }
    if (action.display !== undefined) {
      return {
        error: `No screenshot geometry cached for display ${action.display}. Capture display ${action.display} first or pass coordSpace='display'.`,
      };
    }
  }
  return { x: Math.round(rawX), y: Math.round(rawY) };
}

function formatMacMods(mods?: string[]): { hold: string[]; release: string[]; error?: string } {
  if (!mods?.length) return { hold: [], release: [] };
  const map: Record<string, string> = { command: "cmd", meta: "cmd", super: "cmd", control: "ctrl", option: "alt", opt: "alt" };
  const normalized = mods.map(m => map[m.trim().toLowerCase()] ?? m.trim().toLowerCase());
  if (normalized.some(m => !["cmd", "ctrl", "alt", "shift", "fn"].includes(m))) {
    return { hold: [], release: [], error: "Unknown click modifier." };
  }
  return { hold: [`kd:${normalized.join(",")}`], release: [`ku:${normalized.join(",")}`] };
}

interface CaptureRawResult {
  success: boolean;
  error?: string;
  image?: ImageAttachment;
  encodedBytes?: Buffer;
  pixels?: FramePixels;
  diffPct?: number;
  hash?: string;
  dtMs?: number;
  display?: DisplayBounds;
  isDummy?: boolean;
}

async function captureScreenOnce(
  display: number | undefined,
  opts?: { signal?: AbortSignal; timeoutMs?: number; platform?: NodeJS.Platform; persistExternalFrame?: boolean },
): Promise<CaptureRawResult> {
  const platform = opts?.platform ?? os.platform();
  const isMac = platform === "darwin";
  if (!isMac) {
    const wl = isWaylandSession();
    if (wl.wayland && !wl.hasX11Display) {
      return {
        success: false,
        error: "Native Wayland is not supported by the X11 desktop backend (DISPLAY is unset). Run inside an X11 or XWayland session.",
      };
    }
  }

  const tmpDir = os.tmpdir();
  const screenPath = path.join(tmpDir, `jeo-screen-${crypto.randomUUID()}.png`);
  const displays = await displayRegistry.queryDisplays({ platform }).catch(() => []);
  const targetDisplayIdx = display !== undefined ? Math.round(display) : 1;
  const requestedLinuxDisplay = !isMac && display !== undefined ? displays.find(d => d.display === targetDisplayIdx) : undefined;
  const cmd = isMac
    ? ["screencapture", "-x", ...(display !== undefined ? ["-D", String(targetDisplayIdx)] : []), screenPath]
    : requestedLinuxDisplay
      ? ["scrot", "-a", `${requestedLinuxDisplay.originX},${requestedLinuxDisplay.originY},${requestedLinuxDisplay.logicalW},${requestedLinuxDisplay.logicalH}`, "-z", screenPath]
      : ["scrot", "-z", screenPath];

  const res = await runCommand(cmd, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
  if (!res.success) {
    await fs.unlink(screenPath).catch(() => {});
    const isInvalidDisplay = /invalid display/i.test(res.stderr);
    const hint =
      isMac && !res.aborted && !res.timedOut && !isInvalidDisplay
        ? " Check macOS System Settings -> Privacy & Security -> Screen Recording permission for the host terminal/app."
        : "";
    return { success: false, error: `Failed to capture screenshot: ${res.stderr}${hint}` };
  }

  try {
    const rawBytes = await fs.readFile(screenPath);
    await fs.unlink(screenPath).catch(() => {});
    const encoded = await encodeImageToPareto(rawBytes, { platform, signal: opts?.signal });
    const base64 = encoded.bytes.toString("base64");
    const isDummy = !encoded.width || !encoded.height;
    const now = Date.now();
    const dtMs = lastActionFinishedMs > 0 ? Math.max(0, now - lastActionFinishedMs) : undefined;

    if (isDummy) {
      return {
        success: true,
        isDummy: true,
        image: { mediaType: encoded.mediaType, data: base64, source: "screenshot" },
        dtMs,
      };
    }

    let matchedDisplay: DisplayBounds;
    if (!isMac && !requestedLinuxDisplay && displays.length > 1) {
      // `scrot -z` without `-a` captures the combined virtual root bounding box across all monitors.
      const minX = Math.min(...displays.map(d => d.originX));
      const minY = Math.min(...displays.map(d => d.originY));
      const maxX = Math.max(...displays.map(d => d.originX + d.logicalW));
      const maxY = Math.max(...displays.map(d => d.originY + d.logicalH));
      matchedDisplay = {
        display: 1,
        originX: minX,
        originY: minY,
        logicalW: Math.max(1, maxX - minX),
        logicalH: Math.max(1, maxY - minY),
        scaleFactor: 1,
        primary: true,
        name: "virtual-root",
      };
    } else {
      matchedDisplay = displays.find(d => d.display === targetDisplayIdx) ?? displays[0] ?? {
        display: targetDisplayIdx,
        originX: 0,
        originY: 0,
        logicalW: encoded.width!,
        logicalH: encoded.height!,
        scaleFactor: 1,
        primary: targetDisplayIdx === 1,
      };
    }

    displayRegistry.setLastGeometry({
      display: matchedDisplay,
      imgW: encoded.width!,
      imgH: encoded.height!,
      capturedAtMs: now,
    });

    const prevPixels = lastCapturedPixelsByDisplay.get(matchedDisplay.display);
    const delta = encoded.pixels ? computeTileDiff(prevPixels, encoded.pixels) : undefined;
    const ref = opts?.persistExternalFrame === false ? undefined : await saveExternalFrame(encoded.bytes, encoded.mediaType);

    return {
      success: true,
      isDummy: false,
      encodedBytes: encoded.bytes,
      pixels: encoded.pixels,
      diffPct: delta?.diffPct,
      hash: delta?.hash,
      dtMs,
      display: matchedDisplay,
      image: {
        mediaType: encoded.mediaType,
        data: base64,
        source: "screenshot",
        width: encoded.width,
        height: encoded.height,
        detail: "high",
        ...(delta?.hash ? { hash: delta.hash } : {}),
        ...(ref ? { ref } : {}),
      },
    };
  } catch (err: any) {
    await fs.unlink(screenPath).catch(() => {});
    return { success: false, error: `Failed to read screenshot file: ${err?.message || String(err)}` };
  }
}

async function runPostActionCapture(
  action: ComputerAction,
  opts: ExecuteComputerOptions | undefined,
  explicit: boolean,
): Promise<{ ok: boolean; error?: string; image?: ImageAttachment; note: string; diffPct?: number; hash?: string; dtMs?: number }> {
  const displayKey = action.display !== undefined ? Math.round(action.display) : displayRegistry.lastActiveDisplay;
  const prevPixels = lastCapturedPixelsByDisplay.get(displayKey);
  const settled = await smartSettleCapture(
    () => captureScreenOnce(action.display, { signal: opts?.signal, timeoutMs: opts?.timeoutMs, persistExternalFrame: false }),
    {
      prevFrame: prevPixels,
      settleMs: action.settleMs,
      maxSettleMs: action.maxSettleMs,
      signal: opts?.signal,
    },
  );
  if (!settled.frame.success || !settled.frame.image) {
    if (explicit) return { ok: false, error: settled.frame.error ?? "Post-action screenshot failed.", note: "" };
    return { ok: true, note: settled.frame.error ? ` (auto-capture skipped: ${settled.frame.error})` : "" };
  }
  if (settled.frame.pixels) {
    const storeKey = settled.frame.display?.display ?? displayKey;
    lastCapturedPixelsByDisplay.set(storeKey, settled.frame.pixels);
  }
  let img = settled.frame.image;
  if (settled.frame.isDummy) {
    return { ok: true, image: img, note: "\nScreenshot captured." };
  }
  if (!img.ref && settled.frame.encodedBytes) {
    const savedRef = await saveExternalFrame(settled.frame.encodedBytes, img.mediaType);
    if (savedRef) img = { ...img, ref: savedRef };
  }
  const metaParts: string[] = [`${img.width}x${img.height}`];
  if (settled.frame.display) metaParts.push(`display=${settled.frame.display.display}`);
  if (settled.frame.dtMs !== undefined) metaParts.push(`dt=${floorCentisec(settled.frame.dtMs)}s`);
  metaParts.push(`diff=${settled.diffPct.toFixed(2)}%`);
  if (settled.frame.hash) metaParts.push(`hash=${settled.frame.hash.slice(0, 8)}`);
  return {
    ok: true,
    image: img,
    note: `\nScreenshot captured (${metaParts.join(", ")}).`,
    diffPct: settled.diffPct,
    hash: settled.frame.hash,
    dtMs: settled.frame.dtMs,
  };
}

export async function executeComputerAction(
  action: ComputerAction,
  opts?: ExecuteComputerOptions,
): Promise<ComputerActionResult> {
  const startedAt = Date.now();
  let enabled = opts?.enabledOverride;
  if (enabled === undefined) {
    const config = await readGlobalConfig().catch(() => null);
    enabled = !!config?.computer?.enabled;
  }
  if (!enabled) {
    return {
      success: false,
      output: "",
      error: "Computer use is disabled. Enable it by running '/computer on' this session, or setting 'computer.enabled: true' in ~/.jeo/config.json",
    };
  }

  if (!action || typeof action !== "object") {
    return { success: false, output: "", error: "Expected a computer action object." };
  }
  if (opts?.signal?.aborted) {
    return { success: false, output: "", error: "Action aborted." };
  }

  for (const field of ["x", "y", "fromX", "fromY", "deltaX", "deltaY", "duration", "settleMs", "maxSettleMs", "display"] as const) {
    if (action[field] !== undefined && (typeof action[field] !== "number" || !Number.isFinite(action[field]))) {
      return { success: false, output: "", error: `Invalid finite number for ${field}.` };
    }
  }
  if (action.duration !== undefined && (action.duration < 0 || action.duration > 60)) {
    return { success: false, output: "", error: "duration must be between 0 and 60 seconds." };
  }
  if (action.settleMs !== undefined && (action.settleMs < 0 || action.settleMs > 10_000)) {
    return { success: false, output: "", error: "settleMs must be between 0 and 10000 ms." };
  }
  if (action.maxSettleMs !== undefined && (action.maxSettleMs < 0 || action.maxSettleMs > 15_000)) {
    return { success: false, output: "", error: "maxSettleMs must be between 0 and 15000 ms." };
  }
  if (action.display !== undefined && (!Number.isInteger(action.display) || action.display < 1)) {
    return { success: false, output: "", error: "display must be a positive integer." };
  }

  if (os.platform() !== "darwin" && os.platform() !== "linux") {
    return { success: false, output: "", error: "Computer use supports macOS and Linux/X11 only." };
  }

  const isReadOnly = READ_ONLY_ACTIONS.has(action.action);
  if (!isReadOnly && !computerSupervisor.inputAllowed) {
    const err = "Action blocked by fail-closed supervisor (kill switch not live, heartbeat stale, or suspended).";
    await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
    return { success: false, output: "", error: err };
  }
  if (action.action === "scroll") {
    const dx = action.deltaX ?? 0;
    const dy = action.deltaY ?? 0;
    if (!Number.isInteger(dx) || !Number.isInteger(dy) || Math.abs(dx) > 1000 || Math.abs(dy) > 1000) {
      return { success: false, output: "", error: "Scroll deltas must be integers between -1000 and 1000." };
    }
    if (dx === 0 && dy === 0) return { success: true, output: "Scroll skipped (zero deltas)." };
  }

  if (!isReadOnly && !opts?.skipRiskPolicy && action.action !== "batch") {
    const needMacProbe = os.platform() === "darwin" && opts?.secureInputEnabled === undefined;
    const probe = needMacProbe
      ? await probeMacSecurityContext("darwin")
      : { secureInputEnabled: opts?.secureInputEnabled ?? false };
    // Re-check abort + supervisor AFTER the async probe to close the TOCTOU kill-switch gap.
    if (opts?.signal?.aborted) {
      return { success: false, output: "", error: "Action aborted." };
    }
    if (!computerSupervisor.inputAllowed) {
      const err = "Action blocked by fail-closed supervisor (kill switch not live, heartbeat stale, or suspended).";
      await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
      return { success: false, output: "", error: err };
    }
    const decision = cuaRiskPolicy.evaluate(action, {
      activeApp: opts?.activeApp ?? probe.activeApp,
      bundleId: opts?.bundleId ?? probe.bundleId,
      windowKey: probe.windowKey,
      secureInputEnabled: probe.secureInputEnabled,
      probeFailed: probe.probeFailed,
      probeError: probe.probeError,
    });
    if (!decision.allowed) {
      const err = decision.reason ?? "Action blocked by computer-use risk policy.";
      await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
      return { success: false, output: "", error: err };
    }
  }

  const isMac = os.platform() === "darwin";
  const captureDefault = opts?.captureAfterDefault ?? true;
  const shouldCaptureAfter = MUTATING_ACTIONS.has(action.action) && (action.captureAfter ?? captureDefault);

  const finalizeMutating = async (
    baseOutput: string,
    cmdRes: { success: boolean; stdout: string; stderr: string },
    failPrefix: string,
  ): Promise<ComputerActionResult> => {
    const combinedOutput = `${cmdRes.stderr}\n${cmdRes.stdout}`;
    if (isMac && MAC_ACCESSIBILITY_WARNING_RE.test(combinedOutput)) {
      const err = `${failPrefix}: Accessibility privileges are not enabled for the host terminal/app. Grant permission in macOS System Settings -> Privacy & Security -> Accessibility and relaunch.`;
      await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
      return { success: false, output: "", error: err };
    }
    if (!cmdRes.success) {
      const err = `${failPrefix}: ${cmdRes.stderr}`;
      await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
      return { success: false, output: "", error: err };
    }
    lastActionFinishedMs = Date.now();
    if (!shouldCaptureAfter) {
      await logAudit(action, true, undefined, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
      return { success: true, output: baseOutput };
    }
    const post = await runPostActionCapture(action, opts, action.captureAfter === true);
    if (!post.ok) {
      // Input already executed: return success + warning + mutationMayHaveOccurred so callers do not double-click.
      const warn = `\n[warning: post-action screenshot capture failed (${post.error ?? "unknown error"}); action already executed — verify state before retrying]`;
      await logAudit(action, true, post.error, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
      return { success: true, output: `${baseOutput}${warn}`, mutationMayHaveOccurred: true };
    }
    await logAudit(action, true, undefined, { cwd: opts?.cwd, durationMs: Date.now() - startedAt, diffPct: post.diffPct });
    return {
      success: true,
      output: `${baseOutput}${post.note}`,
      ...(post.image ? { images: [post.image] } : {}),
      ...(post.diffPct !== undefined ? { diffPct: post.diffPct } : {}),
      ...(post.hash ? { hash: post.hash } : {}),
      ...(post.dtMs !== undefined ? { dtMs: post.dtMs } : {}),
    };
  };

  switch (action.action) {
    case "screen_info": {
      const displays = await displayRegistry.queryDisplays();
      const lastGeom = displayRegistry.getLastGeometry(action.display);
      const payload = { displays, activeDisplay: displayRegistry.lastActiveDisplay, lastGeometry: lastGeom ?? null };
      await logAudit(action, true, undefined, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
      return { success: true, output: JSON.stringify(payload) };
    }

    case "screenshot": {
      const cap = await captureScreenOnce(action.display, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
      if (!cap.success || !cap.image) {
        await logAudit(action, false, cap.error, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
        return { success: false, output: "", error: cap.error ?? "Failed to capture screenshot." };
      }
      if (cap.pixels) {
        const storeKey = cap.display?.display ?? (action.display !== undefined ? Math.round(action.display) : 1);
        lastCapturedPixelsByDisplay.set(storeKey, cap.pixels);
      }
      await logAudit(action, true, undefined, { cwd: opts?.cwd, durationMs: Date.now() - startedAt, diffPct: cap.diffPct });
      if (cap.isDummy) {
        return { success: true, output: "Screenshot captured.", images: [cap.image] };
      }
      const meta: string[] = [`${cap.image.width}x${cap.image.height}`];
      if (cap.display) meta.push(`display=${cap.display.display}`);
      if (cap.dtMs !== undefined) meta.push(`dt=${floorCentisec(cap.dtMs)}s`);
      if (cap.diffPct !== undefined) meta.push(`diff=${cap.diffPct.toFixed(2)}%`);
      if (cap.hash) meta.push(`hash=${cap.hash.slice(0, 8)}`);
      return {
        success: true,
        output: `Screenshot captured (${meta.join(", ")}).`,
        images: [cap.image],
        ...(cap.diffPct !== undefined ? { diffPct: cap.diffPct } : {}),
        ...(cap.hash ? { hash: cap.hash } : {}),
        ...(cap.dtMs !== undefined ? { dtMs: cap.dtMs } : {}),
      };
    }

    case "click":
    case "right_click":
    case "middle_click":
    case "double_click":
    case "triple_click": {
      if (action.x === undefined || action.y === undefined) {
        return { success: false, output: "", error: `Missing coordinates x and y for ${action.action} action.` };
      }
      const pt = resolvePointerPoint(action.x, action.y, action);
      if ("error" in pt) return { success: false, output: "", error: pt.error };
      const btn =
        action.action === "right_click"
          ? "right"
          : action.action === "middle_click"
            ? "middle"
            : (action.button ?? "left");
      const count = action.action === "double_click" ? 2 : action.action === "triple_click" ? 3 : 1;

      let cmd: string[];
      if (isMac) {
        const mods = formatMacMods(action.modifiers);
        if (mods.error) return { success: false, output: "", error: mods.error };
        const coord = formatCliclickPoint(pt.x, pt.y);
        const verb =
          btn === "right"
            ? "rc"
            : count === 2
              ? "dc"
              : count === 3
                ? "tc"
                : "c";
        if (btn === "middle") {
          if (action.modifiers?.length) {
            return { success: false, output: "", error: "Modifiers are not supported on macOS middle_click." };
          }
          cmd = [
            "/usr/bin/osascript",
            "-l",
            "JavaScript",
            "-e",
            `ObjC.import('Cocoa'); var pt = $.CGPointMake(${pt.x}, ${pt.y}); var d = $.CGEventCreateMouseEvent(null, 25, pt, 2); var u = $.CGEventCreateMouseEvent(null, 26, pt, 2); $.CGEventPost(0, d); $.CGEventPost(0, u);`,
          ];
        } else {
          cmd = ["cliclick", ...mods.hold, `${verb}:${coord}`, ...mods.release];
        }
      } else {
        if (action.modifiers?.length) {
          return { success: false, output: "", error: "Click modifiers are not supported by the Linux xdotool backend." };
        }
        const xBtn = btn === "right" ? "3" : btn === "middle" ? "2" : "1";
        cmd = count > 1
          ? ["xdotool", "mousemove", "--", String(pt.x), String(pt.y), "click", "--repeat", String(count), "--delay", "80", xBtn]
          : ["xdotool", "mousemove", "--", String(pt.x), String(pt.y), "click", xBtn];
      }
      const res = await runCommand(cmd, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
      const label =
        action.action === "double_click"
          ? `Double clicked at (${pt.x}, ${pt.y})`
          : action.action === "triple_click"
            ? `Triple clicked at (${pt.x}, ${pt.y})`
            : action.action === "right_click"
              ? `Right clicked at (${pt.x}, ${pt.y})`
              : action.action === "middle_click"
                ? `Middle clicked at (${pt.x}, ${pt.y})`
                : `Clicked at (${pt.x}, ${pt.y})`;
      return finalizeMutating(label, res, `${action.action} failed`);
    }

    case "move": {
      if (action.x === undefined || action.y === undefined) {
        return { success: false, output: "", error: "Missing coordinates x and y for move action." };
      }
      const pt = resolvePointerPoint(action.x, action.y, action);
      if ("error" in pt) return { success: false, output: "", error: pt.error };
      const cmd = isMac
        ? ["cliclick", `m:${formatCliclickPoint(pt.x, pt.y)}`]
        : ["xdotool", "mousemove", "--", String(pt.x), String(pt.y)];
      const res = await runCommand(cmd, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
      return finalizeMutating(`Moved cursor to (${pt.x}, ${pt.y})`, res, "Move failed");
    }

    case "drag": {
      if (action.x === undefined || action.y === undefined) {
        return { success: false, output: "", error: "Missing coordinates x and y for drag action." };
      }
      if ((action.fromX === undefined) !== (action.fromY === undefined)) {
        return { success: false, output: "", error: "drag requires both fromX and fromY when specifying a start point." };
      }
      const toPt = resolvePointerPoint(action.x, action.y, action);
      if ("error" in toPt) return { success: false, output: "", error: toPt.error };
      const hasFrom = action.fromX !== undefined && action.fromY !== undefined;
      const fromPt = hasFrom ? resolvePointerPoint(action.fromX!, action.fromY!, action) : undefined;
      if (fromPt && "error" in fromPt) return { success: false, output: "", error: fromPt.error };
      let cmd: string[];
      if (isMac) {
        const toCoord = formatCliclickPoint(toPt.x, toPt.y);
        const startArg = fromPt ? `dd:${formatCliclickPoint(fromPt.x, fromPt.y)}` : "dd:.";
        cmd = ["cliclick", startArg, `dm:${toCoord}`, `du:${toCoord}`];
      } else {
        cmd = fromPt
          ? ["xdotool", "mousemove", "--", String(fromPt.x), String(fromPt.y), "mousedown", "1", "mousemove", "--", String(toPt.x), String(toPt.y), "mouseup", "1"]
          : ["xdotool", "mousedown", "1", "mousemove", "--", String(toPt.x), String(toPt.y), "mouseup", "1"];
      }
      const res = await runCommand(cmd, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
      const msg = fromPt
        ? `Dragged from (${fromPt.x}, ${fromPt.y}) to (${toPt.x}, ${toPt.y})`
        : `Dragged to (${toPt.x}, ${toPt.y})`;
      return finalizeMutating(msg, res, "Drag failed");
    }

    case "scroll": {
      const dx = action.deltaX ?? 0;
      const dy = action.deltaY ?? 0;
      if (!Number.isInteger(dx) || !Number.isInteger(dy) || Math.abs(dx) > 1000 || Math.abs(dy) > 1000) {
        return { success: false, output: "", error: "Scroll deltas must be integers between -1000 and 1000." };
      }
      if (dx === 0 && dy === 0) return { success: true, output: "Scroll skipped (zero deltas)." };
      let cmd: string[];
      if (isMac) {
        // Quartz line scroll events via non-variadic CGEventCreateScrollWheelEvent2 (cliclick's w: only waits).
        cmd = [
          "/usr/bin/osascript",
          "-l",
          "JavaScript",
          "-e",
          `ObjC.import('Cocoa'); var event = $.CGEventCreateScrollWheelEvent2(null, 1, 2, ${dy}, ${dx}, 0); $.CGEventPost(0, event);`,
        ];
      } else {
        // Bounded argv with `--repeat` + `--delay 1` instead of spamming N click tokens.
        const args: string[] = [];
        if (dy > 0) args.push("click", "--repeat", String(dy), "--delay", "1", "4");
        else if (dy < 0) args.push("click", "--repeat", String(-dy), "--delay", "1", "5");
        if (dx > 0) args.push("click", "--repeat", String(dx), "--delay", "1", "7");
        else if (dx < 0) args.push("click", "--repeat", String(-dx), "--delay", "1", "6");
        cmd = ["xdotool", ...args];
      }
      const res = await runCommand(cmd, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
      return finalizeMutating(`Scrolled by deltaX=${dx}, deltaY=${dy}`, res, "Scroll failed");
    }

    case "type": {
      if (action.text === undefined) {
        return { success: false, output: "", error: "Missing text for type action." };
      }
      const cmd = isMac
        ? ["cliclick", `t:${action.text}`]
        : ["xdotool", "type", "--clearmodifiers", "--delay", "1", "--", action.text];
      const res = await runCommand(cmd, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
      return finalizeMutating(`Typed text: ${action.text}`, res, "Type failed");
    }

    case "keypress": {
      if (action.key === undefined) {
        return { success: false, output: "", error: "Missing key for keypress action." };
      }
      let cmd: string[];
      if (isMac) {
        const built = buildMacKeypressCmd(action.key);
        if (built.error || !built.cmd) return { success: false, output: "", error: built.error ?? "Invalid key." };
        cmd = built.cmd;
      } else {
        cmd = ["xdotool", "key", normalizeLinuxKey(action.key)];
      }
      const res = await runCommand(cmd, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
      return finalizeMutating(`Pressed key: ${action.key}`, res, "Keypress failed");
    }

    case "wait": {
      const ms = (action.duration ?? 1) * 1000;
      const completed = await abortableSleep(ms, opts?.signal);
      if (!completed) {
        await logAudit(action, false, "Wait aborted.", { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
        return { success: false, output: "", error: "Wait aborted." };
      }
      await logAudit(action, true, undefined, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
      return { success: true, output: `Waited for ${action.duration ?? 1} seconds` };
    }

    case "batch": {
      if (!action.actions || !Array.isArray(action.actions)) {
        return { success: false, output: "", error: "Missing actions array for batch action." };
      }
      if (action.actions.length > MAX_BATCH_ACTIONS) {
        const err = `Batch exceeds maximum allowed length of ${MAX_BATCH_ACTIONS} actions (got ${action.actions.length}).`;
        await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
        return { success: false, output: "", error: err };
      }
      const results: string[] = [];
      let images: ImageAttachment[] = [];
      let lastSub: ComputerAction | undefined;
      let ranMutating = false;

      for (let i = 0; i < action.actions.length; i++) {
        if (opts?.signal?.aborted) {
          const err = `Batch aborted before step ${i}.`;
          await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
          return { success: false, output: results.join("\n"), error: err, images };
        }
        const subAction = action.actions[i]!;
        if (subAction.action === "batch") {
          const err = `Batch failed at step ${i}: Nested batch actions are not allowed.`;
          await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
          return { success: false, output: results.join("\n"), error: err, images };
        }
        const subReadOnly = READ_ONLY_ACTIONS.has(subAction.action);
        if (!subReadOnly) {
          if (!computerSupervisor.inputAllowed) {
            const err = `Batch failed at step ${i}: Action blocked by fail-closed supervisor (kill switch not live, heartbeat stale, or suspended).`;
            await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
            return { success: false, output: results.join("\n"), error: err, images };
          }
          ranMutating = true;
        }
        const res = await executeComputerAction(
          { ...subAction, display: subAction.display ?? action.display },
          {
            ...opts,
            enabledOverride: true, // resolved once above; avoids N config disk reads
            captureAfterDefault: false,
          },
        );
        if (!res.success) {
          const err = `Batch failed at step ${i}: ${res.error}`;
          await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
          return { success: false, output: results.join("\n"), error: err, images };
        }
        results.push(`Step ${i}: ${res.output}`);
        images.push(...(res.images ?? []));
        lastSub = subAction;
      }

      const wantFinalCapture =
        ranMutating &&
        (action.captureAfter ?? captureDefault) &&
        lastSub?.action !== "screenshot" &&
        lastSub?.action !== "screen_info";

      let diffPct: number | undefined;
      let hash: string | undefined;
      let dtMs: number | undefined;
      let mutationMayHaveOccurred: boolean | undefined;
      if (wantFinalCapture) {
        const post = await runPostActionCapture(action, opts, action.captureAfter === true);
        if (!post.ok) {
          // Mutating batch steps already executed: return success + warning + mutationMayHaveOccurred.
          results.push(`[warning: post-action screenshot capture failed (${post.error ?? "unknown error"}); action already executed — verify state before retrying]`);
          mutationMayHaveOccurred = true;
        } else {
          if (post.image) images.push(post.image);
          if (post.note) results.push(post.note.trim());
          diffPct = post.diffPct;
          hash = post.hash;
          dtMs = post.dtMs;
        }
      }

      if (images.length > 0) {
        const budgeted = await enforceResultImageBudget(images, { signal: opts?.signal });
        images = budgeted.images;
        if (budgeted.downscaled > 0 || budgeted.dropped > 0) {
          results.push(`[image budget: downscaled ${budgeted.downscaled}, omitted ${budgeted.dropped} older screenshot(s) to stay under frame limit]`);
        }
      }

      await logAudit(action, true, undefined, { cwd: opts?.cwd, durationMs: Date.now() - startedAt, diffPct });
      return {
        success: true,
        output: results.join("\n"),
        images,
        ...(diffPct !== undefined ? { diffPct } : {}),
        ...(hash ? { hash } : {}),
        ...(dtMs !== undefined ? { dtMs } : {}),
        ...(mutationMayHaveOccurred ? { mutationMayHaveOccurred } : {}),
      };
    }

    default:
      return { success: false, output: "", error: `Unknown computer action: ${(action as any).action}` };
  }
}

export async function runComputerCommand(args: string[]): Promise<void> {
  const actionName = args[0];
  if (!actionName) {
    console.log("Usage: jeo computer <action> [args]");
    console.log("Actions: screenshot, screen_info, click, right_click, middle_click, double_click, triple_click, move, drag, scroll, type, keypress, wait, batch");
    return;
  }

  const action: ComputerAction = { action: actionName as ComputerActionName };

  if (
    actionName === "click" ||
    actionName === "right_click" ||
    actionName === "middle_click" ||
    actionName === "double_click" ||
    actionName === "triple_click" ||
    actionName === "move" ||
    actionName === "drag"
  ) {
    const x = parseInt(args[1] ?? "", 10);
    const y = parseInt(args[2] ?? "", 10);
    if (isNaN(x) || isNaN(y)) {
      console.error(`Error: ${actionName} requires x and y coordinates.`);
      process.exit(1);
    }
    action.x = x;
    action.y = y;
  } else if (actionName === "type") {
    const text = args.slice(1).join(" ");
    if (!text) {
      console.error("Error: type requires text.");
      process.exit(1);
    }
    action.text = text;
  } else if (actionName === "keypress") {
    const key = args[1];
    if (!key) {
      console.error("Error: keypress requires a key name.");
      process.exit(1);
    }
    action.key = key;
  } else if (actionName === "scroll") {
    action.deltaX = parseInt(args[1] ?? "0", 10);
    action.deltaY = parseInt(args[2] ?? "0", 10);
  } else if (actionName === "wait") {
    action.duration = parseFloat(args[1] ?? "1");
  } else if (actionName === "batch") {
    const jsonStr = args.slice(1).join(" ");
    try {
      action.actions = JSON.parse(jsonStr);
    } catch (err: any) {
      console.error(`Error: batch requires a valid JSON array of actions. ${err.message}`);
      process.exit(1);
    }
  }

  computerSupervisor.startHostHeartbeat(500);
  try {
    const res = await executeComputerAction(action, { captureAfterDefault: false });
    if (res.success) {
      if (actionName === "screenshot") {
        console.log(res.images?.[0]?.data ?? res.output);
      } else {
        console.log(res.output);
      }
    } else {
      console.error(`Error: ${res.error}`);
      process.exit(1);
    }
  } finally {
    computerSupervisor.stopHostHeartbeat();
  }
}
