// Sidecar ↔ catalog synchronisation (docs/product.md finding 1).
//
// Three jobs, in the order a photographer meets them:
//
//   writeSidecars…     after editing, put the develop state next to the RAW
//   applySidecar…      when a folder is imported or relinked, read it back
//   rebuildCatalogFromFolder
//                      point the app at a folder and get the catalog back —
//                      photographs, ratings, flags, labels, keywords, develop
//                      states, variants and snapshots — with no database, no
//                      bundle and no previous installation involved. That is
//                      the claim finding 1 makes, and this function is it.
//
// THE CONFLICT RULE lives in ./format.ts (`resolveConflict`) with its full
// justification. In one line: last-modified wins, ordered against a per-photo
// sync mark, and with no mark the sidecar wins only over a catalog record that
// carries no work — never silently over one that does.
//
// SETTINGS this module owns (through the frozen getSetting/setSetting):
//
//   sidecar.mode              { [catalogId]: 'off' | 'auto' | 'always' }
//   sidecar.sync.<catalogId>  { [photoId]: writtenAtMs we last agreed on }
//
// The mode is per catalog, as finding 1 asks: 'auto' (the default) writes when
// the source folder is writable and stays quiet when it is not, 'always' also
// surfaces the failures, 'off' never writes at all.

import type { PhotoEntry, SortKey, Snapshot, LibraryFilter } from '../types';
import {
  buildSidecar, recordFromEntry, recordHasWork, resolveConflict, sidecarPayloadJson, stateOf,
} from './format';
import type { ConflictReason, Sidecar, SidecarPhoto } from './format';
import {
  isSourceName, readSidecar, readSidecarHandle, scanFolder, scanKey, writeSidecar,
} from './fs';
import type {
  DirHandleLike, FolderScan, SidecarReadResult, SidecarWriteStatus,
} from './fs';

// ---------------------------------------------------------------------------
// Store surface
// ---------------------------------------------------------------------------

/**
 * What this module needs from the catalog. `CatalogStore` satisfies it as
 * declared — nothing here is an addition to the frozen contract. (What IS
 * missing from it, and worked around below, is listed in the module report:
 * a per-photo modified-at, snapshot restore, and variant creation with a
 * chosen state.)
 */
export interface SidecarCatalogDeps {
  activeCatalogId(): string;
  list(sort: SortKey, desc: boolean, filter: LibraryFilter): Promise<PhotoEntry[]>;
  get(id: string): Promise<PhotoEntry | null>;
  update(id: string, patch: Partial<Pick<PhotoEntry,
    'rating' | 'flag' | 'editState' | 'meta' | 'capturedAt' | 'width' | 'height'
    | 'colorLabel' | 'keywords'>>): Promise<void>;
  createVariant(id: string, fromDefault: boolean): Promise<PhotoEntry>;
  saveSnapshot(id: string, name: string): Promise<Snapshot>;
  addHandles(handles: unknown[]): Promise<PhotoEntry[]>;
  getSetting<T>(key: string, fallback: T): Promise<T>;
  setSetting(key: string, value: unknown): Promise<void>;
}

// ---------------------------------------------------------------------------
// The per-catalog setting
// ---------------------------------------------------------------------------

/**
 * 'auto'   write when the folder proves writable, stay silent when it does not
 *          (finding 1's "on by default when the source folder is writable")
 * 'always' write, and report every failure so the user can fix the folder
 * 'off'    never write; reading a sidecar still works
 */
export type SidecarMode = 'off' | 'auto' | 'always';

export const SETTING_SIDECAR_MODE = 'sidecar.mode';
export const DEFAULT_SIDECAR_MODE: SidecarMode = 'auto';

function syncKey(catalogId: string): string {
  return `sidecar.sync.${catalogId}`;
}

export async function getSidecarMode(
  deps: SidecarCatalogDeps, catalogId?: string,
): Promise<SidecarMode> {
  const id = catalogId ?? deps.activeCatalogId();
  const all = await deps.getSetting<unknown>(SETTING_SIDECAR_MODE, {});
  if (!all || typeof all !== 'object' || Array.isArray(all)) return DEFAULT_SIDECAR_MODE;
  const v = (all as Record<string, unknown>)[id];
  return v === 'off' || v === 'always' || v === 'auto' ? v : DEFAULT_SIDECAR_MODE;
}

