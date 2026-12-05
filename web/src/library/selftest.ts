// Node-runnable selftest for the library catalog: node web/src/library/selftest.ts
// (node's type stripping executes it directly; module specifiers are built at
// runtime because extensionless static imports do not resolve under node and
// literal '.ts' specifiers are rejected by the frozen tsconfig).
//
// Installs a minimal in-memory IndexedDB stub covering only the surface the
// module uses (open/onupgradeneeded/onsuccess/onerror, databases,
// createObjectStore, transaction/objectStore, put/get/getAll/getAllKeys/
// delete) plus a localStorage stub, fake Files and FileSystemFileHandles.
//
// Covers: add/dedup, the sort and filter matrices, onChange coalescing,
// editState persistence roundtrips, remove, permission flows, corrupt-record
// recovery, the verified copy out of the database the previous product name
// wrote (including its rollback and its idempotence), and — for v0.5 — the
// verified v1 migration (including its rollback and its idempotence),
// catalog CRUD, active-catalog persistence,
// move/copy, variants and parent deletion, snapshots, styles, settings, the
// offline flag, storage status, and a 10 000-entry list/filter benchmark.

import type {
  EditState, ImageMeta, LibraryFilter, PhotoEntry, Preset, Rating,
} from '../types';

// --- console.warn capture (the module logs once on corrupt content) ---------

const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(' '));
};

// --- deterministic clock (addedAt ordering) ---------------------------------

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
  fail(err: unknown): void {
    queueMicrotask(() => {
      this.error = err;
      this.onerror?.();
    });
  }
}

// Emulate IndexedDB's structured clone on write/read; Blobs and handle
// objects (methods, not cloneable here) are stored by reference like
// Chromium stores them specially.
function cloneVal(v: unknown): unknown {
  if (v instanceof Blob) return v;
  try {
    return structuredClone(v);
  } catch {
    return v;
  }
}

/** Write fault injection: return false to swallow a put and still report success. */
type WriteFilter = (db: string, store: string, key: IDBValidKey) => boolean;

class FakeStore {
  map: Map<IDBValidKey, unknown>;
  dbName: string;
  storeName: string;
  accept: WriteFilter;
  constructor(
    map: Map<IDBValidKey, unknown>, dbName: string, storeName: string, accept: WriteFilter,
  ) {
    this.map = map;
    this.dbName = dbName;
    this.storeName = storeName;
    this.accept = accept;
  }
  put(value: unknown, key: IDBValidKey): FakeRequest {
    const r = new FakeRequest();
    if (this.accept(this.dbName, this.storeName, key)) this.map.set(key, cloneVal(value));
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
  accept: WriteFilter = () => true;
  objectStoreNames = {
    contains: (n: string): boolean => this.stores.has(n),
    get length(): number {
      return 0;
    },
  };
  createObjectStore(n: string): FakeStore {
    if (!this.stores.has(n)) this.stores.set(n, new Map());
    return new FakeStore(this.stores.get(n)!, this.name, n, this.accept);
  }
  close(): void {
    /* nothing to release in memory */
  }
  transaction(_names: string | string[], _mode?: string): { objectStore: (n: string) => FakeStore } {
    return {
      objectStore: (n: string) => {
        const m = this.stores.get(n);
        if (!m) throw new Error(`no object store ${n}`);
        return new FakeStore(m, this.name, n, this.accept);
      },
    };
  }
}

class FakeFactory {
  dbs = new Map<string, { db: FakeDB; version: number }>();
  failOpen = false;
  /** Injected write faults, shared by every database this factory hands out. */
  accept: WriteFilter = () => true;
  async databases(): Promise<{ name: string; version: number }[]> {
    return [...this.dbs.entries()].map(([name, rec]) => ({ name, version: rec.version }));
  }
  open(name: string, version?: number): FakeRequest<FakeDB> {
    const req = new FakeRequest<FakeDB>();
    if (this.failOpen) {
      req.fail(new Error('open refused'));
      return req;
    }
    let rec = this.dbs.get(name);
    if (!rec) {
      const db = new FakeDB();
      db.name = name;
      db.accept = (d, s, k) => this.accept(d, s, k);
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
  getItem(k: string): string | null {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, String(v));
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
  clear(): void {
    this.map.clear();
  }
  key(i: number): string | null {
    return [...this.map.keys()][i] ?? null;
  }
  get length(): number {
    return this.map.size;
  }
}

let factory = new FakeFactory();
let storage = new FakeStorage();
(globalThis as Record<string, unknown>).indexedDB = factory;
(globalThis as Record<string, unknown>).localStorage = storage;

function freshWorld(): FakeFactory {
  factory = new FakeFactory();
  storage = new FakeStorage();
  (globalThis as Record<string, unknown>).indexedDB = factory;
  (globalThis as Record<string, unknown>).localStorage = storage;
  return factory;
}

const DB = 'lumiere.v1';
/** The database the previous product name wrote; the rename copies out of it. */
const LEGACY_DB = 'photolab.v2';
const V1DB = 'photolab.catalog.v1';
const PRESETS_KEY = 'photolab.presets.v1';

function dbStore(world: FakeFactory, store: string, name = DB): Map<IDBValidKey, unknown> {
  return world.dbs.get(name)!.db.stores.get(store)!;
}

function makeDb(world: FakeFactory, name: string, stores: string[]): FakeDB {
  const db = new FakeDB();
  db.name = name;
  db.accept = (d, s, k) => world.accept(d, s, k);
  for (const s of stores) db.createObjectStore(s);
  world.dbs.set(name, { db, version: 1 });
  return db;
}

// --- module imports (index.ts re-exports ./thumbs at runtime) ---------------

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
const libMod = (await import('./index' + '.ts')) as typeof import('./index');
const { DEFAULT_EDIT_STATE } = types;
const {
  createCatalog, DEFAULT_CATALOG_ID, exportStylesJson, importStylesJson,
  setBundleCodec,
  // v0.7: the remaining facets and smart albums (docs/catalog.md section 6)
  ALL_PHOTOS, SETTING_SMART_ALBUMS, collectFacets, deleteSmartAlbum,
  evaluateSmartAlbum, isEmptyFilter, listSmartAlbums, listAllSmartAlbums,
  pruneSmartAlbums, renameSmartAlbum, sanitizeFilter, saveSmartAlbum,
  selectEntries,
} = libMod;
type LibraryFilterV7 = import('./smart').LibraryFilterV7;

// --- tiny harness -----------------------------------------------------------

let passed = 0;
let failed = 0;

function check(cond: boolean, msg: string): void {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`FAIL: ${msg}`);
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function drain(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

const ALL: LibraryFilter = {
  minRating: 0, flags: null, text: '',
  labels: null, hasEdits: false, variantsOnly: false, offlineOnly: false,
};
function F(over: Partial<LibraryFilter> = {}): LibraryFilter {
  return { ...ALL, ...over };
}
/** The same, with the v0.7 facets (../library/smart.ts) available. */
function FV(over: Partial<LibraryFilterV7> = {}): LibraryFilterV7 {
  return { ...ALL_PHOTOS, ...over };
}

function makeFile(name: string, size: number, fill = 7): File {
  const b = new Uint8Array(size);
  b.fill(fill);
  return new File([b], name);
}

function fullMeta(make: string, model: string): ImageMeta {
  return {
    camera_make: make, camera_model: model,
    iso: 100, exposure_time_s: 0.01, f_number: 2.8, focal_mm: 50,
    lens: null, captured_at: null,
  };
}

/** Real ISO stops, used by the v0.7 facet tests and the benchmark fixture. */
const ISO_LADDER = [100, 200, 400, 800, 1600, 3200];

interface HandleOpts {
  query?: string;
  request?: string;
  failGetFile?: boolean;
  noPermApi?: boolean;
}

function makeHandle(name: string, bytes: Uint8Array<ArrayBuffer>, opts: HandleOpts = {}) {
  const stats = { queried: 0, requested: 0, lastMode: '' };
  const h: Record<string, unknown> = {
    kind: 'file',
    name,
    getFile: async (): Promise<File> => {
      if (opts.failGetFile) throw new Error('source gone');
      return new File([bytes], name);
    },
  };
  if (!opts.noPermApi) {
    h.queryPermission = async (d: { mode: string }): Promise<string> => {
      stats.queried += 1;
      stats.lastMode = d.mode;
      return opts.query ?? 'granted';
    };
    h.requestPermission = async (d: { mode: string }): Promise<string> => {
      stats.requested += 1;
      stats.lastMode = d.mode;
      return opts.request ?? 'granted';
    };
  }
  return { h: h as unknown, stats, opts };
}

// --- 1. empty catalog --------------------------------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  check((await cat.count()) === 0, 'empty catalog counts 0');
  check((await cat.list('addedAt', false, F())).length === 0, 'empty catalog lists nothing');
  check((await cat.get('nope')) === null, 'get on unknown id is null');
  check((await cat.getFileBytes('nope')) === null, 'getFileBytes on unknown id is null');
  check((await cat.getThumbnail('nope')) === null, 'getThumbnail on unknown id is null');
  const cats = await cat.listCatalogs();
  check(cats.length === 1 && cats[0].id === DEFAULT_CATALOG_ID, 'a first run has exactly one catalog');
  check(cats[0].name === 'Library', 'the default catalog is named Library');
  check(cat.activeCatalogId() === DEFAULT_CATALOG_ID, 'the default catalog is active');
}

// --- 2. addFiles basics ------------------------------------------------------
{
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  const added = await cat.addFiles([
    makeFile('a.raw', 100), makeFile('b.raw', 200), makeFile('c.raw', 300),
  ]);
  check(added.length === 3, 'addFiles returns one entry per file');
  check(new Set(added.map((e) => e.id)).size === 3, 'entry ids are unique');
  check(added.every((e) => !e.hasHandle), 'dropped files have hasHandle=false');
  check(added.every((e) => e.rating === 0 && e.flag === 'none'), 'new entries start unrated/unflagged');
  check(added.every((e) => e.editState === null && e.meta === null), 'new entries start untouched');
  check(added.every((e) => e.capturedAt === null && e.width === 0 && e.height === 0), 'capture data unknown until scanned');
  check(added.every((e) => e.catalogId === DEFAULT_CATALOG_ID), 'new entries land in the active catalog');
  check(added.every((e) => e.variantOf === null && e.snapshots.length === 0), 'new entries are not variants and carry no snapshots');
  check(added.every((e) => e.keywords.length === 0 && e.colorLabel === 0 && !e.offline), 'new entries start unlabelled and online');
  check(added[0].name === 'a.raw' && added[2].name === 'c.raw', 'names preserved');
  check(added[0].addedAt < added[1].addedAt && added[1].addedAt < added[2].addedAt, 'addedAt increases in add order');
  check((await cat.count()) === 3, 'count is 3 after adding 3');

  const persisted = dbStore(world, 'photos');
  check(persisted.size === 3, 'entries persisted to the photos store');
  const rec = persisted.get(added[0].id) as Record<string, unknown>;
  check(rec !== undefined && !('hasHandle' in rec), 'persisted record omits runtime-only hasHandle');
  check(rec.sizeBytes === 100, 'persisted record carries sizeBytes for dedup');
  check(rec.catalogId === DEFAULT_CATALOG_ID, 'persisted record carries its catalog id');
  check(deepEqual(rec, JSON.parse(JSON.stringify(rec))), 'persisted record is plain JSON');
  const cats = await cat.listCatalogs();
  check(cats[0].photoCount === 3, 'the catalog record tracks its photo count');
}

// --- 3. dedup by (name, size) ------------------------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const [first] = await cat.addFiles([makeFile('dup.raw', 500)]);
  const [again] = await cat.addFiles([makeFile('dup.raw', 500, 9)]);
  check(again.id === first.id, 're-adding same (name, size) returns the existing entry');
  check((await cat.count()) === 1, 'dedup does not create a second entry');
  const [other] = await cat.addFiles([makeFile('dup.raw', 501)]);
  check(other.id !== first.id, 'same name with different size is a new entry');
  check((await cat.count()) === 2, 'count reflects the new entry');
  const batch = await cat.addFiles([makeFile('batch.raw', 42), makeFile('batch.raw', 42)]);
  check(batch.length === 2 && batch[0].id === batch[1].id, 'within-batch duplicates collapse to one entry');
  check((await cat.count()) === 3, 'batch dup adds only one entry');
}

// --- 4. session byte path ----------------------------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const content = new Uint8Array(64);
  for (let i = 0; i < content.length; i++) content[i] = i;
  let reads = 0;
  const countingFile = {
    name: 'sess.raw',
    size: content.byteLength,
    arrayBuffer: async (): Promise<ArrayBuffer> => {
      reads += 1;
      return content.slice().buffer;
    },
  } as unknown as File;
  const [e] = await cat.addFiles([countingFile]);
  const bytes = await cat.getFileBytes(e.id);
  check(bytes !== null && bytes.length === 64 && bytes[10] === 10 && bytes[63] === 63, 'session bytes match the dropped file');
  const bytes2 = await cat.getFileBytes(e.id);
  check(bytes2 !== null && reads === 1, 'second read is served by the session byte cache');

  const failingFile = {
    name: 'gone.raw',
    size: 10,
    arrayBuffer: async (): Promise<ArrayBuffer> => {
      throw new Error('file moved');
    },
  } as unknown as File;
  const [g] = await cat.addFiles([failingFile]);
  check((await cat.getFileBytes(g.id)) === null, 'unreadable session file reports source offline (null)');
}

// --- 5. addHandles -----------------------------------------------------------
{
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  const hb = new Uint8Array([1, 2, 3, 4, 5]);
  const { h } = makeHandle('handled.raw', hb);
  const added = await cat.addHandles([h]);
  check(added.length === 1 && added[0].hasHandle, 'handle entry has hasHandle=true');
  check(added[0].name === 'handled.raw', 'handle entry name comes from getFile()');
  check(dbStore(world, 'handles').has(added[0].id), 'handle persisted in the handles store');
  check(dbStore(world, 'photos').has(added[0].id), 'handle entry persisted in the photos store');

  // Upgrade path: a session-only entry gains a handle for the same (name, size).
  const [dropped] = await cat.addFiles([makeFile('upgrade.raw', 77)]);
  check(!dropped.hasHandle, 'dropped entry starts without a handle');
  const { h: h2 } = makeHandle('upgrade.raw', new Uint8Array(77));
  const [upgraded] = await cat.addHandles([h2]);
  check(upgraded.id === dropped.id, 'handle for a known (name, size) dedups to the same entry');
  check(upgraded.hasHandle, 'dedup upgrade sets hasHandle=true');
  check(dbStore(world, 'handles').has(dropped.id), 'upgraded entry handle is persisted');
  check((await cat.count()) === 2, 'upgrade does not create a new entry');

  const { h: bad } = makeHandle('bad.raw', new Uint8Array(1), { failGetFile: true });
  const badAdd = await cat.addHandles([bad, null, {}, 42]);
  check(badAdd.length === 0, 'unreadable and non-handle inputs are skipped');
  check((await cat.count()) === 2, 'skipped handles never partially add entries');
}

// --- 6. getFileBytes handle permission flows ---------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const data = new Uint8Array([9, 8, 7]);

  const granted = makeHandle('granted.raw', data, { query: 'granted' });
  const [ge] = await cat.addHandles([granted.h]);
  const gb = await cat.getFileBytes(ge.id);
  check(gb !== null && gb.length === 3 && gb[0] === 9, 'granted handle returns bytes');
  check(granted.stats.requested === 0, 'no requestPermission when already granted');
  check(granted.stats.lastMode === 'read', 'permission is queried with mode read');

  const prompt = makeHandle('prompt.raw', data, { query: 'prompt', request: 'granted' });
  const [pe] = await cat.addHandles([prompt.h]);
  const pb = await cat.getFileBytes(pe.id);
  check(pb !== null && pb.length === 3, 'prompt handle re-requests permission and reads');
  check(prompt.stats.requested === 1, 'requestPermission called exactly once');

  const denied = makeHandle('denied.raw', data, { query: 'prompt', request: 'denied' });
  const [de] = await cat.addHandles([denied.h]);
  check((await cat.getFileBytes(de.id)) === null, 'denied permission reports source offline (null)');
  check(denied.stats.requested === 1, 'denied path did attempt a re-request');

