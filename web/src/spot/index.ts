// Spotting — dust and scratch removal (docs/darkroom.md section 2).
//
// Pure CPU maths over linear RGBA f32 buffers: no DOM, no GPU, no side-effect
// imports, so this file runs directly under node for the selftest (the only
// import is a type-only one, which is erased).
//
// What a spotting brush is
// ------------------------
// On a fibre print, a dust speck on the negative prints as a WHITE mark and is
// removed with a fine brush and spotting dye, one dot at a time, matching the
// surrounding tone by eye. The digital equivalent is the same operation with
// the tone match done by measurement instead: take a patch of clean emulsion
// from somewhere nearby that looks like what should have been there, and lay
// it over the damage with a soft edge.
//
//   CLONE  copies that patch straight across, feathered at the rim. It is
//          exact where the surround is uniform and shows a step wherever the
//          source and target sit at different densities — the same visible
//          "patch" a heavy-handed spotting job leaves on a print.
//
//   HEAL   copies the patch's DETAIL but takes its low-frequency level from
//          the destination: solve the membrane (Laplace) equation over the
//          patch with the boundary condition u = destination - source taken on
//          the ring just outside it, then add u to the cloned patch. On a
//          smooth gradient the boundary difference is constant, the membrane
//          is that constant everywhere, and the seam vanishes exactly. This is
//          Poisson image editing with a zero guidance field, which is what
//          "match the surrounding gradient" means numerically.
//
// Everything works in LINEAR light, because that is what the buffer holds and
// because a feathered blend of two linear patches is the physically correct
// average of two exposures. Blending in a display-encoded buffer would darken
// the rim of every spot.
//
// Resolution independence
// -----------------------
// A SpotRecord stores normalized centres and a radius as a fraction of the
// frame's LONG EDGE, in the unrotated source frame — so the same record means
// the same physical mark on a 1200 px preview and on a 6000 px export. Every
// function here converts to pixels at the resolution it is handed, and every
// sample is bilinear at a continuous coordinate rather than a rounded index,
// so the two resolutions agree to resampling error rather than to a pixel.
//
// Cost
// ----
// Spots are sparse and small: applying them is O(total spot area), never
// O(image). A spot touches only the pixels inside its own disc, and the heal
// solve runs on a coarse grid over that disc (the membrane is smooth by the
// maximum principle, so resolving it finer than ~17 nodes across buys
// nothing). See the measured numbers in selftest.ts.

import type { SpotRecord } from '../types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Rec.2020 luma weights — the same the GPU scene pass uses. */
const LW_R = 0.2627;
const LW_G = 0.6780;
const LW_B = 0.0593;

/** Below this a spot covers no pixel worth blending and is skipped. */
export const MIN_SPOT_RADIUS_PX = 0.5;

/** Largest membrane grid, nodes across the patch. */
const MAX_GRID = 17;

/** Radius of a freshly placed spot, as a fraction of the frame's long edge. */
export const DEFAULT_SPOT_RADIUS = 0.012;
/** Feather of a freshly placed spot: a soft rim is what makes it invisible. */
export const DEFAULT_SPOT_FEATHER = 0.5;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Spot radius in pixels of a w x h buffer. */
export function spotRadiusPx(spot: SpotRecord, w: number, h: number): number {
  return spot.radius * Math.max(w, h);
}

/**
 * Whether a record does anything at this resolution. A radius of 0 or NaN, a
 * non-finite centre, or a source that sits exactly on the target are all
 * inert: they are skipped, never applied, so a malformed record can never
 * corrupt the buffer.
 */
export function isApplicableSpot(spot: SpotRecord, w: number, h: number): boolean {
  if (!spot) return false;
  if (!Number.isFinite(spot.x) || !Number.isFinite(spot.y)) return false;
  if (!Number.isFinite(spot.sx) || !Number.isFinite(spot.sy)) return false;
  if (!Number.isFinite(spot.radius) || spot.radius <= 0) return false;
  if (!(spotRadiusPx(spot, w, h) >= MIN_SPOT_RADIUS_PX)) return false;
  const dx = (spot.sx - spot.x) * w;
  const dy = (spot.sy - spot.y) * h;
  return dx * dx + dy * dy > 1e-12;
}

