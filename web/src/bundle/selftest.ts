// Bundle module selftest. Run from the repo with:
//   node web/src/bundle/selftest.ts
//
// Same pattern as web/src/film/selftest.ts and web/src/scan/selftest.ts: only
// erasable TypeScript syntax so node's type stripping executes it directly, and
// module specifiers built at runtime.
//
// The codec under test is the REAL one — the rawcore wasm module is loaded from
// web/src/wasm and driven through `rawcoreCodec`, so what is measured here is
// the whole seam (JS manifest -> wasm ZIP writer -> bytes -> wasm ZIP reader ->
// restored catalog), not a JS stand-in for it. Only the catalog store is
// stubbed, over plain Maps, because that is the part this module does not own.
//
// What is proved:
//   * a bundle is a plain ZIP that the system `unzip` can list and extract;
//   * export -> import reproduces every field of every photograph, with ids
//     re-minted and `variantOf` / cover references remapped to match;
//   * a bundle without originals imports as offline and keeps the sizes that
//     relink needs;
//   * a newer schemaVersion is refused before anything is created;
//   * a failure part-way through an import removes the half-built catalog and
//     leaves every existing catalog untouched;
//   * hostile input (random bytes, a foreign ZIP, a damaged manifest, absurd
//     field values) produces errors or clamped values, never a corrupt catalog;
//   * relink matches on filename AND size, including a deliberate mismatch.

export {};

import type { BundleDeps } from './index';
import type { Catalog, EditState, PhotoEntry, Preset } from '../types';

// node built-ins through a non-literal specifier (the convention in
// web/src/gpu/grain.selftest.ts): tsc types the result as `any` instead of
// demanding @types/node, and the page bundle never reaches this file.
type AnyRecord = Record<string, unknown>;
const nodeImport = async (m: string): Promise<AnyRecord> =>
  (await import(/* @vite-ignore */ m)) as AnyRecord;

const { readFileSync, writeFileSync, mkdtempSync, rmSync } = (await nodeImport('node:fs')) as {
  readFileSync: (p: unknown) => Uint8Array;
  writeFileSync: (p: string, d: Uint8Array) => void;
  mkdtempSync: (p: string) => string;
  rmSync: (p: string, o: { recursive: boolean; force: boolean }) => void;
};
const { spawnSync } = (await nodeImport('node:child_process')) as {
  spawnSync: (
    cmd: string, args: string[], opts: { encoding: string; maxBuffer?: number },
  ) => { status: number | null; stdout: string & Uint8Array };
};
const os = (await nodeImport('node:os')).default as { tmpdir(): string };
const path = (await nodeImport('node:path')).default as {
  join(...parts: string[]): string;
};

// ./index.ts value-imports '../types' without an extension (the frozen
// tsconfig requires that); teach node's resolver to retry relative specifiers
// with '.ts', exactly as web/src/state/selftest.ts does.
interface ResolveCtx { parentURL?: string }
type NextResolve = (specifier: string, context: ResolveCtx) => unknown;
const nodeModule = (await nodeImport('node' + ':module')) as {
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

type BundleModule = typeof import('./index');
type Types = typeof import('../types');

const bundle = (await import('./index' + '.ts')) as BundleModule;
const types = (await import('../types' + '.ts')) as Types;
const {
  BUNDLE_SCHEMA_VERSION, MANIFEST_ENTRY, STYLES_ENTRY, THUMBS_PREFIX, ORIGINALS_PREFIX,
  exportBundle, importBundle, relinkDirectory, rawcoreCodec, normalizeEditState, safeEntryName,
  exportBundleBlob, importBundleFrom, blobRangeSource,
} = bundle;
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

/** Stable stringify (keys sorted) so object comparisons are order-independent. */
function stable(v: unknown): string {
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') {
      const src = x as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(src).sort()) out[k] = walk(src[k]);
      return out;
    }
    return x;
  };
  return JSON.stringify(walk(v));
}

