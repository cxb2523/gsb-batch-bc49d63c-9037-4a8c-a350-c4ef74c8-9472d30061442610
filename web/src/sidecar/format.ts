// Sidecar format — the answer to "my edits are held hostage"
// (docs/product.md finding 1).
//
// Every photograph's develop state is written to a plain JSON file NEXT TO THE
// RAW, so a catalog can be rebuilt from the files alone by this application, by
// a script, or by hand in a text editor. Nothing about lumiere's storage is
// needed to read one: no database, no archive, no account.
//
//   IMG_0001.CR2                the negative
//   IMG_0001.CR2.lumiere.json   everything lumiere knows about it
//
// The name is the FULL source filename plus `.lumiere.json`, not the basename
// plus an extension swap. `IMG_0001.CR2` and `IMG_0001.JPG` in one folder are
// two different photographs and must not share one sidecar — which is exactly
// the collision Adobe's `IMG_0001.xmp` convention has.
//
// One file per SOURCE, not per catalog entry: variants (virtual copies) are
// several develop states over the same negative, so they are several records
// inside the one sidecar. The first record is the parent, the rest are its
// variants. Rebuilding a folder therefore restores the variant group too.
//
// Shape (formatVersion 1):
//
//   {
//     "format": "lumiere-sidecar",
//     "formatVersion": 1,
//     "note": "...",
//     "app": "lumiere 0.7",
//     "writtenAt": "2026-08-10T09:00:00.000Z",   // human-readable
//     "writtenAtMs": 1770714000000,              // the conflict rule reads this
//     "source": { "name": "IMG_0001.CR2", "sizeBytes": 24014336 },
//     "photos": [ { rating, flag, colorLabel, keywords, capturedAt, width,
//                   height, meta, editState, snapshots, id, variantOf } ]
//   }
//
// Two rules this file commits to, both about not losing the user's work:
//
//  1. **A newer formatVersion is refused, never half-read.** An older build
//     must not drop fields it does not understand and write the remains back
//     as if they were complete. Same rule the .lumiere bundle follows.
//  2. **A damaged sidecar loses at most the record that is damaged.** Every
//     field is merged onto a known default with a type check and a contract
//     range clamp (../library/validate, the same code the catalog database
//     trusts nothing without), so a truncated, hand-mangled or hostile file
//     still yields whatever of it was readable, and says what it repaired.
//
// Pure data: no DOM, no filesystem, no IndexedDB. ./fs.ts owns the handles and
// ./sync.ts owns the catalog side.

import { DEFAULT_EDIT_STATE } from '../types';
import type {
  ColorLabel, EditState, Flag, ImageMeta, PhotoEntry, Rating, Snapshot,
} from '../types';
import {
  cloneEditState, isDefaultEditState, isFiniteNumber, sanitizePhotoRecord,
} from '../library/validate';

/** The `format` discriminator. A file without it is not a lumiere sidecar. */
export const SIDECAR_FORMAT = 'lumiere-sidecar';
/** Bumped on any change an older build could not read correctly. */
export const SIDECAR_FORMAT_VERSION = 1;
/** Appended to the full source filename. */
export const SIDECAR_SUFFIX = '.lumiere.json';
/** Written into `app`; informational, never parsed. */
export const SIDECAR_APP = 'lumiere 0.7';
/** Written into `note` so the file explains itself to whoever opens it. */
export const SIDECAR_NOTE =
  'lumiere develop settings for the photograph named in "source". Plain JSON, '
  + 'editable by hand; delete this file and the photograph is untouched.';

// The suffix and the discriminator the application wrote before it was renamed.
// A sidecar is the copy of the photographer's work that the catalog does NOT
// own, and the bytes inside it did not change with the name on the box — so
// both are still READ, everywhere a sidecar is looked for, and only the new
// ones are ever written. Refusing to read a file this application itself wrote
// last week would be the one unforgivable outcome of a rename.
/** @see SIDECAR_SUFFIX */
export const LEGACY_SIDECAR_SUFFIX = '.photolab.json';
/** @see SIDECAR_FORMAT */
export const LEGACY_SIDECAR_FORMAT = 'photolab-sidecar';
/** Newest first: `sourceNameFor` strips whichever one matched. */
export const SIDECAR_SUFFIXES: readonly string[] = [SIDECAR_SUFFIX, LEGACY_SIDECAR_SUFFIX];

