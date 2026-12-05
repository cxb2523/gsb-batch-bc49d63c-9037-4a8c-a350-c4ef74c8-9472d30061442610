// Scan module selftest. Run from the repo with:
//   node web/src/scan/selftest.ts
// Same pattern as web/src/film/selftest.ts: only erasable TypeScript syntax so
// node's type stripping executes it directly, module specifiers built at
// runtime (extensionless static imports do not resolve under node, and literal
// '.ts' specifiers are rejected by tsc without allowImportingTsExtensions).
//
// The strategy is a closed loop: take a KNOWN scene-referred positive, expose
// it forward through a real stock's characteristic curves plus that stock's
// orange-mask base densities to synthesize a negative, digitise it with a lamp
// constant (and optionally a scanner tone curve), then invert it back and
// measure what came out. Nothing is asserted that is not measured, and the
// per-channel auto-levels baseline is implemented and run on the same frames
// so the crossover claim is a number, not a slogan.

export {};

type ScanModule = typeof import('./index');
type FilmModule = typeof import('../film/index');
type ScanStock = ScanModule['GENERIC_C41'];
type ScanAnalysis = ReturnType<ScanModule['analyzeScan']>;

const scan = (await import('./index' + '.ts')) as ScanModule;
const film = (await import('../film/index' + '.ts')) as FilmModule;
const {
  analyzeScan, invertScan, invertAutoLevels, forwardScan, buildScanCurve,
  curveGamma, describeAnalysis, genericFor, inversionScales, isInvertibleStock,
  recommendedOpts, registerScanHost, scanHost,
  GENERIC_C41, GENERIC_BW, SCAN_MID_GREY,
} = scan;
const { FILM_STOCKS, getStock } = film;

let failures = 0;
let checks = 0;
function assert(cond: boolean, msg: string): void {
  checks++;
  if (!cond) {
    failures++;
    console.error('FAIL: ' + msg);
  }
}

const asStock = (id: string): ScanStock => {
  const s = getStock(id);
  if (!s) throw new Error('missing stock ' + id);
  return s as unknown as ScanStock;
};

// ---------------------------------------------------------------------------
// Colour metrics
// ---------------------------------------------------------------------------
// Linear Rec.2020 (D65) -> XYZ -> CIE L*a*b*. The white point is the matrix's
// own row sums, so a neutral 1,1,1 lands exactly on L*=100, a*=b*=0.

const M_2020_XYZ = [
  0.6369580483, 0.1446169036, 0.1688809752,
  0.2627002120, 0.6779980715, 0.0593017165,
  0.0000000000, 0.0280726930, 1.0609850577,
];
const WHITE = [
  M_2020_XYZ[0] + M_2020_XYZ[1] + M_2020_XYZ[2],
  M_2020_XYZ[3] + M_2020_XYZ[4] + M_2020_XYZ[5],
  M_2020_XYZ[6] + M_2020_XYZ[7] + M_2020_XYZ[8],
];

function labOf(rgb: number[]): number[] {
  const x = (M_2020_XYZ[0] * rgb[0] + M_2020_XYZ[1] * rgb[1] + M_2020_XYZ[2] * rgb[2]) / WHITE[0];
  const y = (M_2020_XYZ[3] * rgb[0] + M_2020_XYZ[4] * rgb[1] + M_2020_XYZ[5] * rgb[2]) / WHITE[1];
  const z = (M_2020_XYZ[6] * rgb[0] + M_2020_XYZ[7] * rgb[1] + M_2020_XYZ[8] * rgb[2]) / WHITE[2];
  const f = (t: number): number =>
    (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const fx = f(Math.max(0, x));
  const fy = f(Math.max(0, y));
  const fz = f(Math.max(0, z));
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function deltaE76(a: number[], b: number[]): number {
  const la = labOf(a);
  const lb = labOf(b);
  return Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
}

const log2 = (v: number): number => Math.log2(Math.max(v, 1e-12));

// ---------------------------------------------------------------------------
// Synthetic test images
// ---------------------------------------------------------------------------

const PW = 8;   // patch width in pixels
const PH = 8;   // image height
const REBATE_COLS = 24;

interface Patch { name: string; rgb: number[]; neutral: boolean }

function neutralAt(logE: number): number[] {
  const v = SCAN_MID_GREY * Math.pow(10, logE);
  return [v, v, v];
}

function ramp(lo: number, hi: number, n: number): Patch[] {
  const out: Patch[] = [];
  for (let i = 0; i < n; i++) {
    const logE = lo + (hi - lo) * (i / (n - 1));
    out.push({ name: `grey ${logE.toFixed(2)}`, rgb: neutralAt(logE), neutral: true });
  }
  return out;
}

const COLOR_PATCHES: Patch[] = [
  { name: 'skin', rgb: [0.30, 0.20, 0.15], neutral: false },
  { name: 'sky', rgb: [0.16, 0.22, 0.40], neutral: false },
  { name: 'foliage', rgb: [0.08, 0.14, 0.06], neutral: false },
  { name: 'red', rgb: [0.35, 0.06, 0.05], neutral: false },
  { name: 'green', rgb: [0.07, 0.30, 0.08], neutral: false },
  { name: 'blue', rgb: [0.05, 0.08, 0.35], neutral: false },
  { name: 'yellow', rgb: [0.45, 0.42, 0.08], neutral: false },
];

/** Frame A: the neutral ramp anchors the extreme density of every channel. */
const FRAME_A: Patch[] = [...ramp(-2.2, 1.2, 12), ...COLOR_PATCHES];
/**
 * Frame B: a deep blue shadow and a bright orange highlight own the extremes
 * in R and B, which is what an ordinary photograph looks like. Any method that
 * derives its per-channel endpoints from scene statistics is wrong here; a
 * method that only measures the film base is not.
 */
const FRAME_B: Patch[] = [
  ...ramp(-1.5, 0.8, 10),
  ...COLOR_PATCHES,
  { name: 'deep blue shadow', rgb: [0.004, 0.012, 0.09], neutral: false },
  { name: 'orange highlight', rgb: [3.0, 1.2, 0.25], neutral: false },
];

interface TestImage { pixels: Float32Array; w: number; h: number; patches: Patch[] }

/** Solid patch blocks left to right, optionally followed by a clear rebate. */
function makePositive(patches: Patch[], withRebate: boolean): TestImage {
  const w = patches.length * PW + (withRebate ? REBATE_COLS : 0);
  const h = PH;
  const pixels = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const i = Math.floor(x / PW);
      // Beyond the patches: unexposed film (the rebate). 1e-9 is 30 stops
      // below middle grey — the forward model puts it exactly at base+fog.
      const rgb = i < patches.length ? patches[i].rgb : [1e-9, 1e-9, 1e-9];
      pixels[p] = rgb[0];
      pixels[p + 1] = rgb[1];
      pixels[p + 2] = rgb[2];
      pixels[p + 3] = 1;
    }
  }
  return { pixels, w, h, patches };
}

/** Centre pixel of patch i. */
function sample(img: { pixels: Float32Array; w: number }, i: number): number[] {
  const x = i * PW + (PW >> 1);
  const y = PH >> 1;
  const p = (y * img.w + x) * 4;
  return [img.pixels[p], img.pixels[p + 1], img.pixels[p + 2]];
}

const REBATE_RECT = (img: TestImage): { x: number; y: number; w: number; h: number } => ({
  x: (img.patches.length * PW + 4) / img.w,
  y: 0.1,
  w: (REBATE_COLS - 8) / img.w,
  h: 0.8,
});

// ---------------------------------------------------------------------------
// Error metrics over a reconstructed frame
// ---------------------------------------------------------------------------

interface Recon { pixels: Float32Array; w: number }

/**
 * Crossover, in stops. For each neutral patch, the per-channel deviation is
 * measured RELATIVE to the mid-grey patch, which removes any overall colour
 * cast and any exposure difference — what is left is precisely the inability
 * to keep the neutral axis neutral across the tone scale, i.e. crossover.
 */
function crossover(out: Recon, patches: Patch[]): { rms: number; max: number } {
  const idx: number[] = [];
  for (let i = 0; i < patches.length; i++) if (patches[i].neutral) idx.push(i);
  const mid = idx[Math.floor(idx.length / 2)];
  const vm = sample(out, mid);
  let sum = 0;
  let n = 0;
  let max = 0;
  for (const i of idx) {
    if (i === mid) continue;
    const v = sample(out, i);
    const eR = (log2(v[0]) - log2(vm[0])) - (log2(v[1]) - log2(vm[1]));
    const eB = (log2(v[2]) - log2(vm[2])) - (log2(v[1]) - log2(vm[1]));
    sum += eR * eR + eB * eB;
    n += 2;
    max = Math.max(max, Math.abs(eR), Math.abs(eB));
  }
  return { rms: Math.sqrt(sum / Math.max(1, n)), max };
}

/** Raw per-channel spread of the neutral patches, in stops (no WB applied). */
function neutralSpread(out: Recon, patches: Patch[]): number {
  let max = 0;
  for (let i = 0; i < patches.length; i++) {
    if (!patches[i].neutral) continue;
    const v = sample(out, i);
    max = Math.max(max, log2(Math.max(v[0], v[1], v[2])) - log2(Math.min(v[0], v[1], v[2])));
  }
  return max;
}

/**
 * dE76 against the reference positive after a single GLOBAL exposure match on
 * the mid-grey patch (absolute print exposure is the photographer's choice;
 * everything else is the method's responsibility).
 */
function deltaEStats(
  out: Recon, patches: Patch[], onlyNeutral: boolean,
): { mean: number; max: number } {
  const idx: number[] = [];
  for (let i = 0; i < patches.length; i++) if (patches[i].neutral) idx.push(i);
  const mid = idx[Math.floor(idx.length / 2)];
  const k = patches[mid].rgb[1] / Math.max(1e-9, sample(out, mid)[1]);
  let sum = 0;
  let n = 0;
  let max = 0;
  for (let i = 0; i < patches.length; i++) {
    if (onlyNeutral && !patches[i].neutral) continue;
    const v = sample(out, i).map((x) => x * k);
    const e = deltaE76(v, patches[i].rgb);
    sum += e;
    n++;
    max = Math.max(max, e);
  }
  return { mean: sum / Math.max(1, n), max };
}

