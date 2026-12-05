// Output framing — the film rebate and the watermark, applied to the EXPORTED
// file at output resolution and to nothing else (docs/darkroom.md section 7,
// EditState.rebate / EditState.watermark).
//
// Why here and not in the develop chain: neither is a property of the
// photograph. The rebate is the negative carrier, filed out so the clear film
// edge prints black around the frame; the watermark is a mark put on a copy
// that leaves the house. Both are decided in output pixels — a 12 % watermark
// is 12 % of the file's long edge, and a 4 % rebate is 4 % of it — so they
// belong after the render, at the size actually being written, and they are
// deliberately NOT drawn on the preview: the stage shows the photograph, and
// the exported file is the authority (tools/verify.mjs asserts both halves).
//
// Everything in this file is pure row arithmetic over typed arrays. What it
// cannot do without a browser — rasterizing the edge markings and the
// watermark text — arrives as OVERLAYS: straight-alpha RGBA8 rasters with an
// output-pixel position, produced by whoever has a canvas (main.ts) and merely
// composited here. That keeps the geometry node-testable.
//
// Tones. A print through a filed carrier is not a black box with a picture in
// it: the film base is slightly dense (base + fog, ~0.15 D), so it prints a
// touch lighter than a sprocket hole, which is genuinely clear film. The edge
// markings are the one DENSE thing on the rebate — exposed, developed text —
// so they hold light back and print white. That is why REBATE_BASE > 0,
// REBATE_HOLE === 0 and the markings are drawn light.

import type { RebateState, WatermarkState } from '../types';

/** Rebate tone (8-bit sRGB): clear film base plus fog, printed. */
export const REBATE_BASE = 14;
/** A sprocket hole is bare film: more light through, so a blacker print. */
export const REBATE_HOLE = 0;
/** Edge markings are dense on the negative, so they print near-white. */
export const REBATE_MARK = 232;

/** Largest fraction of the rebate width a 'sloppy' filed edge intrudes by. */
const SLOPPY_INTRUSION = 0.35;

export interface FramePlan {
  /** Picture (rendered) dimensions in output pixels. */
  picW: number;
  picH: number;
  /** Final file dimensions: picture plus the rebate on all four sides. */
  outW: number;
  outH: number;
  /** Rebate thickness per side, output px. 0 = no rebate at all. */
  rebatePx: number;
  style: RebateState['style'];
  /** Sloppy edges only: largest intrusion into the picture, px. */
  jitterPx: number;
  /** Deterministic per-frame edge, so one photograph keeps its own border. */
  seed: number;
  markings: boolean;
  frameNumber: number;
}

/** No rebate: the file is exactly what was rendered. */
export function plainFrame(picW: number, picH: number): FramePlan {
  return {
    picW, picH, outW: picW, outH: picH, rebatePx: 0, style: 'none',
    jitterPx: 0, seed: 0, markings: false, frameNumber: 1,
  };
}

/**
 * Where the rebate puts the picture. `widthPct` is a percentage of the LONG
 * EDGE of the rendered picture, so the border is the same physical width on
 * both axes — a frame, not a proportional margin.
 */
export function planFrame(
  picW: number, picH: number, rebate: RebateState | null | undefined,
): FramePlan {
  const on = !!rebate && rebate.enabled === true && rebate.style !== 'none'
    && Number.isFinite(rebate.widthPct) && rebate.widthPct > 0;
  if (!on) return plainFrame(picW, picH);
  const pct = Math.min(15, Math.max(0, rebate.widthPct));
  const rebatePx = Math.max(1, Math.round((pct / 100) * Math.max(picW, picH)));
  const frameNumber = Math.min(40, Math.max(1, Math.round(rebate.frameNumber) || 1));
  return {
    picW,
    picH,
    outW: picW + 2 * rebatePx,
    outH: picH + 2 * rebatePx,
    rebatePx,
    style: rebate.style,
    jitterPx: rebate.style === 'sloppy' ? Math.max(1, Math.round(rebatePx * SLOPPY_INTRUSION)) : 0,
    seed: frameNumber * 2654435761 >>> 0,
    markings: rebate.markings === true,
    frameNumber,
  };
}

