// Film module — stock dataset + characteristic-curve / expiry / grain math,
// plus the development-process chemistry model (docs/chemistry.md).
// Contract: docs/contracts.md section 5; types in web/src/types.ts (frozen).
//
// Science model
// -------------
// Each stock stores its H&D characteristic curve as [logE, density] control
// points per color record (logE = log10 relative exposure, 0 = metered middle
// grey; density is absolute, base+fog included). Points are taken from the
// manufacturer datasheet curves (see SOURCES.md): real toe shape, straight-line
// gamma per layer, and shoulder. Negatives store increasing density, reversal
// (slide) stocks store decreasing density.
//
// buildFilmRuntime() evaluates the curves with monotone cubic (Fritsch-Carlson)
// interpolation at 256 logE samples in [-4, +4], applies the development
// chemistry (kinetics, developer character, cross-process, temperature error)
// and the expiry model in the density domain, converts to linear positive, and
// derives the grain and silver LUTs. Everything here is pure CPU math; the GPU
// only samples the resulting LUTs.
//
// Note: all imports below are type-only so this file runs directly under node
// (type stripping) for the selftest.

import type {
  Agitation, DeveloperId, DeveloperProfile, EditState, ExpiryStorage,
  FilmFormat, FilmRuntime, FilmStock, PaperState, PaperStock, ProcessState,
  ReciprocityState, Toner,
} from '../types';
// Spectral colour data (docs/film-physics.md section 2), precomputed offline by
// tools/spectra/generate.mjs. A `.js` module with JSDoc types, because the
// frozen tsconfig allows neither a '.ts' specifier nor a node-resolvable
// extensionless one — see the header of the generated file.
import { STOCK_SPECTRA, NO_SPECTRA, COLORCHECKER_REC2020 } from './spectra.js';

export { STOCK_SPECTRA, NO_SPECTRA, COLORCHECKER_REC2020 };

/**
 * Boolean-grain parameters (docs/film-physics.md section 1) carried alongside
 * the frozen `FilmRuntime`. This is an EXTENSION of the frozen contract, not a
 * change to it: `FilmRuntimeExt` is a `FilmRuntime`, every contract consumer
 * keeps working unchanged, and the gpu module falls back to the calibrated-
 * sigma path when a runtime arrives without it (as the hand-built runtimes in
 * `gpu/selftest/entry.ts` do).
 *
 * Every length here is either dimensionless or expressed in GRAIN CELLS, so
 * the only resolution-dependent quantity remains `FilmRuntime.grainSizePx` —
 * the integration layer keeps scaling that one value for preview/export/tiles
 * and the whole grain model follows automatically.
 */
export interface GrainRuntime {
  /** 768 = 256x3: LAMBDA = ln(10) * density above Dmin, per record. */
  lambdaLut: Float32Array;
  /**
   * 768 = 256x3: dt / dD, the LUT-index shift (t in 0..1) equivalent to one
   * unit of density, signed (negative for reversal stocks). Grain is applied
   * by walking the characteristic curve, so the neg->print conversion sees the
   * perturbed density exactly instead of a linearized approximation.
   */
  dtPerDLut: Float32Array;
  /**
   * Density reached when EVERY grain candidate develops (p = D / kappa). Sized
   * from the stock's own developed density range, so p stays in [0, 1] over
   * the whole characteristic curve and the binomial counting statistics
   * saturate exactly where the emulsion does.
   */
  kappa: number;
  /** psi = E[a^2] / E[a]^2 of the (truncated log-normal) grain area. */
  areaShape: number;
  /** Mean grain radius in cell-spacing units. */
  radiusCells: number;
  /** Sigma of ln(radius) (radius CV 0.25 per docs/film-physics.md). */
  radiusLogSigma: number;
  /** Radius truncation, in mean radii — the shader's neighbourhood bound. */
  radiusTrunc: number;
  /** Clump-field lattice spacing in cells (perceived grain size / cell size). */
  clumpCells: number;
  /** Clump-field log-amplitude c (intensity multiplier = exp(c*n - c^2/2)). */
  clumpAmp: number;
  /** Per-layer grain/lattice size multiplier (dye clouds); [1,1,1] for silver. */
  layerScale: Float32Array;
  /** Edge softness as a fraction of the grain radius (0 = hard silver disc). */
  softEdge: number;
  /** True for B&W: one realization shared by all three output channels. */
  mono: boolean;
}

/**
 * Film MTF (docs/film-physics.md section 3): the emulsion's own transfer
 * function, applied to the image BEFORE grain. Expressed as a two-Gaussian
 * point-spread mixture so a separable blur reproduces it exactly.
 *
 * Sigmas are in SOURCE-IMAGE PIXELS and scale with the format exactly like
 * `grainSizePx` does — a 6x6 frame enlarged to the same print resolves the
 * emulsion's blur at half the angular size of a 35 mm frame, which is most of
 * why medium format looks sharper.
 */
export interface MtfRuntime {
  /** Gaussian sigmas in source pixels, ascending. */
  sigmaPx: Float32Array;   // length 2
  /** Mixture weights, non-negative, summing to 1. */
  weights: Float32Array;   // length 2
  /** The stock's published MTF50 in cycles/mm on the film. */
  mtf50CyclesPerMm: number;
  /** Same sigmas in micrometres on the film (format-independent). */
  sigmaUm: Float32Array;   // length 2
  /** MTF50 of the shipped mixture, cycles/mm — the fit's own answer. */
  fittedMtf50CyclesPerMm: number;
  /** Largest absolute MTF error of the two-Gaussian fit over 0..3 x MTF50. */
  fitMaxError: number;
}

/**
 * Halation point spread (docs/film-physics.md section 4), derived from the
 * film's construction instead of picked: light that gets past the emulsion
 * reflects at an interface below it and comes back to re-expose the layers.
 *
 * Two interfaces contribute. The antihalation UNDERCOAT of a still film sits
 * directly under the emulsion, so what little it reflects comes back within a
 * couple of emulsion thicknesses; whatever passes through it crosses the whole
 * support and is totally internally reflected at the base/air surface, which
 * is a far wider halo but attenuated by the undercoat twice. Remove the
 * antihalation layer altogether — a cine film with its remjet backing washed
 * off, which is exactly what CineStill 800T is — and the wide component is all
 * that is left, at full strength. That single structural difference is what
 * makes the CineStill halo both stronger and much bigger, and it falls out of
 * the geometry rather than being asserted.
 */
export interface HalationRuntime {
  /**
   * Per-layer re-exposure weight, maximum 1. Derived spectrally: halation
   * light has crossed the yellow filter layer and both upper emulsions twice,
   * so only the long wavelengths survive. Replaces the hand-picked
   * (1.0, 0.35, 0.10) tint the gpu module currently hard-codes.
   */
  tint: Float32Array;      // length 3
  /** Gaussian sigmas in SOURCE PIXELS fitted to the physical PSF, ascending. */
  sigmaPx: Float32Array;   // length 3
  /** Mixture weights, non-negative, summing to 1. */
  weights: Float32Array;   // length 3
  /** Same sigmas in micrometres on the film. */
  sigmaUm: Float32Array;   // length 3
  /** Total-internal-reflection ring onset radius, micrometres on the film. */
  ringUm: number;
  /** Radius containing half the halation energy, micrometres on the film. */
  radius50Um: number;
  /** Same, in source pixels. */
  radius50Px: number;
  /** Reflected fraction of the light that entered the emulsion, 0..1. */
  energy: number;
  /** RMS error of the three-Gaussian fit relative to the PSF's peak. */
  fitRmsError: number;
}

/**
 * Reciprocity failure (docs/film-physics.md section 5). Schwarzschild: an
 * exposure of t seconds behaves like one of t^p, so past a second the film
 * records less than it was metered for, and because p differs between the
 * layers a long exposure on colour film also crosses over.
 */
export interface ReciprocityRuntime {
  /** False when the control is off, the time is unknown, or t <= 1 s. */
  active: boolean;
  /** Exposure time used, seconds (0 when inactive). */
  seconds: number;
  /** Schwarzschild exponent per layer (R, G, B). */
  p: Float32Array;         // length 3
  /** logE shift applied per layer; negative = exposure lost. */
  logEShift: Float32Array; // length 3
  /** Exposure loss in stops, on the green record. */
  lossStops: number;
  /**
   * Colour compensation per layer relative to green, in CC units (a CC10
   * filter is 0.10 density, which is 0.10 logE — the same currency).
   * Positive = that layer needs more exposure to come back to neutral.
   */
  ccShift: Float32Array;   // length 3
}