  const bare = makeHandle('bare.raw', data, { noPermApi: true });
  const [be] = await cat.addHandles([bare.h]);
  const bb = await cat.getFileBytes(be.id);
  check(bb !== null && bb.length === 3, 'handle without permission API is treated as granted');

  const flaky = makeHandle('flaky.raw', data);
  const [fe] = await cat.addHandles([flaky.h]);
  flaky.opts.failGetFile = true; // file moved after being added
  check((await cat.getFileBytes(fe.id)) === null, 'handle whose file vanished reports source offline (null)');
}

// --- 7. update ---------------------------------------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const [e] = await cat.addFiles([makeFile('u.raw', 10)]);
  await cat.update(e.id, { rating: 4, flag: 'pick', capturedAt: 123456, width: 6000, height: 4000 });
  const got = (await cat.get(e.id))!;
  check(got.rating === 4 && got.flag === 'pick', 'rating and flag update');
  check(got.capturedAt === 123456 && got.width === 6000 && got.height === 4000, 'capture data updates');
  await cat.update(e.id, { meta: fullMeta('Canon', 'EOS R5') });
  check((await cat.get(e.id))!.meta!.camera_model === 'EOS R5', 'meta updates');

  await cat.update(e.id, { name: 'hax.raw' } as unknown as Parameters<typeof cat.update>[1]);
  check((await cat.get(e.id))!.name === 'u.raw', 'non-updatable keys are ignored');
  let threw = false;
  try {
    await cat.update('missing-id', { rating: 1 });
  } catch {
    threw = true;
  }
  check(!threw, 'update on unknown id is a silent no-op');

  const es: EditState = structuredClone(DEFAULT_EDIT_STATE);
  es.exposureEv = 1.25;
  es.filmStockId = 'kodak-portra-400';
  es.crop = { x: 0.1, y: 0.2, w: 0.5, h: 0.4 };
  es.process.developer = 'xtol';
  es.process.pushStops = 1;
  await cat.update(e.id, { editState: es });
  es.exposureEv = -3; // mutate the caller's object after the update
  check((await cat.get(e.id))!.editState!.exposureEv === 1.25, 'editState is stored by value, not aliased');

  const listed = await cat.list('name', false, F());
  listed[0].rating = 5 as Rating;
  check((await cat.get(e.id))!.rating === 4, 'list returns clones; mutating them does not touch the index');
  const listed2 = await cat.list('name', false, F());
  listed2[0].editState!.exposureEv = -99;
  check((await cat.get(e.id))!.editState!.exposureEv === 1.25, 'list clones are deep: nested editState is not shared');

  // Out-of-contract values never reach the GPU as NaN uniforms.
  await cat.update(e.id, { editState: { exposureEv: 99, tempK: 'warm', grainAmount: NaN } as unknown as EditState });
  const clamped = (await cat.get(e.id))!.editState!;
  check(clamped.exposureEv === 5, 'an out-of-range exposure is clamped to the contract range');
  check(clamped.tempK === 6500 && clamped.grainAmount === 1, 'ill-typed and NaN state fields fall back to the default');
  await cat.update(e.id, { editState: null });
  check((await cat.get(e.id))!.editState === null, 'editState can be cleared back to null');
}

// --- 8. onChange: fires and microtask-coalesces ------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const seeded = await cat.addFiles([makeFile('n1.raw', 1), makeFile('n2.raw', 2)]);
  let fires = 0;
  const unsub = cat.onChange(() => {
    fires += 1;
  });

  await cat.update(seeded[0].id, { rating: 3 });
  await drain();
  check(fires === 1, 'rating update fires onChange');

  await cat.update(seeded[0].id, { flag: 'reject' });
  await drain();
  check(fires === 2, 'flag update fires onChange');

  const p1 = cat.update(seeded[0].id, { rating: 5 });
  const p2 = cat.update(seeded[1].id, { rating: 2 });
  await Promise.all([p1, p2]);
  await drain();
  check(fires === 3, 'same-tick updates coalesce into a single onChange');

  await cat.addFiles([makeFile('n3.raw', 3), makeFile('n4.raw', 4), makeFile('n5.raw', 5)]);
  await drain();
  check(fires === 4, 'one addFiles call with several files fires onChange once');

  await cat.addFiles([makeFile('n3.raw', 3)]);
  await drain();
  check(fires === 4, 'a pure-duplicate addFiles is not a mutation and does not fire');

  await cat.setThumbnail(seeded[0].id, new Blob([new Uint8Array(8)], { type: 'image/jpeg' }));
  await drain();
  check(fires === 5, 'setThumbnail fires onChange');

  await cat.remove(seeded[1].id);
  await drain();
  check(fires === 6, 'remove fires onChange');

  unsub();
  await cat.update(seeded[0].id, { rating: 1 });
  await drain();
  check(fires === 6, 'unsubscribed listener no longer fires');
}

// --- 9. list: sort matrix ----------------------------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  // Added in this order so addedAt is bravo < alpha < Charlie.
  const [bravo] = await cat.addFiles([makeFile('bravo.raw', 10)]);
  const [alpha] = await cat.addFiles([makeFile('alpha.raw', 11)]);
  const [charlie] = await cat.addFiles([makeFile('Charlie.raw', 12)]);
  await cat.update(alpha.id, { capturedAt: 2000, meta: fullMeta('Nikon', 'Z6'), rating: 2 });
  await cat.update(bravo.id, { capturedAt: 1000, meta: fullMeta('Canon', 'R5'), rating: 5 });
  // charlie keeps capturedAt null, meta null, rating 0

  const names = async (key: Parameters<typeof cat.list>[0], desc: boolean, f: LibraryFilter = F()) =>
    (await cat.list(key, desc, f)).map((e) => e.name);

  check(deepEqual(await names('name', false), ['alpha.raw', 'bravo.raw', 'Charlie.raw']), 'name sort asc is case-insensitive');
  check(deepEqual(await names('name', true), ['Charlie.raw', 'bravo.raw', 'alpha.raw']), 'name sort desc reverses');
  check(deepEqual(await names('addedAt', false), ['bravo.raw', 'alpha.raw', 'Charlie.raw']), 'addedAt asc follows add order');
  check(deepEqual(await names('addedAt', true), ['Charlie.raw', 'alpha.raw', 'bravo.raw']), 'addedAt desc reverses');
  check(deepEqual(await names('rating', true), ['bravo.raw', 'alpha.raw', 'Charlie.raw']), 'rating desc puts highest first');
  check(deepEqual(await names('rating', false), ['Charlie.raw', 'alpha.raw', 'bravo.raw']), 'rating asc puts lowest first');
  check(deepEqual(await names('capturedAt', false), ['bravo.raw', 'alpha.raw', 'Charlie.raw']), 'capturedAt asc, null last');
  check(deepEqual(await names('capturedAt', true), ['alpha.raw', 'bravo.raw', 'Charlie.raw']), 'capturedAt desc keeps null last');
  check(deepEqual(await names('camera', false), ['bravo.raw', 'alpha.raw', 'Charlie.raw']), 'camera asc (Canon < Nikon), no-meta last');
  check(deepEqual(await names('camera', true), ['alpha.raw', 'bravo.raw', 'Charlie.raw']), 'camera desc keeps no-meta last');

  // --- 10. list: filter matrix (same fixture) --------------------------------
  check((await names('name', false, F({ minRating: 3 }))).length === 1
    && (await names('name', false, F({ minRating: 3 })))[0] === 'bravo.raw', 'minRating 3 keeps only bravo');
  check(deepEqual(await names('name', false, F({ minRating: 2 })), ['alpha.raw', 'bravo.raw']), 'minRating 2 keeps alpha and bravo');
  check(deepEqual(await names('name', false, F({ minRating: 0 })), ['alpha.raw', 'bravo.raw', 'Charlie.raw']), 'minRating 0 keeps all');

  await cat.update(alpha.id, { flag: 'pick' });
  await cat.update(bravo.id, { flag: 'reject' });
  check(deepEqual(await names('name', false, F({ flags: ['pick'] })), ['alpha.raw']), 'flags [pick] filters to picks');
  check(deepEqual(await names('name', false, F({ flags: ['pick', 'none'] })), ['alpha.raw', 'Charlie.raw']), 'flags [pick, none] filters to both');
  check((await names('name', false, F({ flags: [] }))).length === 0, 'flags [] matches nothing');
  check((await names('name', false, F({ flags: null }))).length === 3, 'flags null matches all');

  check(deepEqual(await names('name', false, F({ text: 'alp' })), ['alpha.raw']), 'text matches name substring');
  check(deepEqual(await names('name', false, F({ text: 'canon' })), ['bravo.raw']), 'text matches camera make, case-insensitive');
  check(deepEqual(await names('name', false, F({ text: 'z6' })), ['alpha.raw']), 'text matches camera model');
  check(deepEqual(await names('name', false, F({ text: 'CHARLIE' })), ['Charlie.raw']), 'text match is case-insensitive both ways');
  check((await names('name', false, F({ text: 'zzz-nomatch' }))).length === 0, 'unmatched text yields empty list');
  check(deepEqual(await names('name', false, F({ text: 'raw', minRating: 2 })), ['alpha.raw', 'bravo.raw']), 'text and minRating combine');
  check((await names('name', false, F({ flags: ['pick'], minRating: 3 }))).length === 0, 'flags and minRating combine');

  // A filter object from a pre-v0.5 caller (no labels/hasEdits/... keys) must
  // behave as "no constraint" rather than filtering everything away.
  const legacy = { minRating: 0, flags: null, text: '' } as unknown as LibraryFilter;
  check((await cat.list('name', false, legacy)).length === 3, 'a filter missing the v0.5 facets constrains nothing');
}

// --- 11. thumbnails ----------------------------------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const [e] = await cat.addFiles([makeFile('t.raw', 10)]);
  const blob = new Blob([new Uint8Array([255, 216, 255])], { type: 'image/jpeg' });
  await cat.setThumbnail(e.id, blob);
  const got = await cat.getThumbnail(e.id);
  check(got !== null && got.size === 3 && got.type === 'image/jpeg', 'thumbnail roundtrips through the thumbs store');
  check((await cat.getThumbnail('unknown')) === null, 'unknown thumbnail is null');
  const cats = await cat.listCatalogs();
  check(cats[0].coverId === e.id, 'the first thumbnail becomes the catalog cover');
}

// --- 12. persistence roundtrip across catalog instances ----------------------
{
  const world = freshWorld();
  const cat1 = createCatalog();
  await cat1.init();
  const [sess] = await cat1.addFiles([makeFile('session.raw', 111)]);
  const handleData = new Uint8Array([4, 4, 4]);
  const handled = makeHandle('handled.raw', handleData);
  const [hand] = await cat1.addHandles([handled.h]);

  const es: EditState = structuredClone(DEFAULT_EDIT_STATE);
  es.exposureEv = -0.5;
  es.filmStockId = 'ilford-hp5-400';
  es.process.developer = 'rodinal-1+50';
  es.process.agitation = 'stand';
  es.scan = {
    sourceType: 'flatbed', stockId: 'kodak-portra-400', monochrome: false,
    baseRect: { x: 0, y: 0, w: 0.1, h: 0.2 }, normalizeRange: true,
    exposureEv: 0.75, contrast: 12,
  };
  await cat1.update(sess.id, { rating: 3, flag: 'pick', capturedAt: 999, editState: es, meta: fullMeta('Fuji', 'X-T5') });
  await cat1.setThumbnail(sess.id, new Blob([new Uint8Array(16)], { type: 'image/jpeg' }));

  const cat2 = createCatalog();
  await cat2.init();
  check((await cat2.count()) === 2, 'second instance loads both persisted entries');
  const s2 = (await cat2.get(sess.id))!;
  check(s2.rating === 3 && s2.flag === 'pick' && s2.capturedAt === 999, 'ratings/flags/capture survive reload');
  check(deepEqual(s2.editState, es), 'editState survives the JSON persistence roundtrip intact');
  check(s2.editState!.scan!.stockId === 'kodak-portra-400', 'the scan block survives reload');
  check(s2.meta!.camera_make === 'Fuji', 'meta survives reload');
  check(!s2.hasHandle, 'session-only entry reloads with hasHandle=false');
  const h2 = (await cat2.get(hand.id))!;
  check(h2.hasHandle, 'handle-backed entry reloads with hasHandle=true');
  check((await cat2.getFileBytes(sess.id)) === null, 'session bytes are gone in a new session (source offline)');
  check((await cat2.get(sess.id))!.offline, 'a failed read marks the entry offline');
  const hb2 = await cat2.getFileBytes(hand.id);
  check(hb2 !== null && hb2.length === 3 && hb2[0] === 4, 'handle bytes are re-readable from the persisted handle');
  check(!(await cat2.get(hand.id))!.offline, 'a readable handle keeps the entry online');
  const [readd] = await cat2.addFiles([makeFile('session.raw', 111, 3)]);
  check(readd.id === sess.id, 're-dropping the same file dedups to the persisted entry');
  check(!(await cat2.get(sess.id))!.offline, 're-dropping the source clears the offline flag');
  const rb = await cat2.getFileBytes(sess.id);
  check(rb !== null && rb.length === 111, 're-drop restores byte access for the session entry');
  const thumb2 = await cat2.getThumbnail(sess.id);
  check(thumb2 !== null && thumb2.size === 16, 'thumbnail survives reload');
  check(dbStore(world, 'photos').size === 2, 'no duplicate records were persisted');
}

// --- 13. remove --------------------------------------------------------------
{
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  const handled = makeHandle('rm.raw', new Uint8Array([1]));
  const [e] = await cat.addHandles([handled.h]);
  await cat.setThumbnail(e.id, new Blob([new Uint8Array(4)], { type: 'image/jpeg' }));
  const [keep] = await cat.addFiles([makeFile('keep.raw', 5)]);

  await cat.remove(e.id);
  check((await cat.get(e.id)) === null, 'removed entry is gone from the index');
  check((await cat.count()) === 1, 'count drops after remove');
  check(!dbStore(world, 'photos').has(e.id), 'remove clears the photos store');
  check(!dbStore(world, 'thumbs').has(e.id), 'remove clears the thumbs store');
  check(!dbStore(world, 'handles').has(e.id), 'remove clears the handles store');
  check((await cat.getThumbnail(e.id)) === null, 'removed thumbnail is unreachable');
  check((await cat.list('name', false, F())).every((x) => x.id !== e.id), 'removed entry never appears in list');
  check((await cat.get(keep.id)) !== null, 'other entries are untouched by remove');
  const stillReadable = await (handled.h as { getFile(): Promise<File> }).getFile();
  check(stillReadable.name === 'rm.raw', 'remove never touches the source file behind the handle');
  check((await cat.listCatalogs())[0].photoCount === 1, 'the catalog photo count follows a remove');
  let threw = false;
  try {
    await cat.remove(e.id);
  } catch {
    threw = true;
  }
  check(!threw, 'removing an already-removed id is a silent no-op');
}

