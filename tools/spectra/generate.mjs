// Offline spectral generator for the film module.
//
//   node tools/spectra/generate.mjs [--check]
//
// Integrates the encoded spectral sensitivities and dye densities
// (film-spectra.mjs) against the CIE 1931 observer and the process-correct
// illuminants (cie.mjs) and writes web/src/film/spectra.ts. Nothing here runs
// in the browser: the emitted file is plain data, so the runtime cost of the
// spectral path is exactly zero.
//
// --check regenerates into memory and diffs against the committed file,
// exiting non-zero on a difference; that is the CI-shaped invocation.
//
// Bootstrapping note: this script imports FILM_STOCKS from
// web/src/film/index.ts (node strips the types). index.ts imports spectra.ts
// for data only, so the cycle is inert — but spectra.ts has to exist. It is
// committed, so a fresh clone regenerates cleanly.

import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  LAMBDAS, N_LAMBDA, D65, D50, planckian, whitePoint, rgbToXyzMatrix,
  REC2020_PRIMARIES, inv3, mat3mulVec, xyzToLab, deltaE76, bradford,
  spectralBasis, spectrumToXyz,
} from './cie.mjs';
import {
  STOCK_SPECTRA_INPUT, PAPER_RA4_SENS, PAPER_RA4_DYES,
  PACK_DENSITY_COLOR, PACK_DENSITY_BW,
} from './film-spectra.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const OUT = resolve(REPO, 'web/src/film/spectra.js');

const { FILM_STOCKS } = await import(resolve(REPO, 'web/src/film/index.ts'));

// ---------------------------------------------------------------------------
// Working space and spectral upsampling basis
// ---------------------------------------------------------------------------

const WP_D65 = whitePoint(D65);
const WP_D50 = whitePoint(D50);
const REC2020_TO_XYZ = rgbToXyzMatrix(REC2020_PRIMARIES, WP_D65);
const XYZ_TO_REC2020 = inv3(REC2020_TO_XYZ);

// The basis is solved for the Rec.709 primaries, not Rec.2020's. Mallett and
// Yuksel's decomposition needs the primaries to be inside the reflectance
// gamut, and two of Rec.2020's are not: solved directly against them the
// optimiser degenerates into three disjoint blocks (measured: primary errors
// 47.7 / 62.4 / 6.4 dE*ab, and a basis nothing like a real reflectance). The
// Rec.709 basis reproduces its own primaries to 5.6 / 3.9 / 0.4 dE*ab and looks
// like the published Mallett-Yuksel curves; a Rec.2020 triple is expressed in
// it through the exact linear 2020 -> 709 matrix. The result can go slightly
// negative for colours outside Rec.709, which is correct — those colours have
// no non-negative reflectance either — and the whole path downstream is linear,
// so the taking matrix is unaffected by the sign.
const REC709_PRIMARIES = [
  { x: 0.640, y: 0.330 }, { x: 0.300, y: 0.600 }, { x: 0.150, y: 0.060 },
];
const REC709_TO_XYZ = rgbToXyzMatrix(REC709_PRIMARIES, WP_D65);
const BASIS_SMOOTH = 4e-3;
const basisSolve = spectralBasis(REC709_TO_XYZ, D65, { smooth: BASIS_SMOOTH });
const BASIS_709 = basisSolve.basis;
const PRIMARY_DE = [0, 1, 2].map((c) => deltaE76(
  xyzToLab(basisSolve.achieved[c], WP_D65), xyzToLab(basisSolve.target[c], WP_D65)));

// Rec.2020 -> Rec.709 (linear), so a working-space triple can use the 709 basis.
const REC2020_TO_709 = (() => {
  const xyzTo709 = inv3(REC709_TO_XYZ);
  return [0, 1, 2].map((i) => [0, 1, 2].map((j) =>
    xyzTo709[i][0] * REC2020_TO_XYZ[0][j]
    + xyzTo709[i][1] * REC2020_TO_XYZ[1][j]
    + xyzTo709[i][2] * REC2020_TO_XYZ[2][j]));
})();