/**
 * Pixels a spot list will touch at this resolution — the honest measure of
 * what spotting costs per render, since the cost is the summed disc area and
 * nothing else.
 */
export function spotWorkPixels(
  spots: readonly SpotRecord[], w: number, h: number,
): number {
  let sum = 0;
  for (const s of spots) {
    if (!isApplicableSpot(s, w, h)) continue;
    const r = spotRadiusPx(s, w, h);
    sum += Math.PI * r * r;
  }
  return sum;
}

/**
 * Rim profile: 1 inside, smoothstepped to 0 at the radius. A minimum 0.75 px
 * ramp is always kept, so even an unfeathered spot has an antialiased edge
 * rather than a staircase.
 */
function weightAt(d: number, r: number, feather: number): number {
  if (d >= r) return 0;
  const inner = Math.max(0, Math.min(r * (1 - feather), r - 0.75));
  if (d <= inner) return 1;
  const t = (r - d) / (r - inner);
  return t * t * (3 - 2 * t);
}

/**
 * Bilinear sample of the RGB channels at a CONTINUOUS coordinate, where the
 * centre of pixel (i, j) is (i + 0.5, j + 0.5). Coordinates outside the frame
 * clamp to the edge pixel: a spot at the frame edge reads the border, it never
 * reads out of bounds and never wraps.
 */
function sampleRgb(
  px: Float32Array, w: number, h: number, x: number, y: number,
  out: Float32Array, at: number,
): void {
  const fx = x - 0.5;
  const fy = y - 0.5;
  let i0 = Math.floor(fx);
  let j0 = Math.floor(fy);
  const tx = fx - i0;
  const ty = fy - j0;
  let i1 = i0 + 1;
  let j1 = j0 + 1;
  i0 = i0 < 0 ? 0 : i0 > w - 1 ? w - 1 : i0;
  i1 = i1 < 0 ? 0 : i1 > w - 1 ? w - 1 : i1;
  j0 = j0 < 0 ? 0 : j0 > h - 1 ? h - 1 : j0;
  j1 = j1 < 0 ? 0 : j1 > h - 1 ? h - 1 : j1;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  const a = (j0 * w + i0) * 4;
  const b = (j0 * w + i1) * 4;
  const c = (j1 * w + i0) * 4;
  const d = (j1 * w + i1) * 4;
  out[at] = px[a] * w00 + px[b] * w10 + px[c] * w01 + px[d] * w11;
  out[at + 1] = px[a + 1] * w00 + px[b + 1] * w10 + px[c + 1] * w01 + px[d + 1] * w11;
  out[at + 2] = px[a + 2] * w00 + px[b + 2] * w10 + px[c + 2] * w01 + px[d + 2] * w11;
}

/** Bilinear luma sample, same clamping rule as sampleRgb. */
function sampleLuma(px: Float32Array, w: number, h: number, x: number, y: number): number {
  sampleRgb(px, w, h, x, y, TMP3, 0);
  return TMP3[0] * LW_R + TMP3[1] * LW_G + TMP3[2] * LW_B;
}

const TMP3 = new Float32Array(3);

// Scratch buffers, grown on demand. applySpots is synchronous and not
// re-entrant, so one set is enough and 50 spots cost no allocations after the
// first.
let scratchSrc = new Float32Array(0);
let scratchU = new Float32Array(0);
let scratchKind = new Uint8Array(0);

function ensureScratch(srcLen: number, gridLen: number): void {
  if (scratchSrc.length < srcLen) scratchSrc = new Float32Array(srcLen);
  if (scratchU.length < gridLen * 3) scratchU = new Float32Array(gridLen * 3);
  if (scratchKind.length < gridLen) scratchKind = new Uint8Array(gridLen);
}

// ---------------------------------------------------------------------------
// The membrane solve (heal)
// ---------------------------------------------------------------------------

interface Membrane {
  n: number;      // nodes per side
  cell: number;   // node spacing, px
  gx0: number;    // position of node (0,0)
  gy0: number;
  u: Float32Array; // n*n*3, the correction field
  iterations: number;
  residual: number;
  converged: boolean;
}

const KIND_UNUSED = 0;
const KIND_SOLVE = 1;
const KIND_FIXED = 2;