/** Stable 32-bit hash; the sloppy edge must be the same on every re-export. */
function hash32(a: number, b: number): number {
  let h = (a ^ Math.imul(b, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** 0..1 from the hash, smoothed along y so a filed edge waves rather than fizzes. */
function edgeNoise(plan: FramePlan, y: number, side: number): number {
  const period = Math.max(4, Math.round(plan.rebatePx * 1.5));
  const i = Math.floor(y / period);
  const f = (y - i * period) / period;
  const a = hash32(plan.seed + side * 7919, i) / 0xffffffff;
  const b = hash32(plan.seed + side * 7919, i + 1) / 0xffffffff;
  const t = f * f * (3 - 2 * f); // smoothstep
  return a + (b - a) * t;
}

/**
 * How far the black edge intrudes into the picture on this output row, per
 * side. Zero for every style but 'sloppy'.
 */
export function rowIntrusion(plan: FramePlan, outY: number): { left: number; right: number } {
  if (plan.jitterPx <= 0) return { left: 0, right: 0 };
  return {
    left: Math.round(edgeNoise(plan, outY, 0) * plan.jitterPx),
    right: Math.round(edgeNoise(plan, outY, 1) * plan.jitterPx),
  };
}

/**
 * Sprocket holes along the top and bottom rebate: 8 per long edge, centred in
 * the strip, with rounded corners approximated by clipping the corner pixels.
 * Returns true when (x, y) is inside a hole. Coordinates are output pixels.
 */
export function inSprocketHole(plan: FramePlan, x: number, y: number): boolean {
  if (plan.style !== 'sprocket' || plan.rebatePx <= 0) return false;
  const strip = plan.rebatePx;
  const inTop = y < strip;
  const inBottom = y >= plan.outH - strip;
  if (!inTop && !inBottom) return false;
  const holeH = Math.max(2, Math.round(strip * 0.5));
  const y0 = (inTop ? 0 : plan.outH - strip) + Math.round((strip - holeH) / 2);
  if (y < y0 || y >= y0 + holeH) return false;
  const pitch = plan.outW / 8;
  const holeW = Math.max(2, Math.round(pitch * 0.45));
  const px = ((x % pitch) + pitch) % pitch;
  const left = (pitch - holeW) / 2;
  if (px < left || px >= left + holeW) return false;
  // Rounded corners: drop the corner pixel of each 1/6-size corner square.
  const r = Math.max(1, Math.round(Math.min(holeW, holeH) / 6));
  const dx = Math.min(px - left, left + holeW - 1 - px);
  const dy = Math.min(y - y0, y0 + holeH - 1 - y);
  return dx >= r || dy >= r || (dx * dx + dy * dy) >= (r - 1) * (r - 1);
}

/**
 * A rasterized RGBA8 patch to composite over the output, in output pixels.
 * Straight alpha; `opacity` multiplies it.
 */
export interface OutputOverlay {
  x: number;
  y: number;
  w: number;
  h: number;
  /** w*h*4 straight-alpha RGBA8. */
  rgba: Uint8Array;
  opacity: number;
}

/** Watermark geometry in output pixels, from the state's percentages. */
export function watermarkBox(
  outW: number, outH: number, wm: WatermarkState, aspect: number,
): { x: number; y: number; w: number; h: number } {
  const long = Math.max(outW, outH);
  const w = Math.max(1, Math.round((Math.min(50, Math.max(1, wm.scalePct)) / 100) * long));
  const h = Math.max(1, Math.round(w / Math.max(aspect, 1e-3)));
  const m = Math.round((Math.min(20, Math.max(0, wm.marginPct)) / 100) * long);
  const cx = Math.round((outW - w) / 2);
  const cy = Math.round((outH - h) / 2);
  switch (wm.corner) {
    case 'tl': return { x: m, y: m, w, h };
    case 'tr': return { x: outW - w - m, y: m, w, h };
    case 'bl': return { x: m, y: outH - h - m, w, h };
    case 'center': return { x: cx, y: cy, w, h };
    default: return { x: outW - w - m, y: outH - h - m, w, h };
  }
}

// ---------------------------------------------------------------------------
// Row composition
// ---------------------------------------------------------------------------

type Rows = Uint8Array | Uint16Array;

/** 8-bit sRGB value at the output bit depth (the exact 8->16 expansion). */
function tone(v: number, bitDepth: 8 | 16): number {
  return bitDepth === 16 ? v * 257 : v;
}

/**
 * Write one full output row of pure rebate (`strip` supplies the markings when
 * the caller rasterized any; without it the row is flat base tone plus
 * sprocket holes).
 */
export function writeRebateRow(
  plan: FramePlan, bitDepth: 8 | 16, out: Rows, off: number, outY: number,
  strip: OutputOverlay | null,
): void {
  const base = tone(REBATE_BASE, bitDepth);
  const hole = tone(REBATE_HOLE, bitDepth);
  const max = bitDepth === 16 ? 65535 : 255;
  for (let x = 0; x < plan.outW; x++) {
    const v = inSprocketHole(plan, x, outY) ? hole : base;
    const p = off + x * 4;
    out[p] = v;
    out[p + 1] = v;
    out[p + 2] = v;
    out[p + 3] = max;
  }
  if (strip) blendOverlay(plan, bitDepth, out, off, outY, strip);
}

/**
 * Write one output row that contains picture: rebate columns, the picture
 * itself, rebate columns — plus the sloppy edge's intrusion when there is one.
 */
export function writePictureRow(
  plan: FramePlan, bitDepth: 8 | 16, out: Rows, off: number, outY: number,
  pic: Rows, picOff: number,
): void {
  const b = plan.rebatePx;
  const base = tone(REBATE_BASE, bitDepth);
  const max = bitDepth === 16 ? 65535 : 255;
  if (b === 0 && plan.jitterPx === 0) {
    // No framing at all: the row is the picture. One copy, no per-pixel work.
    (out as Uint16Array).set(
      (pic as Uint16Array).subarray(picOff, picOff + plan.picW * 4), off,
    );
    return;
  }
  const { left, right } = rowIntrusion(plan, outY);
  const picStart = b + left;
  const picEnd = b + plan.picW - right;
  for (let x = 0; x < b + left; x++) {
    const p = off + x * 4;
    const v = inSprocketHole(plan, x, outY) ? tone(REBATE_HOLE, bitDepth) : base;
    out[p] = v;
    out[p + 1] = v;
    out[p + 2] = v;
    out[p + 3] = max;
  }
  if (picEnd > picStart) {
    (out as Uint16Array).set(
      (pic as Uint16Array).subarray(picOff + left * 4, picOff + (plan.picW - right) * 4),
      off + picStart * 4,
    );
  }
  for (let x = picEnd; x < plan.outW; x++) {
    const p = off + x * 4;
    const v = inSprocketHole(plan, x, outY) ? tone(REBATE_HOLE, bitDepth) : base;
    out[p] = v;
    out[p + 1] = v;
    out[p + 2] = v;
    out[p + 3] = max;
  }
}

/** Composite one overlay row (straight alpha x opacity) onto an output row. */
export function blendOverlay(
  plan: FramePlan, bitDepth: 8 | 16, out: Rows, off: number, outY: number,
  ov: OutputOverlay,
): void {
  if (outY < ov.y || outY >= ov.y + ov.h) return;
  const sy = outY - ov.y;
  const x0 = Math.max(0, ov.x);
  const x1 = Math.min(plan.outW, ov.x + ov.w);
  const scale = bitDepth === 16 ? 257 : 1;
  const op = Math.min(1, Math.max(0, ov.opacity));
  if (op <= 0) return;
  for (let x = x0; x < x1; x++) {
    const s = (sy * ov.w + (x - ov.x)) * 4;
    const a = (ov.rgba[s + 3] / 255) * op;
    if (a <= 0) continue;
    const p = off + x * 4;
    for (let c = 0; c < 3; c++) {
      const src = ov.rgba[s + c] * scale;
      out[p + c] = Math.round(out[p + c] * (1 - a) + src * a);
    }
  }
}

// ---------------------------------------------------------------------------
// The band composer
// ---------------------------------------------------------------------------

/** A band renderer of the PICTURE (the gpu pipeline's own band API). */
export interface PictureBands {
  width: number;
  height: number;
  bandRows: number;
  bandCount: number;
  render(index: number): Rows;
}

/**
 * Turns picture bands into OUTPUT bands: the same band height, over an image
 * that is taller and wider by the rebate, with the markings and the watermark
 * composited as the rows go past.
 *
 * The pump holds exactly one picture band, because output band `i` needs
 * picture rows that span at most two of them: it pulls the next picture band
 * only when it has consumed the current one, so peak memory is one picture
 * band plus one output band regardless of the file size.
 */
export class FrameComposer {
  readonly outW: number;
  readonly outH: number;
  readonly bandRows: number;
  readonly bandCount: number;

  private readonly src: PictureBands;
  private readonly plan: FramePlan;
  private readonly bitDepth: 8 | 16;
  private readonly overlays: OutputOverlay[];
  private readonly stripTop: OutputOverlay | null;
  private readonly stripBottom: OutputOverlay | null;
  private out: Rows;
  /** The picture band currently held, and which picture row it starts at. */
  private held: Rows | null = null;
  private heldIndex = -1;
  private nextOut = 0;

  constructor(
    src: PictureBands, plan: FramePlan, bitDepth: 8 | 16,
    opts: { overlays?: OutputOverlay[]; stripTop?: OutputOverlay | null;
      stripBottom?: OutputOverlay | null } = {},
  ) {
    if (src.width !== plan.picW || src.height !== plan.picH) {
      throw new Error(
        `output: band source ${src.width}x${src.height} does not match the plan's `
        + `picture ${plan.picW}x${plan.picH}`,
      );
    }
    this.src = src;
    this.plan = plan;
    this.bitDepth = bitDepth;
    this.overlays = opts.overlays ?? [];
    this.stripTop = opts.stripTop ?? null;
    this.stripBottom = opts.stripBottom ?? null;
    this.outW = plan.outW;
    this.outH = plan.outH;
    this.bandRows = Math.max(1, Math.min(src.bandRows, plan.outH));
    this.bandCount = Math.ceil(plan.outH / this.bandRows);
    this.out = bitDepth === 16
      ? new Uint16Array(this.bandRows * this.outW * 4)
      : new Uint8Array(this.bandRows * this.outW * 4);
  }

  session(): { width: number; height: number; bandRows: number; bandCount: number } {
    return {
      width: this.outW, height: this.outH,
      bandRows: this.bandRows, bandCount: this.bandCount,
    };
  }

  /** Output band `index`, exactly `min(bandRows, outH - index*bandRows)` rows. */
  band(index: number): Rows {
    if (index !== Math.floor(this.nextOut / this.bandRows)) {
      throw new Error(`output: bands must be composed in order (at ${this.nextOut} rows)`);
    }
    const y0 = index * this.bandRows;
    const count = Math.min(this.bandRows, this.outH - y0);
    if (count <= 0) throw new Error(`output: band ${index} is past the end of the image`);
    const b = this.plan.rebatePx;
    for (let k = 0; k < count; k++) {
      const y = y0 + k;
      const off = k * this.outW * 4;
      if (y < b) {
        writeRebateRow(this.plan, this.bitDepth, this.out, off, y, this.stripTop);
      } else if (y >= b + this.plan.picH) {
        writeRebateRow(this.plan, this.bitDepth, this.out, off, y, this.stripBottom);
      } else {
        const picY = y - b;
        const { rows, offset } = this.pictureRow(picY);
        writePictureRow(this.plan, this.bitDepth, this.out, off, y, rows, offset);
      }
      for (const ov of this.overlays) {
        blendOverlay(this.plan, this.bitDepth, this.out, off, y, ov);
      }
    }
    this.nextOut += count;
    const samples = count * this.outW * 4;
    return this.out.length === samples
      ? this.out
      : (this.out as Uint16Array).subarray(0, samples) as Rows;
  }

  /** Picture row `picY`, pulling the next source band when it is exhausted. */
  private pictureRow(picY: number): { rows: Rows; offset: number } {
    const want = Math.floor(picY / this.src.bandRows);
    if (want !== this.heldIndex) {
      if (want !== this.heldIndex + 1) {
        throw new Error(
          `output: picture band ${want} requested out of order (held ${this.heldIndex})`,
        );
      }
      this.held = this.src.render(want);
      this.heldIndex = want;
    }
    const rows = this.held;
    if (!rows) throw new Error('output: picture band is missing');
    const within = picY - want * this.src.bandRows;
    const offset = within * this.plan.picW * 4;
    if (offset + this.plan.picW * 4 > rows.length) {
      throw new Error(
        `output: picture band ${want} is ${rows.length} samples, short of row ${within}`,
      );
    }
    return { rows, offset };
  }
}