function allFinite(a: Float32Array): boolean {
  for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return false;
  return true;
}

function identical(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ===========================================================================
// 1. Module surface and curve algebra
// ===========================================================================

assert(typeof analyzeScan === 'function', 'analyzeScan exported');
assert(typeof invertScan === 'function', 'invertScan exported');
assert(typeof forwardScan === 'function', 'forwardScan exported');
assert(typeof invertAutoLevels === 'function', 'invertAutoLevels baseline exported');
assert(GENERIC_C41.type === 'color-negative', 'GENERIC_C41 is a colour negative');
assert(GENERIC_BW.type === 'bw-negative', 'GENERIC_BW is a B&W negative');
assert(Math.abs(SCAN_MID_GREY - 0.18) < 1e-12, 'middle grey matches the film module (0.18)');
assert(isInvertibleStock({ type: 'color-negative' }) && isInvertibleStock({ type: 'bw-negative' }),
  'negatives are invertible');
assert(!isInvertibleStock({ type: 'color-slide' }), 'reversal stocks are not offered for inversion');
assert(genericFor(asStock('kodak-tri-x-400')).id === 'generic-bw', 'B&W stock falls back to the B&W generic');
assert(genericFor(null).id === 'generic-c41', 'unknown stock falls back to generic C-41');

{
  // The generic C-41 curve must actually be the dataset mean, not a guess.
  const cn = FILM_STOCKS.filter((s) => s.type === 'color-negative');
  const grid = [-2.2, -1.5, -1, -0.5, 0, 1, 2, 3];
  let worst = 0;
  const gen = buildScanCurve(GENERIC_C41.curveR);
  for (const x of grid) {
    let sum = 0;
    let n = 0;
    for (const s of cn) {
      for (const c of [s.curveR, s.curveG, s.curveB]) {
        sum += buildScanCurve(c).density(x);
        n++;
      }
    }
    worst = Math.max(worst, Math.abs(sum / n - gen.density(x)));
  }
  assert(cn.length === 6, `six colour-negative stocks in the dataset (got ${cn.length})`);
  assert(worst < 0.005, `generic C-41 curve is the dataset mean (max deviation ${worst.toFixed(4)} D)`);
  // Mean of the 18 layer gammas (0.55..0.71) is 0.621.
  const gGen = curveGamma(GENERIC_C41.curveR);
  let sumG = 0;
  let nG = 0;
  for (const s of cn) {
    for (const c of [s.curveR, s.curveG, s.curveB]) { sumG += curveGamma(c); nG++; }
  }
  assert(Math.abs(gGen - sumG / nG) < 0.005,
    `generic C-41 gamma is the dataset mean ${(sumG / nG).toFixed(3)} (got ${gGen.toFixed(3)})`);
  const gBw = curveGamma(GENERIC_BW.curveR);
  assert(gBw > 0.6 && gBw < 0.7, `generic B&W gamma ~0.64 (got ${gBw.toFixed(3)})`);
}

{
  // The inverse must be the true inverse of the same monotone interpolant.
  const stock = asStock('kodak-portra-400');
  let worst = 0;
  let worstToe = 0;
  for (const pts of [stock.curveR, stock.curveG, stock.curveB]) {
    const c = buildScanCurve(pts);
    for (let k = 0; k <= 200; k++) {
      const logE = -3.9 + (7.8 * k) / 200;
      const back = c.logE(c.density(logE));
      const err = Math.abs(back - logE);
      if (logE < -2) worstToe = Math.max(worstToe, err);
      else worst = Math.max(worst, err);
    }
  }
  assert(worst < 2e-3, `curve inverse exact to 2e-3 logE on the useful range (got ${worst.toExponential(2)})`);
  assert(worstToe < 0.01, `curve inverse stays exact in the extreme toe (got ${worstToe.toExponential(2)} logE)`);
  console.log(`inverse curve: max |logE| error ${worst.toExponential(2)} (body), ${worstToe.toExponential(2)} (toe)`);
}

{
  // Monotonicity and extrapolation sanity.
  const c = buildScanCurve(asStock('kodak-ektar-100').curveG);
  let mono = true;
  let prev = -Infinity;
  for (let k = 0; k <= 500; k++) {
    const d = -0.2 + (3.2 * k) / 500;
    const e = c.logE(d);
    if (!(e >= prev)) mono = false;
    prev = e;
  }
  assert(mono, 'inverse curve is monotone across and beyond its density range');
  assert(Number.isFinite(c.logE(-1)) && Number.isFinite(c.logE(10)),
    'inverse curve extrapolates finitely outside the datasheet range');
  assert(Number.isFinite(c.logE(NaN)), 'inverse curve is NaN-safe');
  const gamma = curveGamma(asStock('kodak-portra-400').curveG);
  assert(Math.abs(gamma - 0.60) < 0.005, `Portra 400 green gamma 0.60 (got ${gamma.toFixed(3)})`);
  const gr = curveGamma(asStock('kodak-portra-400').curveR);
  const gb = curveGamma(asStock('kodak-portra-400').curveB);
  assert(gb > gr * 1.05,
    `Portra 400 layer gammas differ by >5 % (R ${gr.toFixed(3)}, B ${gb.toFixed(3)}) — the crossover source`);
}

// ===========================================================================
// 2. Base measurement
// ===========================================================================

const PORTRA = asStock('kodak-portra-400');
const posA = makePositive(FRAME_A, true);
const posAnoreb = makePositive(FRAME_A, false);
const LAMP = 0.85; // scanner/lamp constant: a pure additive density offset

const negA = {
  pixels: forwardScan(posA.pixels, posA.w, posA.h, { stock: PORTRA, lamp: LAMP }),
  w: posA.w, h: posA.h,
};
const negAnoreb = {
  pixels: forwardScan(posAnoreb.pixels, posAnoreb.w, posAnoreb.h, { stock: PORTRA, lamp: LAMP }),
  w: posAnoreb.w, h: posAnoreb.h,
};

// True base density in the scan's units: the stock's own base plus -log10(lamp).
const trueBase = [
  PORTRA.curveR[0][1] - Math.log10(LAMP),
  PORTRA.curveG[0][1] - Math.log10(LAMP),
  PORTRA.curveB[0][1] - Math.log10(LAMP),
];

const anaRect = analyzeScan(negA.pixels, negA.w, negA.h, {
  baseRect: REBATE_RECT(posA), sourceType: 'camera',
});
{
  let worst = 0;
  for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(anaRect.baseDensity[c] - trueBase[c]));
  assert(anaRect.method === 'rect', 'an explicit rebate selection is used when given');
  assert(worst < 0.002, `picked rebate recovers the base to 0.002 D (got ${worst.toExponential(2)})`);
  assert(anaRect.baseSpread < 0.001, `picked rebate is uniform (SD ${anaRect.baseSpread.toExponential(2)})`);
  assert(anaRect.confidence > 0.85, `picked rebate is high confidence (${anaRect.confidence.toFixed(2)})`);
  assert(anaRect.sampleCount >= 16, 'rect sample count reported');
  console.log(`base from rebate: max error ${worst.toExponential(2)} D, confidence ${anaRect.confidence.toFixed(2)}`);
  // The orange mask is exactly the per-layer offset, not a colour cast:
  const rb = anaRect.baseDensity;
  assert(rb[2] > rb[1] && rb[1] > rb[0],
    `measured mask ordering B > G > R (${rb[0].toFixed(2)} / ${rb[1].toFixed(2)} / ${rb[2].toFixed(2)})`);
  assert(Math.abs((rb[2] - rb[0]) - (PORTRA.curveB[0][1] - PORTRA.curveR[0][1])) < 0.005,
    'measured mask spread matches the stock datasheet base spread');
}

const anaAutoReb = analyzeScan(negA.pixels, negA.w, negA.h, { sourceType: 'camera' });
{
  let worst = 0;
  for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(anaAutoReb.baseDensity[c] - trueBase[c]));
  assert(anaAutoReb.method === 'percentile', 'no rect given: percentile method');
  assert(worst < 0.01, `auto base with a rebate in frame is accurate to 0.01 D (got ${worst.toExponential(2)})`);
  assert(anaAutoReb.plateauFraction > 0.02,
    `a real rebate shows up as a density plateau (${(anaAutoReb.plateauFraction * 100).toFixed(1)} % of pixels)`);
  assert(anaAutoReb.baseSeparation > 0.5,
    `the rebate plateau is measurably isolated from the image tones (separation ${anaAutoReb.baseSeparation.toFixed(2)})`);
  assert(anaAutoReb.confidence > 0.6, `rebate in frame gives good confidence (${anaAutoReb.confidence.toFixed(2)})`);
}

const anaAutoNoReb = analyzeScan(negAnoreb.pixels, negAnoreb.w, negAnoreb.h, {});
{
  let worst = 0;
  for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(anaAutoNoReb.baseDensity[c] - trueBase[c]));
  // Without a rebate the estimate lands on the deepest shadow, which is above
  // base by the toe density at the darkest patch (logE -2.2 -> ~0.015 D).
  assert(worst < 0.03, `no rebate: base overestimated by less than 0.03 D (got ${worst.toFixed(4)})`);
  assert(anaAutoNoReb.baseDensity[1] >= trueBase[1] - 1e-6,
    'without a rebate the base estimate errs dense, never clear (no highlight blowout)');
  assert(anaAutoNoReb.baseSeparation < anaAutoReb.baseSeparation,
    `a shadow ramp is a less isolated plateau than a rebate`
    + ` (${anaAutoNoReb.baseSeparation.toFixed(2)} < ${anaAutoReb.baseSeparation.toFixed(2)})`);
  assert(anaAutoNoReb.confidence < anaAutoReb.confidence,
    `no rebate lowers confidence (${anaAutoNoReb.confidence.toFixed(2)} < ${anaAutoReb.confidence.toFixed(2)})`);
  console.log(`base without rebate: max error ${worst.toFixed(4)} D, confidence ${anaAutoNoReb.confidence.toFixed(2)}`);
}

