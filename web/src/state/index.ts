// State module — EditState store with bounded undo/redo, coalescing patches,
// and preset persistence (localStorage), per docs/contracts.md section 7.

import type {
  CurvePoint, EditState, PaperState, PatchOpts, Preset, ProcessState, Store,
  ToneCurve,
} from '../types';
import { DEFAULT_EDIT_STATE } from '../types';

const STORAGE_KEY = 'lumiere.presets.v1';
/**
 * Where user presets lived before the rename. Read once, when the current key
 * has nothing, and copied forward on the next save. Never written to and never
 * deleted: the library module's v1 migration reads this same key to turn old
 * presets into styles (../library/migrate.ts), and removing it here would take
 * that source away from a machine that has not migrated yet.
 */
const LEGACY_STORAGE_KEY = 'photolab.presets.v1';
const HISTORY_LIMIT = 100;

// Fields that describe framing/geometry of one particular photograph plus the
// per-image grain seed. A preset is a "look": these are excluded when saving
// and preserved when applying.
// The printing room (v0.6) extends the list: dodges, burns and spot records
// are work done by hand on ONE frame — a mask drawn for one negative rarely
// fits another (docs/darkroom.md section 1) and a dust map never does. The
// paper is not here: a sheet, its grade and the toning tray are a look, and
// travel with the preset exactly as the film stock does.
const NON_LOOK_KEYS = [
  'rotateDeg', 'orient', 'flipH', 'flipV', 'crop', 'grainSeed', 'masks', 'spots',
  // v0.7: perspective is geometry — its rotate folds into the same frame
  // transform as rotateDeg, so a style carrying it would re-keystone and
  // re-level every photograph it touched. Reciprocity is that one exposure's
  // metered shutter time, which means nothing on another frame.
  'perspective', 'reciprocity',
] as const;

function clone<T>(v: T): T {
  return structuredClone(v);
}

// ---------------------------------------------------------------------------
// Built-in presets — curated looks on contract stock ids. Not persisted,
// not deletable. Numbers are deliberately restrained: a look, not a filter.
// ---------------------------------------------------------------------------

function look(id: string, name: string, overrides: Partial<EditState>): Preset {
  const state = clone(DEFAULT_EDIT_STATE);
  Object.assign(state, clone(overrides));
  return { id, name, builtin: true, state };
}

/** Full ProcessState from a partial: presets always carry the complete object. */
function proc(overrides: Partial<ProcessState>): ProcessState {
  return { ...clone(DEFAULT_EDIT_STATE.process), ...overrides };
}

