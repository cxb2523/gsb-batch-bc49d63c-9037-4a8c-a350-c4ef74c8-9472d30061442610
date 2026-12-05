// Sidecar filesystem layer — File System Access handles, honestly.
//
// Writing a file NEXT TO the RAW needs a DIRECTORY handle: a
// FileSystemFileHandle can open its own bytes and nothing else, so a
// photograph added through the file picker (or dropped onto the window) has no
// writable neighbourhood at all. That is not an error and it is not hidden —
// it is reported as `no-directory`, and the catalog keeps working exactly as
// it did before. Sidecars are a portability guarantee, never a precondition.
//
// The four situations that are genuinely different, and are kept apart because
// the interface has to say different things about them:
//
//   no-directory       photographs came from the file picker; nowhere to write
//   unsupported        this browser has no writable File System Access API
//                      (Firefox and Safari today): reading a folder works,
//                      writing into it does not
//   permission-denied  the user declined readwrite on the folder, or a granted
//                      permission has lapsed and the re-request was refused
//   read-only          the folder is on read-only media or the OS refuses the
//                      write (NoModificationAllowedError)
//
// Nothing here throws for any of them. A sidecar that cannot be written is a
// diagnostic, not a failed edit.
//
// No catalog knowledge: ./sync.ts owns that. This file only moves text.

import {
  MAX_SIDECAR_BYTES, isLegacySidecarName, isSidecarName, legacySidecarFileName,
  parseSidecar, serializeSidecar, sidecarFileName, isSafeFileName, sourceNameFor,
} from './format';
import type { Sidecar, SidecarParseStatus } from './format';

// ---------------------------------------------------------------------------
// Structural handle types
// ---------------------------------------------------------------------------
//
// Everything is probed at runtime rather than typed against lib.dom: handles
// cross the structured-clone boundary out of IndexedDB, engines differ in what
// they implement, and a Tauri build will hand in its own objects.

