// Integration spine — wires state, gpu, film, ui, export, library, wasm together.
import type {
  AppViewV5, BundleOptions, BundleProgress, Catalog, ColorLabel,
  ContactSheetOptions, EditState, ExportBandSession, ExportOptions,
  ExportRenderSource, FilmRuntime, Flag, GpuPipeline, Histogram, ImageMeta,
  ImportBundleResult, LibraryFacets, LibraryFilter, LibraryHooks, PasteScope,
  PhotoEntry, Preset, Rating, RelinkResult, ScanState, SidecarMode,
  SidecarRebuildSummary, SidecarWriteSummary, SmartAlbum, Snapshot, SortKey,
  SpotRecord, StorageStatus, Store, ToolMode, UiCommand, UiHooks, ViewTransform,
} from './types';
import { DEFAULT_EDIT_STATE } from './types';
import { createStore } from './state/index';
import { autoTonePatch, computeAutoTone } from './state/autotone';
import { createPipeline } from './gpu/index';
import type { GpuPipelineExt } from './gpu/index';
import { totalRotateDeg } from './gpu/optics';
import type { FilmRuntimeExt } from './film/index';
import { FILM_STOCKS, getStock, buildFilmRuntime, reciprocityLabel } from './film/index';
import type { ScanAnalysis, ScanInvertOpts } from './scan/index';
import {
  analyzeScan, describeAnalysis, forwardScan, invertScan, recommendedOpts,
  registerScanHost,
} from './scan/index';
import { applySpots, registerSpotHost, suggestSource } from './spot/index';
import { buildUi } from './ui/index';
import type { CullHost, CullPixelSource } from './ui/cull';
import type { ExportDeps } from './export/index';
import { EXPORT_STALE_MESSAGE, runExport, runExportToBlob } from './export/index';
import { createCatalog, makeThumbnail } from './library/index';
import {
  ALL_PHOTOS, collectFacets, deleteSmartAlbum as removeSmartAlbum, evaluateSmartAlbum,
  listSmartAlbums, pruneSmartAlbums, renameSmartAlbum as retitleSmartAlbum,
  saveSmartAlbum as storeSmartAlbum,
} from './library/smart';
import type { DirHandleLike, SidecarWriteReport } from './sidecar/index';
import {
  applySidecarsFromDirectory, getSidecarMode, isDirHandle, rebuildCatalogFromFolder,
  setSidecarMode,
  writeSidecarsFor,
} from './sidecar/index';
import type { OutputOverlay, PictureBands } from './output/index';
import { FrameComposer, REBATE_MARK, planFrame, watermarkBox } from './output/index';
// The catalog store applies this sanitizer to every style it writes. Preset
// JSON arriving from a file is untrusted and UiHooks.importPresetsJson is
// synchronous, so the same function runs here: the in-memory style list and
// the database row are then identical by construction, and no unvalidated
// EditState can reach a GPU uniform through the styles path.
import { sanitizeStyleRecord } from './library/validate';
import init, {
  decode_raw, image_width, image_height, image_meta_json,
  preview_width, preview_height, get_preview_rgba_f32,
  full_pixels_ptr, full_pixels_len,
  extract_meta_json, extract_preview_jpeg,
  free_image, encode_image8, encode_image16, log_luma_histogram,
  encode_begin, encode_rows8, encode_rows16, encode_drain, encode_finish, encode_abort,
} from './wasm/rawcore';

const PREVIEW_MAX_DIM = 2560;
const THUMB_DECODE_MAX_DIM = 512;
const EDIT_SAVE_DEBOUNCE_MS = 800;
const INGEST_CONCURRENCY = 2;
const RAW_EXT_RE = /\.(cr2|cr3|nef|arw|raf|dng)$/i;
/**
 * The extension a catalog bundle is written with. Kept here rather than
 * imported from ../bundle so that opening the application still never loads the
 * archive code; ui/catalogs.ts states the same value for the file picker, which
 * also accepts the pre-rename `.photolab` extension on the way in.
 */
const BUNDLE_EXT = '.lumiere';

// Linear Rec.2020 (D65) -> linear sRGB, row-major (SRGB_FROM_XYZ x
// XYZ_FROM_REC2020, same primaries as the GPU display pass).
const SRGB_FROM_REC2020 = [
  1.6605, -0.5876, -0.0728,
  -0.1246, 1.1329, -0.0083,
  -0.0182, -0.1006, 1.1187,
];

function srgbEncode(c: number): number {
  const v = c < 0 ? 0 : c > 1 ? 1 : c;
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

/** Convert linear Rec.2020 RGBA f32 pixels to display sRGB-encoded 0..1 in place-free copy. */
function rec2020ToSrgbEncoded(pixels: Float32Array): Float32Array {
  const out = new Float32Array(pixels.length);
  const m = SRGB_FROM_REC2020;
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    out[i] = srgbEncode(m[0] * r + m[1] * g + m[2] * b);
    out[i + 1] = srgbEncode(m[3] * r + m[4] * g + m[5] * b);
    out[i + 2] = srgbEncode(m[6] * r + m[7] * g + m[8] * b);
    out[i + 3] = 1;
  }
  return out;
}

