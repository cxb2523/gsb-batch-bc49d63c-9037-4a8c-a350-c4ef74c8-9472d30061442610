// Bundle module — `.lumiere` export, import and relink (docs/catalog.md
// section 3).
//
// A bundle is a plain ZIP with stored (uncompressed) entries, written and read
// by rawcore (crates/rawcore/src/bundle.rs) so the archive never has to be
// assembled in JS:
//
//   catalog.json            manifest: schema version, catalog record, one
//                           record per photograph (edit state, snapshots,
//                           rating, flag, colour label, keywords), the
//                           catalog's keyword index and the label names
//   thumbs/<id>.jpg         512 px thumbnail per photograph, when it has one
//   styles.json             user styles (presets)
//   originals/<file>        the RAW files, only when includeOriginals is set
//
// Three rules run through the whole file, because a catalog is the user's work:
//
//  1. **Lossless round trip.** Export then import reproduces every edit state,
//     rating, flag, colour label, keyword and snapshot. Ids are re-minted on
//     import (two machines' catalogs must be able to coexist in one database)
//     and every reference to an id — `variantOf`, the catalog cover — is
//     remapped with them.
//  2. **A newer bundle is refused, never half-read.** The schema version is
//     checked before anything is created, so an older build cannot drop fields
//     it does not understand and write the result back as if it were complete.
//  3. **A failed import leaves nothing behind.** Everything is restored into a
//     freshly created catalog; if any step throws, that catalog is deleted and
//     the original error is re-thrown. Existing catalogs are never touched.
//
// The module talks to the catalog store through `BundleDeps` — a handful of
// primitives, no IndexedDB and no DOM — so it runs unchanged under node in
// ./selftest.ts and under a future Tauri store.
//
// Four entry points, two pairs (v0.6):
//
//   exportBundle      -> Uint8Array   the archive in one buffer
//   exportBundleBlob  -> Blob         the archive drained into Blob parts as it
//                                     is written; nothing ever holds it whole
//   importBundle(bytes)               reads an archive already in memory
//   importBundleFrom(rangeSource)     reads only the ranges it needs out of a
//                                     File/Blob; an entry's bytes are sliced
//                                     from the file and CRC-checked, never
//                                     copied into wasm as part of the archive
//
// The streaming pair is what makes docs/catalog.md's "20 GB catalog" literally
// reachable: with the whole-archive pair a bundle is bounded by wasm memory,
// and an import holds it twice (the JS input plus the wasm copy). Both pairs
// produce and accept the same archive, and both fall back to the other when a
// codec does not implement the streaming half, so there is exactly one format
// and one set of round-trip guarantees.

import type {
  Catalog, ColorLabel, CurvePoint, EditState, Flag, ImageMeta, ImportBundleResult, PhotoEntry,
  Preset, ProcessState, Rating, RelinkResult, ScanState, Snapshot, ToneCurve, BundleOptions,
  BundleProgress,
} from '../types';
import { DEFAULT_EDIT_STATE } from '../types';

/**
 * Bundle format version. Bump on any change that an older build could not read
 * correctly; an importer refuses anything above the version it knows.
 */
export const BUNDLE_SCHEMA_VERSION = 1;

export const MANIFEST_ENTRY = 'catalog.json';
export const STYLES_ENTRY = 'styles.json';
export const THUMBS_PREFIX = 'thumbs/';
export const ORIGINALS_PREFIX = 'originals/';

/**
 * Colour-label names written into the manifest so the JSON documents itself
 * (the Capture One convention). Informational only: an import restores the
 * numeric label, never these strings.
 */
export const LABEL_NAMES: readonly string[] = ['none', 'red', 'orange', 'yellow', 'green', 'blue'];

/** Refuse absurd manifests early rather than grinding through them. */
const MAX_PHOTOS = 500_000;
const MAX_SNAPSHOTS = 256;
const MAX_KEYWORDS = 256;
const MAX_KEYWORD_LEN = 128;
const MAX_NAME_LEN = 200;
/** Relink walks a user-chosen folder; these bound a mis-click on `/`. */
const MAX_RELINK_DEPTH = 8;
const MAX_RELINK_FILES = 200_000;

// ---------------------------------------------------------------------------
// ZIP codec seam
// ---------------------------------------------------------------------------

export interface BundleZipWriter {
  /** Append one stored entry. Throws on a duplicate or unsafe name. */
  add(name: string, data: Uint8Array): void;
  /** Close the archive and return its bytes. The writer is spent afterwards. */
  finish(): Uint8Array;
  /** Discard a writer and its buffer. Safe to call after finish(). */
  abort(): void;
}

export interface BundleZipReader {
  names(): string[];
  /** Bytes of one entry, CRC-verified. Throws when absent or corrupt. */
  read(name: string): Uint8Array;
  close(): void;
}

/**
 * A writer that hands out the archive as it is written. `drain` returns the
 * finished prefix bytes so the caller can push them into a Blob and drop them;
 * the concatenation of every drained buffer followed by `finish()` is the
 * archive. Without it a 20 GB catalog would have to fit in wasm memory.
 */
export interface BundleZipStreamWriter extends BundleZipWriter {
  /** Finished bytes not handed out yet; empty when there are none. */
  drain(maxBytes: number): Uint8Array;
  /** Archive bytes produced so far, drained ones included. */
  totalBytes(): number;
}

/**
 * A file the reader can read pieces of — a `File`, a `Blob`, or anything else
 * that can answer a byte range. `read` must return exactly `length` bytes.
 */