{
  // Density range and lamp invariance of the analysis.
  const dark = new Float32Array(negA.pixels);
  for (let i = 0; i < dark.length; i += 4) {
    dark[i] *= 0.25; dark[i + 1] *= 0.25; dark[i + 2] *= 0.25;
  }
  const a2 = analyzeScan(dark, negA.w, negA.h, { baseRect: REBATE_RECT(posA) });
  const dLamp = Math.log10(4);
  let worst = 0;
  for (let c = 0; c < 3; c++) {
    worst = Math.max(worst, Math.abs((a2.baseDensity[c] - anaRect.baseDensity[c]) - dLamp));
  }
  assert(worst < 1e-3, `a 2-stop dimmer lamp shifts every base density by exactly log10(4) (err ${worst.toExponential(2)})`);
  let rangeErr = 0;
  for (let c = 0; c < 3; c++) rangeErr = Math.max(rangeErr, Math.abs(a2.densityRange[c] - anaRect.densityRange[c]));
  assert(rangeErr < 2e-3, `density range is lamp invariant (err ${rangeErr.toExponential(2)})`);
  assert(describeAnalysis(anaRect).startsWith('base D '), 'describeAnalysis renders a readout line');
  assert(describeAnalysis(anaRect).includes('confidence'), 'readout reports confidence');
}

// ===========================================================================
// 3. Round trip through the stock that shot the frame
// ===========================================================================

const invA = {
  pixels: invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA }),
  w: negA.w,
};
{
  assert(invA.pixels.length === negA.pixels.length, 'inversion returns an RGBA buffer of the same size');
  assert(allFinite(invA.pixels), 'inverted pixels are all finite');
  let alphaOk = true;
  for (let i = 3; i < invA.pixels.length; i += 4) if (invA.pixels[i] !== 1) alphaOk = false;
  assert(alphaOk, 'alpha is 1 everywhere (straight alpha, pipeline convention)');

  const spread = neutralSpread(invA, FRAME_A);
  const cross = crossover(invA, FRAME_A);
  const dEn = deltaEStats(invA, FRAME_A, true);
  const dEall = deltaEStats(invA, FRAME_A, false);
  console.log(`round trip (Portra 400, picked rebate): neutral spread ${spread.toFixed(4)} stops,`
    + ` crossover rms ${cross.rms.toFixed(4)} / max ${cross.max.toFixed(4)} stops,`
    + ` dE76 neutral mean ${dEn.mean.toFixed(3)} max ${dEn.max.toFixed(3)},`
    + ` all patches mean ${dEall.mean.toFixed(3)} max ${dEall.max.toFixed(3)}`);
  assert(spread < 0.02, `neutrals stay neutral: per-channel spread under 0.02 stops (got ${spread.toFixed(4)})`);
  assert(cross.rms < 0.01, `crossover rms under 0.01 stops (got ${cross.rms.toFixed(4)})`);
  assert(cross.max < 0.02, `worst-patch crossover under 0.02 stops (got ${cross.max.toFixed(4)})`);
  assert(dEn.max < 1.0, `neutral ramp reconstructs within dE76 1.0 (got ${dEn.max.toFixed(3)})`);
  assert(dEall.max < 2.0, `every patch reconstructs within dE76 2.0 (got ${dEall.max.toFixed(3)})`);

  // Tone ramp monotone and correctly scaled.
  let mono = true;
  for (let i = 1; i < 12; i++) {
    if (!(sample(invA, i)[1] > sample(invA, i - 1)[1])) mono = false;
  }
  assert(mono, 'reconstructed tone ramp is strictly monotone');
  const mid = sample(invA, 7)[1];
  const ref = FRAME_A[7].rgb[1];
  assert(Math.abs(log2(mid) - log2(ref)) < 0.05,
    `absolute exposure lands within 0.05 stops of the original scene (got ${(log2(mid) - log2(ref)).toFixed(4)})`);
  // Step spacing: the reconstruction must not add or remove contrast.
  let worstStep = 0;
  for (let i = 1; i < 12; i++) {
    const got = log2(sample(invA, i)[1]) - log2(sample(invA, i - 1)[1]);
    const want = log2(FRAME_A[i].rgb[1]) - log2(FRAME_A[i - 1].rgb[1]);
    worstStep = Math.max(worstStep, Math.abs(got - want));
  }
  assert(worstStep < 0.06, `ramp step spacing preserved to 0.06 stops (got ${worstStep.toFixed(4)})`);
}

{
  // The same frame inverted from the auto-detected base (no rebate available).
  const inv = { pixels: invertScan(negAnoreb.pixels, negAnoreb.w, negAnoreb.h, anaAutoNoReb, { stock: PORTRA }), w: negAnoreb.w };
  const cross = crossover(inv, FRAME_A);
  const dEn = deltaEStats(inv, FRAME_A, true);
  // Without a rebate the base is over-estimated by the toe density of the
  // darkest thing in the frame (0.014 D here). In the toe that is a large
  // FRACTION of the density above base, so the deepest patches (5 stops under
  // middle grey) move by tenths of a stop — which is why the crossover figure
  // in stops is much larger than the perceptual error, and why the panel asks
  // for a rebate pick when it can get one.
  console.log(`round trip (auto base, no rebate): crossover rms ${cross.rms.toFixed(4)} stops,`
    + ` dE76 neutral mean ${dEn.mean.toFixed(3)} max ${dEn.max.toFixed(3)}`);
  assert(dEn.max < 2, `auto base neutral ramp within dE76 2 (got ${dEn.max.toFixed(3)})`);
  assert(dEn.mean < 0.6, `auto base mean neutral error under dE76 0.6 (got ${dEn.mean.toFixed(3)})`);
  assert(cross.rms < 0.35, `auto base crossover under 0.35 stops rms (got ${cross.rms.toFixed(4)})`);
  assert(allFinite(inv.pixels), 'auto-base inversion is finite');
}

// ===========================================================================
// 4. Invariances and determinism
// ===========================================================================

{
  // Scanner exposure (lamp) invariance: the whole point of measuring the base.
  for (const k of [0.25, 4]) {
    const neg = forwardScan(posA.pixels, posA.w, posA.h, { stock: PORTRA, lamp: LAMP * k });
    const ana = analyzeScan(neg, posA.w, posA.h, { baseRect: REBATE_RECT(posA) });
    const inv = invertScan(neg, posA.w, posA.h, ana, { stock: PORTRA });
    let worst = 0;
    for (let i = 0; i < FRAME_A.length; i++) {
      const a = sample({ pixels: inv, w: posA.w }, i);
      const b = sample(invA, i);
      for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(log2(a[c]) - log2(b[c])));
    }
    assert(worst < 0.01, `scanner exposure x${k} changes nothing (max ${worst.toExponential(2)} stops)`);
  }
}

{
  // Determinism: identical input, bit-identical output, twice.
  const a = invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA });
  const b = invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA });
  assert(identical(a, b), 'inversion is bit-deterministic');
  const an1 = analyzeScan(negA.pixels, negA.w, negA.h, { baseRect: REBATE_RECT(posA) });
  assert(an1.baseDensity[0] === anaRect.baseDensity[0]
    && an1.baseDensity[1] === anaRect.baseDensity[1]
    && an1.baseDensity[2] === anaRect.baseDensity[2], 'analysis is bit-deterministic');
  const src = new Float32Array(negA.pixels);
  invertScan(src, negA.w, negA.h, anaRect, { stock: PORTRA });
  assert(identical(src, negA.pixels), 'inversion does not modify its input');
}

{
  // Reversibility: expose the reconstruction back onto the same stock and the
  // negative must come back.
  const re = forwardScan(invA.pixels, negA.w, negA.h, { stock: PORTRA, lamp: LAMP });
  let worst = 0;
  for (let i = 0; i < FRAME_A.length; i++) {
    const a = sample({ pixels: re, w: negA.w }, i);
    const b = sample(negA, i);
    for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(log2(a[c]) - log2(b[c])));
  }
  console.log(`reversibility: re-exposed negative matches to ${worst.toFixed(4)} stops`);
  assert(worst < 0.03, `forward(invert(negative)) reproduces the negative to 0.03 stops (got ${worst.toFixed(4)})`);
}

// ===========================================================================
// 5. THE PRODUCT CLAIM: stock curves versus per-channel auto levels
// ===========================================================================

/**
 * Reproduction gamma: least-squares slope of log2(reconstructed green) against
 * log2(scene green) over the neutral patches. 1.0 means the method rendered
 * the tone scale at the scene's own contrast. It is printed, never used to
 * normalize a result — the crossover figures below are raw.
 */
function reproGamma(out: Recon, patches: Patch[]): number {
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let n = 0;
  for (let i = 0; i < patches.length; i++) {
    if (!patches[i].neutral) continue;
    const x = log2(patches[i].rgb[1]);
    const y = log2(sample(out, i)[1]);
    sx += x; sy += y; sxx += x * x; sxy += x * y; n++;
  }
  return (n * sxy - sx * sy) / Math.max(1e-9, n * sxx - sx * sx);
}

interface Method {
  name: string;
  /** Does this method get to see the film rebate? */
  rebate: boolean;
  run(neg: Float32Array, w: number, h: number, img: TestImage): Recon;
}

