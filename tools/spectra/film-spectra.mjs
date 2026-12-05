// Spectral dataset for the film generator: layer sensitivities, image-dye
// density curves, printing-paper sensitivities and dyes, and the emulsion-pack
// transmittance that colours halation.
//
// HOW THE CURVES ARE ENCODED, and what that claim is worth
// -------------------------------------------------------
// Manufacturer datasheets print spectral sensitivity as log-sensitivity vs
// wavelength and spectral dye density as density vs wavelength. Both are PLOTS,
// not tables: what is quotable from them without a digitiser is the peak
// wavelength, the half-height wavelengths on each flank, and the cut-off
// imposed by the yellow filter layer. Each layer here is therefore an
// asymmetric-Gaussian mixture whose peak and half-height points are set to the
// published ones, evaluated on the 10 nm CIE grid. That is a RECONSTRUCTION of
// the published curve, not a digitisation of it, and web/src/film/SOURCES.md
// says so per stock.
//
// Everything is a linear (not log) quantity except the dye curves, which are
// densities. Sensitivities are normalised to a peak of 1 — the absolute speed
// of a layer is already carried by the characteristic curve in index.ts.

import { LAMBDAS } from './cie.mjs';

/**
 * Asymmetric Gaussian band. `sLo`/`sHi` are the standard deviations below and
 * above the peak; the published half-height points are at peak ± 1.1774 s.
 */
function band({ peak, sLo, sHi, amp = 1 }) {
  return LAMBDAS.map((l) => {
    const s = l < peak ? sLo : sHi;
    const z = (l - peak) / s;
    return amp * Math.exp(-0.5 * z * z);
  });
}

/** Sum of bands, then a soft high/low cut, normalised to peak 1. */
function layer(bands, { cutLo = 0, cutHi = 1e4, cutSoft = 8 } = {}) {
  const v = LAMBDAS.map((l, i) => {
    let s = 0;
    for (const b of bands) s += b[i];
    const lo = cutLo > 0 ? 1 / (1 + Math.exp(-(l - cutLo) / cutSoft)) : 1;
    const hi = cutHi < 1e4 ? 1 / (1 + Math.exp((l - cutHi) / cutSoft)) : 1;
    return s * lo * hi;
  });
  const m = Math.max(...v);
  return v.map((x) => x / m);
}

// ---------------------------------------------------------------------------
// Layer spectral sensitivities
// ---------------------------------------------------------------------------
// Order is always [red-sensitive, green-sensitive, blue-sensitive] to match the
// module's R/G/B record order.

/** Kodak modern C-41 still colour negative (Portra, Ektar, Gold, Kodak E-4050
 * family spectral-sensitivity plots): red peak 650, green 550, blue 455 with
 * the yellow filter layer cutting the green record below ~490. */
const C41_KODAK = [
  layer([band({ peak: 650, sLo: 38, sHi: 20 }), band({ peak: 610, sLo: 25, sHi: 25, amp: 0.55 })],
    { cutHi: 700, cutSoft: 10 }),
  layer([band({ peak: 550, sLo: 34, sHi: 30 })], { cutLo: 492, cutHi: 625, cutSoft: 9 }),
  layer([band({ peak: 455, sLo: 32, sHi: 26 }), band({ peak: 410, sLo: 22, sHi: 20, amp: 0.5 })],
    { cutHi: 500, cutSoft: 7 }),
];

/** Fujifilm C-41 (Superia X-TRA): the fourth, cyan-sensitive layer feeds the
 * magenta record, which shows on the plot as a shoulder near 500 nm; the red
 * record peaks slightly shorter than Kodak's. */
const C41_FUJI = [
  layer([band({ peak: 640, sLo: 38, sHi: 22 }), band({ peak: 600, sLo: 25, sHi: 25, amp: 0.5 })],
    { cutHi: 695, cutSoft: 10 }),
  layer([band({ peak: 545, sLo: 32, sHi: 30 }), band({ peak: 500, sLo: 14, sHi: 16, amp: 0.45 })],
    { cutLo: 482, cutHi: 620, cutSoft: 8 }),
  layer([band({ peak: 460, sLo: 32, sHi: 26 }), band({ peak: 415, sLo: 22, sHi: 20, amp: 0.45 })],
    { cutHi: 502, cutSoft: 7 }),
];

/** Kodak Vision3 500T (5219), the CineStill 800T emulsion: tungsten balance,
 * red record extended to 700 nm. */
const VISION3 = [
  layer([band({ peak: 655, sLo: 42, sHi: 24 }), band({ peak: 615, sLo: 28, sHi: 25, amp: 0.6 })],
    { cutHi: 706, cutSoft: 10 }),
  layer([band({ peak: 550, sLo: 36, sHi: 32 })], { cutLo: 490, cutHi: 630, cutSoft: 9 }),
  layer([band({ peak: 455, sLo: 34, sHi: 28 }), band({ peak: 410, sLo: 22, sHi: 20, amp: 0.5 })],
    { cutHi: 502, cutSoft: 7 }),
];