// --- 14. corrupt-record recovery ---------------------------------------------
{
  const world = freshWorld();
  const fdb = makeDb(world, DB, ['catalogs', 'photos', 'thumbs', 'handles', 'styles', 'settings']);
  const photos = fdb.stores.get('photos')!;
  fdb.stores.get('settings')!.set('migration.v1', {
    done: true, at: 1, photos: 0, thumbs: 0, handles: 0, styles: 0,
    verified: true, reason: 'seeded',
  });
  fdb.stores.get('catalogs')!.set(DEFAULT_CATALOG_ID, {
    id: DEFAULT_CATALOG_ID, name: 'Library', createdAt: 1, modifiedAt: 1,
    photoCount: 2, coverId: null, notes: '',
  });
  photos.set('junk-1', 'garbage string');
  photos.set('junk-2', { id: 42, name: 'no-string-id.raw' });
  photos.set('junk-3', { id: 'no-name' });
  photos.set('half', {
    id: 'half', name: 'half.raw',
    rating: 99, flag: 'meh', addedAt: 'yesterday', capturedAt: 'noon',
    width: 'wide', height: -5, meta: 'not-an-object', editState: 12, sizeBytes: 'big',
    colorLabel: 12, keywords: 'not-a-list', snapshots: 'nope', variantOf: 77,
  });
  photos.set('good', {
    id: 'good', name: 'good.raw', addedAt: 5000, capturedAt: 6000,
    meta: fullMeta('Leica', 'M11'), width: 6000, height: 4000,
    rating: 4, flag: 'pick', editState: null, sizeBytes: 123,
    catalogId: DEFAULT_CATALOG_ID, colorLabel: 3, keywords: ['iceland', 'iceland', ''],
    snapshots: [], variantOf: null, offline: false,
  });

  const before = warnings.length;
  let threw = false;
  let cat: ReturnType<typeof createCatalog> | null = null;
  try {
    cat = createCatalog();
    await cat.init();
  } catch {
    threw = true;
  }
  check(!threw, 'corrupt db content never throws out of init');
  check(warnings.length === before + 1, 'corrupt content is logged exactly once');
  check((await cat!.count()) === 2, 'unusable records are skipped, salvageable ones kept');

  const good = (await cat!.get('good'))!;
  check(good.rating === 4 && good.flag === 'pick' && good.meta!.camera_make === 'Leica', 'valid record loads intact');
  check(good.colorLabel === 3, 'a valid colour label loads intact');
  check(deepEqual(good.keywords, ['iceland']), 'duplicate and empty keywords are dropped');
  const half = (await cat!.get('half'))!;
  check(half.rating === 0, 'out-of-range rating is coerced to 0');
  check(half.flag === 'none', 'unknown flag is coerced to none');
  check(half.addedAt === 0 && half.capturedAt === null, 'non-numeric times are coerced');
  check(half.width === 0 && half.height === 0, 'invalid dimensions are coerced to 0');
  check(half.meta === null && half.editState === null, 'ill-typed meta/editState are dropped to null');
  check(half.colorLabel === 0 && deepEqual(half.keywords, []), 'ill-typed label and keywords are coerced');
  check(half.variantOf === null && deepEqual(half.snapshots, []), 'ill-typed variant link and snapshots are coerced');

  const [dedup] = await cat!.addFiles([makeFile('good.raw', 123)]);
  check(dedup.id === 'good', 'sizeBytes from a reloaded record still drives dedup');
}

// --- 15. IndexedDB unavailable: memory-only mode -----------------------------
{
  const world = freshWorld();
  world.failOpen = true;
  const before = warnings.length;
  const cat = createCatalog();
  let threw = false;
  try {
    await cat.init();
  } catch {
    threw = true;
  }
  check(!threw, 'failed IndexedDB open never throws out of init');
  check(warnings.length === before + 1, 'open failure is logged exactly once');
  const [e] = await cat.addFiles([makeFile('mem.raw', 30)]);
  check((await cat.count()) === 1, 'memory-only catalog still adds files');
  const bytes = await cat.getFileBytes(e.id);
  check(bytes !== null && bytes.length === 30, 'memory-only catalog serves session bytes');
  await cat.setThumbnail(e.id, new Blob([new Uint8Array(2)], { type: 'image/jpeg' }));
  const t = await cat.getThumbnail(e.id);
  check(t !== null && t.size === 2, 'memory-only catalog keeps thumbnails in memory');
  check((await cat.list('name', false, F())).length === 1, 'memory-only catalog lists entries');
  check((await cat.listCatalogs()).length === 1, 'memory-only catalog still has an active catalog');
  await cat.remove(e.id);
  check((await cat.count()) === 0, 'memory-only catalog removes entries');
  world.failOpen = false;
}

// ============================================================================
// v0.5 — one database, catalogs, variants, snapshots (docs/catalog.md)
// ============================================================================

// --- 16. migration from a seeded v1 database + localStorage presets ----------

interface V1Seed {
  entries: unknown[];
  thumbs: [string, Blob][];
  handles: [string, unknown][];
}

function seedV1(world: FakeFactory, seed: V1Seed): void {
  const db = makeDb(world, V1DB, ['entries', 'thumbs', 'handles']);
  const entries = db.stores.get('entries')!;
  for (const raw of seed.entries) entries.set((raw as { id: string }).id, raw);
  const thumbs = db.stores.get('thumbs')!;
  for (const [id, blob] of seed.thumbs) thumbs.set(id, blob);
  const handles = db.stores.get('handles')!;
  for (const [id, h] of seed.handles) handles.set(id, h);
}

function v1Entry(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'x', name: 'x.raw', addedAt: 1000, capturedAt: null, meta: null,
    width: 0, height: 0, rating: 0, flag: 'none', editState: null, sizeBytes: 1,
    ...over,
  };
}

const migratedState: EditState = structuredClone(DEFAULT_EDIT_STATE);
migratedState.exposureEv = 0.8;
migratedState.filmStockId = 'kodak-tri-x-400';
migratedState.grainAmount = 1.4;
migratedState.process.developer = 'hc110-b';
migratedState.process.pushStops = 2;
migratedState.crop = { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };

const legacyPresetState: EditState = structuredClone(DEFAULT_EDIT_STATE);
legacyPresetState.contrast = 22;
legacyPresetState.filmStockId = 'fuji-velvia-50';

function fullV1World(world: FakeFactory): { handle: ReturnType<typeof makeHandle> } {
  const handle = makeHandle('shot-2.raw', new Uint8Array([2, 2, 2, 2]));
  seedV1(world, {
    entries: [
      v1Entry({
        id: 'shot-1', name: 'shot-1.raw', addedAt: 1000, capturedAt: 111,
        meta: fullMeta('Leica', 'M6'), width: 6000, height: 4000,
        rating: 5, flag: 'pick', editState: migratedState, sizeBytes: 4096,
      }),
      v1Entry({
        id: 'shot-2', name: 'shot-2.raw', addedAt: 2000, rating: 2, flag: 'reject',
        sizeBytes: 4,
      }),
      v1Entry({ id: 'shot-3', name: 'shot-3.raw', addedAt: 3000, rating: 0, sizeBytes: 7 }),
      v1Entry({ id: 'shot-4', name: 'shot-4.raw', addedAt: 4000, rating: 1, sizeBytes: 9 }),
      'total garbage',
      { id: '', name: 'no-id.raw' },
    ],
    thumbs: [
      ['shot-1', new Blob([new Uint8Array(64)], { type: 'image/jpeg' })],
      ['shot-2', new Blob([new Uint8Array(32)], { type: 'image/jpeg' })],
      ['shot-3', new Blob([new Uint8Array(16)], { type: 'image/jpeg' })],
      ['ghost', new Blob([new Uint8Array(8)], { type: 'image/jpeg' })], // no entry
    ],
    handles: [['shot-2', handle.h]],
  });
  storage.setItem(PRESETS_KEY, JSON.stringify([
    { id: 'user-1', name: 'Velvia punch', builtin: false, state: legacyPresetState },
    { id: 'user-2', name: 'Broken', builtin: false, state: 'not-a-state' },
    'garbage',
  ]));
  return { handle };
}

{
  const world = freshWorld();
  const { handle } = fullV1World(world);

  const cat = createCatalog();
  await cat.init();
  const report = cat.internals.migration()!;

  check(report.ran, 'migration runs on the first open of v2');
  check(report.verified && report.problems.length === 0, 'the migrated copy verified against what was written');
  check(report.photos === 4, 'all four salvageable v1 photos migrated');
  check(report.thumbs === 3, 'thumbnails of migrated photos came along (the orphan did not)');
  check(report.handles === 1, 'the persisted file handle came along');
  check(report.styles === 1, 'the one valid localStorage preset became a style');
  check((await cat.count()) === 4, 'the migrated catalog counts four photos');

  const one = (await cat.get('shot-1'))!;
  check(one.name === 'shot-1.raw' && one.addedAt === 1000, 'name and addedAt survive the migration');
  check(one.rating === 5 && one.flag === 'pick', 'rating and flag survive the migration');
  check(one.capturedAt === 111 && one.width === 6000 && one.height === 4000, 'capture data survives the migration');
  check(one.meta!.camera_model === 'M6', 'camera metadata survives the migration');
  check(deepEqual(one.editState, migratedState), 'the develop state survives the migration byte for byte');
  check(one.catalogId === DEFAULT_CATALOG_ID, 'migrated photos land in the default catalog');
  check(one.variantOf === null && one.snapshots.length === 0 && !one.offline, 'migrated photos get the v0.5 fields at their defaults');
  const two = (await cat.get('shot-2'))!;
  check(two.rating === 2 && two.flag === 'reject', 'a second photo keeps its own rating and flag');
  check(two.hasHandle, 'the migrated handle is recognised as a re-openable source');
  const twoBytes = await cat.getFileBytes('shot-2');
  check(twoBytes !== null && twoBytes.length === 4 && twoBytes[0] === 2, 'the migrated handle still reads the source file');
  check((await cat.get('shot-3'))!.name === 'shot-3.raw', 'the third photo migrated');
  check((await cat.get('shot-4'))!.rating === 1, 'the fourth photo migrated with its rating');

  const t1 = await cat.getThumbnail('shot-1');
  const t2 = await cat.getThumbnail('shot-2');
  const t3 = await cat.getThumbnail('shot-3');
  check(t1 !== null && t1.size === 64, 'thumbnail bytes survive the migration (shot-1)');
  check(t2 !== null && t2.size === 32 && t2.type === 'image/jpeg', 'thumbnail size and type survive (shot-2)');
  check(t3 !== null && t3.size === 16, 'thumbnail bytes survive the migration (shot-3)');
  check((await cat.getThumbnail('ghost')) === null, 'an orphan thumbnail is not resurrected as a photo');

  const styles = await cat.listStyles();
  check(styles.length === 1 && styles[0].name === 'Velvia punch', 'the localStorage preset is now a style');
  check(deepEqual(styles[0].state, legacyPresetState), 'the migrated style keeps its develop state');
  check(!styles[0].builtin, 'migrated styles are user styles, never builtin');

  const cats = await cat.listCatalogs();
  check(cats.length === 1 && cats[0].name === 'Library', 'migration creates exactly one catalog, named Library');
  check(cats[0].photoCount === 4, 'the migrated catalog knows its photo count');

  // The sources are still there: a failed v2 is recoverable from v1.
  check(dbStore(world, 'entries', V1DB).size === 6, 'the v1 entries store is left untouched');
  check(dbStore(world, 'thumbs', V1DB).size === 4, 'the v1 thumbs store is left untouched');
  check(dbStore(world, 'handles', V1DB).size === 1, 'the v1 handles store is left untouched');
  check(storage.getItem(PRESETS_KEY) !== null, 'the localStorage presets key is left untouched');

  // --- 17. idempotence: a second open changes nothing ------------------------
  await cat.update('shot-3', { rating: 4 });
  await cat.remove('shot-4');
  const beforeRows = dbStore(world, 'photos').size;

  const cat2 = createCatalog();
  await cat2.init();
  const report2 = cat2.internals.migration()!;
  check(!report2.ran, 'a second open does not run the migration again');
  check(report2.done && report2.verified, 'the marker records a verified migration');
  check(report2.photos === 4, 'the marker remembers how much it moved');
  check(dbStore(world, 'photos').size === beforeRows, 'a second open writes no photo rows');
  check((await cat2.count()) === 3, 'work done after migrating is preserved (one photo was removed)');
  check((await cat2.get('shot-3'))!.rating === 4, 'edits made after migrating are not overwritten by a re-run');
  check((await cat2.get('shot-4')) === null, 'a photo removed after migrating does not come back');
  check((await cat2.listStyles()).length === 1, 'styles are not duplicated by a second open');
  check((await cat2.listCatalogs()).length === 1, 'catalogs are not duplicated by a second open');
  void handle;
}

// --- 18. migration verification failure rolls back and stays retryable -------
{
  const world = freshWorld();
  fullV1World(world);
  // One photo row silently fails to persist: the exact hazard the read-back
  // verification exists for (a full disk, a quota refusal, a flaky driver).
  world.accept = (db, store, key) => !(db === DB && store === 'photos' && key === 'shot-3');

  const before = warnings.length;
  const cat = createCatalog();
  await cat.init();
  const report = cat.internals.migration()!;
  check(report.ran && !report.verified, 'a lossy write is caught by the verification');
  check(report.problems.length > 0, 'the verification names the problem');
  check(report.problems.some((p) => p.includes('shot-3') || p.includes('count')), 'the problem points at the missing photo');
  check(warnings.length > before, 'a failed migration is logged');
  check(dbStore(world, 'photos').size === 0, 'a failed migration rolls its photo rows back');
  check(dbStore(world, 'thumbs').size === 0, 'a failed migration rolls its thumbnails back');
  check(dbStore(world, 'handles').size === 0, 'a failed migration rolls its handles back');
  check(dbStore(world, 'styles').size === 0, 'a failed migration rolls its styles back');
  check(!dbStore(world, 'settings').has('migration.v1'), 'a failed migration writes no marker');
  check(dbStore(world, 'entries', V1DB).size === 6, 'a failed migration leaves v1 intact');
  check(storage.getItem(PRESETS_KEY) !== null, 'a failed migration leaves the presets key intact');
  check((await cat.count()) === 0, 'the app still opens on an empty catalog after a failed migration');

  // Recovery: the fault clears, the next open migrates from the untouched v1.
  world.accept = () => true;
  const cat2 = createCatalog();
  await cat2.init();
  const report2 = cat2.internals.migration()!;
  check(report2.ran && report2.verified, 'the retry after a rollback migrates and verifies');
  check(report2.photos === 4 && report2.thumbs === 3 && report2.styles === 1, 'the retry moves everything');
  check((await cat2.count()) === 4, 'all four photos are in the catalog after the retry');
  check(deepEqual((await cat2.get('shot-1'))!.editState, migratedState), 'the retried migration preserves develop states');
}

// --- 19. migration edge cases -------------------------------------------------
{
  // Presets but no v1 catalog.
  const world = freshWorld();
  storage.setItem(PRESETS_KEY, JSON.stringify([
    { id: 'p1', name: 'Only style', builtin: false, state: legacyPresetState },
  ]));
  const cat = createCatalog();
  await cat.init();
  const report = cat.internals.migration()!;
  check(report.ran && report.verified, 'presets alone are still a migration');
  check(report.photos === 0 && report.styles === 1, 'the styles-only migration moves one style');
  check((await cat.listStyles()).length === 1, 'the style is readable afterwards');
  check(!world.dbs.has(V1DB), 'no v1 database is created when none existed');
}
{
  // Nothing at all to migrate.
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  const report = cat.internals.migration()!;
  check(!report.ran && report.done, 'an empty machine marks the migration done without running it');
  check(report.reason === 'nothing to migrate', 'the marker says why nothing moved');
  check(dbStore(world, 'settings').has('migration.v1'), 'the marker is persisted');
  check((await cat.count()) === 0, 'a fresh install starts empty');
}
{
  // v2 already holds photos but the marker is missing: never merge blindly.
  const world = freshWorld();
  fullV1World(world);
  const fdb = makeDb(world, DB, ['catalogs', 'photos', 'thumbs', 'handles', 'styles', 'settings']);
  fdb.stores.get('photos')!.set('mine', {
    id: 'mine', name: 'mine.raw', addedAt: 1, rating: 3, flag: 'none',
    catalogId: DEFAULT_CATALOG_ID, sizeBytes: 5,
  });
  const cat = createCatalog();
  await cat.init();
  const report = cat.internals.migration()!;
  check(!report.ran, 'migration refuses to run over an existing v2 catalog');
  check((await cat.count()) === 1, 'the existing v2 photo is the only one');
  check((await cat.get('shot-1')) === null, 'v1 photos are not merged in blindly');
  check(dbStore(world, 'entries', V1DB).size === 6, 'the refusal still leaves v1 intact');
}

// ============================================================================
// The rename — copying `photolab.v2` into `lumiere.v1` (../library/migrate.ts)
// ============================================================================
//
// This is the migration that has the most to lose: the source is not an old
// schema somebody stopped using two versions ago, it is the database of every
// photographer who was running the application yesterday. Everything below is
// about the three promises the copy makes — it arrives intact, it happens once,
// and if it goes wrong it leaves both sides exactly as it found them.

const copiedState: EditState = structuredClone(DEFAULT_EDIT_STATE);
copiedState.exposureEv = -0.35;
copiedState.contrast = 17;
copiedState.filmStockId = 'kodak-portra-400';
copiedState.grainAmount = 0.8;
copiedState.process.developer = 'xtol';
copiedState.process.pushStops = 1;
copiedState.crop = { x: 0.1, y: 0.2, w: 0.7, h: 0.6 };

