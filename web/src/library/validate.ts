// Record validation for the catalog database (docs/catalog.md section 1).
//
// Everything that comes out of IndexedDB — or out of a v1 database, or out of
// a localStorage preset blob — is untrusted: it was written by an older build,
// possibly a partially failed write, possibly a hand-edited profile. A single
// ill-typed field must never lose the photograph that carries it, and must
// never reach the GPU as a NaN uniform. So every record is merged onto a known
// default with per-field type checks and contract range clamps.
//
// Two properties this file guarantees, both relied on elsewhere:
//   * Idempotence — sanitize(sanitize(x)) === sanitize(x), field for field.
//   * Canonical key order — a sanitized EditState always has the key order of
//     DEFAULT_EDIT_STATE, so JSON.stringify is a valid deep-equality test
//     (used by isDefaultEditState and by the migration verifier).
//
// No DOM, no IndexedDB: pure data, so the Tauri build reuses it unchanged.

import { DEFAULT_EDIT_STATE, DEFAULT_LOCAL_ADJUST, DEFAULT_PAPER_STATE } from '../types';
import type {
  BrushStroke, Catalog, ColorLabel, ColorState, ColorWheel, CurvePoint,
  DetailState, EditState, Flag, LensState, LocalAdjust, LocalAdjustment,
  MaskShape, PaperState, PerspectiveState, PhotoEntry, Preset, ProcessState,
  ProofState, Rating, RebateState, ReciprocityState, ScanState, Snapshot,
  SpotRecord, ToneCurve, WatermarkState,
} from '../types';

/** A style is a Preset plus the catalog-side bookkeeping of docs/catalog.md. */
export interface StyleRecord extends Preset {
  folder: string;
  createdAt: number;
}

/** Persisted photo row: PhotoEntry minus the derived hasHandle, plus size. */
export type PersistedPhoto = Omit<PhotoEntry, 'hasHandle'> & { sizeBytes: number };

export function clone<T>(v: T): T {
  return structuredClone(v);
}