/** `FilmRuntime` plus the boolean-grain extension (see `GrainRuntime`). */
export interface FilmRuntimeExt extends FilmRuntime {
  grain: GrainRuntime;
  /**
   * True whenever halation is active. The gpu module then scales the stock
   * strength by the frame's measured specular content (docs/product.md finding
   * 6), and the user's halation control multiplies that frame-adapted
   * baseline. Keying "auto" on an exact slider value would put a 2.5x
   * discontinuity one step away from the default, so the adaptation is always
   * applied and the control stays a continuous multiplier of it.
   */
  halationAuto: boolean;
  /**
   * Linear Rec.2020 -> relative layer exposure (docs/film-physics.md section
   * 2), row-major 3x3, rows summing to 1. Applied BEFORE the characteristic
   * curve lookup: `layerExposure = takingMatrix * sceneRgb`. Identity for
   * monochrome stocks (the `bwWeights` row is their taking matrix) and for any
   * stock with no encoded spectra.
   */
  takingMatrix: Float32Array;   // length 9
  /** True when this stock's dyeMatrix/takingMatrix came from the spectra. */
  spectral: boolean;
  /** Film MTF, or null when the stock has no published MTF. */
  mtf: MtfRuntime | null;
  halationPsf: HalationRuntime;
  reciprocity: ReciprocityRuntime;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const LUT_SIZE = 256;
const LOGE_MIN = -4;
const LOGE_MAX = 4;
const LOGE_STEP = (LOGE_MAX - LOGE_MIN) / (LUT_SIZE - 1);
const MID_GREY = 0.18;

// Linear-positive ceiling (contract: values 0..~1.2). For negatives this acts
// as the idealized print paper's minimum density ("paper white"): the exposure
// ramp saturates smoothly toward it (exponential paper toe).
const POS_MAX = 1.2;

// Idealized print-paper gamma composited onto the negative's curve.
// positive = MID_GREY * 10^(gammaPrint * (D - D_midgrey)), then soft-clipped.
// RA-4 color paper has a density gamma of ~2.4-3.0; a color negative layer at
// ~0.6 then reproduces the scene at an overall gamma of ~1.4 — the classic
// neg+print tone. Grade-2 B&W paper is modeled at 1.9 (Tri-X at 0.62 gives the
// canonical ~1.15 overall reproduction gamma). Slides need no paper: their
// density is displayed directly.
const PRINT_GAMMA_COLOR = 2.4;
const PRINT_GAMMA_BW = 1.9;

const LN10 = Math.LN10;

// Long-edge frame size on film per format (µm): 35mm full frame = 36 mm,
// 120 as 6x6 = 56 mm, large format 4x5 = 127 mm.
const FRAME_LONG_UM: Record<FilmFormat, number> = {
  '35mm': 36000,
  '120': 56000,
  '4x5': 127000,
};

// Expiry model rates. Storage temperature scales effective age (Arrhenius-ish):
// dark fog roughly doubles per decade at room temperature for chromogenic
// stocks, cold storage nearly halts it, hot storage is several times faster.
const STORAGE_RATE: Record<ExpiryStorage, number> = { cold: 0.15, room: 1, hot: 5 };
const FOG_SCALE_COLOR = 0.05;  // density added by fog after one doubling decade
const FOG_SCALE_BW = 0.03;     // silver image fogs more slowly than dye couplers
const FOG_MAX = 0.9;
// Blue-sensitive (yellow) layer fogs fastest in aged chromogenic film.
const FOG_LAYER_WEIGHT = [0.85, 1.0, 1.25];
const GAMMA_LOSS_30Y_ROOM = 0.25; // ~25 % contrast loss at 30 y room storage
const GAMMA_LOSS_MAX = 0.35;
// Dye fade rates per effective year: cyan (red record) fades fastest -> warm
// cast, yellow (blue record) is the most stable. Dye fade acts on processed
// dye images, so it is applied to reversal stocks (the slide IS the dyes you
// look at). A negative shot and printed today has fresh image dyes; its aging
// happens in the raw emulsion instead as per-layer SPEED loss - the fast
// blue-sensitive layer decays first, which is what turns expired negatives
// warm/red once printed. Both mechanisms produce the datasheet-documented
// warm drift, each on the film type it physically applies to.
const FADE_RATE = [0.012, 0.007, 0.004];
const FADE_MAX = 0.5;
const SPEED_LOSS_PER_YEAR = 0.006; // logE lost per effective year (~1/5 stop per decade)
const SPEED_LOSS_WEIGHT = [0.55, 0.75, 1.0]; // blue-sensitive layer fastest
const SPEED_LOSS_BW_WEIGHT = 0.7;
const SPEED_LOSS_MAX = 0.6;
const GRAIN_GROWTH_PER_YEAR = 0.02; // multiplier: 1 + k * effectiveYears
const GRAIN_MULT_MAX = 3;

// Datasheet rms granularity is measured with a 48 µm aperture at D = 1.0 above
// base (Kodak convention, value = grainRms / 1000).
const RMS_APERTURE_UM = 48;
const RMS_APERTURE_AREA_UM2 = Math.PI * (RMS_APERTURE_UM / 2) * (RMS_APERTURE_UM / 2);

// ---------------------------------------------------------------------------
// Grain: boolean point process (docs/film-physics.md section 1)
// ---------------------------------------------------------------------------
// The developed image is a random boolean model on a virtual grain lattice:
// one grain candidate per cell of spacing L, at a hashed sub-cell position,
// with a log-normal radius (CV 0.25), developed with probability p (Bernoulli).
// Nutting's law ties density to grain area: an emulsion whose developed grains
// cover an area S per unit area transmits 10^-D with
//     D = log10(e) * S,      S = p * E[a] / L^2
// so the density at FULL development (p = 1) is
//     kappa = log10(e) * phi,     phi = E[a] / L^2
// and p = D / kappa. Grains overlap (phi > 1): a real emulsion is several
// crystal layers deep, which is exactly what lets it reach D = 2.5 while a
// single tiling layer of opaque discs saturates at D = 0.36.
//
// Density measured over an aperture of area A is the aperture mean of that
// area sum, so with n = A / L^2 cells contributing Bernoulli(p) x lognormal(a):
//     var(D) = (log10(e))^2 * (p E[a^2] - p^2 E[a]^2) / (L^2 A)
//            = (kappa * psi * D - D^2) * L^2 / A,     psi = E[a^2] / E[a]^2
// The first term is the classic Selwyn/Nutting counting law (var proportional
// to D * a_eff / A with a_eff = E[a^2]/E[a] = psi * phi * L^2); the -D^2 term
// is the binomial ceiling — grain vanishes again as development saturates.
// The third cumulant of the same sum is proportional to (1 - 2p) for a
// monodisperse lattice, which is where the sign flip of the density skewness
// comes from: positive at low coverage, negative at high coverage.
//
// Real emulsions are additionally CLUMPED — grains are not independent, which
// is what produces visible structure at the "grain size" quoted for a stock,
// several times the crystal size. That is modelled as a Cox process: the
// intensity is modulated by a log-normal field of correlation length
// `grainSizeUm`, contributing var(D) = D^2 * c^2 * S_c / A (proportional to
// D^2, not D, because an intensity fluctuation scales with the density it
// modulates). The two terms are split by CLUMP_VARIANCE_FRACTION and their SUM
// is pinned to the stock's datasheet rms granularity at D = 1.0 through the
// 48 µm aperture — so the grain diameter is DERIVED from the measurement
// rather than assumed.
const LOG10E = Math.LOG10E; // 0.4342944819
// Fraction of the datasheet granularity variance carried by the clump field
// (the rest is grain-counting noise). Both terms are measured together by the
// datasheet number, so only the split is a modelling choice; it sets how much
// of the noise is structured at the perceived grain scale.
const CLUMP_VARIANCE_FRACTION = 0.5;
// Log-normal grain radius, sigma_r = GRAIN_RADIUS_CV * mean (film-physics.md),
// truncated at GRAIN_RADIUS_TRUNC mean radii so the shader's cell neighbourhood
// is bounded. The moments below are computed for the TRUNCATED distribution, so
// the calibration and the rendered field describe the same grains.
const GRAIN_RADIUS_CV = 0.25;
const GRAIN_LOG_S2 = Math.log(1 + GRAIN_RADIUS_CV * GRAIN_RADIUS_CV); // 0.060625
const GRAIN_LOG_SIGMA = Math.sqrt(GRAIN_LOG_S2);                      // 0.246222
const GRAIN_RADIUS_TRUNC = 1.9;

/**
 * Moments of the truncated log-normal grain area, computed once by Gaussian
 * quadrature over z ~ N(0,1) with r = rbar * exp(s z - s^2/2) clamped at
 * rbar * GRAIN_RADIUS_TRUNC. Returned normalized so they are independent of
 * rbar: areaShape = E[a]/(pi rbar^2), psi = E[a^2]/E[a]^2.
 */
function grainAreaMoments(): { areaShape: number; psi: number } {
  const N = 20001;
  const zLo = -6;
  const zHi = 6;
  const dz = (zHi - zLo) / (N - 1);
  let w0 = 0;
  let m2 = 0; // E[r^2]
  let m4 = 0; // E[r^4]
  for (let i = 0; i < N; i++) {
    const z = zLo + i * dz;
    const pdf = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
    const wt = pdf * dz * (i === 0 || i === N - 1 ? 0.5 : 1); // trapezoid
    const r = Math.min(
      Math.exp(GRAIN_LOG_SIGMA * z - GRAIN_LOG_S2 / 2), GRAIN_RADIUS_TRUNC);
    w0 += wt;
    m2 += wt * r * r;
    m4 += wt * r * r * r * r;
  }
  m2 /= w0;
  m4 /= w0;
  return { areaShape: m2, psi: m4 / (m2 * m2) };
}
const GRAIN_AREA = grainAreaMoments();
/** E[a] / (pi * rbar^2) for the truncated radius distribution (~1.0625). */
const GRAIN_AREA_SHAPE = GRAIN_AREA.areaShape;
/** psi = E[a^2] / E[a]^2 for the truncated radius distribution (~1.274). */
const GRAIN_AREA_PSI = GRAIN_AREA.psi;
// Correlation area of the clump field per squared lattice spacing. The field is
// the shader's single-octave quintic value noise: s(x) = sum a_i phi(x - i)
// with phi(t) = 1 - quintic(|t|), so
//   int rho dh = (int phi)^2 / int phi^2 = 1 / 0.783550 = 1.276243 per axis,
//   2D correlation area = 1.276243^2 = 1.628796 * L^2.
// A single octave (the multi-octave stack the old filtered-noise grain used
// puts visible steps in the radially averaged power spectrum).
const CLUMP_CORR_AREA = 1.628796;
/**
 * Sigma of that value-noise field when the lattice values are uniform in
 * [-1, 1) — the shader divides by it to get a unit-variance clump field.
 * Measured, and asserted against a reimplementation in the selftest.
 */
export const CLUMP_NOISE_SIGMA = 0.4531;
// Per-layer dye-cloud diameter relative to the green (measurement) layer.
// Colour granularity is quoted through a green filter; the blue-sensitive
// (yellow-forming) layer sits on top with the coarsest crystals and the red
// record is the finest. Silver B&W images are a single realization at scale 1.
const DYE_LAYER_SCALE: [number, number, number] = [0.92, 1.0, 1.22];
// Dye clouds have a diffuse edge (developed dye diffuses out of the crystal);
// silver grains are hard. Fraction of the cloud radius over which opacity
// falls off. The shader's profile is area-preserving, so softness changes the
// spatial structure of the grain, not its granularity.
const DYE_CLOUD_SOFT_EDGE = 0.35;
// Largest |dt| per unit density the shader may shift the characteristic-curve
// index by (grain is applied as a density offset, i.e. a walk ALONG the curve).
// Only a guard against dD/dt -> 0 at the toe/shoulder, where sigma is ~0 too;
// on the straight line dD/dt is 4-14 per unit t, so it never binds there.
const GRAIN_MAX_DT_PER_D = 1;
// Grain candidates must be able to reach the stock's whole density range with
// p <= 1; kappa gets a small margin above the developed range so the topmost
// densities keep a little counting noise instead of saturating exactly.
const GRAIN_KAPPA_MARGIN = 1.06;

// ---------------------------------------------------------------------------
// Development chemistry constants (docs/chemistry.md; sources in SOURCES.md)
// ---------------------------------------------------------------------------

const BW_STD_TEMP = 20;    // C, small-tank B&W standard
const C41_STD_TEMP = 37.8; // C, C-41 color developer standard
const E6_STD_TEMP = 38;    // C, E-6 first developer standard
const TEMP_DOUBLE_C = 9;   // development rate roughly doubles per 9 C

// Manufacturer push-time convention: ~+50 % developer time per pushed stop;
// pull is gentler (~-20 % per stop), so one pulled stop undoes less than one
// pushed stop adds.
const PUSH_TIME_PER_STOP = 1.5;
const PULL_TIME_PER_STOP = 0.8;

// Saturating kinetics gamma(t) = gamma_inf * (1 - exp(-k t)), expressed as a
// scale on the datasheet gamma with t normalized to the standard time
// (scale(1) = 1 exactly). gamma_inf / gamma_std: B&W emulsions hold ~50 %
// contrast headroom before development to completion; color developers already
// run close to completion, so pushing color gains less contrast per stop.
const BW_GAMMA_INF_RATIO = 1.5;
const COLOR_GAMMA_INF_RATIO = 1.35;

// Push +N develops longer, it does not expose more: true shadow speed gains
// only ~0.3 stop per pushed stop while mid/high densities climb with gamma.
const PUSH_SPEED_GAIN_STOPS = 0.3;
// Reversal (E-6) push is different: the extended FIRST developer digs real
// speed out of the emulsion (manufacturer push tables are sized for near-full
// EI compensation; ~0.8 stop/stop, the rest reads as the contrast rise), and
// it consumes silver the reversal image would otherwise keep — Dmax drops
// (smoky blacks) instead of densities climbing.
const E6_PUSH_SPEED_STOPS = 0.8;
const LOG10_2 = Math.log10(2);

// Toe-preserving contrast reshape: density above base scales by
// 1 + (gs - 1) * x / (x + TOE_X0) — ~1 at the toe (undeveloped shadows have
// almost no silver to amplify), ~gs on the straight line.
const TOE_X0 = 0.15;

// Compensating development (local developer exhaustion in the highlights):
// soft knee at the fresh mid-grey density, asymptotic slope 1 - c above it.
const COMP_XS = 0.6;
const COMP_MAX = 0.85;

const PUSH_GRAIN_PER_STOP = 0.15;
// Datasheet granularity is measured after standard development (D-76-class
// solvency, the reference point): solvent developers dissolve grain edges
// (finer), non-solvent high-acutance developers leave them sharp (coarser).
const SOLVENCY_REF = 0.6;
const SOLVENCY_SIGMA_GAIN = 0.35;
const SOLVENCY_CELL_GAIN = 0.08;

// Adjacency (Mackie lines): developer exhaustion diffusion length on film.
const ADJACENCY_UM = 150;
const ADJACENCY_MAX = 1.5;
const AGITATION_FACTOR: Record<Agitation, number> = {
  continuous: 0.3, standard: 1, reduced: 2, stand: 4,
};

// C-41/E-6 temperature error: an overall rate term plus per-layer divergence
// of opposite sign (the layers' activation energies differ), which produces
// the crossover cast; +-1 C is visible, +-3 C is a ruined roll.
const COLOR_TEMP_GAIN = 0.03;
const COLOR_LAYER_TEMP_GAIN = [0.02, 0, -0.02];
const COLOR_TEMP_ERR_MAX = 6;
const COLOR_FOG_PER_STOP = 0.02;

// Cross-processing (docs/chemistry.md). e6-in-c41: steeper curves, per-layer
// opposite-sign toe/shoulder logE shifts (crossover), saturation boost, fogged
// warm base. c41-in-e6: flat direct positive, lifted blacks, orange-mask cast,
// muted saturation.
const XPRO_GAMMA = 1.35;
const XPRO_TOE_SHIFT = [0.1, 0.02, -0.12];
const XPRO_SHOULDER_SHIFT = [-0.1, -0.02, 0.12];
const XPRO_CROSS_LO = -1.5; // logE band over which the toe shift blends
const XPRO_CROSS_HI = 1.5;  // into the shoulder shift
const XPRO_SATURATION = 1.3;
const XPRO_BASE_FOG = 0.1;
const XPRO_TINT: [number, number, number] = [1.03, 1, 0.9];
const C41E6_POS_GAMMA = 1;    // vs PRINT_GAMMA_COLOR 2.4: flat reversal render
const C41E6_LIFT = 0.06;      // incomplete reversal lifts blacks
const C41E6_SATURATION = 0.85;
const C41E6_TINT: [number, number, number] = [1.22, 0.94, 0.62]; // orange mask

// Rec.2020 luma weights (the pipeline color space) for the silver density LUT
// and the saturation-matrix composition.
const LUMA_W = [0.2627, 0.678, 0.0593];

// Standard color process times for the development-time label.
const C41_DEV_MIN = 3.25; // 3:15 color developer (C-41)
const E6_FD_MIN = 6;      // 6:00 first developer (E-6)

// ---------------------------------------------------------------------------
// Monotone cubic interpolation (Fritsch-Carlson / PCHIP)
// ---------------------------------------------------------------------------

interface MonotoneCubic {
  xs: Float64Array;
  ys: Float64Array;
  ms: Float64Array; // tangents
}

/** Build shape-preserving tangents for monotone data (either direction). */
function cubicBuild(pts: readonly [number, number][]): MonotoneCubic {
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
  // Interior tangents: weighted harmonic mean (Fritsch-Carlson), which keeps
  // the interpolant monotone on monotone data; zero across sign changes/flats.
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] === 0 || d[i] === 0 || d[i - 1] * d[i] < 0) {
      ms[i] = 0;
    } else {
      const w1 = 2 * h[i] + h[i - 1];
      const w2 = h[i] + 2 * h[i - 1];
      ms[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
  }
  // Endpoints: one-sided three-point estimate, clamped for shape preservation.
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

/** Evaluate at x (clamped to the control range). */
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
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  return h00 * ys[lo] + h10 * h * ms[lo] + h01 * ys[lo + 1] + h11 * h * ms[lo + 1];
}

// ---------------------------------------------------------------------------
// Film stock dataset
// ---------------------------------------------------------------------------
// Curve control points: [logE relative to middle grey, absolute density].
// Color negatives: per-layer gamma/offset differences and the orange-mask base
// densities are encoded (status M convention: red record lowest, blue highest).
// Slides: decreasing density, hard shoulder into Dmax, gamma ~1.5-1.9.
// B&W: one curve for all three records; bwWeights encode spectral sensitivity.
// Sources per stock in web/src/film/SOURCES.md.