function parseCapturedAt(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || iso === '') return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** Bounded-concurrency sequential pool; errors in one item do not stop the rest. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (e) {
        console.warn('lumiere ingest: item failed', e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// A Store facade whose inner store can be replaced wholesale when the open
// photo changes: undo history is per-photo (contract section 11, develop
// switches must not leak edit history across photographs). Subscribers
// register once on the facade and survive swaps.
function createSwappableStore(): { store: Store; swap(initial: EditState): void } {
  const subs = new Set<(s: EditState) => void>();
  const forward = (s: EditState): void => {
    for (const cb of [...subs]) cb(s);
  };
  let inner = createStore();
  let unsub = inner.subscribe(forward);
  const store: Store = {
    get: () => inner.get(),
    patch: (p, o) => inner.patch(p, o),
    subscribe(cb) {
      subs.add(cb);
      return () => { subs.delete(cb); };
    },
    undo: () => inner.undo(),
    redo: () => inner.redo(),
    canUndo: () => inner.canUndo(),
    canRedo: () => inner.canRedo(),
    reset: () => inner.reset(),
    listPresets: () => inner.listPresets(),
    savePreset: (n) => inner.savePreset(n),
    applyPreset: (id) => inner.applyPreset(id),
    deletePreset: (id) => inner.deletePreset(id),
    exportPresetsJson: () => inner.exportPresetsJson(),
    importPresetsJson: (j) => inner.importPresetsJson(j),
  };
  return {
    store,
    swap(initial: EditState): void {
      unsub();
      inner = createStore();
      inner.patch(initial);
      unsub = inner.subscribe(forward);
      forward(inner.get());
    },
  };
}

/**
 * Area-average downscale of an RGBA f32 buffer. Used to reduce a scanned
 * negative before inversion so a small export does not pay for a
 * full-resolution nonlinear transform.
 */
function boxDownscaleRgba(
  src: Float32Array, w: number, h: number, scale: number,
): { pixels: Float32Array; width: number; height: number } {
  const dw = Math.max(1, Math.round(w * scale));
  const dh = Math.max(1, Math.round(h * scale));
  const out = new Float32Array(dw * dh * 4);
  const sx = w / dw;
  const sy = h / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.min(h, Math.max(y0 + 1, Math.floor((y + 1) * sy)));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.min(w, Math.max(x0 + 1, Math.floor((x + 1) * sx)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * w + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) {
          r += src[i]; g += src[i + 1]; b += src[i + 2]; n++;
        }
      }
      const o = (y * dw + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 1;
    }
  }
  return { pixels: out, width: dw, height: dh };
}

async function boot() {
  // Keep the init output: `wasm.memory` backs the zero-copy full-res pixel
  // views constructed in getFullSource (contract full_pixels_ptr/len).
  const wasm = await init();
  const root = document.getElementById('app')!;
  const swappable = createSwappableStore();
  const store = swappable.store;

  const catalog = createCatalog();
  await catalog.init();

  let handle: number | null = null;
  let meta: ImageMeta | null = null;
  let fullDims: { width: number; height: number } | null = null;
  let previewDims: { width: number; height: number } | null = null;
  let imageSeed = 1;
  let tool: ToolMode = 'develop';
  let bypass = false;
  let clipWarning = false;
  let view: ViewTransform = { zoom: 1, panX: 0, panY: 0 };
  let histogram: Histogram | null = null;
  let filmRuntime: FilmRuntime | null = null;
  let filmKey = '';
  let renderQueued = false;
  let histTimer = 0;
  let histTrailing: ReturnType<typeof setTimeout> | null = null;
  // Incremented whenever the loaded image changes (including to "none");
  // exports capture it and abort when it moved (MINOR: open/export race).
  let loadGen = 0;

  // -- scanned negatives (docs/product.md finding 8) -------------------------
  //
  // A scan is developed by running the stock's own characteristic curves
  // BACKWARDS over the decoded pixels, before they reach the GPU. Everything
  // downstream — tone, film emulation, export — then works on a scene-referred
  // positive exactly as it does for a digital capture, which is what makes one
  // physics engine serve both paths. `EditState.scan` carries the settings, so
  // an inversion is undoable, persisted per photo by the catalog, and
  // reproduced identically at export resolution.

  /** The decoded preview as the RAW decoder produced it (never inverted). */
  let decodedPixels: Float32Array | null = null;
  /**
   * The decoded preview after the scan inversion and BEFORE spotting: the
   * frame the photographer is looking at, dust included. Retouching sources
   * its patches from here (docs/darkroom.md section 2), so a suggested source
   * is judged on the emulsion rather than on an already-repaired patch.
   */
  let developedPixels: Float32Array | null = null;
  /** Whatever was last handed to pipeline.setSource (inverted, then spotted). */
  let pipelineSource: Float32Array | null = null;
  let scanAnalysis: ScanAnalysis | null = null;
  let scanAnalysisKey = '';
  let scanSourceKey = '';
  /** JSON of EditState.spots matching `pipelineSource`. */
  let spotSourceKey = '';

  // -- library / catalog app state -----------------------------------------

  let appView: AppViewV5 = (await catalog.count()) > 0 ? 'library' : 'develop';
  let sortKey: SortKey = 'addedAt';
  let sortDesc = true;
  let libFilter: LibraryFilter = {
    minRating: 0, flags: null, text: '',
    labels: null, hasEdits: false, variantsOnly: false, offlineOnly: false,
  };
  let currentId: string | null = null;
  let snapshot: PhotoEntry[] = [];
  let catalogList: Catalog[] = [];
  /** Snapshots of the photo open in develop; the versions popover reads this. */
  let openSnapshots: Snapshot[] = [];
  /** Multi-selection. The library grid is the writer; this is the one truth. */
  let selection: string[] = [];
  /** Develop state captured by "Copy settings"; pasted through a PasteScope. */
  let copiedState: EditState | null = null;
  const libListeners = new Set<() => void>();
  let snapGen = 0;
  /**
   * Smart albums and the sidecar policy of the active catalog, both refreshed
   * by `refreshSnapshot`. They are declared HERE, with the rest of the library
   * state, rather than beside the code that owns them further down: the first
   * `refreshSnapshot()` runs during boot, and a `let` further down the same
   * closure is still in its temporal dead zone at that moment — which took the
   * whole app down with "Cannot access 'albums' before initialization" rather
   * than merely losing the albums.
   */
  let albums: SmartAlbum[] = [];
  let sidecarMode: SidecarMode = 'auto';

  // -- styles (presets) -----------------------------------------------------
  //
  // docs/catalog.md section 1: styles live in the catalog database, and preset
  // JSON is interchange only. The develop store's own localStorage-backed
  // preset list is therefore no longer consulted for user styles — only for
  // the built-ins, which are code, not user data.
  const BUILTIN_STYLES: Preset[] = store.listPresets().filter((p) => p.builtin);
  let userStyles: Preset[] = [];

  async function refreshStyles(): Promise<void> {
    userStyles = (await catalog.listStyles()).filter((p) => !p.builtin);
  }
  await refreshStyles();
  // Per-photo thumbnail stage telemetry for the verify harness (dev-only).
  const thumbStats = new Map<string, { ms: number; source: 'preview' | 'decode' }>();
  /** Stage breakdown of the last openPhoto (dev-only; read by tools/bench.mjs). */
  let openStats: {
    bytesMs: number; decodeMs: number; previewMs: number; uploadMs: number;
    totalMs: number; width: number; height: number; name: string;
  } | null = null;

  function emitLibrary(): void {
    for (const cb of [...libListeners]) {
      try {
        cb();
      } catch (e) {
        console.warn('library listener threw', e);
      }
    }
  }

  async function refreshSnapshot(emit = true): Promise<void> {
    const gen = ++snapGen;
    const [list, cats, open] = await Promise.all([
      catalog.list(sortKey, sortDesc, libFilter),
      catalog.listCatalogs(),
      currentId === null ? Promise.resolve(null) : catalog.get(currentId),
    ]);
    if (gen !== snapGen) return; // superseded by a newer refresh
    snapshot = list;
    catalogList = cats;
    await refreshAlbums();
    openSnapshots = open ? open.snapshots : [];
    if (emit) emitLibrary();
  }

  /** Drop ids that no longer exist from the selection (delete, move). */
  function dropFromSelection(ids: string[]): void {
    if (selection.length === 0) return;
    const gone = new Set(ids);
    selection = selection.filter((id) => !gone.has(id));
  }

  catalog.onChange(() => { void refreshSnapshot(); });
  await refreshSnapshot(false);

  // Busy overlay with independent reference counts per activity, so a
  // finishing file-open cannot clear an in-flight export's overlay (and vice
  // versa). The GPU message (context loss) overrides both.
  const busyCount = { decode: 0, export: 0 };
  const busyText = { decode: '', export: '' };
  let gpuBusyText: string | null = null;
  function syncBusy() {
    ui.setBusy(gpuBusyText
      ?? (busyCount.decode > 0 ? busyText.decode
        : busyCount.export > 0 ? busyText.export : null));
  }
  function pushBusy(slot: 'decode' | 'export', msg: string) {
    busyCount[slot] += 1;
    busyText[slot] = msg;
    syncBusy();
  }
  function popBusy(slot: 'decode' | 'export') {
    busyCount[slot] = Math.max(0, busyCount[slot] - 1);
    syncBusy();
  }

  // -- edit persistence (debounced write-back of the open photo's state) ---

  let editSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSaveId: string | null = null;

  async function flushEdits(): Promise<void> {
    if (editSaveTimer !== null) {
      clearTimeout(editSaveTimer);
      editSaveTimer = null;
    }
    const id = pendingSaveId;
    pendingSaveId = null;
    if (id === null || id !== currentId) return;
    await catalog.update(id, { editState: store.get() });
    // The photograph's develop state changed on disk-visible terms, so the
    // sidecar next to the RAW is now stale (docs/product.md finding 1).
    queueSidecar(id);
  }

  store.subscribe(() => {
    if (currentId === null) return;
    pendingSaveId = currentId;
    if (editSaveTimer !== null) clearTimeout(editSaveTimer);
    editSaveTimer = setTimeout(() => {
      editSaveTimer = null;
      void flushEdits();
    }, EDIT_SAVE_DEBOUNCE_MS);
  });
  window.addEventListener('beforeunload', () => { void flushEdits(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushEdits();
  });

  // -- import pipeline ------------------------------------------------------

  /**
   * Metadata + thumbnail ingest for freshly added entries. Metadata (fast,
   * header-only) runs under the busy overlay; thumbnails fill in
   * progressively via onCatalogChange as each setThumbnail lands.
   *
   * One file that cannot be read is one file, not the whole import: a folder
   * carried between machines routinely holds a truncated copy, a sidecar's
   * companion that never finished syncing, or something that merely LOOKS like
   * a RAW by its extension. Before v0.7 the first such file rejected the pool
   * and abandoned every entry after it — including the catalog rebuild of
   * docs/product.md finding 1, which by construction walks a whole folder. The
   * entry survives without metadata or a thumbnail, which is exactly what the
   * offline badge and Relink are for.
   */
  async function ingest(entries: PhotoEntry[]): Promise<void> {
    const metaTargets = entries.filter((e) => e.meta === null);
    if (metaTargets.length > 0) {
      pushBusy('decode', metaTargets.length === 1
        ? `Reading metadata: ${metaTargets[0].name}…`
        : `Reading metadata (${metaTargets.length} files)…`);
      try {
        await pool(metaTargets, INGEST_CONCURRENCY, async (e) => {
          try {
            const bytes = await catalog.getFileBytes(e.id);
            if (!bytes) return;
            const m = JSON.parse(extract_meta_json(bytes)) as ImageMeta;
            const cap = parseCapturedAt(m.captured_at);
            await catalog.update(e.id, cap !== null ? { meta: m, capturedAt: cap } : { meta: m });
          } catch (err) {
            console.warn(`metadata unreadable: ${e.name}`, err);
          }
        });
      } finally {
        popBusy('decode');
      }
    }

    await pool(entries, INGEST_CONCURRENCY, async (e) => {
      try {
        if (await catalog.getThumbnail(e.id)) return; // dedup re-import: thumb exists
        const bytes = await catalog.getFileBytes(e.id);
        if (!bytes) return;
        const t0 = performance.now();
        let source: 'preview' | 'decode' = 'preview';
        let blob: Blob | null = null;
        const previewJpeg = extract_preview_jpeg(bytes);
        if (previewJpeg.length > 0) blob = await makeThumbnail(previewJpeg, null);
        if (!blob) {
          // No usable embedded preview: full decode fallback at thumbnail size.
          source = 'decode';
          blob = await decodeThumbnail(bytes, e.id);
        }
        if (blob) {
          thumbStats.set(e.id, { ms: performance.now() - t0, source });
          await catalog.setThumbnail(e.id, blob);
        }
      } catch (err) {
        console.warn(`thumbnail unavailable: ${e.name}`, err);
      }
    });
  }

  /** Full-decode thumbnail fallback; frees its wasm handle when done. */
  async function decodeThumbnail(bytes: Uint8Array, id: string): Promise<Blob | null> {
    let h: number | null = null;
    try {
      h = decode_raw(bytes);
      const w = preview_width(h, THUMB_DECODE_MAX_DIM);
      const hgt = preview_height(h, THUMB_DECODE_MAX_DIM);
      const linear = get_preview_rgba_f32(h, THUMB_DECODE_MAX_DIM);
      // Record full dims while we have them (grid captions show WxH).
      void catalog.update(id, { width: image_width(h), height: image_height(h) });
      return await makeThumbnail(null, {
        pixels: rec2020ToSrgbEncoded(linear), width: w, height: hgt,
      });
    } catch (e) {
      console.warn('thumbnail decode fallback failed', e);
      return null;
    } finally {
      if (h !== null) free_image(h);
    }
  }

  async function importFilesToCatalog(files: FileList | File[]): Promise<PhotoEntry[]> {
    const all = Array.from(files);
    const raw = all.filter((f) => RAW_EXT_RE.test(f.name));
    if (raw.length === 0) {
      if (all.length > 0) ui.toast('No supported RAW files (CR2, CR3, NEF, ARW, RAF, DNG)', 'error');
      return [];
    }
    if (raw.length < all.length) {
      ui.toast(`Skipped ${all.length - raw.length} non-RAW file${all.length - raw.length === 1 ? '' : 's'}`);
    }
    const entries = await catalog.addFiles(raw);
    // docs/catalog.md section 1: ask for persistent storage on the first
    // import, so the browser does not evict the catalog under pressure.
    void ensurePersistence();
    await ingest(entries);
    await refreshSnapshot();
    return entries;
  }

  async function importFiles(files: FileList | File[]): Promise<void> {
    const wasEmpty = (await catalog.count()) === 0;
    const entries = await importFilesToCatalog(files);
    if (entries.length === 0) return;
    if (wasEmpty) {
      // Convenience: the very first drop opens straight in develop (the file
      // is in the catalog either way).
      await openPhoto(entries[0].id);
    }
  }

  async function importDirectory(): Promise<void> {
    const pickerFn = (window as unknown as {
      showDirectoryPicker?: (opts: { mode: string }) => Promise<unknown>;
    }).showDirectoryPicker;
    if (typeof pickerFn !== 'function') {
      ui.toast('Folder import needs the File System Access API (Chromium browsers)', 'error');
      return;
    }
    let dir: unknown;
    try {
      dir = await pickerFn.call(window, { mode: 'read' });
    } catch {
      return; // user cancelled the picker
    }
    const handles: unknown[] = [];
    await collectRawHandles(dir, handles);
    if (handles.length === 0) {
      ui.toast('No RAW files found in that folder');
      return;
    }
    const wasEmpty = (await catalog.count()) === 0;
    const entries = await catalog.addHandles(handles);
    void ensurePersistence();
    await ingest(entries);
    await refreshSnapshot();
    ui.toast(`${entries.length} photo${entries.length === 1 ? '' : 's'} in library`);
    if (wasEmpty && entries.length > 0 && appView === 'develop') {
      appView = 'library';
      emitLibrary();
    }
  }

  async function collectRawHandles(dir: unknown, out: unknown[], depth = 0): Promise<void> {
    if (depth > 6) return; // sane recursion bound for pathological trees
    const d = dir as {
      values?: () => AsyncIterable<{ kind: string; name: string }>;
    };
    if (typeof d.values !== 'function') return;
    for await (const entry of d.values()) {
      if (entry.kind === 'file' && RAW_EXT_RE.test(entry.name)) out.push(entry);
      else if (entry.kind === 'directory') await collectRawHandles(entry, out, depth + 1);
    }
  }

  // -- open a catalog photo in develop -------------------------------------

  async function openPhoto(id: string): Promise<void> {
    if (id === currentId && handle !== null) {
      if (appView !== 'develop') {
        appView = 'develop';
        emitLibrary();
      }
      (window as unknown as { __lum_ready: boolean }).__lum_ready = true;
      return;
    }
    await flushEdits(); // persist the outgoing photo's edits first
    const entry = await catalog.get(id);
    if (!entry) {
      ui.toast('Photo is no longer in the catalog', 'error');
      return;
    }
    const tBytes0 = performance.now();
    const bytes = await catalog.getFileBytes(id);
    if (bytes === null) {
      ui.toast(`${entry.name}: source file is offline`, 'error');
      return;
    }
    const tBytes = performance.now() - tBytes0;
    pushBusy('decode', `Decoding ${entry.name}…`);
    let previousFreed = false;
    try {
      // Free the previous image BEFORE decoding the new one: keeping both
      // full-res buffers alive would double the wasm peak memory. Cost: a
      // failed decode leaves no image, handled in the catch below.
      loadGen += 1; // invalidates any in-flight export from here on
      previousFreed = true;
      if (handle !== null) {
        free_image(handle);
        handle = null;
      }
      const tDecode0 = performance.now();
      const h = decode_raw(bytes);
      const tDecode = performance.now() - tDecode0;
      handle = h;
      meta = JSON.parse(image_meta_json(h)) as ImageMeta;
      fullDims = { width: image_width(h), height: image_height(h) };
      const tPrev0 = performance.now();
      const pw = preview_width(h, PREVIEW_MAX_DIM);
      const ph = preview_height(h, PREVIEW_MAX_DIM);
      const pixels = get_preview_rgba_f32(h, PREVIEW_MAX_DIM);
      const tPreview = performance.now() - tPrev0;
      previewDims = { width: pw, height: ph };
      decodedPixels = pixels;
      developedPixels = pixels;
      pipelineSource = pixels;
      scanAnalysis = null;
      scanAnalysisKey = '';
      scanSourceKey = 'null'; // matches JSON.stringify(null): nothing inverted
      spotSourceKey = '[]';   // matches an empty spot list: nothing retouched
      const tUpload0 = performance.now();
      pipeline.setSource(pixels, pw, ph);
      // Source-pixel radii (capture sharpening, noise taps) are expressed at
      // whatever resolution a pass renders; the preview is a proxy.
      pipeline.fullSourceWidth = fullDims.width;
      // Stage timings for tools/bench.mjs: docs/product.md finding 2 makes the
      // photo-to-photo switch a measured budget, and a budget nobody can
      // attribute is a budget nobody can fix.
      openStats = {
        bytesMs: tBytes, decodeMs: tDecode, previewMs: tPreview,
        uploadMs: performance.now() - tUpload0,
        totalMs: performance.now() - tBytes0,
        width: fullDims.width, height: fullDims.height, name: entry.name,
      };

      // Write back what the full decode learned (dims, meta, capture time).
      const cap = parseCapturedAt(meta.captured_at);
      void catalog.update(id, {
        meta, width: fullDims.width, height: fullDims.height,
        ...(cap !== null ? { capturedAt: cap } : {}),
      });

      // Per-photo edit state: saved edits, or defaults with a fresh grain
      // seed. Sanitized over defaults so a missing field never breaks render.
      currentId = id;
      let initState: EditState;
      const firstOpen = !(entry.editState && typeof entry.editState === 'object');
      if (!firstOpen) {
        initState = { ...structuredClone(DEFAULT_EDIT_STATE), ...structuredClone(entry.editState) };
        imageSeed = initState.grainSeed >>> 0 || 1;
      } else {
        imageSeed = (Math.random() * 0xffffffff) >>> 0;
        initState = { ...structuredClone(DEFAULT_EDIT_STATE), grainSeed: imageSeed };
      }
      swappable.swap(initState); // fresh store: undo history is per-photo
      if (firstOpen) applyOpeningAutoTone();
      view = { zoom: 1, panX: 0, panY: 0 };
      filmKey = '';
      if (appView !== 'develop') appView = 'develop';
      emitLibrary();
      ui.notifyImageLoaded();
      requestRender();
      (window as unknown as { __lum_ready: boolean }).__lum_ready = true;
    } catch (e) {
      ui.toast(`Decode failed: ${(e as Error).message ?? e}`, 'error');
      if (previousFreed && handle === null) {
        // The previous image is already gone: return to the empty state
        // consistently instead of leaving a stale render on the stage.
        currentId = null;
        meta = null;
        fullDims = null;
        previewDims = null;
        decodedPixels = null;
        developedPixels = null;
        pipelineSource = null;
        scanAnalysis = null;
        scanAnalysisKey = '';
        scanSourceKey = '';
        spotSourceKey = '';
        filmRuntime = null;
        filmKey = '';
        histogram = null;
        pipeline.clearSource();
        ui.notifyImageLoaded(); // dims are null -> UI shows the empty state
        ui.notifyHistogram();
        requestRender();
        emitLibrary();
        (window as unknown as { __lum_ready: boolean }).__lum_ready = false;
      }
    } finally {
      popBusy('decode');
    }
  }

  /**
   * Close whatever is open in develop and return the app to the empty state.
   * Used when the open photograph leaves the active catalog (removed, moved,
   * catalog switched or deleted): leaving `currentId` pointing at a record the
   * library no longer shows would silently stop persisting its edits.
   */
  function closePhoto(): void {
    if (editSaveTimer !== null) {
      clearTimeout(editSaveTimer);
      editSaveTimer = null;
    }
    pendingSaveId = null;
    currentId = null;
    openSnapshots = [];
    loadGen += 1; // invalidates any in-flight export
    if (handle !== null) {
      free_image(handle);
      handle = null;
    }
    meta = null;
    fullDims = null;
    previewDims = null;
    decodedPixels = null;
    developedPixels = null;
    pipelineSource = null;
    scanAnalysis = null;
    scanAnalysisKey = '';
    scanSourceKey = '';
    spotSourceKey = '';
    filmRuntime = null;
    filmKey = '';
    histogram = null;
    pipeline.clearSource();
    ui.notifyImageLoaded();
    ui.notifyHistogram();
    requestRender();
    (window as unknown as { __lum_ready: boolean }).__lum_ready = false;
  }

  // =========================================================================
  // Smart albums and sidecars (docs/catalog.md section 6, product.md finding 1)
  // =========================================================================

  // `albums` (of the active catalog, refreshed alongside the photo snapshot)
  // and `sidecarMode` (cached so the UI can read it synchronously) are declared
  // with the rest of the library state above — see the note there.
  /**
   * Source folder per catalog, as a FileSystemDirectoryHandle. It lives in the
   * catalog's own settings store because IndexedDB structured-clones handles,
   * which is what makes "the folder is still there after a reload" true
   * without adding a directory API to the frozen CatalogStore.
   */
  const dirCache = new Map<string, DirHandleLike | null>();

  function dirKey(catalogId: string): string {
    return `sidecar.dir.${catalogId}`;
  }

  async function sourceDirectory(catalogId: string): Promise<DirHandleLike | null> {
    if (dirCache.has(catalogId)) return dirCache.get(catalogId) ?? null;
    const raw = await catalog.getSetting<unknown>(dirKey(catalogId), null);
    const dir = isDirHandle(raw) ? (raw as DirHandleLike) : null;
    dirCache.set(catalogId, dir);
    return dir;
  }

  async function rememberDirectory(catalogId: string, dir: DirHandleLike): Promise<void> {
    dirCache.set(catalogId, dir);
    try {
      await catalog.setSetting(dirKey(catalogId), dir);
    } catch {
      // A browser that refuses to store a handle still works for this session.
    }
  }

  async function refreshAlbums(): Promise<void> {
    try {
      albums = await listSmartAlbums(catalog);
      sidecarMode = await getSidecarMode(catalog);
    } catch (e) {
      console.warn('smart albums unavailable', e);
      albums = [];
    }
  }

  /** Everything in the active catalog, unfiltered — the facet index's input. */
  function allEntries(): Promise<PhotoEntry[]> {
    return catalog.list('addedAt', false, ALL_PHOTOS);
  }

  /**
   * Write the sidecars of the photographs whose develop state just changed.
   *
   * Coalesced: every commit marks its photograph and one timer writes the
   * batch, because the sync marks are one record per catalog and a
   * per-keystroke write would rewrite the whole map each time (the sidecar
   * module's own warning). Failures are silent in 'auto' — a read-only folder
   * is a normal state of the world, not an error to shout about — and reported
   * in 'always'.
   */
  const SIDECAR_DEBOUNCE_MS = 2500;
  let sidecarPending = new Set<string>();
  let sidecarTimer: ReturnType<typeof setTimeout> | null = null;

  function queueSidecar(id: string): void {
    if (sidecarMode === 'off') return;
    sidecarPending.add(id);
    if (sidecarTimer !== null) clearTimeout(sidecarTimer);
    sidecarTimer = setTimeout(() => {
      sidecarTimer = null;
      void flushSidecars();
    }, SIDECAR_DEBOUNCE_MS);
  }

  async function flushSidecars(): Promise<void> {
    if (sidecarPending.size === 0) return;
    const ids = [...sidecarPending];
    sidecarPending = new Set();
    const catalogId = catalog.activeCatalogId();
    const dir = await sourceDirectory(catalogId);
    if (dir === null) return; // no folder: nothing to write next to
    // A sidecar belongs to a SOURCE FILE, not to a photograph: every variant
    // over the same RAW shares one file on disk and therefore one sidecar. The
    // writer rebuilds each file's sidecar from the entries it is handed, so
    // handing it only the edited photograph would drop that file's other
    // records — and a later rebuild would then apply the surviving record to
    // the wrong photograph. Expand each queued id to its whole variant family
    // before writing.
    const all = await catalog.list('addedAt', false, {
      minRating: 0, flags: null, text: '',
      labels: null, hasEdits: false, variantsOnly: false, offlineOnly: false,
    });
    const rootOf = (e: PhotoEntry): string => e.variantOf ?? e.id;
    const wantedRoots = new Set<string>();
    for (const id of ids) {
      const e = all.find((x) => x.id === id);
      if (e && e.catalogId === catalogId) wantedRoots.add(rootOf(e));
    }
    const entries = all.filter(
      (e) => e.catalogId === catalogId && wantedRoots.has(rootOf(e)),
    );
    if (entries.length === 0) return;
    try {
      const r = await writeSidecarsFor(catalog, dir, entries, { mode: sidecarMode, catalogId });
      if (sidecarMode === 'always' && r.failed > 0) {
        ui.toast(`${r.failed} sidecar${r.failed === 1 ? '' : 's'} could not be written`, 'error');
      }
    } catch (e) {
      if (sidecarMode === 'always') ui.toast(`Sidecars: ${String(e)}`, 'error');
    }
  }

  /**
   * "Point it at the folder and the catalog comes back" (docs/product.md
   * finding 1), given the folder. Split out of `importFolderWithSidecars` so
   * the picker is the only thing that step owns: a headless harness has no
   * directory picker, and everything below this line — the rebuild, the
   * conflict rule, the ingest and the snapshot refresh — is what has to be
   * exercised.
   */
  async function rebuildFromDirectory(dir: DirHandleLike): Promise<SidecarRebuildSummary> {
    const catalogId = catalog.activeCatalogId();
    await rememberDirectory(catalogId, dir);
    pushBusy('decode', 'Reading folder…');
    try {
      const before = new Set((await allEntries()).map((e) => e.id));
      const r = await rebuildCatalogFromFolder(catalog, dir, {
        catalogId,
        onProgress: (done, total, label) => {
          busyText.decode = `${label} (${done}/${total})`;
          syncBusy();
        },
      });
      const fresh = (await allEntries()).filter((e) => !before.has(e.id));
      await ingest(fresh);
      void ensurePersistence();
      await refreshSnapshot();
      ui.toast(`${r.sourcesFound} file${r.sourcesFound === 1 ? '' : 's'} in the folder, `
        + `${r.photosAdded} added, ${r.photosUpdated} restored from sidecars`
        + (r.conflicts.length > 0 ? `, ${r.conflicts.length} kept from the catalog` : ''));
      return {
        sourcesFound: r.sourcesFound, photosAdded: r.photosAdded,
        sidecarsFound: r.sidecarsFound, photosUpdated: r.photosUpdated,
        variantsCreated: r.variantsCreated, snapshotsRestored: r.snapshotsRestored,
        conflicts: r.conflicts.length, repairs: r.repairs.length,
      };
    } finally {
      popBusy('decode');
    }
  }

  function summarizeWrite(r: SidecarWriteReport): SidecarWriteSummary {
    return {
      mode: r.mode, written: r.written, unchanged: r.unchanged,
      failed: r.failed, skipped: r.skipped,
    };
  }

  /** True when `id` is still a record of the active catalog. */
  async function inActiveCatalog(id: string): Promise<boolean> {
    const e = await catalog.get(id);
    return e !== null && e.catalogId === catalog.activeCatalogId();
  }

  /** Close the open photo if it left the active catalog. */
  async function closeIfGone(): Promise<void> {
    if (currentId === null) return;
    if (await inActiveCatalog(currentId)) return;
    closePhoto();
    if (appView !== 'library') appView = 'library';
  }

  // -- library hooks (contract section 11) ----------------------------------

  const libraryHooks: LibraryHooks = {
    view: () => appView,
    setView: (v: AppViewV5) => {
      if (v === appView) return;
      if (appView === 'develop') void flushEdits();
      appView = v;
      emitLibrary();
    },
    list: () => snapshot,
    sort: () => ({ key: sortKey, desc: sortDesc }),
    setSort: (key: SortKey, desc: boolean) => {
      sortKey = key;
      sortDesc = desc;
      void refreshSnapshot();
    },
    filter: () => ({ ...libFilter, flags: libFilter.flags ? [...libFilter.flags] : null }),
    setFilter: (f: Partial<LibraryFilter>) => {
      libFilter = { ...libFilter, ...f };
      void refreshSnapshot();
    },
    currentId: () => currentId,
    openPhoto: (id: string) => openPhoto(id),
    rate: (id: string, rating: Rating) => { void catalog.update(id, { rating }); },
    setFlag: (id: string, flag: Flag) => { void catalog.update(id, { flag }); },
    thumbnailUrl: async (id: string) => {
      const blob = await catalog.getThumbnail(id);
      return blob ? URL.createObjectURL(blob) : null;
    },
    importFiles,
    importDirectory,
    removeFromCatalog: async (id: string) => {
      await catalog.remove(id);
      dropFromSelection([id]);
      if (currentId === id) {
        closePhoto();
        if (appView !== 'library') appView = 'library';
        emitLibrary();
      }
    },
    onCatalogChange: (cb: () => void) => {
      libListeners.add(cb);
      return () => { libListeners.delete(cb); };
    },

    // -- catalogs (docs/catalog.md section 2) --------------------------------

    catalogs: () => catalogList,
    activeCatalogId: () => catalog.activeCatalogId(),
    setActiveCatalog: async (id: string) => {
      if (id === catalog.activeCatalogId()) return;
      await flushEdits();
      await catalog.setActiveCatalog(id);
      selection = [];
      await closeIfGone();
      await refreshSnapshot();
    },
    createCatalog: async (name: string) => {
      const c = await catalog.createCatalog(name);
      await refreshSnapshot();
      ui.toast(`Catalog "${c.name}" created`);
    },
    renameCatalog: async (id: string, name: string) => {
      await catalog.renameCatalog(id, name);
      await refreshSnapshot();
    },
    duplicateCatalog: async (id: string, name: string, withEdits: boolean) => {
      const c = await catalog.duplicateCatalog(id, name, withEdits);
      await refreshSnapshot();
      ui.toast(`Catalog "${c.name}" created with ${c.photoCount} photo`
        + `${c.photoCount === 1 ? '' : 's'}`);
    },
    deleteCatalog: async (id: string) => {
      await catalog.deleteCatalog(id);
      selection = [];
      dirCache.delete(id);
      // CatalogStore has no deleteSetting, so albums of a deleted catalog are
      // swept rather than left to accumulate invisibly.
      const live = (await catalog.listCatalogs()).map((c) => c.id);
      await pruneSmartAlbums(catalog, live);
      await closeIfGone();
      await refreshSnapshot();
    },
    exportCatalog: async (id: string, opts: BundleOptions) => {
      const c = catalogList.find((x) => x.id === id);
      await flushEdits();
      pushBusy('export', `Writing ${c ? c.name : 'catalog'}${BUNDLE_EXT}…`);
      try {
        const blob = await catalog.exportBundle(id, opts, (p: BundleProgress) => {
          busyText.export = `${p.label} (${p.done}/${p.total})`;
          syncBusy();
        });
        download(blob, `${safeFilename(c ? c.name : 'catalog')}${BUNDLE_EXT}`);
        ui.toast(`Exported ${fmtBytes(blob.size)} to `
          + `${safeFilename(c ? c.name : 'catalog')}${BUNDLE_EXT}`);
      } finally {
        popBusy('export');
      }
    },
    importCatalog: async (file: File): Promise<ImportBundleResult> => {
      pushBusy('decode', `Reading ${file.name}…`);
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const result = await catalog.importBundle(bytes, (p: BundleProgress) => {
          busyText.decode = `${p.label} (${p.done}/${p.total})`;
          syncBusy();
        });
        await catalog.setActiveCatalog(result.catalogId);
        selection = [];
        await closeIfGone();
        await refreshStyles();
        await refreshSnapshot();
        const bits = [`${result.photos} photo${result.photos === 1 ? '' : 's'}`];
        if (result.styles > 0) bits.push(`${result.styles} style${result.styles === 1 ? '' : 's'}`);
        if (result.offline > 0) bits.push(`${result.offline} offline — use Relink`);
        ui.toast(`Imported ${bits.join(', ')}`);
        return result;
      } finally {
        popBusy('decode');
      }
    },
    relinkCatalog: async (id: string): Promise<RelinkResult | null> => {
      const dir = await pickDirectory('readwrite');
      if (dir === null) return null;
      pushBusy('decode', 'Relinking…');
      try {
        const r = await catalog.relink(id, dir);
        // The other half of finding 1: a folder that was carried to another
        // machine brings its edits back with it, so relinking reads the
        // sidecars beside the files it just re-attached.
        if (isDirHandle(dir)) {
          await rememberDirectory(id, dir as DirHandleLike);
          try {
            await applySidecarsFromDirectory(
              catalog, dir as DirHandleLike, await allEntries(), { catalogId: id },
            );
          } catch (e) {
            console.warn('relink: sidecars could not be read', e);
          }
        }
        await refreshSnapshot();
        return r;
      } finally {
        popBusy('decode');
      }
    },
    storageStatus: (): Promise<StorageStatus> => catalog.storageStatus(),
    requestPersistence: (): Promise<boolean> => catalog.requestPersistence(),

    // -- selection and batch (docs/catalog.md section 5) ---------------------

    selection: () => selection,
    setSelection: (ids: string[]) => { selection = [...ids]; },
    rateMany: (ids: string[], rating: Rating) => {
      void Promise.all(ids.map((id) => catalog.update(id, { rating })));
    },
    flagMany: (ids: string[], flag: Flag) => {
      void Promise.all(ids.map((id) => catalog.update(id, { flag })));
    },
    labelMany: (ids: string[], label: ColorLabel) => {
      void Promise.all(ids.map((id) => catalog.update(id, { colorLabel: label })));
    },
    movePhotos: async (ids: string[], toCatalogId: string, copy: boolean) => {
      await catalog.movePhotos(ids, toCatalogId, copy);
      if (!copy) {
        dropFromSelection(ids);
        await closeIfGone();
      }
      await refreshSnapshot();
    },
    removeMany: async (ids: string[]) => {
      for (const id of ids) await catalog.remove(id);
      dropFromSelection(ids);
      await closeIfGone();
      await refreshSnapshot();
    },
    copySettings: () => {
      if (currentId === null) {
        ui.toast('Open a photo to copy its settings', 'error');
        return;
      }
      copiedState = structuredClone(store.get());
      ui.toast('Settings copied');
    },
    hasCopiedSettings: () => copiedState !== null,
    pasteSettings: (ids: string[], scope: PasteScope) => pasteSettings(ids, scope),
    batchExport: (
      ids: string[], opts: ExportOptions,
      onProgress?: (done: number, total: number) => void,
      signal?: AbortSignal,
    ) => batchExport(ids, opts, onProgress, signal),
    contactSheet: (ids: string[], opts: ContactSheetOptions) => contactSheet(ids, opts),

    // -- variants and snapshots (docs/catalog.md section 4) ------------------

    createVariant: async (id: string, fromDefault: boolean) => {
      await flushEdits();
      const v = await catalog.createVariant(id, fromDefault);
      await refreshSnapshot();
      await openPhoto(v.id); // the new version becomes the one being worked on
    },
    snapshots: () => openSnapshots,
    saveSnapshot: async (name: string) => {
      if (currentId === null) throw new Error('no photo open');
      await flushEdits(); // the snapshot is of what is on screen
      await catalog.saveSnapshot(currentId, name);
      await refreshSnapshot();
    },
    applySnapshot: (snapshotId: string) => {
      const s = openSnapshots.find((x) => x.id === snapshotId);
      if (!s) return;
      // A snapshot is a complete state of THIS photograph, geometry, scan and
      // grain seed included — unlike a style, which is only a look.
      store.patch(structuredClone(s.state));
    },
    deleteSnapshot: async (snapshotId: string) => {
      if (currentId === null) return;
      await catalog.deleteSnapshot(currentId, snapshotId);
      await refreshSnapshot();
    },

    // -- smart albums and facets (docs/catalog.md section 6) -----------------

    smartAlbums: () => albums,
    saveSmartAlbum: async (name: string, id?: string) => {
      const a = await storeSmartAlbum(catalog, {
        id, name, filter: libFilter, sort: sortKey, desc: sortDesc,
      });
      await refreshAlbums();
      emitLibrary();
      return a;
    },
    renameSmartAlbum: async (id: string, name: string) => {
      await retitleSmartAlbum(catalog, id, name);
      await refreshAlbums();
      emitLibrary();
    },
    deleteSmartAlbum: async (id: string) => {
      await removeSmartAlbum(catalog, id);
      await refreshAlbums();
      emitLibrary();
    },
    activateSmartAlbum: async (id: string) => {
      const a = albums.find((x) => x.id === id);
      if (!a) return;
      // Evaluated through the module so an album of another catalog refuses
      // rather than answering with the wrong catalog's photographs.
      await evaluateSmartAlbum(catalog, a);
      libFilter = { ...a.filter };
      sortKey = a.sort;
      sortDesc = a.desc;
      await refreshSnapshot();
    },
    facets: async (): Promise<LibraryFacets> => collectFacets(await allEntries()),

    // -- sidecars (docs/product.md finding 1) --------------------------------

    sidecarMode: () => sidecarMode,
    setSidecarMode: async (mode: SidecarMode) => {
      await setSidecarMode(catalog, catalog.activeCatalogId(), mode);
      sidecarMode = mode;
      emitLibrary();
    },
    writeSidecars: async (): Promise<SidecarWriteSummary> => {
      await flushEdits();
      const catalogId = catalog.activeCatalogId();
      let dir = await sourceDirectory(catalogId);
      if (dir === null) {
        const picked = await pickDirectory('readwrite');
        if (picked === null || !isDirHandle(picked)) {
          return { mode: sidecarMode, written: 0, unchanged: 0, failed: 0, skipped: 0 };
        }
        dir = picked as DirHandleLike;
        await rememberDirectory(catalogId, dir);
      }
      pushBusy('export', 'Writing sidecars…');
      try {
        const entries = await allEntries();
        const r = await writeSidecarsFor(catalog, dir, entries, {
          mode: sidecarMode === 'off' ? 'always' : sidecarMode, catalogId,
        });
        ui.toast(`Sidecars: ${r.written} written, ${r.unchanged} already current`
          + (r.failed > 0 ? `, ${r.failed} failed` : ''));
        return summarizeWrite(r);
      } finally {
        popBusy('export');
      }
    },
    importFolderWithSidecars: async (): Promise<SidecarRebuildSummary | null> => {
      const picked = await pickDirectory('readwrite');
      if (picked === null || !isDirHandle(picked)) return null;
      return rebuildFromDirectory(picked as DirHandleLike);
    },
  };

  // UiHooks plus the optional cull pixel host: cull mode probes for it at
  // runtime and degrades honestly without it, so it is an intersection at this
  // one call site rather than a member of the frozen UiHooks interface.
  const uiHooks: UiHooks & { cull: CullHost } = {
    library: libraryHooks,
    cull: {
      embeddedPreview: (id: string) => cullEmbeddedPreview(id),
      fullPreview: (id: string) => cullFullPreview(id),
    },
    getState: () => store.get(),
    subscribe: (cb) => store.subscribe(cb),
    patch: (p, o) => store.patch(p, o),
    command: (name: UiCommand) => runCommand(name),
    setTool: (t) => { tool = t; requestRender(); },
    getTool: () => tool,
    setBypass: (on) => { bypass = on; requestRender(); },
    setView: (v) => { view = { ...view, ...v }; requestRender(); },
    getView: () => view,
    getHistogram: () => histogram,
    getImageMeta: () => meta,
    getImageDims: () => fullDims,
    openFiles: (files) => importFiles(files),
    export: (opts) => doExport(opts),
    listStocks: () => FILM_STOCKS,
    // Styles live in the catalog database (docs/catalog.md section 1); the
    // develop store's localStorage list is no longer the persistence path.
    listPresets: () => allStyles().map((p) => structuredClone(p)),
    savePreset: (n) => saveStyle(n),
    applyPreset: (id) => applyStyle(id),
    deletePreset: (id) => deleteStyle(id),
    importPresetsJson: (json) => importStyles(json),
    exportPresetsJson: () => JSON.stringify(userStyles, null, 2),
    setClipWarning: (on) => { clipWarning = on; requestRender(); },
    getClipWarning: () => clipWarning,
    hasImage: () => handle !== null,
    renderPreview: (s, w, h, mode) => {
      if (handle === null || !fullDims) return null;
      // The tile renders from the preview texture, so grain must be expressed
      // in that texture's pixels, exactly as the live preview does.
      const film = buildPreviewFilmRuntime(s);
      return pipeline.renderThumbnail(s, film, w, h, mode);
    },
  };

  const ui = buildUi(root, uiHooks);

  let pipeline = createPipeline(ui.stageCanvas);

  // Connect the Scan panel to the decoded photograph. The panel measures the
  // film base from these pixels and then patches EditState.scan; the inversion
  // itself happens on the path below, so the settings persist per photograph
  // and reach the full-resolution export. getSource must therefore hand back
  // the DECODED pixels, never the inverted ones, or a second develop would
  // invert a positive.
  registerScanHost({
    getSource: () => (decodedPixels && previewDims
      ? { pixels: decodedPixels, width: previewDims.width, height: previewDims.height }
      : null),
    setSource: (pixels, width, height) => {
      // Retained for the interface: the panel drives EditState.scan instead.
      pipeline.setSource(pixels, width, height);
      pipelineSource = pixels;
      requestRender();
    },
  });

  // Connect the Spotting tool to the photograph as it is BEFORE retouching
  // (docs/darkroom.md section 2). The tool correlates the ring around a speck
  // against candidate patches to choose a source, so it needs the developed
  // pixels — a scan already inverted, because the marks the photographer
  // clicks on are marks on the print — but not the retouched ones, whose
  // repaired discs would score as perfect matches for whatever repaired them.
  registerSpotHost({
    getSource: () => (developedPixels && previewDims
      ? { pixels: developedPixels, width: previewDims.width, height: previewDims.height }
      : null),
  });

  // WebGL context loss: block interaction with a persistent overlay, then
  // attempt recovery when the browser restores the context (all GL objects
  // are gone, so recovery = fresh pipeline + preview re-upload from wasm).
  function wireContextLoss() {
    pipeline.onContextLost = () => {
      gpuBusyText = 'Graphics context lost — waiting for the browser to '
        + 'restore it. If this message persists, reload the page.';
      syncBusy();
    };
    pipeline.onContextRestored = () => {
      try {
        pipeline.destroy();
        pipeline = createPipeline(ui.stageCanvas);
        wireContextLoss();
        const { cssW, cssH, dpr } = ui.stageSize();
        pipeline.resize(cssW, cssH, dpr);
        if (handle !== null && previewDims) {
          const px = get_preview_rgba_f32(handle, PREVIEW_MAX_DIM);
          decodedPixels = px;
          developedPixels = px;
          pipelineSource = px;
          // Force updateSource to rebuild on the next frame: the fresh
          // pipeline holds the plain decoded pixels, so both the scan
          // inversion and the spot records have to be applied again.
          scanSourceKey = '';
          spotSourceKey = '';
          pipeline.setSource(px, previewDims.width, previewDims.height);
        }
        gpuBusyText = null;
        syncBusy();
        ui.toast('Graphics context restored');
        requestRender();
      } catch (e) {
        gpuBusyText = 'Graphics context lost. Please reload the page.';
        syncBusy();
        console.error('gpu recovery failed:', e);
      }
    };
  }
  wireContextLoss();

  const syncSize = () => {
    const { cssW, cssH, dpr } = ui.stageSize();
    pipeline.resize(cssW, cssH, dpr);
    requestRender();
  };
  ui.onStageResize(syncSize);
  syncSize();

  /**
   * FilmRuntime for a state, with grain and adjacency scaled from full-
   * resolution source pixels to the preview texture's pixels (gpu NOTES.md
   * deviations 1 and 7). Export builds its own runtime at export resolution.
   * Shared by the live preview and the browser tiles so a tile shows exactly
   * what committing the stock produces.
   *
   * The halation PSF's sigmas are in the same source pixels and get the same
   * treatment (v0.7): without it a preview would show a CineStill halo several
   * times wider, relative to the frame, than the exported file does.
   */
  function buildPreviewFilmRuntime(s: EditState): FilmRuntimeExt | null {
    if (!s.filmStockId || !fullDims) return null;
    const stock = getStock(s.filmStockId);
    if (!stock) return null;
    const rt = buildFilmRuntime(stock, withExposureTime(s, meta), fullDims.width, fullDims.height);
    if (previewDims && previewDims.width > 0 && fullDims.width > 0) {
      const scale = previewDims.width / fullDims.width;
      return {
        ...rt,
        grainSizePx: Math.max(1e-3, rt.grainSizePx * scale),
        adjacencyRadiusPx: rt.adjacencyRadiusPx * scale,
        halationPsf: {
          ...rt.halationPsf,
          sigmaPx: rt.halationPsf.sigmaPx.map((v) => v * scale),
          radius50Px: rt.halationPsf.radius50Px * scale,
        },
      };
    }
    return rt;
  }

  /**
   * `EditState.reciprocity.seconds === null` means "read the metered time from
   * EXIF" (contract), and the film module never sees `ImageMeta` — so the
   * substitution belongs here, at the integration seam, and nowhere else.
   * Without it the control would be enabled and permanently inert.
   *
   * The state itself is left untouched: null keeps meaning "whatever this
   * frame was shot at", so the setting stays true after a paste onto another
   * photograph, and a file with no shutter speed in its EXIF simply renders
   * without reciprocity failure rather than inventing one.
   */
  function withExposureTime(s: EditState, m: ImageMeta | null): EditState {
    const r = s.reciprocity;
    if (!r || r.enabled !== true || r.seconds !== null) return s;
    const t = m?.exposure_time_s ?? null;
    if (t === null || !Number.isFinite(t) || t <= 0) return s;
    return { ...s, reciprocity: { ...r, seconds: t } };
  }

  /** ScanState (contract) -> the scan module's invert options. */
  function scanInvertOpts(s: ScanState): ScanInvertOpts {
    return {
      // FilmStock is structurally a ScanStock; reversal stocks and unknown ids
      // fall back to the generic C-41 / B&W curves inside invertScan().
      stock: (s.stockId ? getStock(s.stockId) : undefined) ?? null,
      monochrome: s.monochrome ?? undefined,
      normalizeRange: s.normalizeRange,
      exposureEv: s.exposureEv,
      contrast: s.contrast,
    };
  }

  /**
   * The pixels an export renders from: the decoder's full-resolution buffer,
   * developed as a negative when the photograph is a scan, then retouched with
   * its spot records — the same two stages, in the same order, as the live
   * preview above, so what is exported is what was on the stage.
   *
   * `view` may be a zero-copy Float32Array over wasm linear memory. It is
   * never written to: retouching either lands on the box-downscaled copy an
   * undersized export makes anyway, or on an explicit copy. Writing spots into
   * that view would edit the decoder's own pixels and every later export of
   * the same photograph would carry them twice.
   *
   * Developing a scan at export resolution reduces the NEGATIVE first when the
   * export is small, and inverts the smaller frame: a 61 MP scan exported at
   * 2048 px would otherwise allocate ~930 MB and block the main thread for
   * seconds to produce pixels that are immediately thrown away. Inversion is
   * nonlinear, so resampling before it is not identical to resampling after;
   * the difference is confined to how neighbouring negative densities average
   * at high-contrast edges and is far below the resampling itself at export
   * scales. Full-resolution exports take the exact path, which is where the
   * distinction could matter. Spots are vectors in normalized coordinates, so
   * they reproduce at either resolution (web/src/spot/selftest.ts measures the
   * two agreeing to 0.01 % of a speck's amplitude).
   */
  function exportSourcePixels(
    view: Float32Array, width: number, height: number,
    state: EditState, analysis: ScanAnalysis | null, hintMaxDim: number | null,
  ): ExportRenderSource {
    const spots = state.spots ?? [];
    const longEdge = Math.max(width, height);
    const scale = hintMaxDim !== null && hintMaxDim > 0 && hintMaxDim < longEdge
      ? hintMaxDim / longEdge : 1;
    if (state.scan === null) {
      if (spots.length === 0) return { pixels: view, width, height };
      const out = scale < 1
        ? boxDownscaleRgba(view, width, height, scale)
        : { pixels: view.slice(), width, height };
      applySpots(out.pixels, out.width, out.height, spots);
      return out;
    }
    if (analysis === null) throw new Error('export: film base measurement unavailable');
    const opts = scanInvertOpts(state.scan);
    const negative = scale < 1
      ? boxDownscaleRgba(view, width, height, scale)
      : { pixels: view, width, height };
    // invertScan allocates its own output, so the spots below are applied to a
    // fresh buffer, never to `view`.
    const out = {
      pixels: invertScan(negative.pixels, negative.width, negative.height, analysis, opts),
      width: negative.width,
      height: negative.height,
    };
    applySpots(out.pixels, out.width, out.height, spots);
    return out;
  }

  /**
   * Film-base measurement for the current scan settings, cached: it costs tens
   * of ms per megapixel and depends only on the source pixels, the picked
   * rebate and the source type. The EXPORT path deliberately reuses this
   * preview measurement, so a full-resolution render inverts through exactly
   * the base density the photographer was shown.
   */
  function scanAnalysisFor(s: ScanState): ScanAnalysis | null {
    if (decodedPixels === null || previewDims === null) return null;
    const key = JSON.stringify([s.sourceType, s.baseRect, previewDims]);
    if (scanAnalysis !== null && key === scanAnalysisKey) return scanAnalysis;
    scanAnalysis = analyzeScan(
      decodedPixels, previewDims.width, previewDims.height,
      {
        baseRect: s.baseRect,
        sourceType: s.sourceType,
        basePercentile: recommendedOpts(s.sourceType).basePercentile,
      },
    );
    scanAnalysisKey = key;
    return scanAnalysis;
  }

  /**
   * Keep the pipeline's source in step with `state.scan` and `state.spots`:
   * the decoded pixels when the photo is a normal capture, their inversion
   * when it is a scan, then the vector spot records applied on top.
   *
   * Two keys, not one: a spot placed on a scanned negative must not re-invert
   * the whole frame, and moving the scan's exposure slider must not re-apply
   * fifty spots per frame. Both stages always start from the PRISTINE buffer
   * of the stage below, so retouching is never applied twice to the same
   * pixels — the failure mode that would smear a frame a little further on
   * every render.
   */
  function updateSource(s: EditState): void {
    if (decodedPixels === null || previewDims === null) return;
    const { width, height } = previewDims;
    const scanKey = JSON.stringify(s.scan);
    if (scanKey !== scanSourceKey) {
      if (s.scan === null) {
        developedPixels = decodedPixels;
      } else {
        const a = scanAnalysisFor(s.scan);
        if (a === null) return; // no measurement possible: leave the source alone
        developedPixels = invertScan(decodedPixels, width, height, a, scanInvertOpts(s.scan));
      }
      scanSourceKey = scanKey;
      spotSourceKey = ''; // the retouched buffer sits on top of this one
    }
    if (developedPixels === null) return;
    const spots = s.spots ?? [];
    const spotKey = JSON.stringify(spots);
    if (spotKey === spotSourceKey) return;
    if (spots.length === 0) {
      pipelineSource = developedPixels;
    } else {
      const retouched = developedPixels.slice();
      applySpots(retouched, width, height, spots);
      pipelineSource = retouched;
    }
    spotSourceKey = spotKey;
    pipeline.setSource(pipelineSource, width, height);
  }

  function updateFilmRuntime(s: EditState) {
    if (!s.filmStockId || !fullDims) { filmRuntime = null; filmKey = ''; return; }
    const stock = getStock(s.filmStockId);
    if (!stock) { filmRuntime = null; filmKey = ''; return; }
    const key = JSON.stringify([
      s.filmStockId, s.filmStrength, s.filmFormat, s.grainAmount, s.grainSizeUm,
      s.grainSeed, s.halation, s.expiryYears, s.expiryStorage, s.bwMixer,
      s.process,
      // The print (docs/darkroom.md section 3) is baked into the same LUT the
      // GPU samples, so a paper, grade, toner or dry-down change is a film
      // runtime rebuild — leaving it out of the key would leave the enlarger
      // on the previous setting.
      s.paper,
    ]);
    if (key !== filmKey) {
      filmRuntime = buildPreviewFilmRuntime(s);
      filmKey = key;
    }
  }

  function readHistogramNow() {
    if (histTrailing !== null) {
      clearTimeout(histTrailing);
      histTrailing = null;
    }
    histTimer = performance.now();
    histogram = pipeline.readHistogram();
    ui.notifyHistogram();
  }

  function requestRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      const s = store.get();
      if (handle === null) {
        // No image (initial state or a failed decode after the previous image
        // was freed): the pipeline has no source and clears to the stage color.
        pipeline.render(s, null, view);
        return;
      }
      updateSource(s);
      updateFilmRuntime(s);
      pipeline.render(s, bypass ? null : filmRuntime, view, {
        showUncropped: tool === 'crop',
        bypass,
        clipWarning,
      });
      if (performance.now() - histTimer > 100) {
        readHistogramNow();
      } else {
        // The final render of a drag can land inside the throttle window and
        // would otherwise never refresh the histogram; schedule a trailing
        // readback, cancelled by any executed one.
        if (histTrailing !== null) clearTimeout(histTrailing);
        histTrailing = setTimeout(() => {
          histTrailing = null;
          if (handle === null) return;
          readHistogramNow();
        }, 120);
      }
    });
  }
  store.subscribe(() => requestRender());

  // =========================================================================
  // Output framing: the rebate and the watermark (docs/darkroom.md section 7)
  // =========================================================================
  //
  // Both are properties of the FILE, not of the photograph, so they are
  // composited onto the export's rows at output resolution and are absent from
  // the stage. The gpu pipeline renders the picture in bands; this wrapper
  // turns those into the framed image's bands, so peak memory is still one
  // band and the rebate never materializes a full-size compositing buffer.
  //
  // Anything that needs decoding — an image watermark — is prepared BEFORE the
  // export begins, because `exportBegin` is synchronous by contract.

  interface OutputAssets {
    /** Decoded image watermark, or null (text watermark or none). */
    image: CanvasImageSource | null;
    aspect: number;
    state: EditState;
  }

  const WATERMARK_MAX_BYTES = 4 * 1024 * 1024;

  async function prepareOutputAssets(s: EditState): Promise<OutputAssets> {
    const wm = s.watermark;
    const assets: OutputAssets = { image: null, aspect: 4, state: s };
    if (!wm || wm.enabled !== true) return assets;
    const url = wm.imageDataUrl;
    if (typeof url !== 'string' || !/^data:image\//.test(url)) {
      // Text: measured synchronously when the box is known.
      return assets;
    }
    if (url.length > WATERMARK_MAX_BYTES) {
      ui.toast('Watermark image is too large (over 4 MB); ignoring it', 'error');
      return assets;
    }
    try {
      const res = await fetch(url);
      const bmp = await createImageBitmap(await res.blob());
      assets.image = bmp;
      assets.aspect = bmp.height > 0 ? bmp.width / bmp.height : 4;
    } catch {
      ui.toast('Watermark image could not be decoded; ignoring it', 'error');
    }
    return assets;
  }

  /** Rasterize into a straight-alpha RGBA8 buffer through a 2d canvas. */
  function rasterize(
    w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void,
  ): Uint8Array | null {
    if (w <= 0 || h <= 0) return null;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, w, h);
    draw(ctx);
    const d = ctx.getImageData(0, 0, w, h).data;
    const out = new Uint8Array(d.length);
    out.set(d);
    return out;
  }

  /**
   * The edge markings of the rebate: what a film edge actually carries — the
   * stock, and the frame number twice (n and nA, the half-frame convention),
   * printed white because on the negative they are the one DENSE thing on an
   * otherwise clear edge.
   */
  function rebateStrip(
    outW: number, stripH: number, state: EditState, frameNumber: number, bottom: boolean,
  ): OutputOverlay | null {
    const stock = state.filmStockId ? getStock(state.filmStockId) : undefined;
    const label = bottom
      ? `${frameNumber}    ${frameNumber}A    ${frameNumber + 1}`
      : `${stock ? `${stock.maker} ${stock.name}`.toUpperCase() : 'LUMIÈRE'}`;
    const fontPx = Math.max(6, Math.round(stripH * 0.42));
    const rgba = rasterize(outW, stripH, (ctx) => {
      ctx.fillStyle = `rgb(${REBATE_MARK},${REBATE_MARK},${REBATE_MARK})`;
      ctx.textBaseline = 'middle';
      ctx.font = `${fontPx}px -apple-system, Segoe UI, Roboto, sans-serif`;
      const y = Math.round(stripH / 2);
      const pad = Math.round(stripH * 0.6);
      ctx.fillText(label, pad, y);
      const w2 = ctx.measureText(label).width;
      if (w2 + 3 * pad < outW) ctx.fillText(label, outW - pad - w2, y);
    });
    return rgba ? { x: 0, y: 0, w: outW, h: stripH, rgba, opacity: 1 } : null;
  }

  /** The watermark, rasterized into its output-pixel box. */
  function watermarkOverlay(
    outW: number, outH: number, assets: OutputAssets,
  ): OutputOverlay | null {
    const wm = assets.state.watermark;
    if (!wm || wm.enabled !== true) return null;
    if (assets.image === null && wm.text.trim() === '') return null;
    const box = watermarkBox(outW, outH, wm, assets.image ? assets.aspect : 5);
    if (box.w <= 0 || box.h <= 0) return null;
    const color = /^#[0-9a-fA-F]{6}$/.test(wm.color) ? wm.color : '#ffffff';
    const rgba = rasterize(box.w, box.h, (ctx) => {
      if (assets.image) {
        ctx.drawImage(assets.image, 0, 0, box.w, box.h);
        return;
      }
      const text = wm.text.trim();
      // The box is the TEXT's box: pick the size that fills it.
      let fontPx = Math.max(8, Math.round(box.h * 0.8));
      ctx.font = `600 ${fontPx}px -apple-system, Segoe UI, Roboto, sans-serif`;
      const measured = ctx.measureText(text).width;
      if (measured > 0 && measured > box.w) {
        fontPx = Math.max(6, Math.floor((fontPx * box.w) / measured));
        ctx.font = `600 ${fontPx}px -apple-system, Segoe UI, Roboto, sans-serif`;
      }
      ctx.fillStyle = color;
      ctx.textBaseline = 'middle';
      ctx.fillText(text, 0, Math.round(box.h / 2));
    });
    return rgba
      ? { x: box.x, y: box.y, w: box.w, h: box.h, rgba, opacity: Math.min(1, Math.max(0, wm.opacity)) }
      : null;
  }

  /**
   * The pipeline the export module sees: the real one, with the rebate and the
   * watermark composited into its bands. When neither is engaged it is the
   * real pipeline's own bands, unwrapped and uncopied — the shipped default
   * path is byte-for-byte what it was.
   */
  function framedPipeline(base: GpuPipelineExt, assets: OutputAssets): GpuPipeline {
    let composer: FrameComposer | null = null;
    let passthrough = false;
    const wrapper: GpuPipeline = {
      setSource: (p, w, h) => base.setSource(p, w, h),
      render: (s, f, v, o) => base.render(s, f, v, o),
      resize: (w, h, d) => base.resize(w, h, d),
      readHistogram: () => base.readHistogram(),
      maxRenderSize: () => base.maxRenderSize(),
      renderThumbnail: (s, f, w, h, m) => base.renderThumbnail(s, f, w, h, m),
      exportRender: (src, s, f, o) => base.exportRender(src, s, f, o),
      destroy: () => base.destroy(),
      exportBegin(source, state, film, opts): ExportBandSession {
        const inner = base.exportBegin(source, state, film, opts);
        const plan = planFrame(inner.width, inner.height, state.rebate);
        const wmOv = watermarkOverlay(plan.outW, plan.outH, assets);
        if (plan.rebatePx === 0 && wmOv === null) {
          passthrough = true;
          composer = null;
          return inner;
        }
        passthrough = false;
        const bands: PictureBands = {
          width: inner.width,
          height: inner.height,
          bandRows: inner.bandRows,
          bandCount: inner.bandCount,
          render: (i) => base.exportRenderBand(i),
        };
        const strips = plan.rebatePx > 0 && plan.markings
          ? {
            stripTop: rebateStrip(plan.outW, plan.rebatePx, state, plan.frameNumber, false),
            stripBottom: rebateStrip(plan.outW, plan.rebatePx, state, plan.frameNumber, true),
          }
          : {};
        composer = new FrameComposer(bands, plan, opts.bitDepth, {
          overlays: wmOv ? [wmOv] : [], ...strips,
        });
        return composer.session();
      },
      exportRenderBand(index: number): Uint8Array | Uint16Array {
        if (passthrough || composer === null) return base.exportRenderBand(index);
        return composer.band(index);
      },
      exportEnd(): void {
        composer = null;
        base.exportEnd();
      },
    };
    return wrapper;
  }

  /**
   * The export's `maxDim`, clamped so the ROTATED bounding box still fits the
   * GPU's render size.
   *
   * The export module stops clamping against `maxRenderSize()` once a pipeline
   * offers the band API (its contract note 5), because a truly tiled renderer
   * has no whole-image limit. Ours bands the finishing stage and runs the
   * develop chain whole, so the limit is real — and the integration layer is
   * where it belongs: the pipeline would only be able to throw, and silently
   * writing a smaller file is what the app did before the band path existed.
   */
  function clampMaxDim(
    opts: ExportOptions, state: EditState, dims: { width: number; height: number },
  ): ExportOptions {
    const maxSize = pipeline.maxRenderSize();
    if (!Number.isFinite(maxSize) || maxSize <= 0) return opts;
    const swap = state.orient === 90 || state.orient === 270;
    const ow = swap ? dims.height : dims.width;
    const oh = swap ? dims.width : dims.height;
    const rad = (totalRotateDeg(state) * Math.PI) / 180;
    const ac = Math.abs(Math.cos(rad));
    const as = Math.abs(Math.sin(rad));
    const bboxLong = Math.max(ow * ac + oh * as, ow * as + oh * ac);
    const cropW = state.crop ? Math.max(1, Math.round(state.crop.w * ow)) : ow;
    const cropH = state.crop ? Math.max(1, Math.round(state.crop.h * oh)) : oh;
    const outputLongEdge = Math.max(cropW, cropH);
    if (bboxLong <= maxSize - 2) return opts;
    const allowed = Math.max(1, Math.floor((outputLongEdge * (maxSize - 2)) / bboxLong));
    if (opts.maxDim !== null && opts.maxDim > 0 && opts.maxDim <= allowed) return opts;
    return { ...opts, maxDim: allowed };
  }

  /** rawcore's streaming encode session, as the export module wants it. */
  const streamEncoder = {
    encode_begin, encode_rows8, encode_rows16, encode_drain, encode_finish, encode_abort,
  };

  function exportDeps(assets?: OutputAssets): ExportDeps {
    const gen = loadGen;
    const framed = assets ? framedPipeline(pipeline, assets) : null;
    return {
      // Live getter: survives a context-loss rebuild. The framed wrapper is
      // built per export, over the pipeline that existed when it started.
      get pipeline() { return framed ?? pipeline; },
      store,
      isStale: () => loadGen !== gen,
      encoder: streamEncoder,
      onProgress: (done, total, label) => {
        if (total <= 1) return;
        busyText.export = `Exporting — ${label}`;
        syncBusy();
      },
      getFullSource: (hintMaxDim: number | null) => {
        const ptr = full_pixels_ptr(handle!);
        const len = full_pixels_len(handle!);
        const { width, height } = fullDims!;
        if (ptr === 0 || len !== width * height * 4) {
          throw new Error('export: full-resolution pixel buffer unavailable');
        }
        // Zero-copy Float32Array view over wasm linear memory (avoids doubling
        // wasm peak memory during export). INVARIANT: the view is detached by
        // any wasm call that grows memory, so the export path must consume it
        // (boxDownscale copies it; the no-downscale path uploads it to the GPU
        // inside exportRender) before encode_image8/16 re-enter wasm. The
        // runExport flow guarantees this ordering — see runExportToBlob.
        const view = new Float32Array(wasm.memory.buffer, ptr, len);
        const s = store.get();
        return exportSourcePixels(
          view, width, height, s,
          s.scan === null ? null : scanAnalysisFor(s.scan), hintMaxDim,
        );
      },
      buildFilm: (s: EditState) => {
        if (!s.filmStockId) return null;
        const stock = getStock(s.filmStockId);
        return stock
          ? buildFilmRuntime(stock, withExposureTime(s, meta), fullDims!.width, fullDims!.height)
          : null;
      },
      encode8: encode_image8, encode16: encode_image16,
    };
  }

  async function doExport(opts: ExportOptions) {
    if (handle === null) { ui.toast('No image loaded', 'error'); return; }
    await flushEdits(); // the exported look is the persisted look
    pushBusy('export', 'Exporting…');
    try {
      const state = store.get();
      const assets = await prepareOutputAssets(state);
      await runExport(exportDeps(assets), clampMaxDim(opts, state, fullDims!));
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      if (msg === EXPORT_STALE_MESSAGE) ui.toast('Image changed during export', 'error');
      else ui.toast(`Export failed: ${msg}`, 'error');
    } finally {
      popBusy('export');
    }
  }

  // =========================================================================
  // Catalog batch work (docs/catalog.md sections 4 and 5)
  // =========================================================================

  const FORMAT_EXT: Record<ExportOptions['format'], string> = {
    jpeg: 'jpg', png8: 'png', png16: 'png', tiff16: 'tif',
  };

  function download(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  /** Anything a user or a token can put in a name, made safe for a download. */
  function safeFilename(s: string): string {
    // eslint-disable-next-line no-control-regex
    const cleaned = s.replace(/[ -/\\:*?"<>|]/g, '_').trim();
    return cleaned === '' ? 'photo' : cleaned.slice(0, 120);
  }

  function fmtBytes(n: number): string {
    if (n < 1024) return `${n} B`;
    const u = ['KiB', 'MiB', 'GiB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
    return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
  }

  /**
   * FSA directory picker, or null when the browser has none / user cancelled.
   * `mode` is 'read' for relinking and 'readwrite' when sidecars are going to
   * be written into the folder — asking for write permission up front is what
   * makes "write the settings next to the RAW" work without a second prompt.
   */
  async function pickDirectory(mode: 'read' | 'readwrite' = 'read'): Promise<unknown | null> {
    const pickerFn = (window as unknown as {
      showDirectoryPicker?: (opts: { mode: string }) => Promise<unknown>;
    }).showDirectoryPicker;
    if (typeof pickerFn !== 'function') return null;
    try {
      return await pickerFn.call(window, { mode });
    } catch {
      return null; // cancelled
    }
  }

  /** navigator.storage.persist() on the first import, asked exactly once. */
  const PERSISTENCE_SETTING = 'persistenceRequested';
  let persistenceChecked = false;
  async function ensurePersistence(): Promise<void> {
    if (persistenceChecked) return;
    persistenceChecked = true;
    if (await catalog.getSetting(PERSISTENCE_SETTING, false)) return;
    await catalog.setSetting(PERSISTENCE_SETTING, true);
    try {
      await catalog.requestPersistence();
    } catch {
      // Denied or unsupported: the catalog still works, it is just evictable.
    }
  }

  /** The develop state a photograph carries, sanitized over the defaults. */
  function photoState(e: PhotoEntry): EditState {
    if (e.editState && typeof e.editState === 'object') {
      return { ...structuredClone(DEFAULT_EDIT_STATE), ...structuredClone(e.editState) };
    }
    return {
      ...structuredClone(DEFAULT_EDIT_STATE),
      grainSeed: (Math.random() * 0xffffffff) >>> 0,
    };
  }

  /** A read-only Store over one fixed state, for the export path. */
  function frozenStore(state: EditState): Store {
    return {
      get: () => state,
      patch: () => {},
      subscribe: () => () => {},
      undo: () => {}, redo: () => {},
      canUndo: () => false, canRedo: () => false,
      reset: () => {},
      listPresets: () => [],
      savePreset: () => { throw new Error('frozenStore is read-only'); },
      applyPreset: () => {}, deletePreset: () => {},
      exportPresetsJson: () => '[]',
      importPresetsJson: () => 0,
    };
  }

  /**
   * Film-base measurement for a photograph that is NOT the one open in
   * develop, taken on its own preview exactly as the interactive path takes it
   * — so a batch export inverts a scan through the same base density the
   * photographer was shown when they set it up.
   */
  function scanAnalysisForHandle(h: number, s: ScanState): ScanAnalysis {
    const pw = preview_width(h, PREVIEW_MAX_DIM);
    const ph = preview_height(h, PREVIEW_MAX_DIM);
    const px = get_preview_rgba_f32(h, PREVIEW_MAX_DIM);
    return analyzeScan(px, pw, ph, {
      baseRect: s.baseRect,
      sourceType: s.sourceType,
      basePercentile: recommendedOpts(s.sourceType).basePercentile,
    });
  }

  /**
   * ExportDeps for an arbitrary decoded photograph. Mirrors exportDeps() with
   * the open-photo globals replaced by explicit arguments; the wasm-memory
   * ordering invariant documented there applies here unchanged.
   */
  function foreignExportDeps(
    h: number, dims: { width: number; height: number },
    state: EditState, analysis: ScanAnalysis | null,
    assets: OutputAssets, entryMeta: ImageMeta | null,
  ): ExportDeps {
    const framed = framedPipeline(pipeline, assets);
    return {
      get pipeline() { return framed; },
      store: frozenStore(state),
      encoder: streamEncoder,
      getFullSource: (hintMaxDim: number | null) => {
        const ptr = full_pixels_ptr(h);
        const len = full_pixels_len(h);
        const { width, height } = dims;
        if (ptr === 0 || len !== width * height * 4) {
          throw new Error('export: full-resolution pixel buffer unavailable');
        }
        const src = new Float32Array(wasm.memory.buffer, ptr, len);
        return exportSourcePixels(src, width, height, state, analysis, hintMaxDim);
      },
      buildFilm: (s: EditState) => {
        if (!s.filmStockId) return null;
        const stock = getStock(s.filmStockId);
        return stock
          ? buildFilmRuntime(stock, withExposureTime(s, entryMeta), dims.width, dims.height)
          : null;
      },
      encode8: encode_image8, encode16: encode_image16,
    };
  }

  /** `{name} {n} {stock} {date}` (docs/catalog.md section 5). */
  function resolveTokens(
    pattern: string, entry: PhotoEntry, state: EditState, index: number, total: number,
  ): string {
    const base = entry.name.replace(/\.[^.]*$/, '');
    const pad = String(total).length;
    const when = entry.capturedAt ?? entry.addedAt;
    const d = new Date(when);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-`
      + `${String(d.getDate()).padStart(2, '0')}`;
    return safeFilename(pattern
      .replace(/\{name\}/g, base)
      .replace(/\{n\}/g, String(index + 1).padStart(pad, '0'))
      .replace(/\{stock\}/g, state.filmStockId ?? 'clean')
      .replace(/\{date\}/g, date));
  }

  /** Batch exports are serialized: a second run cancels the one in flight. */
  let batchAbort: AbortController | null = null;
  /** Dev seam: when set, exported files go here instead of to a download. */
  let batchSink: ((name: string, blob: Blob) => void) | null = null;

  /**
   * Export a selection one photograph at a time through the same render →
   * encode path as a single export. Each frame is decoded, exported and freed
   * before the next one starts, so the peak memory is one photograph beyond
   * whatever develop already holds — and cancelling lands between photos, so
   * every file already saved is a complete file.
   */
  async function batchExport(
    ids: string[], opts: ExportOptions,
    onProgress?: (done: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (ids.length === 0) return;
    batchAbort?.abort();
    const own = new AbortController();
    batchAbort = own;
    const relay = (): void => own.abort();
    signal?.addEventListener('abort', relay);
    const aborted = (): boolean => own.signal.aborted;
    if (signal?.aborted) own.abort();

    await flushEdits();
    const total = ids.length;
    let done = 0;
    const offline: string[] = [];
    const failed: string[] = [];
    onProgress?.(0, total);
    try {
      for (let i = 0; i < total; i++) {
        if (aborted()) break;
        const id = ids[i];
        const entry = await catalog.get(id);
        if (entry === null) { done += 1; onProgress?.(done, total); continue; }
        const bytes = await catalog.getFileBytes(id);
        if (bytes === null) {
          offline.push(entry.name);
          done += 1;
          onProgress?.(done, total);
          continue;
        }
        let h: number | null = null;
        try {
          h = decode_raw(bytes);
          const dims = { width: image_width(h), height: image_height(h) };
          const state = photoState(entry);
          // Measured BEFORE the full-resolution view is taken: analyzeScan
          // allocates in wasm and would detach it.
          const analysis = state.scan === null ? null : scanAnalysisForHandle(h, state.scan);
          const assets = await prepareOutputAssets(state);
          const { blob } = await runExportToBlob(
            foreignExportDeps(h, dims, state, analysis, assets, entry.meta),
            clampMaxDim(opts, state, dims),
          );
          const name = `${resolveTokens(opts.filenameBase, entry, state, i, total)}`
            + `.${FORMAT_EXT[opts.format]}`;
          if (batchSink) batchSink(name, blob);
          else download(blob, name);
        } catch (e) {
          failed.push(`${entry.name}: ${(e as Error).message ?? String(e)}`);
        } finally {
          if (h !== null) free_image(h);
        }
        done += 1;
        onProgress?.(done, total);
        // Yield so the progress list paints and an abort can be observed
        // between photographs rather than inside one.
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    } finally {
      signal?.removeEventListener('abort', relay);
      if (batchAbort === own) batchAbort = null;
    }
    if (offline.length > 0) {
      ui.toast(`${offline.length} photo${offline.length === 1 ? '' : 's'} skipped: `
        + 'source offline (Relink first)', 'error');
    }
    if (failed.length > 0) ui.toast(`Export failed: ${failed[0]}`, 'error');
    if (aborted()) ui.toast(`Batch export cancelled after ${done} of ${total}`);
  }

  // -- contact sheet (the darkroom proof sheet) ------------------------------

  /** Frame aspect a cell is laid out for before the photo is fitted into it. */
  const SHEET_CELL_ASPECT = 1.5;

  /** Dev seam: when set, rendered sheets go here instead of to a download. */
  let sheetSink: ((b: Blob) => void) | null = null;

  interface SheetLayout {
    width: number; height: number; margin: number; gutter: number;
    cellW: number; cellH: number; capH: number;
  }

  function sheetLayout(o: ContactSheetOptions): SheetLayout {
    const L = Math.max(256, Math.min(16384, Math.round(o.sheetLongEdge)));
    const cols = Math.max(1, Math.round(o.columns));
    const rows = Math.max(1, Math.round(o.rows));
    const margin = Math.round(L * 0.025);
    const gutter = Math.round(L * 0.012);
    const capF = o.showFilenames || o.showFrameNumbers ? 0.14 : 0;
    const uW = (L - (cols - 1) * gutter - 2 * margin) / cols;
    const uH = (L - (rows - 1) * gutter - 2 * margin) / (rows * (1 / SHEET_CELL_ASPECT + capF));
    const u = Math.max(16, Math.min(uW, uH));
    const cellW = Math.floor(u);
    const capH = Math.round(u * capF);
    const cellH = Math.round(u / SHEET_CELL_ASPECT) + capH;
    return {
      width: cols * cellW + (cols - 1) * gutter + 2 * margin,
      height: rows * cellH + (rows - 1) * gutter + 2 * margin,
      margin, gutter, cellW, cellH, capH,
    };
  }

  /**
   * Render one photograph through the full develop chain at roughly cell size.
   * Uses the same GPU export path as a real export, so a proof sheet shows the
   * developed photograph rather than the catalog thumbnail.
   */
  function renderSheetFrame(
    bytes: Uint8Array, state: EditState, longEdge: number,
  ): { data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number } | null {
    let h: number | null = null;
    try {
      h = decode_raw(bytes);
      const fw = image_width(h);
      const fh = image_height(h);
      const target = Math.min(longEdge, Math.max(fw, fh));
      const pw = preview_width(h, target);
      const ph = preview_height(h, target);
      // get_preview_rgba_f32 hands back its own buffer, so both stages below
      // may work in place.
      let px = get_preview_rgba_f32(h, target);
      if (state.scan !== null) {
        const a = analyzeScan(px, pw, ph, {
          baseRect: state.scan.baseRect,
          sourceType: state.scan.sourceType,
          basePercentile: recommendedOpts(state.scan.sourceType).basePercentile,
        });
        px = invertScan(px, pw, ph, a, scanInvertOpts(state.scan));
      }
      // A proof sheet shows the developed photograph, retouching included.
      applySpots(px, pw, ph, state.spots ?? []);
      let film: FilmRuntime | null = null;
      if (state.filmStockId) {
        const stock = getStock(state.filmStockId);
        if (stock) {
          const rt = buildFilmRuntime(stock, state, fw, fh);
          const scale = fw > 0 ? pw / fw : 1;
          film = {
            ...rt,
            grainSizePx: Math.max(1e-3, rt.grainSizePx * scale),
            adjacencyRadiusPx: rt.adjacencyRadiusPx * scale,
          };
        }
      }
      const out = pipeline.exportRender(
        { pixels: px, width: pw, height: ph }, state, film, { bitDepth: 8 },
      );
      const src = out.data as Uint8Array;
      const data = new Uint8ClampedArray(src.length);
      data.set(src);
      return { data, width: out.width, height: out.height };
    } catch (e) {
      console.warn('contact sheet: frame render failed', e);
      return null;
    } finally {
      if (h !== null) free_image(h);
    }
  }

  async function contactSheet(ids: string[], o: ContactSheetOptions): Promise<void> {
    if (ids.length === 0) throw new Error('nothing selected');
    await flushEdits();
    const cols = Math.max(1, Math.round(o.columns));
    const rows = Math.max(1, Math.round(o.rows));
    const perSheet = cols * rows;
    const sheets = Math.max(1, Math.ceil(ids.length / perSheet));
    const lay = sheetLayout(o);
    const quality = 92;

    pushBusy('export', `Rendering contact sheet 1 of ${sheets}…`);
    try {
      for (let s = 0; s < sheets; s++) {
        const canvas = document.createElement('canvas');
        canvas.width = lay.width;
        canvas.height = lay.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('contact sheet: no 2d context');
        ctx.fillStyle = /^#[0-9a-fA-F]{6}$/.test(o.background) ? o.background : '#f2f0ec';
        ctx.fillRect(0, 0, lay.width, lay.height);

        const frameH = lay.cellH - lay.capH;
        const fontPx = Math.max(8, Math.round(lay.capH * 0.42));
        ctx.textBaseline = 'top';
        ctx.font = `${fontPx}px -apple-system, Segoe UI, Roboto, sans-serif`;

        const slice = ids.slice(s * perSheet, (s + 1) * perSheet);
        for (let k = 0; k < slice.length; k++) {
          const gx = k % cols;
          const gy = Math.floor(k / cols);
          const x0 = lay.margin + gx * (lay.cellW + lay.gutter);
          const y0 = lay.margin + gy * (lay.cellH + lay.gutter);
          const globalIndex = s * perSheet + k;
          busyText.export = `Rendering contact sheet ${s + 1} of ${sheets} — `
            + `frame ${globalIndex + 1} of ${ids.length}…`;
          syncBusy();
          await new Promise<void>((r) => setTimeout(r, 0));

          const entry = await catalog.get(slice[k]);
          const bytes = entry ? await catalog.getFileBytes(entry.id) : null;
          let drawn = false;
          if (entry && bytes) {
            const img = renderSheetFrame(bytes, photoState(entry), lay.cellW * 2);
            if (img) {
              const scale = Math.min(lay.cellW / img.width, frameH / img.height);
              const dw = Math.max(1, Math.round(img.width * scale));
              const dh = Math.max(1, Math.round(img.height * scale));
              const tmp = document.createElement('canvas');
              tmp.width = img.width;
              tmp.height = img.height;
              tmp.getContext('2d')!.putImageData(
                new ImageData(img.data, img.width, img.height), 0, 0,
              );
              ctx.drawImage(tmp, x0 + Math.round((lay.cellW - dw) / 2),
                y0 + Math.round((frameH - dh) / 2), dw, dh);
              drawn = true;
            }
          }
          if (!drawn) {
            ctx.fillStyle = 'rgba(0,0,0,0.08)';
            ctx.fillRect(x0, y0, lay.cellW, frameH);
          }
          if (lay.capH > 0) {
            ctx.fillStyle = 'rgba(0,0,0,0.72)';
            const label: string[] = [];
            if (o.showFrameNumbers) label.push(String(globalIndex + 1));
            if (o.showFilenames && entry) label.push(entry.name);
            if (label.length > 0) {
              const text = label.join('  ');
              const maxW = lay.cellW;
              let shown = text;
              while (shown.length > 4 && ctx.measureText(shown).width > maxW) {
                shown = `${shown.slice(0, shown.length - 2)}…`;
              }
              ctx.fillText(shown, x0, y0 + frameH + Math.round(lay.capH * 0.22));
            }
          }
        }

        const raw = ctx.getImageData(0, 0, lay.width, lay.height).data;
        const rgba = new Uint8Array(raw.buffer, raw.byteOffset, raw.length);
        const encoded = encode_image8(
          o.format === 'png8' ? 'png8' : 'jpeg', rgba, lay.width, lay.height, quality,
        );
        const copy = new Uint8Array(encoded.byteLength);
        copy.set(encoded);
        const ext = o.format === 'png8' ? 'png' : 'jpg';
        const base = safeFilename(o.filenameBase || 'contact-sheet');
        const sheet = new Blob([copy.buffer], {
          type: o.format === 'png8' ? 'image/png' : 'image/jpeg',
        });
        if (sheetSink) sheetSink(sheet);
        else download(sheet, sheets === 1 ? `${base}.${ext}` : `${base}-${s + 1}.${ext}`);
      }
      ui.toast(`Contact sheet: ${ids.length} frame${ids.length === 1 ? '' : 's'} on `
        + `${sheets} sheet${sheets === 1 ? '' : 's'} (${lay.width}×${lay.height})`);
    } finally {
      popBusy('export');
    }
  }

  // -- copy / paste settings (docs/catalog.md section 4) ---------------------

  const SCOPE_FIELDS: Record<keyof PasteScope, (keyof EditState)[]> = {
    tone: ['exposureEv', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'curve'],
    color: ['tempK', 'tint', 'vibrance', 'saturation'],
    film: [
      'filmStockId', 'filmStrength', 'filmFormat', 'grainAmount', 'grainSizeUm',
      'halation', 'expiryYears', 'expiryStorage', 'process', 'bwMixer',
      // The print is part of the same material chain as the negative: a paper,
      // its grade and what happened in the toning tray describe a look, and a
      // photographer pasting "film" onto a set of frames means the whole
      // negative-to-print rendering (docs/darkroom.md section 3).
      'paper',
    ],
    optics: [
      'vignetteAmount', 'vignetteMidpoint', 'vignetteRoundness', 'vignetteFeather',
    ],
    geometry: ['rotateDeg', 'orient', 'flipH', 'flipV', 'crop'],
  };

  /**
   * Paste the copied develop state onto photographs, restricted to the scope.
   * `scan`, `grainSeed`, `masks` and `spots` are never pasted: each describes
   * one particular piece of film, one particular frame's grain realization, or
   * work done by hand on one particular frame — not a look. A dodge drawn for
   * one negative rarely fits another (docs/darkroom.md section 1), and one
   * negative's dust map certainly does not.
   */
  async function pasteSettings(ids: string[], scope: PasteScope): Promise<void> {
    const src = copiedState;
    if (src === null) throw new Error('no settings copied');
    const keys: (keyof EditState)[] = [];
    for (const k of Object.keys(SCOPE_FIELDS) as (keyof PasteScope)[]) {
      if (scope[k]) keys.push(...SCOPE_FIELDS[k]);
    }
    if (keys.length === 0 || ids.length === 0) return;
    const patch: Partial<EditState> = {};
    for (const k of keys) {
      (patch as Record<string, unknown>)[k] = structuredClone(src[k]);
    }
    for (const id of ids) {
      if (id === currentId) {
        store.patch(patch);
        await flushEdits();
        continue;
      }
      const e = await catalog.get(id);
      if (e === null) continue;
      await catalog.update(id, { editState: { ...photoState(e), ...structuredClone(patch) } });
    }
    await refreshSnapshot();
    ui.toast(`Settings pasted onto ${ids.length} photo${ids.length === 1 ? '' : 's'}`);
  }

  // =========================================================================
  // Styles (presets) — persisted in the catalog, not in localStorage
  // =========================================================================

  /**
   * Fields a style deliberately does not carry, mirroring state/index.ts's
   * NON_LOOK_KEYS (which that module does not export). A style is a look; the
   * framing, this frame's grain realization, the scan settings that describe
   * one piece of film, and the darkroom work done by hand on one frame — its
   * dodges and burns and its dust map — all stay with the photograph.
   *
   * The paper is NOT on this list: a sheet, its grade and the toning tray are
   * a look, and travel like the film stock does.
   */
  const NON_LOOK_KEYS = [
    'rotateDeg', 'orient', 'flipH', 'flipV', 'crop', 'grainSeed', 'masks', 'spots',
    // v0.7: perspective is geometry (its rotate folds into the same frame
    // transform as rotateDeg) and reciprocity is one exposure's metered
    // shutter time; neither means anything on another photograph.
    'perspective', 'reciprocity',
  ] as const;

  function freshStyleId(): string {
    return `user-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffffff).toString(36)}`;
  }

  function allStyles(): Preset[] {
    return [...BUILTIN_STYLES, ...userStyles];
  }

  function saveStyle(name: string): void {
    const state = structuredClone(store.get());
    for (const key of NON_LOOK_KEYS) {
      (state as unknown as Record<string, unknown>)[key] = structuredClone(DEFAULT_EDIT_STATE[key]);
    }
    state.scan = null;
    const rec = sanitizeStyleRecord({ id: freshStyleId(), name, builtin: false, state });
    if (!rec) { ui.toast('Could not save that style', 'error'); return; }
    const preset: Preset = { id: rec.id, name: rec.name, builtin: false, state: rec.state };
    userStyles = [...userStyles, preset];
    void catalog.saveStyle(preset)
      .then(refreshStyles)
      .catch((e: unknown) => ui.toast(`Style not saved: ${String(e)}`, 'error'));
  }

  function applyStyle(id: string): void {
    const p = allStyles().find((x) => x.id === id);
    if (!p) return;
    const next = structuredClone(p.state);
    const cur = store.get();
    for (const key of NON_LOOK_KEYS) {
      (next as unknown as Record<string, unknown>)[key] = structuredClone(cur[key]);
    }
    next.scan = cur.scan; // a style cannot turn a positive into a negative
    store.patch(next);
  }

  function deleteStyle(id: string): void {
    if (BUILTIN_STYLES.some((p) => p.id === id)) return; // built-ins are code
    if (!userStyles.some((p) => p.id === id)) return;
    userStyles = userStyles.filter((p) => p.id !== id);
    void catalog.deleteStyle(id).then(refreshStyles);
  }

  /**
   * Preset JSON interchange (docs/catalog.md section 1). Accepts both the
   * native array and the older `{ presets: [...] }` wrapper, sanitizes every
   * record with the catalog's own validator, and re-mints colliding ids so an
   * import can never overwrite a style the photographer already has.
   */
  function importStyles(json: string): number {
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
    const taken = new Set(allStyles().map((p) => p.id));
    const added: Preset[] = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== 'object') continue;
      const candidate = { ...(raw as Record<string, unknown>) };
      if (typeof candidate.id !== 'string' || candidate.id === '' || taken.has(candidate.id)) {
        candidate.id = freshStyleId();
      }
      candidate.builtin = false;
      const rec = sanitizeStyleRecord(candidate);
      if (!rec) continue;
      taken.add(rec.id);
      added.push({ id: rec.id, name: rec.name, builtin: false, state: rec.state });
    }
    if (added.length === 0) return 0;
    userStyles = [...userStyles, ...added];
    void Promise.all(added.map((p) => catalog.saveStyle(p)))
      .then(refreshStyles)
      .catch((e: unknown) => ui.toast(`Styles not saved: ${String(e)}`, 'error'));
    return added.length;
  }

  // =========================================================================
  // Cull mode pixel host (docs/product.md finding 3)
  // =========================================================================

  /** Long-edge cap for the loupe's full-decode fallback (memory bound). */
  const CULL_FULL_MAX_DIM = 4096;

  /**
   * The largest embedded JPEG in the file, at 1-5 ms and without a full decode
   * — the Photo Mechanic trick of docs/product.md finding 3, reused for the
   * cull loupe.
   */
  async function cullEmbeddedPreview(id: string): Promise<CullPixelSource | null> {
    const entry = await catalog.get(id);
    if (entry === null) return null;
    const bytes = await catalog.getFileBytes(id);
    if (bytes === null) return null;
    const jpeg = extract_preview_jpeg(bytes);
    if (jpeg.length === 0) return null;
    const copy = new Uint8Array(jpeg.length);
    copy.set(jpeg);
    const blob = new Blob([copy.buffer], { type: 'image/jpeg' });
    let width = 0;
    let height = 0;
    try {
      const bmp = await createImageBitmap(blob);
      width = bmp.width;
      height = bmp.height;
      bmp.close();
    } catch {
      return null; // not a decodable preview
    }
    const full = entry.width > 0 && entry.height > 0
      ? Math.max(entry.width, entry.height) : Math.max(width, height);
    return {
      blob, image: null, width, height,
      scale: full > 0 ? Math.max(width, height) / full : 1,
      source: 'embedded-preview',
    };
  }

  /**
   * Full decode for the loupe, only reached when the embedded preview cannot
   * carry 1:1. Capped at CULL_FULL_MAX_DIM because the f32 preview costs
   * 16 bytes per pixel; cull mode reports the real magnification when the cap
   * bites rather than claiming a 1:1 it did not decode.
   */
  async function cullFullPreview(id: string): Promise<CullPixelSource | null> {
    const bytes = await catalog.getFileBytes(id);
    if (bytes === null) return null;
    let h: number | null = null;
    try {
      h = decode_raw(bytes);
      const fw = image_width(h);
      const fh = image_height(h);
      const target = Math.min(CULL_FULL_MAX_DIM, Math.max(fw, fh));
      const pw = preview_width(h, target);
      const ph = preview_height(h, target);
      const linear = get_preview_rgba_f32(h, target);
      const rgba = new Uint8ClampedArray(pw * ph * 4);
      const m = SRGB_FROM_REC2020;
      for (let i = 0; i < rgba.length; i += 4) {
        const r = linear[i];
        const g = linear[i + 1];
        const b = linear[i + 2];
        rgba[i] = srgbEncode(m[0] * r + m[1] * g + m[2] * b) * 255;
        rgba[i + 1] = srgbEncode(m[3] * r + m[4] * g + m[5] * b) * 255;
        rgba[i + 2] = srgbEncode(m[6] * r + m[7] * g + m[8] * b) * 255;
        rgba[i + 3] = 255;
      }
      const bmp = await createImageBitmap(new ImageData(rgba, pw, ph));
      return {
        blob: null, image: bmp, width: pw, height: ph,
        scale: Math.max(fw, fh) > 0 ? Math.max(pw, ph) / Math.max(fw, fh) : 1,
        source: 'full-decode',
      };
    } catch (e) {
      console.warn('cull: full decode failed', e);
      return null;
    } finally {
      if (h !== null) free_image(h);
    }
  }

  function runCommand(name: UiCommand) {
    const s = store.get();
    switch (name) {
      case 'undo': store.undo(); break;
      case 'redo': store.redo(); break;
      case 'reset': {
        const scan = s.scan;
        store.reset();
        // Keep the per-image grain realization stable through a reset
        // (DEFAULT_EDIT_STATE carries grainSeed 1, not this image's seed), and
        // keep the scan inversion: reset clears the edits made to a photograph,
        // it does not turn a developed negative back into a negative.
        if (handle !== null) {
          store.patch(scan === null ? { grainSeed: imageSeed } : { grainSeed: imageSeed, scan });
        }
        break;
      }
      case 'zoom-fit': view = { zoom: 1, panX: 0, panY: 0 }; requestRender(); break;
      case 'zoom-100': view = { ...view, zoom: 0 }; requestRender(); break; // 0 = 1:1 sentinel
      case 'orient-cw': store.patch({ orient: ((s.orient + 90) % 360) as EditState['orient'] }); break;
      case 'orient-ccw': store.patch({ orient: ((s.orient + 270) % 360) as EditState['orient'] }); break;
      case 'flip-h': store.patch({ flipH: !s.flipH }); break;
      case 'flip-v': store.patch({ flipV: !s.flipV }); break;
      case 'auto-tone': runAutoTone(); break;
    }
  }

  /**
   * First open of a photo the catalog has never developed: place the exposure
   * with the app's own deterministic auto tone rather than showing the flat
   * scene-referred slab (docs/product.md finding 5, "defaults that look right
   * immediately"). Measured over the five sample RAWs, DEFAULT_EDIT_STATE
   * renders at mean luma 86.7/255 while 18 % grey encodes to 118; auto tone
   * lands on 118.2. It introduces no new rule — same histogram, same
   * percentile logic as the Auto button — and sits exactly one undo step above
   * the untouched scene-referred render.
   */
  function applyOpeningAutoTone(): void {
    if (handle === null) return;
    const bins = log_luma_histogram(handle);
    if (bins.length === 0) return;
    const tone = computeAutoTone(bins);
    if (tone.stats.total === 0) return; // blank frame: leave the defaults alone
    store.patch(autoTonePatch(tone));
  }

  /**
   * Analyse the scene-linear image and set exposure plus tone regions. The
   * histogram comes from the undeveloped full-resolution pixels in wasm, so the
   * result is independent of the current edit and of the film stock in use.
   */
  function runAutoTone(): void {
    if (handle === null) { ui.toast('No image loaded', 'error'); return; }
    const bins = log_luma_histogram(handle);
    if (bins.length === 0) { ui.toast('Auto tone: no image data', 'error'); return; }
    const tone = computeAutoTone(bins);
    if (tone.stats.total === 0) { ui.toast('Auto tone: frame has no scene content'); return; }
    store.patch(autoTonePatch(tone));
    const ev = tone.exposureEv >= 0 ? `+${tone.exposureEv.toFixed(2)}` : tone.exposureEv.toFixed(2);
    const parts = [`${ev} EV`];
    if (tone.highlights !== 0) parts.push(`highlights ${tone.highlights}`);
    if (tone.shadows !== 0) parts.push(`shadows +${tone.shadows}`);
    ui.toast(`Auto tone: ${parts.join(', ')} (${tone.stats.rangeStops.toFixed(1)} stop scene)`);
  }

  // =========================================================================
  // Dev seam: an in-memory folder that quacks like the File System Access API
  // =========================================================================
  //
  // Headless Chrome has no directory picker, so the one path finding 1 is
  // actually about — write a sidecar, lose the catalog, get it back from the
  // files — cannot otherwise be exercised end to end. Only the DIRECTORY is
  // synthetic: the format, the conflict rule, the rebuild and the catalog
  // store underneath are the shipped code.
  //
  // The methods live on the prototype rather than on the instance so a handle
  // structured-clones into IndexedDB without throwing; the clone comes back
  // inert, and the live object is served from the store's own handle cache for
  // the rest of the session.

  class MemWritable {
    private buf = '';
    constructor(private readonly owner: MemFile) {}
    async write(data: string): Promise<void> { this.buf += data; }
    async close(): Promise<void> { this.owner.text = this.buf; }
    async abort(): Promise<void> { /* discard */ }
  }

  class MemFile {
    readonly kind = 'file';
    constructor(public name: string, public text: string) {}
    async getFile(): Promise<File> {
      return new File([this.text], this.name);
    }
    async createWritable(opts?: { keepExistingData?: boolean }): Promise<MemWritable> {
      const w = new MemWritable(this);
      if (opts?.keepExistingData) await w.write(this.text);
      return w;
    }
    async queryPermission(): Promise<string> { return 'granted'; }
    async requestPermission(): Promise<string> { return 'granted'; }
  }

  class MemDir {
    readonly kind = 'directory';
    readonly name = 'memory';
    readonly files = new Map<string, MemFile>();
    async getFileHandle(name: string, opts?: { create?: boolean }): Promise<MemFile> {
      const hit = this.files.get(name);
      if (hit) return hit;
      if (!opts?.create) {
        const err = new Error(`no such file: ${name}`);
        err.name = 'NotFoundError';
        throw err;
      }
      const f = new MemFile(name, '');
      this.files.set(name, f);
      return f;
    }
    values(): AsyncIterable<MemFile> {
      const list = [...this.files.values()];
      return {
        async *[Symbol.asyncIterator]() {
          for (const f of list) yield f;
        },
      };
    }
    async queryPermission(): Promise<string> { return 'granted'; }
    async requestPermission(): Promise<string> { return 'granted'; }
    names(): string[] { return [...this.files.keys()].sort(); }
    dump(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const [k, v] of this.files) out[k] = v.text;
      return out;
    }
  }

  const memDirs = new Map<string, MemDir>();

  function memoryDirectory(files: Record<string, string>): MemDir {
    const d = new MemDir();
    for (const [name, text] of Object.entries(files)) d.files.set(name, new MemFile(name, text));
    return d;
  }

  // Fetch a URL into the catalog (dev/verify hook). Returns the entry id.
  async function importUrl(url: string): Promise<string | null> {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`importUrl: ${r.status} for ${url}`);
    const blob = await r.blob();
    const name = url.split('/').pop() ?? 'sample.raw';
    const entries = await catalog.addFiles([new File([blob], name)]);
    await ingest(entries);
    await refreshSnapshot();
    return entries[0]?.id ?? null;
  }

  // Dev/verify hooks (contract sections 10 + 11)
  (window as any).__lum = {
    get ready() { return (window as any).__lum_ready === true; },
    loadUrl: async (url: string) => {
      const id = await importUrl(url);
      if (id) await openPhoto(id);
    },
    importUrl: async (url: string) => { await importUrl(url); },
    getState: () => store.get(),
    patch: (p: Partial<EditState>) => store.patch(p),
    command: (name: UiCommand) => runCommand(name),
    setFilm: (id: string | null) => store.patch({ filmStockId: id }),
    setClipWarning: (on: boolean) => { clipWarning = on; requestRender(); },
    histogram: () => histogram,
    exportBlob: async (opts?: Partial<ExportOptions>) => {
      if (handle === null) throw new Error('exportBlob: no image loaded');
      const full: ExportOptions = {
        format: 'png8', quality: 92, maxDim: null, border: null,
        filenameBase: 'photo', ...(opts ?? {}),
      };
      const s = store.get();
      const assets = await prepareOutputAssets(s);
      const { blob } = await runExportToBlob(
        exportDeps(assets), clampMaxDim(full, s, fullDims!),
      );
      return blob;
    },
    /**
     * The same export with the streaming encoder and/or the band renderer
     * disabled, so tools/verify.mjs can compare the four combinations of the
     * two axes on one build. Dev seam only: `exportBlob` above is the shipped
     * path and always takes both.
     */
    exportBlobRaw: async (
      opts: Partial<ExportOptions> & { bands?: boolean; stream?: boolean } = {},
    ) => {
      if (handle === null) throw new Error('exportBlobRaw: no image loaded');
      const { bands = true, stream = true, ...rest } = opts;
      const full: ExportOptions = {
        format: 'png8', quality: 92, maxDim: null, border: null,
        filenameBase: 'photo', ...rest,
      };
      const s = store.get();
      const assets = await prepareOutputAssets(s);
      const deps = exportDeps(assets);
      const base = deps.pipeline;
      const noBands: GpuPipeline = {
        setSource: (p, w, h) => base.setSource(p, w, h),
        render: (st, f, v, o) => base.render(st, f, v, o),
        resize: (w, h, d) => base.resize(w, h, d),
        readHistogram: () => base.readHistogram(),
        maxRenderSize: () => base.maxRenderSize(),
        renderThumbnail: (st, f, w, h, m) => base.renderThumbnail(st, f, w, h, m),
        exportRender: (src, st, f, o) => base.exportRender(src, st, f, o),
        destroy: () => base.destroy(),
      };
      const patched: ExportDeps = {
        ...deps,
        pipeline: bands ? base : noBands,
        encoder: stream ? deps.encoder : undefined,
      };
      const { blob } = await runExportToBlob(patched, clampMaxDim(full, s, fullDims!));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let sum = 2166136261 >>> 0;
      for (let i = 0; i < bytes.length; i++) {
        sum = Math.imul(sum ^ bytes[i], 16777619) >>> 0;
      }
      return { size: bytes.length, digest: sum.toString(16), type: blob.type };
    },
    // Scanned negatives (EditState.scan). `set` is the real application path —
    // exactly what a control surface calls. `forward` and `loadPixels` are
    // dev-only seams used by tools/verify.mjs to push a SYNTHESIZED negative
    // (built with the scan module's own forward model) through that same path.
    scan: {
      get: (): ScanState | null => store.get().scan,
      set: (v: ScanState | null) => store.patch({ scan: v }),
      describe: (): string | null => {
        const s = store.get().scan;
        const a = s ? scanAnalysisFor(s) : null;
        return a ? describeAnalysis(a) : null;
      },
      analysis: (): ScanAnalysis | null => {
        const s = store.get().scan;
        return s ? scanAnalysisFor(s) : null;
      },
      forward: (pixels: number[], w: number, h: number, stockId: string): number[] => {
        const stock = getStock(stockId);
        if (!stock) throw new Error(`scan.forward: unknown stock ${stockId}`);
        return Array.from(forwardScan(Float32Array.from(pixels), w, h, { stock }));
      },
      loadPixels: (pixels: number[], w: number, h: number) => {
        decodedPixels = Float32Array.from(pixels);
        previewDims = { width: w, height: h };
        developedPixels = decodedPixels;
        pipelineSource = decodedPixels;
        scanAnalysis = null;
        scanAnalysisKey = '';
        scanSourceKey = ''; // force the next frame to (re)build the source
        spotSourceKey = '';
        requestRender();
      },
      /**
       * The pixels currently uploaded to the GPU: inverted when the photo is
       * a scan, and retouched when it carries spot records.
       */
      source: (): { width: number; height: number; pixels: number[] } | null => {
        if (pipelineSource === null || previewDims === null) return null;
        if (pipelineSource.length > (1 << 20)) {
          throw new Error('scan.source: buffer too large to serialize');
        }
        return {
          width: previewDims.width, height: previewDims.height,
          pixels: Array.from(pipelineSource),
        };
      },
    },
    // The printing room (docs/darkroom.md). `patch` already reaches masks,
    // paper and spots — these are the seams a harness cannot reach otherwise:
    // the automatic source patch runs against the pixels the integration layer
    // hands the spot module, and the tool mode is the shell's, not a second
    // copy of it.
    spots: {
      /** The automatic source patch for a mark, through the registered host. */
      suggest: (spot: SpotRecord): { sx: number; sy: number } | null => {
        if (developedPixels === null || previewDims === null) return null;
        return suggestSource(
          developedPixels, previewDims.width, previewDims.height, spot,
          { others: store.get().spots.filter((o) => o.id !== spot.id) },
        );
      },
    },
    // The tool mode the render path actually sees. Switching tools is the
    // shell's job (it also enters/leaves the crop and spotting overlays), so
    // the setter lives on window.__lum_ui, not here.
    tool: { get: (): ToolMode => tool },
    library: {
      list: () => snapshot,
      rate: (id: string, rating: Rating) => libraryHooks.rate(id, rating),
      setFlag: (id: string, flag: Flag) => libraryHooks.setFlag(id, flag),
      openPhoto: (id: string) => libraryHooks.openPhoto(id),
      setView: (v: AppViewV5) => libraryHooks.setView(v),
      setSort: (key: SortKey, desc: boolean) => libraryHooks.setSort(key, desc),
      setFilter: (f: Partial<LibraryFilter>) => libraryHooks.setFilter(f),
      // Dev-only extensions used by tools/verify.mjs:
      view: () => appView,
      currentId: () => currentId,
      thumbInfo: (id: string) => thumbStats.get(id) ?? null,
      openStats: () => openStats,
      facets: () => libraryHooks.facets(),
      /**
       * Seed `n` synthetic catalog entries with real thumbnails, so the grid
       * can be measured at a scale nobody wants to import by hand. Dev seam:
       * it goes through CatalogStore.addFiles and setThumbnail, the same two
       * calls an import makes, so what is measured is the shipped grid over
       * shipped records.
       */
      seed: async (n: number): Promise<number> => {
        const total = Math.max(0, Math.min(20000, Math.round(n)));
        if (total === 0) return 0;
        // One tiny JPEG, reused: the grid's cost is cards and object URLs, not
        // distinct pixels, and 10 000 distinct encodes would dominate the run.
        const c = document.createElement('canvas');
        c.width = 192;
        c.height = 128;
        const ctx = c.getContext('2d')!;
        ctx.fillStyle = '#4a5a6a';
        ctx.fillRect(0, 0, 192, 128);
        const thumb: Blob = await new Promise((res) => {
          c.toBlob((b) => res(b!), 'image/jpeg', 0.7);
        });
        const CHUNK = 500;
        let made = 0;
        for (let i = 0; i < total; i += CHUNK) {
          const files: File[] = [];
          for (let k = 0; k < Math.min(CHUNK, total - i); k++) {
            const idx = i + k;
            files.push(new File(
              [new Uint8Array([idx & 255, (idx >> 8) & 255, 0, 0])],
              `seed-${String(idx).padStart(5, '0')}.cr2`,
            ));
          }
          const entries = await catalog.addFiles(files);
          for (const e of entries) {
            await catalog.setThumbnail(e.id, thumb);
            await catalog.update(e.id, { width: 6000, height: 4000 });
          }
          made += entries.length;
        }
        await refreshSnapshot();
        return made;
      },
    },
    // Smart albums and sidecars (docs/catalog.md section 6, product.md
    // finding 1). Every entry delegates to the LibraryHooks the UI drives.
    albums: {
      list: () => albums,
      save: (name: string) => libraryHooks.saveSmartAlbum(name),
      rename: (id: string, name: string) => libraryHooks.renameSmartAlbum(id, name),
      remove: (id: string) => libraryHooks.deleteSmartAlbum(id),
      activate: (id: string) => libraryHooks.activateSmartAlbum(id),
    },
    sidecar: {
      mode: () => libraryHooks.sidecarMode(),
      setMode: (m: SidecarMode) => libraryHooks.setSidecarMode(m),
      write: () => libraryHooks.writeSidecars(),
      rebuild: () => libraryHooks.importFolderWithSidecars(),
      /**
       * The same rebuild, given the folder instead of picking it. This is the
       * ONE step a headless browser cannot take (`showDirectoryPicker` does
       * not exist there); everything after it is the shipped path, entered at
       * the same function `importFolderWithSidecars` calls.
       */
      rebuildFromMemoryDir: async (): Promise<SidecarRebuildSummary | null> => {
        const dir = await sourceDirectory(catalog.activeCatalogId());
        return dir === null ? null : rebuildFromDirectory(dir);
      },
      /**
       * Dev seam: install an in-memory directory that quacks like a
       * FileSystemDirectoryHandle for the active catalog, and hand back a
       * reader over the files that end up in it.
       *
       * Headless Chrome has no directory picker, so without this the "write a
       * sidecar, delete the catalog, rebuild it from the folder" path cannot
       * be exercised end to end. The DIRECTORY is synthetic; everything that
       * runs against it — the format, the conflict rule, the rebuild, the real
       * catalog store — is the shipped code.
       */
      useMemoryDir: async (files: Record<string, string> = {}): Promise<string[]> => {
        const dir = memoryDirectory(files);
        const id = catalog.activeCatalogId();
        dirCache.set(id, dir as unknown as DirHandleLike);
        memDirs.set(id, dir);
        return dir.names();
      },
      files: (): Record<string, string> => {
        const d = memDirs.get(catalog.activeCatalogId());
        return d ? d.dump() : {};
      },
      /**
       * Run both debounced writes now (the harness cannot wait them out): the
       * develop state has to reach the catalog before the sidecar that mirrors
       * it can be written, which is the same order `flushEdits` establishes.
       */
      flush: async (): Promise<void> => {
        await flushEdits();
        if (sidecarTimer !== null) {
          clearTimeout(sidecarTimer);
          sidecarTimer = null;
        }
        await flushSidecars();
      },
    },
    // Catalog surface for tools/verify.mjs (v0.5). Every entry delegates to
    // the same LibraryHooks the UI drives, so the harness exercises the
    // shipped path rather than a parallel one.
    catalog: {
      list: () => catalogList,
      activeId: () => catalog.activeCatalogId(),
      create: (name: string) => libraryHooks.createCatalog(name),
      rename: (id: string, name: string) => libraryHooks.renameCatalog(id, name),
      duplicate: (id: string, name: string, withEdits: boolean) =>
        libraryHooks.duplicateCatalog(id, name, withEdits),
      remove: (id: string) => libraryHooks.deleteCatalog(id),
      setActive: (id: string) => libraryHooks.setActiveCatalog(id),
      move: (ids: string[], to: string, copy: boolean) =>
        libraryHooks.movePhotos(ids, to, copy),
      storage: () => libraryHooks.storageStatus(),
      migration: () => catalog.internals.migration(),
      /** Export a bundle as base64 instead of triggering a download. */
      exportBundleBase64: async (id: string, opts: BundleOptions): Promise<string> => {
        await flushEdits();
        const blob = await catalog.exportBundle(id, opts);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        return btoa(s);
      },
      importBundleBase64: async (b64: string): Promise<ImportBundleResult> => {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const r = await catalog.importBundle(bytes);
        await refreshStyles();
        await refreshSnapshot();
        return r;
      },
    },
    selection: {
      get: () => selection,
      set: (ids: string[]) => libraryHooks.setSelection(ids),
      rate: (ids: string[], rating: Rating) => libraryHooks.rateMany(ids, rating),
      flag: (ids: string[], flag: Flag) => libraryHooks.flagMany(ids, flag),
      label: (ids: string[], label: ColorLabel) => libraryHooks.labelMany(ids, label),
      copySettings: () => libraryHooks.copySettings(),
      pasteSettings: (ids: string[], scope: PasteScope) =>
        libraryHooks.pasteSettings(ids, scope),
      cancelBatchExport: () => { batchAbort?.abort(); },
      /**
       * Run the real batch export with its files diverted instead of saved.
       * `cancelAfter` (0 = never) aborts once that many photos are done, which
       * is the cancel of docs/catalog.md section 5 exercised end to end.
       */
      batchExportBlobs: async (
        ids: string[], opts: ExportOptions, cancelAfter = 0,
      ): Promise<{ name: string; size: number; type: string }[]> => {
        const out: { name: string; size: number; type: string }[] = [];
        const ac = new AbortController();
        batchSink = (name, blob) => { out.push({ name, size: blob.size, type: blob.type }); };
        try {
          await batchExport(ids, opts, (done) => {
            if (cancelAfter > 0 && done >= cancelAfter) ac.abort();
          }, ac.signal);
        } finally {
          batchSink = null;
        }
        return out;
      },
    },
    versions: {
      createVariant: (id: string, fromDefault: boolean) =>
        libraryHooks.createVariant(id, fromDefault),
      snapshots: () => openSnapshots,
      saveSnapshot: (name: string) => libraryHooks.saveSnapshot(name),
      applySnapshot: (sid: string) => libraryHooks.applySnapshot(sid),
      deleteSnapshot: (sid: string) => libraryHooks.deleteSnapshot(sid),
    },
    styles: {
      list: () => allStyles(),
      save: (name: string) => saveStyle(name),
      apply: (id: string) => applyStyle(id),
      remove: (id: string) => deleteStyle(id),
      exportJson: () => JSON.stringify(userStyles, null, 2),
      importJson: (json: string) => importStyles(json),
    },
    /** Render a contact sheet and hand the first sheet back as a data URL. */
    contactSheetBlob: async (
      ids: string[], opts: ContactSheetOptions,
    ): Promise<{ width: number; height: number; dataUrl: string }> => {
      const lay = sheetLayout(opts);
      const captured: Blob[] = [];
      // contactSheet() saves its sheets; for the harness the sink diverts the
      // very same code path instead of duplicating the renderer.
      sheetSink = (b: Blob) => { captured.push(b); };
      try {
        await contactSheet(ids, opts);
      } finally {
        sheetSink = null;
      }
      if (captured.length === 0) throw new Error('contact sheet produced nothing');
      const buf = new Uint8Array(await captured[0].arrayBuffer());
      let s = '';
      for (let i = 0; i < buf.length; i += 0x8000) {
        s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      }
      return {
        width: lay.width, height: lay.height,
        dataUrl: `data:${captured[0].type};base64,${btoa(s)}`,
      };
    },
  };

  // Initial view sync happens through the library listeners registered by the
  // UI during buildUi; emit once so the UI settles on the boot view.
  emitLibrary();
}

boot().catch((e) => {
  console.error(e);
  document.body.innerHTML = `<pre style="color:#d05548;padding:2em">${String(e?.stack ?? e)}</pre>`;
});
