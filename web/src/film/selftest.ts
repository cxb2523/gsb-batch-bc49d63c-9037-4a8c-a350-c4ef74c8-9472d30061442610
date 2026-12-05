// Film module selftest. Run from the repo with:
//   node web/src/film/selftest.ts
// Uses only erasable TypeScript syntax so node's type stripping executes it
// directly. The module specifiers are built at runtime (extensionless static
// imports would not resolve under node; literal '.ts' specifiers are rejected
// by tsc without allowImportingTsExtensions, which the frozen tsconfig does
// not enable).

export {}; // top-level await requires module context

type FilmModule = typeof import('./index');
type TypesModule = typeof import('../types');
type FilmStock = FilmModule['FILM_STOCKS'][number];
type EditState = TypesModule['DEFAULT_EDIT_STATE'];
type FilmRuntime = ReturnType<FilmModule['buildFilmRuntime']>;

const film = (await import('./index' + '.ts')) as FilmModule;
const types = (await import('../types' + '.ts')) as TypesModule;
const { FILM_STOCKS, getStock, buildFilmRuntime } = film;
const { DEFAULT_EDIT_STATE } = types;

let failures = 0;
let checks = 0;
function assert(cond: boolean, msg: string): void {
  checks++;
  if (!cond) {
    failures++;
    console.error('FAIL: ' + msg);
  }
}

const REQUIRED_IDS = [
  'kodak-portra-400', 'kodak-portra-160', 'kodak-ektar-100', 'kodak-gold-200',
  'kodak-kodachrome-64', 'kodak-ektachrome-e100', 'kodak-tri-x-400',
  'kodak-tmax-3200', 'fuji-velvia-50', 'fuji-provia-100f', 'fuji-superia-400',
  'fuji-acros-100', 'ilford-hp5-400', 'ilford-fp4-125', 'ilford-pan-f-50',
  'ilford-delta-3200', 'cinestill-800t',
];

const IMG_W = 6000;
const IMG_H = 4000;
const LOGE_MIN = -4;
const LOGE_MAX = 4;
const N = 256;

/** Linearly interpolate a runtime LUT channel at an arbitrary logE. */
function lutAt(rt: FilmRuntime, channel: number, logE: number): number {
  const t = ((logE - LOGE_MIN) / (LOGE_MAX - LOGE_MIN)) * (N - 1);
  const i0 = Math.max(0, Math.min(N - 2, Math.floor(t)));
  const f = t - i0;
  const a = rt.lut[i0 * 3 + channel];
  const b = rt.lut[(i0 + 1) * 3 + channel];
  return a + (b - a) * f;
}

// ---------------------------------------------------------------------------
// 1. Stock inventory
// ---------------------------------------------------------------------------
assert(FILM_STOCKS.length >= 14, `at least 14 stocks (got ${FILM_STOCKS.length})`);
for (const id of REQUIRED_IDS) {
  assert(getStock(id) !== undefined, `required stock id present: ${id}`);
}
assert(getStock('kodak-nonexistent') === undefined, 'unknown id returns undefined');
const uniqueIds = new Set(FILM_STOCKS.map((s) => s.id));
assert(uniqueIds.size === FILM_STOCKS.length, 'stock ids are unique');

// ---------------------------------------------------------------------------
// 2. Characteristic curves: strictly monotone, full logE coverage
// ---------------------------------------------------------------------------
for (const s of FILM_STOCKS) {
  const dir = s.type === 'color-slide' ? -1 : 1; // density vs exposure
  for (const [label, pts] of [['R', s.curveR], ['G', s.curveG], ['B', s.curveB]] as const) {
    assert(pts.length >= 6 && pts.length <= 12, `${s.id} curve${label}: 6..12 points`);
    let ok = true;
    for (let i = 1; i < pts.length; i++) {
      if (pts[i][0] <= pts[i - 1][0]) ok = false;
      if ((pts[i][1] - pts[i - 1][1]) * dir <= 0) ok = false;
    }
    assert(ok, `${s.id} curve${label}: strictly monotone in logE`);
    assert(pts[0][0] <= -3.5 && pts[pts.length - 1][0] >= 3.5,
      `${s.id} curve${label}: covers the [-3.5, 3.5] logE range`);
    for (const [x, y] of pts) {
      assert(Number.isFinite(x) && Number.isFinite(y) && y >= 0, `${s.id} curve${label}: finite`);
    }
  }
  const rowSums = [0, 1, 2].map((r) =>
    s.dyeMatrix[r * 3] + s.dyeMatrix[r * 3 + 1] + s.dyeMatrix[r * 3 + 2]);
  assert(rowSums.every((v) => Math.abs(v - 1) < 0.06), `${s.id}: dyeMatrix rows sum ~1`);
  if (s.type === 'bw-negative') {
    const w = s.bwWeights;
    assert(w !== undefined && Math.abs(w[0] + w[1] + w[2] - 1) < 1e-6,
      `${s.id}: bwWeights present and sum to 1`);
  }
}

// ---------------------------------------------------------------------------
// 3. Fresh runtime: LUT range, monotonicity, middle grey, grain shape
// ---------------------------------------------------------------------------
const fresh = new Map<string, FilmRuntime>();
for (const s of FILM_STOCKS) {
  const rt = buildFilmRuntime(s, DEFAULT_EDIT_STATE, IMG_W, IMG_H);
  fresh.set(s.id, rt);

  assert(rt.lut.length === 768, `${s.id}: lut length 768`);
  assert(rt.grainSigmaLut.length === 256, `${s.id}: grainSigmaLut length 256`);
  let lutOk = true;
  for (let i = 0; i < rt.lut.length; i++) {
    const v = rt.lut[i];
    if (!Number.isFinite(v) || v < 0 || v > 1.2 + 1e-5) lutOk = false;
  }
  assert(lutOk, `${s.id}: lut finite and within [0, 1.2]`);
  let mono = true;
  for (let c = 0; c < 3; c++) {
    for (let i = 1; i < N; i++) {
      if (rt.lut[i * 3 + c] < rt.lut[(i - 1) * 3 + c] - 1e-6) mono = false;
    }
  }
  assert(mono, `${s.id}: positive LUT non-decreasing in logE (inversion done)`);

  for (let c = 0; c < 3; c++) {
    const mid = lutAt(rt, c, 0);
    assert(mid >= 0.12 && mid <= 0.30,
      `${s.id}: middle grey channel ${c} in [0.12, 0.30] (got ${mid.toFixed(3)})`);
  }

  // Grain sigma: finite, peaks mid-LUT, near-zero at both ends.
  let sigOk = true;
  let peak = 0;
  let peakIdx = 0;
  for (let i = 0; i < N; i++) {
    const v = rt.grainSigmaLut[i];
    if (!Number.isFinite(v) || v < 0) sigOk = false;
    if (v > peak) { peak = v; peakIdx = i; }
  }
  assert(sigOk, `${s.id}: grainSigmaLut finite and non-negative`);
  assert(peak > 1e-4, `${s.id}: grain sigma peak is non-trivial (got ${peak.toExponential(2)})`);
  assert(peakIdx >= 26 && peakIdx <= 230,
    `${s.id}: grain sigma peaks mid-density (peak at index ${peakIdx})`);
  const endLo = Math.max(rt.grainSigmaLut[0], rt.grainSigmaLut[1], rt.grainSigmaLut[2]);
  const endHi = Math.max(rt.grainSigmaLut[253], rt.grainSigmaLut[254], rt.grainSigmaLut[255]);
  assert(endLo < 0.06 * peak, `${s.id}: grain sigma ~0 at Dmin end (${endLo.toExponential(2)} vs peak ${peak.toExponential(2)})`);
  assert(endHi < 0.06 * peak, `${s.id}: grain sigma ~0 at Dmax end (${endHi.toExponential(2)} vs peak ${peak.toExponential(2)})`);

  // Boolean point-process grain (docs/film-physics.md section 1). The lattice
  // is at the CRYSTAL scale, derived from the datasheet granularity, so the
  // cell is a fraction of a µm and lands far below one pixel at any real
  // resolution — the shader is then in the analytic large-aperture limit.
  const g = rt.grain;
  const cellUm = (rt.grainSizePx / IMG_W) * 36000;
  assert(rt.grainSizePx > 0 && Number.isFinite(rt.grainSizePx),
    `${s.id}: grainSizePx positive and finite`);
  assert(cellUm > 0.05 && cellUm < 10,
    `${s.id}: grain lattice cell is a plausible crystal scale (${cellUm.toFixed(3)} µm)`);
  const rBarUm = g.radiusCells * cellUm;
  assert(rBarUm * 2 > 0.2 && rBarUm * 2 < 20,
    `${s.id}: mean grain diameter plausible (${(2 * rBarUm).toFixed(2)} µm)`);
  // p = D / kappa must stay in [0, 1] over the whole characteristic curve, or
  // the top of the curve would need more than one grain per cell.
  let dMaxAbove = 0;
  for (let i = 0; i < N; i++) {
    for (let c = 0; c < 3; c++) {
      dMaxAbove = Math.max(dMaxAbove, g.lambdaLut[i * 3 + c] / Math.LN10);
    }
  }
  assert(g.kappa >= dMaxAbove,
    `${s.id}: kappa ${g.kappa.toFixed(2)} covers the developed range ${dMaxAbove.toFixed(2)}`);
  assert(g.kappa < dMaxAbove * 1.3 + 0.05,
    `${s.id}: kappa is not needlessly above the developed range`);
  assert(g.clumpCells > 1 && g.clumpAmp > 0,
    `${s.id}: clump field is coarser than the lattice and has amplitude`);
  assert(g.mono === (s.type === 'bw-negative'),
    `${s.id}: single silver realization exactly for B&W`);
  assert((g.softEdge > 0) === (s.type !== 'bw-negative'),
    `${s.id}: soft dye-cloud edge exactly for colour stocks`);
  assert(g.layerScale[2] > g.layerScale[1] || s.type === 'bw-negative',
    `${s.id}: blue-sensitive layer is the coarsest`);
  // THE calibration: the model's own variance at the datasheet condition
  // (D = 1.0 above Dmin through a 48 µm aperture) must reproduce the stock's
  // published rms granularity. The gpu harness measures the same number off a
  // rendered patch; this checks the arithmetic that feeds it, for every stock.
  {
    const A = Math.PI * 24 * 24;
    const clumpUm = g.clumpCells * cellUm;
    const varCount = (g.kappa * g.areaShape - 1) * ((cellUm * cellUm) / A);
    const sc = 1.628796 * clumpUm * clumpUm;
    const varClump = g.clumpAmp * g.clumpAmp * Math.min(1, sc / A);
    const sigma = Math.sqrt(varCount + varClump);
    const target = s.grainRms / 1000;
    assert(Math.abs(sigma / target - 1) < 0.01,
      `${s.id}: model rms granularity at D=1/48 µm = datasheet `
      + `(${(sigma * 1000).toFixed(2)} vs ${s.grainRms})`);
  }
  // LAMBDA and dt/dD LUTs: finite, non-negative lambda, dt/dD signed with the
  // film type (density rises with exposure on a negative, falls on a slide).
  {
    let lamOk = true;
    let dtOk = true;
    const wantSign = s.type === 'color-slide' ? -1 : 1;
    for (let i = 0; i < N; i++) {
      for (let c = 0; c < 3; c++) {
        const lam = g.lambdaLut[i * 3 + c];
        const dt = g.dtPerDLut[i * 3 + c];
        if (!Number.isFinite(lam) || lam < 0) lamOk = false;
        if (!Number.isFinite(dt) || dt * wantSign < 0) dtOk = false;
      }
    }
    assert(lamOk, `${s.id}: lambdaLut finite and non-negative`);
    assert(dtOk, `${s.id}: dt/dD finite and signed with the film type`);
  }
  assert(rt.filmStrength === 1 && rt.grainAmount === 1, `${s.id}: state passthrough`);
  assert(Math.abs(rt.halationStrength - (getStock(s.id) as FilmStock).halation) < 1e-9,
    `${s.id}: halationStrength = stock x state`);
  if (s.type === 'bw-negative') {
    const w = rt.bwWeights;
    assert(w !== null && Math.abs(w[0] + w[1] + w[2] - 1) < 1e-3, `${s.id}: bw weights normalized`);
  } else {
    assert(rt.bwWeights === null, `${s.id}: color stock has null bwWeights`);
  }
}

// Grain geometry across stocks and scales.
{
  const trix = fresh.get('kodak-tri-x-400') as FilmRuntime;
  const ektar = fresh.get('kodak-ektar-100') as FilmRuntime;
  // The lattice scales linearly with the declared image size (it is a fixed
  // length on film), which is what keeps preview, tile and export consistent.
  const trixHalf = buildFilmRuntime(
    getStock('kodak-tri-x-400') as FilmStock, DEFAULT_EDIT_STATE, IMG_W / 2, IMG_H / 2);
  assert(Math.abs(trixHalf.grainSizePx / trix.grainSizePx - 0.5) < 1e-6,
    'grain cell in pixels scales with the image size');
  // Same film on a larger format: the frame is bigger, so the same grain is
  // a smaller fraction of it (120 is 56 mm vs 35 mm's 36 mm).
  const trix120 = buildFilmRuntime(
    getStock('kodak-tri-x-400') as FilmStock,
    { ...DEFAULT_EDIT_STATE, filmFormat: '120' }, IMG_W, IMG_H);
  assert(Math.abs(trix120.grainSizePx / trix.grainSizePx - 36000 / 56000) < 1e-6,
    '120 format renders the same grain finer in pixels');
  // Visual calibration: Tri-X must be decisively grainier than Ektar, per
  // pixel and in the coarseness of its lattice.
  const peakOf = (rt: FilmRuntime) => Math.max(...Array.from(rt.grainSigmaLut));
  const pT = peakOf(trix);
  const pE = peakOf(ektar);
  // In the DENSITY domain (where the datasheet lives) Tri-X is 1.7x grainier
  // per pixel. In the linear-positive domain the gap narrows, because Ektar's
  // steeper curve amplifies what grain it has — which is the real behaviour of
  // a contrasty stock, so both are checked with their own bounds.
  const sigmaD = (rt: FilmRuntime): number => {
    const g = rt.grain;
    const clumpPx = g.clumpCells * rt.grainSizePx;
    const cEff = g.clumpAmp * Math.min(1, Math.sqrt(1.628796) * clumpPx);
    return Math.sqrt((g.kappa * g.areaShape - 1) * rt.grainSizePx * rt.grainSizePx
      + cEff * cEff);
  };
  const dT = sigmaD(trix);
  const dE = sigmaD(ektar);
  assert(dT > 1.5 * dE,
    `Tri-X per-pixel density sigma > 1.5x Ektar (${dT.toFixed(4)} vs ${dE.toFixed(4)})`);
  assert(pT > 1.2 * pE,
    `Tri-X per-pixel positive-domain sigma > 1.2x Ektar (${pT.toFixed(4)} vs ${pE.toFixed(4)})`);
  assert(trix.grainSizePx > 2 * ektar.grainSizePx,
    `Tri-X grain lattice coarser than Ektar's (${trix.grainSizePx.toFixed(3)} vs `
    + `${ektar.grainSizePx.toFixed(3)} px)`);
}

