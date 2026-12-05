// Color science helpers for the GPU pipeline: 3x3 matrix algebra, Planckian
// locus (Kim et al. 2002 cubic-spline approximation, valid 1667..25000 K),
// CIE 1960 uv tint offsets along iso-temperature lines, and Bradford chromatic
// adaptation. All matrices are stored row-major; shaders receive them with
// uniformMatrix3fv(loc, transpose=true, m).

export type Mat3 = Float64Array; // length 9, row-major

// Rec.2020 (D65) <-> CIE XYZ, from ITU-R BT.2020 primaries (D65 white).
export const XYZ_FROM_REC2020: Mat3 = new Float64Array([
  0.6369580, 0.1446169, 0.1688810,
  0.2627002, 0.6779981, 0.0593017,
  0.0000000, 0.0280727, 1.0609851,
]);

export const REC2020_FROM_XYZ: Mat3 = new Float64Array([
  1.7166512, -0.3556708, -0.2533663,
  -0.6666844, 1.6164812, 0.0157685,
  0.0176399, -0.0427706, 0.9421031,
]);

// sRGB (D65) from XYZ, IEC 61966-2-1.
export const SRGB_FROM_XYZ: Mat3 = new Float64Array([
  3.2404542, -1.5371385, -0.4985314,
  -0.9692660, 1.8760108, 0.0415560,
  0.0556434, -0.2040259, 1.0572252,
]);

// Bradford cone response matrix (Lam 1985) and its inverse.
export const BRADFORD: Mat3 = new Float64Array([
  0.8951, 0.2664, -0.1614,
  -0.7502, 1.7135, 0.0367,
  0.0389, -0.0685, 1.0296,
]);

export const BRADFORD_INV: Mat3 = new Float64Array([
  0.9869929, -0.1470543, 0.1599627,
  0.4323053, 0.5183603, 0.0492912,
  -0.0085287, 0.0400428, 0.9684867,
]);

export function m3mul(out: Mat3, a: Mat3, b: Mat3): void {
  for (let r = 0; r < 3; r++) {
    const r3 = r * 3;
    const a0 = a[r3], a1 = a[r3 + 1], a2 = a[r3 + 2];
    out[r3] = a0 * b[0] + a1 * b[3] + a2 * b[6];
    out[r3 + 1] = a0 * b[1] + a1 * b[4] + a2 * b[7];
    out[r3 + 2] = a0 * b[2] + a1 * b[5] + a2 * b[8];
  }
}

function m3mulv(out: Float64Array, m: Mat3, v: Float64Array): void {
  const x = v[0], y = v[1], z = v[2];
  out[0] = m[0] * x + m[1] * y + m[2] * z;
  out[1] = m[3] * x + m[4] * y + m[5] * z;
  out[2] = m[6] * x + m[7] * y + m[8] * z;
}

// Planckian locus chromaticity, Kim et al. (2002) approximation.
// Accurate to ~1e-3 in xy over 1667..25000 K; the app clamps to 2000..12000 K.
function planckXy(T: number): { x: number; y: number } {
  const t = Math.min(Math.max(T, 1667), 25000);
  const i = 1e3 / t;
  const i2 = 1e6 / (t * t);
  const i3 = 1e9 / (t * t * t);
  let x: number;
  if (t <= 4000) x = -0.2661239 * i3 - 0.2343589 * i2 + 0.8776956 * i + 0.179910;
  else x = -3.0258469 * i3 + 2.1070379 * i2 + 0.2226347 * i + 0.240390;
  const x2 = x * x;
  const x3 = x2 * x;
  let y: number;
  if (t <= 2222) y = -1.1063814 * x3 - 1.34811020 * x2 + 2.18555832 * x - 0.20219683;
  else if (t <= 4000) y = -0.9549476 * x3 - 1.37418593 * x2 + 2.09137015 * x - 0.16748867;
  else y = 3.0817580 * x3 - 5.87338670 * x2 + 3.75112997 * x - 0.37001483;
  return { x, y };
}

function xyToUv(x: number, y: number): { u: number; v: number } {
  const d = -2 * x + 12 * y + 3;
  return { u: (4 * x) / d, v: (6 * y) / d };
}

function uvToXy(u: number, v: number): { x: number; y: number } {
  const d = 2 * u - 8 * v + 4;
  return { x: (3 * u) / d, y: (2 * v) / d };
}

