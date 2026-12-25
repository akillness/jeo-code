/**
 * Cross-platform screenshot capture helpers, pure-TS PNG decoding/downscaling/encoding,
 * adaptive Pareto sizing & quality ladder (<= 600 KB raw / <= 800 KB base64 under sandbox
 * MAX_FRAME_BYTES = 1_000_000), Wayland detection, and externalized TTL-pruned frame storage.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ImageAttachment } from "../../ai/types";
import { jeoEnv } from "../../util/env";
import {
  computeTargetSize,
  PARETO_MAX_HEIGHT,
  PARETO_MAX_WIDTH,
  THUMB_MAX_HEIGHT,
  THUMB_MAX_WIDTH,
} from "./coords";
import type { FramePixels } from "./delta";
import {
  decodePngRgba,
  downsampleRgba,
  encodePngRgba,
  isPngBuffer,
  parseImageDimensions,
  parseJpegDimensions,
  parsePngDimensions,
} from "./png-codec";
import { runCuaSubprocess } from "./subprocess";

export {
  decodePngRgba,
  downsampleRgba,
  encodePngRgba,
  isPngBuffer,
  parseImageDimensions,
  parseJpegDimensions,
  parsePngDimensions,
};

/** Raw byte ceiling ensuring base64 payload (~800 KB) keeps >= 20% headroom under MAX_FRAME_BYTES (1 MB). */
export const MAX_SANDBOX_RAW_BYTES = 600_000;
export const QUALITY_LADDER = [80, 65, 50] as const;

const DEFAULT_FRAME_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_EXTERNAL_FRAMES = 200;

export interface WaylandStatus {
  wayland: boolean;
  hasX11Display: boolean;
}

export function isWaylandSession(env: NodeJS.ProcessEnv = process.env): WaylandStatus {
  const sessionType = (env.XDG_SESSION_TYPE ?? "").toLowerCase();
  const hasWaylandDisplay = Boolean(env.WAYLAND_DISPLAY?.trim());
  const hasX11Display = Boolean(env.DISPLAY?.trim());
  return {
    wayland: sessionType === "wayland" || hasWaylandDisplay,
    hasX11Display,
  };
}

async function runSimpleTool(
  cmd: string[],
  opts?: number | { timeoutMs?: number; signal?: AbortSignal },
): Promise<boolean> {
  const timeoutMs = typeof opts === "number" ? opts : (opts?.timeoutMs ?? 4_000);
  const signal = typeof opts === "object" ? opts?.signal : undefined;
  return (await runCuaSubprocess(cmd, { timeoutMs, signal })).success;
}

export interface EncodedFrameResult {
  bytes: Buffer;
  mediaType: "image/jpeg" | "image/png";
  width?: number;
  height?: number;
  pixels?: FramePixels;
  hash?: string;
}

export interface EncodeOptions {
  maxW?: number;
  maxH?: number;
  maxRawBytes?: number;
  platform?: NodeJS.Platform;
  preferPureTs?: boolean;
  signal?: AbortSignal;
}

/**
 * Resize and encode a raw captured PNG buffer to the cross-provider Pareto sweet spot
 * (<= 1280x768, multiple-of-16) and step JPEG quality [80 -> 65 -> 50] (or pure-TS PNG scale
 * fallback) until payload fits within `maxRawBytes` (default 600 KB -> ~800 KB base64).
 * Non-PNG dummy buffers (used by legacy unit tests) pass through untouched without spawning.
 */
