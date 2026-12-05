# lumiere — frozen contracts (v0.1.0)

These interfaces are authoritative. Module agents implement AGAINST them and do not
change them. Mismatches found during integration are fixed on the importer's side.
`web/src/types.ts` is the TypeScript source of truth and mirrors this document.

## 1. Directory ownership

Each module owns exactly its directory. No module edits another module's files,
`web/src/types.ts`, `web/src/styles/tokens.css`, or this document.

## 2. rawcore WASM API (crates/rawcore, wasm-bindgen, --target web)

All pixel buffers are RGBA interleaved, straight alpha (A=1), **linear Rec.2020
(D65)**, as-shot white balance already applied. Handles are opaque u32.

```rust
#[wasm_bindgen] pub fn decode_raw(data: &[u8]) -> Result<u32, JsError>; // handle
#[wasm_bindgen] pub fn image_width(h: u32) -> u32;                       // full-res W (after EXIF orientation)
#[wasm_bindgen] pub fn image_height(h: u32) -> u32;
#[wasm_bindgen] pub fn image_meta_json(h: u32) -> String;
// meta JSON: { "camera_make": str, "camera_model": str, "iso": u32|null,
//   "exposure_time_s": f64|null, "f_number": f64|null, "focal_mm": f64|null,
//   "lens": str|null }  — EXIF orientation is BAKED INTO the pixels, not reported.
#[wasm_bindgen] pub fn preview_width(h: u32, max_dim: u32) -> u32;
#[wasm_bindgen] pub fn preview_height(h: u32, max_dim: u32) -> u32;
#[wasm_bindgen] pub fn get_preview_rgba_f32(h: u32, max_dim: u32) -> Vec<f32>; // box-filtered
#[wasm_bindgen] pub fn get_full_rgba_f32(h: u32) -> Vec<f32>;
// Zero-copy access (v0.1.1): byte offset into wasm linear memory of the full-res
// f32 RGBA buffer, and its length in f32 elements. JS constructs a Float32Array
// view over wasm memory; the view is INVALID after any wasm call that may
// allocate (memory growth detaches it) — consume (GPU upload) or copy immediately.
#[wasm_bindgen] pub fn full_pixels_ptr(h: u32) -> u32;  // 0 for unknown handle
#[wasm_bindgen] pub fn full_pixels_len(h: u32) -> u32;
// v0.3 fast-thumbnail path: extract the LARGEST embedded preview JPEG from a RAW
// without a full decode (TIFF/EXIF IFD previews, CR3 PRVW box, DNG PreviewIFD).
// Empty Vec if the file has none (caller falls back to a full decode).
#[wasm_bindgen] pub fn extract_preview_jpeg(data: &[u8]) -> Vec<u8>;
// image_meta_json additionally reports "captured_at" (EXIF DateTimeOriginal,
// ISO 8601 string or null); extract_meta_json(data) returns the same meta from
// header parsing alone (no full decode) for library scanning.
#[wasm_bindgen] pub fn extract_meta_json(data: &[u8]) -> String;
#[wasm_bindgen] pub fn free_image(h: u32);
// Encoders (input is display-referred sRGB-encoded RGBA from the GPU export render):
#[wasm_bindgen] pub fn encode_image8(format: &str, rgba: &[u8], w: u32, hgt: u32, quality: u8) -> Result<Vec<u8>, JsError>;  // "jpeg" | "png8"
#[wasm_bindgen] pub fn encode_image16(format: &str, rgba: &[u16], w: u32, hgt: u32) -> Result<Vec<u8>, JsError>;             // "png16" | "tiff16"

// v0.5 .lumiere bundle codec (docs/catalog.md section 3). A hand-written
// STORED-entry (uncompressed) ZIP writer and reader — no zip crate, no deflate,
// so the archive streams and the reader can be as strict as untrusted input
// demands. Sessions are opaque u32, one per archive.
// Write: bundle_begin -> bundle_add* -> bundle_size (bytes so far, for
// progress) -> bundle_finish (consumes the session, moves the buffer out) or
// bundle_abort. Read: bundle_open (parses and validates the central directory)
// -> bundle_entry_names / bundle_read -> bundle_close.
// Reader guarantees: every offset and length read from the archive is
// bounds-checked before use; every entry is CRC-32 verified on read; absolute
// names, "..", backslashes, control characters, duplicate names, compressed
// entries and local/central name mismatches are refused with a message.
// ZIP64 is written when needed (>65535 entries, or a size/offset over 4 GB)
// and understood on read.
#[wasm_bindgen] pub fn bundle_begin() -> u32;
#[wasm_bindgen] pub fn bundle_add(session: u32, name: &str, data: &[u8]) -> Result<(), JsError>;
#[wasm_bindgen] pub fn bundle_size(session: u32) -> Result<u32, JsError>;
#[wasm_bindgen] pub fn bundle_finish(session: u32) -> Result<Vec<u8>, JsError>;
#[wasm_bindgen] pub fn bundle_abort(session: u32);
#[wasm_bindgen] pub fn bundle_open(data: &[u8]) -> Result<u32, JsError>;
#[wasm_bindgen] pub fn bundle_entry_names(session: u32) -> Result<String, JsError>; // JSON string[]
#[wasm_bindgen] pub fn bundle_read(session: u32, name: &str) -> Result<Vec<u8>, JsError>;
#[wasm_bindgen] pub fn bundle_close(session: u32);
```

