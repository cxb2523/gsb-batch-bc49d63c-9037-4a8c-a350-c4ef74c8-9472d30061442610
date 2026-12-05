// Scan module — scanned-negative inversion by real film-stock curves.
// Contract: docs/product.md finding 8. Pure CPU math: no DOM, no GPU, no
// imports with side effects, so this file runs directly under node for the
// selftest (all type imports are structural, declared locally).
//
// Physics
// -------
// A developed negative is a set of dye (or silver) layers whose DENSITY is a
// monotone function of log exposure — exactly the characteristic curve the
// film module already stores per stock, D(logE). Digitising it (camera on a
// lightbox, or a flatbed) measures transmittance T of that film, and our
// decode delivers linear values v proportional to T:
//
//     v = k * T = k * 10^(-D)      =>      D = -log10(v) + log10(k)
//
// k is the unknown lamp/exposure constant. It is a pure ADDITIVE offset in the
// density domain, which is why every step below works on density differences
// and never needs to know k.
//
// The orange mask is NOT a colour cast to white-balance away: it is a set of
// coloured couplers coated into the film, so it contributes a FIXED density
// per layer, present at every exposure level (Status M base densities of the
// dataset stocks: R ~0.2, G ~0.65, B ~0.95). Because it is fixed, the correct
// removal is a SUBTRACTION in the density domain of the measured film base:
//
//     d_ch = (D_scan_ch - D_base_ch)          "density above base"
//
// (equivalently a division in the linear domain — which is what "white
// balance on the rebate" approximates. The difference is that a WB hack also
// rescales the channels' *slopes*, while a density subtraction leaves the
// per-layer gammas alone, which is what makes the next step valid.)
//
// d_ch is then run BACKWARDS through the stock's own characteristic curve,
// d = D_curve(logE) - Dmin_curve, giving relative log exposure per layer, and
//
//     linear = 0.18 * 10^logE
//
// puts middle grey at 0.18 in linear Rec.2020 — i.e. the same scene-referred
// convention a decoded RAW enters the pipeline with (docs/architecture.md).
//
// Why this beats per-channel auto levels
// --------------------------------------
// The three layers do not share a gamma (Portra 400: R 0.57, G 0.60, B 0.63 —
// a 10 % spread; every C-41 stock in the dataset has a similar spread, the
// blue-sensitive layer always steepest). An affine per-channel stretch can
// match the endpoints but cannot match a power law with three different
// exponents, so the neutral axis bows apart between the endpoints: shadows go
// one way, highlights the other. That is colour CROSSOVER, and it is why
// inverting with levels is "more art than science". Running the actual curves
// backwards removes the layer gamma differences by construction, because it
// uses the very function that created them.
//
// What this model deliberately does NOT include
// ----------------------------------------------
// Real colour negative film couples its layers: DIR (development-inhibitor-
// releasing) couplers let development in one layer restrain development in the
// others, which is how the film corrects the unwanted absorptions of its own
// dyes. The measurable consequence is that a layer's gamma under a SATURATED
// single-colour exposure is not the gamma it shows under a NEUTRAL exposure —
// the datasheet curves (and therefore our dataset) are the neutral-exposure
// ones. This module inverts each layer independently through its own curve, so
// it is exact on the neutral axis and on moderately saturated colour, and
// leaves a residual on strongly saturated colour that no closed-loop test can
// see (the forward model shares the assumption). It is a smaller error than
// the crossover it removes, and correcting it needs an interimage matrix that
// the stock dataset does not carry. See SOURCES.md, "Limitations".
//
// Everything here is deterministic and reversible: forwardScan() is the exact
// inverse operation and the selftest round-trips through both.

// ---------------------------------------------------------------------------
// Public types (structural: a film-module FilmStock satisfies ScanStock)
// ---------------------------------------------------------------------------

/**
 * How the film was digitised. This is not two code paths — it only changes
 * DEFAULTS, because the two inputs differ in exactly one physically relevant
 * way (see `recommendedOpts`):
 *  - 'camera': a RAW capture on a lightbox is linear in transmittance, so the
 *    measured density scale is true film density up to the additive lamp
 *    constant, which base subtraction removes. No range normalization needed.
 *  - 'flatbed': scanner software applies per-channel analog gain (an additive
 *    density offset — also removed by base subtraction) AND a tone curve /
 *    gamma of its own (1.8 or 2.2 depending on platform and settings), which
 *    is a MULTIPLIER on density and survives base subtraction. That unknown
 *    per-channel density scale is what density-range normalization estimates.
 */
export type ScanSourceType = 'camera' | 'flatbed';

/** Normalized (0..1) rectangle in the image, used to pick the film rebate. */
export interface ScanRect { x: number; y: number; w: number; h: number }

/** Structural subset of FilmStock (web/src/types.ts) this module needs. */
export interface ScanStock {
  id: string;
  name: string;
  type: 'color-negative' | 'color-slide' | 'bw-negative';
  /** [logE, absolute density] control points, ascending logE. */
  curveR: readonly (readonly [number, number])[];
  curveG: readonly (readonly [number, number])[];
  curveB: readonly (readonly [number, number])[];
}

export interface ScanAnalyzeOpts {
  /** Explicit rebate/unexposed-edge selection; preferred when present. */
  baseRect?: ScanRect | null;
  sourceType?: ScanSourceType;
  /** Fraction of pixels allowed below the estimated base density. */
  basePercentile?: number;
  /** Fraction of pixels allowed above the estimated maximum density. */
  topPercentile?: number;
}