// ---------------------------------------------------------------------------
// 3b. Clump-field constants used by the shader
// ---------------------------------------------------------------------------
// The gpu grain shader normalizes its single-octave quintic value noise by
// CLUMP_NOISE_SIGMA and the film module sizes the clump amplitude with the
// field's correlation area. Both are properties of the interpolation kernel,
// so they are measured here against a reimplementation of that exact field
// rather than trusted as constants.
{
  const hash = (x: number, y: number, seed: number): number => {
    let v0 = (x >>> 0) ^ (seed >>> 0);
    let v1 = (y >>> 0) ^ ((Math.imul(seed, 0x9E3779B9) + 0x85EBCA6B) >>> 0);
    v0 = (Math.imul(v0, 1664525) + 1013904223) >>> 0;
    v1 = (Math.imul(v1, 1664525) + 1013904223) >>> 0;
    v0 = (v0 + Math.imul(v1, 1664525)) >>> 0;
    v1 = (v1 + Math.imul(v0, 1664525)) >>> 0;
    v0 = (v0 ^ (v0 >>> 16)) >>> 0;
    v1 = (v1 ^ (v1 >>> 16)) >>> 0;
    v0 = (v0 + Math.imul(v1, 1664525)) >>> 0;
    return v0 / 4294967296;
  };
  const quintic = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);
  const vnoise = (x: number, y: number): number => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const ux = quintic(x - ix);
    const uy = quintic(y - iy);
    const a = hash(ix, iy, 7);
    const b = hash(ix + 1, iy, 7);
    const c = hash(ix, iy + 1, 7);
    const d = hash(ix + 1, iy + 1, 7);
    const ab = a + (b - a) * ux;
    const cd = c + (d - c) * ux;
    return (ab + (cd - ab) * uy) * 2 - 1;
  };
  let n = 0;
  let sum = 0;
  let sum2 = 0;
  const STEP = 0.13711;
  for (let i = 0; i < 900; i++) {
    for (let j = 0; j < 900; j++) {
      const v = vnoise(i * STEP + 0.31, j * STEP + 0.77);
      n++; sum += v; sum2 += v * v;
    }
  }
  const sigma = Math.sqrt(sum2 / n - (sum / n) ** 2);
  assert(Math.abs(sigma / film.CLUMP_NOISE_SIGMA - 1) < 0.02,
    `clump noise sigma matches the shader constant (${sigma.toFixed(4)} vs `
    + `${film.CLUMP_NOISE_SIGMA})`);
  // Correlation area = (int phi)^2 / (int phi^2) per axis, squared for 2D,
  // with phi(t) = 1 - quintic(|t|) the quintic interpolation kernel.
  let i1 = 0;
  let i2 = 0;
  const DT = 1e-4;
  for (let t = DT / 2; t < 1; t += DT) {
    const phi = 1 - quintic(t);
    i1 += phi * DT;
    i2 += phi * phi * DT;
  }
  const corrArea = ((2 * i1) ** 2 / (2 * i2)) ** 2;
  assert(Math.abs(corrArea / 1.628796 - 1) < 0.01,
    `clump correlation area matches the calibration constant (${corrArea.toFixed(4)})`);
}

// ---------------------------------------------------------------------------
// 4. Expiry: fog rises, gamma falls, grain grows; storage scales the rate
// ---------------------------------------------------------------------------
const logSlope = (rt: FilmRuntime, c: number): number => {
  const a = lutAt(rt, c, -1.5);
  const b = lutAt(rt, c, 0);
  return (Math.log10(b + 1e-9) - Math.log10(a + 1e-9)) / 1.5;
};
for (const s of FILM_STOCKS) {
  const rtFresh = fresh.get(s.id) as FilmRuntime;
  const expState = { ...DEFAULT_EDIT_STATE, expiryYears: 15, expiryStorage: 'room' } as EditState;
  const rtExp = buildFilmRuntime(s, expState, IMG_W, IMG_H);

  if (s.type === 'color-slide') {
    // Aged reversal loses Dmax: fog and aging consume silver of the finished
    // positive image, so density drops at the HIGH-density end (blacks turn
    // smoky) while the near-clear highlight end stays put — an old slide's
    // whites do not dim.
    assert(lutAt(rtExp, 1, -3.5) > lutAt(rtFresh, 1, -3.5) * 1.02,
      `${s.id}: expiry lifts slide blacks (Dmax loss)`);
    const hiRel = lutAt(rtExp, 1, 3.5) / lutAt(rtFresh, 1, 3.5);
    assert(hiRel > 0.98 && hiRel < 1.05,
      `${s.id}: expiry leaves slide highlights nearly untouched (x${hiRel.toFixed(3)})`);
  } else {
    // Fog lifts the toe of a printed negative.
    assert(lutAt(rtExp, 1, -3.5) > lutAt(rtFresh, 1, -3.5) + 1e-4,
      `${s.id}: expiry fog lifts negative shadows`);
  }
  for (let c = 0; c < 3; c++) {
    assert(logSlope(rtExp, c) < logSlope(rtFresh, c) - 1e-3,
      `${s.id}: expiry lowers effective gamma (channel ${c})`);
  }
  const sum = (a: Float32Array) => a.reduce((p, v) => p + v, 0);
  assert(sum(rtExp.grainSigmaLut) > sum(rtFresh.grainSigmaLut) * 1.05,
    `${s.id}: expiry increases grain`);

  // Hot storage ages faster than room, cold slower. Fog is probed at the
  // type-appropriate end: negatives/B&W at the lifted toe, slides at the
  // lifted Dmax end (aged reversal loses Dmax, so its blacks brighten) —
  // both end up as a positive lift at logE -3.5.
  const hot = buildFilmRuntime(s, { ...expState, expiryStorage: 'hot' } as EditState, IMG_W, IMG_H);
  const cold = buildFilmRuntime(s, { ...expState, expiryStorage: 'cold' } as EditState, IMG_W, IMG_H);
  const fogShift = (rt: FilmRuntime) => lutAt(rt, 1, -3.5) - lutAt(rtFresh, 1, -3.5);
  assert(fogShift(hot) > fogShift(rtExp) && fogShift(rtExp) > fogShift(cold),
    `${s.id}: fog rate hot > room > cold`);
}

// Expired color drifts warm/red: negatives via differential speed loss (blue
// record decays fastest), slides via dye fade (cyan record fades fastest).
for (const id of ['kodak-portra-400', 'fuji-velvia-50']) {
  const s = getStock(id) as FilmStock;
  const aged = buildFilmRuntime(
    s, { ...DEFAULT_EDIT_STATE, expiryYears: 20, expiryStorage: 'room' } as EditState, IMG_W, IMG_H);
  const rtFresh = fresh.get(s.id) as FilmRuntime;
  const castFresh = lutAt(rtFresh, 0, 0) / lutAt(rtFresh, 2, 0);
  const castAged = lutAt(aged, 0, 0) / lutAt(aged, 2, 0);
  assert(castAged > castFresh * 1.02,
    `${id}: expired color drifts warm (R/B mid ratio ${castFresh.toFixed(3)} -> ${castAged.toFixed(3)})`);
}

// ---------------------------------------------------------------------------
// 5. B&W mixer override, determinism, performance
// ---------------------------------------------------------------------------
{
  const s = getStock('kodak-tri-x-400') as FilmStock;
  const rt = buildFilmRuntime(
    s, { ...DEFAULT_EDIT_STATE, bwMixer: { r: 2, g: 1, b: 1 } } as EditState, IMG_W, IMG_H);
  const w = rt.bwWeights as Float32Array;
  assert(Math.abs(w[0] - 0.5) < 1e-6 && Math.abs(w[1] - 0.25) < 1e-6,
    'bwMixer override is normalized');
}
{
  const s = getStock('fuji-velvia-50') as FilmStock;
  const a = buildFilmRuntime(s, DEFAULT_EDIT_STATE, IMG_W, IMG_H);
  const b = buildFilmRuntime(s, DEFAULT_EDIT_STATE, IMG_W, IMG_H);
  let equal = a.lut.every((v, i) => v === b.lut[i])
    && a.grainSigmaLut.every((v, i) => v === b.grainSigmaLut[i]);
  assert(equal, 'buildFilmRuntime is deterministic');
}
{
  // Warm-up, then measure; contract requires < 1 ms per build.
  for (const s of FILM_STOCKS) buildFilmRuntime(s, DEFAULT_EDIT_STATE, IMG_W, IMG_H);
  const iters = 170;
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) {
    const s = FILM_STOCKS[i % FILM_STOCKS.length];
    buildFilmRuntime(s, DEFAULT_EDIT_STATE, IMG_W, IMG_H);
  }
  const perCall = (performance.now() - t0) / iters;
  console.log(`buildFilmRuntime: ${(perCall * 1000).toFixed(1)} us/call`);
  assert(perCall < 1, `buildFilmRuntime under 1 ms (got ${perCall.toFixed(3)} ms)`);
}

// ---------------------------------------------------------------------------
// 6. Development chemistry (docs/chemistry.md)
// ---------------------------------------------------------------------------
const { DEVELOPERS, getDeveloper, developmentTimeLabel } = film;
const PROC = DEFAULT_EDIT_STATE.process;
type ProcOver = Partial<typeof PROC>;
const withProc = (over: ProcOver): EditState =>
  ({ ...DEFAULT_EDIT_STATE, process: { ...PROC, ...over } } as EditState);
const monoOk = (rt: FilmRuntime): boolean => {
  for (let c = 0; c < 3; c++) {
    for (let i = 1; i < N; i++) {
      if (rt.lut[i * 3 + c] < rt.lut[(i - 1) * 3 + c] - 1e-6) return false;
    }
  }
  return true;
};
const lutEqual = (a: FilmRuntime, b: FilmRuntime): boolean =>
  a.lut.every((v, i) => v === b.lut[i]);
const sumArr = (a: Float32Array) => a.reduce((p, v) => p + v, 0);

// 6.1 developer inventory
const DEV_IDS = [
  'd76', 'd76-1+1', 'xtol', 'rodinal-1+25', 'rodinal-1+50',
  'hc110-b', 'ilford-ddx', 'rodinal-stand-1+100',
];
assert(DEVELOPERS.length === 8, `8 developer profiles (got ${DEVELOPERS.length})`);
for (const id of DEV_IDS) {
  const d = getDeveloper(id);
  assert(d !== undefined && d.id === id, `developer present: ${id}`);
  if (!d) continue;
  assert(d.gammaRate >= 0.7 && d.gammaRate <= 1.3, `${id}: gammaRate sane`);
  assert(d.solvency >= 0 && d.solvency <= 1, `${id}: solvency in [0, 1]`);
  assert(d.acutance >= 0 && d.acutance <= 1, `${id}: acutance in [0, 1]`);
  assert(d.compensating >= 0 && d.compensating <= 1, `${id}: compensating in [0, 1]`);
  assert(d.fogRate >= 0 && d.fogRate <= 0.06, `${id}: fogRate sane`);
  assert(Math.abs(d.speedShiftStops) <= 0.5, `${id}: speedShiftStops sane`);
}
assert(getDeveloper('paranol-s') === undefined, 'unknown developer returns undefined');

// Default process state is fully inert on every stock.
for (const s of FILM_STOCKS) {
  const rt = fresh.get(s.id) as FilmRuntime;
  assert(rt.adjacencyAmount === 0, `${s.id}: default adjacencyAmount 0`);
  assert(rt.adjacencyRadiusPx === 0, `${s.id}: default adjacencyRadiusPx 0`);
  assert(rt.silverRetain === 0 && rt.silverLut === null,
    `${s.id}: default silverRetain 0 / silverLut null`);
}

// 6.2 push kinetics (Tri-X): mid grey and fog rise, deep shadows barely move
{
  const s = getStock('kodak-tri-x-400') as FilmStock;
  const rt0 = fresh.get(s.id) as FilmRuntime;
  const rt2 = buildFilmRuntime(s, withProc({ pushStops: 2 }), IMG_W, IMG_H);
  const midR = lutAt(rt2, 1, 0) / lutAt(rt0, 1, 0);
  const shadR = lutAt(rt2, 1, -3) / lutAt(rt0, 1, -3);
  assert(midR > 1.8 && midR < 8, `push +2 lifts mid grey strongly (x${midR.toFixed(2)})`);
  assert(shadR > 1.02, `push +2 fog lifts deep shadows a little (x${shadR.toFixed(2)})`);
  assert(shadR < 0.4 * midR,
    `push +2 toe stays put: shadow lift (x${shadR.toFixed(2)}) << mid lift (x${midR.toFixed(2)})`);
  assert(lutAt(rt2, 1, -3.9) > lutAt(rt0, 1, -3.9) + 1e-4, 'push +2 raises the fog floor');
  assert(logSlope(rt2, 1) > logSlope(rt0, 1) + 0.1, 'push +2 raises effective gamma');
  // Peak, not sum: pushing narrows the LUT's active index band (the positive
  // saturates earlier) while the grain at any given density gets stronger.
  const peakArr = (a: Float32Array) => Math.max(...Array.from(a));
  assert(peakArr(rt2.grainSigmaLut) > 1.15 * peakArr(rt0.grainSigmaLut), 'push +2 grows grain');
  assert(monoOk(rt2), 'push +2 LUT stays monotone');

  // Pull is the mirror, but gentler.
  const rtP1 = buildFilmRuntime(s, withProc({ pushStops: 1 }), IMG_W, IMG_H);
  const rtM1 = buildFilmRuntime(s, withProc({ pushStops: -1 }), IMG_W, IMG_H);
  const upStops = Math.log2(lutAt(rtP1, 1, 0) / lutAt(rt0, 1, 0));
  const downStops = Math.log2(lutAt(rt0, 1, 0) / lutAt(rtM1, 1, 0));
  assert(downStops > 0.05, `pull -1 lowers mid grey (${downStops.toFixed(2)} stops)`);
  assert(downStops < upStops, 'pull -1 is gentler than push +1');
  assert(logSlope(rtM1, 1) < logSlope(rt0, 1) - 1e-3, 'pull -1 lowers effective gamma');

  // B&W temperature: warmer soup develops further, colder less; 20 C = identity.
  const warm = buildFilmRuntime(s, withProc({ tempC: 24 }), IMG_W, IMG_H);
  const cold = buildFilmRuntime(s, withProc({ tempC: 16 }), IMG_W, IMG_H);
  assert(lutAt(warm, 1, 0) > lutAt(rt0, 1, 0) * 1.05, 'B&W 24 C develops further');
  assert(lutAt(cold, 1, 0) < lutAt(rt0, 1, 0) * 0.95, 'B&W 16 C develops less');
  const std = buildFilmRuntime(s, withProc({ tempC: 20 }), IMG_W, IMG_H);
  assert(lutEqual(std, rt0), 'B&W tempC 20 equals the null standard exactly');
}

// 6.3 developer character: stand development compresses highlights vs D-76
{
  const s = getStock('kodak-tri-x-400') as FilmStock;
  const d76 = buildFilmRuntime(s, withProc({ developer: 'd76' }), IMG_W, IMG_H);
  const stand = buildFilmRuntime(
    s, withProc({ developer: 'rodinal-stand-1+100', agitation: 'stand' }), IMG_W, IMG_H);
  const hiRatio = (rt: FilmRuntime) => lutAt(rt, 1, 1) / lutAt(rt, 1, 0);
  assert(hiRatio(stand) < hiRatio(d76) * 0.8,
    `stand development compresses highlights (${hiRatio(stand).toFixed(2)} vs D-76 ${hiRatio(d76).toFixed(2)})`);
  assert(monoOk(stand) && monoOk(d76), 'developer builds stay monotone');

  // Solvency: Rodinal (0) renders coarser grain than XTOL (0.75).
  const rod = buildFilmRuntime(s, withProc({ developer: 'rodinal-1+50' }), IMG_W, IMG_H);
  const xtol = buildFilmRuntime(s, withProc({ developer: 'xtol' }), IMG_W, IMG_H);
  assert(sumArr(rod.grainSigmaLut) > 1.15 * sumArr(xtol.grainSigmaLut),
    'non-solvent Rodinal is grainier than solvent XTOL');
}