export const FILM_STOCKS: FilmStock[] = [
  {
    id: 'kodak-portra-400', name: 'Portra 400', maker: 'Kodak', type: 'color-negative', iso: 400,
    curveR: [[-4, 0.22], [-2.2, 0.235], [-1.5, 0.274], [-1, 0.377], [-0.5, 0.662], [0, 0.947], [1, 1.517], [2, 2.07], [3, 2.486], [4, 2.657]],
    curveG: [[-4, 0.68], [-2.2, 0.695], [-1.5, 0.735], [-1, 0.84], [-0.5, 1.14], [0, 1.44], [1, 2.04], [2, 2.622], [3, 3.06], [4, 3.24]],
    curveB: [[-4, 0.96], [-2.2, 0.975], [-1.5, 1.017], [-1, 1.123], [-0.5, 1.438], [0, 1.753], [1, 2.383], [2, 2.994], [3, 3.454], [4, 3.643]],
    dyeMatrix: [1.08, -0.05, -0.03, -0.05, 1.07, -0.02, -0.03, -0.07, 1.1],
    baseTint: [1.015, 1, 0.985],
    grainRms: 11, grainSizeUm: 5.5, halation: 0.1,
    dmax: 3.643,
    notes: 'Long straight line, soft toe, low-saturation skin-friendly palette. Kodak E-4050.',
  },
  {
    id: 'kodak-portra-160', name: 'Portra 160', maker: 'Kodak', type: 'color-negative', iso: 160,
    curveR: [[-4, 0.2], [-2.2, 0.215], [-1.5, 0.253], [-1, 0.355], [-0.5, 0.63], [0, 0.905], [1, 1.455], [2, 1.989], [3, 2.39], [4, 2.555]],
    curveG: [[-4, 0.64], [-2.2, 0.655], [-1.5, 0.694], [-1, 0.798], [-0.5, 1.088], [0, 1.378], [1, 1.958], [2, 2.521], [3, 2.944], [4, 3.118]],
    curveB: [[-4, 0.92], [-2.2, 0.935], [-1.5, 0.976], [-1, 1.081], [-0.5, 1.386], [0, 1.691], [1, 2.301], [2, 2.893], [3, 3.338], [4, 3.521]],
    dyeMatrix: [1.06, -0.04, -0.02, -0.04, 1.06, -0.02, -0.02, -0.05, 1.07],
    baseTint: [1.012, 1, 0.99],
    grainRms: 9, grainSizeUm: 4.5, halation: 0.08,
    dmax: 3.521,
    notes: 'Finer grain, slightly lower contrast than Portra 400. Kodak E-4040.',
  },
  {
    id: 'kodak-ektar-100', name: 'Ektar 100', maker: 'Kodak', type: 'color-negative', iso: 100,
    curveR: [[-4, 0.18], [-2.2, 0.195], [-1.5, 0.238], [-1, 0.345], [-0.5, 0.67], [0, 0.995], [1, 1.645], [2, 2.276], [3, 2.75], [4, 2.945]],
    curveG: [[-4, 0.6], [-2.2, 0.615], [-1.5, 0.659], [-1, 0.768], [-0.5, 1.108], [0, 1.448], [1, 2.128], [2, 2.788], [3, 3.284], [4, 3.488]],
    curveB: [[-4, 0.88], [-2.2, 0.895], [-1.5, 0.941], [-1, 1.051], [-0.5, 1.406], [0, 1.761], [1, 2.471], [2, 3.16], [3, 3.678], [4, 3.891]],
    dyeMatrix: [1.18, -0.12, -0.06, -0.08, 1.16, -0.08, -0.04, -0.12, 1.16],
    baseTint: [1.01, 1, 0.99],
    grainRms: 8, grainSizeUm: 3.5, halation: 0.08,
    dmax: 3.891,
    notes: 'Finest-grain color negative, high contrast and saturation. Kodak E-4046.',
  },
  {
    id: 'kodak-gold-200', name: 'Gold 200', maker: 'Kodak', type: 'color-negative', iso: 200,
    curveR: [[-4, 0.23], [-2.2, 0.245], [-1.5, 0.287], [-1, 0.393], [-0.5, 0.708], [0, 1.023], [1, 1.653], [2, 2.207], [3, 2.472], [4, 2.598]],
    curveG: [[-4, 0.7], [-2.2, 0.715], [-1.5, 0.759], [-1, 0.867], [-0.5, 1.202], [0, 1.537], [1, 2.207], [2, 2.797], [3, 3.078], [4, 3.212]],
    curveB: [[-4, 1], [-2.2, 1.015], [-1.5, 1.06], [-1, 1.17], [-0.5, 1.52], [0, 1.87], [1, 2.57], [2, 3.186], [3, 3.48], [4, 3.62]],
    dyeMatrix: [1.12, -0.06, -0.06, -0.06, 1.1, -0.04, -0.05, -0.09, 1.14],
    baseTint: [1.03, 1.005, 0.96],
    grainRms: 12, grainSizeUm: 6, halation: 0.12,
    dmax: 3.62,
    notes: 'Consumer stock: warm balance, contrastier, earlier shoulder.',
  },
  {
    id: 'fuji-superia-400', name: 'Superia X-TRA 400', maker: 'Fujifilm', type: 'color-negative', iso: 400,
    curveR: [[-4, 0.25], [-2.2, 0.265], [-1.5, 0.305], [-1, 0.41], [-0.5, 0.71], [0, 1.01], [1, 1.61], [2, 2.138], [3, 2.39], [4, 2.51]],
    curveG: [[-4, 0.72], [-2.2, 0.735], [-1.5, 0.777], [-1, 0.884], [-0.5, 1.204], [0, 1.524], [1, 2.164], [2, 2.727], [3, 2.996], [4, 3.124]],
    curveB: [[-4, 1], [-2.2, 1.015], [-1.5, 1.059], [-1, 1.168], [-0.5, 1.508], [0, 1.848], [1, 2.528], [2, 3.126], [3, 3.412], [4, 3.548]],
    dyeMatrix: [1.1, -0.06, -0.04, -0.07, 1.12, -0.05, -0.03, -0.08, 1.11],
    baseTint: [0.995, 1.01, 0.995],
    grainRms: 13, grainSizeUm: 6, halation: 0.12,
    dmax: 3.548,
    notes: 'Fuji consumer 400: cooler greens-forward palette, 4th cyan-sensitive layer.',
  },
  {
    id: 'cinestill-800t', name: 'CineStill 800T', maker: 'CineStill', type: 'color-negative', iso: 800,
    curveR: [[-4, 0.22], [-2.2, 0.235], [-1.5, 0.273], [-1, 0.375], [-0.5, 0.65], [0, 0.925], [1, 1.475], [2, 2.025], [3, 2.52], [4, 2.713]],
    curveG: [[-4, 0.62], [-2.2, 0.635], [-1.5, 0.673], [-1, 0.776], [-0.5, 1.056], [0, 1.336], [1, 1.896], [2, 2.456], [3, 2.96], [4, 3.156]],
    curveB: [[-4, 0.9], [-2.2, 0.915], [-1.5, 0.954], [-1, 1.057], [-0.5, 1.342], [0, 1.627], [1, 2.197], [2, 2.767], [3, 3.28], [4, 3.48]],
    dyeMatrix: [1.06, -0.04, -0.02, -0.05, 1.06, -0.01, -0.03, -0.05, 1.08],
    baseTint: [0.975, 1, 1.03],
    grainRms: 11, grainSizeUm: 6.5, halation: 0.9,
    dmax: 3.48,
    notes: 'Kodak Vision3 500T (5219) without remjet: flat cine gamma, huge latitude, strong red halation. Tungsten balance.',
  },
  {
    id: 'fuji-velvia-50', name: 'Velvia 50', maker: 'Fujifilm', type: 'color-slide', iso: 50,
    curveR: [[-4, 3.653], [-2.4, 3.586], [-1.8, 3.355], [-1.2, 2.702], [-0.6, 1.79], [0, 0.85], [0.45, 0.418], [0.95, 0.178], [1.6, 0.129], [4, 0.12]],
    curveG: [[-4, 3.79], [-2.4, 3.72], [-1.8, 3.48], [-1.2, 2.8], [-0.6, 1.85], [0, 0.87], [0.45, 0.42], [0.95, 0.17], [1.6, 0.119], [4, 0.11]],
    curveB: [[-4, 3.681], [-2.4, 3.614], [-1.8, 3.382], [-1.2, 2.726], [-0.6, 1.809], [0, 0.863], [0.45, 0.429], [0.95, 0.188], [1.6, 0.139], [4, 0.13]],
    dyeMatrix: [1.28, -0.2, -0.08, -0.1, 1.26, -0.16, -0.04, -0.22, 1.26],
    baseTint: [1.005, 0.997, 1.005],
    grainRms: 9, grainSizeUm: 4, halation: 0.05,
    dmax: 3.79,
    notes: 'Highest-saturation reversal, gamma ~1.6-1.9, Dmax ~3.8. Fujifilm AF3-0221E2.',
  },
  {
    id: 'fuji-provia-100f', name: 'Provia 100F', maker: 'Fujifilm', type: 'color-slide', iso: 100,
    curveR: [[-4, 3.516], [-2.6, 3.456], [-1.95, 3.209], [-1.3, 2.714], [-0.65, 1.734], [0, 0.902], [0.5, 0.427], [1.05, 0.194], [1.75, 0.132], [4, 0.12]],
    curveG: [[-4, 3.55], [-2.6, 3.49], [-1.95, 3.24], [-1.3, 2.74], [-0.65, 1.75], [0, 0.91], [0.5, 0.43], [1.05, 0.195], [1.75, 0.132], [4, 0.12]],
    curveB: [[-4, 3.509], [-2.6, 3.449], [-1.95, 3.203], [-1.3, 2.711], [-0.65, 1.736], [0, 0.908], [0.5, 0.435], [1.05, 0.204], [1.75, 0.142], [4, 0.13]],
    dyeMatrix: [1.1, -0.07, -0.03, -0.05, 1.1, -0.05, -0.02, -0.09, 1.11],
    baseTint: [0.995, 1, 1.005],
    grainRms: 8, grainSizeUm: 4, halation: 0.05,
    dmax: 3.55,
    notes: 'Neutral general-purpose E-6, RMS 8, moderate gamma ~1.5. Fujifilm AF3-0223E.',
  },
  {
    id: 'kodak-ektachrome-e100', name: 'Ektachrome E100', maker: 'Kodak', type: 'color-slide', iso: 100,
    curveR: [[-4, 3.473], [-2.6, 3.414], [-1.95, 3.205], [-1.3, 2.657], [-0.65, 1.782], [0, 0.906], [0.5, 0.439], [1.05, 0.23], [1.75, 0.18], [4, 0.17]],
    curveG: [[-4, 3.5], [-2.6, 3.44], [-1.95, 3.23], [-1.3, 2.68], [-0.65, 1.8], [0, 0.92], [0.5, 0.45], [1.05, 0.24], [1.75, 0.19], [4, 0.18]],
    curveB: [[-4, 3.454], [-2.6, 3.395], [-1.95, 3.189], [-1.3, 2.65], [-0.65, 1.788], [0, 0.925], [0.5, 0.465], [1.05, 0.259], [1.75, 0.21], [4, 0.2]],
    dyeMatrix: [1.12, -0.08, -0.04, -0.05, 1.1, -0.05, -0.03, -0.08, 1.11],
    baseTint: [1, 1, 1],
    grainRms: 8, grainSizeUm: 4, halation: 0.05,
    dmax: 3.5,
    notes: 'Modern neutral E-6, extremely fine T-grain. Kodak E100 technical data (2018).',
  },
  {
    id: 'kodak-kodachrome-64', name: 'Kodachrome 64', maker: 'Kodak', type: 'color-slide', iso: 64,
    curveR: [[-4, 3.391], [-2.5, 3.332], [-1.85, 3.095], [-1.25, 2.544], [-0.6, 1.815], [0, 0.928], [0.45, 0.456], [0.95, 0.229], [1.6, 0.172], [4, 0.16]],
    curveG: [[-4, 3.43], [-2.5, 3.37], [-1.85, 3.13], [-1.25, 2.57], [-0.6, 1.83], [0, 0.93], [0.45, 0.45], [0.95, 0.22], [1.6, 0.162], [4, 0.15]],
    curveB: [[-4, 3.296], [-2.5, 3.239], [-1.85, 3.011], [-1.25, 2.479], [-0.6, 1.776], [0, 0.921], [0.45, 0.465], [0.95, 0.247], [1.6, 0.191], [4, 0.18]],
    dyeMatrix: [1.2, -0.14, -0.06, -0.09, 1.14, -0.05, -0.01, -0.15, 1.16],
    baseTint: [1.01, 0.995, 0.98],
    grainRms: 10, grainSizeUm: 4.5, halation: 0.04,
    dmax: 3.43,
    notes: 'K-14 process: dark neutral shadows, red/teal separation, warm midtones.',
  },
  {
    id: 'kodak-tri-x-400', name: 'Tri-X 400', maker: 'Kodak', type: 'bw-negative', iso: 400,
    curveR: [[-4, 0.25], [-2.2, 0.265], [-1.5, 0.306], [-1, 0.412], [-0.5, 0.722], [0, 1.032], [1, 1.652], [2, 2.241], [3, 2.644], [4, 2.83]],
    curveG: [[-4, 0.25], [-2.2, 0.265], [-1.5, 0.306], [-1, 0.412], [-0.5, 0.722], [0, 1.032], [1, 1.652], [2, 2.241], [3, 2.644], [4, 2.83]],
    curveB: [[-4, 0.25], [-2.2, 0.265], [-1.5, 0.306], [-1, 0.412], [-0.5, 0.722], [0, 1.032], [1, 1.652], [2, 2.241], [3, 2.644], [4, 2.83]],
    dyeMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    baseTint: [1, 1, 1],
    grainRms: 17, grainSizeUm: 8, halation: 0.08,
    bwWeights: [0.3974, 0.1511, 0.4515],
    dmax: 2.83,
    notes: 'Panchromatic classic, gamma ~0.62, RMS 17, shoulder holds under pushing. Kodak F-4017.',
  },
  {
    id: 'ilford-hp5-400', name: 'HP5 Plus 400', maker: 'Ilford', type: 'bw-negative', iso: 400,
    curveR: [[-4, 0.22], [-2.2, 0.235], [-1.5, 0.278], [-1, 0.385], [-0.5, 0.71], [0, 1.035], [1, 1.685], [2, 2.303], [3, 2.758], [4, 2.953]],
    curveG: [[-4, 0.22], [-2.2, 0.235], [-1.5, 0.278], [-1, 0.385], [-0.5, 0.71], [0, 1.035], [1, 1.685], [2, 2.303], [3, 2.758], [4, 2.953]],
    curveB: [[-4, 0.22], [-2.2, 0.235], [-1.5, 0.278], [-1, 0.385], [-0.5, 0.71], [0, 1.035], [1, 1.685], [2, 2.303], [3, 2.758], [4, 2.953]],
    dyeMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    baseTint: [1, 1, 1],
    grainRms: 15, grainSizeUm: 7, halation: 0.08,
    bwWeights: [0.3974, 0.1511, 0.4515],
    dmax: 2.953,
    notes: 'Panchromatic, long straight line, forgiving latitude. Ilford HP5 Plus technical sheet.',
  },
  {
    id: 'ilford-fp4-125', name: 'FP4 Plus 125', maker: 'Ilford', type: 'bw-negative', iso: 125,
    curveR: [[-4, 0.17], [-2.2, 0.185], [-1.5, 0.229], [-1, 0.338], [-0.5, 0.678], [0, 1.018], [1, 1.698], [2, 2.358], [3, 2.854], [4, 3.058]],
    curveG: [[-4, 0.17], [-2.2, 0.185], [-1.5, 0.229], [-1, 0.338], [-0.5, 0.678], [0, 1.018], [1, 1.698], [2, 2.358], [3, 2.854], [4, 3.058]],
    curveB: [[-4, 0.17], [-2.2, 0.185], [-1.5, 0.229], [-1, 0.338], [-0.5, 0.678], [0, 1.018], [1, 1.698], [2, 2.358], [3, 2.854], [4, 3.058]],
    dyeMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    baseTint: [1, 1, 1],
    grainRms: 11, grainSizeUm: 5, halation: 0.06,
    bwWeights: [0.3974, 0.1511, 0.4515],
    dmax: 3.058,
    notes: 'Fine-grain medium-speed panchromatic. Ilford FP4 Plus technical sheet.',
  },
  {
    id: 'ilford-pan-f-50', name: 'Pan F Plus 50', maker: 'Ilford', type: 'bw-negative', iso: 50,
    curveR: [[-4, 0.13], [-2.2, 0.145], [-1.5, 0.194], [-1, 0.308], [-0.5, 0.698], [0, 1.088], [1, 1.868], [2, 2.625], [3, 3.194], [4, 3.428]],
    curveG: [[-4, 0.13], [-2.2, 0.145], [-1.5, 0.194], [-1, 0.308], [-0.5, 0.698], [0, 1.088], [1, 1.868], [2, 2.625], [3, 3.194], [4, 3.428]],
    curveB: [[-4, 0.13], [-2.2, 0.145], [-1.5, 0.194], [-1, 0.308], [-0.5, 0.698], [0, 1.088], [1, 1.868], [2, 2.625], [3, 3.194], [4, 3.428]],
    dyeMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    baseTint: [1, 1, 1],
    grainRms: 8, grainSizeUm: 3.5, halation: 0.05,
    bwWeights: [0.3974, 0.1511, 0.4515],
    dmax: 3.428,
    notes: 'Very fine grain, steep gamma ~0.78, low fog. Ilford Pan F Plus technical sheet.',
  },
  {
    id: 'ilford-delta-3200', name: 'Delta 3200', maker: 'Ilford', type: 'bw-negative', iso: 3200,
    curveR: [[-4, 0.35], [-2.2, 0.365], [-1.5, 0.402], [-1, 0.505], [-0.5, 0.78], [0, 1.055], [1, 1.605], [2, 2.089], [3, 2.32], [4, 2.43]],
    curveG: [[-4, 0.35], [-2.2, 0.365], [-1.5, 0.402], [-1, 0.505], [-0.5, 0.78], [0, 1.055], [1, 1.605], [2, 2.089], [3, 2.32], [4, 2.43]],
    curveB: [[-4, 0.35], [-2.2, 0.365], [-1.5, 0.402], [-1, 0.505], [-0.5, 0.78], [0, 1.055], [1, 1.605], [2, 2.089], [3, 2.32], [4, 2.43]],
    dyeMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    baseTint: [1, 1, 1],
    grainRms: 20, grainSizeUm: 12, halation: 0.08,
    bwWeights: [0.3974, 0.1511, 0.4515],
    dmax: 2.43,
    notes: 'EI 3200 (true ~1000-1250): high fog, low contrast, coarse grain. Ilford Delta 3200 technical sheet.',
  },
  {
    id: 'kodak-tmax-3200', name: 'T-Max P3200', maker: 'Kodak', type: 'bw-negative', iso: 3200,
    curveR: [[-4, 0.4], [-2.2, 0.415], [-1.5, 0.454], [-1, 0.558], [-0.5, 0.848], [0, 1.138], [1, 1.718], [2, 2.228], [3, 2.472], [4, 2.588]],
    curveG: [[-4, 0.4], [-2.2, 0.415], [-1.5, 0.454], [-1, 0.558], [-0.5, 0.848], [0, 1.138], [1, 1.718], [2, 2.228], [3, 2.472], [4, 2.588]],
    curveB: [[-4, 0.4], [-2.2, 0.415], [-1.5, 0.454], [-1, 0.558], [-0.5, 0.848], [0, 1.138], [1, 1.718], [2, 2.228], [3, 2.472], [4, 2.588]],
    dyeMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    baseTint: [1, 1, 1],
    grainRms: 18, grainSizeUm: 11, halation: 0.07,
    bwWeights: [0.4876, 0.0776, 0.4348],
    dmax: 2.588,
    notes: 'T-grain push film, EI 3200, extended red sensitivity, high fog. Kodak F-4001.',
  },
  {
    id: 'fuji-acros-100', name: 'Neopan 100 Acros', maker: 'Fujifilm', type: 'bw-negative', iso: 100,
    curveR: [[-4, 0.12], [-2.2, 0.135], [-1.5, 0.178], [-1, 0.285], [-0.5, 0.61], [0, 0.935], [1, 1.585], [2, 2.216], [3, 2.69], [4, 2.885]],
    curveG: [[-4, 0.12], [-2.2, 0.135], [-1.5, 0.178], [-1, 0.285], [-0.5, 0.61], [0, 0.935], [1, 1.585], [2, 2.216], [3, 2.69], [4, 2.885]],
    curveB: [[-4, 0.12], [-2.2, 0.135], [-1.5, 0.178], [-1, 0.285], [-0.5, 0.61], [0, 0.935], [1, 1.585], [2, 2.216], [3, 2.69], [4, 2.885]],
    dyeMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    baseTint: [1, 1, 1],
    grainRms: 7, grainSizeUm: 3.5, halation: 0.05,
    bwWeights: [0.0883, 0.357, 0.5547],
    dmax: 2.885,
    notes: 'Orthopanchromatic (reduced red sensitivity), RMS 7, super-fine sigma-grain. Fujifilm AF3-083E.',
  },
];

const STOCK_MAP = new Map<string, FilmStock>(FILM_STOCKS.map((s) => [s.id, s]));

export function getStock(id: string): FilmStock | undefined {
  return STOCK_MAP.get(id);
}

// ---------------------------------------------------------------------------
// Film MTF (docs/film-physics.md section 3)
// ---------------------------------------------------------------------------
// Light does not stop where it lands: it scatters sideways in the gelatin
// before it exposes anything, so the emulsion has a transfer function of its
// own that softens the image BEFORE grain is laid onto it. Manufacturers
// publish it as an MTF curve; what is quotable from the plot is the frequency
// at which response falls to 50 %, and that one number plus the curve's shape
// determines the blur.
//
// The shape is not Gaussian. A turbid layer of thickness d has an
// approximately exponential lateral spread, whose 2-D transfer function is
//     M(f) = (1 + (f / fc)^2)^(-3/2)
// — a slow, heavy-tailed rolloff, which is exactly what the published film
// curves look like next to a lens MTF. That is the target here; the shipped
// approximation is a two-Gaussian point-spread mixture, because a Gaussian
// pair is separable and costs the renderer two small blurs.
//
// The mixture is fitted ONCE, in units of 1/MTF50, so a stock only has to
// carry its MTF50 and the sigmas scale with it.

/** Published MTF50 in cycles/mm on the film. Sources in SOURCES.md. */
const MTF50_CYC_MM: Record<string, number> = {
  'kodak-portra-400': 45,
  'kodak-portra-160': 60,
  'kodak-ektar-100': 75,
  'kodak-gold-200': 50,
  'fuji-superia-400': 45,
  'cinestill-800t': 45,
  'fuji-velvia-50': 85,
  'fuji-provia-100f': 75,
  'kodak-ektachrome-e100': 78,
  'kodak-kodachrome-64': 65,
  'kodak-tri-x-400': 50,
  'ilford-hp5-400': 45,
  'ilford-fp4-125': 65,
  'ilford-pan-f-50': 90,
  'ilford-delta-3200': 30,
  'kodak-tmax-3200': 35,
  'fuji-acros-100': 95,
};

/** Target MTF at f, in units of MTF50 (so target(1) = 0.5 exactly). */
function mtfTarget(fRel: number): number {
  // (1 + (f/fc)^2)^(-3/2) = 0.5 at f = f50 fixes f50/fc = sqrt(2^(2/3) - 1).
  const k = Math.sqrt(Math.pow(2, 2 / 3) - 1); // 0.766421
  const x = (fRel * k);
  return Math.pow(1 + x * x, -1.5);
}

