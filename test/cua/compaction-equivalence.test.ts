import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  compactScreenshotHistory,
  DEFAULT_MAX_HISTORY_IMAGE_BYTES,
  historyImageBytes,
} from "../../src/agent/cua/image-compaction";
import {
  clampRecentMessagesByTokens,
  estimateImageTokens,
  estimateMessageTokens,
  historyTokens,
} from "../../src/agent/compaction";
import { appendMessages, createSession, loadSession } from "../../src/agent/session";
import type { ImageAttachment, Message } from "../../src/ai/types";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const d of tempDirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

function makeShot(id: number, sizeBytes = 120_000): ImageAttachment {
  return {
    mediaType: "image/jpeg",
    data: String.fromCharCode(65 + (id % 26)).repeat(sizeBytes),
    source: "screenshot",
    width: 1184,
    height: 768,
    detail: "high",
    hash: id.toString(16).padStart(16, "0"),
    ref: `frame-${id}.jpg`,
  };
}

describe("Watermarked Epoch Screenshot Compaction & Session Media Hygiene", () => {
  test("120-turn simulation: stays append-only within each epoch, never mutates messages in place, keeps WeakMap accurate", async () => {
    const history: Message[] = [{ role: "system", content: "sys" }];
    const origRefs: { idx: number; ref: Message; origDataLen: number }[] = [];
    let epochTransitions = 0;

    for (let turn = 1; turn <= 120; turn++) {
      const msg: Message = {
        role: "user",
        content: `Tool [computer] result (ok): step ${turn}`,
        images: [makeShot(turn, 40_000)],
      };
      // Prime WeakMap token cache before compaction ever runs.
      estimateMessageTokens(msg);
      history.push(msg);
      origRefs.push({ idx: history.length - 1, ref: msg, origDataLen: msg.images![0]!.data.length });

      const res = await compactScreenshotHistory(history, {
        epochSize: 8,
        keepFull: 2,
        keepThumb: 16,
        maxHistoryImageBytes: DEFAULT_MAX_HISTORY_IMAGE_BYTES,
        downscaleImage: (img, epoch) => ({
          ...img,
          data: img.data.slice(0, 4_000),
          width: 448,
          height: 288,
          detail: "low",
          epoch,
        }),
      });
      if (res.compacted) epochTransitions++;

      // Byte ceiling strictly enforced across every turn.
      expect(historyImageBytes(history)).toBeLessThanOrEqual(DEFAULT_MAX_HISTORY_IMAGE_BYTES);
    }

    // Hysteresis: 120 turns with epochSize=8, keepFull=2 -> ~19 transitions (NOT 112 per-turn churns!).
    expect(epochTransitions).toBeGreaterThanOrEqual(15);
    expect(epochTransitions).toBeLessThanOrEqual(25);

    // Every replaced original Message object remained strictly unmutated (WeakMap contract).
    for (const { idx, ref, origDataLen } of origRefs) {
      expect(ref.images![0]!.data.length).toBe(origDataLen);
      expect(ref.images![0]!.detail).toBe("high");
      if (history[idx] !== ref) {
        // Replaced message must have recalculated smaller token count.
        expect(estimateMessageTokens(history[idx]!)).toBeLessThan(estimateMessageTokens(ref));
      }
    }

    // No dangling `images: undefined` keys on collapsed messages.
    for (const m of history) {
      if (m.images === undefined) expect("images" in m).toBe(false);
    }

    // Total historyTokens equals sum of fresh estimates (no WeakMap drift).
    const manualSum = history.reduce((s, m) => s + estimateMessageTokens(m), 0);
    expect(historyTokens(history)).toBe(manualSum);
  });

  test("240-turn simulation keeps archived thumb count bounded and obeys byte ceiling", async () => {
    const history: Message[] = [{ role: "system", content: "sys" }];
    for (let turn = 1; turn <= 240; turn++) {
      history.push({
        role: "user",
        content: `Tool [computer] result (ok): step ${turn}`,
        images: [makeShot(turn, 60_000)],
      });
      await compactScreenshotHistory(history, {
        epochSize: 8,
        keepFull: 2,
        keepThumb: 16,
        maxHistoryImageBytes: 2_000_000,
        downscaleImage: (img, epoch) => ({
          ...img,
          data: "T".repeat(6_000),
          width: 448,
          height: 288,
          detail: "low",
          epoch,
        }),
      });
    }
    const remainingImgs = history.flatMap(m => m.images ?? []);
    expect(remainingImgs.length).toBeLessThanOrEqual(24);
    expect(historyImageBytes(history)).toBeLessThanOrEqual(2_000_000);
  });

  test("estimateImageTokens is dimension/detail-aware and preserves 1100 legacy fallback", () => {
    expect(estimateImageTokens({ mediaType: "image/png", data: "x" })).toBe(1100);
    expect(estimateImageTokens({ mediaType: "image/jpeg", data: "x", detail: "low" })).toBe(85);
    expect(estimateImageTokens({ mediaType: "image/jpeg", data: "x", width: 448, height: 288, detail: "low" })).toBe(173);
    expect(estimateImageTokens({ mediaType: "image/jpeg", data: "x", width: 1184, height: 768, detail: "high" })).toBe(1213);
  });

  test("clampRecentMessagesByTokens retains newest images instead of oldest", () => {
    const msgs: Message[] = [{
      role: "user",
      content: "batch",
      images: [
        { mediaType: "image/png", data: "OLD" },
        { mediaType: "image/png", data: "MID" },
        { mediaType: "image/png", data: "NEW" },
      ],
    }];
    const clamped = clampRecentMessagesByTokens(msgs, 2300);
    expect(clamped[0]!.images?.map(i => i.data)).toEqual(["MID", "NEW"]);
  });

  test("session appendMessages strips raw screenshot base64 into imageRefs by default", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jeo-session-img-"));
    tempDirs.push(dir);
    const prevEnv = process.env.JEO_SESSION_DIR;
    const prevPersist = process.env.JEO_PERSIST_SCREENSHOTS;
    process.env.JEO_SESSION_DIR = dir;
    delete process.env.JEO_PERSIST_SCREENSHOTS;
    try {
      const { id, path: file } = await createSession(dir, "sess-cua", "test-model", dir);
      const rawData = "SECRET_SCREENSHOT_BASE64_".repeat(100);
      const msg: Message = {
        role: "user",
        content: "Tool [computer] result (ok): shot",
        images: [{ mediaType: "image/jpeg", data: rawData, source: "screenshot", width: 1184, height: 768, hash: "abcd1234", ref: "abcd1234.jpg" }],
      };
      await appendMessages(id, [msg], dir);
      // In-memory message stays untouched.
      expect(msg.images![0]!.data).toBe(rawData);

      const diskText = await fs.readFile(file, "utf8");
      expect(diskText).not.toContain(rawData);
      expect(diskText).toContain('"imageRefs"');
      expect(diskText).toContain('"ref":"abcd1234.jpg"');

      const loaded = await loadSession(id, dir);
      expect(loaded.messages).toHaveLength(1);

      // Explicit opt-in preserves raw images.
      await appendMessages(id, [msg], dir, undefined, { persistScreenshots: true });
      const withRaw = await fs.readFile(file, "utf8");
      expect(withRaw).toContain(rawData);
    } finally {
      if (prevEnv === undefined) delete process.env.JEO_SESSION_DIR;
      else process.env.JEO_SESSION_DIR = prevEnv;
      if (prevPersist === undefined) delete process.env.JEO_PERSIST_SCREENSHOTS;
      else process.env.JEO_PERSIST_SCREENSHOTS = prevPersist;
    }
  });
});
