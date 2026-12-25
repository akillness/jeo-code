/**
 * Perceptual 64-bit dHash, 32x32 tile diffing (masking the top 28px menu bar / clock),
 * smart post-action settle polling, and floored centisecond timing helpers.
 */

export interface FramePixels {
  width: number;
  height: number;
  /** Tightly packed RGBA bytes (`width * height * 4`). */
  rgba: Uint8Array;
}

export interface ChangedBBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface DeltaMetrics {
  hash: string;
  diffPct: number;
  changedTiles: number;
  totalTiles: number;
  changedBBox: ChangedBBox | null;
}

/**
 * Floor milliseconds to 0.01s resolution (e.g. `999.99 ms -> "0.99"`).
 * Prevents premature rounding up to `"1.00"` when telling models how long has elapsed.
 */
export function floorCentisec(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  return (Math.floor(safe / 10) / 100).toFixed(2);
}

function luma(rgba: Uint8Array, idx: number): number {
  return 0.299 * rgba[idx]! + 0.587 * rgba[idx + 1]! + 0.114 * rgba[idx + 2]!;
}

/**
 * Compute a 64-bit horizontal gradient dHash (16 lowercase hex chars), masking out
 * the top `maskTopPx` menu bar / clock region when the frame is tall enough.
 */
export function computeDHash64(frame: FramePixels, maskTopPx = 28): string {
  const { width, height, rgba } = frame;
  if (width <= 0 || height <= 0 || rgba.byteLength < width * height * 4) return "0000000000000000";
  const top = height > maskTopPx * 3 ? maskTopPx : 0;
  const activeH = Math.max(1, height - top);
  const cols = 9;
  const rows = 8;

  const grid = new Float64Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    const sy = Math.min(height - 1, top + Math.floor(((r + 0.5) / rows) * activeH));
    for (let c = 0; c < cols; c++) {
      const sx = Math.min(width - 1, Math.floor(((c + 0.5) / cols) * width));
      grid[r * cols + c] = luma(rgba, (sy * width + sx) * 4);
    }
  }

  let bits = 0n;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < 8; c++) {
      bits <<= 1n;
      if (grid[r * cols + c]! < grid[r * cols + c + 1]!) bits |= 1n;
    }
  }
  return bits.toString(16).padStart(16, "0");
}

export function hammingDistanceHex64(a: string, b: string): number {
  let x = BigInt(`0x${a || "0"}`) ^ BigInt(`0x${b || "0"}`);
  let dist = 0;
  while (x !== 0n) {
    x &= x - 1n;
    dist++;
  }
  return dist;
}

export interface TileDiffOptions {
  tileSize?: number;
  maskTopPx?: number;
  /** Ignore tiny per-channel compression/subpixel jitter <= threshold. */
  channelThreshold?: number;
}

/**
 * Compare two frames across `tileSize x tileSize` tiles (default 32x32) below `maskTopPx`
 * (default 28 px menu bar/clock mask). Returns exact changed tile share (`diffPct`, 0..100)
 * and bounding box of changed tiles.
 */
export function computeTileDiff(
  prev: FramePixels | undefined,
  next: FramePixels,
  opts?: TileDiffOptions,
): DeltaMetrics {
  const tileSize = Math.max(4, opts?.tileSize ?? 32);
  const maskTopPx = Math.max(0, opts?.maskTopPx ?? 28);
  const channelThreshold = Math.max(0, opts?.channelThreshold ?? 4);
  const hash = computeDHash64(next, maskTopPx);

  if (
    !prev ||
    prev.width !== next.width ||
    prev.height !== next.height ||
    prev.rgba.byteLength < prev.width * prev.height * 4 ||
    next.rgba.byteLength < next.width * next.height * 4
  ) {
    const startY = next.height > maskTopPx * 3 ? maskTopPx : 0;
    const cols = Math.ceil(next.width / tileSize);
    const rows = Math.ceil((next.height - startY) / tileSize);
    const total = Math.max(1, cols * rows);
    return {
      hash,
      diffPct: 100,
      changedTiles: total,
      totalTiles: total,
      changedBBox: { x0: 0, y0: startY, x1: next.width - 1, y1: next.height - 1 },
    };
  }

  const startY = next.height > maskTopPx * 3 ? maskTopPx : 0;
  const cols = Math.ceil(next.width / tileSize);
  const rows = Math.ceil((next.height - startY) / tileSize);
  let changedTiles = 0;
  let minX = next.width;
  let minY = next.height;
  let maxX = -1;
  let maxY = -1;

  for (let tr = 0; tr < rows; tr++) {
    const y0 = startY + tr * tileSize;
    const y1 = Math.min(next.height, y0 + tileSize);
    for (let tc = 0; tc < cols; tc++) {
      const x0 = tc * tileSize;
      const x1 = Math.min(next.width, x0 + tileSize);
      let dirty = false;
      for (let y = y0; y < y1 && !dirty; y++) {
        const rowOff = y * next.width * 4;
        for (let x = x0; x < x1; x++) {
          const p = rowOff + x * 4;
          if (
            Math.abs(prev.rgba[p]! - next.rgba[p]!) > channelThreshold ||
            Math.abs(prev.rgba[p + 1]! - next.rgba[p + 1]!) > channelThreshold ||
            Math.abs(prev.rgba[p + 2]! - next.rgba[p + 2]!) > channelThreshold
          ) {
            dirty = true;
            break;
          }
        }
      }
      if (dirty) {
        changedTiles++;
        if (x0 < minX) minX = x0;
        if (y0 < minY) minY = y0;
        if (x1 - 1 > maxX) maxX = x1 - 1;
        if (y1 - 1 > maxY) maxY = y1 - 1;
      }
    }
  }

  const totalTiles = Math.max(1, cols * rows);
  const diffPct = Number(((changedTiles / totalTiles) * 100).toFixed(2));
  return {
    hash,
    diffPct,
    changedTiles,
    totalTiles,
    changedBBox: maxX >= minX ? { x0: minX, y0: minY, x1: maxX, y1: maxY } : null,
  };
}