/** A hostile folder must not be able to make the importer allocate forever. */
export const MAX_SIDECAR_RECORDS = 64;
/** Refuse to parse absurd files rather than grinding through them. */
export const MAX_SIDECAR_BYTES = 64 * 1024 * 1024;

/**
 * One develop record over the source file. Field for field this is the part of
 * a PhotoEntry that describes the photographer's work — everything that is
 * about lumiere's own bookkeeping (catalog id, added-at, file handles) is
 * deliberately absent, because a sidecar describes a photograph, not a row.
 */
export interface SidecarPhoto {
  /** The catalog id that wrote this record. Informational; imports re-mint. */
  id: string;
  /** Id of the record this one is a variant of, or null for the parent. */
  variantOf: string | null;
  rating: Rating;
  flag: Flag;
  colorLabel: ColorLabel;
  keywords: string[];
  capturedAt: number | null;
  width: number;
  height: number;
  meta: ImageMeta | null;
  /** null = no develop work at all (the default state). */
  editState: EditState | null;
  snapshots: Snapshot[];
}

export interface Sidecar {
  format: typeof SIDECAR_FORMAT;
  formatVersion: number;
  note: string;
  app: string;
  writtenAt: string;
  writtenAtMs: number;
  source: { name: string; sizeBytes: number | null };
  photos: SidecarPhoto[];
}

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

/**
 * Reject anything that is not a plain filename. `getFileHandle` rejects path
 * separators itself, but a sidecar name is derived from catalog data that came
 * from a bundle or a database row, so it is checked here rather than trusted.
 */
export function isSafeFileName(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (name === '' || name === '.' || name === '..') return false;
  if (name.length > 255) return false;
  if (name.includes('/') || name.includes('\\')) return false;
  // Control characters (a name from a corrupt record) and NUL.
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

/** `IMG_0001.CR2` -> `IMG_0001.CR2.lumiere.json`. Always the current suffix. */
export function sidecarFileName(sourceName: string): string {
  return `${sourceName}${SIDECAR_SUFFIX}`;
}

/** `IMG_0001.CR2` -> `IMG_0001.CR2.photolab.json`, for finding what is there. */
export function legacySidecarFileName(sourceName: string): string {
  return `${sourceName}${LEGACY_SIDECAR_SUFFIX}`;
}

/** The suffix this name ends with, or null when it is not a sidecar name. */
export function sidecarSuffixOf(name: string): string | null {
  if (typeof name !== 'string') return null;
  const lower = name.toLowerCase();
  for (const suffix of SIDECAR_SUFFIXES) {
    if (name.length > suffix.length && lower.endsWith(suffix.toLowerCase())) return suffix;
  }
  return null;
}

/** True for both the current suffix and the one written before the rename. */
export function isSidecarName(name: string): boolean {
  return sidecarSuffixOf(name) !== null;
}

/** True only for a name this build would no longer write. */
export function isLegacySidecarName(name: string): boolean {
  return sidecarSuffixOf(name) === LEGACY_SIDECAR_SUFFIX;
}

/** `IMG_0001.CR2.lumiere.json` -> `IMG_0001.CR2`; null when it is not one. */
export function sourceNameFor(sidecarName: string): string | null {
  const suffix = sidecarSuffixOf(sidecarName);
  if (suffix === null) return null;
  return sidecarName.slice(0, sidecarName.length - suffix.length);
}

// ---------------------------------------------------------------------------
// Building a sidecar from catalog entries
// ---------------------------------------------------------------------------

/**
 * Canonical ImageMeta: exactly the eight contract fields, each type-checked.
 * A record read back from a sidecar must compare equal to the one that wrote
 * it, so the shape has to be pinned rather than passed through.
 */
export function sanitizeMeta(v: unknown): ImageMeta | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const src = v as Record<string, unknown>;
  const str = (k: string): string => (typeof src[k] === 'string' ? (src[k] as string) : '');
  const numOrNull = (k: string): number | null =>
    (isFiniteNumber(src[k]) ? (src[k] as number) : null);
  return {
    camera_make: str('camera_make'),
    camera_model: str('camera_model'),
    iso: numOrNull('iso'),
    exposure_time_s: numOrNull('exposure_time_s'),
    f_number: numOrNull('f_number'),
    focal_mm: numOrNull('focal_mm'),
    lens: typeof src.lens === 'string' ? src.lens : null,
    captured_at: typeof src.captured_at === 'string' ? src.captured_at : null,
  };
}

