import { expect, test } from "bun:test";
import { encodeImageToPareto, encodePngRgba, MAX_SANDBOX_RAW_BYTES } from "../../src/agent/cua/capture";
import { encodeHandsFrame, MAX_FRAME_BYTES } from "../../src/agent/sandbox/rpc";

/**
 * Generate a realistic high-entropy 3024x1964 (14" MBP Retina) PNG whose raw encoding
 * blows well past sandbox MAX_FRAME_BYTES (1 MB) unless Pareto-resized and bounded.
 */
function buildSyntheticRetinaPng(width = 3024, height = 1964): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      // Mix textured desktop bands with pseudo-random fine detail (harder to compress than solid fill).
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = (seed >>> 24) & 0x3f;
      rgba[p] = ((x >> 3) + (y >> 4) + noise) & 0xff;
      rgba[p + 1] = ((x >> 2) ^ (y >> 3)) + (noise >> 1);
      rgba[p + 2] = (y * 255 / height + noise) & 0xff;
      rgba[p + 3] = 255;
    }
  }
  return encodePngRgba({ width, height, rgba }, 1);
}

test("synthetic 3024x1964 Retina PNG exceeds 1 MB raw but encodes strictly under sandbox MAX_FRAME_BYTES with >= 20% headroom", async () => {
  const rawRetina = buildSyntheticRetinaPng(3024, 1964);
  expect(rawRetina.byteLength).toBeGreaterThan(MAX_FRAME_BYTES);

  const encoded = await encodeImageToPareto(rawRetina, {
    maxRawBytes: MAX_SANDBOX_RAW_BYTES,
  });
  expect(encoded.bytes.byteLength).toBeLessThanOrEqual(MAX_SANDBOX_RAW_BYTES);
  expect(encoded.width).toBeLessThanOrEqual(1280);
  expect(encoded.height).toBeLessThanOrEqual(768);

  const frame = encodeHandsFrame({
    id: "shot-1",
    type: "result",
    result: {
      success: true,
      output: "Screenshot captured.",
      images: [
        {
          mediaType: encoded.mediaType,
          data: encoded.bytes.toString("base64"),
          width: encoded.width,
          height: encoded.height,
        },
      ],
    },
  });
  const frameBytes = Buffer.byteLength(frame, "utf8");
  expect(frameBytes).toBeLessThan(MAX_FRAME_BYTES);
  // Require >= 20% headroom (< 800,000 bytes) under MAX_FRAME_BYTES (1,000,000 bytes).
  expect(frameBytes).toBeLessThanOrEqual(Math.floor(MAX_FRAME_BYTES * 0.8));
}, 30_000);