export function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function clampNum(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

// -- EditState ---------------------------------------------------------------
// Ranges mirror the contract comments in types.ts (and web/src/state's own
// preset validation): the same numbers restated as data, because TypeScript
// types are erased at runtime and the catalog is a separate trust boundary.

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
const DEVELOPER_IDS = new Set([
  'd76', 'd76-1+1', 'xtol', 'rodinal-1+25', 'rodinal-1+50',
  'hc110-b', 'ilford-ddx', 'rodinal-stand-1+100',
]);
const AGITATIONS = new Set(['continuous', 'standard', 'reduced', 'stand']);
const CROSS_PROCESSES = new Set(['none', 'e6-in-c41', 'c41-in-e6']);
const SCAN_SOURCES = new Set(['camera', 'flatbed']);

function normalizeCurveChannel(v: unknown): CurvePoint[] | null {
  if (!Array.isArray(v) || v.length < 2 || v.length > 64) return null;
  const pts: CurvePoint[] = [];
  let prevX = -Infinity;
  for (const p of v) {
    if (!p || typeof p !== 'object') return null;
    const { x, y } = p as { x?: unknown; y?: unknown };
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null;
    const cx = clampNum(x, 0, 1);
    if (cx <= prevX) return null; // strictly ascending x, per the contract
    prevX = cx;
    pts.push({ x: cx, y: clampNum(y, 0, 1) });
  }
  return pts;
}

function normalizeCurve(v: unknown): ToneCurve {
  const out = clone(DEFAULT_EDIT_STATE.curve);
  if (!v || typeof v !== 'object') return out;
  const src = v as Record<string, unknown>;
  for (const ch of ['luma', 'r', 'g', 'b'] as const) {
    const pts = normalizeCurveChannel(src[ch]);
    if (pts) out[ch] = pts;
  }
  return out;
}

function normalizeRect(v: unknown): { x: number; y: number; w: number; h: number } | null {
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

function normalizeBwMixer(v: unknown): EditState['bwMixer'] {
  if (!v || typeof v !== 'object') return null;
  const { r, g, b } = v as { r?: unknown; g?: unknown; b?: unknown };
  if (!isFiniteNumber(r) || !isFiniteNumber(g) || !isFiniteNumber(b)) return null;
  return { r: clampNum(r, -4, 4), g: clampNum(g, -4, 4), b: clampNum(b, -4, 4) };
}

// -- the printing room (v0.6, docs/darkroom.md) ------------------------------
//
// Masks, spots and the paper state are the first EditState fields that carry
// UNBOUNDED structure: arrays of objects, one of which (a brush mask) holds
// arrays of arrays. A develop state arriving from a bundle, a preset file or a
// v0.5 database row is untrusted input, so every one of those lengths is
// capped here — a hostile or truncated archive must not be able to make the
// importer allocate a gigabyte of stroke points, and a single malformed mask
// must lose that mask, never the photograph.
//
// The caps below are deliberately above anything the interface can produce:
// the panel enforces eight masks (masks/index.ts MASK_LIMIT, restated here as
// data because types are erased at runtime), a brush stroke is committed on
// pointer-up, and a spotted frame is tens of marks, not thousands.

const MAX_MASKS = 8;
const MAX_STROKES_PER_MASK = 256;
const MAX_POINTS_PER_STROKE = 4096;
const MAX_SPOTS = 2000;

const MASK_COMBINES = new Set(['add', 'subtract', 'intersect']);
const PAPER_STOCKS = new Set([
  'ilford-mg-fb-glossy', 'ilford-mg-rc-pearl', 'kodak-polymax-fb', 'colour-ra4',
]);
const TONERS = new Set(['none', 'selenium', 'sepia', 'gold']);

/** A normalized coordinate that must be a real position in the frame. */
function coord(v: unknown): number | null {
  return isFiniteNumber(v) ? clampNum(v, 0, 1) : null;
}

/** Per-mask adjustment; ranges are the LocalAdjust contract comments. */
function normalizeLocalAdjust(v: unknown): LocalAdjust {
  const out = clone(DEFAULT_LOCAL_ADJUST);
  if (!v || typeof v !== 'object') return out;
  const src = v as Record<string, unknown>;
  if (isFiniteNumber(src.exposureEv)) out.exposureEv = clampNum(src.exposureEv, -4, 4);
  for (const k of ['contrast', 'highlights', 'shadows', 'saturation', 'clarity'] as const) {
    if (isFiniteNumber(src[k])) out[k] = clampNum(src[k] as number, -100, 100);
  }
  // A relative filtration shift, not an absolute temperature: the panel offers
  // +-3000 K and the shader is monotone well past it.
  if (isFiniteNumber(src.tempK)) out.tempK = clampNum(src.tempK, -6000, 6000);
  if (isFiniteNumber(src.tint)) out.tint = clampNum(src.tint, -150, 150);
  if (isFiniteNumber(src.paperGrade)) out.paperGrade = clampNum(src.paperGrade, 0, 5);
  return out;
}

function normalizeStroke(v: unknown): BrushStroke | null {
  if (!v || typeof v !== 'object') return null;
  const src = v as Record<string, unknown>;
  if (!Array.isArray(src.points)) return null;
  const points: { x: number; y: number }[] = [];
  for (const p of src.points) {
    if (!p || typeof p !== 'object') continue;
    const { x, y } = p as { x?: unknown; y?: unknown };
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) continue;
    // Strokes may legitimately run off the frame: a burn painted from outside
    // the easel is a real gesture. Bounded, but not clipped to 0..1.
    points.push({ x: clampNum(x, -2, 3), y: clampNum(y, -2, 3) });
    if (points.length >= MAX_POINTS_PER_STROKE) break;
  }
  if (points.length === 0) return null;
  return {
    points,
    radius: isFiniteNumber(src.radius) ? clampNum(src.radius, 0.0005, 2) : 0.1,
    hardness: isFiniteNumber(src.hardness) ? clampNum(src.hardness, 0, 1) : 0.5,
    flow: isFiniteNumber(src.flow) ? clampNum(src.flow, 0, 1) : 1,
    erase: src.erase === true,
  };
}

/** One mask shape; null when the kind is unknown or the geometry is unusable. */
function normalizeMaskShape(v: unknown): MaskShape | null {
  if (!v || typeof v !== 'object') return null;
  const src = v as Record<string, unknown>;
  switch (src.kind) {
    case 'radial': {
      const cx = coord(src.cx);
      const cy = coord(src.cy);
      if (cx === null || cy === null) return null;
      return {
        kind: 'radial',
        cx, cy,
        rx: isFiniteNumber(src.rx) ? clampNum(src.rx, 0.001, 4) : 0.3,
        ry: isFiniteNumber(src.ry) ? clampNum(src.ry, 0.001, 4) : 0.3,
        angle: isFiniteNumber(src.angle) ? clampNum(src.angle, -360, 360) : 0,
        feather: isFiniteNumber(src.feather) ? clampNum(src.feather, 0, 1) : 0.5,
        inside: src.inside !== false,
      };
    }
    case 'linear': {
      // A gradient's endpoints may sit outside the frame — that is how a sky
      // burn that starts above the top edge is expressed.
      const n = (k: string, d: number): number =>
        (isFiniteNumber(src[k]) ? clampNum(src[k] as number, -2, 3) : d);
      const x0 = n('x0', 0.5);
      const y0 = n('y0', 0);
      const x1 = n('x1', 0.5);
      const y1 = n('y1', 1);
      if (x0 === x1 && y0 === y1) return null; // no direction: not a gradient
      return { kind: 'linear', x0, y0, x1, y1 };
    }
    case 'brush': {
      if (!Array.isArray(src.strokes)) return null;
      const strokes: BrushStroke[] = [];
      for (const raw of src.strokes) {
        const st = normalizeStroke(raw);
        if (st) strokes.push(st);
        if (strokes.length >= MAX_STROKES_PER_MASK) break;
      }
      return { kind: 'brush', strokes };
    }
    case 'luminosity': {
      const lo = isFiniteNumber(src.lo) ? clampNum(src.lo, 0, 1) : 0;
      const hi = isFiniteNumber(src.hi) ? clampNum(src.hi, 0, 1) : 1;
      return {
        kind: 'luminosity',
        lo: Math.min(lo, hi),
        hi: Math.max(lo, hi),
        feather: isFiniteNumber(src.feather) ? clampNum(src.feather, 0, 1) : 0.15,
      };
    }
    default:
      return null;
  }
}

/** Dodging and burning; malformed masks are dropped, the rest are kept. */
export function sanitizeMasks(v: unknown): LocalAdjustment[] {
  if (!Array.isArray(v)) return [];
  const out: LocalAdjustment[] = [];
  const seen = new Set<string>();
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue;
    const src = raw as Record<string, unknown>;
    if (typeof src.id !== 'string' || src.id === '' || seen.has(src.id)) continue;
    const shape = normalizeMaskShape(src.shape);
    if (shape === null) continue; // a mask with no area is not a mask
    seen.add(src.id);
    out.push({
      id: src.id,
      name: typeof src.name === 'string' && src.name !== '' ? src.name.slice(0, 120) : 'Mask',
      enabled: src.enabled !== false,
      inverted: src.inverted === true,
      combine: typeof src.combine === 'string' && MASK_COMBINES.has(src.combine)
        ? (src.combine as LocalAdjustment['combine']) : 'add',
      amount: isFiniteNumber(src.amount) ? clampNum(src.amount, 0, 1) : 1,
      shape,
      adjust: normalizeLocalAdjust(src.adjust),
    });
    if (out.length >= MAX_MASKS) break;
  }
  return out;
}