/**
 * One catalog entry as a sidecar record. A develop state equal to the default
 * is written as `null` — the canonical form, so "no edits" is one value and
 * not two, and content comparison between a file and a catalog is exact.
 */
export function recordFromEntry(e: PhotoEntry): SidecarPhoto {
  return {
    id: e.id,
    variantOf: e.variantOf,
    rating: e.rating,
    flag: e.flag,
    colorLabel: e.colorLabel,
    keywords: e.keywords.slice(),
    capturedAt: e.capturedAt,
    width: e.width,
    height: e.height,
    meta: sanitizeMeta(e.meta),
    editState: isDefaultEditState(e.editState) ? null : cloneEditState(e.editState as EditState),
    snapshots: e.snapshots.map((s) => ({
      id: s.id, name: s.name, createdAt: s.createdAt, state: cloneEditState(s.state),
    })),
  };
}

/**
 * Build the sidecar for one source file from the catalog entries that share
 * it. `entries` is the whole variant group; the parent is written first so the
 * file reads in the order the library shows it.
 */
export function buildSidecar(
  sourceName: string,
  sizeBytes: number | null,
  entries: PhotoEntry[],
  nowMs: number,
): Sidecar {
  const ordered = [...entries].sort((a, b) => {
    const av = a.variantOf === null ? 0 : 1;
    const bv = b.variantOf === null ? 0 : 1;
    if (av !== bv) return av - bv;
    if (a.addedAt !== b.addedAt) return a.addedAt - b.addedAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return {
    format: SIDECAR_FORMAT,
    formatVersion: SIDECAR_FORMAT_VERSION,
    note: SIDECAR_NOTE,
    app: SIDECAR_APP,
    writtenAt: new Date(nowMs).toISOString(),
    writtenAtMs: nowMs,
    source: {
      name: sourceName,
      sizeBytes: isFiniteNumber(sizeBytes) && sizeBytes >= 0 ? sizeBytes : null,
    },
    photos: ordered.slice(0, MAX_SIDECAR_RECORDS).map(recordFromEntry),
  };
}

/** Two-space indented JSON: the file is meant to be read and diffed by people. */
export function serializeSidecar(s: Sidecar): string {
  return `${JSON.stringify(s, null, 2)}\n`;
}

/**
 * Everything except the two timestamps, as canonical JSON. Comparing this is
 * how a write decides "nothing changed" — rewriting an identical file would
 * move `writtenAtMs` forward for no reason and, worse, make a stale sidecar
 * look newer than the catalog to the conflict rule.
 */
export function sidecarPayloadJson(s: Sidecar): string {
  return JSON.stringify({
    format: s.format,
    formatVersion: s.formatVersion,
    source: s.source,
    photos: s.photos,
  });
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export type SidecarParseStatus = 'ok' | 'not-json' | 'not-a-sidecar' | 'too-new' | 'too-large';

export interface SidecarParse {
  status: SidecarParseStatus;
  sidecar: Sidecar | null;
  /** What had to be repaired. Empty on a clean file; never a reason to fail. */
  repairs: string[];
}

function repairedRecord(
  raw: unknown, sourceName: string, index: number, repairs: string[],
): SidecarPhoto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    repairs.push(`photos[${index}]: not an object, dropped`);
    return null;
  }
  const src = raw as Record<string, unknown>;
  const id = typeof src.id === 'string' && src.id !== '' ? src.id : `sidecar-${index}`;
  if (id !== src.id) repairs.push(`photos[${index}]: missing id, a local one was minted`);
  // The persisted-photo validator is the catalog's own trust boundary: reuse it
  // rather than restating every range. `name` and `catalogId` are supplied here
  // because a sidecar has no business carrying either.
  const s = sanitizePhotoRecord({ ...src, id, name: sourceName }, 'sidecar');
  if (!s) {
    repairs.push(`photos[${index}]: unusable, dropped`);
    return null;
  }
  const e = s.entry;
  const meta = sanitizeMeta(src.meta);
  if (src.meta != null && meta === null) repairs.push(`photos[${index}]: meta dropped`);
  if (Array.isArray(src.snapshots) && src.snapshots.length !== e.snapshots.length) {
    repairs.push(`photos[${index}]: ${src.snapshots.length - e.snapshots.length} snapshot(s) dropped`);
  }
  if (src.editState != null && e.editState === null) {
    repairs.push(`photos[${index}]: editState was not an object, defaults used`);
  }
  return {
    id,
    variantOf: e.variantOf,
    rating: e.rating,
    flag: e.flag,
    colorLabel: e.colorLabel,
    keywords: e.keywords,
    capturedAt: e.capturedAt,
    width: e.width,
    height: e.height,
    meta,
    // A state that is the default is not a state: keep the canonical null so a
    // file written by hand with a full default block compares equal to one
    // written by the app with none.
    editState: isDefaultEditState(e.editState) ? null : e.editState,
    snapshots: e.snapshots,
  };
}

/**
 * Parse sidecar text. Never throws. `status` distinguishes the four refusals
 * from a successful (possibly repaired) read:
 *
 *   not-json      the bytes are not JSON at all
 *   not-a-sidecar valid JSON, but not this format (someone else's .json)
 *   too-new       a formatVersion this build cannot read correctly
 *   too-large     beyond MAX_SIDECAR_BYTES
 */
export function parseSidecar(text: string, fallbackSourceName = ''): SidecarParse {
  const repairs: string[] = [];
  if (typeof text !== 'string') return { status: 'not-json', sidecar: null, repairs };
  if (text.length > MAX_SIDECAR_BYTES) {
    return { status: 'too-large', sidecar: null, repairs };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: 'not-json', sidecar: null, repairs };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'not-a-sidecar', sidecar: null, repairs };
  }
  const src = parsed as Record<string, unknown>;
  // Both discriminators are accepted and the result is normalised to the
  // current one: the shape below is byte-identical between them, so a file
  // written under the old name parses to exactly the record the new name would
  // have written — which is what keeps `sidecarPayloadJson` from seeing a
  // rename as a content change and rewriting every file on disk.
  if (src.format !== SIDECAR_FORMAT && src.format !== LEGACY_SIDECAR_FORMAT) {
    return { status: 'not-a-sidecar', sidecar: null, repairs };
  }
  const version = isFiniteNumber(src.formatVersion) ? Math.floor(src.formatVersion) : 0;
  if (version > SIDECAR_FORMAT_VERSION) {
    return { status: 'too-new', sidecar: null, repairs };
  }
  if (version < 1) repairs.push('formatVersion missing or invalid, read as 1');

  const rawSource = (src.source && typeof src.source === 'object' && !Array.isArray(src.source))
    ? src.source as Record<string, unknown> : null;
  let name = rawSource && typeof rawSource.name === 'string' ? rawSource.name : '';
  if (!isSafeFileName(name)) {
    if (name !== '') repairs.push('source.name is not a plain filename, ignored');
    name = fallbackSourceName;
  }
  const sizeBytes = rawSource && isFiniteNumber(rawSource.sizeBytes) && rawSource.sizeBytes >= 0
    ? Math.floor(rawSource.sizeBytes) : null;
  if (rawSource === null) repairs.push('source block missing');

  const photos: SidecarPhoto[] = [];
  if (Array.isArray(src.photos)) {
    for (let i = 0; i < src.photos.length; i++) {
      if (photos.length >= MAX_SIDECAR_RECORDS) {
        repairs.push(`more than ${MAX_SIDECAR_RECORDS} records, the rest were dropped`);
        break;
      }
      const rec = repairedRecord(src.photos[i], name, i, repairs);
      if (rec) photos.push(rec);
    }
  } else {
    repairs.push('photos is not an array, read as empty');
  }
  // Variant links may only point inside the file; anything else would import a
  // dangling parent id.
  const ids = new Set(photos.map((p) => p.id));
  for (const p of photos) {
    if (p.variantOf !== null && (!ids.has(p.variantOf) || p.variantOf === p.id)) {
      repairs.push(`photos: variantOf "${p.variantOf}" points outside the file, cleared`);
      p.variantOf = null;
    }
  }

  const writtenAtMs = isFiniteNumber(src.writtenAtMs) && src.writtenAtMs >= 0
    ? Math.floor(src.writtenAtMs)
    : parseWrittenAt(src.writtenAt, repairs);

  return {
    status: 'ok',
    sidecar: {
      format: SIDECAR_FORMAT,
      formatVersion: version < 1 ? 1 : version,
      note: typeof src.note === 'string' ? src.note : SIDECAR_NOTE,
      app: typeof src.app === 'string' ? src.app : '',
      writtenAt: new Date(writtenAtMs).toISOString(),
      writtenAtMs,
      source: { name, sizeBytes },
      photos,
    },
    repairs,
  };
}

