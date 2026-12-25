/**
 * Display bounds registry, cross-provider Pareto sizing (<= 1280x768, multiple of 16),
 * and exact center-pixel forward/inverse coordinate transforms for HiDPI & multi-monitor setups.
 */
import * as os from "node:os";

export const PARETO_MAX_WIDTH = 1280;
export const PARETO_MAX_HEIGHT = 768;
export const THUMB_MAX_WIDTH = 448;
export const THUMB_MAX_HEIGHT = 288;
export const MULTIPLE_OF = 16;

export interface DisplayBounds {
  /** 1-indexed display id (matches `screencapture -D <index>`). */
  display: number;
  /** Logical display origin in global top-left desktop coordinates (Quartz points on macOS, X11 px on Linux). */
  originX: number;
  originY: number;
  /** Logical display dimensions in input coordinate space. */
  logicalW: number;
  logicalH: number;
  /** Optional backing scale factor (e.g. 2.0 on Retina). */
  scaleFactor?: number;
  primary?: boolean;
  name?: string;
}

export interface ImageGeometry {
  display: DisplayBounds;
  imgW: number;
  imgH: number;
  capturedAtMs: number;
}

export interface TargetSize {
  width: number;
  height: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function snapDimension(raw: number, maxDim: number, align: number): number {
  if (align <= 1 || maxDim < align) return Math.max(1, Math.min(maxDim, Math.round(raw)));
  const snapped = Math.round(raw / align) * align;
  const maxAligned = Math.floor(maxDim / align) * align;
  return clamp(snapped, align, Math.max(align, maxAligned));
}

/**
 * Compute an aspect-preserving target size strictly within `[maxW, maxH]` and snapped
 * to multiples of `align` (default 16) to eliminate ViT patch padding drift and cross-provider
 * server-side double rescaling across Anthropic, OpenAI, and Gemini.
 * Never upscales images that already fit inside `[maxW, maxH]`.
 */
export function computeTargetSize(
  srcW: number,
  srcH: number,
  maxW = PARETO_MAX_WIDTH,
  maxH = PARETO_MAX_HEIGHT,
  align = MULTIPLE_OF,
): TargetSize {
  const safeW = Number.isFinite(srcW) ? Math.max(1, Math.round(srcW)) : 1;
  const safeH = Number.isFinite(srcH) ? Math.max(1, Math.round(srcH)) : 1;
  const safeMaxW = Number.isFinite(maxW) ? Math.max(1, Math.round(maxW)) : PARETO_MAX_WIDTH;
  const safeMaxH = Number.isFinite(maxH) ? Math.max(1, Math.round(maxH)) : PARETO_MAX_HEIGHT;

  const scale = Math.min(1, safeMaxW / safeW, safeMaxH / safeH);
  const rawW = safeW * scale;
  const rawH = safeH * scale;
  return {
    width: rawW < align ? Math.max(1, Math.round(rawW)) : snapDimension(rawW, safeMaxW, align),
    height: rawH < align ? Math.max(1, Math.round(rawH)) : snapDimension(rawH, safeMaxH, align),
  };
}

/**
 * Map pixel coordinates from a captured/resized image `(0..imgW-1, 0..imgH-1)` into
 * integer logical display coordinates (Quartz top-left points on macOS, X11 px on Linux).
 * Uses pixel-center mapping so sub-pixel rounding stays unbiased across both axes.
 */
export function imageToDisplayPoint(
  modelX: number,
  modelY: number,
  geom: ImageGeometry,
): { x: number; y: number } {
  const imgW = Math.max(1, geom.imgW);
  const imgH = Math.max(1, geom.imgH);
  const cx = clamp(modelX, 0, imgW - 1);
  const cy = clamp(modelY, 0, imgH - 1);
  const x = geom.display.originX + Math.round(((cx + 0.5) / imgW) * geom.display.logicalW - 0.5);
  const y = geom.display.originY + Math.round(((cy + 0.5) / imgH) * geom.display.logicalH - 0.5);
  return { x, y };
}

/**
 * Inverse transform: map global logical display coordinates into integer image pixel coordinates.
 */
export function displayToImagePoint(
  logicalX: number,
  logicalY: number,
  geom: ImageGeometry,
): { x: number; y: number } {
  const imgW = Math.max(1, geom.imgW);
  const imgH = Math.max(1, geom.imgH);
  const relX = clamp(logicalX - geom.display.originX, 0, Math.max(0, geom.display.logicalW - 1));
  const relY = clamp(logicalY - geom.display.originY, 0, Math.max(0, geom.display.logicalH - 1));
  const x = clamp(Math.round(((relX + 0.5) / Math.max(1, geom.display.logicalW)) * imgW - 0.5), 0, imgW - 1);
  const y = clamp(Math.round(((relY + 0.5) / Math.max(1, geom.display.logicalH)) * imgH - 0.5), 0, imgH - 1);
  return { x, y };
}

/**
 * Format a coordinate for macOS `cliclick`. Negative numbers MUST be prefixed with `=`
 * or `cliclick` treats `-400` as a relative offset left/up of the current cursor.
 */
export function formatCliclickCoord(value: number): string {
  const n = Math.round(value);
  return n < 0 ? `=${n}` : String(n);
}

export function formatCliclickPoint(x: number, y: number): string {
  return `${formatCliclickCoord(x)},${formatCliclickCoord(y)}`;
}

/**
 * Parse `xrandr --query` stdout into 1-indexed `DisplayBounds` entries.
 */
export function parseXrandrOutput(stdout: string): DisplayBounds[] {
  const displays: DisplayBounds[] = [];
  const re = /^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stdout)) !== null) {
    displays.push({
      display: displays.length + 1,
      name: match[1]!,
      primary: Boolean(match[2]),
      logicalW: Number(match[3]),
      logicalH: Number(match[4]),
      originX: Number(match[5]),
      originY: Number(match[6]),
      scaleFactor: 1,
    });
  }
  // Keep primary display first as index 1 when present.
  displays.sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)));
  return displays.map((d, i) => ({ ...d, display: i + 1 }));
}

