// Node-runnable selftest for the sidecar module: node web/src/sidecar/selftest.ts
// (node's type stripping executes it directly; module specifiers are built at
// runtime because extensionless static imports do not resolve under node and
// literal '.ts' specifiers are rejected by the frozen tsconfig).
//
// What it proves, in the order docs/product.md finding 1 makes its promises:
//
//   1. naming and safety           one sidecar per source file, no collisions
//   2. round trip                  EVERY v0.6 and v0.7 develop field survives
//                                  write -> text -> read, field by field
//   3. hostile input               truncated, mangled, oversized, prototype-
//                                  polluting and newer-format files are all
//                                  tolerated, and lose at most what is broken
//   4. the conflict rule           exercised in BOTH directions, plus the
//                                  unordered case it refuses to guess at
//   5. the filesystem layer        permission, read-only, no-write-API and
//                                  no-directory reported honestly, never thrown
//   6. rebuild from a folder       a catalog wiped to nothing and rebuilt from
//                                  the files alone, through the REAL library
//                                  store: ratings, flags, labels, keywords,
//                                  develop states, variants and snapshots
//
// Installs the same minimal IndexedDB stub the library selftest uses (so the
// real ../library store runs unchanged) plus an in-memory File System Access
// directory with injectable faults.

import type { EditState, PhotoEntry } from '../types';

const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(' '));
};

let nowValue = 1_700_000_000_000;
Date.now = () => (nowValue += 1000);

// --- in-memory IndexedDB stub ------------------------------------------------

type Cb = (() => void) | null;

class FakeRequest<T = unknown> {
  result!: T;
  error: unknown = null;
  onsuccess: Cb = null;
  onerror: Cb = null;
  onupgradeneeded: Cb = null;
  onblocked: Cb = null;
  succeed(result: T): void {
    queueMicrotask(() => {
      this.result = result;
      this.onsuccess?.();
    });
  }
}

function cloneVal(v: unknown): unknown {
  if (v instanceof Blob) return v;
  try {
    return structuredClone(v);
  } catch {
    return v;
  }
}

class FakeStore {
  map: Map<IDBValidKey, unknown>;
  constructor(map: Map<IDBValidKey, unknown>) {
    this.map = map;
  }
  put(value: unknown, key: IDBValidKey): FakeRequest {
    const r = new FakeRequest();
    this.map.set(key, cloneVal(value));
    r.succeed(key);
    return r;
  }
  get(key: IDBValidKey): FakeRequest {
    const r = new FakeRequest();
    r.succeed(this.map.has(key) ? cloneVal(this.map.get(key)) : undefined);
    return r;
  }
  getAll(): FakeRequest {
    const r = new FakeRequest();
    r.succeed([...this.map.values()].map(cloneVal));
    return r;
  }
  getAllKeys(): FakeRequest {
    const r = new FakeRequest();
    r.succeed([...this.map.keys()]);
    return r;
  }
  delete(key: IDBValidKey): FakeRequest {
    const r = new FakeRequest();
    this.map.delete(key);
    r.succeed(undefined);
    return r;
  }
}

class FakeDB {
  stores = new Map<string, Map<IDBValidKey, unknown>>();
  name = '';
  objectStoreNames = { contains: (n: string): boolean => this.stores.has(n) };
  createObjectStore(n: string): FakeStore {
    if (!this.stores.has(n)) this.stores.set(n, new Map());
    return new FakeStore(this.stores.get(n)!);
  }
  close(): void { /* nothing to release */ }
  transaction(_n: string | string[], _m?: string): { objectStore: (n: string) => FakeStore } {
    return {
      objectStore: (n: string): FakeStore => {
        const m = this.stores.get(n);
        if (!m) throw new Error(`no object store ${n}`);
        return new FakeStore(m);
      },
    };
  }
}

class FakeFactory {
  dbs = new Map<string, { db: FakeDB; version: number }>();
  async databases(): Promise<{ name: string; version: number }[]> {
    return [...this.dbs.entries()].map(([name, rec]) => ({ name, version: rec.version }));
  }
  open(name: string, version?: number): FakeRequest<FakeDB> {
    const req = new FakeRequest<FakeDB>();
    let rec = this.dbs.get(name);
    if (!rec) {
      const db = new FakeDB();
      db.name = name;
      rec = { db, version: 0 };
      this.dbs.set(name, rec);
    }
    const bound = rec;
    const want = version ?? Math.max(1, bound.version);
    queueMicrotask(() => {
      req.result = bound.db;
      if (bound.version < want) {
        bound.version = want;
        req.onupgradeneeded?.();
      }
      req.onsuccess?.();
    });
    return req;
  }
}

class FakeStorage {
  map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.has(k) ? this.map.get(k)! : null; }
  setItem(k: string, v: string): void { this.map.set(k, String(v)); }
  removeItem(k: string): void { this.map.delete(k); }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
  get length(): number { return this.map.size; }
}

let factory = new FakeFactory();
(globalThis as Record<string, unknown>).indexedDB = factory;
(globalThis as Record<string, unknown>).localStorage = new FakeStorage();

function freshWorld(): FakeFactory {
  factory = new FakeFactory();
  (globalThis as Record<string, unknown>).indexedDB = factory;
  (globalThis as Record<string, unknown>).localStorage = new FakeStorage();
  return factory;
}

// --- in-memory File System Access directory ---------------------------------

function domError(name: string, msg: string): Error {
  const e = new Error(msg);
  e.name = name;
  return e;
}

interface DirFaults {
  /** createWritable throws NoModificationAllowedError (read-only media). */
  readOnly?: boolean;
  /** No createWritable at all (a browser without the write API). */
  noWriteApi?: boolean;
  /** getFileHandle throws NotAllowedError (permission refused). */
  denyAccess?: boolean;
  permission?: string;
}

class FakeFile {
  text = '';
  bytes: Uint8Array | null = null;
  writes = 0;
}

class FakeFileHandle {
  kind = 'file';
  name: string;
  file: FakeFile;
  faults: DirFaults;
  constructor(name: string, file: FakeFile, faults: DirFaults) {
    this.name = name;
    this.file = file;
    this.faults = faults;
  }
  async getFile(): Promise<File> {
    if (this.file.bytes) {
      return new File([this.file.bytes as unknown as BlobPart], this.name);
    }
    return new File([this.file.text], this.name);
  }
  createWritable = async (): Promise<{
    write(d: string): Promise<void>; close(): Promise<void>; abort(): Promise<void>;
  }> => {
    if (this.faults.readOnly) {
      throw domError('NoModificationAllowedError', 'the volume is read-only');
    }
    let buf = '';
    const file = this.file;
    return {
      async write(d: string): Promise<void> { buf += d; },
      async close(): Promise<void> { file.text = buf; file.writes += 1; },
      async abort(): Promise<void> { buf = ''; },
    };
  };
}

class FakeDir {
  kind = 'directory';
  files = new Map<string, FakeFile>();
  dirs = new Map<string, FakeDir>();
  name: string;
  faults: DirFaults;
  constructor(name = 'folder', faults: DirFaults = {}) {
    this.name = name;
    this.faults = faults;
  }

  addSource(name: string, size: number, fill = 3): FakeFile {
    const f = new FakeFile();
    const b = new Uint8Array(size);
    b.fill(fill);
    f.bytes = b;
    this.files.set(name, f);
    return f;
  }
  addText(name: string, text: string): FakeFile {
    const f = new FakeFile();
    f.text = text;
    this.files.set(name, f);
    return f;
  }
  addDir(name: string): FakeDir {
    const d = new FakeDir(name, this.faults);
    this.dirs.set(name, d);
    return d;
  }
  async getFileHandle(name: string, opts?: { create?: boolean }): Promise<FakeFileHandle> {
    if (this.faults.denyAccess) throw domError('NotAllowedError', 'permission refused');
    let f = this.files.get(name);
    if (!f) {
      if (!opts?.create) throw domError('NotFoundError', `no such file: ${name}`);
      f = new FakeFile();
      this.files.set(name, f);
    }
    if (this.faults.noWriteApi) {
      const h = new FakeFileHandle(name, f, this.faults);
      delete (h as unknown as Record<string, unknown>).createWritable;
      return h;
    }
    return new FakeFileHandle(name, f, this.faults);
  }
  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name)) throw domError('NotFoundError', name);
  }
  async *values(): AsyncGenerator<FakeFileHandle | FakeDir> {
    for (const [name, f] of this.files) yield new FakeFileHandle(name, f, this.faults);
    for (const d of this.dirs.values()) yield d;
  }
  async queryPermission(): Promise<string> { return this.faults.permission ?? 'granted'; }
  async requestPermission(): Promise<string> { return this.faults.permission ?? 'granted'; }
  sidecarText(sourceName: string): string | null {
    return this.files.get(`${sourceName}.lumiere.json`)?.text ?? null;
  }
  setSidecarText(sourceName: string, text: string): void {
    this.addText(`${sourceName}.lumiere.json`, text);
  }
}

// --- module imports ---------------------------------------------------------

interface ResolveCtx { parentURL?: string }
type NextResolve = (specifier: string, context: ResolveCtx) => unknown;
const nodeModule = (await import('node' + ':module')) as {
  registerHooks?: (hooks: {
    resolve: (specifier: string, context: ResolveCtx, next: NextResolve) => unknown;
  }) => void;
};
nodeModule.registerHooks?.({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (specifier.startsWith('.') && !specifier.endsWith('.ts')) {
        return next(`${specifier}.ts`, context);
      }
      throw err;
    }
  },
});