function equal(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

async function throwsWith(fn: () => Promise<unknown>, needle: string, what: string): Promise<void> {
  let message = '';
  try {
    await fn();
  } catch (e) {
    message = (e as Error).message ?? String(e);
  }
  assert(
    message.toLowerCase().includes(needle.toLowerCase()),
    `${what} (got ${message === '' ? 'no error' : JSON.stringify(message)})`,
  );
}

// ---------------------------------------------------------------------------
// The real rawcore codec
// ---------------------------------------------------------------------------

const wasmJs = new URL('../wasm/rawcore.js', import.meta.url);
const wasmBin = new URL('../wasm/rawcore_bg.wasm', import.meta.url);
let wasm: Record<string, unknown>;
// `init()` resolves with the raw wasm exports; `memory.buffer.byteLength` is
// the wasm heap, which is what the chunked writer and the range reader exist to
// keep small.
let wasmMemory: { buffer: ArrayBuffer };
try {
  wasm = (await import(wasmJs.href)) as Record<string, unknown>;
  const exports = await (
    wasm.default as (o: { module_or_path: Uint8Array }) => Promise<{ memory: { buffer: ArrayBuffer } }>
  )({ module_or_path: readFileSync(wasmBin) });
  wasmMemory = exports.memory;
} catch (e) {
  console.error('cannot load rawcore wasm — run `bash crates/rawcore/build.sh` first');
  console.error(String(e));
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
  throw e;
}
const codec = rawcoreCodec(wasm as unknown as Parameters<typeof rawcoreCodec>[0]);
const openSessions = wasm.bundle_open_sessions as () => number;

// ---------------------------------------------------------------------------
// Stub catalog store
// ---------------------------------------------------------------------------

interface StoredPhoto {
  entry: PhotoEntry;
  sizeBytes: number | null;
  thumb: Uint8Array | null;
  bytes: Uint8Array | null;
}

interface Stub {
  deps: BundleDeps;
  catalogs: Map<string, Catalog>;
  photos: Map<string, StoredPhoto>;
  styles: Map<string, Preset>;
  putPhotoFails: { at: number } | null;
  putCalls: number;
  deleteCalls: string[];
  relinked: { id: string; handle: unknown; size: number }[];
}

function makeStub(): Stub {
  let seq = 0;
  const stub: Stub = {
    deps: null as unknown as BundleDeps,
    catalogs: new Map(),
    photos: new Map(),
    styles: new Map(),
    putPhotoFails: null,
    putCalls: 0,
    deleteCalls: [],
    relinked: [],
  };
  const deps: BundleDeps = {
    codec,
    async getCatalog(id) {
      return stub.catalogs.get(id) ?? null;
    },
    async listPhotos(catalogId) {
      return [...stub.photos.values()]
        .filter((p) => p.entry.catalogId === catalogId)
        .map((p) => p.entry);
    },
    async photoSize(id) {
      return stub.photos.get(id)?.sizeBytes ?? null;
    },
    async getThumbnail(id) {
      return stub.photos.get(id)?.thumb ?? null;
    },
    async getFileBytes(id) {
      return stub.photos.get(id)?.bytes ?? null;
    },
    async listStyles() {
      return [...stub.styles.values()];
    },
    async createCatalog(name) {
      const c: Catalog = {
        id: `cat-${++seq}`,
        name,
        createdAt: 1000,
        modifiedAt: 1000,
        photoCount: 0,
        coverId: null,
        notes: '',
      };
      stub.catalogs.set(c.id, c);
      return c;
    },
    async updateCatalog(id, patch) {
      const c = stub.catalogs.get(id);
      if (!c) throw new Error('no such catalog');
      stub.catalogs.set(id, { ...c, ...patch });
    },
    async deleteCatalog(id) {
      stub.deleteCalls.push(id);
      stub.catalogs.delete(id);
      for (const [pid, p] of [...stub.photos]) {
        if (p.entry.catalogId === id) stub.photos.delete(pid);
      }
    },
    async putPhoto(photo) {
      stub.putCalls++;
      if (stub.putPhotoFails && stub.putCalls > stub.putPhotoFails.at) {
        throw new Error('disk full while writing the photo');
      }
      stub.photos.set(photo.entry.id, {
        entry: photo.entry,
        sizeBytes: photo.sizeBytes,
        thumb: photo.thumb,
        bytes: photo.original ? photo.original.bytes : null,
      });
    },
    async deleteStyle(id: string): Promise<void> { stub.styles.delete(id); },
    async saveStyle(style) {
      stub.styles.set(style.id, style);
    },
    newId() {
      return `id-${++seq}`;
    },
    async listOffline(catalogId) {
      return [...stub.photos.values()]
        .filter((p) => p.entry.catalogId === catalogId && p.entry.offline)
        .map((p) => p.entry);
    },
    async relinkPhoto(id, handle, sizeBytes) {
      stub.relinked.push({ id, handle, size: sizeBytes });
      const p = stub.photos.get(id);
      if (p) {
        p.entry = { ...p.entry, offline: false, hasHandle: true };
        p.sizeBytes = sizeBytes;
      }
    },
  };
  stub.deps = deps;
  return stub;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function jpegBytes(seed: number, len: number): Uint8Array {
  const out = new Uint8Array(len);
  out[0] = 0xff;
  out[1] = 0xd8;
  for (let i = 2; i < len - 2; i++) out[i] = (seed * 31 + i * 7) & 0xff;
  out[len - 2] = 0xff;
  out[len - 1] = 0xd9;
  return out;
}

/** A develop state with every family of field set to a non-default value. */
function richState(seed: number): NonNullable<EditState> {
  return {
    ...DEFAULT_EDIT_STATE,
    rotateDeg: 3.5,
    orient: 90,
    flipH: true,
    flipV: false,
    crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.6 },
    exposureEv: 0.75,
    contrast: 22,
    highlights: -40,
    shadows: 35,
    whites: 12,
    blacks: -8,
    tempK: 5200,
    tint: 14,
    vibrance: 30,
    saturation: -10,
    curve: {
      luma: [{ x: 0, y: 0.02 }, { x: 0.5, y: 0.55 }, { x: 1, y: 1 }],
      r: [{ x: 0, y: 0 }, { x: 1, y: 0.98 }],
      g: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      b: [{ x: 0, y: 0.01 }, { x: 1, y: 1 }],
    },
    filmStockId: 'portra-400',
    filmStrength: 0.85,
    filmFormat: '120',
    grainAmount: 1.4,
    grainSizeUm: 2.5,
    grainSeed: 123456 + seed,
    halation: 1.2,
    expiryYears: 6,
    expiryStorage: 'hot',
    process: {
      developer: 'rodinal-1+50',
      pushStops: 1,
      tempC: 24,
      agitation: 'reduced',
      crossProcess: 'e6-in-c41',
      bleachBypass: 0.4,
    },
    bwMixer: { r: 0.3, g: 0.5, b: 0.2 },
    scan: {
      sourceType: 'flatbed',
      stockId: 'gold-200',
      monochrome: false,
      baseRect: { x: 0.01, y: 0.02, w: 0.05, h: 0.9 },
      normalizeRange: true,
      exposureEv: -1.25,
      contrast: 18,
    },
    vignetteAmount: -30,
    vignetteMidpoint: 40,
    vignetteRoundness: 20,
    vignetteFeather: 60,
  };
}

function makePhoto(stub: Stub, catalogId: string, i: number, over: Partial<PhotoEntry> = {}): PhotoEntry {
  const id = `photo-${i}`;
  const entry: PhotoEntry = {
    id,
    name: `IMG_${String(i).padStart(4, '0')}.CR2`,
    addedAt: 1_700_000_000_000 + i * 1000,
    capturedAt: i % 2 === 0 ? 1_600_000_000_000 + i : null,
    meta: {
      camera_make: 'Canon',
      camera_model: 'EOS 5D Mark III',
      iso: 400 + i,
      exposure_time_s: 1 / 125,
      f_number: 2.8,
      focal_mm: 35,
      lens: 'EF 35mm f/1.4L',
      captured_at: '2026-05-01T10:00:00',
    },
    width: 5760,
    height: 3840,
    rating: ((i % 6) as PhotoEntry['rating']),
    flag: i % 3 === 0 ? 'pick' : i % 3 === 1 ? 'reject' : 'none',
    editState: i % 2 === 0 ? richState(i) : null,
    hasHandle: true,
    catalogId,
    variantOf: null,
    snapshots: i % 2 === 0
      ? [
        { id: `snap-${i}-a`, name: 'warm print', createdAt: 1234 + i, state: richState(i + 1) },
        { id: `snap-${i}-b`, name: 'cold print', createdAt: 5678 + i, state: { ...DEFAULT_EDIT_STATE, tempK: 8000 } },
      ]
      : [],
    keywords: i % 2 === 0 ? ['iceland', `roll-${i}`, 'landscape'] : [],
    colorLabel: ((i % 6) as PhotoEntry['colorLabel']),
    offline: false,
    ...over,
  };
  stub.photos.set(id, {
    entry,
    sizeBytes: 20_000 + i,
    thumb: jpegBytes(i, 512),
    bytes: new Uint8Array(20_000 + i).fill(i & 0xff),
  });
  return entry;
}

function seedCatalog(stub: Stub, count: number): Catalog {
  const cat: Catalog = {
    id: 'src-cat',
    name: 'Iceland 2026',
    createdAt: 111,
    modifiedAt: 222,
    photoCount: count,
    coverId: 'photo-1',
    notes: 'Roll 3, pushed one stop.',
  };
  stub.catalogs.set(cat.id, cat);
  for (let i = 0; i < count; i++) makePhoto(stub, cat.id, i);
  // One variant of photo-0 so the id remapping has something to remap.
  makePhoto(stub, cat.id, 100, {
    variantOf: 'photo-0',
    name: 'IMG_0000.CR2',
    keywords: ['variant'],
  });
  stub.styles.set('builtin-1', {
    id: 'builtin-1', name: 'Kodachrome', builtin: true, state: { ...DEFAULT_EDIT_STATE },
  });
  stub.styles.set('user-1', {
    id: 'user-1', name: 'Warm print', builtin: false, state: richState(9),
  });
  stub.styles.set('user-2', {
    id: 'user-2', name: 'Cold print', builtin: false, state: { ...DEFAULT_EDIT_STATE, tempK: 7800 },
  });
  return cat;
}

// ---------------------------------------------------------------------------
// 1. Codec seam
// ---------------------------------------------------------------------------

{
  const w = codec.createWriter();
  w.add('catalog.json', enc.encode('{"schemaVersion":1}'));
  w.add('thumbs/a.jpg', jpegBytes(1, 64));
  const bytes = w.finish();
  assert(bytes instanceof Uint8Array && bytes.length > 100, 'the codec returns archive bytes');
  assert(String.fromCharCode(bytes[0], bytes[1]) === 'PK', 'the archive starts with the ZIP magic');

  let threw = '';
  try {
    w.finish();
  } catch (e) {
    threw = (e as Error).message;
  }
  assert(threw.includes('already finished'), 'a spent writer refuses a second finish');
  w.abort(); // must be a no-op, not a double free
  assert(true, 'abort after finish is safe');

  const r = codec.openReader(bytes);
  assert(equal(r.names(), ['catalog.json', 'thumbs/a.jpg']), 'entry names come back in write order');
  assert(dec.decode(r.read('catalog.json')) === '{"schemaVersion":1}', 'entry bytes round-trip');
  r.close();
  let readAfterClose = '';
  try {
    r.read('catalog.json');
  } catch (e) {
    readAfterClose = (e as Error).message;
  }
  assert(readAfterClose.includes('closed'), 'a closed reader refuses reads');
  r.close();
  assert(true, 'closing twice is safe');

  let openThrew = '';
  try {
    codec.openReader(new Uint8Array([1, 2, 3, 4, 5]));
  } catch (e) {
    openThrew = (e as Error).message;
  }
  assert(openThrew.length > 0, 'the codec rejects a non-archive');
  assert(openThrew.includes('bundle'), 'the rejection says what the file is not');
}

// ---------------------------------------------------------------------------
// 2. A bundle is a plain ZIP (verified with the system unzip)
// ---------------------------------------------------------------------------

{
  const stub = makeStub();
  seedCatalog(stub, 4);
  const bytes = await exportBundle(stub.deps, 'src-cat', { includeOriginals: true, photoIds: null });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lumiere-bundle-'));
  const file = path.join(dir, 'catalog.lumiere');
  writeFileSync(file, bytes);
  const list = spawnSync('unzip', ['-l', file], { encoding: 'utf8' });
  assert(list.status === 0, `system unzip lists the bundle (status ${list.status})`);
  assert(list.stdout.includes(MANIFEST_ENTRY), 'unzip sees catalog.json');
  assert(list.stdout.includes('thumbs/photo-0.jpg'), 'unzip sees the thumbnails');
  assert(list.stdout.includes('originals/IMG_0000.CR2'), 'unzip sees the originals');
  const cat = spawnSync('unzip', ['-p', file, MANIFEST_ENTRY], {
    encoding: 'buffer', maxBuffer: 64 << 20,
  });
  const manifest = JSON.parse(dec.decode(cat.stdout as unknown as Uint8Array));
  assert(manifest.schemaVersion === BUNDLE_SCHEMA_VERSION,
    'the manifest an outside tool extracts carries the schema version');
  assert(manifest.catalog.name === 'Iceland 2026', 'and the catalog record');
  assert(Array.isArray(manifest.photos) && manifest.photos.length === 5,
    'and one record per photograph');
  assert(equal(manifest.keywords, ['iceland', 'landscape', 'roll-0', 'roll-2', 'variant']),
    'the manifest carries a sorted keyword index');
  assert(Array.isArray(manifest.labels) && manifest.labels.length === 6,
    'and the colour-label names');
  // Stored, not deflated: the archive is exactly its entries plus the fixed
  // ZIP overhead (30-byte local header + 46-byte central header + the name
  // twice, per entry, plus a 22-byte end record).
  const reader = codec.openReader(bytes);
  let expected = 22;
  for (const n of reader.names()) {
    expected += reader.read(n).length + 30 + 46 + 2 * enc.encode(n).length;
  }
  reader.close();
  assert(bytes.length === expected,
    `archive is stored, not compressed: ${bytes.length} B vs ${expected} B accounted for`);
  const originalBytes = [...stub.photos.values()].reduce((n, p) => n + (p.bytes?.length ?? 0), 0);
  assert(bytes.length > originalBytes, 'and it does contain every original byte');
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 3. Full round trip, field by field
// ---------------------------------------------------------------------------

{
  const src = makeStub();
  const cat = seedCatalog(src, 6);
  const progress: { done: number; total: number; label: string }[] = [];
  const bytes = await exportBundle(
    src.deps, cat.id, { includeOriginals: true, photoIds: null }, (p) => progress.push({ ...p }),
  );
  assert(progress.length === 9, `export reports one step per photo plus styles and manifest (${progress.length})`);
  assert(progress[progress.length - 1].done === progress[progress.length - 1].total,
    'export progress ends at 100%');
  assert(progress.every((p, i) => i === 0 || p.done >= progress[i - 1].done),
    'export progress never goes backwards');

  const dst = makeStub();
  const importProgress: number[] = [];
  const result = await importBundle(dst.deps, bytes, (p) => importProgress.push(p.done));
  assert(result.photos === 7, `every photograph is imported (${result.photos})`);
  assert(result.offline === 0, 'with originals nothing is offline');
  assert(result.styles === 2, `only the user styles travel (${result.styles})`);
  assert(dst.catalogs.size === 1, 'exactly one catalog is created');
  assert(importProgress.length >= 8 && importProgress[importProgress.length - 1] > 0,
    'import reports progress');

  const imported = [...dst.catalogs.values()][0];
  assert(imported.name === 'Iceland 2026', 'the catalog name survives');
  assert(imported.notes === 'Roll 3, pushed one stop.', 'the catalog notes survive');
  assert(imported.createdAt === 111, 'the catalog creation time survives');

  const byName = new Map<string, StoredPhoto[]>();
  for (const p of dst.photos.values()) {
    const list = byName.get(p.entry.name) ?? [];
    list.push(p);
    byName.set(p.entry.name, list);
  }
  let compared = 0;
  for (const orig of src.photos.values()) {
    if (orig.entry.variantOf !== null) continue; // checked separately below
    const candidates = byName.get(orig.entry.name) ?? [];
    const got = candidates.find((c) => c.entry.variantOf === null);
    if (!got) {
      assert(false, `photograph ${orig.entry.name} came back`);
      continue;
    }
    compared++;
    assert(got.entry.rating === orig.entry.rating, `${orig.entry.name}: rating`);
    assert(got.entry.flag === orig.entry.flag, `${orig.entry.name}: flag`);
    assert(got.entry.colorLabel === orig.entry.colorLabel, `${orig.entry.name}: colour label`);
    assert(equal(got.entry.keywords, orig.entry.keywords), `${orig.entry.name}: keywords`);
    assert(equal(got.entry.editState, orig.entry.editState), `${orig.entry.name}: edit state`);
    assert(equal(got.entry.snapshots, orig.entry.snapshots), `${orig.entry.name}: snapshots`);
    assert(equal(got.entry.meta, orig.entry.meta), `${orig.entry.name}: metadata`);
    assert(got.entry.addedAt === orig.entry.addedAt, `${orig.entry.name}: addedAt`);
    assert(got.entry.capturedAt === orig.entry.capturedAt, `${orig.entry.name}: capturedAt`);
    assert(got.entry.width === orig.entry.width && got.entry.height === orig.entry.height,
      `${orig.entry.name}: dimensions`);
    assert(got.entry.offline === false, `${orig.entry.name}: online`);
    assert(equal(got.thumb, orig.thumb), `${orig.entry.name}: thumbnail bytes`);
    assert(equal(got.bytes, orig.bytes), `${orig.entry.name}: original bytes`);
    assert(got.sizeBytes === orig.bytes!.length, `${orig.entry.name}: recorded size`);
    assert(got.entry.id !== orig.entry.id, `${orig.entry.name}: id is re-minted`);
    assert(got.entry.catalogId === imported.id, `${orig.entry.name}: belongs to the new catalog`);
  }
  assert(compared === 6, `all six originals compared (${compared})`);

  const variant = [...dst.photos.values()].find((p) => p.entry.variantOf !== null);
  assert(!!variant, 'the variant is imported');
  const parent = [...dst.photos.values()].find(
    (p) => p.entry.variantOf === null && p.entry.name === 'IMG_0000.CR2',
  );
  assert(!!parent && variant!.entry.variantOf === parent!.entry.id,
    'variantOf is remapped to the imported parent, not left dangling');
  assert(variant!.entry.variantOf !== 'photo-0', 'and no longer points at the old id');

  const coverPhoto = [...dst.photos.values()].find((p) => p.entry.name === 'IMG_0001.CR2');
  assert(imported.coverId === coverPhoto!.entry.id, 'the cover photo reference is remapped');

  // Styles: the two user styles arrive with their states intact.
  const warm = [...dst.styles.values()].find((s) => s.name === 'Warm print');
  assert(!!warm && equal(warm.state, richState(9)), 'a user style round-trips its state');
  assert([...dst.styles.values()].every((s) => !s.builtin), 'no built-in styles are written');

  // Re-importing the same bundle again is additive, never destructive.
  const before = dst.photos.size;
  const second = await importBundle(dst.deps, bytes);
  assert(dst.catalogs.size === 2, 'a second import creates a second catalog');
  assert(dst.photos.size === before + 7, 'and adds its photographs without touching the first');
  assert(second.catalogId !== result.catalogId, 'the two imports are separate catalogs');
  const firstStill = [...dst.photos.values()].filter((p) => p.entry.catalogId === imported.id);
  assert(firstStill.length === 7, 'the first import is intact after the second');
  assert(second.styles === 2, 'styles are re-minted rather than overwritten');
  assert(dst.styles.size === 4, `both style sets coexist (${dst.styles.size})`);
}

// ---------------------------------------------------------------------------
// 4. Export scoped to a selection
// ---------------------------------------------------------------------------

{
  const src = makeStub();
  seedCatalog(src, 5);
  const bytes = await exportBundle(src.deps, 'src-cat', {
    includeOriginals: true,
    photoIds: ['photo-1', 'photo-3'],
  });
  const dst = makeStub();
  const res = await importBundle(dst.deps, bytes);
  assert(res.photos === 2, 'a selection export carries only the selection');
  const names = [...dst.photos.values()].map((p) => p.entry.name).sort();
  assert(equal(names, ['IMG_0001.CR2', 'IMG_0003.CR2']), 'and exactly those photographs');
  const reader = codec.openReader(bytes);
  const entries = reader.names();
  assert(entries.filter((n) => n.startsWith(ORIGINALS_PREFIX)).length === 2,
    'only the selected originals are stored');
  assert(entries.filter((n) => n.startsWith(THUMBS_PREFIX)).length === 2,
    'only the selected thumbnails are stored');
  assert(entries.includes(STYLES_ENTRY) && entries.includes(MANIFEST_ENTRY),
    'the manifest and styles are always present');
  reader.close();
}

// ---------------------------------------------------------------------------
// 5. Import without originals: offline, and ready to relink
// ---------------------------------------------------------------------------

{
  const src = makeStub();
  seedCatalog(src, 3);
  const bytes = await exportBundle(src.deps, 'src-cat', {
    includeOriginals: false, photoIds: null,
  });
  const reader = codec.openReader(bytes);
  assert(reader.names().every((n) => !n.startsWith(ORIGINALS_PREFIX)),
    'without originals the archive carries no RAW files');
  assert(reader.names().filter((n) => n.startsWith(THUMBS_PREFIX)).length === 4,
    'but every thumbnail is still there');
  reader.close();
  const withOriginals = await exportBundle(src.deps, 'src-cat', {
    includeOriginals: true, photoIds: null,
  });
  const rawTotal = [...src.photos.values()].reduce((n, p) => n + (p.bytes?.length ?? 0), 0);
  const delta = withOriginals.length - bytes.length;
  assert(delta >= rawTotal && delta < rawTotal + 4096,
    `the difference from a bundle with originals is the RAW files themselves `
    + `(${delta} B vs ${rawTotal} B of originals)`);
  assert(bytes.length < withOriginals.length / 2,
    `an edits-only bundle is far smaller (${bytes.length} vs ${withOriginals.length} B)`);

  const dst = makeStub();
  const res = await importBundle(dst.deps, bytes);
  assert(res.offline === 4, `every photograph imports offline (${res.offline})`);
  assert([...dst.photos.values()].every((p) => p.entry.offline), 'and is flagged as such');
  assert([...dst.photos.values()].every((p) => p.thumb !== null && p.thumb.length > 0),
    'offline photographs still have their thumbnails');
  assert([...dst.photos.values()].every((p) => p.entry.editState !== null || p.entry.rating >= 0),
    'and their edits');
  const one = [...dst.photos.values()].find((p) => p.entry.name === 'IMG_0000.CR2')!;
  assert(one.sizeBytes === 20_000, 'the recorded source size travels for relinking');
  assert(equal(one.entry.editState, richState(0)), 'an offline photograph keeps its develop state');
}

// ---------------------------------------------------------------------------
// 6. A newer schema version is refused before anything is created
// ---------------------------------------------------------------------------

{
  const src = makeStub();
  seedCatalog(src, 2);
  const good = await exportBundle(src.deps, 'src-cat', { includeOriginals: false, photoIds: null });
  const reader = codec.openReader(good);
  const manifest = JSON.parse(dec.decode(reader.read(MANIFEST_ENTRY)));
  const others = reader.names().filter((n) => n !== MANIFEST_ENTRY)
    .map((n) => ({ name: n, data: reader.read(n) }));
  reader.close();

  const rewrite = (m: unknown): Uint8Array => {
    const w = codec.createWriter();
    for (const e of others) w.add(e.name, e.data);
    w.add(MANIFEST_ENTRY, enc.encode(JSON.stringify(m)));
    return w.finish();
  };

  const dst = makeStub();
  const newer = rewrite({ ...manifest, schemaVersion: BUNDLE_SCHEMA_VERSION + 1 });
  await throwsWith(() => importBundle(dst.deps, newer), 'newer version of lumiere',
    'a newer schemaVersion is refused with a clear message');
  assert(dst.catalogs.size === 0, 'and nothing was created before the refusal');
  assert(dst.photos.size === 0, 'and no photograph was written');

  await throwsWith(() => importBundle(dst.deps, rewrite({ ...manifest, schemaVersion: 'one' })),
    'schemaVersion', 'a non-numeric schemaVersion is refused');
  await throwsWith(() => importBundle(dst.deps, rewrite({ ...manifest, schemaVersion: 0 })),
    'schemaVersion', 'a zero schemaVersion is refused');
  assert(dst.catalogs.size === 0, 'still nothing created');

  // The same bundle at the current version imports fine — the refusal is about
  // the version, not about the archive.
  const same = rewrite({ ...manifest, schemaVersion: BUNDLE_SCHEMA_VERSION });
  const ok = await importBundle(dst.deps, same);
  assert(ok.photos === 3 && dst.catalogs.size === 1, 'the current version still imports');
}

// ---------------------------------------------------------------------------
// 7. A failed import leaves no trace
// ---------------------------------------------------------------------------

{
  const src = makeStub();
  seedCatalog(src, 5);
  const bytes = await exportBundle(src.deps, 'src-cat', { includeOriginals: true, photoIds: null });

  const dst = makeStub();
  // An existing catalog with its own photographs must come through untouched.
  const existing = await dst.deps.createCatalog('Studio: Anna');
  makePhoto(dst, existing.id, 900);
  const existingBefore = stable([...dst.photos.values()].map((p) => p.entry));

  dst.putPhotoFails = { at: 3 };
  await throwsWith(() => importBundle(dst.deps, bytes), 'disk full',
    'a store failure during import surfaces as an error');
  assert(dst.deleteCalls.length === 1, 'the half-built catalog is deleted');
  assert(dst.catalogs.size === 1 && dst.catalogs.has(existing.id),
    'only the pre-existing catalog remains');
  assert(stable([...dst.photos.values()].map((p) => p.entry)) === existingBefore,
    'the pre-existing photographs are byte-for-byte unchanged');

  // And the store still works afterwards: the failure was not sticky.
  dst.putPhotoFails = null;
  const res = await importBundle(dst.deps, bytes);
  assert(res.photos === 6 && dst.catalogs.size === 2, 'a retry after a failure succeeds');
}

// ---------------------------------------------------------------------------
// 8. Hostile and damaged input
// ---------------------------------------------------------------------------

{
  const dst = makeStub();
  await throwsWith(() => importBundle(dst.deps, new Uint8Array(0)), 'bundle',
    'an empty file is refused');
  await throwsWith(() => importBundle(dst.deps, enc.encode('this is not a zip at all')), 'bundle',
    'a text file is refused');
  const rnd = new Uint8Array(4096);
  for (let i = 0; i < rnd.length; i++) rnd[i] = (i * 1103515245 + 12345) & 0xff;
  await throwsWith(() => importBundle(dst.deps, rnd), 'bundle', 'random bytes are refused');

  const foreign = codec.createWriter();
  foreign.add('notes.txt', enc.encode('hello'));
  await throwsWith(() => importBundle(dst.deps, foreign.finish()), 'no catalog.json',
    'a ZIP that is not a bundle is refused by name');

  const damaged = codec.createWriter();
  damaged.add(MANIFEST_ENTRY, enc.encode('{"schemaVersion":1, "photos": ['));
  await throwsWith(() => importBundle(dst.deps, damaged.finish()), 'damaged',
    'a truncated manifest is refused');

  const notObject = codec.createWriter();
  notObject.add(MANIFEST_ENTRY, enc.encode('[1,2,3]'));
  await throwsWith(() => importBundle(dst.deps, notObject.finish()), 'not a bundle manifest',
    'a manifest that is not an object is refused');

  const absurd = codec.createWriter();
  absurd.add(MANIFEST_ENTRY, enc.encode(JSON.stringify({
    schemaVersion: 1, catalog: { name: 'x' }, photos: new Array(600_000).fill({ id: 'a' }),
  })));
  await throwsWith(() => importBundle(dst.deps, absurd.finish()), 'the limit is',
    'an absurd photo count is refused');
  assert(dst.catalogs.size === 0, 'no hostile input created a catalog');

  // A corrupted payload is caught by the archive CRC on read.
  const src = makeStub();
  seedCatalog(src, 2);
  const good = await exportBundle(src.deps, 'src-cat', { includeOriginals: true, photoIds: null });
  const corrupt = good.slice();
  // Flip a byte inside the first original's payload (well past the headers).
  corrupt[400] ^= 0xff;
  let corruptMsg = '';
  {
    // `close` in a finally: a read that throws must not leak the wasm session,
    // which the session-count assertions further down would otherwise catch.
    const r = codec.openReader(corrupt);
    try {
      for (const n of r.names()) r.read(n);
    } catch (e) {
      corruptMsg = (e as Error).message;
    } finally {
      r.close();
    }
  }
  assert(corruptMsg.includes('corrupt') || corruptMsg.includes('CRC'),
    `a flipped payload byte is caught (${corruptMsg || 'not caught'})`);

  // A truncated bundle never imports silently.
  await throwsWith(() => importBundle(dst.deps, good.slice(0, good.length - 40)), '',
    'a truncated bundle is refused');
  assert(dst.catalogs.size === 0, 'and still nothing was created');
}

// ---------------------------------------------------------------------------
// 9. Absurd field values are clamped, not trusted
// ---------------------------------------------------------------------------

{
  const w = codec.createWriter();
  w.add(MANIFEST_ENTRY, enc.encode(JSON.stringify({
    schemaVersion: 1,
    catalog: { name: '   ', notes: 42, coverId: 'nope', createdAt: 'yesterday' },
    photos: [{
      id: 'p1',
      name: '   ',
      addedAt: 'soon',
      capturedAt: NaN,
      meta: 'not-meta',
      width: -5,
      height: 1e30,
      rating: 99,
      flag: 'exploded',
      colorLabel: -7,
      keywords: ['ok', '', 42, '  spaced  ', 'ok'],
      variantOf: 'missing-parent',
      snapshots: [{ name: 'x', state: { exposureEv: 1e9 } }, 'junk'],
      editState: {
        exposureEv: 1e9, tempK: -400, orient: 45, filmFormat: 'IMAX',
        crop: { x: 2, y: 2, w: 2, h: 2 },
        curve: { luma: [{ x: 1, y: 0 }, { x: 0, y: 1 }] },
        process: { developer: 'kitchen sink', pushStops: 99, agitation: 'vigorous' },
        scan: { sourceType: 'drum', exposureEv: -99, contrast: 500 },
        grainSeed: 2 ** 40,
      },
      sizeBytes: -1,
      thumb: 'thumbs/does-not-exist.jpg',
      original: '../../etc/passwd',
    }],
  })));
  const dst = makeStub();
  const res = await importBundle(dst.deps, w.finish());
  assert(res.photos === 1, 'a manifest full of junk still imports one photograph');
  const p = [...dst.photos.values()][0];
  assert(p.entry.name === 'photo-1', 'a blank name becomes a placeholder, never empty');
  assert(p.entry.rating === 5, 'rating 99 clamps to 5');
  assert(p.entry.flag === 'none', 'an unknown flag falls back to none');
  assert(p.entry.colorLabel === 0, 'a negative colour label clamps to 0');
  assert(equal(p.entry.keywords, ['ok', 'spaced']), 'keywords are trimmed and de-duplicated');
  assert(p.entry.meta === null, 'a non-object meta becomes null');
  assert(p.entry.width === 0, 'a negative width becomes 0');
  assert(p.entry.variantOf === null, 'a variant with no parent in the bundle becomes a photograph');
  assert(typeof p.entry.addedAt === 'number' && Number.isFinite(p.entry.addedAt),
    'a non-numeric addedAt becomes a real timestamp');
  assert(p.entry.capturedAt === null, 'NaN capturedAt becomes null');
  assert(p.thumb === null, 'a thumbnail entry that is not in the archive is simply absent');
  assert(p.entry.offline === true, 'an original that is not in the archive means offline');
  assert(p.sizeBytes === null, 'a negative size is not recorded');
  const st = p.entry.editState!;
  assert(st.exposureEv === 5, 'exposure clamps to the contract range');
  assert(st.tempK === 2000, 'temperature clamps to the contract range');
  assert(st.orient === 0, 'an invalid orientation falls back to 0');
  assert(st.filmFormat === '35mm', 'an unknown film format falls back to the default');
  assert(st.crop === null, 'an impossible crop becomes null');
  assert(equal(st.curve.luma, DEFAULT_EDIT_STATE.curve.luma),
    'a non-ascending curve falls back to the identity');
  assert(st.process.developer === null, 'an unknown developer falls back to the stock process');
  assert(st.process.pushStops === 3, 'push stops clamp to +3');
  assert(st.process.agitation === 'standard', 'an unknown agitation falls back to standard');
  assert(st.scan !== null && st.scan.sourceType === 'camera',
    'an unknown scan source falls back to camera');
  assert(st.scan!.exposureEv === -8 && st.scan!.contrast === 100, 'scan values clamp');
  assert(st.grainSeed === 0xffffffff, 'the grain seed clamps to uint32');
  assert(p.entry.snapshots.length === 1 && p.entry.snapshots[0].state.exposureEv === 5,
    'a junk snapshot is dropped and the real one is normalized');
  assert(typeof p.entry.snapshots[0].id === 'string' && p.entry.snapshots[0].id.length > 0,
    'a snapshot with no id gets one');
  // Junk records between real ones are skipped, and the reported count is what
  // was actually written rather than what the manifest claimed.
  const mixed = codec.createWriter();
  mixed.add(MANIFEST_ENTRY, enc.encode(JSON.stringify({
    schemaVersion: 1,
    catalog: { name: 'Mixed' },
    photos: [{ id: 'a', name: 'A.CR2' }, 'junk', null, 42, { id: 'b', name: 'B.CR2' }],
  })));
  const mixedDst = makeStub();
  const mixedRes = await importBundle(mixedDst.deps, mixed.finish());
  assert(mixedRes.photos === 2, `only the real records are imported (${mixedRes.photos})`);
  assert(mixedDst.photos.size === 2, 'and stored');
  assert(mixedRes.offline === 2, 'both are offline, having no originals in the archive');

  const cat = [...dst.catalogs.values()][0];
  assert(cat.name === 'Imported catalog', 'a blank catalog name becomes a real one');
  assert(cat.notes === '', 'a non-string notes field becomes empty');
  assert(cat.coverId === null, 'a cover id that is not in the bundle is dropped');
}

// ---------------------------------------------------------------------------
// 10. normalizeEditState in isolation
// ---------------------------------------------------------------------------

{
  assert(equal(normalizeEditState(null), DEFAULT_EDIT_STATE), 'null normalizes to the default state');
  assert(equal(normalizeEditState('nope'), DEFAULT_EDIT_STATE), 'a string normalizes to the default');
  assert(equal(normalizeEditState(richState(3)), richState(3)),
    'a valid state passes through unchanged');
  const partial = normalizeEditState({ exposureEv: 1.5, filmStockId: 'tri-x-400' });
  assert(partial.exposureEv === 1.5 && partial.filmStockId === 'tri-x-400',
    'known keys are taken');
  assert(partial.contrast === 0, 'and unknown ones keep the default');
  const noScan = normalizeEditState({ ...richState(1), scan: null });
  assert(noScan.scan === null, 'scan: null stays null — not every photograph is a scan');
  assert(normalizeEditState({ grainSizeUm: -3 }).grainSizeUm === null,
    'a negative grain size falls back to the stock default');
  assert(normalizeEditState({ bwMixer: { r: 9, g: 0, b: 0 } }).bwMixer!.r === 4,
    'the mono mixer clamps');
}

// ---------------------------------------------------------------------------
// 11. Entry-name safety
// ---------------------------------------------------------------------------

{
  assert(safeEntryName('IMG_0001.CR2', 'x') === 'IMG_0001.CR2', 'a normal name is untouched');
  assert(safeEntryName('/etc/passwd', 'x') === 'passwd', 'a path keeps only its leaf');
  assert(safeEntryName('..\\..\\evil.raw', 'x') === 'evil.raw', 'a Windows path keeps only its leaf');
  assert(safeEntryName('..', 'fallback') === 'fallback', 'a dotdot name becomes the fallback');
  assert(safeEntryName('', 'fallback') === 'fallback', 'an empty name becomes the fallback');
  assert(safeEntryName('a\u0000b.raw', 'x') === 'a_b.raw', 'control characters are replaced');
  assert(safeEntryName('x'.repeat(500) + '.raw', 'f').length <= 200, 'long names are trimmed');

  // Two photographs with the same filename must not collide in the archive.
  const stub = makeStub();
  const cat: Catalog = {
    id: 'c', name: 'dupes', createdAt: 1, modifiedAt: 1, photoCount: 2, coverId: null, notes: '',
  };
  stub.catalogs.set('c', cat);
  makePhoto(stub, 'c', 1, { name: 'DSC_0001.NEF' });
  makePhoto(stub, 'c', 2, { name: 'DSC_0001.NEF' });
  makePhoto(stub, 'c', 3, { name: '/tmp/../DSC_0002.NEF' });
  const bytes = await exportBundle(stub.deps, 'c', { includeOriginals: true, photoIds: null });
  const reader = codec.openReader(bytes);
  const originals = reader.names().filter((n) => n.startsWith(ORIGINALS_PREFIX));
  reader.close();
  assert(originals.length === 3, 'three distinct original entries are written');
  assert(new Set(originals).size === 3, 'and their names do not collide');
  assert(originals.some((n) => n === 'originals/DSC_0002.NEF'),
    'a name containing a path is stored by its leaf');
  const dst = makeStub();
  await importBundle(dst.deps, bytes);
  const restored = [...dst.photos.values()];
  assert(restored.length === 3, 'all three come back');
  assert(restored.every((p) => p.bytes !== null && p.bytes.length > 0),
    'each with its own original bytes');
  const sizes = restored.map((p) => p.bytes!.length).sort((a, b) => a - b);
  assert(equal(sizes, [20_001, 20_002, 20_003]), 'and the bytes are not swapped between them');

  // The adversarial case for collision naming: one photograph is already
  // called what the disambiguator would produce for another.
  const nasty = makeStub();
  nasty.catalogs.set('n', {
    id: 'n', name: 'nasty', createdAt: 1, modifiedAt: 1, photoCount: 3, coverId: null, notes: '',
  });
  makePhoto(nasty, 'n', 1, { name: 'a.raw' });
  makePhoto(nasty, 'n', 2, { name: 'a.raw' });
  makePhoto(nasty, 'n', 3, { name: '1-a.raw' });
  const nastyBytes = await exportBundle(nasty.deps, 'n', {
    includeOriginals: true, photoIds: null,
  });
  const nastyReader = codec.openReader(nastyBytes);
  const nastyNames = nastyReader.names().filter((n) => n.startsWith(ORIGINALS_PREFIX));
  nastyReader.close();
  assert(new Set(nastyNames).size === 3, 'colliding names resolve to three distinct entries');
  const nastyDst = makeStub();
  await importBundle(nastyDst.deps, nastyBytes);
  const nastySizes = [...nastyDst.photos.values()].map((p) => p.bytes!.length).sort((a, b) => a - b);
  assert(equal(nastySizes, [20_001, 20_002, 20_003]),
    'and each photograph still gets its own bytes back');
}

// ---------------------------------------------------------------------------
// 12. Export edge cases
// ---------------------------------------------------------------------------

{
  const stub = makeStub();
  await throwsWith(
    () => exportBundle(stub.deps, 'no-such-catalog', { includeOriginals: false, photoIds: null }),
    'does not exist', 'exporting a catalog that does not exist fails cleanly',
  );

  // An empty catalog is a valid bundle.
  const empty = await stub.deps.createCatalog('Empty');
  const bytes = await exportBundle(stub.deps, empty.id, {
    includeOriginals: true, photoIds: null,
  });
  const dst = makeStub();
  const res = await importBundle(dst.deps, bytes);
  assert(res.photos === 0 && dst.catalogs.size === 1, 'an empty catalog round-trips');

  // A photograph whose source cannot be read still exports; it lands offline.
  const cat = await stub.deps.createCatalog('Half offline');
  makePhoto(stub, cat.id, 10);
  makePhoto(stub, cat.id, 11);
  stub.photos.get('photo-11')!.bytes = null; // source gone
  stub.photos.get('photo-11')!.thumb = null; // and no thumbnail either
  const bytes2 = await exportBundle(stub.deps, cat.id, {
    includeOriginals: true, photoIds: null,
  });
  const dst2 = makeStub();
  const res2 = await importBundle(dst2.deps, bytes2);
  assert(res2.photos === 2, 'both photographs are exported');
  assert(res2.offline === 1, 'the one whose source could not be read imports offline');
  const gone = [...dst2.photos.values()].find((p) => p.entry.name === 'IMG_0011.CR2')!;
  assert(gone.entry.offline === true && gone.thumb === null,
    'and it carries no thumbnail it never had');
  assert(gone.sizeBytes === 20_011, 'while keeping the size that relink will match on');
}

// ---------------------------------------------------------------------------
// 13. Relink by filename and size
// ---------------------------------------------------------------------------

interface StubFile { kind: string; name: string; getFile(): Promise<{ name: string; size: number }> }
function fileHandle(name: string, size: number): StubFile {
  return { kind: 'file', name, getFile: async () => ({ name, size }) };
}
function dirHandle(children: unknown[]): { kind: string; values(): AsyncIterable<unknown> } {
  return {
    kind: 'directory',
    values(): AsyncIterable<unknown> {
      return {
        async *[Symbol.asyncIterator]() {
          for (const c of children) yield c;
        },
      };
    },
  };
}

{
  const src = makeStub();
  seedCatalog(src, 4);
  const bytes = await exportBundle(src.deps, 'src-cat', {
    includeOriginals: false, photoIds: null,
  });
  const dst = makeStub();
  const res = await importBundle(dst.deps, bytes);
  const catId = res.catalogId;
  assert(res.offline === 5, 'the imported catalog starts fully offline');

  // The folder the photographer points at: two exact matches, one right name
  // with the wrong size (a different file that happens to share a name), one
  // exact match nested a folder deep, and one unrelated file.
  const nested = dirHandle([fileHandle('IMG_0002.CR2', 20_002)]);
  const root = dirHandle([
    fileHandle('IMG_0000.CR2', 20_000),
    fileHandle('IMG_0001.CR2', 999),          // same name, wrong size
    fileHandle('unrelated.jpg', 1234),
    nested,
  ]);

  const progress: number[] = [];
  const result = await relinkDirectory(dst.deps, catId, root, (p) => progress.push(p.done));
  assert(result.matched === 2, `two photographs are re-attached (${result.matched})`);
  assert(equal([...result.unmatched].sort(), ['IMG_0000.CR2', 'IMG_0001.CR2', 'IMG_0003.CR2']),
    `unmatched is reported by name (${result.unmatched.join(', ')})`);
  assert(result.unmatched.includes('IMG_0001.CR2'),
    'a file with the right name but the wrong size is NOT matched');
  assert(result.unmatched.includes('IMG_0003.CR2'), 'a file that is not there is not matched');
  assert(!result.unmatched.includes('IMG_0002.CR2'), 'a nested folder is walked');
  assert(result.matched + result.unmatched.length === 5, 'every offline photograph is accounted for');
  assert(progress.length === 5, 'relink reports progress per photograph');

  assert(dst.relinked.length === 2, 'only the matches are attached');
  const attached = dst.relinked.find((r) => dst.photos.get(r.id)!.entry.name === 'IMG_0000.CR2')!;
  assert(attached.size === 20_000, 'the attached handle carries the matched size');
  assert((attached.handle as StubFile).name === 'IMG_0000.CR2',
    'and it is the handle of the file that matched');
  const stillOffline = [...dst.photos.values()].filter(
    (p) => p.entry.catalogId === catId && p.entry.offline,
  );
  assert(stillOffline.length === 3, 'the rest stay offline and relinkable');

  // Relinking again is idempotent: nothing left to match.
  const again = await relinkDirectory(dst.deps, catId, root);
  assert(again.matched === 0 && again.unmatched.length === 3,
    'a second relink finds nothing new and reports the rest');

  // A catalog with nothing offline short-circuits.
  const none = await relinkDirectory(dst.deps, 'src-cat', root);
  assert(none.matched === 0 && none.unmatched.length === 0, 'a catalog with no offline photos is a no-op');

  // Case-insensitive filesystems: the name match is case-insensitive.
  const caseRoot = dirHandle([fileHandle('img_0003.cr2', 20_003)]);
  const caseRes = await relinkDirectory(dst.deps, catId, caseRoot);
  assert(caseRes.matched === 1, 'filename matching is case-insensitive');

  await throwsWith(() => relinkDirectory(dst.deps, catId, null), 'directory handle',
    'relink without a directory handle fails clearly');
  await throwsWith(() => relinkDirectory(dst.deps, catId, { nope: true }), 'directory handle',
    'relink with something that is not a directory handle fails clearly');
}

{
  // Unknown recorded size: match on a unique filename, refuse an ambiguous one.
  const dst = makeStub();
  const cat = await dst.deps.createCatalog('legacy');
  makePhoto(dst, cat.id, 20, { offline: true, name: 'UNIQUE.CR2' });
  makePhoto(dst, cat.id, 21, { offline: true, name: 'AMBIGUOUS.CR2' });
  dst.photos.get('photo-20')!.sizeBytes = null;
  dst.photos.get('photo-21')!.sizeBytes = null;
  const root = dirHandle([
    fileHandle('UNIQUE.CR2', 4242),
    fileHandle('AMBIGUOUS.CR2', 100),
    dirHandle([fileHandle('AMBIGUOUS.CR2', 200)]),
  ]);
  const res = await relinkDirectory(dst.deps, cat.id, root);
  assert(res.matched === 1, 'an unknown size matches on a unique filename');
  assert(res.unmatched.includes('AMBIGUOUS.CR2'),
    'and refuses to guess when two files share the name');
  assert(dst.relinked[0].size === 4242, 'the file size is recorded on relink');
}

// ---------------------------------------------------------------------------
// 14. Scale: a 500-photograph catalog
// ---------------------------------------------------------------------------

{
  const src = makeStub();
  const cat: Catalog = {
    id: 'big', name: 'Big shoot', createdAt: 1, modifiedAt: 2,
    photoCount: 500, coverId: null, notes: '',
  };
  src.catalogs.set('big', cat);
  for (let i = 0; i < 500; i++) makePhoto(src, 'big', i);
  const t0 = Date.now();
  const bytes = await exportBundle(src.deps, 'big', { includeOriginals: true, photoIds: null });
  const tExport = Date.now() - t0;
  const t1 = Date.now();
  const dst = makeStub();
  const res = await importBundle(dst.deps, bytes);
  const tImport = Date.now() - t1;
  console.log(
    `  500 photographs: export ${tExport} ms, import ${tImport} ms, `
    + `${(bytes.length / (1 << 20)).toFixed(1)} MB`,
  );
  assert(res.photos === 500, 'a 500-photograph catalog round-trips');
  assert(dst.photos.size === 500, 'and every entry is stored');
  assert(tExport < 5000 && tImport < 5000, `and it is not slow (${tExport} / ${tImport} ms)`);
  const sample = [...dst.photos.values()].find((p) => p.entry.name === 'IMG_0250.CR2')!;
  assert(equal(sample.entry.editState, richState(250)), 'a sampled edit state is exact');
  assert(sample.bytes!.length === 20_250 && sample.bytes![0] === (250 & 0xff),
    'and its original bytes are the right ones');
}

// ---------------------------------------------------------------------------
// 15. Chunked writer and range-backed reader (docs/contracts.md section 2)
// ---------------------------------------------------------------------------

{
  // The two writers must produce the same archive, byte for byte: one hands it
  // over in a single buffer, the other in Blob parts as it goes.
  const src = makeStub();
  const cat = seedCatalog(src, 6);
  const whole = await exportBundle(src.deps, cat.id, { includeOriginals: true, photoIds: null });
  const blob = await exportBundleBlob(src.deps, cat.id, { includeOriginals: true, photoIds: null });
  const streamed = new Uint8Array(await blob.arrayBuffer());
  assert(streamed.length === whole.length, `streamed archive length (${streamed.length} vs ${whole.length})`);
  // The only byte that legitimately differs between two exports of the same
  // catalog is the manifest's `exportedAt`; normalize it and require the rest
  // to be identical, entry for entry.
  const readAll = (bytes: Uint8Array): Record<string, string> => {
    const r = codec.openReader(bytes);
    try {
      const out: Record<string, string> = {};
      for (const n of r.names()) {
        const data = r.read(n);
        if (n === MANIFEST_ENTRY) {
          const m = JSON.parse(dec.decode(data)) as Record<string, unknown>;
          delete m.exportedAt;
          out[n] = stable(m);
        } else {
          out[n] = `${data.length}:${[...data.slice(0, 64)].join(',')}:${[...data.slice(-64)].join(',')}`;
        }
      }
      return out;
    } finally {
      r.close();
    }
  };
  assert(equal(readAll(whole), readAll(streamed)),
    'the streamed archive holds exactly the same entries, byte for byte');
  let diff = 0;
  for (let i = 0; i < whole.length; i++) if (whole[i] !== streamed[i]) diff++;
  assert(diff <= 13, `and differs only in the export timestamp (${diff} bytes)`);
  assert(blob.type === 'application/zip', 'and it is a zip Blob');

  // The range reader imports the same catalog as the in-memory reader, field
  // for field, without the archive ever being materialized.
  const viaMemory = makeStub();
  const memResult = await importBundle(viaMemory.deps, whole);
  const viaRange = makeStub();
  const rangeResult = await importBundleFrom(viaRange.deps, blobRangeSource(blob));
  assert(
    rangeResult.photos === memResult.photos && rangeResult.styles === memResult.styles
    && rangeResult.offline === memResult.offline,
    `the range import restores the same counts (${JSON.stringify(rangeResult)})`,
  );
  const byName = (stub: Stub): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const p of stub.photos.values()) {
      // Ids are re-minted per import, so compare everything else.
      const { id, catalogId, ...rest } = p.entry;
      void id;
      void catalogId;
      out[p.entry.name] = {
        ...rest,
        variantOfName: p.entry.variantOf
          ? [...stub.photos.values()].find((q) => q.entry.id === p.entry.variantOf)?.entry.name ?? null
          : null,
        variantOf: null,
        snapshots: p.entry.snapshots.map((sn) => ({ ...sn, id: '' })),
        thumbLen: p.thumb?.length ?? null,
        bytesLen: p.bytes?.length ?? null,
        sizeBytes: p.sizeBytes,
      };
    }
    return out;
  };
  assert(
    equal(byName(viaRange), byName(viaMemory)),
    'every restored field matches the in-memory import',
  );
  assert(openSessions() === 0, 'no wasm bundle session is left open');
}