const copiedStyleState: EditState = structuredClone(DEFAULT_EDIT_STATE);
copiedStyleState.saturation = -22;
copiedStyleState.filmStockId = 'ilford-hp5-400';

/** Everything the schema can hold, so the copy is tested on all seven stores. */
function seedLegacyDb(world: FakeFactory): { handle: ReturnType<typeof makeHandle> } {
  const db = makeDb(world, LEGACY_DB,
    ['catalogs', 'photos', 'thumbs', 'handles', 'styles', 'settings', 'originals']);
  const handle = makeHandle('shot-b.raw', new Uint8Array([9, 8, 7, 6, 5]));

  const catalogs = db.stores.get('catalogs')!;
  catalogs.set('cat-work', {
    id: 'cat-work', name: 'Work', createdAt: 10, modifiedAt: 20,
    photoCount: 2, coverId: 'p-a', notes: 'the paying rolls',
  });
  catalogs.set('cat-personal', {
    id: 'cat-personal', name: 'Personal', createdAt: 30, modifiedAt: 40,
    photoCount: 1, coverId: null, notes: '',
  });

  const photos = db.stores.get('photos')!;
  photos.set('p-a', {
    id: 'p-a', catalogId: 'cat-work', name: 'shot-a.raw', addedAt: 100,
    capturedAt: 12345, meta: fullMeta('Nikon', 'F3'), width: 6016, height: 4016,
    rating: 4, flag: 'pick', colorLabel: 2, keywords: ['portrait', 'studio'],
    editState: copiedState, sizeBytes: 30_000_000, variantOf: null,
    snapshots: [{ id: 'snap-1', name: 'first pass', createdAt: 150, state: copiedState }],
    offline: false,
  });
  photos.set('p-b', {
    id: 'p-b', catalogId: 'cat-work', name: 'shot-b.raw', addedAt: 200,
    capturedAt: null, meta: null, width: 0, height: 0,
    rating: 0, flag: 'none', colorLabel: 0, keywords: [],
    editState: null, sizeBytes: 5, variantOf: null, snapshots: [], offline: false,
  });
  photos.set('p-c', {
    id: 'p-c', catalogId: 'cat-personal', name: 'shot-c.raw', addedAt: 300,
    capturedAt: null, meta: null, width: 4000, height: 3000,
    rating: 1, flag: 'reject', colorLabel: 5, keywords: ['holiday'],
    editState: null, sizeBytes: 11, variantOf: null, snapshots: [], offline: true,
  });

  const thumbs = db.stores.get('thumbs')!;
  thumbs.set('p-a', new Blob([new Uint8Array(128)], { type: 'image/jpeg' }));
  thumbs.set('p-c', new Blob([new Uint8Array(48)], { type: 'image/jpeg' }));

  db.stores.get('handles')!.set('p-b', handle.h);

  db.stores.get('styles')!.set('style-x', {
    id: 'style-x', name: 'Muted HP5', builtin: false, folder: 'Mine',
    createdAt: 500, state: copiedStyleState,
  });

  const settings = db.stores.get('settings')!;
  settings.set('activeCatalogId', 'cat-personal');
  settings.set('sidecar.mode', { 'cat-work': 'always' });
  // The marker the source database wrote when IT migrated from v0.4. Copying it
  // is what stops the v1 migration from importing those photographs again.
  settings.set('migration.v1', {
    done: true, at: 42, photos: 4, thumbs: 3, handles: 1, styles: 1,
    verified: true, reason: 'migrated from photolab.catalog.v1 (left in place)',
  });

  // RAW bytes of a photograph restored from a bundle: the one kind of record
  // that has no copy anywhere else on the machine.
  const originals = db.stores.get('originals')!;
  originals.set('p-c', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 250, 251, 252]));

  return { handle };
}

// --- 19a. the copy arrives intact --------------------------------------------
{
  const world = freshWorld();
  seedLegacyDb(world);

  const cat = createCatalog();
  await cat.init();
  const copy = cat.internals.copy()!;

  check(copy.ran, 'the copy runs on the first open of the renamed database');
  check(copy.verified && copy.problems.length === 0,
    'the copy verified against what was written');
  check(copy.sourceHadContent, 'the copy reports that the old database held something');
  check(copy.total === 13, `every row of every store came across (got ${copy.total})`);
  check(copy.rows.photos === 3 && copy.rows.catalogs === 2 && copy.rows.thumbs === 2
    && copy.rows.handles === 1 && copy.rows.styles === 1 && copy.rows.originals === 1
    && copy.rows.settings === 3, `per-store counts: ${JSON.stringify(copy.rows)}`);

  // Catalogs.
  const cats = (await cat.listCatalogs()).slice().sort((a, b) => (a.id < b.id ? -1 : 1));
  check(cats.length === 2, 'both catalogs came across');
  check(cats[0].id === 'cat-personal' && cats[0].name === 'Personal',
    'a catalog keeps its id and name');
  check(cats[1].notes === 'the paying rolls', 'a catalog keeps its notes');

  const a = (await cat.get('p-a'))!;
  check(a.name === 'shot-a.raw' && a.addedAt === 100 && a.catalogId === 'cat-work',
    'a photograph keeps its name, time and catalog');
  check(a.rating === 4 && a.flag === 'pick' && a.colorLabel === 2,
    'rating, flag and colour label survive the copy');
  check(deepEqual(a.keywords, ['portrait', 'studio']), 'keywords survive the copy');
  check(a.capturedAt === 12345 && a.width === 6016 && a.height === 4016
    && a.meta!.camera_model === 'F3', 'capture data and metadata survive the copy');
  check(deepEqual(a.editState, copiedState),
    'the develop state survives the copy byte for byte');
  check(a.snapshots.length === 1 && a.snapshots[0].name === 'first pass'
    && deepEqual(a.snapshots[0].state, copiedState), 'snapshots survive the copy');

  const c = (await cat.get('p-c'))!;
  check(c.offline, 'the offline flag survives the copy');
  check(c.colorLabel === 5 && c.flag === 'reject', 'a second photograph keeps its own work');

  // Thumbnails.
  const ta = await cat.getThumbnail('p-a');
  const tc = await cat.getThumbnail('p-c');
  check(ta !== null && ta.size === 128 && ta.type === 'image/jpeg',
    'thumbnail bytes and type survive the copy');
  check(tc !== null && tc.size === 48, 'the second thumbnail survives the copy');
  check((await cat.getThumbnail('p-b')) === null,
    'a photograph that had no thumbnail does not gain one');

  // File handles: the copied handle must still open the file on disk.
  const b = (await cat.get('p-b'))!;
  check(b.hasHandle, 'the copied file handle is recognised as a re-openable source');
  const bBytes = await cat.getFileBytes('p-b');
  check(bBytes !== null && bBytes.length === 5 && bBytes[0] === 9,
    'the copied handle still reads the source file');

  // Stored originals: for these there is no file on disk to fall back to, so
  // the row is checked in the store itself as well as through the read path.
  const rawRow = dbStore(world, 'originals').get('p-c') as Uint8Array;
  check(rawRow instanceof Uint8Array && rawRow.length === 10
    && rawRow[0] === 1 && rawRow[9] === 252,
    'the RAW bytes of a bundle-restored photograph survive the copy byte for byte');
  const cBytes = await cat.getFileBytes('p-c');
  check(cBytes !== null && cBytes.length === 10 && cBytes[0] === 1 && cBytes[9] === 252,
    'and the photograph opens from them');

  // Styles and settings.
  const styles = await cat.listStyles();
  check(styles.length === 1 && styles[0].name === 'Muted HP5', 'styles survive the copy');
  check(deepEqual(styles[0].state, copiedStyleState), 'a style keeps its develop state');
  check((await cat.getSetting('sidecar.mode', null)) !== null,
    'settings survive the copy');
  check(cat.activeCatalogId() === 'cat-personal',
    'the catalog that was active in the old database is still active');

  // The source is still there, untouched: a failed new database is recoverable.
  check(dbStore(world, 'photos', LEGACY_DB).size === 3,
    'the old photos store is left untouched');
  check(dbStore(world, 'thumbs', LEGACY_DB).size === 2,
    'the old thumbs store is left untouched');
  check(dbStore(world, 'originals', LEGACY_DB).size === 1,
    'the old originals store is left untouched');
  check(dbStore(world, 'settings', LEGACY_DB).has('migration.v1'),
    'the old settings store is left untouched');
  check(!dbStore(world, 'settings', LEGACY_DB).has('migration.copy.v2'),
    'the copy writes its marker into the new database only, never into the source');

  // And the v1 migration did not run a second import on top of the copy.
  const mig = cat.internals.migration()!;
  check(!mig.ran, 'the copied migration.v1 marker keeps the v1 migration from re-running');
  check((await cat.count()) === 1, 'only the active catalog’s photograph is listed');
}

// --- 19b. the copy happens exactly once --------------------------------------
{
  const world = freshWorld();
  seedLegacyDb(world);

  const cat = createCatalog();
  await cat.init();
  await cat.update('p-a', { rating: 1 });
  await cat.remove('p-b');
  const rowsAfterWork = dbStore(world, 'photos').size;

  const cat2 = createCatalog();
  await cat2.init();
  const copy2 = cat2.internals.copy()!;
  check(!copy2.ran, 'a second open does not run the copy again');
  check(copy2.done && copy2.verified, 'the marker records a verified copy');
  check(copy2.total === 13, 'the marker remembers how much it moved');
  check(dbStore(world, 'photos').size === rowsAfterWork,
    'a second open writes no photo rows');
  check((await cat2.get('p-a'))!.rating === 1,
    'work done after the copy is not overwritten by a re-run');
  check((await cat2.get('p-b')) === null,
    'a photograph removed after the copy does not come back');
  check((await cat2.listStyles()).length === 1, 'styles are not duplicated by a second open');
  check((await cat2.listCatalogs()).length === 2,
    'catalogs are not duplicated by a second open');
}

// --- 19c. a failed copy rolls back and leaves both sides intact --------------
{
  const world = freshWorld();
  seedLegacyDb(world);
  // One photo row silently fails to persist: a full disk, a quota refusal, a
  // flaky driver. Exactly what the read-back verification exists to catch.
  world.accept = (db, store, key) => !(db === DB && store === 'photos' && key === 'p-c');

  const before = warnings.length;
  const cat = createCatalog();
  await cat.init();
  const copy = cat.internals.copy()!;
  check(copy.ran && !copy.verified, 'a lossy write is caught by the verification');
  check(copy.problems.length > 0, 'the verification names the problem');
  check(copy.problems.some((p) => p.includes('p-c') || p.includes('read back')),
    'the problem points at the row that did not land');
  check(warnings.length > before, 'a failed copy is logged');

  for (const store of ['photos', 'thumbs', 'handles', 'styles', 'originals']) {
    check(dbStore(world, store).size === 0, `a failed copy rolls its ${store} rows back`);
  }
  // The catalogs store is the one exception, and not because the rollback
  // missed it: the app has to open on SOME catalog, so doInit creates the
  // default one after the copy has been undone. Neither copied catalog is here.
  const catsLeft = [...dbStore(world, 'catalogs').keys()];
  check(!catsLeft.includes('cat-work') && !catsLeft.includes('cat-personal'),
    'a failed copy rolls its catalog rows back');
  check(!dbStore(world, 'settings').has('migration.copy.v2'),
    'a failed copy writes no marker');

  // The source is untouched, in full.
  check(dbStore(world, 'photos', LEGACY_DB).size === 3,
    'a failed copy leaves the old photos store intact');
  check(dbStore(world, 'thumbs', LEGACY_DB).size === 2,
    'a failed copy leaves the old thumbnails intact');
  check(dbStore(world, 'originals', LEGACY_DB).size === 1,
    'a failed copy leaves the old originals intact');
  check(dbStore(world, 'styles', LEGACY_DB).size === 1,
    'a failed copy leaves the old styles intact');
  check(dbStore(world, 'catalogs', LEGACY_DB).size === 2,
    'a failed copy leaves the old catalogs intact');
  check((await cat.count()) === 0, 'the app still opens after a failed copy');

  // Recovery: the fault clears and the next open copies from the untouched source.
  world.accept = () => true;
  const cat2 = createCatalog();
  await cat2.init();
  const copy2 = cat2.internals.copy()!;
  check(copy2.ran && copy2.verified, 'the retry after a rollback copies and verifies');
  check(copy2.total === 13, 'the retry moves everything');
  check(deepEqual((await cat2.get('p-a'))!.editState, copiedState),
    'the retried copy preserves develop states');
  const retriedRaw = dbStore(world, 'originals').get('p-c') as Uint8Array;
  check(retriedRaw instanceof Uint8Array && retriedRaw.length === 10 && retriedRaw[9] === 252,
    'the retried copy preserves the stored originals');
}

// --- 19d. copy edge cases ----------------------------------------------------
{
  // Nothing to copy: no old database on this machine at all. The v1 migration
  // must still be free to run, because that is a different (older) source.
  const world = freshWorld();
  fullV1World(world);
  const cat = createCatalog();
  await cat.init();
  const copy = cat.internals.copy()!;
  check(!copy.ran && copy.done, 'a machine with no old database marks the copy done');
  check(!copy.sourceHadContent, 'and reports that there was nothing to copy');
  check(dbStore(world, 'settings').has('migration.copy.v2'), 'the copy marker is persisted');
  const mig = cat.internals.migration()!;
  check(mig.ran && mig.verified,
    'the older v1 migration still runs when there is no database to copy');
  check((await cat.count()) === 4, 'the v0.4 photographs arrive as they always did');
  check(!world.dbs.has(LEGACY_DB), 'probing for the old database does not create one');
}
{
  // Both sources present. The copy wins and the v1 migration must not run a
  // second import of photographs that are already inside the copied database.
  const world = freshWorld();
  fullV1World(world);
  seedLegacyDb(world);
  const cat = createCatalog();
  await cat.init();
  check(cat.internals.copy()!.ran, 'with both present, the copy runs');
  check(!cat.internals.migration()!.ran, 'and the v1 migration does not');
  check((await cat.get('p-a')) !== null, 'the copied photographs are there');
  check((await cat.get('shot-1')) === null,
    'the v0.4 photographs are not imported on top of them');
  check(dbStore(world, 'entries', V1DB).size === 6, 'the v0.4 database is left intact');
}
{
  // The old database exists but is empty (an install that never got as far as
  // adding a photograph). Nothing to copy, and the older source is still fair
  // game — the empty database must not strand it.
  const world = freshWorld();
  makeDb(world, LEGACY_DB,
    ['catalogs', 'photos', 'thumbs', 'handles', 'styles', 'settings', 'originals']);
  fullV1World(world);
  const cat = createCatalog();
  await cat.init();
  check(!cat.internals.copy()!.ran, 'an empty old database is not a copy');
  check(!cat.internals.copy()!.sourceHadContent, 'and it does not claim to have held content');
  check(cat.internals.migration()!.ran,
    'an empty old database does not strand the v0.4 catalog behind it');
  check((await cat.count()) === 4, 'the v0.4 photographs still arrive');
}
{
  // Photographs already in the new database with no marker: never merge blindly.
  const world = freshWorld();
  seedLegacyDb(world);
  const fresh = makeDb(world, DB,
    ['catalogs', 'photos', 'thumbs', 'handles', 'styles', 'settings', 'originals']);
  fresh.stores.get('photos')!.set('mine', {
    id: 'mine', name: 'mine.raw', addedAt: 1, rating: 3, flag: 'none',
    catalogId: DEFAULT_CATALOG_ID, sizeBytes: 5,
  });
  const cat = createCatalog();
  await cat.init();
  check(!cat.internals.copy()!.ran, 'the copy refuses to run over an existing catalog');
  check((await cat.count()) === 1, 'the photograph that was already here is the only one');
  check((await cat.get('p-a')) === null, 'the old database is not merged in blindly');
  check(dbStore(world, 'photos', LEGACY_DB).size === 3, 'the refusal still leaves it intact');
}