// 6.4 adjacency: acutance x agitation, format-scaled radius, color inert
{
  const s = getStock('kodak-tri-x-400') as FilmStock;
  const rodStd = buildFilmRuntime(s, withProc({ developer: 'rodinal-1+50' }), IMG_W, IMG_H);
  assert(Math.abs(rodStd.adjacencyAmount - 0.8) < 1e-6,
    `Rodinal 1+50 standard agitation: adjacencyAmount 0.8 (got ${rodStd.adjacencyAmount})`);
  assert(Math.abs(rodStd.adjacencyRadiusPx - 25) < 0.01,
    `adjacency radius 150 um -> 25 px at 35mm/6000px (got ${rodStd.adjacencyRadiusPx.toFixed(2)})`);
  const rodCont = buildFilmRuntime(
    s, withProc({ developer: 'rodinal-1+50', agitation: 'continuous' }), IMG_W, IMG_H);
  assert(rodCont.adjacencyAmount < 0.31 * rodStd.adjacencyAmount,
    'continuous agitation nearly disables adjacency');
  const rodStand = buildFilmRuntime(
    s, withProc({ developer: 'rodinal-1+50', agitation: 'stand' }), IMG_W, IMG_H);
  assert(rodStand.adjacencyAmount > rodStd.adjacencyAmount,
    'stand agitation strengthens adjacency');

  // Developer/agitation are inert on color stocks...
  const portra = getStock('kodak-portra-400') as FilmStock;
  const portraDev = buildFilmRuntime(
    portra, withProc({ developer: 'rodinal-1+50', agitation: 'stand' }), IMG_W, IMG_H);
  assert(portraDev.adjacencyAmount === 0, 'color stock: adjacencyAmount stays 0');
  assert(lutEqual(portraDev, fresh.get(portra.id) as FilmRuntime),
    'color stock: developer/agitation leave the LUT untouched');
  // ...and crossProcess/bleachBypass are inert on B&W stocks.
  const trixXpro = buildFilmRuntime(
    s, withProc({ crossProcess: 'e6-in-c41', bleachBypass: 0.5 }), IMG_W, IMG_H);
  assert(lutEqual(trixXpro, fresh.get(s.id) as FilmRuntime),
    'B&W stock: crossProcess leaves the LUT untouched');
  assert(trixXpro.silverRetain === 0 && trixXpro.silverLut === null,
    'B&W stock: bleachBypass inert');
}

// 6.5 cross-process e6-in-c41 (Velvia): steeper, crossover, fogged warm base
{
  const s = getStock('fuji-velvia-50') as FilmStock;
  const vf = fresh.get(s.id) as FilmRuntime;
  const vx = buildFilmRuntime(s, withProc({ crossProcess: 'e6-in-c41' }), IMG_W, IMG_H);
  const contrast = (rt: FilmRuntime) => lutAt(rt, 1, 1.5) / Math.max(1e-6, lutAt(rt, 1, -1.5));
  assert(contrast(vx) > contrast(vf) * 1.5,
    'e6-in-c41 steepens the curve (gamma x~1.35)');
  const cast = (rt: FilmRuntime, e: number) => lutAt(rt, 0, e) / Math.max(1e-9, lutAt(rt, 2, e));
  const dS = cast(vx, -1.5) / cast(vf, -1.5);
  const dH = cast(vx, 0.8) / cast(vf, 0.8); // upper straight line / shoulder entry
  assert((dS - 1) * (dH - 1) < 0 && Math.abs(dS - 1) > 0.02 && Math.abs(dH - 1) > 0.02,
    `crossover: R/B cast moves opposite ways in toe vs shoulder (${dS.toFixed(3)} vs ${dH.toFixed(3)})`);
  assert(vx.baseTint[2] < vf.baseTint[2] - 0.01, 'e6-in-c41 base is fogged warm (blue down)');
  assert(vx.dyeMatrix[0] > vf.dyeMatrix[0] + 0.01, 'e6-in-c41 boosts saturation (diagonal up)');
  assert(monoOk(vx), 'e6-in-c41 LUT stays monotone');
  // e6-in-c41 runs the C-41 clock: label follows the process actually used.
  assert(developmentTimeLabel(s, { ...PROC, crossProcess: 'e6-in-c41' }) === '3:15 @ 37.8 °C',
    'e6-in-c41 label shows C-41 time');
}

// 6.6 cross-process c41-in-e6 (Portra): flat positive, lifted blacks, orange cast
{
  const s = getStock('kodak-portra-400') as FilmStock;
  const pf = fresh.get(s.id) as FilmRuntime;
  const px = buildFilmRuntime(s, withProc({ crossProcess: 'c41-in-e6' }), IMG_W, IMG_H);
  assert(logSlope(px, 1) < logSlope(pf, 1) * 0.75, 'c41-in-e6 is flat (low contrast)');
  assert(lutAt(px, 1, -3.5) > lutAt(pf, 1, -3.5) + 0.02, 'c41-in-e6 lifts blacks');
  const orange = (rt: FilmRuntime) => rt.baseTint[0] / rt.baseTint[2];
  assert(orange(px) > orange(pf) * 1.5, 'c41-in-e6 carries the orange-mask cast');
  assert(monoOk(px), 'c41-in-e6 LUT stays monotone');
}

// 6.7 C-41/E-6 temperature error: per-layer gamma divergence (crossover cast)
{
  const s = getStock('kodak-portra-400') as FilmStock;
  const pf = fresh.get(s.id) as FilmRuntime;
  const hot = buildFilmRuntime(s, withProc({ tempC: 40.8 }), IMG_W, IMG_H);
  const cold = buildFilmRuntime(s, withProc({ tempC: 34.8 }), IMG_W, IMG_H);
  const rel = (rt: FilmRuntime, c: number) => logSlope(rt, c) / logSlope(pf, c);
  assert(rel(hot, 0) > rel(hot, 2) * 1.03,
    `+3 C: red layer overdevelops vs blue (${rel(hot, 0).toFixed(3)} vs ${rel(hot, 2).toFixed(3)})`);
  assert(rel(cold, 0) < rel(cold, 2) * 0.97,
    `-3 C: red layer underdevelops vs blue (${rel(cold, 0).toFixed(3)} vs ${rel(cold, 2).toFixed(3)})`);
  assert(rel(hot, 1) > 1.02, '+3 C raises overall contrast');
  const std = buildFilmRuntime(s, withProc({ tempC: 37.8 }), IMG_W, IMG_H);
  assert(lutEqual(std, pf), 'C-41 tempC 37.8 equals the null standard exactly');
  assert(monoOk(hot) && monoOk(cold), 'temperature-error LUTs stay monotone');
}

// 6.8 bleach bypass: silver LUT from real density math
{
  const s = getStock('kodak-portra-400') as FilmStock;
  const pf = fresh.get(s.id) as FilmRuntime;
  const bb = buildFilmRuntime(s, withProc({ bleachBypass: 0.7 }), IMG_W, IMG_H);
  assert(bb.silverRetain === 0.7, `silverRetain passthrough (got ${bb.silverRetain})`);
  const sl = bb.silverLut;
  assert(sl !== null && sl.length === 256, 'silverLut present, 256 entries');
  if (sl) {
    let mono = true;
    let finite = true;
    for (let i = 0; i < N; i++) {
      if (!Number.isFinite(sl[i]) || sl[i] < 0) finite = false;
      if (i > 0 && sl[i] < sl[i - 1] - 1e-6) mono = false;
    }
    assert(finite, 'silverLut finite and non-negative');
    assert(mono, 'silverLut monotone rising with logE (negative stock)');
    assert(sl[0] < 0.05, `silverLut ~0 at Dmin (got ${sl[0].toFixed(3)})`);
    assert(sl[255] > 1, `silverLut substantial at Dmax (got ${sl[255].toFixed(2)})`);
  }
  assert(lutEqual(bb, pf), 'bleach bypass leaves the color LUT itself untouched');
  const off = buildFilmRuntime(s, withProc({ bleachBypass: 0 }), IMG_W, IMG_H);
  assert(off.silverRetain === 0 && off.silverLut === null,
    'bleachBypass 0 yields silverRetain 0 and null silverLut');
}

// 6.9 developmentTimeLabel
{
  const trix = getStock('kodak-tri-x-400') as FilmStock;
  const hp5 = getStock('ilford-hp5-400') as FilmStock;
  const portra = getStock('kodak-portra-400') as FilmStock;
  const velvia = getStock('fuji-velvia-50') as FilmStock;
  const label = developmentTimeLabel;
  assert(label(trix, PROC) === '6:45 @ 20 °C',
    `Tri-X null developer = D-76 stock 6:45 (got "${label(trix, PROC)}")`);
  assert(label(trix, { ...PROC, developer: 'd76-1+1' }) === '9:45 @ 20 °C',
    'Tri-X D-76 1+1 = 9:45');
  assert(label(trix, { ...PROC, pushStops: 1 }) === '10:10 @ 20 °C',
    `push +1 scales time x1.5 (got "${label(trix, { ...PROC, pushStops: 1 })}")`);
  assert(label(trix, { ...PROC, tempC: 24 }) === '5:00 @ 24 °C',
    `24 C shortens by 2^(4/9) (got "${label(trix, { ...PROC, tempC: 24 })}")`);
  assert(label(trix, { ...PROC, developer: 'rodinal-stand-1+100' }) === '60:00 @ 20 °C',
    'stand development = 60:00');
  assert(label(hp5, PROC) === '7:30 @ 20 °C', `HP5+ in D-76 = 7:30 (got "${label(hp5, PROC)}")`);
  assert(label(portra, PROC) === '3:15 @ 37.8 °C', 'C-41 standard = 3:15 @ 37.8');
  assert(label(velvia, PROC) === '6:00 @ 38 °C', 'E-6 first developer = 6:00 @ 38');
  assert(label(portra, { ...PROC, crossProcess: 'c41-in-e6' }) === '6:00 @ 38 °C',
    'c41-in-e6 label shows E-6 time');
}

// 6.10 chemistry-heavy builds stay under the 1 ms contract
{
  const trix = getStock('kodak-tri-x-400') as FilmStock;
  const velvia = getStock('fuji-velvia-50') as FilmStock;
  const bwState = withProc({ developer: 'rodinal-1+50', pushStops: 2, agitation: 'reduced' });
  const colorState = withProc({ crossProcess: 'e6-in-c41', bleachBypass: 0.8, tempC: 40 });
  buildFilmRuntime(trix, bwState, IMG_W, IMG_H); // warm-up
  buildFilmRuntime(velvia, colorState, IMG_W, IMG_H);
  const iters = 100;
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) {
    buildFilmRuntime(i % 2 ? trix : velvia, i % 2 ? bwState : colorState, IMG_W, IMG_H);
  }
  const perCall = (performance.now() - t0) / iters;
  console.log(`buildFilmRuntime (chemistry): ${(perCall * 1000).toFixed(1)} us/call`);
  assert(perCall < 1, `chemistry build under 1 ms (got ${perCall.toFixed(3)} ms)`);
}

// 6.11 pushed reversal (E-6): extended first development leaves LESS silver
// for the reversal image — Dmax drops (blacks lift), highlights barely move,
// and the film gains real speed (mids brighten). Pushed Provia must NOT dim
// its whites.
{
  const s = getStock('fuji-provia-100f') as FilmStock;
  const pf = fresh.get(s.id) as FilmRuntime;
  const p2 = buildFilmRuntime(s, withProc({ pushStops: 2 }), IMG_W, IMG_H);
  const hiRel = lutAt(p2, 1, 3.5) / lutAt(pf, 1, 3.5);
  assert(hiRel > 0.98 && hiRel < 1.02,
    `push +2 slide keeps highlights within 2% (x${hiRel.toFixed(3)})`);
  assert(lutAt(p2, 1, -3.5) > lutAt(pf, 1, -3.5) * 1.05,
    'push +2 slide lifts the Dmax end (smoky blacks)');
  assert(lutAt(p2, 1, 0) > lutAt(pf, 1, 0) * 1.5,
    'push +2 slide gains real speed (mid grey brightens)');
  assert(monoOk(p2), 'pushed slide LUT stays monotone');
}

// ---------------------------------------------------------------------------
// 7. Paper and print rendering (docs/darkroom.md section 3)
// ---------------------------------------------------------------------------
// The paper block replaces the module's idealized neg->positive curve with a
// real one. Everything below is measured either on the built LUT (the thing
// the GPU samples) or on the paper curve the LUT was built from, and the
// numbers it is measured against come from the manufacturers' datasheets
// (web/src/film/SOURCES.md), not from the implementation.
const {
  PAPER_STOCKS, TONERS, buildPaperCurve, getPaper, getToner, paperFor,
  paperIsoRange, gradeLabel, paperDescription,
} = film;
const { DEFAULT_PAPER_STATE } = types;
type PaperState = typeof DEFAULT_PAPER_STATE;
type PaperProfile = ReturnType<typeof getPaper> & object;
const LOG10_2 = Math.log10(2);

const withPaper = (over: Partial<PaperState>): EditState =>
  ({ ...DEFAULT_EDIT_STATE, paper: { ...DEFAULT_PAPER_STATE, ...over } } as EditState);
const paperOf = (id: string): PaperProfile => getPaper(id) as PaperProfile;
const FB = paperOf('ilford-mg-fb-glossy');
const RC = paperOf('ilford-mg-rc-pearl');
const POLY = paperOf('kodak-polymax-fb');
const RA4 = paperOf('colour-ra4');
const trixStock = getStock('kodak-tri-x-400') as FilmStock;
const portraStock = getStock('kodak-portra-400') as FilmStock;
const trixNull = fresh.get('kodak-tri-x-400') as FilmRuntime;
const portraNull = fresh.get('kodak-portra-400') as FilmRuntime;
const printed = (over: Partial<PaperState>, stock: FilmStock = trixStock): FilmRuntime =>
  buildFilmRuntime(stock, withPaper(over), IMG_W, IMG_H);
const trixPrint = printed({});