{
  // Hostile and broken range sources: an error, never a hang and never a
  // half-built catalog.
  const src = makeStub();
  const cat = seedCatalog(src, 3);
  const blob = await exportBundleBlob(src.deps, cat.id, { includeOriginals: true, photoIds: null });
  const bytes = new Uint8Array(await blob.arrayBuffer());

  const sourceOf = (data: Uint8Array, sizeOverride?: number) => ({
    size: sizeOverride ?? data.length,
    async read(offset: number, length: number): Promise<Uint8Array> {
      return data.slice(offset, offset + length);
    },
  });

  // Truncation at every 997th byte (a full sweep of a 60 KB archive would be
  // slow; the stride still crosses every record type).
  let refused = 0;
  for (let cut = 0; cut < bytes.length; cut += 997) {
    try {
      await importBundleFrom(makeStub().deps, sourceOf(bytes.slice(0, cut)));
    } catch {
      refused++;
      continue;
    }
    assert(false, `a ${cut}-byte truncation imported`);
  }
  assert(refused > 20, `every truncation was refused (${refused} of them)`);

  // A source that lies about its size, in both directions.
  await throwsWith(
    () => importBundleFrom(makeStub().deps, sourceOf(bytes, bytes.length + 4096)),
    '', 'a size that overshoots the file is refused',
  );
  await throwsWith(
    () => importBundleFrom(makeStub().deps, sourceOf(bytes, Math.floor(bytes.length / 2))),
    '', 'a size that undershoots the file is refused',
  );
  // A source that returns short reads.
  await throwsWith(
    () => importBundleFrom(makeStub().deps, {
      size: bytes.length,
      async read(offset: number, length: number): Promise<Uint8Array> {
        return bytes.slice(offset, offset + Math.max(0, length - 1));
      },
    }),
    'truncated', 'a short read is reported as a truncated file',
  );
  // Random bytes, and a bundle whose payload was corrupted after the fact.
  const random = new Uint8Array(4096);
  for (let i = 0; i < random.length; i++) random[i] = (i * 137 + 11) & 0xff;
  await throwsWith(
    () => importBundleFrom(makeStub().deps, sourceOf(random)),
    '', 'random bytes are not a bundle',
  );
  const corrupt = bytes.slice();
  // Flip a byte inside the first stored payload (past the local header).
  corrupt[64] ^= 0xff;
  await throwsWith(
    () => importBundleFrom(makeStub().deps, sourceOf(corrupt)),
    '', 'a corrupted payload is caught by the CRC',
  );
  assert(openSessions() === 0, 'no wasm session leaks after any of the failures');
}