/** MTF of a Gaussian PSF of sigma s (in units of 1/f50) at f/f50 = fRel. */
const gaussMtf = (s: number, fRel: number): number =>
  Math.exp(-2 * Math.PI * Math.PI * s * s * fRel * fRel);

/**
 * Fit `w * G(s1) + (1 - w) * G(s2)` to `mtfTarget` over 0..3 x MTF50, by
 * minimising the largest absolute MTF error. Coarse grid then local refine;
 * runs once at module load, like the grain area moments above.
 */
function fitMtfMixture(): { w: number; s1: number; s2: number; maxErr: number } {
  const F: number[] = [];
  for (let i = 0; i <= 60; i++) F.push((3 * i) / 60);
  const err = (w: number, s1: number, s2: number): number => {
    let m = 0;
    for (const f of F) {
      const v = w * gaussMtf(s1, f) + (1 - w) * gaussMtf(s2, f);
      const e = Math.abs(v - mtfTarget(f));
      if (e > m) m = e;
    }
    return m;
  };
  let best = { w: 0.5, s1: 0.1, s2: 0.3, maxErr: Infinity };
  for (let iw = 1; iw < 20; iw++) {
    const w = iw / 20;
    for (let i1 = 1; i1 <= 30; i1++) {
      const s1 = 0.02 + (i1 - 1) * 0.01;
      for (let i2 = i1 + 1; i2 <= 40; i2++) {
        const s2 = 0.02 + (i2 - 1) * 0.02;
        const e = err(w, s1, s2);
        if (e < best.maxErr) best = { w, s1, s2, maxErr: e };
      }
    }
  }
  // Local refine by coordinate descent with a shrinking step.
  let step = 0.01;
  for (let pass = 0; pass < 40; pass++) {
    let improved = false;
    const trial: [keyof typeof best, number][] = [['w', step], ['s1', step], ['s2', step]];
    for (const [key, d] of trial) {
      for (const sign of [1, -1]) {
        const cand = { ...best };
        (cand as unknown as Record<string, number>)[key] += sign * d;
        if (cand.w <= 0.02 || cand.w >= 0.98 || cand.s1 <= 0 || cand.s2 <= cand.s1) continue;
        const e = err(cand.w, cand.s1, cand.s2);
        if (e < best.maxErr) { best = { ...cand, maxErr: e }; improved = true; }
      }
    }
    if (!improved) step *= 0.5;
    if (step < 1e-5) break;
  }
  return best;
}

/** The one fit, shared by every stock (sigmas are in units of 1/MTF50). */
export const MTF_MIXTURE = fitMtfMixture();

/** MTF50 of the shipped mixture, in units of MTF50 — should be ~1. */
function mixtureMtf50(w: number, s1: number, s2: number): number {
  const m = (f: number): number => w * gaussMtf(s1, f) + (1 - w) * gaussMtf(s2, f);
  let lo = 0;
  let hi = 8;
  for (let i = 0; i < 60; i++) {
    const mid = 0.5 * (lo + hi);
    if (m(mid) > 0.5) lo = mid; else hi = mid;
  }
  return 0.5 * (lo + hi);
}

const MTF_MIXTURE_F50 = mixtureMtf50(MTF_MIXTURE.w, MTF_MIXTURE.s1, MTF_MIXTURE.s2);

// ---------------------------------------------------------------------------
// Halation point spread (docs/film-physics.md section 4)
// ---------------------------------------------------------------------------
// Light that reaches an interface below the emulsion comes back up and exposes
// it a second time, displaced sideways by twice the depth times the tangent of
// its angle. Treat the light inside the emulsion as diffuse (it has already
// been scattered by the silver halide, which is what makes the emulsion
// turbid): the flux into an angle band is 2 sin(theta) cos(theta) d(theta), and
// with r = 2 d tan(theta) that maps to a radial distribution with a hard onset
// wherever total internal reflection begins.
//
// At the base/air surface, everything past the critical angle
// asin(1/n) = 41.8 deg for n = 1.5 is reflected in full — that is the ring the
// halo has, and its radius is 2 d tan(41.8 deg) = 1.79 d. Below the critical
// angle only the Fresnel fraction returns. Absorption in the support adds the
// exponential falloff with path length 2 d / cos(theta).
//
// The three-Gaussian chain the gpu already runs is then FITTED to that PSF
// instead of carrying the ad-hoc 0.5 / 0.3 / 0.2 weights.

interface HalationGeometry {
  /** Emulsion pack thickness, micrometres. */
  emulsionUm: number;
  /** Support thickness, micrometres. */
  baseUm: number;
  /** One-way optical density of the antihalation layer to red light. */
  ahDensity: number;
  /**
   * Where the antihalation layer sits. 'undercoat' = between emulsion and
   * base (Kodak/Ilford still films: the light never enters the support, and
   * the residual reflection is off the undercoat itself, a couple of emulsion
   * thicknesses down). 'backing' = on the far side of the support (cine
   * remjet, Ilford's dyed backing). 'none' = removed (CineStill).
   */
  ahPosition: 'undercoat' | 'backing' | 'none';
}

// Support thickness: 35 mm still film is on a ~125 µm (5 mil) acetate base;
// Kodak's cine stocks are on a ~122 µm base. Emulsion packs: ~20 µm for a
// three-layer chromogenic film, ~12 µm for a single-layer silver emulsion.
const HAL_GEOM_COLOR_STILL: HalationGeometry = {
  emulsionUm: 20, baseUm: 125, ahDensity: 1.2, ahPosition: 'undercoat',
};
const HAL_GEOM_BW: HalationGeometry = {
  emulsionUm: 12, baseUm: 125, ahDensity: 1.0, ahPosition: 'undercoat',
};
const HAL_GEOM_CINESTILL: HalationGeometry = {
  emulsionUm: 20, baseUm: 122, ahDensity: 0, ahPosition: 'none',
};

const HALATION_GEOMETRY: Record<string, HalationGeometry> = {
  'cinestill-800t': HAL_GEOM_CINESTILL,
};

/** Refractive index of the support; n = 1.5 puts the critical angle at 41.8°. */
const BASE_INDEX = 1.5;
const CRIT_SIN = 1 / BASE_INDEX;
const CRIT_TAN = CRIT_SIN / Math.sqrt(1 - CRIT_SIN * CRIT_SIN); // 0.894427
/** Diffuse reflectance of an antihalation undercoat (it absorbs, not perfectly). */
const AH_UNDERCOAT_REFLECT = 0.03;
/** Fresnel reflectance of the emulsion/base index step (n 1.53 vs 1.50). */
const EMULSION_BASE_REFLECT = 0.0001;
/** Fresnel reflectance below the critical angle at the base/air surface. */
const BASE_AIR_REFLECT = 0.05;
/** Optical density of the support itself per micrometre of path. */
const BASE_DENSITY_PER_UM = 1.6e-4;

/** One reflecting interface: depth below the emulsion and how much comes back. */
interface HalInterface { depthUm: number; reflect(sinT: number): number }

function halationInterfaces(g: HalationGeometry): HalInterface[] {
  const out: HalInterface[] = [];
  const ahT2 = Math.pow(10, -2 * g.ahDensity); // crossed on the way down and up
  if (g.ahPosition === 'undercoat') {
    out.push({ depthUm: g.emulsionUm, reflect: () => AH_UNDERCOAT_REFLECT });
  } else {
    out.push({ depthUm: g.emulsionUm, reflect: () => EMULSION_BASE_REFLECT });
  }
  out.push({
    depthUm: g.emulsionUm + g.baseUm,
    reflect: (sinT) => (sinT > CRIT_SIN ? 1 : BASE_AIR_REFLECT) * ahT2,
  });
  return out;
}

interface PsfSamples { r: number[]; h: number[]; energy: number; cum: number[] }

/**
 * Radial point spread of the halation, as a 2-D density h(r) (per unit area)
 * and its cumulative energy. Integrated over the diffuse angular distribution
 * of the light already inside the emulsion.
 */
function halationPsfSamples(g: HalationGeometry, nR: number, rMaxUm: number): PsfSamples {
  const r: number[] = [];
  const h: number[] = [];
  const dr = rMaxUm / nR;
  for (let i = 0; i < nR; i++) { r.push((i + 0.5) * dr); h.push(0); }
  const ring = new Float64Array(nR); // flux into each annulus
  const nT = 4000;
  for (const iface of halationInterfaces(g)) {
    const d = iface.depthUm;
    for (let k = 0; k < nT; k++) {
      // Uniform in sin^2(theta): flux 2 sin cos dtheta = d(sin^2), so equal
      // steps in sin^2 carry equal incident flux. 4000 steps of 1/4000 each.
      const s2 = (k + 0.5) / nT;
      const sinT = Math.sqrt(s2);
      const cosT = Math.sqrt(1 - s2);
      const tanT = sinT / cosT;
      const path = (2 * d) / Math.max(cosT, 1e-6);
      const w = iface.reflect(sinT) * Math.pow(10, -BASE_DENSITY_PER_UM * path) / nT;
      const rr = 2 * d * tanT;
      const bin = Math.floor(rr / dr);
      if (bin >= 0 && bin < nR) ring[bin] += w;
    }
  }
  let energy = 0;
  const cum: number[] = [];
  for (let i = 0; i < nR; i++) {
    const area = 2 * Math.PI * r[i] * dr;
    h[i] = ring[i] / area;
    energy += ring[i];
    cum.push(energy);
  }
  return { r, h, energy, cum };
}

interface HalationFit {
  sigmaUm: [number, number, number];
  weights: [number, number, number];
  ringUm: number;
  radius50Um: number;
  energy: number;
  rms: number;
}

/**
 * Fit three Gaussians to the PSF. The sigmas are placed geometrically around
 * the PSF's own half-energy radius (which is what the gpu's three-level chain
 * is: one narrow, one medium, one wide), and only the weights are solved —
 * non-negative least squares on three terms, which for three unknowns is a
 * direct enumeration of the active sets. Everything is deterministic and runs
 * once per stock.
 */
function fitHalationPsf(g: HalationGeometry): HalationFit {
  const ringUm = 2 * (g.emulsionUm + g.baseUm) * CRIT_TAN;
  const rMax = Math.max(6 * ringUm, 20 * g.emulsionUm);
  const s = halationPsfSamples(g, 400, rMax);
  // Half-energy radius.
  let r50 = s.r[s.r.length - 1];
  for (let i = 0; i < s.cum.length; i++) {
    if (s.cum[i] >= 0.5 * s.energy) { r50 = s.r[i]; break; }
  }
  // Annulus-area weighting: fitting the 2-D profile with 2*pi*r*dr as the
  // weight is fitting the ENERGY distribution, which is what a halo looks
  // like. The ladder is a scale and a spread around the half-energy radius,
  // searched on a small grid because three centred Gaussians cannot make the
  // ring a total-internal-reflection PSF actually has — the residual below is
  // the honest size of that compromise, and it is reported, not hidden.
  const n = s.r.length;
  const wgt = s.r.map((rr) => 2 * Math.PI * rr * (rMax / n));
  const target = s.h.map((v) => v / s.energy);
  let peak = 0;
  for (const v of target) if (v > peak) peak = v;
  let den = 0;
  for (const v of wgt) den += v;

  const solveWeights = (sig: [number, number, number]): {
    w: [number, number, number]; rms: number;
  } => {
    const basis = sig.map((sg) => s.r.map(
      (rr) => Math.exp(-0.5 * (rr * rr) / (sg * sg)) / (2 * Math.PI * sg * sg)));
    const A = [0, 1, 2].map((i) => [0, 1, 2].map((j) => {
      let v = 0;
      for (let k = 0; k < n; k++) v += wgt[k] * basis[i][k] * basis[j][k];
      return v;
    }));
    const b = [0, 1, 2].map((i) => {
      let v = 0;
      for (let k = 0; k < n; k++) v += wgt[k] * basis[i][k] * target[k];
      return v;
    });
    const raw = nnls3(A, b);
    const sum = raw[0] + raw[1] + raw[2];
    const w: [number, number, number] = sum > 0
      ? [raw[0] / sum, raw[1] / sum, raw[2] / sum] : [0, 1, 0];
    let num = 0;
    for (let k = 0; k < n; k++) {
      const model = w[0] * basis[0][k] + w[1] * basis[1][k] + w[2] * basis[2][k];
      num += wgt[k] * (model - target[k]) * (model - target[k]);
    }
    return { w, rms: peak > 0 ? Math.sqrt(num / den) / peak : 0 };
  };

  const rmsFor = (sig: [number, number, number], w: ArrayLike<number>): number => {
    let num = 0;
    for (let k = 0; k < n; k++) {
      let model = 0;
      for (let i = 0; i < 3; i++) {
        model += w[i] * Math.exp(-0.5 * (s.r[k] * s.r[k]) / (sig[i] * sig[i]))
          / (2 * Math.PI * sig[i] * sig[i]);
      }
      num += wgt[k] * (model - target[k]) * (model - target[k]);
    }
    return peak > 0 ? Math.sqrt(num / den) / peak : 0;
  };

  let bestSig: [number, number, number] = [0.35 * r50, r50, 2.6 * r50];
  let bestW: [number, number, number] = [0, 1, 0];
  let bestRms = Infinity;
  for (const scale of [0.5, 0.65, 0.8, 0.9, 1, 1.1, 1.25, 1.5]) {
    for (const spread of [1.5, 1.8, 2.2, 2.6, 3.2]) {
      let sig: [number, number, number] = [
        (scale * r50) / spread, scale * r50, scale * r50 * spread];
      let sol = solveWeights(sig);
      // Pin the half-energy radius to the PSF's own: the SIZE of the halo is
      // the thing a halation model has to get right, so it is matched exactly
      // and only the profile shape is left to the least squares. Solve, pull
      // the ladder onto the right radius, solve again, then pin exactly with
      // the weights held — after which the mixture's r50 IS the PSF's r50.
      for (let pass = 0; pass < 3; pass++) {
        const k = r50 / mixtureRadius50(sig, sol.w);
        sig = [sig[0] * k, sig[1] * k, sig[2] * k];
        sol = solveWeights(sig);
      }
      const kFinal = r50 / mixtureRadius50(sig, sol.w);
      sig = [sig[0] * kFinal, sig[1] * kFinal, sig[2] * kFinal];
      const rms = rmsFor(sig, sol.w);
      if (rms < bestRms) { bestRms = rms; bestSig = sig; bestW = sol.w; }
    }
  }
  return {
    sigmaUm: bestSig,
    weights: bestW,
    ringUm,
    radius50Um: r50,
    energy: s.energy,
    rms: bestRms,
  };
}

/**
 * Half-energy radius of a mixture of centred 2-D Gaussians: the energy inside
 * r for one of them is 1 - exp(-r^2 / (2 sigma^2)), so the mixture's is the
 * weighted sum and the median falls out by bisection.
 */
