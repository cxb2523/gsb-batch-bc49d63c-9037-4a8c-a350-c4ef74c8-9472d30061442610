// Mask mathematics for dodging and burning (docs/darkroom.md section 1).
//
// Pure functions: no DOM, no GPU, no module state. Everything here answers one
// question — "how much of this adjustment applies at this point of the frame" —
// and answers it as a coverage in 0..1. The GPU module rasterizes the same
// definitions into its mask atlas, and `web/src/gpu/masks.selftest.ts` measures
// the rendered result back against `rasterizeMask` so the two never drift.
//
// COORDINATES. Everything is normalized 0..1 in the CROPPED frame, per
// types.ts: x to the right, y down, (0,0) the top-left corner of the crop.
// A mask therefore sticks to the crop rectangle, not to the subject: change
// the crop and the mask keeps its place in the new frame (see docs note in
// web/src/gpu/NOTES.md, and the measured statement in the GPU harness).
//
// SHAPE, NOT PIXELS. The shapes are resolution-free. Rasterizing the same
// shape at any resolution samples one continuous field at pixel centres, so a
// 2x rasterization reproduces the 1x one (measured in selftest.ts). Distances
// are aspect-corrected against the frame's own aspect ratio so a round burning
// card stays round on a 3:2 frame:
//   - radial and linear work in units of the frame HEIGHT (x is multiplied by
//     the aspect A = frameW / frameH), so `rx` stays a fraction of the width
//     and `ry` a fraction of the height while the rotation is a true rotation
//     on the print;
//   - brush works in units of the frame's LONG edge, which is what
//     `BrushStroke.radius` is defined against.

import type {
  BrushMask, BrushStroke, LinearMask, LocalAdjustment, LuminosityMask,
  MaskCombine, MaskShape, RadialMask,
} from '../types';

/** Masks the develop pass can apply in one pass (docs/darkroom.md section 1). */
export const MASK_LIMIT = 8;