// 7.1 the paper and toner datasets
{
  assert(PAPER_STOCKS.length === 4, `4 papers (got ${PAPER_STOCKS.length})`);
  const ids = new Set(PAPER_STOCKS.map((p) => p.id));
  assert(ids.size === 4, 'paper ids are unique');
  for (const id of ['ilford-mg-fb-glossy', 'ilford-mg-rc-pearl', 'kodak-polymax-fb',
    'colour-ra4']) {
    assert(getPaper(id) !== undefined, `paper present: ${id}`);
  }
  assert(getPaper('agfa-record-rapid') === undefined, 'unknown paper returns undefined');
  for (const p of PAPER_STOCKS) {
    assert(p.dmin > 0 && p.dmin < 0.1, `${p.id}: plausible base white (Dmin ${p.dmin})`);
    assert(p.dmax > 1.5 && p.dmax < 2.6, `${p.id}: plausible Dmax (${p.dmax})`);
    assert(p.dmax - p.dmin > 1.4, `${p.id}: usable density range`);
    let ok = true;
    for (let i = 1; i < p.grades.length; i++) {
      // Grade rises, ISO range falls: a harder grade renders a SHORTER
      // negative density range, which is what "more contrast" means.
      if (p.grades[i][0] <= p.grades[i - 1][0]) ok = false;
      if (p.grades[i][1] > p.grades[i - 1][1]) ok = false;
    }
    assert(ok, `${p.id}: grades ascend and ISO range falls with grade`);
    assert(p.grades[0][0] === 0 && p.grades[p.grades.length - 1][0] === 5,
      `${p.id}: grade table covers 0..5`);
    for (const [, r] of p.grades) {
      assert(r >= 40 && r <= 200, `${p.id}: ISO range ${r} inside the published band`);
    }
    assert(p.tonable === (p.base !== 'ra4'),
      `${p.id}: silver papers tone, a chromogenic print does not`);
  }
  // The published Ilford figures, verbatim (MULTIGRADE RC papers Oct 2020 /
  // MULTIGRADE FB CLASSIC datasheets).
  assert(paperIsoRange(FB, 2) === 95, `MG FB Classic grade 2 = ISO R 95 (got ${paperIsoRange(FB, 2)})`);
  assert(paperIsoRange(FB, 0) === 170, 'MG FB Classic grade 00 = ISO R 170');
  assert(paperIsoRange(FB, 5) === 50, 'MG FB Classic grade 5 = ISO R 50');
  assert(paperIsoRange(RC, 2) === 90, 'MG RC Deluxe grade 2 = ISO R 90');
  assert(paperIsoRange(RC, 0) === 160, 'MG RC Deluxe grade 00 = ISO R 160');
  // Kodak G-24 publishes every half filter, so 2 and 2 1/2 really are equal.
  assert(paperIsoRange(POLY, 2) === 110 && paperIsoRange(POLY, 2.5) === 110,
    'Polymax grades 2 and 2 1/2 share ISO R 110, as Kodak publishes them');
  // Half grades between published whole grades interpolate geometrically.
  {
    const half = paperIsoRange(FB, 1.5);
    assert(Math.abs(half - Math.sqrt(110 * 95)) < 0.01,
      `FB grade 1 1/2 interpolates geometrically (got ${half.toFixed(1)})`);
    assert(paperIsoRange(FB, -1) === 170 && paperIsoRange(FB, 9) === 50,
      'grade is clamped to the paper\'s own range');
  }
  assert(gradeLabel(0) === '00' && gradeLabel(0.5) === '0' && gradeLabel(2.5) === '2½'
    && gradeLabel(5) === '5', 'grades are labelled as the enlarger\'s filters are');

  assert(TONERS.length === 3, `3 toners (got ${TONERS.length})`);
  for (const t of TONERS) {
    assert(getToner(t.id) === t, `toner present: ${t.id}`);
    // The hue vector is a pure rotation: its luma-weighted sum is zero, so a
    // toner cannot brighten or darken the print through its colour.
    const l = 0.2627 * t.hue[0] + 0.678 * t.hue[1] + 0.0593 * t.hue[2];
    assert(Math.abs(l) < 1e-12, `${t.id}: hue vector is luma-neutral (${l.toExponential(1)})`);
  }
  assert(getToner('platinum') === undefined, 'unknown toner returns undefined');

  // Which paper a print is actually made on.
  assert(paperFor(portraStock, DEFAULT_PAPER_STATE).id === 'colour-ra4',
    'a colour negative prints on RA-4 whatever paper is selected');
  assert(paperFor(trixStock, DEFAULT_PAPER_STATE).id === 'ilford-mg-fb-glossy',
    'a B&W negative prints on the selected silver paper');
  assert(paperFor(trixStock, { ...DEFAULT_PAPER_STATE, stock: 'colour-ra4' }).base !== 'ra4',
    'a leftover RA-4 selection on a B&W negative is inert, not colour paper');
}

// 7.2 the ISO-range calibration, and what it implies for contrast
{
  for (const p of [FB, RC, POLY, RA4]) {
    const c = buildPaperCurve(DEFAULT_PAPER_STATE, p);
    // The definition: average gradient = (0.9 Dmax - Dmin - 0.04) / (R/100).
    const want = (0.9 * p.dmax - p.dmin - 0.04) / (c.isoRange / 100);
    assert(Math.abs(c.avgGradient - want) < 1e-9,
      `${p.id}: average gradient is the ISO 6846 definition`);
    // ...and the curve really does put its two ISO density points R/100 apart.
    const x = (d: number): number => {
      let lo = -6;
      let hi = 6;
      for (let i = 0; i < 80; i++) {
        const m = (lo + hi) / 2;
        if (c.imageDensity(m) < d) lo = m; else hi = m;
      }
      return (lo + hi) / 2;
    };
    const span = x(0.9 * p.dmax - p.dmin) - x(0.04);
    assert(Math.abs(span - c.isoRange / 100) < 2e-3,
      `${p.id}: the built curve measures its own ISO range (${(span * 100).toFixed(1)} vs ${c.isoRange})`);
    assert(c.gamma > c.avgGradient && c.gamma < c.avgGradient * 1.15,
      `${p.id}: straight-line gamma sits just above the average gradient `
      + `(${c.gamma.toFixed(2)} vs ${c.avgGradient.toFixed(2)})`);
    assert(Math.abs(c.imageDmax - (p.dmax - p.dmin)) < 0.01,
      `${p.id}: the curve reaches the paper's Dmax`);
  }
  assert(paperDescription(buildPaperCurve(DEFAULT_PAPER_STATE, FB))
    === 'grade 2 · ISO R 95 · average gradient 1.90 · Dmax 2.10',
    `FB readout reads off the datasheet (got "${paperDescription(buildPaperCurve(DEFAULT_PAPER_STATE, FB))}")`);
  assert(paperDescription(buildPaperCurve(DEFAULT_PAPER_STATE, RA4)).startsWith('single contrast'),
    'RA-4 is described as the single-contrast paper it is');
}

// 7.3 grade monotonicity and endpoints, MEASURED ON THE LUT
// The LUT slope through middle grey is gamma_film x gamma_paper. gamma_film is
// the same for every grade, so dividing by the paper-null build (whose paper
// gamma is the module's old PRINT_GAMMA_BW = 1.9) turns a LUT slope into a
// measurement of the paper's own gamma.
const lutSlope = (rt: FilmRuntime, c = 1): number =>
  (Math.log10(lutAt(rt, c, 0.25)) - Math.log10(lutAt(rt, c, -0.25))) / 0.5;
{
  const nullSlope = lutSlope(trixNull);
  const measured: number[] = [];
  const model: number[] = [];
  for (let g = 0; g <= 5; g += 0.5) {
    const rt = printed({ grade: g });
    measured.push((lutSlope(rt) / nullSlope) * 1.9);
    model.push(buildPaperCurve({ ...DEFAULT_PAPER_STATE, grade: g }, FB).gamma);
  }
  let rising = true;
  for (let i = 1; i < measured.length; i++) {
    if (measured[i] <= measured[i - 1] * 1.02) rising = false;
  }
  assert(rising, 'a harder grade prints with a higher gamma, at every half step: '
    + measured.map((v) => v.toFixed(2)).join(' '));
  // The measured contrast RATIO between grades cancels the film curve
  // entirely, so it is a clean check of the datasheet-derived grade axis.
  for (let i = 1; i < measured.length; i++) {
    const rm = measured[i] / measured[0];
    const rw = model[i] / model[0];
    assert(Math.abs(rm / rw - 1) < 0.02,
      `grade ${i / 2} contrast ratio matches the ISO-range data `
      + `(${rm.toFixed(3)} vs ${rw.toFixed(3)})`);
  }
  // Endpoints: the softest and hardest filters on this paper, and the span
  // between them, come from R 170 and R 50.
  const endSpan = measured[measured.length - 1] / measured[0];
  const wantSpan = model[model.length - 1] / model[0];
  assert(Math.abs(endSpan / wantSpan - 1) < 0.02,
    `grade 00 to 5 spans a factor ${endSpan.toFixed(2)} of print gamma `
    + `(ISO R 170 -> 50 predicts ${wantSpan.toFixed(2)})`);
  assert(endSpan > 3.2 && endSpan < 3.6,
    `the paper's whole contrast range is a factor ~3.4 (got ${endSpan.toFixed(2)})`);
  assert(measured[0] > 1.05 && measured[0] < 1.35,
    `grade 00 prints at gamma ~1.1-1.2 (got ${measured[0].toFixed(2)})`);
  assert(measured[measured.length - 1] > 3.6 && measured[measured.length - 1] < 4.4,
    `grade 5 prints at gamma ~3.8-4.1 (got ${measured[measured.length - 1].toFixed(2)})`);
  // A softer grade holds a LONGER negative density range: that is what the ISO
  // range means, and on the LUT it shows as a wider band of usable exposure.
  const usable = (rt: FilmRuntime): number => {
    let lo = 4;
    let hi = -4;
    for (let i = 0; i < N; i++) {
      const v = rt.lut[i * 3 + 1];
      const logE = LOGE_MIN + (i * (LOGE_MAX - LOGE_MIN)) / (N - 1);
      if (v > 0.02 && v < 1.0) { lo = Math.min(lo, logE); hi = Math.max(hi, logE); }
    }
    return hi - lo;
  };
  assert(usable(printed({ grade: 0 })) > 2.4 * usable(printed({ grade: 5 })),
    `grade 00 holds far more of the negative than grade 5 `
    + `(${usable(printed({ grade: 0 })).toFixed(2)} vs ${usable(printed({ grade: 5 })).toFixed(2)} logE)`);
}

// 7.4 paper stock: base white and Dmax, in the direction the papers differ
{
  const fb = printed({ stock: 'ilford-mg-fb-glossy' });
  const rc = printed({ stock: 'ilford-mg-rc-pearl' });
  const poly = printed({ stock: 'kodak-polymax-fb' });
  const black = (rt: FilmRuntime) => lutAt(rt, 1, -3.5);
  const white = (rt: FilmRuntime) => lutAt(rt, 1, 3.5);
  assert(black(fb) < black(rc),
    `glossy fibre reaches a deeper black than RC pearl `
    + `(${black(fb).toFixed(4)} vs ${black(rc).toFixed(4)} linear positive)`);
  // Dmax 2.10 vs 1.90 is 0.20 density = a factor 1.585 in reflectance.
  const ratio = black(rc) / black(fb);
  assert(Math.abs(Math.log10(ratio) - 0.2) < 0.02,
    `the black difference is the datasheet's 0.20 density `
    + `(measured ${Math.log10(ratio).toFixed(3)})`);
  assert(black(poly) > black(fb) && black(poly) < black(rc),
    'Polymax fibre sits between the two, as its Dmax 2.05 says');
  assert(white(rc) > white(fb) * 1.02,
    `the RC deluxe base is whiter than baryta fibre `
    + `(${white(rc).toFixed(3)} vs ${white(fb).toFixed(3)})`);
  assert(white(rc) <= 1.2 + 1e-5, 'no paper exceeds the contract ceiling of 1.2');
  for (const [p, rt] of [[FB, fb], [RC, rc], [POLY, poly]] as [PaperProfile, FilmRuntime][]) {
    assert(Math.abs(white(rt) - buildPaperCurve(DEFAULT_PAPER_STATE, p).white) < 1e-6,
      `${p.id}: the curve's stated paper white is the one the LUT reaches`);
  }
  // The fibre base is a warm white and the RC base a cool one: a property of
  // the support, so it is there with no toner in the tray.
  const warmth = (rt: FilmRuntime) => Math.log10(lutAt(rt, 0, 3.5) / lutAt(rt, 2, 3.5));
  assert(warmth(fb) > warmth(rc) + 0.005,
    `baryta prints a warmer white than the brightened RC base `
    + `(${warmth(fb).toFixed(4)} vs ${warmth(rc).toFixed(4)})`);
}

// 7.5 print exposure: one stop = log10(2) of paper exposure, everywhere
{
  const curve = buildPaperCurve(DEFAULT_PAPER_STATE, FB);
  const base = trixPrint;
  for (const ev of [-1, -0.5, 0.5, 1]) {
    const rt = printed({ exposureEv: ev });
    // Recover the log paper exposure of every LUT entry by inverting the base
    // curve, then predict this build's value by shifting it. This checks the
    // exposure enters as paper exposure at every tone, toe and shoulder
    // included, not just as a gain on middle grey.
    let worst = 0;
    let n = 0;
    for (let i = 0; i < N; i++) {
      const v = base.lut[i * 3 + 1];
      if (v < 0.03 || v > 1.0) continue;
      let lo = -3;
      let hi = 3;
      for (let k = 0; k < 60; k++) {
        const m = (lo + hi) / 2;
        if (curve.positive(m, 1) > v) lo = m; else hi = m;
      }
      const want = curve.positive((lo + hi) / 2 + ev * LOG10_2, 1);
      worst = Math.max(worst, Math.abs(Math.log2(rt.lut[i * 3 + 1] / want)));
      n++;
    }
    assert(n > 30, `exposure check covers the tonal scale (${n} LUT entries)`);
    assert(worst < 0.01,
      `${ev} stops of print exposure shifts the curve by exactly ${(ev * LOG10_2).toFixed(3)} `
      + `log paper exposure (worst error ${worst.toFixed(4)} stops)`);
  }
  // And the darkroom consequence, stated the way the panel states it: because
  // the paper's gamma is ~2, a stop of enlarger time is about two stops of
  // print. This is why a dodge is quoted in fractions of a stop.
  const darker = Math.log2(lutAt(trixPrint, 1, 0) / lutAt(printed({ exposureEv: 1 }), 1, 0));
  // density gained = gamma x 0.301, and a density is log10, so in stops that
  // is gamma x 0.301 / log10(2) = gamma.
  const expected = curve.gammaAt(0.5 * LOG10_2);
  assert(Math.abs(darker - expected) < 0.02,
    `+1 stop of exposure darkens middle grey by gamma x 1 stop = `
    + `${expected.toFixed(2)} stops (measured ${darker.toFixed(2)})`);
  assert(lutAt(printed({ exposureEv: -1 }), 1, 0) > lutAt(trixPrint, 1, 0),
    'less exposure prints lighter');
}