const BUILTIN_PRESETS: Preset[] = [
  look('builtin-portra-warmth', 'Portra Warmth', {
    filmStockId: 'kodak-portra-400',
    exposureEv: 0.25, tempK: 7100, tint: 4,
    contrast: 4, highlights: -10, shadows: 8,
    vibrance: 6, saturation: -4,
    grainAmount: 0.9,
  }),
  look('builtin-velvia-punch', 'Velvia Punch', {
    filmStockId: 'fuji-velvia-50',
    exposureEv: -0.1, contrast: 14, blacks: -8,
    vibrance: 16, saturation: 5,
    grainAmount: 0.8,
    vignetteAmount: -10, vignetteFeather: 60,
  }),
  look('builtin-kodachrome-65', "Kodachrome '65", {
    filmStockId: 'kodak-kodachrome-64',
    expiryYears: 10, expiryStorage: 'cold',
    exposureEv: 0.15, contrast: 10,
    tempK: 6700, tint: 3, saturation: 4,
    vignetteAmount: -12,
  }),
  look('builtin-street-tri-x', 'Street Tri-X', {
    filmStockId: 'kodak-tri-x-400',
    exposureEv: 0.1, contrast: 20, blacks: -12, shadows: -5,
    grainAmount: 1.15,
    vignetteAmount: -22, vignetteMidpoint: 45, vignetteFeather: 55,
  }),
  look('builtin-hp5-push', 'HP5 Push', {
    filmStockId: 'ilford-hp5-400',
    contrast: 32, shadows: -18, blacks: -10, whites: 6,
    grainAmount: 1.6,
    vignetteAmount: -10,
  }),
  look('builtin-expired-gold', 'Expired Gold', {
    filmStockId: 'kodak-gold-200',
    expiryYears: 15, expiryStorage: 'hot',
    exposureEv: 0.35, contrast: -6, tint: 4,
    grainAmount: 1.25,
    vignetteAmount: -8,
  }),
  look('builtin-delta-night', 'Delta Night', {
    filmStockId: 'ilford-delta-3200',
    exposureEv: 0.3, contrast: 14, shadows: 12, blacks: -6,
    grainAmount: 1.1,
    vignetteAmount: -18, vignetteFeather: 65,
  }),
  // Chemistry looks (docs/chemistry.md): the process block carries the look;
  // supporting slider values stay light so the development character reads.
  look('builtin-trix-rodinal', 'Tri-X in Rodinal', {
    filmStockId: 'kodak-tri-x-400',
    process: proc({ developer: 'rodinal-1+50', pushStops: 0, agitation: 'reduced' }),
    exposureEv: 0.1, contrast: 6, blacks: -6,
    grainAmount: 1.05,
    vignetteAmount: -10, vignetteFeather: 55,
  }),
  look('builtin-hp5-stand', 'HP5+ Stand', {
    filmStockId: 'ilford-hp5-400',
    process: proc({ developer: 'rodinal-stand-1+100', agitation: 'stand' }),
    exposureEv: 0.15, highlights: -6, shadows: 6,
    vignetteAmount: -6, vignetteFeather: 60,
  }),
  look('builtin-velvia-xpro', 'Velvia X-Pro', {
    filmStockId: 'fuji-velvia-50',
    process: proc({ crossProcess: 'e6-in-c41' }),
    exposureEv: -0.1, blacks: -6, vibrance: 8,
    vignetteAmount: -14, vignetteFeather: 60,
  }),
  look('builtin-800t-bleach-bypass', '800T Bleach Bypass', {
    filmStockId: 'cinestill-800t',
    process: proc({ bleachBypass: 0.7 }),
    exposureEv: 0.2, shadows: 8, saturation: -4,
    halation: 1.2, grainAmount: 1.1,
    vignetteAmount: -12, vignetteFeather: 55,
  }),
];

// ---------------------------------------------------------------------------
// Preset persistence helpers
// ---------------------------------------------------------------------------

function getStorage(): Storage | null {
  try {
    const s = (globalThis as { localStorage?: Storage }).localStorage;
    return s ?? null;
  } catch {
    return null; // storage disabled (privacy mode) — run without persistence
  }
}

// -- untrusted-state validation ---------------------------------------------
// Preset JSON (imports, localStorage) is untrusted input; every value is
// type-checked and range-clamped here so ill-typed data can never reach the
// GPU uniforms. Anything that fails validation falls back to the default.

const NUM_RANGES: Partial<Record<keyof EditState, { min: number; max: number; int?: boolean }>> = {
  rotateDeg: { min: -45, max: 45 },
  exposureEv: { min: -5, max: 5 },
  contrast: { min: -100, max: 100 },
  highlights: { min: -100, max: 100 },
  shadows: { min: -100, max: 100 },
  whites: { min: -100, max: 100 },
  blacks: { min: -100, max: 100 },
  tempK: { min: 2000, max: 12000 },
  tint: { min: -150, max: 150 },
  vibrance: { min: -100, max: 100 },
  saturation: { min: -100, max: 100 },
  filmStrength: { min: 0, max: 1 },
  grainAmount: { min: 0, max: 2 },
  grainSeed: { min: 0, max: 0xffffffff, int: true },
  halation: { min: 0, max: 2 },
  expiryYears: { min: 0, max: 30 },
  vignetteAmount: { min: -100, max: 100 },
  vignetteMidpoint: { min: 0, max: 100 },
  vignetteRoundness: { min: -100, max: 100 },
  vignetteFeather: { min: 0, max: 100 },
};