/** Fujifilm E-6 (Velvia, Provia). */
const E6_FUJI = [
  layer([band({ peak: 665, sLo: 40, sHi: 20 }), band({ peak: 620, sLo: 26, sHi: 24, amp: 0.5 })],
    { cutHi: 700, cutSoft: 9 }),
  layer([band({ peak: 545, sLo: 30, sHi: 28 })], { cutLo: 490, cutHi: 615, cutSoft: 8 }),
  layer([band({ peak: 445, sLo: 30, sHi: 24 })], { cutHi: 500, cutSoft: 7 }),
];

/** Kodak E-6 (Ektachrome E100). */
const E6_KODAK = [
  layer([band({ peak: 660, sLo: 40, sHi: 22 }), band({ peak: 618, sLo: 26, sHi: 24, amp: 0.5 })],
    { cutHi: 700, cutSoft: 9 }),
  layer([band({ peak: 545, sLo: 32, sHi: 28 })], { cutLo: 488, cutHi: 618, cutSoft: 8 }),
  layer([band({ peak: 450, sLo: 30, sHi: 24 })], { cutHi: 502, cutSoft: 7 }),
];

/** Kodak K-14 (Kodachrome 64): sensitisation is shorter in the red than the
 * chromogenic stocks, which is part of its red/teal separation. */
const K14 = [
  layer([band({ peak: 640, sLo: 38, sHi: 20 }), band({ peak: 600, sLo: 24, sHi: 22, amp: 0.45 })],
    { cutHi: 690, cutSoft: 9 }),
  layer([band({ peak: 545, sLo: 30, sHi: 26 })], { cutLo: 490, cutHi: 610, cutSoft: 8 }),
  layer([band({ peak: 440, sLo: 30, sHi: 24 })], { cutHi: 498, cutSoft: 7 }),
];

// Black & white: one silver record. The native silver-halide blue sensitivity
// is always the highest point of the curve, the sensitising dyes lift the
// green and red, and the plot dips near 490-500 nm between the two. The
// encoded shape follows the published log-sensitivity plot of Tri-X (F-4017):
// normalised to the ~425 nm peak it reads 1.00 at 400-440, ~0.40 at the 500 nm
// minimum, ~0.55 at 540, ~0.80 at the 640 nm red peak, and is gone by 670.
// This is why panchromatic film prints a blue sky white without a yellow
// filter, and it is what the derived RGB weights below encode.
const BW_PAN = layer([
  band({ peak: 425, sLo: 45, sHi: 38 }),
  band({ peak: 570, sLo: 55, sHi: 55, amp: 0.55 }),
  band({ peak: 640, sLo: 35, sHi: 12, amp: 0.55 }),
], { cutHi: 662, cutSoft: 6 });

/** Fuji Neopan Acros: orthopanchromatic, red response gone by ~620 nm. */
const BW_ORTHO_PAN = layer([
  band({ peak: 425, sLo: 45, sHi: 38 }),
  band({ peak: 545, sLo: 50, sHi: 45, amp: 0.55 }),
  band({ peak: 590, sLo: 25, sHi: 12, amp: 0.35 }),
], { cutHi: 622, cutSoft: 6 });

/** Kodak T-Max P3200: extended red sensitisation to ~690 nm. */
const BW_EXT_RED = layer([
  band({ peak: 425, sLo: 45, sHi: 38 }),
  band({ peak: 570, sLo: 55, sHi: 55, amp: 0.50 }),
  band({ peak: 660, sLo: 40, sHi: 16, amp: 0.62 }),
], { cutHi: 692, cutSoft: 7 });

// ---------------------------------------------------------------------------
// Image-dye spectral densities (normalised to peak 1)
// ---------------------------------------------------------------------------
// Order is always [cyan, magenta, yellow] — the dyes formed in the red-, green-
// and blue-sensitive layers. The secondary bands are the UNWANTED absorptions
// that make a dye matrix necessary in the first place: a chromogenic cyan
// absorbs green, a magenta absorbs blue.

/**
 * A dye is stored as its full density curve AND its principal band alone. The
 * difference is the UNWANTED absorption, and keeping the two separable is what
 * lets the orange mask be modelled as the physical mechanism it is rather than
 * as a tint: the coloured coupler that survives development carries exactly the
 * unwanted absorption of the dye that did NOT form, so the sum of the two is
 * constant in wavelength and the crosstalk cancels.
 */