const METHODS: Method[] = [
  {
    // The workflow the Scan panel offers: include the rebate, pick it.
    name: 'stock curves (rebate picked)',
    rebate: true,
    run: (neg, w, h, img) => ({
      pixels: invertScan(neg, w, h,
        analyzeScan(neg, w, h, { baseRect: REBATE_RECT(img) }), { stock: PORTRA }),
      w,
    }),
  },
  {
    // Same, but the base is found automatically from the density histogram.
    name: 'stock curves (auto base, rebate in frame)',
    rebate: true,
    run: (neg, w, h) => ({
      pixels: invertScan(neg, w, h, analyzeScan(neg, w, h, {}), { stock: PORTRA }),
      w,
    }),
  },
  {
    // The hardest case for us: a frame cropped to the image area.
    name: 'stock curves (auto base, no rebate)',
    rebate: false,
    run: (neg, w, h) => ({
      pixels: invertScan(neg, w, h, analyzeScan(neg, w, h, {}), { stock: PORTRA }),
      w,
    }),
  },
  {
    // Photoshop "Invert + per-channel Auto Levels".
    name: 'auto levels (linear, per channel)',
    rebate: false,
    run: (neg, w, h) => ({ pixels: invertAutoLevels(neg, w, h, { mode: 'linear' }), w }),
  },
  {
    // The better naive method: per-channel min/max in the density domain.
    name: 'auto levels (density balance)',
    rebate: false,
    run: (neg, w, h) => ({ pixels: invertAutoLevels(neg, w, h, { mode: 'density' }), w }),
  },
];

function compare(label: string, patches: Patch[]): Map<string, number> {
  const withReb = makePositive(patches, true);
  const noReb = makePositive(patches, false);
  const negReb = forwardScan(withReb.pixels, withReb.w, withReb.h, { stock: PORTRA, lamp: LAMP });
  const negNo = forwardScan(noReb.pixels, noReb.w, noReb.h, { stock: PORTRA, lamp: LAMP });
  const out = new Map<string, number>();
  console.log(`\n-- ${label} --`);
  for (const m of METHODS) {
    // The baselines never see the rebate: it would become their white point,
    // and nobody feeds a rebate to Auto Levels on purpose.
    const src = m.rebate ? withReb : noReb;
    const n = m.rebate ? negReb : negNo;
    const r = m.run(n, src.w, src.h, src);
    const cross = crossover(r, patches);
    const dEn = deltaEStats(r, patches, true);
    out.set(m.name, cross.rms);
    console.log(`  ${m.name.padEnd(40)} crossover rms ${cross.rms.toFixed(4)} max ${cross.max.toFixed(4)} stops |`
      + ` neutral dE76 mean ${dEn.mean.toFixed(2)} max ${dEn.max.toFixed(2)} |`
      + ` repro gamma ${reproGamma(r, patches).toFixed(2)}`);
    assert(allFinite(r.pixels), `${m.name}: output finite (${label})`);
  }
  return out;
}

/** Ratio with a floor, so a near-perfect reference cannot print infinity. */
const ratio = (a: number, b: number): number => a / Math.max(b, 1e-4);

const cmpA = compare('Frame A: neutral patches anchor both ends (best case for levels)', FRAME_A);
const cmpB = compare('Frame B: coloured subject owns the extremes (an ordinary photograph)', FRAME_B);

const LIN = 'auto levels (linear, per channel)';
const DEN = 'auto levels (density balance)';
const PICK = 'stock curves (rebate picked)';
const AUTO_REB = 'stock curves (auto base, rebate in frame)';
const AUTO_NO = 'stock curves (auto base, no rebate)';

{
  const stockA = cmpA.get(PICK) as number;
  const autoRebA = cmpA.get(AUTO_REB) as number;
  const autoNoA = cmpA.get(AUTO_NO) as number;
  const linA = cmpA.get(LIN) as number;
  const denA = cmpA.get(DEN) as number;
  assert(stockA < 0.005, `Frame A: stock curves hold crossover under 0.005 stops (${stockA.toFixed(4)})`);
  assert(linA > 0.2, `Frame A: linear auto levels crosses over badly (${linA.toFixed(4)} stops)`);
  assert(stockA < linA / 10, `Frame A: stock curves beat linear auto levels by >10x (${ratio(linA, stockA).toFixed(0)}x)`);
  assert(stockA < denA / 5, `Frame A: stock curves beat density balance by >5x (${ratio(denA, stockA).toFixed(0)}x)`);
  assert(autoRebA < linA / 10, `Frame A: auto base with a rebate in frame beats linear auto levels by >10x`);
  assert(autoNoA < linA, `Frame A: even with no rebate at all, stock curves beat linear auto levels`);
  console.log(`\nFrame A ratios: linear/stock ${ratio(linA, stockA).toFixed(0)}x,`
    + ` density-balance/stock ${ratio(denA, stockA).toFixed(0)}x,`
    + ` linear/(no rebate) ${ratio(linA, autoNoA).toFixed(1)}x`);

  const stockB = cmpB.get(PICK) as number;
  const autoNoB = cmpB.get(AUTO_NO) as number;
  const linB = cmpB.get(LIN) as number;
  const denB = cmpB.get(DEN) as number;
  assert(stockB < 0.005, `Frame B: stock-curve crossover stays under 0.005 stops (${stockB.toFixed(4)})`);
  assert(stockB < linB / 10, `Frame B: stock curves beat linear auto levels by >10x (${ratio(linB, stockB).toFixed(0)}x)`);
  assert(stockB < denB / 10, `Frame B: stock curves beat density balance by >10x (${ratio(denB, stockB).toFixed(0)}x)`);
  assert(autoNoB < denB / 5, `Frame B: stock curves without a rebate still beat density balance by >5x`);
  assert(denB > denA * 5,
    `density balance falls apart when the scene, not the film, sets the endpoints (${denA.toFixed(4)} -> ${denB.toFixed(4)} stops)`);
  assert(linB > linA,
    `linear auto levels also degrades on a coloured scene (${linA.toFixed(4)} -> ${linB.toFixed(4)} stops)`);
  console.log(`Frame B ratios: linear/stock ${ratio(linB, stockB).toFixed(0)}x,`
    + ` density-balance/stock ${ratio(denB, stockB).toFixed(0)}x`);
}

{
  // Scene-content invariance: the same negative, cropped differently, must
  // invert identically through the curves. Auto levels cannot do this.
  const pos = makePositive(FRAME_B, true);
  const neg = forwardScan(pos.pixels, pos.w, pos.h, { stock: PORTRA, lamp: LAMP });
  // Crop away the two extreme patches but KEEP the rebate, so the only thing
  // that changed is the scene content — which is what the claim is about.
  const keep = FRAME_B.length - 2;
  const cropW = keep * PW + REBATE_COLS;
  const cropped = new Float32Array(cropW * PH * 4);
  for (let y = 0; y < PH; y++) {
    for (let x = 0; x < cropW; x++) {
      // Source column: patches 0..keep-1, then the rebate columns.
      const sx = x < keep * PW ? x : x - keep * PW + FRAME_B.length * PW;
      const s = (y * pos.w + sx) * 4;
      const d = (y * cropW + x) * 4;
      cropped[d] = neg[s]; cropped[d + 1] = neg[s + 1];
      cropped[d + 2] = neg[s + 2]; cropped[d + 3] = 1;
    }
  }
  const cropRect = { x: (keep * PW + 4) / cropW, y: 0.1, w: (REBATE_COLS - 8) / cropW, h: 0.8 };
  const anaFull = analyzeScan(neg, pos.w, PH, { baseRect: REBATE_RECT(pos) });
  const invFull = invertScan(neg, pos.w, PH, anaFull, { stock: PORTRA });
  const anaCrop = analyzeScan(cropped, cropW, PH, { baseRect: cropRect });
  const invCrop = invertScan(cropped, cropW, PH, anaCrop, { stock: PORTRA });
  let worstStock = 0;
  for (let i = 0; i < FRAME_B.length - 2; i++) {
    const a = sample({ pixels: invFull, w: pos.w }, i);
    const b = sample({ pixels: invCrop, w: cropW }, i);
    for (let c = 0; c < 3; c++) worstStock = Math.max(worstStock, Math.abs(log2(a[c]) - log2(b[c])));
  }
  // The baselines get the same two crops with the rebate removed (they are
  // never fed a rebate — see METHODS).
  const posNo = makePositive(FRAME_B, false);
  const negNo = forwardScan(posNo.pixels, posNo.w, posNo.h, { stock: PORTRA, lamp: LAMP });
  const cropNoW = keep * PW;
  const cropNo = new Float32Array(cropNoW * PH * 4);
  for (let y = 0; y < PH; y++) {
    for (let x = 0; x < cropNoW; x++) {
      const s = (y * posNo.w + x) * 4;
      const d = (y * cropNoW + x) * 4;
      cropNo[d] = negNo[s]; cropNo[d + 1] = negNo[s + 1];
      cropNo[d + 2] = negNo[s + 2]; cropNo[d + 3] = 1;
    }
  }
  const alFull = invertAutoLevels(negNo, posNo.w, PH, { mode: 'linear' });
  const alCrop = invertAutoLevels(cropNo, cropNoW, PH, { mode: 'linear' });
  let worstAl = 0;
  for (let i = 0; i < keep; i++) {
    const a = sample({ pixels: alFull, w: posNo.w }, i);
    const b = sample({ pixels: alCrop, w: cropNoW }, i);
    for (let c = 0; c < 3; c++) worstAl = Math.max(worstAl, Math.abs(log2(a[c]) - log2(b[c])));
  }
  console.log(`crop invariance: stock curves ${worstStock.toFixed(4)} stops, auto levels ${worstAl.toFixed(4)} stops`);
  assert(worstStock < 0.01, `re-cropping the frame does not move the stock-curve result (${worstStock.toExponential(2)} stops)`);
  assert(worstAl > 0.3, `auto levels moves a lot when the crop changes (${worstAl.toFixed(4)} stops)`);
  assert(worstAl > worstStock * 20, `auto levels is ${(worstAl / Math.max(worstStock, 1e-6)).toFixed(0)}x more crop-dependent`);
}