// --- 20. catalog CRUD and active-catalog persistence ------------------------
{
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  const iceland = await cat.createCatalog('Iceland 2026');
  const studio = await cat.createCatalog('  Studio: Anna  ');
  check(iceland.id !== DEFAULT_CATALOG_ID && iceland.name === 'Iceland 2026', 'createCatalog returns a fresh catalog');
  check(studio.name === 'Studio: Anna', 'catalog names are trimmed');
  check(iceland.photoCount === 0 && iceland.coverId === null, 'a new catalog is empty');
  check((await cat.listCatalogs()).length === 3, 'listCatalogs shows every catalog');
  check(dbStore(world, 'catalogs').size === 3, 'catalogs are persisted');
  const nameless = await cat.createCatalog('   ');
  check(nameless.name === 'Untitled catalog', 'a blank name falls back to Untitled catalog');
  await cat.deleteCatalog(nameless.id);

  await cat.renameCatalog(iceland.id, 'Iceland, October');
  check((await cat.listCatalogs()).find((c) => c.id === iceland.id)!.name === 'Iceland, October', 'renameCatalog renames');
  await cat.renameCatalog(iceland.id, '   ');
  check((await cat.listCatalogs()).find((c) => c.id === iceland.id)!.name === 'Iceland, October', 'a blank rename is ignored');
  await cat.renameCatalog('no-such-catalog', 'x');
  check((await cat.listCatalogs()).length === 3, 'renaming an unknown catalog is a no-op');

  await cat.setActiveCatalog(iceland.id);
  check(cat.activeCatalogId() === iceland.id, 'setActiveCatalog switches');
  await cat.addFiles([makeFile('ice-1.raw', 11), makeFile('ice-2.raw', 12)]);
  check((await cat.count()) === 2, 'photos land in the active catalog');
  await cat.setActiveCatalog(DEFAULT_CATALOG_ID);
  check((await cat.count()) === 0, 'the library view is scoped to the active catalog');
  check((await cat.list('name', false, F())).length === 0, 'list is scoped to the active catalog');
  await cat.setActiveCatalog(iceland.id);
  check((await cat.list('name', false, F())).length === 2, 'switching back shows the catalog again');
  await cat.setActiveCatalog('nonexistent');
  check(cat.activeCatalogId() === iceland.id, 'switching to an unknown catalog is ignored');

  const reopened = createCatalog();
  await reopened.init();
  check(reopened.activeCatalogId() === iceland.id, 'the active catalog is persisted across sessions');
  check((await reopened.count()) === 2, 'the persisted active catalog is scoped correctly on reload');
  check((await reopened.listCatalogs()).find((c) => c.id === iceland.id)!.photoCount === 2, 'catalog counts survive reload');
  void studio;
}

// --- 21. duplicate, delete, move and copy ------------------------------------
{
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  const [a, b] = await cat.addFiles([makeFile('m1.raw', 21), makeFile('m2.raw', 22)]);
  const editA: EditState = structuredClone(DEFAULT_EDIT_STATE);
  editA.exposureEv = 1.5;
  await cat.update(a.id, { rating: 4, flag: 'pick', editState: editA, colorLabel: 2 } as never);
  await cat.setThumbnail(a.id, new Blob([new Uint8Array(24)], { type: 'image/jpeg' }));

  const dup = await cat.duplicateCatalog(DEFAULT_CATALOG_ID, 'Library copy', true);
  check(dup.id !== DEFAULT_CATALOG_ID && dup.name === 'Library copy', 'duplicateCatalog returns a new catalog');
  check(dup.photoCount === 2, 'the duplicate has the same photo count');
  await cat.setActiveCatalog(dup.id);
  const dupList = await cat.list('name', false, F());
  check(dupList.length === 2, 'the duplicate lists both photos');
  check(dupList.every((e) => e.id !== a.id && e.id !== b.id), 'duplicated photos get fresh ids');
  check(dupList.every((e) => e.catalogId === dup.id), 'duplicated photos belong to the new catalog');
  const dupA = dupList.find((e) => e.name === 'm1.raw')!;
  check(dupA.rating === 4 && dupA.flag === 'pick' && dupA.colorLabel === 2, 'ratings, flags and labels come along');
  check(deepEqual(dupA.editState, editA), 'with-edits duplication copies the develop state');
  const dupThumb = await cat.getThumbnail(dupA.id);
  check(dupThumb !== null && dupThumb.size === 24, 'thumbnails are copied into the duplicate');
  const dupBytes = await cat.getFileBytes(dupA.id);
  check(dupBytes !== null && dupBytes.length === 21, 'a duplicated photo reads the same source file');

  const structural = await cat.duplicateCatalog(DEFAULT_CATALOG_ID, 'Structure only', false);
  await cat.setActiveCatalog(structural.id);
  const structList = await cat.list('name', false, F());
  const structA = structList.find((e) => e.name === 'm1.raw')!;
  check(structList.length === 2, 'a structure-only duplicate still has every photo');
  check(structA.editState === null, 'a structure-only duplicate drops develop states');
  check(structA.rating === 4 && structA.colorLabel === 2, 'a structure-only duplicate keeps ratings and labels');
  check((await cat.list('name', false, F({ hasEdits: true }))).length === 0, 'nothing in a structure-only duplicate has edits');

  // Delete: records only, and never the originals.
  await cat.deleteCatalog(structural.id);
  check((await cat.listCatalogs()).every((c) => c.id !== structural.id), 'deleteCatalog removes the catalog');
  check(cat.activeCatalogId() !== structural.id, 'deleting the active catalog switches away from it');
  check((await cat.get(structA.id)) === null, 'deleting a catalog removes its photo records');
  check(!dbStore(world, 'photos').has(structA.id), 'the deleted catalog leaves no photo rows behind');
  check((await cat.get(a.id)) !== null, 'deleting a catalog never touches another catalog');
  await cat.setActiveCatalog(DEFAULT_CATALOG_ID);
  const originalBytes = await cat.getFileBytes(a.id);
  check(originalBytes !== null && originalBytes.length === 21, 'the original photo still reads its source after a catalog delete');

  // Move.
  const target = await cat.createCatalog('Rolls to scan');
  await cat.movePhotos([b.id], target.id, false);
  check((await cat.get(b.id))!.catalogId === target.id, 'movePhotos moves a photo to another catalog');
  check((await cat.count()) === 1, 'the source catalog loses the moved photo');
  await cat.setActiveCatalog(target.id);
  check((await cat.count()) === 1, 'the target catalog gains it');
  check((await cat.list('name', false, F()))[0].id === b.id, 'the moved photo keeps its id');
  const movedBytes = await cat.getFileBytes(b.id);
  check(movedBytes !== null && movedBytes.length === 22, 'a moved photo still reads its source');

  // Copy.
  await cat.setActiveCatalog(DEFAULT_CATALOG_ID);
  await cat.movePhotos([a.id], target.id, true);
  check((await cat.get(a.id)) !== null && (await cat.get(a.id))!.catalogId === DEFAULT_CATALOG_ID, 'copy leaves the original in place');
  await cat.setActiveCatalog(target.id);
  const copied = (await cat.list('name', false, F())).find((e) => e.name === 'm1.raw')!;
  check(copied !== undefined && copied.id !== a.id, 'copy creates a new entry in the target');
  check(deepEqual(copied.editState, editA), 'a copied photo carries its develop state');
  const copiedBytes = await cat.getFileBytes(copied.id);
  check(copiedBytes !== null && copiedBytes.length === 21, 'a copied photo reads the same source file');
  await cat.movePhotos([a.id], 'no-such-catalog', false);
  check((await cat.get(a.id))!.catalogId === DEFAULT_CATALOG_ID, 'moving into an unknown catalog is a no-op');

  // The same file can legitimately live in two catalogs.
  await cat.setActiveCatalog(target.id);
  const readd = await cat.addFiles([makeFile('m1.raw', 21)]);
  check(readd[0].id === copied.id, 'dedup is per catalog: the copy is the dedup target here');
  await cat.setActiveCatalog(DEFAULT_CATALOG_ID);
  const readd2 = await cat.addFiles([makeFile('m1.raw', 21)]);
  check(readd2[0].id === a.id, 'dedup in the original catalog still finds the original');
}

// --- 22. variants -------------------------------------------------------------
{
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  const handled = makeHandle('frame.raw', new Uint8Array([5, 5, 5, 5, 5]));
  const [parent] = await cat.addHandles([handled.h]);
  const warm: EditState = structuredClone(DEFAULT_EDIT_STATE);
  warm.tempK = 8000;
  warm.filmStockId = 'kodak-portra-400';
  await cat.update(parent.id, { editState: warm, rating: 3 });
  await cat.setThumbnail(parent.id, new Blob([new Uint8Array(48)], { type: 'image/jpeg' }));

  const v1 = await cat.createVariant(parent.id, false);
  check(v1.id !== parent.id, 'createVariant makes a new entry');
  check(v1.variantOf === parent.id, 'the variant points at its parent');
  check(v1.name === parent.name, 'the variant keeps the source filename');
  check(deepEqual(v1.editState, warm), 'a variant from the current state copies the develop state');
  check(v1.rating === 3, 'a variant inherits the rating');
  check((await cat.count()) === 2, 'the variant is a catalog entry of its own');
  check(dbStore(world, 'photos').has(v1.id), 'the variant is persisted');
  check(!dbStore(world, 'photos').has(`${v1.id}-pixels`), 'no pixel copy is written for a variant');
  const vBytes = await cat.getFileBytes(v1.id);
  check(vBytes !== null && vBytes.length === 5 && vBytes[0] === 5, 'a variant reads the parent source file');
  check(dbStore(world, 'handles').has(v1.id), 'the variant holds its own handle row over the same file');
  const vThumb = await cat.getThumbnail(v1.id);
  check(vThumb !== null && vThumb.size === 48, 'the variant shows the parent thumbnail until it renders its own');

  const v2 = await cat.createVariant(parent.id, true);
  check(v2.editState === null, 'a variant from default starts with no develop state');
  check(v2.variantOf === parent.id, 'the second variant points at the same parent');
  const v3 = await cat.createVariant(v1.id, false);
  check(v3.variantOf === parent.id, 'a variant of a variant joins the same group rather than nesting');

  const cold: EditState = structuredClone(DEFAULT_EDIT_STATE);
  cold.tempK = 4200;
  await cat.update(v1.id, { editState: cold });
  check((await cat.get(parent.id))!.editState!.tempK === 8000, 'editing a variant does not touch the parent');
  check((await cat.get(v1.id))!.editState!.tempK === 4200, 'the variant keeps its own state');

  const [unrelated] = await cat.addFiles([makeFile('other.raw', 3)]);
  check((await cat.list('name', false, F({ variantsOnly: true }))).length === 3, 'variantsOnly lists exactly the variants');
  check((await cat.count()) === 5, 'four entries over one file plus one unrelated photo');

  // Deleting the parent must not orphan the variants' pixels.
  await cat.remove(parent.id);
  check((await cat.get(parent.id)) === null, 'the parent is gone');
  check((await cat.get(v1.id)) !== null && (await cat.get(v2.id)) !== null, 'variants survive their parent');
  const heir = (await cat.get(v1.id))!;
  check(heir.variantOf === null, 'the eldest variant is promoted to parent');
  check((await cat.get(v2.id))!.variantOf === v1.id, 'the remaining variants re-point at the promoted one');
  check((await cat.get(v3.id))!.variantOf === v1.id, 'every sibling is re-pointed, none is left dangling');
  const afterBytes = await cat.getFileBytes(v1.id);
  check(afterBytes !== null && afterBytes.length === 5, 'a promoted variant still reads the source file');
  const afterBytes2 = await cat.getFileBytes(v2.id);
  check(afterBytes2 !== null && afterBytes2.length === 5, 'a re-pointed variant still reads the source file');
  check((await cat.get(v1.id))!.editState!.tempK === 4200, 'a promoted variant keeps its develop state');
  const stillThere = await (handled.h as { getFile(): Promise<File> }).getFile();
  check(stillThere.name === 'frame.raw', 'deleting a parent never touches the source file');
  check((await cat.count()) === 4, 'only the parent record was removed');

  // A variant group moves as one.
  const shoot = await cat.createCatalog('Selects');
  await cat.movePhotos([v2.id], shoot.id, false);
  check((await cat.get(v1.id))!.catalogId === shoot.id, 'moving a variant takes the whole group');
  check((await cat.get(v3.id))!.catalogId === shoot.id, 'every sibling moves with it');
  check((await cat.get(unrelated.id))!.catalogId === DEFAULT_CATALOG_ID, 'unrelated photos stay put');
  await cat.setActiveCatalog(shoot.id);
  check((await cat.count()) === 3, 'the group landed in the target catalog');
  const groupCopyTarget = await cat.createCatalog('Copy target');
  await cat.movePhotos([v1.id], groupCopyTarget.id, true);
  await cat.setActiveCatalog(groupCopyTarget.id);
  const copies = await cat.list('addedAt', false, F());
  check(copies.length === 3, 'copying a variant copies the whole group');
  const copiedRoots = copies.filter((e) => e.variantOf === null);
  check(copiedRoots.length === 1, 'the copied group keeps exactly one parent');
  check(copies.filter((e) => e.variantOf === copiedRoots[0].id).length === 2, 'variant links are remapped inside the copy');
  check(copies.every((e) => e.id !== v1.id && e.id !== v2.id && e.id !== v3.id), 'copied variants get fresh ids');
}

// --- 23. snapshots ------------------------------------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const [e] = await cat.addFiles([makeFile('snap.raw', 60)]);
  const warm: EditState = structuredClone(DEFAULT_EDIT_STATE);
  warm.tempK = 7800;
  warm.filmStockId = 'kodak-gold-200';
  await cat.update(e.id, { editState: warm });
  const s1 = await cat.saveSnapshot(e.id, 'warm print');
  check(typeof s1.id === 'string' && s1.id.length > 0, 'saveSnapshot returns an identified snapshot');
  check(s1.name === 'warm print', 'the snapshot keeps its name');
  check(deepEqual(s1.state, warm), 'the snapshot captures the current develop state');
  check(s1.createdAt > 0, 'the snapshot is timestamped');

  const cold: EditState = structuredClone(DEFAULT_EDIT_STATE);
  cold.tempK = 4100;
  await cat.update(e.id, { editState: cold });
  const s2 = await cat.saveSnapshot(e.id, 'cold print');
  const entry = (await cat.get(e.id))!;
  check(entry.snapshots.length === 2, 'both snapshots live inside the photo');
  check(deepEqual(entry.snapshots[0].state, warm), 'the first snapshot still holds the warm state');
  check(deepEqual(entry.snapshots[1].state, cold), 'the second snapshot holds the cold state');
  check(entry.editState!.tempK === 4100, 'saving a snapshot does not change the live state');

  const blank = await cat.saveSnapshot(e.id, '   ');
  check(blank.name === 'Snapshot', 'a blank snapshot name falls back to Snapshot');
  await cat.deleteSnapshot(e.id, blank.id);

  const reopened = createCatalog();
  await reopened.init();
  const persisted = (await reopened.get(e.id))!;
  check(persisted.snapshots.length === 2, 'snapshots survive a reload');
  check(deepEqual(persisted.snapshots[0].state, warm), 'a reloaded snapshot state is intact');
  check(persisted.snapshots[1].name === 'cold print', 'a reloaded snapshot name is intact');

  await reopened.deleteSnapshot(e.id, s1.id);
  check((await reopened.get(e.id))!.snapshots.length === 1, 'deleteSnapshot removes exactly one');
  check((await reopened.get(e.id))!.snapshots[0].id === s2.id, 'the other snapshot is untouched');
  await reopened.deleteSnapshot(e.id, 'no-such-snapshot');
  check((await reopened.get(e.id))!.snapshots.length === 1, 'deleting an unknown snapshot is a no-op');
  let threw = false;
  try {
    await reopened.saveSnapshot('no-such-photo', 'x');
  } catch {
    threw = true;
  }
  check(threw, 'saving a snapshot on an unknown photo is an error, not a silent write');
  const variant = await reopened.createVariant(e.id, false);
  check(variant.snapshots.length === 0, 'a variant starts with no snapshots of its own');
}