/**
 * Solve laplace(u) = 0 inside the spot disc with u = destination - source on
 * the ring just outside it, by SOR on a coarse grid over the patch square.
 *
 * Coarse is not an approximation of convenience: a harmonic function's
 * high-frequency boundary content decays like exp(-2*pi*k*d/S) into the
 * interior, so anything a 17-node grid drops has already decayed to nothing
 * one node in. What survives — the level and the gradient of the surround,
 * which is exactly what heal exists to match — is resolved exactly.
 */
function solveMembrane(
  px: Float32Array, w: number, h: number,
  cx: number, cy: number, r: number, ox: number, oy: number,
): Membrane {
  const S = 2 * r + 4;
  const n = Math.max(4, Math.min(MAX_GRID, Math.ceil(S) + 1));
  const cell = S / (n - 1);
  const gx0 = cx - S / 2;
  const gy0 = cy - S / 2;
  const band = r + 2 * cell;
  ensureScratch(0, n * n);
  const u = scratchU;
  const kind = scratchKind;
  u.fill(0, 0, n * n * 3);

  let bSum0 = 0;
  let bSum1 = 0;
  let bSum2 = 0;
  let bCount = 0;
  let bMax = 0;
  const dst = new Float32Array(3);
  const src = new Float32Array(3);

  for (let b = 0; b < n; b++) {
    const py = gy0 + b * cell;
    for (let a = 0; a < n; a++) {
      const pxp = gx0 + a * cell;
      const dx = pxp - cx;
      const dy = py - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      const k = b * n + a;
      if (d <= r) {
        kind[k] = KIND_SOLVE;
        continue;
      }
      if (d > band) {
        kind[k] = KIND_UNUSED;
        continue;
      }
      kind[k] = KIND_FIXED;
      sampleRgb(px, w, h, pxp, py, dst, 0);
      sampleRgb(px, w, h, pxp + ox, py + oy, src, 0);
      const i3 = k * 3;
      u[i3] = dst[0] - src[0];
      u[i3 + 1] = dst[1] - src[1];
      u[i3 + 2] = dst[2] - src[2];
      bSum0 += u[i3];
      bSum1 += u[i3 + 1];
      bSum2 += u[i3 + 2];
      bCount++;
      const m = Math.max(Math.abs(u[i3]), Math.abs(u[i3 + 1]), Math.abs(u[i3 + 2]));
      if (m > bMax) bMax = m;
    }
  }

  // Start the unknowns at the boundary mean: the answer is within the
  // boundary's own range (maximum principle), so this is already close.
  if (bCount > 0) {
    const m0 = bSum0 / bCount;
    const m1 = bSum1 / bCount;
    const m2 = bSum2 / bCount;
    for (let k = 0; k < n * n; k++) {
      if (kind[k] !== KIND_SOLVE) continue;
      const i3 = k * 3;
      u[i3] = m0;
      u[i3 + 1] = m1;
      u[i3 + 2] = m2;
    }
  }

  // Successive over-relaxation at the optimal factor for a grid this size.
  const omega = 2 / (1 + Math.sin(Math.PI / n));
  // Stop when a sweep moves the field by 1e-5 of the boundary difference it is
  // interpolating. That is roughly a thirtieth of a 16-bit code value on a
  // typical patch — iterating past it spends sweeps below the precision the
  // result is ever stored at.
  const tol = 1e-5 * bMax + 1e-9;
  const maxIter = 8 * n;
  const row = n * 3;
  let iterations = 0;
  let residual = 0;
  for (let it = 0; it < maxIter; it++) {
    iterations = it + 1;
    let maxDelta = 0;
    for (let b = 1; b < n - 1; b++) {
      for (let a = 1; a < n - 1; a++) {
        const k = b * n + a;
        if (kind[k] !== KIND_SOLVE) continue;
        const i3 = k * 3;
        for (let ch = 0; ch < 3; ch++) {
          const i = i3 + ch;
          const avg = 0.25 * (u[i - 3] + u[i + 3] + u[i - row] + u[i + row]);
          const nv = u[i] + omega * (avg - u[i]);
          const dlt = Math.abs(nv - u[i]);
          if (dlt > maxDelta) maxDelta = dlt;
          u[i] = nv;
        }
      }
    }
    residual = maxDelta;
    if (maxDelta <= tol) break;
  }
  return { n, cell, gx0, gy0, u, iterations, residual, converged: residual <= tol };
}