export function mixtureRadius50(
  sigma: ArrayLike<number>, weights: ArrayLike<number>,
): number {
  const cum = (r: number): number => {
    let v = 0;
    for (let i = 0; i < weights.length; i++) {
      v += weights[i] * (1 - Math.exp(-(r * r) / (2 * sigma[i] * sigma[i])));
    }
    return v;
  };
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < sigma.length; i++) hi = Math.max(hi, sigma[i]);
  hi *= 8;
  for (let i = 0; i < 60; i++) {
    const mid = 0.5 * (lo + hi);
    if (cum(mid) < 0.5) lo = mid; else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** Non-negative least squares for a 3x3 normal system, by active-set search. */
function nnls3(A: number[][], b: number[]): [number, number, number] {
  const solveSub = (idx: number[]): number[] | null => {
    const m = idx.length;
    const M = idx.map((i) => idx.map((j) => A[i][j]));
    const v = idx.map((i) => b[i]);
    // Gaussian elimination with partial pivoting.
    for (let c = 0; c < m; c++) {
      let p = c;
      for (let r2 = c + 1; r2 < m; r2++) if (Math.abs(M[r2][c]) > Math.abs(M[p][c])) p = r2;
      if (Math.abs(M[p][c]) < 1e-18) return null;
      [M[c], M[p]] = [M[p], M[c]];
      [v[c], v[p]] = [v[p], v[c]];
      for (let r2 = c + 1; r2 < m; r2++) {
        const f = M[r2][c] / M[c][c];
        for (let k = c; k < m; k++) M[r2][k] -= f * M[c][k];
        v[r2] -= f * v[c];
      }
    }
    const x = new Array<number>(m).fill(0);
    for (let c = m - 1; c >= 0; c--) {
      let acc = v[c];
      for (let k = c + 1; k < m; k++) acc -= M[c][k] * x[k];
      x[c] = acc / M[c][c];
    }
    return x;
  };
  let best: [number, number, number] = [0, 0, 0];
  let bestObj = Infinity;
  const subsets = [[0], [1], [2], [0, 1], [0, 2], [1, 2], [0, 1, 2]];
  for (const idx of subsets) {
    const x = solveSub(idx);
    if (!x || x.some((v) => v < 0)) continue;
    const full: [number, number, number] = [0, 0, 0];
    idx.forEach((i, k) => { full[i] = x[k]; });
    // objective = x'Ax - 2 b'x (the least-squares residual up to a constant)
    let obj = 0;
    for (let i = 0; i < 3; i++) {
      obj -= 2 * b[i] * full[i];
      for (let j = 0; j < 3; j++) obj += full[i] * A[i][j] * full[j];
    }
    if (obj < bestObj) { bestObj = obj; best = full; }
  }
  return best;
}

const HAL_FIT_CACHE = new Map<string, HalationFit>();

function halationFitFor(stock: FilmStock): HalationFit {
  const cached = HAL_FIT_CACHE.get(stock.id);
  if (cached) return cached;
  const g = HALATION_GEOMETRY[stock.id]
    ?? (stock.type === 'bw-negative' ? HAL_GEOM_BW : HAL_GEOM_COLOR_STILL);
  const fit = fitHalationPsf(g);
  HAL_FIT_CACHE.set(stock.id, fit);
  return fit;
}

// ---------------------------------------------------------------------------
// Reciprocity failure (docs/film-physics.md section 5)
// ---------------------------------------------------------------------------
// Below about a second, doubling the time and halving the intensity give the
// same negative. Past it they do not: a photon that arrives alone is less
// likely to make a stable latent-image speck than one that arrives with
// company, so a long exposure records as if it had been t^p seconds. p is the
// Schwarzschild exponent, published implicitly by every manufacturer's
// reciprocity correction table, and it differs slightly between the three
// layers of a colour film — which is why a long exposure on colour negative
// does not just come out dark, it comes out dark AND crossed over.
//
// The correction enters where every other speed term does: as a per-layer
// shift of the log exposure the characteristic curve is sampled at. It
// therefore costs the runtime nothing.

/** Schwarzschild exponent per layer (R, G, B). Sources in SOURCES.md. */
const RECIPROCITY_P: Record<string, [number, number, number]> = {
  'kodak-portra-400': [0.880, 0.875, 0.868],
  'kodak-portra-160': [0.880, 0.875, 0.868],
  'kodak-ektar-100': [0.870, 0.863, 0.852],
  'kodak-gold-200': [0.860, 0.850, 0.835],
  'fuji-superia-400': [0.862, 0.855, 0.844],
  'cinestill-800t': [0.882, 0.876, 0.866],
  'fuji-velvia-50': [0.770, 0.746, 0.720],
  'fuji-provia-100f': [0.965, 0.960, 0.955],
  'kodak-ektachrome-e100': [0.940, 0.934, 0.925],
  'kodak-kodachrome-64': [0.870, 0.855, 0.830],
  'kodak-tri-x-400': [0.770, 0.770, 0.770],
  'ilford-hp5-400': [0.690, 0.690, 0.690],
  'ilford-fp4-125': [0.690, 0.690, 0.690],
  'ilford-pan-f-50': [0.660, 0.660, 0.660],
  'ilford-delta-3200': [0.700, 0.700, 0.700],
  'kodak-tmax-3200': [0.800, 0.800, 0.800],
  'fuji-acros-100': [0.990, 0.990, 0.990],
};

/** The exposure below which the law is exactly reciprocal. */
const RECIPROCITY_T0 = 1; // second

/** A fresh identity, not a shared singleton: the typed arrays are mutable and
 * a runtime must never be able to reach into another one's. */
const inertReciprocity = (): ReciprocityRuntime => ({
  active: false,
  seconds: 0,
  p: new Float32Array([1, 1, 1]),
  logEShift: new Float32Array([0, 0, 0]),
  lossStops: 0,
  ccShift: new Float32Array([0, 0, 0]),
});

/**
 * Reciprocity for one stock and state. Inert (an exact identity) when the
 * control is off, when the time is unknown, or when the exposure is at or
 * below the one-second reference — a shutter speed nobody needs a correction
 * for should not receive one.
 *
 * `state.reciprocity.seconds` is null when the integration layer has nothing
 * to fill it with: the frozen contract says "null = read from EXIF", and the
 * film module never sees `ImageMeta`, so the caller substitutes
 * `ImageMeta.exposure_time_s` before building. A null that survives means the
 * time is genuinely unknown and the model stays off rather than guessing.
 */
export function reciprocityRuntime(
  stock: FilmStock, state: ReciprocityState | null | undefined,
): ReciprocityRuntime {
  if (!state || state.enabled !== true) return inertReciprocity();
  const t = state.seconds;
  if (t === null || !Number.isFinite(t) || t <= RECIPROCITY_T0) return inertReciprocity();
  const seconds = Math.min(t, 3600 * 12);
  const p = RECIPROCITY_P[stock.id] ?? [0.85, 0.85, 0.85];
  const logT = Math.log10(seconds / RECIPROCITY_T0);
  const shift: [number, number, number] = [
    (p[0] - 1) * logT, (p[1] - 1) * logT, (p[2] - 1) * logT];
  return {
    active: true,
    seconds,
    p: new Float32Array(p),
    logEShift: new Float32Array(shift),
    lossStops: -shift[1] / LOG10_2,
    ccShift: new Float32Array([
      100 * (shift[1] - shift[0]), 0, 100 * (shift[1] - shift[2]),
    ]),
  };
}

/**
 * One-line development-aid readout, e.g.
 * "reciprocity 60 s: -1.50 EV, R -4 / B +5 CC". Empty string when inert.
 */
export function reciprocityLabel(r: ReciprocityRuntime): string {
  if (!r.active) return '';
  const cc = (v: number): string => `${v >= 0 ? '+' : ''}${Math.round(v)}`;
  const chroma = Math.abs(r.ccShift[0]) >= 0.5 || Math.abs(r.ccShift[2]) >= 0.5
    ? `, R ${cc(r.ccShift[0])} / B ${cc(r.ccShift[2])} CC` : '';
  const t = r.seconds >= 10 ? r.seconds.toFixed(0) : r.seconds.toFixed(1);
  return `reciprocity ${t} s: ${r.lossStops >= 0 ? '-' : '+'}`
    + `${Math.abs(r.lossStops).toFixed(2)} EV${chroma}`;
}

// ---------------------------------------------------------------------------
// Developer dataset (docs/chemistry.md; sources and reasoning in SOURCES.md)
// ---------------------------------------------------------------------------
// gammaRate: development rate at the developer's own standard time relative to
// the stock's standard process (1 = datasheet gamma). solvency: silver-solvent
// action (sulfite), shrinks effective grain. acutance: edge/adjacency effect
// strength at standard agitation. compensating: highlight exhaustion
// compression at standard agitation. fogRate: fog density per pushed stop.
// speedShiftStops: true shadow-speed change at standard time.

export const DEVELOPERS: DeveloperProfile[] = [
  {
    id: 'd76', name: 'Kodak D-76 (stock)',
    gammaRate: 1, solvency: 0.6, acutance: 0.15, compensating: 0.05,
    fogRate: 0.025, speedShiftStops: 0,
  },
  {
    id: 'd76-1+1', name: 'Kodak D-76 1+1',
    gammaRate: 1, solvency: 0.35, acutance: 0.35, compensating: 0.15,
    fogRate: 0.025, speedShiftStops: 0,
  },
  {
    id: 'xtol', name: 'Kodak XTOL (stock)',
    gammaRate: 1, solvency: 0.75, acutance: 0.25, compensating: 0.1,
    fogRate: 0.02, speedShiftStops: 0.25,
  },
  {
    id: 'rodinal-1+25', name: 'Rodinal 1+25',
    gammaRate: 1.05, solvency: 0, acutance: 0.6, compensating: 0.1,
    fogRate: 0.03, speedShiftStops: -0.25,
  },
  {
    id: 'rodinal-1+50', name: 'Rodinal 1+50',
    gammaRate: 1, solvency: 0, acutance: 0.8, compensating: 0.25,
    fogRate: 0.03, speedShiftStops: -0.25,
  },
  {
    id: 'hc110-b', name: 'Kodak HC-110 dil. B',
    gammaRate: 1.05, solvency: 0.3, acutance: 0.35, compensating: 0.08,
    fogRate: 0.03, speedShiftStops: 0,
  },
  {
    id: 'ilford-ddx', name: 'Ilford DD-X 1+4',
    gammaRate: 1.05, solvency: 0.45, acutance: 0.3, compensating: 0.08,
    fogRate: 0.035, speedShiftStops: 0.33,
  },
  {
    id: 'rodinal-stand-1+100', name: 'Rodinal stand 1+100',
    gammaRate: 0.9, solvency: 0, acutance: 0.9, compensating: 0.5,
    fogRate: 0.04, speedShiftStops: 0.15,
  },
];

const DEV_MAP = new Map<DeveloperId, DeveloperProfile>(
  DEVELOPERS.map((d) => [d.id, d]),
);

export function getDeveloper(id: string): DeveloperProfile | undefined {
  return DEV_MAP.get(id as DeveloperId);
}

// Base development time in minutes for the reference classic ISO 400 emulsion
// (Tri-X 400) at 20 C, per developer (Kodak F-4017 / Massive Dev Chart).
const DEV_BASE_TIME_MIN: Record<DeveloperId, number> = {
  'd76': 6.75, 'd76-1+1': 9.75, 'xtol': 7, 'rodinal-1+25': 7,
  'rodinal-1+50': 13, 'hc110-b': 7.5, 'ilford-ddx': 8,
  'rodinal-stand-1+100': 60,
};

// Per-stock time multiplier relative to Tri-X in D-76 (approximate, Massive
// Dev Chart D-76/ID-11 stock at 20 C); stocks not listed use 1.
const STOCK_DEV_TIME_FACTOR: Record<string, number> = {
  'kodak-tri-x-400': 1,
  'ilford-hp5-400': 1.11,   // 7:30
  'ilford-fp4-125': 1.26,   // 8:30
  'ilford-pan-f-50': 0.96,  // 6:30
  'fuji-acros-100': 1.04,   // ~7:00
  'ilford-delta-3200': 1.56, // 10:30 at EI 3200
  'kodak-tmax-3200': 1.63,  // 11:00 at EI 3200
};

/**
 * Equivalent development time for the current process state, e.g.
 * "9:45 @ 20 °C". B&W: per-developer base time for the stock, scaled by the
 * push factor and temperature (rate doubles per 9 C). Color: the fixed
 * standard process time of whichever process the roll actually goes through
 * (cross-processing swaps it), scaled the same way. Rounded to 5 s.
 */
export function developmentTimeLabel(stock: FilmStock, p: ProcessState): string {
  const push = clamp(p.pushStops ?? 0, -2, 3);
  let baseMin: number;
  let stdTemp: number;
  if (stock.type === 'bw-negative') {
    const devId: DeveloperId =
      p.developer !== null && DEV_MAP.has(p.developer) ? p.developer : 'd76';
    baseMin = DEV_BASE_TIME_MIN[devId] * (STOCK_DEV_TIME_FACTOR[stock.id] ?? 1);
    stdTemp = BW_STD_TEMP;
  } else {
    const isSlide = stock.type === 'color-slide';
    const inC41 = isSlide
      ? p.crossProcess === 'e6-in-c41'
      : p.crossProcess !== 'c41-in-e6';
    baseMin = inC41 ? C41_DEV_MIN : E6_FD_MIN;
    stdTemp = inC41 ? C41_STD_TEMP : E6_STD_TEMP;
  }
  const tempC = p.tempC ?? stdTemp;
  const minutes =
    (baseMin * pushTimeFactor(push)) / Math.pow(2, (tempC - stdTemp) / TEMP_DOUBLE_C);
  const totalS = Math.max(15, Math.round((minutes * 60) / 5) * 5);
  const mm = Math.floor(totalS / 60);
  const ss = totalS % 60;
  const t = Math.round(tempC * 10) / 10;
  const tStr = Number.isInteger(t) ? String(t) : t.toFixed(1);
  return `${mm}:${String(ss).padStart(2, '0')} @ ${tStr} °C`;
}

// ---------------------------------------------------------------------------
// Runtime builder
// ---------------------------------------------------------------------------

const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

// ---------------------------------------------------------------------------
// Printing paper (docs/darkroom.md section 3; sources in SOURCES.md)
// ---------------------------------------------------------------------------
// The negative is a piece of film; the print is a second photographic material
// with its own characteristic curve, and half of what a print looks like comes
// from that curve. It is modelled here exactly as the film curves are: from
// published data.
//
// The grade axis is DATA, not a contrast multiplier. Variable-contrast papers
// are specified by their ISO range R (ISO 6846): R/100 is the log exposure
// range the paper renders between the two density points 0.04 above base and
// 0.90 x Dmax. Each stock below carries its manufacturer's own R per filter
// grade, so grade 3 on one paper is not grade 3 on another, and the average
// gradient over the ISO range,
//     avgGradient = (0.90 * Dmax - Dmin - 0.04) / (R / 100)
// falls out of the datasheet rather than being chosen.
//
// The curve shape is a straight line of slope `gamma` in log paper exposure,
// softened into the paper base at the low end (the toe, which renders the
// SCENE HIGHLIGHTS - a dense negative passes little light) and into Dmax at
// the high end (the shoulder, which renders the scene shadows). `gamma` is not
// a free parameter: it is solved so that the finished curve's two ISO density
// points sit exactly R/100 apart in log exposure. Toe and shoulder hardness
// are the per-stock shape data: a glossy fibre paper approaches a deeper Dmax
// over a longer shoulder than an RC pearl, whose surface scatter puts a firmer
// ceiling on the black it can hold.
//
// Print exposure enters as what it physically is: log paper exposure. One stop
// of print exposure is log10(2) = 0.301 of paper exposure at every point of the
// picture, which is why a dodge or a burn is quoted in stops.

/** Reflection-density profile of one photographic paper. */
export interface PaperProfile {
  id: PaperStock;
  name: string;
  /** Support: baryta fibre, resin-coated, or RA-4 colour paper. */
  base: 'fibre' | 'rc' | 'ra4';
  /** Reflection density of the unexposed, processed base (paper white). */
  dmin: number;
  /** Maximum reflection density the surface can hold. */
  dmax: number;
  /**
   * ISO range R per grade on the 0..5 half-step axis (0 = the softest filter,
   * Ilford "00" / Kodak "-1"). Ascending grade; intermediate grades are
   * interpolated geometrically (contrast is a ratio, not a difference).
   */
  grades: [number, number][];
  /** Toe hardness in 1/density: larger = a shorter approach to paper white. */
  toeHardness: number;
  /** Shoulder hardness in 1/density: larger = a firmer ceiling at Dmax. */
  shoulderHardness: number;
  /** Per-channel density of the support itself: the colour of the paper white. */
  baseTintD: [number, number, number];
  /** Silver-image papers take a toner; a chromogenic RA-4 print has no silver. */
  tonable: boolean;
  notes: string;
}

/**
 * The papers. ISO range figures are the manufacturers' own (SOURCES.md);
 * Dmin/Dmax and the toe/shoulder hardness are calibrated to published
 * reflection-density ranges for each support and surface.
 */
export const PAPER_STOCKS: PaperProfile[] = [
  {
    id: 'ilford-mg-fb-glossy', name: 'Ilford Multigrade FB Classic, glossy',
    base: 'fibre', dmin: 0.045, dmax: 2.1,
    // Ilford MULTIGRADE FB CLASSIC datasheet, whole grades 00-5.
    grades: [[0, 170], [0.5, 140], [1, 110], [2, 95], [3, 80], [4, 60], [5, 50]],
    toeHardness: 12, shoulderHardness: 8,
    baseTintD: [-0.006, 0, 0.01],
    tonable: true,
    notes: 'Baryta fibre base, warm white; the deepest black of the three and '
      + 'the longest shoulder into it.',
  },
  {
    id: 'ilford-mg-rc-pearl', name: 'Ilford Multigrade RC Deluxe, pearl',
    base: 'rc', dmin: 0.03, dmax: 1.9,
    // Ilford MULTIGRADE RC papers datasheet (Oct 2020), MG RC DELUXE row.
    grades: [[0, 160], [0.5, 130], [1, 110], [2, 90], [3, 70], [4, 60], [5, 50]],
    toeHardness: 12, shoulderHardness: 11,
    baseTintD: [0.004, 0, -0.005],
    tonable: true,
    notes: 'The brightest, whitest base (titanium dioxide plus optical '
      + 'brighteners); the pearl surface scatters, so its black stops short of '
      + 'a glossy fibre print.',
  },
  {
    id: 'kodak-polymax-fb', name: 'Kodak Polymax Fine-Art, glossy fibre',
    base: 'fibre', dmin: 0.035, dmax: 2.05,
    // Kodak G-24, "Paper Range, F surface", per Polymax filter. Kodak publishes
    // every half filter, so none of these are interpolated.
    grades: [[0, 180], [0.5, 130], [1, 120], [1.5, 120], [2, 110], [2.5, 110],
      [3, 100], [3.5, 90], [4, 80], [4.5, 70], [5, 50]],
    toeHardness: 12, shoulderHardness: 9,
    baseTintD: [0, 0, 0],
    tonable: true,
    notes: 'Brilliant white support with optical brighteners in emulsion and '
      + 'base; longer scale than the Ilford papers at the same grade number.',
  },
  {
    id: 'colour-ra4', name: 'RA-4 colour paper',
    base: 'ra4', dmin: 0.05, dmax: 2.3,
    // Chromogenic colour paper is manufactured in ONE contrast: the grade
    // control has nothing to act on, so every grade carries the same range.
    grades: [[0, 90], [5, 90]],
    toeHardness: 12, shoulderHardness: 8,
    baseTintD: [0, 0, 0],
    tonable: false,
    notes: 'Single contrast, short exposure range and a deep black - which is '
      + 'why a colour negative has to be exposed accurately.',
  },
];

const PAPER_MAP = new Map<string, PaperProfile>(PAPER_STOCKS.map((p) => [p.id, p]));

export function getPaper(id: string): PaperProfile | undefined {
  return PAPER_MAP.get(id);
}

/** The paper a print is actually made on: RA-4 for colour, silver for B&W. */
export function paperFor(stock: FilmStock, paper: PaperState): PaperProfile {
  if (stock.type === 'color-negative') return PAPER_MAP.get('colour-ra4') as PaperProfile;
  const chosen = PAPER_MAP.get(paper.stock);
  // A silver paper is what a black-and-white negative is printed on; a
  // leftover 'colour-ra4' selection is inert rather than an error.
  return chosen && chosen.base !== 'ra4'
    ? chosen
    : (PAPER_MAP.get('ilford-mg-fb-glossy') as PaperProfile);
}

/** Print grades as the enlarger's filters are labelled. */
export const PAPER_GRADE_LABELS: [number, string][] = [
  [0, '00'], [0.5, '0'], [1, '1'], [1.5, '1½'], [2, '2'], [2.5, '2½'],
  [3, '3'], [3.5, '3½'], [4, '4'], [4.5, '4½'], [5, '5'],
];

export function gradeLabel(grade: number): string {
  const g = clamp(grade, 0, 5);
  let best = PAPER_GRADE_LABELS[0];
  for (const row of PAPER_GRADE_LABELS) {
    if (Math.abs(row[0] - g) < Math.abs(best[0] - g)) best = row;
  }
  return best[1];
}

/**
 * ISO range R for a grade on this paper. Between published grades the value is
 * interpolated geometrically: a grade step is a contrast RATIO, so the
 * half-grade between R 110 and R 95 is sqrt(110*95) = 102, not 102.5.
 */
export function paperIsoRange(p: PaperProfile, grade: number): number {
  const g = clamp(grade, 0, 5);
  const rows = p.grades;
  if (g <= rows[0][0]) return rows[0][1];
  const last = rows[rows.length - 1];
  if (g >= last[0]) return last[1];
  for (let i = 1; i < rows.length; i++) {
    if (g <= rows[i][0]) {
      const [g0, r0] = rows[i - 1];
      const [g1, r1] = rows[i];
      const t = (g - g0) / (g1 - g0);
      return r0 * Math.pow(r1 / r0, t);
    }
  }
  return last[1];
}

// Toning. A toner replaces the developed silver with another compound - silver
// selenide, silver sulfide, a colloidal-gold coating - whose covering power and
// spectral absorption differ from silver's. Both effects are therefore
// PROPORTIONAL TO THE SILVER PRESENT, which is what makes toning a
// density-dependent operation and not a colour overlay: where there is little
// silver there is little to convert and almost nothing happens.
//
//   converted(q) = amount * phi(q),            q = D_image / D_range
//   D_image' = D_image * (1 + converted * (densityGain - lowLoss * (1 - q)))
//   D_channel = D_image' * (1 + converted * hue[c])
//
// phi is the conversion profile, and it is where the three toners differ:
// selenium works inward from the deepest densities, sepia's bleach-and-
// redevelop converts the whole image, and gold plates the finest grains -
// the light tones - first.
export interface TonerProfile {
  id: Toner;
  name: string;
  /** Conversion profile exponent, applied to q (selenium/sepia) or 1-q (gold). */
  conversionExp: number;
  /** Which end of the scale the toner works from. */
  worksFrom: 'shadows' | 'whole image' | 'highlights';
  /** Covering-power change of the converted compound, per unit conversion. */
  densityGain: number;
  /**
   * Extra density loss weighted to the light tones as (1-q)^2 — sepia's
   * highlight loss, which is a loss of the FRACTION of the density present,
   * largest where the silver is thinnest.
   */
  lowLoss: number;
  /** Per-channel spectral density coefficients, luma-neutral (see below). */
  hue: [number, number, number];
  notes: string;
}

// Raw hue vectors, before luma neutralisation. A NEGATIVE coefficient means
// less density in that channel, i.e. more of that colour reflected.
const TONER_HUE_RAW: Record<Exclude<Toner, 'none'>, [number, number, number]> = {
  // Cool purple-blue: the classic neutral-paper selenium shadow.
  selenium: [-0.01, 0.022, -0.04],
  // Warm brown: red up strongly, blue down.
  sepia: [-0.07, -0.008, 0.1],
  // Blue-black: blue up, red and green down.
  gold: [0.055, 0.02, -0.14],
};

/**
 * Remove the luma-weighted mean so a toner's hue vector cannot brighten or
 * darken the print: lightness changes come only from `densityGain` and
 * `lowLoss`, which are covering-power terms with a physical size, and hue is
 * left as a pure rotation. It also makes the selftest's separation of "how
 * much darker" from "which way the colour moved" exact rather than approximate.
 */
function lumaNeutral(v: [number, number, number]): [number, number, number] {
  const m = LUMA_W[0] * v[0] + LUMA_W[1] * v[1] + LUMA_W[2] * v[2];
  return [v[0] - m, v[1] - m, v[2] - m];
}

export const TONERS: TonerProfile[] = [
  {
    id: 'selenium', name: 'Selenium', conversionExp: 1.6, worksFrom: 'shadows',
    densityGain: 0.08, lowLoss: 0, hue: lumaNeutral(TONER_HUE_RAW.selenium),
    notes: 'Silver selenide, converted from the deepest densities outward: it '
      + 'extends Dmax and cools the blacks, and leaves the highlights alone '
      + 'because there is almost no silver up there to convert.',
  },
  {
    id: 'sepia', name: 'Sepia', conversionExp: 0, worksFrom: 'whole image',
    densityGain: -0.03, lowLoss: 0.1, hue: lumaNeutral(TONER_HUE_RAW.sepia),
    notes: 'Bleach and redevelop to silver sulfide, which covers less than '
      + 'silver: the whole image warms, the blacks lose a little depth and the '
      + 'light tones lose the most density of all - the classic lifted sepia '
      + 'highlight.',
  },
  {
    id: 'gold', name: 'Gold', conversionExp: 3, worksFrom: 'highlights',
    densityGain: 0.02, lowLoss: 0, hue: lumaNeutral(TONER_HUE_RAW.gold),
    notes: 'Colloidal gold plates the silver rather than replacing it, and it '
      + 'reaches the finest grains first - so the light tones turn blue while '
      + 'the shadows barely move.',
  },
];

const TONER_MAP = new Map<Toner, TonerProfile>(TONERS.map((t) => [t.id, t]));

export function getToner(id: string): TonerProfile | undefined {
  return TONER_MAP.get(id as Toner);
}

/** Conversion fraction of the image silver at relative density q. */
function tonerConversion(t: TonerProfile, q: number): number {
  if (t.worksFrom === 'whole image') return 1;
  if (t.worksFrom === 'highlights') return Math.pow(1 - q, t.conversionExp);
  return Math.pow(q, t.conversionExp);
}

// Split toning is a crossfade, not a switch: the second bath takes over above
// the split density over a finite range of tones, which is exactly what makes
// a split-toned print look continuous.
const SPLIT_WIDTH = 0.15;

// Dry-down. A print measured wet under the safelight reads lighter than the
// same print dry: the gelatin's refractive index changes as it dries, and the
// image tones lose about 1/6 stop while the paper base - which carries no
// image silver - does not move. The deepest black loses a little as well.
const DRYDOWN_STOPS = 1 / 6;
const DRYDOWN_DENSITY = DRYDOWN_STOPS * LOG10_2; // 0.0502 density
const DRYDOWN_KNEE = 0.25;   // density over which the effect fades in from base
const DRYDOWN_DMAX_LOSS = 0.04;
// The dried ceiling is a near-hard limit, so the Dmax the print actually
// reaches is the stated loss and not the stated loss plus a rounding.
const DRYDOWN_CLIP_K = 40;

// Print-exposure reference. Middle grey is placed this far above the paper
// base: it is where a normally exposed print puts an 18 % scene grey, and it
// is the point print exposure, dodging and burning are all measured from.
// The value also reproduces the module's previous idealized paper at middle
// grey to better than 0.5 %, so attaching a Print block does not move a
// photograph's overall brightness.
const MID_ABOVE_BASE = 0.856;

// The normal grade, used when a paper block arrives with an unusable one.
const DEFAULT_GRADE = 2;

// The linear-positive value of a paper white of density DMIN_REF. Papers whiter
// than the reference print brighter and papers less white print duller, and no
// paper may exceed the contract's POS_MAX, so the reference is the whitest base
// in the table (the RC deluxe).
const DMIN_REF = 0.03;

/**
 * Softplus, numerically stable in both tails: ~max(0, z), rounded over ~1/k.
 * Beyond 30/k from the knee the rounding is below double precision, and most
 * of a 256-entry curve lies there — the early exits keep the paper path off
 * the transcendentals for the straight line and both asymptotes.
 */
function softplus(z: number, k: number): number {
  const kz = k * z;
  if (kz > 30) return z;
  if (kz < -30) return 0;
  return z > 0
    ? z + Math.log1p(Math.exp(-kz)) / k
    : Math.log1p(Math.exp(kz)) / k;
}

/** Monotone bisection on an increasing function. */
function solveIncreasing(
  f: (x: number) => number, y: number, lo: number, hi: number,
): number {
  let a = lo;
  let b = hi;
  for (let i = 0; i < 44; i++) {
    const m = 0.5 * (a + b);
    if (f(m) < y) a = m; else b = m;
  }
  return 0.5 * (a + b);
}

/** A paper, a grade, an exposure and its toning, reduced to one curve. */
export interface PaperCurve {
  profile: PaperProfile;
  /** Grade as asked for (clamped to 0..5). */
  grade: number;
  /** ISO range R for that grade on this paper (ISO 6846). */
  isoRange: number;
  /** Straight-line slope of the paper curve, density per log exposure. */
  gamma: number;
  /** Average gradient over the ISO range - how paper contrast is quoted. */
  avgGradient: number;
  /** Maximum image density the print reaches, base excluded. */
  imageDmax: number;
  /** Linear-positive value of this paper's white. */
  white: number;
  /** Image density above base at log paper exposure x (x = 0 is middle grey). */
  imageDensity(x: number): number;
  /** Local slope of the paper curve at x. */
  gammaAt(x: number): number;
  /**
   * Linear positive for channel c (0=R,1=G,2=B) from an image density already
   * obtained from `imageDensity` — the form the LUT builder uses, so a single
   * silver density is converted once and printed into three channels.
   */
  channelPositive(imageDensity: number, c: number): number;
  /** Linear positive for channel c (0=R,1=G,2=B) at log paper exposure x. */
  positive(x: number, c: number): number;
}

/**
 * Build the print curve for one paper state.
 *
 * `tonable` is false for RA-4: a chromogenic print is dye, not silver, so
 * there is nothing for a toner to convert and the toning controls are inert.
 */
export function buildPaperCurve(paper: PaperState, profile: PaperProfile): PaperCurve {
  // A paper block can arrive from a preset file or an imported bundle, so every
  // number is clamped AND checked for finiteness here: one NaN would otherwise
  // poison the whole LUT, and the contract requires it finite.
  const num = (v: number, def: number): number => (Number.isFinite(v) ? v : def);
  const grade = clamp(num(paper.grade, DEFAULT_GRADE), 0, 5);
  const isoRange = paperIsoRange(profile, grade);
  const ler = isoRange / 100;
  const dmin = profile.dmin;
  const dryDown = paper.dryDown === true;
  // The datasheet ISO range is measured on a dry print, so the grade
  // calibration always uses the paper's nominal range; dry-down is applied on
  // top of the calibrated curve.
  const range = profile.dmax - dmin;
  const kT = profile.toeHardness;
  const kS = profile.shoulderHardness;

  // Shape in units of density: a straight line rounded into 0 at the toe and
  // into `range` at the shoulder.
  const shape = (dLin: number): number =>
    range - softplus(range - softplus(dLin, kT), kS);

  // Solve the straight-line slope from the ISO range: the two ISO density
  // points must land exactly `ler` apart in log paper exposure.
  const dLo = solveIncreasing(shape, 0.04, -6, 6);
  const dHi = solveIncreasing(shape, 0.9 * profile.dmax - dmin, -6, 30);
  const gamma = (dHi - dLo) / ler;
  // Middle grey sits MID_ABOVE_BASE above the base at x = 0, minus the print
  // exposure the photographer dialled in: more exposure means a darker print,
  // because that is what more time under the enlarger does.
  const midLin = solveIncreasing(shape, MID_ABOVE_BASE, -6, 30);
  const expShift = clamp(num(paper.exposureEv, 0), -8, 8) * LOG10_2;
  const dryMax = dryDown ? range - DRYDOWN_DMAX_LOSS : range;

  const imageDensity = (x: number): number => {
    let d = shape(gamma * (x + expShift) + midLin);
    if (dryDown) {
      d = d + DRYDOWN_DENSITY * (1 - Math.exp(-d / DRYDOWN_KNEE));
      d = dryMax - softplus(dryMax - d, DRYDOWN_CLIP_K);
    }
    return d;
  };

  // Toning, as two baths with a split between them.
  const tonerA = profile.tonable ? TONER_MAP.get(paper.toner) : undefined;
  const tonerB = profile.tonable ? TONER_MAP.get(paper.tonerB) : undefined;
  const amountA = tonerA ? clamp(num(paper.tonerAmount, 0), 0, 1) : 0;
  const amountB = tonerB ? clamp(num(paper.tonerBAmount, 0), 0, 1) : 0;
  const hasB = amountB > 0;
  const split = clamp(num(paper.split, 0.5), 0, 1);
  const toned = amountA > 0 || hasB;

  /** Density in one channel, toning included. */
  const channelDensity = (d: number, c: number): number => {
    if (!toned) return d + dmin + profile.baseTintD[c];
    const q = clamp(d / Math.max(range, 1e-6), 0, 1);
    // Below the split the first bath acts, above it the second. With no second
    // toner there is no split: the first bath has the whole print.
    const wB = hasB ? smooth01((q - split) / SPLIT_WIDTH + 0.5) : 0;
    let dens = 0;
    let hue = 0;
    if (tonerA && amountA > 0) {
      const conv = amountA * (1 - wB) * tonerConversion(tonerA, q);
      dens += conv * (tonerA.densityGain - tonerA.lowLoss * (1 - q) * (1 - q));
      hue += conv * tonerA.hue[c];
    }
    if (tonerB && amountB > 0) {
      const conv = amountB * wB * tonerConversion(tonerB, q);
      dens += conv * (tonerB.densityGain - tonerB.lowLoss * (1 - q) * (1 - q));
      hue += conv * tonerB.hue[c];
    }
    return d * (1 + dens) * (1 + hue) + dmin + profile.baseTintD[c];
  };

  const white = POS_MAX * Math.pow(10, DMIN_REF - dmin);
  return {
    profile,
    grade,
    isoRange,
    gamma,
    avgGradient: (0.9 * profile.dmax - dmin - 0.04) / ler,
    imageDmax: channelDensity(dryMax, 1) - dmin - profile.baseTintD[1],
    white,
    imageDensity,
    gammaAt: (x) => (imageDensity(x + 5e-4) - imageDensity(x - 5e-4)) / 1e-3,
    channelPositive: (d, c) => POS_MAX * Math.pow(10, DMIN_REF - channelDensity(d, c)),
    positive: (x, c) => POS_MAX * Math.pow(
      10, DMIN_REF - channelDensity(imageDensity(x), c)),
  };
}

/** One-line description of a print curve, for the panel's readout. */
export function paperDescription(curve: PaperCurve): string {
  const p = curve.profile;
  const grade = p.base === 'ra4'
    ? 'single contrast'
    : `grade ${gradeLabel(curve.grade)}`;
  return `${grade} · ISO R ${Math.round(curve.isoRange)} · average gradient `
    + `${curve.avgGradient.toFixed(2)} · Dmax ${(curve.imageDmax + p.dmin).toFixed(2)}`;
}

interface ExpiryModel {
  fog: [number, number, number];        // added base fog per record (density)
  contrastScale: [number, number, number]; // (1 - gammaLoss) * (1 - dyeFade_c)
  speedShift: [number, number, number]; // logE lost per record (negatives)
  grainMult: number;
}

function expiryModel(
  state: EditState, kind: 'color-negative' | 'color-slide' | 'bw-negative',
): ExpiryModel {
  const isColor = kind !== 'bw-negative';
  const years = clamp(state.expiryYears, 0, 30);
  const rate = STORAGE_RATE[state.expiryStorage] ?? 1;
  const yEff = years * rate; // effective years at room temperature
  const fogBase = Math.min(
    FOG_MAX,
    (isColor ? FOG_SCALE_COLOR : FOG_SCALE_BW) * (Math.pow(2, yEff / 10) - 1),
  );
  const gammaLoss = Math.min(GAMMA_LOSS_MAX, GAMMA_LOSS_30Y_ROOM * (yEff / 30));
  const fog: [number, number, number] = [fogBase, fogBase, fogBase];
  const contrastScale: [number, number, number] = [1 - gammaLoss, 1 - gammaLoss, 1 - gammaLoss];
  const speedShift: [number, number, number] = [0, 0, 0];
  if (kind === 'color-slide') {
    // Reversal: the finished dye image ages; cyan fades fastest -> warm cast.
    for (let c = 0; c < 3; c++) {
      fog[c] = Math.min(FOG_MAX, fogBase * FOG_LAYER_WEIGHT[c]);
      const fade = Math.min(FADE_MAX, 1 - Math.exp(-FADE_RATE[c] * yEff));
      contrastScale[c] = (1 - gammaLoss) * (1 - fade);
    }
  } else if (kind === 'color-negative') {
    // Raw emulsion aging: differential speed loss, blue-sensitive layer first
    // -> printed result drifts warm/red. Base fog is kept color-neutral here:
    // its per-layer imbalance is what a print/scan balances away at the film
    // base, and modeling that rebalance would cancel the term anyway.
    for (let c = 0; c < 3; c++) {
      speedShift[c] = Math.min(SPEED_LOSS_MAX, SPEED_LOSS_PER_YEAR * yEff * SPEED_LOSS_WEIGHT[c]);
    }
  } else {
    const shift = Math.min(SPEED_LOSS_MAX, SPEED_LOSS_PER_YEAR * yEff * SPEED_LOSS_BW_WEIGHT);
    speedShift[0] = shift; speedShift[1] = shift; speedShift[2] = shift;
  }
  return {
    fog, contrastScale, speedShift,
    grainMult: Math.min(GRAIN_MULT_MAX, 1 + GRAIN_GROWTH_PER_YEAR * yEff),
  };
}

// ---------------------------------------------------------------------------
// Development chemistry model (docs/chemistry.md)
// ---------------------------------------------------------------------------

/** Developer time multiplier for a push/pull (manufacturer convention). */
function pushTimeFactor(pushStops: number): number {
  return pushStops >= 0
    ? Math.pow(PUSH_TIME_PER_STOP, pushStops)
    : Math.pow(PULL_TIME_PER_STOP, -pushStops);
}

/**
 * Saturating development kinetics gamma(t) = gamma_inf * (1 - exp(-k t)) as a
 * scale on the standard gamma. tEff is normalized (1 = standard development);
 * ratioInf = gamma_inf / gamma_std fixes k so that scale(1) = 1 exactly and
 * scale(inf) = ratioInf.
 */
function kineticGammaScale(tEff: number, ratioInf: number): number {
  const k = Math.log(ratioInf / (ratioInf - 1));
  return (1 - Math.exp(-k * tEff)) / (1 - Math.exp(-k));
}

const smooth01 = (t: number): number => {
  const u = clamp(t, 0, 1);
  return u * u * (3 - 2 * u);
};

/** Compose a luma-preserving saturation matrix onto a 3x3 row-major matrix. */
function composeSaturation(m: Float32Array, k: number): Float32Array {
  // sat[i][j] = (1 - k) * LUMA_W[j] + (i === j ? k : 0); out = sat * m.
  const out = new Float32Array(9);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      let v = 0;
      for (let t = 0; t < 3; t++) {
        const sat = (1 - k) * LUMA_W[t] + (i === t ? k : 0);
        v += sat * m[t * 3 + j];
      }
      out[i * 3 + j] = v;
    }
  }
  return out;
}