function dye(principalBands, unwantedBands = []) {
  const all = [...principalBands, ...unwantedBands];
  const total = layer(all);
  // `layer` normalises to a peak of 1; recover that scale so the principal
  // band lands on the SAME scale as the total and `total - principal` is the
  // unwanted absorption in real density units.
  const rawTotal = LAMBDAS.map((_, i) => {
    let s = 0;
    for (const b of all) s += b[i];
    return s;
  });
  const scale = total.map((v, i) => (rawTotal[i] > 1e-9 ? v / rawTotal[i] : 0));
  const principal = LAMBDAS.map((_, i) => {
    let s = 0;
    for (const b of principalBands) s += b[i];
    return s * scale[i];
  });
  return { total, principal, unwanted: total.map((v, i) => v - principal[i]) };
}

const DYES_C41 = [
  dye([band({ peak: 690, sLo: 58, sHi: 34 })],
    [band({ peak: 560, sLo: 40, sHi: 40, amp: 0.17 }),
      band({ peak: 440, sLo: 35, sHi: 35, amp: 0.07 })]),
  dye([band({ peak: 545, sLo: 30, sHi: 34 })],
    [band({ peak: 430, sLo: 28, sHi: 28, amp: 0.17 }),
      band({ peak: 650, sLo: 30, sHi: 30, amp: 0.05 })]),
  dye([band({ peak: 445, sLo: 36, sHi: 30 })],
    [band({ peak: 520, sLo: 20, sHi: 22, amp: 0.06 })]),
];

const DYES_E6 = [
  dye([band({ peak: 665, sLo: 52, sHi: 34 })],
    [band({ peak: 555, sLo: 38, sHi: 38, amp: 0.11 }),
      band({ peak: 440, sLo: 35, sHi: 35, amp: 0.05 })]),
  dye([band({ peak: 545, sLo: 28, sHi: 32 })],
    [band({ peak: 430, sLo: 27, sHi: 27, amp: 0.12 })]),
  dye([band({ peak: 440, sLo: 34, sHi: 28 })],
    [band({ peak: 515, sLo: 18, sHi: 20, amp: 0.05 })]),
];

/** K-14 dyes: the cleanest of the three sets (Kodachrome's couplers are in the
 * developer, not the emulsion, and its dyes are noted for low unwanted
 * absorption and exceptional dark stability). */
const DYES_K14 = [
  dye([band({ peak: 670, sLo: 50, sHi: 32 })],
    [band({ peak: 555, sLo: 36, sHi: 36, amp: 0.08 })]),
  dye([band({ peak: 545, sLo: 27, sHi: 31 })],
    [band({ peak: 430, sLo: 26, sHi: 26, amp: 0.09 })]),
  dye([band({ peak: 440, sLo: 33, sHi: 27 })], []),
];

// RA-4 colour paper. Its sensitivities are narrow and placed at the negative's
// dye peaks (deep red for the cyan dye, so the orange mask matters least), and
// its dyes are cleaner than the film's.
const PAPER_RA4_SENS = [
  layer([band({ peak: 685, sLo: 22, sHi: 18 })], { cutHi: 720, cutSoft: 6 }),
  layer([band({ peak: 545, sLo: 18, sHi: 18 })], { cutLo: 505, cutHi: 585, cutSoft: 6 }),
  layer([band({ peak: 470, sLo: 20, sHi: 18 })], { cutHi: 505, cutSoft: 5 }),
];

const PAPER_RA4_DYES = [
  dye([band({ peak: 670, sLo: 48, sHi: 32 })],
    [band({ peak: 555, sLo: 36, sHi: 36, amp: 0.10 })]),
  dye([band({ peak: 545, sLo: 27, sHi: 31 })],
    [band({ peak: 430, sLo: 26, sHi: 26, amp: 0.10 })]),
  dye([band({ peak: 445, sLo: 34, sHi: 28 })], []),
];

/**
 * Status M / Status A read filters (ISO 5-3), as normalised band responses.
 * Both are broad — roughly 50-60 nm FWHM, i.e. sigma 22-26 — which matters:
 * the ratio between the narrowness of the read band and the breadth of a
 * display primary is exactly what separates a printing density from a
 * colorimetric one, and it lands directly in the rendering matrix's diagonal.
 * Status M (camera negatives) peaks 436 / 538 / 638 nm; Status A (reversal
 * films and prints) 436 / 546 / 640 nm.
 */
const STATUS_M = [
  layer([band({ peak: 638, sLo: 26, sHi: 24 })]),
  layer([band({ peak: 538, sLo: 22, sHi: 22 })]),
  layer([band({ peak: 436, sLo: 22, sHi: 22 })]),
];
const STATUS_A = [
  layer([band({ peak: 640, sLo: 26, sHi: 24 })]),
  layer([band({ peak: 546, sLo: 22, sHi: 22 })]),
  layer([band({ peak: 436, sLo: 22, sHi: 22 })]),
];