/**
 * What the heal solve did for one record, for the harness: an iterative solver
 * that quietly ran out of iterations would still produce a plausible-looking
 * patch, so "converged" is asserted rather than assumed.
 */
export interface MembraneStats {
  /** Nodes across the membrane grid. */
  grid: number;
  iterations: number;
  /** Largest node update on the final sweep, in linear-light units. */
  residual: number;
  converged: boolean;
}

export function membraneStats(
  pixels: Float32Array, w: number, h: number, spot: SpotRecord,
): MembraneStats | null {
  if (!isApplicableSpot(spot, w, h)) return null;
  if (pixels.length < w * h * 4) return null;
  const r = spotRadiusPx(spot, w, h);
  const cx = spot.x * w;
  const cy = spot.y * h;
  const m = solveMembrane(pixels, w, h, cx, cy, r, spot.sx * w - cx, spot.sy * h - cy);
  return {
    grid: m.n, iterations: m.iterations, residual: m.residual, converged: m.converged,
  };
}

/** Bilinear read of the membrane field at a continuous patch coordinate. */
function membraneAt(m: Membrane, x: number, y: number, out: Float32Array): void {
  const fa = (x - m.gx0) / m.cell;
  const fb = (y - m.gy0) / m.cell;
  let a0 = Math.floor(fa);
  let b0 = Math.floor(fb);
  a0 = a0 < 0 ? 0 : a0 > m.n - 2 ? m.n - 2 : a0;
  b0 = b0 < 0 ? 0 : b0 > m.n - 2 ? m.n - 2 : b0;
  const tx = clamp(fa - a0, 0, 1);
  const ty = clamp(fb - b0, 0, 1);
  const i00 = (b0 * m.n + a0) * 3;
  const i10 = i00 + 3;
  const i01 = i00 + m.n * 3;
  const i11 = i01 + 3;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  const u = m.u;
  out[0] = u[i00] * w00 + u[i10] * w10 + u[i01] * w01 + u[i11] * w11;
  out[1] = u[i00 + 1] * w00 + u[i10 + 1] * w10 + u[i01 + 1] * w01 + u[i11 + 1] * w11;
  out[2] = u[i00 + 2] * w00 + u[i10 + 2] * w10 + u[i01 + 2] * w01 + u[i11 + 2] * w11;
}

// ---------------------------------------------------------------------------
// Applying spots
// ---------------------------------------------------------------------------

/**
 * Apply one spot in place. Everything the spot reads is gathered BEFORE
 * anything is written, so a source patch that overlaps its own target (which a
 * hand-dragged source can) still copies the pixels that were there when the
 * spot started, not the ones it just wrote.
 */
function applyOne(
  px: Float32Array, w: number, h: number, spot: SpotRecord,
): void {
  const r = spotRadiusPx(spot, w, h);
  const feather = Number.isFinite(spot.feather) ? clamp(spot.feather, 0, 1) : 0;
  const cx = spot.x * w;
  const cy = spot.y * h;
  const ox = spot.sx * w - cx;
  const oy = spot.sy * h - cy;

  const x0 = Math.max(0, Math.floor(cx - r - 1));
  const x1 = Math.min(w - 1, Math.ceil(cx + r + 1));
  const y0 = Math.max(0, Math.floor(cy - r - 1));
  const y1 = Math.min(h - 1, Math.ceil(cy + r + 1));
  if (x1 < x0 || y1 < y0) return; // wholly outside the frame

  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  ensureScratch(bw * bh * 3, 0);
  const src = scratchSrc;

  for (let j = 0; j < bh; j++) {
    const sy = y0 + j + 0.5 + oy;
    for (let i = 0; i < bw; i++) {
      sampleRgb(px, w, h, x0 + i + 0.5 + ox, sy, src, (j * bw + i) * 3);
    }
  }

  const mem = spot.heal ? solveMembrane(px, w, h, cx, cy, r, ox, oy) : null;
  const u = new Float32Array(3);

  for (let j = 0; j < bh; j++) {
    const py = y0 + j + 0.5;
    const dy = py - cy;
    for (let i = 0; i < bw; i++) {
      const pxp = x0 + i + 0.5;
      const dx = pxp - cx;
      const d = Math.sqrt(dx * dx + dy * dy);
      const wgt = weightAt(d, r, feather);
      if (wgt <= 0) continue;
      const s = (j * bw + i) * 3;
      if (mem) membraneAt(mem, pxp, py, u);
      else { u[0] = 0; u[1] = 0; u[2] = 0; }
      const o = ((y0 + j) * w + x0 + i) * 4;
      px[o] += wgt * (src[s] + u[0] - px[o]);
      px[o + 1] += wgt * (src[s + 1] + u[1] - px[o + 1]);
      px[o + 2] += wgt * (src[s + 2] + u[2] - px[o + 2]);
    }
  }
}