// --- 24. the v0.5 filter matrix ----------------------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const [p1, p2, p3] = await cat.addFiles([
    makeFile('f1.raw', 31), makeFile('f2.raw', 32), makeFile('f3.raw', 33),
  ]);
  const edit: EditState = structuredClone(DEFAULT_EDIT_STATE);
  edit.exposureEv = 0.4;
  await cat.update(p1.id, { editState: edit, colorLabel: 1, keywords: ['iceland', 'basalt'] } as never);
  await cat.update(p2.id, { colorLabel: 3, keywords: ['studio'] } as never);
  await cat.update(p3.id, { editState: structuredClone(DEFAULT_EDIT_STATE) });
  const variant = await cat.createVariant(p2.id, true);

  const names = async (f: LibraryFilter) => (await cat.list('name', false, f)).map((e) => e.name);

  check((await names(F({ labels: [1] }))).join() === 'f1.raw', 'label filter keeps exactly that label');
  check(deepEqual(await names(F({ labels: [1, 3] })), ['f1.raw', 'f2.raw', 'f2.raw']), 'a multi-label filter keeps both (the variant shares f2 label 3)');
  check((await names(F({ labels: [0] }))).length === 1, 'label 0 means "no label"');
  check((await names(F({ labels: [] }))).length === 0, 'an empty label list matches nothing');
  check((await names(F({ labels: null }))).length === 4, 'labels null matches everything');

  check(deepEqual(await names(F({ hasEdits: true })), ['f1.raw']), 'hasEdits keeps only genuinely edited photos');
  check((await names(F({ hasEdits: false }))).length === 4, 'hasEdits false constrains nothing');
  await cat.update(p3.id, { editState: null });
  check(deepEqual(await names(F({ hasEdits: true })), ['f1.raw']), 'a default-valued edit state is not "has edits"');

  check((await names(F({ variantsOnly: true }))).length === 1, 'variantsOnly keeps only variants');
  check((await cat.list('name', false, F({ variantsOnly: true })))[0].id === variant.id, 'variantsOnly finds the right entry');

  check((await names(F({ offlineOnly: true }))).length === 0, 'nothing is offline while sources are readable');
  await cat.getFileBytes(p1.id); // session file still present: stays online
  check((await names(F({ offlineOnly: true }))).length === 0, 'a successful read leaves the photo online');
  const reopened = createCatalog();
  await reopened.init();
  await reopened.getFileBytes(p1.id); // new session: the dropped File is gone
  check((await reopened.list('name', false, F({ offlineOnly: true }))).length === 1, 'a failed read moves the photo into the offline filter');
  check((await reopened.list('name', false, F({ offlineOnly: true })))[0].id === p1.id, 'the offline filter names the right photo');
  await reopened.addFiles([makeFile('f1.raw', 31)]);
  check((await reopened.list('name', false, F({ offlineOnly: true }))).length === 0, 're-attaching the source clears the offline filter');

  // Combinations.
  check((await names(F({ labels: [1], hasEdits: true }))).length === 1, 'label and hasEdits combine');
  check((await names(F({ labels: [3], hasEdits: true }))).length === 0, 'a combination with no match is empty');
  check((await names(F({ variantsOnly: true, minRating: 1 }))).length === 0, 'variantsOnly and minRating combine');
  check((await names(F({ text: 'basalt' }))).length === 1, 'text matches keywords');
  check((await names(F({ text: 'ICELAND' }))).length === 1, 'keyword matching is case-insensitive');
  check((await names(F({ text: 'studio' }))).length === 2, 'a keyword on a parent is not inherited by the variant, but its name matches');
  check((await names(F({ text: 'nothing-here' }))).length === 0, 'an unmatched keyword filters everything away');
}

// --- 25. styles in the database ----------------------------------------------
{
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  check((await cat.listStyles()).length === 0, 'a fresh catalog has no styles');

  const st1: EditState = structuredClone(DEFAULT_EDIT_STATE);
  st1.contrast = 30;
  st1.filmStockId = 'kodak-portra-800';
  const preset: Preset = { id: 'style-a', name: 'Portra push', builtin: false, state: st1 };
  await cat.saveStyle(preset);
  const styles = await cat.listStyles();
  check(styles.length === 1 && styles[0].id === 'style-a', 'saveStyle stores a style');
  check(deepEqual(styles[0].state, st1), 'the style keeps its develop state');
  check(dbStore(world, 'styles').has('style-a'), 'styles are persisted in the styles store');
  check((dbStore(world, 'styles').get('style-a') as { createdAt: number }).createdAt > 0, 'a stored style is timestamped');

  st1.contrast = 99;
  check((await cat.listStyles())[0].state.contrast === 30, 'a style is stored by value, not aliased');

  const st2: EditState = structuredClone(DEFAULT_EDIT_STATE);
  st2.saturation = -40;
  await cat.saveStyle({ id: 'style-b', name: 'Muted', builtin: false, state: st2 });
  check((await cat.listStyles()).length === 2, 'a second style is added');
  await cat.saveStyle({ id: 'style-a', name: 'Portra push v2', builtin: false, state: st2 });
  check((await cat.listStyles()).length === 2, 'saving an existing id updates in place');
  check((await cat.listStyles()).find((s) => s.id === 'style-a')!.name === 'Portra push v2', 'the update took');
  await cat.saveStyle({ id: '', name: 'no id', builtin: false, state: st2 });
  check((await cat.listStyles()).length === 2, 'a style without an id is refused');
  await cat.saveStyle({ id: 'x', name: 'no state', builtin: false, state: null as unknown as EditState });
  check((await cat.listStyles()).length === 2, 'a style without a develop state is refused');

  const reopened = createCatalog();
  await reopened.init();
  check((await reopened.listStyles()).length === 2, 'styles survive a reload');
  check(deepEqual((await reopened.listStyles()).find((s) => s.id === 'style-b')!.state, st2), 'a reloaded style state is intact');

  await reopened.deleteStyle('style-b');
  check((await reopened.listStyles()).length === 1, 'deleteStyle removes a style');
  check(!dbStore(world, 'styles').has('style-b'), 'deleteStyle clears the row');
  await reopened.deleteStyle('style-b');
  check((await reopened.listStyles()).length === 1, 'deleting an unknown style is a no-op');

  // Interchange: the JSON format the develop store has always read/written.
  const json = await exportStylesJson(reopened);
  const parsed = JSON.parse(json) as unknown[];
  check(Array.isArray(parsed) && parsed.length === 1, 'exportStylesJson emits a plain array of presets');
  check((parsed[0] as Preset).name === 'Portra push v2', 'the interchange JSON carries the style name');
  check(deepEqual((parsed[0] as Preset).state, st2), 'the interchange JSON carries the develop state');

  const fresh = createCatalog();
  freshWorld();
  const fresh2 = createCatalog();
  await fresh2.init();
  const n = await importStylesJson(fresh2, json);
  check(n === 1, 'importStylesJson reports how many styles it imported');
  check((await fresh2.listStyles()).length === 1, 'the imported style is in the database');
  check(deepEqual((await fresh2.listStyles())[0].state, st2), 'the imported style keeps its develop state');
  const again = await importStylesJson(fresh2, json);
  check(again === 1 && (await fresh2.listStyles()).length === 2, 'importing the same file twice never overwrites an existing style');
  check((await importStylesJson(fresh2, 'not json')) === 0, 'invalid interchange JSON imports nothing');
  check((await importStylesJson(fresh2, '{"presets":[]}')) === 0, 'the wrapped-object interchange form is understood');
  void fresh;
}

// --- 26. settings -------------------------------------------------------------
{
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  check((await cat.getSetting('missing', 'fallback')) === 'fallback', 'an unset setting returns the fallback');
  check((await cat.getSetting('missing', 42)) === 42, 'the fallback keeps its type');
  await cat.setSetting('viewMode', 'grid');
  check((await cat.getSetting('viewMode', 'list')) === 'grid', 'a set setting is returned');
  await cat.setSetting('panels', { film: true, tone: false, widths: [1, 2] });
  const panels = await cat.getSetting('panels', {} as Record<string, unknown>);
  check(deepEqual(panels, { film: true, tone: false, widths: [1, 2] }), 'object settings roundtrip');
  (panels as { film: boolean }).film = false;
  check((await cat.getSetting('panels', {} as { film?: boolean })).film === true, 'settings are returned by value, not aliased');
  check(dbStore(world, 'settings').has('viewMode'), 'settings are persisted');

  const reopened = createCatalog();
  await reopened.init();
  check((await reopened.getSetting('viewMode', 'list')) === 'grid', 'settings survive a reload');
  check(deepEqual(await reopened.getSetting('panels', {}), { film: true, tone: false, widths: [1, 2] }), 'object settings survive a reload');
  await reopened.setSetting('viewMode', 'compare');
  check((await reopened.getSetting('viewMode', '')) === 'compare', 'a setting can be overwritten');
  check((await reopened.getSetting('activeCatalogId', '')) === DEFAULT_CATALOG_ID, 'the active catalog is itself a setting');
}

// --- 27. storage status -------------------------------------------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const g = globalThis as Record<string, unknown>;
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  // globalThis.navigator is an accessor in node: replace the property itself.
  const setNavigator = (v: unknown): void => {
    Object.defineProperty(globalThis, 'navigator', {
      value: v, configurable: true, writable: true, enumerable: true,
    });
  };
  void g;

  const status0 = await cat.storageStatus();
  check(status0.persisted === false && status0.usageBytes === 0 && status0.quotaBytes === 0, 'storageStatus is safe without navigator.storage');
  check((await cat.requestPersistence()) === false, 'requestPersistence is false without navigator.storage');

  let persistCalls = 0;
  let persisted = false;
  setNavigator({
    storage: {
      persisted: async () => persisted,
      persist: async () => {
        persistCalls += 1;
        persisted = true;
        return true;
      },
      estimate: async () => ({ usage: 1234, quota: 5678 }),
    },
  });
  const status = await cat.storageStatus();
  check(status.usageBytes === 1234 && status.quotaBytes === 5678, 'storageStatus reports the estimate');
  check(status.persisted === false, 'storageStatus reports persistence as not yet granted');
  check((await cat.requestPersistence()) === true, 'requestPersistence grants persistence');
  check(persistCalls === 1, 'persist() was actually called');
  check((await cat.requestPersistence()) === true, 'an already-persisted catalog does not ask again');
  check(persistCalls === 1, 'persist() is not called a second time');
  check((await cat.storageStatus()).persisted === true, 'storageStatus reflects the granted state');

  setNavigator({
    storage: {
      persisted: async () => {
        throw new Error('denied');
      },
      estimate: async () => {
        throw new Error('denied');
      },
    },
  });
  const denied = await cat.storageStatus();
  check(denied.persisted === false && denied.usageBytes === 0, 'a throwing storage API reports the safe answer');
  check((await cat.requestPersistence()) === false, 'a throwing persist() reports false');
  if (before) Object.defineProperty(globalThis, 'navigator', before);
  else delete (globalThis as Record<string, unknown>).navigator;
}

// --- 28. bundle seam: a real export/import/relink round trip -----------------
//
// The archive FORMAT belongs to ../bundle; what is under test here is the
// contract this store hands it (BundleDeps) and what comes back out. The codec
// is stubbed with a trivial container format so the round trip runs in node
// without wasm: entries in, the same entries out, byte for byte.

interface StubEntry { name: string; data: Uint8Array }

function packEntries(entries: StubEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const parts = entries.map((e) => ({ name: enc.encode(e.name), data: e.data }));
  let n = 4;
  for (const p of parts) n += 2 + p.name.length + 4 + p.data.length;
  const out = new Uint8Array(n);
  const view = new DataView(out.buffer);
  let o = 0;
  view.setUint32(o, parts.length); o += 4;
  for (const p of parts) {
    view.setUint16(o, p.name.length); o += 2;
    out.set(p.name, o); o += p.name.length;
    view.setUint32(o, p.data.length); o += 4;
    out.set(p.data, o); o += p.data.length;
  }
  return out;
}

function unpackEntries(bytes: Uint8Array): StubEntry[] {
  const dec = new TextDecoder();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 0;
  const count = view.getUint32(o); o += 4;
  const out: StubEntry[] = [];
  for (let i = 0; i < count; i++) {
    const nameLen = view.getUint16(o); o += 2;
    const name = dec.decode(bytes.subarray(o, o + nameLen)); o += nameLen;
    const dataLen = view.getUint32(o); o += 4;
    out.push({ name, data: bytes.slice(o, o + dataLen) }); o += dataLen;
  }
  return out;
}

const stubCodec = {
  createWriter() {
    let entries: StubEntry[] | null = [];
    return {
      add(name: string, data: Uint8Array): void {
        if (!entries) throw new Error('writer is spent');
        if (entries.some((e) => e.name === name)) throw new Error(`duplicate entry ${name}`);
        entries.push({ name, data: data.slice() });
      },
      finish(): Uint8Array {
        if (!entries) throw new Error('writer is spent');
        const packed = packEntries(entries);
        entries = null;
        return packed;
      },
      abort(): void {
        entries = null;
      },
    };
  },
  openReader(bytes: Uint8Array) {
    const entries = unpackEntries(bytes);
    return {
      names: (): string[] => entries.map((e) => e.name),
      read: (name: string): Uint8Array => {
        const hit = entries.find((e) => e.name === name);
        if (!hit) throw new Error(`no entry ${name}`);
        return hit.data;
      },
      close: (): void => {
        /* nothing to release */
      },
    };
  },
};

{
  setBundleCodec(stubCodec as never);
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const src1 = new Uint8Array(64);
  src1.fill(11);
  const src2 = new Uint8Array(48);
  src2.fill(22);
  const [a, b] = await cat.addFiles([
    new File([src1], 'roll-01.raw'), new File([src2], 'roll-02.raw'),
  ]);
  const look: EditState = structuredClone(DEFAULT_EDIT_STATE);
  look.exposureEv = 0.9;
  look.filmStockId = 'kodak-portra-400';
  look.process.developer = 'xtol';
  await cat.update(a.id, {
    rating: 5, flag: 'pick', editState: look, colorLabel: 4,
    keywords: ['iceland'], meta: fullMeta('Leica', 'M6'),
  } as never);
  await cat.saveSnapshot(a.id, 'warm print');
  await cat.setThumbnail(a.id, new Blob([new Uint8Array(40)], { type: 'image/jpeg' }));
  await cat.setThumbnail(b.id, new Blob([new Uint8Array(20)], { type: 'image/jpeg' }));
  const variant = await cat.createVariant(a.id, false);
  await cat.saveStyle({ id: 'style-x', name: 'Bundle style', builtin: false, state: look });

  const withOriginals = await cat.exportBundle(
    DEFAULT_CATALOG_ID, { includeOriginals: true, photoIds: null },
  );
  check(withOriginals instanceof Blob && withOriginals.size > 0, 'exportBundle returns a non-empty archive Blob');
  const packed = new Uint8Array(await withOriginals.arrayBuffer());
  const entryNames = unpackEntries(packed).map((e) => e.name);
  check(entryNames.includes('catalog.json'), 'the archive carries a catalog manifest');
  check(entryNames.includes('styles.json'), 'the archive carries the styles');
  check(entryNames.some((n) => n.startsWith('thumbs/')), 'the archive carries thumbnails');
  check(entryNames.some((n) => n.startsWith('originals/')), 'the archive carries the originals when asked');
  check((await cat.count()) === 3, 'exporting changes nothing in the source catalog');

  // Import into a completely separate machine.
  freshWorld();
  const other = createCatalog();
  await other.init();
  const result = await other.importBundle(packed);
  check(result.photos === 3, 'importBundle restores every photo of the archive');
  check(result.offline === 0, 'an archive with originals imports nothing offline');
  check(result.styles === 1, 'the style travelled with the catalog');
  check((await other.listCatalogs()).length === 2, 'the import created its own catalog');
  await other.setActiveCatalog(result.catalogId);
  const imported = await other.list('name', false, F());
  check(imported.length === 3, 'the imported catalog lists every photo');
  const impA = imported.find((e) => e.rating === 5 && e.variantOf === null)!;
  check(impA !== undefined && impA.name === 'roll-01.raw', 'the rated photo came back by name');
  check(deepEqual(impA.editState, look), 'the develop state survived the round trip');
  check(impA.colorLabel === 4 && deepEqual(impA.keywords, ['iceland']), 'label and keywords survived');
  check(impA.snapshots.length === 1 && impA.snapshots[0].name === 'warm print', 'the snapshot survived');
  check(impA.meta!.camera_model === 'M6', 'camera metadata survived');
  check(imported.filter((e) => e.variantOf !== null).length === 1, 'the variant relationship survived');
  const impThumb = await other.getThumbnail(impA.id);
  check(impThumb !== null && impThumb.size === 40, 'thumbnails survived the round trip');
  const impBytes = await other.getFileBytes(impA.id);
  check(impBytes !== null && impBytes.length === 64 && impBytes[0] === 11, 'the original file came back readable');
  check(!(await other.get(impA.id))!.offline, 'a photo with its original is not offline');
  check((await other.listStyles()).find((s) => s.name === 'Bundle style') !== undefined, 'the imported style is in the styles store');

  // Without originals: entries import offline and wait for a relink.
  const light = await cat.exportBundle(
    DEFAULT_CATALOG_ID, { includeOriginals: false, photoIds: [a.id, variant.id] },
  );
  const lightBytes = new Uint8Array(await light.arrayBuffer());
  check(!unpackEntries(lightBytes).some((e) => e.name.startsWith('originals/')), 'a light archive carries no originals');
  freshWorld();
  const moved = createCatalog();
  await moved.init();
  const lightResult = await moved.importBundle(lightBytes);
  check(lightResult.photos === 2, 'a selection exports and imports just that selection (plus its variant)');
  check(lightResult.offline === 2, 'photos without originals import as offline');
  await moved.setActiveCatalog(lightResult.catalogId);
  const offlineList = await moved.list('name', false, F({ offlineOnly: true }));
  check(offlineList.length === 2, 'the offline filter finds the photos waiting for a relink');
  check((await moved.getThumbnail(offlineList[0].id)) !== null, 'an offline photo still has its thumbnail');
  check(deepEqual(offlineList.find((e) => e.variantOf === null)!.editState, look), 'an offline photo still has its edits');
  check((await moved.getFileBytes(offlineList[0].id)) === null, 'an offline photo has no source bytes yet');

  // Relink against the folder the RAWs actually live in.
  const dir = {
    kind: 'directory',
    name: 'RAW',
    values: async function* () {
      yield { kind: 'file', name: 'roll-01.raw', getFile: async () => new File([src1], 'roll-01.raw') };
      yield { kind: 'file', name: 'roll-02.raw', getFile: async () => new File([src2], 'roll-02.raw') };
    },
  };
  const relinked = await moved.relink(lightResult.catalogId, dir);
  check(relinked.matched === 2, 'relink re-attaches both offline photos by name and size');
  check(relinked.unmatched.length === 0, 'nothing is left unmatched');
  check((await moved.list('name', false, F({ offlineOnly: true }))).length === 0, 'the offline badge clears after a relink');
  const relinkedBytes = await moved.getFileBytes(offlineList[0].id);
  check(relinkedBytes !== null && relinkedBytes.length === 64, 'a relinked photo reads its source again');
  check((await moved.get(offlineList[0].id))!.hasHandle, 'a relinked photo is handle-backed, so it survives a reload');

  const empty = await moved.relink(lightResult.catalogId, dir);
  check(empty.matched === 0, 'relinking a catalog with nothing offline matches nothing');
  let relinkErr = '';
  try {
    await moved.relink(lightResult.catalogId, null);
  } catch (err) {
    relinkErr = String(err);
  }
  check(relinkErr.includes('directory'), 'relink without a directory handle fails with a clear message');

  // Without a codec installed the failure is a clear message, never a crash.
  setBundleCodec(null);
  let codecErr = '';
  try {
    await moved.exportBundle(lightResult.catalogId, { includeOriginals: false, photoIds: null });
  } catch (err) {
    codecErr = String(err);
  }
  check(codecErr.includes('codec') || codecErr.includes('bundles'), 'a missing archive codec is reported clearly');
  check((await moved.count()) === 2, 'a failed export leaves the catalog untouched');
  setBundleCodec(stubCodec as never);
}

