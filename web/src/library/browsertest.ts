// Real-browser smoke test for the catalog store: everything in ./selftest.ts
// runs against an in-memory IndexedDB stub, which cannot prove that the schema
// upgrade, the structured-clone rules, Blob storage or the migration probe
// behave the same way in a real engine. This module does that, in the browser,
// against the real indexedDB, real Blobs and real navigator.storage.
//
// It is driven from a headless Chrome by tools (see the report), not from the
// app: nothing imports it at runtime, and it creates only databases whose
// names it also deletes afterwards.

import { createCatalog, DEFAULT_CATALOG_ID } from './index';
import { DEFAULT_EDIT_STATE } from '../types';
import type { EditState } from '../types';

export interface BrowserTestResult {
  passed: number;
  failed: number;
  failures: string[];
  notes: string[];
}

const V1_DB = 'photolab.catalog.v1';
/** The database the previous product name wrote; the rename copies out of it. */
const LEGACY_DB = 'photolab.v2';
/** The database this build opens. */
const DB = 'lumiere.v1';
const PRESETS_KEY = 'photolab.presets.v1';
const LEGACY_STORES = [
  'catalogs', 'photos', 'thumbs', 'handles', 'styles', 'settings', 'originals',
] as const;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    const r = indexedDB.deleteDatabase(name);
    r.onsuccess = () => resolve();
    r.onerror = () => resolve();
    r.onblocked = () => resolve();
  });
}

/** Build a real v1 database exactly as v0.4 wrote it. */
async function seedV1(state: EditState, thumb: Blob): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(V1_DB, 1);
    open.onupgradeneeded = () => {
      for (const s of ['entries', 'thumbs', 'handles']) {
        if (!open.result.objectStoreNames.contains(s)) open.result.createObjectStore(s);
      }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const tx = db.transaction(['entries', 'thumbs'], 'readwrite');
  const entries = tx.objectStore('entries');
  await req(entries.put({
    id: 'v1-a', name: 'iceland-01.cr2', addedAt: 1000, capturedAt: 2000,
    meta: {
      camera_make: 'Canon', camera_model: 'EOS 5D Mark III', iso: 400,
      exposure_time_s: 0.004, f_number: 8, focal_mm: 24, lens: null, captured_at: null,
    },
    width: 5760, height: 3840, rating: 5, flag: 'pick', editState: state, sizeBytes: 24_000_000,
  }, 'v1-a'));
  await req(entries.put({
    id: 'v1-b', name: 'iceland-02.cr2', addedAt: 2000, capturedAt: null, meta: null,
    width: 0, height: 0, rating: 2, flag: 'reject', editState: null, sizeBytes: 23_000_000,
  }, 'v1-b'));
  await req(tx.objectStore('thumbs').put(thumb, 'v1-a'));
  db.close();
}

/** Build a real `photolab.v2` database exactly as the previous name wrote it. */
async function seedLegacy(state: EditState, thumb: Blob, raw: Uint8Array): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(LEGACY_DB, 2);
    open.onupgradeneeded = () => {
      for (const s of LEGACY_STORES) {
        if (!open.result.objectStoreNames.contains(s)) open.result.createObjectStore(s);
      }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const tx = db.transaction([...LEGACY_STORES], 'readwrite');
  await req(tx.objectStore('catalogs').put({
    id: 'cat-iceland', name: 'Iceland', createdAt: 1, modifiedAt: 2,
    photoCount: 1, coverId: 'r-a', notes: 'the good roll',
  }, 'cat-iceland'));
  await req(tx.objectStore('photos').put({
    id: 'r-a', catalogId: 'cat-iceland', name: 'renamed-01.cr2', addedAt: 10,
    capturedAt: 99, meta: null, width: 5760, height: 3840,
    rating: 3, flag: 'pick', colorLabel: 4, keywords: ['iceland', 'ice'],
    editState: state, sizeBytes: 24_000_000, variantOf: null,
    snapshots: [{ id: 's-1', name: 'warm', createdAt: 11, state }], offline: false,
  }, 'r-a'));
  await req(tx.objectStore('photos').put({
    id: 'r-b', catalogId: 'cat-iceland', name: 'from-bundle.dng', addedAt: 20,
    capturedAt: null, meta: null, width: 0, height: 0,
    rating: 0, flag: 'none', colorLabel: 0, keywords: [],
    editState: null, sizeBytes: raw.length, variantOf: null, snapshots: [], offline: false,
  }, 'r-b'));
  await req(tx.objectStore('thumbs').put(thumb, 'r-a'));
  await req(tx.objectStore('styles').put({
    id: 'style-r', name: 'Copied style', builtin: false, folder: '',
    createdAt: 12, state,
  }, 'style-r'));
  await req(tx.objectStore('settings').put('cat-iceland', 'activeCatalogId'));
  await req(tx.objectStore('settings').put({
    done: true, at: 1, photos: 2, thumbs: 1, handles: 0, styles: 1,
    verified: true, reason: 'migrated from photolab.catalog.v1 (left in place)',
  }, 'migration.v1'));
  // The one record with no copy anywhere else on the machine.
  await req(tx.objectStore('originals').put(raw, 'r-b'));
  db.close();
}