const types = (await import('../types' + '.ts')) as typeof import('../types');
const sidecarMod = (await import('./index' + '.ts')) as typeof import('./index');
const libMod = (await import('../library/index' + '.ts')) as typeof import('../library/index');
const { DEFAULT_EDIT_STATE } = types;
const { createCatalog } = libMod;
const {
  LEGACY_SIDECAR_FORMAT, LEGACY_SIDECAR_SUFFIX,
  SIDECAR_FORMAT, SIDECAR_FORMAT_VERSION, SIDECAR_SUFFIX,
  isLegacySidecarName, legacySidecarFileName, sidecarSuffixOf,
  buildSidecar, isSafeFileName, isSidecarName, parseSidecar, recordFromEntry,
  recordHasWork, resolveConflict, serializeSidecar, sidecarFileName,
  sidecarPayloadJson, sourceNameFor,
  readSidecar, scanFolder, scanKey, writeSidecar, removeSidecar, isSourceName, canWrite,
  ensurePermission,
  applySidecarsFromDirectory, getSidecarMode, setSidecarMode, loadSyncMarks,
  markSynced, saveSyncMarks, syncedAt, rebuildCatalogFromFolder,
  writeCatalogSidecars, writeSidecarsFor,
} = sidecarMod;
type SidecarCatalogDeps = import('./sync').SidecarCatalogDeps;

// --- harness ----------------------------------------------------------------

let passed = 0;
let failed = 0;
function check(cond: boolean, msg: string): void {
  if (cond) passed += 1;
  else {
    failed += 1;
    console.error(`FAIL: ${msg}`);
  }
}
function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const ALL = {
  minRating: 0 as const, flags: null, text: '', labels: null,
  hasEdits: false, variantsOnly: false, offlineOnly: false,
};

function entryOf(over: Partial<PhotoEntry> = {}): PhotoEntry {
  return {
    id: 'e1',
    name: 'IMG_0001.CR2',
    addedAt: 1_700_000_000_000,
    capturedAt: 1_690_000_000_000,
    meta: {
      camera_make: 'Canon', camera_model: 'EOS 5D Mark III',
      iso: 400, exposure_time_s: 0.008, f_number: 4, focal_mm: 35,
      lens: 'EF 35mm f/2 IS USM', captured_at: '2023-07-22T09:00:00Z',
    },
    width: 5760,
    height: 3840,
    rating: 4,
    flag: 'pick',
    editState: null,
    hasHandle: true,
    catalogId: 'default',
    variantOf: null,
    snapshots: [],
    keywords: ['iceland', 'basalt'],
    colorLabel: 3,
    offline: false,
    ...over,
  };
}

/** A develop state with every v0.6 and v0.7 block away from its default. */
function loadedState(): EditState {
  return {
    ...structuredClone(DEFAULT_EDIT_STATE),
    rotateDeg: -1.5, orient: 90, flipH: true, flipV: false,
    crop: { x: 0.05, y: 0.1, w: 0.8, h: 0.7 },
    exposureEv: 0.75, contrast: 12, highlights: -30, shadows: 22, whites: 5, blacks: -8,
    tempK: 7200, tint: -6, vibrance: 14, saturation: -3,
    curve: {
      luma: [{ x: 0, y: 0.02 }, { x: 0.5, y: 0.55 }, { x: 1, y: 1 }],
      r: [{ x: 0, y: 0 }, { x: 1, y: 0.97 }],
      g: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      b: [{ x: 0, y: 0.01 }, { x: 1, y: 1 }],
    },
    filmStockId: 'kodak-portra-400', filmStrength: 0.85, filmFormat: '120',
    grainAmount: 1.3, grainSizeUm: 12.5, grainSeed: 42424242, halation: 1.4,
    expiryYears: 7, expiryStorage: 'hot',
    process: {
      developer: 'rodinal-1+50', pushStops: 1.5, tempC: 24,
      agitation: 'reduced', crossProcess: 'e6-in-c41', bleachBypass: 0.4,
    },
    bwMixer: { r: 0.3, g: 0.5, b: 0.2 },
    scan: {
      sourceType: 'flatbed', stockId: 'kodak-gold-200', monochrome: false,
      baseRect: { x: 0.01, y: 0.02, w: 0.05, h: 0.9 },
      normalizeRange: true, exposureEv: -1.25, contrast: 18,
    },
    masks: [
      {
        id: 'm1', name: 'Sky burn', enabled: true, inverted: false, combine: 'add',
        amount: 0.8,
        shape: { kind: 'linear', x0: 0.5, y0: -0.1, x1: 0.5, y1: 0.45 },
        adjust: {
          exposureEv: -0.75, contrast: 10, highlights: -20, shadows: 5,
          saturation: -10, tempK: 400, tint: -12, clarity: 15, paperGrade: 3,
        },
      },
      {
        id: 'm2', name: 'Face dodge', enabled: true, inverted: true, combine: 'subtract',
        amount: 0.55,
        shape: {
          kind: 'brush',
          strokes: [{
            points: [{ x: 0.4, y: 0.4 }, { x: 0.42, y: 0.43 }, { x: 0.45, y: 0.5 }],
            radius: 0.08, hardness: 0.35, flow: 0.6, erase: false,
          }],
        },
        adjust: {
          exposureEv: 0.5, contrast: -5, highlights: 0, shadows: 12,
          saturation: 4, tempK: -250, tint: 8, clarity: -6, paperGrade: null,
        },
      },
      {
        id: 'm3', name: 'Highlights', enabled: false, inverted: false, combine: 'intersect',
        amount: 1,
        shape: { kind: 'luminosity', lo: 0.62, hi: 0.95, feather: 0.2 },
        adjust: { ...structuredClone(DEFAULT_EDIT_STATE.masks[0]?.adjust ?? {
          exposureEv: 0, contrast: 0, highlights: 0, shadows: 0, saturation: 0,
          tempK: 0, tint: 0, clarity: 0, paperGrade: null,
        }), exposureEv: -0.25 },
      },
      {
        id: 'm4', name: 'Corner', enabled: true, inverted: false, combine: 'add', amount: 0.4,
        shape: {
          kind: 'radial', cx: 0.2, cy: 0.8, rx: 0.25, ry: 0.18, angle: 30,
          feather: 0.65, inside: false,
        },
        adjust: {
          exposureEv: -1, contrast: 0, highlights: 0, shadows: 0, saturation: 0,
          tempK: 0, tint: 0, clarity: 0, paperGrade: null,
        },
      },
    ],
    paper: {
      stock: 'kodak-polymax-fb', grade: 3.5, exposureEv: 0.4,
      toner: 'selenium', tonerAmount: 0.6, tonerB: 'sepia', tonerBAmount: 0.25,
      split: 0.4, dryDown: true,
    },
    spots: [
      { id: 's1', x: 0.31, y: 0.42, sx: 0.35, sy: 0.44, radius: 0.012, feather: 0.4, heal: true },
      { id: 's2', x: 0.7, y: 0.2, sx: 0.72, sy: 0.22, radius: 0.005, feather: 0.9, heal: false },
    ],
    detail: {
      captureAmount: 45, captureRadiusPx: 1.4, noiseLuma: 22, noiseChroma: 60,
      outputAmount: 70, outputRadiusMm: 0.18, printLongEdgeMm: 420,
    },
    lens: {
      useProfile: false, vignette: -35, distortion: 22, chromaRed: -8,
      chromaBlue: 14, defringe: 55,
    },
    perspective: {
      vertical: -18, horizontal: 6, rotate: 2.5, aspect: -12, scale: 108, autoLevel: true,
    },
    color: {
      shadows: { r: -12, g: 4, b: 18, luma: -3 },
      midtones: { r: 6, g: -2, b: -8, luma: 5 },
      highlights: { r: 14, g: 2, b: -16, luma: -7 },
      filtrationY: 35, filtrationM: 80, filtrationC: 12, useFiltration: true,
      hsl: [
        { hue: 5, sat: 12, lum: -4 }, { hue: -8, sat: 0, lum: 3 },
        { hue: 0, sat: -20, lum: 0 }, { hue: 12, sat: 6, lum: 9 },
        { hue: -3, sat: 18, lum: -11 }, { hue: 0, sat: 0, lum: 0 },
        { hue: 22, sat: -6, lum: 2 }, { hue: -15, sat: 9, lum: -1 },
      ],
    },
    proof: {
      enabled: true, space: 'fogra39-cmyk', intent: 'perceptual',
      gamutWarning: true, simulatePaper: true,
    },
    watermark: {
      enabled: true, text: 'lumiere',
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      corner: 'tl', opacity: 0.42, scalePct: 18, marginPct: 7, color: '#ff8800',
    },
    rebate: {
      enabled: true, style: 'sprocket', markings: false, widthPct: 6, frameNumber: 27,
    },
    reciprocity: { enabled: true, seconds: 30 },
    vignetteAmount: -25, vignetteMidpoint: 40, vignetteRoundness: 15, vignetteFeather: 70,
  };
}