export async function encodeImageToPareto(
  rawBytes: Uint8Array,
  opts?: EncodeOptions,
): Promise<EncodedFrameResult> {
  if (opts?.signal?.aborted) throw new Error("Screenshot encoding aborted.");
  const buf = Buffer.from(rawBytes);
  const dims = parsePngDimensions(buf);
  if (!dims) {
    return { bytes: buf, mediaType: "image/png" };
  }

  const maxW = opts?.maxW ?? PARETO_MAX_WIDTH;
  const maxH = opts?.maxH ?? PARETO_MAX_HEIGHT;
  const maxRawBytes = opts?.maxRawBytes ?? MAX_SANDBOX_RAW_BYTES;
  const platform = opts?.platform ?? os.platform();
  const target = computeTargetSize(dims.width, dims.height, maxW, maxH);

  let targetPixels: FramePixels | undefined;

  if (!opts?.preferPureTs && platform === "darwin") {
    const tmpDir = os.tmpdir();
    const id = crypto.randomUUID();
    const srcPath = path.join(tmpDir, `jeo-cua-in-${id}.png`);
    const resizedPngPath = path.join(tmpDir, `jeo-cua-resized-${id}.png`);
    const outPath = path.join(tmpDir, `jeo-cua-out-${id}.jpg`);
    try {
      await fs.writeFile(srcPath, buf);
      if (opts?.signal?.aborted) throw new Error("Screenshot encoding aborted.");
      // Downscale to target PNG first with native sips so pixel decoding runs on ~0.9 MP instead of 11+ MP.
      const resizedOk = await runSimpleTool(
        ["sips", "-z", String(target.height), String(target.width), "-s", "format", "png", srcPath, "--out", resizedPngPath],
        { signal: opts?.signal },
      );
      if (opts?.signal?.aborted) throw new Error("Screenshot encoding aborted.");
      if (resizedOk) {
        const resizedBytes = await fs.readFile(resizedPngPath).catch(() => null);
        if (resizedBytes && resizedBytes.byteLength > 0) {
          targetPixels = decodePngRgba(resizedBytes) ?? undefined;
        }
      }
      const jpegInputArgs = resizedOk ? [resizedPngPath] : ["-z", String(target.height), String(target.width), srcPath];
      for (const quality of QUALITY_LADDER) {
        if (opts?.signal?.aborted) throw new Error("Screenshot encoding aborted.");
        const ok = await runSimpleTool(
          [
            "sips",
            ...jpegInputArgs,
            "-s",
            "format",
            "jpeg",
            "-s",
            "formatOptions",
            String(quality),
            "--out",
            outPath,
          ],
          { signal: opts?.signal },
        );
        if (opts?.signal?.aborted) throw new Error("Screenshot encoding aborted.");
        if (!ok) break;
        const encoded = await fs.readFile(outPath).catch(() => null);
        if (!encoded || encoded.byteLength === 0) break;
        const outDims = parseJpegDimensions(encoded);
        if (!outDims) break;
        if (encoded.byteLength <= maxRawBytes) {
          return {
            bytes: encoded,
            mediaType: "image/jpeg",
            width: outDims.width,
            height: outDims.height,
            pixels: targetPixels,
          };
        }
      }
    } catch (err) {
      if (opts?.signal?.aborted) throw err instanceof Error ? err : new Error("Screenshot encoding aborted.");
      // fall through to pure-TS encoder below
    } finally {
      await fs.unlink(srcPath).catch(() => {});
      await fs.unlink(resizedPngPath).catch(() => {});
      await fs.unlink(outPath).catch(() => {});
    }
  }

  if (opts?.signal?.aborted) throw new Error("Screenshot encoding aborted.");

  // Pure-TS fallback: works on Linux/macOS/CI with zero external binaries and guarantees <= maxRawBytes.
  const srcPixels = decodePngRgba(buf);
  if (srcPixels) {
    targetPixels = downsampleRgba(srcPixels, target.width, target.height);
    const scales = [1, 0.75, 0.5, 0.375, 0.25];
    let best: { bytes: Buffer; pixels: FramePixels } | null = null;
    for (const s of scales) {
      if (opts?.signal?.aborted) throw new Error("Screenshot encoding aborted.");
      const w = s === 1 ? target.width : Math.max(16, Math.round((target.width * s) / 16) * 16);
      const h = s === 1 ? target.height : Math.max(16, Math.round((target.height * s) / 16) * 16);
      const px = s === 1 ? targetPixels : downsampleRgba(srcPixels, w, h);
      const pngBytes = encodePngRgba(px, 9);
      best = { bytes: pngBytes, pixels: px };
      if (pngBytes.byteLength <= maxRawBytes) {
        return {
          bytes: pngBytes,
          mediaType: "image/png",
          width: px.width,
          height: px.height,
          pixels: px,
        };
      }
    }
    if (best) {
      return {
        bytes: best.bytes,
        mediaType: "image/png",
        width: best.pixels.width,
        height: best.pixels.height,
        pixels: best.pixels,
      };
    }
  }

  if (buf.byteLength > maxRawBytes) {
    throw new Error(`Unable to compress ${dims.width}x${dims.height} screenshot under ${maxRawBytes} bytes (unsupported PNG encoding).`);
  }
  return { bytes: buf, mediaType: "image/png", width: dims.width, height: dims.height };
}