// ---------------------------------------------------------------------------
// 16. Scale: a 1 GB catalog, written and read without holding it
// ---------------------------------------------------------------------------

{
  const MB = 1 << 20;
  const PHOTOS = 100;
  const SIZE = 10 * MB; // 1.0 GB of originals
  const src = makeStub();
  const cat: Catalog = {
    id: 'huge', name: 'A 1 GB shoot', createdAt: 1, modifiedAt: 2,
    photoCount: PHOTOS, coverId: null, notes: '',
  };
  src.catalogs.set('huge', cat);
  // One shared buffer behind every photo: the stub hands out a fresh slice per
  // read, so the export still sees PHOTOS distinct entries.
  const payload = new Uint8Array(SIZE);
  for (let i = 0; i < SIZE; i += 4093) payload[i] = (i * 31) & 0xff;
  for (let i = 0; i < PHOTOS; i++) {
    const entry = makePhoto(src, 'huge', i);
    const rec = src.photos.get(entry.id)!;
    rec.bytes = payload;
    rec.sizeBytes = SIZE;
    rec.thumb = jpegBytes(i, 512);
  }

  const before = wasmMemory.buffer.byteLength;
  const t0 = Date.now();
  const blob = await exportBundleBlob(src.deps, 'huge', { includeOriginals: true, photoIds: null });
  const exportMs = Date.now() - t0;
  const afterExport = wasmMemory.buffer.byteLength;

  const t1 = Date.now();
  const dst = makeStub();
  const result = await importBundleFrom(dst.deps, blobRangeSource(blob));
  const importMs = Date.now() - t1;
  const afterImport = wasmMemory.buffer.byteLength;

  console.log(
    `  1 GB catalog: ${(blob.size / MB).toFixed(1)} MB archive, export ${exportMs} ms, `
    + `import ${importMs} ms; wasm heap ${(before / MB).toFixed(1)} -> `
    + `${(afterExport / MB).toFixed(1)} -> ${(afterImport / MB).toFixed(1)} MB `
    + `(one entry is ${(SIZE / MB).toFixed(1)} MB)`,
  );
  assert(blob.size > PHOTOS * SIZE, `the archive really is ${(blob.size / MB).toFixed(0)} MB`);
  assert(result.photos === PHOTOS, `every photograph came back (${result.photos})`);
  assert(
    afterExport - before <= 4 * SIZE,
    `the export grew the wasm heap by ${((afterExport - before) / MB).toFixed(1)} MB; `
    + 'it must stay at a few entries, not the archive',
  );
  assert(
    afterImport - afterExport <= 4 * SIZE,
    `the import grew the wasm heap by ${((afterImport - afterExport) / MB).toFixed(1)} MB`,
  );
  assert(
    afterImport < blob.size / 4,
    `the wasm heap (${(afterImport / MB).toFixed(1)} MB) is far below the archive`,
  );
  // And the contents survived: spot-check a photograph end to end.
  const sample = [...dst.photos.values()].find((p) => p.entry.name === 'IMG_0042.CR2')!;
  assert(sample.bytes!.length === SIZE, 'a 10 MB original round-trips at full length');
  assert(
    sample.bytes![4093 * 100] === payload[4093 * 100] && sample.bytes![SIZE - 1] === payload[SIZE - 1],
    'and its bytes are the ones that went in',
  );
  assert(equal(sample.entry.editState, richState(42)), 'and its edit state is exact');
  assert(openSessions() === 0, 'no wasm session is left open after a 1 GB round trip');
}

// ---------------------------------------------------------------------------
console.log(`\nselftest: ${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`selftest FAILED: ${failures} failing check(s)`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log('selftest OK');
}
