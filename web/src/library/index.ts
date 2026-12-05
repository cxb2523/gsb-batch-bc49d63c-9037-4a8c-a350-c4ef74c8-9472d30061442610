// Library module — the catalog store (docs/catalog.md sections 1, 2, 4;
// docs/contracts.md section 11).
//
// This file is the Tauri seam: it assumes nothing about the platform beyond
// IndexedDB itself (no DOM), so a native build can swap createCatalog() for a
// filesystem-backed implementation behind the same CatalogStore interface.
// Thumbnail rasterization (createImageBitmap / OffscreenCanvas) lives in
// ./thumbs.ts, record validation in ./validate.ts, the one-time v1 import in
// ./migrate.ts, and the .lumiere archive format in ../bundle (imported
// lazily, so opening the app never pays for the ZIP code).
//
// Everything persistent lives in ONE database, `lumiere.v1` (see ./db.ts for
// the store layout). localStorage is used for nothing.
//
// Shape of the in-memory model: the whole photo index is loaded at init and
// kept as the authority for reads, with IndexedDB written through on every
// mutation. list() therefore never touches the database — which is what makes
// the 10 000-entry filter budget of docs/product.md finding 2 reachable.
//
// Rules this module commits to, all of them about not losing the user's work:
//
//  * remove()/deleteCatalog() delete catalog RECORDS. No source file is ever
//    touched, and neither is a file handle's file.
//  * A variant shares its parent's source FILE, never its parent's source
//    RECORD: createVariant() writes the variant its own handle row (the same
//    FileSystemFileHandle, pointing at the same bytes on disk) and its own
//    session File reference. Deleting a parent can therefore never orphan a
//    variant's pixels. The variant GROUP also survives: when a parent with
//    variants is deleted, the eldest remaining variant is promoted to parent
//    and its siblings are re-pointed at it, so nothing is silently unlinked
//    and nothing is silently deleted along with the parent.
//  * Moving or copying photos between catalogs moves the whole variant group,
//    so a variant is never separated from the frame it is a variant of.
//  * Both migrations into this database — the row-for-row copy out of
//    `photolab.v2` that the rename made necessary, and the older conversion of
//    `photolab.catalog.v1` — are verified before they are marked done, roll
//    back completely if they are not, and leave their source in place
//    (./migrate.ts).

import { DEFAULT_EDIT_STATE } from '../types';
import type {
  BundleOptions, BundleProgress, Catalog, CatalogStore, ImportBundleResult,
  LibraryFilter, PhotoEntry, Preset, RelinkResult, Snapshot, SortKey,
  StorageStatus,
} from '../types';
import {
  CATALOGS, HANDLES, ORIGINALS, PHOTOS, SETTINGS, STYLES, THUMBS,
  bulkDelete, bulkPut, getAllFrom, getAllKeysFrom, getOne, idbReq, openDb,
} from './db';
import {
  cloneEditState, cloneEntry, isDefaultEditState, sanitizeCatalogRecord,
  sanitizeEditState, sanitizePhotoRecord, sanitizeStyleRecord, toPersisted,
} from './validate';
import type { StyleRecord } from './validate';
import type { BundleCodec, BundleDeps, RestoredPhoto } from '../bundle/index';
import { ensureV1MarkerAfterCopy, runV1Migration, runV2Migration } from './migrate';
import type { CopyReport, MigrationReport } from './migrate';
// The camera label is defined once, in ./smart.ts: the camera SORT and the
// camera FACET must never disagree about what a camera is called.
import { cameraLabelOf, makeMatcher } from './smart';
import type { LibraryFilterV7 } from './smart';

export { makeThumbnail } from './thumbs';
export type { StyleRecord } from './validate';
export type { CopyReport, MigrationReport } from './migrate';

// Smart albums and the v0.7 facets (docs/catalog.md section 6) live in
// ./smart.ts and are re-exported here so the integrator has one import.
export {
  ALL_PHOTOS, SETTING_SMART_ALBUMS, cameraLabelOf, collectFacets, compileFacets,
  deleteSmartAlbum, evaluateSmartAlbum, isEmptyFilter, lensOf, listAllSmartAlbums,
  listSmartAlbums, makeMatcher, matchesFacets, pruneSmartAlbums, renameSmartAlbum,
  sanitizeFilter, sanitizeSmartAlbum, saveSmartAlbum, selectEntries,
} from './smart';
export type {
  CompiledFacets, EntryPredicate, FacetCount, FacetIndex, FilterFacets,
  LibraryFilterV7, SmartAlbum, SmartAlbumStore,
} from './smart';

/** Catalog every pre-v0.5 photograph lands in, and the app's initial catalog. */
export const DEFAULT_CATALOG_ID = 'default';
export const DEFAULT_CATALOG_NAME = 'Library';

/** settings keys owned by this module. */
export const SETTING_ACTIVE_CATALOG = 'activeCatalogId';

// Session byte cache budget. Bytes read from session Files are kept (LRU) so
// repeated develop-view opens do not re-read the dropped File; handle-backed
// reads always go to disk (the handle is the source of truth).
const BYTE_CACHE_BUDGET = 512 * 1024 * 1024;

// Minimal structural view of FileSystemFileHandle: everything is optional
// probed at runtime because handles cross the structured-clone boundary and
// non-Chromium engines lack the permission API.
interface FileHandleLike {
  getFile(): Promise<File>;
  queryPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<string>;
  requestPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<string>;
}

/**
 * Fields update() accepts. The frozen contract types the parameter as a
 * subset of PhotoEntry; colour label and keywords are accepted too because
 * LibraryHooks.labelMany and the keyword facet of docs/catalog.md section 6
 * have no other way in. See the report note on types.ts.
 */
const UPDATABLE_KEYS = new Set<string>([
  'rating', 'flag', 'editState', 'meta', 'capturedAt', 'width', 'height',
  'colorLabel', 'keywords',
]);

/**
 * Bundle module (../bundle), which owns the .lumiere archive format. It is
 * imported lazily by literal specifier so opening the catalog never pays for
 * the ZIP path, and a failure there can never stop the app from starting.
 *
 * Its `BundleDeps` is the whole contract between the two modules: this file
 * supplies catalog access, that one supplies archive knowledge, and neither
 * knows the other's storage or format detail.
 */
type BundleModule = typeof import('../bundle/index');

let installedCodec: BundleCodec | null = null;

/**
 * Install the ZIP codec used by bundle export/import. The app wires the
 * rawcore wasm exports; a Tauri build can install a native one. When nothing
 * is installed, the rawcore wasm module is used automatically.
 */
export function setBundleCodec(codec: BundleCodec | null): void {
  installedCodec = codec;
}

async function bundleModule(): Promise<BundleModule> {
  try {
    return (await import('../bundle/index')) as BundleModule;
  } catch (err) {
    throw new Error(`.lumiere bundles are unavailable: ${String(err)}`);
  }
}