/**
 * Apply a spot list in place, in order — the order matters, because a later
 * spot may legitimately source from a region an earlier one already repaired.
 * Records that cannot be applied (radius 0 or NaN, non-finite coordinates,
 * source on top of target) are skipped without touching a pixel.
 */
export function applySpots(
  pixels: Float32Array, w: number, h: number, spots: readonly SpotRecord[],
): void {
  if (!spots || spots.length === 0) return;
  if (!(w > 0) || !(h > 0) || pixels.length < w * h * 4) return;
  for (const s of spots) {
    if (!isApplicableSpot(s, w, h)) continue;
    applyOne(pixels, w, h, s);
  }
}

// ---------------------------------------------------------------------------
// Choosing a source patch
// ---------------------------------------------------------------------------

/**
 * The correlation ring: a band of samples just OUTSIDE the spot disc. The
 * inside of the disc is the damage — correlating on it would score sources by
 * how well they match the dust — so the match is judged on the clean emulsion
 * that surrounds it, which is also what has to blend seamlessly.
 */
interface Ring { dx: Float64Array; dy: Float64Array; n: number }

function buildRing(r: number): Ring {
  const rIn = r + 1;
  const rOut = r + Math.max(2, 0.9 * r);
  const nRad = 4;
  const nAng = Math.max(16, Math.min(64, Math.round(Math.PI * rOut)));
  const n = nRad * nAng;
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);
  let k = 0;
  for (let a = 0; a < nRad; a++) {
    const rad = rIn + ((a + 0.5) * (rOut - rIn)) / nRad;
    for (let t = 0; t < nAng; t++) {
      const th = (2 * Math.PI * t) / nAng;
      dx[k] = rad * Math.cos(th);
      dy[k] = rad * Math.sin(th);
      k++;
    }
  }
  return { dx, dy, n };
}

/**
 * Zero-mean normalized cross-correlation of the rings around two centres, on
 * luma, in the SAME buffer. 1 = identical structure, 0 = unrelated, negative =
 * inverted. The epsilon in the denominator is what makes a flat region behave:
 * two featureless rings correlate at ~0 instead of at a numerically random
 * value, so the choice falls through to the distance tiebreak rather than to
 * noise.
 */
export function ringNcc(
  pixels: Float32Array, w: number, h: number,
  tx: number, ty: number, sx: number, sy: number, r: number,
): number {
  if (!(r > 0) || !(w > 0) || !(h > 0)) return 0;
  const ring = buildRing(r);
  const a = new Float64Array(ring.n);
  const b = new Float64Array(ring.n);
  let ma = 0;
  let mb = 0;
  for (let k = 0; k < ring.n; k++) {
    a[k] = sampleLuma(pixels, w, h, tx + ring.dx[k], ty + ring.dy[k]);
    b[k] = sampleLuma(pixels, w, h, sx + ring.dx[k], sy + ring.dy[k]);
    ma += a[k];
    mb += b[k];
  }
  ma /= ring.n;
  mb /= ring.n;
  let num = 0;
  let va = 0;
  let vb = 0;
  for (let k = 0; k < ring.n; k++) {
    const da = a[k] - ma;
    const db = b[k] - mb;
    num += da * db;
    va += da * da;
    vb += db * db;
  }
  return num / (Math.sqrt(va * vb) + NCC_EPS * ring.n);
}

