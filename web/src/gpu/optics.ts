// Parameter maths for the v0.7 blocks: detail (noise reduction, capture and
// output sharpening), lens corrections, perspective, the colour head and soft
// proofing. Pure — no GL, no DOM — so the shaders, the panels and the
// acceptance harness all read the SAME numbers, and every mapping below is a
// claim that can be measured.
//
// Ranges in types.ts are stated in interface units (mostly -100..100); the
// constants here are the physical scale each of those maps onto, and they are
// documented one by one because they are what the panels quote.

import type {
  ColorState, ColorWheel, DetailState, EditState, LensState, PerspectiveState,
  ProofIntent, ProofState,
} from '../types';
import { DEFAULT_EDIT_STATE } from '../types';
import type { Mat3 } from './colormath';
import {
  BRADFORD, BRADFORD_INV, REC2020_FROM_XYZ, SRGB_FROM_XYZ, XYZ_FROM_REC2020,
  m3mul,
} from './colormath';

// ---------------------------------------------------------------------------
// Safe accessors
// ---------------------------------------------------------------------------
// A photograph edited before v0.7 has an EditState without these blocks. The
// catalog migrates them, but the render path must never depend on that having
// happened: a missing block reads as its default, which is inert.

export function detailOf(s: EditState): DetailState {
  return s.detail ?? DEFAULT_EDIT_STATE.detail;
}
export function lensOf(s: EditState): LensState {
  return s.lens ?? DEFAULT_EDIT_STATE.lens;
}
export function perspectiveOf(s: EditState): PerspectiveState {
  return s.perspective ?? DEFAULT_EDIT_STATE.perspective;
}
export function colorOf(s: EditState): ColorState {
  return s.color ?? DEFAULT_EDIT_STATE.color;
}
export function proofOf(s: EditState): ProofState {
  return s.proof ?? DEFAULT_EDIT_STATE.proof;
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

/** Bilateral window: 5x5 taps. Odd, centred; the shader mirrors this. */
export const NR_TAPS = 2; // half-width in taps, so (2*2+1)^2 = 25 samples
/** Tap spacing in source pixels at strength 0 and at strength 100. */
export const NR_STEP_MIN = 1.0;
export const NR_STEP_MAX = 2.5;
/** Luma range sigma at strength 100, in stops (log2 of the luminance ratio). */
export const NR_LUMA_RANGE = 0.35;
/** Chroma range sigma at strength 100, as a fraction of the chromaticity. */
export const NR_CHROMA_RANGE = 0.45;
/** Capture sharpening: Van Cittert step size at captureAmount 100. */
export const CAPTURE_GAIN_MAX = 1.2;
/** Capture sharpening never moves a pixel by more than this many stops. */
export const CAPTURE_CLAMP_STOPS = 1.0;
/** Output (print) sharpening: unsharp amount at outputAmount 100. */
export const OUTPUT_AMOUNT_MAX = 1.5;

export interface DetailParams {
  /** Bilateral tap spacing, source px. */
  nrStepPx: number;
  nrLumaSigma: number;
  nrChromaSigma: number;
  nrLumaMix: number;    // 0..1 blend of the filtered luma
  nrChromaMix: number;  // 0..1 blend of the filtered chromaticity
  defringe: number;     // 0..1
  captureGain: number;  // Van Cittert step
  captureSigmaPx: number;
}

export function newDetailParams(): DetailParams {
  return {
    nrStepPx: NR_STEP_MIN, nrLumaSigma: 1e-3, nrChromaSigma: 0.1,
    nrLumaMix: 0, nrChromaMix: 0, defringe: 0, captureGain: 0, captureSigmaPx: 1,
  };
}

/** Fill `out` from the state (no allocation: the render loop calls this). */
/**
 * @param renderScale render width divided by the full-resolution source width.
 * Capture sharpening's radius and the noise filter's tap spacing are specified
 * in SOURCE pixels, but the develop view renders a downscaled proxy: applied
 * unscaled there, the preview would over-sharpen and over-smooth by exactly
 * that ratio and would not predict the exported file. Grain and adjacency are
 * already scaled the same way at the integration seam.
 */
export function writeDetailParams(
  s: EditState, out: DetailParams, renderScale = 1,
): void {
  const d = detailOf(s);
  const rs = Number.isFinite(renderScale) && renderScale > 0 ? renderScale : 1;
  const l = clamp01(d.noiseLuma / 100);
  const c = clamp01(d.noiseChroma / 100);
  const strength = Math.max(l, c);
  // Below about one texel the filter degenerates into a no-op copy, so the
  // scaled spacing is floored rather than allowed to collapse.
  out.nrStepPx = Math.max(
    1, (NR_STEP_MIN + (NR_STEP_MAX - NR_STEP_MIN) * strength) * rs,
  );
  out.nrLumaSigma = Math.max(1e-3, NR_LUMA_RANGE * l);
  // The chroma weights are guided by LUMA difference, so this is the guide's
  // tolerance: a stronger control accepts more luma difference before it stops
  // averaging, i.e. a wider melt.
  out.nrChromaSigma = 0.10 + NR_CHROMA_RANGE * c;
  out.nrLumaMix = l;
  out.nrChromaMix = c;
  out.defringe = clamp01(lensOf(s).defringe / 100);
  out.captureGain = CAPTURE_GAIN_MAX * clamp01(d.captureAmount / 100);
  out.captureSigmaPx = Math.min(Math.max(d.captureRadiusPx, 0.4), 3) * rs;
}

export function detailParams(s: EditState, renderScale = 1): DetailParams {
  const out = newDetailParams();
  writeDetailParams(s, out, renderScale);
  return out;
}

/** True when nothing in the noise/defringe pass can change a pixel. */
export function noiseIsInert(s: EditState): boolean {
  const d = detailOf(s);
  return d.noiseLuma <= 0 && d.noiseChroma <= 0 && lensOf(s).defringe <= 0;
}

export function captureIsInert(s: EditState): boolean {
  return detailOf(s).captureAmount <= 0;
}

export function outputSharpenIsInert(s: EditState): boolean {
  return detailOf(s).outputAmount <= 0;
}

/**
 * Print sharpening radius in pixels of the surface being written.
 *
 * The radius is stated in millimetres ON THE PRINT, so the conversion is
 * simply (mm / print long edge in mm) x (long edge of the output in pixels):
 * 0.30 mm on a 300 mm print rendered 1000 px across is exactly 1.00 px.
 */
export function outputRadiusPx(d: DetailState, outLongEdgePx: number): number {
  const mm = Math.max(d.printLongEdgeMm, 1);
  const px = (d.outputRadiusMm / mm) * Math.max(outLongEdgePx, 1);
  return Math.min(Math.max(px, OUTPUT_RADIUS_MIN_PX), OUTPUT_RADIUS_MAX_PX);
}

/**
 * The window the 9-tap blur resolves the print radius over. Below the minimum
 * the blur disappears into bilinear filtering; above the maximum the kernel's
 * step would undersample it. The whole realistic range lands inside: 0.12 mm
 * on a 300 mm print at 300 dpi is 1.4 px, 0.60 mm is 7.1 px. The panel prints
 * the resulting pixel figure, so a saturated radius is visible rather than
 * silent.
 */
export const OUTPUT_RADIUS_MIN_PX = 0.3;
export const OUTPUT_RADIUS_MAX_PX = 10;

/** Unsharp amount for the print pass, 0 when the control is at zero. */
export function outputAmount(d: DetailState): number {
  return OUTPUT_AMOUNT_MAX * clamp01(d.outputAmount / 100);
}

// ---------------------------------------------------------------------------
// Lens
// ---------------------------------------------------------------------------

/**
 * Radial distortion coefficient at slider 100. The sampling map is
 * `r_src = r * (1 + k r^2)` with r = 1 at the frame corner, so a positive
 * slider produces k < 0: the corners read from further IN, which stretches
 * them outward — the correction for barrel distortion.
 */
export const DISTORTION_K = 0.25;
/** Lateral CA: radial scale of the red and blue records at slider 100. */
export const CA_SCALE = 0.005; // 0.5 % of the half-diagonal
/** Lens vignetting: corner gain change at slider 100 (cos^4-shaped, r^4). */
export const LENS_VIGNETTE = 1.0;

export interface LensParams {
  k: number;       // distortion coefficient (see DISTORTION_K)
  caR: number;     // red radial scale (1 = untouched)
  caB: number;
  vignette: number; // corner gain delta, applied as 1 + v * r^4
}

export function newLensParams(): LensParams {
  return { k: 0, caR: 1, caB: 1, vignette: 0 };
}

export function writeLensParams(s: EditState, out: LensParams): void {
  const l = lensOf(s);
  out.k = -DISTORTION_K * (l.distortion / 100);
  out.caR = 1 + CA_SCALE * (l.chromaRed / 100);
  out.caB = 1 + CA_SCALE * (l.chromaBlue / 100);
  out.vignette = LENS_VIGNETTE * (l.vignette / 100);
}

export function lensParams(s: EditState): LensParams {
  const out = newLensParams();
  writeLensParams(s, out);
  return out;
}

/** True when the lens resampling pass cannot change a pixel. */
export function lensIsInert(s: EditState): boolean {
  const l = lensOf(s);
  return l.distortion === 0 && l.chromaRed === 0 && l.chromaBlue === 0
    && l.vignette === 0;
}

/**
 * The correction map itself, for the harness and for building test images:
 * given a corrected radius (1 = corner) it returns the source radius the
 * shader samples. Identical formula to FS_LENS.
 */
export function distortSample(r: number, k: number): number {
  return r * (1 + k * r * r);
}

/** Inverse of `distortSample` by Newton iteration (used to synthesize sources). */
export function distortInverse(rSrc: number, k: number): number {
  let r = rSrc;
  for (let i = 0; i < 24; i++) {
    const f = r * (1 + k * r * r) - rSrc;
    const d = 1 + 3 * k * r * r;
    if (Math.abs(d) < 1e-9) break;
    const step = f / d;
    r -= step;
    if (Math.abs(step) < 1e-12) break;
  }
  return r;
}

// ---------------------------------------------------------------------------
// Perspective
// ---------------------------------------------------------------------------

/** Keystone strength at slider 100: the projective denominator's gradient. */
export const KEYSTONE_MAX = 0.5;
/** Aspect at slider 100: the frame is stretched 25 % on one axis. */
export const ASPECT_MAX = 0.25;

export interface PerspectiveParams {
  kv: number;   // vertical keystone, denominator coefficient on y
  kh: number;   // horizontal keystone, coefficient on x
  ax: number;   // aspect scale on x (inverse map)
  ay: number;   // aspect scale on y
  zoom: number; // 1 = untouched
}

export function newPerspectiveParams(): PerspectiveParams {
  return { kv: 0, kh: 0, ax: 1, ay: 1, zoom: 1 };
}

export function writePerspectiveParams(s: EditState, out: PerspectiveParams): void {
  const p = perspectiveOf(s);
  const a = ASPECT_MAX * (p.aspect / 100);
  out.kv = KEYSTONE_MAX * (p.vertical / 100);
  out.kh = KEYSTONE_MAX * (p.horizontal / 100);
  // Area-preserving: one axis is stretched by exactly what the other is
  // squeezed by, so an aspect change is a shape change and not a zoom.
  out.ax = 1 / (1 + a);
  out.ay = 1 + a;
  out.zoom = Math.max(p.scale, 1) / 100;
}

export function perspectiveParams(s: EditState): PerspectiveParams {
  const out = newPerspectiveParams();
  writePerspectiveParams(s, out);
  return out;
}

/** True when the perspective block leaves the geometry pass exactly as it was. */
export function perspectiveIsInert(s: EditState): boolean {
  const p = perspectiveOf(s);
  return p.vertical === 0 && p.horizontal === 0 && p.aspect === 0 && p.scale === 100;
}

/**
 * Total free rotation of the frame in degrees: the geometry section's own
 * rotation plus the perspective section's fine level. They are the same
 * operation, so they compose into the ONE resample the scene pass already
 * does, and the rotated bounding box accounts for both.
 */
export function totalRotateDeg(s: EditState): number {
  return s.rotateDeg + perspectiveOf(s).rotate;
}

// ---------------------------------------------------------------------------
// Colour: wheels and enlarger filtration
// ---------------------------------------------------------------------------

/**
 * Density of one filter unit on a dichroic colour head. Enlarger filtration is
 * quoted in units where 100 units is 1.00 density of that subtractive filter,
 * which is the Durst/Beseler convention; the frozen range 0..170 is therefore
 * 0..1.70 density.
 */
export const FILTER_DENSITY_PER_UNIT = 0.01;
/** Density a colour wheel channel reaches at +-100. Matches 170 filter units. */
export const WHEEL_FULL_DENSITY = 1.7;
/** Lift at wheel +-100, in the display-encoded domain. */
export const LIFT_FULL = 0.25;
/** Midtone gamma at wheel +-100: pow exponent 2^-1 .. 2^+1. */
export const GAMMA_FULL_STOPS = 1.0;
/** Overall gain from a wheel's luma control at +-100, in stops. */
export const WHEEL_LUMA_STOPS = 0.5;

const LW: readonly [number, number, number] = [0.2627, 0.6780, 0.0593];

export interface Filtration { y: number; m: number; c: number }

/**
 * The highlight wheel as enlarger head filtration.
 *
 * A subtractive filter removes its own colour FROM THE PRINT, so yellow
 * filtration prints less yellow (= more blue), magenta prints less magenta
 * (= more green) and cyan prints less cyan (= more red). The wheel's blue
 * channel is therefore the yellow filter, green is magenta and red is cyan.
 *
 * The result is canonical in the darkroom sense: the common component of the
 * three filters is only neutral density (it changes exposure, not colour), so
 * it is subtracted out and at least one filter always reads 0 — exactly what a
 * printer dials.
 */
export function filtrationFromWheel(w: ColorWheel): Filtration {
  const uR = (w.r / 100) * WHEEL_FULL_DENSITY / FILTER_DENSITY_PER_UNIT;
  const uG = (w.g / 100) * WHEEL_FULL_DENSITY / FILTER_DENSITY_PER_UNIT;
  const uB = (w.b / 100) * WHEEL_FULL_DENSITY / FILTER_DENSITY_PER_UNIT;
  const m = Math.min(uR, Math.min(uG, uB));
  const cl = (v: number): number => Math.min(Math.max(v - m, 0), 170);
  return { y: cl(uB), m: cl(uG), c: cl(uR) };
}

/** The inverse: filtration back into the highlight wheel's r/g/b. */
export function wheelFromFiltration(f: Filtration): { r: number; g: number; b: number } {
  const d = (u: number): number =>
    (u * FILTER_DENSITY_PER_UNIT / WHEEL_FULL_DENSITY) * 100;
  return { r: d(f.c), g: d(f.m), b: d(f.y) };
}

/**
 * The colour balance a wheel's r/g/b describe, as a linear gain triple
 * normalized to leave Rec.2020 luminance alone. The normalization is what
 * makes the filtration round-trip exact in the RENDER as well as on paper:
 * adding the same density to all three filters is neutral density, and
 * neutral density divides out here.
 */
export function wheelGain(w: { r: number; g: number; b: number }): Float32Array {
  const g = new Float32Array(3);
  g[0] = Math.pow(10, (w.r / 100) * WHEEL_FULL_DENSITY);
  g[1] = Math.pow(10, (w.g / 100) * WHEEL_FULL_DENSITY);
  g[2] = Math.pow(10, (w.b / 100) * WHEEL_FULL_DENSITY);
  const n = LW[0] * g[0] + LW[1] * g[1] + LW[2] * g[2];
  if (n > 1e-6) {
    g[0] /= n;
    g[1] /= n;
    g[2] /= n;
  }
  return g;
}

/**
 * The colour head as the shader wants it: per-channel lift, gamma exponent and
 * gain in the display-encoded domain.
 *
 * `useFiltration` selects which representation is authoritative — the panel
 * keeps the two in sync, so the toggle is a no-op on a synced state (measured),
 * but a state that only carries filtration still prints what it says.
 */
export interface ColorParams {
  lift: Float32Array;   // 3
  gamma: Float32Array;  // 3, pow exponent
  gain: Float32Array;   // 3
  hue: Float32Array;    // 8, -1..1
  sat: Float32Array;    // 8
  lum: Float32Array;    // 8
  hslActive: boolean;
  wheelsActive: boolean;
}

export function newColorParams(): ColorParams {
  return {
    lift: new Float32Array(3),
    gamma: new Float32Array([1, 1, 1]),
    gain: new Float32Array([1, 1, 1]),
    hue: new Float32Array(8),
    sat: new Float32Array(8),
    lum: new Float32Array(8),
    hslActive: false,
    wheelsActive: false,
  };
}

/** Fill `out` from the state (no allocation: the render loop calls this). */
export function writeColorParams(s: EditState, out: ColorParams): void {
  const c = colorOf(s);
  // wheelFromFiltration/wheelGain inlined, in scalars, so the render loop
  // stays allocation-free. `useFiltration` picks which representation is
  // authoritative; the panel keeps both equal, so the toggle is a no-op on a
  // synced state (measured).
  const k = FILTER_DENSITY_PER_UNIT / WHEEL_FULL_DENSITY * 100;
  const hiR = c.useFiltration ? c.filtrationC * k : c.highlights.r;
  const hiG = c.useFiltration ? c.filtrationM * k : c.highlights.g;
  const hiB = c.useFiltration ? c.filtrationY * k : c.highlights.b;
  const hiL = c.highlights.luma;
  const gR = Math.pow(10, (hiR / 100) * WHEEL_FULL_DENSITY);
  const gG = Math.pow(10, (hiG / 100) * WHEEL_FULL_DENSITY);
  const gB = Math.pow(10, (hiB / 100) * WHEEL_FULL_DENSITY);
  const gN = Math.max(LW[0] * gR + LW[1] * gG + LW[2] * gB, 1e-6);
  const lumaGain = Math.pow(2, (hiL / 100) * WHEEL_LUMA_STOPS);
  out.gain[0] = (gR / gN) * lumaGain;
  out.gain[1] = (gG / gN) * lumaGain;
  out.gain[2] = (gB / gN) * lumaGain;
  const sh = c.shadows;
  const mid = c.midtones;
  out.lift[0] = LIFT_FULL * ((sh.r + sh.luma) / 100);
  out.lift[1] = LIFT_FULL * ((sh.g + sh.luma) / 100);
  out.lift[2] = LIFT_FULL * ((sh.b + sh.luma) / 100);
  out.gamma[0] = Math.pow(2, -GAMMA_FULL_STOPS * ((mid.r + mid.luma) / 100));
  out.gamma[1] = Math.pow(2, -GAMMA_FULL_STOPS * ((mid.g + mid.luma) / 100));
  out.gamma[2] = Math.pow(2, -GAMMA_FULL_STOPS * ((mid.b + mid.luma) / 100));
  let hslActive = false;
  const hsl = c.hsl;
  for (let i = 0; i < 8; i++) {
    const b = hsl ? hsl[i] : undefined;
    out.hue[i] = b ? b.hue / 100 : 0;
    out.sat[i] = b ? b.sat / 100 : 0;
    out.lum[i] = b ? b.lum / 100 : 0;
    if (b && (b.hue !== 0 || b.sat !== 0 || b.lum !== 0)) hslActive = true;
  }
  out.hslActive = hslActive;
  out.wheelsActive = !wheelIsNeutral(sh) || !wheelIsNeutral(mid)
    || hiR !== 0 || hiG !== 0 || hiB !== 0 || hiL !== 0;
}

export function colorParams(s: EditState): ColorParams {
  const out = newColorParams();
  writeColorParams(s, out);
  return out;
}

function wheelIsNeutral(w: ColorWheel): boolean {
  return w.r === 0 && w.g === 0 && w.b === 0 && w.luma === 0;
}

/** True when the colour block cannot change a pixel. */
export function colorIsInert(s: EditState): boolean {
  const p = colorParams(s);
  return !p.hslActive && !p.wheelsActive;
}

/** HSL band centres in degrees, in the frozen order of `ColorState.hsl`. */
export const HSL_CENTERS: readonly number[] = [0, 30, 60, 120, 180, 240, 270, 300];
export const HSL_NAMES: readonly string[] = [
  'Red', 'Orange', 'Yellow', 'Green', 'Aqua', 'Blue', 'Purple', 'Magenta',
];
/** Hue shift, in degrees, at slider +-100. */
export const HSL_HUE_DEG = 30;
/** Luminance change, in stops, at slider +-100. */
export const HSL_LUM_STOPS = 0.5;

/**
 * The band centres AS THE DEVELOP PASS SEES THEM.
 *
 * The pipeline works in Rec.2020, and a hue angle is not the same number in
 * two sets of primaries: sRGB's green sits near 140 degrees when it is written
 * in Rec.2020. The panel must mean the colours the photographer sees, so the
 * eight names are defined on the DISPLAY hues above and converted here, once,
 * into the working space — rather than doing a matrix round trip per fragment
 * (which would have to clip anything outside sRGB on the way through).
 *
 * The per-side widths are the gaps to the neighbouring converted centres, so
 * the raised-cosine weights still sum to exactly 1 across the circle and one
 * range still cannot move another's centre.
 */
export const HSL_CENTERS_WORKING: Float32Array = new Float32Array(8);
export const HSL_WIDTH_LEFT: Float32Array = new Float32Array(8);
export const HSL_WIDTH_RIGHT: Float32Array = new Float32Array(8);
/** linear sRGB -> linear Rec.2020, row-normalized. The pipeline's input space. */
export const REC2020_FROM_SRGB: Float32Array = new Float32Array(9);

function srgbDecode(u: number): number {
  return u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
}
function srgbEncode(u: number): number {
  return u <= 0.0031308 ? 12.92 * u : 1.055 * Math.pow(u, 1 / 2.4) - 0.055;
}
function hueOf(r: number, g: number, b: number): number {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const c = mx - mn;
  if (c < 1e-9) return 0;
  let h: number;
  if (mx === r) h = ((g - b) / c) % 6;
  else if (mx === g) h = (b - r) / c + 2;
  else h = (r - g) / c + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

{
  // linear sRGB -> linear Rec.2020, rows normalized so white stays white.
  const m = new Float64Array(9);
  m3mul(m as Mat3, REC2020_FROM_XYZ, inv3(SRGB_FROM_XYZ as unknown as Float64Array) as Mat3);
  rowNormalize(m);
  REC2020_FROM_SRGB.set(m);
  for (let i = 0; i < 8; i++) {
    const hh = HSL_CENTERS[i] / 60;
    const x = 1 - Math.abs((hh % 2) - 1);
    const e: number[] = hh < 1 ? [1, x, 0] : hh < 2 ? [x, 1, 0] : hh < 3 ? [0, 1, x]
      : hh < 4 ? [0, x, 1] : hh < 5 ? [x, 0, 1] : [1, 0, x];
    const l = e.map(srgbDecode);
    const w = [0, 1, 2].map((r) => m[r * 3] * l[0] + m[r * 3 + 1] * l[1] + m[r * 3 + 2] * l[2]);
    const enc = w.map((v) => srgbEncode(Math.min(Math.max(v, 0), 1)));
    HSL_CENTERS_WORKING[i] = hueOf(enc[0], enc[1], enc[2]);
  }
  for (let i = 0; i < 8; i++) {
    const prev = HSL_CENTERS_WORKING[(i + 7) % 8];
    const next = HSL_CENTERS_WORKING[(i + 1) % 8];
    const cur = HSL_CENTERS_WORKING[i];
    const wrap = (d: number): number => ((d % 360) + 360) % 360;
    HSL_WIDTH_LEFT[i] = wrap(cur - prev);
    HSL_WIDTH_RIGHT[i] = wrap(next - cur);
  }
}

// ---------------------------------------------------------------------------
// Soft proofing
// ---------------------------------------------------------------------------

export interface ProofSpace {
  id: ProofState['space'];
  name: string;
  /** Primaries and white as CIE xy. */
  red: [number, number];
  green: [number, number];
  blue: [number, number];
  white: [number, number];
  /** Density of the darkest printable/displayable black. */
  dmax: number;
  note: string;
}

/**
 * The proofing targets.
 *
 * The three RGB spaces are exact: their primaries are the published ones. The
 * two CMYK targets are an HONEST APPROXIMATION and are labelled as such in the
 * panel — a browser has no colour-management module, so instead of an ICC
 * transform they are modelled as the RGB hull of the characterization data's
 * solid overprints (red = M+Y, green = C+Y, blue = C+M) on the paper white,
 * with the black point from the data set's Dmax. That reproduces the gamut
 * boundary and the paper, which is what a soft proof is for; it does not
 * reproduce ink limits, GCR or dot gain.
 */
export const PROOF_SPACES: readonly ProofSpace[] = [
  {
    id: 'srgb', name: 'sRGB',
    red: [0.64, 0.33], green: [0.30, 0.60], blue: [0.15, 0.06],
    white: [0.3127, 0.3290], dmax: 2.6,
    note: 'IEC 61966-2-1 primaries, D65.',
  },
  {
    id: 'adobe-rgb', name: 'Adobe RGB (1998)',
    red: [0.64, 0.33], green: [0.21, 0.71], blue: [0.15, 0.06],
    white: [0.3127, 0.3290], dmax: 2.6,
    note: 'Wider green than sRGB; the usual inkjet working space.',
  },
  {
    id: 'display-p3', name: 'Display P3',
    red: [0.680, 0.320], green: [0.265, 0.690], blue: [0.150, 0.060],
    white: [0.3127, 0.3290], dmax: 2.6,
    note: 'DCI-P3 primaries on a D65 white — modern displays.',
  },
  {
    id: 'gracol-cmyk', name: 'GRACoL coated (CMYK)',
    red: [0.5573, 0.3155], green: [0.2919, 0.5213], blue: [0.1878, 0.1622],
    white: [0.3457, 0.3585], dmax: 1.85,
    note: 'Solid overprints of GRACoL coated #1 on a D50 paper white.',
  },
  {
    id: 'fogra39-cmyk', name: 'FOGRA39 coated (CMYK)',
    red: [0.5525, 0.3097], green: [0.2971, 0.5158], blue: [0.1932, 0.1600],
    white: [0.3457, 0.3585], dmax: 1.75,
    note: 'Solid overprints of ISO coated v2 on a D50 paper white.',
  },
];

export function proofSpace(id: ProofState['space']): ProofSpace {
  return PROOF_SPACES.find((s) => s.id === id) ?? PROOF_SPACES[0];
}

export interface ProofMatrices {
  /** linear Rec.2020 -> the destination's linear RGB (white maps to white). */
  fwd: Float32Array;
  /** the destination's linear RGB -> linear sRGB for display. */
  back: Float32Array;
  /** Paper white in linear sRGB, scaled so its largest component is 1. */
  paperWhite: Float32Array;
  /** Paper black in linear sRGB (10^-dmax of the paper white). */
  paperBlack: Float32Array;
}

/**
 * Memo for the PER-SPACE MATHS. A ProofMatrices bundle is a pure function of
 * the space id — primaries, white and Dmax are frozen data — so this Map is
 * only a compute cache: it never decides which space is live, and every path
 * (canvas preview, the renderDisplay probe, one-shot and banded export, CPU
 * gamut markers) sharing the same bundle for a space is exactly what keeps the
 * three paths on the SAME matrices and paper values.
 *
 * The lifecycle of the ACTIVE proof parameters is bound to the current
 * ProofState by {@link ProofSession}; render paths must resolve through a
 * session instead of calling proofMatrices(proof.space) ad hoc.
 */
const proofCache = new Map<ProofState['space'], ProofMatrices>();

export function proofMatrices(id: ProofState['space']): ProofMatrices {
  const hit = proofCache.get(id);
  if (hit) return hit;
  const sp = proofSpace(id);
  const toXyz = rgbToXyz(sp.red, sp.green, sp.blue, sp.white);
  const fromXyz = inv3(toXyz);
  const wDest = xyzOfXy(sp.white);
  const wD65 = xyzOfXy([0.3127, 0.3290]);

  // Rec.2020 (D65) -> destination: adapt the white first so a neutral stays
  // neutral, then normalize the rows so (1,1,1) maps exactly to (1,1,1).
  const catTo = bradford(wD65, wDest);
  const t1 = new Float64Array(9);
  const fwd64 = new Float64Array(9);
  m3mul(t1 as Mat3, catTo as Mat3, XYZ_FROM_REC2020);
  m3mul(fwd64 as Mat3, fromXyz as Mat3, t1 as Mat3);
  rowNormalize(fwd64);

  const catBack = bradford(wDest, wD65);
  const t2 = new Float64Array(9);
  const back64 = new Float64Array(9);
  m3mul(t2 as Mat3, catBack as Mat3, toXyz as Mat3);
  m3mul(back64 as Mat3, SRGB_FROM_XYZ, t2 as Mat3);
  rowNormalize(back64);

  // Paper white/black for the simulation, in linear sRGB. The white keeps the
  // media's chromaticity (a warm coated stock reads warm) and is scaled to fit
  // the display; the black is that white at the data set's Dmax.
  const wSrgb = mulVec(SRGB_FROM_XYZ, wDest);
  const mx = Math.max(wSrgb[0], Math.max(wSrgb[1], wSrgb[2]), 1e-6);
  const paperWhite = new Float32Array([wSrgb[0] / mx, wSrgb[1] / mx, wSrgb[2] / mx]);
  const kBlack = Math.pow(10, -sp.dmax);
  const paperBlack = new Float32Array([
    paperWhite[0] * kBlack, paperWhite[1] * kBlack, paperWhite[2] * kBlack,
  ]);
  const out: ProofMatrices = {
    fwd: Float32Array.from(fwd64),
    back: Float32Array.from(back64),
    paperWhite,
    paperBlack,
  };
  proofCache.set(id, out);
  return out;
}

/** The inert proof state every path falls back to when proofing is off. */
export const PROOF_STATE_OFF: ProofState = { ...DEFAULT_EDIT_STATE.proof };

/**
 * The proof parameters of ONE render, resolved from the current ProofState.
 * `ProofSession.sync` fills and returns a reusable frame, so the render loop
 * reads these fields and uploads uniforms without allocating a matrix or a
 * parameter object per frame.
 */
export interface ProofFrame {
  /** False while proofing is off: callers must take the unproofed branch. */
  active: boolean;
  /** The bound space id; null while inactive. */
  space: ProofState['space'] | null;
  intent: ProofIntent;
  gamutWarning: boolean;
  simulatePaper: boolean;
  /** The current space's shared matrix/paper bundle; null while inactive. */
  matrices: ProofMatrices | null;
}

export function newProofFrame(): ProofFrame {
  return {
    active: false, space: null, intent: 'relative',
    gamutWarning: false, simulatePaper: false, matrices: null,
  };
}

/**
 * The state-bound proof binding.
 *
 * One session lives on the GPU pipeline and is shared by the canvas draw, the
 * `renderDisplay` preview probe, the one-shot export and every band of the
 * banded export, and by the CPU gamut-marker check. Preview, gamut markers
 * and export therefore resolve the SAME current matrices and paper white/black
 * instead of each path caching its own answer.
 *
 * Cache lifecycle is bound to the current proof STATE:
 *  - proof disabled -> the frame is inactive and releases its bundle
 *    reference; callers bind uProof = 0 and skip the proof branch entirely;
 *  - enabled in space X -> the frame binds X's immutable per-space bundle;
 *  - X switched to Y -> the next sync rebinds Y before the draw, so no X
 *    matrix, paper value or marker decision survives the switch;
 *  - toggled off then on -> the off transition cleared the binding, and the
 *    re-enable binds the CURRENT space (a rebuild through the memo), never a
 *    space captured earlier;
 *  - rapid switches -> synchronous sync calls converge on the last state; the
 *    frame always describes exactly the last selected space.
 *
 * `sync` mutates and returns the SAME ProofFrame on every call; the matrices
 * reference changes only when the enabled space changes, and the bundles
 * themselves are stable shared objects — the render loop never allocates a new
 * matrix object.
 */
export class ProofSession {
  private readonly frame: ProofFrame = newProofFrame();
  private signature = '';

  sync(proof: ProofState): ProofFrame {
    const sig = proof.enabled
      ? `on:${proof.space}:${proof.intent}:${proof.gamutWarning ? 1 : 0}:${proof.simulatePaper ? 1 : 0}`
      : 'off';
    if (sig === this.signature) return this.frame;
    this.signature = sig;
    const f = this.frame;
    f.intent = proof.intent;
    f.gamutWarning = proof.gamutWarning;
    f.simulatePaper = proof.simulatePaper;
    if (!proof.enabled) {
      // Lifecycle boundary: leaving the proof state releases the active
      // binding. The next enabled sync rebuilds from the current space.
      f.active = false;
      f.space = null;
      f.matrices = null;
      return f;
    }
    f.active = true;
    f.space = proof.space;
    f.matrices = proofMatrices(proof.space);
    return f;
  }

  /** Drop the bound signature (context rebuild, test reset); next sync rebinds. */
  invalidate(): void {
    this.signature = '';
  }
}

/** True when proofing changes nothing about the displayed image. */
export function proofIsInert(s: EditState): boolean {
  return !proofOf(s).enabled;
}

/** Gamut test against an explicit fwd matrix, with the shader's tolerance. */
function rgb2020OutOfGamut(fwd: Float32Array, rgb2020: readonly number[]): boolean {
  for (let r = 0; r < 3; r++) {
    const v = fwd[r * 3] * rgb2020[0] + fwd[r * 3 + 1] * rgb2020[1]
      + fwd[r * 3 + 2] * rgb2020[2];
    if (v < -1e-4 || v > 1 + 1e-4) return true;
  }
  return false;
}

/**
 * Is this linear Rec.2020 colour outside the proofed space? The same test the
 * display shader makes: any destination component below 0 or above 1.
 */
export function outOfGamut(id: ProofState['space'], rgb2020: readonly number[]): boolean {
  return rgb2020OutOfGamut(proofMatrices(id).fwd, rgb2020);
}

/**
 * Gamut-marker predicate for the SESSION'S CURRENT binding. Marker layers and
 * the verification harness call this after `session.sync(state)`, so markers
 * are judged with the live space's fwd matrix. After a space switch the marker
 * buffer must be cleared or recomputed from a fresh sync — the GPU shader does
 * exactly that per fragment on every frame from the freshly bound uniform.
 */
export function proofFrameOutOfGamut(frame: ProofFrame, rgb2020: readonly number[]): boolean {
  return frame.active && frame.matrices !== null
    && rgb2020OutOfGamut(frame.matrices.fwd, rgb2020);
}

/**
 * The ProofState an EXPORT renders through. The export shares the preview's
 * matrices and paper white/black exactly; only the gamut-warning PAINT is
 * suppressed in the file — the warning is a screen marker (the same category as
 * the clipping warning), not part of the proofed photograph. Returns the
 * caller's state object unchanged when the warning is off (no allocation on
 * the common path).
 */
export function exportProofOf(s: EditState): ProofState {
  const p = proofOf(s);
  return p.gamutWarning ? { ...p, gamutWarning: false } : p;
}

// ---------------------------------------------------------------------------
// Small matrix helpers (Float64, row-major)
// ---------------------------------------------------------------------------

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function xyzOfXy(xy: readonly [number, number]): Float64Array {
  const [x, y] = xy;
  return new Float64Array([x / y, 1, (1 - x - y) / y]);
}

function rgbToXyz(
  r: readonly [number, number], g: readonly [number, number],
  b: readonly [number, number], w: readonly [number, number],
): Float64Array {
  const m = new Float64Array([
    r[0] / r[1], g[0] / g[1], b[0] / b[1],
    1, 1, 1,
    (1 - r[0] - r[1]) / r[1], (1 - g[0] - g[1]) / g[1], (1 - b[0] - b[1]) / b[1],
  ]);
  const inv = inv3(m);
  const wx = xyzOfXy(w);
  const s = mulVec(inv, wx);
  const out = new Float64Array(9);
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) out[row * 3 + col] = m[row * 3 + col] * s[col];
  }
  return out;
}