/** Basis for a Rec.2020 triple: basis2020_j = sum_k basis709_k * [2020->709]_kj */
const BASIS_2020 = [0, 1, 2].map((j) => LAMBDAS.map((_, i) =>
  BASIS_709[0][i] * REC2020_TO_709[0][j]
  + BASIS_709[1][i] * REC2020_TO_709[1][j]
  + BASIS_709[2][i] * REC2020_TO_709[2][j]));

// Taking illuminants. Only the SHAPE matters: the taking matrix is
// row-normalised, so the stock's colour balance stays where the module already
// keeps it (baseTint) instead of being applied twice.
const ILLUM = {
  D55: (() => {
    // D55 by interpolation is not tabulated here; the daylight stocks are
    // balanced for 5500 K, close enough to the D65/D50 pair that the SHAPE
    // difference against their mean is below the row normalisation. Use the
    // arithmetic mean of the two tabulated daylight phases.
    return LAMBDAS.map((_, i) => 0.5 * (D65[i] + D50[i]));
  })(),
  T3200: planckian(3200),
};
const ENLARGER = planckian(3000); // tungsten enlarger lamp

// ---------------------------------------------------------------------------
// Small spectral helpers
// ---------------------------------------------------------------------------

const dot = (a, b) => { let s = 0; for (let i = 0; i < N_LAMBDA; i++) s += a[i] * b[i]; return s; };

/** Integral density of a spectral density curve `a` at unit amount through F. */
function filterDensity(F, a) {
  let num = 0; let den = 0;
  for (let i = 0; i < N_LAMBDA; i++) {
    num += F[i] * Math.pow(10, -a[i]);
    den += F[i];
  }
  return -Math.log10(num / den);
}

/**
 * Effective spectral density of one dye once the coloured coupler is taken into
 * account: `mask` of the unwanted absorption is cancelled by the coupler that
 * survives where the dye did not form (see film-spectra.mjs).
 */
function effectiveDye(d, mask) {
  return d.total.map((v, i) => v - mask * d.unwanted[i]);
}

/** Spectral transmittance of a dye set at the given amounts. */
function dyeTransmittance(a, q) {
  return LAMBDAS.map((_, i) =>
    Math.pow(10, -(q[0] * a[0][i] + q[1] * a[1][i] + q[2] * a[2][i])));
}

const round = (v, n = 5) => Number(v.toFixed(n));

// ---------------------------------------------------------------------------
// ColorChecker
// ---------------------------------------------------------------------------
// BabelColor's averaged sRGB values for the 24 patches of the X-Rite
// ColorChecker Classic (the widely published set). Only used for validation,
// so what matters is that they are a realistic spread of scene colours with an
// exact neutral wedge in patches 19-24.
const COLORCHECKER_SRGB = [
  [115, 82, 68], [194, 150, 130], [98, 122, 157], [87, 108, 67],
  [133, 128, 177], [103, 189, 170], [214, 126, 44], [80, 91, 166],
  [193, 90, 99], [94, 60, 108], [157, 188, 64], [224, 163, 46],
  [56, 61, 150], [70, 148, 73], [175, 54, 60], [231, 199, 31],
  [187, 86, 149], [8, 133, 161], [243, 243, 242], [200, 200, 200],
  [160, 160, 160], [122, 122, 121], [85, 85, 85], [52, 52, 52],
];
const srgbToLinear = (v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};
const REC709_TO_2020 = inv3(REC2020_TO_709);
const COLORCHECKER_REC2020 = COLORCHECKER_SRGB.map((p) =>
  mat3mulVec(REC709_TO_2020, p.map(srgbToLinear)));

// ---------------------------------------------------------------------------
// Per-stock computation
// ---------------------------------------------------------------------------

const PRINT_GAMMA_COLOR = 2.4; // must match index.ts (asserted in the selftest)
const MID_GREY = 0.18;
const POS_MAX = 1.2;
const PAPER_MID_DYE = 0.75; // dye amount of a mid-grey print tone