// --- 29. 10 000-entry list/filter benchmark (docs/product.md finding 2) -------
{
  const world = freshWorld();
  const N = 10_000;
  const fdb = makeDb(world, DB, ['catalogs', 'photos', 'thumbs', 'handles', 'styles', 'settings']);
  fdb.stores.get('settings')!.set('migration.v1', {
    done: true, at: 1, photos: 0, thumbs: 0, handles: 0, styles: 0,
    verified: true, reason: 'seeded',
  });
  fdb.stores.get('catalogs')!.set(DEFAULT_CATALOG_ID, {
    id: DEFAULT_CATALOG_ID, name: 'Library', createdAt: 1, modifiedAt: 1,
    photoCount: N, coverId: null, notes: '',
  });
  const photoStore = fdb.stores.get('photos')!;
  const benchState = structuredClone(DEFAULT_EDIT_STATE);
  benchState.exposureEv = 0.3;
  benchState.filmStockId = 'kodak-portra-400';
  for (let i = 0; i < N; i++) {
    const id = `p${i}`;
    photoStore.set(id, {
      id,
      name: `IMG_${String(i).padStart(5, '0')}.raw`,
      addedAt: 1_600_000_000_000 + i * 1000,
      capturedAt: i % 5 === 0 ? null : 1_500_000_000_000 + i * 1000,
      // Half the catalog carries EXIF, with the ISO and lens spread the v0.7
      // facets filter on (docs/catalog.md section 6).
      meta: i % 2 === 0 ? {
        ...fullMeta(i % 4 === 0 ? 'Canon' : 'Nikon', `body-${i % 7}`),
        iso: ISO_LADDER[i % ISO_LADDER.length],
        lens: `lens-${i % 9}`,
      } : null,
      width: 6000, height: 4000,
      rating: i % 6,
      flag: i % 3 === 0 ? 'pick' : i % 3 === 1 ? 'reject' : 'none',
      // Half the catalog carries a full develop state: the expensive case for
      // both the load and the per-result clone.
      editState: i % 2 === 0 ? { ...benchState, exposureEv: (i % 11) / 10 } : null,
      catalogId: DEFAULT_CATALOG_ID,
      variantOf: i % 10 === 3 ? `p${i - 1}` : null,
      snapshots: [],
      keywords: i % 4 === 0 ? ['iceland', `roll-${i % 13}`] : [],
      colorLabel: i % 6,
      offline: i % 7 === 0,
      sizeBytes: 20_000_000 + i,
    });
  }

  const cat = createCatalog();
  const tInit = performance.now();
  await cat.init();
  const initMs = performance.now() - tInit;
  check((await cat.count()) === N, `benchmark catalog holds ${N} entries`);

  const timed = async (label: string, f: LibraryFilter, sort: Parameters<typeof cat.list>[0],
    desc: boolean): Promise<{ ms: number; n: number }> => {
    await cat.list(sort, desc, f);           // warm the JIT the same way the UI does
    const t0 = performance.now();
    const rows = await cat.list(sort, desc, f);
    const ms = performance.now() - t0;
    console.log(`  ${label.padEnd(42)} ${ms.toFixed(2)} ms  (${rows.length} rows)`);
    return { ms, n: rows.length };
  };

  console.log(`\n  catalog load of ${N} entries              ${initMs.toFixed(2)} ms`);
  const all = await timed('list all, sort by addedAt', F(), 'addedAt', true);
  const byName = await timed('list all, sort by name', F(), 'name', false);
  const rated = await timed('minRating 4', F({ minRating: 4 }), 'rating', true);
  // i%2===0 (edited) and i%3===0 (pick) means i%6===0, i.e. colour label 0.
  const facets = await timed('labels + hasEdits + flags', F({
    labels: [0, 2, 4], hasEdits: true, flags: ['pick'],
  }), 'capturedAt', false);
  const text = await timed('text search over name/camera/keyword', F({ text: 'canon' }), 'name', false);
  const variants = await timed('variantsOnly', F({ variantsOnly: true }), 'addedAt', false);
  const offline = await timed('offlineOnly', F({ offlineOnly: true }), 'addedAt', false);

  check(all.n === N, 'the unfiltered list returns every entry');
  check(byName.n === N, 'sorting by name returns every entry');
  check(rated.n === 3332, `minRating 4 selects ${rated.n} entries (ratings 4 and 5 of a 0..5 cycle)`);
  check(facets.n === Math.ceil(N / 6), `the combined facet filter selects ${facets.n} entries`);
  check(text.n > 0 && text.n < N, `the text search selects ${text.n} entries`);
  check(variants.n === 1000, 'variantsOnly selects the thousand variants');
  check(offline.n === Math.ceil(N / 7), 'offlineOnly selects every seventh entry');

  const worst = Math.max(all.ms, byName.ms, rated.ms, facets.ms, text.ms, variants.ms, offline.ms);
  check(worst < 50, `list/filter over ${N} entries stays under the 50 ms contract (worst ${worst.toFixed(2)} ms)`);
  check(all.ms < 50, `unfiltered list+sort+clone of ${N} entries: ${all.ms.toFixed(2)} ms`);
  check(initMs < 5000, `loading ${N} entries from IndexedDB: ${initMs.toFixed(0)} ms`);

  // The benchmark fixture is also a correctness fixture: nothing was lost.
  const first = (await cat.get('p0'))!;
  check(first.name === 'IMG_00000.raw' && first.rating === 0, 'a seeded entry loads intact');
  check(first.editState !== null && first.editState.filmStockId === 'kodak-portra-400', 'seeded develop states load intact');
  const last = (await cat.get(`p${N - 1}`))!;
  check(last.name === `IMG_0${N - 1}.raw`, 'the last seeded entry loads intact');
}

// --- 30. the v0.7 facet matrix (docs/catalog.md section 6) --------------------
{
  freshWorld();
  const cat = createCatalog();
  await cat.init();
  const JAN = Date.UTC(2024, 0, 1);
  const DAY = 86_400_000;
  const added = await cat.addFiles([
    makeFile('A.raw', 1), makeFile('B.raw', 2), makeFile('C.raw', 3), makeFile('D.raw', 4),
    makeFile('E.raw', 5), makeFile('F.raw', 6), makeFile('G.raw', 7), makeFile('H.raw', 8),
  ]);
  const byName = new Map(added.map((e) => [e.name, e.id]));
  const meta = (make: string, model: string, iso: number | null, lens: string | null): ImageMeta => ({
    camera_make: make, camera_model: model, iso,
    exposure_time_s: 0.01, f_number: 2.8, focal_mm: 50, lens, captured_at: null,
  });
  const set = async (
    name: string, m: ImageMeta | null, capturedAt: number | null, keywords: string[],
    rating: Rating,
  ): Promise<void> => {
    await cat.update(byName.get(name)!, { meta: m, capturedAt, keywords, rating });
  };
  await set('A.raw', meta('Canon', 'EOS R5', 100, 'RF 50mm'), JAN, ['iceland', 'winter'], 5);
  await set('B.raw', meta('Canon', 'EOS R5', 800, 'RF 24mm'), JAN + 31 * DAY, ['iceland'], 3);
  await set('C.raw', meta('Nikon', 'Z 6', 3200, 'Z 35mm'), JAN + 60 * DAY, ['studio'], 1);
  await set('D.raw', meta('Nikon', 'Z 6', null, null), null, [], 0);
  await set('E.raw', null, JAN + 90 * DAY, ['iceland', 'summer'], 4);
  await set('F.raw', meta('Canon', 'EOS 5D', 400, 'EF 35mm'), JAN + 14 * DAY, ['ICELAND'], 2);
  await set('G.raw', meta('', 'Unknown body', 200, ''), JAN + 5 * DAY, [], 0);
  await set('H.raw', meta('Canon', 'EOS R5', 100, 'RF 50mm'), JAN - DAY, [], 0);

  const names = async (f: LibraryFilterV7): Promise<string> =>
    (await cat.list('name', false, f)).map((e) => e.name).join(',');

  // camera
  check(await names(FV({ cameras: ['Canon EOS R5'] })) === 'A.raw,B.raw,H.raw',
    'the camera facet selects exactly that body');
  check(await names(FV({ cameras: ['canon eos r5'] })) === 'A.raw,B.raw,H.raw',
    'the camera facet is case-insensitive');
  check(await names(FV({ cameras: ['Canon EOS R5', 'Nikon Z 6'] })) === 'A.raw,B.raw,C.raw,D.raw,H.raw',
    'several cameras combine as "any of these"');
  check(await names(FV({ cameras: ['Canon EOS R5x'] })) === '',
    'the camera facet is an exact match, not a prefix');
  check(!(await names(FV({ cameras: ['Canon EOS R5'] }))).includes('E.raw'),
    'a photograph with no EXIF is excluded by a camera constraint');
  check(await names(FV({ cameras: ['Unknown body'] })) === 'G.raw',
    'a camera with an empty make still has a label');
  check(await names(FV({ cameras: [] })) === 'A.raw,B.raw,C.raw,D.raw,E.raw,F.raw,G.raw,H.raw',
    'an empty camera list is no constraint, not "nothing"');

  // lens
  check(await names(FV({ lenses: ['RF 50mm'] })) === 'A.raw,H.raw', 'the lens facet selects a lens');
  check(await names(FV({ lenses: ['rf 50MM', 'EF 35mm'] })) === 'A.raw,F.raw,H.raw',
    'the lens facet is case-insensitive and combines');
  check(!(await names(FV({ lenses: ['RF 50mm'] }))).includes('D.raw'),
    'a photograph with no lens recorded is excluded by a lens constraint');

  // ISO
  check(await names(FV({ isoMin: 400 })) === 'B.raw,C.raw,F.raw', 'isoMin alone is an open upper bound');
  check(await names(FV({ isoMax: 200 })) === 'A.raw,G.raw,H.raw', 'isoMax alone is an open lower bound');
  check(await names(FV({ isoMin: 100, isoMax: 400 })) === 'A.raw,F.raw,G.raw,H.raw',
    'an ISO range is inclusive at both ends');
  check(await names(FV({ isoMin: 400, isoMax: 100 })) === 'A.raw,F.raw,G.raw,H.raw',
    'a reversed ISO range is read as the range the user meant');
  check(await names(FV({ isoMin: 3200, isoMax: 3200 })) === 'C.raw', 'a single-ISO range works');
  check(await names(FV({ isoMin: 6400 })) === '', 'an ISO range nothing satisfies selects nothing');
  check(!(await names(FV({ isoMin: 1 }))).includes('D.raw'),
    'a photograph with no ISO recorded is excluded by an ISO constraint');

  // date
  check(await names(FV({ dateFrom: JAN, dateTo: JAN + 31 * DAY })) === 'A.raw,B.raw,F.raw,G.raw',
    'a capture-date range is inclusive at both ends');
  check(await names(FV({ dateFrom: JAN })) === 'A.raw,B.raw,C.raw,E.raw,F.raw,G.raw',
    'dateFrom alone is an open upper bound');
  check(await names(FV({ dateTo: JAN })) === 'A.raw,H.raw', 'dateTo alone is an open lower bound');
  check(await names(FV({ dateFrom: JAN + 31 * DAY, dateTo: JAN })) === 'A.raw,B.raw,F.raw,G.raw',
    'a reversed date range is read as the range the user meant');
  check(!(await names(FV({ dateFrom: JAN - 365 * DAY }))).includes('D.raw'),
    'a photograph with no capture date is excluded by a date constraint');
  check((await names(FV({
    dateField: 'addedAt', dateFrom: 0, dateTo: Date.now() + DAY,
  }))).split(',').length === 8, 'dateField addedAt filters on the import date instead');
  check(await names(FV({ dateField: 'addedAt', dateFrom: Date.now() + DAY })) === '',
    'an addedAt range in the future selects nothing');

  // keywords
  check(await names(FV({ keywords: ['iceland'] })) === 'A.raw,B.raw,E.raw,F.raw',
    'the keyword facet matches tags exactly, case-insensitively');
  check(await names(FV({ keywords: ['iceland', 'studio'] })) === 'A.raw,B.raw,C.raw,E.raw,F.raw',
    "keywordsMode 'any' is the default");
  check(await names(FV({ keywords: ['iceland', 'winter'], keywordsMode: 'all' })) === 'A.raw',
    "keywordsMode 'all' requires every tag");
  check(await names(FV({ keywords: ['icel'] })) === '',
    'the keyword facet is exact, unlike the text search');
  check(await names(FV({ text: 'icel' })) === 'A.raw,B.raw,E.raw,F.raw',
    'the text search still does substrings over name, camera and keywords');

  // combinations, with the v0.5 facets
  check(await names(FV({ cameras: ['Canon EOS R5'], isoMin: 200 })) === 'B.raw',
    'camera and ISO combine');
  check(await names(FV({ minRating: 3, keywords: ['iceland'] })) === 'A.raw,B.raw,E.raw',
    'a v0.7 facet combines with the v0.5 minimum rating');
  check(await names(FV({
    cameras: ['Canon EOS R5', 'Canon EOS 5D'], lenses: ['RF 50mm', 'EF 35mm'],
    isoMin: 100, isoMax: 400, dateFrom: JAN, dateTo: JAN + 31 * DAY, keywords: ['iceland'],
  })) === 'A.raw,F.raw', 'all five facets at once select the intersection');
  check(await names(FV({ cameras: ['Canon EOS R5'], lenses: ['Z 35mm'] })) === '',
    'facets that contradict each other select nothing');

  // the same predicate, in memory
  const all8 = await cat.list('name', false, F());
  check(selectEntries(all8, FV({ cameras: ['Canon EOS R5'] })).map((e) => e.name).join(',')
    === 'A.raw,B.raw,H.raw', 'selectEntries applies the same facets without the store');
  check(selectEntries(all8, FV({ minRating: 4 })).length === 2,
    'selectEntries applies the v0.5 facets too');

  // isEmptyFilter / sanitizeFilter
  check(isEmptyFilter(FV()), 'the default filter constrains nothing');
  check(!isEmptyFilter(FV({ cameras: ['Canon EOS R5'] })), 'a camera facet is a constraint');
  check(!isEmptyFilter(FV({ isoMin: 100 })), 'an ISO bound is a constraint');
  check(!isEmptyFilter(FV({ dateTo: JAN })), 'a date bound is a constraint');
  check(isEmptyFilter(FV({ cameras: [] })), 'an empty facet list is not a constraint');
  const hostile = sanitizeFilter({
    minRating: 99, flags: ['pick', 'nope', 7], labels: [2, 99, 'x'], text: 'y'.repeat(5000),
    cameras: [1, '', '  Canon  ', 'Canon'], lenses: 'not an array',
    keywords: Array.from({ length: 5000 }, (_v, i) => `k${i}`), keywordsMode: 'weird',
    isoMin: NaN, isoMax: 'fast', dateFrom: Infinity, dateTo: -1e30, dateField: 'nonsense',
    hasEdits: 'yes',
  });
  check(hostile.minRating === 5, 'an out-of-range minimum rating is clamped');
  check(deepEqual(hostile.flags, ['pick']), 'unknown flags are dropped');
  check(deepEqual(hostile.labels, [2]), 'unknown labels are dropped');
  check(hostile.text.length === 500, 'an absurd text search is capped');
  check(deepEqual(hostile.cameras, ['Canon']), 'camera values are trimmed and deduplicated');
  check(hostile.lenses === null, 'a non-array lens facet is dropped');
  check(hostile.keywords!.length === 256, 'the keyword facet is capped');
  check(hostile.keywordsMode === 'any', 'an unknown keywords mode falls back to any');
  check(hostile.isoMin === null && hostile.isoMax === null, 'ill-typed ISO bounds are dropped');
  check(hostile.dateFrom === null, 'an infinite date bound is dropped');
  check(hostile.dateTo === Date.UTC(1900, 0, 1), 'a date far in the past is clamped to the floor');
  check(hostile.dateField === 'capturedAt', 'an unknown date field falls back to the capture date');
  check(hostile.hasEdits === false, 'a non-boolean hasEdits is false');

  // the facet index the interface offers as choices
  const idx = collectFacets(all8);
  check(idx.cameras[0].value === 'Canon EOS R5' && idx.cameras[0].count === 3,
    'the facet index counts cameras, most used first');
  check(idx.cameras.length === 4, 'every distinct camera is listed once');
  check(idx.lenses.find((l) => l.value === 'RF 50mm')?.count === 2, 'the facet index counts lenses');
  check(idx.keywords[0].value === 'iceland' && idx.keywords[0].count === 4,
    'the facet index folds keyword case together');
  check(deepEqual(idx.isoRange, { min: 100, max: 3200 }), 'the facet index reports the real ISO range');
  check(idx.capturedRange?.min === JAN - DAY && idx.capturedRange?.max === JAN + 90 * DAY,
    'the facet index reports the real capture-date range');
  check(collectFacets([]).isoRange === null && collectFacets([]).capturedRange === null,
    'an empty catalog has no ranges at all rather than nonsense ones');
}