// ---------------------------------------------------------------------------
// Scalar helpers
// ---------------------------------------------------------------------------

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Hermite smoothstep; a degenerate edge pair collapses to a step. */
function smooth(e0: number, e1: number, x: number): number {
  if (!(e1 > e0)) return x < e0 ? 0 : 1;
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

/** Aspect-corrected scale for radial/linear: distances in frame-height units. */
function heightUnits(aspect: number): number {
  return aspect > 0 && Number.isFinite(aspect) ? aspect : 1;
}

/** Aspect-corrected scale for brush: distances in frame-long-edge units. */
function longEdgeUnits(aspect: number): { sx: number; sy: number } {
  const a = heightUnits(aspect);
  return a >= 1 ? { sx: 1, sy: 1 / a } : { sx: a, sy: 1 };
}

function segDistSq(
  px: number, py: number, ax: number, ay: number, bx: number, by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 1e-20) {
    t = ((px - ax) * dx + (py - ay) * dy) / len2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
  }
  const qx = ax + t * dx - px;
  const qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

// ---------------------------------------------------------------------------
// Per-shape coverage at a point
// ---------------------------------------------------------------------------

/**
 * Coverage of a radial mask at (x, y).
 *
 * `t` is the elliptical radius: 0 at the centre, 1 on the boundary. The
 * feathered band is the outermost `feather` fraction of the radius, so
 * feather 0 is a hard-edged burning card and feather 1 fades from the centre.
 * `inside: false` flips the field — the classic "burn everything except the
 * face" card.
 */
export function radialValueAt(m: RadialMask, x: number, y: number, aspect: number): number {
  const a = heightUnits(aspect);
  const th = (m.angle * Math.PI) / 180;
  const cs = Math.cos(th);
  const sn = Math.sin(th);
  const u = (x - m.cx) * a;
  const v = y - m.cy;
  const ur = u * cs + v * sn;
  const vr = -u * sn + v * cs;
  const ax = Math.max(Math.abs(m.rx) * a, 1e-6);
  const ay = Math.max(Math.abs(m.ry), 1e-6);
  const dx = ur / ax;
  const dy = vr / ay;
  const t = Math.sqrt(dx * dx + dy * dy);
  const f = clamp01(m.feather);
  const cov = f <= 1e-6 ? (t <= 1 ? 1 : 0) : 1 - smooth(1 - f, 1, t);
  return m.inside ? cov : 1 - cov;
}

/**
 * Coverage of a linear gradient at (x, y): 0 at (x0,y0), 1 at (x1,y1) and
 * beyond, smoothstepped in between — the sky burn whose card is pulled across
 * the easel. A zero-length gradient selects nothing (there is no direction to
 * burn along), rather than silently covering the frame.
 */
export function linearValueAt(m: LinearMask, x: number, y: number, aspect: number): number {
  const a = heightUnits(aspect);
  const dx = (m.x1 - m.x0) * a;
  const dy = m.y1 - m.y0;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return 0;
  const t = (((x - m.x0) * a) * dx + (y - m.y0) * dy) / len2;
  return smooth(0, 1, t);
}

/** Deposit of one stamp at distance `d` (long-edge units) from the stroke. */
function brushProfile(d: number, radius: number, hardness: number): number {
  const R = Math.max(Math.abs(radius), 1e-6);
  if (d >= R) return 0;
  const inner = clamp01(hardness) * R;
  if (d <= inner) return 1;
  return 1 - smooth(inner, R, d);
}

/**
 * Same profile from a SQUARED distance, which is what the rasterizer has: the
 * plateau and the outside are decided without a square root, so only the
 * pixels actually inside the falloff band pay for one.
 */
function brushProfileSq(d2: number, R: number, inner: number): number {
  if (d2 >= R * R) return 0;
  if (d2 <= inner * inner) return 1;
  const t = (Math.sqrt(d2) - inner) / (R - inner);
  return 1 - t * t * (3 - 2 * t);
}

/** Distance from (x,y) to a stroke's polyline, in long-edge units. */
function strokeDistance(
  s: BrushStroke, x: number, y: number, sx: number, sy: number,
): number {
  const pts = s.points;
  if (pts.length === 0) return Infinity;
  const px = x * sx;
  const py = y * sy;
  if (pts.length === 1) {
    const qx = pts[0].x * sx - px;
    const qy = pts[0].y * sy - py;
    return Math.sqrt(qx * qx + qy * qy);
  }
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const d2 = segDistSq(px, py, pts[i - 1].x * sx, pts[i - 1].y * sy,
      pts[i].x * sx, pts[i].y * sy);
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

/**
 * Coverage of a brush mask at (x, y). Each stroke deposits `flow` through its
 * hardness profile, once (the stamp is swept along the polyline, so a slow
 * hand and a fast one lay down the same density); paint strokes composite
 * over what is already there, erase strokes take it away.
 */
export function brushValueAt(m: BrushMask, x: number, y: number, aspect: number): number {
  const { sx, sy } = longEdgeUnits(aspect);
  let cov = 0;
  for (const s of m.strokes) {
    if (s.points.length === 0) continue;
    const dep = clamp01(s.flow) * brushProfile(strokeDistance(s, x, y, sx, sy),
      s.radius, s.hardness);
    if (dep <= 0) continue;
    cov = s.erase ? cov * (1 - dep) : cov + dep * (1 - cov);
  }
  return clamp01(cov);
}

/**
 * Coverage of a luminosity mask for a display-referred luminance in 0..1
 * ("burn only the highlights"). The band is [lo, hi]; `feather` is the width
 * of the ramp at each end, applied only where the band has an interior edge —
 * a mask with lo = 0 selects pure black completely, which is what a shadow
 * mask has to do.
 */
export function luminosityValueAt(m: LuminosityMask, luma: number): number {
  const lo = clamp01(Math.min(m.lo, m.hi));
  const hi = clamp01(Math.max(m.lo, m.hi));
  const f = clamp01(m.feather);
  let cov = 1;
  if (lo > 0) cov *= f <= 1e-6 ? (luma >= lo ? 1 : 0) : smooth(lo, Math.min(lo + f, 1), luma);
  if (hi < 1) cov *= f <= 1e-6 ? (luma <= hi ? 1 : 0) : 1 - smooth(Math.max(hi - f, 0), hi, luma);
  return clamp01(cov);
}

/**
 * Coverage of any mask shape at one point of the cropped frame.
 * `aspect` is frameWidth / frameHeight of the CROPPED frame.
 * `luma` (display-referred 0..1) is required for luminosity masks only.
 */
export function maskValueAt(
  shape: MaskShape, x: number, y: number, aspect: number, luma?: number,
): number {
  switch (shape.kind) {
    case 'radial': return radialValueAt(shape, x, y, aspect);
    case 'linear': return linearValueAt(shape, x, y, aspect);
    case 'brush': return brushValueAt(shape, x, y, aspect);
    case 'luminosity': {
      if (luma === undefined) {
        throw new Error('masks: a luminosity mask needs the frame luminance; '
          + 'pass the luma buffer to rasterizeMask (the GPU path reads it from '
          + 'the current render instead)');
      }
      return luminosityValueAt(shape, luma);
    }
  }
}

// ---------------------------------------------------------------------------
// Rasterization
// ---------------------------------------------------------------------------

/**
 * Rasterize a mask shape into a coverage field of `w` x `h` samples, one per
 * pixel centre, row-major with row 0 at the top of the frame.
 *
 * `luma` is a display-referred 0..1 luminance of the same dimensions and is
 * required for (and only used by) luminosity masks. `aspect` overrides the
 * frame aspect ratio, which otherwise comes from w/h — the GPU passes it
 * because its atlas tiles are square while the frame is not.
 *
 * Brush masks are rasterized per stroke over the strokes' own bounding boxes,
 * which is what keeps a freehand mask cheap; the result is identical to
 * evaluating `maskValueAt` per pixel (asserted in selftest.ts).
 */
export function rasterizeMask(
  shape: MaskShape, w: number, h: number, luma?: Float32Array, aspect?: number,
): Float32Array {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`masks: rasterizeMask needs positive integer dimensions (got ${w}x${h})`);
  }
  const A = aspect !== undefined ? heightUnits(aspect) : w / h;
  const out = new Float32Array(w * h);

  if (shape.kind === 'luminosity') {
    if (!luma || luma.length < w * h) {
      throw new Error('masks: a luminosity mask needs a luma buffer of w*h '
        + 'display-referred samples');
    }
    for (let i = 0; i < w * h; i++) out[i] = luminosityValueAt(shape, luma[i]);
    return out;
  }

  if (shape.kind === 'brush') {
    rasterizeBrush(shape, w, h, A, out);
    return out;
  }

  if (shape.kind === 'radial') rasterizeRadial(shape, w, h, A, out);
  else rasterizeLinear(shape, w, h, A, out);
  return out;
}

