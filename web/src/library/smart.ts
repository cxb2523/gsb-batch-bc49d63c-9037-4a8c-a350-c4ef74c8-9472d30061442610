// Smart albums and the remaining library facets (docs/catalog.md section 6).
//
// Section 6 asks for two things on top of the v0.5 filter:
//
//   * the facets that were still missing — camera, lens, ISO range, date range
//     (and keywords as tags rather than as substrings of the text search),
//   * "a filter set can be saved to the catalog as a smart album": a named,
//     stored LibraryFilter that is re-evaluated live, listed next to catalogs.
//
// LibraryFilter is frozen in ../types, so the new facets are declared here as
// an OPTIONAL extension of it (`LibraryFilterV7`). A filter object that carries
// none of them behaves exactly as before and costs exactly nothing: the
// compiler returns null and ./index.ts skips the facet test entirely. That is
// deliberate — the 10 000-entry budget of docs/product.md finding 2 must not be
// paid by users who never touch a facet.
//
// Smart albums are stored through `CatalogStore.getSetting/setSetting`, which
// the frozen contract already provides, so this file needs no store additions.
// The stored blob is untrusted like every other persisted record: it is
// sanitized on every read.
//
// Pure data plus the two settings calls: no DOM, no IndexedDB.

import type {
  ColorLabel, Flag, LibraryFilter, PhotoEntry, Rating, SortKey,
} from '../types';
import { clampNum, isFiniteNumber } from './validate';

// ---------------------------------------------------------------------------
// The facets
// ---------------------------------------------------------------------------

/**
 * The v0.7 facets. Every one is "no constraint" when null, so
 * `{...someLibraryFilter}` is already a valid LibraryFilterV7.
 *
 * Two decisions worth stating, because both are places a filter could quietly
 * lie about what it selected:
 *
 *  * **Unknown excludes.** A camera, lens, ISO or capture-date constraint
 *    drops entries that do not carry that value at all. An unscanned frame has
 *    no EXIF yet; claiming it is "not a Canon" would be wrong, but so would
 *    quietly including it in "Canon only". Excluding is the answer the
 *    photographer can see and correct (the offline/hasEdits facets already
 *    work this way).
 *  * **Dates are capture dates by default.** `dateField` may select `addedAt`
 *    ("everything I imported last week"), but the default is the date the
 *    photograph was taken, which is what a date range means about a picture.
 */
export interface FilterFacets {
  /** "make model" as the library shows it, case-insensitive exact match. */
  cameras: string[] | null;
  /** ImageMeta.lens, case-insensitive exact match. */
  lenses: string[] | null;
  /** Tags, case-insensitive exact match (the text facet does substrings). */
  keywords: string[] | null;
  /** 'any' = at least one tag, 'all' = every tag. Default 'any'. */
  keywordsMode: 'any' | 'all';
  isoMin: number | null;
  isoMax: number | null;
  dateField: 'capturedAt' | 'addedAt';
  /** Epoch ms, inclusive. */
  dateFrom: number | null;
  dateTo: number | null;
}

/** A LibraryFilter that may carry the v0.7 facets. */
export type LibraryFilterV7 = LibraryFilter & Partial<FilterFacets>;

/** Every constraint off: the filter the library opens with. */
export const ALL_PHOTOS: LibraryFilterV7 = {
  minRating: 0,
  flags: null,
  text: '',
  labels: null,
  hasEdits: false,
  variantsOnly: false,
  offlineOnly: false,
  cameras: null,
  lenses: null,
  keywords: null,
  keywordsMode: 'any',
  isoMin: null,
  isoMax: null,
  dateField: 'capturedAt',
  dateFrom: null,
  dateTo: null,
};

/** Bounds on stored filter content: a settings blob is untrusted input. */
const MAX_FACET_VALUES = 256;
const MAX_FACET_VALUE_LEN = 200;
const MAX_TEXT_LEN = 500;

function stringList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of v) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim().slice(0, MAX_FACET_VALUE_LEN);
    if (s === '') continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= MAX_FACET_VALUES) break;
  }
  // An empty list is a constraint nothing satisfies, which is never what a
  // user means; treat it as "no constraint", exactly as `flags: []` would be
  // meaningless. Callers wanting "nothing" clear the album instead.
  return out.length === 0 ? null : out;
}

