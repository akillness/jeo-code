/**
 * Pure-TS PNG/JPEG header parsers, RGBA decoder, box-averaged downscaler, and RGB PNG encoder
 * used by Computer Use capture and epoch thumbnail compaction with zero native dependencies.
 */
import { deflateSync, inflateSync } from "node:zlib";
import type { FramePixels } from "./delta";

export const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