/**
 * Radial rasterizer. Identical to `radialValueAt` (asserted pixel for pixel in
 * selftest.ts) with the per-pixel work stripped down: the rotation and the
 * semi-axes are hoisted out of the loop, the elliptical radius is carried in
 * its SQUARED form so the plateau and the outside need no square root, and the
 * two axis projections are stepped incrementally along each row.
 */
function rasterizeRadial(
  m: RadialMask, w: number, h: number, aspect: number, out: Float32Array,
): void {
  const a = heightUnits(aspect);
  const th = (m.angle * Math.PI) / 180;
  const cs = Math.cos(th);
  const sn = Math.sin(th);
  const ax = Math.max(Math.abs(m.rx) * a, 1e-6);
  const ay = Math.max(Math.abs(m.ry), 1e-6);
  const f = clamp01(m.feather);
  const hard = f <= 1e-6;
  const e0 = 1 - f;
  const e02 = e0 * e0;
  const inside = m.inside;
  // d/dx of the two ellipse-frame coordinates, per pixel step in x.
  const stepU = (a / w) * cs / ax;
  const stepV = (a / w) * -sn / ay;
  for (let py = 0; py < h; py++) {
    const v = (py + 0.5) / h - m.cy;
    const u0 = (0.5 / w - m.cx) * a;
    let du = (u0 * cs + v * sn) / ax;
    let dv = (-u0 * sn + v * cs) / ay;
    const row = py * w;
    for (let px = 0; px < w; px++) {
      const t2 = du * du + dv * dv;
      let cov: number;
      if (t2 >= 1) cov = 0;
      else if (hard || t2 <= e02) cov = 1;
      else {
        const s = (Math.sqrt(t2) - e0) / f;
        cov = 1 - s * s * (3 - 2 * s);
      }
      out[row + px] = inside ? cov : 1 - cov;
      du += stepU;
      dv += stepV;
    }
  }
}

/**
 * Linear rasterizer. The gradient parameter is affine in the pixel position,
 * so it is stepped along each row; only the smoothstep remains per pixel.
 */
function rasterizeLinear(
  m: LinearMask, w: number, h: number, aspect: number, out: Float32Array,
): void {
  const a = heightUnits(aspect);
  const dx = (m.x1 - m.x0) * a;
  const dy = m.y1 - m.y0;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return; // a zero-length gradient selects nothing
  const stepT = ((a / w) * dx) / len2;
  for (let py = 0; py < h; py++) {
    const vy = (py + 0.5) / h - m.y0;
    let t = (((0.5 / w - m.x0) * a) * dx + vy * dy) / len2;
    const row = py * w;
    for (let px = 0; px < w; px++) {
      const c = t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
      out[row + px] = c;
      t += stepT;
    }
  }
}