function numOrNull(v: unknown, min: number, max: number): number | null {
  return isFiniteNumber(v) ? clampNum(v, min, max) : null;
}

/** Epoch-ms bound. Years 1900..2200 keeps a corrupt value out of the compare. */
const MIN_DATE = Date.UTC(1900, 0, 1);
const MAX_DATE = Date.UTC(2200, 0, 1);

/**
 * Validate a filter that came from storage, a bundle or a URL. Never throws;
 * every unusable field falls back to "no constraint".
 */
export function sanitizeFilter(v: unknown): LibraryFilterV7 {
  const out: LibraryFilterV7 = { ...ALL_PHOTOS };
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  const src = v as Record<string, unknown>;

  if (isFiniteNumber(src.minRating)) {
    out.minRating = clampNum(Math.round(src.minRating), 0, 5) as Rating;
  }
  if (Array.isArray(src.flags)) {
    const flags = src.flags.filter(
      (f): f is Flag => f === 'none' || f === 'pick' || f === 'reject',
    );
    out.flags = flags.length > 0 ? [...new Set(flags)] : null;
  }
  if (typeof src.text === 'string') out.text = src.text.slice(0, MAX_TEXT_LEN);
  if (Array.isArray(src.labels)) {
    const labels = src.labels.filter(
      (l): l is ColorLabel => typeof l === 'number' && Number.isInteger(l) && l >= 0 && l <= 5,
    );
    out.labels = labels.length > 0 ? [...new Set(labels)] : null;
  }
  out.hasEdits = src.hasEdits === true;
  out.variantsOnly = src.variantsOnly === true;
  out.offlineOnly = src.offlineOnly === true;

  out.cameras = stringList(src.cameras);
  out.lenses = stringList(src.lenses);
  out.keywords = stringList(src.keywords);
  out.keywordsMode = src.keywordsMode === 'all' ? 'all' : 'any';
  const isoMin = numOrNull(src.isoMin, 1, 4_000_000);
  const isoMax = numOrNull(src.isoMax, 1, 4_000_000);
  // A reversed range selects nothing at all; swapping is what the user meant.
  out.isoMin = isoMin !== null && isoMax !== null ? Math.min(isoMin, isoMax) : isoMin;
  out.isoMax = isoMin !== null && isoMax !== null ? Math.max(isoMin, isoMax) : isoMax;
  out.dateField = src.dateField === 'addedAt' ? 'addedAt' : 'capturedAt';
  const from = numOrNull(src.dateFrom, MIN_DATE, MAX_DATE);
  const to = numOrNull(src.dateTo, MIN_DATE, MAX_DATE);
  out.dateFrom = from !== null && to !== null ? Math.min(from, to) : from;
  out.dateTo = from !== null && to !== null ? Math.max(from, to) : to;
  return out;
}

/** True when the filter constrains nothing (the library's "All photographs"). */
export function isEmptyFilter(f: LibraryFilterV7): boolean {
  return (f.minRating ?? 0) === 0
    && f.flags == null && (f.text ?? '').trim() === '' && f.labels == null
    && f.hasEdits !== true && f.variantsOnly !== true && f.offlineOnly !== true
    && compileFacets(f) === null;
}

// ---------------------------------------------------------------------------
// The compiled matcher
// ---------------------------------------------------------------------------

export interface CompiledFacets {
  cameras: Set<string> | null;
  lenses: Set<string> | null;
  keywords: string[] | null;
  keywordsAll: boolean;
  isoMin: number;
  isoMax: number;
  isoConstrained: boolean;
  dateFrom: number;
  dateTo: number;
  dateConstrained: boolean;
  useCapturedAt: boolean;
}

/**
 * Pre-lower the string sets and resolve the open bounds ONCE per list() call
 * rather than once per entry. Returns null when no facet constrains anything,
 * which is the fast path every pre-v0.7 filter takes.
 */
