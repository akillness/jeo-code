/**
 * Pure input validation and macOS/Linux command builders for Computer Use actions.
 */
import { displayRegistry, formatCliclickPoint, imageToDisplayPoint } from "./coords";
import type { ComputerAction } from "./types";

function splitKeyChord(rawKey: string): { rawMods: string[]; key: string } | null {
  if (rawKey === " ") return { rawMods: [], key: "space" };
  const endsWithSpaceKey = /\+\s$/.test(rawKey);
  const lower = rawKey.trim().toLowerCase();
  if (!lower && !endsWithSpaceKey) return null;
  if (endsWithSpaceKey) {
    return {
      rawMods: lower.slice(0, -1).split("+").map(s => s.trim()).filter(Boolean),
      key: "space",
    };
  }
  if (lower === "+") return { rawMods: [], key: "+" };
  if (lower.endsWith("++")) {
    return {
      rawMods: lower.slice(0, -2).split("+").map(s => s.trim()).filter(Boolean),
      key: "+",
    };
  }
  const parts = lower.split("+").map(s => s.trim()).filter(Boolean);
  const key = parts.pop() ?? "";
  return { rawMods: parts, key };
}

export function normalizeMacKeyParts(rawKey: string): { modifiers: string[]; key: string } | { error: string } {
  const split = splitKeyChord(rawKey);
  if (!split) return { error: "Missing key name." };
  const modMap: Record<string, string> = { command: "cmd", meta: "cmd", super: "cmd", control: "ctrl", option: "alt", opt: "alt" };
  const modifiers = split.rawMods.map(p => modMap[p] ?? p);
  if (modifiers.some(p => !["cmd", "ctrl", "alt", "shift", "fn"].includes(p))) {
    return { error: "Unknown key modifier." };
  }
  return { modifiers, key: split.key };
}

export function normalizeLinuxKey(rawKey: string): string {
  const split = splitKeyChord(rawKey);
  if (!split) return rawKey;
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
  const mods = split.rawMods.map(m => modMap[m] ?? m);
  const mappedKey = keyMap[split.key] ?? (split.key.length === 1 ? split.key : rawKey.split("+").pop()!);
  return mods.length ? `${mods.join("+")}+${mappedKey}` : mappedKey;
}

export function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function buildMacKeypressCmd(rawKey: string): { cmd?: string[]; error?: string } {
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

export function resolvePointerPoint(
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

export function formatMacMods(mods?: string[]): { hold: string[]; release: string[]; error?: string } {
  if (!mods?.length) return { hold: [], release: [] };
  const map: Record<string, string> = { command: "cmd", meta: "cmd", super: "cmd", control: "ctrl", option: "alt", opt: "alt" };
  const normalized = mods.map(m => map[m.trim().toLowerCase()] ?? m.trim().toLowerCase());
  if (normalized.some(m => !["cmd", "ctrl", "alt", "shift", "fn"].includes(m))) {
    return { hold: [], release: [], error: "Unknown click modifier." };
  }
  return { hold: [`kd:${normalized.join(",")}`], release: [`ku:${normalized.join(",")}`] };
}

export function validateComputerActionInput(
  action: ComputerAction,
  platform: NodeJS.Platform,
): { ok: true } | { ok: false; error: string } {
  for (const field of ["x", "y", "fromX", "fromY", "deltaX", "deltaY", "duration", "settleMs", "maxSettleMs", "display"] as const) {
    if (action[field] !== undefined && (typeof action[field] !== "number" || !Number.isFinite(action[field]))) {
      return { ok: false, error: `Invalid finite number for ${field}.` };
    }
  }
  if (action.duration !== undefined && (action.duration < 0 || action.duration > 60)) {
    return { ok: false, error: "duration must be between 0 and 60 seconds." };
  }
  if (action.settleMs !== undefined && (action.settleMs < 0 || action.settleMs > 10_000)) {
    return { ok: false, error: "settleMs must be between 0 and 10000 ms." };
  }
  if (action.maxSettleMs !== undefined && (action.maxSettleMs < 0 || action.maxSettleMs > 15_000)) {
    return { ok: false, error: "maxSettleMs must be between 0 and 15000 ms." };
  }
  if (action.display !== undefined && (!Number.isInteger(action.display) || action.display < 1)) {
    return { ok: false, error: "display must be a positive integer." };
  }
  if (platform !== "darwin" && platform !== "linux") {
    return { ok: false, error: "Computer use supports macOS and Linux/X11 only." };
  }
  return { ok: true };
}

export function validateScrollDeltas(
  action: ComputerAction,
): { ok: true; dx: number; dy: number; skipped?: string } | { ok: false; error: string } {
  const dx = action.deltaX ?? 0;
  const dy = action.deltaY ?? 0;
  if (!Number.isInteger(dx) || !Number.isInteger(dy) || Math.abs(dx) > 1000 || Math.abs(dy) > 1000) {
    return { ok: false, error: "Scroll deltas must be integers between -1000 and 1000." };
  }
  if (dx === 0 && dy === 0) return { ok: true, dx, dy, skipped: "Scroll skipped (zero deltas)." };
  return { ok: true, dx, dy };
}

export type CommandBuildResult =
  | { cmd: string[]; label: string; failPrefix: string }
  | { skippedOutput: string }
  | { error: string };

export function buildClickCommand(action: ComputerAction, isMac: boolean): CommandBuildResult {
  if (action.x === undefined || action.y === undefined) {
    return { error: `Missing coordinates x and y for ${action.action} action.` };
  }
  const pt = resolvePointerPoint(action.x, action.y, action);
  if ("error" in pt) return { error: pt.error };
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
    if (mods.error) return { error: mods.error };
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
        return { error: "Modifiers are not supported on macOS middle_click." };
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
      return { error: "Click modifiers are not supported by the Linux xdotool backend." };
    }
    const xBtn = btn === "right" ? "3" : btn === "middle" ? "2" : "1";
    cmd = count > 1
      ? ["xdotool", "mousemove", "--", String(pt.x), String(pt.y), "click", "--repeat", String(count), "--delay", "80", xBtn]
      : ["xdotool", "mousemove", "--", String(pt.x), String(pt.y), "click", xBtn];
  }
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
  return { cmd, label, failPrefix: `${action.action} failed` };
}

