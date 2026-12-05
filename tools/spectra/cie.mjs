// Colorimetry primitives for the film spectral generator.
//
// Everything is sampled on one grid: 380..780 nm at 10 nm. That is the grid the
// CIE publishes the 1931 2-degree observer and the D-series illuminants on, so
// no resampling error enters before the integrals.
//
// Nothing here is film-specific; film data lives in film-spectra.mjs.

export const LAMBDA_MIN = 380;
export const LAMBDA_MAX = 780;
export const LAMBDA_STEP = 10;
export const N_LAMBDA = (LAMBDA_MAX - LAMBDA_MIN) / LAMBDA_STEP + 1; // 41

export const LAMBDAS = Array.from(
  { length: N_LAMBDA }, (_, i) => LAMBDA_MIN + i * LAMBDA_STEP);

/**
 * CIE 1931 2-degree standard observer, 10 nm (CIE 15:2004 table 1, the
 * 10 nm abridged set). Rows: [xbar, ybar, zbar].
 */
export const CMF = [
  [0.001368, 0.000039, 0.006450], // 380
  [0.004243, 0.000120, 0.020050], // 390
  [0.014310, 0.000396, 0.067850], // 400
  [0.043510, 0.001210, 0.207400], // 410
  [0.134380, 0.004000, 0.645600], // 420
  [0.283900, 0.011600, 1.385600], // 430
  [0.348280, 0.023000, 1.747060], // 440
  [0.336200, 0.038000, 1.772110], // 450
  [0.290800, 0.060000, 1.669200], // 460
  [0.195360, 0.090980, 1.287640], // 470
  [0.095640, 0.139020, 0.812950], // 480
  [0.032010, 0.208020, 0.465180], // 490
  [0.004900, 0.323000, 0.272000], // 500
  [0.009300, 0.503000, 0.158200], // 510
  [0.063270, 0.710000, 0.078250], // 520
  [0.165500, 0.862000, 0.042160], // 530
  [0.290400, 0.954000, 0.020300], // 540
  [0.433450, 0.994950, 0.008750], // 550
  [0.594500, 0.995000, 0.003900], // 560
  [0.762100, 0.952000, 0.002100], // 570
  [0.916300, 0.870000, 0.001650], // 580
  [1.026300, 0.757000, 0.001100], // 590
  [1.062200, 0.631000, 0.000800], // 600
  [1.002600, 0.503000, 0.000340], // 610
  [0.854450, 0.381000, 0.000190], // 620
  [0.642400, 0.265000, 0.000050], // 630
  [0.447900, 0.175000, 0.000020], // 640
  [0.283500, 0.107000, 0.000000], // 650
  [0.164900, 0.061000, 0.000000], // 660
  [0.087400, 0.032000, 0.000000], // 670
  [0.046770, 0.017000, 0.000000], // 680
  [0.022700, 0.008210, 0.000000], // 690
  [0.011359, 0.004102, 0.000000], // 700
  [0.005790, 0.002091, 0.000000], // 710
  [0.002899, 0.001047, 0.000000], // 720
  [0.001440, 0.000520, 0.000000], // 730
  [0.000690, 0.000249, 0.000000], // 740
  [0.000332, 0.000120, 0.000000], // 750
  [0.000166, 0.000060, 0.000000], // 760
  [0.000083, 0.000030, 0.000000], // 770
  [0.000042, 0.000015, 0.000000], // 780
];

/** CIE standard illuminant D65, relative SPD, 10 nm (CIE 15:2004 table T.1). */
export const D65 = [
  49.9755, 54.6482, 82.7549, 91.4860, 93.4318, 86.6823, 104.865, 117.008,
  117.812, 114.861, 115.923, 108.811, 109.354, 107.802, 104.790, 107.689,
  104.405, 104.046, 100.000, 96.3342, 95.7880, 88.6856, 90.0062, 89.5991,
  87.6987, 83.2886, 83.6992, 80.0268, 80.2146, 82.2778, 78.2842, 69.7213,
  71.6091, 74.3490, 61.6040, 69.8856, 75.0870, 63.5927, 46.4182, 66.8054,
  63.3828,
];

/** CIE standard illuminant D50, relative SPD, 10 nm (CIE 15:2004 table T.1). */
export const D50 = [
  24.4880, 29.8686, 49.3097, 56.5139, 60.0311, 57.8213, 74.8250, 87.2504,
  90.6112, 91.3684, 95.1080, 91.9632, 95.7237, 96.6133, 97.1292, 102.0980,
  100.7550, 102.3170, 100.0000, 97.7352, 98.9155, 93.5023, 97.6874, 99.2723,
  99.0430, 95.7227, 98.8574, 95.7220, 98.2350, 103.0550, 99.1340, 87.3800,
  91.6040, 92.8900, 76.8540, 86.6600, 92.8750, 78.2350, 57.6940, 82.9230,
  78.2740,
];