/**
 * A hand-edited file may carry only the readable date. Fall back to it, and to
 * 0 when there is nothing — 0 means "older than any sync mark", which makes an
 * undated sidecar lose to the catalog rather than silently overwrite it.
 */
function parseWrittenAt(v: unknown, repairs: string[]): number {
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (Number.isFinite(t) && t >= 0) return t;
  }
  repairs.push('writtenAtMs missing or invalid, treated as unknown (0)');
  return 0;
}

// ---------------------------------------------------------------------------
// The conflict rule
// ---------------------------------------------------------------------------

export type ConflictWinner = 'identical' | 'catalog' | 'sidecar';
export type ConflictReason =
  | 'identical'
  | 'sidecar-newer'
  | 'sidecar-not-newer'
  | 'catalog-empty'
  | 'unordered-catalog-has-work';

export interface ConflictDecision {
  winner: ConflictWinner;
  reason: ConflictReason;
  /**
   * True when the two disagree and there was no way to order them. The chosen
   * winner is still safe (the catalog keeps its work), but the interface should
   * say so and offer "take the sidecar" rather than pretend it merged cleanly.
   */
  conflicted: boolean;
}

/**
 * Which side wins when a sidecar and the catalog disagree about one source
 * file. **Last-modified wins, resolved against the sync mark; with no sync
 * mark the sidecar wins only over a catalog record that carries no work.**
 *
 * The sync mark is the `writtenAtMs` of the sidecar as of the last time the two
 * agreed — set when this catalog wrote the file, and when it read one in.
 *
 *  * Content identical: there is no conflict to resolve. Nothing is written and
 *    nothing is applied. (Checked first: it is the overwhelmingly common case,
 *    and it keeps repeated imports of the same folder free.)
 *  * `writtenAtMs > syncedAt`: something outside this catalog changed the file
 *    since we last agreed — another machine, another copy of the app, a text
 *    editor. That is newer information and the sidecar wins. This is the whole
 *    point of finding 1: a folder carried to another machine must bring its
 *    edits with it, and the file on disk is the portable truth.
 *  * `writtenAtMs <= syncedAt`: the file is the one we last wrote (or older).
 *    The catalog has been edited since, so the catalog wins. A stale sidecar
 *    overwriting newer catalog work is exactly the "cloud sync mangled my
 *    edits" failure this feature exists to avoid.
 *  * No sync mark at all (a folder this catalog has never synced): the two
 *    clocks cannot be ordered — a catalog record has no modified-at of its own
 *    (see the contract-gap note in the module report). If the catalog record
 *    carries no work (no develop state, unrated, unflagged, unlabelled, no
 *    keywords) there is nothing to lose and the sidecar wins. If it does carry
 *    work, the catalog wins and the caller is told it was a real conflict —
 *    silently discarding either side's work would be the one unforgivable
 *    outcome, and refusing to choose is honest.
 *
 * Ties (`writtenAtMs === syncedAt` with differing content) go to the catalog by
 * the second rule: equal timestamps carry no new outside information.
 */