export interface BundleRangeSource {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/**
 * A parsed archive that was never loaded into memory. Entry payloads are read
 * from the source file by range and verified here; the reader itself holds the
 * central directory and nothing else.
 */
export interface BundleRangeReader {
  names(): string[];
  /** Where an entry's payload lives in the source file. */
  entryRange(name: string): { offset: number; length: number };
  /** CRC-32 check bytes read for an entry. Throws when they do not match. */
  verify(name: string, bytes: Uint8Array): void;
  close(): void;
}

export interface BundleCodec {
  createWriter(): BundleZipWriter;
  /** Parse an archive. Throws with a description when it is not a valid one. */
  openReader(bytes: Uint8Array): BundleZipReader;
  /** Optional: a writer whose output can be drained as it is written. */
  createStreamWriter?(): BundleZipStreamWriter;
  /** Optional: parse an archive by reading ranges out of a file. */
  openRangeReader?(source: BundleRangeSource): Promise<BundleRangeReader>;
}

/** The rawcore wasm exports this module needs (structural, so tests can stub). */
export interface RawcoreBundleApi {
  bundle_begin(): number;
  bundle_add(session: number, name: string, data: Uint8Array): void;
  bundle_finish(session: number): Uint8Array;
  bundle_abort(session: number): void;
  bundle_open(data: Uint8Array): number;
  bundle_entry_names(session: number): string;
  bundle_read(session: number, name: string): Uint8Array;
  bundle_close(session: number): void;
  // v0.6 chunked writer and range-backed reader. Optional so a stub codec (or
  // an older wasm build) still satisfies the interface; the streaming paths
  // fall back to the whole-archive ones when they are missing.
  bundle_drain?(session: number, maxBytes: number): Uint8Array;
  bundle_total_bytes?(session: number): number;
  bundle_open_size?(totalLen: number): number;
  bundle_need?(session: number): string;
  bundle_feed?(session: number, offset: number, bytes: Uint8Array): boolean;
  bundle_entry_range?(session: number, name: string): string;
  bundle_verify?(session: number, name: string, bytes: Uint8Array): void;
}

/** Bytes pulled out of the writer per drain call. */
const DRAIN_CHUNK_BYTES = 8 << 20;
/**
 * A parse that has not converged after this many range requests is a bug or a
 * hostile archive; either way it stops. The reader batches local headers, so a
 * 500 000-entry archive needs a few thousand.
 */
const MAX_RANGE_REQUESTS = 4_000_000;

/**
 * Adapt the rawcore wasm exports to `BundleCodec`. Sessions live in wasm
 * memory, so every wrapper is careful to release its session exactly once:
 * a double finish/close would either free someone else's session or leak an
 * archive-sized buffer.
 */
export function rawcoreCodec(api: RawcoreBundleApi): BundleCodec {
  return {
    createWriter(): BundleZipWriter {
      let session: number | null = api.bundle_begin();
      return {
        add(name: string, data: Uint8Array): void {
          if (session === null) throw new Error('bundle writer is already finished');
          api.bundle_add(session, name, data);
        },
        finish(): Uint8Array {
          if (session === null) throw new Error('bundle writer is already finished');
          const s = session;
          session = null; // consumed by finish, even if it throws
          return api.bundle_finish(s);
        },
        abort(): void {
          if (session === null) return;
          const s = session;
          session = null;
          api.bundle_abort(s);
        },
      };
    },
    openReader(bytes: Uint8Array): BundleZipReader {
      let session: number | null = api.bundle_open(bytes);
      return {
        names(): string[] {
          if (session === null) throw new Error('bundle reader is closed');
          return parseNames(api.bundle_entry_names(session));
        },
        read(name: string): Uint8Array {
          if (session === null) throw new Error('bundle reader is closed');
          return api.bundle_read(session, name);
        },
        close(): void {
          if (session === null) return;
          const s = session;
          session = null;
          api.bundle_close(s);
        },
      };
    },
    ...(api.bundle_drain
      ? {
        createStreamWriter(): BundleZipStreamWriter {
          const drain = api.bundle_drain!;
          const total = api.bundle_total_bytes;
          let session: number | null = api.bundle_begin();
          return {
            add(name: string, data: Uint8Array): void {
              if (session === null) throw new Error('bundle writer is already finished');
              api.bundle_add(session, name, data);
            },
            drain(maxBytes: number): Uint8Array {
              if (session === null) throw new Error('bundle writer is already finished');
              return drain(session, maxBytes);
            },
            totalBytes(): number {
              if (session === null) throw new Error('bundle writer is already finished');
              return total ? total(session) : 0;
            },
            finish(): Uint8Array {
              if (session === null) throw new Error('bundle writer is already finished');
              const s = session;
              session = null;
              return api.bundle_finish(s);
            },
            abort(): void {
              if (session === null) return;
              const s = session;
              session = null;
              api.bundle_abort(s);
            },
          };
        },
      }
      : {}),
    ...(api.bundle_open_size && api.bundle_need && api.bundle_feed
      && api.bundle_entry_range && api.bundle_verify
      ? {
        async openRangeReader(source: BundleRangeSource): Promise<BundleRangeReader> {
          const need = api.bundle_need!;
          const feed = api.bundle_feed!;
          const entryRange = api.bundle_entry_range!;
          const verify = api.bundle_verify!;
          if (!Number.isSafeInteger(source.size) || source.size < 0) {
            throw new Error(`this file has no usable length (${String(source.size)})`);
          }
          let session: number | null = api.bundle_open_size!(source.size);
          try {
            for (let step = 0; ; step++) {
              if (step > MAX_RANGE_REQUESTS) {
                throw new Error('this archive could not be parsed: the reader is not converging');
              }
              const want = parseRange(need(session));
              if (want === null) break;
              const bytes = await source.read(want.offset, want.length);
              if (bytes.length !== want.length) {
                throw new Error(
                  `this file is truncated: ${want.length} bytes were needed at `
                  + `${want.offset} but only ${bytes.length} could be read`,
                );
              }
              if (feed(session, want.offset, bytes)) break;
            }
          } catch (e) {
            api.bundle_close(session);
            session = null;
            throw e;
          }
          const live = (): number => {
            if (session === null) throw new Error('bundle reader is closed');
            return session;
          };
          return {
            names: (): string[] => parseNames(api.bundle_entry_names(live())),
            entryRange(name: string): { offset: number; length: number } {
              const r = parseRange(entryRange(live(), name));
              if (r === null) throw new Error(`bundle entry ${name} has no payload range`);
              return r;
            },
            verify(name: string, bytes: Uint8Array): void {
              verify(live(), name, bytes);
            },
            close(): void {
              if (session === null) return;
              const s = session;
              session = null;
              api.bundle_close(s);
            },
          };
        },
      }
      : {}),
  };
}

function parseNames(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed) || parsed.some((n) => typeof n !== 'string')) {
    throw new Error('bundle entry names were not a JSON array of strings');
  }
  return parsed as string[];
}