/**
 * Planckian radiator at temperature T, normalized to 100 at 560 nm. CIE
 * illuminant A is exactly this at 2856 K; tungsten studio lamps at 3200 K.
 */
export function planckian(tempK) {
  const c1 = 3.7418e-16; // 2 h c^2  [W m^2]
  const c2 = 1.4388e-2;  // h c / k  [m K]  (CIE 15 value: 1.4388e-2)
  const at = (nm) => {
    const l = nm * 1e-9;
    return (c1 / Math.pow(l, 5)) / (Math.exp(c2 / (l * tempK)) - 1);
  };
  const ref = at(560);
  return LAMBDAS.map((nm) => (at(nm) / ref) * 100);
}

/** Elementwise product of any number of equal-length spectra. */
export function mul(...spectra) {
  return LAMBDAS.map((_, i) => spectra.reduce((a, s) => a * s[i], 1));
}

/** Elementwise 10^-density. */
export function densityToTransmittance(density) {
  return density.map((d) => Math.pow(10, -d));
}

/**
 * XYZ of a spectral radiance distribution, normalized so that `illum` alone
 * integrates to Y = 1 (i.e. pass a reflectance/transmittance-weighted SPD and
 * the illuminant that lit it).
 */
export function spectrumToXyz(spd, illum) {
  let X = 0; let Y = 0; let Z = 0; let k = 0;
  for (let i = 0; i < N_LAMBDA; i++) {
    X += spd[i] * CMF[i][0];
    Y += spd[i] * CMF[i][1];
    Z += spd[i] * CMF[i][2];
    k += illum[i] * CMF[i][1];
  }
  return [X / k, Y / k, Z / k];
}

/** Chromaticity of an illuminant. */
export function whitePoint(illum) {
  const [X, Y, Z] = spectrumToXyz(illum, illum);
  const s = X + Y + Z;
  return { X, Y, Z, x: X / s, y: Y / s };
}

// --- RGB working spaces ----------------------------------------------------

/**
 * RGB -> XYZ matrix (row-major 3x3) from primaries and white, per the standard
 * derivation (Lindbloom): scale the primary column vectors so the sum is the
 * white point.
 */
export function rgbToXyzMatrix(primaries, white) {
  const [r, g, b] = primaries;
  const col = (p) => [p.x / p.y, 1, (1 - p.x - p.y) / p.y];
  const M = [col(r), col(g), col(b)]; // columns
  const w = [white.X / white.Y, 1, white.Z / white.Y];
  const S = solve3(
    [[M[0][0], M[1][0], M[2][0]],
      [M[0][1], M[1][1], M[2][1]],
      [M[0][2], M[1][2], M[2][2]]], w);
  return [
    [M[0][0] * S[0], M[1][0] * S[1], M[2][0] * S[2]],
    [M[0][1] * S[0], M[1][1] * S[1], M[2][1] * S[2]],
    [M[0][2] * S[0], M[1][2] * S[1], M[2][2] * S[2]],
  ];
}

export const REC2020_PRIMARIES = [
  { x: 0.708, y: 0.292 },
  { x: 0.170, y: 0.797 },
  { x: 0.131, y: 0.046 },
];

/** Solve a 3x3 system by Cramer's rule. */
export function solve3(A, b) {
  const det = (m) =>
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
    - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
    + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const d = det(A);
  const rep = (col) => A.map((row, i) => row.map((v, j) => (j === col ? b[i] : v)));
  return [det(rep(0)) / d, det(rep(1)) / d, det(rep(2)) / d];
}

export function inv3(A) {
  const e = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const cols = [0, 1, 2].map((j) => solve3(A, e.map((r) => r[j])));
  return [0, 1, 2].map((i) => [cols[0][i], cols[1][i], cols[2][i]]);
}

export function mat3mulVec(M, v) {
  return [
    M[0][0] * v[0] + M[0][1] * v[1] + M[0][2] * v[2],
    M[1][0] * v[0] + M[1][1] * v[1] + M[1][2] * v[2],
    M[2][0] * v[0] + M[2][1] * v[1] + M[2][2] * v[2],
  ];
}

// --- Lab / dE --------------------------------------------------------------

const labF = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27) * t / 116 + 4 / 29);