// ===========================================================================
// 6. Wrong stock, and the generic fallback
// ===========================================================================

{
  const pos = makePositive(FRAME_B, true);
  const neg = forwardScan(pos.pixels, pos.w, pos.h, { stock: PORTRA, lamp: LAMP });
  const ana = analyzeScan(neg, pos.w, pos.h, { baseRect: REBATE_RECT(pos) });
  const right = { pixels: invertScan(neg, pos.w, pos.h, ana, { stock: PORTRA }), w: pos.w };
  const rightX = crossover(right, FRAME_B).rms;
  const results: [string, number][] = [];
  for (const id of ['kodak-gold-200', 'kodak-ektar-100', 'fuji-superia-400']) {
    const wrong = { pixels: invertScan(neg, pos.w, pos.h, ana, { stock: asStock(id) }), w: pos.w };
    const x = crossover(wrong, FRAME_B).rms;
    results.push([id, x]);
    assert(allFinite(wrong.pixels), `${id}: mismatched-stock inversion is finite`);
    assert(x > rightX, `${id}: the wrong stock is measurably worse than the right one`);
  }
  const gen = { pixels: invertScan(neg, pos.w, pos.h, ana, { stock: null }), w: pos.w };
  const genX = crossover(gen, FRAME_B).rms;
  const linB = cmpB.get(LIN) as number;
  const denB = cmpB.get(DEN) as number;
  console.log(`\nwrong/unknown stock on a Portra 400 negative (crossover rms, stops):`);
  console.log(`  correct stock            ${rightX.toFixed(4)}`);
  for (const [id, x] of results) console.log(`  ${id.padEnd(24)} ${x.toFixed(4)}`);
  console.log(`  generic C-41 fallback    ${genX.toFixed(4)}`);
  console.log(`  auto levels (linear)     ${linB.toFixed(4)}`);
  console.log(`  auto levels (density)    ${denB.toFixed(4)}`);
  assert(genX < linB / 5, `generic C-41 fallback still beats linear auto levels by >5x (${(linB / genX).toFixed(1)}x)`);
  assert(genX < denB, `generic C-41 fallback beats density balance on a real scene (${(denB / genX).toFixed(1)}x)`);
  for (const [id, x] of results) {
    assert(x < linB / 5, `${id} (wrong stock) still beats linear auto levels by >5x (${(linB / x).toFixed(1)}x)`);
  }
  assert(genX > rightX, 'the generic fallback is worse than naming the right stock (so the picker earns its place)');
}

// ===========================================================================
// 6b. Mask-anchored base: taking the mask SHAPE from the stock
// ===========================================================================

{
  const { maskAnchoredBase } = scan;
  // A picked rebate is a direct measurement of all three base densities, so
  // the datasheet is not needed and must not override it.
  const anchoredFromRect = maskAnchoredBase(anaRect, PORTRA);
  let rectDelta = 0;
  for (let c = 0; c < 3; c++) rectDelta = Math.max(rectDelta, Math.abs(anchoredFromRect[c] - anaRect.baseDensity[c]));
  assert(rectDelta < 0.002,
    `on a picked rebate the datasheet mask agrees with the measurement to 0.002 D (${rectDelta.toExponential(2)})`);
  const withMask = invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA, maskFromStock: true });
  const withoutMask = invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA, maskFromStock: false });
  assert(identical(withoutMask, invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA })),
    'a picked rebate defaults to the measured base, not the datasheet');
  assert(crossover({ pixels: withMask, w: negA.w }, FRAME_A).rms < 0.005,
    'the datasheet mask would have worked on the picked rebate too');

  // Without a rebate it is the difference between a usable inversion and a
  // scene-coloured one: three independent per-channel minima inherit the
  // colour of the darkest subject.
  for (const [label, patches] of [['Frame A', FRAME_A], ['Frame B', FRAME_B]] as [string, Patch[]][]) {
    const pos = makePositive(patches, false);
    const neg = forwardScan(pos.pixels, pos.w, pos.h, { stock: PORTRA, lamp: LAMP });
    const ana = analyzeScan(neg, pos.w, pos.h, {});
    const on = crossover({ pixels: invertScan(neg, pos.w, pos.h, ana, { stock: PORTRA, maskFromStock: true }), w: pos.w }, patches).rms;
    const offX = crossover({ pixels: invertScan(neg, pos.w, pos.h, ana, { stock: PORTRA, maskFromStock: false }), w: pos.w }, patches).rms;
    console.log(`mask-anchored base, no rebate (${label}): ${offX.toFixed(4)} -> ${on.toFixed(4)} stops`
      + ` (${ratio(offX, on).toFixed(1)}x)`);
    assert(on < offX / 3, `${label}: the stock's own mask spread beats three independent minima by >3x`);
    assert(on < 0.1, `${label}: mask-anchored auto base holds crossover under 0.1 stops (${on.toFixed(4)})`);
  }
  // Honest limit of the anchor: it is only as good as the stock's own mask
  // spread. Naming the right stock removes the colour error entirely (the
  // residual becomes a UNIFORM density offset, i.e. a fraction of a stop of
  // print exposure); naming a neighbouring stock leaves its 0.01-0.02 D
  // datasheet difference behind, which in the deep toe is worth as much as
  // three independent minima were. It never makes things materially worse,
  // and it is the reason the panel asks for the stock and offers the pick.
  const posB = makePositive(FRAME_B, false);
  const negB = forwardScan(posB.pixels, posB.w, posB.h, { stock: PORTRA, lamp: LAMP });
  const anaB = analyzeScan(negB, posB.w, posB.h, {});
  const wrongOn = crossover({ pixels: invertScan(negB, posB.w, posB.h, anaB, { stock: asStock('kodak-gold-200'), maskFromStock: true }), w: posB.w }, FRAME_B).rms;
  const wrongOff = crossover({ pixels: invertScan(negB, posB.w, posB.h, anaB, { stock: asStock('kodak-gold-200'), maskFromStock: false }), w: posB.w }, FRAME_B).rms;
  console.log(`mask anchor with the WRONG stock (Gold 200 on a Portra negative, no rebate):`
    + ` ${wrongOff.toFixed(4)} -> ${wrongOn.toFixed(4)} stops`);
  assert(wrongOn < wrongOff * 1.1, 'anchoring on a neighbouring stock is not materially worse than independent minima');
  const rightBase = maskAnchoredBase(anaB, PORTRA);
  const trueB = [PORTRA.curveR[0][1], PORTRA.curveG[0][1], PORTRA.curveB[0][1]].map((v) => v - Math.log10(LAMP));
  const errs = rightBase.map((v, c) => v - trueB[c]);
  const spread = Math.max(...errs) - Math.min(...errs);
  console.log(`  with the right stock the residual base error is uniform:`
    + ` ${errs.map((e) => e.toFixed(3)).join(' / ')} D (spread ${spread.toExponential(2)})`);
  assert(spread < 1e-6,
    `with the right stock the residual base error is achromatic — a print-exposure shift, not a cast (spread ${spread.toExponential(2)} D)`);
}

// ===========================================================================
// 7. Scanner tone curve and density-range normalization (the flatbed case)
// ===========================================================================

{
  // A flatbed applying a per-channel tone curve: density multiplied by
  // [1.0, 1.06, 1.12]. Base subtraction cannot see it (it is a slope, not an
  // offset); the stock's own gamma ratio can.
  const scale: [number, number, number] = [1.0, 1.06, 1.12];
  // Frame A: the scene's extremes are neutral, which is the assumption range
  // normalization rests on (the limitation is asserted below on Frame B).
  const pos = makePositive(FRAME_A, true);
  const neg = forwardScan(pos.pixels, pos.w, pos.h, { stock: PORTRA, lamp: LAMP, densityScale: scale });
  const ana = analyzeScan(neg, pos.w, pos.h, { baseRect: REBATE_RECT(pos), sourceType: 'flatbed' });
  const off = { pixels: invertScan(neg, pos.w, pos.h, ana, { stock: PORTRA, normalizeRange: false }), w: pos.w };
  const on = { pixels: invertScan(neg, pos.w, pos.h, ana, { stock: PORTRA, normalizeRange: true }), w: pos.w };
  const xOff = crossover(off, FRAME_A).rms;
  const xOn = crossover(on, FRAME_A).rms;
  const scales = inversionScales(ana, { stock: PORTRA, normalizeRange: true });
  console.log(`\nflatbed tone curve [1.00, 1.06, 1.12]: crossover ${xOff.toFixed(4)} -> ${xOn.toFixed(4)} stops`
    + ` (estimated density scales ${scales.map((v) => v.toFixed(3)).join(' / ')})`);
  assert(xOn < xOff / 2, `range normalization halves the scanner-gamma crossover (${(xOff / xOn).toFixed(1)}x)`);
  // Only RATIOS to the reference channel are recoverable: an overall density
  // scale is indistinguishable from the roll having been developed to a
  // different gamma, and it is a contrast change, not crossover.
  assert(Math.abs(scales[0] - scale[1] / scale[0]) < 0.02,
    `estimated red density scale ~${(scale[1] / scale[0]).toFixed(3)} (got ${scales[0].toFixed(3)})`);
  assert(Math.abs(scales[2] - scale[1] / scale[2]) < 0.02,
    `estimated blue density scale ~${(scale[1] / scale[2]).toFixed(3)} (got ${scales[2].toFixed(3)})`);
  assert(scales[1] === 1, 'green is the untouched reference channel');
  assert(recommendedOpts('flatbed').normalizeRange, 'flatbed defaults to range normalization');
  assert(!recommendedOpts('camera').normalizeRange, 'a linear camera scan does not need range normalization');
  assert(recommendedOpts('flatbed').basePercentile > recommendedOpts('camera').basePercentile,
    'flatbed uses a wider base percentile (frames are cropped to the image area)');

  // ...and it must not damage a scan that did not need it.
  const clean = forwardScan(pos.pixels, pos.w, pos.h, { stock: PORTRA, lamp: LAMP });
  const anaC = analyzeScan(clean, pos.w, pos.h, { baseRect: REBATE_RECT(pos) });
  const cOff = crossover({ pixels: invertScan(clean, pos.w, pos.h, anaC, { stock: PORTRA }), w: pos.w }, FRAME_A).rms;
  const cOn = crossover({ pixels: invertScan(clean, pos.w, pos.h, anaC, { stock: PORTRA, normalizeRange: true }), w: pos.w }, FRAME_A).rms;
  assert(cOn < 0.01, `normalization on a clean linear scan stays harmless (${cOff.toFixed(4)} -> ${cOn.toFixed(4)})`);
  const flat = inversionScales(anaC, { stock: PORTRA, normalizeRange: false });
  assert(flat[0] === 1 && flat[1] === 1 && flat[2] === 1, 'normalization off means no scaling at all');

  // The documented limitation, measured rather than hand-waved: on a frame
  // whose extremes are strongly coloured the range ratio is the scene's, not
  // the film's, and normalization does harm. This is why it is a visible
  // switch, off by default for camera scans.
  const posB = makePositive(FRAME_B, true);
  const negB = forwardScan(posB.pixels, posB.w, posB.h, { stock: PORTRA, lamp: LAMP });
  const anaB = analyzeScan(negB, posB.w, posB.h, { baseRect: REBATE_RECT(posB) });
  const bOff = crossover({ pixels: invertScan(negB, posB.w, posB.h, anaB, { stock: PORTRA }), w: posB.w }, FRAME_B).rms;
  const bOn = crossover({ pixels: invertScan(negB, posB.w, posB.h, anaB, { stock: PORTRA, normalizeRange: true }), w: posB.w }, FRAME_B).rms;
  console.log(`range normalization on a colour-anchored scene: ${bOff.toFixed(4)} -> ${bOn.toFixed(4)} stops (a known limitation)`);
  assert(bOn > bOff, 'range normalization is measurably wrong when the scene sets the endpoints (documented)');
  assert(bOn < (cmpB.get(DEN) as number),
    'even mis-applied, range normalization stays better than density-balance auto levels');
}

