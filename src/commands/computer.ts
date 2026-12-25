import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { computerSupervisor } from "../agent/computer-supervisor";
import type { ImageAttachment } from "../ai/types";
import { readGlobalConfig } from "../agent/state";
import { logOpsEvent } from "../util/ops-log";
import { displayRegistry, type DisplayBounds } from "../agent/cua/coords";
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
  buildClickCommand,
  buildDragCommand,
  buildKeypressCommand,
  buildMoveCommand,
  buildScrollCommand,
  buildTypeCommand,
  validateComputerActionInput,
  type CommandBuildResult,
} from "../agent/cua/input-commands";
import {
  cuaRiskPolicy,
  probeMacSecurityContext,
  redactActionForAudit,
  scrubSecretsFromError,
} from "../agent/cua/risk-policy";
import { runCuaSubprocess } from "../agent/cua/subprocess";
import type {
  ComputerAction,
  ComputerActionName,
  ComputerActionResult,
  ExecuteComputerOptions,
} from "../agent/cua/types";

export type {
  ComputerAction,
  ComputerActionName,
  ComputerActionResult,
  ExecuteComputerOptions,
} from "../agent/cua/types";

export const MAX_BATCH_ACTIONS = 30;
const MAC_ACCESSIBILITY_WARNING_RE = /accessibility privileges not enabled|not allowed assistive access/i;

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

function formatCaptureMeta(
  img: ImageAttachment,
  display?: DisplayBounds,
  dtMs?: number,
  diffPct?: number,
  hash?: string,
): string {
  const parts: string[] = [`${img.width}x${img.height}`];
  if (display) parts.push(`display=${display.display}`);
  if (dtMs !== undefined) parts.push(`dt=${floorCentisec(dtMs)}s`);
  if (diffPct !== undefined) parts.push(`diff=${diffPct.toFixed(2)}%`);
  if (hash) parts.push(`hash=${hash.slice(0, 8)}`);
  return `Screenshot captured (${parts.join(", ")}).`;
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

  const res = await runCuaSubprocess(cmd, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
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
  return {
    ok: true,
    image: img,
    note: `\n${formatCaptureMeta(img, settled.frame.display, settled.frame.dtMs, settled.diffPct, settled.frame.hash)}`,
    diffPct: settled.diffPct,
    hash: settled.frame.hash,
    dtMs: settled.frame.dtMs,
  };
}

async function executeBatchAction(
  action: ComputerAction,
  opts: ExecuteComputerOptions | undefined,
  captureDefault: boolean,
  startedAt: number,
): Promise<ComputerActionResult> {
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

  const validation = validateComputerActionInput(action, os.platform());
  if (!validation.ok) {
    return { success: false, output: "", error: validation.error };
  }

  const isReadOnly = READ_ONLY_ACTIONS.has(action.action);
  if (!isReadOnly && !computerSupervisor.inputAllowed) {
    const err = "Action blocked by fail-closed supervisor (kill switch not live, heartbeat stale, or suspended).";
    await logAudit(action, false, err, { cwd: opts?.cwd, durationMs: Date.now() - startedAt });
    return { success: false, output: "", error: err };
  }
  let prebuiltScroll: CommandBuildResult | undefined;
  if (action.action === "scroll") {
    prebuiltScroll = buildScrollCommand(action, os.platform() === "darwin");
    if ("error" in prebuiltScroll) return { success: false, output: "", error: prebuiltScroll.error };
    if ("skippedOutput" in prebuiltScroll) return { success: true, output: prebuiltScroll.skippedOutput };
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

  const runBuilt = async (built: CommandBuildResult): Promise<ComputerActionResult> => {
    if ("error" in built) return { success: false, output: "", error: built.error };
    if ("skippedOutput" in built) return { success: true, output: built.skippedOutput };
    const res = await runCuaSubprocess(built.cmd, { signal: opts?.signal, timeoutMs: opts?.timeoutMs });
    return finalizeMutating(built.label, res, built.failPrefix);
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
      return {
        success: true,
        output: formatCaptureMeta(cap.image, cap.display, cap.dtMs, cap.diffPct, cap.hash),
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
    case "triple_click":
      return runBuilt(buildClickCommand(action, isMac));

    case "move":
      return runBuilt(buildMoveCommand(action, isMac));

    case "drag":
      return runBuilt(buildDragCommand(action, isMac));

    case "scroll":
      return runBuilt(prebuiltScroll ?? buildScrollCommand(action, isMac));

    case "type":
      return runBuilt(buildTypeCommand(action, isMac));

    case "keypress":
      return runBuilt(buildKeypressCommand(action, isMac));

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

    case "batch":
      return executeBatchAction(action, opts, captureDefault, startedAt);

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