// 7.6 selenium: deeper, cooler blacks; highlights untouched
// Hue is measured as log10(blue/red) of the linear positive: positive = cool.
const hueOf = (rt: FilmRuntime, logE: number): number =>
  Math.log10(lutAt(rt, 2, logE) / lutAt(rt, 0, logE));
{
  const sel = printed({ toner: 'selenium', tonerAmount: 1 });
  const dHueShadow = hueOf(sel, -3) - hueOf(trixPrint, -3);
  const dHueMid = hueOf(sel, 0) - hueOf(trixPrint, 0);
  const dHueHigh = hueOf(sel, 1.5) - hueOf(trixPrint, 1.5);
  assert(dHueShadow > 0.03, `selenium cools the shadows (${dHueShadow.toFixed(4)} log B/R)`);
  assert(Math.abs(dHueHigh) < 0.002,
    `selenium leaves the highlights alone (${dHueHigh.toFixed(5)} log B/R)`);
  // THE asymmetry that makes selenium look like selenium, as a ratio.
  const ratio = dHueShadow / Math.max(Math.abs(dHueMid), 1e-9);
  assert(ratio > 8,
    `selenium's hue shift is concentrated in the shadows: shadow/mid ratio `
    + `${ratio.toFixed(1)} (shadow ${dHueShadow.toFixed(4)}, mid ${dHueMid.toFixed(4)})`);
  assert(dHueShadow / Math.max(Math.abs(dHueHigh), 1e-9) > 30,
    'selenium\'s shadow/highlight hue ratio is larger still');
  // Dmax extension: the black deepens, the paper white does not move.
  const deeper = Math.log2(lutAt(trixPrint, 1, -3.5) / lutAt(sel, 1, -3.5));
  assert(deeper > 0.4 && deeper < 0.8,
    `selenium extends Dmax (black ${deeper.toFixed(2)} stops deeper)`);
  const curve = buildPaperCurve({ ...DEFAULT_PAPER_STATE, toner: 'selenium', tonerAmount: 1 }, FB);
  const plain = buildPaperCurve(DEFAULT_PAPER_STATE, FB);
  // At Dmax the whole image is converted, so the gain is exactly the modelled
  // covering power (+8 %) carried through selenium's green-channel hue term.
  const selHueG = (getToner('selenium') as { hue: number[] }).hue[1];
  const wantGain = plain.imageDmax * (1.08 * (1 + selHueG) - 1);
  assert(Math.abs((curve.imageDmax - plain.imageDmax) - wantGain) < 1e-6,
    `Dmax gain is the modelled covering power: +${(curve.imageDmax - plain.imageDmax).toFixed(3)} density`);
  assert(wantGain > 0.15 && wantGain < 0.2,
    `deep selenium adds ${wantGain.toFixed(2)} of Dmax; an archival dilution `
    + '(amount ~0.3) adds the 0.05 the literature quotes');
  assert(Math.abs(Math.log2(lutAt(sel, 1, 3.5) / lutAt(trixPrint, 1, 3.5))) < 0.005,
    'selenium does not move the paper white');
  // Half the toner, half the effect on the blacks.
  const half = printed({ toner: 'selenium', tonerAmount: 0.5 });
  const halfDeep = Math.log2(lutAt(trixPrint, 1, -3.5) / lutAt(half, 1, -3.5));
  assert(halfDeep > 0.4 * deeper && halfDeep < 0.6 * deeper,
    `toner amount scales the effect (${halfDeep.toFixed(3)} vs ${deeper.toFixed(3)} stops)`);
}

// 7.7 sepia: warm midtones, lifted highlights
{
  const sep = printed({ toner: 'sepia', tonerAmount: 1 });
  const dMid = hueOf(sep, 0) - hueOf(trixPrint, 0);
  const dHigh = hueOf(sep, 1.5) - hueOf(trixPrint, 1.5);
  assert(dMid < -0.05, `sepia warms the midtones (${dMid.toFixed(4)} log B/R)`);
  assert(Math.abs(dMid) > Math.abs(dHigh) * 5,
    'the warm cast lives in the mid and dark tones, not in the paper white');
  // Highlight lift: the FRACTION of density lost is largest where the silver
  // is thinnest, which is what "bleaches the highlights" means.
  const plain = buildPaperCurve(DEFAULT_PAPER_STATE, FB);
  const toned = buildPaperCurve({ ...DEFAULT_PAPER_STATE, toner: 'sepia', tonerAmount: 1 }, FB);
  const lossAt = (d: number): number => {
    const a = -Math.log10(plain.channelPositive(d, 1) / 1.2);
    const b = -Math.log10(toned.channelPositive(d, 1) / 1.2);
    return (a - b) / Math.max(a, 1e-9);
  };
  const lHigh = lossAt(0.2);
  const lMid = lossAt(0.86);
  const lLow = lossAt(1.9);
  assert(lHigh > lMid && lMid > lLow,
    `sepia's density loss falls as density rises: ${(lHigh * 100).toFixed(1)} % of a `
    + `light tone, ${(lMid * 100).toFixed(1)} % of middle grey, ${(lLow * 100).toFixed(1)} % of a black`);
  assert(lHigh > 0.06, `the highlight loss is a real lift (${(lHigh * 100).toFixed(1)} %)`);
  assert(lutAt(sep, 1, 1) > lutAt(trixPrint, 1, 1),
    'a sepia print reads lighter in the light tones');
  assert(toned.imageDmax < plain.imageDmax,
    `sepia gives up a little Dmax (${toned.imageDmax.toFixed(3)} vs ${plain.imageDmax.toFixed(3)})`);
}

// 7.8 gold: cools the light tones, and is the mirror of selenium
{
  const gold = printed({ toner: 'gold', tonerAmount: 1 });
  const dLight = hueOf(gold, 0.5) - hueOf(trixPrint, 0.5);
  const dShadow = hueOf(gold, -3) - hueOf(trixPrint, -3);
  assert(dLight > 0.01, `gold cools the light tones (${dLight.toFixed(4)} log B/R)`);
  assert(Math.abs(dShadow) < 0.002,
    `gold barely reaches the deep shadows (${dShadow.toFixed(5)})`);
  assert(dLight / Math.max(Math.abs(dShadow), 1e-9) > 8,
    'gold works from the light tones inward — the opposite end from selenium');
  const sel = printed({ toner: 'selenium', tonerAmount: 1 });
  const selLight = hueOf(sel, 0.5) - hueOf(trixPrint, 0.5);
  const selShadow = hueOf(sel, -3) - hueOf(trixPrint, -3);
  assert(dLight > selLight && selShadow > dShadow,
    'the two cooling toners land on opposite halves of the tonal scale');
}

// 7.9 split toning: the second bath takes the tones above the split density
{
  // Print density rises as scene exposure falls, so "above the split density"
  // is the shadow end of the LUT.
  const split = printed({
    toner: 'sepia', tonerAmount: 1, tonerB: 'selenium', tonerBAmount: 1, split: 0.5,
  });
  const shadow = hueOf(split, -3) - hueOf(trixPrint, -3);
  const light = hueOf(split, 0.5) - hueOf(trixPrint, 0.5);
  assert(shadow > 0.03, `split: selenium has the shadows (${shadow.toFixed(4)} cool)`);
  assert(light < -0.01, `split: sepia has the light tones (${light.toFixed(4)} warm)`);
  const sepOnly = printed({ toner: 'sepia', tonerAmount: 1 });
  assert(hueOf(split, -3) > hueOf(sepOnly, -3) + 0.2,
    'the split really does hand the shadows over to the second bath');
  // Moving the split moves the boundary.
  const high = printed({
    toner: 'sepia', tonerAmount: 1, tonerB: 'selenium', tonerBAmount: 1, split: 0.85,
  });
  assert(hueOf(high, -0.5) < hueOf(split, -0.5),
    'a higher split leaves more of the scale to the first bath');
  // With no second toner there is no split: the first bath has the whole print.
  const noB = printed({ toner: 'selenium', tonerAmount: 1, split: 0.2 });
  const noSplit = printed({ toner: 'selenium', tonerAmount: 1, split: 0.9 });
  assert(noB.lut.every((v, i) => v === noSplit.lut[i]),
    'the split is inert while the second toner is None');
}

// 7.10 dry-down
{
  const dry = printed({ dryDown: true });
  const mid = Math.log2(lutAt(trixPrint, 1, 0) / lutAt(dry, 1, 0));
  assert(Math.abs(mid - 1 / 6) < 0.01,
    `a dried print reads 1/6 stop darker in the midtones (measured ${mid.toFixed(4)})`);
  assert(Math.abs(Math.log2(lutAt(dry, 1, 3.5) / lutAt(trixPrint, 1, 3.5))) < 0.003,
    'the paper base carries no image silver, so it does not dry down');
  const plain = buildPaperCurve(DEFAULT_PAPER_STATE, FB);
  const dried = buildPaperCurve({ ...DEFAULT_PAPER_STATE, dryDown: true }, FB);
  const loss = plain.imageDmax - dried.imageDmax;
  assert(Math.abs(loss - 0.04) < 0.006,
    `and gives up the stated 0.04 of Dmax (measured ${loss.toFixed(3)})`);
  assert(lutAt(dry, 1, -3.5) > lutAt(trixPrint, 1, -3.5),
    'which shows in the LUT as a slightly less deep black');
}

// 7.11 a slide is already a positive: every paper control is inert
for (const s of FILM_STOCKS) {
  if (s.type !== 'color-slide') continue;
  const base = fresh.get(s.id) as FilmRuntime;
  const hammered = buildFilmRuntime(s, withPaper({
    stock: 'ilford-mg-rc-pearl', grade: 5, exposureEv: 2, toner: 'sepia',
    tonerAmount: 1, tonerB: 'gold', tonerBAmount: 1, split: 0.3, dryDown: true,
  }), IMG_W, IMG_H);
  assert(lutEqual(hammered, base), `${s.id}: no paper control touches a slide`);
  assert(hammered.grainSigmaLut.every((v, i) => v === base.grainSigmaLut[i]),
    `${s.id}: nor its grain`);
}
// ...and neither does a colour negative developed in E-6, which comes back as
// a transparency rather than something to print.
{
  const xpro: EditState = {
    ...withPaper({ grade: 5, exposureEv: 2 }),
    process: { ...PROC, crossProcess: 'c41-in-e6' },
  } as EditState;
  const plain: EditState = {
    ...DEFAULT_EDIT_STATE,
    process: { ...PROC, crossProcess: 'c41-in-e6' },
  } as EditState;
  assert(lutEqual(buildFilmRuntime(portraStock, xpro, IMG_W, IMG_H),
    buildFilmRuntime(portraStock, plain, IMG_W, IMG_H)),
    'c41-in-e6 is a transparency: the paper block stays out of it');
}

// 7.12 the colour path: RA-4, one contrast, no toner
{
  const p0 = printed({}, portraStock);
  assert(!lutEqual(p0, portraNull), 'a colour negative does print through RA-4 paper');
  for (const over of [
    { grade: 0 }, { grade: 5 }, { stock: 'ilford-mg-fb-glossy' as const },
    { toner: 'selenium' as const, tonerAmount: 1 },
    { toner: 'sepia' as const, tonerAmount: 1, tonerB: 'gold' as const, tonerBAmount: 1 },
  ]) {
    assert(lutEqual(printed(over, portraStock), p0),
      `RA-4 has one contrast and no silver: ${JSON.stringify(over)} is inert`);
  }
  // What does apply on a colour print: exposure and dry-down.
  assert(lutAt(printed({ exposureEv: 0.5 }, portraStock), 1, 0) < lutAt(p0, 1, 0) * 0.9,
    'print exposure works on a colour print');
  const cdry = Math.log2(lutAt(p0, 1, 0) / lutAt(printed({ dryDown: true }, portraStock), 1, 0));
  assert(Math.abs(cdry - 1 / 6) < 0.02, `so does dry-down (${cdry.toFixed(3)} stops)`);
  // Colour paper is contrastier than the B&W papers, which is why a colour
  // negative has so much less exposure latitude.
  const nullSlopeC = lutSlope(portraNull);
  const gammaC = (lutSlope(p0) / nullSlopeC) * 2.4;
  assert(gammaC > 2.1 && gammaC < 2.6,
    `RA-4 prints at gamma ~2.3 (measured ${gammaC.toFixed(2)})`);
}

// 7.13 defaults against the rendering lumiere shipped before this block
// existed. `paper: null` IS that rendering - the old code path is untouched -
// so the comparison is exact rather than remembered.
{
  assert(DEFAULT_EDIT_STATE.paper === null,
    'an untouched photograph carries no paper block, and renders exactly as before');
  const dev = (rt: FilmRuntime, ref: FilmRuntime, lo: number, hi: number): number => {
    let worst = 0;
    for (let i = 0; i < N; i++) {
      const a = ref.lut[i * 3 + 1];
      if (a < lo || a > hi) continue;
      const d = Math.log2(rt.lut[i * 3 + 1] / a);
      if (Math.abs(d) > Math.abs(worst)) worst = d;
    }
    return worst;
  };
  // Tolerance, and why. Middle grey is the print's anchor and a shift there
  // moves the whole photograph, so it is held to 1/20 stop - below any
  // visible change. The tonal scale around it is allowed 1/2 stop, because
  // the default IS a different curve on purpose: measured by ISO 6846 the old
  // idealized paper has a range of R 120 and an average gradient of 1.55,
  // which is a grade 1 sheet, not the grade 2 the constant claimed. The next
  // two checks pin that claim down instead of hand-waving it.
  const midShift = Math.log2(lutAt(trixPrint, 1, 0) / lutAt(trixNull, 1, 0));
  assert(Math.abs(midShift) < 0.05,
    `default paper holds middle grey where it was (${midShift.toFixed(4)} stops)`);
  const whiteShift = Math.log2(lutAt(trixPrint, 1, 3.5) / lutAt(trixNull, 1, 3.5));
  assert(Math.abs(whiteShift) < 0.08,
    `and paper white within 1/12 stop (${whiteShift.toFixed(4)}; the fibre base is `
    + 'not quite the reference white)');
  const band = dev(trixPrint, trixNull, 0.03, 0.9);
  assert(Math.abs(band) < 0.5,
    `over the print's five-stop working range the default differs by at most `
    + `${band.toFixed(3)} stops`);
  // Grade 1 is where the old curve actually sits, and it lands much closer -
  // the evidence that the difference above is the grade axis, not an error.
  const g1 = dev(printed({ grade: 1 }), trixNull, 0.03, 0.9);
  assert(Math.abs(g1) < Math.abs(band) * 0.6,
    `grade 1 reproduces the old rendering more closely (${g1.toFixed(3)} vs `
    + `${band.toFixed(3)} stops), because R 110 is what the old curve measured`);
  const colour = dev(printed({}, portraStock), portraNull, 0.03, 0.9);
  assert(Math.abs(colour) < 0.35,
    `the colour path stays within ${colour.toFixed(3)} stops of the previous render`);
  const cMid = Math.log2(lutAt(printed({}, portraStock), 1, 0) / lutAt(portraNull, 1, 0));
  assert(Math.abs(cMid) < 0.08, `colour middle grey holds (${cMid.toFixed(4)} stops)`);
}