/** Print rendering; null means the film module's own idealized paper. */
export function sanitizePaper(v: unknown): PaperState | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const src = v as Record<string, unknown>;
  const toner = (k: string): PaperState['toner'] =>
    (typeof src[k] === 'string' && TONERS.has(src[k] as string)
      ? (src[k] as PaperState['toner']) : 'none');
  return {
    stock: typeof src.stock === 'string' && PAPER_STOCKS.has(src.stock)
      ? (src.stock as PaperState['stock']) : DEFAULT_PAPER_STATE.stock,
    // Half grades are real (00, 0, 0.5 ... 5): round to the nearest half rather
    // than to an integer, or an imported grade 4.5 would print as a 5.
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

/** Retouching; a record whose geometry is not a real mark is dropped. */
export function sanitizeSpots(v: unknown): SpotRecord[] {
  if (!Array.isArray(v)) return [];
  const out: SpotRecord[] = [];
  const seen = new Set<string>();
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue;
    const src = raw as Record<string, unknown>;
    if (typeof src.id !== 'string' || src.id === '' || seen.has(src.id)) continue;
    const x = coord(src.x);
    const y = coord(src.y);
    const sx = coord(src.sx);
    const sy = coord(src.sy);
    if (x === null || y === null || sx === null || sy === null) continue;
    if (!isFiniteNumber(src.radius) || src.radius <= 0) continue;
    seen.add(src.id);
    out.push({
      id: src.id,
      x, y, sx, sy,
      // A quarter of the long edge is already a preposterous speck; the cap is
      // what bounds the per-spot work at render time.
      radius: clampNum(src.radius, 1e-5, 0.25),
      feather: isFiniteNumber(src.feather) ? clampNum(src.feather, 0, 1) : 0.5,
      heal: src.heal !== false,
    });
    if (out.length >= MAX_SPOTS) break;
  }
  return out;
}

