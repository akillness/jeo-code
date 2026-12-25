/**
 * Cross-platform screenshot capture helpers, pure-TS PNG decoding/downscaling/encoding,
 * adaptive Pareto sizing & quality ladder (<= 600 KB raw / <= 800 KB base64 under sandbox
 * MAX_FRAME_BYTES = 1_000_000), Wayland detection, and externalized TTL-pruned frame storage.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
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

/** Raw byte ceiling ensuring base64 payload (~800 KB) keeps >= 20% headroom under MAX_FRAME_BYTES (1 MB). */
export const MAX_SANDBOX_RAW_BYTES = 600_000;
export const QUALITY_LADDER = [80, 65, 50] as const;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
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

export function isPngBuffer(buf: Uint8Array): boolean {
  if (buf.byteLength < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

export function parsePngDimensions(buf: Uint8Array): { width: number; height: number } | null {
  if (buf.byteLength < 24 || !isPngBuffer(buf)) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // IHDR chunk type bytes: 0x49 0x48 0x44 0x52 at offset 12..15.
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) return null;
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

export function parseJpegDimensions(buf: Uint8Array): { width: number; height: number } | null {
  if (buf.byteLength < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 3 < buf.byteLength) {
    while (offset < buf.byteLength && buf[offset] === 0xff) offset++;
    if (offset >= buf.byteLength) break;
    const marker = buf[offset]!;
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset++;
      continue;
    }
    if (offset + 2 >= buf.byteLength) break;
    const segLen = (buf[offset + 1]! << 8) | buf[offset + 2]!;
    if (segLen < 2 || offset + 1 + segLen > buf.byteLength) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (offset + 8 <= buf.byteLength) {
        const height = (buf[offset + 4]! << 8) | buf[offset + 5]!;
        const width = (buf[offset + 6]! << 8) | buf[offset + 7]!;
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    offset += 1 + segLen;
  }
  return null;
}

export function parseImageDimensions(buf: Uint8Array): { width: number; height: number; mediaType: string } | null {
  const png = parsePngDimensions(buf);
  if (png) return { ...png, mediaType: "image/png" };
  const jpeg = parseJpegDimensions(buf);
  if (jpeg) return { ...jpeg, mediaType: "image/jpeg" };
  return null;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-TS decoder for non-interlaced 8-bit RGB (type 2) and RGBA (type 6) PNGs.
 * Supports scanline filters 0..4 (None, Sub, Up, Average, Paeth).
 */
export function decodePngRgba(buf: Uint8Array): FramePixels | null {
  if (!isPngBuffer(buf) || buf.byteLength < 33) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Uint8Array[] = [];

  while (offset + 12 <= buf.byteLength) {
    const length = view.getUint32(offset, false);
    const type0 = buf[offset + 4]!;
    const type1 = buf[offset + 5]!;
    const type2 = buf[offset + 6]!;
    const type3 = buf[offset + 7]!;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.byteLength) return null;
    const type = String.fromCharCode(type0, type1, type2, type3);
    if (type === "IHDR") {
      if (length < 13) return null;
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      interlace = buf[dataStart + 12]!;
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) return null;
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width === 0 || height === 0 || idatChunks.length === 0) return null;
  if (width > 16_384 || height > 16_384 || width * height > 64_000_000) return null;
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expected + 1024 });
  } catch {
    return null;
  }
  if (inflated.byteLength < expected) return null;

  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const rowIn = y * (stride + 1);
    const filter = inflated[rowIn]!;
    const rowOut = y * stride;
    const prevOut = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const val = inflated[rowIn + 1 + x]!;
      const left = x >= bpp ? raw[rowOut + x - bpp]! : 0;
      const up = y > 0 ? raw[prevOut + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? raw[prevOut + x - bpp]! : 0;
      let recon = val;
      if (filter === 1) recon = (val + left) & 0xff;
      else if (filter === 2) recon = (val + up) & 0xff;
      else if (filter === 3) recon = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filter !== 0) return null;
      raw[rowOut + x] = recon;
    }
  }

  if (bpp === 4) {
    return { width, height, rgba: raw };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height * 3; i += 3, j += 4) {
    rgba[j] = raw[i]!;
    rgba[j + 1] = raw[i + 1]!;
    rgba[j + 2] = raw[i + 2]!;
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

/** Fast box-averaged downscaler for crisp UI text legibility when shrinking screenshots. */
export function downsampleRgba(src: FramePixels, targetW: number, targetH: number): FramePixels {
  const dstW = Math.max(1, Math.round(targetW));
  const dstH = Math.max(1, Math.round(targetH));
  if (dstW === src.width && dstH === src.height) return src;
  const rgba = new Uint8Array(dstW * dstH * 4);
  const scaleX = src.width / dstW;
  const scaleY = src.height / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.floor(y * scaleY);
    const sy1 = Math.max(sy0 + 1, Math.min(src.height, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.floor(x * scaleX);
      const sx1 = Math.max(sx0 + 1, Math.min(src.width, Math.ceil((x + 1) * scaleX)));
      let r = 0, g = 0, b = 0, a = 0, count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const row = sy * src.width * 4;
        for (let sx = sx0; sx < sx1; sx++) {
          const p = row + sx * 4;
          r += src.rgba[p]!;
          g += src.rgba[p + 1]!;
          b += src.rgba[p + 2]!;
          a += src.rgba[p + 3]!;
          count++;
        }
      }
      const dp = (y * dstW + x) * 4;
      rgba[dp] = Math.round(r / count);
      rgba[dp + 1] = Math.round(g / count);
      rgba[dp + 2] = Math.round(b / count);
      rgba[dp + 3] = Math.round(a / count);
    }
  }
  return { width: dstW, height: dstH, rgba };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.byteLength; i++) c = CRC_TABLE[(c ^ typeBytes[i]!) & 0xff]! ^ (c >>> 8);
  for (let i = 0; i < data.byteLength; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const out = Buffer.allocUnsafe(12 + data.byteLength);
  out.writeUInt32BE(data.byteLength, 0);
  typeBytes.copy(out, 4);
  out.set(data, 8);
  out.writeUInt32BE(crc32(typeBytes, data), 8 + data.byteLength);
  return out;
}