export interface ScanAnalysis {
  /** Per-channel film-base density in the scan's own density units. */
  baseDensity: [number, number, number];
  /** The same base as a linear scan value (10^-D), for UI readouts. */
  baseLinear: [number, number, number];
  /** Per-channel (max density - base density) over the sampled frame. */
  densityRange: [number, number, number];
  /** Per-channel maximum density (the darkest place on the negative). */
  maxDensity: [number, number, number];
  /** 0..1, how much the base measurement can be trusted (see confidence()). */
  confidence: number;
  method: 'rect' | 'percentile';
  sourceType: ScanSourceType;
  /** Pixels actually sampled (subsampling is deterministic). */
  sampleCount: number;
  /** Fraction of sampled pixels clipped at either end of the scan's range. */
  clippedFraction: number;
  /** Rect method: max per-channel density SD inside the rect. Else 0. */
  baseSpread: number;
  /** Fraction of pixels sitting within PLATEAU_D of the estimated base. */
  plateauFraction: number;
  /**
   * 0..1: how ISOLATED that plateau is from the rest of the frame. A clear
   * rebate is a spike at base density with a gap above it; a deep shadow is
   * continuous with the image tones. Only the isolated case proves the
   * measurement found real film base.
   */
  baseSeparation: number;
}

export interface ScanInvertOpts {
  /** Resolved stock curves; null falls back to GENERIC_C41 / GENERIC_BW. */
  stock: ScanStock | null;
  /** Treat the scan as B&W (single density record). Default: from stock.type. */
  monochrome?: boolean;
  /** Estimate the scanner's unknown per-channel density scale. */
  normalizeRange?: boolean;
  /**
   * Take the SHAPE of the orange mask (the base density DIFFERENCES between
   * the layers) from the stock's datasheet instead of measuring all three
   * channels independently. Defaults to true for a percentile analysis and
   * false for a picked rebate — see maskAnchoredBase() for why.
   */
  maskFromStock?: boolean;
  /** Exposure trim in stops applied to the reconstructed scene. */
  exposureEv?: number;
  /** Contrast trim, -100..100 (a printing grade: gamma on log exposure). */
  contrast?: number;
}

// ---------------------------------------------------------------------------
// Constants (every one with the physics that sets it)
// ---------------------------------------------------------------------------

/** Middle grey in the pipeline's linear domain — matches web/src/film. */
export const SCAN_MID_GREY = 0.18;

/**
 * Transmittance floor. 1e-6 is density 6.0; the densest film in the dataset
 * reaches D 3.9, so nothing real is clipped — it only keeps log10(0) finite.
 */
const T_EPS = 1e-6;

/**
 * Output ceiling in the scene-referred linear domain: +6.5 stops over middle
 * grey. A negative's shoulder has long since compressed anything brighter, so
 * values above this only come from the clear rebate leaking into the frame.
 */
const OUT_MAX = 16;

const LN10 = Math.LN10;
const INV_LN10 = 1 / Math.LN10;
const LOG10_2 = Math.log10(2);

/** Density histogram covers -1.5..6.5 D; 4096 bins = 0.00195 D resolution. */
const HIST_MIN = -1.5;
const HIST_MAX = 6.5;
const HIST_BINS = 4096;
const HIST_SCALE = HIST_BINS / (HIST_MAX - HIST_MIN);

/** Default percentiles: 0.2 % of pixels are dust, hot pixels and sprockets. */
const DEF_BASE_PCT = 0.002;
const DEF_TOP_PCT = 0.002;

/** Analysis subsamples to at most this many pixels (deterministic stride). */
const MAX_SAMPLES = 1 << 21; // 2 097 152

/**
 * Reference density range for a normally exposed C-41 frame: a ~5 stop scene
 * is 1.5 logE, times an average layer gamma of 0.6, is 0.9 D. Frames whose
 * measured range is far below that carry little information about where the
 * base is, so confidence falls off proportionally.
 */
const REF_RANGE = 0.9;

/**
 * A genuine clear rebate (or a large specular/unexposed area) shows up as a
 * spike of pixels within a few hundredths of a density of the minimum. 0.04 D
 * is ~1 % transmittance — inside scanner noise, outside real scene detail.
 */
const PLATEAU_D = 0.04;
/** 1 % of the frame at base density is enough to call it a real plateau. */
const PLATEAU_REF = 0.01;
/**
 * The band just above the plateau, used to tell a rebate from a deep shadow:
 * a rebate is followed by a gap (nothing on the film is slightly denser than
 * clear base), a shadow ramp is not. Band = (base+PLATEAU_D, base+4*PLATEAU_D].
 */
const GAP_D = 4 * PLATEAU_D;

/**
 * Confidence shape for the percentile method. Density range GATES the whole
 * estimate — a frame with no range (a blank scan, a completely fogged frame)
 * contains no information about where its base is, however uniform it looks —
 * and an isolated plateau then earns the rest.
 */
const CONF_NO_PLATEAU = 0.6;
/** A percentile estimate is never as good as a picked rebate. */
const PERCENTILE_CAP = 0.85;
/** A picked rebate starts here and earns the rest through its uniformity. */
const RECT_FLOOR = 0.55;
const RECT_UNIFORM_GAIN = 0.35;
/** Density SD inside a real rebate selection: a few hundredths at most. */
const RECT_SD_REF = 0.05;

/** Clipping thresholds in the scan's linear domain. */
const CLIP_HIGH = 0.999;
const CLIP_LOW = 4 * T_EPS;

/** Inverse-curve table: 4096 entries uniform in density above base. */
const INV_N = 4096;
/** Bisection depth: 8 logE of range to < 1e-7. */
const BISECT_ITERS = 28;
/**
 * Extrapolation slope floor (D per logE). The extreme toe of a real curve is
 * nearly flat (0.008 D/logE for Portra below logE -2.2); extrapolating with
 * that would send noise below the base to logE -100. 0.05 keeps the inverse
 * finite and monotone; everything down there lands within a stop of black.
 */