export function xyzToLab(xyz, white) {
  const fx = labF(xyz[0] / (white.X / white.Y));
  const fy = labF(xyz[1] / 1);
  const fz = labF(xyz[2] / (white.Z / white.Y));
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CIE 1976 dE*ab. Reported rather than dE00: for the near-neutral colours the
 * acceptance tests care about, dE*ab is the larger (more conservative) number. */
export function deltaE76(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * Bradford chromatic adaptation matrix from one white to another (XYZ->XYZ).
 * Used to view a print made under one illuminant against another.
 */
export function bradford(fromW, toW) {
  const Ma = [
    [0.8951, 0.2664, -0.1614],
    [-0.7502, 1.7135, 0.0367],
    [0.0389, -0.0685, 1.0296],
  ];
  const MaInv = inv3(Ma);
  const s = mat3mulVec(Ma, [fromW.X / fromW.Y, 1, fromW.Z / fromW.Y]);
  const d = mat3mulVec(Ma, [toW.X / toW.Y, 1, toW.Z / toW.Y]);
  const diag = [[d[0] / s[0], 0, 0], [0, d[1] / s[1], 0], [0, 0, d[2] / s[2]]];
  const mul3 = (A, B) => [0, 1, 2].map((i) => [0, 1, 2].map(
    (j) => A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]));
  return mul3(MaInv, mul3(diag, Ma));
}

// --- Spectral upsampling ---------------------------------------------------

/**
 * Mallett-Yuksel-style spectral primary decomposition for a working space.
 *
 * Finds three non-negative basis spectra s_R, s_G, s_B that sum to exactly 1 at
 * every wavelength, so that an RGB triple upsamples to
 * `spec = R*s_R + G*s_G + B*s_B` and R=G=B=1 gives a perfectly flat (equal
 * reflectance) spectrum — which is what makes the neutral axis exact through
 * the whole spectral chain, independent of the film data.
 *
 * The sum-to-one + non-negativity constraint set is exactly the simplex at each
 * wavelength, so the solver is a projected gradient descent with an O(1)
 * simplex projection per wavelength. The objective trades primary-reproduction
 * error against smoothness; the achieved primary error is returned rather than
 * assumed, because for a gamut as wide as Rec.2020 the two green/blue primaries
 * are OUTSIDE the reflectance gamut and no non-negative decomposition can
 * reproduce them exactly.
 */
export function spectralBasis(rgbToXyz, illum, opts = {}) {
  const smooth = opts.smooth ?? 4e-3;
  const iters = opts.iters ?? 40000;
  const n = N_LAMBDA;
  // Target XYZ of each primary under `illum` (Y of white = 1).
  const target = [0, 1, 2].map((j) => [rgbToXyz[0][j], rgbToXyz[1][j], rgbToXyz[2][j]]);
  // Integration weights: k normalizes the illuminant to Y = 1.
  let k = 0;
  for (let i = 0; i < n; i++) k += illum[i] * CMF[i][1];
  const W = [];
  for (let i = 0; i < n; i++) {
    W.push([
      illum[i] * CMF[i][0] / k,
      illum[i] * CMF[i][1] / k,
      illum[i] * CMF[i][2] / k,
    ]);
  }
  // s[c][i]; start from the flat 1/3 split.
  const s = [0, 1, 2].map(() => new Float64Array(n).fill(1 / 3));

  const xyzOf = (c) => {
    const o = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      o[0] += s[c][i] * W[i][0];
      o[1] += s[c][i] * W[i][1];
      o[2] += s[c][i] * W[i][2];
    }
    return o;
  };

  // Projection of a 3-vector onto the probability simplex (Duchi et al.).
  const projSimplex = (v) => {
    const u = [...v].sort((a, b) => b - a);
    let css = 0; let rho = 0; let theta = 0;
    for (let j = 0; j < 3; j++) {
      css += u[j];
      const t = (css - 1) / (j + 1);
      if (u[j] - t > 0) { rho = j + 1; theta = t; }
    }
    return v.map((x) => Math.max(0, x - theta));
  };

  let step = 0.4;
  for (let it = 0; it < iters; it++) {
    const grad = [0, 1, 2].map(() => new Float64Array(n));
    for (let c = 0; c < 3; c++) {
      const e = xyzOf(c);
      const r = [e[0] - target[c][0], e[1] - target[c][1], e[2] - target[c][2]];
      for (let i = 0; i < n; i++) {
        grad[c][i] = 2 * (r[0] * W[i][0] + r[1] * W[i][1] + r[2] * W[i][2]);
      }
      // Smoothness: sum over i of (s[i+1]-s[i])^2.
      for (let i = 0; i < n; i++) {
        let g = 0;
        if (i > 0) g += 2 * (s[c][i] - s[c][i - 1]);
        if (i < n - 1) g += 2 * (s[c][i] - s[c][i + 1]);
        grad[c][i] += smooth * g;
      }
    }
    for (let i = 0; i < n; i++) {
      const v = projSimplex([
        s[0][i] - step * grad[0][i],
        s[1][i] - step * grad[1][i],
        s[2][i] - step * grad[2][i],
      ]);
      s[0][i] = v[0]; s[1][i] = v[1]; s[2][i] = v[2];
    }
    if (it === Math.floor(iters * 0.6)) step *= 0.25;
  }

  const achieved = [0, 1, 2].map((c) => xyzOf(c));
  return {
    basis: s.map((a) => Array.from(a)),
    target,
    achieved,
  };
}

/** Upsample a linear working-space RGB triple to a spectrum via a basis. */
export function upsample(basis, rgb) {
  return LAMBDAS.map((_, i) =>
    rgb[0] * basis[0][i] + rgb[1] * basis[1][i] + rgb[2] * basis[2][i]);
}