// ===========================================================================
// 8. Black and white
// ===========================================================================

{
  const TRIX = asStock('kodak-tri-x-400');
  const pos = makePositive(FRAME_A, true);
  const neg = forwardScan(pos.pixels, pos.w, pos.h, { stock: TRIX, lamp: LAMP });
  const ana = analyzeScan(neg, pos.w, pos.h, { baseRect: REBATE_RECT(pos) });
  let baseErr = 0;
  for (let c = 0; c < 3; c++) baseErr = Math.max(baseErr, Math.abs(ana.baseDensity[c] - (TRIX.curveR[0][1] - Math.log10(LAMP))));
  assert(baseErr < 0.002, `B&W base+fog measured to 0.002 D (got ${baseErr.toExponential(2)})`);
  const inv = { pixels: invertScan(neg, pos.w, pos.h, ana, { stock: TRIX }), w: pos.w };
  let neutralBits = true;
  for (let i = 0; i < inv.pixels.length; i += 4) {
    if (inv.pixels[i] !== inv.pixels[i + 1] || inv.pixels[i + 1] !== inv.pixels[i + 2]) neutralBits = false;
  }
  assert(neutralBits, 'B&W inversion is bit-exactly neutral (one silver record, three equal channels)');
  assert(allFinite(inv.pixels), 'B&W inversion is finite');
  let mono = true;
  for (let i = 1; i < 12; i++) if (!(sample(inv, i)[1] > sample(inv, i - 1)[1])) mono = false;
  assert(mono, 'B&W tone ramp is monotone');
  let worstStep = 0;
  for (let i = 1; i < 12; i++) {
    const got = log2(sample(inv, i)[1]) - log2(sample(inv, i - 1)[1]);
    const want = log2(FRAME_A[i].rgb[1]) - log2(FRAME_A[i - 1].rgb[1]);
    worstStep = Math.max(worstStep, Math.abs(got - want));
  }
  console.log(`\nB&W (Tri-X 400): ramp step error ${worstStep.toFixed(4)} stops, base error ${baseErr.toExponential(2)} D`);
  assert(worstStep < 0.06, `B&W ramp spacing preserved to 0.06 stops (got ${worstStep.toFixed(4)})`);
  const mid = sample(inv, 7)[1];
  assert(Math.abs(log2(mid) - log2(FRAME_A[7].rgb[1])) < 0.05, 'B&W absolute exposure lands on the scene');
  // The generic B&W fallback must also produce a neutral, monotone result.
  const g = { pixels: invertScan(neg, pos.w, pos.h, ana, { stock: null, monochrome: true }), w: pos.w };
  let gMono = true;
  for (let i = 1; i < 12; i++) if (!(sample(g, i)[1] > sample(g, i - 1)[1])) gMono = false;
  assert(gMono, 'generic monochrome fallback is monotone');
  assert(g.pixels[0] === g.pixels[1] && g.pixels[1] === g.pixels[2], 'generic monochrome output is neutral');
  const scalesBw = inversionScales(ana, { stock: TRIX, normalizeRange: true });
  assert(scalesBw[0] === 1 && scalesBw[2] === 1, 'range normalization is inert for a monochrome record');
}

// ===========================================================================
// 9. Robustness of base detection
// ===========================================================================

function analyzeCase(name: string, patches: Patch[], rebate: boolean): ScanAnalysis {
  const pos = makePositive(patches, rebate);
  const neg = forwardScan(pos.pixels, pos.w, pos.h, { stock: PORTRA, lamp: LAMP });
  const ana = analyzeScan(neg, pos.w, pos.h, {});
  const inv = invertScan(neg, pos.w, pos.h, ana, { stock: PORTRA });
  assert(allFinite(inv), `${name}: inversion is finite`);
  assert(ana.confidence >= 0 && ana.confidence <= 1, `${name}: confidence in 0..1`);
  console.log(`  ${name.padEnd(26)} base G ${ana.baseDensity[1].toFixed(3)} D,`
    + ` range ${ana.densityRange[1].toFixed(3)} D, clipped ${(ana.clippedFraction * 100).toFixed(1)} %,`
    + ` confidence ${ana.confidence.toFixed(2)}`);
  return ana;
}

console.log('\n-- base detection robustness --');
const caseNormal = analyzeCase('normal, rebate in frame', FRAME_A, true);
const caseNoRebate = analyzeCase('no rebate', FRAME_A, false);
const caseDark = analyzeCase('very dark (thin negative)', ramp(-3.5, -2.2, 12), false);
const caseBlown = analyzeCase('blown (dense negative)', ramp(1.5, 3.5, 12), false);
const caseFlat = analyzeCase('featureless grey card', ramp(0, 0, 12), false);
const caseHigh = analyzeCase('high contrast, rebate', [...ramp(-3, 3, 16)], true);

{
  assert(caseNormal.confidence > caseNoRebate.confidence, 'a visible rebate raises confidence');
  assert(caseDark.confidence < 0.5, `a thin negative is reported as low confidence (${caseDark.confidence.toFixed(2)})`);
  assert(caseFlat.confidence < 0.05, `a featureless frame is reported as no confidence at all (${caseFlat.confidence.toFixed(3)})`);
  assert(caseFlat.densityRange[1] < 0.02, 'featureless frame measures a near-zero density range');
  assert(caseBlown.densityRange[1] > 0.8, 'a dense frame still measures a real density range');
  assert(caseBlown.baseDensity[1] > caseNormal.baseDensity[1],
    'an overexposed frame with no shadows overestimates the base (and says so via confidence)');
  assert(caseBlown.confidence < 0.75, `blown frame confidence is capped (${caseBlown.confidence.toFixed(2)})`);
  assert(caseHigh.confidence > 0.6, `a high-contrast frame with a rebate is confident (${caseHigh.confidence.toFixed(2)})`);
  assert(caseDark.plateauFraction > 0.5, 'a thin negative is mostly at its own minimum density');

  // The evidence predicate the panel advises on (see hasFilmBaseEvidence).
  const { hasFilmBaseEvidence } = scan;
  assert(hasFilmBaseEvidence(anaRect), 'a picked rebate always counts as film-base evidence');
  assert(hasFilmBaseEvidence(anaAutoReb),
    'an isolated plateau in the frame counts as film-base evidence');
  assert(!hasFilmBaseEvidence(anaAutoNoReb),
    'a shadow ramp standing in for the base does NOT count as evidence');
  assert(!hasFilmBaseEvidence(caseBlown),
    'a frame with no shadows has no base evidence at all');
  assert(hasFilmBaseEvidence({ ...anaAutoReb, plateauFraction: 0.005 }) === false,
    'a plateau smaller than 1 % of the frame is not enough evidence');
  assert(hasFilmBaseEvidence({ ...anaAutoReb, baseSeparation: 0.2 }) === false,
    'a plateau that is not isolated from the image tones is not enough evidence');
}