const FILM_FORMATS = new Set(['35mm', '120', '4x5']);
const EXPIRY_STORAGES = new Set(['cold', 'room', 'hot']);
const ORIENTS = new Set([0, 90, 180, 270]);
// Mirrors the DeveloperId union in types.ts (types are erased at runtime, so
// the valid ids are restated here as data).
const DEVELOPER_IDS = new Set([
  'd76', 'd76-1+1', 'xtol', 'rodinal-1+25', 'rodinal-1+50',
  'hc110-b', 'ilford-ddx', 'rodinal-stand-1+100',
]);
const AGITATIONS = new Set(['continuous', 'standard', 'reduced', 'stand']);
const CROSS_PROCESSES = new Set(['none', 'e6-in-c41', 'c41-in-e6']);
// The printing room (v0.6): the PaperStock and Toner unions, restated as data.
const PAPER_STOCKS = new Set([
  'ilford-mg-fb-glossy', 'ilford-mg-rc-pearl', 'kodak-polymax-fb', 'colour-ra4',
]);
const TONERS = new Set(['none', 'selenium', 'sepia', 'gold']);

function clampNum(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Validate one curve channel; returns null when the shape is unusable. */
function normalizeCurveChannel(v: unknown): CurvePoint[] | null {
  if (!Array.isArray(v) || v.length < 2 || v.length > 64) return null;
  const pts: CurvePoint[] = [];
  let prevX = -Infinity;
  for (const p of v) {
    if (!p || typeof p !== 'object') return null;
    const { x, y } = p as { x?: unknown; y?: unknown };
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null;
    const cx = clampNum(x, 0, 1);
    if (cx <= prevX) return null; // x must be strictly ascending
    prevX = cx;
    pts.push({ x: cx, y: clampNum(y, 0, 1) });
  }
  return pts;
}

function normalizeCurve(v: unknown, fallback: ToneCurve): ToneCurve {
  const out = clone(fallback);
  if (!v || typeof v !== 'object') return out;
  const src = v as Record<string, unknown>;
  for (const ch of ['luma', 'r', 'g', 'b'] as const) {
    const pts = normalizeCurveChannel(src[ch]);
    if (pts) out[ch] = pts;
  }
  return out;
}

function normalizeCrop(v: unknown): EditState['crop'] {
  if (!v || typeof v !== 'object') return null;
  const { x, y, w, h } = v as { x?: unknown; y?: unknown; w?: unknown; h?: unknown };
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(w) || !isFiniteNumber(h)) {
    return null;
  }
  const cx = clampNum(x, 0, 1);
  const cy = clampNum(y, 0, 1);
  const cw = clampNum(w, 0, 1 - cx);
  const ch = clampNum(h, 0, 1 - cy);
  if (cw <= 0 || ch <= 0) return null;
  return { x: cx, y: cy, w: cw, h: ch };
}

/**
 * Validate the development-process block per docs/chemistry.md. Each key is
 * checked independently against its contract range/whitelist; anything that
 * fails keeps the default (developer/tempC default to null, i.e. the stock's
 * standard process). A malformed container — or a pre-v0.2 state with no
 * process key at all — yields the default process untouched.
 */