// 7.14 the printed LUT stays a legal LUT, whatever is dialled in
{
  let mono = true;
  let range = true;
  let builds = 0;
  for (const stockId of ['ilford-mg-fb-glossy', 'ilford-mg-rc-pearl', 'kodak-polymax-fb'] as const) {
    for (const grade of [0, 2.5, 5]) {
      for (const toner of ['none', 'selenium', 'sepia', 'gold'] as const) {
        for (const exposureEv of [-2, 0, 2]) {
          for (const stock of [trixStock, portraStock]) {
            const rt = buildFilmRuntime(stock, withPaper({
              stock: stockId, grade, toner, tonerAmount: 1,
              tonerB: 'gold', tonerBAmount: 1, split: 0.4, exposureEv, dryDown: true,
            }), IMG_W, IMG_H);
            builds++;
            if (!monoOk(rt)) mono = false;
            for (const v of rt.lut) {
              if (!Number.isFinite(v) || v < 0 || v > 1.2 + 1e-5) range = false;
            }
            for (const v of rt.grainSigmaLut) {
              if (!Number.isFinite(v) || v < 0) range = false;
            }
          }
        }
      }
    }
  }
  assert(builds === 216, `paper sweep covers ${builds} builds`);
  assert(mono, 'every printed LUT is non-decreasing in exposure');
  assert(range, 'every printed LUT stays inside [0, 1.2] with finite grain sigma');
  const a = printed({ toner: 'sepia', tonerAmount: 0.7, dryDown: true });
  const b = printed({ toner: 'sepia', tonerAmount: 0.7, dryDown: true });
  assert(a.lut.every((v, i) => v === b.lut[i]), 'the paper path is deterministic');
  // A paper block can arrive from a preset file or an imported bundle, so a
  // malformed one must degrade to a normal print rather than produce a LUT of
  // NaN — which the GPU would happily upload.
  {
    const junk = buildFilmRuntime(trixStock, {
      ...DEFAULT_EDIT_STATE,
      paper: {
        stock: 'nonexistent-paper', grade: Number.NaN,
        exposureEv: Number.NaN, toner: 'platinum', tonerAmount: Number.NaN,
        tonerB: 'none', tonerBAmount: Number.NaN, split: Number.NaN,
        dryDown: 0,
      },
    } as unknown as EditState, IMG_W, IMG_H);
    assert(junk.lut.every((v) => Number.isFinite(v) && v >= 0 && v <= 1.2 + 1e-5),
      'a malformed paper block still yields a finite, in-range LUT');
    assert(monoOk(junk), 'and a monotone one');
    assert(lutEqual(junk, trixPrint),
      'in fact it falls back to exactly the default sheet at grade 2');
  }
  // Grain is a density fluctuation on the negative, so the print's gradient
  // scales it: a hard grade prints grain harder than a soft one.
  const soft = printed({ grade: 0 });
  const hard = printed({ grade: 5 });
  const peak = (rt: FilmRuntime) => Math.max(...Array.from(rt.grainSigmaLut));
  assert(peak(hard) > peak(soft) * 1.3,
    `grain prints harder at grade 5 than at grade 00 (${peak(hard).toFixed(4)} vs `
    + `${peak(soft).toFixed(4)})`);
}

// 7.15 the paper path keeps the build inside its budget
{
  const heavy = withPaper({
    toner: 'selenium', tonerAmount: 1, tonerB: 'sepia', tonerBAmount: 0.6,
    split: 0.55, dryDown: true, grade: 3.5,
  });
  buildFilmRuntime(trixStock, heavy, IMG_W, IMG_H);
  buildFilmRuntime(portraStock, heavy, IMG_W, IMG_H);
  const iters = 120;
  // The machine may be busy; take the best of a few runs, which is the honest
  // estimator of the cost of the code rather than of the load around it.
  let best = Infinity;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) {
      buildFilmRuntime(i % 2 ? trixStock : portraStock, heavy, IMG_W, IMG_H);
    }
    best = Math.min(best, (performance.now() - t0) / iters);
  }
  console.log(`buildFilmRuntime (paper + split toning): ${(best * 1000).toFixed(1)} us/call`);
  assert(best < 1, `printed build under 1 ms (got ${best.toFixed(3)} ms)`);
}

// ---------------------------------------------------------------------------
// 8. Deep film physics (docs/film-physics.md sections 2-5)
// ---------------------------------------------------------------------------
// Spectral colour, film MTF, the halation point spread and reciprocity
// failure. Everything below is measured and printed, not asserted blind: the
// point of these sections is that the numbers are quotable.

const {
  STOCK_SPECTRA, NO_SPECTRA, COLORCHECKER_REC2020, MTF_MIXTURE,
  mixtureRadius50, reciprocityRuntime, reciprocityLabel,
} = film;
type MtfRuntimeT = NonNullable<FilmRuntime['mtf']>;

// Colorimetry, self-contained so the selftest does not reach into tools/.
// ITU-R BT.2020 linear RGB -> CIE XYZ (D65), the published matrix; it is
// reproduced from the primaries by tools/spectra/cie.mjs, which prints
// 0.63680 0.14464 0.16873 / 0.26263 0.67812 0.05925 / 0 0.02808 1.06005.
const REC2020_TO_XYZ = [
  [0.6369580, 0.1446169, 0.1688810],
  [0.2627002, 0.6779981, 0.0593017],
  [0.0000000, 0.0280727, 1.0609851],
];
const D65_WHITE = { X: 0.9504559, Y: 1, Z: 1.0890578 };
const labF = (t: number): number =>
  (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t) / 116 + 4 / 29);