async function bundleCodec(mod: BundleModule): Promise<BundleCodec> {
  if (installedCodec) return installedCodec;
  type RawcoreApi = Parameters<BundleModule['rawcoreCodec']>[0];
  let api: RawcoreApi;
  try {
    api = (await import('../wasm/rawcore.js')) as unknown as RawcoreApi;
  } catch (err) {
    throw new Error(`.lumiere bundles need the rawcore archive codec: ${String(err)}`);
  }
  if (typeof api.bundle_begin !== 'function') {
    throw new Error('.lumiere bundles need the rawcore archive codec (setBundleCodec)');
  }
  // wasm-bindgen exports the wrappers before the module is instantiated, so
  // the presence of bundle_begin proves nothing: open and drop one empty
  // session to find out whether the wasm behind it is actually live.
  try {
    api.bundle_abort(api.bundle_begin());
  } catch (err) {
    throw new Error(
      `.lumiere bundles need the rawcore archive codec: the wasm module is not ready (${String(err)})`,
    );
  }
  installedCodec = mod.rawcoreCodec(api); // cached only once it has proven usable
  return installedCodec;
}

/**
 * Store internals outside the frozen contract. Deliberately tiny: the bundle
 * module talks to the store through BundleDeps, not through this.
 */
export interface CatalogInternals {
  /** What the last init() did about the v1 database; null before init(). */
  migration(): MigrationReport | null;
  /** What the last init() did about `photolab.v2`; null before init(). */
  copy(): CopyReport | null;
}

export interface CatalogStoreEx extends CatalogStore {
  internals: CatalogInternals;
}

// One collator, reused: String.localeCompare with options builds a fresh
// collator on every call, which dominated the 10 000-entry name sort
// (measured 18.9 ms -> 4.1 ms for the same comparison).
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function nameCompare(a: string, b: string): number {
  return COLLATOR.compare(a, b);
}

/**
 * Sort with sensible null ordering: entries missing the sort value
 * (capturedAt null, no camera meta) go last in BOTH directions, so flipping
 * the order never buries known values under unknown ones.
 */