function normalizeProcess(v: unknown): ProcessState {
  const out = clone(DEFAULT_EDIT_STATE.process);
  if (!v || typeof v !== 'object') return out;
  const src = v as Record<string, unknown>;
  if (typeof src.developer === 'string' && DEVELOPER_IDS.has(src.developer)) {
    out.developer = src.developer as ProcessState['developer'];
  }
  if (isFiniteNumber(src.pushStops)) out.pushStops = clampNum(src.pushStops, -2, 3);
  if (isFiniteNumber(src.tempC)) out.tempC = clampNum(src.tempC, 10, 45);
  if (typeof src.agitation === 'string' && AGITATIONS.has(src.agitation)) {
    out.agitation = src.agitation as ProcessState['agitation'];
  }
  if (typeof src.crossProcess === 'string' && CROSS_PROCESSES.has(src.crossProcess)) {
    out.crossProcess = src.crossProcess as ProcessState['crossProcess'];
  }
  if (isFiniteNumber(src.bleachBypass)) out.bleachBypass = clampNum(src.bleachBypass, 0, 1);
  return out;
}

/**
 * The print block (docs/darkroom.md section 3). A preset carries a paper, so
 * preset JSON can carry one, so it is validated here like everything else that
 * arrives from a file. Masks and spots deliberately have no counterpart: a
 * preset is a look and NON_LOOK_KEYS keeps them out, so an imported one always
 * lands with the empty arrays it inherits from DEFAULT_EDIT_STATE.
 */
function normalizePaper(v: unknown): PaperState | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const src = v as Record<string, unknown>;
  const d = DEFAULT_EDIT_STATE.paper ?? {
    stock: 'ilford-mg-fb-glossy', grade: 2, exposureEv: 0,
    toner: 'none', tonerAmount: 0, tonerB: 'none', tonerBAmount: 0,
    split: 0.5, dryDown: false,
  } as PaperState;
  const toner = (k: string): PaperState['toner'] =>
    (typeof src[k] === 'string' && TONERS.has(src[k] as string)
      ? (src[k] as PaperState['toner']) : 'none');
  return {
    stock: typeof src.stock === 'string' && PAPER_STOCKS.has(src.stock)
      ? (src.stock as PaperState['stock']) : d.stock,
    grade: isFiniteNumber(src.grade) ? clampNum(Math.round(src.grade * 2) / 2, 0, 5) : 2,
    exposureEv: isFiniteNumber(src.exposureEv) ? clampNum(src.exposureEv, -8, 8) : 0,
    toner: toner('toner'),
    tonerAmount: isFiniteNumber(src.tonerAmount) ? clampNum(src.tonerAmount, 0, 1) : 0,
    tonerB: toner('tonerB'),
    tonerBAmount: isFiniteNumber(src.tonerBAmount) ? clampNum(src.tonerBAmount, 0, 1) : 0,
    split: isFiniteNumber(src.split) ? clampNum(src.split, 0, 1) : 0.5,
    dryDown: src.dryDown === true,
  };
}

// -- detail, optics, colour and output (v0.7) --------------------------------
//
// savePreset captures these blocks (they are a look, so NON_LOOK_KEYS does not
// exclude them) and exportPresetsJson writes them out. Until they were
// validated here, importPresetsJson dropped every one of them again — measured:
// a preset exported with `detail.captureAmount = 55` re-imported as 0. Ranges
// are the contract comments in types.ts; the catalog's own copy of this
// validation lives in ../library/validate.ts and the two must stay in step.

const PROOF_SPACES = new Set(['srgb', 'adobe-rgb', 'display-p3', 'gracol-cmyk', 'fogra39-cmyk']);
const PROOF_INTENTS = new Set(['perceptual', 'relative']);
const WATERMARK_CORNERS = new Set(['tl', 'tr', 'bl', 'br', 'center']);
const REBATE_STYLES = new Set(['none', 'sloppy', 'clean', 'sprocket']);
const MAX_WATERMARK_TEXT = 200;
const MAX_DATA_URL = 4 * 1024 * 1024;
const WHEEL_RANGE = 100;

type Src = Record<string, unknown>;
function obj(v: unknown): Src | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Src) : null;
}
function num(src: Src, key: string, min: number, max: number, dflt: number): number {
  return isFiniteNumber(src[key]) ? clampNum(src[key] as number, min, max) : dflt;
}

