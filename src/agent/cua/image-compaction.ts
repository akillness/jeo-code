/**
 * Watermarked Epoch Screenshot Compactor.
 *
 * Keeps the active epoch append-only (preserving provider prompt-cache hits across steps
 * inside an epoch of E = 8..12 turns), then batch-downscales older screenshots into low-detail
 * thumbnails (<= 448x288, detail: "low") in one watermarked transition and collapses the oldest
 * archived frames when exceeding thumbnail or byte caps.
 *
 * STRICT IMMUTABILITY CONTRACT: Never mutates Message objects or their `images` arrays in place,
 * keeping `compaction.ts`'s WeakMap token caches truthful.
 */
import type { ImageAttachment, Message } from "../../ai/types";
import { downscaleAttachmentToThumb } from "./capture";

export const DEFAULT_IMAGE_EPOCH_SIZE = 8;
export const DEFAULT_KEEP_FULL_IMAGES = 2;
export const DEFAULT_KEEP_THUMB_IMAGES = 16;
export const DEFAULT_MAX_HISTORY_IMAGE_BYTES = 12 * 1024 * 1024;

export interface ImageCompactionOptions {
  /** Number of active (full-res) screenshots permitted before triggering an epoch transition. */
  epochSize?: number;
  /** Number of newest screenshots kept at full resolution after an epoch transition. */
  keepFull?: number;
  /** Maximum archived thumbnail screenshots kept before collapsing oldest to text stubs. */
  keepThumb?: number;
  /** Hard byte ceiling on base64 image data across history (also triggers compaction early). */
  maxHistoryImageBytes?: number;
  /** Custom downscaler hook (for deterministic offline unit tests). */
  downscaleImage?: (img: ImageAttachment, epoch: number) => Promise<ImageAttachment> | ImageAttachment;
}

export interface ImageCompactionResult {
  compacted: boolean;
  downscaled: number;
  collapsed: number;
  epoch: number;
  bytesBefore: number;
  bytesAfter: number;
}

export function isScreenshotImage(img: ImageAttachment): boolean {
  return img.source === "screenshot";
}

export function historyImageBytes(history: readonly Message[]): number {
  let bytes = 0;
  for (const msg of history) {
    if (!msg.images?.length) continue;
    for (const img of msg.images) bytes += img.data.length;
  }
  return bytes;
}

export function historyScreenshotBytes(history: readonly Message[]): number {
  let bytes = 0;
  for (const msg of history) {
    if (!msg.images?.length) continue;
    for (const img of msg.images) {
      if (isScreenshotImage(img)) bytes += img.data.length;
    }
  }
  return bytes;
}

function isArchived(img: ImageAttachment): boolean {
  return img.detail === "low" || img.epoch !== undefined;
}

/**
 * Compact screenshot history in watermarked epochs.
 * Only images explicitly marked `source: "screenshot"` are eligible; user-pasted images are never downscaled or removed.
 * Returns `{ compacted: false }` without touching `history` when inside the hysteresis window.
 */