{
  // Degenerate inputs must not throw and must not produce NaN.
  const zero = analyzeScan(new Float32Array(0), 0, 0, {});
  assert(zero.confidence === 0, 'empty image reports zero confidence');
  assert(Number.isFinite(zero.baseDensity[0]), 'empty image base is finite');
  assert(invertScan(new Float32Array(0), 0, 0, zero, { stock: PORTRA }).length === 0,
    'inverting an empty image returns an empty buffer');
  const short = new Float32Array(8);
  assert(invertScan(short, 64, 64, zero, { stock: PORTRA }).length === 64 * 64 * 4,
    'a truncated buffer returns a correctly sized (zeroed) result instead of reading out of bounds');
  const nan = new Float32Array(4 * 4);
  nan.fill(NaN);
  const anaNan = analyzeScan(nan, 2, 2, {});
  const invNan = invertScan(nan, 2, 2, anaNan, { stock: PORTRA });
  assert(allFinite(invNan), 'NaN input pixels produce finite output');
  const neg1 = new Float32Array(4 * 4);
  neg1.fill(-1);
  const invNeg = invertScan(neg1, 2, 2, analyzeScan(neg1, 2, 2, {}), { stock: PORTRA });
  assert(allFinite(invNeg), 'negative input pixels produce finite output');
  const tiny = makePositive(ramp(-1, 1, 2), false);
  const tinyNeg = forwardScan(tiny.pixels, tiny.w, tiny.h, { stock: PORTRA });
  const tinyAna = analyzeScan(tinyNeg, tiny.w, tiny.h, { baseRect: { x: 0, y: 0, w: 0.01, h: 0.01 } });
  assert(tinyAna.method === 'percentile', 'a rect too small to measure falls back to the percentile method');
  assert(allFinite(invertScan(tinyNeg, tiny.w, tiny.h, tinyAna, { stock: PORTRA })), 'tiny image inverts finitely');
  const outOfRange = analyzeScan(negA.pixels, negA.w, negA.h, { baseRect: { x: -1, y: -1, w: 4, h: 4 } });
  assert(Number.isFinite(outOfRange.baseDensity[1]), 'an out-of-bounds rect is clamped, not crashed');
}

// ===========================================================================
// 10. Trims
// ===========================================================================

{
  const base = invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA });
  const up = invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA, exposureEv: 1 });
  const down = invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA, exposureEv: -1 });
  let worstUp = 0;
  let worstDown = 0;
  for (let i = 0; i < 12; i++) {
    const b = sample({ pixels: base, w: negA.w }, i);
    const u = sample({ pixels: up, w: negA.w }, i);
    const d = sample({ pixels: down, w: negA.w }, i);
    for (let c = 0; c < 3; c++) {
      worstUp = Math.max(worstUp, Math.abs((log2(u[c]) - log2(b[c])) - 1));
      worstDown = Math.max(worstDown, Math.abs((log2(d[c]) - log2(b[c])) + 1));
    }
  }
  assert(worstUp < 1e-3, `+1 EV trim is exactly one stop (err ${worstUp.toExponential(2)})`);
  assert(worstDown < 1e-3, `-1 EV trim is exactly one stop (err ${worstDown.toExponential(2)})`);
  assert(identical(base, invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA, exposureEv: 0, contrast: 0 })),
    'zero trims are the identity');

  const hard = invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA, contrast: 100 });
  const soft = invertScan(negA.pixels, negA.w, negA.h, anaRect, { stock: PORTRA, contrast: -100 });
  const span = (px: Float32Array): number =>
    log2(sample({ pixels: px, w: negA.w }, 11)[1]) - log2(sample({ pixels: px, w: negA.w }, 0)[1]);
  const s0 = span(base);
  const sH = span(hard);
  const sS = span(soft);
  assert(Math.abs(sH / s0 - 1.5) < 0.02, `contrast +100 is a 1.5x gamma on log exposure (got ${(sH / s0).toFixed(3)})`);
  assert(Math.abs(sS / s0 - 0.5) < 0.02, `contrast -100 is a 0.5x gamma (got ${(sS / s0).toFixed(3)})`);
  assert(crossover({ pixels: hard, w: negA.w }, FRAME_A).rms < 0.02, 'the contrast trim does not introduce crossover');
  assert(allFinite(hard) && allFinite(soft), 'trimmed output stays finite');
}

// ===========================================================================
// 11. Host seam
// ===========================================================================

{
  assert(scanHost() === null, 'no scan host registered by default');
  let uploaded: { w: number; h: number } | null = null;
  registerScanHost({
    getSource: () => ({ pixels: negA.pixels, width: negA.w, height: negA.h }),
    setSource: (_p, width, height) => { uploaded = { w: width, h: height }; },
  });
  const host = scanHost();
  assert(host !== null, 'a registered host is visible to the panel');
  const src = host!.getSource()!;
  const ana = analyzeScan(src.pixels, src.width, src.height, { baseRect: REBATE_RECT(posA) });
  host!.setSource(invertScan(src.pixels, src.width, src.height, ana, { stock: PORTRA }), src.width, src.height);
  assert(uploaded !== null, 'the host receives the inverted pixels');
  assert((uploaded as unknown as { w: number }).w === negA.w, 'uploaded width matches the source');
  registerScanHost(null);
  assert(scanHost() === null, 'the host can be unregistered');
}

// ===========================================================================
// 12. Throughput
// ===========================================================================

{
  const W = 1024;
  const H = 1024;
  const big = new Float32Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    // A deterministic pseudo-image spanning the negative's density range.
    const t = ((i * 2654435761) >>> 0) / 4294967296;
    const v = 0.02 + 0.55 * t;
    big[i * 4] = v; big[i * 4 + 1] = v * 0.45; big[i * 4 + 2] = v * 0.28; big[i * 4 + 3] = 1;
  }
  const ana = analyzeScan(big, W, H, {});
  const mp = (W * H) / 1e6;
  // Best of three. A single timing on a shared machine measures whatever else
  // is running (a concurrent headless-Chrome run put a 30 ms/Mpx analysis at
  // 203 ms/Mpx once); the minimum is the honest cost of the code itself, and a
  // regression shows up in it just as clearly.
  let bestInv = Infinity;
  let bestAna = Infinity;
  let outBig: ReturnType<typeof invertScan> = invertScan(new Float32Array(0), 0, 0, ana, { stock: PORTRA });
  for (let k = 0; k < 3; k++) {
    const t0 = performance.now();
    outBig = invertScan(big, W, H, ana, { stock: PORTRA });
    bestInv = Math.min(bestInv, (performance.now() - t0) / mp);
    const t1 = performance.now();
    analyzeScan(big, W, H, {});
    bestAna = Math.min(bestAna, (performance.now() - t1) / mp);
  }
  console.log(`\nthroughput (best of 3): analyze ${bestAna.toFixed(1)} ms/Mpx,`
    + ` invert ${bestInv.toFixed(1)} ms/Mpx`);
  assert(allFinite(outBig), 'megapixel inversion stays finite');
  // These bounds are a REGRESSION GUARD (they catch an accidental per-pixel
  // curve rebuild or an O(n^2) histogram), not the performance claim: the
  // claim is the printed number, which is ~50 ms/Mpx invert and ~30 ms/Mpx
  // analyze on an idle M-series laptop and up to 8x that when the machine is
  // busy with other work. A tight bound here measures the load, not the code.
  assert(bestInv < 1500, `inversion under 1500 ms/Mpx regression guard (got ${bestInv.toFixed(1)})`);
  assert(bestAna < 1000, `analysis under 1000 ms/Mpx regression guard (got ${bestAna.toFixed(1)})`);
  // Scale check, immune to machine load: the cost must be linear in pixels, so
  // a quarter-size image costs about a quarter. An accidental quadratic term
  // shows up as a ratio far above 1 whatever else the machine is doing.
  const qW = W >> 1;
  const qH = H >> 1;
  const quarter = big.slice(0, qW * qH * 4);
  let bestQ = Infinity;
  for (let k = 0; k < 3; k++) {
    const t = performance.now();
    invertScan(quarter, qW, qH, ana, { stock: PORTRA });
    bestQ = Math.min(bestQ, (performance.now() - t) / ((qW * qH) / 1e6));
  }
  console.log(`  per-pixel cost at 1.0 Mpx / 0.26 Mpx: ${bestInv.toFixed(1)} / ${bestQ.toFixed(1)} ms/Mpx`);
  assert(bestInv / bestQ < 2,
    `inversion cost is linear in pixel count (1 Mpx costs ${(bestInv / bestQ).toFixed(2)}x per pixel what 0.26 Mpx costs)`);
}

// ===========================================================================
// 13. Panel logic (web/src/ui/scan.ts) on a DOM stub
// ===========================================================================
// The maths above is only useful if the control surface applies it correctly,
// so the panel is driven headlessly here: same stub-DOM pattern as
// web/src/ui/selftest.ts, extended with a loader hook that turns the panel's
// CSS import into an empty module (node cannot execute a stylesheet).