/**
 * Correlation floor, in linear-light units squared per sample. Sized well
 * below real texture (a scene with any structure at all has ring variance
 * orders of magnitude above this) and well above float noise.
 */
const NCC_EPS = 1e-7;

export interface SpotSuggestOpts {
  /** Other spots: their targets are damaged too, so they are never sourced. */
  others?: readonly SpotRecord[];
  /** Inner edge of the search annulus, in spot radii. Minimum 2 = no overlap. */
  minGap?: number;
  /** Outer edge of the search annulus, in spot radii. */
  maxGap?: number;
  /** Candidate spacing, in spot radii. */
  step?: number;
}

const DEF_MIN_GAP = 2.2;
const DEF_MAX_GAP = 6;
const DEF_STEP = 0.5;
const MAX_CANDIDATES = 1600;

/**
 * Pick a source patch for a spot automatically: the best normalized
 * cross-correlation of the surrounding ring over a local search annulus.
 *
 * The annulus (not a disc) is the point — a candidate closer than two radii
 * would have its own patch overlapping the damage it is supposed to replace,
 * so those positions are not searched at all rather than filtered afterwards.
 * Candidates whose patch would leave the frame, or would land on another
 * spot's damage, are skipped for the same reason.
 *
 * Returns normalized source coordinates, or null when the frame leaves no
 * legal candidate (a spot larger than the picture, essentially). Deterministic:
 * the same buffer and record always give the same answer.
 */