### Streaming encoders and chunked bundles (v0.7, docs/export-scaling.md)

Both file-size ceilings are gone. `encode_image8/16` remain, as one-shot
wrappers over a session.

```rust
// Streaming encode. One session at a time; the format fixes the bit depth
// (png8/jpeg = 8, png16/tiff16 = 16), so there is no bit_depth argument and no
// second source of truth. Rows are pushed top-down and must be full width.
// TIFF-16 emits the whole IFD up front (every strip offset follows from the
// dimensions), so it is forward-only and drainable; PNG streams scanlines;
// JPEG accumulates the frame because baseline JPEG interleaves MCU rows.
// `encode_drain` moves finished bytes OUT mid-encode, so wasm holds one band
// and one 4 MiB chunk instead of the whole file. `encode_finish` returns the
// REMAINING tail when the caller has been draining (the whole file when it has
// not): the artifact is every drained buffer in order, then the finish result.
#[wasm_bindgen] pub fn encode_begin(format: &str, w: u32, h: u32, quality: u8) -> Result<u32, JsError>;
#[wasm_bindgen] pub fn encode_rows8(session: u32, rows: &[u8]) -> Result<(), JsError>;
#[wasm_bindgen] pub fn encode_rows16(session: u32, rows: &[u16]) -> Result<(), JsError>;
#[wasm_bindgen] pub fn encode_drain(session: u32, max_bytes: u32) -> Result<Vec<u8>, JsError>;
#[wasm_bindgen] pub fn encode_finish(session: u32) -> Result<Vec<u8>, JsError>;
#[wasm_bindgen] pub fn encode_abort(session: u32);
#[wasm_bindgen] pub fn encode_rows_written(session: u32) -> u32;
#[wasm_bindgen] pub fn encode_bytes_written(session: u32) -> f64;

// Chunked bundle writing: offsets stay absolute, so draining does not change
// one byte of the archive. `bundle_size` now saturates at u32::MAX instead of
// truncating past 4 GB; `bundle_total_bytes` is the exact count for progress.
#[wasm_bindgen] pub fn bundle_drain(session: u32, max_bytes: u32) -> Result<Vec<u8>, JsError>;
#[wasm_bindgen] pub fn bundle_total_bytes(session: u32) -> Result<f64, JsError>;

// Range-reading an archive that never enters wasm whole: a pull parser that
// NAMES the byte range it needs (tail, central directory, batched local
// headers); JS feeds it from a File/Blob and slices entry payloads out of the
// file itself. Every read is bounds-checked against what was actually fed, a
// feed must match the requested range exactly, the central directory is capped
// at 64 MiB, and every offset and size is checked against the real file length
// before use. Entry payloads are CRC-32 verified.
#[wasm_bindgen] pub fn bundle_open_size(total_len: f64) -> Result<u32, JsError>;
#[wasm_bindgen] pub fn bundle_need(session: u32) -> Result<String, JsError>;   // JSON {offset,len} | null
#[wasm_bindgen] pub fn bundle_feed(session: u32, offset: f64, bytes: &[u8]) -> Result<(), JsError>;
#[wasm_bindgen] pub fn bundle_entry_range(session: u32, name: &str) -> Result<String, JsError>;
#[wasm_bindgen] pub fn bundle_verify(session: u32, name: &str, bytes: &[u8]) -> Result<(), JsError>;
#[wasm_bindgen] pub fn bundle_open_sessions() -> u32;
```

Deviation from docs/export-scaling.md worth knowing: TIFF `RowsPerStrip` is
fixed at roughly 256 KiB of rows, not "one strip per band". That is what makes
the file independent of how the caller cut its render up — banded and one-shot
output are byte-identical — and it keeps the strip buffer smaller than a band.

Build: `crates/rawcore/build.sh` → `cargo build --release --target wasm32-unknown-unknown`
then `wasm-bindgen --target web --out-dir web/src/wasm --out-name rawcore`.
wasm-bindgen crate is pinned `=0.2.122` to match the installed CLI.

## 3. EditState (owned by state module, consumed by everyone)