{
  type Listener = (e: unknown) => void;
  interface StubEl {
    tagName: string; className: string; textContent: string; value: string;
    type: string; title: string; disabled: boolean;
    parent: StubEl | null; children: StubEl[];
    style: Record<string, string>; dataset: Record<string, string>;
    attrs: Record<string, string>; listeners: Map<string, Listener[]>;
    classList: {
      add(c: string): void; remove(c: string): void;
      toggle(c: string, force?: boolean): void; contains(c: string): boolean;
    };
    append(...kids: StubEl[]): void;
    remove(): void;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    addEventListener(t: string, fn: Listener): void;
    setPointerCapture(id: number): void;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
    dispatch(t: string, ev?: Record<string, unknown>): void;
  }

  function makeEl(tag: string): StubEl {
    const classes = new Set<string>();
    const style: Record<string, string> = {};
    const node = {
      tagName: tag.toUpperCase(),
      get className() { return [...classes].join(' '); },
      set className(v: string) {
        classes.clear();
        for (const c of v.split(/\s+/)) if (c) classes.add(c);
      },
      textContent: '', innerHTML: '', value: '', type: '', title: '',
      disabled: false, parent: null, children: [] as StubEl[],
      style: Object.assign(style, { setProperty(k: string, v: string) { style[k] = v; } }),
      dataset: {} as Record<string, string>,
      attrs: {} as Record<string, string>,
      listeners: new Map<string, Listener[]>(),
      classList: {
        add: (c: string) => { classes.add(c); },
        remove: (c: string) => { classes.delete(c); },
        toggle: (c: string, force?: boolean) => {
          const on = force ?? !classes.has(c);
          if (on) classes.add(c); else classes.delete(c);
        },
        contains: (c: string) => classes.has(c),
      },
      append(...kids: StubEl[]) {
        for (const k of kids) k.parent = node as unknown as StubEl;
        (node.children as StubEl[]).push(...kids);
      },
      remove() {
        const p = node.parent as StubEl | null;
        if (!p) return;
        const i = p.children.indexOf(node as unknown as StubEl);
        if (i >= 0) p.children.splice(i, 1);
        node.parent = null;
      },
      setAttribute(k: string, v: string) { node.attrs[k] = v; },
      getAttribute: (k: string) => (k in node.attrs ? node.attrs[k] : null),
      addEventListener(t: string, fn: Listener) {
        const l = node.listeners.get(t);
        if (l) l.push(fn); else node.listeners.set(t, [fn]);
      },
      setPointerCapture() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 14 }),
      dispatch(t: string, ev: Record<string, unknown> = {}) {
        const e = { button: 0, clientX: 0, pointerId: 1, preventDefault: () => {},
          stopPropagation: () => {}, ...ev };
        for (const fn of node.listeners.get(t) ?? []) fn(e);
      },
    };
    return node as unknown as StubEl;
  }

  const g = globalThis as Record<string, unknown>;
  g.document = {
    createElement: (tag: string) => makeEl(tag),
    body: makeEl('body'),
    addEventListener() {}, removeEventListener() {},
  };
  const storeMap = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k: string, v: string) => { storeMap.set(k, String(v)); },
    removeItem: (k: string) => { storeMap.delete(k); },
  };

  interface ResolveCtx { parentURL?: string }
  type Next = (s: string, c: ResolveCtx) => unknown;
  const nodeModule = (await import('node' + ':module')) as {
    registerHooks?: (h: {
      resolve: (s: string, c: ResolveCtx, n: Next) => unknown;
      load: (url: string, c: unknown, n: (u: string, c: unknown) => unknown) => unknown;
    }) => void;
  };
  nodeModule.registerHooks?.({
    resolve(specifier, context, next) {
      // The UI modules import each other extensionlessly, and the stylesheet
      // import is resolved to a stub URL below.
      if (specifier.endsWith('.css')) {
        return { url: 'data:text/javascript,', shortCircuit: true };
      }
      try {
        return next(specifier, context);
      } catch (err) {
        if (specifier.startsWith('.') && !specifier.endsWith('.ts')) {
          return next(`${specifier}.ts`, context);
        }
        throw err;
      }
    },
    load(url, context, next) { return next(url, context); },
  });

  type UiScanModule = typeof import('../ui/scan');
  const ui = (await import('../ui/scan' + '.ts')) as UiScanModule;

  // -- the stock list the picker offers -------------------------------------
  const options = ui.scanStockOptions();
  assert(options[0].id === 'generic-c41' && options[1].id === 'generic-bw',
    'panel offers the two generic fallbacks first');
  assert(options.some((s) => s.id === 'kodak-portra-400'), 'panel offers colour negative stocks');
  assert(options.some((s) => s.id === 'kodak-tri-x-400'), 'panel offers B&W stocks');
  assert(!options.some((s) => s.type === 'color-slide'),
    'panel never offers a reversal stock for negative inversion');
  assert(options.length === FILM_STOCKS.filter((s) => s.type !== 'color-slide').length + 2,
    'every invertible stock in the dataset is offered');

  // -- text helpers ---------------------------------------------------------
  assert(ui.confidenceHint(anaRect).includes('picked'), 'a picked rebate is described as exact');
  assert(ui.confidenceHint(anaAutoNoReb).toLowerCase().includes('include the rebate'),
    'an auto measurement with no isolated base plateau asks for the rebate');
  assert(ui.confidenceHint(anaAutoReb).toLowerCase().includes('plateau'),
    'an auto measurement that DID find film base says so');
  assert(ui.confidenceHint(caseFlat).toLowerCase().includes('almost no'),
    'a featureless frame is called out rather than silently inverted');
  assert(ui.confidenceHint(caseBlown).toLowerCase().includes('include the rebate'),
    'a frame with no shadows at all is told its base is a stand-in');

  // -- build the section against a host holding the synthetic negative -------
  const syncs: ((s: unknown) => void)[] = [];
  // The panel drives EditState.scan through the store, so the stub carries a
  // minimal state plus a patch that records what the panel asked for.
  const patched: Record<string, unknown>[] = [];
  let scanState: unknown = null;
  const hooks = {
    listStocks: () => FILM_STOCKS,
    getState: () => ({ scan: scanState }),
    patch: (p: Record<string, unknown>) => {
      patched.push(p);
      if ('scan' in p) scanState = p.scan;
    },
  } as unknown as Parameters<UiScanModule['buildScanSection']>[0];
  let uploaded: { pixels: Float32Array; w: number; h: number } | null = null;
  let current: { pixels: Float32Array; width: number; height: number } | null =
    { pixels: negA.pixels, width: negA.w, height: negA.h };
  registerScanHost({
    getSource: () => current,
    setSource: (p, width, height) => {
      uploaded = { pixels: p, w: width, h: height };
      current = { pixels: p, width, height };
    },
  });

  const sec = ui.buildScanSection(hooks, { addSync: (fn) => { syncs.push(fn as (s: unknown) => void); } });
  const root = sec.root as unknown as StubEl;
  const all: StubEl[] = [];
  (function walk(n: StubEl): void { all.push(n); for (const c of n.children) walk(c); })(root);
  const byClass = (c: string): StubEl[] => all.filter((n) => n.classList.contains(c));
  const textOf = (c: string): string => (byClass(c)[0]?.textContent ?? '');

  assert(root.classList.contains('lui-scan'), 'the section root carries the lui-scan class');
  assert(root.classList.contains('lui-closed'), 'the Scan section starts collapsed (it is not for everyone)');
  assert(byClass('lui-scan-readout').length === 1, 'exactly one base-density readout');
  assert(byClass('lui-seg').length === 2, 'two segmented controls: source type and density range');
  assert(byClass('lui-select').length === 1, 'one stock picker');
  assert(byClass('lui-slider').length === 2, 'two trims: print exposure and grade');

  // The readout must be the measurement, not a placeholder.
  const shown = textOf('lui-scan-readout');
  assert(shown.startsWith('base D '), `readout shows the measured base (${shown})`);
  const auto = analyzeScan(negA.pixels, negA.w, negA.h, {
    sourceType: 'camera', basePercentile: recommendedOpts('camera').basePercentile,
  });
  assert(shown === describeAnalysis(auto),
    'the readout is exactly what analyzeScan measured on the open photo');
  for (const c of [0, 1, 2]) {
    assert(shown.includes(auto.baseDensity[c].toFixed(2)),
      `readout prints channel ${'RGB'[c]} base density ${auto.baseDensity[c].toFixed(2)}`);
  }

  // -- the action inverts, once ---------------------------------------------
  const goBtn = all.find((n) => n.textContent === 'Develop as negative') as StubEl;
  assert(!!goBtn, 'the panel has a "Develop as negative" action');
  assert(goBtn.disabled === false, 'the action is enabled while an un-inverted photo is open');
  goBtn.dispatch('click');
  // The panel persists SETTINGS, not pixels: EditState.scan is stored per
  // photograph and re-applied by the app before the pipeline gets a source, so
  // an inverted scan survives a reload and reaches the full-resolution export.
  const scanPatch = patched.find((p) => 'scan' in p);
  assert(!!scanPatch, 'clicking the action patches EditState.scan');
  const sc = (scanPatch as { scan: Record<string, unknown> }).scan;
  assert(sc !== null && typeof sc === 'object', 'the patch carries a ScanState');
  assert(sc.sourceType === 'camera' && sc.normalizeRange === false
    && sc.exposureEv === 0 && sc.contrast === 0,
    'the ScanState mirrors the controls as shown');
  assert(sc.stockId === null,
    'the generic C-41 option is stored as a null stock id (the contract default)');
  assert(sc.baseRect === null, 'no rectangle was picked, so the base is measured automatically');
  const status = textOf('lui-scan-status');
  assert(status.startsWith('Developing '), `the status line reports what happened (${status})`);
  assert(status.includes(auto.baseDensity[1].toFixed(2)),
    'the status line names the base density it subtracted');
  assert(textOf('lui-scan-readout') === shown,
    'after developing, the readout still shows the film measurement — not a re-measurement of the positive');
  assert(goBtn.textContent === 'Update',
    'with a scan active the action becomes Update rather than locking');

  // Clearing returns the photograph to the scan as captured.
  const clearBtn = all.find((n) => n.textContent === 'Reset') as StubEl;
  assert(!!clearBtn, 'the panel has a reset action');
  clearBtn.dispatch('click');
  assert(scanState === null, 'reset clears EditState.scan');
  assert(goBtn.textContent === 'Develop as negative', 'the action returns to its develop label');

  // A new photo re-arms the panel.
  current = { pixels: negAnoreb.pixels, width: negAnoreb.w, height: negAnoreb.h };
  for (const fn of syncs) fn(null);
  assert(goBtn.disabled === false, 'loading another photo re-arms the action');

  registerScanHost(null);
  const sec2 = ui.buildScanSection(hooks, { addSync: () => {} });
  const all2: StubEl[] = [];
  (function walk(n: StubEl): void { all2.push(n); for (const c of n.children) walk(c); })(
    sec2.root as unknown as StubEl);
  const hint2 = all2.find((n) => n.classList.contains('lui-scan-hint')) as StubEl;
  const go2 = all2.find((n) => n.textContent === 'Develop as negative') as StubEl;
  assert(go2.disabled === true, 'with no host the action is disabled rather than silently doing nothing');
  assert(hint2.textContent.includes('Not connected'),
    'with no host the panel says exactly what is missing');
  assert((sec2.root as unknown as StubEl).classList.contains('lui-scan-idle'),
    'the idle state is marked on the root for styling');
}

// ---------------------------------------------------------------------------
console.log(`\nselftest: ${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`selftest FAILED: ${failures} failing check(s)`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log('selftest OK');
}