/** Scanned-negative block; key order follows the ScanState declaration. */
function normalizeScan(v: unknown): ScanState | null {
  if (!v || typeof v !== 'object') return null;
  const src = v as Record<string, unknown>;
  return {
    sourceType: typeof src.sourceType === 'string' && SCAN_SOURCES.has(src.sourceType)
      ? (src.sourceType as ScanState['sourceType']) : 'camera',
    stockId: typeof src.stockId === 'string' && src.stockId.length > 0 ? src.stockId : null,
    monochrome: typeof src.monochrome === 'boolean' ? src.monochrome : null,
    baseRect: normalizeRect(src.baseRect),
    normalizeRange: src.normalizeRange === true,
    exposureEv: isFiniteNumber(src.exposureEv) ? clampNum(src.exposureEv, -8, 8) : 0,
    contrast: isFiniteNumber(src.contrast) ? clampNum(src.contrast, -100, 100) : 0,
  };
}

// -- detail, optics, colour and output (v0.7) --------------------------------
//
// These eight blocks joined EditState with the v0.7 contract. Until they were
// validated here the catalog SILENTLY DROPPED every one of them: a develop
// state goes through sanitizeEditState on the way into the photos store, and
// anything this file does not copy is reset to the default on the next write.
// A watermark, a lens correction or a print-sharpening setting therefore did
// not survive a reload. Ranges below are the contract comments in types.ts,
// restated as data because types are erased at runtime.

const PROOF_SPACES = new Set(['srgb', 'adobe-rgb', 'display-p3', 'gracol-cmyk', 'fogra39-cmyk']);
const PROOF_INTENTS = new Set(['perceptual', 'relative']);
const WATERMARK_CORNERS = new Set(['tl', 'tr', 'bl', 'br', 'center']);
const REBATE_STYLES = new Set(['none', 'sloppy', 'clean', 'sprocket']);
/** A watermark caption is a caption, not a document. */
const MAX_WATERMARK_TEXT = 200;
/** 4 MB of base64 is a generous 1500 px logo; beyond that it is not a logo. */
const MAX_DATA_URL = 4 * 1024 * 1024;
/** ColorWheel r/g/b/luma have no stated range; the panel works in ±100. */
const WHEEL_RANGE = 100;

/** Read `key` as a number in [min,max], falling back to the default state. */
function num(src: Record<string, unknown>, key: string, min: number, max: number, dflt: number): number {
  return isFiniteNumber(src[key]) ? clampNum(src[key] as number, min, max) : dflt;
}

function normalizeDetail(v: unknown): DetailState {
  const d = DEFAULT_EDIT_STATE.detail;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ...d };
  const src = v as Record<string, unknown>;
  return {
    captureAmount: num(src, 'captureAmount', 0, 100, d.captureAmount),
    captureRadiusPx: num(src, 'captureRadiusPx', 0.4, 3, d.captureRadiusPx),
    noiseLuma: num(src, 'noiseLuma', 0, 100, d.noiseLuma),
    noiseChroma: num(src, 'noiseChroma', 0, 100, d.noiseChroma),
    outputAmount: num(src, 'outputAmount', 0, 100, d.outputAmount),
    outputRadiusMm: num(src, 'outputRadiusMm', 0.02, 0.6, d.outputRadiusMm),
    printLongEdgeMm: num(src, 'printLongEdgeMm', 50, 1500, d.printLongEdgeMm),
  };
}

function normalizeLens(v: unknown): LensState {
  const d = DEFAULT_EDIT_STATE.lens;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ...d };
  const src = v as Record<string, unknown>;
  return {
    useProfile: typeof src.useProfile === 'boolean' ? src.useProfile : d.useProfile,
    vignette: num(src, 'vignette', -100, 100, d.vignette),
    distortion: num(src, 'distortion', -100, 100, d.distortion),
    chromaRed: num(src, 'chromaRed', -100, 100, d.chromaRed),
    chromaBlue: num(src, 'chromaBlue', -100, 100, d.chromaBlue),
    defringe: num(src, 'defringe', 0, 100, d.defringe),
  };
}

