// Tone-curve LUT construction: Fritsch-Carlson monotone cubic interpolation
// sampled into a 256-entry table per channel. The develop shader receives a
// 256x4 R32F texture (rows: 0 = luma, 1 = r, 2 = g, 3 = b) and applies the
// luma row followed by the channel row in the sRGB-encoded 0..1 domain.

import type { CurvePoint, ToneCurve } from '../types';

export const CURVE_LUT_SIZE = 256;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Fill `out[offset .. offset+255]` with a monotone cubic interpolation of the
 * given control points, evaluated at x = i/255 and clamped to 0..1. Points are
 * expected ascending in x (contract); duplicates and out-of-range values are
 * sanitized. Fewer than 2 usable points falls back to identity.
 */
function fillRow(out: Float32Array, offset: number, ptsIn: CurvePoint[]): void {
  // Sanitize: clamp to the unit square, drop non-ascending x.
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < ptsIn.length; i++) {
    const x = clamp01(ptsIn[i].x);
    const y = clamp01(ptsIn[i].y);
    if (xs.length > 0 && x <= xs[xs.length - 1] + 1e-6) continue;
    xs.push(x);
    ys.push(y);
  }
  const m = xs.length;
  if (m < 2) {
    for (let i = 0; i < CURVE_LUT_SIZE; i++) {
      out[offset + i] = m === 1 ? ys[0] : i / (CURVE_LUT_SIZE - 1);
    }
    return;
  }

  // Secant slopes.
  const n = m - 1;
  const d = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    d[i] = (ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]);
  }
  // Tangents (Fritsch-Carlson).
  const t = new Float64Array(m);
  t[0] = d[0];
  t[m - 1] = d[n - 1];
  for (let i = 1; i < m - 1; i++) {
    t[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  }
  for (let i = 0; i < n; i++) {
    if (d[i] === 0) {
      t[i] = 0;
      t[i + 1] = 0;
      continue;
    }
    const a = t[i] / d[i];
    const b = t[i + 1] / d[i];
    const s = a * a + b * b;
    if (s > 9) {
      const tau = 3 / Math.sqrt(s);
      t[i] = tau * a * d[i];
      t[i + 1] = tau * b * d[i];
    }
  }

  // Evaluate.
  let seg = 0;
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    const xq = i / (CURVE_LUT_SIZE - 1);
    let y: number;
    if (xq <= xs[0]) {
      y = ys[0];
    } else if (xq >= xs[m - 1]) {
      y = ys[m - 1];
    } else {
      while (seg < n - 1 && xq > xs[seg + 1]) seg++;
      const h = xs[seg + 1] - xs[seg];
      const u = (xq - xs[seg]) / h;
      const u2 = u * u;
      const u3 = u2 * u;
      const h00 = 2 * u3 - 3 * u2 + 1;
      const h10 = u3 - 2 * u2 + u;
      const h01 = -2 * u3 + 3 * u2;
      const h11 = u3 - u2;
      y = h00 * ys[seg] + h10 * h * t[seg] + h01 * ys[seg + 1] + h11 * h * t[seg + 1];
    }
    out[offset + i] = clamp01(y);
  }
}

/** Build the full 4x256 LUT (luma, r, g, b rows) into `out` (length 1024). */
export function buildCurveLut(curve: ToneCurve, out: Float32Array): void {
  fillRow(out, 0, curve.luma);
  fillRow(out, CURVE_LUT_SIZE, curve.r);
  fillRow(out, CURVE_LUT_SIZE * 2, curve.g);
  fillRow(out, CURVE_LUT_SIZE * 3, curve.b);
}

// Allocation-free numeric hash of a curve (used to skip LUT rebuilds).
const HF64 = new Float64Array(1);
const HU32 = new Uint32Array(HF64.buffer);

function hashNum(h: number, v: number): number {
  HF64[0] = v;
  h = Math.imul(h ^ HU32[0], 0x85ebca6b);
  h = Math.imul(h ^ HU32[1], 0xc2b2ae35);
  return (h ^ (h >>> 13)) | 0;
}

function hashPts(h: number, pts: CurvePoint[]): number {
  h = (Math.imul(h, 31) + pts.length) | 0;
  for (let i = 0; i < pts.length; i++) {
    h = hashNum(h, pts[i].x);
    h = hashNum(h, pts[i].y);
  }
  return h;
}

export function curveHash(curve: ToneCurve): number {
  let h = 0x9e3779b9 | 0;
  h = hashPts(h, curve.luma);
  h = hashPts(h, curve.r);
  h = hashPts(h, curve.g);
  h = hashPts(h, curve.b);
  return h;
}