export function buildMoveCommand(action: ComputerAction, isMac: boolean): CommandBuildResult {
  if (action.x === undefined || action.y === undefined) {
    return { error: "Missing coordinates x and y for move action." };
  }
  const pt = resolvePointerPoint(action.x, action.y, action);
  if ("error" in pt) return { error: pt.error };
  const cmd = isMac
    ? ["cliclick", `m:${formatCliclickPoint(pt.x, pt.y)}`]
    : ["xdotool", "mousemove", "--", String(pt.x), String(pt.y)];
  return { cmd, label: `Moved cursor to (${pt.x}, ${pt.y})`, failPrefix: "Move failed" };
}

export function buildDragCommand(action: ComputerAction, isMac: boolean): CommandBuildResult {
  if (action.x === undefined || action.y === undefined) {
    return { error: "Missing coordinates x and y for drag action." };
  }
  if ((action.fromX === undefined) !== (action.fromY === undefined)) {
    return { error: "drag requires both fromX and fromY when specifying a start point." };
  }
  const toPt = resolvePointerPoint(action.x, action.y, action);
  if ("error" in toPt) return { error: toPt.error };
  const hasFrom = action.fromX !== undefined && action.fromY !== undefined;
  const fromPt = hasFrom ? resolvePointerPoint(action.fromX!, action.fromY!, action) : undefined;
  if (fromPt && "error" in fromPt) return { error: fromPt.error };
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
  const label = fromPt
    ? `Dragged from (${fromPt.x}, ${fromPt.y}) to (${toPt.x}, ${toPt.y})`
    : `Dragged to (${toPt.x}, ${toPt.y})`;
  return { cmd, label, failPrefix: "Drag failed" };
}

export function buildScrollCommand(action: ComputerAction, isMac: boolean): CommandBuildResult {
  const checked = validateScrollDeltas(action);
  if (!checked.ok) return { error: checked.error };
  if (checked.skipped) return { skippedOutput: checked.skipped };
  const { dx, dy } = checked;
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
  return { cmd, label: `Scrolled by deltaX=${dx}, deltaY=${dy}`, failPrefix: "Scroll failed" };
}

export function buildTypeCommand(action: ComputerAction, isMac: boolean): CommandBuildResult {
  if (action.text === undefined) {
    return { error: "Missing text for type action." };
  }
  const cmd = isMac
    ? ["cliclick", `t:${action.text}`]
    : ["xdotool", "type", "--clearmodifiers", "--delay", "1", "--", action.text];
  return { cmd, label: `Typed text: ${action.text}`, failPrefix: "Type failed" };
}

export function buildKeypressCommand(action: ComputerAction, isMac: boolean): CommandBuildResult {
  if (action.key === undefined) {
    return { error: "Missing key for keypress action." };
  }
  let cmd: string[];
  if (isMac) {
    const built = buildMacKeypressCmd(action.key);
    if (built.error || !built.cmd) return { error: built.error ?? "Invalid key." };
    cmd = built.cmd;
  } else {
    cmd = ["xdotool", "key", normalizeLinuxKey(action.key)];
  }
  return { cmd, label: `Pressed key: ${action.key}`, failPrefix: "Keypress failed" };
}