function normalizePerspective(v: unknown): PerspectiveState {
  const d = DEFAULT_EDIT_STATE.perspective;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ...d };
  const src = v as Record<string, unknown>;
  return {
    vertical: num(src, 'vertical', -100, 100, d.vertical),
    horizontal: num(src, 'horizontal', -100, 100, d.horizontal),
    rotate: num(src, 'rotate', -10, 10, d.rotate),
    aspect: num(src, 'aspect', -100, 100, d.aspect),
    scale: num(src, 'scale', 50, 150, d.scale),
    autoLevel: src.autoLevel === true,
  };
}

function normalizeWheel(v: unknown): ColorWheel {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { r: 0, g: 0, b: 0, luma: 0 };
  const src = v as Record<string, unknown>;
  return {
    r: num(src, 'r', -WHEEL_RANGE, WHEEL_RANGE, 0),
    g: num(src, 'g', -WHEEL_RANGE, WHEEL_RANGE, 0),
    b: num(src, 'b', -WHEEL_RANGE, WHEEL_RANGE, 0),
    luma: num(src, 'luma', -WHEEL_RANGE, WHEEL_RANGE, 0),
  };
}

function normalizeColor(v: unknown): ColorState {
  const d = DEFAULT_EDIT_STATE.color;
  const src = (v && typeof v === 'object' && !Array.isArray(v))
    ? v as Record<string, unknown> : {};
  // Exactly eight ranges, always: the shader indexes them by position, so a
  // short or long array from a hand-edited file must never reach it.
  const hslSrc = Array.isArray(src.hsl) ? src.hsl : [];
  const hsl = Array.from({ length: 8 }, (_unused, i) => {
    const row = hslSrc[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { hue: 0, sat: 0, lum: 0 };
    const r = row as Record<string, unknown>;
    return {
      hue: num(r, 'hue', -100, 100, 0),
      sat: num(r, 'sat', -100, 100, 0),
      lum: num(r, 'lum', -100, 100, 0),
    };
  });
  return {
    shadows: normalizeWheel(src.shadows),
    midtones: normalizeWheel(src.midtones),
    highlights: normalizeWheel(src.highlights),
    filtrationY: num(src, 'filtrationY', 0, 170, d.filtrationY),
    filtrationM: num(src, 'filtrationM', 0, 170, d.filtrationM),
    filtrationC: num(src, 'filtrationC', 0, 170, d.filtrationC),
    useFiltration: src.useFiltration === true,
    hsl,
  };
}

function normalizeProof(v: unknown): ProofState {
  const d = DEFAULT_EDIT_STATE.proof;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ...d };
  const src = v as Record<string, unknown>;
  return {
    enabled: src.enabled === true,
    space: typeof src.space === 'string' && PROOF_SPACES.has(src.space)
      ? (src.space as ProofState['space']) : d.space,
    intent: typeof src.intent === 'string' && PROOF_INTENTS.has(src.intent)
      ? (src.intent as ProofState['intent']) : d.intent,
    gamutWarning: src.gamutWarning === true,
    simulatePaper: src.simulatePaper === true,
  };
}

/**
 * The watermark is the one develop field that can carry BYTES from an
 * untrusted file, and they end up in an image element. Two hard limits, both
 * security rather than taste: the URL must be a `data:image/...` URL (an
 * arbitrary scheme here would be an injection point, and a remote URL would be
 * the app's first network call), and it is capped in size.
 */
function normalizeWatermark(v: unknown): WatermarkState {
  const d = DEFAULT_EDIT_STATE.watermark;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ...d };
  const src = v as Record<string, unknown>;
  let imageDataUrl: string | null = null;
  if (typeof src.imageDataUrl === 'string'
    && src.imageDataUrl.length <= MAX_DATA_URL
    && /^data:image\/[a-z0-9.+-]+[;,]/i.test(src.imageDataUrl)) {
    imageDataUrl = src.imageDataUrl;
  }
  return {
    enabled: src.enabled === true,
    text: typeof src.text === 'string' ? src.text.slice(0, MAX_WATERMARK_TEXT) : d.text,
    imageDataUrl,
    corner: typeof src.corner === 'string' && WATERMARK_CORNERS.has(src.corner)
      ? (src.corner as WatermarkState['corner']) : d.corner,
    opacity: num(src, 'opacity', 0, 1, d.opacity),
    scalePct: num(src, 'scalePct', 1, 50, d.scalePct),
    marginPct: num(src, 'marginPct', 0, 20, d.marginPct),
    color: typeof src.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(src.color)
      ? src.color : d.color,
  };
}