export function suggestSource(
  pixels: Float32Array, w: number, h: number, spot: SpotRecord,
  opts: SpotSuggestOpts = {},
): { sx: number; sy: number } | null {
  if (!(w > 0) || !(h > 0) || pixels.length < w * h * 4) return null;
  if (!Number.isFinite(spot.x) || !Number.isFinite(spot.y)) return null;
  if (!Number.isFinite(spot.radius) || spot.radius <= 0) return null;
  const r = spotRadiusPx(spot, w, h);
  if (!(r >= MIN_SPOT_RADIUS_PX)) return null;

  const cx = spot.x * w;
  const cy = spot.y * h;
  const minGap = Math.max(2.05, opts.minGap ?? DEF_MIN_GAP);
  let maxGap = Math.max(minGap + 0.5, opts.maxGap ?? DEF_MAX_GAP);
  let step = Math.max(0.15, opts.step ?? DEF_STEP) * r;

  const ring = buildRing(r);
  const rOut = r + Math.max(2, 0.9 * r);

  // Keep the candidate count bounded whatever the radius and annulus are.
  const annulusArea = Math.PI * (maxGap * maxGap - minGap * minGap) * r * r;
  if (annulusArea / (step * step) > MAX_CANDIDATES) {
    step = Math.sqrt(annulusArea / MAX_CANDIDATES);
  }

  // A luma plane over the search window: every candidate samples the ring
  // ~200 times, so paying once for luma beats recomputing it per sample.
  const reach = maxGap * r + rOut + 2;
  const wx0 = Math.max(0, Math.floor(cx - reach));
  const wy0 = Math.max(0, Math.floor(cy - reach));
  const wx1 = Math.min(w - 1, Math.ceil(cx + reach));
  const wy1 = Math.min(h - 1, Math.ceil(cy + reach));
  const ww = wx1 - wx0 + 1;
  const wh = wy1 - wy0 + 1;
  if (ww < 2 || wh < 2) return null;
  const lum = new Float32Array(ww * wh);
  for (let j = 0; j < wh; j++) {
    let o = ((wy0 + j) * w + wx0) * 4;
    let k = j * ww;
    for (let i = 0; i < ww; i++, o += 4, k++) {
      lum[k] = pixels[o] * LW_R + pixels[o + 1] * LW_G + pixels[o + 2] * LW_B;
    }
  }
  // Bilinear on the window plane; the window is already clipped to the frame,
  // so clamping to it is clamping to the frame.
  const lumAt = (x: number, y: number): number => {
    const fx = x - wx0 - 0.5;
    const fy = y - wy0 - 0.5;
    let i0 = Math.floor(fx);
    let j0 = Math.floor(fy);
    const tx = fx - i0;
    const ty = fy - j0;
    let i1 = i0 + 1;
    let j1 = j0 + 1;
    i0 = i0 < 0 ? 0 : i0 > ww - 1 ? ww - 1 : i0;
    i1 = i1 < 0 ? 0 : i1 > ww - 1 ? ww - 1 : i1;
    j0 = j0 < 0 ? 0 : j0 > wh - 1 ? wh - 1 : j0;
    j1 = j1 < 0 ? 0 : j1 > wh - 1 ? wh - 1 : j1;
    const a = lum[j0 * ww + i0];
    const b = lum[j0 * ww + i1];
    const c = lum[j1 * ww + i0];
    const d = lum[j1 * ww + i1];
    return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty)
      + c * (1 - tx) * ty + d * tx * ty;
  };

  // Target ring, measured once.
  const ta = new Float64Array(ring.n);
  let mt = 0;
  for (let k = 0; k < ring.n; k++) {
    ta[k] = lumAt(cx + ring.dx[k], cy + ring.dy[k]);
    mt += ta[k];
  }
  mt /= ring.n;
  let vt = 0;
  for (let k = 0; k < ring.n; k++) {
    ta[k] -= mt;
    vt += ta[k] * ta[k];
  }

  const others = opts.others ?? [];
  const inner = minGap * r;
  const outer = maxGap * r;
  const inner2 = inner * inner;
  const outer2 = outer * outer;

  let bestScore = -Infinity;
  let bestX = 0;
  let bestY = 0;
  let found = false;
  const cb = new Float64Array(ring.n);

  const nStep = Math.max(1, Math.round(outer / step));
  for (let jy = -nStep; jy <= nStep; jy++) {
    const sy = cy + jy * step;
    if (sy - r < 0 || sy + r > h) continue;
    for (let jx = -nStep; jx <= nStep; jx++) {
      const sx = cx + jx * step;
      if (sx - r < 0 || sx + r > w) continue;
      const dx = sx - cx;
      const dy = sy - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 < inner2 || d2 > outer2) continue;
      // Never source from another spot's damage.
      let blocked = false;
      for (const o of others) {
        if (!Number.isFinite(o.x) || !Number.isFinite(o.y)) continue;
        if (!Number.isFinite(o.radius) || o.radius <= 0) continue;
        const ox = o.x * w - sx;
        const oy = o.y * h - sy;
        const lim = r + spotRadiusPx(o, w, h);
        if (ox * ox + oy * oy < lim * lim) { blocked = true; break; }
      }
      if (blocked) continue;

      let ms = 0;
      for (let k = 0; k < ring.n; k++) {
        cb[k] = lumAt(sx + ring.dx[k], sy + ring.dy[k]);
        ms += cb[k];
      }
      ms /= ring.n;
      let num = 0;
      let vs = 0;
      for (let k = 0; k < ring.n; k++) {
        const db = cb[k] - ms;
        num += ta[k] * db;
        vs += db * db;
      }
      const ncc = num / (Math.sqrt(vt * vs) + NCC_EPS * ring.n);
      // A small preference for a near source: on equal structure the closer
      // patch has the closer illumination and the closer grain, and a
      // featureless surround (where every ncc is ~0) then resolves to the
      // nearest legal patch instead of to float noise.
      const score = ncc - 0.03 * (Math.sqrt(d2) / outer);
      if (score > bestScore) {
        bestScore = score;
        bestX = sx;
        bestY = sy;
        found = true;
      }
    }
  }
  if (!found) return null;
  return { sx: bestX / w, sy: bestY / h };
}

// ---------------------------------------------------------------------------
// Host seam
// ---------------------------------------------------------------------------
// Choosing a source patch needs the decoded pixels of the open photo, and
// nothing in the frozen UiHooks exposes them. Rather than pretend, the module
// publishes the same optional seam the scan module uses: with a host
// registered the tool picks sources by correlation, and without one it says so
// and falls back to a fixed offset the user can drag.

export interface SpotHost {
  /** Decoded source pixels of the open photo: linear RGBA f32, unrotated. */
  getSource(): { pixels: Float32Array; width: number; height: number } | null;
}

let host: SpotHost | null = null;

export function registerSpotHost(h: SpotHost | null): void { host = h; }
export function spotHost(): SpotHost | null { return host; }