// =============================================================================
// 1. Naming and safety
// =============================================================================
{
  check(sidecarFileName('IMG_0001.CR2') === 'IMG_0001.CR2.lumiere.json',
    'the sidecar name is the full source name plus the suffix');
  check(sidecarFileName('IMG_0001.CR2') !== sidecarFileName('IMG_0001.JPG'),
    'a RAW and a JPEG of the same basename get different sidecars (no Adobe-style collision)');
  check(SIDECAR_SUFFIX === '.lumiere.json', 'the suffix is .lumiere.json');
  check(isSidecarName('a.CR2.lumiere.json'), 'isSidecarName accepts the suffix');
  check(isSidecarName('a.CR2.LUMIERE.JSON'), 'isSidecarName is case-insensitive');
  check(!isSidecarName('.lumiere.json'), 'the bare suffix is not a sidecar name');
  check(!isSidecarName('a.CR2'), 'a source file is not a sidecar name');
  check(sourceNameFor('IMG_0001.CR2.lumiere.json') === 'IMG_0001.CR2',
    'sourceNameFor recovers the source filename');
  check(sourceNameFor('IMG_0001.CR2') === null, 'sourceNameFor rejects a non-sidecar');
  check(isSafeFileName('IMG_0001.CR2'), 'a plain filename is safe');
  check(!isSafeFileName(''), 'the empty name is refused');
  check(!isSafeFileName('.'), '"." is refused');
  check(!isSafeFileName('..'), '".." is refused');
  check(!isSafeFileName('../../etc/passwd'), 'a traversal path is refused');
  check(!isSafeFileName('a\\b.CR2'), 'a backslash is refused');
  check(!isSafeFileName('a\u0000b.CR2'), 'a NUL byte is refused');
  check(!isSafeFileName('a\nb.CR2'), 'a control character is refused');
  check(!isSafeFileName('x'.repeat(300)), 'an absurdly long name is refused');
  check(isSourceName('a.CR3') && isSourceName('b.dng') && isSourceName('c.TIF'),
    'the source-extension test accepts RAW and scan formats, case-insensitively');
  check(!isSourceName('notes.txt') && !isSourceName('.DS_Store'),
    'the source-extension test rejects non-images');
  check(!isSourceName('a.CR2.lumiere.json'), 'a sidecar is never treated as a source');
}

// =============================================================================
// 2. Round trip: every v0.6 and v0.7 field
// =============================================================================
{
  const state = loadedState();
  const parent = entryOf({ id: 'p1', editState: state, snapshots: [
    { id: 'snap1', name: 'Warm print', createdAt: 1_690_000_100_000, state },
    {
      id: 'snap2',
      name: 'Cold print',
      createdAt: 1_690_000_200_000,
      state: { ...structuredClone(state), tempK: 5200 },
    },
  ] });
  const variant = entryOf({
    id: 'v1', variantOf: 'p1', addedAt: 1_700_000_500_000, rating: 2, flag: 'none',
    colorLabel: 1, keywords: ['alt'],
    editState: { ...structuredClone(state), exposureEv: -1.25, filmStockId: 'ilford-hp5-400' },
  });
  const sc = buildSidecar('IMG_0001.CR2', 24_014_336, [variant, parent], 1_700_000_900_000);
  check(sc.format === SIDECAR_FORMAT && sc.formatVersion === SIDECAR_FORMAT_VERSION,
    'the sidecar carries its format discriminator and version');
  check(sc.photos.length === 2 && sc.photos[0].id === 'p1',
    'the parent is written first even when the variant is passed first');
  check(sc.photos[1].variantOf === 'p1', 'the variant keeps its link to the parent');
  check(sc.source.name === 'IMG_0001.CR2' && sc.source.sizeBytes === 24_014_336,
    'the sidecar names its source and its size');
  check(sc.writtenAt === new Date(1_700_000_900_000).toISOString(),
    'writtenAt is the ISO form of writtenAtMs');

  const text = serializeSidecar(sc);
  check(text.includes('\n  "format"'), 'the file is indented for reading by a human');
  check(text.endsWith('\n'), 'the file ends with a newline');
  check(JSON.parse(text).photos.length === 2, 'the file is plain JSON any tool can read');

  const back = parseSidecar(text);
  check(back.status === 'ok' && back.sidecar !== null, 'a written sidecar parses back');
  check(back.repairs.length === 0, `a clean sidecar needs no repairs (got ${back.repairs.join('; ')})`);
  const round = back.sidecar!;
  check(round.writtenAtMs === 1_700_000_900_000, 'writtenAtMs survives the round trip');
  check(deepEqual(round.photos, sc.photos), 'every record survives the round trip byte for byte');

  const got = round.photos[0].editState as EditState;
  check(got !== null, 'the develop state survives');
  // Photo-level fields
  check(round.photos[0].rating === 4, 'rating survives');
  check(round.photos[0].flag === 'pick', 'flag survives');
  check(round.photos[0].colorLabel === 3, 'colour label survives');
  check(deepEqual(round.photos[0].keywords, ['iceland', 'basalt']), 'keywords survive');
  check(round.photos[0].capturedAt === 1_690_000_000_000, 'capture date survives');
  check(round.photos[0].width === 5760 && round.photos[0].height === 3840,
    'pixel dimensions survive');
  check(round.photos[0].meta?.camera_model === 'EOS 5D Mark III', 'camera model survives');
  check(round.photos[0].meta?.iso === 400 && round.photos[0].meta?.lens === 'EF 35mm f/2 IS USM',
    'ISO and lens survive (the facets read them)');
  check(round.photos[0].snapshots.length === 2, 'both snapshots survive');
  check(round.photos[0].snapshots[1].state.tempK === 5200,
    "a snapshot's own develop state survives");
  // Geometry / light / colour
  check(got.rotateDeg === -1.5 && got.orient === 90 && got.flipH === true,
    'geometry survives');
  check(deepEqual(got.crop, { x: 0.05, y: 0.1, w: 0.8, h: 0.7 }), 'crop survives');
  check(got.exposureEv === 0.75 && got.contrast === 12 && got.highlights === -30
    && got.shadows === 22 && got.whites === 5 && got.blacks === -8, 'tone survives');
  check(got.tempK === 7200 && got.tint === -6, 'white balance survives');
  check(got.vibrance === 14 && got.saturation === -3, 'vibrance and saturation survive');
  check(got.curve.luma.length === 3 && got.curve.luma[1].y === 0.55, 'the tone curve survives');
  check(got.curve.b[0].y === 0.01, 'per-channel curves survive');
  // Film
  check(got.filmStockId === 'kodak-portra-400' && got.filmStrength === 0.85
    && got.filmFormat === '120', 'film stock, strength and format survive');
  check(got.grainAmount === 1.3 && got.grainSizeUm === 12.5 && got.grainSeed === 42424242
    && got.halation === 1.4, 'grain and halation survive');
  check(got.expiryYears === 7 && got.expiryStorage === 'hot', 'expiry survives');
  check(got.process.developer === 'rodinal-1+50' && got.process.pushStops === 1.5
    && got.process.tempC === 24 && got.process.agitation === 'reduced'
    && got.process.crossProcess === 'e6-in-c41' && got.process.bleachBypass === 0.4,
  'the whole development process survives');
  check(deepEqual(got.bwMixer, { r: 0.3, g: 0.5, b: 0.2 }), 'the B&W mixer survives');
  // Scan
  check(got.scan?.sourceType === 'flatbed' && got.scan?.stockId === 'kodak-gold-200'
    && got.scan?.normalizeRange === true && got.scan?.exposureEv === -1.25
    && got.scan?.contrast === 18, 'the scan block survives');
  check(deepEqual(got.scan?.baseRect, { x: 0.01, y: 0.02, w: 0.05, h: 0.9 }),
    'the scanned film-base rectangle survives');
  // v0.6 printing room
  check(got.masks.length === 4, 'all four masks survive');
  check(got.masks[0].shape.kind === 'linear' && got.masks[0].amount === 0.8
    && got.masks[0].adjust.paperGrade === 3, 'a linear mask and its local grade survive');
  check(got.masks[1].shape.kind === 'brush'
    && (got.masks[1].shape as { strokes: { points: unknown[] }[] }).strokes[0].points.length === 3,
  'a brush mask keeps its stroke points');
  check(got.masks[2].shape.kind === 'luminosity' && got.masks[2].enabled === false
    && got.masks[2].combine === 'intersect', 'a disabled luminosity mask survives');
  check(got.masks[3].shape.kind === 'radial'
    && (got.masks[3].shape as { inside: boolean }).inside === false,
  'a radial mask keeps its inside/outside sense');
  check(got.paper?.stock === 'kodak-polymax-fb' && got.paper?.grade === 3.5
    && got.paper?.toner === 'selenium' && got.paper?.tonerB === 'sepia'
    && got.paper?.split === 0.4 && got.paper?.dryDown === true,
  'the paper, both toners and the split survive');
  check(got.spots.length === 2 && got.spots[0].radius === 0.012 && got.spots[1].heal === false,
    'spot records survive');
  // v0.7 blocks, field by field
  check(got.detail.captureAmount === 45 && got.detail.captureRadiusPx === 1.4
    && got.detail.noiseLuma === 22 && got.detail.noiseChroma === 60
    && got.detail.outputAmount === 70 && got.detail.outputRadiusMm === 0.18
    && got.detail.printLongEdgeMm === 420, 'all seven detail fields survive');
  check(got.lens.useProfile === false && got.lens.vignette === -35
    && got.lens.distortion === 22 && got.lens.chromaRed === -8
    && got.lens.chromaBlue === 14 && got.lens.defringe === 55,
  'all six lens fields survive');
  check(got.perspective.vertical === -18 && got.perspective.horizontal === 6
    && got.perspective.rotate === 2.5 && got.perspective.aspect === -12
    && got.perspective.scale === 108 && got.perspective.autoLevel === true,
  'all six perspective fields survive');
  check(deepEqual(got.color.shadows, { r: -12, g: 4, b: 18, luma: -3 })
    && deepEqual(got.color.midtones, { r: 6, g: -2, b: -8, luma: 5 })
    && deepEqual(got.color.highlights, { r: 14, g: 2, b: -16, luma: -7 }),
  'all three colour wheels survive');
  check(got.color.filtrationY === 35 && got.color.filtrationM === 80
    && got.color.filtrationC === 12 && got.color.useFiltration === true,
  'the enlarger filtration survives');
  check(got.color.hsl.length === 8 && got.color.hsl[6].hue === 22
    && got.color.hsl[7].lum === -1, 'all eight HSL ranges survive');
  check(got.proof.enabled === true && got.proof.space === 'fogra39-cmyk'
    && got.proof.intent === 'perceptual' && got.proof.gamutWarning === true
    && got.proof.simulatePaper === true, 'all five proofing fields survive');
  check(got.watermark.enabled === true && got.watermark.text === 'lumiere'
    && got.watermark.imageDataUrl === 'data:image/png;base64,iVBORw0KGgo='
    && got.watermark.corner === 'tl' && got.watermark.opacity === 0.42
    && got.watermark.scalePct === 18 && got.watermark.marginPct === 7
    && got.watermark.color === '#ff8800', 'all eight watermark fields survive');
  check(got.rebate.enabled === true && got.rebate.style === 'sprocket'
    && got.rebate.markings === false && got.rebate.widthPct === 6
    && got.rebate.frameNumber === 27, 'all five rebate fields survive');
  check(got.reciprocity.enabled === true && got.reciprocity.seconds === 30,
    'reciprocity survives');
  check(got.vignetteAmount === -25 && got.vignetteMidpoint === 40
    && got.vignetteRoundness === 15 && got.vignetteFeather === 70,
  'the optical vignette survives');

  // The canonical null: a default state is written as null, and comes back as
  // "no edits" rather than as a block of defaults.
  const plain = buildSidecar('a.CR2', 10, [entryOf({ editState: null })], 1);
  check(plain.photos[0].editState === null, 'an unedited photograph writes editState: null');
  const dflt = buildSidecar('a.CR2', 10,
    [entryOf({ editState: structuredClone(DEFAULT_EDIT_STATE) })], 1);
  check(dflt.photos[0].editState === null,
    'a develop state equal to the default is written as null, not as a block of defaults');
  check(sidecarPayloadJson(plain) === sidecarPayloadJson(dflt),
    'the two forms of "no edits" produce identical payloads');
  check(sidecarPayloadJson(buildSidecar('a.CR2', 10, [entryOf({ editState: null })], 1))
    === sidecarPayloadJson(buildSidecar('a.CR2', 10, [entryOf({ editState: null })], 999_999)),
  'the payload comparison ignores the timestamps (so an unchanged file is not rewritten)');
}