See `web/src/types.ts` for the exact interface `EditState` with defaults in
`DEFAULT_EDIT_STATE`. Units are binding:

- `exposureEv` stops (−5..+5); `tempK` Kelvin (2000..12000, default = 6500 meaning
  "no delta from as-shot"); `tint` −150..+150 (+ = magenta); contrast/highlights/
  shadows/whites/blacks/vibrance/saturation/vignette* are −100..+100 UI units.
- `rotateDeg` −45..+45 free rotation (clockwise positive); `orient` 0|90|180|270 on
  top of the already-baked EXIF orientation; `crop` normalized 0..1 in the rotated
  frame, null = full frame.
- `grainAmount` 0..2 (1 = faithful to stock); `grainSizeUm` µm on film, null = stock
  default; `halation` 0..2 multiplier; `expiryYears` 0..30; `filmStrength` 0..1.

**`scan: ScanState | null` (v0.4, docs/product.md finding 8).** `null` means "this
is not a scan" and the decoded pixels reach the pipeline untouched — every digital
capture. When it is set, the integration layer inverts the decoded source through
the named stock's characteristic curves BEFORE `GpuPipeline.setSource`, at preview
and at export resolution alike, and the rest of the develop chain runs unchanged.
Units: `exposureEv` −8..+8 print-exposure stops, `contrast` −100..+100 printing
grade, `baseRect` normalized 0..1 in the unrotated frame (null = measure the base
from the frame edge), `sourceType` `'camera' | 'flatbed'`, `stockId` a FilmStock id
or null for the generic C-41 / B&W curves, `monochrome` null = decided by the
stock's type.

Like geometry and the grain seed, `scan` describes one particular piece of film
rather than a look: a **style never carries it** (main.ts nulls it on save and
preserves the photograph's own on apply), a **paste never carries it** (nor
`grainSeed`), and a **snapshot always does** — a snapshot is a complete state of
one photograph, geometry and inversion included.

## 4. GPU module (web/src/gpu) — entry point

```ts
// web/src/gpu/index.ts
export function createPipeline(canvas: HTMLCanvasElement): GpuPipeline; // throws Error if no WebGL2 / EXT_color_buffer_float
```
`GpuPipeline` interface is in types.ts. Key semantics:
- `setSource(pixels, w, h)` uploads the preview (linear Rec.2020 RGBA f32, RGBA32F texture).
- `render(state, film, view, opts)` draws the full chain into the canvas.
  `opts.showUncropped` (crop tool active): render the whole rotated frame; UI draws
  the crop overlay in DOM. Otherwise crop is applied.
- `view = { zoom: number (1 = fit), panX, panY (px at canvas dpr) }`.
- `readHistogram()` → 256-bin Uint32Arrays r/g/b/luma of the **displayed** image,
  computed from a 256×256 downsampled readback of the last render.
- `exportRender(source, state, film, opts)` runs the identical chain at arbitrary
  resolution offscreen and returns sRGB-encoded RGBA (8 or 16 bit). Crop/rotation
  applied. Caller guarantees w,h ≤ `maxRenderSize()`.
- Pass graph and color math per docs/architecture.md. All intermediate FBOs RGBA16F.
- Grain/halation/film uniforms come from the `FilmRuntime` object (below); when
  `film === null` the film block is bypassed (clean digital).

## 5. Film module (web/src/film) — entry point

```ts
// web/src/film/index.ts
export const FILM_STOCKS: FilmStock[];              // ≥ 14 stocks, ids stable
export function getStock(id: string): FilmStock | undefined;
export function buildFilmRuntime(stock: FilmStock, state: EditState,
    imageW: number, imageH: number): FilmRuntime;   // pure function, cheap (<1 ms)
// v0.2 (docs/chemistry.md):
export const DEVELOPERS: DeveloperProfile[];        // all DeveloperId entries
export function getDeveloper(id: string): DeveloperProfile | undefined;
export function developmentTimeLabel(stock: FilmStock, p: ProcessState): string;
// e.g. "9:45 @ 20 °C" — the computed equivalent dev time shown by the UI
```
`FilmRuntime` (types.ts): 256-wide f32 RGB LUT mapping logE −4..+4 (relative to
middle grey) → **linear positive** 0..~1.2 (inversion for negatives already done at
build time), plus `dyeMatrix` (9), `baseTint` (3), `grainSigmaLut` (256 f32, grain
σ in linear-positive domain as a function of the LUT index), `grainSizePx`,
`halationStrength`, `bwWeights` (null for color). Expiry and filmStrength are baked
into the LUTs/params at build time; the shader never sees expiry.