export async function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return !signal?.aborted;
  if (signal?.aborted) return false;
  return new Promise<boolean>(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface SmartSettleOptions {
  prevFrame?: FramePixels;
  settleMs?: number;
  maxSettleMs?: number;
  pollIntervalMs?: number;
  changeThresholdPct?: number;
  stableThresholdPct?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
}

export interface SmartSettleResult<T> {
  frame: T;
  diffPct: number;
  hash: string;
  polls: number;
  elapsedMs: number;
  settled: boolean;
}

/**
 * Post-action smart settle poller: waits `settleMs`, captures, and if the screen changed
 * (or is still animating), polls until two consecutive captures agree within `stableThresholdPct`
 * or `maxSettleMs` expires. Respects `AbortSignal`.
 */
export async function smartSettleCapture<T extends { pixels?: FramePixels }>(
  captureFn: () => Promise<T>,
  opts?: SmartSettleOptions,
): Promise<SmartSettleResult<T>> {
  const settleMs = Math.max(0, opts?.settleMs ?? 120);
  const maxSettleMs = Math.max(settleMs, opts?.maxSettleMs ?? 800);
  const pollIntervalMs = Math.max(10, opts?.pollIntervalMs ?? 80);
  const changeThresholdPct = opts?.changeThresholdPct ?? 0.5;
  const stableThresholdPct = opts?.stableThresholdPct ?? 0.5;
  const sleepFn = opts?.sleep ?? abortableSleep;
  const start = Date.now();
  let waitedMs = 0;
  // Cap total wall clock generously so slow Retina captures (~1-1.7s each) can still
  // take >= 2 frames to verify stability without hanging indefinitely.
  const maxWallMs = Math.max(maxSettleMs * 4, 6_000);
  const maxPolls = Math.max(2, Math.ceil(Math.max(0, maxSettleMs - settleMs) / pollIntervalMs) + 1);

  if (settleMs > 0) {
    const ok = await sleepFn(settleMs, opts?.signal);
    if (!ok || opts?.signal?.aborted) {
      return {
        frame: { pixels: opts?.prevFrame } as T,
        diffPct: 0,
        hash: opts?.prevFrame ? computeDHash64(opts.prevFrame) : "",
        polls: 0,
        elapsedMs: Date.now() - start,
        settled: false,
      };
    }
    waitedMs += settleMs;
  }

  let current = await captureFn();
  let polls = 1;
  let delta = current.pixels
    ? computeTileDiff(opts?.prevFrame, current.pixels)
    : { hash: "", diffPct: 100, changedTiles: 0, totalTiles: 1, changedBBox: null };
  if (opts?.signal?.aborted) {
    return {
      frame: current,
      diffPct: delta.diffPct,
      hash: delta.hash,
      polls,
      elapsedMs: Date.now() - start,
      settled: false,
    };
  }
  // A single frame alone (or missing pixel data) cannot confirm stability.
  if (!current.pixels || maxSettleMs === 0) {
    return {
      frame: current,
      diffPct: delta.diffPct,
      hash: delta.hash,
      polls,
      elapsedMs: Date.now() - start,
      settled: false,
    };
  }

  let sawChange = !opts?.prevFrame || delta.diffPct >= changeThresholdPct;

  while ((polls < 2 || waitedMs < maxSettleMs) && polls < maxPolls && Date.now() - start < maxWallMs && !opts?.signal?.aborted) {
    const remainingWait = Math.max(0, maxSettleMs - waitedMs);
    const sleepMs = remainingWait > 0 ? Math.min(pollIntervalMs, remainingWait) : 0;
    if (sleepMs > 0) {
      const ok = await sleepFn(sleepMs, opts?.signal);
      if (!ok || opts?.signal?.aborted) {
        return {
          frame: current,
          diffPct: delta.diffPct,
          hash: delta.hash,
          polls,
          elapsedMs: Date.now() - start,
          settled: false,
        };
      }
      waitedMs += sleepMs;
    }
    const next = await captureFn();
    polls++;
    if (opts?.signal?.aborted) {
      return {
        frame: next,
        diffPct: delta.diffPct,
        hash: delta.hash,
        polls,
        elapsedMs: Date.now() - start,
        settled: false,
      };
    }
    if (!next.pixels) {
      current = next;
      break;
    }
    const stepDelta = computeTileDiff(current.pixels, next.pixels);
    const totalDelta = computeTileDiff(opts?.prevFrame, next.pixels);
    current = next;
    delta = totalDelta;
    if (totalDelta.diffPct >= changeThresholdPct) sawChange = true;
    if (polls >= 2 && sawChange && stepDelta.diffPct <= stableThresholdPct) {
      return {
        frame: current,
        diffPct: delta.diffPct,
        hash: delta.hash,
        polls,
        elapsedMs: Date.now() - start,
        settled: true,
      };
    }
    if (waitedMs >= maxSettleMs && polls >= 2) break;
  }

  return {
    frame: current,
    diffPct: delta.diffPct,
    hash: delta.hash,
    polls,
    elapsedMs: Date.now() - start,
    settled: false,
  };
}

export function formatStaticFrameNote(prevHash: string, diffPct: number, dtMs: number): string {
  return `Screen unchanged (diff=${diffPct.toFixed(2)}%, hash=${prevHash.slice(0, 8)}, dt=${floorCentisec(dtMs)}s).`;
}