function compareEntries(a: PhotoEntry, b: PhotoEntry, key: SortKey, desc: boolean): number {
  let cmp = 0;
  let aNull = false;
  let bNull = false;
  switch (key) {
    case 'addedAt':
      cmp = a.addedAt - b.addedAt;
      break;
    case 'rating':
      cmp = a.rating - b.rating;
      break;
    case 'name':
      cmp = nameCompare(a.name, b.name);
      break;
    case 'capturedAt':
      aNull = a.capturedAt === null;
      bNull = b.capturedAt === null;
      if (!aNull && !bNull) cmp = (a.capturedAt as number) - (b.capturedAt as number);
      break;
    case 'camera': {
      const ca = cameraLabelOf(a);
      const cb = cameraLabelOf(b);
      aNull = ca === null;
      bNull = cb === null;
      if (!aNull && !bNull) cmp = nameCompare(ca as string, cb as string);
      break;
    }
  }
  if (aNull !== bNull) return aNull ? 1 : -1;
  if (cmp !== 0) return desc ? -cmp : cmp;
  const tie = nameCompare(a.name, b.name);
  if (tie !== 0) return tie;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function dedupKey(catalogId: string, name: string, size: number): string {
  return `${catalogId}\u0000${name}\u0000${size}`;
}

/** Copy a settings value; primitives pass through, uncloneable values do not. */
function jsonSafeClone(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  try {
    return structuredClone(v);
  } catch {
    return undefined; // not persistable: treated as unset rather than corrupt
  }
}

export function createCatalog(): CatalogStoreEx {
  // In-memory model: loaded once at init, kept in sync on every mutation.
  // list()/get() serve from here; IndexedDB is write-through.
  const photos = new Map<string, PhotoEntry>();
  const sizes = new Map<string, number>();            // id -> source byte size
  const dedup = new Map<string, string>();            // catalog+name+size -> id
  const byCatalog = new Map<string, Set<string>>();   // catalogId -> photo ids
  const children = new Map<string, Set<string>>();    // parent id -> variant ids
  const edited = new Set<string>();                   // ids whose state ≠ default
  const catalogs = new Map<string, Catalog>();
  const styles = new Map<string, StyleRecord>();
  const settings = new Map<string, unknown>();
  const sessionFiles = new Map<string, File>();       // dropped Files, no handle
  const byteCache = new Map<string, Uint8Array>();    // LRU (insertion = age)
  let byteCacheTotal = 0;
  const handleCache = new Map<string, FileHandleLike>();
  const memThumbs = new Map<string, Blob>();          // fallback without IndexedDB
  // RAW bytes of bundle-restored photographs when IndexedDB is unavailable or
  // over quota; the persisted copy lives in the ORIGINALS store.
  const memOriginals = new Map<string, Uint8Array>();
  let activeId = DEFAULT_CATALOG_ID;
  let migrationReport: MigrationReport | null = null;
  let copyReport: CopyReport | null = null;

  // Decoded-thumbnail cache in front of IndexedDB: a grid scroll or a repeated
  // catalog-change refresh would otherwise re-read every blob from disk. Blobs
  // are ~30 KB at 512 px, so 400 entries is roughly 12 MB.
  const THUMB_CACHE_MAX = 400;
  const thumbCache = new Map<string, Blob>();
  function cacheThumb(id: string, blob: Blob): void {
    thumbCache.delete(id);
    thumbCache.set(id, blob);
    while (thumbCache.size > THUMB_CACHE_MAX) {
      const oldest = thumbCache.keys().next();
      if (oldest.done) break;
      thumbCache.delete(oldest.value);
    }
  }
  const listeners = new Set<() => void>();

  let db: IDBDatabase | null = null;
  let initPromise: Promise<void> | null = null;
  let notifyQueued = false;
  let warned = false;

  function warnOnce(msg: string, err?: unknown): void {
    if (warned) return;
    warned = true;
    console.warn(`lumiere catalog: ${msg}`, err ?? '');
  }

  function emitChange(): void {
    if (notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      for (const cb of [...listeners]) {
        try {
          cb();
        } catch (err) {
          warnOnce('onChange listener threw', err);
        }
      }
    });
  }

  // -- persistence helpers ---------------------------------------------------

  async function put(store: string, key: IDBValidKey, value: unknown): Promise<void> {
    if (!db) return;
    try {
      await bulkPut(db, store, [{ key, value }]);
    } catch (err) {
      warnOnce(`failed to write ${store}`, err);
    }
  }

  async function del(store: string, keys: string[]): Promise<void> {
    if (!db || keys.length === 0) return;
    try {
      await bulkDelete(db, store, keys);
    } catch (err) {
      warnOnce(`failed to delete from ${store}`, err);
    }
  }

  async function persistPhoto(e: PhotoEntry): Promise<void> {
    await put(PHOTOS, e.id, toPersisted(e, sizes.get(e.id) ?? -1));
  }

  async function persistPhotos(list: PhotoEntry[]): Promise<void> {
    if (!db || list.length === 0) return;
    try {
      await bulkPut(db, PHOTOS, list.map((e) => ({
        key: e.id, value: toPersisted(e, sizes.get(e.id) ?? -1),
      })));
    } catch (err) {
      warnOnce('failed to write photos', err);
    }
  }

  async function persistCatalog(c: Catalog): Promise<void> {
    await put(CATALOGS, c.id, { ...c });
  }

  async function persistSetting(key: string, value: unknown): Promise<void> {
    await put(SETTINGS, key, value);
  }

  // -- index bookkeeping -----------------------------------------------------

  function indexPhoto(e: PhotoEntry, size: number, claimDedup: boolean): void {
    photos.set(e.id, e);
    sizes.set(e.id, size);
    let set = byCatalog.get(e.catalogId);
    if (!set) {
      set = new Set();
      byCatalog.set(e.catalogId, set);
    }
    set.add(e.id);
    if (claimDedup && size >= 0) {
      const k = dedupKey(e.catalogId, e.name, size);
      if (!dedup.has(k)) dedup.set(k, e.id);
    }
    if (e.variantOf !== null) {
      let kids = children.get(e.variantOf);
      if (!kids) {
        kids = new Set();
        children.set(e.variantOf, kids);
      }
      kids.add(e.id);
    }
    if (!isDefaultEditState(e.editState)) edited.add(e.id);
  }

  function unindexPhoto(e: PhotoEntry): void {
    photos.delete(e.id);
    const size = sizes.get(e.id) ?? -1;
    sizes.delete(e.id);
    byCatalog.get(e.catalogId)?.delete(e.id);
    const k = dedupKey(e.catalogId, e.name, size);
    if (dedup.get(k) === e.id) dedup.delete(k);
    if (e.variantOf !== null) children.get(e.variantOf)?.delete(e.id);
    children.delete(e.id);
    edited.delete(e.id);
  }

  function refreshEdited(e: PhotoEntry): void {
    if (isDefaultEditState(e.editState)) edited.delete(e.id);
    else edited.add(e.id);
  }

  function recountCatalog(id: string): void {
    const c = catalogs.get(id);
    if (!c) return;
    c.photoCount = byCatalog.get(id)?.size ?? 0;
    if (c.coverId !== null && !photos.has(c.coverId)) c.coverId = null;
    if (c.coverId === null) {
      const first = byCatalog.get(id)?.values().next();
      c.coverId = first && !first.done ? first.value : null;
    }
  }

  async function touchCatalog(id: string): Promise<void> {
    const c = catalogs.get(id);
    if (!c) return;
    recountCatalog(id);
    c.modifiedAt = Date.now();
    await persistCatalog(c);
  }

  function newCatalogRecord(name: string, id?: string): Catalog {
    const now = Date.now();
    return {
      id: id ?? crypto.randomUUID(),
      name,
      createdAt: now,
      modifiedAt: now,
      photoCount: 0,
      coverId: null,
      notes: '',
    };
  }

  // -- init ------------------------------------------------------------------

  async function loadAll(): Promise<void> {
    if (!db) return;
    const [catRows, photoRows, handleKeys, styleRows, settingKeys, settingValues] =
      await Promise.all([
        getAllFrom(db, CATALOGS),
        getAllFrom(db, PHOTOS),
        getAllKeysFrom(db, HANDLES),
        getAllFrom(db, STYLES),
        getAllKeysFrom(db, SETTINGS),
        getAllFrom(db, SETTINGS),
      ]);

    let sawCorrupt = false;
    for (const raw of catRows) {
      const c = sanitizeCatalogRecord(raw);
      if (!c) {
        sawCorrupt = true;
        continue;
      }
      catalogs.set(c.id, c);
      if (!byCatalog.has(c.id)) byCatalog.set(c.id, new Set());
    }
    const handleIds = new Set(handleKeys.map((k) => String(k)));
    for (const raw of photoRows) {
      const s = sanitizePhotoRecord(raw, DEFAULT_CATALOG_ID);
      if (!s) {
        sawCorrupt = true;
        continue;
      }
      s.entry.hasHandle = handleIds.has(s.entry.id);
      indexPhoto(s.entry, s.size, true);
    }
    for (const raw of styleRows) {
      const st = sanitizeStyleRecord(raw);
      if (!st) {
        sawCorrupt = true;
        continue;
      }
      styles.set(st.id, st);
    }
    for (let i = 0; i < Math.min(settingKeys.length, settingValues.length); i++) {
      settings.set(String(settingKeys[i]), settingValues[i]);
    }
    if (sawCorrupt) warnOnce('skipped corrupt catalog records; the rest loaded');

    // A photo whose catalog record vanished would be invisible forever: adopt
    // it into the default catalog rather than losing it.
    const orphans: PhotoEntry[] = [];
    for (const e of photos.values()) {
      if (!catalogs.has(e.catalogId)) orphans.push(e);
    }
    if (orphans.length > 0) {
      ensureDefaultCatalog();
      for (const e of orphans) {
        byCatalog.get(e.catalogId)?.delete(e.id);
        e.catalogId = DEFAULT_CATALOG_ID;
        byCatalog.get(DEFAULT_CATALOG_ID)!.add(e.id);
      }
      warnOnce(`adopted ${orphans.length} photo(s) whose catalog record was missing`);
      await persistPhotos(orphans);
    }
  }

  function ensureDefaultCatalog(): Catalog {
    let c = catalogs.get(DEFAULT_CATALOG_ID);
    if (!c) {
      c = newCatalogRecord(DEFAULT_CATALOG_NAME, DEFAULT_CATALOG_ID);
      catalogs.set(c.id, c);
      if (!byCatalog.has(c.id)) byCatalog.set(c.id, new Set());
    }
    return c;
  }

  async function doInit(): Promise<void> {
    db = await openDb(warnOnce);
    if (db) {
      // Newest source first: `photolab.v2` is this database under its former
      // name and already holds whatever IT once imported from
      // `photolab.catalog.v1`, plus every edit made since. Copying it also
      // brings its `migration.v1` marker, which is what stops the older
      // migration below from importing the same photographs a second time.
      try {
        copyReport = await runV2Migration(db, { now: Date.now(), onWarn: warnOnce });
        if (copyReport.sourceHadContent) {
          await ensureV1MarkerAfterCopy(db, Date.now(), warnOnce);
        }
      } catch (err) {
        // Best-effort by construction; the old database is untouched either way.
        warnOnce('the copy from the previous database failed; it is untouched', err);
      }
      try {
        migrationReport = await runV1Migration(db, {
          defaultCatalogId: DEFAULT_CATALOG_ID,
          defaultCatalogName: DEFAULT_CATALOG_NAME,
          now: Date.now(),
          onWarn: warnOnce,
        });
      } catch (err) {
        // Migration is best-effort by construction; v1 is untouched either way.
        warnOnce('v1 migration failed; the old catalog is untouched', err);
      }
      try {
        await loadAll();
      } catch (err) {
        photos.clear();
        sizes.clear();
        dedup.clear();
        byCatalog.clear();
        children.clear();
        edited.clear();
        catalogs.clear();
        styles.clear();
        settings.clear();
        warnOnce('catalog load failed; starting fresh', err);
      }
    }

    // Always exactly one active catalog, even on a first run or after a wipe.
    if (catalogs.size === 0) {
      const c = ensureDefaultCatalog();
      recountCatalog(c.id);
      await persistCatalog(c);
    }
    const stored = settings.get(SETTING_ACTIVE_CATALOG);
    activeId = typeof stored === 'string' && catalogs.has(stored)
      ? stored : (catalogs.has(DEFAULT_CATALOG_ID)
        ? DEFAULT_CATALOG_ID : catalogs.keys().next().value as string);
    if (settings.get(SETTING_ACTIVE_CATALOG) !== activeId) {
      settings.set(SETTING_ACTIVE_CATALOG, activeId);
      await persistSetting(SETTING_ACTIVE_CATALOG, activeId);
    }
    for (const id of catalogs.keys()) recountCatalog(id);
  }

  function ensureInit(): Promise<void> {
    if (!initPromise) {
      initPromise = doInit().catch((err) => {
        warnOnce('catalog init failed; starting fresh', err);
        if (catalogs.size === 0) ensureDefaultCatalog();
      });
    }
    return initPromise;
  }

  // -- source bytes ----------------------------------------------------------

  async function persistHandle(id: string, h: FileHandleLike): Promise<void> {
    handleCache.set(id, h);
    await put(HANDLES, id, h);
  }

  async function loadHandle(id: string): Promise<FileHandleLike | null> {
    const cached = handleCache.get(id);
    if (cached) return cached;
    if (!db) return null;
    try {
      const st = db.transaction(HANDLES, 'readonly').objectStore(HANDLES);
      const v = await idbReq(st.get(id));
      if (v && typeof (v as FileHandleLike).getFile === 'function') {
        const h = v as FileHandleLike;
        handleCache.set(id, h);
        return h;
      }
    } catch (err) {
      warnOnce('failed to load file handle', err);
    }
    return null;
  }

  function cacheEvict(id: string): void {
    const prev = byteCache.get(id);
    if (prev) {
      byteCacheTotal -= prev.byteLength;
      byteCache.delete(id);
    }
  }

  function cachePut(id: string, bytes: Uint8Array): void {
    cacheEvict(id);
    if (bytes.byteLength > BYTE_CACHE_BUDGET) return; // bigger than the budget: serve uncached
    byteCache.set(id, bytes);
    byteCacheTotal += bytes.byteLength;
    while (byteCacheTotal > BYTE_CACHE_BUDGET && byteCache.size > 1) {
      const oldest = byteCache.keys().next().value as string;
      if (oldest === id) break;
      cacheEvict(oldest);
    }
  }

  async function handleBytes(id: string): Promise<Uint8Array | null> {
    const h = await loadHandle(id);
    if (!h) return null;
    try {
      let perm = 'granted';
      if (typeof h.queryPermission === 'function') {
        perm = await h.queryPermission({ mode: 'read' });
      }
      if (perm !== 'granted' && typeof h.requestPermission === 'function') {
        perm = await h.requestPermission({ mode: 'read' });
      }
      if (perm !== 'granted') return null;
      const f = await h.getFile();
      return new Uint8Array(await f.arrayBuffer());
    } catch {
      return null; // permission denied, file moved/deleted: source offline
    }
  }

  async function sessionBytes(id: string): Promise<Uint8Array | null> {
    const cached = byteCache.get(id);
    if (cached) {
      byteCache.delete(id); // LRU refresh
      byteCache.set(id, cached);
      return cached;
    }
    const f = sessionFiles.get(id);
    if (!f) return null; // cache evicted and no File ref: source offline
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      cachePut(id, bytes);
      return bytes;
    } catch {
      return null; // underlying file changed/removed since the drop
    }
  }

  async function readBytes(id: string): Promise<Uint8Array | null> {
    const e = photos.get(id);
    if (!e) return null;
    if (e.hasHandle) {
      const b = await handleBytes(id);
      if (b) return b;
      // A handle-backed photo can still have session bytes: a variant, or a
      // re-drop of the same file after a permission refusal.
      const sb = await sessionBytes(id);
      if (sb) return sb;
      return storedOriginal(id);
    }
    // `await`, not the bare promise: an unawaited one is always truthy, which
    // made both of these branches return null instead of falling through to the
    // bytes in the database — the only copy a bundle-restored photograph has.
    const sb = await sessionBytes(id);
    if (sb) return sb;
    // Restored from a bundle that carried its originals: there is no file on
    // disk to point a handle at, so the bytes live in the database.
    return storedOriginal(id);
  }

  /** RAW bytes kept for a photograph restored from a bundle (see db.ORIGINALS). */
  async function storedOriginal(id: string): Promise<Uint8Array | null> {
    if (!db) return memOriginals.get(id) ?? null;
    try {
      const v = await getOne(db, ORIGINALS, id);
      if (v instanceof Uint8Array) return v;
      if (v instanceof ArrayBuffer) return new Uint8Array(v);
      return null;
    } catch (err) {
      warnOnce('failed to read a stored original', err);
      return memOriginals.get(id) ?? null;
    }
  }

  async function putStoredOriginal(id: string, bytes: Uint8Array): Promise<void> {
    if (!db) { memOriginals.set(id, bytes); return; }
    try {
      // bulkPut directly, not put(): put() swallows write failures, and a
      // quota failure here must be caught so the bytes stay in memory.
      await bulkPut(db, ORIGINALS, [{ key: id, value: bytes }]);
    } catch (err) {
      // Quota is the realistic failure. Keep the bytes for this session and
      // let the entry report itself offline after a reload rather than
      // pretending the import succeeded in full.
      warnOnce('failed to persist an imported original (quota?)', err);
      memOriginals.set(id, bytes);
    }
  }

  async function markOffline(id: string, offline: boolean): Promise<void> {
    const e = photos.get(id);
    if (!e || e.offline === offline) return;
    e.offline = offline;
    await persistPhoto(e);
    emitChange();
  }

  // -- photo creation --------------------------------------------------------

  /**
   * `catalogId` is passed in rather than read from the live active catalog:
   * an import awaits per file, so a catalog switch part-way through would
   * otherwise scatter the remaining photographs into whichever catalog the
   * user happened to select. Every import binds its destination once.
   */
  function newEntry(
    name: string, size: number, hasHandle: boolean, catalogId: string,
  ): PhotoEntry {
    const e: PhotoEntry = {
      id: crypto.randomUUID(),
      name,
      addedAt: Date.now(),
      capturedAt: null,
      meta: null,
      width: 0,
      height: 0,
      rating: 0,
      flag: 'none',
      editState: null,
      hasHandle,
      catalogId,
      variantOf: null,
      snapshots: [],
      keywords: [],
      colorLabel: 0,
      offline: false,
    };
    indexPhoto(e, size, true);
    return e;
  }

  /** Every id in the variant groups the given ids belong to, deduplicated. */
  function expandGroups(ids: string[]): string[] {
    const out = new Set<string>();
    for (const id of ids) {
      const e = photos.get(id);
      if (!e) continue;
      const rootId = e.variantOf ?? e.id;
      if (photos.has(rootId)) out.add(rootId);
      else out.add(e.id);
      for (const kid of children.get(rootId) ?? []) {
        if (photos.has(kid)) out.add(kid);
      }
    }
    return [...out];
  }

  /**
   * Copy photos into another catalog: new ids, the same source file (its own
   * handle row and session File reference), thumbnails copied, variant links
   * remapped inside the copied set.
   */
  async function copyPhotos(
    ids: string[], toCatalogId: string, withEdits: boolean,
  ): Promise<PhotoEntry[]> {
    const idMap = new Map<string, string>();
    const created: PhotoEntry[] = [];
    const now = Date.now();
    for (const id of ids) {
      if (photos.has(id)) idMap.set(id, crypto.randomUUID());
    }
    for (const id of ids) {
      const src = photos.get(id);
      if (!src) continue;
      const copy = cloneEntry(src);
      copy.id = idMap.get(id)!;
      copy.catalogId = toCatalogId;
      copy.addedAt = now;
      copy.variantOf = src.variantOf !== null ? (idMap.get(src.variantOf) ?? null) : null;
      if (!withEdits) {
        copy.editState = null;
        copy.snapshots = [];
      }
      indexPhoto(copy, sizes.get(id) ?? -1, true);
      created.push(copy);
      // Source access travels with the copy: its own handle row over the same
      // file, and the same session File object when there is no handle.
      const f = sessionFiles.get(id);
      if (f) sessionFiles.set(copy.id, f);
      if (src.hasHandle) {
        const h = await loadHandle(id);
        if (h) await persistHandle(copy.id, h);
        else copy.hasHandle = false;
      }
      const thumb = await readThumb(id);
      if (thumb) {
        cacheThumb(copy.id, thumb);
        if (db) await put(THUMBS, copy.id, thumb);
        else memThumbs.set(copy.id, thumb);
      }
    }
    await persistPhotos(created);
    return created;
  }

  async function readThumb(id: string): Promise<Blob | null> {
    const hit = thumbCache.get(id);
    if (hit) return hit;
    if (db) {
      try {
        const st = db.transaction(THUMBS, 'readonly').objectStore(THUMBS);
        const v = await idbReq(st.get(id));
        if (v instanceof Blob) return v;
      } catch (err) {
        warnOnce('failed to read thumbnail', err);
      }
    }
    return memThumbs.get(id) ?? null;
  }

  /** Delete photo records (never source files) and everything keyed by them. */
  async function deletePhotoRecords(ids: string[]): Promise<void> {
    for (const id of ids) {
      const e = photos.get(id);
      if (!e) continue;
      unindexPhoto(e);
      sessionFiles.delete(id);
      cacheEvict(id);
      handleCache.delete(id);
      memThumbs.delete(id);
      thumbCache.delete(id);
      memOriginals.delete(id);
    }
    await del(PHOTOS, ids);
    await del(THUMBS, ids);
    await del(HANDLES, ids);
    await del(ORIGINALS, ids);
  }

  // -- filtering -------------------------------------------------------------

  /**
   * Everything ../bundle needs from the catalog, and nothing else. Built per
   * call so it always sees the live index.
   */
  function bundleDeps(codec: BundleCodec): BundleDeps {
    return {
      codec,

      async getCatalog(id: string): Promise<Catalog | null> {
        const c = catalogs.get(id);
        return c ? { ...c } : null;
      },
      async listPhotos(catalogId: string): Promise<PhotoEntry[]> {
        const ids = byCatalog.get(catalogId);
        if (!ids) return [];
        const out: PhotoEntry[] = [];
        for (const id of ids) {
          const e = photos.get(id);
          if (e) out.push(cloneEntry(e));
        }
        return out;
      },
      async photoSize(id: string): Promise<number | null> {
        const n = sizes.get(id);
        return n === undefined || n < 0 ? null : n;
      },
      getThumbnail(id: string): Promise<Blob | null> {
        return store.getThumbnail(id);
      },
      getFileBytes(id: string): Promise<Uint8Array | null> {
        return store.getFileBytes(id);
      },
      listStyles(): Promise<Preset[]> {
        return store.listStyles();
      },

      createCatalog(name: string): Promise<Catalog> {
        return store.createCatalog(name);
      },
      async updateCatalog(
        id: string,
        patch: Partial<Pick<Catalog, 'notes' | 'coverId' | 'createdAt' | 'modifiedAt'>>,
      ): Promise<void> {
        const c = catalogs.get(id);
        if (!c) return;
        if (typeof patch.notes === 'string') c.notes = patch.notes;
        if (patch.coverId !== undefined) c.coverId = patch.coverId;
        if (typeof patch.createdAt === 'number') c.createdAt = patch.createdAt;
        c.modifiedAt = typeof patch.modifiedAt === 'number' ? patch.modifiedAt : Date.now();
        await persistCatalog(c);
      },
      deleteCatalog(id: string): Promise<void> {
        return store.deleteCatalog(id);
      },
      /**
       * Restore one photograph from an archive. The original bytes (when the
       * bundle carried them) become this session's source; without them the
       * entry is marked offline and waits for a relink, which is exactly what
       * "moved the catalog, left the RAWs on the NAS" looks like.
       */
      async putPhoto(photo: RestoredPhoto): Promise<void> {
        const e = cloneEntry(photo.entry);
        if (!catalogs.has(e.catalogId)) e.catalogId = activeId;
        e.editState = sanitizeEditState(e.editState);
        e.hasHandle = false;
        e.offline = photo.original === null;
        const prev = photos.get(e.id);
        if (prev) unindexPhoto(prev);
        const size = photo.sizeBytes ?? (photo.original ? photo.original.bytes.length : -1);
        indexPhoto(e, size, true);
        if (photo.original) {
          // Persist the bytes: a bundle-restored photograph has no file on
          // disk, so keeping them only in the session would make the import
          // unopenable after a reload while still claiming to be online.
          sessionFiles.set(e.id, new File(
            [photo.original.bytes as unknown as BlobPart], photo.original.name,
          ));
          await putStoredOriginal(e.id, photo.original.bytes);
        }
        if (photo.thumb && photo.thumb.length > 0) {
          const blob = new Blob([photo.thumb as unknown as BlobPart], { type: 'image/jpeg' });
          cacheThumb(e.id, blob);
          if (db) await put(THUMBS, e.id, blob);
          else memThumbs.set(e.id, blob);
        }
        await persistPhoto(e);
        recountCatalog(e.catalogId);
      },
      saveStyle(style: Preset): Promise<void> {
        return store.saveStyle(style);
      },
      deleteStyle(id: string): Promise<void> {
        return store.deleteStyle(id);
      },
      newId(): string {
        return crypto.randomUUID();
      },

      async listOffline(catalogId: string): Promise<PhotoEntry[]> {
        const ids = byCatalog.get(catalogId);
        if (!ids) return [];
        const out: PhotoEntry[] = [];
        for (const id of ids) {
          const e = photos.get(id);
          if (e && e.offline) out.push(cloneEntry(e));
        }
        return out;
      },
      async relinkPhoto(id: string, handle: unknown, sizeBytes: number): Promise<void> {
        const e = photos.get(id);
        const h = handle as FileHandleLike | null;
        if (!e || !h || typeof h.getFile !== 'function') return;
        await persistHandle(id, h);
        // The re-found file is the source of truth for size and dedup now.
        const oldKey = dedupKey(e.catalogId, e.name, sizes.get(id) ?? -1);
        if (dedup.get(oldKey) === id) dedup.delete(oldKey);
        sizes.set(id, sizeBytes);
        const key = dedupKey(e.catalogId, e.name, sizeBytes);
        if (!dedup.has(key)) dedup.set(key, id);
        e.hasHandle = true;
        e.offline = false;
        sessionFiles.delete(id);
        cacheEvict(id);
        await persistPhoto(e);
        emitChange();
      },
    };
  }

  const store: CatalogStoreEx = {
    init(): Promise<void> {
      return ensureInit();
    },

    // -- catalogs ------------------------------------------------------------

    async listCatalogs(): Promise<Catalog[]> {
      await ensureInit();
      return [...catalogs.values()]
        .map((c) => ({ ...c }))
        .sort((a, b) => nameCompare(a.name, b.name) || (a.createdAt - b.createdAt));
    },

    activeCatalogId(): string {
      return activeId;
    },

    async setActiveCatalog(id: string): Promise<void> {
      await ensureInit();
      if (!catalogs.has(id) || id === activeId) return;
      activeId = id;
      settings.set(SETTING_ACTIVE_CATALOG, id);
      await persistSetting(SETTING_ACTIVE_CATALOG, id);
      emitChange();
    },

    async createCatalog(name: string): Promise<Catalog> {
      await ensureInit();
      const c = newCatalogRecord(name.trim() === '' ? 'Untitled catalog' : name.trim());
      catalogs.set(c.id, c);
      byCatalog.set(c.id, new Set());
      await persistCatalog(c);
      emitChange();
      return { ...c };
    },

    async renameCatalog(id: string, name: string): Promise<void> {
      await ensureInit();
      const c = catalogs.get(id);
      const next = name.trim();
      if (!c || next === '' || c.name === next) return;
      c.name = next;
      c.modifiedAt = Date.now();
      await persistCatalog(c);
      emitChange();
    },

    async duplicateCatalog(id: string, name: string, withEdits: boolean): Promise<Catalog> {
      await ensureInit();
      const src = catalogs.get(id);
      if (!src) throw new Error(`no such catalog: ${id}`);
      const c = newCatalogRecord(name.trim() === '' ? `${src.name} copy` : name.trim());
      c.notes = src.notes;
      catalogs.set(c.id, c);
      byCatalog.set(c.id, new Set());
      // Persist the catalog record BEFORE its photographs. If the two writes
      // are interrupted between them, the alternative order leaves rows whose
      // catalogId names a catalog that was never stored, and the next open
      // re-homes them into the default catalog silently. An empty catalog left
      // behind by an interrupted duplicate is visible and harmless.
      await persistCatalog(c);
      const ids = [...(byCatalog.get(id) ?? [])];
      // Ratings, flags, labels and keywords are the catalog's structure and
      // always come along; withEdits decides only about develop states and
      // snapshots ("duplicate structure only" of docs/catalog.md section 2).
      await copyPhotos(ids, c.id, withEdits);
      recountCatalog(c.id);
      await persistCatalog(c);
      emitChange();
      return { ...c };
    },

    /** Deletes catalog records only. Source files are never touched. */
    async deleteCatalog(id: string): Promise<void> {
      await ensureInit();
      if (!catalogs.has(id)) return;
      const ids = [...(byCatalog.get(id) ?? [])];
      await deletePhotoRecords(ids);
      catalogs.delete(id);
      byCatalog.delete(id);
      await del(CATALOGS, [id]);
      if (catalogs.size === 0) {
        const c = ensureDefaultCatalog();
        await persistCatalog(c);
      }
      if (activeId === id) {
        activeId = catalogs.has(DEFAULT_CATALOG_ID)
          ? DEFAULT_CATALOG_ID : (catalogs.keys().next().value as string);
        settings.set(SETTING_ACTIVE_CATALOG, activeId);
        await persistSetting(SETTING_ACTIVE_CATALOG, activeId);
      }
      emitChange();
    },

    async movePhotos(ids: string[], toCatalogId: string, copy: boolean): Promise<void> {
      await ensureInit();
      if (!catalogs.has(toCatalogId)) return;
      // A variant is never separated from the frame it is a variant of.
      const group = expandGroups(ids);
      if (group.length === 0) return;
      const touched = new Set<string>([toCatalogId]);
      if (copy) {
        await copyPhotos(group, toCatalogId, true);
      } else {
        const moved: PhotoEntry[] = [];
        for (const id of group) {
          const e = photos.get(id);
          if (!e || e.catalogId === toCatalogId) continue;
          touched.add(e.catalogId);
          const size = sizes.get(id) ?? -1;
          const oldKey = dedupKey(e.catalogId, e.name, size);
          if (dedup.get(oldKey) === id) dedup.delete(oldKey);
          byCatalog.get(e.catalogId)?.delete(id);
          e.catalogId = toCatalogId;
          let set = byCatalog.get(toCatalogId);
          if (!set) {
            set = new Set();
            byCatalog.set(toCatalogId, set);
          }
          set.add(id);
          if (size >= 0) {
            const k = dedupKey(toCatalogId, e.name, size);
            if (!dedup.has(k)) dedup.set(k, id);
          }
          moved.push(e);
        }
        await persistPhotos(moved);
      }
      for (const cid of touched) await touchCatalog(cid);
      emitChange();
    },

    // -- variants and snapshots ----------------------------------------------

    async createVariant(id: string, fromDefault: boolean): Promise<PhotoEntry> {
      await ensureInit();
      const src = photos.get(id);
      if (!src) throw new Error(`no such photo: ${id}`);
      // Variants of a variant join the same group rather than nesting.
      const rootId = src.variantOf !== null && photos.has(src.variantOf) ? src.variantOf : src.id;
      const v = cloneEntry(src);
      v.id = crypto.randomUUID();
      v.addedAt = Date.now();
      v.variantOf = rootId;
      v.snapshots = [];
      v.editState = fromDefault ? null : (src.editState ? cloneEditState(src.editState) : null);
      // Same source file, its own record of it: the parent may be deleted.
      indexPhoto(v, sizes.get(id) ?? -1, false);
      const f = sessionFiles.get(id);
      if (f) sessionFiles.set(v.id, f);
      if (src.hasHandle) {
        const h = await loadHandle(id);
        if (h) await persistHandle(v.id, h);
        else v.hasHandle = false;
      }
      const thumb = await readThumb(id);
      if (thumb) {
        cacheThumb(v.id, thumb);
        if (db) await put(THUMBS, v.id, thumb);
        else memThumbs.set(v.id, thumb);
      }
      await persistPhoto(v);
      await touchCatalog(v.catalogId);
      emitChange();
      return cloneEntry(v);
    },

    async saveSnapshot(id: string, name: string): Promise<Snapshot> {
      await ensureInit();
      const e = photos.get(id);
      if (!e) throw new Error(`no such photo: ${id}`);
      const snap: Snapshot = {
        id: crypto.randomUUID(),
        name: name.trim() === '' ? 'Snapshot' : name.trim(),
        createdAt: Date.now(),
        state: cloneEditState(e.editState ?? DEFAULT_EDIT_STATE),
      };
      e.snapshots = [...e.snapshots, snap];
      await persistPhoto(e);
      emitChange();
      return { ...snap, state: cloneEditState(snap.state) };
    },

    async deleteSnapshot(id: string, snapshotId: string): Promise<void> {
      await ensureInit();
      const e = photos.get(id);
      if (!e) return;
      const next = e.snapshots.filter((s) => s.id !== snapshotId);
      if (next.length === e.snapshots.length) return;
      e.snapshots = next;
      await persistPhoto(e);
      emitChange();
    },

    // -- styles --------------------------------------------------------------

    async listStyles(): Promise<Preset[]> {
      await ensureInit();
      return [...styles.values()]
        .sort((a, b) => (a.createdAt - b.createdAt) || nameCompare(a.name, b.name))
        .map((s) => ({
          id: s.id, name: s.name, builtin: s.builtin, state: cloneEditState(s.state),
        }));
    },

    async saveStyle(p: Preset): Promise<void> {
      await ensureInit();
      const prev = styles.get(p.id);
      const rec = sanitizeStyleRecord({
        ...p,
        folder: (p as Preset & { folder?: unknown }).folder,
        createdAt: prev?.createdAt ?? Date.now(),
      });
      if (!rec) return; // unusable style: never persist half a look
      styles.set(rec.id, rec);
      await put(STYLES, rec.id, rec);
      emitChange();
    },

    async deleteStyle(id: string): Promise<void> {
      await ensureInit();
      if (!styles.delete(id)) return;
      await del(STYLES, [id]);
      emitChange();
    },

    // -- settings ------------------------------------------------------------

    async getSetting<T>(key: string, fallback: T): Promise<T> {
      await ensureInit();
      const v = settings.get(key);
      // By value: a caller mutating a returned object must not edit the store.
      return v === undefined ? fallback : (jsonSafeClone(v) as T);
    },

    async setSetting(key: string, value: unknown): Promise<void> {
      await ensureInit();
      settings.set(key, jsonSafeClone(value));
      if (key === SETTING_ACTIVE_CATALOG && typeof value === 'string' && catalogs.has(value)) {
        activeId = value;
      }
      await persistSetting(key, value);
      emitChange();
    },

    // -- portability (../bundle owns the archive format) ---------------------

    async exportBundle(
      catalogId: string, opts: BundleOptions, onProgress?: (p: BundleProgress) => void,
    ): Promise<Blob> {
      await ensureInit();
      const mod = await bundleModule();
      const bytes = await mod.exportBundle(
        bundleDeps(await bundleCodec(mod)), catalogId, opts, onProgress,
      );
      return new Blob([bytes as unknown as BlobPart], { type: 'application/zip' });
    },

    async importBundle(
      data: Uint8Array, onProgress?: (p: BundleProgress) => void,
    ): Promise<ImportBundleResult> {
      await ensureInit();
      const mod = await bundleModule();
      const result = await mod.importBundle(
        bundleDeps(await bundleCodec(mod)), data, onProgress,
      );
      emitChange();
      return result;
    },

    /** Re-attach offline photos by filename and size against a chosen directory. */
    async relink(catalogId: string, dirHandle: unknown): Promise<RelinkResult> {
      await ensureInit();
      const mod = await bundleModule();
      const result = await mod.relinkDirectory(
        bundleDeps(await bundleCodec(mod)), catalogId, dirHandle,
      );
      emitChange();
      return result;
    },

    // -- storage -------------------------------------------------------------

    async storageStatus(): Promise<StorageStatus> {
      const nav = (globalThis as { navigator?: { storage?: {
        persisted?: () => Promise<boolean>;
        estimate?: () => Promise<{ usage?: number; quota?: number }>;
      } } }).navigator;
      const st = nav?.storage;
      let persisted = false;
      let usageBytes = 0;
      let quotaBytes = 0;
      try {
        if (typeof st?.persisted === 'function') persisted = await st.persisted();
      } catch {
        persisted = false; // unsupported or denied: report the safe answer
      }
      try {
        if (typeof st?.estimate === 'function') {
          const est = await st.estimate();
          usageBytes = typeof est.usage === 'number' ? est.usage : 0;
          quotaBytes = typeof est.quota === 'number' ? est.quota : 0;
        }
      } catch {
        usageBytes = 0;
        quotaBytes = 0;
      }
      return { persisted, usageBytes, quotaBytes };
    },

    async requestPersistence(): Promise<boolean> {
      const nav = (globalThis as { navigator?: { storage?: {
        persist?: () => Promise<boolean>;
        persisted?: () => Promise<boolean>;
      } } }).navigator;
      const st = nav?.storage;
      try {
        if (typeof st?.persisted === 'function' && await st.persisted()) return true;
        if (typeof st?.persist === 'function') return await st.persist();
      } catch {
        return false;
      }
      return false;
    },

    // -- photos --------------------------------------------------------------

    async addFiles(files: File[]): Promise<PhotoEntry[]> {
      await ensureInit();
      const dest = activeId; // bound once: a switch mid-import must not split it
      const out: PhotoEntry[] = [];
      const created: PhotoEntry[] = [];
      for (const f of files) {
        const existingId = dedup.get(dedupKey(dest, f.name, f.size));
        const existing = existingId ? photos.get(existingId) : undefined;
        if (existing) {
          // Dedup hit: refresh the session source so bytes are reachable
          // again this session (e.g. re-drop after a reload).
          sessionFiles.set(existing.id, f);
          cacheEvict(existing.id);
          if (existing.offline) await markOffline(existing.id, false);
          out.push(cloneEntry(existing));
          continue;
        }
        const e = newEntry(f.name, f.size, false, dest);
        sessionFiles.set(e.id, f);
        created.push(e);
        out.push(cloneEntry(e));
      }
      if (created.length > 0) {
        await persistPhotos(created);
        await touchCatalog(activeId);
        emitChange();
      }
      return out;
    },

    async addHandles(handles: unknown[]): Promise<PhotoEntry[]> {
      await ensureInit();
      const dest = activeId; // bound once (see newEntry): this loop awaits per file
      const out: PhotoEntry[] = [];
      const created: PhotoEntry[] = [];
      let mutated = false;
      for (const raw of handles) {
        const h = raw as FileHandleLike | null;
        if (!h || typeof h.getFile !== 'function') continue;
        let f: File;
        try {
          f = await h.getFile();
        } catch {
          continue; // unreadable at add time: skip, never partially add
        }
        const existingId = dedup.get(dedupKey(dest, f.name, f.size));
        const existing = existingId ? photos.get(existingId) : undefined;
        if (existing) {
          // Upgrade a session-only entry to a persistent handle-backed one.
          if (!existing.hasHandle) {
            existing.hasHandle = true;
            await persistPhoto(existing);
            mutated = true;
          }
          await persistHandle(existing.id, h);
          if (existing.offline) await markOffline(existing.id, false);
          out.push(cloneEntry(existing));
          continue;
        }
        const e = newEntry(f.name, f.size, true, dest);
        created.push(e);
        await persistHandle(e.id, h);
        out.push(cloneEntry(e));
      }
      if (created.length > 0) {
        await persistPhotos(created);
        await touchCatalog(activeId);
      }
      if (created.length > 0 || mutated) emitChange();
      return out;
    },

    /**
     * `filter` is typed as the frozen LibraryFilter; a LibraryFilterV7 (the
     * same object plus the v0.7 facets of ./smart.ts) is accepted and applied.
     * A caller that knows nothing about facets is unaffected — and pays
     * nothing, since compileFacets returns null for such a filter.
     */
    async list(sort: SortKey, desc: boolean, filter: LibraryFilter): Promise<PhotoEntry[]> {
      await ensureInit();
      // One compile per call, then one predicate call per entry. `edited` is
      // the store's own index of "this state differs from the default", which
      // is what makes the hasEdits facet free.
      const match = makeMatcher(filter as LibraryFilterV7, edited);
      const ids = byCatalog.get(activeId);
      const out: PhotoEntry[] = [];
      if (ids) {
        for (const id of ids) {
          const e = photos.get(id);
          if (e && match(e)) out.push(e);
        }
      }
      out.sort((a, b) => compareEntries(a, b, sort, desc));
      return out.map(cloneEntry);
    },

    async get(id: string): Promise<PhotoEntry | null> {
      await ensureInit();
      const e = photos.get(id);
      return e ? cloneEntry(e) : null;
    },

    async getFileBytes(id: string): Promise<Uint8Array | null> {
      await ensureInit();
      if (!photos.has(id)) return null;
      const bytes = await readBytes(id);
      // The offline flag is exactly "the source could not be read last time".
      await markOffline(id, bytes === null);
      return bytes;
    },

    async getThumbnail(id: string): Promise<Blob | null> {
      await ensureInit();
      const hit = thumbCache.get(id);
      if (hit) {
        // Refresh recency: Map preserves insertion order, so re-inserting
        // moves the entry to the young end for the eviction sweep.
        thumbCache.delete(id);
        thumbCache.set(id, hit);
        return hit;
      }
      const blob = await readThumb(id);
      if (blob) cacheThumb(id, blob);
      return blob;
    },

    async setThumbnail(id: string, blob: Blob): Promise<void> {
      await ensureInit();
      cacheThumb(id, blob);
      if (db) await put(THUMBS, id, blob);
      else memThumbs.set(id, blob);
      const e = photos.get(id);
      if (e) {
        const c = catalogs.get(e.catalogId);
        if (c && c.coverId === null) {
          c.coverId = id;
          await persistCatalog(c);
        }
      }
      emitChange();
    },

    async update(
      id: string,
      patch: Partial<Pick<PhotoEntry,
        'rating' | 'flag' | 'editState' | 'meta' | 'capturedAt' | 'width' | 'height'>>,
    ): Promise<void> {
      await ensureInit();
      const e = photos.get(id);
      if (!e) return;
      for (const [k, v] of Object.entries(patch)) {
        if (!UPDATABLE_KEYS.has(k) || v === undefined) continue;
        if (k === 'editState') {
          e.editState = sanitizeEditState(v);
          refreshEdited(e);
          continue;
        }
        if (k === 'keywords') {
          e.keywords = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
          continue;
        }
        if (k === 'meta') {
          e.meta = v === null ? null : structuredClone(v as PhotoEntry['meta']);
          continue;
        }
        (e as unknown as Record<string, unknown>)[k] = v;
      }
      await persistPhoto(e);
      emitChange();
    },

    async remove(id: string): Promise<void> {
      await ensureInit();
      const e = photos.get(id);
      if (!e) return;
      const catalogId = e.catalogId;
      // Promote the variant group rather than deleting or orphaning it: the
      // eldest remaining variant becomes the parent, siblings re-point at it.
      const kids = [...(children.get(id) ?? [])]
        .map((k) => photos.get(k))
        .filter((k): k is PhotoEntry => k !== undefined)
        .sort((a, b) => (a.addedAt - b.addedAt) || (a.id < b.id ? -1 : 1));
      const promoted: PhotoEntry[] = [];
      if (kids.length > 0) {
        const heir = kids[0];
        children.get(id)?.delete(heir.id);
        heir.variantOf = null;
        promoted.push(heir);
        let heirKids = children.get(heir.id);
        if (!heirKids) {
          heirKids = new Set();
          children.set(heir.id, heirKids);
        }
        for (const k of kids.slice(1)) {
          k.variantOf = heir.id;
          heirKids.add(k.id);
          promoted.push(k);
        }
        children.delete(id);
      }
      await deletePhotoRecords([id]);
      if (promoted.length > 0) await persistPhotos(promoted);
      await touchCatalog(catalogId);
      emitChange();
    },

    async count(): Promise<number> {
      await ensureInit();
      return byCatalog.get(activeId)?.size ?? 0;
    },

    onChange(cb: () => void): () => void {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },

    internals: {
      migration(): MigrationReport | null {
        return migrationReport;
      },
      copy(): CopyReport | null {
        return copyReport;
      },
    },
  };

  return store;
}

