import { describe, expect, test } from "bun:test";
import {
  computeTargetSize,
  displayToImagePoint,
  formatCliclickCoord,
  formatCliclickPoint,
  imageToDisplayPoint,
  parseMacScreensJson,
  parseXrandrOutput,
  type DisplayBounds,
} from "../../src/agent/cua/coords";
import {
  computeDHash64,
  computeTileDiff,
  floorCentisec,
  smartSettleCapture,
} from "../../src/agent/cua/delta";
import { STRIPE_GREEN, VirtualDesktop } from "./virtual-desktop";

describe("CUA Pareto sizing & HiDPI / multi-monitor coordinate mapping", () => {
  test("computeTargetSize preserves aspect ratio within 1280x768 snapped to multiples of 16", () => {
    expect(computeTargetSize(3024, 1964)).toEqual({ width: 1184, height: 768 });
    expect(computeTargetSize(3600, 2338)).toEqual({ width: 1184, height: 768 });
    expect(computeTargetSize(1920, 1080)).toEqual({ width: 1280, height: 720 });
    expect(computeTargetSize(1024, 768)).toEqual({ width: 1024, height: 768 });
    expect(computeTargetSize(1280, 720)).toEqual({ width: 1280, height: 720 });
    expect(computeTargetSize(1184, 768, 448, 288)).toEqual({ width: 448, height: 288 });
  });

  const displayCases: { label: string; display: DisplayBounds; target: { x: number; y: number } }[] = [
    {
      label: "14\" MBP Retina default (1512x982)",
      display: { display: 1, originX: 0, originY: 0, logicalW: 1512, logicalH: 982, scaleFactor: 2 },
      target: { x: 511, y: 413 },
    },
    {
      label: "14\" MBP More Space scaled (1800x1169)",
      display: { display: 1, originX: 0, originY: 0, logicalW: 1800, logicalH: 1169, scaleFactor: 2 },
      target: { x: 511, y: 413 },
    },
    {
      label: "Multi-monitor left secondary with negative origin (-1920, -120)",
      display: { display: 2, originX: -1920, originY: -120, logicalW: 1920, logicalH: 1080, scaleFactor: 1 },
      target: { x: -1409, y: 293 },
    },
    {
      label: "1184x768 native",
      display: { display: 1, originX: 0, originY: 0, logicalW: 1184, logicalH: 768, scaleFactor: 1 },
      target: { x: 511, y: 413 },
    },
    {
      label: "1280x720 HD",
      display: { display: 1, originX: 0, originY: 0, logicalW: 1280, logicalH: 720, scaleFactor: 1 },
      target: { x: 511, y: 413 },
    },
    {
      label: "1024x768 4:3",
      display: { display: 1, originX: 0, originY: 0, logicalW: 1024, logicalH: 768, scaleFactor: 1 },
      target: { x: 511, y: 413 },
    },
  ];

  for (const tc of displayCases) {
    test(`green-stripe hit accuracy on ${tc.label}`, () => {
      const desk = new VirtualDesktop(tc.display, tc.target, 8);
      const targetSize = computeTargetSize(tc.display.logicalW, tc.display.logicalH);
      const geom = {
        display: tc.display,
        imgW: targetSize.width,
        imgH: targetSize.height,
        capturedAtMs: 0,
      };
      const imgPt = displayToImagePoint(tc.target.x, tc.target.y, geom);
      const hit = desk.clickFromImage(imgPt.x, imgPt.y, geom);
      expect(hit.rgb).toEqual([...STRIPE_GREEN]);
      expect(Math.abs(hit.x - tc.target.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(hit.y - tc.target.y)).toBeLessThanOrEqual(2);
      expect(Number.isInteger(hit.x)).toBe(true);
      expect(Number.isInteger(hit.y)).toBe(true);
    });
  }

  test("negative coordinates use cliclick '=' prefix and floats are rounded", () => {
    expect(formatCliclickCoord(-400)).toBe("=-400");
    expect(formatCliclickCoord(-0.4)).toBe("0");
    expect(formatCliclickCoord(100.6)).toBe("101");
    expect(formatCliclickPoint(-400, 200.2)).toBe("=-400,200");
    expect(formatCliclickPoint(-10, -20)).toBe("=-10,=-20");
  });

  test("parseMacScreensJson flips Y using full frame (primary height) and handles negative origins", () => {
    const json = JSON.stringify([
      { x: 0, y: 0, w: 1512, h: 982, scale: 2 },
      { x: -1920, y: 100, w: 1920, h: 1080, scale: 1 },
    ]);
    const parsed = parseMacScreensJson(json);
    expect(parsed).toEqual([
      { display: 1, originX: 0, originY: 0, logicalW: 1512, logicalH: 982, scaleFactor: 2, primary: true },
      { display: 2, originX: -1920, originY: 982 - (100 + 1080), logicalW: 1920, logicalH: 1080, scaleFactor: 1, primary: false },
    ]);
  });

  test("parseXrandrOutput places primary display first with negative offsets preserved", () => {
    const sample = [
      "Screen 0: minimum 8 x 8, current 3840 x 1080, maximum 32767 x 32767",
      "DP-1 connected 1920x1080+-1920+0 (normal left inverted right x axis y axis) 527mm x 296mm",
      "HDMI-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 527mm x 296mm",
      "DP-2 disconnected (normal left inverted right x axis y axis)",
    ].join("\n");
    const parsed = parseXrandrOutput(sample);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ display: 1, name: "HDMI-1", primary: true, originX: 0, originY: 0, logicalW: 1920, logicalH: 1080 });
    expect(parsed[1]).toMatchObject({ display: 2, name: "DP-1", primary: false, originX: -1920, originY: 0, logicalW: 1920, logicalH: 1080 });
  });

  test("imageToDisplayPoint clamps out-of-range model coords cleanly", () => {
    const geom = {
      display: { display: 1, originX: 0, originY: 0, logicalW: 1512, logicalH: 982, scaleFactor: 2 },
      imgW: 1184,
      imgH: 768,
      capturedAtMs: 0,
    };
    expect(imageToDisplayPoint(-50, -20, geom)).toEqual({ x: 0, y: 0 });
    expect(imageToDisplayPoint(9999, 9999, geom)).toEqual({ x: 1511, y: 981 });
  });
});