const MIN_SLOPE = 0.05;

/** Range normalization ignores channels with less range than this (no info). */
const MIN_RANGE_FOR_NORM = 0.2;
/** ...and never rescales density by more than this (a measurement, not magic). */
const NORM_SCALE_MIN = 0.5;
const NORM_SCALE_MAX = 2;

/** Gamma is read off the straight-line section, logE -0.5 .. +1.0. */
const GAMMA_LO = -0.5;
const GAMMA_HI = 1;

/** Contrast trim: +-100 UI units is +-50 % gamma on log exposure. */
const CONTRAST_RANGE = 0.5;

/** Auto-levels baseline: density span it assumes a negative covers (logE). */
const AUTOLEVELS_SPAN = 4;

// ---------------------------------------------------------------------------
// Generic fallback stocks
// ---------------------------------------------------------------------------
// Derived from the film module's own dataset by averaging density-above-base
// at every shared control point: the C-41 curve is the mean of all 18 layer
// curves of the six colour-negative stocks (Portra 400/160, Ektar 100,
// Gold 200, Superia 400, CineStill 800T), the B&W curve the mean of the seven
// B&W stocks. Mean gamma 0.60 (C-41) and 0.64 (B&W). Using the mean means a
// generic inversion neither corrects nor injects per-layer crossover — the
// honest thing to do when the stock is unknown. See SOURCES.md.

const GENERIC_C41_CURVE: readonly (readonly [number, number])[] = [
  [-4, 0], [-2.2, 0.015], [-1.5, 0.0563], [-1, 0.1621], [-0.5, 0.4727],
  [0, 0.7832], [1, 1.4043], [2, 1.9901], [3, 2.3918], [4, 2.5611],
];

const GENERIC_BW_CURVE: readonly (readonly [number, number])[] = [
  [-4, 0], [-2.2, 0.015], [-1.5, 0.0573], [-1, 0.1644], [-0.5, 0.4866],
  [0, 0.8087], [1, 1.453], [2, 2.06], [3, 2.4703], [4, 2.6474],
];

export const GENERIC_C41: ScanStock = {
  id: 'generic-c41',
  name: 'Generic C-41',
  type: 'color-negative',
  curveR: GENERIC_C41_CURVE,
  curveG: GENERIC_C41_CURVE,
  curveB: GENERIC_C41_CURVE,
};

export const GENERIC_BW: ScanStock = {
  id: 'generic-bw',
  name: 'Generic B&W',
  type: 'bw-negative',
  curveR: GENERIC_BW_CURVE,
  curveG: GENERIC_BW_CURVE,
  curveB: GENERIC_BW_CURVE,
};

/**
 * True for stocks this module can invert: negatives only, never reversal (a
 * slide is already a positive — there is nothing to invert and no mask to
 * remove). Written as a type guard so a caller filtering the film module's
 * FILM_STOCKS gets a list that satisfies ScanStock without a cast.
 */
export function isInvertibleStock<T extends { type: string }>(
  s: T,
): s is T & { type: 'color-negative' | 'bw-negative' } {
  return s.type === 'color-negative' || s.type === 'bw-negative';
}

// ---------------------------------------------------------------------------
// Monotone cubic interpolation (Fritsch-Carlson / PCHIP)
// ---------------------------------------------------------------------------
// Identical algorithm to web/src/film/index.ts, deliberately: the inverse is
// only exact if it inverts the same interpolant the forward model uses. It is
// duplicated rather than imported because this file must stay dependency-free
// to run under node (extensionless specifiers do not resolve there).

interface MonotoneCubic { xs: Float64Array; ys: Float64Array; ms: Float64Array }

function cubicBuild(pts: readonly (readonly [number, number])[]): MonotoneCubic {
  const n = pts.length;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) { xs[i] = pts[i][0]; ys[i] = pts[i][1]; }
  const h = new Float64Array(n - 1);
  const d = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    h[i] = xs[i + 1] - xs[i];
    d[i] = (ys[i + 1] - ys[i]) / h[i];
  }
  const ms = new Float64Array(n);
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] === 0 || d[i] === 0 || d[i - 1] * d[i] < 0) {
      ms[i] = 0;
    } else {
      const w1 = 2 * h[i] + h[i - 1];
      const w2 = h[i] + 2 * h[i - 1];
      ms[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
  }
  const endTangent = (dEdge: number, dNext: number, hEdge: number, hNext: number): number => {
    let m = ((2 * hEdge + hNext) * dEdge - hEdge * dNext) / (hEdge + hNext);
    if (m * dEdge <= 0) m = 0;
    else if (dEdge * dNext < 0 && Math.abs(m) > 3 * Math.abs(dEdge)) m = 3 * dEdge;
    return m;
  };
  ms[0] = n > 2 ? endTangent(d[0], d[1], h[0], h[1]) : d[0];
  ms[n - 1] = n > 2 ? endTangent(d[n - 2], d[n - 3], h[n - 2], h[n - 3]) : d[n - 2];
  return { xs, ys, ms };
}

function cubicEval(c: MonotoneCubic, x: number): number {
  const { xs, ys, ms } = c;
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid; else hi = mid;
  }
  const h = xs[lo + 1] - xs[lo];
  const t = (x - xs[lo]) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * ys[lo]
    + (t3 - 2 * t2 + t) * h * ms[lo]
    + (-2 * t3 + 3 * t2) * ys[lo + 1]
    + (t3 - t2) * h * ms[lo + 1];
}

const clamp = (v: number, lo: number, hi: number): number =>
  (v < lo ? lo : v > hi ? hi : v);

/** NaN-safe density of a linear scan value. */
function densityOf(v: number): number {
  return -Math.log(v > T_EPS ? v : T_EPS) * INV_LN10;
}