/** The module's idealised print positive, for the derivative of pos vs D. */
function idealPositive(dAboveMid) {
  const raw = MID_GREY * Math.pow(10, PRINT_GAMMA_COLOR * dAboveMid);
  return POS_MAX * (1 - Math.exp(-raw / POS_MAX));
}

/** Neutral reference densities (above Dmin) from the stock's own curves. */
function neutralDensities(stock) {
  const at = (pts, x) => {
    const hit = pts.find((p) => p[0] === x);
    if (!hit) throw new Error(`${stock.id}: no control point at logE ${x}`);
    return hit[1];
  };
  const isSlide = stock.type === 'color-slide';
  const curves = [stock.curveR, stock.curveG, stock.curveB];
  return curves.map((c) => {
    const dMin = isSlide ? c[c.length - 1][1] : c[0][1];
    return at(c, 0) - dMin;
  });
}

function computeStock(stock) {
  const spec = STOCK_SPECTRA_INPUT[stock.id];
  if (!spec) return null;
  const balance = ILLUM[spec.balance];

  // --- taking side ---------------------------------------------------------
  // Layer exposure of a Rec.2020 primary basis spectrum lit by the balance
  // illuminant. Rows are normalised so (1,1,1) -> (1,1,1): the matrix carries
  // the layers' spectral CROSSTALK, not the stock's colour balance.
  const takeRaw = spec.sens.map((S) =>
    [0, 1, 2].map((j) => dot(S, LAMBDAS.map((_, i) => balance[i] * BASIS_2020[j][i]))));

  if (spec.view === 'mono') {
    const s = takeRaw[0].reduce((a, b) => a + b, 0);
    // Round so the three weights sum to exactly 1 in the emitted literal: the
    // stock table in index.ts carries the same numbers and is checked against
    // this file, and a rounding residue there would be a real inconsistency.
    const r0 = round(takeRaw[0][0] / s, 4);
    const r1 = round(takeRaw[0][1] / s, 4);
    const bw = [r0, r1, round(1 - r0 - r1, 4)];
    // Halation on a B&W emulsion is neutral: one record, so the pack filter
    // changes its strength, not its colour.
    const packT = PACK_DENSITY_BW.map((d) => Math.pow(10, -2 * d));
    const halRaw = dot(spec.sens[0], LAMBDAS.map((_, i) => balance[i] * packT[i]));
    const plainRaw = dot(spec.sens[0], balance);
    return {
      id: stock.id,
      takingMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      renderMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      bwWeights: bw,
      halationLayerWeights: [1, 1, 1],
      halationPackTransmittance: round(halRaw / plainRaw, 4),
      mono: true,
    };
  }

  const taking = takeRaw.map((row) => {
    const s = row.reduce((a, b) => a + b, 0);
    return row.map((v) => v / s);
  });

  // --- rendering side ------------------------------------------------------
  // Integral (status) densities of the characteristic curve are a linear mix
  // of the dye amounts; invert to get the amounts the curve implies. The mask
  // is part of the film, so the status densities the datasheet plots — and the
  // module's characteristic curves encode — are already masked.
  const dyeEff = spec.dyes.map((d) => effectiveDye(d, spec.mask));
  const A = [0, 1, 2].map((c) => [0, 1, 2].map((d) =>
    filterDensity(spec.status[c], dyeEff[d])));
  const Ainv = inv3(A);
  const dNeutral = neutralDensities(stock);
  const qNeutral = mat3mulVec(Ainv, dNeutral);

  // Paper stage constants (negatives only). RA-4 paper carries no mask.
  const paperEff = PAPER_RA4_DYES.map((d) => d.total);
  const Ap = [0, 1, 2].map((k) => [0, 1, 2].map((d) =>
    filterDensity(PAPER_RA4_SENS[k], paperEff[d])));

  /** Exact spectral render of one integral-density triple -> linear Rec.2020. */
  function renderExact(D) {
    const q = mat3mulVec(Ainv, D);
    const tNeg = dyeTransmittance(dyeEff, q);
    if (spec.view === 'project') {
      const xyz = spectrumToXyz(LAMBDAS.map((_, i) => tNeg[i] * D65[i]), D65);
      return mat3mulVec(XYZ_TO_REC2020, xyz);
    }
    // Printed: the negative modulates the enlarger lamp onto RA-4, whose three
    // layers are exposed, then developed to dye. Filtration is the reference
    // subtraction below, which is exactly what a lab does — set so a neutral
    // negative prints neutral.
    const logE = [0, 1, 2].map((k) => {
      let s = 0;
      for (let i = 0; i < N_LAMBDA; i++) s += tNeg[i] * ENLARGER[i] * PAPER_RA4_SENS[k][i];
      return Math.log10(Math.max(s, 1e-12));
    });
    const p = [0, 1, 2].map((k) =>
      Math.max(0, PAPER_MID_DYE
        + (PRINT_GAMMA_COLOR / Ap[k][k]) * (logE[k] - logEneutral[k])));
    const refl = dyeTransmittance(paperEff, p);
    const xyzD50 = spectrumToXyz(LAMBDAS.map((_, i) => refl[i] * D50[i]), D50);
    // The observer adapts to the print's illuminant; bring the result into the
    // pipeline's D65 working space.
    const xyz = mat3mulVec(bradford(WP_D50, WP_D65), xyzD50);
    return mat3mulVec(XYZ_TO_REC2020, xyz);
  }

  // Reference paper exposures at the neutral negative (the enlarger filtration).
  let logEneutral = [0, 0, 0];
  if (spec.view === 'print') {
    const tNeg = dyeTransmittance(dyeEff, qNeutral);
    logEneutral = [0, 1, 2].map((k) => {
      let s = 0;
      for (let i = 0; i < N_LAMBDA; i++) s += tNeg[i] * ENLARGER[i] * PAPER_RA4_SENS[k][i];
      return Math.log10(Math.max(s, 1e-12));
    });
  }

  /** The module's linear positive for one integral density, per channel. */
  const runtimePos = (D, c) => (spec.view === 'project'
    ? Math.pow(10, -D[c])
    : idealPositive(D[c] - dNeutral[c]));

  // Jacobian of both sides at the neutral operating point, in the DENSITY
  // domain — which is both the domain the stages are linear in and the domain
  // the runtime applies the result in (`vec3 f = exp2(uDyeMatrix * log2(pos))`
  // in the develop shader).
  //
  // Why density and not the linear positive: the dyes' densities add, the light
  // a negative passes is 10^-D of the lamp, an RA-4 layer's dye amount is
  // linear in the LOG of the exposure it received, and the print's reflection
  // density is linear in dye amount. Every link is linear in log, so the whole
  // chain is a matrix there and only a first-order approximation anywhere else.
  // Differentiating d(out)/d(pos) instead — as this did through v0.7 — happens
  // to produce nearly the SAME numbers, because out and pos are equal at the
  // neutral point where the derivative is taken, so the two Jacobians differ
  // only by the ratio pos_c/out_j = 1. The numbers were therefore right and the
  // domain they were used in was wrong: on the colour-negative path the print
  // stage contributes ~0.25 of off-diagonal, and mixing that arithmetically
  // instead of geometrically rotated a saturated red 35 degrees into orange
  // while leaving the grey axis untouched.
  const h = 0.02;
  const J = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; // d log(out_j) / d log(pos_c)
  for (let c = 0; c < 3; c++) {
    const dp = dNeutral.slice(); dp[c] += h;
    const dm = dNeutral.slice(); dm[c] -= h;
    const yp = renderExact(dp);
    const ym = renderExact(dm);
    const dLogPos = Math.log(runtimePos(dp, c)) - Math.log(runtimePos(dm, c));
    for (let j = 0; j < 3; j++) J[j][c] = (Math.log(yp[j]) - Math.log(ym[j])) / dLogPos;
  }
  // Row normalisation is the neutral-preserving condition in this domain too:
  // exponents summing to 1 make a grey map to itself exactly.
  const render = [0, 1, 2].map((j) => {
    const s = J[j][0] + J[j][1] + J[j][2];
    return J[j].map((v) => v / s);
  });

  // --- how good the 3x3 reduction is, off the neutral axis ------------------
  // The matrix is a first-order reduction of `renderExact`, taken at the
  // neutral point. Reporting only the matrix says nothing about where it stops
  // being true, and the neutral axis cannot say either — a row-sum-1 matrix
  // reproduces a grey exactly in ANY domain. So measure it where it can fail:
  // on density triples that walk away from neutral in the six directions
  // orthogonal to the grey axis, which is what a saturated colour is. Both the
  // shipped geometric composition and the arithmetic one the shader used
  // through v0.7 are measured, so the size of that defect stays reproducible
  // from this script rather than living in a commit message.
  const fidelity = (() => {
    // Two unit vectors spanning the plane orthogonal to (1, 1, 1).
    const e1 = [2 / Math.sqrt(6), -1 / Math.sqrt(6), -1 / Math.sqrt(6)];
    const e2 = [0, 1 / Math.sqrt(2), -1 / Math.sqrt(2)];
    const posN = [0, 1, 2].map((c) => runtimePos(dNeutral, c));
    const outN = renderExact(dNeutral);
    const rel = (v, w) => [v[0] / w[0], v[1] / w[1], v[2] / w[2]];
    const geo = (p) => [0, 1, 2].map((j) => Math.exp(
      render[j][0] * Math.log(p[0]) + render[j][1] * Math.log(p[1])
      + render[j][2] * Math.log(p[2])));
    const ari = (p) => [0, 1, 2].map((j) =>
      render[j][0] * p[0] + render[j][1] * p[1] + render[j][2] * p[2]);
    const hue = (v) => {
      const l = xyzToLab(mat3mulVec(REC2020_TO_XYZ, v), WP_D65);
      const a = (Math.atan2(l[2], l[1]) * 180) / Math.PI;
      return a < 0 ? a + 360 : a;
    };
    const dh = (a, b) => {
      let d = a - b;
      while (d > 180) d -= 360;
      while (d < -180) d += 360;
      return Math.abs(d);
    };
    const acc = { geoH: 0, geoE: 0, ariH: 0, ariE: 0, geoHmax: 0, ariHmax: 0, n: 0 };
    for (let k = 0; k < 6; k++) {
      const th = (k * Math.PI) / 3;
      const u = [0, 1, 2].map((i) => Math.cos(th) * e1[i] + Math.sin(th) * e2[i]);
      for (const r of [0.2, 0.4, 0.6]) {
        const D = dNeutral.map((v, i) => v + r * u[i]);
        const exact = renderExact(D);
        if (exact.some((v) => v <= 1e-9)) continue;
        const p = [0, 1, 2].map((c) => runtimePos(D, c));
        const eRel = rel(exact, outN);
        const gRel = rel(geo(p), geo(posN));
        const aRel = rel(ari(p), ari(posN));
        const eLab = xyzToLab(mat3mulVec(REC2020_TO_XYZ, eRel), WP_D65);
        acc.geoH += dh(hue(gRel), hue(eRel));
        acc.ariH += dh(hue(aRel), hue(eRel));
        acc.geoHmax = Math.max(acc.geoHmax, dh(hue(gRel), hue(eRel)));
        acc.ariHmax = Math.max(acc.ariHmax, dh(hue(aRel), hue(eRel)));
        acc.geoE += deltaE76(xyzToLab(mat3mulVec(REC2020_TO_XYZ, gRel), WP_D65), eLab);
        acc.ariE += deltaE76(xyzToLab(mat3mulVec(REC2020_TO_XYZ, aRel), WP_D65), eLab);
        acc.n++;
      }
    }
    const n = Math.max(acc.n, 1);
    return {
      geoHue: round(acc.geoH / n, 2),
      geoHueMax: round(acc.geoHmax, 2),
      geoDE: round(acc.geoE / n, 2),
      ariHue: round(acc.ariH / n, 2),
      ariHueMax: round(acc.ariHmax, 2),
      ariDE: round(acc.ariE / n, 2),
    };
  })();

  // --- halation per-layer weights -----------------------------------------
  // The light that reaches the base and comes back has crossed the pack twice.
  // Weighting each layer's sensitivity by that double-pass transmittance is
  // what makes halation red, and it replaces the hand-picked (1, 0.35, 0.10).
  const packT2 = PACK_DENSITY_COLOR.map((d) => Math.pow(10, -2 * d));
  const halRaw = spec.sens.map((S) =>
    dot(S, LAMBDAS.map((_, i) => balance[i] * packT2[i])));
  const plainRaw = spec.sens.map((S) => dot(S, balance));
  // Normalised per layer against the layer's own unattenuated response, so the
  // vector is "how much of what this layer would have seen survives the round
  // trip", then scaled to a maximum of 1 (the red layer, always).
  const halRel = halRaw.map((v, c) => v / plainRaw[c]);
  const halMax = Math.max(...halRel);
  const halationLayerWeights = halRel.map((v) => round(v / halMax, 4));

  return {
    id: stock.id,
    takingMatrix: taking.flat().map((v) => round(v)),
    renderMatrix: render.flat().map((v) => round(v)),
    bwWeights: null,
    halationLayerWeights,
    halationPackTransmittance: round(halMax, 4),
    mono: false,
    // diagnostics (emitted so the selftest and SOURCES.md quote measured
    // numbers rather than claims)
    fidelity,
    statusMatrix: A.flat().map((v) => round(v, 4)),
    neutralDensity: dNeutral.map((v) => round(v, 4)),
  };
}