/**
 * Brush rasterizer. Per stroke: build the stroke's deposit field over the
 * union of its segment bounding boxes (max of the per-segment profiles, i.e.
 * the profile of the distance to the polyline), then composite it — paint over,
 * erase away. Cost is proportional to the area the strokes actually touch, not
 * to the frame.
 */
function rasterizeBrush(
  m: BrushMask, w: number, h: number, aspect: number, out: Float32Array,
): void {
  const { sx, sy } = longEdgeUnits(aspect);
  let scratch: Float32Array | null = null;
  for (const s of m.strokes) {
    const pts = s.points;
    if (pts.length === 0) continue;
    const flow = clamp01(s.flow);
    if (flow <= 0) continue;
    const R = Math.max(Math.abs(s.radius), 1e-6);
    // Radius expressed in normalized frame units per axis.
    const rx = R / Math.max(sx, 1e-9);
    const ry = R / Math.max(sy, 1e-9);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const x0 = Math.max(0, Math.floor((minX - rx) * w - 0.5));
    const x1 = Math.min(w - 1, Math.ceil((maxX + rx) * w - 0.5));
    const y0 = Math.max(0, Math.floor((minY - ry) * h - 0.5));
    const y1 = Math.min(h - 1, Math.ceil((maxY + ry) * h - 0.5));
    if (x1 < x0 || y1 < y0) continue;
    if (!scratch) scratch = new Float32Array(w * h);
    for (let py = y0; py <= y1; py++) scratch.fill(0, py * w + x0, py * w + x1 + 1);

    const inner = clamp01(s.hardness) * R;
    const segs = Math.max(1, pts.length - 1);
    for (let si = 0; si < segs; si++) {
      const a = pts[si];
      const b = pts.length === 1 ? pts[0] : pts[si + 1];
      const sx0 = Math.max(x0, Math.floor((Math.min(a.x, b.x) - rx) * w - 0.5));
      const sx1 = Math.min(x1, Math.ceil((Math.max(a.x, b.x) + rx) * w - 0.5));
      const sy0 = Math.max(y0, Math.floor((Math.min(a.y, b.y) - ry) * h - 0.5));
      const sy1 = Math.min(y1, Math.ceil((Math.max(a.y, b.y) + ry) * h - 0.5));
      const ax = a.x * sx;
      const ay = a.y * sy;
      const segX = b.x * sx - ax;
      const segY = b.y * sy - ay;
      const segLen2 = segX * segX + segY * segY;
      const invLen2 = segLen2 > 1e-20 ? 1 / segLen2 : 0;
      const stepX = (1 / w) * sx;
      for (let py = sy0; py <= sy1; py++) {
        const yv = ((py + 0.5) / h) * sy - ay;
        const row = py * w;
        let xv = ((sx0 + 0.5) / w) * sx - ax;
        for (let px = sx0; px <= sx1; px++, xv += stepX) {
          // A hand-drawn stroke lays its stamps a few pixels apart while the
          // stamp itself is tens of pixels wide, so most of the core is
          // already saturated by the time the later segments arrive; nothing
          // can raise it further.
          if (scratch[row + px] >= 1) continue;
          // Distance to the segment, squared: the profile decides plateau and
          // outside without a square root, and a stroke's bounding box is
          // mostly one or the other.
          let t = (xv * segX + yv * segY) * invLen2;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const qx = xv - t * segX;
          const qy = yv - t * segY;
          const p = brushProfileSq(qx * qx + qy * qy, R, inner);
          if (p > scratch[row + px]) scratch[row + px] = p;
        }
      }
    }

    for (let py = y0; py <= y1; py++) {
      const row = py * w;
      for (let px = x0; px <= x1; px++) {
        const dep = flow * scratch[row + px];
        if (dep <= 0) continue;
        const i = row + px;
        out[i] = s.erase ? out[i] * (1 - dep) : out[i] + dep * (1 - out[i]);
      }
    }
  }
}

/** Quantize a coverage field for an 8-bit (R8) upload. */
export function coverageToBytes(cov: Float32Array, out?: Uint8Array): Uint8Array {
  const dst = out && out.length >= cov.length ? out : new Uint8Array(cov.length);
  for (let i = 0; i < cov.length; i++) {
    const v = cov[i];
    dst[i] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0;
  }
  return dst;
}