/** `{"offset":n,"length":n}` or `null`, as the wasm reader reports ranges. */
function parseRange(json: string): { offset: number; length: number } | null {
  const parsed: unknown = JSON.parse(json);
  if (parsed === null) return null;
  if (!parsed || typeof parsed !== 'object') throw new Error('bundle range was not an object');
  const { offset, length } = parsed as { offset?: unknown; length?: unknown };
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
    || (offset as number) < 0 || (length as number) < 0) {
    throw new Error(`bundle range is not a byte range (${JSON.stringify(parsed)})`);
  }
  return { offset: offset as number, length: length as number };
}

/** A `Blob` or `File` as a range source — what an import reads from. */
export function blobRangeSource(blob: Blob): BundleRangeSource {
  return {
    size: blob.size,
    async read(offset: number, length: number): Promise<Uint8Array> {
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
  };
}

// ---------------------------------------------------------------------------
// Store seam
// ---------------------------------------------------------------------------

/** One photograph as it comes out of a bundle, ready for the store to persist. */
export interface RestoredPhoto {
  entry: PhotoEntry;
  /** Source file size in bytes, for relink matching; null when unknown. */
  sizeBytes: number | null;
  /** Thumbnail JPEG bytes, or null when the bundle carried none. */
  thumb: Uint8Array | null;
  /** The original file when the bundle carried it; null means offline. */
  original: { name: string; bytes: Uint8Array } | null;
}

/**
 * Everything the bundle code needs from the catalog store. Deliberately small
 * and free of storage detail: the store implements these over IndexedDB, a
 * test implements them over Maps, and neither has to know about ZIP.
 */
export interface BundleDeps {
  codec: BundleCodec;

  // -- export ---------------------------------------------------------------
  getCatalog(id: string): Promise<Catalog | null>;
  /** Every photo of the catalog, variants included, unfiltered. */
  listPhotos(catalogId: string): Promise<PhotoEntry[]>;
  /** Recorded source size in bytes, or null when the store never saw one. */
  photoSize(id: string): Promise<number | null>;
  getThumbnail(id: string): Promise<Blob | Uint8Array | null>;
  /** Source bytes, or null when the file is offline/unreadable. */
  getFileBytes(id: string): Promise<Uint8Array | null>;
  listStyles(): Promise<Preset[]>;

  // -- import ---------------------------------------------------------------
  createCatalog(name: string): Promise<Catalog>;
  updateCatalog(
    id: string,
    patch: Partial<Pick<Catalog, 'notes' | 'coverId' | 'createdAt' | 'modifiedAt'>>,
  ): Promise<void>;
  /** Delete catalog records only — never a source file. Used for rollback. */
  deleteCatalog(id: string): Promise<void>;
  putPhoto(photo: RestoredPhoto): Promise<void>;
  saveStyle(style: Preset): Promise<void>;
  /** Remove a style again; used to roll back a failed import. */
  deleteStyle(id: string): Promise<void>;
  /** A fresh unique id (the store's own id space). */
  newId(): string;

  // -- relink ---------------------------------------------------------------
  listOffline(catalogId: string): Promise<PhotoEntry[]>;
  /** Attach a re-found source file to an offline photo and clear the flag. */
  relinkPhoto(id: string, handle: unknown, sizeBytes: number): Promise<void>;
}

// ---------------------------------------------------------------------------
// Manifest shape (documented format — a user can read this without the app)
// ---------------------------------------------------------------------------

export interface BundlePhotoRecord {
  id: string;
  name: string;
  addedAt: number;
  capturedAt: number | null;
  meta: ImageMeta | null;
  width: number;
  height: number;
  rating: Rating;
  flag: Flag;
  colorLabel: ColorLabel;
  keywords: string[];
  variantOf: string | null;
  editState: EditState | null;
  snapshots: Snapshot[];
  /** Source size in bytes, for relinking a bundle imported without originals. */
  sizeBytes: number | null;
  /** Archive entry holding the original file, or null when not included. */
  original: string | null;
  /** Archive entry holding the thumbnail, or null when there is none. */
  thumb: string | null;
}

export interface BundleManifest {
  schemaVersion: number;
  generator: string;
  exportedAt: number;
  includesOriginals: boolean;
  catalog: Catalog;
  photos: BundlePhotoRecord[];
  /** Sorted union of every photo's keywords — an index, not the source. */
  keywords: string[];
  /** Colour-label names, informational (see LABEL_NAMES). */
  labels: readonly string[];
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function clampNum(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

async function toBytes(v: Blob | Uint8Array | null): Promise<Uint8Array | null> {
  if (v === null) return null;
  if (v instanceof Uint8Array) return v;
  return new Uint8Array(await v.arrayBuffer());
}

/**
 * Archive-safe leaf name: no directories, no control characters, bounded
 * length. Never empty — a nameless photo becomes its id.
 */
export function safeEntryName(name: string, fallback: string): string {
  const leaf = name.split(/[/\\]/).pop() ?? '';
  let out = '';
  for (const ch of leaf) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? '_' : ch;
  }
  out = out.trim();
  if (out === '' || out === '.' || out === '..') return fallback;
  if (encoder.encode(out).length > MAX_NAME_LEN) {
    // Trim by code points until the UTF-8 encoding fits.
    const chars = Array.from(out);
    while (chars.length > 1 && encoder.encode(chars.join('')).length > MAX_NAME_LEN) chars.pop();
    out = chars.join('');
  }
  return out;
}

/**
 * Claim an archive name, disambiguating a collision (two photographs really can
 * be called DSC_0001.NEF). Terminates: the suffix grows until it is unused.
 */
function uniqueEntry(used: Set<string>, prefix: string, leaf: string): string {
  let candidate = prefix + leaf;
  let n = 1;
  while (used.has(candidate)) candidate = `${prefix}${n++}-${leaf}`;
  used.add(candidate);
  return candidate;
}

function report(
  onProgress: ((p: BundleProgress) => void) | undefined,
  done: number,
  total: number,
  label: string,
): void {
  if (onProgress) onProgress({ done, total, label });
}

// ---------------------------------------------------------------------------
// Untrusted-value normalization
// ---------------------------------------------------------------------------
//
// A bundle is untrusted input: it may come from a stranger, a newer build or a
// corrupted disk. Every value that reaches the store passes through here.
// This mirrors the preset validation in web/src/state/index.ts and extends it
// with the keys a preset deliberately drops but a photograph must keep —
// geometry, grain seed and `scan`.

const NUM_RANGES: Partial<Record<keyof EditState, { min: number; max: number; int?: boolean }>> = {
  rotateDeg: { min: -45, max: 45 },
  exposureEv: { min: -5, max: 5 },
  contrast: { min: -100, max: 100 },
  highlights: { min: -100, max: 100 },
  shadows: { min: -100, max: 100 },
  whites: { min: -100, max: 100 },
  blacks: { min: -100, max: 100 },
  tempK: { min: 2000, max: 12000 },
  tint: { min: -150, max: 150 },
  vibrance: { min: -100, max: 100 },
  saturation: { min: -100, max: 100 },
  filmStrength: { min: 0, max: 1 },
  grainAmount: { min: 0, max: 2 },
  grainSeed: { min: 0, max: 0xffffffff, int: true },
  halation: { min: 0, max: 2 },
  expiryYears: { min: 0, max: 30 },
  vignetteAmount: { min: -100, max: 100 },
  vignetteMidpoint: { min: 0, max: 100 },
  vignetteRoundness: { min: -100, max: 100 },
  vignetteFeather: { min: 0, max: 100 },
};

const FILM_FORMATS = new Set(['35mm', '120', '4x5']);
const EXPIRY_STORAGES = new Set(['cold', 'room', 'hot']);
const ORIENTS = new Set([0, 90, 180, 270]);
const DEVELOPER_IDS = new Set([
  'd76', 'd76-1+1', 'xtol', 'rodinal-1+25', 'rodinal-1+50',
  'hc110-b', 'ilford-ddx', 'rodinal-stand-1+100',
]);
const AGITATIONS = new Set(['continuous', 'standard', 'reduced', 'stand']);
const CROSS_PROCESSES = new Set(['none', 'e6-in-c41', 'c41-in-e6']);
const FLAGS = new Set(['none', 'pick', 'reject']);
const SCAN_SOURCES = new Set(['camera', 'flatbed']);

function normalizeCurveChannel(v: unknown): CurvePoint[] | null {
  if (!Array.isArray(v) || v.length < 2 || v.length > 64) return null;
  const pts: CurvePoint[] = [];
  let prevX = -Infinity;
  for (const p of v) {
    if (!p || typeof p !== 'object') return null;
    const { x, y } = p as { x?: unknown; y?: unknown };
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null;
    const cx = clampNum(x, 0, 1);
    if (cx <= prevX) return null;
    prevX = cx;
    pts.push({ x: cx, y: clampNum(y, 0, 1) });
  }
  return pts;
}

function normalizeCurve(v: unknown): ToneCurve {
  const out = clone(DEFAULT_EDIT_STATE.curve);
  if (!v || typeof v !== 'object') return out;
  const src = v as Record<string, unknown>;
  for (const ch of ['luma', 'r', 'g', 'b'] as const) {
    const pts = normalizeCurveChannel(src[ch]);
    if (pts) out[ch] = pts;
  }
  return out;
}

function normalizeRect(v: unknown): { x: number; y: number; w: number; h: number } | null {
  if (!v || typeof v !== 'object') return null;
  const { x, y, w, h } = v as { x?: unknown; y?: unknown; w?: unknown; h?: unknown };
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(w) || !isFiniteNumber(h)) {
    return null;
  }
  const cx = clampNum(x, 0, 1);
  const cy = clampNum(y, 0, 1);
  const cw = clampNum(w, 0, 1 - cx);
  const ch = clampNum(h, 0, 1 - cy);
  if (cw <= 0 || ch <= 0) return null;
  return { x: cx, y: cy, w: cw, h: ch };
}

function normalizeProcess(v: unknown): ProcessState {
  const out = clone(DEFAULT_EDIT_STATE.process);
  if (!v || typeof v !== 'object') return out;
  const src = v as Record<string, unknown>;
  if (typeof src.developer === 'string' && DEVELOPER_IDS.has(src.developer)) {
    out.developer = src.developer as ProcessState['developer'];
  }
  if (isFiniteNumber(src.pushStops)) out.pushStops = clampNum(src.pushStops, -2, 3);
  if (isFiniteNumber(src.tempC)) out.tempC = clampNum(src.tempC, 10, 45);
  if (typeof src.agitation === 'string' && AGITATIONS.has(src.agitation)) {
    out.agitation = src.agitation as ProcessState['agitation'];
  }
  if (typeof src.crossProcess === 'string' && CROSS_PROCESSES.has(src.crossProcess)) {
    out.crossProcess = src.crossProcess as ProcessState['crossProcess'];
  }
  if (isFiniteNumber(src.bleachBypass)) out.bleachBypass = clampNum(src.bleachBypass, 0, 1);
  return out;
}

function normalizeBwMixer(v: unknown): EditState['bwMixer'] {
  if (!v || typeof v !== 'object') return null;
  const { r, g, b } = v as { r?: unknown; g?: unknown; b?: unknown };
  if (!isFiniteNumber(r) || !isFiniteNumber(g) || !isFiniteNumber(b)) return null;
  return { r: clampNum(r, -4, 4), g: clampNum(g, -4, 4), b: clampNum(b, -4, 4) };
}

/**
 * A scan description belongs to one piece of film, so unlike a preset a bundle
 * must carry it. `null` (or an unusable object) means "not a scan".
 */
function normalizeScan(v: unknown): ScanState | null {
  if (!v || typeof v !== 'object') return null;
  const src = v as Record<string, unknown>;
  const sourceType = typeof src.sourceType === 'string' && SCAN_SOURCES.has(src.sourceType)
    ? (src.sourceType as ScanState['sourceType'])
    : 'camera';
  return {
    sourceType,
    stockId: typeof src.stockId === 'string' && src.stockId.length > 0 ? src.stockId : null,
    monochrome: typeof src.monochrome === 'boolean' ? src.monochrome : null,
    baseRect: normalizeRect(src.baseRect),
    normalizeRange: src.normalizeRange !== false,
    exposureEv: isFiniteNumber(src.exposureEv) ? clampNum(src.exposureEv, -8, 8) : 0,
    contrast: isFiniteNumber(src.contrast) ? clampNum(src.contrast, -100, 100) : 0,
  };
}

/**
 * Merge an untrusted develop state onto the defaults: known keys only, each
 * type-checked and range-clamped. Never throws.
 */
export function normalizeEditState(candidate: unknown): EditState {
  const state = clone(DEFAULT_EDIT_STATE);
  if (!candidate || typeof candidate !== 'object') return state;
  const src = candidate as Record<string, unknown>;

  for (const key of Object.keys(NUM_RANGES) as (keyof typeof NUM_RANGES)[]) {
    const v = src[key];
    if (!isFiniteNumber(v)) continue;
    const spec = NUM_RANGES[key]!;
    (state as unknown as Record<string, number>)[key] =
      clampNum(spec.int ? Math.round(v) : v, spec.min, spec.max);
  }
  if (typeof src.flipH === 'boolean') state.flipH = src.flipH;
  if (typeof src.flipV === 'boolean') state.flipV = src.flipV;
  if (isFiniteNumber(src.orient) && ORIENTS.has(src.orient)) {
    state.orient = src.orient as EditState['orient'];
  }
  state.crop = normalizeRect(src.crop);
  if (typeof src.filmStockId === 'string' && src.filmStockId.length > 0) {
    state.filmStockId = src.filmStockId;
  }
  if (typeof src.filmFormat === 'string' && FILM_FORMATS.has(src.filmFormat)) {
    state.filmFormat = src.filmFormat as EditState['filmFormat'];
  }
  if (typeof src.expiryStorage === 'string' && EXPIRY_STORAGES.has(src.expiryStorage)) {
    state.expiryStorage = src.expiryStorage as EditState['expiryStorage'];
  }
  if (isFiniteNumber(src.grainSizeUm) && src.grainSizeUm > 0) {
    state.grainSizeUm = clampNum(src.grainSizeUm, 0.1, 100);
  }
  state.bwMixer = normalizeBwMixer(src.bwMixer);
  state.curve = normalizeCurve(src.curve);
  state.process = normalizeProcess(src.process);
  state.scan = normalizeScan(src.scan);
  return state;
}

function normalizeKeywords(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of v) {
    if (typeof k !== 'string') continue;
    const t = k.trim().slice(0, MAX_KEYWORD_LEN);
    if (t === '' || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out;
}

function normalizeSnapshots(v: unknown, newId: () => string): Snapshot[] {
  if (!Array.isArray(v)) return [];
  const out: Snapshot[] = [];
  for (const s of v.slice(0, MAX_SNAPSHOTS)) {
    if (!s || typeof s !== 'object') continue;
    const src = s as Record<string, unknown>;
    out.push({
      id: typeof src.id === 'string' && src.id.length > 0 ? src.id : newId(),
      name: typeof src.name === 'string' && src.name.trim() !== ''
        ? src.name.trim().slice(0, MAX_KEYWORD_LEN)
        : 'Snapshot',
      createdAt: isFiniteNumber(src.createdAt) ? src.createdAt : Date.now(),
      state: normalizeEditState(src.state),
    });
  }
  return out;
}

function normalizeMeta(v: unknown): ImageMeta | null {
  if (!v || typeof v !== 'object') return null;
  const src = v as Record<string, unknown>;
  const str = (x: unknown): string => (typeof x === 'string' ? x.slice(0, 256) : '');
  const numOrNull = (x: unknown): number | null => (isFiniteNumber(x) ? x : null);
  return {
    camera_make: str(src.camera_make),
    camera_model: str(src.camera_model),
    iso: numOrNull(src.iso),
    exposure_time_s: numOrNull(src.exposure_time_s),
    f_number: numOrNull(src.f_number),
    focal_mm: numOrNull(src.focal_mm),
    lens: typeof src.lens === 'string' ? src.lens.slice(0, 256) : null,
    captured_at: typeof src.captured_at === 'string' ? src.captured_at.slice(0, 64) : null,
  };
}

function normalizeRating(v: unknown): Rating {
  if (!isFiniteNumber(v)) return 0;
  return clampNum(Math.round(v), 0, 5) as Rating;
}

function normalizeLabel(v: unknown): ColorLabel {
  if (!isFiniteNumber(v)) return 0;
  return clampNum(Math.round(v), 0, 5) as ColorLabel;
}

function normalizeFlag(v: unknown): Flag {
  return typeof v === 'string' && FLAGS.has(v) ? (v as Flag) : 'none';
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/**
 * Write a catalog (or a selection inside it) to a `.lumiere` archive.
 *
 * Returns the archive bytes; the caller wraps them in a Blob or streams them to
 * a file. Photos are written one at a time so peak memory is one photo plus the
 * archive, never the whole catalog twice — the archive itself lives in wasm
 * memory until `finish`.
 *
 * A photo whose source cannot be read is still exported: its record, edits and
 * thumbnail all travel, and the import marks it offline for relinking. That is
 * the difference between a bundle and a backup, and it is deliberate.
 */
export async function exportBundle(
  deps: BundleDeps,
  catalogId: string,
  opts: BundleOptions,
  onProgress?: (p: BundleProgress) => void,
): Promise<Uint8Array> {
  const parts = await writeBundle(deps, catalogId, opts, deps.codec.createWriter(), onProgress);
  if (parts.length === 1) return parts[0];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * Write a catalog to a `.lumiere` archive as a **Blob**, draining the archive
 * out of wasm memory as it is written.
 *
 * This is the form a 20 GB catalog needs: nothing ever holds the archive, in
 * wasm or in JS. The bytes go into Blob parts as each entry lands, and the
 * browser owns that storage (it spills to disk). Falls back to
 * [`exportBundle`] when the codec has no streaming writer, so the result is the
 * same file either way.
 */
export async function exportBundleBlob(
  deps: BundleDeps,
  catalogId: string,
  opts: BundleOptions,
  onProgress?: (p: BundleProgress) => void,
  mime = 'application/zip',
): Promise<Blob> {
  const writer = deps.codec.createStreamWriter?.() ?? deps.codec.createWriter();
  const parts = await writeBundle(deps, catalogId, opts, writer, onProgress);
  // Each part is a JS-owned copy (wasm-bindgen frees the wasm buffer as it
  // returns) and the Blob constructor snapshots them, so the archive exists
  // only as Blob storage — never as one buffer, in wasm or in JS.
  return new Blob(parts as BlobPart[], { type: mime });
}

/**
 * The one implementation of the archive layout. Returns the archive as ordered
 * parts: one part for a whole-archive writer, many for a streaming one.
 */
async function writeBundle(
  deps: BundleDeps,
  catalogId: string,
  opts: BundleOptions,
  writer: BundleZipWriter | BundleZipStreamWriter,
  onProgress?: (p: BundleProgress) => void,
): Promise<Uint8Array[]> {
  const catalog = await deps.getCatalog(catalogId);
  if (!catalog) {
    writer.abort();
    throw new Error(`catalog ${catalogId} does not exist`);
  }

  const all = await deps.listPhotos(catalogId);
  const wanted = opts.photoIds === null ? all : ((): PhotoEntry[] => {
    const want = new Set(opts.photoIds);
    return all.filter((p) => want.has(p.id));
  })();

  const parts: Uint8Array[] = [];
  const streaming = 'drain' in writer ? (writer as BundleZipStreamWriter) : null;
  // Pull the finished prefix out of wasm after every entry: the archive lives
  // in Blob parts from here on, never in one buffer.
  const drain = (): void => {
    if (!streaming) return;
    for (;;) {
      const part = streaming.drain(DRAIN_CHUNK_BYTES);
      if (part.length === 0) return;
      parts.push(part);
    }
  };

  let ok = false;
  try {
    const records: BundlePhotoRecord[] = [];
    const usedNames = new Set<string>([MANIFEST_ENTRY, STYLES_ENTRY]);
    const keywordIndex = new Set<string>();
    const total = wanted.length + 2;
    let done = 0;

    // Payload first, one photograph at a time: a thumbnail and at most one
    // source file are alive at once, whatever the size of the catalog. The
    // manifest is written afterwards so it can record what actually went in
    // (a thumbnail that did not exist, a source that could not be read).
    for (const p of wanted) {
      for (const k of p.keywords ?? []) keywordIndex.add(k);

      let thumbEntry: string | null = null;
      const thumb = await toBytes(await deps.getThumbnail(p.id));
      if (thumb && thumb.length > 0) {
        // Ids come from the store, but an entry name is a path: sanitize it
        // like any other name.
        thumbEntry = uniqueEntry(
          usedNames, THUMBS_PREFIX, `${safeEntryName(p.id, `photo-${records.length}`)}.jpg`,
        );
        writer.add(thumbEntry, thumb);
      }

      let originalEntry: string | null = null;
      let sizeBytes = await deps.photoSize(p.id);
      if (opts.includeOriginals) {
        const bytes = await deps.getFileBytes(p.id);
        if (bytes && bytes.length > 0) {
          originalEntry = uniqueEntry(
            usedNames, ORIGINALS_PREFIX,
            safeEntryName(p.name, `${safeEntryName(p.id, 'photo')}.raw`),
          );
          writer.add(originalEntry, bytes);
          sizeBytes = bytes.length;
        }
        // An unreadable source is not an export failure: the record, edits and
        // thumbnail still travel and the import marks the photo offline.
      }

      records.push({
        id: p.id,
        name: p.name,
        addedAt: p.addedAt,
        capturedAt: p.capturedAt,
        meta: p.meta,
        width: p.width,
        height: p.height,
        rating: p.rating,
        flag: p.flag,
        colorLabel: p.colorLabel ?? 0,
        keywords: [...(p.keywords ?? [])],
        variantOf: p.variantOf ?? null,
        editState: p.editState,
        snapshots: p.snapshots ?? [],
        sizeBytes,
        original: originalEntry,
        thumb: thumbEntry,
      });
      drain();
      report(onProgress, ++done, total, p.name);
    }

    const styles = (await deps.listStyles()).filter((s) => !s.builtin);
    writer.add(STYLES_ENTRY, encoder.encode(JSON.stringify(styles, null, 2)));
    drain();
    report(onProgress, ++done, total, STYLES_ENTRY);

    const manifest: BundleManifest = {
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      generator: 'lumiere',
      exportedAt: Date.now(),
      includesOriginals: opts.includeOriginals,
      catalog: { ...catalog, photoCount: wanted.length },
      photos: records,
      keywords: [...keywordIndex].sort(),
      labels: LABEL_NAMES,
    };
    writer.add(MANIFEST_ENTRY, encoder.encode(JSON.stringify(manifest, null, 2)));
    drain();
    report(onProgress, ++done, total, MANIFEST_ENTRY);

    parts.push(writer.finish());
    ok = true;
    return parts;
  } finally {
    if (!ok) writer.abort();
  }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/**
 * The entries of an archive, however they are being read: from one buffer in
 * wasm memory, or by range out of a file. The importer below only knows this.
 */
interface BundleEntries {
  names(): string[];
  /** Bytes of one entry, CRC-verified. Throws when absent or corrupt. */
  read(name: string): Promise<Uint8Array>;
  close(): void;
}

function memoryEntries(reader: BundleZipReader): BundleEntries {
  return {
    names: () => reader.names(),
    read: (name) => Promise.resolve(reader.read(name)),
    close: () => reader.close(),
  };
}

/**
 * Entries read straight out of the source file. The payload is sliced from the
 * File — it never passes through wasm — and then handed back for the CRC check,
 * so an import holds one entry, not the archive.
 */
function rangeEntries(reader: BundleRangeReader, source: BundleRangeSource): BundleEntries {
  return {
    names: () => reader.names(),
    async read(name: string): Promise<Uint8Array> {
      const { offset, length } = reader.entryRange(name);
      const bytes = await source.read(offset, length);
      reader.verify(name, bytes); // wrong length or wrong CRC throws
      return bytes;
    },
    close: () => reader.close(),
  };
}

async function parseManifest(entries: BundleEntries): Promise<BundleManifest> {
  const names = new Set(entries.names());
  if (!names.has(MANIFEST_ENTRY)) {
    throw new Error(`this file is not a lumiere bundle: it has no ${MANIFEST_ENTRY}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(await entries.read(MANIFEST_ENTRY)));
  } catch (e) {
    throw new Error(`${MANIFEST_ENTRY} is damaged: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${MANIFEST_ENTRY} is not a bundle manifest`);
  }
  return parsed as BundleManifest;
}

/**
 * Read a `.lumiere` archive into a new catalog.
 *
 * Refuses a newer schema version outright: reading a bundle we only half
 * understand and writing the result back is how edits get lost, so the answer
 * is a message telling the user to update, not a partial import.
 *
 * Everything lands in a catalog created for this import. If any step throws,
 * that catalog is deleted again — an existing catalog is never modified, and a
 * failed import leaves the database exactly as it was.
 */
export async function importBundle(
  deps: BundleDeps,
  bytes: Uint8Array,
  onProgress?: (p: BundleProgress) => void,
): Promise<ImportBundleResult> {
  return importEntries(deps, memoryEntries(deps.codec.openReader(bytes)), onProgress);
}

/**
 * Read a `.lumiere` archive from a File or Blob **without loading it**.
 *
 * The reader asks for the ranges it needs (end record, central directory, local
 * headers) and each entry is sliced straight out of the file, so importing a
 * 20 GB bundle costs one photograph of memory rather than two copies of the
 * archive. Falls back to reading the whole source when the codec has no range
 * reader, which is the same import either way.
 */
export async function importBundleFrom(
  deps: BundleDeps,
  source: BundleRangeSource,
  onProgress?: (p: BundleProgress) => void,
): Promise<ImportBundleResult> {
  const open = deps.codec.openRangeReader;
  if (!open) {
    const whole = await source.read(0, source.size);
    return importBundle(deps, whole, onProgress);
  }
  const reader = await open(source);
  return importEntries(deps, rangeEntries(reader, source), onProgress);
}

async function importEntries(
  deps: BundleDeps,
  entries: BundleEntries,
  onProgress?: (p: BundleProgress) => void,
): Promise<ImportBundleResult> {
  const reader = entries;
  try {
    const manifest = await parseManifest(entries);

    const version = manifest.schemaVersion;
    if (!isFiniteNumber(version) || version < 1 || Math.round(version) !== version) {
      throw new Error(`${MANIFEST_ENTRY} has no usable schemaVersion`);
    }
    if (version > BUNDLE_SCHEMA_VERSION) {
      throw new Error(
        `This bundle was written by a newer version of lumiere (bundle schema ${version}, `
        + `this build reads up to ${BUNDLE_SCHEMA_VERSION}). Update lumiere to open it — `
        + 'importing it here would drop the parts this build does not understand.',
      );
    }

    const rawPhotos = Array.isArray(manifest.photos) ? manifest.photos : [];
    if (rawPhotos.length > MAX_PHOTOS) {
      throw new Error(
        `${MANIFEST_ENTRY} claims ${rawPhotos.length} photographs, the limit is ${MAX_PHOTOS}`,
      );
    }
    const srcCatalog = (manifest.catalog ?? {}) as Partial<Catalog>;
    const catalogName = typeof srcCatalog.name === 'string' && srcCatalog.name.trim() !== ''
      ? srcCatalog.name.trim().slice(0, MAX_NAME_LEN)
      : 'Imported catalog';

    const entryNames = new Set(reader.names());
    const total = rawPhotos.length + 2;
    let done = 0;
    report(onProgress, done, total, catalogName);

    // Styles written by this import, so a failure can take them back out.
    const writtenStyleIds: string[] = [];
    const catalog = await deps.createCatalog(catalogName);
    try {
      // Ids are re-minted so an imported catalog can coexist with the one it
      // was exported from; every reference is remapped through this map.
      const idMap = new Map<string, string>();
      for (const raw of rawPhotos) {
        const oldId = raw && typeof raw === 'object' && typeof raw.id === 'string' ? raw.id : null;
        const fresh = deps.newId();
        if (oldId !== null && !idMap.has(oldId)) idMap.set(oldId, fresh);
      }

      let offline = 0;
      let imported = 0;
      let index = 0;
      for (const raw of rawPhotos) {
        index++;
        if (!raw || typeof raw !== 'object') continue; // a junk record is skipped, not fatal
        const oldId = typeof raw.id === 'string' ? raw.id : null;
        const id = (oldId !== null ? idMap.get(oldId) : undefined) ?? deps.newId();
        const name = typeof raw.name === 'string' && raw.name.trim() !== ''
          ? raw.name.trim().slice(0, MAX_NAME_LEN)
          : `photo-${index}`;

        let thumb: Uint8Array | null = null;
        if (typeof raw.thumb === 'string' && entryNames.has(raw.thumb)) {
          thumb = await reader.read(raw.thumb);
        }
        let original: { name: string; bytes: Uint8Array } | null = null;
        if (typeof raw.original === 'string' && entryNames.has(raw.original)) {
          original = { name, bytes: await reader.read(raw.original) };
        }
        if (original === null) offline++;

        const sizeBytes = original !== null
          ? original.bytes.length
          : (isFiniteNumber(raw.sizeBytes) && raw.sizeBytes >= 0 ? Math.round(raw.sizeBytes) : null);

        const variantOfOld = typeof raw.variantOf === 'string' ? raw.variantOf : null;
        const entry: PhotoEntry = {
          id,
          name,
          addedAt: isFiniteNumber(raw.addedAt) ? raw.addedAt : Date.now(),
          capturedAt: isFiniteNumber(raw.capturedAt) ? raw.capturedAt : null,
          meta: normalizeMeta(raw.meta),
          width: isFiniteNumber(raw.width) ? Math.max(0, Math.round(raw.width)) : 0,
          height: isFiniteNumber(raw.height) ? Math.max(0, Math.round(raw.height)) : 0,
          rating: normalizeRating(raw.rating),
          flag: normalizeFlag(raw.flag),
          editState: raw.editState === null || raw.editState === undefined
            ? null
            : normalizeEditState(raw.editState),
          hasHandle: false,
          catalogId: catalog.id,
          // A variant whose parent is missing from the bundle becomes a plain
          // photograph rather than a dangling reference.
          variantOf: variantOfOld !== null ? (idMap.get(variantOfOld) ?? null) : null,
          snapshots: normalizeSnapshots(raw.snapshots, () => deps.newId()),
          keywords: normalizeKeywords(raw.keywords),
          colorLabel: normalizeLabel(raw.colorLabel),
          offline: original === null,
        };
        await deps.putPhoto({ entry, sizeBytes, thumb, original });
        imported++;
        report(onProgress, ++done, total, name);
      }

      // Styles: an id already in use belongs to the user's own style, so the
      // imported one is re-minted instead of overwriting it.
      let styles = 0;
      if (entryNames.has(STYLES_ENTRY)) {
        const taken = new Set((await deps.listStyles()).map((s) => s.id));
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(decoder.decode(await reader.read(STYLES_ENTRY)));
        } catch {
          parsed = null; // a damaged styles.json costs styles, not the catalog
        }
        if (Array.isArray(parsed)) {
          for (const s of parsed) {
            if (!s || typeof s !== 'object') continue;
            const src = s as Record<string, unknown>;
            if (typeof src.name !== 'string' || src.name.trim() === '') continue;
            let id = typeof src.id === 'string' && src.id.length > 0 ? src.id : deps.newId();
            while (taken.has(id)) id = deps.newId();
            taken.add(id);
            await deps.saveStyle({
              id,
              name: src.name.trim().slice(0, MAX_NAME_LEN),
              builtin: false,
              state: normalizeEditState(src.state),
            });
            writtenStyleIds.push(id);
            styles++;
          }
        }
      }
      report(onProgress, ++done, total, STYLES_ENTRY);

      const coverOld = typeof srcCatalog.coverId === 'string' ? srcCatalog.coverId : null;
      await deps.updateCatalog(catalog.id, {
        notes: typeof srcCatalog.notes === 'string' ? srcCatalog.notes.slice(0, 8192) : '',
        coverId: coverOld !== null ? (idMap.get(coverOld) ?? null) : null,
        createdAt: isFiniteNumber(srcCatalog.createdAt) ? srcCatalog.createdAt : catalog.createdAt,
        modifiedAt: Date.now(),
      });
      report(onProgress, total, total, catalogName);

      // `photos` is what was actually written, not what the manifest claimed.
      return { catalogId: catalog.id, photos: imported, styles, offline };
    } catch (e) {
      // Roll back to exactly the state before the import: the catalog AND the
      // styles already written, which live outside it and would otherwise
      // survive a failed import as orphans.
      try {
        await deps.deleteCatalog(catalog.id);
      } catch {
        /* the original error is the one worth reporting */
      }
      for (const id of writtenStyleIds) {
        try {
          await deps.deleteStyle(id);
        } catch {
          /* same: never mask the original failure */
        }
      }
      throw e;
    }
  } finally {
    reader.close();
  }
}

// ---------------------------------------------------------------------------
// Relink
// ---------------------------------------------------------------------------

/** The slice of FileSystemDirectoryHandle relink needs; kept structural. */
interface DirHandleLike {
  kind?: string;
  name?: string;
  values(): AsyncIterable<FileHandleLike | DirHandleLike>;
}
interface FileHandleLike {
  kind?: string;
  name?: string;
  getFile(): Promise<{ name: string; size: number }>;
}

function isDir(h: FileHandleLike | DirHandleLike): h is DirHandleLike {
  return (h as DirHandleLike).kind === 'directory'
    || typeof (h as DirHandleLike).values === 'function';
}

/**
 * Re-attach offline photographs to files in a chosen folder, matching by
 * filename and size — the pair that survives a copy to a NAS or an external
 * drive, and that a same-named different file cannot pass.
 *
 * A photo whose recorded size is unknown (imported from an older catalog) is
 * matched on filename alone, and only when that filename is unique in the tree:
 * one candidate is a re-found file, two are a guess.
 */
export async function relinkDirectory(
  deps: BundleDeps,
  catalogId: string,
  dirHandle: unknown,
  onProgress?: (p: BundleProgress) => void,
): Promise<RelinkResult> {
  const root = dirHandle as DirHandleLike | null;
  if (!root || typeof root.values !== 'function') {
    throw new Error('relink needs a directory handle from the folder picker');
  }
  const offline = await deps.listOffline(catalogId);
  if (offline.length === 0) return { matched: 0, unmatched: [] };

  // Walk the tree once, indexing by lowercased name + size and by name alone.
  const byNameSize = new Map<string, { handle: unknown; size: number }>();
  const byName = new Map<string, { handle: unknown; size: number; count: number }>();
  let seen = 0;

  const walk = async (dir: DirHandleLike, depth: number): Promise<void> => {
    if (depth > MAX_RELINK_DEPTH || seen >= MAX_RELINK_FILES) return;
    for await (const child of dir.values()) {
      if (seen >= MAX_RELINK_FILES) return;
      if (isDir(child)) {
        await walk(child, depth + 1);
        continue;
      }
      const fh = child as FileHandleLike;
      let file: { name: string; size: number };
      try {
        file = await fh.getFile();
      } catch {
        continue; // unreadable entry: skip it, keep walking
      }
      seen++;
      const key = file.name.toLowerCase();
      byNameSize.set(`${key}\u0000${file.size}`, { handle: fh, size: file.size });
      const prev = byName.get(key);
      if (prev) prev.count++;
      else byName.set(key, { handle: fh, size: file.size, count: 1 });
    }
  };
  await walk(root, 0);

  let matched = 0;
  const unmatched: string[] = [];
  let done = 0;
  for (const photo of offline) {
    const key = photo.name.toLowerCase();
    const size = await deps.photoSize(photo.id);
    let hit: { handle: unknown; size: number } | undefined;
    if (size !== null) {
      hit = byNameSize.get(`${key}\u0000${size}`);
    } else {
      const only = byName.get(key);
      if (only && only.count === 1) hit = { handle: only.handle, size: only.size };
    }
    if (hit) {
      await deps.relinkPhoto(photo.id, hit.handle, hit.size);
      matched++;
    } else {
      unmatched.push(photo.name);
    }
    report(onProgress, ++done, offline.length, photo.name);
  }
  return { matched, unmatched };
}