interface ChemModel {
  gammaScale: [number, number, number]; // toe-preserving density gain per record
  speedShiftLogE: number;               // push + developer true-speed shift
  crossToe: [number, number, number];   // e6-in-c41 logE shift at the toe
  crossShoulder: [number, number, number];
  hasCross: boolean;
  fogAdd: number;                       // extra base fog density
  compensating: number;                 // 0..COMP_MAX highlight compression
  grainMult: number;                    // push x solvency sigma multiplier
  cellUmMult: number;                   // solvency effect on grain cell size
  adjacencyAmount: number;              // acutance x agitation, 0 disables
  posGamma: number | null;              // print-gamma override (c41-in-e6)
  posLift: number;                      // lifted blacks (c41-in-e6)
  saturation: number;                   // dye-matrix saturation multiplier
  tintMult: [number, number, number];   // extra base-tint multiplier
  silverRetain: number;                 // bleach-bypass retention (color only)
}

// The stock's standard process: developing in "no particular developer" means
// the datasheet numbers as-is (solvency at the granularity reference point,
// no edge or compensation character, typical fog growth under push).
const NEUTRAL_DEV: DeveloperProfile = {
  id: 'd76', name: 'standard process',
  gammaRate: 1, solvency: SOLVENCY_REF, acutance: 0, compensating: 0,
  fogRate: 0.025, speedShiftStops: 0,
};