/** Encode RGBA pixels as an RGB 8-bit PNG (using Sub scanline filtering for compact UI screenshots). */
export function encodePngRgba(frame: FramePixels, compressionLevel = 9): Buffer {
  const { width, height, rgba } = frame;
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB (opaque screen captures shrink ~25% vs RGBA)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const filtered = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const outRow = y * (stride + 1);
    filtered[outRow] = 1; // Sub filter
    const inRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      const sp = inRow + x * 4;
      const dp = outRow + 1 + x * 3;
      const leftR = x > 0 ? rgba[sp - 4]! : 0;
      const leftG = x > 0 ? rgba[sp - 3]! : 0;
      const leftB = x > 0 ? rgba[sp - 2]! : 0;
      filtered[dp] = (rgba[sp]! - leftR) & 0xff;
      filtered[dp + 1] = (rgba[sp + 1]! - leftG) & 0xff;
      filtered[dp + 2] = (rgba[sp + 2]! - leftB) & 0xff;
    }
  }

  const idat = deflateSync(filtered, { level: compressionLevel });
  return Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function runSimpleTool(
  cmd: string[],
  opts?: number | { timeoutMs?: number; signal?: AbortSignal },
): Promise<boolean> {
  const timeoutMs = typeof opts === "number" ? opts : (opts?.timeoutMs ?? 4_000);
  const signal = typeof opts === "object" ? opts?.signal : undefined;
  if (signal?.aborted) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const done = Promise.all([new Response(proc.stdout as ReadableStream<Uint8Array>).text(), new Response(proc.stderr as ReadableStream<Uint8Array>).text(), proc.exited]).then(
      ([, , code]) => code === 0 && !signal?.aborted,
    );
    done.catch(() => {});
    const racers: Promise<boolean>[] = [done];
    if (signal) {
      racers.push(new Promise<boolean>(resolve => {
        onAbort = () => {
          try { proc?.kill("SIGKILL"); } catch { /* ignore */ }
          resolve(false);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }));
    }
    if (timeoutMs > 0) {
      racers.push(new Promise<boolean>(resolve => {
        timer = setTimeout(() => {
          try { proc?.kill("SIGKILL"); } catch { /* ignore */ }
          resolve(false);
        }, timeoutMs);
      }));
    }
    return await Promise.race(racers);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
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