export async function setSidecarMode(
  deps: SidecarCatalogDeps, catalogId: string, mode: SidecarMode,
): Promise<void> {
  const all = await deps.getSetting<unknown>(SETTING_SIDECAR_MODE, {});
  const next: Record<string, unknown> =
    all && typeof all === 'object' && !Array.isArray(all)
      ? { ...(all as Record<string, unknown>) } : {};
  next[catalogId] = mode;
  await deps.setSetting(SETTING_SIDECAR_MODE, next);
}

// ---------------------------------------------------------------------------
// Sync marks
// ---------------------------------------------------------------------------

/**
 * `writtenAtMs` of the sidecar as of the last time this catalog and that file
 * agreed. Held as one record per catalog and written once per run rather than
 * once per photograph: a batch (import, relink, write-all) therefore costs one
 * settings write, not ten thousand.
 */
export interface SyncMarks {
  catalogId: string;
  marks: Record<string, number>;
  dirty: boolean;
}

export async function loadSyncMarks(
  deps: SidecarCatalogDeps, catalogId?: string,
): Promise<SyncMarks> {
  const id = catalogId ?? deps.activeCatalogId();
  const raw = await deps.getSetting<unknown>(syncKey(id), {});
  const marks: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) marks[k] = v;
    }
  }
  return { catalogId: id, marks, dirty: false };
}

export function markSynced(m: SyncMarks, photoId: string, writtenAtMs: number): void {
  if (m.marks[photoId] === writtenAtMs) return;
  m.marks[photoId] = writtenAtMs;
  m.dirty = true;
}

export function syncedAt(m: SyncMarks, photoId: string): number | null {
  const v = m.marks[photoId];
  return typeof v === 'number' ? v : null;
}

/**
 * Persist the marks, dropping any whose photograph is gone. `CatalogStore` has
 * no delete-setting, so the map is swept here instead of growing forever.
 */
export async function saveSyncMarks(
  deps: SidecarCatalogDeps, m: SyncMarks, liveIds?: ReadonlySet<string>,
): Promise<void> {
  if (liveIds) {
    for (const id of Object.keys(m.marks)) {
      if (!liveIds.has(id)) {
        delete m.marks[id];
        m.dirty = true;
      }
    }
  }
  if (!m.dirty) return;
  await deps.setSetting(syncKey(m.catalogId), m.marks);
  m.dirty = false;
}

// ---------------------------------------------------------------------------
// Grouping: one sidecar per source file, all its variants inside
// ---------------------------------------------------------------------------

export interface SidecarGroup {
  sourceName: string;
  sizeBytes: number | null;
  /** Parent first, then variants in add order. */
  entries: PhotoEntry[];
  read(): Promise<SidecarReadResult>;
}