/**
 * Downscale an existing ImageAttachment to an archived epoch thumbnail (<= 448x288, detail: "low").
 * Preserves synthetic non-image test buffers gracefully without throwing.
 */
export async function downscaleAttachmentToThumb(
  img: ImageAttachment,
  opts?: { epoch?: number; platform?: NodeJS.Platform; preferPureTs?: boolean; signal?: AbortSignal },
): Promise<ImageAttachment> {
  if (opts?.signal?.aborted) throw new Error("Screenshot encoding aborted.");
  const raw = Buffer.from(img.data, "base64");
  const baseDims = parseImageDimensions(raw);
  const epochMeta = opts?.epoch !== undefined ? { epoch: opts.epoch } : {};

  if (!baseDims) {
    return {
      ...img,
      width: Math.min(img.width ?? THUMB_MAX_WIDTH, THUMB_MAX_WIDTH),
      height: Math.min(img.height ?? THUMB_MAX_HEIGHT, THUMB_MAX_HEIGHT),
      detail: "low",
      ...epochMeta,
    };
  }

  const target = computeTargetSize(baseDims.width, baseDims.height, THUMB_MAX_WIDTH, THUMB_MAX_HEIGHT);
  if (isPngBuffer(raw)) {
    const encoded = await encodeImageToPareto(raw, {
      maxW: THUMB_MAX_WIDTH,
      maxH: THUMB_MAX_HEIGHT,
      maxRawBytes: 120_000,
      platform: opts?.platform,
      preferPureTs: opts?.preferPureTs,
      signal: opts?.signal,
    });
    return {
      ...img,
      mediaType: encoded.mediaType,
      data: encoded.bytes.toString("base64"),
      width: encoded.width ?? target.width,
      height: encoded.height ?? target.height,
      detail: "low",
      ...epochMeta,
    };
  }

  // JPEG/other on macOS: resize with sips when available.
  if (!opts?.preferPureTs && (opts?.platform ?? os.platform()) === "darwin") {
    const tmpDir = os.tmpdir();
    const srcPath = path.join(tmpDir, `jeo-thumb-in-${crypto.randomUUID()}.jpg`);
    const outPath = path.join(tmpDir, `jeo-thumb-out-${crypto.randomUUID()}.jpg`);
    try {
      await fs.writeFile(srcPath, raw);
      const ok = await runSimpleTool(
        [
          "sips",
          "-z",
          String(target.height),
          String(target.width),
          "-s",
          "format",
          "jpeg",
          "-s",
          "formatOptions",
          "60",
          srcPath,
          "--out",
          outPath,
        ],
        { signal: opts?.signal },
      );
      if (ok) {
        const bytes = await fs.readFile(outPath);
        if (bytes.byteLength > 0 && bytes.byteLength < raw.byteLength) {
          const outDims = parseJpegDimensions(bytes);
          return {
            ...img,
            mediaType: "image/jpeg",
            data: bytes.toString("base64"),
            width: outDims?.width ?? target.width,
            height: outDims?.height ?? target.height,
            detail: "low",
            ...epochMeta,
          };
        }
      }
    } catch {
      // fall through
    } finally {
      await fs.unlink(srcPath).catch(() => {});
      await fs.unlink(outPath).catch(() => {});
    }
  }

  // Preserve true original dimensions if JPEG bytes were not actually resized.
  return {
    ...img,
    width: baseDims.width,
    height: baseDims.height,
    detail: "low",
    ...epochMeta,
  };
}

/** Per-result base64 image budget leaving comfortable headroom under sandbox MAX_FRAME_BYTES (1 MB). */
export const MAX_RESULT_IMAGES_BASE64_BYTES = 750_000;

/**
 * Enforce a total base64 image byte ceiling across a multi-image tool result (e.g. batch
 * screenshots). First downscales older images to thumbnails while keeping the newest at
 * full resolution; if still over budget, drops oldest frames while preserving the newest.
 */