function normalizeRebate(v: unknown): RebateState {
  const d = DEFAULT_EDIT_STATE.rebate;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ...d };
  const src = v as Record<string, unknown>;
  return {
    enabled: src.enabled === true,
    style: typeof src.style === 'string' && REBATE_STYLES.has(src.style)
      ? (src.style as RebateState['style']) : d.style,
    markings: src.markings !== false,
    widthPct: num(src, 'widthPct', 0, 15, d.widthPct),
    frameNumber: Math.round(num(src, 'frameNumber', 1, 40, d.frameNumber)),
  };
}

function normalizeReciprocity(v: unknown): ReciprocityState {
  const d = DEFAULT_EDIT_STATE.reciprocity;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ...d };
  const src = v as Record<string, unknown>;
  return {
    enabled: src.enabled === true,
    // A metered time: strictly positive, and bounded at a day so a corrupt
    // value cannot drive the reciprocity model off its curve.
    seconds: isFiniteNumber(src.seconds) && src.seconds > 0
      ? clampNum(src.seconds, 1e-6, 86_400) : null,
  };
}

/**
 * Merge an untrusted develop state onto DEFAULT_EDIT_STATE. Returns null when
 * the candidate is not an object at all (that photo simply has no edits);
 * anything object-shaped yields a complete, in-range EditState.
 */
export function sanitizeEditState(candidate: unknown): EditState | null {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const src = candidate as Record<string, unknown>;
  const state = clone(DEFAULT_EDIT_STATE);

  for (const key of Object.keys(NUM_RANGES) as (keyof typeof NUM_RANGES)[]) {
    const v = src[key];
    if (!isFiniteNumber(v)) continue;
    const spec = NUM_RANGES[key]!;
    (state as unknown as Record<string, number>)[key] =
      clampNum(spec.int ? Math.round(v) : v, spec.min, spec.max);
  }
  if (typeof src.flipH === 'boolean') state.flipH = src.flipH;
  if (typeof src.flipV === 'boolean') state.flipV = src.flipV;
  if (isFiniteNumber(src.orient) && ORIENTS.has(src.orient)) {
    state.orient = src.orient as EditState['orient'];
  }
  state.crop = normalizeRect(src.crop);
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
  state.bwMixer = normalizeBwMixer(src.bwMixer);
  state.curve = normalizeCurve(src.curve);
  state.process = normalizeProcess(src.process);
  state.scan = normalizeScan(src.scan);
  state.masks = sanitizeMasks(src.masks);
  state.paper = sanitizePaper(src.paper);
  state.spots = sanitizeSpots(src.spots);
  // v0.7. Unconditional, exactly like `process`: a state written by v0.6 has
  // no key here and normalizes to the same defaults a malformed one does.
  state.detail = normalizeDetail(src.detail);
  state.lens = normalizeLens(src.lens);
  state.perspective = normalizePerspective(src.perspective);
  state.color = normalizeColor(src.color);
  state.proof = normalizeProof(src.proof);
  state.watermark = normalizeWatermark(src.watermark);
  state.rebate = normalizeRebate(src.rebate);
  state.reciprocity = normalizeReciprocity(src.reciprocity);
  return state;
}

const DEFAULT_STATE_JSON = JSON.stringify(DEFAULT_EDIT_STATE);

/**
 * "Has edits" for LibraryFilter.hasEdits: a sanitized state carries canonical
 * key order, so string comparison against the default is an exact deep compare
 * and costs one stringify instead of a recursive walk.
 */
export function isDefaultEditState(s: EditState | null): boolean {
  if (s === null) return true;
  return JSON.stringify(s) === DEFAULT_STATE_JSON;
}

// -- snapshots ---------------------------------------------------------------

const MAX_SNAPSHOTS = 64;

export function sanitizeSnapshots(v: unknown): Snapshot[] {
  if (!Array.isArray(v)) return [];
  const out: Snapshot[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== 'string' || r.id === '') continue;
    if (typeof r.name !== 'string' || r.name === '') continue;
    const state = sanitizeEditState(r.state);
    if (!state) continue; // a snapshot without a state is not a snapshot
    out.push({
      id: r.id,
      name: r.name,
      createdAt: isFiniteNumber(r.createdAt) ? r.createdAt : 0,
      state,
    });
    if (out.length >= MAX_SNAPSHOTS) break;
  }
  return out;
}