// ---------------------------------------------------------------------------
// Emit
// ---------------------------------------------------------------------------

const results = [];
for (const s of FILM_STOCKS) {
  const r = computeStock(s);
  if (r) results.push(r);
}
const missing = FILM_STOCKS.filter((s) => !STOCK_SPECTRA_INPUT[s.id]).map((s) => s.id);

const fmt = (a) => `[${a.join(', ')}]`;
const lines = [];
lines.push('// GENERATED FILE — do not edit by hand.');
lines.push('// Produced by `node tools/spectra/generate.mjs` from the spectral');
lines.push('// sensitivity / dye density dataset in tools/spectra/film-spectra.mjs,');
lines.push('// integrated against the CIE 1931 2-degree observer and the');
lines.push('// process-correct illuminants. See web/src/film/SOURCES.md.');
lines.push('//');
lines.push('// Every number here is a precomputation: the spectral model costs the');
lines.push('// runtime nothing beyond the array literals it already had.');
lines.push('//');
lines.push('// This is a .js file with JSDoc types rather than a .ts one on purpose.');
lines.push("// The frozen web/tsconfig.json enables neither allowImportingTsExtensions");
lines.push("// (so index.ts cannot say './spectra.ts') nor a node-resolvable");
lines.push("// extensionless specifier (so it cannot say './spectra' and still run");
lines.push('// under node type stripping, which the film selftest depends on). A .js');
lines.push('// module with JSDoc types satisfies tsc (allowJs), vite and node alike.');
lines.push('');
lines.push('/**');
lines.push(' * @typedef {Object} StockSpectra');
lines.push(' * @property {number[]} takingMatrix linear Rec.2020 -> relative layer');
lines.push(' *   exposure, row-major; rows sum to 1 (crosstalk only, not balance).');
lines.push(' * @property {number[]} renderMatrix layer linear positive -> linear');
lines.push(' *   Rec.2020, row-major; rows sum to 1.');
lines.push(' * @property {[number, number, number] | null} bwWeights derived');
lines.push(' *   panchromatic weights for a B&W stock; null for colour.');
lines.push(' * @property {[number, number, number]} halationLayerWeights per-layer');
lines.push(' *   halation re-exposure weight, max = 1 (the red layer, for colour).');
lines.push(' * @property {number} halationPackTransmittance double-pass transmittance');
lines.push(' *   of the emulsion pack at that maximum.');
lines.push(' * @property {boolean} mono true when the stock has one silver record.');
lines.push(' */');
lines.push('');
lines.push('/**');
lines.push(' * Spectral upsampling error at the Rec.709 primaries, dE*ab. Not zero:');
lines.push(' * the primaries sit on the edge of the reflectance gamut.');
lines.push(' * @type {[number, number, number]}');
lines.push(' */');
lines.push(`export const BASIS_PRIMARY_DE = ${fmt(PRIMARY_DE.map((v) => round(v, 3)))};`);
lines.push('');
lines.push('/**');
lines.push(' * The 24 ColorChecker patches as linear Rec.2020, from BabelColor\'s');
lines.push(' * averaged sRGB values. Patches 19-24 (index 18-23) are the neutral wedge.');
lines.push(' * @type {[number, number, number][]}');
lines.push(' */');
lines.push('export const COLORCHECKER_REC2020 = [');
for (const p of COLORCHECKER_REC2020) lines.push(`  ${fmt(p.map((v) => round(v, 6)))},`);
lines.push('];');
lines.push('');
lines.push('/**');
lines.push(' * Stocks with no encoded spectra: their hand-tuned dyeMatrix still ships.');
lines.push(' * @type {string[]}');
lines.push(' */');
lines.push(`export const NO_SPECTRA = ${JSON.stringify(missing)};`);
lines.push('');
lines.push('/** @type {Record<string, StockSpectra>} */');
lines.push('export const STOCK_SPECTRA = {');
for (const r of results) {
  lines.push(`  '${r.id}': {`);
  lines.push(`    takingMatrix: ${fmt(r.takingMatrix)},`);
  lines.push(`    renderMatrix: ${fmt(r.renderMatrix)},`);
  lines.push(`    bwWeights: ${r.bwWeights ? fmt(r.bwWeights) : 'null'},`);
  lines.push(`    halationLayerWeights: ${fmt(r.halationLayerWeights)},`);
  lines.push(`    halationPackTransmittance: ${r.halationPackTransmittance},`);
  lines.push(`    mono: ${r.mono},`);
  lines.push('  },');
}
lines.push('};');
lines.push('');
const text = lines.join('\n');