/**
 * Reduce the process state to per-build chemistry parameters. Developer and
 * agitation act on B&W stocks only; crossProcess and bleachBypass on color
 * stocks only; out-of-scope entries are inert, never an error. All defaults
 * (developer null, push 0, tempC null, standard agitation, no cross-process,
 * bleachBypass 0) reduce to the exact identity.
 */
function chemistryModel(stock: FilmStock, proc: ProcessState): ChemModel {
  const m: ChemModel = {
    gammaScale: [1, 1, 1], speedShiftLogE: 0,
    crossToe: [0, 0, 0], crossShoulder: [0, 0, 0], hasCross: false,
    fogAdd: 0, compensating: 0, grainMult: 1, cellUmMult: 1,
    adjacencyAmount: 0, posGamma: null, posLift: 0, saturation: 1,
    tintMult: [1, 1, 1], silverRetain: 0,
  };
  const push = clamp(proc.pushStops ?? 0, -2, 3);
  const timeFactor = pushTimeFactor(push);

  if (stock.type === 'bw-negative') {
    const dev = (proc.developer !== null && DEV_MAP.get(proc.developer)) || NEUTRAL_DEV;
    const tempC = clamp(proc.tempC ?? BW_STD_TEMP, 12, 30);
    const tEff = timeFactor
      * Math.pow(2, (tempC - BW_STD_TEMP) / TEMP_DOUBLE_C)
      * dev.gammaRate;
    const gs = kineticGammaScale(tEff, BW_GAMMA_INF_RATIO);
    m.gammaScale = [gs, gs, gs];
    m.speedShiftLogE = (PUSH_SPEED_GAIN_STOPS * push + dev.speedShiftStops) * LOG10_2;
    m.fogAdd = dev.fogRate * Math.max(0, push);
    const agit = AGITATION_FACTOR[proc.agitation] ?? 1;
    m.compensating = Math.min(COMP_MAX, dev.compensating * agit);
    m.adjacencyAmount = Math.min(ADJACENCY_MAX, dev.acutance * agit);
    m.grainMult = (1 + PUSH_GRAIN_PER_STOP * Math.max(0, push))
      * (1 + SOLVENCY_SIGMA_GAIN * (SOLVENCY_REF - dev.solvency));
    m.cellUmMult = 1 + SOLVENCY_CELL_GAIN * (SOLVENCY_REF - dev.solvency);
    return m;
  }

  // Color stocks: push kinetics, temperature error, cross-process, bleach
  // bypass. A cross-process choice that does not match the stock (e6-in-c41
  // on a negative, c41-in-e6 on a slide) is inert.
  const isSlide = stock.type === 'color-slide';
  const xpro = isSlide
    ? (proc.crossProcess === 'e6-in-c41' ? 'e6-in-c41' : null)
    : (proc.crossProcess === 'c41-in-e6' ? 'c41-in-e6' : null);
  const inC41 = isSlide ? xpro !== null : xpro === null;
  const stdTemp = inC41 ? C41_STD_TEMP : E6_STD_TEMP;
  const tempErr = clamp(
    (proc.tempC ?? stdTemp) - stdTemp, -COLOR_TEMP_ERR_MAX, COLOR_TEMP_ERR_MAX);
  const gsPush = kineticGammaScale(timeFactor, COLOR_GAMMA_INF_RATIO);
  // Reversal in its native E-6: the kinetic density growth of a longer first
  // development belongs to the first-developer NEGATIVE — it cannot add
  // density to the positive image. On the slide it shows up as a true speed
  // gain (below) plus a Dmax loss (the push fogAdd, applied at the
  // high-density end in buildFilmRuntime), so the positive's density-domain
  // gamma reshape gets no push factor. Cross-processed slides (e6-in-c41)
  // develop as negatives and keep the C-41 push kinetics.
  const slideInE6 = isSlide && xpro === null;
  const gsKin = slideInE6 ? 1 : gsPush;
  const xproGamma = xpro === 'e6-in-c41' ? XPRO_GAMMA : 1;
  for (let c = 0; c < 3; c++) {
    m.gammaScale[c] = clamp(
      gsKin * xproGamma
        * (1 + COLOR_TEMP_GAIN * tempErr)
        * (1 + COLOR_LAYER_TEMP_GAIN[c] * tempErr),
      0.4, 2.2);
  }
  if (slideInE6) m.speedShiftLogE = E6_PUSH_SPEED_STOPS * push * LOG10_2;
  m.fogAdd = COLOR_FOG_PER_STOP * Math.max(0, push);
  m.grainMult = 1 + PUSH_GRAIN_PER_STOP * Math.max(0, push);
  if (xpro === 'e6-in-c41') {
    m.hasCross = true;
    m.crossToe = [XPRO_TOE_SHIFT[0], XPRO_TOE_SHIFT[1], XPRO_TOE_SHIFT[2]];
    m.crossShoulder = [
      XPRO_SHOULDER_SHIFT[0], XPRO_SHOULDER_SHIFT[1], XPRO_SHOULDER_SHIFT[2]];
    m.saturation = XPRO_SATURATION;
    m.tintMult = [XPRO_TINT[0], XPRO_TINT[1], XPRO_TINT[2]];
    m.fogAdd += XPRO_BASE_FOG;
  } else if (xpro === 'c41-in-e6') {
    m.posGamma = C41E6_POS_GAMMA;
    m.posLift = C41E6_LIFT;
    m.saturation = C41E6_SATURATION;
    m.tintMult = [C41E6_TINT[0], C41E6_TINT[1], C41E6_TINT[2]];
  }
  m.silverRetain = clamp(proc.bleachBypass ?? 0, 0, 1);
  return m;
}

/**
 * Build the GPU-facing film runtime for one stock + edit state.
 *
 * Pure function, no DOM, no randomness; a call allocates only the returned
 * typed arrays and a few small scratch buffers (< 1 ms, see selftest).
 *
 * Pipeline per color record:
 *   1. Sample the H&D curve (monotone cubic) at 256 logE points in [-4, +4],
 *      shifted by the chemistry speed terms (push gains ~0.3 stop of true
 *      shadow speed per stop; developers add their own speed shift) and, for
 *      e6-in-c41 cross-processing, by per-layer toe/shoulder shifts of
 *      opposite sign (crossover).
 *   1b. Development chemistry, in the density domain (docs/chemistry.md):
 *      saturating kinetics scale the density above base with a toe-preserving
 *      reshape (midtones/highlights lift, the toe stays put), compensating
 *      developers compress above a mid-grey knee, push adds fog.
 *   2. Expiry, in the density domain: per-layer speed loss (negatives, blue
 *      record fastest) or dye fade (slides, cyan record fastest), a
 *      contrast contraction toward base, then fog. Negatives/B&W add fog
 *      with shoulder saturation
 *        D' = Dmin + (D - Dmin) * s + fog * (1 - (D - Dmin)*s / range)
 *      so fog lifts the toe fully and cannot exceed the shoulder (a saturated
 *      emulsion has no capacity left for fog silver). Reversal loses density
 *      to fog instead (first-developer fog and aging consume silver of the
 *      finished positive):
 *        D' = Dmin + (D - Dmin) * s - fog * ((D - Dmin)*s / range)
 *      so Dmax drops and blacks lift while highlights stay put.
 *   3. Convert to linear positive:
 *      - negatives are printed through an idealized paper:
 *          raw = 0.18 * 10^(gammaPrint * (D' - D_mid_fresh))
 *          pos = POS_MAX * (1 - exp(-raw / POS_MAX))   (paper toe soft-clip)
 *        The fresh middle-grey density is the print-balance reference, so
 *        expiry visibly lifts fog and shifts color instead of being
 *        renormalized away. Middle grey (logE = 0) lands at 0.167.
 *      - slides are direct: pos = 10^-(D' - Dmin_fresh), which puts middle
 *        grey at 10^-(density above base at logE 0) = 0.13..0.19 per stock.
 */