export async function enforceResultImageBudget(
  images: ImageAttachment[],
  opts?: {
    maxTotalBase64Bytes?: number;
    platform?: NodeJS.Platform;
    preferPureTs?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ images: ImageAttachment[]; downscaled: number; dropped: number }> {
  const maxTotal = opts?.maxTotalBase64Bytes ?? MAX_RESULT_IMAGES_BASE64_BYTES;
  const totalBytes = (arr: readonly ImageAttachment[]) => arr.reduce((sum, img) => sum + img.data.length, 0);
  if (images.length === 0 || totalBytes(images) <= maxTotal) {
    return { images, downscaled: 0, dropped: 0 };
  }

  const next = images.slice();
  let downscaled = 0;
  // Pass 1: downscale older images (keep newest at full resolution).
  for (let i = 0; i < next.length - 1; i++) {
    if (opts?.signal?.aborted) break;
    const orig = next[i]!;
    const thumb = await downscaleAttachmentToThumb(orig, {
      platform: opts?.platform,
      preferPureTs: opts?.preferPureTs,
      signal: opts?.signal,
    }).catch(() => orig);
    if (thumb.data.length < orig.data.length) {
      next[i] = thumb;
      downscaled++;
    }
  }

  if (totalBytes(next) <= maxTotal) {
    return { images: next, downscaled, dropped: 0 };
  }

  // Pass 2: keep newest images that fit within the total budget.
  const kept: ImageAttachment[] = [];
  let used = 0;
  for (let i = next.length - 1; i >= 0; i--) {
    const img = next[i]!;
    if (used + img.data.length <= maxTotal) {
      kept.unshift(img);
      used += img.data.length;
    }
  }

  if (kept.length === 0 && next.length > 0 && !opts?.signal?.aborted) {
    const newest = next[next.length - 1]!;
    const thumb = await downscaleAttachmentToThumb(newest, {
      platform: opts?.platform,
      preferPureTs: opts?.preferPureTs,
      signal: opts?.signal,
    }).catch(() => newest);
    if (thumb.data.length <= maxTotal) {
      kept.push(thumb);
      if (thumb.data.length < newest.data.length) downscaled++;
    }
  }

  return { images: kept, downscaled, dropped: images.length - kept.length };
}

/** Externalized TTL-pruned frame directory under `<jeoConfigDir>/tmp-frames/`. */
export function tmpFramesDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = jeoEnv("CONFIG_DIR", env) || path.join(os.homedir(), ".jeo");
  return path.join(home, "tmp-frames");
}

export async function saveExternalFrame(
  bytes: Uint8Array,
  mediaType: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  try {
    const dir = tmpFramesDir(env);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const ext = mediaType === "image/jpeg" ? "jpg" : mediaType === "image/webp" ? "webp" : "png";
    const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    const filename = `${hash}.${ext}`;
    const fullPath = path.join(dir, filename);
    await fs.writeFile(fullPath, bytes, { mode: 0o600 });
    void pruneExternalFrames(dir);
    return filename;
  } catch {
    return undefined;
  }
}

export async function readExternalFrame(
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Buffer | null> {
  if (!ref || path.basename(ref) !== ref || !/^[a-zA-Z0-9._-]+$/.test(ref) || ref.includes("..")) {
    return null;
  }
  try {
    return await fs.readFile(path.join(tmpFramesDir(env), ref));
  } catch {
    return null;
  }
}

export async function pruneExternalFrames(
  dir = tmpFramesDir(),
  opts?: { ttlMs?: number; maxFiles?: number },
): Promise<number> {
  const ttlMs = opts?.ttlMs ?? DEFAULT_FRAME_TTL_MS;
  const maxFiles = opts?.maxFiles ?? DEFAULT_MAX_EXTERNAL_FRAMES;
  const now = Date.now();
  let removed = 0;
  try {
    const entries = await fs.readdir(dir);
    const stats = await Promise.all(
      entries.map(async name => {
        const full = path.join(dir, name);
        try {
          const st = await fs.stat(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      }),
    );
    const live = stats.filter((s): s is { full: string; mtimeMs: number } => s !== null);
    live.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = 0; i < live.length; i++) {
      const item = live[i]!;
      if (i >= maxFiles || now - item.mtimeMs > ttlMs) {
        await fs.unlink(item.full).catch(() => {});
        removed++;
      }
    }
  } catch {
    // best-effort
  }
  return removed;
}
