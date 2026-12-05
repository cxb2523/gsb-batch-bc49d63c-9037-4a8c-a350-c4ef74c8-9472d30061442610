// GENERATED FILE — do not edit by hand.
// Produced by `node tools/spectra/generate.mjs` from the spectral
// sensitivity / dye density dataset in tools/spectra/film-spectra.mjs,
// integrated against the CIE 1931 2-degree observer and the
// process-correct illuminants. See web/src/film/SOURCES.md.
//
// Every number here is a precomputation: the spectral model costs the
// runtime nothing beyond the array literals it already had.
//
// This is a .js file with JSDoc types rather than a .ts one on purpose.
// The frozen web/tsconfig.json enables neither allowImportingTsExtensions
// (so index.ts cannot say './spectra.ts') nor a node-resolvable
// extensionless specifier (so it cannot say './spectra' and still run
// under node type stripping, which the film selftest depends on). A .js
// module with JSDoc types satisfies tsc (allowJs), vite and node alike.

/**
 * @typedef {Object} StockSpectra
 * @property {number[]} takingMatrix linear Rec.2020 -> relative layer
 *   exposure, row-major; rows sum to 1 (crosstalk only, not balance).
 * @property {number[]} renderMatrix layer linear positive -> linear
 *   Rec.2020, row-major; rows sum to 1.
 * @property {[number, number, number] | null} bwWeights derived
 *   panchromatic weights for a B&W stock; null for colour.
 * @property {[number, number, number]} halationLayerWeights per-layer
 *   halation re-exposure weight, max = 1 (the red layer, for colour).
 * @property {number} halationPackTransmittance double-pass transmittance
 *   of the emulsion pack at that maximum.
 * @property {boolean} mono true when the stock has one silver record.
 */

/**
 * Spectral upsampling error at the Rec.709 primaries, dE*ab. Not zero:
 * the primaries sit on the edge of the reflectance gamut.
 * @type {[number, number, number]}
 */
export const BASIS_PRIMARY_DE = [5.637, 3.912, 0.372];

/**
 * The 24 ColorChecker patches as linear Rec.2020, from BabelColor's
 * averaged sRGB values. Patches 19-24 (index 18-23) are the neutral wedge.
 * @type {[number, number, number][]}
 */
export const COLORCHECKER_REC2020 = [
  [0.13784, 0.090087, 0.06201],
  [0.44854, 0.320252, 0.235618],
  [0.155323, 0.191231, 0.321078],
  [0.111617, 0.145121, 0.065039],
  [0.23727, 0.219691, 0.416575],
  [0.270124, 0.481894, 0.40703],
  [0.491632, 0.238583, 0.051965],
  [0.101289, 0.106072, 0.352007],
  [0.373595, 0.132262, 0.129486],
  [0.091589, 0.050984, 0.140104],
  [0.379386, 0.486317, 0.09575],
  [0.589417, 0.388588, 0.06896],
  [0.05338, 0.049105, 0.277873],
  [0.138862, 0.277313, 0.08676],
  [0.283016, 0.064039, 0.050744],
  [0.690005, 0.580541, 0.075697],
  [0.35538, 0.123303, 0.285482],
  [0.094219, 0.219904, 0.339859],
  [0.895908, 0.896175, 0.888795],
  [0.57758, 0.57758, 0.57758],
  [0.351533, 0.351533, 0.351533],
  [0.19447, 0.194579, 0.191559],
  [0.090842, 0.090842, 0.090842],
  [0.03434, 0.03434, 0.03434],
];

/**
 * Stocks with no encoded spectra: their hand-tuned dyeMatrix still ships.
 * @type {string[]}
 */
export const NO_SPECTRA = [];