/**
 * Parse macOS JXA `NSScreen.screens` JSON payload (using FULL `s.frame`, NEVER `visibleFrame`,
 * to avoid the ~38pt notch/menu-bar downward click offset) into Quartz top-left `DisplayBounds`.
 */
export function parseMacScreensJson(rawJson: string): DisplayBounds[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return [];
  const entries = parsed.filter(
    (s): s is { x: number; y: number; w: number; h: number; scale?: number } =>
      Boolean(s) &&
      typeof s === "object" &&
      typeof (s as Record<string, unknown>).x === "number" &&
      typeof (s as Record<string, unknown>).y === "number" &&
      typeof (s as Record<string, unknown>).w === "number" &&
      typeof (s as Record<string, unknown>).h === "number",
  );
  if (entries.length === 0) return [];
  // Primary screen in AppKit is the screen at origin (0, 0).
  const primary = entries.find(s => s.x === 0 && s.y === 0) ?? entries[0]!;
  const primaryLogicalH = primary.h;
  return entries.map((s, idx) => ({
    display: idx + 1,
    originX: Math.round(s.x),
    originY: Math.round(primaryLogicalH - (s.y + s.h)),
    logicalW: Math.round(s.w),
    logicalH: Math.round(s.h),
    scaleFactor: typeof s.scale === "number" && Number.isFinite(s.scale) ? s.scale : 1,
    primary: s === primary,
  }));
}

async function defaultExecStdout(cmd: string[], timeoutMs = 2_000): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
      ([stdout, , code]) => (code === 0 ? stdout : null),
    );
    done.catch(() => {});
    const result = await Promise.race([
      done,
      new Promise<null>(resolve => {
        timer = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch { /* ignore */ }
          resolve(null);
        }, timeoutMs);
      }),
    ]);
    return result;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class DisplayRegistry {
  #lastByDisplay = new Map<number, ImageGeometry>();
  #lastActiveDisplay = 1;
  #cachedDisplays: { atMs: number; displays: DisplayBounds[] } | null = null;

  setLastGeometry(geom: ImageGeometry): void {
    this.#lastByDisplay.set(geom.display.display, geom);
    this.#lastActiveDisplay = geom.display.display;
  }

  getLastGeometry(display?: number): ImageGeometry | undefined {
    const target = display ?? this.#lastActiveDisplay;
    return this.#lastByDisplay.get(target);
  }

  get lastActiveDisplay(): number {
    return this.#lastActiveDisplay;
  }

  clear(): void {
    this.#lastByDisplay.clear();
    this.#lastActiveDisplay = 1;
    this.#cachedDisplays = null;
  }

  async queryDisplays(opts?: { force?: boolean; platform?: NodeJS.Platform; run?: (cmd: string[]) => Promise<string | null> }): Promise<DisplayBounds[]> {
    const now = Date.now();
    if (!opts?.force && this.#cachedDisplays && now - this.#cachedDisplays.atMs < 5_000) {
      return this.#cachedDisplays.displays;
    }
    const platform = opts?.platform ?? os.platform();
    const run = opts?.run ?? defaultExecStdout;
    let displays: DisplayBounds[] = [];

    if (platform === "darwin") {
      // Uses s.frame (full display bounds), explicitly NOT visibleFrame (which excludes the menu bar/notch).
      const script = [
        "ObjC.import('AppKit');",
        "var arr = $.NSScreen.screens;",
        "var out = [];",
        "for (var i = 0; i < arr.count; i++) {",
        "  var s = arr.objectAtIndex(i);",
        "  var f = s.frame;",
        "  out.push({ x: f.origin.x, y: f.origin.y, w: f.size.width, h: f.size.height, scale: s.backingScaleFactor });",
        "}",
        "JSON.stringify(out);",
      ].join(" ");
      const out = await run(["/usr/bin/osascript", "-l", "JavaScript", "-e", script]);
      if (out) displays = parseMacScreensJson(out.trim());
    } else if (platform === "linux") {
      const out = await run(["xrandr", "--query"]);
      if (out) displays = parseXrandrOutput(out);
    }

    if (displays.length > 0) {
      this.#cachedDisplays = { atMs: now, displays };
    }
    return displays;
  }
}

export const displayRegistry = new DisplayRegistry();
