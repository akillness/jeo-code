/**
 * Pure-TS deterministic VirtualDesktop framebuffer for offline CUA regression testing.
 * Mirrors FlashCUA's green-stripe (511, 413) accuracy fixture without Xvfb, GPUs, or live OS input.
 */
import type { FramePixels } from "../../src/agent/cua/delta";
import { encodePngRgba } from "../../src/agent/cua/capture";
import {
  displayToImagePoint,
  imageToDisplayPoint,
  type DisplayBounds,
  type ImageGeometry,
} from "../../src/agent/cua/coords";

export const STRIPE_RED = [0xd3, 0x3a, 0x23] as const;
export const STRIPE_GREEN = [0x25, 0xc7, 0x89] as const;
export const STRIPE_BLUE = [0x37, 0x58, 0xe6] as const;

export const DEFAULT_TARGET_LOGICAL = { x: 511, y: 413 } as const;

export class VirtualDesktop {
  readonly display: DisplayBounds;
  readonly rgba: Uint8Array;
  pointerX = 0;
  pointerY = 0;
  clockMs = 0;

  constructor(
    display: DisplayBounds,
    targetLogical: { x: number; y: number } = DEFAULT_TARGET_LOGICAL,
    stripeHalfHeight = 8,
  ) {
    this.display = display;
    this.rgba = new Uint8Array(display.logicalW * display.logicalH * 4);
    this.fill(18, 22, 30);

    // Three 16px horizontal bands: red distractor above, green target at targetLogical.y, blue distractor below.
    const ty = targetLogical.y - display.originY;
    this.paintBand(ty - 48 - stripeHalfHeight, ty - 48 + stripeHalfHeight, STRIPE_RED);
    this.paintBand(ty - stripeHalfHeight, ty + stripeHalfHeight, STRIPE_GREEN);
    this.paintBand(ty + 48 - stripeHalfHeight, ty + 48 + stripeHalfHeight, STRIPE_BLUE);
  }

  fill(r: number, g: number, b: number): void {
    for (let i = 0; i < this.rgba.length; i += 4) {
      this.rgba[i] = r;
      this.rgba[i + 1] = g;
      this.rgba[i + 2] = b;
      this.rgba[i + 3] = 255;
    }
  }

  paintBand(y0: number, y1: number, rgb: readonly [number, number, number]): void {
    const startY = Math.max(0, Math.round(y0));
    const endY = Math.min(this.display.logicalH - 1, Math.round(y1));
    for (let y = startY; y <= endY; y++) {
      const row = y * this.display.logicalW * 4;
      for (let x = 0; x < this.display.logicalW; x++) {
        const p = row + x * 4;
        this.rgba[p] = rgb[0];
        this.rgba[p + 1] = rgb[1];
        this.rgba[p + 2] = rgb[2];
        this.rgba[p + 3] = 255;
      }
    }
  }

  paintRect(x0: number, y0: number, x1: number, y1: number, rgb: readonly [number, number, number]): void {
    const sx = Math.max(0, Math.round(x0));
    const ex = Math.min(this.display.logicalW - 1, Math.round(x1));
    const sy = Math.max(0, Math.round(y0));
    const ey = Math.min(this.display.logicalH - 1, Math.round(y1));
    for (let y = sy; y <= ey; y++) {
      const row = y * this.display.logicalW * 4;
      for (let x = sx; x <= ex; x++) {
        const p = row + x * 4;
        this.rgba[p] = rgb[0];
        this.rgba[p + 1] = rgb[1];
        this.rgba[p + 2] = rgb[2];
        this.rgba[p + 3] = 255;
      }
    }
  }

  toFramePixels(): FramePixels {
    return {
      width: this.display.logicalW,
      height: this.display.logicalH,
      rgba: new Uint8Array(this.rgba),
    };
  }

  toPng(): Buffer {
    return encodePngRgba(this.toFramePixels(), 1);
  }

  pixelAtLogical(lx: number, ly: number): [number, number, number] {
    const rx = Math.max(0, Math.min(this.display.logicalW - 1, Math.round(lx - this.display.originX)));
    const ry = Math.max(0, Math.min(this.display.logicalH - 1, Math.round(ly - this.display.originY)));
    const p = (ry * this.display.logicalW + rx) * 4;
    return [this.rgba[p]!, this.rgba[p + 1]!, this.rgba[p + 2]!];
  }

  clickFromImage(imgX: number, imgY: number, geom: ImageGeometry): { x: number; y: number; rgb: [number, number, number] } {
    const mapped = imageToDisplayPoint(imgX, imgY, geom);
    this.pointerX = mapped.x;
    this.pointerY = mapped.y;
    return { ...mapped, rgb: this.pixelAtLogical(mapped.x, mapped.y) };
  }

  targetInImage(logicalX: number, logicalY: number, geom: ImageGeometry): { x: number; y: number } {
    return displayToImagePoint(logicalX, logicalY, geom);
  }
}