Required stocks (exact `id`s): kodak-portra-400, kodak-portra-160, kodak-ektar-100,
kodak-gold-200, kodak-kodachrome-64, kodak-ektachrome-e100, kodak-tri-x-400,
kodak-tmax-3200, fuji-velvia-50, fuji-provia-100f, fuji-superia-400, fuji-acros-100,
ilford-hp5-400, ilford-fp4-125, ilford-pan-f-50, ilford-delta-3200, cinestill-800t.

## 6. UI module (web/src/ui) — entry point

```ts
// web/src/ui/index.ts
export function buildUi(root: HTMLElement, hooks: UiHooks): UiController;
```
`UiHooks` / `UiController` in types.ts. UI is pure view: reads state via
`hooks.getState()` + `hooks.subscribe(cb)`, mutates only via `hooks.patch(partial)`
/ `hooks.command(name)`. It owns the DOM layout (left film/preset rail, center
canvas stage, right control panels, top bar), the crop-tool overlay, histogram
canvas drawing (data via `hooks.getHistogram()`), clipping-warning toggle, before/
after (hold **\\** key or button → `hooks.setBypass(true/false)`), zoom/pan gestures
on the stage, drag-and-drop + file-picker opening (`hooks.openFiles(FileList)`),
export dialog (`hooks.export(opts)`), preset save/apply/delete via hooks.
CSS: use tokens from `web/src/styles/tokens.css`; every class prefixed `lui-`.
The stage canvas element is created by the UI and returned as
`controller.stageCanvas` for main.ts to hand to the GPU module.

## 7. State module (web/src/state) — entry point

```ts
// web/src/state/index.ts
export function createStore(): Store;
```
`Store` (types.ts): `get()`, `patch(partial, opts?)` (coalesces slider drags into
one undo step via `opts.mergeKey`), `subscribe(cb)`, `undo()`, `redo()`, `reset()`,
presets: `listPresets()`, `savePreset(name)`, `applyPreset(id)`, `deletePreset(id)`,
`exportPresetsJson()`, `importPresetsJson(json)`. Persistence: localStorage key
`photolab.presets.v1` (the pre-rename key, still read once and carried over). Built-in presets ship here (≥ 6 curated looks incl. two B&W).
UiHooks exposes `importPresetsJson`/`exportPresetsJson` (v0.1.1) so the UI never
parses preset JSON itself — all untrusted preset data is validated by the store.

## 8. Export module (web/src/export) — entry point

```ts
// web/src/export/index.ts
export async function runExport(deps: ExportDeps, opts: ExportOptions): Promise<void>; // triggers browser download
```
`ExportDeps` = { rawcore glue, pipeline, store, film runtime builder } (types.ts).
Border/framing: border is added AROUND the crop (output grows), uniform width
`border.sizePct` of the long edge, color hex. Resize: long edge ≤ `maxDim` (Lanczos
not required; GPU linear downsample acceptable at v0.1). Filenames:
`<base>-<stockId|clean>.<ext>`.

## 9. Design tokens (frozen: web/src/styles/tokens.css)

Near-black greyscale UI, one amber "safelight" accent. Modules use the CSS custom
properties, never literal colors. Class prefixes: gpu none (no DOM), ui `lui-`.

## 10. Dev/verify hooks (main.ts exposes, tools/ consumes)

Every hook delegates to the shipped path — the same `LibraryHooks`, store and
export functions the UI drives — so the harness measures the application rather
than a parallel implementation. `window.__lum`:

```ts
{
  ready: boolean,                       // mirrors window.__lum_ready
  loadUrl(url), importUrl(url),         // fetch into the active catalog
  getState(), patch(partial), command(UiCommand), setFilm(id|null),
  setClipWarning(on), histogram(),
  exportBlob(opts?): Promise<Blob>,     // the real render+encode path
  exportBlobRaw(opts & { bands?, stream? }): Promise<{ size, digest, type }>,
  scan: { get, set, describe, analysis, forward, loadPixels, source },
  library: { list, rate, setFlag, openPhoto, setView, setSort, setFilter,
             view, currentId, thumbInfo(id), openStats(), facets(), seed(n) },
  albums: { list, save(name), rename, remove, activate },
  sidecar: { mode, setMode, write, rebuild, rebuildFromMemoryDir,
             useMemoryDir(files), files(), flush() },
  catalog: { list, activeId, create, rename, duplicate, remove, setActive,
             move, storage, migration,
             exportBundleBase64(id, opts), importBundleBase64(b64) },
  selection: { get, set, rate, flag, label, copySettings, pasteSettings,
               batchExportBlobs(ids, opts, cancelAfter), cancelBatchExport },
  versions: { createVariant, snapshots, saveSnapshot, applySnapshot,
              deleteSnapshot },
  styles: { list, save, apply, remove, exportJson, importJson },
  contactSheetBlob(ids, opts): Promise<{ width, height, dataUrl }>,
}
```