function mulVec(m: Float64Array, v: Float64Array): Float64Array {
  return new Float64Array([
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ]);
}

function inv3(m: Float64Array): Float64Array {
  const a = m[0], b = m[1], c = m[2];
  const d = m[3], e = m[4], f = m[5];
  const g = m[6], h = m[7], i = m[8];
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  const s = Math.abs(det) < 1e-12 ? 0 : 1 / det;
  return new Float64Array([
    A * s, (c * h - b * i) * s, (b * f - c * e) * s,
    B * s, (a * i - c * g) * s, (c * d - a * f) * s,
    C * s, (b * g - a * h) * s, (a * e - b * d) * s,
  ]);
}

/** Bradford chromatic adaptation between two white points. */
function bradford(src: Float64Array, dst: Float64Array): Float64Array {
  const cs = mulVec(BRADFORD as unknown as Float64Array, src);
  const cd = mulVec(BRADFORD as unknown as Float64Array, dst);
  const scaled = new Float64Array(9);
  for (let r = 0; r < 3; r++) {
    const k = cd[r] / cs[r];
    scaled[r * 3] = BRADFORD[r * 3] * k;
    scaled[r * 3 + 1] = BRADFORD[r * 3 + 1] * k;
    scaled[r * 3 + 2] = BRADFORD[r * 3 + 2] * k;
  }
  const out = new Float64Array(9);
  m3mul(out as Mat3, BRADFORD_INV, scaled as Mat3);
  return out;
}

/** Force each row to sum to 1, so a neutral input stays exactly neutral. */
function rowNormalize(m: Float64Array): void {
  for (let r = 0; r < 3; r++) {
    const s = m[r * 3] + m[r * 3 + 1] + m[r * 3 + 2];
    if (Math.abs(s) < 1e-9) continue;
    m[r * 3] /= s;
    m[r * 3 + 1] /= s;
    m[r * 3 + 2] /= s;
  }
}