/**
 * Validate the eight v0.7 blocks onto `state` in place. A missing block keeps
 * the default, exactly as a malformed one does.
 */
function normalizeV7(src: Src, state: EditState): void {
  const d = DEFAULT_EDIT_STATE;

  const detail = obj(src.detail);
  if (detail) {
    state.detail = {
      captureAmount: num(detail, 'captureAmount', 0, 100, d.detail.captureAmount),
      captureRadiusPx: num(detail, 'captureRadiusPx', 0.4, 3, d.detail.captureRadiusPx),
      noiseLuma: num(detail, 'noiseLuma', 0, 100, d.detail.noiseLuma),
      noiseChroma: num(detail, 'noiseChroma', 0, 100, d.detail.noiseChroma),
      outputAmount: num(detail, 'outputAmount', 0, 100, d.detail.outputAmount),
      outputRadiusMm: num(detail, 'outputRadiusMm', 0.02, 0.6, d.detail.outputRadiusMm),
      printLongEdgeMm: num(detail, 'printLongEdgeMm', 50, 1500, d.detail.printLongEdgeMm),
    };
  }

  const lens = obj(src.lens);
  if (lens) {
    state.lens = {
      useProfile: typeof lens.useProfile === 'boolean' ? lens.useProfile : d.lens.useProfile,
      vignette: num(lens, 'vignette', -100, 100, d.lens.vignette),
      distortion: num(lens, 'distortion', -100, 100, d.lens.distortion),
      chromaRed: num(lens, 'chromaRed', -100, 100, d.lens.chromaRed),
      chromaBlue: num(lens, 'chromaBlue', -100, 100, d.lens.chromaBlue),
      defringe: num(lens, 'defringe', 0, 100, d.lens.defringe),
    };
  }

  const persp = obj(src.perspective);
  if (persp) {
    state.perspective = {
      vertical: num(persp, 'vertical', -100, 100, d.perspective.vertical),
      horizontal: num(persp, 'horizontal', -100, 100, d.perspective.horizontal),
      rotate: num(persp, 'rotate', -10, 10, d.perspective.rotate),
      aspect: num(persp, 'aspect', -100, 100, d.perspective.aspect),
      scale: num(persp, 'scale', 50, 150, d.perspective.scale),
      autoLevel: persp.autoLevel === true,
    };
  }

  const color = obj(src.color);
  if (color) {
    const wheel = (v: unknown): { r: number; g: number; b: number; luma: number } => {
      const w = obj(v);
      if (!w) return { r: 0, g: 0, b: 0, luma: 0 };
      return {
        r: num(w, 'r', -WHEEL_RANGE, WHEEL_RANGE, 0),
        g: num(w, 'g', -WHEEL_RANGE, WHEEL_RANGE, 0),
        b: num(w, 'b', -WHEEL_RANGE, WHEEL_RANGE, 0),
        luma: num(w, 'luma', -WHEEL_RANGE, WHEEL_RANGE, 0),
      };
    };
    // Exactly eight ranges, always: the shader indexes them by position.
    const rows = Array.isArray(color.hsl) ? color.hsl : [];
    state.color = {
      shadows: wheel(color.shadows),
      midtones: wheel(color.midtones),
      highlights: wheel(color.highlights),
      filtrationY: num(color, 'filtrationY', 0, 170, d.color.filtrationY),
      filtrationM: num(color, 'filtrationM', 0, 170, d.color.filtrationM),
      filtrationC: num(color, 'filtrationC', 0, 170, d.color.filtrationC),
      useFiltration: color.useFiltration === true,
      hsl: Array.from({ length: 8 }, (_unused, i) => {
        const row = obj(rows[i]);
        if (!row) return { hue: 0, sat: 0, lum: 0 };
        return {
          hue: num(row, 'hue', -100, 100, 0),
          sat: num(row, 'sat', -100, 100, 0),
          lum: num(row, 'lum', -100, 100, 0),
        };
      }),
    };
  }

  const proof = obj(src.proof);
  if (proof) {
    state.proof = {
      enabled: proof.enabled === true,
      space: typeof proof.space === 'string' && PROOF_SPACES.has(proof.space)
        ? (proof.space as EditState['proof']['space']) : d.proof.space,
      intent: typeof proof.intent === 'string' && PROOF_INTENTS.has(proof.intent)
        ? (proof.intent as EditState['proof']['intent']) : d.proof.intent,
      gamutWarning: proof.gamutWarning === true,
      simulatePaper: proof.simulatePaper === true,
    };
  }

  const wm = obj(src.watermark);
  if (wm) {
    // The one develop field that can carry bytes from a file into an image
    // element: the URL must be a data:image/... URL (any other scheme would be
    // an injection point, a remote one would be the app's first network call)
    // and it is capped in size.
    const url = typeof wm.imageDataUrl === 'string'
      && wm.imageDataUrl.length <= MAX_DATA_URL
      && /^data:image\/[a-z0-9.+-]+[;,]/i.test(wm.imageDataUrl)
      ? wm.imageDataUrl : null;
    state.watermark = {
      enabled: wm.enabled === true,
      text: typeof wm.text === 'string' ? wm.text.slice(0, MAX_WATERMARK_TEXT) : d.watermark.text,
      imageDataUrl: url,
      corner: typeof wm.corner === 'string' && WATERMARK_CORNERS.has(wm.corner)
        ? (wm.corner as EditState['watermark']['corner']) : d.watermark.corner,
      opacity: num(wm, 'opacity', 0, 1, d.watermark.opacity),
      scalePct: num(wm, 'scalePct', 1, 50, d.watermark.scalePct),
      marginPct: num(wm, 'marginPct', 0, 20, d.watermark.marginPct),
      color: typeof wm.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(wm.color)
        ? wm.color : d.watermark.color,
    };
  }

  const rebate = obj(src.rebate);
  if (rebate) {
    state.rebate = {
      enabled: rebate.enabled === true,
      style: typeof rebate.style === 'string' && REBATE_STYLES.has(rebate.style)
        ? (rebate.style as EditState['rebate']['style']) : d.rebate.style,
      markings: rebate.markings !== false,
      widthPct: num(rebate, 'widthPct', 0, 15, d.rebate.widthPct),
      frameNumber: Math.round(num(rebate, 'frameNumber', 1, 40, d.rebate.frameNumber)),
    };
  }

  const recip = obj(src.reciprocity);
  if (recip) {
    state.reciprocity = {
      enabled: recip.enabled === true,
      seconds: isFiniteNumber(recip.seconds) && recip.seconds > 0
        ? clampNum(recip.seconds, 1e-6, 86_400) : null,
    };
  }
}