export function compileFacets(f: LibraryFilterV7): CompiledFacets | null {
  const cameras = f.cameras && f.cameras.length > 0
    ? new Set(f.cameras.map((s) => s.toLowerCase())) : null;
  const lenses = f.lenses && f.lenses.length > 0
    ? new Set(f.lenses.map((s) => s.toLowerCase())) : null;
  const keywords = f.keywords && f.keywords.length > 0
    ? f.keywords.map((s) => s.toLowerCase()) : null;
  let isoMin = isFiniteNumber(f.isoMin) ? f.isoMin : null;
  let isoMax = isFiniteNumber(f.isoMax) ? f.isoMax : null;
  let dateFrom = isFiniteNumber(f.dateFrom) ? f.dateFrom : null;
  let dateTo = isFiniteNumber(f.dateTo) ? f.dateTo : null;
  // A reversed range selects nothing at all, which is never what dragging two
  // handles past each other meant. Normalized HERE and not only in
  // sanitizeFilter, so a filter handed straight to list() behaves the same as
  // one that came out of storage.
  if (isoMin !== null && isoMax !== null && isoMin > isoMax) {
    [isoMin, isoMax] = [isoMax, isoMin];
  }
  if (dateFrom !== null && dateTo !== null && dateFrom > dateTo) {
    [dateFrom, dateTo] = [dateTo, dateFrom];
  }
  const isoConstrained = isoMin !== null || isoMax !== null;
  const dateConstrained = dateFrom !== null || dateTo !== null;
  if (!cameras && !lenses && !keywords && !isoConstrained && !dateConstrained) return null;
  return {
    cameras,
    lenses,
    keywords,
    keywordsAll: f.keywordsMode === 'all',
    isoMin: isoMin ?? -Infinity,
    isoMax: isoMax ?? Infinity,
    isoConstrained,
    dateFrom: dateFrom ?? -Infinity,
    dateTo: dateTo ?? Infinity,
    dateConstrained,
    useCapturedAt: f.dateField !== 'addedAt',
  };
}

/** "make model", the label the camera sort and the facet list both use. */
export function cameraLabelOf(e: PhotoEntry): string | null {
  const m = e.meta;
  if (!m) return null;
  const make = typeof m.camera_make === 'string' ? m.camera_make : '';
  const model = typeof m.camera_model === 'string' ? m.camera_model : '';
  const s = `${make} ${model}`.trim();
  return s === '' ? null : s;
}

export function lensOf(e: PhotoEntry): string | null {
  const lens = e.meta?.lens;
  if (typeof lens !== 'string') return null;
  const s = lens.trim();
  return s === '' ? null : s;
}