// =============================================================================
// 3. Corrupt, partial and hostile input
// =============================================================================
{
  check(parseSidecar('').status === 'not-json', 'an empty file is not JSON');
  check(parseSidecar('{"format":').status === 'not-json', 'a truncated file is not JSON');
  check(parseSidecar('[]').status === 'not-a-sidecar', 'a JSON array is not a sidecar');
  check(parseSidecar('{}').status === 'not-a-sidecar', 'an object without format is not a sidecar');
  check(parseSidecar('{"format":"something-else"}').status === 'not-a-sidecar',
    "another tool's JSON is refused rather than misread");
  check(parseSidecar('null').status === 'not-a-sidecar', 'JSON null is not a sidecar');
  check(parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 99, photos: [],
  })).status === 'too-new', 'a newer formatVersion is refused, never half-read');
  check(parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 99, photos: [],
  })).sidecar === null, 'a refused newer sidecar yields no data at all');

  const noVersion = parseSidecar(JSON.stringify({ format: SIDECAR_FORMAT, photos: [] }));
  check(noVersion.status === 'ok' && noVersion.sidecar?.formatVersion === 1,
    'a missing formatVersion is read as 1');
  check(noVersion.repairs.some((r) => r.includes('formatVersion')),
    'the missing formatVersion is reported as a repair');
  check(noVersion.repairs.some((r) => r.includes('source')),
    'a missing source block is reported as a repair');

  const notArray = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 1, photos: 'nope',
  }));
  check(notArray.status === 'ok' && notArray.sidecar?.photos.length === 0,
    'photos that is not an array reads as empty rather than failing');

  const mixed = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT,
    formatVersion: 1,
    writtenAtMs: 5000,
    source: { name: 'IMG.CR2', sizeBytes: 100 },
    photos: [
      42,
      null,
      { id: 'good', rating: 3, flag: 'pick', colorLabel: 2, keywords: ['a', 'a', 7] },
      { id: 'bad-state', editState: 'not an object' },
    ],
  }));
  check(mixed.status === 'ok', 'a file with some broken records still parses');
  check(mixed.sidecar!.photos.length === 2, 'the two unusable records are dropped, the rest kept');
  check(mixed.sidecar!.photos[0].rating === 3 && mixed.sidecar!.photos[0].flag === 'pick',
    'the good record keeps its values');
  check(deepEqual(mixed.sidecar!.photos[0].keywords, ['a']),
    'duplicate and non-string keywords are cleaned');
  check(mixed.repairs.length >= 2, 'every drop is reported as a repair');

  const nanState = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT,
    formatVersion: 1,
    source: { name: 'IMG.CR2' },
    photos: [{
      id: 'x',
      editState: {
        exposureEv: 'huge', contrast: null, tempK: 1e9, grainSeed: -5,
        curve: { luma: [{ x: 0.5, y: 0.5 }] },
        masks: 'nope', spots: { not: 'an array' }, paper: [],
        detail: { captureAmount: 1e9, captureRadiusPx: -3 },
        color: { hsl: [{ hue: 'x' }] },
        watermark: { imageDataUrl: 'javascript:alert(1)', color: 'red; drop table' },
        reciprocity: { seconds: -4 },
      },
    }],
  }));
  const s = nanState.sidecar!.photos[0].editState!;
  check(nanState.status === 'ok', 'an ill-typed develop state does not fail the parse');
  check(s.exposureEv === 0 && s.contrast === 0, 'ill-typed numbers fall back to the default');
  check(s.tempK === 12000, 'an out-of-range number is clamped to the contract range');
  check(s.grainSeed === 0, 'a negative seed clamps to zero');
  check(s.curve.luma.length === 2, 'a one-point curve is rejected and the identity kept');
  check(s.masks.length === 0 && s.spots.length === 0 && s.paper === null,
    'ill-typed masks, spots and paper degrade to empty rather than throwing');
  check(s.detail.captureAmount === 100 && s.detail.captureRadiusPx === 0.4,
    'detail values are clamped to their contract ranges');
  check(s.color.hsl.length === 8 && s.color.hsl[0].hue === 0,
    'a short HSL array is padded to the eight ranges the shader indexes');
  check(s.watermark.imageDataUrl === null,
    'a non-image data URL in the watermark is refused (it reaches an image element)');
  check(s.watermark.color === '#ffffff', 'a non-hex watermark colour falls back to the default');
  check(s.reciprocity.seconds === null, 'a non-positive exposure time is refused');

  const hostileUrl = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 1, source: { name: 'a.CR2' },
    photos: [{
      id: 'x',
      editState: { exposureEv: 1, watermark: { enabled: true, imageDataUrl: 'https://example.com/x.png' } },
    }],
  }));
  check(hostileUrl.sidecar!.photos[0].editState!.watermark.imageDataUrl === null,
    'a remote URL in the watermark is refused (the app makes no network calls)');
  check(hostileUrl.sidecar!.photos[0].editState!.exposureEv === 1,
    'and the rest of that develop state is kept');
  const bigUrl = `data:image/png;base64,${'A'.repeat(5 * 1024 * 1024)}`;
  const bigParse = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 1, source: { name: 'a.CR2' },
    photos: [{ id: 'x', editState: { exposureEv: 1, watermark: { imageDataUrl: bigUrl } } }],
  }));
  check(bigParse.sidecar!.photos[0].editState!.watermark.imageDataUrl === null,
    'an oversized data URL is refused');

  const proto = parseSidecar('{"format":"lumiere-sidecar","formatVersion":1,'
    + '"__proto__":{"polluted":true},"photos":[{"id":"a","__proto__":{"polluted":true}}]}');
  check(proto.status === 'ok', 'a prototype-pollution payload parses as ordinary data');
  check(({} as Record<string, unknown>).polluted === undefined,
    'a prototype-pollution payload does not pollute Object.prototype');

  const many = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 1, source: { name: 'a.CR2' },
    photos: Array.from({ length: 500 }, (_v, i) => ({ id: `p${i}` })),
  }));
  check(many.sidecar!.photos.length === 64, 'the record count is capped at 64');
  check(many.repairs.some((r) => r.includes('64')), 'the cap is reported as a repair');

  const hostileBrush = (strokeCount: number, pointCount: number): { strokes: { points: unknown[] }[] } => {
    const parsed = parseSidecar(JSON.stringify({
      format: SIDECAR_FORMAT, formatVersion: 1, source: { name: 'a.CR2' },
      photos: [{
        id: 'x',
        editState: {
          masks: [{
            id: 'm',
            shape: {
              kind: 'brush',
              strokes: Array.from({ length: strokeCount }, () => ({
                points: Array.from({ length: pointCount }, (_v, i) => ({ x: (i % 100) / 100, y: 0.5 })),
              })),
            },
          }],
        },
      }],
    }));
    return parsed.sidecar!.photos[0].editState!.masks[0].shape as { strokes: { points: unknown[] }[] };
  };
  check(hostileBrush(1000, 4).strokes.length === 256, 'a hostile stroke count is capped at 256');
  check(hostileBrush(1, 9000).strokes[0].points.length === 4096,
    'a hostile point count is capped at 4096');
  const manyMasks = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 1, source: { name: 'a.CR2' },
    photos: [{
      id: 'x',
      editState: {
        masks: Array.from({ length: 40 }, (_v, i) => ({
          id: `m${i}`, shape: { kind: 'radial', cx: 0.5, cy: 0.5 },
        })),
      },
    }],
  }));
  check(manyMasks.sidecar!.photos[0].editState!.masks.length === 8,
    'a hostile mask count is capped at the panel limit of 8');

  const traversal = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 1,
    source: { name: '../../../etc/passwd' }, photos: [],
  }), 'fallback.CR2');
  check(traversal.sidecar!.source.name === 'fallback.CR2',
    'a traversal path in source.name is ignored in favour of the real filename');
  check(traversal.repairs.some((r) => r.includes('plain filename')),
    'the unsafe source name is reported');

  const dangling = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 1, source: { name: 'a.CR2' },
    photos: [{ id: 'a' }, { id: 'b', variantOf: 'somewhere-else' }],
  }));
  check(dangling.sidecar!.photos[1].variantOf === null,
    'a variant link pointing outside the file is cleared');

  const noDate = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 1, source: { name: 'a.CR2' }, photos: [],
  }));
  check(noDate.sidecar!.writtenAtMs === 0,
    'a sidecar with no timestamp reads as 0, so it can never outrank the catalog');
  const isoOnly = parseSidecar(JSON.stringify({
    format: SIDECAR_FORMAT, formatVersion: 1, writtenAt: '2026-01-02T03:04:05.000Z',
    source: { name: 'a.CR2' }, photos: [],
  }));
  check(isoOnly.sidecar!.writtenAtMs === Date.parse('2026-01-02T03:04:05.000Z'),
    'a hand-edited file with only the readable date still orders correctly');
  check(parseSidecar(`{"format":"lumiere-sidecar","x":"${'y'.repeat(70 * 1024 * 1024)}"}`)
    .status === 'too-large', 'a file beyond the size cap is refused before parsing');
}