export interface WritableLike {
  write(data: string): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface FileHandleLike {
  kind?: string;
  name: string;
  getFile(): Promise<File>;
  createWritable?(opts?: { keepExistingData?: boolean }): Promise<WritableLike>;
  queryPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<string>;
  requestPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<string>;
}

export interface DirHandleLike {
  kind?: string;
  name: string;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileHandleLike>;
  values?(): AsyncIterable<FileHandleLike | DirHandleLike>;
  queryPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<string>;
  requestPermission?(desc: { mode: 'read' | 'readwrite' }): Promise<string>;
}

export function isDirHandle(h: unknown): h is DirHandleLike {
  if (!h || typeof h !== 'object') return false;
  const d = h as DirHandleLike;
  return d.kind === 'directory' || typeof d.getFileHandle === 'function';
}

function errName(err: unknown): string {
  if (err && typeof err === 'object' && typeof (err as { name?: unknown }).name === 'string') {
    return (err as { name: string }).name;
  }
  return '';
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// ---------------------------------------------------------------------------
// Permission
// ---------------------------------------------------------------------------

export type PermissionState = 'granted' | 'denied' | 'unknown';

/**
 * Ask for `mode` on a handle. `unknown` means the engine has no permission API
 * (Firefox's OPFS-only handles, a Tauri shim): the caller then tries the
 * operation and lets it fail honestly rather than guessing.
 *
 * `requestPermission` must be called from a user gesture in Chromium, so the
 * caller is expected to be inside one (the import/relink click). When it is
 * not, the request rejects and this returns `denied`, which is the truth.
 */
export async function ensurePermission(
  handle: { queryPermission?: (d: { mode: 'read' | 'readwrite' }) => Promise<string>;
    requestPermission?: (d: { mode: 'read' | 'readwrite' }) => Promise<string> },
  mode: 'read' | 'readwrite',
): Promise<PermissionState> {
  if (typeof handle.queryPermission !== 'function'
    && typeof handle.requestPermission !== 'function') {
    return 'unknown';
  }
  try {
    if (typeof handle.queryPermission === 'function') {
      const s = await handle.queryPermission({ mode });
      if (s === 'granted') return 'granted';
      if (s === 'denied' && typeof handle.requestPermission !== 'function') return 'denied';
    }
    if (typeof handle.requestPermission === 'function') {
      return (await handle.requestPermission({ mode })) === 'granted' ? 'granted' : 'denied';
    }
  } catch {
    return 'denied'; // a rejected request (no user gesture, revoked) is a denial
  }
  return 'denied';
}

/** Whether this directory handle can be written at all, without writing. */
export function canWrite(dir: DirHandleLike | null | undefined): boolean {
  return !!dir && typeof dir.getFileHandle === 'function';
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type SidecarReadStatus =
  | 'ok'
  | 'absent'
  | 'unreadable'
  | 'permission-denied'
  | SidecarParseStatus;

export interface SidecarReadResult {
  status: SidecarReadStatus;
  sidecar: Sidecar | null;
  repairs: string[];
  /** The raw text, when it was readable. Handed on for the identical test. */
  text: string | null;
  error?: string;
}

/** Read and parse one sidecar file handle. */
export async function readSidecarHandle(
  handle: FileHandleLike, fallbackSourceName = '',
): Promise<SidecarReadResult> {
  let text: string;
  try {
    const file = await handle.getFile();
    if (typeof file.size === 'number' && file.size > MAX_SIDECAR_BYTES) {
      return { status: 'too-large', sidecar: null, repairs: [], text: null };
    }
    text = await file.text();
  } catch (err) {
    const name = errName(err);
    const status: SidecarReadStatus =
      name === 'NotAllowedError' || name === 'SecurityError' ? 'permission-denied'
        : name === 'NotFoundError' ? 'absent' : 'unreadable';
    return { status, sidecar: null, repairs: [], text: null, error: errText(err) };
  }
  const parsed = parseSidecar(text, fallbackSourceName);
  return {
    status: parsed.status === 'ok' ? 'ok' : parsed.status,
    sidecar: parsed.sidecar,
    repairs: parsed.repairs,
    text,
  };
}

/**
 * Read the sidecar of `sourceName` from a directory. Absent is not an error.
 *
 * The current name is tried first and the pre-rename one only when it is not
 * there, so a folder that has both — the app wrote a new one beside a file an
 * older build left behind — always reads the newer of the two.
 */
export async function readSidecar(
  dir: DirHandleLike, sourceName: string,
): Promise<SidecarReadResult> {
  if (!isSafeFileName(sourceName)) {
    return {
      status: 'unreadable', sidecar: null, repairs: [], text: null,
      error: `unsafe source name: ${JSON.stringify(sourceName)}`,
    };
  }
  let last: SidecarReadResult = { status: 'absent', sidecar: null, repairs: [], text: null };
  for (const fileName of [sidecarFileName(sourceName), legacySidecarFileName(sourceName)]) {
    let handle: FileHandleLike;
    try {
      handle = await dir.getFileHandle(fileName);
    } catch (err) {
      const name = errName(err);
      if (name === 'NotFoundError') continue; // try the other name
      const status: SidecarReadStatus =
        name === 'NotAllowedError' || name === 'SecurityError' ? 'permission-denied' : 'unreadable';
      last = { status, sidecar: null, repairs: [], text: null, error: errText(err) };
      continue;
    }
    return readSidecarHandle(handle, sourceName);
  }
  return last;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export type SidecarWriteStatus =
  | 'written'
  | 'unchanged'
  | 'no-directory'
  | 'unsupported'
  | 'permission-denied'
  | 'read-only'
  | 'failed';

export interface SidecarWriteResult {
  status: SidecarWriteStatus;
  fileName: string;
  bytes: number;
  error?: string;
}

/**
 * Write one sidecar. `previousPayload` is the payload JSON of what is already
 * on disk, when the caller has read it: equal content is left alone and
 * reported as `unchanged`, which keeps a re-import of an unmodified folder from
 * touching a single file — and, more importantly, keeps `writtenAtMs` from
 * marching forward under a catalog that has not changed (the conflict rule
 * reads that timestamp).
 *
 * The write itself goes through `createWritable`, which the platform
 * implements as a swap file committed on close: an interrupted write leaves the
 * previous sidecar intact rather than a truncated one.
 *
 * A sidecar left by the pre-rename build is superseded once the new file is on
 * disk, and is then removed. That is a rename, not a deletion: the file that
 * replaces it was just written successfully and carries the same information
 * under the current name. Leaving it would be worse than removing it — a stale
 * copy of the same photograph's work, sitting next to the live one, waiting to
 * be read back by something as if it were current.
 */
export async function writeSidecar(
  dir: DirHandleLike | null | undefined,
  sourceName: string,
  sidecar: Sidecar,
  opts: { previousPayload?: string | null; currentPayload?: string } = {},
): Promise<SidecarWriteResult> {
  const fileName = sidecarFileName(sourceName);
  if (!isSafeFileName(sourceName)) {
    return {
      status: 'failed', fileName, bytes: 0,
      error: `unsafe source name: ${JSON.stringify(sourceName)}`,
    };
  }
  if (!canWrite(dir)) return { status: 'no-directory', fileName, bytes: 0 };
  if (opts.previousPayload != null && opts.currentPayload != null
    && opts.previousPayload === opts.currentPayload) {
    return { status: 'unchanged', fileName, bytes: 0 };
  }
  const text = serializeSidecar(sidecar);
  let handle: FileHandleLike;
  try {
    handle = await (dir as DirHandleLike).getFileHandle(fileName, { create: true });
  } catch (err) {
    return { status: mapWriteError(err), fileName, bytes: 0, error: errText(err) };
  }
  if (typeof handle.createWritable !== 'function') {
    return { status: 'unsupported', fileName, bytes: 0 };
  }
  let w: WritableLike;
  try {
    w = await handle.createWritable();
  } catch (err) {
    return { status: mapWriteError(err), fileName, bytes: 0, error: errText(err) };
  }
  try {
    await w.write(text);
    await w.close();
  } catch (err) {
    try {
      await w.abort?.(err);
    } catch {
      // The swap file is the platform's to clean up; nothing else to do here.
    }
    return { status: mapWriteError(err), fileName, bytes: 0, error: errText(err) };
  }
  await removeSupersededLegacy(dir as DirHandleLike, sourceName);
  return { status: 'written', fileName, bytes: text.length };
}

/**
 * Best-effort removal of the pre-rename twin, once the current file is safely
 * on disk. Every failure is swallowed: the write succeeded, and a leftover file
 * is a tidiness problem, never a correctness one.
 */
async function removeSupersededLegacy(
  dir: DirHandleLike, sourceName: string,
): Promise<void> {
  const d = dir as DirHandleLike & { removeEntry?: (n: string, o?: unknown) => Promise<void> };
  if (typeof d.removeEntry !== 'function') return;
  try {
    await d.removeEntry(legacySidecarFileName(sourceName));
  } catch {
    // Not there (the common case), read-only, or unsupported: nothing to do.
  }
}

function mapWriteError(err: unknown): SidecarWriteStatus {
  switch (errName(err)) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'permission-denied';
    case 'NoModificationAllowedError':
      return 'read-only';
    case 'TypeError':
      return 'unsupported';
    default:
      return 'failed';
  }
}

/**
 * Delete a photograph's sidecar. Used when sidecar writing is switched off for
 * a catalog and the user asks for the files to go with it — never implicitly:
 * removing a photograph from a catalog must not remove the record of its
 * edits from the disk, since that is the copy the catalog does not own.
 */
export async function removeSidecar(
  dir: DirHandleLike | null | undefined, sourceName: string,
): Promise<'removed' | 'absent' | 'unsupported' | 'permission-denied' | 'failed'> {
  const d = dir as (DirHandleLike & { removeEntry?: (n: string, o?: unknown) => Promise<void> })
    | null | undefined;
  if (!d || typeof d.removeEntry !== 'function') return 'unsupported';
  if (!isSafeFileName(sourceName)) return 'failed';
  // Both names, because both are this photograph's sidecar: asking for the
  // record of the edits to go and leaving the pre-rename copy behind would not
  // be doing what was asked.
  let outcome: 'removed' | 'absent' | 'permission-denied' | 'failed' = 'absent';
  for (const fileName of [sidecarFileName(sourceName), legacySidecarFileName(sourceName)]) {
    try {
      await d.removeEntry(fileName);
      if (outcome === 'absent') outcome = 'removed';
    } catch (err) {
      const name = errName(err);
      if (name === 'NotFoundError') continue;
      if (outcome !== 'removed') {
        outcome = name === 'NotAllowedError' || name === 'SecurityError'
          ? 'permission-denied' : 'failed';
      }
    }
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Scanning a folder
// ---------------------------------------------------------------------------

/** Extensions the app can decode; the picker offers exactly these. */
export const SOURCE_EXTENSIONS: readonly string[] = [
  '.cr2', '.cr3', '.nef', '.arw', '.raf', '.dng',
  // The scan module reads flatbed output too (docs/product.md finding 8).
  '.tif', '.tiff', '.jpg', '.jpeg', '.png',
];

export function isSourceName(name: string): boolean {
  if (isSidecarName(name)) return false;
  const lower = name.toLowerCase();
  for (const ext of SOURCE_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

export interface ScannedFile {
  name: string;
  /** Directory path relative to the scan root, '' at the root. */
  dir: string;
  handle: FileHandleLike;
  size: number;
}

export interface FolderScan {
  sources: ScannedFile[];
  /** Keyed by `${dir}\u0000${sourceName.toLowerCase()}`. */
  sidecars: Map<string, ScannedFile>;
  /** Sidecars whose source file is not in the folder (a moved or deleted RAW). */
  orphanSidecars: ScannedFile[];
  filesSeen: number;
  truncated: boolean;
}

/** A mis-click on `/` must not walk a disk. Same bounds the relink walk uses. */
const MAX_DEPTH = 8;
const MAX_FILES = 200_000;

export function scanKey(dir: string, sourceName: string): string {
  return `${dir}\u0000${sourceName.toLowerCase()}`;
}

/**
 * Walk a directory once, splitting it into source files and the sidecars that
 * belong to them. Pairing is per directory: a sidecar only ever describes the
 * file beside it, so a folder of folders imports correctly and two rolls with
 * the same filenames never cross-contaminate.
 */
export async function scanFolder(
  root: DirHandleLike,
  opts: { maxDepth?: number; maxFiles?: number; isSource?: (name: string) => boolean } = {},
): Promise<FolderScan> {
  const maxDepth = opts.maxDepth ?? MAX_DEPTH;
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const isSource = opts.isSource ?? isSourceName;
  const sources: ScannedFile[] = [];
  const sidecars = new Map<string, ScannedFile>();
  let filesSeen = 0;
  let truncated = false;

  const walk = async (dir: DirHandleLike, path: string, depth: number): Promise<void> => {
    if (depth > maxDepth || typeof dir.values !== 'function') return;
    for await (const child of dir.values()) {
      if (filesSeen >= maxFiles) {
        truncated = true;
        return;
      }
      if (isDirHandle(child) && typeof (child as DirHandleLike).values === 'function') {
        await walk(child as DirHandleLike, path === '' ? child.name : `${path}/${child.name}`, depth + 1);
        continue;
      }
      const fh = child as FileHandleLike;
      const name = fh.name;
      if (typeof name !== 'string' || name === '') continue;
      if (isSidecarName(name)) {
        const src = sourceNameFor(name);
        if (src !== null) {
          filesSeen += 1;
          const key = scanKey(path, src);
          const seen = sidecars.get(key);
          // A folder can hold both names for one photograph. The current one
          // wins whichever order the directory enumerates them in.
          if (!seen || !isLegacySidecarName(name)) {
            sidecars.set(key, { name, dir: path, handle: fh, size: -1 });
          }
        }
        continue;
      }
      if (!isSource(name)) continue;
      let size = -1;
      try {
        size = (await fh.getFile()).size;
      } catch {
        continue; // unreadable entry: skip it, keep walking
      }
      filesSeen += 1;
      sources.push({ name, dir: path, handle: fh, size });
    }
  };
  await walk(root, '', 0);

  const present = new Set(sources.map((s) => scanKey(s.dir, s.name)));
  const orphanSidecars: ScannedFile[] = [];
  for (const [key, file] of sidecars) {
    if (!present.has(key)) orphanSidecars.push(file);
  }
  return { sources, sidecars, orphanSidecars, filesSeen, truncated };
}