export function buildFilmRuntime(
  stock: FilmStock, state: EditState, imageW: number, imageH: number,
): FilmRuntimeExt {
  const isSlide = stock.type === 'color-slide';
  const isBw = stock.type === 'bw-negative';
  const gammaPrint = isBw ? PRINT_GAMMA_BW : PRINT_GAMMA_COLOR;
  const exp = expiryModel(state, stock.type);

  const proc: ProcessState = state.process ?? {
    developer: null, pushStops: 0, tempC: null,
    agitation: 'standard', crossProcess: 'none', bleachBypass: 0,
  };
  const chem = chemistryModel(stock, proc);
  // Reciprocity (docs/film-physics.md section 5): a per-layer log-exposure
  // shift, which is exactly the currency the curve sampler already speaks.
  const recip = reciprocityRuntime(stock, state.reciprocity);
  const posGamma = chem.posGamma ?? gammaPrint;
  const posLift = chem.posLift;
  const posCap = POS_MAX - posLift;
  // The print (docs/darkroom.md section 3). A negative is printed; a slide is
  // already the positive you look at, so every paper control is inert on a
  // reversal stock rather than doing something wrong to it. A colour negative
  // run in E-6 (chem.posGamma set) comes back as a transparency too, and is
  // treated the same way. With no paper state the module keeps its previous
  // idealized curve exactly, which is what every existing photograph carries.
  const paperState = state.paper ?? null;
  const paper = paperState !== null && !isSlide && chem.posGamma === null
    ? buildPaperCurve(paperState, paperFor(stock, paperState))
    : null;
  // Bleach bypass: track per-record developed density for the silver LUT.
  const silverD = chem.silverRetain > 0 && !isBw
    ? new Float64Array(LUT_SIZE * 3) : null;
  const silverDmin = [0, 0, 0];

  const lut = new Float32Array(LUT_SIZE * 3);
  const grainSigmaLut = new Float32Array(LUT_SIZE);

  // Scratch for the grain channel (green record / the single B&W record).
  const grainDensity = new Float64Array(LUT_SIZE);
  const grainPos = new Float64Array(LUT_SIZE);
  const grainRaw = new Float64Array(LUT_SIZE); // negatives: pre-soft-clip value
  // Local slope of the print curve per LUT index (paper path only): grain is a
  // density fluctuation on the NEGATIVE, so what reaches the eye is scaled by
  // the paper's gradient at that tone — grain prints hardest where the paper is
  // steepest, and dies in the paper's own toe and shoulder.
  const grainPaperGamma = new Float64Array(LUT_SIZE);
  // Per-record density, for the boolean-grain LAMBDA and dt/dD LUTs.
  const chanDensity = new Float64Array(LUT_SIZE * 3);

  const curves = [stock.curveR, stock.curveG, stock.curveB];
  const nChannels = isBw ? 1 : 3; // B&W: one record written to r, g and b
  for (let c = 0; c < nChannels; c++) {
    const cubic = cubicBuild(curves[c]);
    const n = cubic.ys.length;
    // Fresh-curve references (curves are monotone: increasing for negatives,
    // decreasing for slides).
    const dMinFresh = isSlide ? cubic.ys[n - 1] : cubic.ys[0];
    const dMaxFresh = isSlide ? cubic.ys[0] : cubic.ys[n - 1];
    const range = Math.max(0.5, dMaxFresh - dMinFresh);
    const dMidFresh = cubicEval(cubic, 0);
    const s = exp.contrastScale[c];
    // Chemistry fog (push, cross-process base fog) shares the expiry fog's
    // shoulder-saturating application below.
    const fog = Math.min(exp.fog[c] + chem.fogAdd, 0.45 * range); // keep D' strictly monotone
    const speedShift = exp.speedShift[c];
    const isGrainChannel = isBw ? c === 0 : c === 1;
    const gs = chem.gammaScale[c];
    const comp = chem.compensating;
    const crossToe = chem.crossToe[c];
    const crossShoulder = chem.crossShoulder[c];
    const recipShift = recip.logEShift[c];
    silverDmin[c] = dMinFresh;

    for (let i = 0; i < LUT_SIZE; i++) {
      const logE = LOGE_MIN + i * LOGE_STEP;
      let sampleE = logE - speedShift + chem.speedShiftLogE + recipShift;
      if (chem.hasCross) {
        const w = smooth01((logE - XPRO_CROSS_LO) / (XPRO_CROSS_HI - XPRO_CROSS_LO));
        sampleE += crossToe + (crossShoulder - crossToe) * w;
      }
      let d = cubicEval(cubic, sampleE);
      if (gs !== 1) {
        // Toe-preserving development-kinetics reshape (see TOE_X0).
        const x = d - dMinFresh;
        d = dMinFresh + x * (1 + (gs - 1) * (x / (x + TOE_X0)));
      }
      if (comp > 0) {
        // Compensating highlight compression above the fresh mid-grey knee;
        // soft knee, asymptotic slope 1 - comp, monotone for comp < 1.
        const xk = d - dMidFresh;
        if (xk > 0) d = dMidFresh + (xk * (COMP_XS + (1 - comp) * xk)) / (COMP_XS + xk);
      }
      const dd = (d - dMinFresh) * s;
      // Fog acts where the emulsion still has silver to give, which sits at
      // opposite ends of the two film types. Negatives / B&W: fog silver ADDS
      // density at the toe (shadow end), saturating toward the shoulder —
      // D' = Dmin + dd + fog * (1 - dd/range). Reversal: fog developed in the
      // first developer (push) and aging both CONSUME silver the reversal
      // image would otherwise keep, so density is lost at the high-density
      // end — Dmax drops and blacks lift while the clear highlight end
      // (dd = 0) stays untouched: D' = Dmin + dd - fog * (dd/range).
      const dExpired = isSlide
        ? dMinFresh + dd - fog * (dd / range)
        : dMinFresh + dd + fog * (1 - dd / range);

      let pos: number;
      let raw = 0;
      // Log paper exposure: the enlarger's light minus what the negative holds
      // back, measured from the density that prints as middle grey. A denser
      // negative passes less light, so it prints lighter — the second of the
      // two inversions that make a print a positive.
      const paperX = paper ? dMidFresh - dExpired : 0;
      const paperD = paper ? paper.imageDensity(paperX) : 0;
      if (isSlide) {
        pos = Math.pow(10, -(dExpired - dMinFresh));
      } else if (paper) {
        pos = paper.channelPositive(paperD, isBw ? 1 : c);
      } else {
        raw = MID_GREY * Math.pow(10, posGamma * (dExpired - dMidFresh));
        pos = posLift + posCap * (1 - Math.exp(-raw / posCap));
      }
      pos = clamp(pos, 0, POS_MAX);
      if (isBw) {
        // One silver record, three print channels: the paper's own base colour
        // and the toner's density-dependent hue shift are what separates them.
        const j = i * 3;
        if (paper) {
          lut[j] = clamp(paper.channelPositive(paperD, 0), 0, POS_MAX);
          lut[j + 1] = pos;
          lut[j + 2] = clamp(paper.channelPositive(paperD, 2), 0, POS_MAX);
        } else {
          lut[j] = pos; lut[j + 1] = pos; lut[j + 2] = pos;
        }
        chanDensity[j] = dExpired;
        chanDensity[j + 1] = dExpired;
        chanDensity[j + 2] = dExpired;
      } else {
        lut[i * 3 + c] = pos;
        chanDensity[i * 3 + c] = dExpired;
      }
      if (silverD) silverD[i * 3 + c] = dExpired;
      if (isGrainChannel) {
        grainDensity[i] = dExpired;
        grainPos[i] = pos;
        grainRaw[i] = raw;
        grainPaperGamma[i] = paper ? paper.gammaAt(paperX) : 0;
      }
    }
  }

  // --- grain: boolean point process ----------------------------------------
  // See the constants block at the top of this file for the model. The grain
  // DIAMETER is derived from the stock's measured rms granularity rather than
  // assumed, so a rendered flat patch reproduces the datasheet number; the
  // stock's `grainSizeUm` (the perceived grain scale, several times the
  // crystal size) sets the clump correlation length instead.
  const perceivedUm = clamp(state.grainSizeUm ?? stock.grainSizeUm, 0.5, 60);
  // Geometric multipliers: solvent developers shrink the crystal, push and
  // expiry coarsen it. They scale the whole grain geometry, so sigma follows
  // (sigma ~ grain diameter at fixed density).
  const geoMult = chem.cellUmMult * exp.grainMult * chem.grainMult;
  const sizeRatio = (perceivedUm / stock.grainSizeUm) * geoMult;
  const clumpUm = perceivedUm * geoMult;

  const sigma0 = stock.grainRms / 1000; // datasheet rms at D = 1.0, 48 µm
  // Developed density range per record: kappa (the density at p = 1) must cover
  // it, or the top of the curve would need more than one grain per cell.
  const dMinCh = [Infinity, Infinity, Infinity];
  const dMaxCh = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < LUT_SIZE; i++) {
    for (let c = 0; c < 3; c++) {
      const d = chanDensity[i * 3 + c];
      if (d < dMinCh[c]) dMinCh[c] = d;
      if (d > dMaxCh[c]) dMaxCh[c] = d;
    }
  }
  const kappa = clamp(
    GRAIN_KAPPA_MARGIN * Math.max(
      dMaxCh[0] - dMinCh[0], dMaxCh[1] - dMinCh[1], dMaxCh[2] - dMinCh[2]),
    0.6, 6);
  // Split the datasheet variance between grain counting and clumping, then
  // solve the counting half for the lattice spacing L:
  //   sigma_count^2 = (kappa * psi - 1) * L^2 / A   at D = 1
  // and the grain radius from phi = E[a]/L^2 = kappa / log10(e):
  //   rbar / L = sqrt(phi / (pi * areaShape))
  // Both are in µm on the film; the geometry multipliers (grain-size control,
  // solvency, push, expiry) scale L and rbar together, so sigma scales with
  // them linearly, as grain sigma does at fixed density.
  const sigmaCount = sigma0 * sizeRatio * Math.sqrt(1 - CLUMP_VARIANCE_FRACTION);
  const phi = kappa / LOG10E;
  const cellUm = sigmaCount
    * Math.sqrt(RMS_APERTURE_AREA_UM2 / Math.max(kappa * GRAIN_AREA_PSI - 1, 0.2));
  const radiusCells = Math.sqrt(phi / (Math.PI * GRAIN_AREA_SHAPE));
  // Clump half of the datasheet variance -> log-amplitude of the intensity
  // field. Fixed at the datasheet condition (unscaled clump length) so that
  // the clump sigma, like the counting sigma, grows linearly with grain size.
  const clumpAmp = Math.sqrt(
    (CLUMP_VARIANCE_FRACTION * sigma0 * sigma0 * RMS_APERTURE_AREA_UM2)
    / (CLUMP_CORR_AREA * stock.grainSizeUm * stock.grainSizeUm),
  );

  const frameUm = FRAME_LONG_UM[state.filmFormat] ?? FRAME_LONG_UM['35mm'];
  const longEdgePx = Math.max(1, Math.max(imageW, imageH));
  // Cell size in source-image pixels. No floor: below ~0.5 px the shader is in
  // the large-aperture limit and uses the analytic Gaussian with exactly this
  // model's variance, which is both correct and cheap.
  const grainSizePx = Math.max(1e-6, (cellUm / frameUm) * longEdgePx);
  const clumpCells = clumpUm / cellUm;

  // LAMBDA and dt/dD per record, plus the contract's linear-positive sigma LUT.
  const lambdaLut = new Float32Array(LUT_SIZE * 3);
  const dtPerDLut = new Float32Array(LUT_SIZE * 3);
  const tStep = 1 / (LUT_SIZE - 1);
  for (let i = 0; i < LUT_SIZE; i++) {
    const i0 = i === 0 ? 0 : i - 1;
    const i1 = i === LUT_SIZE - 1 ? LUT_SIZE - 1 : i + 1;
    const span = (i1 - i0) * tStep;
    for (let c = 0; c < 3; c++) {
      const d = chanDensity[i * 3 + c];
      lambdaLut[i * 3 + c] = Math.max(0, d - dMinCh[c]) * LN10;
      const dDdt = (chanDensity[i1 * 3 + c] - chanDensity[i0 * 3 + c]) / span;
      // dt/dD, sign preserved (negative for reversal stocks), magnitude capped
      // so the flat toe/shoulder cannot turn a small density fluctuation into
      // an unbounded index walk.
      const inv = dDdt === 0 ? GRAIN_MAX_DT_PER_D : 1 / dDdt;
      dtPerDLut[i * 3 + c] = clamp(inv, -GRAIN_MAX_DT_PER_D, GRAIN_MAX_DT_PER_D);
    }
  }

  // Contract LUT: sigma of the linear positive PER SOURCE PIXEL — the same
  // boolean-model variance the shader's analytic large-aperture limit uses,
  // evaluated at an aperture of one image pixel:
  //   var(D) = (kappa * psi * D - D^2) * cell_px^2 + c_eff^2 * D^2
  // The clump term is an aperture average of a field with correlation area
  // S_c = CLUMP_CORR_AREA * clump_px^2, so it only carries its full amplitude
  // while that area exceeds a pixel; below it, it averages down like the
  // counting term (which is what keeps preview, tile and export consistent —
  // both terms scale with the pixel's size on film).
  const clumpPx = clumpCells * grainSizePx;
  const clumpEff = clumpAmp * Math.min(1, Math.sqrt(CLUMP_CORR_AREA) * clumpPx);
  const gi = isBw ? 0 : 1; // grain reference record: green (or the B&W record)
  for (let i = 0; i < LUT_SIZE; i++) {
    const dAbove = Math.max(0, grainDensity[i] - dMinCh[gi]);
    const varD =
      Math.max(kappa * GRAIN_AREA_PSI * dAbove - dAbove * dAbove, 0)
      * grainSizePx * grainSizePx
      + clumpEff * clumpEff * dAbove * dAbove;
    // |d pos / d D| of the density -> linear-positive conversion:
    //   slides:           ln10 * pos
    //   printed on paper: ln10 * gamma_paper(x) * pos
    //   idealized paper:  ln10 * gammaPrint * raw * exp(-raw / posCap)
    const deriv = isSlide
      ? LN10 * grainPos[i]
      : paper
        ? LN10 * grainPaperGamma[i] * grainPos[i]
        : LN10 * posGamma * grainRaw[i] * Math.exp(-grainRaw[i] / posCap);
    grainSigmaLut[i] = clamp(Math.sqrt(varD) * deriv, 0, 0.6);
  }

  const grain: GrainRuntime = {
    lambdaLut,
    dtPerDLut,
    kappa,
    areaShape: GRAIN_AREA_PSI,
    radiusCells,
    radiusLogSigma: GRAIN_LOG_SIGMA,
    radiusTrunc: GRAIN_RADIUS_TRUNC,
    clumpCells,
    clumpAmp,
    layerScale: new Float32Array(isBw ? [1, 1, 1] : DYE_LAYER_SCALE),
    softEdge: isBw ? 0 : DYE_CLOUD_SOFT_EDGE,
    mono: isBw,
  };

  // --- B&W spectral weights ------------------------------------------------
  // The stock's own `bwWeights` are the fallback; when the stock has encoded
  // spectral sensitivity the weights are the DERIVED ones, which is the whole
  // point of docs/film-physics.md section 2 for a single-record emulsion: a
  // panchromatic film's RGB weighting is its taking matrix.
  const spectra = STOCK_SPECTRA[stock.id];
  let bwWeights: Float32Array | null = null;
  if (isBw) {
    let w: [number, number, number] =
      spectra?.bwWeights ?? stock.bwWeights ?? [1 / 3, 1 / 3, 1 / 3];
    if (state.bwMixer) {
      const m = state.bwMixer;
      const sum = m.r + m.g + m.b;
      // A custom mix must have usable positive net weight; otherwise fall back
      // to the stock's spectral sensitivity.
      if (sum > 0.05) w = [m.r / sum, m.g / sum, m.b / sum];
    } else {
      const sum = w[0] + w[1] + w[2];
      w = [w[0] / sum, w[1] / sum, w[2] / sum];
    }
    bwWeights = new Float32Array(w);
  }

  // --- bleach-bypass silver LUT --------------------------------------------
  // Developed-silver density above Dmin per logE index, luma-weighted across
  // the layers (the silver image normally removed by the bleach). The GPU
  // applies linear_out = pos * 10^(-retain * D_silver).
  let silverLut: Float32Array | null = null;
  if (silverD) {
    silverLut = new Float32Array(LUT_SIZE);
    for (let i = 0; i < LUT_SIZE; i++) {
      const ds =
        LUMA_W[0] * (silverD[i * 3] - silverDmin[0]) +
        LUMA_W[1] * (silverD[i * 3 + 1] - silverDmin[1]) +
        LUMA_W[2] * (silverD[i * 3 + 2] - silverDmin[2]);
      silverLut[i] = Math.max(0, ds);
    }
  }

  // --- dye matrix / taking matrix / base tint ------------------------------
  // With spectra the rendering matrix is DERIVED (layer densities -> dye
  // transmittance -> process illuminant -> Rec.2020, differentiated at the
  // neutral point and normalised so neutrals are preserved exactly); the
  // hand-tuned dyeMatrix only survives for a stock with no encoded spectra.
  // Cross-process saturation composes on top either way.
  //
  // It is a DENSITY-domain matrix: the gpu applies pos^dyeMatrix, not
  // dyeMatrix * pos, because the stages it stands for are linear in density
  // (see the comment at the dye-matrix line of the develop shader, and the
  // derivation in tools/spectra/generate.mjs). Rows summing to 1 is the
  // neutral-preserving condition in that domain, so composing a row-sum-1
  // saturation matrix on top keeps neutrals exact — it acts on the dye
  // densities, which is where a cross-processed film's extra colour is.
  let dyeMatrix: Float32Array = new Float32Array(
    spectra && !spectra.mono ? spectra.renderMatrix : stock.dyeMatrix);
  if (chem.saturation !== 1) dyeMatrix = composeSaturation(dyeMatrix, chem.saturation);
  const takingMatrix = new Float32Array(
    spectra && !spectra.mono ? spectra.takingMatrix : [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const baseTint = new Float32Array([
    stock.baseTint[0] * chem.tintMult[0],
    stock.baseTint[1] * chem.tintMult[1],
    stock.baseTint[2] * chem.tintMult[2],
  ]);

  // --- film MTF -------------------------------------------------------------
  // Sigmas are in micrometres on the film and scale to source pixels through
  // the same frame mapping the grain lattice uses, so the format changes the
  // rendered sharpness for the same reason it changes the rendered grain.
  const umToPx = longEdgePx / frameUm;
  const mtf50 = MTF50_CYC_MM[stock.id];
  let mtf: MtfRuntime | null = null;
  if (mtf50 !== undefined && mtf50 > 0) {
    // sigma is in units of 1/MTF50; MTF50 is cycles/mm, so 1000/f50 is µm.
    const s1Um = (1000 * MTF_MIXTURE.s1) / mtf50;
    const s2Um = (1000 * MTF_MIXTURE.s2) / mtf50;
    mtf = {
      sigmaPx: new Float32Array([s1Um * umToPx, s2Um * umToPx]),
      weights: new Float32Array([MTF_MIXTURE.w, 1 - MTF_MIXTURE.w]),
      mtf50CyclesPerMm: mtf50,
      sigmaUm: new Float32Array([s1Um, s2Um]),
      fittedMtf50CyclesPerMm: mtf50 * MTF_MIXTURE_F50,
      fitMaxError: MTF_MIXTURE.maxErr,
    };
  }

  // --- halation point spread ------------------------------------------------
  const halFit = halationFitFor(stock);
  const halTint = spectra
    ? new Float32Array(spectra.halationLayerWeights)
    : new Float32Array([1, 1, 1]);
  const halationPsf: HalationRuntime = {
    tint: halTint,
    sigmaPx: new Float32Array([
      halFit.sigmaUm[0] * umToPx, halFit.sigmaUm[1] * umToPx,
      halFit.sigmaUm[2] * umToPx]),
    weights: new Float32Array(halFit.weights),
    sigmaUm: new Float32Array(halFit.sigmaUm),
    ringUm: halFit.ringUm,
    radius50Um: halFit.radius50Um,
    radius50Px: halFit.radius50Um * umToPx,
    energy: halFit.energy,
    fitRmsError: halFit.rms,
  };

  return {
    takingMatrix,
    spectral: spectra !== undefined,
    mtf,
    halationPsf,
    reciprocity: recip,
    lut,
    grainSigmaLut,
    dyeMatrix,
    baseTint,
    grainSizePx,
    grainAmount: clamp(state.grainAmount, 0, 2),
    grainSeed: state.grainSeed >>> 0,
    halationStrength: stock.halation * clamp(state.halation, 0, 2),
    // Frame-adaptive halation is always applied when halation is active; the
    // control multiplies the adapted baseline rather than switching it off.
    halationAuto: state.halation > 0,
    grain,
    bwWeights,
    filmStrength: clamp(state.filmStrength, 0, 1),
    adjacencyAmount: chem.adjacencyAmount,
    adjacencyRadiusPx: chem.adjacencyAmount > 0
      ? (ADJACENCY_UM / frameUm) * longEdgePx : 0,
    silverRetain: silverLut ? chem.silverRetain : 0,
    silverLut,
  };
}