// ---------------------------------------------------------------------------
// Combination
// ---------------------------------------------------------------------------

/**
 * Fold one mask into the running composite of the masks above it.
 *
 * `acc` is the union of everything above (0..1), `own` this mask's own
 * coverage after inversion and amount. The result is what THIS adjustment
 * applies with, plus the new running composite:
 *   - add:       stands on its own — a second burning card, independent;
 *   - subtract:  applies only where nothing above it does (it carves its
 *                effect out of the masks above);
 *   - intersect: applies only where everything above it does ("burn the
 *                highlights, but only inside this circle").
 * The composite itself unions (screen), so it never exceeds 1.
 */
export function combineStep(
  acc: number, own: number, combine: MaskCombine,
): { eff: number; acc: number } {
  const o = clamp01(own);
  const a = clamp01(acc);
  const eff = combine === 'add' ? o : combine === 'subtract' ? o * (1 - a) : o * a;
  return { eff, acc: a + eff - a * eff };
}

/** An adjustment paired with the coverage it actually applies with. */
export interface ComposedMask {
  /** Index into the input array. */
  index: number;
  adjustment: LocalAdjustment;
  /** Effective coverage per pixel, already inverted, scaled by `amount`. */
  coverage: Float32Array;
}

export interface ComposeResult {
  masks: ComposedMask[];
  /** Union of every applied coverage — what the on-stage overlay paints. */
  composite: Float32Array;
}

/**
 * Rasterize and combine a whole mask stack, in array order (top to bottom).
 * Disabled masks are skipped entirely and masks past MASK_LIMIT are dropped,
 * exactly as the develop pass does.
 */
export function composeMasks(
  masks: LocalAdjustment[], w: number, h: number,
  luma?: Float32Array, aspect?: number,
): ComposeResult {
  const out: ComposedMask[] = [];
  const composite = new Float32Array(w * h);
  const acc = new Float32Array(w * h);
  let used = 0;
  for (let i = 0; i < masks.length; i++) {
    const m = masks[i];
    if (!m.enabled) continue;
    if (used >= MASK_LIMIT) break;
    used++;
    const own = rasterizeMask(m.shape, w, h, luma, aspect);
    const amt = clamp01(m.amount);
    const cov = new Float32Array(w * h);
    for (let p = 0; p < cov.length; p++) {
      const o = (m.inverted ? 1 - own[p] : own[p]) * amt;
      const r = combineStep(acc[p], o, m.combine);
      cov[p] = r.eff;
      acc[p] = r.acc;
      composite[p] = r.acc;
    }
    out.push({ index: i, adjustment: m, coverage: cov });
  }
  return { masks: out, composite };
}

/** The masks the develop pass will actually apply, in order. */
export function activeMasks(masks: LocalAdjustment[]): LocalAdjustment[] {
  return masks.filter((m) => m.enabled).slice(0, MASK_LIMIT);
}

/** True when this shape is rasterized into the GPU mask atlas. */
export function isAtlasShape(shape: MaskShape): boolean {
  return shape.kind !== 'luminosity';
}

/**
 * Numeric digest of one mask's shape, for cache invalidation. Two shapes with
 * the same digest rasterize identically, so the GPU only rebuilds an atlas
 * tile when its mask really changed.
 */
export function shapeDigest(shape: MaskShape): string {
  switch (shape.kind) {
    case 'radial':
      return `r:${shape.cx},${shape.cy},${shape.rx},${shape.ry},${shape.angle},`
        + `${shape.feather},${shape.inside ? 1 : 0}`;
    case 'linear':
      return `l:${shape.x0},${shape.y0},${shape.x1},${shape.y1}`;
    case 'luminosity':
      return `y:${shape.lo},${shape.hi},${shape.feather}`;
    case 'brush': {
      let s = 'b';
      for (const st of shape.strokes) {
        s += `|${st.radius},${st.hardness},${st.flow},${st.erase ? 1 : 0}:`;
        for (const p of st.points) s += `${Math.round(p.x * 1e4)},${Math.round(p.y * 1e4)};`;
      }
      return s;
    }
  }
}

/** True when the adjustment can change any pixel. */
export function adjustmentIsInert(m: LocalAdjustment): boolean {
  const a = m.adjust;
  return !m.enabled || m.amount <= 0
    || (a.exposureEv === 0 && a.contrast === 0 && a.highlights === 0
      && a.shadows === 0 && a.saturation === 0 && a.tempK === 0 && a.tint === 0
      && a.clarity === 0);
}