// --- 31. smart albums (docs/catalog.md section 6) -----------------------------
{
  const world = freshWorld();
  const cat = createCatalog();
  await cat.init();
  const added = await cat.addFiles([
    makeFile('one.raw', 1), makeFile('two.raw', 2), makeFile('three.raw', 3),
  ]);
  await cat.update(added[0].id, { rating: 5, keywords: ['portfolio'] });
  await cat.update(added[1].id, { rating: 2, keywords: ['portfolio'] });
  await cat.update(added[2].id, { rating: 5, keywords: ['reject-pile'] });

  check((await listSmartAlbums(cat)).length === 0, 'a fresh catalog has no smart albums');
  const album = await saveSmartAlbum(cat, {
    name: '  Portfolio picks  ',
    filter: FV({ minRating: 4, keywords: ['portfolio'] }),
    sort: 'name',
  });
  check(album.name === 'Portfolio picks', 'the album name is trimmed');
  check(album.catalogId === DEFAULT_CATALOG_ID, 'an album belongs to the catalog that made it');
  check(album.createdAt > 0 && album.modifiedAt === album.createdAt, 'an album is timestamped');
  const listed = await listSmartAlbums(cat);
  check(listed.length === 1 && listed[0].id === album.id, 'the album is listed for its catalog');
  check(deepEqual(listed[0].filter.keywords, ['portfolio']), 'the album stores its filter');

  const hit = await evaluateSmartAlbum(cat, listed[0]);
  check(hit.length === 1 && hit[0].name === 'one.raw',
    'a smart album evaluates to the photographs its filter selects');
  // Live: change the catalog, re-evaluate, get a different answer.
  await cat.update(added[1].id, { rating: 5 });
  const hit2 = await evaluateSmartAlbum(cat, listed[0]);
  check(hit2.length === 2 && hit2.map((e) => e.name).join(',') === 'one.raw,two.raw',
    're-evaluating a smart album sees the current catalog, not a stored result');
  await cat.update(added[1].id, { rating: 1 });
  check((await evaluateSmartAlbum(cat, listed[0])).length === 1,
    'and it shrinks again when the work changes back');

  const updated = await saveSmartAlbum(cat, {
    id: album.id, name: 'Portfolio picks', filter: FV({ minRating: 5 }),
  });
  check(updated.id === album.id && (await listSmartAlbums(cat)).length === 1,
    'saving with an existing id updates rather than duplicating');
  check(updated.createdAt === album.createdAt && updated.modifiedAt > album.modifiedAt,
    'an update keeps createdAt and moves modifiedAt');
  check((await evaluateSmartAlbum(cat, updated)).length === 2,
    'the updated filter is what gets evaluated');

  check(await renameSmartAlbum(cat, album.id, 'Keepers'), 'an album can be renamed');
  check((await listSmartAlbums(cat))[0].name === 'Keepers', 'the new name is stored');
  check(!await renameSmartAlbum(cat, album.id, '   '), 'an empty rename is refused');
  check(!await renameSmartAlbum(cat, 'no-such-album', 'x'), 'renaming an unknown album is a no-op');

  // A second catalog keeps its own albums.
  const other = await cat.createCatalog('Second shoot');
  await cat.setActiveCatalog(other.id);
  check((await listSmartAlbums(cat)).length === 0, 'the second catalog starts with no albums');
  const otherAlbum = await saveSmartAlbum(cat, { name: 'Rejects', filter: FV({ flags: ['reject'] }) });
  check((await listSmartAlbums(cat)).length === 1, 'the second catalog has its own album');
  check((await listSmartAlbums(cat, DEFAULT_CATALOG_ID)).length === 1,
    'the first catalog still has exactly its own');
  check((await listAllSmartAlbums(cat)).length === 2, 'both albums exist across the catalogs');
  let threw = false;
  try {
    await evaluateSmartAlbum(cat, (await listSmartAlbums(cat, DEFAULT_CATALOG_ID))[0]);
  } catch {
    threw = true;
  }
  check(threw, "an album of an inactive catalog refuses to evaluate rather than answering with the wrong catalog's photographs");

  // Persistence: albums live in the catalog database like everything else.
  const reopened = createCatalog();
  await reopened.init();
  check((await listAllSmartAlbums(reopened)).length === 2, 'smart albums survive a reload');
  check((await listSmartAlbums(reopened, DEFAULT_CATALOG_ID))[0].name === 'Keepers',
    'and they come back with their names and filters');
  check(deepEqual((await listSmartAlbums(reopened, DEFAULT_CATALOG_ID))[0].filter.minRating, 5),
    'the stored filter survives the round trip');

  // A corrupt settings blob loses at most the album that is corrupt.
  dbStore(world, 'settings').set(SETTING_SMART_ALBUMS, [
    42, null, { name: 'no id' }, { id: 'x', name: '' },
    { id: 'ok', name: 'Fine', catalogId: DEFAULT_CATALOG_ID, filter: { minRating: 'high' }, sort: 'nope' },
    { id: 'ok', name: 'Duplicate id', catalogId: DEFAULT_CATALOG_ID, filter: {} },
  ]);
  const reopened2 = createCatalog();
  await reopened2.init();
  const survivors = await listAllSmartAlbums(reopened2);
  check(survivors.length === 1 && survivors[0].name === 'Fine',
    'corrupt and duplicate album records are dropped, the usable one is kept');
  check(survivors[0].filter.minRating === 0 && survivors[0].sort === 'addedAt',
    "and its ill-typed fields fall back to 'no constraint' rather than throwing");

  check(await deleteSmartAlbum(reopened2, 'ok'), 'an album can be deleted');
  check((await listAllSmartAlbums(reopened2)).length === 0, 'and it is gone');
  check(!await deleteSmartAlbum(reopened2, 'ok'), 'deleting it twice is a no-op');

  // Pruning: a deleted catalog must not leave its albums behind forever.
  await saveSmartAlbum(reopened2, { name: 'A', catalogId: 'gone-catalog', filter: FV() });
  await saveSmartAlbum(reopened2, { name: 'B', catalogId: DEFAULT_CATALOG_ID, filter: FV() });
  const pruned = await pruneSmartAlbums(
    reopened2, (await reopened2.listCatalogs()).map((c) => c.id),
  );
  check(pruned === 1, 'pruning drops the album of a catalog that no longer exists');
  check((await listAllSmartAlbums(reopened2)).length === 1, 'and keeps the live one');
  check(otherAlbum.id !== album.id, 'the two albums were distinct records throughout');
}

// --- 32. the 10 000-entry budget with the v0.7 facets -------------------------
{
  const world = freshWorld();
  const N = 10_000;
  const fdb = makeDb(world, DB, ['catalogs', 'photos', 'thumbs', 'handles', 'styles', 'settings']);
  fdb.stores.get('settings')!.set('migration.v1', {
    done: true, at: 1, photos: 0, thumbs: 0, handles: 0, styles: 0,
    verified: true, reason: 'seeded',
  });
  fdb.stores.get('catalogs')!.set(DEFAULT_CATALOG_ID, {
    id: DEFAULT_CATALOG_ID, name: 'Library', createdAt: 1, modifiedAt: 1,
    photoCount: N, coverId: null, notes: '',
  });
  const photoStore = fdb.stores.get('photos')!;
  const benchState = structuredClone(DEFAULT_EDIT_STATE);
  benchState.exposureEv = 0.3;
  benchState.filmStockId = 'kodak-portra-400';
  const CAPTURE0 = 1_500_000_000_000;
  for (let i = 0; i < N; i++) {
    photoStore.set(`p${i}`, {
      id: `p${i}`,
      name: `IMG_${String(i).padStart(5, '0')}.raw`,
      addedAt: 1_600_000_000_000 + i * 1000,
      capturedAt: i % 5 === 0 ? null : CAPTURE0 + i * 1000,
      meta: i % 2 === 0 ? {
        ...fullMeta(i % 4 === 0 ? 'Canon' : 'Nikon', `body-${i % 7}`),
        iso: ISO_LADDER[i % ISO_LADDER.length],
        lens: `lens-${i % 9}`,
      } : null,
      width: 6000, height: 4000,
      rating: i % 6,
      flag: i % 3 === 0 ? 'pick' : i % 3 === 1 ? 'reject' : 'none',
      editState: i % 2 === 0 ? { ...benchState, exposureEv: (i % 11) / 10 } : null,
      catalogId: DEFAULT_CATALOG_ID,
      variantOf: i % 10 === 3 ? `p${i - 1}` : null,
      snapshots: [],
      keywords: i % 4 === 0 ? ['iceland', `roll-${i % 13}`] : [],
      colorLabel: i % 6,
      offline: i % 7 === 0,
      sizeBytes: 20_000_000 + i,
    });
  }
  const cat = createCatalog();
  await cat.init();
  check((await cat.count()) === N, `the facet benchmark catalog holds ${N} entries`);

  const timed = async (label: string, f: LibraryFilterV7, sort: Parameters<typeof cat.list>[0],
    desc: boolean): Promise<{ ms: number; n: number }> => {
    await cat.list(sort, desc, f);
    const t0 = performance.now();
    const rows = await cat.list(sort, desc, f);
    const ms = performance.now() - t0;
    console.log(`  ${label.padEnd(42)} ${ms.toFixed(2)} ms  (${rows.length} rows)`);
    return { ms, n: rows.length };
  };

  console.log('\n  v0.7 facets over 10 000 entries');
  const base = await timed('no facets (the pre-v0.7 fast path)', FV(), 'addedAt', true);
  const camera = await timed('camera facet', FV({ cameras: ['Canon body-0'] }), 'name', false);
  const lens = await timed('lens facet', FV({ lenses: ['lens-3'] }), 'name', false);
  const iso = await timed('ISO range facet', FV({ isoMin: 400, isoMax: 1600 }), 'addedAt', false);
  const dates = await timed('capture-date range facet', FV({
    dateFrom: CAPTURE0 + 1000 * 1000, dateTo: CAPTURE0 + 1999 * 1000,
  }), 'capturedAt', false);
  const kwAny = await timed('keyword facet (any)', FV({ keywords: ['iceland'] }), 'name', false);
  const kwAll = await timed('keyword facet (all)', FV({
    keywords: ['iceland', 'roll-3'], keywordsMode: 'all',
  }), 'name', false);
  const every = await timed('all five facets at once', FV({
    cameras: Array.from({ length: 7 }, (_v, k) => `Canon body-${k}`),
    lenses: Array.from({ length: 9 }, (_v, k) => `lens-${k}`),
    isoMin: 100, isoMax: 3200,
    dateFrom: CAPTURE0, dateTo: CAPTURE0 + 10_000_000,
    keywords: ['iceland'],
  }), 'camera', true);

  // Counts are arithmetic, not eyeballed: the fixture is fully determined.
  check(base.n === N, 'the unfaceted list still returns every entry');
  check(camera.n === 358, `the camera facet selects the 358 frames shot on body-0 (got ${camera.n})`);
  check(lens.n === 555, `lens-3 sits on the 555 even frames with i%9===3 (got ${lens.n})`);
  check(iso.n === 3333, `the ISO range selects 3333 frames (got ${iso.n})`);
  check(dates.n === 800, `the date range selects 800 frames (got ${dates.n})`);
  check(kwAny.n === 2500, `the keyword facet selects 2500 frames (got ${kwAny.n})`);
  check(kwAll.n === 192, `requiring both tags selects 192 frames (got ${kwAll.n})`);
  check(every.n === 2000, `all five facets at once select 2000 frames (got ${every.n})`);

  const worst = Math.max(base.ms, camera.ms, lens.ms, iso.ms, dates.ms, kwAny.ms, kwAll.ms, every.ms);
  check(worst < 50,
    `list/filter with the v0.7 facets stays under the 50 ms contract (worst ${worst.toFixed(2)} ms)`);
  check(every.ms < 50,
    `the worst case — all five facets plus the camera sort — is ${every.ms.toFixed(2)} ms`);
  // The fast path must not have been made slower by adding the facets: a filter
  // that carries none compiles to null and skips the test entirely.
  check(base.ms < 50, `the unfaceted path is ${base.ms.toFixed(2)} ms`);
}

// --- summary ------------------------------------------------------------------

console.log(`\nlibrary selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  const proc = (globalThis as Record<string, unknown>).process as { exitCode?: number } | undefined;
  if (proc) proc.exitCode = 1;
  throw new Error('selftest failed');
}
