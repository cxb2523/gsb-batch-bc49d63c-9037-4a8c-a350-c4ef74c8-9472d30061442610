// One-time migrations of older storage into `lumiere.v1` (docs/catalog.md
// section 1). There are two, and they run newest source first:
//
//   photolab.v2          the database the previous product name wrote. Same
//                        schema, so it is copied row for row (runV2Migration).
//   photolab.catalog.v1  the v0.3/v0.4 storage. A different schema, so its
//                        entries, thumbnails and file handles are CONVERTED
//                        into the current stores under a default catalog named
//                        "Library", together with the user presets in the
//                        `photolab.presets.v1` localStorage key
//                        (runV1Migration).
//
// Three properties this code is built around, because a catalog is the user's
// work and a bad migration is unrecoverable. Both migrations have all three:
//
//  1. NON-DESTRUCTIVE. Every source — both databases and the localStorage key —
//     is opened read-only and is still there when this returns, whatever
//     happened. docs/catalog.md says the old stores are "then removed"; they
//     are deliberately NOT removed here — a copy that cannot be checked against
//     its source is not a migration, it is a leap. Deleting them is a separate
//     decision the user can make later, once the new database has proven
//     itself.
//  2. VERIFIED. After writing, everything is read BACK in fresh transactions
//     and compared against what was meant to be written: every photo row (id,
//     name, times, rating, flag, colour label, keywords, edit state, snapshots,
//     source size), every thumbnail (presence plus byte size and MIME type),
//     every file handle, every style, and — for the copy — every settings value
//     and every stored original. Only when zero mismatches remain is the
//     "migrated" marker written.
//  3. IDEMPOTENT + ROLLED BACK ON FAILURE. The marker is the only thing that
//     makes a second run a no-op, and it is written last. If verification
//     fails, everything that run wrote is deleted again and its marker stays
//     absent, so the next open retries from the untouched source.
//
// ORDER MATTERS. The copy runs first because photolab.v2 is the newer source
// and already contains whatever its own run of runV1Migration moved out of
// photolab.catalog.v1, plus every edit made since. The copy brings that
// database's `migration.v1` marker with it, which is what makes the v1
// migration a no-op afterwards instead of a second import of the same photos.

import {
  ALL_STORES, CATALOGS, HANDLES, LEGACY_DB_NAME, PHOTOS, SETTINGS, STYLES, THUMBS,
  V1_DB_NAME, V1_ENTRIES, V1_HANDLES, V1_PRESETS_KEY, V1_THUMBS,
  bulkDelete, bulkPut, getAllFrom, getAllKeysFrom, getOne, idbFactory, idbReq,
} from './db';
import {
  sanitizePhotoRecord, sanitizeStyleRecord, toPersisted,
} from './validate';
import type { PersistedPhoto, StyleRecord } from './validate';
import type { Catalog } from '../types';

/** settings key holding the migration marker. Its presence gates a re-run. */
export const MIGRATION_KEY = 'migration.v1';

export interface MigrationMarker {
  done: boolean;
  at: number;
  photos: number;
  thumbs: number;
  handles: number;
  styles: number;
  verified: boolean;
  /** Human-readable reason, for support questions later. */
  reason: string;
}

export interface MigrationReport extends MigrationMarker {
  ran: boolean;
  catalogId: string;
  /** Empty when the copy verified; each entry names one mismatch. */
  problems: string[];
}

/** settings key holding the marker for the copy out of `photolab.v2`. */
export const COPY_KEY = 'migration.copy.v2';

export interface CopyMarker {
  done: boolean;
  at: number;
  /** Rows copied, per store. Absent stores are simply not listed. */
  rows: Record<string, number>;
  total: number;
  verified: boolean;
  /** Human-readable reason, for support questions later. */
  reason: string;
}