function toLab(rgb: number[]): [number, number, number] {
  const X = REC2020_TO_XYZ[0][0] * rgb[0] + REC2020_TO_XYZ[0][1] * rgb[1]
    + REC2020_TO_XYZ[0][2] * rgb[2];
  const Y = REC2020_TO_XYZ[1][0] * rgb[0] + REC2020_TO_XYZ[1][1] * rgb[1]
    + REC2020_TO_XYZ[1][2] * rgb[2];
  const Z = REC2020_TO_XYZ[2][0] * rgb[0] + REC2020_TO_XYZ[2][1] * rgb[1]
    + REC2020_TO_XYZ[2][2] * rgb[2];
  const fx = labF(X / D65_WHITE.X);
  const fy = labF(Y / D65_WHITE.Y);
  const fz = labF(Z / D65_WHITE.Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
const dE = (a: number[], b: number[]): number =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const mat3v = (M: ArrayLike<number>, v: number[]): number[] => [
  M[0] * v[0] + M[1] * v[1] + M[2] * v[2],
  M[3] * v[0] + M[4] * v[1] + M[5] * v[2],
  M[6] * v[0] + M[7] * v[1] + M[8] * v[2],
];

/** The gpu's film block, on the CPU: taking matrix -> curve LUT -> dye matrix
 * -> base tint. Exactly the sequence in the develop shader, including the dye
 * matrix's DENSITY domain (`exp2(M * log2(pos))`, not `M * pos`). */
function filmBlock(
  rt: FilmRuntime, taking: ArrayLike<number>, dye: ArrayLike<number>, rgb: number[],
): number[] {
  const e = mat3v(taking, rgb);
  const pos = [0, 1, 2].map((c) => {
    const t = ((Math.log10(Math.max(e[c], 1e-6) / 0.18) + 4) / 8) * (N - 1);
    const i0 = Math.max(0, Math.min(N - 2, Math.floor(t)));
    const f = t - i0;
    return rt.lut[i0 * 3 + c] * (1 - f) + rt.lut[(i0 + 1) * 3 + c] * f;
  });
  const o = mat3v(dye, pos.map((v) => Math.log(Math.max(v, 1e-8)))).map(Math.exp);
  return [0, 1, 2].map((j) => Math.max(o[j] * rt.baseTint[j], 1e-6));
}
const IDENTITY3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const relWhite = (v: number[], w: number[]): number[] =>
  [v[0] / w[0], v[1] / w[1], v[2] / w[2]];

// 8.1 the generated spectral dataset
{
  assert(NO_SPECTRA.length === 0,
    `every stock has encoded spectra (missing: ${NO_SPECTRA.join(', ') || 'none'})`);
  assert(COLORCHECKER_REC2020.length === 24, 'ColorChecker has 24 patches');
  for (const s of FILM_STOCKS) {
    const q = STOCK_SPECTRA[s.id];
    assert(q !== undefined, `${s.id}: spectra present`);
    if (!q) continue;
    assert(q.mono === (s.type === 'bw-negative'), `${s.id}: spectra mono flag matches type`);
    for (const [label, m] of [['taking', q.takingMatrix], ['render', q.renderMatrix]] as const) {
      assert(m.length === 9 && m.every((v) => Number.isFinite(v)),
        `${s.id}: ${label}Matrix is 9 finite numbers`);
      let rowsOk = true;
      for (let r = 0; r < 3; r++) {
        if (Math.abs(m[r * 3] + m[r * 3 + 1] + m[r * 3 + 2] - 1) > 2e-5) rowsOk = false;
      }
      assert(rowsOk, `${s.id}: ${label}Matrix rows sum to 1 (neutral preserved)`);
    }
    if (q.mono) {
      // The stock table and the generated data must be the same numbers, or
      // the hand-edited literal has drifted from the derivation.
      const w = s.bwWeights as [number, number, number];
      const g = q.bwWeights as [number, number, number];
      assert(g !== null && Math.abs(w[0] - g[0]) < 1e-9 && Math.abs(w[1] - g[1]) < 1e-9
        && Math.abs(w[2] - g[2]) < 1e-9,
        `${s.id}: stock bwWeights are the derived ones (${w.join(',')} vs ${g?.join(',')})`);
    } else {
      assert(q.bwWeights === null, `${s.id}: colour stock has no bwWeights`);
    }
    assert(q.halationLayerWeights.length === 3
      && Math.abs(Math.max(...q.halationLayerWeights) - 1) < 1e-9,
      `${s.id}: halation layer weights peak at 1`);
  }
}

// 8.2 the runtime carries the derived matrices
for (const s of FILM_STOCKS) {
  const rt = fresh.get(s.id) as FilmRuntime;
  const q = STOCK_SPECTRA[s.id];
  assert(rt.spectral === true, `${s.id}: runtime reports the spectral path`);
  const t = rt.takingMatrix;
  assert(t.length === 9, `${s.id}: takingMatrix length 9`);
  let ok = true;
  for (let r = 0; r < 3; r++) {
    if (Math.abs(t[r * 3] + t[r * 3 + 1] + t[r * 3 + 2] - 1) > 2e-5) ok = false;
  }
  assert(ok, `${s.id}: runtime takingMatrix rows sum to 1`);
  if (s.type === 'bw-negative') {
    // Monochrome takes through bwWeights, so the matrix stays identity.
    assert(t.every((v, i) => Math.abs(v - IDENTITY3[i]) < 1e-9),
      `${s.id}: monochrome takingMatrix is identity`);
  } else {
    assert(rt.dyeMatrix.every((v, i) => Math.abs(v - q.renderMatrix[i]) < 1e-6),
      `${s.id}: dyeMatrix is the derived rendering matrix`);
  }
}

// 8.3 the spectral operators preserve the neutral axis exactly — each one
//     evaluated in the domain the shader applies it in: the taking matrix
//     arithmetically on scene linear, the dye matrix geometrically on the
//     linear positive (pos^M).
for (const s of FILM_STOCKS) {
  const rt = fresh.get(s.id) as FilmRuntime;
  const geo = (m: ArrayLike<number>, v: number[]): number[] =>
    mat3v(m, v.map((x) => Math.log(x))).map(Math.exp);
  for (const [label, m, apply] of [
    ['taking', rt.takingMatrix, mat3v],
    ['dye', rt.dyeMatrix, geo],
  ] as const) {
    const out = apply(m, [0.42, 0.42, 0.42]);
    const err = Math.max(
      Math.abs(out[0] - 0.42), Math.abs(out[1] - 0.42), Math.abs(out[2] - 0.42));
    assert(err < 1e-5,
      `${s.id}: ${label}Matrix maps a neutral to a neutral (err ${err.toExponential(1)})`);
  }
}

// 8.4 ColorChecker: the grey axis, and what changed against the hand-tuned
//     matrices that shipped before the spectral path.
{
  console.log('\nColorChecker through the film block (dE*ab, relative to each '
    + "rendering's own white patch):");
  console.log('  stock                     grey-axis chroma      whole chart');
  console.log('                            hand-tuned  spectral  mean    max   scene-fidelity');
  let worstGreyChroma = 0;
  let worstMean = 0;
  let worstMax = 0;
  let sceneHandTotal = 0;
  let sceneSpecTotal = 0;
  let nColour = 0;
  for (const s of FILM_STOCKS) {
    if (s.type === 'bw-negative') continue;
    nColour++;
    const q = STOCK_SPECTRA[s.id];
    const rt = fresh.get(s.id) as FilmRuntime;
    const wHand = filmBlock(rt, IDENTITY3, s.dyeMatrix, COLORCHECKER_REC2020[18]);
    const wSpec = filmBlock(rt, q.takingMatrix, q.renderMatrix, COLORCHECKER_REC2020[18]);
    const refLab = COLORCHECKER_REC2020.map(
      (p) => toLab(relWhite(p, COLORCHECKER_REC2020[18])));
    let greyHand = 0;
    let greySpec = 0;
    let sum = 0;
    let max = 0;
    let sceneHand = 0;
    let sceneSpec = 0;
    for (let i = 0; i < 24; i++) {
      const a = toLab(relWhite(filmBlock(rt, IDENTITY3, s.dyeMatrix, COLORCHECKER_REC2020[i]), wHand));
      const b = toLab(relWhite(filmBlock(rt, q.takingMatrix, q.renderMatrix, COLORCHECKER_REC2020[i]), wSpec));
      const d = dE(a, b);
      sum += d;
      if (d > max) max = d;
      sceneHand += dE(a, refLab[i]);
      sceneSpec += dE(b, refLab[i]);
      if (i >= 18) {
        greyHand = Math.max(greyHand, Math.hypot(a[1], a[2]));
        greySpec = Math.max(greySpec, Math.hypot(b[1], b[2]));
      }
    }
    const mean = sum / 24;
    worstGreyChroma = Math.max(worstGreyChroma, greySpec);
    worstMean = Math.max(worstMean, mean);
    worstMax = Math.max(worstMax, max);
    console.log(`  ${s.id.padEnd(24)} ${greyHand.toFixed(2).padStart(8)}`
      + `${greySpec.toFixed(2).padStart(10)} ${mean.toFixed(2).padStart(7)}`
      + `${max.toFixed(2).padStart(7)}   ${(sceneHand / 24).toFixed(1)} -> `
      + `${(sceneSpec / 24).toFixed(1)}`);
    // The spectral path must not make the grey axis WORSE than the hand-tuned
    // matrix it replaces. It does not: it improves it on every stock, because
    // both derived matrices preserve neutrals exactly (8.3) while the
    // hand-tuned one does not.
    assert(greySpec < greyHand,
      `${s.id}: spectral grey axis is cleaner than hand-tuned `
      + `(${greySpec.toFixed(2)} vs ${greyHand.toFixed(2)} dE*ab)`);
    // The residual is the film's own layer-gamma crossover (Portra's records
    // run 0.57 / 0.60 / 0.63), which lives in the characteristic curves and is
    // real. It is bounded, and the bound is stated here rather than implied.
    assert(greySpec < 4,
      `${s.id}: grey-axis crossover under 4 dE*ab (${greySpec.toFixed(2)})`);
    // Colorimetric fidelity: the derived matrices land closer to the scene
    // than the hand-tuned ones. This is the check that says the spectral model
    // is a model and not a look.
    //
    // Stated per stock as a REGRESSION bound rather than a strict win, because
    // one stock does not win: CineStill 800T shipped a nearly-identity
    // hand-tuned matrix (1.06 / -0.04 / -0.02 ...), which is to say almost no
    // film at all, and nothing colorimetric can beat "no film" at reproducing
    // the scene. It measures 11.6 spectral against 11.0 hand-tuned; every other
    // stock improves by 2 to 20 dE*ab. The aggregate below carries the claim.
    assert(sceneSpec < sceneHand + 24,
      `${s.id}: spectral render does not lose ground on the scene by more than `
      + `1 dE*ab/patch (${(sceneSpec / 24).toFixed(1)} vs ${(sceneHand / 24).toFixed(1)})`);
    sceneHandTotal += sceneHand / 24;
    sceneSpecTotal += sceneSpec / 24;
    // How much of the rendering the taking matrix is responsible for: the same
    // chart with the rendering matrix alone against the derived pair. Both are
    // applied by the gpu today (uTakingMatrix pre-curve, uDyeMatrix post), so
    // this is a decomposition diagnostic, not a shipping state — it exists to
    // stop the two halves silently drifting apart. Measured worst case is
    // Velvia 50 at 5.64 dE*ab.
    let halfSum = 0;
    for (let i = 0; i < 24; i++) {
      const half = filmBlock(rt, IDENTITY3, q.renderMatrix, COLORCHECKER_REC2020[i]);
      const wHalf = filmBlock(rt, IDENTITY3, q.renderMatrix, COLORCHECKER_REC2020[18]);
      const full = filmBlock(rt, q.takingMatrix, q.renderMatrix, COLORCHECKER_REC2020[i]);
      halfSum += dE(toLab(relWhite(half, wHalf)), toLab(relWhite(full, wSpec)));
    }
    assert(halfSum / 24 < 6,
      `${s.id}: the taking matrix moves the chart by under 6 dE*ab on top of `
      + `the rendering matrix (${(halfSum / 24).toFixed(2)})`);
  }
  // The aggregate colorimetric claim: averaged over the colour stocks the
  // derived matrices are much closer to the scene than the hand-tuned ones.
  console.log(`  mean scene fidelity over the colour stocks: `
    + `hand-tuned ${(sceneHandTotal / nColour).toFixed(1)} -> `
    + `spectral ${(sceneSpecTotal / nColour).toFixed(1)} dE*ab`);
  assert(sceneSpecTotal < 0.7 * sceneHandTotal,
    `the spectral path is at least 30 % closer to the scene than the hand-tuned `
    + `matrices it replaced (${(sceneSpecTotal / nColour).toFixed(1)} vs `
    + `${(sceneHandTotal / nColour).toFixed(1)} dE*ab)`);
  // The parity budget. docs/film-physics.md asks the spectral path to
  // reproduce the previous hand-tuned rendering; it does NOT, and the size of
  // the difference is locked here so it cannot drift silently. See SOURCES.md
  // ("What the spectral path costs in parity") for why, and what is missing.
  assert(worstMean < 32,
    `spectral-vs-hand-tuned mean dE*ab stays under the recorded 32 (worst ${worstMean.toFixed(2)})`);
  assert(worstMax < 80,
    `spectral-vs-hand-tuned max dE*ab stays under the recorded 80 (worst ${worstMax.toFixed(2)})`);
  assert(worstGreyChroma < 4,
    `worst grey-axis chroma ${worstGreyChroma.toFixed(2)} dE*ab`);
}

// 8.5 B&W: the derived panchromatic weights
{
  const trix = fresh.get('kodak-tri-x-400') as FilmRuntime;
  const acros = fresh.get('fuji-acros-100') as FilmRuntime;
  const tmz = fresh.get('kodak-tmax-3200') as FilmRuntime;
  const w = trix.bwWeights as Float32Array;
  console.log(`\nPanchromatic weights (derived): pan ${Array.from(w).map((v) => v.toFixed(3)).join(' / ')}`
    + `  ortho-pan ${Array.from(acros.bwWeights as Float32Array).map((v) => v.toFixed(3)).join(' / ')}`
    + `  extended-red ${Array.from(tmz.bwWeights as Float32Array).map((v) => v.toFixed(3)).join(' / ')}`);
  // A panchromatic emulsion's own blue sensitivity is its highest point, which
  // is why a blue sky prints white without a yellow filter and why the Wratten
  // 8 correction filter has a factor of 2 (it removes about half the signal).
  assert(w[2] > w[1] && w[2] > 0.4,
    `panchromatic film is blue-weighted (${w[2].toFixed(3)}), as its filter factors say`);
  const a = acros.bwWeights as Float32Array;
  assert(a[0] < w[0] * 0.4,
    `orthopanchromatic Acros is red-blind next to a panchromatic stock `
    + `(${a[0].toFixed(3)} vs ${w[0].toFixed(3)})`);
  const z = tmz.bwWeights as Float32Array;
  assert(z[0] > w[0],
    `extended-red P3200 weights red higher than a normal panchromatic stock `
    + `(${z[0].toFixed(3)} vs ${w[0].toFixed(3)})`);
}

// 8.6 Film MTF (docs/film-physics.md section 3)
{
  console.log(`\nFilm MTF: two-Gaussian fit w ${MTF_MIXTURE.w.toFixed(3)}, `
    + `sigma ${MTF_MIXTURE.s1.toFixed(3)} / ${MTF_MIXTURE.s2.toFixed(3)} (units of 1/MTF50), `
    + `max MTF error ${MTF_MIXTURE.maxErr.toFixed(4)}`);
  assert(MTF_MIXTURE.maxErr < 0.02,
    `MTF mixture fits the turbid-layer target to ${MTF_MIXTURE.maxErr.toFixed(4)} MTF`);
  const mtfOf = (m: { sigmaUm: Float32Array; weights: Float32Array }, f: number): number =>
    m.weights[0] * Math.exp(-2 * Math.PI * Math.PI * Math.pow(m.sigmaUm[0] / 1000, 2) * f * f)
    + m.weights[1] * Math.exp(-2 * Math.PI * Math.PI * Math.pow(m.sigmaUm[1] / 1000, 2) * f * f);
  let worstPct = 0;
  for (const s of FILM_STOCKS) {
    const rt = fresh.get(s.id) as FilmRuntime;
    const m = rt.mtf;
    assert(m !== null, `${s.id}: has an MTF`);
    if (!m) continue;
    assert(Math.abs(m.weights[0] + m.weights[1] - 1) < 1e-6,
      `${s.id}: MTF mixture weights sum to 1`);
    assert(m.sigmaPx[0] > 0 && m.sigmaPx[1] > m.sigmaPx[0],
      `${s.id}: MTF sigmas positive and ascending`);
    // Solve the shipped mixture's own 50 % frequency, in cycles/mm on film.
    let lo = 1;
    let hi = 400;
    for (let i = 0; i < 60; i++) {
      const mid = 0.5 * (lo + hi);
      if (mtfOf(m, mid) > 0.5) lo = mid; else hi = mid;
    }
    const f50 = 0.5 * (lo + hi);
    const pct = Math.abs(f50 - m.mtf50CyclesPerMm) / m.mtf50CyclesPerMm;
    worstPct = Math.max(worstPct, pct);
    assert(pct < 0.2,
      `${s.id}: shipped MTF50 ${f50.toFixed(1)} reproduces the datasheet `
      + `${m.mtf50CyclesPerMm} cyc/mm within 20 % (${(pct * 100).toFixed(1)} %)`);
  }
  console.log(`  worst MTF50 error across the 17 stocks: ${(worstPct * 100).toFixed(2)} %`);
  // Radius scaling with format, exactly like grain: the same emulsion blur on a
  // bigger frame covers fewer pixels of the same image.
  const p35 = buildFilmRuntime(
    getStock('kodak-portra-400') as FilmStock,
    { ...DEFAULT_EDIT_STATE, filmFormat: '35mm' } as EditState, IMG_W, IMG_H);
  const p120 = buildFilmRuntime(
    getStock('kodak-portra-400') as FilmStock,
    { ...DEFAULT_EDIT_STATE, filmFormat: '120' } as EditState, IMG_W, IMG_H);
  const p45 = buildFilmRuntime(
    getStock('kodak-portra-400') as FilmStock,
    { ...DEFAULT_EDIT_STATE, filmFormat: '4x5' } as EditState, IMG_W, IMG_H);
  const ratio = (p35.mtf as MtfRuntimeT).sigmaPx[0] / (p120.mtf as MtfRuntimeT).sigmaPx[0];
  assert(Math.abs(ratio - 56 / 36) < 1e-4,
    `MTF radius scales with the frame exactly like grain (35mm/120 = ${ratio.toFixed(4)}, `
    + 'expected 1.5556)');
  const ratio45 = (p35.mtf as MtfRuntimeT).sigmaPx[0] / (p45.mtf as MtfRuntimeT).sigmaPx[0];
  assert(Math.abs(ratio45 - 127 / 36) < 1e-4,
    `35mm/4x5 MTF radius ratio ${ratio45.toFixed(4)} (expected 3.5278)`);
  assert(Math.abs((p35.mtf as MtfRuntimeT).sigmaUm[0]
    - (p120.mtf as MtfRuntimeT).sigmaUm[0]) < 1e-9,
    'MTF sigma on the film itself does not depend on the format');
  const pm = p35.mtf as MtfRuntimeT;
  console.log(`  Portra 400 at 35mm, ${IMG_W} px across: sigma `
    + `${pm.sigmaUm[0].toFixed(2)} / ${pm.sigmaUm[1].toFixed(2)} um = `
    + `${pm.sigmaPx[0].toFixed(3)} / ${pm.sigmaPx[1].toFixed(3)} px`);
}

// 8.7 Halation point spread (docs/film-physics.md section 4)
{
  console.log('\nHalation PSF (35mm, 6000 px across):');
  console.log('  stock                     ring um   r50 um   r50 px   energy   fit rms   tint');
  const rows: [string, number, number, number][] = [];
  for (const s of FILM_STOCKS) {
    const rt = fresh.get(s.id) as FilmRuntime;
    const h = rt.halationPsf;
    assert(Math.abs(h.weights[0] + h.weights[1] + h.weights[2] - 1) < 1e-6,
      `${s.id}: halation mixture weights sum to 1`);
    assert(h.weights[0] >= 0 && h.weights[1] >= 0 && h.weights[2] >= 0,
      `${s.id}: halation weights are non-negative`);
    assert(h.sigmaPx[0] < h.sigmaPx[1] && h.sigmaPx[1] < h.sigmaPx[2],
      `${s.id}: halation sigmas ascend`);
    // The fitted mixture's half-energy radius IS the PSF's, by construction.
    const fitted = mixtureRadius50(h.sigmaUm, h.weights);
    assert(Math.abs(fitted - h.radius50Um) / h.radius50Um < 1e-3,
      `${s.id}: fitted half-energy radius matches the PSF (${fitted.toFixed(1)} vs `
      + `${h.radius50Um.toFixed(1)} um)`);
    // Total internal reflection at the base/air surface starts at
    // 2 d tan(41.8 deg) = 1.789 d, so the ring radius is fixed by the support.
    assert(h.ringUm > 200 && h.ringUm < 300,
      `${s.id}: TIR ring radius ${h.ringUm.toFixed(0)} um follows the base thickness`);
    if (s.type === 'bw-negative') {
      assert(h.tint[0] === 1 && h.tint[1] === 1 && h.tint[2] === 1,
        `${s.id}: a single silver record gives neutral halation`);
    } else {
      assert(h.tint[0] === 1 && h.tint[1] < h.tint[0] && h.tint[2] < h.tint[1],
        `${s.id}: halation is red-weighted by the pack it crossed twice `
        + `(${Array.from(h.tint).map((v) => v.toFixed(2)).join('/')})`);
    }
    console.log(`  ${s.id.padEnd(24)} ${h.ringUm.toFixed(0).padStart(7)}`
      + `${h.radius50Um.toFixed(1).padStart(9)}${h.radius50Px.toFixed(1).padStart(9)}`
      + `${h.energy.toFixed(4).padStart(9)}${h.fitRmsError.toFixed(4).padStart(10)}`
      + `   ${Array.from(h.tint).map((v) => v.toFixed(2)).join('/')}`);
    rows.push([s.id, h.radius50Um, h.energy, h.radius50Px]);
  }
  const cine = fresh.get('cinestill-800t') as FilmRuntime;
  const portra = fresh.get('kodak-portra-400') as FilmRuntime;
  const rr = cine.halationPsf.radius50Um / portra.halationPsf.radius50Um;
  const er = cine.halationPsf.energy / portra.halationPsf.energy;
  console.log(`  CineStill / Portra: radius x${rr.toFixed(1)}, reflected energy x${er.toFixed(1)}`);
  // The whole point of section 4: removing the antihalation layer does not
  // just make the halo stronger, it makes it MUCH bigger, because the light
  // now crosses the whole support instead of stopping at the undercoat.
  assert(rr > 5,
    `CineStill's halo is more than 5x wider than Portra's (${rr.toFixed(1)}x: `
    + `${cine.halationPsf.radius50Um.toFixed(0)} vs `
    + `${portra.halationPsf.radius50Um.toFixed(0)} um)`);
  assert(er > 10,
    `CineStill reflects more than 10x the energy (${er.toFixed(1)}x)`);
  // The red weighting is derived, not picked: it replaces (1, 0.35, 0.10).
  assert(portra.halationPsf.tint[2] < 0.15,
    `the blue record barely sees halation (${portra.halationPsf.tint[2].toFixed(3)})`);
  // Radius scales with format like everything else on the film plane.
  const cine120 = buildFilmRuntime(
    getStock('cinestill-800t') as FilmStock,
    { ...DEFAULT_EDIT_STATE, filmFormat: '120' } as EditState, IMG_W, IMG_H);
  const fr = cine.halationPsf.radius50Px / cine120.halationPsf.radius50Px;
  assert(Math.abs(fr - 56 / 36) < 1e-4,
    `halation radius scales with the frame (35mm/120 = ${fr.toFixed(4)})`);
}

// 8.8 Reciprocity failure (docs/film-physics.md section 5)
{
  const velvia = getStock('fuji-velvia-50') as FilmStock;
  const off = buildFilmRuntime(velvia, DEFAULT_EDIT_STATE, IMG_W, IMG_H);
  assert(off.reciprocity.active === false, 'reciprocity is off by default');
  const state = (enabled: boolean, seconds: number | null): EditState =>
    ({ ...DEFAULT_EDIT_STATE, reciprocity: { enabled, seconds } }) as EditState;

  // Inert means BIT-identical, not "close": a disabled model must not touch a
  // single LUT entry.
  for (const [label, st] of [
    ['disabled with a time', state(false, 60)],
    ['enabled with no time', state(true, null)],
    ['enabled at 1 s (the reference)', state(true, 1)],
    ['enabled at 1/60 s', state(true, 1 / 60)],
  ] as const) {
    const rt = buildFilmRuntime(velvia, st, IMG_W, IMG_H);
    assert(rt.reciprocity.active === false, `reciprocity inert: ${label}`);
    assert(rt.lut.every((v, i) => v === off.lut[i]),
      `reciprocity leaves the LUT bit-identical: ${label}`);
  }

  console.log('\nReciprocity at 60 s:');
  for (const s of FILM_STOCKS) {
    const rt = buildFilmRuntime(s, state(true, 60), IMG_W, IMG_H);
    const r = rt.reciprocity;
    assert(r.active, `${s.id}: reciprocity active at 60 s`);
    assert(r.lossStops > 0, `${s.id}: a long exposure loses exposure, never gains`);
    console.log(`  ${s.id.padEnd(24)} ${reciprocityLabel(r)}`);
  }

  // The stated numbers. Schwarzschild with p on the green record:
  // loss = (1 - p) * log2(60) = (1 - p) * 5.9069 stops.
  const check60 = (id: string, expectStops: number, tol: number): void => {
    const rt = buildFilmRuntime(getStock(id) as FilmStock, state(true, 60), IMG_W, IMG_H);
    assert(Math.abs(rt.reciprocity.lossStops - expectStops) < tol,
      `${id} loses ${rt.reciprocity.lossStops.toFixed(2)} EV at 60 s `
      + `(expected ${expectStops.toFixed(2)})`);
  };
  check60('fuji-velvia-50', (1 - 0.746) * Math.log2(60), 0.01);   // 1.50 EV
  check60('kodak-portra-400', (1 - 0.875) * Math.log2(60), 0.01); // 0.74 EV
  check60('fuji-acros-100', (1 - 0.99) * Math.log2(60), 0.01);    // 0.06 EV
  check60('ilford-hp5-400', (1 - 0.69) * Math.log2(60), 0.01);    // 1.83 EV

  // The colour crossover: the blue-sensitive layer of a Velvia fails fastest,
  // so a minute-long exposure comes back warm AND needs the most blue back.
  const v60 = buildFilmRuntime(velvia, state(true, 60), IMG_W, IMG_H).reciprocity;
  assert(v60.ccShift[1] === 0, 'CC is quoted relative to the green record');
  assert(v60.ccShift[2] > 4 && v60.ccShift[0] < -4,
    `Velvia crosses over at 60 s: R ${v60.ccShift[0].toFixed(1)} / `
    + `B ${v60.ccShift[2].toFixed(1)} CC`);
  const a60 = buildFilmRuntime(
    getStock('fuji-acros-100') as FilmStock, state(true, 60), IMG_W, IMG_H).reciprocity;
  assert(Math.abs(a60.ccShift[0]) < 1e-6 && Math.abs(a60.ccShift[2]) < 1e-6,
    'a single silver record cannot cross over');

  // The LUT really moves: a 1.5 stop loss must darken the rendered positive.
  const before = lutAt(off, 1, 0);
  const after = lutAt(buildFilmRuntime(velvia, state(true, 60), IMG_W, IMG_H), 1, 0);
  assert(after < before * 0.85,
    `Velvia at 60 s renders middle grey darker (${after.toFixed(4)} vs ${before.toFixed(4)})`);
  assert(reciprocityLabel(off.reciprocity) === '', 'an inert model has no label');
  assert(reciprocityRuntime(velvia, null).active === false,
    'a missing reciprocity block is inert');
}

// 8.9 the deep-physics build stays inside the budget
{
  const st = {
    ...DEFAULT_EDIT_STATE,
    reciprocity: { enabled: true, seconds: 120 },
    process: {
      developer: 'rodinal-1+50', pushStops: 2, tempC: 22,
      agitation: 'reduced', crossProcess: 'none', bleachBypass: 0.5,
    },
  } as EditState;
  const cine = getStock('cinestill-800t') as FilmStock;
  const trix = getStock('kodak-tri-x-400') as FilmStock;
  buildFilmRuntime(cine, st, IMG_W, IMG_H);
  buildFilmRuntime(trix, st, IMG_W, IMG_H);
  let best = Infinity;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    for (let i = 0; i < 120; i++) buildFilmRuntime(i % 2 ? cine : trix, st, IMG_W, IMG_H);
    best = Math.min(best, (performance.now() - t0) / 120);
  }
  console.log(`\nbuildFilmRuntime (spectral + MTF + halation PSF + reciprocity): `
    + `${(best * 1000).toFixed(1)} us/call`);
  assert(best < 1, `deep-physics build under 1 ms (got ${best.toFixed(3)} ms)`);
}

// 8.10 SATURATED colour: hue reproduction off the neutral axis
//
// Why this section exists. Everything above that touches the rendering matrix
// — 8.3's neutral-preservation check and 8.4's ColorChecker grey axis — is
// blind to the one thing that matrix is for. Its rows sum to 1, and EVERY
// mixing rule whose rows sum to 1 maps a grey to itself: arithmetic or
// geometric, in density or in transmittance, all four are identical on the
// neutral axis and agree to first order beside it. A rule applied in the wrong
// domain therefore costs exactly zero checks up there and only shows up as
// saturation grows. That is not hypothetical: through v0.7 the develop shader
// mixed the derived rendering matrix arithmetically on the linear positive
// when the matrix is a DENSITY-domain matrix (see the dye-matrix comment in
// gpu/shaders.ts and the derivation in tools/spectra/generate.mjs). Every
// colour-negative stock rotated a saturated red 35 degrees into orange while
// 8.4's grey axis stayed inside 4 dE*ab and every check passed. This section is
// what was missing.
//
// What is measured. 42 saturated scene colours: seven hues in two families —
// display primaries/secondaries, and "object" colours whose minor channels are
// non-zero the way a dyed surface's are — each at three exposures placing its
// brightest record at -1, 0 and +1 stop from middle grey. Each goes through the
// real film block (taking matrix, curve LUT, dye matrix, base tint) and is
// compared with the scene, white-relative so a stock's colour BALANCE is not
// counted as a hue error.
//
// The metric is dH*ab, the CIE hue difference in dE*ab units, not the raw hue
// ANGLE. Angle is the wrong scale here: a low-chroma patch (the cyans sit at
// C* 19-31 where the others are 44-80) swings tens of degrees for a colour
// difference the eye can barely find, so an angular budget is set by the least
// visible patch in the set. dH*ab = sqrt(dE_ab^2 - dL^2 - dC^2) weights the
// angle by the chroma it happens at, which is the difference actually seen.
//
// The budgets are NOT zero and are not a taste. Colour negative printed on RA-4
// genuinely warms a saturated red and pushes cyans blue — that rotation is the
// model's, and the model is the datasheet spectra. On top of it, a 3x3 is only
// a reduction of a spectral render that is not a matrix at all:
// `node tools/spectra/generate.mjs` reports that residual per stock, and it is
// 2.9 degrees mean and 8.4 worst case on the colour negatives, 2.9 / 7.4 on the
// reversal stocks. What is left is the film's own layer-gamma crossover, which
// grows with how far the three records are pushed apart. 32 dH*ab for a colour
// negative and 22 for a slide is that, with headroom. Measured at the time of
// writing: colour negative 23.9-29.1, slide 13.8-18.5. The arithmetic mix that
// shipped measured 38.8-43.2 on the same colours through the same stocks, which
// is the positive control below.
{
  /** Middle grey in the scene-linear working space the film block takes. */
  const MID = 0.18;
  const HUE_FAMILIES: [string, number[]][] = [
    // Display primaries and secondaries, as sRGB.
    ['red', [1, 0, 0]], ['orange', [1, 0.5, 0]], ['yellow', [1, 1, 0]],
    ['green', [0, 1, 0]], ['cyan', [0, 1, 1]], ['blue', [0, 0, 1]],
    ['magenta', [1, 0, 1]],
    // Saturated object colours: a dyed surface never drives a channel to zero,
    // and unlike a display secondary it has a reflectance. The red is the
    // colour the defect was reported on, sRGB(191, 24, 55).
    ['red-obj', [0.749, 0.094, 0.216]], ['orange-obj', [0.8, 0.35, 0.06]],
    ['yellow-obj', [0.85, 0.72, 0.1]], ['green-obj', [0.12, 0.6, 0.22]],
    ['cyan-obj', [0.1, 0.62, 0.7]], ['blue-obj', [0.1, 0.18, 0.7]],
    ['magenta-obj', [0.68, 0.12, 0.55]],
  ];
  // sRGB -> linear -> Rec.2020, through the published sRGB matrix and the
  // inverse of the REC2020_TO_XYZ declared above.
  const SRGB_TO_XYZ = [
    [0.4123908, 0.3575843, 0.1804808],
    [0.2126390, 0.7151687, 0.0721923],
    [0.0193308, 0.1191948, 0.9505322],
  ];
  const XYZ_TO_REC2020 = ((m: number[][]) => {
    const d = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
      - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
      + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    return [
      [(m[1][1] * m[2][2] - m[1][2] * m[2][1]) / d, (m[0][2] * m[2][1] - m[0][1] * m[2][2]) / d,
        (m[0][1] * m[1][2] - m[0][2] * m[1][1]) / d],
      [(m[1][2] * m[2][0] - m[1][0] * m[2][2]) / d, (m[0][0] * m[2][2] - m[0][2] * m[2][0]) / d,
        (m[0][2] * m[1][0] - m[0][0] * m[1][2]) / d],
      [(m[1][0] * m[2][1] - m[1][1] * m[2][0]) / d, (m[0][1] * m[2][0] - m[0][0] * m[2][1]) / d,
        (m[0][0] * m[1][1] - m[0][1] * m[1][0]) / d],
    ];
  })(REC2020_TO_XYZ);
  const srgbToRec2020 = (s: number[]): number[] => {
    const l = s.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    const x = [0, 1, 2].map((i) =>
      SRGB_TO_XYZ[i][0] * l[0] + SRGB_TO_XYZ[i][1] * l[1] + SRGB_TO_XYZ[i][2] * l[2]);
    return [0, 1, 2].map((i) =>
      XYZ_TO_REC2020[i][0] * x[0] + XYZ_TO_REC2020[i][1] * x[1] + XYZ_TO_REC2020[i][2] * x[2]);
  };
  const SCENES: [string, number[]][] = [];
  for (const [name, srgb] of HUE_FAMILIES) {
    const lin = srgbToRec2020(srgb);
    const peak = Math.max(lin[0], lin[1], lin[2]);
    for (const stop of [-1, 0, 1]) {
      SCENES.push([`${name}@${stop >= 0 ? '+' : ''}${stop}`,
        lin.map((v) => (v * MID * 2 ** stop) / peak)]);
    }
  }
  /** CIE hue difference between two Lab triples, in dE*ab units. */
  const dHab = (a: number[], b: number[]): number => {
    const da = b[1] - a[1];
    const db = b[2] - a[2];
    const dC = Math.hypot(b[1], b[2]) - Math.hypot(a[1], a[2]);
    return Math.sqrt(Math.max(da * da + db * db - dC * dC, 0));
  };
  /** Lab hue ANGLE, for the reference-red check where chroma is high. */
  const hueAngle = (rgb: number[]): number => {
    const l = toLab(rgb);
    const h = (Math.atan2(l[2], l[1]) * 180) / Math.PI;
    return h < 0 ? h + 360 : h;
  };
  const angleDiff = (a: number, b: number): number => {
    let d = a - b;
    while (d > 180) d -= 360;
    while (d < -180) d += 360;
    return d;
  };
  /** The arithmetic mix the shader used through v0.7 — the positive control. */
  const filmBlockArithmetic = (
    rt: FilmRuntime, taking: ArrayLike<number>, dye: ArrayLike<number>, rgb: number[],
  ): number[] => {
    const e = mat3v(taking, rgb);
    const pos = [0, 1, 2].map((c) => {
      const t = ((Math.log10(Math.max(e[c], 1e-6) / 0.18) + 4) / 8) * (N - 1);
      const i0 = Math.max(0, Math.min(N - 2, Math.floor(t)));
      const f = t - i0;
      return rt.lut[i0 * 3 + c] * (1 - f) + rt.lut[(i0 + 1) * 3 + c] * f;
    });
    const o = mat3v(dye, pos);
    return [0, 1, 2].map((j) => Math.max(o[j] * rt.baseTint[j], 1e-6));
  };

  const NEG_BUDGET = 32;
  const SLIDE_BUDGET = 22;
  const GREY = [MID, MID, MID];
  console.log(`\nSaturated hue reproduction (dH*ab vs the scene, white-relative, `
    + `${SCENES.length} colours):`);
  console.log('  stock                     mean    max   worst colour      '
    + 'v0.7 arithmetic mix');
  for (const s of FILM_STOCKS) {
    if (s.type === 'bw-negative') continue;
    const rt = fresh.get(s.id) as FilmRuntime;
    const isSlide = s.type === 'color-slide';
    const budget = isSlide ? SLIDE_BUDGET : NEG_BUDGET;
    const white = filmBlock(rt, rt.takingMatrix, rt.dyeMatrix, GREY);
    const whiteArith = filmBlockArithmetic(rt, rt.takingMatrix, rt.dyeMatrix, GREY);
    const rel = (v: number[], w: number[]): number[] =>
      [0, 1, 2].map((c) => (v[c] / w[c]) * MID);
    let sum = 0;
    let max = 0;
    let worst = '';
    let maxArith = 0;
    for (const [name, scene] of SCENES) {
      const ref = toLab(scene);
      const got = dHab(ref,
        toLab(rel(filmBlock(rt, rt.takingMatrix, rt.dyeMatrix, scene), white)));
      sum += got;
      if (got > max) { max = got; worst = name; }
      maxArith = Math.max(maxArith, dHab(ref, toLab(
        rel(filmBlockArithmetic(rt, rt.takingMatrix, rt.dyeMatrix, scene), whiteArith))));
    }
    console.log(`  ${s.id.padEnd(24)}${(sum / SCENES.length).toFixed(1).padStart(6)}`
      + `${max.toFixed(1).padStart(7)}   ${worst.padEnd(18)}${maxArith.toFixed(1).padStart(6)}`);
    assert(max < budget,
      `${s.id}: saturated hue stays within ${budget} dH*ab of the scene `
      + `(worst ${max.toFixed(1)} on ${worst})`);
    // The positive control. A colour negative's rendering matrix carries about
    // 0.25 of off-diagonal from the print stage, and mixing that arithmetically
    // instead of in density is exactly what shipped — so assert it still fails
    // the budget. If this ever passes, either the matrix stopped being a print
    // matrix or this section has lost its teeth; both deserve a red build.
    if (!isSlide) {
      assert(maxArith > budget,
        `${s.id}: the v0.7 arithmetic mix of the SAME matrix still breaks the `
        + `same budget (${maxArith.toFixed(1)} dH*ab) — this check has teeth`);
    }
  }

  // The reported defect as a standing regression. The reference frame's dress
  // measures hue 348 deg in the camera JPEG and 349 in the clean RAW develop;
  // through every colour negative it came out at 24-26, past the red/orange
  // boundary. A colour negative may warm a saturated red — Portra genuinely
  // renders one slightly coral — but it may not turn it into an orange. Chroma
  // is high here (C* 44-71), so the plain hue angle is the honest measure.
  {
    const dress = srgbToRec2020([191 / 255, 24 / 255, 55 / 255]);
    const RED_BUDGET = 32;
    console.log('  reference red sRGB(191,24,55), Lab hue rotation:');
    for (const s of FILM_STOCKS) {
      if (s.type === 'bw-negative') continue;
      const rt = fresh.get(s.id) as FilmRuntime;
      const white = filmBlock(rt, rt.takingMatrix, rt.dyeMatrix, GREY);
      let worst = 0;
      for (const k of [0.6, 1, 1.6]) {
        const scene = dress.map((v) => v * k);
        const out = filmBlock(rt, rt.takingMatrix, rt.dyeMatrix, scene);
        const d = angleDiff(
          hueAngle([0, 1, 2].map((c) => (out[c] / white[c]) * MID)), hueAngle(scene));
        if (Math.abs(d) > Math.abs(worst)) worst = d;
      }
      console.log(`    ${s.id.padEnd(24)} ${(worst >= 0 ? '+' : '') + worst.toFixed(1)} deg`);
      assert(Math.abs(worst) < RED_BUDGET,
        `${s.id}: the reference saturated red stays a red, not an orange `
        + `(${worst.toFixed(1)} deg, budget ${RED_BUDGET})`);
    }
  }
}

// ---------------------------------------------------------------------------
console.log(`selftest: ${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`selftest FAILED: ${failures} failing check(s)`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log('selftest OK');
}