`scan.forward` / `scan.loadPixels` are the only seams that inject data: they push
a negative SYNTHESIZED by the scan module's own forward model through the real
`EditState.scan` path, so the inversion is verified against a scene whose true
exposure is known. `batchExportBlobs` and `contactSheetBlob` divert the finished
blobs instead of saving them; the code that produced them is the shipped code,
including the cancel that stops between photographs.

Four v0.7 seams, each of them the ONE step a headless browser cannot take,
with the shipped code on both sides of it:

- `exportBlobRaw` runs the real export with the band renderer and/or the
  streaming encoder switched off, so one build can compare all four
  combinations byte for byte instead of trusting that they agree.
- `sidecar.useMemoryDir` installs an in-memory folder that quacks like a
  `FileSystemDirectoryHandle`, and `sidecar.rebuildFromMemoryDir` enters the
  rebuild at the same function the directory picker hands off to. The format,
  the conflict rule, the rebuild and the catalog are the shipped code; only the
  directory is synthetic. `sidecar.flush()` runs both debounced writes now (the
  develop state first, then the sidecar mirroring it).
- `library.seed(n)` writes n synthetic entries through `addFiles` +
  `setThumbnail` — the same two calls an import makes — so the grid can be
  measured at ten thousand photographs.
- `scan.loadPixels` doubles as the way a SYNTHESIZED frame with a known ground
  truth (a straight line pre-bent by the lens model, a step edge, a noisy flat
  field) reaches the shipped develop chain. No camera RAW has a ground truth.

`window.__lum_ui = { cull }` (set by ui/index.ts) hands tools/bench.mjs the cull
view the shell mounted — the one the F key reaches — so photo-to-photo in cull
mode is measured on the shipped instance, not a second mount.

`__lum.library.openStats()` reports the last develop switch as
`{ bytesMs, decodeMs, previewMs, uploadMs, totalMs, width, height, name }`, and
`__lum.library.thumbInfo(id)` reports `{ ms, source: 'preview' | 'decode' }` per
import: a budget nobody can attribute is a budget nobody can fix
(docs/product.md finding 2).

v0.2: EditState carries `process` (ProcessState) and FilmRuntime carries
adjacency/silver fields; the chemistry model itself is specified in
docs/chemistry.md, which is contract-level for the film/gpu/ui modules.

**Harnesses.** `tools/verify.mjs` (build → serve dist + samples → headless Chrome
over CDP 9377) asserts on rendered pixels, decoded exports and real IndexedDB
state; `tools/bench.mjs` (CDP 9378) measures the five budgets of docs/product.md
finding 2 and exits non-zero on a miss. Neither may bind port 5199.

## 11. Library / catalog module (web/src/library, v0.5)

```ts
// web/src/library/index.ts
export function createCatalog(): CatalogStore;   // IndexedDB db "lumiere.v1"
export function setBundleCodec(codec): void;     // ZIP codec seam (see below)
export async function makeThumbnail(                 // 512 px JPEG blob
  previewJpeg: Uint8Array | null,
  fallbackRgba: { pixels: Float32Array; width: number; height: number } | null,
): Promise<Blob | null>;
export function exportStylesJson(store): Promise<string>;
export function importStylesJson(store, json): Promise<number>;
```

**One database.** `lumiere.v1` holds `catalogs` / `photos` / `thumbs` /
`handles` / `styles` / `settings` (docs/catalog.md section 1). Everything the
photographer owns lives there: photographs, edits, snapshots, keywords, labels,
styles, the active catalog and the persistence request. Preset JSON survives only
as interchange (`UiHooks.importPresetsJson` / `exportPresetsJson`, validated by
the catalog's own sanitizer before anything reaches a GPU uniform); main.ts saves
and applies styles through `CatalogStore.listStyles/saveStyle/deleteStyle` and
never through the develop store's own list, whose built-ins are code rather than
user data. Two localStorage keys remain and neither holds user work: the UI's
Basic/Full disclosure preference (`ui/help.ts`) and the `lumiere.debug` flag.
The develop store (`web/src/state`) still carries its v0.1 localStorage preset
code; nothing in the shipped path writes it, which `tools/verify.mjs` asserts by
reading the key back after saving a style.

**Migration is lossless, verified and idempotent.** On first open the store reads
`photolab.catalog.v1`, `photolab.v2` and the `photolab.presets.v1` localStorage key strictly
read-only, writes them into v2 under the default catalog, and then re-reads
everything in fresh transactions to compare row-for-row (full-record JSON per
photo, thumbnail byte size and MIME, handle keys, style JSON). Only a clean
comparison writes the `migration.v1` marker, and the marker is written last; any
mismatch rolls back exactly the rows the migration wrote — never anything it
found — and the next open retries from the untouched v1 data. **Deviation from
docs/catalog.md section 1:** the v1 database and the localStorage key are NOT
deleted afterwards. A copy whose source has been deleted cannot be recovered if
v2 later proves wrong; removing them belongs behind an explicit user action once
v2 has been used successfully.

**Thumbnails.** JPEG blobs, long edge 512 px, in `thumbs`. The import path takes
them from the RAW's largest embedded preview (`extract_preview_jpeg`, header
parsing only, no full decode) and falls back to a 512 px full decode only when a
file carries none — measured 200/200 from the preview path over a 200-RAW import,
median 110 ms per photograph. A variant is given a copy of its parent's
thumbnail, so it can never be orphaned by deleting the parent. Cull mode renders
from this blob and nothing else, which is what makes it a frame-time view.