/** @type {Record<string, StockSpectra>} */
export const STOCK_SPECTRA = {
  'kodak-portra-400': {
    takingMatrix: [1.32176, -0.29254, -0.02922, 0.06327, 0.90968, 0.02705, -0.00257, -0.01648, 1.01906],
    renderMatrix: [0.8027, 0.19684, 0.00045, 0.25443, 0.73554, 0.01003, 0.0044, 0.25718, 0.73842],
    bwWeights: null,
    halationLayerWeights: [1, 0.5982, 0.0861],
    halationPackTransmittance: 0.6544,
    mono: false,
  },
  'kodak-portra-160': {
    takingMatrix: [1.32176, -0.29254, -0.02922, 0.06327, 0.90968, 0.02705, -0.00257, -0.01648, 1.01906],
    renderMatrix: [0.80273, 0.19685, 0.00042, 0.25438, 0.73563, 0.00999, 0.00446, 0.25553, 0.74001],
    bwWeights: null,
    halationLayerWeights: [1, 0.5982, 0.0861],
    halationPackTransmittance: 0.6544,
    mono: false,
  },
  'kodak-ektar-100': {
    takingMatrix: [1.32176, -0.29254, -0.02922, 0.06327, 0.90968, 0.02705, -0.00257, -0.01648, 1.01906],
    renderMatrix: [0.80259, 0.19682, 0.0006, 0.25461, 0.73515, 0.01024, 0.00417, 0.26374, 0.73209],
    bwWeights: null,
    halationLayerWeights: [1, 0.5982, 0.0861],
    halationPackTransmittance: 0.6544,
    mono: false,
  },
  'kodak-gold-200': {
    takingMatrix: [1.32176, -0.29254, -0.02922, 0.06327, 0.90968, 0.02705, -0.00257, -0.01648, 1.01906],
    renderMatrix: [0.80283, 0.19657, 0.00059, 0.2545, 0.73542, 0.01008, 0.00435, 0.26168, 0.73397],
    bwWeights: null,
    halationLayerWeights: [1, 0.5982, 0.0861],
    halationPackTransmittance: 0.6544,
    mono: false,
  },
  'fuji-superia-400': {
    takingMatrix: [1.21116, -0.18128, -0.02988, 0.0033, 0.91004, 0.08665, -0.00382, 0.0091, 0.99472],
    renderMatrix: [0.80283, 0.19667, 0.0005, 0.25476, 0.73525, 0.00999, 0.00426, 0.26194, 0.7338],
    bwWeights: null,
    halationLayerWeights: [1, 0.5844, 0.096],
    halationPackTransmittance: 0.6267,
    mono: false,
  },
  'cinestill-800t': {
    takingMatrix: [1.37527, -0.35118, -0.0241, 0.14858, 0.83401, 0.01741, -0.00633, 0.02518, 0.98115],
    renderMatrix: [0.8024, 0.19716, 0.00044, 0.25387, 0.73591, 0.01022, 0.00456, 0.25097, 0.74447],
    bwWeights: null,
    halationLayerWeights: [1, 0.6053, 0.0997],
    halationPackTransmittance: 0.6741,
    mono: false,
  },
  'fuji-velvia-50': {
    takingMatrix: [1.40933, -0.38599, -0.02334, 0.0038, 0.96396, 0.03224, 0.0025, -0.04445, 1.04196],
    renderMatrix: [0.67353, 0.32677, -0.0003, 0.03894, 0.93532, 0.02574, 0.00202, 0.04489, 0.95309],
    bwWeights: null,
    halationLayerWeights: [1, 0.5567, 0.0621],
    halationPackTransmittance: 0.6835,
    mono: false,
  },
  'fuji-provia-100f': {
    takingMatrix: [1.40933, -0.38599, -0.02334, 0.0038, 0.96396, 0.03224, 0.0025, -0.04445, 1.04196],
    renderMatrix: [0.67181, 0.33161, -0.00342, 0.03713, 0.93206, 0.0308, 0.00205, 0.04879, 0.94917],
    bwWeights: null,
    halationLayerWeights: [1, 0.5567, 0.0621],
    halationPackTransmittance: 0.6835,
    mono: false,
  },
  'kodak-ektachrome-e100': {
    takingMatrix: [1.38781, -0.36314, -0.02467, 0.00377, 0.95629, 0.03994, 0.00247, -0.02225, 1.01978],
    renderMatrix: [0.66535, 0.33491, -0.00027, 0.03633, 0.93889, 0.02478, 0.00195, 0.04478, 0.95327],
    bwWeights: null,
    halationLayerWeights: [1, 0.5595, 0.0687],
    halationPackTransmittance: 0.6765,
    mono: false,
  },
  'kodak-kodachrome-64': {
    takingMatrix: [1.21346, -0.18272, -0.03073, -0.01826, 0.98402, 0.03423, 0.00154, -0.06169, 1.06015],
    renderMatrix: [0.65773, 0.32905, 0.01322, 0.03847, 0.94742, 0.01411, -0.00157, 0.0524, 0.94917],
    bwWeights: null,
    halationLayerWeights: [1, 0.6013, 0.0648],
    halationPackTransmittance: 0.6259,
    mono: false,
  },
  'kodak-tri-x-400': {
    takingMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    renderMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    bwWeights: [0.3974, 0.1511, 0.4515],
    halationLayerWeights: [1, 1, 1],
    halationPackTransmittance: 0.6918,
    mono: true,
  },
  'ilford-hp5-400': {
    takingMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    renderMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    bwWeights: [0.3974, 0.1511, 0.4515],
    halationLayerWeights: [1, 1, 1],
    halationPackTransmittance: 0.6918,
    mono: true,
  },
  'ilford-fp4-125': {
    takingMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    renderMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    bwWeights: [0.3974, 0.1511, 0.4515],
    halationLayerWeights: [1, 1, 1],
    halationPackTransmittance: 0.6918,
    mono: true,
  },
  'ilford-pan-f-50': {
    takingMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    renderMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    bwWeights: [0.3974, 0.1511, 0.4515],
    halationLayerWeights: [1, 1, 1],
    halationPackTransmittance: 0.6918,
    mono: true,
  },
  'ilford-delta-3200': {
    takingMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    renderMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    bwWeights: [0.3974, 0.1511, 0.4515],
    halationLayerWeights: [1, 1, 1],
    halationPackTransmittance: 0.6918,
    mono: true,
  },
  'kodak-tmax-3200': {
    takingMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    renderMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    bwWeights: [0.4876, 0.0776, 0.4348],
    halationLayerWeights: [1, 1, 1],
    halationPackTransmittance: 0.6918,
    mono: true,
  },
  'fuji-acros-100': {
    takingMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    renderMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    bwWeights: [0.0883, 0.357, 0.5547],
    halationLayerWeights: [1, 1, 1],
    halationPackTransmittance: 0.6918,
    mono: true,
  },
};