// ---------------------------------------------------------------------------
// Forward and inverse characteristic curves
// ---------------------------------------------------------------------------

/** A stock layer curve as density ABOVE BASE, plus its inverse. */
export interface ScanCurve {
  /** Forward: density above base at a relative log exposure. */
  density(logE: number): number;
  /** Inverse: relative log exposure at a density above base. */
  logE(d: number): number;
  /** Average gradient over the straight-line section (the layer's gamma). */
  gamma: number;
  /** Density above base at the curve's last control point. */
  dMax: number;
  /** logE of the first / last control point. */
  logEMin: number;
  logEMax: number;
}

/**
 * Build the forward + inverse pair for one layer. The inverse is a table
 * uniform in density with entries solved by bisection on the same monotone
 * interpolant, so it is the true inverse to 1e-7 logE at the sample points;
 * between them linear interpolation is used, whose error is second order in
 * the (fine) density step. Outside the curve's density range the inverse
 * extrapolates linearly with the end slope — the curve simply has no data
 * there, and clipping instead would flatten highlights and shadows, the exact
 * failure mode that makes levels-based inversion look plastic.
 */
export function buildScanCurve(
  pts: readonly (readonly [number, number])[],
): ScanCurve {
  const cubic = cubicBuild(pts);
  const n = cubic.xs.length;
  const logEMin = cubic.xs[0];
  const logEMax = cubic.xs[n - 1];
  const dBase = cubic.ys[0];
  const density = (logE: number): number => cubicEval(cubic, logE) - dBase;
  const dMax = cubic.ys[n - 1] - dBase;

  // Inverse table over [0, dMax], sampled uniformly in u = sqrt(d / dMax)
  // rather than in d. The toe is where the inverse is ill-conditioned (Portra
  // gains 0.015 D over the 1.8 logE below -2.2, so density resolution there
  // buys 100x less exposure resolution than on the straight line); the square
  // root spends table entries quadratically more densely exactly there, at the
  // cost of 2x coarser sampling near Dmax where the curve is a straight line
  // and linear interpolation is already exact to 1e-5 logE.
  const table = new Float64Array(INV_N);
  table[0] = logEMin;
  table[INV_N - 1] = logEMax;
  for (let i = 1; i < INV_N - 1; i++) {
    const u = i / (INV_N - 1);
    const target = dMax * u * u;
    let lo = logEMin;
    let hi = logEMax;
    for (let k = 0; k < BISECT_ITERS; k++) {
      const mid = 0.5 * (lo + hi);
      if (density(mid) < target) lo = mid; else hi = mid;
    }
    table[i] = 0.5 * (lo + hi);
  }

  // End slopes for extrapolation (D per logE), measured over the outermost
  // 2 % of the table so a single flat sample cannot produce a vertical
  // inverse.
  const k = Math.max(1, Math.round(INV_N * 0.02));
  const uK = k / (INV_N - 1);
  const dK = dMax * uK * uK;
  const uL = (INV_N - 1 - k) / (INV_N - 1);
  const dL = dMax * uL * uL;
  const slopeLo = Math.max(MIN_SLOPE, dK / (table[k] - table[0]));
  const slopeHi = Math.max(MIN_SLOPE, (dMax - dL) / (table[INV_N - 1] - table[INV_N - 1 - k]));

  const invDMax = 1 / dMax;
  const logE = (d: number): number => {
    // NaN-safe throughout: a NaN density lands on the first table entry rather
    // than poisoning the output buffer.
    if (!(d > 0)) return logEMin + (d < 0 ? d : 0) / slopeLo;
    if (d >= dMax) return logEMax + (d - dMax) / slopeHi;
    const t = Math.sqrt(d * invDMax) * (INV_N - 1);
    const i = Math.min(INV_N - 2, t | 0);
    const f = t - i;
    return table[i] + (table[i + 1] - table[i]) * f;
  };

  const gamma = (density(GAMMA_HI) - density(GAMMA_LO)) / (GAMMA_HI - GAMMA_LO);
  return { density, logE, gamma, dMax, logEMin, logEMax };
}

/** Layer gamma of a stock's curve without building the inverse table. */
export function curveGamma(
  pts: readonly (readonly [number, number])[],
): number {
  const c = cubicBuild(pts);
  return (cubicEval(c, GAMMA_HI) - cubicEval(c, GAMMA_LO)) / (GAMMA_HI - GAMMA_LO);
}

type CurvePts = readonly (readonly [number, number])[];

function stockCurves(stock: ScanStock): [CurvePts, CurvePts, CurvePts] {
  return [stock.curveR, stock.curveG, stock.curveB];
}