**Source bytes are never stored.** Persisted `FileSystemFileHandle`s (with
permission re-request on read) or session-only `File` references provide them; a
failed read marks the entry `offline` and a successful one clears the flag.
`remove` and `deleteCatalog` delete catalog records only — no source file is ever
touched, and the delete confirmation says so.

**Variants and snapshots.** A variant duplicates the entry over the same source
with no pixel copy, but gets its own `handles` row (a structured clone of the same
handle) so the group survives; deleting a parent promotes the eldest remaining
variant and re-points its siblings rather than cascading. Move/copy between
catalogs expands to the whole variant group. Snapshots are named `EditState`s
inside the photo record.

**Bundles.** `exportBundle` / `importBundle` / `relink` delegate to
`web/src/bundle` (§2's ZIP codec, imported lazily so opening the app never pays
for it) over a `BundleDeps` adapter built from the store. Import re-mints every
photo id, remaps `variantOf` and the cover, re-mints colliding style ids,
normalizes every untrusted value against the contract ranges, refuses a newer
`schemaVersion` before creating anything, and deletes the freshly created catalog
if any step throws — an existing catalog is never touched by a failed import.
Without `originals/` the photographs import **offline**, and `relink` re-attaches
them against a chosen directory by filename + size (falling back to a unique
filename match when the recorded size is unknown). `ImportBundleResult.photos`
counts what was actually written, not what the manifest claimed.

**App views** (`AppViewV5`): `library` (grid, multi-select, selection toolbar,
catalog switcher and manager), `develop` (editor, filmstrip, versions popover)
and `cull` (full-screen, keyboard-only, straight off the thumbnail, with a
1:1 focus loupe). Keyboard: 1-5 stars, 0 clears, P pick, X reject, U unflag,
G library, D/E develop, F cull, arrows navigate (develop persists edits before
switching); in cull, J/K also move, Z/F loupe, C compare, Enter develops,
Escape peels one layer at a time. The cull loupe reads pixels through an
optional host main.ts supplies (`embeddedPreview` / `fullPreview`); without it
the view magnifies the thumbnail and states the true magnification rather than
claiming a 1:1 it did not decode.

**Seams that are not in types.ts** (integration knowledge, not contract):
`setBundleCodec(codec)` installs the ZIP codec (auto-wired from the rawcore wasm
module; the entry point a native build would use), and `store.internals.migration()`
returns the `MigrationReport` the harness asserts on. `CatalogStore.exportBundle`
returns a `Blob` while `web/src/bundle` returns `Uint8Array`; the store wraps it.
Relink needs a source size, which the store persists internally as `sizeBytes`
even though `PhotoEntry` does not expose it.

The interface remains the Tauri seam: a native build replaces `createCatalog`
only.

## 13. The printing room (v0.6, docs/darkroom.md)

Three additions to `EditState`, all of them work done on ONE photograph rather
than a look:

- **`masks: LocalAdjustment[]`** — dodging and burning. Each entry pairs a
  `MaskShape` (radial, linear, brush, luminosity) with a `LocalAdjust`, an
  `amount`, an `inverted` flag and a `MaskCombine` mode; they apply in array
  order. Exposure is in **stops**, because a dodge under an enlarger is timed
  in stops. Coordinates are normalized in the CROPPED frame. The gpu module
  reads `state.masks` directly (up to `MASK_LIMIT` = 8, rendered into one atlas
  and applied in a single pass); `web/src/masks` owns the rasterization maths
  and is pure and node-testable.
- **`paper: PaperState | null`** — the print. `null` keeps the film module's
  built-in idealized paper, which is what every photograph edited before v0.6
  has. Grade is the Ilford Multigrade scale in half steps, `exposureEv` is
  print exposure in stops, and toning is a density-dependent hue shift applied
  to the print curve with an optional second toner above `split`. Slide stocks
  ignore it: a transparency is already a positive and is never printed through
  paper. Everything bakes into the film module's existing LUT, so there is no
  per-frame cost and no shader involvement.