/** Row count of one store of an existing database, without upgrading it. */
async function countStore(name: string, store: string): Promise<number> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const n = await req(db.transaction(store, 'readonly').objectStore(store).count());
  db.close();
  return n;
}

/** Run the whole suite and clean up after itself. */
export async function runBrowserCatalogTest(): Promise<BrowserTestResult> {
  const failures: string[] = [];
  const notes: string[] = [];
  let passed = 0;
  const stage = (n: string): void => {
    console.log(`[browsertest] ${n}`);
  };
  const check = (cond: boolean, msg: string): void => {
    if (cond) passed += 1;
    else failures.push(msg);
  };

  await deleteDb(V1_DB);
  await deleteDb(LEGACY_DB);
  await deleteDb(DB);
  localStorage.removeItem(PRESETS_KEY);

  const state: EditState = structuredClone(DEFAULT_EDIT_STATE);
  state.exposureEv = 1.25;
  state.filmStockId = 'kodak-portra-400';
  state.process.developer = 'xtol';
  state.process.pushStops = 1;
  state.crop = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };
  const thumbBytes = new Uint8Array(2048);
  thumbBytes.fill(200);
  const thumb = new Blob([thumbBytes], { type: 'image/jpeg' });

  const presetState: EditState = structuredClone(DEFAULT_EDIT_STATE);
  presetState.contrast = 25;
  localStorage.setItem(PRESETS_KEY, JSON.stringify([
    { id: 'user-real', name: 'Real style', builtin: false, state: presetState },
  ]));

  stage('seeded v1');
  await seedV1(state, thumb);

  // -- 1. migration against a real IndexedDB ---------------------------------
  const t0 = performance.now();
  stage('opening v2 (migration)');
  const cat = createCatalog();
  await cat.init();
  const migrateMs = performance.now() - t0;
  const report = cat.internals.migration()!;
  check(report.ran && report.verified, 'real migration ran and verified');
  check(report.photos === 2 && report.thumbs === 1 && report.styles === 1,
    `real migration moved 2/1/1, got ${report.photos}/${report.thumbs}/${report.styles}`);
  notes.push(`migration of 2 photos: ${migrateMs.toFixed(1)} ms`);

  const a = await cat.get('v1-a');
  check(a !== null && a.rating === 5 && a.flag === 'pick', 'migrated rating and flag');
  check(a !== null && a.meta?.camera_model === 'EOS 5D Mark III', 'migrated camera metadata');
  check(a !== null && JSON.stringify(a.editState) === JSON.stringify(state),
    'migrated develop state is byte-identical');
  check(a !== null && a.catalogId === DEFAULT_CATALOG_ID, 'migrated into the default catalog');
  const t = await cat.getThumbnail('v1-a');
  check(t !== null && t.size === 2048 && t.type === 'image/jpeg',
    `migrated thumbnail is a real 2048-byte JPEG blob (got ${t ? t.size : 'null'})`);
  const styles = await cat.listStyles();
  check(styles.length === 1 && styles[0].name === 'Real style', 'migrated localStorage preset');
  check(localStorage.getItem(PRESETS_KEY) !== null, 'localStorage presets left in place');

  // v1 is still readable, which is the whole point of not deleting it.
  const v1 = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(V1_DB);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const v1Count = await req(v1.transaction('entries', 'readonly').objectStore('entries').count());
  v1.close();
  check(v1Count === 2, `v1 database still holds its 2 entries (got ${v1Count})`);

  // -- 2. idempotence in a real engine ---------------------------------------
  await cat.update('v1-b', { rating: 4 });
  stage('second open');
  const cat2 = createCatalog();
  await cat2.init();
  check(!cat2.internals.migration()!.ran, 'a second real open does not migrate again');
  check((await cat2.count()) === 2, 'the catalog still holds exactly two photos');
  check((await cat2.get('v1-b'))!.rating === 4, 'post-migration edits are preserved');

  // -- 3. catalogs, variants, snapshots on real storage ----------------------
  stage('catalogs/variants');
  const shoot = await cat2.createCatalog('Iceland 2026');
  await cat2.movePhotos(['v1-b'], shoot.id, false);
  check((await cat2.get('v1-b'))!.catalogId === shoot.id, 'real move between catalogs');
  const variant = await cat2.createVariant('v1-a', false);
  check(variant.variantOf === 'v1-a', 'real variant creation');
  const snap = await cat2.saveSnapshot('v1-a', 'warm print');
  check(snap.state.exposureEv === 1.25, 'real snapshot captures the live state');
  await cat2.setActiveCatalog(shoot.id);
  await cat2.setSetting('viewMode', 'grid');

  stage('third open');
  const cat3 = createCatalog();
  await cat3.init();
  check(cat3.activeCatalogId() === shoot.id, 'active catalog persisted in real IndexedDB');
  check((await cat3.getSetting('viewMode', '')) === 'grid', 'settings persisted in real IndexedDB');
  check((await cat3.get(variant.id))!.variantOf === 'v1-a', 'variants persisted in real IndexedDB');
  check((await cat3.get('v1-a'))!.snapshots.length === 1, 'snapshots persisted in real IndexedDB');
  await cat3.remove('v1-a');
  check((await cat3.get(variant.id))!.variantOf === null,
    'deleting a parent promotes its variant in real IndexedDB');

  // -- 4. storage status from the real API -----------------------------------
  stage('storage status');
  const status = await cat3.storageStatus();
  check(status.quotaBytes > 0, `navigator.storage reports a quota (${status.quotaBytes})`);
  notes.push(`storage: ${(status.usageBytes / 1024).toFixed(1)} KiB used of `
    + `${(status.quotaBytes / 1024 / 1024).toFixed(0)} MiB, persisted=${status.persisted}`);

  // -- 5. a 2 000-entry list in a real engine --------------------------------
  stage('bulk add');
  const bulkCat = await cat3.createCatalog('Bulk');
  await cat3.setActiveCatalog(bulkCat.id);
  const files: File[] = [];
  for (let i = 0; i < 2000; i++) {
    files.push(new File([new Uint8Array(8)], `bulk-${String(i).padStart(4, '0')}.raw`));
  }
  const tAdd = performance.now();
  await cat3.addFiles(files);
  const addMs = performance.now() - tAdd;
  const tList = performance.now();
  const rows = await cat3.list('name', false, {
    minRating: 0, flags: null, text: 'bulk', labels: null,
    hasEdits: false, variantsOnly: false, offlineOnly: false,
  });
  const listMs = performance.now() - tList;
  check(rows.length === 2000, `real list returns 2000 rows (got ${rows.length})`);
  notes.push(`2000 real adds: ${addMs.toFixed(0)} ms; list+filter+sort: ${listMs.toFixed(2)} ms`);

  // -- cleanup: leave the browser profile as it was --------------------------
  stage('cleanup');
  localStorage.removeItem(PRESETS_KEY);
  await deleteDb(V1_DB);
  await deleteDb(LEGACY_DB);
  await deleteDb(DB);

  return { passed, failed: failures.length, failures, notes };
}