// -- photos ------------------------------------------------------------------

const MAX_KEYWORDS = 128;

function sanitizeKeywords(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const k of v) {
    if (typeof k !== 'string') continue;
    const t = k.trim();
    if (t === '' || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out;
}

/**
 * Validate one persisted photo row. Returns null when the row is unusable (no
 * id, no name — nothing identifies the photograph); individually bad fields
 * are coerced to safe defaults so one corrupt column never loses the photo.
 * `defaultCatalogId` receives rows that predate catalogs (the v1 shape).
 */
export function sanitizePhotoRecord(
  raw: unknown, defaultCatalogId: string,
): { entry: PhotoEntry; size: number } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || r.id === '') return null;
  if (typeof r.name !== 'string' || r.name === '') return null;
  const num = (v: unknown, fallback: number): number => (isFiniteNumber(v) ? v : fallback);
  const rating: Rating =
    typeof r.rating === 'number' && Number.isInteger(r.rating) && r.rating >= 0 && r.rating <= 5
      ? (r.rating as Rating) : 0;
  const flag: Flag = r.flag === 'pick' || r.flag === 'reject' ? r.flag : 'none';
  const colorLabel: ColorLabel =
    typeof r.colorLabel === 'number' && Number.isInteger(r.colorLabel)
      && r.colorLabel >= 0 && r.colorLabel <= 5
      ? (r.colorLabel as ColorLabel) : 0;
  return {
    entry: {
      id: r.id,
      name: r.name,
      addedAt: num(r.addedAt, 0),
      capturedAt: isFiniteNumber(r.capturedAt) ? r.capturedAt : null,
      meta: typeof r.meta === 'object' && r.meta !== null && !Array.isArray(r.meta)
        ? clone(r.meta as PhotoEntry['meta']) : null,
      width: Math.max(0, num(r.width, 0)),
      height: Math.max(0, num(r.height, 0)),
      rating,
      flag,
      editState: sanitizeEditState(r.editState),
      hasHandle: false, // derived from the handles store at load time
      catalogId: typeof r.catalogId === 'string' && r.catalogId !== ''
        ? r.catalogId : defaultCatalogId,
      variantOf: typeof r.variantOf === 'string' && r.variantOf !== '' && r.variantOf !== r.id
        ? r.variantOf : null,
      snapshots: sanitizeSnapshots(r.snapshots),
      keywords: sanitizeKeywords(r.keywords),
      colorLabel,
      offline: r.offline === true,
    },
    size: num(r.sizeBytes, -1),
  };
}

/** The row written back to the photos store: PhotoEntry + sizeBytes, no hasHandle. */
export function toPersisted(e: PhotoEntry, sizeBytes: number): PersistedPhoto {
  return {
    id: e.id,
    name: e.name,
    addedAt: e.addedAt,
    capturedAt: e.capturedAt,
    meta: e.meta,
    width: e.width,
    height: e.height,
    rating: e.rating,
    flag: e.flag,
    editState: e.editState,
    catalogId: e.catalogId,
    variantOf: e.variantOf,
    snapshots: e.snapshots,
    keywords: e.keywords,
    colorLabel: e.colorLabel,
    offline: e.offline,
    sizeBytes,
  };
}

/**
 * Copy an entry for handing out of the store. Hand-rolled rather than
 * structuredClone because list() runs it ten thousand times inside a 50 ms
 * budget (docs/product.md finding 2) and structuredClone costs ~5x more.
 */
export function cloneEntry(e: PhotoEntry): PhotoEntry {
  return {
    id: e.id,
    name: e.name,
    addedAt: e.addedAt,
    capturedAt: e.capturedAt,
    meta: e.meta === null ? null : { ...e.meta },
    width: e.width,
    height: e.height,
    rating: e.rating,
    flag: e.flag,
    editState: e.editState === null ? null : cloneEditState(e.editState),
    hasHandle: e.hasHandle,
    catalogId: e.catalogId,
    variantOf: e.variantOf,
    snapshots: e.snapshots.map((s) => ({
      id: s.id, name: s.name, createdAt: s.createdAt, state: cloneEditState(s.state),
    })),
    keywords: e.keywords.slice(),
    colorLabel: e.colorLabel,
    offline: e.offline,
  };
}