/** One entry against the compiled facets. Hot: called per entry per list(). */
export function matchesFacets(e: PhotoEntry, c: CompiledFacets): boolean {
  if (c.cameras !== null) {
    const label = cameraLabelOf(e);
    if (label === null || !c.cameras.has(label.toLowerCase())) return false;
  }
  if (c.lenses !== null) {
    const lens = lensOf(e);
    if (lens === null || !c.lenses.has(lens.toLowerCase())) return false;
  }
  if (c.isoConstrained) {
    const iso = e.meta?.iso;
    if (!isFiniteNumber(iso) || iso < c.isoMin || iso > c.isoMax) return false;
  }
  if (c.dateConstrained) {
    const t = c.useCapturedAt ? e.capturedAt : e.addedAt;
    if (!isFiniteNumber(t) || t < c.dateFrom || t > c.dateTo) return false;
  }
  if (c.keywords !== null) {
    const kws = e.keywords;
    if (kws.length === 0) return false;
    if (c.keywordsAll) {
      for (const want of c.keywords) {
        let hit = false;
        for (const k of kws) {
          if (k.toLowerCase() === want) { hit = true; break; }
        }
        if (!hit) return false;
      }
    } else {
      let hit = false;
      outer: for (const k of kws) {
        const lk = k.toLowerCase();
        for (const want of c.keywords) {
          if (lk === want) { hit = true; break outer; }
        }
      }
      if (!hit) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Facet index (what the interface offers as choices)
// ---------------------------------------------------------------------------

export interface FacetCount { value: string; count: number }

export interface FacetIndex {
  cameras: FacetCount[];
  lenses: FacetCount[];
  keywords: FacetCount[];
  /** null when no entry carries an ISO / a capture date at all. */
  isoRange: { min: number; max: number } | null;
  capturedRange: { min: number; max: number } | null;
  addedRange: { min: number; max: number } | null;
}

function tally(map: Map<string, FacetCount>, value: string | null): void {
  if (value === null) return;
  const key = value.toLowerCase();
  const hit = map.get(key);
  if (hit) hit.count += 1;
  else map.set(key, { value, count: 1 });
}

function sortedCounts(map: Map<string, FacetCount>): FacetCount[] {
  return [...map.values()].sort((a, b) => (b.count - a.count)
    || a.value.localeCompare(b.value, undefined, { numeric: true, sensitivity: 'base' }));
}

/**
 * Everything the facet controls can offer, in one pass: which cameras, lenses
 * and tags this catalog actually contains (with counts, most used first) and
 * the real bounds of its ISO and dates. "Autocomplete from existing" of
 * docs/catalog.md section 6, computed rather than remembered.
 */
export function collectFacets(entries: PhotoEntry[]): FacetIndex {
  const cameras = new Map<string, FacetCount>();
  const lenses = new Map<string, FacetCount>();
  const keywords = new Map<string, FacetCount>();
  let isoMin = Infinity;
  let isoMax = -Infinity;
  let capMin = Infinity;
  let capMax = -Infinity;
  let addMin = Infinity;
  let addMax = -Infinity;
  for (const e of entries) {
    tally(cameras, cameraLabelOf(e));
    tally(lenses, lensOf(e));
    for (const k of e.keywords) tally(keywords, k);
    const iso = e.meta?.iso;
    if (isFiniteNumber(iso)) {
      if (iso < isoMin) isoMin = iso;
      if (iso > isoMax) isoMax = iso;
    }
    if (isFiniteNumber(e.capturedAt)) {
      if (e.capturedAt < capMin) capMin = e.capturedAt;
      if (e.capturedAt > capMax) capMax = e.capturedAt;
    }
    if (isFiniteNumber(e.addedAt)) {
      if (e.addedAt < addMin) addMin = e.addedAt;
      if (e.addedAt > addMax) addMax = e.addedAt;
    }
  }
  return {
    cameras: sortedCounts(cameras),
    lenses: sortedCounts(lenses),
    keywords: sortedCounts(keywords),
    isoRange: isoMin <= isoMax ? { min: isoMin, max: isoMax } : null,
    capturedRange: capMin <= capMax ? { min: capMin, max: capMax } : null,
    addedRange: addMin <= addMax ? { min: addMin, max: addMax } : null,
  };
}

// ---------------------------------------------------------------------------
// Smart albums
// ---------------------------------------------------------------------------

/** A saved filter, stored in the catalog and re-evaluated on every read. */
export interface SmartAlbum {
  id: string;
  name: string;
  /** The catalog it belongs to; the library lists it alongside catalogs. */
  catalogId: string;
  filter: LibraryFilterV7;
  sort: SortKey;
  desc: boolean;
  createdAt: number;
  modifiedAt: number;
}

/** Settings key holding every album of every catalog, as one array. */
export const SETTING_SMART_ALBUMS = 'smartAlbums';

const MAX_ALBUMS = 128;
const MAX_ALBUM_NAME = 120;
const SORT_KEYS = new Set<string>(['addedAt', 'capturedAt', 'name', 'rating', 'camera']);

/** The store surface smart albums need. CatalogStore satisfies it as-is. */
export interface SmartAlbumStore {
  getSetting<T>(key: string, fallback: T): Promise<T>;
  setSetting(key: string, value: unknown): Promise<void>;
  list(sort: SortKey, desc: boolean, filter: LibraryFilter): Promise<PhotoEntry[]>;
  activeCatalogId(): string;
}

export function sanitizeSmartAlbum(raw: unknown): SmartAlbum | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || r.id === '') return null;
  if (typeof r.name !== 'string' || r.name.trim() === '') return null;
  if (typeof r.catalogId !== 'string' || r.catalogId === '') return null;
  return {
    id: r.id,
    name: r.name.trim().slice(0, MAX_ALBUM_NAME),
    catalogId: r.catalogId,
    filter: sanitizeFilter(r.filter),
    sort: typeof r.sort === 'string' && SORT_KEYS.has(r.sort) ? (r.sort as SortKey) : 'addedAt',
    desc: r.desc === true,
    createdAt: isFiniteNumber(r.createdAt) ? r.createdAt : 0,
    modifiedAt: isFiniteNumber(r.modifiedAt) ? r.modifiedAt : 0,
  };
}

async function readAlbums(store: SmartAlbumStore): Promise<SmartAlbum[]> {
  const raw = await store.getSetting<unknown>(SETTING_SMART_ALBUMS, []);
  if (!Array.isArray(raw)) return [];
  const out: SmartAlbum[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const a = sanitizeSmartAlbum(r);
    if (!a || seen.has(a.id)) continue;
    seen.add(a.id);
    out.push(a);
    if (out.length >= MAX_ALBUMS) break;
  }
  return out;
}

async function writeAlbums(store: SmartAlbumStore, albums: SmartAlbum[]): Promise<void> {
  await store.setSetting(SETTING_SMART_ALBUMS, albums.slice(0, MAX_ALBUMS));
}

function byName(a: SmartAlbum, b: SmartAlbum): number {
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    || (a.createdAt - b.createdAt);
}

/**
 * Albums of one catalog (the active one by default), name-sorted so the list
 * next to the catalogs is stable.
 */
export async function listSmartAlbums(
  store: SmartAlbumStore, catalogId?: string,
): Promise<SmartAlbum[]> {
  const want = catalogId ?? store.activeCatalogId();
  return (await readAlbums(store)).filter((a) => a.catalogId === want).sort(byName);
}

/** Every album, of every catalog. Used by the manager and by pruning. */
export async function listAllSmartAlbums(store: SmartAlbumStore): Promise<SmartAlbum[]> {
  return (await readAlbums(store)).sort(byName);
}

/**
 * Save the current filter as a named album, or update an existing one when
 * `id` names one. Returns the stored record.
 */
export async function saveSmartAlbum(
  store: SmartAlbumStore,
  spec: {
    id?: string; name: string; catalogId?: string;
    filter: LibraryFilterV7; sort?: SortKey; desc?: boolean;
  },
  nowMs: number = Date.now(),
): Promise<SmartAlbum> {
  const albums = await readAlbums(store);
  const name = spec.name.trim() === '' ? 'Untitled album' : spec.name.trim();
  const existing = spec.id ? albums.find((a) => a.id === spec.id) : undefined;
  const album: SmartAlbum = {
    id: existing?.id ?? spec.id ?? crypto.randomUUID(),
    name: name.slice(0, MAX_ALBUM_NAME),
    catalogId: existing?.catalogId ?? spec.catalogId ?? store.activeCatalogId(),
    filter: sanitizeFilter(spec.filter),
    sort: spec.sort && SORT_KEYS.has(spec.sort) ? spec.sort : (existing?.sort ?? 'addedAt'),
    desc: spec.desc ?? existing?.desc ?? false,
    createdAt: existing?.createdAt ?? nowMs,
    modifiedAt: nowMs,
  };
  const next = existing
    ? albums.map((a) => (a.id === album.id ? album : a))
    : [...albums, album];
  if (next.length > MAX_ALBUMS) {
    throw new Error(`a catalog holds at most ${MAX_ALBUMS} smart albums`);
  }
  await writeAlbums(store, next);
  return album;
}

export async function renameSmartAlbum(
  store: SmartAlbumStore, id: string, name: string, nowMs: number = Date.now(),
): Promise<boolean> {
  const albums = await readAlbums(store);
  const hit = albums.find((a) => a.id === id);
  const next = name.trim();
  if (!hit || next === '' || hit.name === next) return false;
  hit.name = next.slice(0, MAX_ALBUM_NAME);
  hit.modifiedAt = nowMs;
  await writeAlbums(store, albums);
  return true;
}

export async function deleteSmartAlbum(store: SmartAlbumStore, id: string): Promise<boolean> {
  const albums = await readAlbums(store);
  const next = albums.filter((a) => a.id !== id);
  if (next.length === albums.length) return false;
  await writeAlbums(store, next);
  return true;
}

/**
 * Drop albums whose catalog is gone. Deleting a catalog deletes its records;
 * `CatalogStore` has no "delete setting", so the albums are swept here instead
 * of being left to accumulate invisibly.
 */
export async function pruneSmartAlbums(
  store: SmartAlbumStore, liveCatalogIds: Iterable<string>,
): Promise<number> {
  const live = new Set(liveCatalogIds);
  const albums = await readAlbums(store);
  const next = albums.filter((a) => live.has(a.catalogId));
  if (next.length === albums.length) return 0;
  await writeAlbums(store, next);
  return albums.length - next.length;
}

/**
 * Evaluate an album against the live catalog. `store.list` is scoped to the
 * ACTIVE catalog by the frozen contract, so an album of another catalog cannot
 * be evaluated without switching to it — that is reported rather than silently
 * returning the wrong catalog's photographs.
 */
export async function evaluateSmartAlbum(
  store: SmartAlbumStore, album: SmartAlbum,
): Promise<PhotoEntry[]> {
  if (album.catalogId !== store.activeCatalogId()) {
    throw new Error(
      `smart album "${album.name}" belongs to another catalog; activate it first`,
    );
  }
  return store.list(album.sort, album.desc, album.filter);
}

export type EntryPredicate = (e: PhotoEntry) => boolean;

/**
 * THE definition of what a filter selects — compiled once, then run per entry.
 * The catalog store's list() uses this and so does anything holding a snapshot
 * of entries (the cull view, a contact-sheet selection), so there is exactly
 * one place where "does this photograph match" is decided.
 *
 * `editedIds` supplies what the store's own index knows: which entries carry a
 * develop state that differs from the default. Without it, `hasEdits` falls
 * back to "editState is not null" — the same answer for every entry a catalog
 * actually wrote, and the only one available to a caller holding a plain array.
 *
 * Order is deliberate: the numeric and set tests, which are a few machine
 * instructions each, run before the facet block, and the text search — the only
 * test that builds a string per entry — runs last.
 */
export function makeMatcher(
  filter: LibraryFilterV7, editedIds?: ReadonlySet<string>,
): EntryPredicate {
  const minRating = filter.minRating ?? 0;
  const flags = filter.flags ?? null;
  const labels = filter.labels ?? null;
  const wantEdits = filter.hasEdits === true;
  const wantVariants = filter.variantsOnly === true;
  const wantOffline = filter.offlineOnly === true;
  const facets = compileFacets(filter);
  const needle = (filter.text ?? '').trim().toLowerCase();
  return (e: PhotoEntry): boolean => {
    if (e.rating < minRating) return false;
    if (flags !== null && !flags.includes(e.flag)) return false;
    if (labels !== null && !labels.includes(e.colorLabel)) return false;
    if (wantEdits && (editedIds ? !editedIds.has(e.id) : e.editState === null)) return false;
    if (wantVariants && e.variantOf === null) return false;
    if (wantOffline && !e.offline) return false;
    if (facets !== null && !matchesFacets(e, facets)) return false;
    if (needle !== '') {
      const m = e.meta;
      const make = typeof m?.camera_make === 'string' ? m.camera_make : '';
      const model = typeof m?.camera_model === 'string' ? m.camera_model : '';
      let hay = `${e.name}\n${make}\n${model}`;
      if (e.keywords.length > 0) hay += `\n${e.keywords.join('\n')}`;
      if (!hay.toLowerCase().includes(needle)) return false;
    }
    return true;
  };
}

/** Evaluate a filter over an array in memory, with the same predicate list() runs. */
export function selectEntries(
  entries: PhotoEntry[], filter: LibraryFilterV7, editedIds?: ReadonlySet<string>,
): PhotoEntry[] {
  return entries.filter(makeMatcher(filter, editedIds));
}