export async function compactScreenshotHistory(
  history: Message[],
  opts?: ImageCompactionOptions,
): Promise<ImageCompactionResult> {
  const epochSize = Math.max(2, opts?.epochSize ?? DEFAULT_IMAGE_EPOCH_SIZE);
  const keepFull = Math.max(1, Math.min(opts?.keepFull ?? DEFAULT_KEEP_FULL_IMAGES, epochSize));
  const keepThumb = Math.max(0, opts?.keepThumb ?? DEFAULT_KEEP_THUMB_IMAGES);
  const maxBytes = Math.max(1, opts?.maxHistoryImageBytes ?? DEFAULT_MAX_HISTORY_IMAGE_BYTES);
  const downscale = opts?.downscaleImage ?? ((img: ImageAttachment, epoch: number) => downscaleAttachmentToThumb(img, { epoch }));

  const bytesBefore = historyScreenshotBytes(history);
  let activeCount = 0;
  let archivedCount = 0;
  let maxEpoch = 0;

  interface Slot { msgIdx: number; imgIdx: number; archived: boolean }
  const slots: Slot[] = [];
  for (let i = 0; i < history.length; i++) {
    const imgs = history[i]!.images;
    if (!imgs?.length) continue;
    for (let j = 0; j < imgs.length; j++) {
      const img = imgs[j]!;
      if (!isScreenshotImage(img)) continue;
      const arch = isArchived(img);
      if (arch) {
        archivedCount++;
        if (img.epoch !== undefined && img.epoch > maxEpoch) maxEpoch = img.epoch;
      } else {
        activeCount++;
      }
      slots.push({ msgIdx: i, imgIdx: j, archived: arch });
    }
  }

  // Hysteresis: leave history untouched (100% prefix cache hit) until epoch or byte watermark trips.
  if (activeCount <= epochSize && bytesBefore <= maxBytes && archivedCount <= keepThumb) {
    return {
      compacted: false,
      downscaled: 0,
      collapsed: 0,
      epoch: maxEpoch,
      bytesBefore,
      bytesAfter: bytesBefore,
    };
  }

  const nextEpoch = maxEpoch + 1;
  const toDownscale = new Set<string>();
  const toCollapse = new Set<string>();

  // Step 1: downscale all active screenshots older than newest `keepFull`.
  if (activeCount > epochSize || bytesBefore > maxBytes) {
    const activeSlots = slots.filter(s => !s.archived);
    const cutoff = Math.max(0, activeSlots.length - keepFull);
    for (let k = 0; k < cutoff; k++) {
      const s = activeSlots[k]!;
      toDownscale.add(`${s.msgIdx}:${s.imgIdx}`);
    }
  }

  // Step 2: if total archived (existing + newly archived) exceeds `keepThumb`, collapse oldest.
  const allToArchive = slots.filter(s => s.archived || toDownscale.has(`${s.msgIdx}:${s.imgIdx}`));
  if (allToArchive.length > keepThumb) {
    const dropCount = allToArchive.length - keepThumb;
    for (let k = 0; k < dropCount; k++) {
      const s = allToArchive[k]!;
      const key = `${s.msgIdx}:${s.imgIdx}`;
      toDownscale.delete(key);
      toCollapse.add(key);
    }
  }

  let downscaled = 0;
  let collapsed = 0;

  // Apply replacements strictly via shallow cloning (WeakMap identity contract).
  const applyEdits = async (): Promise<void> => {
    const touchedMsgIndices = new Set<number>();
    for (const k of toDownscale) touchedMsgIndices.add(Number(k.split(":")[0]));
    for (const k of toCollapse) touchedMsgIndices.add(Number(k.split(":")[0]));

    for (const msgIdx of touchedMsgIndices) {
      const msg = history[msgIdx]!;
      const origImgs = msg.images ?? [];
      const nextImgs: ImageAttachment[] = [];
      let collapsedHere = 0;

      for (let imgIdx = 0; imgIdx < origImgs.length; imgIdx++) {
        const key = `${msgIdx}:${imgIdx}`;
        const orig = origImgs[imgIdx]!;
        if (toCollapse.has(key)) {
          collapsedHere++;
          collapsed++;
          continue;
        }
        if (toDownscale.has(key)) {
          const thumb = await downscale(orig, nextEpoch);
          nextImgs.push({ ...thumb, source: "screenshot", detail: "low", epoch: thumb.epoch ?? nextEpoch });
          downscaled++;
        } else {
          nextImgs.push(orig);
        }
      }

      const { images: _oldImages, ...rest } = msg;
      const note = collapsedHere > 0
        ? `\n[earlier screenshot${collapsedHere > 1 ? `s (${collapsedHere})` : ""} collapsed to free context]`
        : "";
      history[msgIdx] = {
        ...rest,
        content: note ? `${msg.content}${note}` : msg.content,
        ...(nextImgs.length > 0 ? { images: nextImgs } : {}),
      };
    }
  };

  await applyEdits();

  // Step 3: emergency byte-cap enforcement — collapse oldest remaining screenshots until <= maxBytes.
  let bytesAfter = historyScreenshotBytes(history);
  if (bytesAfter > maxBytes) {
    for (let i = 0; i < history.length && bytesAfter > maxBytes; i++) {
      const msg = history[i]!;
      if (!msg.images?.some(isScreenshotImage)) continue;
      let remainingWithScreenshots = 0;
      for (let k = i + 1; k < history.length; k++) {
        if (history[k]!.images?.some(isScreenshotImage)) remainingWithScreenshots++;
      }
      const origImgs = msg.images;
      const shotIndices = origImgs.flatMap((img, idx) => (isScreenshotImage(img) ? [idx] : []));
      if (remainingWithScreenshots === 0 && shotIndices.length <= 1) break;
      const lastShotIdx = shotIndices[shotIndices.length - 1]!;

      const dropped: ImageAttachment[] = [];
      const kept: ImageAttachment[] = [];
      for (let j = 0; j < origImgs.length; j++) {
        const img = origImgs[j]!;
        if (!isScreenshotImage(img)) {
          kept.push(img);
          continue;
        }
        const isVeryLast = remainingWithScreenshots === 0 && j === lastShotIdx;
        if (!isVeryLast && bytesAfter > maxBytes) {
          dropped.push(img);
          bytesAfter -= img.data.length;
          collapsed++;
        } else {
          kept.push(img);
        }
      }
      if (dropped.length > 0) {
        const { images: _old, ...rest } = msg;
        const note = `\n[earlier screenshot${dropped.length > 1 ? `s (${dropped.length})` : ""} collapsed to stay under image byte cap]`;
        history[i] = {
          ...rest,
          content: `${msg.content}${note}`,
          ...(kept.length > 0 ? { images: kept } : {}),
        };
      }
    }
  }

  return {
    compacted: downscaled > 0 || collapsed > 0,
    downscaled,
    collapsed,
    epoch: nextEpoch,
    bytesBefore,
    bytesAfter: historyScreenshotBytes(history),
  };
}