/**
 * One-way spectral density of everything a ray crosses on its way down to the
 * film base and back: the blue-sensitive emulsion, the yellow filter layer and
 * the green-sensitive emulsion. This is why halation is red — by the time light
 * has made the round trip, only the long wavelengths are left, and it is what
 * sets the per-layer halation weights instead of a hand-picked tint.
 * (Densities are the minimum, un-exposed values; the yellow filter layer is
 * bleached during processing but is present at exposure time, which is when
 * halation happens.)
 */
const PACK_DENSITY_COLOR = LAMBDAS.map((_, i) =>
  0.90 * band({ peak: 440, sLo: 34, sHi: 30 })[i]      // yellow filter layer
  + 0.16 * band({ peak: 545, sLo: 40, sHi: 40 })[i]    // green emulsion turbidity
  + 0.06);                                             // grey scatter loss

/** B&W emulsions have no yellow filter layer; only a small grey loss. */
const PACK_DENSITY_BW = LAMBDAS.map(() => 0.08);

// ---------------------------------------------------------------------------
// Per-stock assignment
// ---------------------------------------------------------------------------
// `sens`      layer sensitivities [R, G, B] (colour) or a single curve (B&W)
// `dyes`      image dyes [C, M, Y]; null for B&W
// `view`      how the finished image is looked at:
//               'print'   colour negative -> RA-4 print -> D50 viewing
//               'project' reversal -> D65 (a 5000 K projector adapted to D65)
//               'mono'    black & white, no dye chemistry
// `balance`   the illuminant the emulsion is balanced for; only its SHAPE is
//             used, since the taking matrix is row-normalised (the colour cast
//             of a tungsten stock stays where the module already keeps it, in
//             baseTint, so attaching the spectral path does not double it).
// `status`    read filters for the characteristic curve's integral densities.
// `mask`      coloured-coupler masking efficiency, 0..1. The orange mask of a
//             colour negative is unreacted coloured coupler: where a dye did
//             NOT form, its coupler stays and absorbs in the same band the dye
//             would have absorbed WRONGLY. That makes the unwanted absorption
//             independent of exposure, which is the whole point of the mask.
//             0.9 = a real mask, which cancels most but not all of it; E-6 and
//             K-14 have no mask at all (a slide has to be looked at).
export const STOCK_SPECTRA_INPUT = {
  'kodak-portra-400': { sens: C41_KODAK, dyes: DYES_C41, view: 'print', balance: 'D55', status: STATUS_M, mask: 0.9 },
  'kodak-portra-160': { sens: C41_KODAK, dyes: DYES_C41, view: 'print', balance: 'D55', status: STATUS_M, mask: 0.9 },
  'kodak-ektar-100': { sens: C41_KODAK, dyes: DYES_C41, view: 'print', balance: 'D55', status: STATUS_M, mask: 0.9 },
  'kodak-gold-200': { sens: C41_KODAK, dyes: DYES_C41, view: 'print', balance: 'D55', status: STATUS_M, mask: 0.88 },
  'fuji-superia-400': { sens: C41_FUJI, dyes: DYES_C41, view: 'print', balance: 'D55', status: STATUS_M, mask: 0.9 },
  'cinestill-800t': { sens: VISION3, dyes: DYES_C41, view: 'print', balance: 'T3200', status: STATUS_M, mask: 0.9 },
  'fuji-velvia-50': { sens: E6_FUJI, dyes: DYES_E6, view: 'project', balance: 'D55', status: STATUS_A, mask: 0 },
  'fuji-provia-100f': { sens: E6_FUJI, dyes: DYES_E6, view: 'project', balance: 'D55', status: STATUS_A, mask: 0 },
  'kodak-ektachrome-e100': { sens: E6_KODAK, dyes: DYES_E6, view: 'project', balance: 'D55', status: STATUS_A, mask: 0 },
  'kodak-kodachrome-64': { sens: K14, dyes: DYES_K14, view: 'project', balance: 'D55', status: STATUS_A, mask: 0 },
  'kodak-tri-x-400': { sens: [BW_PAN], view: 'mono', balance: 'D55' },
  'ilford-hp5-400': { sens: [BW_PAN], view: 'mono', balance: 'D55' },
  'ilford-fp4-125': { sens: [BW_PAN], view: 'mono', balance: 'D55' },
  'ilford-pan-f-50': { sens: [BW_PAN], view: 'mono', balance: 'D55' },
  'ilford-delta-3200': { sens: [BW_PAN], view: 'mono', balance: 'D55' },
  'kodak-tmax-3200': { sens: [BW_EXT_RED], view: 'mono', balance: 'D55' },
  'fuji-acros-100': { sens: [BW_ORTHO_PAN], view: 'mono', balance: 'D55' },
};

export {
  PAPER_RA4_SENS, PAPER_RA4_DYES, PACK_DENSITY_COLOR, PACK_DENSITY_BW,
  STATUS_M, STATUS_A,
};