// =============================================================================
// 4. The conflict rule, in both directions
// =============================================================================
{
  const id = resolveConflict({
    identical: true, sidecarWrittenAtMs: 0, syncedAtMs: null, catalogHasWork: true,
  });
  check(id.winner === 'identical' && !id.conflicted,
    'identical content is not a conflict at all');

  const newer = resolveConflict({
    identical: false, sidecarWrittenAtMs: 2000, syncedAtMs: 1000, catalogHasWork: true,
  });
  check(newer.winner === 'sidecar' && newer.reason === 'sidecar-newer' && !newer.conflicted,
    'a sidecar written after the last sync wins: the folder came back from elsewhere');

  const older = resolveConflict({
    identical: false, sidecarWrittenAtMs: 500, syncedAtMs: 1000, catalogHasWork: true,
  });
  check(older.winner === 'catalog' && older.reason === 'sidecar-not-newer',
    'a stale sidecar never overwrites newer catalog work');

  const tie = resolveConflict({
    identical: false, sidecarWrittenAtMs: 1000, syncedAtMs: 1000, catalogHasWork: true,
  });
  check(tie.winner === 'catalog' && tie.reason === 'sidecar-not-newer',
    'a tie goes to the catalog: equal timestamps carry no new outside information');

  const empty = resolveConflict({
    identical: false, sidecarWrittenAtMs: 0, syncedAtMs: null, catalogHasWork: false,
  });
  check(empty.winner === 'sidecar' && empty.reason === 'catalog-empty' && !empty.conflicted,
    'with no sync mark and nothing in the catalog, the sidecar wins (nothing to lose)');

  const unordered = resolveConflict({
    identical: false, sidecarWrittenAtMs: 9e12, syncedAtMs: null, catalogHasWork: true,
  });
  check(unordered.winner === 'catalog' && unordered.reason === 'unordered-catalog-has-work',
    'with no sync mark and work on both sides, the catalog is kept');
  check(unordered.conflicted,
    'that case is reported as a real conflict rather than presented as a clean merge');

  check(!recordHasWork(recordFromEntry(entryOf({
    rating: 0, flag: 'none', colorLabel: 0, keywords: [], editState: null, snapshots: [],
  }))), 'an untouched record carries no work');
  check(recordHasWork(recordFromEntry(entryOf({
    rating: 1, flag: 'none', colorLabel: 0, keywords: [], editState: null, snapshots: [],
  }))), 'a rating counts as work');
  check(recordHasWork(recordFromEntry(entryOf({
    rating: 0, flag: 'reject', colorLabel: 0, keywords: [], editState: null, snapshots: [],
  }))), 'a flag counts as work');
  check(recordHasWork(recordFromEntry(entryOf({
    rating: 0, flag: 'none', colorLabel: 5, keywords: [], editState: null, snapshots: [],
  }))), 'a colour label counts as work');
  check(recordHasWork(recordFromEntry(entryOf({
    rating: 0, flag: 'none', colorLabel: 0, keywords: ['x'], editState: null, snapshots: [],
  }))), 'a keyword counts as work');
  check(recordHasWork(recordFromEntry(entryOf({
    rating: 0, flag: 'none', colorLabel: 0, keywords: [], editState: loadedState(), snapshots: [],
  }))), 'a develop state counts as work');
  check(!recordHasWork(recordFromEntry(entryOf({
    rating: 0, flag: 'none', colorLabel: 0, keywords: [], snapshots: [],
    editState: structuredClone(DEFAULT_EDIT_STATE),
  }))), 'a develop state equal to the default is not work');
}