- **`spots: SpotRecord[]`** — dust and scratch retouching, normalized in the
  UNROTATED frame so a record survives re-cropping. `web/src/spot` applies them
  on the CPU to the decoded pixels before `GpuPipeline.setSource`, and again at
  export resolution, so preview and export agree. `heal` matches the
  surrounding low-frequency gradient with a membrane solve; `clone` copies flat.

**What travels where** (enforced in `web/src/state` `NON_LOOK_KEYS`, in the
paste scope, and in the catalog's validator):

| | style / preset | paste | snapshot | catalog entry |
|---|---|---|---|---|
| `paper` | yes — a sheet and a toning tray are a look | yes | yes | yes |
| `masks` | no | no | yes | yes |
| `spots` | no | no | yes | yes |

The same rule already governs geometry, `crop`, `grainSeed` and `scan`: work
that describes one particular frame never rides along with a look. The
catalog's `cloneEditState` deep-copies masks, strokes and spots so a snapshot
or a variant can never share an array with the frame it came from, and
`sanitizeEditState` type-checks, range-clamps and length-caps all three when
they arrive from untrusted preset or bundle JSON.

## 14. Detail, optics, colour and output (v0.7)

Eight blocks joined `EditState`. Each is inert at its defaults — a photograph
that does not use one costs exactly nothing, and switching a block off is
bit-identical to never having switched it on (asserted per block in
`web/src/gpu/optics.selftest.ts`).

- **`detail: DetailState`** — capture sharpening (two Van Cittert deconvolution
  steps against a Gaussian PSF, clamped to ±1 stop of luminance gain), edge-
  preserving noise reduction, and print sharpening. The ORDER is the contract:
  noise reduction runs BEFORE the film block, so sensor noise is cleaned
  without touching the grain the photographer asked for; print sharpening runs
  last, against the surface being written. `outputRadiusMm` is millimetres ON
  THE PRINT and is converted against `printLongEdgeMm` and the long edge of
  that surface, so the preview sharpens for the size the print is displayed at
  and the export for the export's pixel dimensions.
- **`lens: LensState`** — radial distortion `r_src = r(1 + k r²)` with
  `k = −0.25 × slider/100`, lateral CA as a radial rescale of the red and blue
  records (`1 + 0.005 × slider/100`), a `1 + v r⁴` vignetting gain, and
  defringe. All four run in ONE resample at source resolution. `useProfile` is
  carried and honoured as UI state but no profile is reachable: `ImageMeta`
  carries the lens NAME only, and `GpuPipeline.render` is never handed
  metadata. See the gap note below.
- **`perspective: PerspectiveState`** — keystone, aspect, scale and a fine
  `rotate`, composed into the existing scene inverse map rather than added as a
  second resample (2 draws with and without). `autoLevel` is carried and not
  implemented — it is CPU image analysis, and belongs with `web/src/state`
  beside auto tone.
- **`color: ColorState`** — lift/gamma/gain on shadows/midtones/highlights,
  where the highlight wheel IS the enlarger colour head: `filtrationFromWheel`
  and `wheelFromFiltration` convert both ways, the common filter density is
  divided out, and the shader's gain is luma-normalized so the two
  representations render identically rather than merely similarly. Plus an
  eight-range colour editor whose raised-cosine weights partition the hue
  circle exactly; band centres are converted from display hues into the working
  space once.
- **`proof: ProofState`** — DISPLAY ONLY. Five output spaces, relative and
  perceptual intent, a flat 50 % grey out-of-gamut warning and paper
  white/black simulation, all in the display pass. `exportRender` and every
  band bind `proof = null`, and an export is byte-identical with proofing
  engaged. The two CMYK targets are a matrix approximation of the
  characterization data's solid overprints and its Dmax — a gamut boundary and
  a paper, not ink limits, GCR or dot gain.
- **`watermark: WatermarkState`, `rebate: RebateState`** — EXPORT ONLY, applied
  by `web/src/output` at output resolution, because both are decided in output
  pixels: a 12 % watermark is 12 % of the file's long edge and a 4 % rebate is
  4 % of it. Neither is drawn on the stage; the exported file is the authority.
  The rebate is row arithmetic (`FrameComposer` frames the picture band by band
  so a banded export never materializes the whole file), and what needs a
  canvas — the edge markings and the watermark text — arrives as a straight-
  alpha RGBA8 overlay composited by the same code.
- **`reciprocity: ReciprocityState`** — a per-layer Schwarzschild log-exposure
  shift baked into the film LUT, so it costs nothing per frame. `seconds ===
  null` means "read the metered time from EXIF", and the film module never sees
  `ImageMeta`: **the substitution is main.ts's job** and nowhere else, or the
  control is enabled and permanently inert.

**Banded export** (`GpuPipeline.exportBegin` / `exportRenderBand` / `exportEnd`,
optional as a trio, invariants in types.ts). The export module detects them
structurally and falls back to `exportRender` as band 0 of 1. Two consequences:
a band pipeline is NOT clamped by `maxRenderSize()` for the whole image, so it
states and enforces its own per-band limit (64 MiB of finishing targets); and
`exportBegin` must upload `source.pixels` before returning and never read that
Float32Array again, because it may be a view over wasm linear memory and every
encoder call between bands can detach it.

**FilmRuntimeExt** (`web/src/film`, structural extension of `FilmRuntime`, read
by the gpu module through optional-property probes so a hand-built runtime
still works):

| field | consumed as |
|---|---|
| `takingMatrix` (9, rows sum to 1) | `filmIn = takingMatrix × (scene + halation)`, before the characteristic curve. Identity for monochrome stocks and for any stock with no encoded spectra, so it is applied unconditionally. |
| `halationPsf.weights` (3, sum 1) | the three halation levels' mixture weights, replacing a hand-picked `[0.5, 0.3, 0.2]`. |
| `halationPsf.tint` (3, peak 1 on red) | `uHalTint = tint × halationStrength`, replacing a hand-picked `[1.0, 0.35, 0.10]`. `(1,1,1)` for B&W. |
| `halationPsf.sigmaPx` (3, cumulative, SOURCE pixels) | the blur ladder. Level i adds only what the target still lacks: `step = √(σᵢ² − σᵢ₋₁²) / (2 × 2^(i+1))` texels, clamped to 4. |
| `mtf` | **not consumed** — see the gap note below. |
| `reciprocity` | informational; the shift is already in the LUT. `reciprocityLabel()` renders the development-aid string. |

Anything measured in SOURCE pixels (`grainSizePx`, `adjacencyRadiusPx`,
`halationPsf.sigmaPx`) is scaled by the preview/full ratio at the integration
seam, exactly as `grainSizePx` always was — otherwise a preview shows a halo
several times wider, relative to the frame, than the exported file does.

**Known gaps, stated rather than hidden.**

- No lens correction PROFILE is reachable (see `lens.useProfile` above).
  Closing it needs `ImageMeta` — or a sibling type — to carry the coefficients
  rawler exposes, and a way to hand them to the pipeline.
- `PerspectiveState.autoLevel` is carried, not implemented.
- `FilmRuntimeExt.mtf` is computed, fitted and verified but nothing renders
  from it. Applying it needs the develop pass split in two, because film MTF
  acts on the light reaching the emulsion — the value `c` the film block reads,
  after the tone curve and the saturation controls, which today exists only
  inside one fragment shader. A neighbourhood sample of `c` would re-run the
  tone curve per tap; the correct shape is a scene-adjust pass, a two-Gaussian
  blur pass at the fitted sigmas (both sub-pixel: 0.16–0.89 px), then the film
  pass. That is an architectural change to the develop chain and is deferred.
- `FilmStock` has no field for MTF50, halation geometry or the Schwarzschild
  exponent, so those live in side tables keyed by stock id inside
  `web/src/film/index.ts`. A stock added to `FILM_STOCKS` without matching
  entries gets `mtf === null` and family-default halation and reciprocity — no
  crash, but silently generic.
- `CatalogStore.importBundle(data: Uint8Array)` forces a whole archive into
  memory at the store boundary. `web/src/bundle` exports `importBundleFrom` and
  `blobRangeSource` for a `File`/`Blob` form; until the contract takes one, the
  range reader's win does not reach that call site. `exportBundle` already
  returns a `Blob`, so the writing half is already streamed.
- `PhotoEntry` has no `modifiedAt`, which is why the sidecar conflict rule
  needs a per-catalog sync-mark side table and REFUSES to choose (reporting
  `conflicted`) when the two clocks cannot be ordered. `CatalogStore` also has
  no `deleteSetting`, no per-photo source size, no snapshot restore and no
  `createVariant(state)`; each costs the sidecar rebuild an extra write or a
  re-minted id, all documented in `web/src/sidecar/`.

## 12. Design language (v0.3 elevation)

tokens.css remains the single source of design values but is owned by the
design-system work in v0.3: existing custom-property NAMES must keep working
(values may change, new tokens may be added, renames forbidden). Component
factories in web/src/ui/components.ts keep their exported signatures
(extensions allowed, breaks forbidden). All new library UI classes use the
`lui-` prefix and a dedicated `web/src/styles/library.css`.
`window.__lum_ready` set true after first successful render. tools/verify.mjs drives
headless Chrome via CDP: loads a sample RAW, asserts render non-black, toggles film
stocks, samples pixels, screenshots to tools/out/.