// White point XYZ (Y = 1) for a Kelvin temperature plus a tint offset.
// Tint moves perpendicular to the Planckian locus (an iso-temperature line) in
// CIE 1960 uv. The offset describes the ASSUMED SCENE ILLUMINANT: adapting
// away from a green-side illuminant (positive Duv) renders the image magenta,
// so positive tint (= magenta result) pushes the source white toward green.
// Full scale |tint| = 150 maps to |Duv| = 0.05.
function whiteXyz(T: number, tint: number): Float64Array {
  let { x, y } = planckXy(T);
  if (tint !== 0) {
    const uv = xyToUv(x, y);
    const dT = Math.max(T * 0.01, 10);
    const a = planckXy(T - dT);
    const b = planckXy(T + dT);
    const ua = xyToUv(a.x, a.y);
    const ub = xyToUv(b.x, b.y);
    let tx = ub.u - ua.u;
    let ty = ub.v - ua.v;
    const len = Math.hypot(tx, ty) || 1;
    tx /= len;
    ty /= len;
    // Perpendicular oriented toward green (positive Duv is above the locus).
    let px = -ty;
    let py = tx;
    if (py < 0) { px = -px; py = -py; }
    const duv = (tint / 150) * 0.05;
    const r = uvToXy(uv.u + px * duv, uv.v + py * duv);
    x = r.x;
    y = r.y;
  }
  const out = new Float64Array(3);
  out[0] = x / y;
  out[1] = 1;
  out[2] = (1 - x - y) / y;
  return out;
}

// Reference white: 6500 K on the Planckian locus per the same approximation,
// so tempK = 6500 / tint = 0 is an exact identity.
const REF_WHITE = whiteXyz(6500, 0);

const S_CONE_S = new Float64Array(3);
const S_CONE_D = new Float64Array(3);
const S_SCALED = new Float64Array(9);
const S_CAT = new Float64Array(9);
const S_TMP = new Float64Array(9);
const S_M = new Float64Array(9);

/**
 * White-balance delta matrix in linear Rec.2020: Bradford adaptation from the
 * illuminant selected by (tempK, tint) to the 6500 K reference. Written
 * row-major into `out` (Float32Array length 9).
 */
export function computeWbMatrix(tempK: number, tint: number, out: Float32Array): void {
  if (tempK === 6500 && tint === 0) {
    out[0] = 1; out[1] = 0; out[2] = 0;
    out[3] = 0; out[4] = 1; out[5] = 0;
    out[6] = 0; out[7] = 0; out[8] = 1;
    return;
  }
  const T = Math.min(Math.max(tempK, 2000), 12000);
  const ti = Math.min(Math.max(tint, -150), 150);
  const src = whiteXyz(T, ti);
  m3mulv(S_CONE_S, BRADFORD, src);
  m3mulv(S_CONE_D, BRADFORD, REF_WHITE);
  // CAT = BRADFORD_INV * diag(coneD/coneS) * BRADFORD
  for (let r = 0; r < 3; r++) {
    const s = S_CONE_D[r] / S_CONE_S[r];
    S_SCALED[r * 3] = BRADFORD[r * 3] * s;
    S_SCALED[r * 3 + 1] = BRADFORD[r * 3 + 1] * s;
    S_SCALED[r * 3 + 2] = BRADFORD[r * 3 + 2] * s;
  }
  m3mul(S_CAT, BRADFORD_INV, S_SCALED);
  // M = Rec2020<-XYZ * CAT * XYZ<-Rec2020
  m3mul(S_TMP, S_CAT, XYZ_FROM_REC2020);
  m3mul(S_M, REC2020_FROM_XYZ, S_TMP);
  for (let i = 0; i < 9; i++) out[i] = S_M[i];
}

/**
 * Linear Rec.2020 -> linear sRGB matrix, row-major Float32Array(9).
 * Rows are normalized so that D65 white (1,1,1) maps exactly to (1,1,1);
 * the published 4-decimal constants otherwise leave a ~2e-4 residual.
 */
export function rec2020ToSrgbMatrix(): Float32Array {
  const m = new Float64Array(9);
  m3mul(m, SRGB_FROM_XYZ, XYZ_FROM_REC2020);
  for (let r = 0; r < 3; r++) {
    const s = m[r * 3] + m[r * 3 + 1] + m[r * 3 + 2];
    m[r * 3] /= s;
    m[r * 3 + 1] /= s;
    m[r * 3 + 2] /= s;
  }
  return Float32Array.from(m);
}