// -- style interchange (docs/catalog.md section 1: JSON is no longer the
// persistence mechanism, it stays the interchange format) --------------------

/**
 * The exact array-of-Preset JSON the develop store's exportPresetsJson has
 * always produced, so a file written by v0.4 imports here and a file written
 * here imports into v0.4.
 */
export async function exportStylesJson(store: CatalogStore): Promise<string> {
  const list = await store.listStyles();
  return JSON.stringify(list.filter((p) => !p.builtin), null, 2);
}

/** Import interchange JSON into the styles store; returns the count imported. */
export async function importStylesJson(store: CatalogStore, json: string): Promise<number> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return 0;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    && Array.isArray((parsed as { presets?: unknown }).presets)) {
    parsed = (parsed as { presets: unknown[] }).presets;
  }
  if (!Array.isArray(parsed)) return 0;
  const taken = new Set((await store.listStyles()).map((p) => p.id));
  let imported = 0;
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue;
    const src = { ...(raw as Record<string, unknown>) };
    if (typeof src.id !== 'string' || src.id === '' || taken.has(src.id)) {
      src.id = crypto.randomUUID();
    }
    src.builtin = false;
    const rec = sanitizeStyleRecord(src);
    if (!rec) continue;
    taken.add(rec.id);
    await store.saveStyle({ id: rec.id, name: rec.name, builtin: false, state: rec.state });
    imported += 1;
  }
  return imported;
}