/** The generic stock that stands in for `stock` when it is unknown. */
export function genericFor(stock: ScanStock | null): ScanStock {
  return stock && stock.type === 'bw-negative' ? GENERIC_BW : GENERIC_C41;
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

interface Sampling { x0: number; y0: number; x1: number; y1: number; stride: number }

function samplingFor(w: number, h: number, rect: ScanRect | null): Sampling {
  let x0 = 0;
  let y0 = 0;
  let x1 = w;
  let y1 = h;
  if (rect) {
    x0 = clamp(Math.floor(rect.x * w), 0, Math.max(0, w - 1));
    y0 = clamp(Math.floor(rect.y * h), 0, Math.max(0, h - 1));
    x1 = clamp(Math.ceil((rect.x + rect.w) * w), x0 + 1, w);
    y1 = clamp(Math.ceil((rect.y + rect.h) * h), y0 + 1, h);
  }
  const n = Math.max(1, (x1 - x0) * (y1 - y0));
  // One deterministic stride in both axes so the sample grid is stable
  // regardless of image size (no PRNG, no scan order dependence).
  const stride = Math.max(1, Math.ceil(Math.sqrt(n / MAX_SAMPLES)));
  return { x0, y0, x1, y1, stride };
}

/** Percentile from a cumulative histogram, interpolated inside the bin. */
function histPercentile(hist: Uint32Array, total: number, frac: number): number {
  if (total <= 0) return 0;
  const target = frac * total;
  let acc = 0;
  for (let i = 0; i < HIST_BINS; i++) {
    const c = hist[i];
    if (acc + c >= target) {
      const within = c > 0 ? (target - acc) / c : 0;
      return HIST_MIN + (i + within) / HIST_SCALE;
    }
    acc += c;
  }
  return HIST_MAX;
}

/**
 * Measure the film base and the frame's density range.
 *
 * Preferred method: an explicit rectangle on the rebate / an unexposed frame
 * edge — the mean density there IS the base, and its spread tells us how
 * trustworthy the pick was.
 *
 * Otherwise: the base is estimated as the per-channel MINIMUM-density
 * percentile of the frame. Base+fog (Dmin) is by definition the least dense
 * state the emulsion can be in, so on a negative the film base is the
 * BRIGHTEST thing in the scan; within an image-only crop the estimate lands on
 * the deepest shadow instead, which sits a few hundredths of a density above
 * true base (0.015 D at logE -2.2 for the dataset stocks) and biases the
 * result slightly dark rather than colour-shifting it.
 */
export function analyzeScan(
  pixels: Float32Array, w: number, h: number, opts: ScanAnalyzeOpts = {},
): ScanAnalysis {
  const sourceType = opts.sourceType ?? 'camera';
  const basePct = clamp(opts.basePercentile ?? DEF_BASE_PCT, 0, 0.25);
  const topPct = clamp(opts.topPercentile ?? DEF_TOP_PCT, 0, 0.25);
  const empty = w <= 0 || h <= 0 || pixels.length < w * h * 4;

  // Whole-frame statistics always come from the whole frame; the rect (when
  // given) is only used for the base.
  const full = samplingFor(w, h, null);
  const hists = [
    new Uint32Array(HIST_BINS), new Uint32Array(HIST_BINS), new Uint32Array(HIST_BINS),
  ];
  let count = 0;
  let clipped = 0;
  if (!empty) {
    for (let y = full.y0; y < full.y1; y += full.stride) {
      const row = y * w;
      for (let x = full.x0; x < full.x1; x += full.stride) {
        const p = (row + x) * 4;
        const r = pixels[p];
        const g = pixels[p + 1];
        const b = pixels[p + 2];
        if (r >= CLIP_HIGH || g >= CLIP_HIGH || b >= CLIP_HIGH
          || r <= CLIP_LOW || g <= CLIP_LOW || b <= CLIP_LOW) clipped++;
        for (let c = 0; c < 3; c++) {
          const d = densityOf(pixels[p + c]);
          const bin = clamp(Math.floor((d - HIST_MIN) * HIST_SCALE), 0, HIST_BINS - 1);
          hists[c][bin]++;
        }
        count++;
      }
    }
  }

  const frameLow: [number, number, number] = [0, 0, 0];
  const maxDensity: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    frameLow[c] = histPercentile(hists[c], count, basePct);
    maxDensity[c] = histPercentile(hists[c], count, 1 - topPct);
  }

  // -- base from an explicit rect -------------------------------------------
  let method: 'rect' | 'percentile' = 'percentile';
  const baseDensity: [number, number, number] = [frameLow[0], frameLow[1], frameLow[2]];
  let baseSpread = 0;
  let rectCount = 0;
  if (!empty && opts.baseRect) {
    const s = samplingFor(w, h, opts.baseRect);
    const sum = [0, 0, 0];
    const sum2 = [0, 0, 0];
    for (let y = s.y0; y < s.y1; y += s.stride) {
      const row = y * w;
      for (let x = s.x0; x < s.x1; x += s.stride) {
        const p = (row + x) * 4;
        for (let c = 0; c < 3; c++) {
          const d = densityOf(pixels[p + c]);
          sum[c] += d;
          sum2[c] += d * d;
        }
        rectCount++;
      }
    }
    // A handful of pixels is a mis-click, not a measurement.
    if (rectCount >= 16) {
      method = 'rect';
      for (let c = 0; c < 3; c++) {
        const mean = sum[c] / rectCount;
        const varc = Math.max(0, sum2[c] / rectCount - mean * mean);
        baseDensity[c] = mean;
        baseSpread = Math.max(baseSpread, Math.sqrt(varc));
      }
    }
  }

  // -- plateau fraction and its isolation ------------------------------------
  let plateau = 0;
  let separation = 0;
  if (count > 0) {
    const binOf = (d: number): number =>
      clamp(Math.floor((d - HIST_MIN) * HIST_SCALE), 0, HIST_BINS - 1);
    const lo = binOf(baseDensity[1] - PLATEAU_D);
    const hi = binOf(baseDensity[1] + PLATEAU_D);
    const gapHi = binOf(baseDensity[1] + GAP_D);
    let acc = 0;
    for (let i = lo; i <= hi; i++) acc += hists[1][i];
    let gap = 0;
    for (let i = hi + 1; i <= gapHi; i++) gap += hists[1][i];
    plateau = acc / count;
    // Isolated spike (gap << plateau) -> 1; continuous shadow ramp -> 0.
    separation = acc > 0 ? clamp(1 - gap / acc, 0, 1) : 0;
  }

  const densityRange: [number, number, number] = [
    maxDensity[0] - baseDensity[0],
    maxDensity[1] - baseDensity[1],
    maxDensity[2] - baseDensity[2],
  ];
  const clippedFraction = count > 0 ? clipped / count : 1;

  // -- confidence ------------------------------------------------------------
  const rangeTerm = clamp(densityRange[1] / REF_RANGE, 0, 1);
  // A plateau only counts as evidence of film base when it is isolated.
  const plateauTerm = clamp(plateau / PLATEAU_REF, 0, 1) * separation;
  const clipTerm = clamp(1 - clippedFraction, 0, 1);
  let confidence: number;
  if (empty || count === 0) {
    confidence = 0;
  } else if (method === 'rect') {
    const uniform = clamp(1 - baseSpread / RECT_SD_REF, 0, 1);
    confidence = (RECT_FLOOR + RECT_UNIFORM_GAIN * uniform) * clipTerm;
  } else {
    confidence = PERCENTILE_CAP * rangeTerm * clipTerm
      * (CONF_NO_PLATEAU + (1 - CONF_NO_PLATEAU) * plateauTerm);
  }

  return {
    baseDensity,
    baseLinear: [
      Math.pow(10, -baseDensity[0]),
      Math.pow(10, -baseDensity[1]),
      Math.pow(10, -baseDensity[2]),
    ],
    densityRange,
    maxDensity,
    confidence: clamp(confidence, 0, 1),
    method,
    sourceType,
    sampleCount: method === 'rect' ? rectCount : count,
    clippedFraction,
    baseSpread,
    plateauFraction: plateau,
    baseSeparation: separation,
  };
}