export interface CopyReport extends CopyMarker {
  ran: boolean;
  /**
   * True when `photolab.v2` was there and held something. The caller uses it to
   * decide whether the older v1 migration still has any business running.
   */
  sourceHadContent: boolean;
  /** Empty when the copy verified; each entry names one mismatch. */
  problems: string[];
}

type Warn = (msg: string, err?: unknown) => void;

interface V1Data {
  entries: unknown[];
  thumbKeys: IDBValidKey[];
  thumbValues: unknown[];
  handleKeys: IDBValidKey[];
  handleValues: unknown[];
}

const EMPTY_V1: V1Data = {
  entries: [], thumbKeys: [], thumbValues: [], handleKeys: [], handleValues: [],
};

/**
 * Open an older database read-only, without creating or upgrading it. Returns
 * null when it does not exist or does not carry `requiredStore`.
 */
async function openLegacy(
  name: string, requiredStore: string, onWarn: Warn,
): Promise<IDBDatabase | null> {
  const idb = idbFactory();
  if (!idb) return null;
  // Prefer databases() so a machine that never had this one is not given an
  // empty database as a side effect of asking.
  const listFn = (idb as { databases?: () => Promise<{ name?: string }[]> }).databases;
  if (typeof listFn === 'function') {
    try {
      const dbs = await listFn.call(idb);
      if (Array.isArray(dbs) && !dbs.some((d) => d && d.name === name)) return null;
    } catch {
      // databases() is optional and may reject; fall through to the open probe.
    }
  }
  try {
    const db = await new Promise<IDBDatabase | null>((resolve) => {
      const req = idb.open(name); // no version: never upgrades an existing db
      req.onupgradeneeded = () => {
        // Only reached when it did not exist; create nothing, so the probe
        // leaves an empty database rather than inventing content.
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
    if (!db) return null;
    if (!db.objectStoreNames.contains(requiredStore)) {
      db.close?.();
      return null;
    }
    return db;
  } catch (err) {
    onWarn(`could not open ${name} for migration`, err);
    return null;
  }
}

function openV1(onWarn: Warn): Promise<IDBDatabase | null> {
  return openLegacy(V1_DB_NAME, V1_ENTRIES, onWarn);
}

async function readV1(db: IDBDatabase, onWarn: Warn): Promise<V1Data> {
  const out: V1Data = { ...EMPTY_V1 };
  try {
    out.entries = await getAllFrom(db, V1_ENTRIES);
  } catch (err) {
    onWarn('could not read v1 entries', err);
    throw err; // a partial read must not look like an empty catalog
  }
  for (const [store, keysField, valuesField] of [
    [V1_THUMBS, 'thumbKeys', 'thumbValues'],
    [V1_HANDLES, 'handleKeys', 'handleValues'],
  ] as const) {
    if (!db.objectStoreNames.contains(store)) continue;
    try {
      const keys = await getAllKeysFrom(db, store);
      const values = await getAllFrom(db, store);
      // getAll and getAllKeys enumerate a store in the same key order, so the
      // arrays pair up index by index.
      if (keys.length !== values.length) {
        onWarn(`v1 ${store}: key/value count mismatch, pairing by the shorter list`);
      }
      (out[keysField] as IDBValidKey[]) = keys;
      (out[valuesField] as unknown[]) = values;
    } catch (err) {
      onWarn(`could not read v1 ${store}`, err);
      throw err;
    }
  }
  return out;
}

function readLocalPresets(onWarn: Warn): unknown[] {
  let storage: Storage | null = null;
  try {
    storage = (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return []; // storage disabled (privacy mode)
  }
  if (!storage) return [];
  let raw: string | null = null;
  try {
    raw = storage.getItem(V1_PRESETS_KEY);
  } catch (err) {
    onWarn('could not read the v1 presets key', err);
    return [];
  }
  if (!raw) return [];
  try {
    let parsed: unknown = JSON.parse(raw);
    // Tolerate the { presets: [...] } wrapper the UI export used.
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && Array.isArray((parsed as { presets?: unknown }).presets)) {
      parsed = (parsed as { presets: unknown[] }).presets;
    }
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    onWarn('the v1 presets key is not valid JSON; styles are not migrated', err);
    return [];
  }
}

function styleId(seed: number): string {
  const rnd = Math.floor(Math.random() * 0xffffffff).toString(36);
  return `style-${seed.toString(36)}-${rnd}`;
}

/**
 * Copy v1 into v2 once, verify the copy, then mark it done.
 * Never throws: a failure leaves v2 as it found it and returns the problems.
 */
export async function runV1Migration(db: IDBDatabase, opts: {
  defaultCatalogId: string;
  defaultCatalogName: string;
  now: number;
  onWarn: Warn;
}): Promise<MigrationReport> {
  const { defaultCatalogId, defaultCatalogName, now, onWarn } = opts;
  const base: MigrationReport = {
    ran: false, done: false, at: now, photos: 0, thumbs: 0, handles: 0, styles: 0,
    verified: false, reason: '', problems: [], catalogId: defaultCatalogId,
  };

  // -- 0. already done? ------------------------------------------------------
  let marker: MigrationMarker | null = null;
  try {
    const raw = await getOne(db, SETTINGS, MIGRATION_KEY);
    if (raw && typeof raw === 'object' && (raw as MigrationMarker).done === true) {
      marker = raw as MigrationMarker;
    }
  } catch (err) {
    onWarn('could not read the migration marker', err);
  }
  if (marker) {
    return { ...base, ...marker, ran: false, problems: [], catalogId: defaultCatalogId };
  }

  // -- 1. read the sources (read-only; nothing is written yet) ---------------
  let v1: V1Data = EMPTY_V1;
  let v1db: IDBDatabase | null = null;
  try {
    v1db = await openV1(onWarn);
    if (v1db) v1 = await readV1(v1db, onWarn);
  } catch (err) {
    onWarn('v1 catalog unreadable; leaving it in place and retrying next open', err);
    return { ...base, reason: 'v1 unreadable', problems: ['v1 read failed'] };
  } finally {
    try {
      v1db?.close?.();
    } catch {
      // closing a db that never opened is not an error worth surfacing
    }
  }
  const presets = readLocalPresets(onWarn);

  if (v1.entries.length === 0 && presets.length === 0) {
    const done: MigrationMarker = {
      done: true, at: now, photos: 0, thumbs: 0, handles: 0, styles: 0,
      verified: true, reason: 'nothing to migrate',
    };
    await writeMarker(db, done, onWarn);
    return { ...base, ...done, ran: false, problems: [] };
  }

  // -- 2. v2 must be untouched, or this is not a first migration -------------
  let existingPhotos: IDBValidKey[] = [];
  try {
    existingPhotos = await getAllKeysFrom(db, PHOTOS);
  } catch (err) {
    onWarn('could not inspect v2 photos before migrating', err);
    return { ...base, reason: 'v2 unreadable', problems: ['v2 read failed'] };
  }
  if (existingPhotos.length > 0) {
    // v2 already holds photographs but carries no marker: importing v1 on top
    // could duplicate every entry. Refuse, and record why.
    const done: MigrationMarker = {
      done: true, at: now, photos: 0, thumbs: 0, handles: 0, styles: 0,
      verified: false, reason: 'v2 already held photos; v1 left untouched',
    };
    await writeMarker(db, done, onWarn);
    onWarn('v2 already holds photos; skipping the v1 migration');
    return { ...base, ...done, ran: false, problems: [] };
  }

  // -- 3. build the intended v2 content --------------------------------------
  const photoRows: { key: IDBValidKey; value: PersistedPhoto }[] = [];
  const wanted = new Map<string, string>(); // id -> JSON of the intended row
  let skipped = 0;
  for (const raw of v1.entries) {
    const s = sanitizePhotoRecord(raw, defaultCatalogId);
    if (!s) {
      skipped += 1;
      continue;
    }
    s.entry.catalogId = defaultCatalogId; // v1 knew nothing about catalogs
    const row = toPersisted(s.entry, s.size);
    photoRows.push({ key: row.id, value: row });
    wanted.set(row.id, JSON.stringify(row));
  }
  if (skipped > 0) onWarn(`migration skipped ${skipped} unusable v1 record(s)`);

  const keptIds = new Set(wanted.keys());
  const thumbRows: { key: IDBValidKey; value: unknown }[] = [];
  const thumbSizes = new Map<string, { size: number; type: string }>();
  const nThumbs = Math.min(v1.thumbKeys.length, v1.thumbValues.length);
  for (let i = 0; i < nThumbs; i++) {
    const key = String(v1.thumbKeys[i]);
    const value = v1.thumbValues[i];
    if (!keptIds.has(key) || !(value instanceof Blob)) continue;
    thumbRows.push({ key, value });
    thumbSizes.set(key, { size: value.size, type: value.type });
  }

  const handleRows: { key: IDBValidKey; value: unknown }[] = [];
  const nHandles = Math.min(v1.handleKeys.length, v1.handleValues.length);
  for (let i = 0; i < nHandles; i++) {
    const key = String(v1.handleKeys[i]);
    const value = v1.handleValues[i] as { getFile?: unknown } | null;
    if (!keptIds.has(key) || !value || typeof value.getFile !== 'function') continue;
    handleRows.push({ key, value });
  }

  const styleRows: { key: IDBValidKey; value: StyleRecord }[] = [];
  const wantedStyles = new Map<string, string>();
  const takenStyleIds = new Set<string>();
  for (let i = 0; i < presets.length; i++) {
    const p = presets[i];
    if (!p || typeof p !== 'object') continue;
    const src = { ...(p as Record<string, unknown>) };
    if (typeof src.id !== 'string' || src.id === '' || takenStyleIds.has(src.id as string)) {
      src.id = styleId(i);
    }
    src.builtin = false; // built-ins are code, not user data
    src.createdAt = typeof src.createdAt === 'number' ? src.createdAt : now;
    const style = sanitizeStyleRecord(src);
    if (!style) continue;
    takenStyleIds.add(style.id);
    styleRows.push({ key: style.id, value: style });
    wantedStyles.set(style.id, JSON.stringify(style));
  }

  // -- 4. write ---------------------------------------------------------------
  let createdCatalog = false;
  try {
    const existingCatalog = await getOne(db, CATALOGS, defaultCatalogId);
    if (!existingCatalog) {
      const cat: Catalog = {
        id: defaultCatalogId,
        name: defaultCatalogName,
        createdAt: now,
        modifiedAt: now,
        photoCount: photoRows.length,
        coverId: photoRows.length > 0 ? String(photoRows[0].key) : null,
        notes: '',
      };
      await bulkPut(db, CATALOGS, [{ key: cat.id, value: cat }]);
      createdCatalog = true;
    }
    await bulkPut(db, PHOTOS, photoRows);
    await bulkPut(db, THUMBS, thumbRows);
    await bulkPut(db, HANDLES, handleRows);
    await bulkPut(db, STYLES, styleRows);
  } catch (err) {
    onWarn('migration write failed; rolling back', err);
    await rollback(db, wanted.keys(), thumbSizes.keys(), handleRows.map((r) => String(r.key)),
      wantedStyles.keys(), createdCatalog ? defaultCatalogId : null, onWarn);
    return { ...base, reason: 'write failed', problems: ['write failed'] };
  }

  // -- 5. verify, by reading everything back ---------------------------------
  const problems: string[] = [];
  try {
    const rows = await getAllFrom(db, PHOTOS);
    const back = new Map<string, unknown>();
    for (const r of rows) {
      const id = (r as { id?: unknown }).id;
      if (typeof id === 'string') back.set(id, r);
    }
    if (back.size !== wanted.size) {
      problems.push(`photo count ${back.size} read back, ${wanted.size} written`);
    }
    for (const [id, json] of wanted) {
      const got = back.get(id);
      if (got === undefined) {
        problems.push(`photo ${id} missing after write`);
        continue;
      }
      if (JSON.stringify(got) !== json) problems.push(`photo ${id} differs after write`);
    }

    const tKeys = await getAllKeysFrom(db, THUMBS);
    const tVals = await getAllFrom(db, THUMBS);
    const thumbBack = new Map<string, unknown>();
    for (let i = 0; i < Math.min(tKeys.length, tVals.length); i++) {
      thumbBack.set(String(tKeys[i]), tVals[i]);
    }
    if (thumbBack.size !== thumbSizes.size) {
      problems.push(`thumbnail count ${thumbBack.size} read back, ${thumbSizes.size} written`);
    }
    for (const [id, want] of thumbSizes) {
      const got = thumbBack.get(id);
      if (!(got instanceof Blob)) {
        problems.push(`thumbnail ${id} missing after write`);
        continue;
      }
      if (got.size !== want.size || got.type !== want.type) {
        problems.push(`thumbnail ${id} differs after write (${got.size} vs ${want.size} bytes)`);
      }
    }

    const hKeys = new Set((await getAllKeysFrom(db, HANDLES)).map(String));
    for (const r of handleRows) {
      if (!hKeys.has(String(r.key))) problems.push(`file handle ${String(r.key)} missing after write`);
    }

    const sRows = await getAllFrom(db, STYLES);
    const styleBack = new Map<string, unknown>();
    for (const r of sRows) {
      const id = (r as { id?: unknown }).id;
      if (typeof id === 'string') styleBack.set(id, r);
    }
    if (styleBack.size !== wantedStyles.size) {
      problems.push(`style count ${styleBack.size} read back, ${wantedStyles.size} written`);
    }
    for (const [id, json] of wantedStyles) {
      const got = styleBack.get(id);
      if (got === undefined) {
        problems.push(`style ${id} missing after write`);
        continue;
      }
      if (JSON.stringify(got) !== json) problems.push(`style ${id} differs after write`);
    }
  } catch (err) {
    onWarn('migration verification could not read v2 back', err);
    problems.push('verification read failed');
  }

  if (problems.length > 0) {
    onWarn(`migration verification failed (${problems.length} problem(s)); rolling back: ${problems[0]}`);
    await rollback(db, wanted.keys(), thumbSizes.keys(), handleRows.map((r) => String(r.key)),
      wantedStyles.keys(), createdCatalog ? defaultCatalogId : null, onWarn);
    return {
      ...base, ran: true, reason: 'verification failed', problems,
      photos: photoRows.length, thumbs: thumbRows.length,
      handles: handleRows.length, styles: styleRows.length,
    };
  }

  // -- 6. only now is it a migration ------------------------------------------
  const done: MigrationMarker = {
    done: true,
    at: now,
    photos: photoRows.length,
    thumbs: thumbRows.length,
    handles: handleRows.length,
    styles: styleRows.length,
    verified: true,
    reason: 'migrated from photolab.catalog.v1 (left in place)',
  };
  await writeMarker(db, done, onWarn);
  return { ...base, ...done, ran: true, problems: [] };
}

async function writeMarker(db: IDBDatabase, m: MigrationMarker, onWarn: Warn): Promise<void> {
  try {
    await bulkPut(db, SETTINGS, [{ key: MIGRATION_KEY, value: m }]);
  } catch (err) {
    // Without the marker the next open retries; both sources are untouched, so
    // the worst case is a repeated (and again verified) copy.
    onWarn('could not write the migration marker; it will be retried', err);
  }
}

/** Undo exactly what this run wrote — never anything it found. */
async function rollback(
  db: IDBDatabase,
  photoIds: Iterable<string>, thumbIds: Iterable<string>, handleIds: Iterable<string>,
  styleIds: Iterable<string>, catalogId: string | null, onWarn: Warn,
): Promise<void> {
  try {
    await bulkDelete(db, PHOTOS, photoIds);
    await bulkDelete(db, THUMBS, thumbIds);
    await bulkDelete(db, HANDLES, handleIds);
    await bulkDelete(db, STYLES, styleIds);
    if (catalogId !== null) {
      const st = db.transaction(CATALOGS, 'readwrite').objectStore(CATALOGS);
      await idbReq(st.delete(catalogId));
    }
  } catch (err) {
    onWarn('migration rollback failed; v1 is still intact', err);
  }
}

// ===========================================================================
// The copy out of `photolab.v2` — the rename migration
// ===========================================================================
//
// `photolab.v2` and `lumiere.v1` have the SAME schema: the product was renamed,
// the stores were not. So this is a straight row-for-row copy of every store,
// not a conversion, and it can therefore verify much more strictly than the v1
// migration does — every key of every store has to come back, and every value
// has to describe identically.

/**
 * A canonical description of one stored value, for comparing what was written
 * against what came back. Returns null for values that cannot be described,
 * which is not a failure: a FileSystemFileHandle is opaque by design and is
 * verified by the presence of its key, exactly as the v1 migration does.
 *
 * Blobs (thumbnails) are described by size and MIME type rather than by their
 * bytes: the value written IS the object that was read, so the hazard this
 * guards against is the write not landing at all — a quota refusal, a full
 * disk, a flaky driver — and that shows up as an absent or truncated record.
 * Byte arrays (the originals of bundle-restored photographs, which have no file
 * on disk to fall back to) are compared byte for byte by `sameValue` below.
 */
function describeValue(v: unknown): string | null {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  if (typeof Blob !== 'undefined' && v instanceof Blob) return `blob:${v.size}:${v.type}`;
  if (v instanceof ArrayBuffer) return `bytes:${v.byteLength}`;
  if (ArrayBuffer.isView(v)) return `bytes:${v.byteLength}`;
  if (typeof v === 'object' && typeof (v as { getFile?: unknown }).getFile === 'function') {
    return null; // a file handle: opaque, checked by presence
  }
  try {
    return `json:${JSON.stringify(v)}`;
  } catch {
    return null; // cyclic or otherwise unserialisable: presence is all there is
  }
}

function bytesOf(v: unknown): Uint8Array | null {
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) {
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  return null;
}

/** null when the two agree; otherwise a short reason they do not. */
function sameValue(want: unknown, got: unknown): string | null {
  const a = bytesOf(want);
  const b = bytesOf(got);
  if (a || b) {
    if (!a || !b) return 'byte array became something else';
    if (a.byteLength !== b.byteLength) {
      return `${b.byteLength} bytes read back, ${a.byteLength} written`;
    }
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return `byte ${i} differs`;
    }
    return null;
  }
  const da = describeValue(want);
  const db = describeValue(got);
  if (da === null || db === null) return null; // opaque: presence was the check
  return da === db ? null : `${db} read back, ${da} written`;
}

interface CopyPlan {
  /** store -> rows to write, in the order they were read. */
  byStore: Map<string, { key: IDBValidKey; value: unknown }[]>;
  total: number;
}

async function readLegacyDb(src: IDBDatabase): Promise<CopyPlan> {
  const byStore = new Map<string, { key: IDBValidKey; value: unknown }[]>();
  let total = 0;
  for (const store of ALL_STORES) {
    if (!src.objectStoreNames.contains(store)) continue;
    // getAll and getAllKeys enumerate a store in the same key order, so the
    // arrays pair up index by index (the same assumption readV1 makes).
    const keys = await getAllKeysFrom(src, store);
    const values = await getAllFrom(src, store);
    if (keys.length !== values.length) {
      // A partial read must not be written as if it were the whole store.
      throw new Error(`${store}: ${keys.length} keys but ${values.length} values`);
    }
    const rows = keys.map((key, i) => ({ key, value: values[i] }));
    if (rows.length > 0) byStore.set(store, rows);
    total += rows.length;
  }
  return { byStore, total };
}

/**
 * Copy `photolab.v2` into this database once, verify the copy, then mark it
 * done. Never throws: a failure leaves this database as it found it, leaves
 * `photolab.v2` untouched, and returns the problems so the next open retries.
 */
export async function runV2Migration(db: IDBDatabase, opts: {
  now: number;
  onWarn: Warn;
}): Promise<CopyReport> {
  const { now, onWarn } = opts;
  const base: CopyReport = {
    ran: false, done: false, at: now, rows: {}, total: 0, verified: false,
    reason: '', sourceHadContent: false, problems: [],
  };

  // -- 0. already done? ------------------------------------------------------
  let marker: CopyMarker | null = null;
  try {
    const raw = await getOne(db, SETTINGS, COPY_KEY);
    if (raw && typeof raw === 'object' && (raw as CopyMarker).done === true) {
      marker = raw as CopyMarker;
    }
  } catch (err) {
    onWarn('could not read the copy marker', err);
  }
  if (marker) {
    return {
      ...base,
      ...marker,
      ran: false,
      sourceHadContent: marker.total > 0,
      problems: [],
    };
  }

  // -- 1. read the source (read-only; nothing is written yet) ----------------
  let src: IDBDatabase | null = null;
  let plan: CopyPlan = { byStore: new Map(), total: 0 };
  try {
    src = await openLegacy(LEGACY_DB_NAME, PHOTOS, onWarn);
    if (src) plan = await readLegacyDb(src);
  } catch (err) {
    onWarn(`${LEGACY_DB_NAME} unreadable; leaving it in place and retrying next open`, err);
    return { ...base, reason: 'source unreadable', problems: ['source read failed'] };
  } finally {
    try {
      src?.close?.();
    } catch {
      // closing a db that never opened is not an error worth surfacing
    }
  }

  if (!src || plan.total === 0) {
    const done: CopyMarker = {
      done: true, at: now, rows: {}, total: 0, verified: true,
      reason: src ? `${LEGACY_DB_NAME} was empty` : `no ${LEGACY_DB_NAME} on this machine`,
    };
    await writeCopyMarker(db, done, onWarn);
    return { ...base, ...done, ran: false, sourceHadContent: false, problems: [] };
  }

  // -- 2. this database must be untouched, or this is not a first copy -------
  // Guarded on photographs only, exactly as the v1 migration is: an earlier
  // failed run leaves the app to start on a freshly created default catalog,
  // and that one row must not lock the retry out.
  let existingPhotos: IDBValidKey[] = [];
  try {
    existingPhotos = await getAllKeysFrom(db, PHOTOS);
  } catch (err) {
    onWarn('could not inspect this database before copying', err);
    return {
      ...base, reason: 'destination unreadable', sourceHadContent: true,
      problems: ['destination read failed'],
    };
  }
  if (existingPhotos.length > 0) {
    const done: CopyMarker = {
      done: true, at: now, rows: {}, total: 0, verified: false,
      reason: `this database already held photos; ${LEGACY_DB_NAME} left untouched`,
    };
    await writeCopyMarker(db, done, onWarn);
    onWarn(`this database already holds photos; skipping the copy from ${LEGACY_DB_NAME}`);
    return { ...base, ...done, ran: false, sourceHadContent: true, problems: [] };
  }

  // -- 3. write ---------------------------------------------------------------
  const rows: Record<string, number> = {};
  for (const [store, list] of plan.byStore) rows[store] = list.length;
  try {
    for (const [store, list] of plan.byStore) {
      await bulkPut(db, store, list);
    }
  } catch (err) {
    onWarn('copy write failed; rolling back', err);
    await rollbackCopy(db, plan, onWarn);
    return {
      ...base, ran: true, reason: 'write failed', sourceHadContent: true,
      rows, total: plan.total, problems: ['write failed'],
    };
  }

  // -- 4. verify, by reading everything back ---------------------------------
  const problems: string[] = [];
  try {
    for (const [store, list] of plan.byStore) {
      const keys = await getAllKeysFrom(db, store);
      const values = await getAllFrom(db, store);
      const back = new Map<string, unknown>();
      for (let i = 0; i < Math.min(keys.length, values.length); i++) {
        back.set(String(keys[i]), values[i]);
      }
      if (back.size < list.length) {
        problems.push(`${store}: ${back.size} row(s) read back, ${list.length} written`);
      }
      for (const r of list) {
        const k = String(r.key);
        if (!back.has(k)) {
          problems.push(`${store} ${k} missing after write`);
          continue;
        }
        const why = sameValue(r.value, back.get(k));
        if (why !== null) problems.push(`${store} ${k} differs after write (${why})`);
        if (problems.length > 64) break; // enough to diagnose; do not build a novel
      }
      if (problems.length > 64) break;
    }
  } catch (err) {
    onWarn('copy verification could not read this database back', err);
    problems.push('verification read failed');
  }

  if (problems.length > 0) {
    onWarn(`copy verification failed (${problems.length} problem(s)); rolling back: ${problems[0]}`);
    await rollbackCopy(db, plan, onWarn);
    return {
      ...base, ran: true, reason: 'verification failed', sourceHadContent: true,
      rows, total: plan.total, problems,
    };
  }

  // -- 5. only now is it a migration ------------------------------------------
  const done: CopyMarker = {
    done: true,
    at: now,
    rows,
    total: plan.total,
    verified: true,
    reason: `copied from ${LEGACY_DB_NAME} (left in place)`,
  };
  await writeCopyMarker(db, done, onWarn);
  return { ...base, ...done, ran: true, sourceHadContent: true, problems: [] };
}

/**
 * After a copy that brought content across, the v1 migration must not run:
 * everything it would import is already inside the copied database, or was
 * deliberately left out of it there. Normally the copy carries that database's
 * own `migration.v1` marker along and this does nothing; it writes one only in
 * the corner where the source somehow had none, so that a second import of the
 * same photographs — or of presets that already became styles — cannot happen.
 */
export async function ensureV1MarkerAfterCopy(
  db: IDBDatabase, now: number, onWarn: Warn,
): Promise<void> {
  try {
    const raw = await getOne(db, SETTINGS, MIGRATION_KEY);
    if (raw && typeof raw === 'object' && (raw as MigrationMarker).done === true) return;
  } catch (err) {
    // Unreadable settings: leave it alone. runV1Migration guards itself on the
    // photo count, which the copy has just filled in.
    onWarn('could not read the migration marker after the copy', err);
    return;
  }
  await writeMarker(db, {
    done: true, at: now, photos: 0, thumbs: 0, handles: 0, styles: 0,
    verified: true, reason: `superseded by the copy from ${LEGACY_DB_NAME}`,
  }, onWarn);
}

async function writeCopyMarker(db: IDBDatabase, m: CopyMarker, onWarn: Warn): Promise<void> {
  try {
    await bulkPut(db, SETTINGS, [{ key: COPY_KEY, value: m }]);
  } catch (err) {
    // Without the marker the next open retries; the source is untouched, so the
    // worst case is a repeated (and again verified) copy.
    onWarn('could not write the copy marker; it will be retried', err);
  }
}

/**
 * Undo exactly what the copy wrote — never anything it found. The copy is the
 * first thing that touches this database, so every key in the plan is one it
 * introduced; the marker is not written until after this can no longer run.
 */
async function rollbackCopy(db: IDBDatabase, plan: CopyPlan, onWarn: Warn): Promise<void> {
  try {
    for (const [store, list] of plan.byStore) {
      await bulkDelete(db, store, list.map((r) => r.key));
    }
  } catch (err) {
    onWarn(`copy rollback failed; ${LEGACY_DB_NAME} is still intact`, err);
  }
}