function normalizeBwMixer(v: unknown): EditState['bwMixer'] {
  if (!v || typeof v !== 'object') return null;
  const { r, g, b } = v as { r?: unknown; g?: unknown; b?: unknown };
  if (!isFiniteNumber(r) || !isFiniteNumber(g) || !isFiniteNumber(b)) return null;
  return { r: clampNum(r, -4, 4), g: clampNum(g, -4, 4), b: clampNum(b, -4, 4) };
}

/**
 * Merge an untrusted candidate state onto defaults: only known keys, only
 * values whose type and shape match DEFAULT_EDIT_STATE, numbers clamped to
 * their contract ranges. Never throws.
 */
function normalizeState(candidate: unknown): EditState {
  const state = clone(DEFAULT_EDIT_STATE);
  if (!candidate || typeof candidate !== 'object') return state;
  const src = candidate as Record<string, unknown>;

  for (const key of Object.keys(NUM_RANGES) as (keyof typeof NUM_RANGES)[]) {
    const v = src[key];
    if (!isFiniteNumber(v)) continue;
    const spec = NUM_RANGES[key]!;
    const clamped = clampNum(spec.int ? Math.round(v) : v, spec.min, spec.max);
    (state as unknown as Record<string, number>)[key] = clamped;
  }

  if (typeof src.flipH === 'boolean') state.flipH = src.flipH;
  if (typeof src.flipV === 'boolean') state.flipV = src.flipV;
  if (isFiniteNumber(src.orient) && ORIENTS.has(src.orient)) {
    state.orient = src.orient as EditState['orient'];
  }
  if ('crop' in src) state.crop = normalizeCrop(src.crop);
  if (typeof src.filmStockId === 'string' && src.filmStockId.length > 0) {
    state.filmStockId = src.filmStockId;
  }
  if (typeof src.filmFormat === 'string' && FILM_FORMATS.has(src.filmFormat)) {
    state.filmFormat = src.filmFormat as EditState['filmFormat'];
  }
  if (typeof src.expiryStorage === 'string' && EXPIRY_STORAGES.has(src.expiryStorage)) {
    state.expiryStorage = src.expiryStorage as EditState['expiryStorage'];
  }
  if (isFiniteNumber(src.grainSizeUm) && src.grainSizeUm > 0) {
    state.grainSizeUm = clampNum(src.grainSizeUm, 0.1, 100);
  }
  if ('bwMixer' in src) state.bwMixer = normalizeBwMixer(src.bwMixer);
  if ('curve' in src) state.curve = normalizeCurve(src.curve, DEFAULT_EDIT_STATE.curve);
  // Unconditional: a missing key (pre-v0.2 preset) normalizes to the default
  // process exactly like a malformed one.
  state.process = normalizeProcess(src.process);
  state.paper = normalizePaper(src.paper);
  normalizeV7(src, state);

  return state;
}