describe("Delta dHash, 32x32 tile diff, menu-bar mask, floored dt, and smart settle", () => {
  test("floorCentisec floors rather than rounding 999.99ms up to 1.00s", () => {
    expect(floorCentisec(999.99)).toBe("0.99");
    expect(floorCentisec(1000)).toBe("1.00");
    expect(floorCentisec(0)).toBe("0.00");
    expect(floorCentisec(-50)).toBe("0.00");
    expect(floorCentisec(125.9)).toBe("0.12");
  });

  test("top 28px menu bar/clock change produces 0% diff and identical dHash", () => {
    const display: DisplayBounds = { display: 1, originX: 0, originY: 0, logicalW: 320, logicalH: 240 };
    const deskA = new VirtualDesktop(display, { x: 160, y: 140 });
    const deskB = new VirtualDesktop(display, { x: 160, y: 140 });
    deskB.paintRect(250, 0, 319, 27, [255, 255, 255]); // clock update in menu bar

    const a = deskA.toFramePixels();
    const b = deskB.toFramePixels();
    expect(computeDHash64(a, 28)).toBe(computeDHash64(b, 28));
    const diff = computeTileDiff(a, b, { tileSize: 32, maskTopPx: 28 });
    expect(diff.diffPct).toBe(0);
    expect(diff.changedTiles).toBe(0);
    expect(diff.changedBBox).toBeNull();
  });

  test("body UI change produces non-zero diffPct and changedBBox", () => {
    const display: DisplayBounds = { display: 1, originX: 0, originY: 0, logicalW: 320, logicalH: 240 };
    const deskA = new VirtualDesktop(display, { x: 160, y: 140 });
    const deskB = new VirtualDesktop(display, { x: 160, y: 140 });
    deskB.paintRect(64, 100, 128, 160, [250, 200, 10]);

    const diff = computeTileDiff(deskA.toFramePixels(), deskB.toFramePixels(), { tileSize: 32, maskTopPx: 28 });
    expect(diff.diffPct).toBeGreaterThan(5);
    expect(diff.changedBBox).not.toBeNull();
  });

  test("smartSettleCapture stops once change stabilizes across two consecutive frames", async () => {
    const display: DisplayBounds = { display: 1, originX: 0, originY: 0, logicalW: 160, logicalH: 120 };
    const base = new VirtualDesktop(display, { x: 80, y: 60 }).toFramePixels();
    const changedDesk = new VirtualDesktop(display, { x: 80, y: 60 });
    changedDesk.paintRect(40, 40, 120, 80, [255, 255, 255]);
    const settledPx = changedDesk.toFramePixels();

    const seq = [base, settledPx, settledPx];
    let idx = 0;
    const result = await smartSettleCapture(
      async () => ({ pixels: seq[Math.min(idx++, seq.length - 1)]! }),
      {
        prevFrame: base,
        settleMs: 0,
        maxSettleMs: 500,
        pollIntervalMs: 10,
        sleep: async () => true,
      },
    );
    expect(result.settled).toBe(true);
    expect(result.polls).toBe(3);
    expect(result.diffPct).toBeGreaterThan(10);
  });
});