// =============================================================================
// 5. The filesystem layer
// =============================================================================
{
  const dir = new FakeDir();
  const sc = buildSidecar('IMG_0001.CR2', 100, [entryOf({ editState: loadedState() })], 1000);

  const res = await writeSidecar(dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2', sc);
  check(res.status === 'written', 'a sidecar writes into a writable folder');
  check(res.fileName === 'IMG_0001.CR2.lumiere.json', 'the written name is the sidecar name');
  check(res.bytes > 0 && dir.sidecarText('IMG_0001.CR2')!.length === res.bytes,
    `the reported byte count matches the file (${res.bytes} bytes)`);

  const read = await readSidecar(dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2');
  check(read.status === 'ok' && read.sidecar !== null, 'the written sidecar reads back');
  check(sidecarPayloadJson(read.sidecar!) === sidecarPayloadJson(sc),
    'the payload read back is identical to the one written');

  const again = await writeSidecar(
    dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2', sc,
    { previousPayload: sidecarPayloadJson(read.sidecar!), currentPayload: sidecarPayloadJson(sc) },
  );
  check(again.status === 'unchanged', 'an identical sidecar is not rewritten');
  check(dir.files.get('IMG_0001.CR2.lumiere.json')!.writes === 1,
    'the file on disk was touched exactly once');

  const missing = await readSidecar(dir as unknown as import('./fs').DirHandleLike, 'OTHER.CR2');
  check(missing.status === 'absent' && missing.sidecar === null,
    'a photograph with no sidecar reads as absent, not as an error');

  const junk = new FakeDir();
  junk.setSidecarText('IMG.CR2', 'this is not json at all');
  const junkRead = await readSidecar(junk as unknown as import('./fs').DirHandleLike, 'IMG.CR2');
  check(junkRead.status === 'not-json', 'a garbage file next to the RAW is reported, not thrown');

  const ro = new FakeDir('ro', { readOnly: true });
  const roRes = await writeSidecar(ro as unknown as import('./fs').DirHandleLike, 'IMG.CR2', sc);
  check(roRes.status === 'read-only', 'a read-only folder is reported as read-only');
  check(typeof roRes.error === 'string' && roRes.error.length > 0,
    'the read-only failure carries the underlying message');

  const denied = new FakeDir('denied', { denyAccess: true });
  const denRes = await writeSidecar(denied as unknown as import('./fs').DirHandleLike, 'IMG.CR2', sc);
  check(denRes.status === 'permission-denied', 'a refused folder is reported as permission-denied');
  const denRead = await readSidecar(denied as unknown as import('./fs').DirHandleLike, 'IMG.CR2');
  check(denRead.status === 'permission-denied', 'a refused read is reported the same way');

  const noApi = new FakeDir('noapi', { noWriteApi: true });
  const noApiRes = await writeSidecar(noApi as unknown as import('./fs').DirHandleLike, 'IMG.CR2', sc);
  check(noApiRes.status === 'unsupported',
    'a browser without the write API is reported as unsupported, not as a failure');

  const none = await writeSidecar(null, 'IMG.CR2', sc);
  check(none.status === 'no-directory',
    'a photograph added through the file picker has nowhere to write, and says so');
  check(!canWrite(null) && canWrite(dir as unknown as import('./fs').DirHandleLike),
    'canWrite distinguishes a directory handle from nothing');

  const unsafe = await writeSidecar(
    dir as unknown as import('./fs').DirHandleLike, '../escape.CR2', sc,
  );
  check(unsafe.status === 'failed' && !dir.files.has('../escape.CR2.lumiere.json'),
    'an unsafe source name is refused before any file is created');

  check(await ensurePermission(dir as never, 'readwrite') === 'granted',
    'a granted folder reports granted');
  check(await ensurePermission(new FakeDir('d', { permission: 'denied' }) as never, 'readwrite')
    === 'denied', 'a refused folder reports denied');
  check(await ensurePermission({} as never, 'readwrite') === 'unknown',
    'a handle with no permission API reports unknown rather than guessing');

  check(await removeSidecar(dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2')
    === 'removed', 'a sidecar can be removed explicitly');
  check(!dir.files.has('IMG_0001.CR2.lumiere.json'), 'the removed sidecar is gone');
  check(await removeSidecar(dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2')
    === 'absent', 'removing a missing sidecar is not an error');
}

// =============================================================================
// 5b. Scanning a folder
// =============================================================================
{
  const root = new FakeDir('roll');
  root.addSource('A.CR2', 100);
  root.addSource('B.NEF', 200);
  root.addText('A.CR2.lumiere.json', '{}');
  root.addText('notes.txt', 'hello');
  root.addText('GONE.CR2.lumiere.json', '{}');
  const sub = root.addDir('day2');
  sub.addSource('C.dng', 300);
  sub.addText('C.dng.lumiere.json', '{}');
  // Same filename in a second folder: pairing must stay per directory.
  sub.addSource('A.CR2', 400);
  sub.addText('A.CR2.lumiere.json', '{"nested":true}');

  const scan = await scanFolder(root as unknown as import('./fs').DirHandleLike);
  check(scan.sources.length === 4, `the scan found the four source files (got ${scan.sources.length})`);
  check(!scan.sources.some((s) => s.name === 'notes.txt'), 'a text file is not a source');
  check(!scan.sources.some((s) => isSidecarName(s.name)), 'a sidecar is never listed as a source');
  check(scan.sidecars.size === 4, 'the scan found the four sidecars');
  check(scan.orphanSidecars.length === 1 && scan.orphanSidecars[0].name === 'GONE.CR2.lumiere.json',
    'a sidecar whose RAW is missing is reported as an orphan');
  const rootA = scan.sources.find((s) => s.name === 'A.CR2' && s.dir === '');
  const subA = scan.sources.find((s) => s.name === 'A.CR2' && s.dir === 'day2');
  check(rootA?.size === 100 && subA?.size === 400,
    'the same filename in two folders stays two different files');
  check(scan.sidecars.get(scanKey('day2', 'A.CR2'))?.dir === 'day2',
    'pairing is per directory, so nested folders never cross-contaminate');

  const bounded = await scanFolder(root as unknown as import('./fs').DirHandleLike, { maxDepth: 0 });
  check(bounded.sources.length === 2, 'maxDepth bounds the walk');
  const capped = await scanFolder(root as unknown as import('./fs').DirHandleLike, { maxFiles: 2 });
  check(capped.truncated, 'a file cap reports truncation rather than walking a whole disk');
}

// =============================================================================
// 6. End to end through the real catalog store
// =============================================================================

/** A folder of three RAWs, plus the catalog built from it. */
async function seedCatalog(): Promise<{
  dir: FakeDir; store: ReturnType<typeof createCatalog>; deps: SidecarCatalogDeps;
  entries: PhotoEntry[];
}> {
  const dir = new FakeDir('roll-01');
  dir.addSource('IMG_0001.CR2', 1000);
  dir.addSource('IMG_0002.CR2', 2000);
  dir.addSource('IMG_0003.CR2', 3000);
  const store = createCatalog();
  await store.init();
  const deps: SidecarCatalogDeps = store;
  const scan = await scanFolder(dir as unknown as import('./fs').DirHandleLike);
  const entries = await store.addHandles(scan.sources.map((s) => s.handle));
  return { dir, store, deps, entries };
}

{
  freshWorld();
  const { dir, store, deps, entries } = await seedCatalog();
  check(entries.length === 3, 'the three RAWs were added to the catalog');
  check((deps as unknown) === (store as unknown),
    'the real CatalogStore satisfies SidecarCatalogDeps with no contract additions');

  // Do some real work on them.
  const state = loadedState();
  await store.update(entries[0].id, {
    rating: 5, flag: 'pick', colorLabel: 2, keywords: ['iceland', 'basalt'],
    editState: state, capturedAt: 1_690_000_000_000, width: 5760, height: 3840,
    meta: {
      camera_make: 'Canon', camera_model: 'EOS 5D Mark III', iso: 400,
      exposure_time_s: 0.008, f_number: 4, focal_mm: 35,
      lens: 'EF 35mm f/2 IS USM', captured_at: '2023-07-22T09:00:00Z',
    },
  });
  await store.update(entries[1].id, { rating: 2, flag: 'reject' });
  await store.saveSnapshot(entries[0].id, 'Warm print');
  await store.update(entries[0].id, { editState: { ...state, tempK: 5100 } });
  await store.saveSnapshot(entries[0].id, 'Cold print');
  await store.update(entries[0].id, { editState: state });
  const variant = await store.createVariant(entries[0].id, false);
  await store.update(variant.id, { rating: 3, editState: { ...state, exposureEv: -1.5 } });

  // v0.7 persistence: the develop state survives the catalog itself.
  const stored = (await store.get(entries[0].id))!;
  check(stored.editState?.detail.captureAmount === 45
    && stored.editState?.watermark.text === 'lumiere'
    && stored.editState?.rebate.frameNumber === 27
    && stored.editState?.reciprocity.seconds === 30,
  'the v0.7 blocks survive a catalog write (they were dropped before this change)');
  check(stored.snapshots.length === 2, 'both snapshots are in the catalog');

  const wrote = await writeCatalogSidecars(deps, dir as unknown as import('./fs').DirHandleLike);
  check(wrote.mode === 'auto', "the default mode is 'auto' (write when the folder is writable)");
  check(wrote.written === 3, `one sidecar per source file was written (got ${wrote.written})`);
  check(dir.files.has('IMG_0001.CR2.lumiere.json')
    && dir.files.has('IMG_0002.CR2.lumiere.json')
    && dir.files.has('IMG_0003.CR2.lumiere.json'),
  'the sidecars sit next to the RAWs, named after them');
  const onDisk = parseSidecar(dir.sidecarText('IMG_0001.CR2')!);
  check(onDisk.status === 'ok' && onDisk.sidecar!.photos.length === 2,
    'the edited frame and its variant share one sidecar');
  check(onDisk.sidecar!.photos[0].snapshots.length === 2,
    'the snapshots are in the file');

  const rerun = await writeCatalogSidecars(deps, dir as unknown as import('./fs').DirHandleLike);
  check(rerun.unchanged === 3 && rerun.written === 0,
    'writing again with nothing changed rewrites no file at all');

  // ---- the rebuild: a brand new world, the folder is all that is left ------
  freshWorld();
  const store2 = createCatalog();
  await store2.init();
  const deps2: SidecarCatalogDeps = store2;
  check((await store2.count()) === 0, 'the rebuilt catalog starts empty');

  const report = await rebuildCatalogFromFolder(
    deps2, dir as unknown as import('./fs').DirHandleLike,
  );
  check(report.sourcesFound === 3, 'the rebuild found the three RAWs');
  check(report.photosAdded === 3, 'the rebuild added three photographs');
  check(report.sidecarsFound === 3, 'the rebuild read three sidecars');
  check(report.variantsCreated === 1, 'the variant that existed only on disk was recreated');
  check(report.snapshotsRestored === 2, 'both snapshots were restored');
  check(report.conflicts.length === 0, 'rebuilding into an empty catalog conflicts with nothing');
  check(report.repairs.length === 0, 'a catalog written by this build needs no repairs');
  check(report.orphanSidecars.length === 0, 'no orphan sidecars in the folder');

  const rebuilt = await store2.list('name', false, ALL);
  check(rebuilt.length === 4, `the rebuilt catalog holds four entries (got ${rebuilt.length})`);
  const first = rebuilt.find((e) => e.name === 'IMG_0001.CR2' && e.variantOf === null)!;
  check(first !== undefined, 'the parent frame is back');
  check(first.rating === 5 && first.flag === 'pick' && first.colorLabel === 2,
    'rating, flag and colour label were rebuilt from the file alone');
  check(deepEqual(first.keywords, ['iceland', 'basalt']), 'keywords were rebuilt');
  check(first.capturedAt === 1_690_000_000_000, 'the capture date was rebuilt');
  check(first.meta?.camera_model === 'EOS 5D Mark III' && first.meta?.iso === 400,
    'the EXIF the facets need was rebuilt');
  check(first.width === 5760 && first.height === 3840, 'the pixel dimensions were rebuilt');
  check(deepEqual(first.editState, state),
    'the develop state was rebuilt EXACTLY, every v0.6 and v0.7 field included');
  check(first.snapshots.length === 2, 'both snapshots were rebuilt');
  check(first.snapshots[0].name === 'Warm print' && first.snapshots[1].name === 'Cold print',
    'the snapshots kept their names and order');
  check(first.snapshots[1].state.tempK === 5100, "a snapshot's own state was rebuilt");
  const reVariant = rebuilt.find((e) => e.variantOf !== null)!;
  check(reVariant !== undefined && reVariant.variantOf === first.id,
    'the variant is a variant of the rebuilt parent');
  check(reVariant.rating === 3 && reVariant.editState?.exposureEv === -1.5,
    "the variant's own develop state was rebuilt");
  const second = rebuilt.find((e) => e.name === 'IMG_0002.CR2')!;
  check(second.rating === 2 && second.flag === 'reject', 'the second frame was rebuilt');
  const third = rebuilt.find((e) => e.name === 'IMG_0003.CR2')!;
  check(third.rating === 0 && third.editState === null,
    'an untouched frame comes back untouched');

  // ---- idempotence ---------------------------------------------------------
  const again2 = await rebuildCatalogFromFolder(
    deps2, dir as unknown as import('./fs').DirHandleLike,
  );
  check(again2.photosAdded === 0, 'rebuilding the same folder adds no duplicate photographs');
  check(again2.variantsCreated === 0, 'rebuilding the same folder creates no duplicate variants');
  check(again2.snapshotsRestored === 0, 'rebuilding the same folder duplicates no snapshots');
  check(again2.photosIdentical === 4,
    `the second rebuild finds all four records identical (got ${again2.photosIdentical})`);
  check((await store2.list('name', false, ALL)).length === 4,
    'the catalog is unchanged after a second rebuild');
}

// =============================================================================
// 7. The conflict rule against the real store, both directions
// =============================================================================
{
  freshWorld();
  const { dir, store, deps, entries } = await seedCatalog();
  await store.update(entries[0].id, { rating: 1 });
  await writeCatalogSidecars(deps, dir as unknown as import('./fs').DirHandleLike);
  const marks = await loadSyncMarks(deps);
  check(syncedAt(marks, entries[0].id) !== null,
    'writing a sidecar records the sync mark the conflict rule orders against');

  // Direction A: the file changed elsewhere and is newer -> the sidecar wins.
  const disk = parseSidecar(dir.sidecarText('IMG_0001.CR2')!).sidecar!;
  disk.photos[0].rating = 5;
  disk.photos[0].keywords = ['from-the-other-machine'];
  disk.writtenAtMs += 60_000;
  disk.writtenAt = new Date(disk.writtenAtMs).toISOString();
  dir.setSidecarText('IMG_0001.CR2', serializeSidecar(disk));
  const now1 = await store.list('name', false, ALL);
  const applyA = await applySidecarsFromDirectory(
    deps, dir as unknown as import('./fs').DirHandleLike, now1,
  );
  check(applyA.photosUpdated === 1, 'exactly the changed record was applied');
  check(applyA.conflicts.length === 0, 'an ordered change is not reported as a conflict');
  const afterA = (await store.get(entries[0].id))!;
  check(afterA.rating === 5 && deepEqual(afterA.keywords, ['from-the-other-machine']),
    'a sidecar written after the last sync wins over the catalog');

  // Direction B: the catalog changed, the file on disk is stale -> catalog wins.
  await store.update(entries[0].id, { rating: 3, keywords: ['mine'] });
  const now2 = await store.list('name', false, ALL);
  const applyB = await applySidecarsFromDirectory(
    deps, dir as unknown as import('./fs').DirHandleLike, now2,
  );
  check(applyB.photosUpdated === 0, 'a stale sidecar applies nothing');
  check(applyB.photosKept === 1, 'the catalog record was kept');
  const afterB = (await store.get(entries[0].id))!;
  check(afterB.rating === 3 && deepEqual(afterB.keywords, ['mine']),
    'newer catalog work is never overwritten by an older sidecar');

  // And writing again pushes the catalog's version back out to disk.
  const push = await writeSidecarsFor(
    deps, dir as unknown as import('./fs').DirHandleLike, now2,
  );
  check(push.written === 1 && push.unchanged === 2,
    'only the frame that changed is rewritten');
  check(parseSidecar(dir.sidecarText('IMG_0001.CR2')!).sidecar!.photos[0].rating === 3,
    'the catalog version reached the file');

  // Direction C: no sync mark at all, and both sides carry work.
  const dirC = new FakeDir('roll-c');
  dirC.addSource('IMG_9000.CR2', 500);
  const scanC = await scanFolder(dirC as unknown as import('./fs').DirHandleLike);
  const [cEntry] = await store.addHandles(scanC.sources.map((s) => s.handle));
  await store.update(cEntry.id, { rating: 4, keywords: ['catalog-side'] });
  const foreign = buildSidecar('IMG_9000.CR2', 500, [
    entryOf({ id: 'foreign', name: 'IMG_9000.CR2', rating: 1, keywords: ['file-side'], flag: 'none', colorLabel: 0 }),
  ], 9_000_000_000_000);
  dirC.setSidecarText('IMG_9000.CR2', serializeSidecar(foreign));
  const applyC = await applySidecarsFromDirectory(
    deps, dirC as unknown as import('./fs').DirHandleLike, [(await store.get(cEntry.id))!],
  );
  check(applyC.conflicts.length === 1 && applyC.conflicts[0].reason === 'unordered-catalog-has-work',
    'an unorderable disagreement is reported as a real conflict');
  check((await store.get(cEntry.id))!.rating === 4,
    'and the catalog keeps its work rather than the app guessing');

  // Direction D: no sync mark, and the catalog record is untouched.
  const dirD = new FakeDir('roll-d');
  dirD.addSource('IMG_9100.CR2', 600);
  const scanD = await scanFolder(dirD as unknown as import('./fs').DirHandleLike);
  const [dEntry] = await store.addHandles(scanD.sources.map((s) => s.handle));
  const gift = buildSidecar('IMG_9100.CR2', 600, [
    entryOf({
      id: 'gift', name: 'IMG_9100.CR2', rating: 5, flag: 'pick', colorLabel: 4,
      keywords: ['brought-along'], editState: loadedState(), snapshots: [],
    }),
  ], 8_000_000_000_000);
  dirD.setSidecarText('IMG_9100.CR2', serializeSidecar(gift));
  await applySidecarsFromDirectory(
    deps, dirD as unknown as import('./fs').DirHandleLike, [(await store.get(dEntry.id))!],
  );
  const afterD = (await store.get(dEntry.id))!;
  check(afterD.rating === 5 && afterD.colorLabel === 4,
    'with nothing to lose, an unordered sidecar is taken');
  check(afterD.editState?.detail.captureAmount === 45,
    'and it brings the whole develop state with it');

  // A catalog spans folders: writing into one of them touches only its files.
  const spread = await writeSidecarsFor(
    deps, dir as unknown as import('./fs').DirHandleLike,
    await store.list('name', false, ALL),
  );
  const strayResults = spread.results.filter(
    (r) => r.sourceName === 'IMG_9000.CR2' || r.sourceName === 'IMG_9100.CR2',
  );
  check(strayResults.length === 2 && strayResults.every((r) => r.status === 'not-in-folder'),
    'a photograph whose file is in another folder is skipped, not scattered as an orphan');
  check(!dir.files.has('IMG_9000.CR2.lumiere.json'),
    'and no sidecar was created for a source file that is not there');

  // A sidecar from a NEWER lumiere is never overwritten by this build.
  const future = JSON.parse(dir.sidecarText('IMG_0002.CR2')!) as Record<string, unknown>;
  future.formatVersion = 99;
  dir.setSidecarText('IMG_0002.CR2', JSON.stringify(future, null, 2));
  const guarded = await writeSidecarsFor(
    deps, dir as unknown as import('./fs').DirHandleLike,
    (await store.list('name', false, ALL)).filter((e) => e.name === 'IMG_0002.CR2'),
  );
  check(guarded.results[0].status === 'refused-newer',
    'a sidecar written by a newer lumiere is refused, not clobbered');
  check((JSON.parse(dir.sidecarText('IMG_0002.CR2')!) as { formatVersion: number })
    .formatVersion === 99, 'and the newer file is still on disk untouched');
  const guardedRead = await applySidecarsFromDirectory(
    deps, dir as unknown as import('./fs').DirHandleLike,
    (await store.list('name', false, ALL)).filter((e) => e.name === 'IMG_0002.CR2'),
  );
  check(guardedRead.sidecarsTooNew === 1,
    'reading a newer sidecar is refused too, rather than half-read');
}

// =============================================================================
// 8. The per-catalog setting, and the sync marks
// =============================================================================
{
  freshWorld();
  const { dir, store, deps } = await seedCatalog();
  check(await getSidecarMode(deps) === 'auto', 'a catalog defaults to auto');

  await setSidecarMode(deps, store.activeCatalogId(), 'off');
  check(await getSidecarMode(deps) === 'off', 'the mode is remembered per catalog');
  const off = await writeCatalogSidecars(deps, dir as unknown as import('./fs').DirHandleLike);
  check(off.written === 0 && off.results.every((r) => r.status === 'disabled'),
    'with the setting off, not one file is written');
  check(dir.files.size === 3, 'and the folder still holds only the three RAWs');

  const other = await store.createCatalog('Second roll');
  await setSidecarMode(deps, other.id, 'always');
  check(await getSidecarMode(deps, other.id) === 'always'
    && await getSidecarMode(deps, store.activeCatalogId()) === 'off',
  'two catalogs hold two different modes');

  await setSidecarMode(deps, store.activeCatalogId(), 'auto');
  const on = await writeCatalogSidecars(deps, dir as unknown as import('./fs').DirHandleLike);
  check(on.written === 3, 'switching the setting back on writes the whole catalog out');

  // The setting and the marks survive a reload, because they live in the
  // catalog database like every other setting.
  const reopened = createCatalog();
  await reopened.init();
  const deps3: SidecarCatalogDeps = reopened;
  check(await getSidecarMode(deps3) === 'auto', 'the mode survives a reload');
  const marks = await loadSyncMarks(deps3);
  check(Object.keys(marks.marks).length === 3, 'the sync marks survive a reload');

  const ids = new Set((await reopened.list('name', false, ALL)).map((e) => e.id));
  const stale = await loadSyncMarks(deps3);
  markSynced(stale, 'a-photo-that-is-gone', 1234);
  await saveSyncMarks(deps3, stale, ids);
  const swept = await loadSyncMarks(deps3);
  check(swept.marks['a-photo-that-is-gone'] === undefined,
    'a mark whose photograph is gone is swept on save');
  check(Object.keys(swept.marks).length === 3, 'the live marks are kept');
  markSynced(swept, [...ids][0], swept.marks[[...ids][0]]);
  check(!swept.dirty, 'marking an unchanged value does not dirty the map');

  // A folder that cannot be written at all: the catalog keeps working.
  const roDir = new FakeDir('read-only-card', { readOnly: true });
  roDir.addSource('IMG_0001.CR2', 1000);
  roDir.addSource('IMG_0002.CR2', 2000);
  roDir.addSource('IMG_0003.CR2', 3000);
  const roRes = await writeCatalogSidecars(deps3, roDir as unknown as import('./fs').DirHandleLike);
  check(roRes.written === 0 && roRes.failed === 0 && roRes.skipped === 3,
    'a read-only folder skips every write and fails nothing');
  check(roRes.results.every((r) => r.status === 'read-only'),
    'and every result says exactly why');
  check((await reopened.count()) === 3, 'the catalog is untouched by a folder it cannot write');
}

// =============================================================================
// The rename: `.photolab.json` sidecars are still read, `.lumiere.json` written
// =============================================================================
//
// A sidecar is the copy of the photographer's work that the catalog does NOT
// own. The bytes inside it did not change when the product was renamed, so
// every path that looks for one looks for both names, and only the current one
// is ever written.
{
  check(LEGACY_SIDECAR_SUFFIX === '.photolab.json',
    'the pre-rename suffix is still known');
  check(LEGACY_SIDECAR_FORMAT === 'photolab-sidecar',
    'the pre-rename discriminator is still known');

  // Naming.
  check(isSidecarName('IMG_0001.CR2.photolab.json'),
    'a pre-rename sidecar is still recognised by name');
  check(isSidecarName('IMG_0001.CR2.PHOTOLAB.JSON'),
    'and case-insensitively, like the current one');
  check(sourceNameFor('IMG_0001.CR2.photolab.json') === 'IMG_0001.CR2',
    'the source name is recovered from a pre-rename sidecar name');
  check(sidecarSuffixOf('a.CR2.photolab.json') === LEGACY_SIDECAR_SUFFIX
    && sidecarSuffixOf('a.CR2.lumiere.json') === SIDECAR_SUFFIX
    && sidecarSuffixOf('a.CR2') === null,
    'sidecarSuffixOf reports which of the two a name uses');
  check(isLegacySidecarName('a.CR2.photolab.json')
    && !isLegacySidecarName('a.CR2.lumiere.json'),
    'only the pre-rename name is reported as legacy');
  check(sidecarFileName('IMG_0001.CR2') === 'IMG_0001.CR2.lumiere.json',
    'writes always use the current suffix');
  check(legacySidecarFileName('IMG_0001.CR2') === 'IMG_0001.CR2.photolab.json',
    'the pre-rename name is still constructible, for finding what is there');
  check(!isSourceName('a.CR2.photolab.json'),
    'a pre-rename sidecar is never mistaken for a negative');

  // Parsing: the old discriminator is accepted and normalised to the new one,
  // so an old file and a new one built from the same catalog compare equal.
  const legacyText = serializeSidecar({
    ...buildSidecar('IMG_0001.CR2', 1234, [], 5_000),
    format: LEGACY_SIDECAR_FORMAT as unknown as typeof SIDECAR_FORMAT,
  });
  const legacyParse = parseSidecar(legacyText);
  check(legacyParse.status === 'ok', 'a pre-rename sidecar parses');
  check(legacyParse.sidecar!.format === SIDECAR_FORMAT,
    'and is normalised to the current discriminator');
  check(sidecarPayloadJson(legacyParse.sidecar!)
    === sidecarPayloadJson(buildSidecar('IMG_0001.CR2', 1234, [], 9_999)),
    'so the rename alone never looks like a content change');
  check(parseSidecar('{"format":"someone-elses-sidecar","formatVersion":1}').status
    === 'not-a-sidecar', 'another application’s file is still refused');
}
{
  // Reading: found under the old name when that is all there is.
  const dir = new FakeDir();
  dir.addSource('IMG_0001.CR2', 1000);
  const written = buildSidecar('IMG_0001.CR2', 1000, [], 7_000);
  dir.addText('IMG_0001.CR2.photolab.json', serializeSidecar({
    ...written, format: LEGACY_SIDECAR_FORMAT as unknown as typeof SIDECAR_FORMAT,
  }));
  const read = await readSidecar(dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2');
  check(read.status === 'ok' && read.sidecar !== null,
    'a folder holding only pre-rename sidecars still reads');
  check(read.sidecar!.source.name === 'IMG_0001.CR2',
    'and yields the right source file');

  // With both present the current one wins, whichever way round they are asked.
  dir.addText('IMG_0001.CR2.lumiere.json', serializeSidecar(
    buildSidecar('IMG_0001.CR2', 4242, [], 8_000)));
  const both = await readSidecar(dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2');
  check(both.sidecar!.source.sizeBytes === 4242,
    'when both names are present, the current one is the one that is read');
}
{
  // Scanning: a pre-rename sidecar pairs with its negative, and the current
  // name wins when a folder holds both.
  const root = new FakeDir();
  root.addSource('A.CR2', 111);
  root.addText('A.CR2.photolab.json', '{}');
  root.addSource('B.CR2', 222);
  root.addText('B.CR2.photolab.json', '{}');
  root.addText('B.CR2.lumiere.json', '{}');
  root.addText('GONE.CR2.photolab.json', '{}');
  const scan = await scanFolder(root as unknown as import('./fs').DirHandleLike);
  check(scan.sources.length === 2, 'the negatives are found');
  check(scan.sidecars.get(scanKey('', 'A.CR2'))?.name === 'A.CR2.photolab.json',
    'a pre-rename sidecar is paired with its negative');
  check(scan.sidecars.get(scanKey('', 'B.CR2'))?.name === 'B.CR2.lumiere.json',
    'and the current name wins when a folder holds both');
  check(scan.orphanSidecars.some((f) => f.name === 'GONE.CR2.photolab.json'),
    'a pre-rename sidecar whose negative moved away is reported as an orphan');
}
{
  // Writing: the current name is written and the superseded twin removed — but
  // only once there is actually something new to say.
  const dir = new FakeDir();
  dir.addSource('IMG_0001.CR2', 1000);
  const same = buildSidecar('IMG_0001.CR2', 1000, [], 1_000);
  dir.addText('IMG_0001.CR2.photolab.json', serializeSidecar({
    ...same, format: LEGACY_SIDECAR_FORMAT as unknown as typeof SIDECAR_FORMAT,
  }));

  const unchanged = await writeSidecar(
    dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2',
    buildSidecar('IMG_0001.CR2', 1000, [], 2_000),
    {
      previousPayload: sidecarPayloadJson(same),
      currentPayload: sidecarPayloadJson(buildSidecar('IMG_0001.CR2', 1000, [], 2_000)),
    },
  );
  check(unchanged.status === 'unchanged',
    'an up-to-date pre-rename sidecar is not rewritten just to change its name');
  check(dir.files.has('IMG_0001.CR2.photolab.json') && !dir.files.has('IMG_0001.CR2.lumiere.json'),
    'and nothing on disk is touched');

  const changed = await writeSidecar(
    dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2',
    buildSidecar('IMG_0001.CR2', 9999, [], 3_000),
  );
  check(changed.status === 'written' && changed.fileName === 'IMG_0001.CR2.lumiere.json',
    'a real change is written under the current name');
  check(!dir.files.has('IMG_0001.CR2.photolab.json'),
    'and the superseded pre-rename file is removed, not left as a stale twin');
  check(parseSidecar(dir.files.get('IMG_0001.CR2.lumiere.json')!.text).sidecar!
    .source.sizeBytes === 9999, 'the surviving file is the new one');
}
{
  // Removing a photograph's sidecar removes both names: leaving one behind
  // would not be doing what was asked.
  const dir = new FakeDir();
  dir.addSource('IMG_0001.CR2', 1000);
  dir.addText('IMG_0001.CR2.photolab.json', '{}');
  dir.addText('IMG_0001.CR2.lumiere.json', '{}');
  const res = await removeSidecar(dir as unknown as import('./fs').DirHandleLike, 'IMG_0001.CR2');
  check(res === 'removed', 'removeSidecar reports the removal');
  check(!dir.files.has('IMG_0001.CR2.photolab.json')
    && !dir.files.has('IMG_0001.CR2.lumiere.json'), 'both names are gone');
  check(dir.files.has('IMG_0001.CR2'), 'and the negative itself is untouched');

  const onlyLegacy = new FakeDir();
  onlyLegacy.addText('IMG_0002.CR2.photolab.json', '{}');
  check(await removeSidecar(
    onlyLegacy as unknown as import('./fs').DirHandleLike, 'IMG_0002.CR2') === 'removed',
    'a lone pre-rename sidecar is removed too');
  const neither = new FakeDir();
  check(await removeSidecar(
    neither as unknown as import('./fs').DirHandleLike, 'IMG_0003.CR2') === 'absent',
    'and a photograph with no sidecar at all reports absent');
}

// =============================================================================
// summary
// =============================================================================

console.log(`\nsidecar selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  const proc = (globalThis as Record<string, unknown>).process as { exitCode?: number } | undefined;
  if (proc) proc.exitCode = 1;
  throw new Error('selftest failed');
}