// ---------------------------------------------------------------------------
// Inversion
// ---------------------------------------------------------------------------

/**
 * Per-channel density scale that makes the measured channel ranges sit in the
 * stock's own gamma ratio. The scanner's per-channel analog gain is an
 * additive density offset (already removed by base subtraction); its tone
 * curve is a multiplier on density and is not. Since the layer gamma ratio
 * gR:gG:gB is a fixed property of the stock, any deviation of the measured
 * range ratio from it is the scanner's, not the film's. Green is the
 * reference (it carries most of the luminance) and is never rescaled.
 *
 * LIMITATION, measured in the selftest: this reads the frame's per-channel
 * density RANGE, so it assumes the brightest and darkest points of the scene
 * are roughly neutral (the same grey-world class of assumption auto levels
 * makes). On a frame whose extremes are strongly coloured it estimates the
 * wrong scale and makes things worse — which is why it is off by default for
 * camera scans (which need no scale at all), on by default for flatbeds, and
 * always a switch the user can see and turn off. Base subtraction and curve
 * inversion themselves remain scene-independent.
 */
function normalizationScales(
  analysis: ScanAnalysis, gammas: [number, number, number],
): [number, number, number] {
  const out: [number, number, number] = [1, 1, 1];
  const rg = analysis.densityRange[1];
  if (!(rg > MIN_RANGE_FOR_NORM) || !(gammas[1] > 0)) return out;
  for (let c = 0; c < 3; c++) {
    if (c === 1) continue;
    const rc = analysis.densityRange[c];
    if (!(rc > MIN_RANGE_FOR_NORM) || !(gammas[c] > 0)) continue;
    const want = (gammas[c] / gammas[1]) * rg; // range this channel should have
    out[c] = clamp(want / rc, NORM_SCALE_MIN, NORM_SCALE_MAX);
  }
  return out;
}

/**
 * Base densities to actually subtract, given the analysis and the stock.
 *
 * A percentile estimate measures each channel independently, so it inherits
 * the COLOUR of whatever the darkest thing in the frame was: if the deepest
 * shadow is blue, the red record's minimum sits further above true base than
 * the blue record's, and that difference becomes a colour error no amount of
 * curve work can undo. But the differences between the three base densities
 * are not a property of the scene at all — they are the coloured couplers,
 * i.e. a datasheet constant of the stock. So we measure ONE number from the
 * frame and take the mask shape from the film:
 *
 *   base_c = anchor + (Dmin_c - Dmin_G)      (Dmin from the stock's curves)
 *
 * The anchor is the smallest of the three channel-corrected estimates, because
 * the percentile estimate can only ever be too DENSE (it is a minimum over
 * pixels of something that is base + a non-negative exposure term), so the
 * least of them is the closest to the truth.
 *
 * A picked rebate needs none of this: it is a direct measurement of all three
 * base densities on actual unexposed film, including whatever fog this roll
 * developed, which beats any datasheet.
 */
export function maskAnchoredBase(
  analysis: ScanAnalysis, stock: ScanStock,
): [number, number, number] {
  const pts = stockCurves(stock);
  const dmin = [pts[0][0][1], pts[1][0][1], pts[2][0][1]];
  const m = analysis.baseDensity;
  let anchor = Infinity;
  for (let c = 0; c < 3; c++) anchor = Math.min(anchor, m[c] - (dmin[c] - dmin[1]));
  if (!Number.isFinite(anchor)) return [m[0], m[1], m[2]];
  return [
    anchor + (dmin[0] - dmin[1]),
    anchor,
    anchor + (dmin[2] - dmin[1]),
  ];
}

/**
 * Invert a scanned negative into scene-referred linear Rec.2020.
 *
 * Steps, in order (see the module header for the physics):
 *   1. scan value -> density
 *   2. subtract the measured per-channel film base (removes the orange mask
 *      AND the unknown lamp/exposure constant in one operation)
 *   3. optional per-channel density scale (unknown scanner gamma)
 *   4. density above base -> relative log exposure through the stock's own
 *      characteristic curve, run backwards
 *   5. contrast (gamma on log exposure) and exposure trims
 *   6. linear = 0.18 * 10^logE, the same scene-referred convention a decoded
 *      RAW enters the pipeline with.
 *
 * Output is a new RGBA Float32Array with alpha 1; the input is not modified.
 */