const check = process.argv.includes('--check');
if (check) {
  if (!existsSync(OUT)) { console.error('spectra.js missing'); process.exit(1); }
  const cur = readFileSync(OUT, 'utf8');
  if (cur !== text) {
    console.error('spectra.js is stale — run: node tools/spectra/generate.mjs');
    process.exit(1);
  }
  console.log('spectra.js up to date');
} else {
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT}`);
}

// Report, so the numbers can be quoted rather than assumed.
console.log(`basis primary dE*ab: ${PRIMARY_DE.map((v) => v.toFixed(2)).join(' / ')}`);
console.log(`stocks with spectra: ${results.length}; without: ${missing.join(', ') || 'none'}`);
for (const r of results) {
  if (r.mono) {
    console.log(`  ${r.id.padEnd(24)} bw ${r.bwWeights.map((v) => v.toFixed(3)).join(' ')}`
      + `  halPackT ${r.halationPackTransmittance}`);
  } else {
    console.log(`  ${r.id.padEnd(24)} take ${r.takingMatrix.map((v) => v.toFixed(3)).join(' ')}`);
    console.log(`  ${''.padEnd(24)} rend ${r.renderMatrix.map((v) => v.toFixed(3)).join(' ')}`);
    console.log(`  ${''.padEnd(24)} hal  ${r.halationLayerWeights.join(' ')}`
      + `  status diag ${[0, 4, 8].map((i) => r.statusMatrix[i]).join(' ')}`
      + `  Dneutral ${r.neutralDensity.join(' ')}`);
    // How well the 3x3 tracks the spectral model it reduces, off the neutral
    // axis, in the domain it is applied in (density) and in the arithmetic one
    // the shader used through v0.7.
    console.log(`  ${''.padEnd(24)} fit  density ${r.fidelity.geoHue} deg mean / `
      + `${r.fidelity.geoHueMax} max, ${r.fidelity.geoDE} dE   `
      + `arithmetic ${r.fidelity.ariHue} / ${r.fidelity.ariHueMax}, `
      + `${r.fidelity.ariDE} dE`);
  }
}