/** Deep copy of a develop state, preserving key order (see the file header). */
export function cloneEditState(s: EditState): EditState {
  return {
    version: s.version,
    rotateDeg: s.rotateDeg,
    orient: s.orient,
    flipH: s.flipH,
    flipV: s.flipV,
    crop: s.crop === null ? null : { ...s.crop },
    exposureEv: s.exposureEv,
    contrast: s.contrast,
    highlights: s.highlights,
    shadows: s.shadows,
    whites: s.whites,
    blacks: s.blacks,
    tempK: s.tempK,
    tint: s.tint,
    vibrance: s.vibrance,
    saturation: s.saturation,
    curve: {
      luma: s.curve.luma.map((p) => ({ x: p.x, y: p.y })),
      r: s.curve.r.map((p) => ({ x: p.x, y: p.y })),
      g: s.curve.g.map((p) => ({ x: p.x, y: p.y })),
      b: s.curve.b.map((p) => ({ x: p.x, y: p.y })),
    },
    filmStockId: s.filmStockId,
    filmStrength: s.filmStrength,
    filmFormat: s.filmFormat,
    grainAmount: s.grainAmount,
    grainSizeUm: s.grainSizeUm,
    grainSeed: s.grainSeed,
    halation: s.halation,
    expiryYears: s.expiryYears,
    expiryStorage: s.expiryStorage,
    process: { ...s.process },
    bwMixer: s.bwMixer === null ? null : { ...s.bwMixer },
    scan: s.scan === null ? null : {
      ...s.scan,
      baseRect: s.scan.baseRect === null ? null : { ...s.scan.baseRect },
    },
    vignetteAmount: s.vignetteAmount,
    vignetteMidpoint: s.vignetteMidpoint,
    vignetteRoundness: s.vignetteRoundness,
    vignetteFeather: s.vignetteFeather,
    // The printing room (v0.6). Masks, spots and the paper state are all
    // per-photograph work, so they are deep-copied like the rest: a snapshot
    // or a variant must never share a mask array with the frame it came from.
    masks: s.masks.map((m) => ({
      ...m,
      shape: cloneMaskShape(m.shape),
      adjust: { ...m.adjust },
    })),
    paper: s.paper === null ? null : { ...s.paper },
    spots: s.spots.map((sp) => ({ ...sp })),
    // v0.7 blocks. Each is a flat record of scalars except color, whose wheels
    // and per-range HSL rows need their own copies.
    detail: { ...s.detail },
    lens: { ...s.lens },
    perspective: { ...s.perspective },
    color: {
      ...s.color,
      shadows: { ...s.color.shadows },
      midtones: { ...s.color.midtones },
      highlights: { ...s.color.highlights },
      hsl: s.color.hsl.map((h) => ({ ...h })),
    },
    proof: { ...s.proof },
    watermark: { ...s.watermark },
    rebate: { ...s.rebate },
    reciprocity: { ...s.reciprocity },
  };
}

function cloneMaskShape(shape: MaskShape): MaskShape {
  if (shape.kind === 'brush') {
    return {
      kind: 'brush',
      strokes: shape.strokes.map((st) => ({
        ...st,
        points: st.points.map((pt) => ({ x: pt.x, y: pt.y })),
      })),
    };
  }
  return { ...shape };
}

// -- catalogs and styles -----------------------------------------------------

export function sanitizeCatalogRecord(raw: unknown): Catalog | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || r.id === '') return null;
  const name = typeof r.name === 'string' && r.name.trim() !== '' ? r.name : 'Untitled catalog';
  return {
    id: r.id,
    name,
    createdAt: isFiniteNumber(r.createdAt) ? r.createdAt : 0,
    modifiedAt: isFiniteNumber(r.modifiedAt) ? r.modifiedAt : 0,
    photoCount: isFiniteNumber(r.photoCount) ? Math.max(0, Math.round(r.photoCount)) : 0,
    coverId: typeof r.coverId === 'string' && r.coverId !== '' ? r.coverId : null,
    notes: typeof r.notes === 'string' ? r.notes : '',
  };
}

export function sanitizeStyleRecord(raw: unknown): StyleRecord | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || r.id === '') return null;
  if (typeof r.name !== 'string' || r.name === '') return null;
  const state = sanitizeEditState(r.state);
  if (!state) return null; // a style without a develop state is not a style
  return {
    id: r.id,
    name: r.name,
    builtin: r.builtin === true,
    state,
    folder: typeof r.folder === 'string' ? r.folder : '',
    createdAt: isFiniteNumber(r.createdAt) ? r.createdAt : 0,
  };
}