export function invertScan(
  pixels: Float32Array, w: number, h: number,
  analysis: ScanAnalysis, opts: ScanInvertOpts,
): Float32Array {
  const n = Math.max(0, w * h);
  const out = new Float32Array(n * 4);
  const stock = opts.stock && isInvertibleStock(opts.stock)
    ? opts.stock : genericFor(opts.stock);
  const mono = opts.monochrome ?? stock.type === 'bw-negative';
  const curvePts = stockCurves(stock);
  const curves = mono
    ? [buildScanCurve(curvePts[0])]
    : [
      buildScanCurve(curvePts[0]),
      buildScanCurve(curvePts[1]),
      buildScanCurve(curvePts[2]),
    ];

  // Range normalization is meaningless for a monochrome record (its three
  // scan channels are the same silver image), so it is colour-only.
  const scales: [number, number, number] = (!mono && opts.normalizeRange)
    ? normalizationScales(analysis, [curves[0].gamma, curves[1].gamma, curves[2].gamma])
    : [1, 1, 1];

  const gammaTrim = 1 + clamp(opts.contrast ?? 0, -100, 100) / 100 * CONTRAST_RANGE;
  const evTrim = clamp(opts.exposureEv ?? 0, -8, 8);
  const useMask = opts.maskFromStock ?? analysis.method === 'percentile';
  const base = (!mono && useMask)
    ? maskAnchoredBase(analysis, stock) : analysis.baseDensity;
  const b0 = base[0];
  const b1 = base[1];
  const b2 = base[2];

  if (pixels.length < n * 4) return out;

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    if (mono) {
      // A B&W negative is one silver image; averaging the three measured
      // records is the maximum-likelihood estimate of its density and cuts
      // scanner noise by sqrt(3). The result is neutral by construction.
      const d = ((densityOf(pixels[p]) - b0)
        + (densityOf(pixels[p + 1]) - b1)
        + (densityOf(pixels[p + 2]) - b2)) / 3;
      const logE = curves[0].logE(d) * gammaTrim + evTrim * LOG10_2;
      const v = clamp(SCAN_MID_GREY * Math.exp(logE * LN10), 0, OUT_MAX);
      out[p] = v; out[p + 1] = v; out[p + 2] = v;
    } else {
      const dr = (densityOf(pixels[p]) - b0) * scales[0];
      const dg = (densityOf(pixels[p + 1]) - b1) * scales[1];
      const db = (densityOf(pixels[p + 2]) - b2) * scales[2];
      const er = curves[0].logE(dr) * gammaTrim + evTrim * LOG10_2;
      const eg = curves[1].logE(dg) * gammaTrim + evTrim * LOG10_2;
      const eb = curves[2].logE(db) * gammaTrim + evTrim * LOG10_2;
      out[p] = clamp(SCAN_MID_GREY * Math.exp(er * LN10), 0, OUT_MAX);
      out[p + 1] = clamp(SCAN_MID_GREY * Math.exp(eg * LN10), 0, OUT_MAX);
      out[p + 2] = clamp(SCAN_MID_GREY * Math.exp(eb * LN10), 0, OUT_MAX);
    }
    out[p + 3] = 1;
  }
  return out;
}

/** Density scales invertScan() would apply — exposed so the UI can show them. */
export function inversionScales(
  analysis: ScanAnalysis, opts: ScanInvertOpts,
): [number, number, number] {
  const stock = opts.stock && isInvertibleStock(opts.stock)
    ? opts.stock : genericFor(opts.stock);
  const mono = opts.monochrome ?? stock.type === 'bw-negative';
  if (mono || !opts.normalizeRange) return [1, 1, 1];
  const pts = stockCurves(stock);
  return normalizationScales(analysis, [
    curveGamma(pts[0]), curveGamma(pts[1]), curveGamma(pts[2]),
  ]);
}

// ---------------------------------------------------------------------------
// Forward model (the exact inverse; used by the selftest and for reversibility)
// ---------------------------------------------------------------------------

export interface ScanForwardOpts {
  stock: ScanStock;
  /** Lamp / scanner exposure constant: scan = lamp * transmittance. */
  lamp?: number;
  /** Per-channel density multiplier — a scanner tone curve. Default [1,1,1]. */
  densityScale?: [number, number, number];
  /** Extra base density per channel (fog, a denser base than the dataset's). */
  baseOffset?: [number, number, number];
  monochrome?: boolean;
}

/**
 * Expose a scene-referred linear positive onto a stock and digitise it:
 * the exact operation invertScan() undoes. `pixels` are linear Rec.2020 RGBA
 * with middle grey at 0.18.
 */