/**
 * The rename: `photolab.v2` copied into `lumiere.v1`, against the real engine —
 * real Blobs, a real Uint8Array of RAW bytes, real structured clone, and the
 * real database probe that must not create a database just by asking whether
 * one exists.
 *
 * A SEPARATE page load from runBrowserCatalogTest on purpose. This test needs
 * an empty `lumiere.v1`, and deleteDatabase blocks for as long as anything
 * holds a connection open — which the other suite's catalog stores do, for
 * their whole lifetime. Navigating between the two is what closes them.
 */
export async function runBrowserRenameTest(): Promise<BrowserTestResult> {
  const failures: string[] = [];
  const notes: string[] = [];
  let passed = 0;
  const stage = (n: string): void => {
    console.log(`[browsertest] ${n}`);
  };
  const check = (cond: boolean, msg: string): void => {
    if (cond) passed += 1;
    else failures.push(msg);
  };

  await deleteDb(V1_DB);
  await deleteDb(LEGACY_DB);
  await deleteDb(DB);
  localStorage.removeItem(PRESETS_KEY);

  const state: EditState = structuredClone(DEFAULT_EDIT_STATE);
  state.exposureEv = 1.25;
  state.filmStockId = 'kodak-portra-400';
  state.process.developer = 'xtol';
  state.process.pushStops = 1;
  state.crop = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };

  // -- 1. the copy arrives intact --------------------------------------------
  stage('rename copy: seeding the previous database');
  const copiedThumb = new Blob([new Uint8Array(1536).fill(90)], { type: 'image/jpeg' });
  const rawBytes = new Uint8Array(4096);
  for (let i = 0; i < rawBytes.length; i++) rawBytes[i] = (i * 31 + 7) & 0xff;
  await seedLegacy(state, copiedThumb, rawBytes);

  const tCopy = performance.now();
  stage('rename copy: first open');
  const catR = createCatalog();
  await catR.init();
  const copyMs = performance.now() - tCopy;
  const copy = catR.internals.copy()!;
  check(copy.ran && copy.verified && copy.problems.length === 0,
    `the real copy ran and verified (problems: ${JSON.stringify(copy.problems)})`);
  check(copy.sourceHadContent, 'the real copy saw content in the previous database');
  check(copy.total === 8, `every row came across in a real engine (got ${copy.total})`);
  notes.push(`copy of the previous database: ${copyMs.toFixed(1)} ms`);

  const ra = await catR.get('r-a');
  check(ra !== null && ra.rating === 3 && ra.flag === 'pick' && ra.colorLabel === 4,
    'real copy: rating, flag and colour label');
  check(ra !== null && JSON.stringify(ra.keywords) === JSON.stringify(['iceland', 'ice']),
    'real copy: keywords');
  check(ra !== null && JSON.stringify(ra.editState) === JSON.stringify(state),
    'real copy: the develop state is byte-identical');
  check(ra !== null && ra.snapshots.length === 1 && ra.snapshots[0].name === 'warm',
    'real copy: snapshots');
  const rt = await catR.getThumbnail('r-a');
  check(rt !== null && rt.size === 1536 && rt.type === 'image/jpeg',
    `real copy: the thumbnail is still a 1536-byte JPEG blob (got ${rt ? rt.size : 'null'})`);
  const rBytes = await catR.getFileBytes('r-b');
  check(rBytes !== null && rBytes.length === 4096 && rBytes[0] === 7
    && rBytes[4095] === ((4095 * 31 + 7) & 0xff),
    'real copy: the RAW bytes of a bundle-restored photograph, byte for byte');
  check((await catR.listStyles()).length === 1, 'real copy: styles');
  check(catR.activeCatalogId() === 'cat-iceland', 'real copy: the active catalog setting');
  check(!catR.internals.migration()!.ran,
    'real copy: the copied marker stops the v0.4 migration from running again');

  // The source is still there, in full.
  const legacyLeft = await countStore(LEGACY_DB, 'photos');
  check(legacyLeft === 2, `real copy: the previous database still holds its rows (${legacyLeft})`);

  // -- 2. the copy happens exactly once --------------------------------------
  stage('rename copy: second open');
  await catR.update('r-a', { rating: 1 });
  const catR2 = createCatalog();
  await catR2.init();
  check(!catR2.internals.copy()!.ran, 'a second real open does not copy again');
  check((await catR2.get('r-a'))!.rating === 1,
    'work done after the real copy is not overwritten');
  check((await catR2.count()) === 2, 'the real copy did not duplicate a photograph');

  // -- cleanup: leave the browser profile as it was --------------------------
  stage('cleanup');
  await deleteDb(LEGACY_DB);
  await deleteDb(DB);

  return { passed, failed: failures.length, failures, notes };
}