function orderGroup(entries: PhotoEntry[]): PhotoEntry[] {
  return [...entries].sort((a, b) => {
    const av = a.variantOf === null ? 0 : 1;
    const bv = b.variantOf === null ? 0 : 1;
    if (av !== bv) return av - bv;
    if (a.addedAt !== b.addedAt) return a.addedAt - b.addedAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function groupByName(entries: PhotoEntry[]): Map<string, PhotoEntry[]> {
  const out = new Map<string, PhotoEntry[]>();
  for (const e of entries) {
    const hit = out.get(e.name);
    if (hit) hit.push(e);
    else out.set(e.name, [e]);
  }
  for (const [k, v] of out) out.set(k, orderGroup(v));
  return out;
}

/**
 * Groups against one directory: the sidecar is read by name, beside the file.
 * This is the relink / "write my edits out" path.
 */
export function groupsFromDirectory(
  dir: DirHandleLike, entries: PhotoEntry[], sizes?: ReadonlyMap<string, number>,
): SidecarGroup[] {
  const out: SidecarGroup[] = [];
  for (const [name, group] of groupByName(entries)) {
    const size = sizes?.get(group[0].id);
    out.push({
      sourceName: name,
      sizeBytes: typeof size === 'number' && size >= 0 ? size : null,
      entries: group,
      read: () => readSidecar(dir, name),
    });
  }
  return out;
}

/**
 * Groups against an already-walked folder: the handle is the one the scan
 * found, so no second directory lookup happens and nested folders pair
 * correctly (a sidecar only ever describes the file beside it).
 */
export function groupsFromScan(
  scan: FolderScan, entries: PhotoEntry[],
): { groups: SidecarGroup[]; unmatched: PhotoEntry[] } {
  // Matching is by filename, and only when that name is unique in the whole
  // folder tree: a PhotoEntry does not carry its source size (see the
  // contract-gap note in the module report), so the name+size rule the
  // .lumiere relink uses is not available here. An ambiguous name is left
  // unmatched rather than paired with the wrong negative.
  const byName = new Map<string, { name: string; dir: string; size: number; count: number }>();
  for (const s of scan.sources) {
    const prev = byName.get(s.name.toLowerCase());
    if (prev) prev.count += 1;
    else byName.set(s.name.toLowerCase(), { name: s.name, dir: s.dir, size: s.size, count: 1 });
  }

  const buckets = new Map<string, { file: { name: string; dir: string; size: number }; entries: PhotoEntry[] }>();
  const unmatched: PhotoEntry[] = [];
  for (const e of entries) {
    const only = byName.get(e.name.toLowerCase());
    const file = only && only.count === 1 ? only : undefined;
    if (!file) {
      unmatched.push(e);
      continue;
    }
    const key = scanKey(file.dir, file.name);
    const hit = buckets.get(key);
    if (hit) hit.entries.push(e);
    else buckets.set(key, { file, entries: [e] });
  }

  const groups: SidecarGroup[] = [];
  for (const [key, b] of buckets) {
    const sc = scan.sidecars.get(key);
    groups.push({
      sourceName: b.file.name,
      sizeBytes: b.file.size >= 0 ? b.file.size : null,
      entries: orderGroup(b.entries),
      read: async (): Promise<SidecarReadResult> => (sc
        ? readSidecarHandle(sc.handle, b.file.name)
        : { status: 'absent', sidecar: null, repairs: [], text: null }),
    });
  }
  return { groups, unmatched };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export type PhotoWriteStatus =
  SidecarWriteStatus | 'disabled' | 'refused-newer' | 'not-in-folder';

export interface SidecarWriteReport {
  mode: SidecarMode;
  written: number;
  unchanged: number;
  failed: number;
  /** Everything that was neither written nor identical: disabled, read-only… */
  skipped: number;
  results: { sourceName: string; status: PhotoWriteStatus; error?: string }[];
}

/**
 * Write one sidecar per source file for the given entries.
 *
 * A file that is already identical is left alone (`unchanged`), which keeps a
 * re-run over an untouched folder from rewriting anything and keeps the
 * conflict rule's clock still. A file whose `formatVersion` is newer than this
 * build is REFUSED rather than overwritten: a newer lumiere wrote it, and
 * clobbering it would destroy fields this build cannot even represent.
 */
export async function writeSidecarsFor(
  deps: SidecarCatalogDeps,
  dir: DirHandleLike | null | undefined,
  entries: PhotoEntry[],
  opts: { sizes?: ReadonlyMap<string, number>; nowMs?: number; marks?: SyncMarks;
    mode?: SidecarMode; catalogId?: string } = {},
): Promise<SidecarWriteReport> {
  const catalogId = opts.catalogId ?? deps.activeCatalogId();
  const mode = opts.mode ?? await getSidecarMode(deps, catalogId);
  const report: SidecarWriteReport = {
    mode, written: 0, unchanged: 0, failed: 0, skipped: 0, results: [],
  };
  if (mode === 'off') {
    for (const name of groupByName(entries).keys()) {
      report.results.push({ sourceName: name, status: 'disabled' });
      report.skipped += 1;
    }
    return report;
  }
  const marks = opts.marks ?? await loadSyncMarks(deps, catalogId);
  const ownMarks = opts.marks === undefined;
  const now = opts.nowMs ?? Date.now();

  const groups = dir
    ? groupsFromDirectory(dir, entries, opts.sizes)
    : [...groupByName(entries)].map(([name, group]) => ({
      sourceName: name,
      sizeBytes: null,
      entries: group,
      read: async (): Promise<SidecarReadResult> =>
        ({ status: 'absent' as const, sidecar: null, repairs: [], text: null }),
    }));

  for (const g of groups) {
    // A catalog spans folders; this one folder holds only some of it. Writing
    // `IMG_0001.CR2.lumiere.json` into a folder that has no IMG_0001.CR2
    // would scatter orphan sidecars across the disk, so the source file has to
    // be there first.
    if (dir && !await sourcePresent(dir, g.sourceName)) {
      report.results.push({ sourceName: g.sourceName, status: 'not-in-folder' });
      report.skipped += 1;
      continue;
    }
    const existing = dir ? await g.read() : null;
    if (existing && existing.status === 'too-new') {
      report.results.push({
        sourceName: g.sourceName,
        status: 'refused-newer',
        error: 'the sidecar on disk was written by a newer lumiere',
      });
      report.skipped += 1;
      continue;
    }
    const sidecar = buildSidecar(g.sourceName, g.sizeBytes, g.entries, now);
    const currentPayload = sidecarPayloadJson(sidecar);
    const previousPayload = existing?.sidecar ? sidecarPayloadJson(existing.sidecar) : null;
    const res = await writeSidecar(dir, g.sourceName, sidecar, {
      previousPayload, currentPayload,
    });
    report.results.push({
      sourceName: g.sourceName, status: res.status, ...(res.error ? { error: res.error } : {}),
    });
    if (res.status === 'written') {
      report.written += 1;
      for (const e of g.entries) markSynced(marks, e.id, sidecar.writtenAtMs);
    } else if (res.status === 'unchanged') {
      report.unchanged += 1;
      // The mark is the timestamp OF THE FILE ON DISK, not of this run: the
      // file was not rewritten, so its writtenAtMs did not move.
      const at = existing?.sidecar?.writtenAtMs ?? sidecar.writtenAtMs;
      for (const e of g.entries) markSynced(marks, e.id, at);
    } else if (res.status === 'failed') {
      report.failed += 1;
    } else {
      report.skipped += 1;
    }
  }
  if (ownMarks) await saveSyncMarks(deps, marks);
  return report;
}

/** Is the source file itself in this folder? A NotFound is the only "no". */
async function sourcePresent(dir: DirHandleLike, sourceName: string): Promise<boolean> {
  try {
    await dir.getFileHandle(sourceName);
    return true;
  } catch (err) {
    const name = err && typeof err === 'object' && typeof (err as { name?: unknown }).name === 'string'
      ? (err as { name: string }).name : '';
    // Anything other than "it is not here" (permission, read-only) is left to
    // the write itself to report, with its own precise status.
    return name !== 'NotFoundError';
  }
}

/** Write the whole active catalog out. The "export my edits to disk" action. */
export async function writeCatalogSidecars(
  deps: SidecarCatalogDeps,
  dir: DirHandleLike | null | undefined,
  opts: { nowMs?: number; filter?: LibraryFilter } = {},
): Promise<SidecarWriteReport> {
  const filter: LibraryFilter = opts.filter ?? {
    minRating: 0, flags: null, text: '', labels: null,
    hasEdits: false, variantsOnly: false, offlineOnly: false,
  };
  const entries = await deps.list('addedAt', false, filter);
  return writeSidecarsFor(deps, dir, entries, { nowMs: opts.nowMs });
}

// ---------------------------------------------------------------------------
// Reading back
// ---------------------------------------------------------------------------

export interface SidecarConflict {
  sourceName: string;
  photoId: string;
  reason: ConflictReason;
}

export interface SidecarApplyReport {
  groups: number;
  sidecarsFound: number;
  sidecarsAbsent: number;
  sidecarsUnreadable: number;
  sidecarsTooNew: number;
  photosUpdated: number;
  photosIdentical: number;
  photosKept: number;
  variantsCreated: number;
  snapshotsRestored: number;
  conflicts: SidecarConflict[];
  repairs: string[];
}

function emptyApplyReport(): SidecarApplyReport {
  return {
    groups: 0, sidecarsFound: 0, sidecarsAbsent: 0, sidecarsUnreadable: 0, sidecarsTooNew: 0,
    photosUpdated: 0, photosIdentical: 0, photosKept: 0, variantsCreated: 0,
    snapshotsRestored: 0, conflicts: [], repairs: [],
  };
}

/**
 * Everything about a record that is the photographer's work, as canonical
 * JSON. Ids and variant links are excluded on purpose: they are catalog
 * bookkeeping, they differ between machines by design, and comparing them
 * would make every import look like a conflict.
 */
function workJson(r: SidecarPhoto): string {
  return JSON.stringify({
    rating: r.rating,
    flag: r.flag,
    colorLabel: r.colorLabel,
    keywords: r.keywords,
    capturedAt: r.capturedAt,
    width: r.width,
    height: r.height,
    meta: r.meta,
    editState: r.editState,
    snapshots: r.snapshots.map((s) => ({ name: s.name, state: s.state })),
  });
}

/** Apply one sidecar record onto one catalog entry. */
async function applyRecord(
  deps: SidecarCatalogDeps, entry: PhotoEntry, rec: SidecarPhoto, report: SidecarApplyReport,
): Promise<void> {
  await deps.update(entry.id, {
    rating: rec.rating,
    flag: rec.flag,
    colorLabel: rec.colorLabel,
    keywords: rec.keywords,
    capturedAt: rec.capturedAt,
    meta: rec.meta,
    ...(rec.width > 0 ? { width: rec.width } : {}),
    ...(rec.height > 0 ? { height: rec.height } : {}),
    editState: rec.editState,
  });
  // Snapshots have no restore path in the frozen CatalogStore: saveSnapshot
  // captures whatever the entry's develop state currently is. So each one is
  // staged through editState and the real state is written back last. Only
  // done when the entry has none, so a repeated import cannot duplicate them.
  if (rec.snapshots.length > 0 && entry.snapshots.length === 0) {
    for (const snap of rec.snapshots) {
      await deps.update(entry.id, { editState: snap.state });
      await deps.saveSnapshot(entry.id, snap.name);
      report.snapshotsRestored += 1;
    }
    await deps.update(entry.id, { editState: rec.editState });
  }
  report.photosUpdated += 1;
}

/**
 * Read each group's sidecar and merge it into the catalog under the conflict
 * rule. Never deletes a catalog entry and never deletes a sidecar: a
 * disagreement resolves to one side's content, never to nothing.
 */
export async function applySidecarGroups(
  deps: SidecarCatalogDeps,
  groups: SidecarGroup[],
  opts: { marks?: SyncMarks; catalogId?: string; createVariants?: boolean;
    restoreSnapshots?: boolean } = {},
): Promise<SidecarApplyReport> {
  const catalogId = opts.catalogId ?? deps.activeCatalogId();
  const marks = opts.marks ?? await loadSyncMarks(deps, catalogId);
  const ownMarks = opts.marks === undefined;
  const report = emptyApplyReport();

  for (const g of groups) {
    report.groups += 1;
    const read = await g.read();
    if (read.status === 'absent') {
      report.sidecarsAbsent += 1;
      continue;
    }
    if (read.status === 'too-new') {
      report.sidecarsTooNew += 1;
      continue;
    }
    if (read.status !== 'ok' || read.sidecar === null) {
      report.sidecarsUnreadable += 1;
      continue;
    }
    report.sidecarsFound += 1;
    for (const r of read.repairs) report.repairs.push(`${g.sourceName}: ${r}`);
    const sidecar: Sidecar = read.sidecar;

    for (let i = 0; i < sidecar.photos.length; i++) {
      const rec = sidecar.photos[i];
      const entry = g.entries[i];
      if (!entry) {
        // A record the catalog does not have: a variant that lives only on
        // disk. Recreate it, so a rebuild restores the whole variant group.
        if (opts.createVariants === false) break;
        const parent = g.entries[0];
        if (!parent) break;
        const created = await deps.createVariant(parent.id, true);
        report.variantsCreated += 1;
        const fresh = (await deps.get(created.id)) ?? created;
        await applyRecord(deps, fresh, rec, report);
        markSynced(marks, created.id, sidecar.writtenAtMs);
        continue;
      }
      const mine = recordFromEntry(entry);
      const identical = workJson(mine) === workJson(rec);
      const decision = resolveConflict({
        identical,
        sidecarWrittenAtMs: sidecar.writtenAtMs,
        syncedAtMs: syncedAt(marks, entry.id),
        catalogHasWork: recordHasWork(entry),
      });
      if (decision.winner === 'identical') {
        report.photosIdentical += 1;
        markSynced(marks, entry.id, sidecar.writtenAtMs);
        continue;
      }
      if (decision.winner === 'sidecar') {
        await applyRecord(deps, entry, rec, report);
        markSynced(marks, entry.id, sidecar.writtenAtMs);
        continue;
      }
      report.photosKept += 1;
      if (decision.conflicted) {
        report.conflicts.push({
          sourceName: g.sourceName, photoId: entry.id, reason: decision.reason,
        });
      }
    }
  }
  if (ownMarks) await saveSyncMarks(deps, marks);
  return report;
}

/**
 * Read the sidecars beside a set of catalog entries — the relink path, and the
 * "this folder came back from another machine" path.
 */
export async function applySidecarsFromDirectory(
  deps: SidecarCatalogDeps,
  dir: DirHandleLike,
  entries: PhotoEntry[],
  opts: { sizes?: ReadonlyMap<string, number>; catalogId?: string } = {},
): Promise<SidecarApplyReport> {
  return applySidecarGroups(deps, groupsFromDirectory(dir, entries, opts.sizes), opts);
}

// ---------------------------------------------------------------------------
// Rebuild a catalog from a folder
// ---------------------------------------------------------------------------

export interface RebuildReport extends SidecarApplyReport {
  filesSeen: number;
  truncated: boolean;
  sourcesFound: number;
  photosAdded: number;
  /** Sidecars whose source file was not in the folder (the RAW moved away). */
  orphanSidecars: string[];
}

/**
 * Point the app at a folder and get the catalog back.
 *
 * 1. Walk the folder once, splitting source files from sidecars.
 * 2. Add every source file to the active catalog (existing ones dedup by name
 *    and size, so re-running this is idempotent and never duplicates a frame).
 * 3. Merge each sidecar under the conflict rule, recreating variants and
 *    snapshots that exist only on disk.
 *
 * Nothing is deleted at any point: a catalog entry whose file is missing from
 * the folder stays exactly as it was, and a sidecar without its RAW is
 * reported rather than acted on.
 */
export async function rebuildCatalogFromFolder(
  deps: SidecarCatalogDeps,
  dir: DirHandleLike,
  opts: { maxDepth?: number; maxFiles?: number; isSource?: (n: string) => boolean;
    catalogId?: string; onProgress?: (done: number, total: number, label: string) => void } = {},
): Promise<RebuildReport> {
  const scan = await scanFolder(dir, {
    maxDepth: opts.maxDepth,
    maxFiles: opts.maxFiles,
    isSource: opts.isSource ?? isSourceName,
  });
  opts.onProgress?.(0, scan.sources.length, 'reading folder');

  const before = new Set(
    (await deps.list('addedAt', false, {
      minRating: 0, flags: null, text: '', labels: null,
      hasEdits: false, variantsOnly: false, offlineOnly: false,
    })).map((e) => e.id),
  );
  const added = await deps.addHandles(scan.sources.map((s) => s.handle));
  let photosAdded = 0;
  for (const e of added) if (!before.has(e.id)) photosAdded += 1;

  // Re-read the catalog: addHandles returns one entry per handle, but variants
  // created by a previous run are in the catalog too and belong to the groups.
  const entries = await deps.list('addedAt', false, {
    minRating: 0, flags: null, text: '', labels: null,
    hasEdits: false, variantsOnly: false, offlineOnly: false,
  });
  const known = new Set(added.map((e) => e.id));
  const relevant = entries.filter(
    (e) => known.has(e.id) || (e.variantOf !== null && known.has(e.variantOf)),
  );
  const { groups } = groupsFromScan(scan, relevant);
  opts.onProgress?.(scan.sources.length, scan.sources.length, 'reading sidecars');

  const applied = await applySidecarGroups(deps, groups, { catalogId: opts.catalogId });
  return {
    ...applied,
    filesSeen: scan.filesSeen,
    truncated: scan.truncated,
    sourcesFound: scan.sources.length,
    photosAdded,
    orphanSidecars: scan.orphanSidecars.map((s) => s.name),
  };
}

/** The develop state a sidecar record carries, expanded from the canonical null. */
export { stateOf };