export function forwardScan(
  pixels: Float32Array, w: number, h: number, opts: ScanForwardOpts,
): Float32Array {
  const n = Math.max(0, w * h);
  const out = new Float32Array(n * 4);
  const lamp = opts.lamp ?? 1;
  const ds = opts.densityScale ?? [1, 1, 1];
  const bo = opts.baseOffset ?? [0, 0, 0];
  const mono = opts.monochrome ?? opts.stock.type === 'bw-negative';
  const pts = stockCurves(opts.stock);
  const curves = [
    buildScanCurve(pts[0]), buildScanCurve(pts[1]), buildScanCurve(pts[2]),
  ];
  // Absolute base densities of the stock (what the scan actually measures on
  // the rebate): the first control point of each layer curve.
  const absBase = [pts[0][0][1], pts[1][0][1], pts[2][0][1]];
  if (pixels.length < n * 4) return out;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    for (let c = 0; c < 3; c++) {
      const src = mono
        // A B&W negative records one exposure; use the green record of the
        // positive as the scene luminance stand-in (the selftest feeds
        // neutral or already-weighted values).
        ? pixels[p + 1] : pixels[p + c];
      const v = src > 0 ? src : 0;
      const logE = Math.log(Math.max(v, 1e-9) / SCAN_MID_GREY) * INV_LN10;
      const cur = mono ? curves[0] : curves[c];
      const d = (cur.density(logE) + bo[c]) * ds[c] + absBase[c];
      out[p + c] = lamp * Math.exp(-d * LN10);
    }
    out[p + 3] = 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Baseline: per-channel auto levels (what everything else does)
// ---------------------------------------------------------------------------

export type AutoLevelsMode = 'linear' | 'density';

export interface AutoLevelsOpts {
  /**
   * 'linear'  — invert and stretch each channel affinely between its own
   *             black and white point (Photoshop "Invert + Auto Levels", the
   *             classic recipe).
   * 'density' — normalize each channel between its own min and max DENSITY,
   *             i.e. per-channel gamma balance ("density balance"), the better
   *             naive method. Neither knows the stock.
   */
  mode?: AutoLevelsMode;
  percentile?: number;
}

/**
 * The comparison baseline, implemented honestly so the crossover claim is a
 * measurement and not an assertion. Output convention matches invertScan():
 * linear, middle grey at 0.18.
 */
export function invertAutoLevels(
  pixels: Float32Array, w: number, h: number, opts: AutoLevelsOpts = {},
): Float32Array {
  const mode = opts.mode ?? 'linear';
  const pct = clamp(opts.percentile ?? DEF_BASE_PCT, 0, 0.25);
  const n = Math.max(0, w * h);
  const out = new Float32Array(n * 4);
  if (pixels.length < n * 4 || n === 0) return out;

  const a = analyzeScan(pixels, w, h, { basePercentile: pct, topPercentile: pct });
  const dLo = a.baseDensity;          // least dense per channel
  const dHi = a.maxDensity;           // densest per channel

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    for (let c = 0; c < 3; c++) {
      const d = densityOf(pixels[p + c]);
      const span = Math.max(1e-4, dHi[c] - dLo[c]);
      let v: number;
      if (mode === 'linear') {
        // Affine on the linear scan values: vLo is the brightest (base), vHi
        // the darkest. Positive grows as the negative darkens.
        const vLo = Math.pow(10, -dLo[c]);
        const vHi = Math.pow(10, -dHi[c]);
        const t = clamp((vLo - pixels[p + c]) / Math.max(1e-9, vLo - vHi), 0, 1);
        // Middle grey of the stretched range lands at 0.18 so the result is
        // comparable with invertScan()'s scene-referred output.
        v = t * (SCAN_MID_GREY / 0.5);
      } else {
        const t = clamp((d - dLo[c]) / span, 0, 1);
        v = SCAN_MID_GREY * Math.pow(10, (t - 0.5) * AUTOLEVELS_SPAN);
      }
      out[p + c] = clamp(v, 0, OUT_MAX);
    }
    out[p + 3] = 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Presentation helpers (pure — the UI only formats what these return)
// ---------------------------------------------------------------------------

/** Defaults that suit a source type; see ScanSourceType for the physics. */
export function recommendedOpts(sourceType: ScanSourceType): {
  normalizeRange: boolean; basePercentile: number;
} {
  return sourceType === 'flatbed'
    // Scanner software applies an unknown per-channel tone curve, so estimate
    // the density scale; flatbed frames are usually cropped to the image area,
    // so a slightly wider percentile avoids latching onto a dust speck.
    ? { normalizeRange: true, basePercentile: 0.005 }
    // A linear RAW capture already carries true density ratios.
    : { normalizeRange: false, basePercentile: DEF_BASE_PCT };
}

/**
 * True when the measurement actually landed on film base rather than on the
 * darkest thing in the picture. The evidence is a density plateau (≥ 1 % of
 * the frame within PLATEAU_D of the estimate) that is ISOLATED from the image
 * tones — clear film has nothing slightly denser than itself, a shadow ramp
 * does. A picked rebate is a direct measurement and needs no inference.
 *
 * The panel keys its advice on this rather than on `confidence`, because the
 * two answer different questions: confidence is how much to trust the number,
 * this is whether including the rebate would improve it.
 */
export function hasFilmBaseEvidence(a: ScanAnalysis): boolean {
  return a.method === 'rect'
    || (a.plateauFraction >= PLATEAU_REF && a.baseSeparation >= 0.5);
}

/** One-line readout of what the analysis measured, for the panel. */
export function describeAnalysis(a: ScanAnalysis): string {
  const d = a.baseDensity;
  const src = a.method === 'rect' ? 'picked' : 'auto';
  return `base D ${d[0].toFixed(2)} / ${d[1].toFixed(2)} / ${d[2].toFixed(2)}`
    + ` (${src}, range ${a.densityRange[1].toFixed(2)} D,`
    + ` confidence ${Math.round(a.confidence * 100)} %)`;
}

// ---------------------------------------------------------------------------
// Host seam
// ---------------------------------------------------------------------------
// The panel needs the decoded pixels of the open photo and a way to hand the
// inverted pixels back to the pipeline. Neither exists in the frozen UiHooks,
// so the scan module publishes this optional seam instead of pretending: when
// main.ts registers a host the panel is live, and until then it says exactly
// what is missing. See the contract request in the module report.

export interface ScanHost {
  /** Decoded source pixels of the open photo (linear Rec.2020 RGBA f32). */
  getSource(): { pixels: Float32Array; width: number; height: number } | null;
  /** Replace the pipeline's source with inverted pixels. */
  setSource(pixels: Float32Array, width: number, height: number): void;
  /** Optional: a user-drawn rect on the stage, normalized 0..1. */
  pickRect?(): Promise<ScanRect | null>;
}

let host: ScanHost | null = null;

export function registerScanHost(h: ScanHost | null): void { host = h; }
export function scanHost(): ScanHost | null { return host; }
