// IndexedDB plumbing for the one catalog database, `lumiere.v1`
// (docs/catalog.md section 1). Shared by the store (./index.ts) and the
// migrations (./migrate.ts) so both speak to the same schema.
//
//   catalogs  id       -> Catalog
//   photos    id       -> PersistedPhoto (PhotoEntry + sizeBytes, no hasHandle)
//   thumbs    photoId  -> Blob (JPEG, 512 px long edge)
//   handles   photoId  -> FileSystemFileHandle
//   styles    id       -> StyleRecord (Preset + folder + createdAt)
//   settings  key      -> arbitrary JSON value (active catalog, view prefs)
//
// Source RAW bytes are never stored here: handles (with a permission
// re-request on read) or session-only File references provide them.

export const DB_NAME = 'lumiere.v1';
/**
 * SCHEMA version, not name version: it stayed at 2 across the rename, because
 * the store layout below is the same one `photolab.v2` carried and the copy in
 * ./migrate.ts moves rows between two databases of identical shape.
 */
export const DB_VERSION = 2;

export const CATALOGS = 'catalogs';
export const PHOTOS = 'photos';
export const THUMBS = 'thumbs';
export const HANDLES = 'handles';
export const STYLES = 'styles';
export const SETTINGS = 'settings';
/**
 * RAW bytes of photographs restored from a .lumiere bundle that carried its
 * originals. This is the ONE documented exception to "source bytes are never
 * stored in IndexedDB": such a photograph has no file on disk to point a
 * handle at, so without this the import would be unopenable the moment the
 * page reloads. Photographs added from disk still keep only a handle.
 */
export const ORIGINALS = 'originals';

export const ALL_STORES =
  [CATALOGS, PHOTOS, THUMBS, HANDLES, STYLES, SETTINGS, ORIGINALS] as const;

// The two databases this one replaces. BOTH NAMES ARE HISTORY AND MUST NOT BE
// RENAMED: they are what exists on the disk of someone who has been running the
// application, and a migration that looks for the wrong name silently presents
// itself as a first run with an empty catalog. Each is opened read-only, copied
// from, and left exactly where it was (./migrate.ts explains why nothing is
// deleted).

/** The database the previous name wrote. Same schema as this one, row for row. */
export const LEGACY_DB_NAME = 'photolab.v2';
/** The database before that: a different schema, converted rather than copied. */
export const V1_DB_NAME = 'photolab.catalog.v1';
export const V1_ENTRIES = 'entries';
export const V1_THUMBS = 'thumbs';
export const V1_HANDLES = 'handles';
/** The localStorage key presets used to live in; read once, never written. */
export const V1_PRESETS_KEY = 'photolab.presets.v1';

export function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

export function idbFactory(): IDBFactory | null {
  return (globalThis as { indexedDB?: IDBFactory }).indexedDB ?? null;
}

/** Open (and create/upgrade) `lumiere.v1`. Resolves null when IDB is unusable. */
export function openDb(onWarn: (msg: string, err?: unknown) => void): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    const idb = idbFactory();
    if (!idb) {
      onWarn('IndexedDB unavailable; catalog is session-only');
      resolve(null);
      return;
    }
    try {
      const req = idb.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        for (const s of ALL_STORES) {
          if (!d.objectStoreNames.contains(s)) d.createObjectStore(s);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        onWarn('IndexedDB open failed; catalog is session-only', req.error);
        resolve(null);
      };
    } catch (err) {
      onWarn('IndexedDB open threw; catalog is session-only', err);
      resolve(null);
    }
  });
}

/**
 * Write many records into one store in a single transaction. Requests are
 * issued synchronously and awaited together, because an IndexedDB transaction
 * auto-commits as soon as its request queue drains — awaiting between puts
 * would close it and turn the rest into TransactionInactiveError.
 */
export async function bulkPut(
  db: IDBDatabase, store: string, rows: Iterable<{ key: IDBValidKey; value: unknown }>,
): Promise<number> {
  const list = [...rows];
  if (list.length === 0) return 0;
  const st = db.transaction(store, 'readwrite').objectStore(store);
  const pending = list.map((r) => idbReq(st.put(r.value, r.key)));
  await Promise.all(pending);
  return list.length;
}

/** Delete many keys from one store in a single transaction. */
export async function bulkDelete(
  db: IDBDatabase, store: string, keys: Iterable<IDBValidKey>,
): Promise<number> {
  const list = [...keys];
  if (list.length === 0) return 0;
  const st = db.transaction(store, 'readwrite').objectStore(store);
  const pending = list.map((k) => idbReq(st.delete(k)));
  await Promise.all(pending);
  return list.length;
}

export async function getAllFrom(db: IDBDatabase, store: string): Promise<unknown[]> {
  const st = db.transaction(store, 'readonly').objectStore(store);
  return (await idbReq(st.getAll())) as unknown[];
}

export async function getAllKeysFrom(db: IDBDatabase, store: string): Promise<IDBValidKey[]> {
  const st = db.transaction(store, 'readonly').objectStore(store);
  return (await idbReq(st.getAllKeys())) as IDBValidKey[];
}

export async function getOne(db: IDBDatabase, store: string, key: IDBValidKey): Promise<unknown> {
  const st = db.transaction(store, 'readonly').objectStore(store);
  return idbReq(st.get(key));
}