export function resolveConflict(args: {
  identical: boolean;
  sidecarWrittenAtMs: number;
  syncedAtMs: number | null;
  catalogHasWork: boolean;
}): ConflictDecision {
  if (args.identical) return { winner: 'identical', reason: 'identical', conflicted: false };
  if (args.syncedAtMs !== null) {
    return args.sidecarWrittenAtMs > args.syncedAtMs
      ? { winner: 'sidecar', reason: 'sidecar-newer', conflicted: false }
      : { winner: 'catalog', reason: 'sidecar-not-newer', conflicted: false };
  }
  if (!args.catalogHasWork) {
    return { winner: 'sidecar', reason: 'catalog-empty', conflicted: false };
  }
  return { winner: 'catalog', reason: 'unordered-catalog-has-work', conflicted: true };
}

/** "This record carries the photographer's work", for the unordered case. */
export function recordHasWork(r: SidecarPhoto | PhotoEntry): boolean {
  const editState = (r as SidecarPhoto).editState ?? (r as PhotoEntry).editState;
  if (!isDefaultEditState(editState ?? null)) return true;
  if (r.rating !== 0) return true;
  if (r.flag !== 'none') return true;
  if (r.colorLabel !== 0) return true;
  if (r.keywords.length > 0) return true;
  if (r.snapshots.length > 0) return true;
  return false;
}

/** The develop state a record means, with the canonical null expanded. */
export function stateOf(r: SidecarPhoto): EditState {
  return r.editState === null ? cloneEditState(DEFAULT_EDIT_STATE) : cloneEditState(r.editState);
}