function normalizePreset(candidate: unknown, takenIds: Set<string>): Preset | null {
  if (!candidate || typeof candidate !== 'object') return null;
  const src = candidate as Record<string, unknown>;
  if (typeof src.name !== 'string' || src.name.length === 0) return null;
  let id = typeof src.id === 'string' && src.id.length > 0 ? src.id : freshId();
  while (takenIds.has(id)) id = freshId();
  takenIds.add(id);
  return { id, name: src.name, builtin: false, state: normalizeState(src.state) };
}

function freshId(): string {
  return `user-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffffff).toString(36)}`;
}

function loadUserPresets(): Preset[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    // The old key is consulted only while the new one is empty, so presets
    // saved under the new name are never overruled by a stale older set.
    const raw = storage.getItem(STORAGE_KEY) ?? storage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const taken = new Set(BUILTIN_PRESETS.map((p) => p.id));
    const out: Preset[] = [];
    for (const entry of parsed) {
      const p = normalizePreset(entry, taken);
      if (p) out.push(p);
    }
    return out;
  } catch {
    return []; // corrupt data tolerated: fall back to empty, never throw
  }
}

function persistUserPresets(presets: Preset[]): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(presets));
  } catch {
    // quota exceeded / storage denied — presets stay in memory for the session
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export function createStore(): Store {
  let current: EditState = clone(DEFAULT_EDIT_STATE);
  const undoStack: EditState[] = [];
  const redoStack: EditState[] = [];
  let lastMergeKey: string | undefined;
  const subscribers = new Set<(s: EditState) => void>();
  let userPresets: Preset[] = loadUserPresets();

  function notify(): void {
    for (const cb of [...subscribers]) cb(clone(current));
  }

  function pushUndo(snapshot: EditState): void {
    undoStack.push(clone(snapshot));
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
  }

  /** Replace the state as one new undo step (reset/applyPreset). */
  function commit(next: EditState): void {
    pushUndo(current);
    redoStack.length = 0;
    lastMergeKey = undefined;
    current = next;
    notify();
  }

  function patch(partial: Partial<EditState>, opts?: PatchOpts): void {
    const next = clone(current);
    for (const key of Object.keys(partial) as (keyof EditState)[]) {
      const value = partial[key];
      if (value === undefined) continue;
      (next as unknown as Record<string, unknown>)[key as string] = clone(value);
    }
    const mergeKey = opts?.mergeKey;
    const coalesce = mergeKey !== undefined && mergeKey === lastMergeKey;
    if (!coalesce) pushUndo(current);
    lastMergeKey = mergeKey;
    redoStack.length = 0;
    current = next;
    notify();
  }

  function findPreset(id: string): Preset | undefined {
    return BUILTIN_PRESETS.find((p) => p.id === id) ?? userPresets.find((p) => p.id === id);
  }

  return {
    get: () => clone(current),

    patch,

    subscribe(cb: (s: EditState) => void): () => void {
      subscribers.add(cb);
      return () => { subscribers.delete(cb); };
    },

    undo(): void {
      if (undoStack.length === 0) return;
      redoStack.push(clone(current));
      if (redoStack.length > HISTORY_LIMIT) redoStack.shift();
      current = undoStack.pop() as EditState;
      lastMergeKey = undefined;
      notify();
    },

    redo(): void {
      if (redoStack.length === 0) return;
      pushUndo(current);
      current = redoStack.pop() as EditState;
      lastMergeKey = undefined;
      notify();
    },

    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,

    reset(): void {
      commit(clone(DEFAULT_EDIT_STATE));
    },

    listPresets(): Preset[] {
      return [...BUILTIN_PRESETS, ...userPresets].map((p) => clone(p));
    },

    savePreset(name: string): Preset {
      // Capture the current look: everything except geometry and grain seed,
      // which are reset to defaults (a preset is a look, not a crop).
      const state = clone(current);
      for (const key of NON_LOOK_KEYS) {
        (state as unknown as Record<string, unknown>)[key] = clone(DEFAULT_EDIT_STATE[key]);
      }
      const preset: Preset = { id: freshId(), name, builtin: false, state };
      userPresets.push(clone(preset));
      persistUserPresets(userPresets);
      return preset;
    },

    applyPreset(id: string): void {
      const preset = findPreset(id);
      if (!preset) return;
      const next = clone(preset.state);
      // Keep this image's geometry and grain realization.
      for (const key of NON_LOOK_KEYS) {
        (next as unknown as Record<string, unknown>)[key] = clone(current[key]);
      }
      commit(next);
    },

    deletePreset(id: string): void {
      if (BUILTIN_PRESETS.some((p) => p.id === id)) return; // builtins are not deletable
      const lengthBefore = userPresets.length;
      userPresets = userPresets.filter((p) => p.id !== id);
      if (userPresets.length !== lengthBefore) persistUserPresets(userPresets);
    },

    exportPresetsJson(): string {
      return JSON.stringify(userPresets, null, 2);
    },

    importPresetsJson(json: string): number {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        return 0;
      }
      // Accept both the native export (a plain array) and wrapper objects
      // shaped { presets: [...] } (earlier UI export format).
      if (!Array.isArray(parsed) && parsed && typeof parsed === 'object'
        && Array.isArray((parsed as { presets?: unknown }).presets)) {
        parsed = (parsed as { presets: unknown[] }).presets;
      }
      if (!Array.isArray(parsed)) return 0;
      const taken = new Set([...BUILTIN_PRESETS, ...userPresets].map((p) => p.id));
      let imported = 0;
      for (const entry of parsed) {
        const p = normalizePreset(entry, taken);
        if (p) {
          userPresets.push(p);
          imported += 1;
        }
      }
      if (imported > 0) persistUserPresets(userPresets);
      return imported;
    },
  };
}
