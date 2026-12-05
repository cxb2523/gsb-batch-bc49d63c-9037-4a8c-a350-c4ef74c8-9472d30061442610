# Changelog

All notable changes to lumiere. Format follows Keep a Changelog; versions follow
semver (pre-1.0: minor versions may break).

## [Unreleased]

### Changed

- **The application is now called lumiere.** The name changed; nothing a
  photographer has on disk or in the browser is lost by it. Everything the old
  name wrote is still found and carried forward:

  - The catalog database `photolab.v2` is copied row for row into `lumiere.v1`
    on first open — catalogs, photographs and their develop states, snapshots,
    ratings, flags, labels and keywords, thumbnails, file handles, styles,
    settings, and the RAW bytes of photographs restored from a bundle. The copy
    is **verified** by reading every row back in fresh transactions and
    comparing it against what was written (byte for byte for the stored
    originals) before its marker is set, rolls back completely on any mismatch,
    and leaves `photolab.v2` exactly where it was. It carries the old
    database's own migration marker with it, so the older `photolab.catalog.v1`
    import cannot run a second time on top of it — and on a machine that never
    had `photolab.v2`, that older import still runs as it always did.
  - Sidecars are written as `<name>.lumiere.json` with a `lumiere-sidecar`
    discriminator. `<name>.photolab.json` files are still **read** everywhere a
    sidecar is looked for — beside a negative, in a folder scan, on rebuild —
    because the bytes inside one did not change with the name. A file that is
    already up to date is left alone; one that is genuinely superseded is
    replaced by the current name.
  - Catalog bundles are written as `.lumiere`. The import picker accepts
    `.lumiere` and `.photolab` both: the archive inside is unchanged, and an
    extension is not a format.
  - The `lumiere.ui.disclosure.v1` and `lumiere.presets.v1` browser-storage
    keys read their pre-rename counterparts once and carry the value forward.
    Neither old key is written to or deleted.

  The CSS class prefixes (`lui-`, `lcull-`) and the development hook
  (`window.__lum`, `window.__lum_ready`) moved with the name.

### Fixed

- **Saturated colour rotated its hue on every colour negative.** A saturated red
  came out orange — the reference portrait's dress measures hue 348° in the
  camera JPEG and in the clean RAW develop, 349° through Velvia, and 24-26°
  through Portra 400, Ektar 100, Gold 200 and Superia 400. No channel was
  clipping and the grey axis was clean.

  The v0.7 spectral rendering matrix is a **density**-domain matrix — the
  chain it stands for (dye densities adding, the negative's transmittance, an
  RA-4 layer's dye amount against log exposure, the print's reflection density)
  is linear in log and nowhere else — but the develop shader mixed it
  arithmetically on the linear positive, and the generator differentiated it
  that way too. At the neutral point where the derivative is taken the two
  Jacobians coincide to four decimals, so the coefficients were right and only
  the domain was wrong. Because the rows sum to 1, the arithmetic and geometric
  forms map a grey to itself *exactly* and agree to first order beside it: the
  grey-axis bound of 4 ΔE\*ab held, every check passed, and the error grew with
  chroma. On the colour-negative path the print stage puts about 0.25 of
  off-diagonal into the matrix, so an arithmetic mix injected a quarter of the
  dominant record into the other two — a desaturating hue rotation of roughly
  35° on a saturated red.

  The shader now composes the layers geometrically (`pos^M`) and
  `tools/spectra/generate.mjs` derives the matrix in that domain and reports how
  well it tracks the spectral render it reduces: on the colour negatives the
  residual falls from 10.2° mean / 37.9° worst case to **2.9° / 8.4°**
  (37.8 → 20.1 ΔE\*ab). Re-rendered from the same frame and the same state, the
  dress goes from hue 24° to **10°** through Portra 400 — warm, which Portra is,
  rather than orange — while the clean develop stays at 348.5° to the decimal.
  Reversal stocks barely move: their off-diagonals are 0.03-0.05, where the two
  forms nearly coincide, and Velvia's dress goes 349° → 346°.

  Colour-negative photographs change visibly at high chroma (mean 4.9-7.5
  ΔE\*ab over a ColorChecker, up to 31 on the most saturated patches); reversal
  photographs change less (3.2-4.0 mean). Greys, tone and contrast are
  untouched on every stock.

  The film selftest gained a saturated-colour section — 42 patches at three
  exposures through every colour stock, bounded in ΔH\*ab with the reversal
  path as the control and the old arithmetic mix as a positive control, so the
  same class of defect cannot pass unseen again.

- A photograph restored from a bundle that carried its originals could not be
  opened: the session-bytes lookup was tested for truth without being awaited,
  so an unresolved promise always won and the RAW bytes held in the database
  were never reached.

## [0.7.0] - 2026-08-10

Detail, optics, colour and output: the corrections a file needs before it is a
print, the two file-size ceilings removed, the catalog taken to ten thousand
photographs, and a develop state that survives losing the catalog.

### Added

- **Exports are no longer bounded by memory.** rawcore gained streaming
  encoders (`encode_begin` / `encode_rows8` / `encode_rows16` / `encode_drain`
  / `encode_finish` / `encode_abort`) and the pipeline gained a banded render
  (`exportBegin` / `exportRenderBand` / `exportEnd`); the export module drives
  them band by band and drains finished bytes out of wasm as it goes. Nothing
  about the FILE depends on how the render was cut up: a full-resolution
  16-bit TIFF of the 22 MP sample is **byte-identical** written banded and
  streamed or one-shot and buffered (126.6 MiB, digest equal, 4.8 s for both
  through SwiftShader), and all four combinations of the two axes agree on a
  bordered png16 as well. Measured in Rust with a counting allocator: a
  4000x3000 PNG-16 peaks at 4.1 MB banded against 208.8 MB one-shot, 51x
  lower; a 98.3 MP PNG-16 wrote 393.5 MB while the wasm heap grew 5.9 MB.
- **Catalog bundles stream too.** `bundle_drain` writes an archive out in
  chunks (200 MB written holding 5.0 MB — exactly one entry — instead of 200
  MB), and a new range reader parses an archive it never holds: it names the
  byte range it needs, JS feeds it from the File, and entry payloads are
  sliced from the file and CRC-verified. A 1 GB catalog round-trips end to end
  with the wasm heap unchanged at 34.1 MB. The reader was differentially
  tested against the in-memory one over 24,295 archives (truncations,
  single-byte corruptions, random buffers, crafted hostile archives): zero
  disagreements, zero panics.
- **Detail.** Capture sharpening as two Van Cittert deconvolution steps
  (x1.433 on the steepest one-pixel rise of a step blurred by exactly the PSF
  it inverts, largest excursion 0.241 of the ±1 stop clamp); edge-preserving
  noise reduction whose range term is in STOPS (variance x0.127 on a noisy
  flat field while a hard step keeps 99.79 % of its height); and print
  sharpening whose radius is millimetres ON THE PRINT. Noise reduction runs
  BEFORE the film block, and that ordering is proven rather than asserted: at
  strength 100 sensor-noise variance falls x0.031 while film-grain variance
  moves x1.005. End to end in the app, the same decomposition reads x0.086 and
  x1.000.
- **Lens and perspective corrections.** Radial distortion, lateral CA and
  cos⁴ vignetting in one resample at source resolution; keystone, aspect,
  scale and a fine level composed into the existing scene map rather than
  added as a second resample. Measured through the shipped app on a frame
  built as the exact pre-image of a straight line: the line bows 10.01 px
  uncorrected and 0.24 px corrected, and red-to-green edge displacement goes
  from 0.988 px to 0.004 px.
- **Colour, as an enlarger head.** Lift/gamma/gain wheels where the highlight
  wheel IS the colour head: 55Y on the head derives the wheel, printing that
  wheel with the head zeroed is bit-identical, and adding yellow filtration
  prints LESS yellow (blue x2.167 against red x0.797). Plus an eight-range
  colour editor whose weights partition the hue circle exactly — +60 luminance
  on green measures 0.2966 stops against 0.300 predicted, with 0.07 % of it
  leaking into any other band centre.
- **Soft proofing.** Five output spaces, relative and perceptual intent, an
  out-of-gamut warning and paper white/black simulation — in the display pass
  only. A Rec.2020 green outside sRGB is painted flat grey while the in-gamut
  neutral beside it does not move by one code value, FOGRA39 prints white as
  255/235/205, and an export is byte-identical with all of it engaged.
- **The film rebate and the watermark**, applied to the exported file at
  output resolution and to nothing else. Measured: the watermark moves its
  corner of the file by 218/255 and the rest of the frame by 0; a 6 % rebate
  grows a 900x600 file to 1008x708 with an outer ring at 14/255, the tone of
  clear film base; and with both engaged the stage is bit-identical.
- **Spectral colour, film MTF, a derived halation PSF and reciprocity
  failure** (docs/film-physics.md). Taking and rendering matrices are now
  integrated from layer sensitivities and dye densities rather than hand-tuned:
  the ColorChecker grey axis is cleaner on every colour stock (Portra 400
  4.67 -> 3.15 dE*ab, Velvia 50 6.10 -> 3.07) and mean scene fidelity improves
  on every stock (Velvia 32.4 -> 9.8 dE*ab). Halation is parameterised from
  film construction — total internal reflection at the base/air surface and the
  position of the antihalation layer — so CineStill's halo is 10.1x wider and
  carries 14.2x the energy of Portra's from geometry alone. Reciprocity is a
  per-layer Schwarzschild shift baked into the LUT (Velvia 50 at 60 s: −1.50
  EV with R−4/B+5 CC), inert to the last bit when disabled or at or below 1 s.
- **Sidecars.** Each photograph's develop state is written to a versioned,
  human-readable `<name>.photolab.json` beside the RAW, under a documented
  conflict rule (last-modified wins, ordered against a per-photo sync mark;
  the catalog wins when the two clocks cannot be ordered, and says so). Point
  the app at the folder and the catalog comes back: verified end to end
  through the shipped store — develop a photograph, delete the catalog
  outright, rebuild from the folder, and 1.25 EV / contrast 22 / capture
  sharpening 55 / a 420 mm print size / a watermark reading "studio" / 4 stars
  all return, with a second pass over the same folder adding nothing.
- **Smart albums and the remaining catalog facets** (camera, lens, ISO range,
  date range, keywords). Worst case with all five facets at once over 10 000
  entries: 7.48 ms against the 50 ms budget. A filter carrying no facets
  compiles to null and costs nothing measurable.
- **A windowed library grid.** Above 120 photographs the grid renders only the
  rows the scroller shows plus two rows either side and recycles the cards.
  At 10 000 photographs: 985 DOM nodes instead of 322 875 and 30 live
  thumbnail object URLs instead of 10 000, with time to first painted grid
  3771 ms -> 1606 ms. Verified in the harness at 10 000 seeded entries: 30
  cards, 977 nodes, 30 object URLs, and a peak of 45 cards while scrolling.

### Changed

- The spectral rendering matrices replace the hand-tuned ones, which **changes
  every existing colour photograph** by 13.1–29.9 dE*ab mean (max 76.4), in
  the direction of less saturation. The mechanism is right — a dye image
  expressed in Rec.2020 coordinates really is less saturated than a per-channel
  10^-D proxy implies — but the SIZE of it says the model is still missing
  inter-image (DIR-coupler) effects, which is what the hand-tuned matrices were
  standing in for. The selftest locks the measurement at mean < 32 / max < 80
  so it cannot drift silently, and the one-line revert is documented in
  `web/src/film/index.ts`.
- B&W tonality changes with it: panchromatic weights are now derived
  (0.397/0.151/0.452) rather than luminance-like (~0.31/0.40/0.29). Blue skies
  render lighter and foliage darker, which is what panchromatic film does; the
  Wratten 8 and 58 filter factors corroborate the derived numbers.
- Halation now uses the derived PSF's weights, tint and RADIUS instead of three
  hand-picked constants and one fixed blur ladder. The halo is stock-dependent
  in size for the first time: on the same synthetic specular, the red-minus-blue
  excess falls to half its peak 5 px outside the disc for Portra 400 and 15 px
  for CineStill 800T, with 3.0x the peak.
- The spectral taking matrix is applied before the characteristic curve. It is
  identity for monochrome stocks and for any stock without encoded spectra, so
  it is applied unconditionally.
- Automatic halation is engaged for every non-zero halation value rather than
  only at the control's default: keying it on an exact slider position put a
  2.5x discontinuity one step away from the default. The control is now a
  continuous multiplier of the frame-adapted baseline.

### Fixed

- **The application did not boot at all.** `refreshSnapshot()` runs during
  boot and reads the smart-album state, whose `let` sat further down the same
  closure and was therefore still in its temporal dead zone: every load died
  with "Cannot access 'albums' before initialization". The declarations moved
  up with the rest of the library state.
- **16-bit export was refused on any implementation without float readback.**
  The banded path probed `IMPLEMENTATION_COLOR_READ_TYPE` while the default
  RGBA8 drawing buffer was bound, which answers UNSIGNED_BYTE everywhere; the
  probe now binds a float target of its own, which is what the one-shot path
  had been doing by accident.
- One unreadable file no longer abandons a whole import. Metadata and
  thumbnail ingest are now per-file tolerant, so a truncated copy or something
  that merely looks like a RAW by its extension costs its own entry a
  thumbnail and nothing else — which the catalog rebuild, walking a whole
  folder by construction, depends on.
- v0.7 develop state was silently dropped on the way into the catalog and on
  preset import: `sanitizeEditState` and `normalizeState` did not copy the new
  blocks, so a preset exported with capture sharpening at 55 came back at 0.
  Both now validate them with contract ranges, including two security-relevant
  clamps: a watermark image must be a `data:image/...` URL (any other scheme
  is an injection point into an image element, and a remote URL would be the
  app's first network call) and is capped at 4 MB.
- A bundle imported with its originals now persists those RAW bytes, so the
  photographs stay openable after a reload instead of claiming to be online
  with no source behind them. This is the one documented exception to keeping
  source bytes out of the database: a bundle-restored photograph has no file
  on disk to point a handle at.
- An import binds its destination catalog once, so switching catalogs while
  files are still being read no longer scatters the remainder into whichever
  catalog happened to be active.
- The cull-mode loupe resolves its source once per frame instead of on every
  pointer movement, which is what it was doing - re-reading the RAW and, for
  files with a small embedded preview, running a full decode per mouse move.
- A failed bundle import now removes the styles it had already written, not
  just the catalog.
- duplicateCatalog writes the catalog record before its photographs, so an
  interruption leaves a visible empty catalog rather than rows that get
  silently re-homed on the next open.

### Known gaps

- **Film MTF is computed but does not render.** The per-stock two-Gaussian PSF
  is fitted and verified (worst reproduction of the datasheet MTF50 across 17
  stocks: 0.55 %) and ships on the runtime, but applying it needs the develop
  pass split in two — film MTF acts on the light reaching the emulsion, a value
  that today exists only inside one fragment shader. Deferred rather than
  faked; the required shape is written down in docs/contracts.md section 14.
- **No lens correction profile is reachable.** The manual corrections are
  complete; the automatic ones cannot be, because `ImageMeta` carries the lens
  NAME only and the pipeline is never handed metadata. The panel says so
  instead of offering an Auto that quietly does nothing.
- `PerspectiveState.autoLevel` is carried and not implemented; it is CPU image
  analysis and belongs beside auto tone.
- A 98 MP JPEG still needs ~295 MB in wasm: baseline JPEG interleaves MCU rows,
  so the encoder takes a whole frame. PNG and TIFF — the print formats — stream.
- The range reader is a second parser beside the in-memory one rather than one
  shared implementation. The differential test over 24,295 archives is what
  holds them honest, and is the thing to keep green if either changes.
- CineStill's halation fit has an RMS of 0.0889 against 0.0008–0.0013 for every
  other stock: three CENTRED Gaussians cannot reproduce an annulus, and with no
  antihalation layer the PSF is genuinely ring-shaped. The half-energy radius
  and the energy distribution are right; the hollow centre is not represented.
- The spectral sensitivity and dye density curves are reconstructions of the
  published plots — peak, half-height flanks and filter cut-off fitted with
  asymmetric Gaussians — not digitisations of them.

## [0.6.0] - 2026-08-10

The printing room (docs/darkroom.md): the tools a print actually needs, named
as the operations they are.

### Added
- **Dodging and burning.** Local adjustments over radial, linear, brush and
  luminosity-range masks, combined with add/subtract/intersect. Exposure is in
  STOPS, because a dodge under an enlarger is timed in stops. Up to eight masks
  render into one atlas and apply in a single pass. Measured: +1 stop at the
  mask centre is exactly 2.0000x, outside the mask is bit-identical, and
  clarity is bounded to half a stop either way rather than generating halos.
- **Paper and print rendering.** Multigrade grades 00 to 5 as real curve data:
  print gamma spans a factor 3.39 across the range, against 3.40 predicted by
  the papers' ISO range. Fibre and resin-coated stocks differ in Dmax by 0.194
  density, matching the datasheet-modelled 0.20. Print exposure enters as paper
  log exposure to better than 0.01 stop. Selenium, sepia and gold toning as
  density-dependent hue shifts on the print curve, with split toning and
  dry-down. Slides bypass paper entirely, being positives already.
- **Spotting.** Dust and scratch removal stored as vectors, so it survives
  re-crops and re-exports and costs nothing until render. Source patches are
  chosen automatically by ring cross-correlation. Heal beats clone by six
  orders of magnitude on a plane and 61x on a curved surround, which is the
  measurement that justifies implementing it. Identical records at 512 and
  1024 px agree to 0.01 percent of the speck amplitude.

### Changed
- Paper travels with a style, as the film stock does. Masks and spots belong to
  one photograph and never travel with a style or a paste, like geometry, crop,
  grain seed and scan inversion. Snapshots carry everything.
- The catalog's state clone deep-copies masks, strokes and spots, so a snapshot
  or a variant can never share a mask array with the frame it came from, and
  the validator type-checks, range-clamps and length-caps all three from
  untrusted preset and bundle JSON.

## [0.5.0] - 2026-08-09

Catalogs, portability and culling (docs/catalog.md, docs/product.md findings 1,
2 and 3). A photographer's work now lives in named shoots that can be moved
between machines, and the speed claims are measured rather than asserted.

### Added
- **Catalogs.** Named sets of photographs with create, rename, duplicate
  (structure only or with edits) and delete; a top-bar switcher showing the
  active catalog and its count; a catalog manager dialog (rename, duplicate,
  delete, export, import, relink, storage usage and persistence state). The
  library view is always scoped to the active catalog, switching is instant,
  and photographs move or copy between catalogs — variants always travelling
  with the frame they belong to. Deleting a catalog deletes catalog records
  only; the confirm says so, and no source file is ever touched.
- **`.photolab` bundles.** Export a catalog (optionally with the RAW files) to
  an uncompressed ZIP written by rawcore, and import it back into a new catalog:
  edit states, snapshots, ratings, flags, colour labels, keywords, thumbnails
  and styles all survive. Without originals the photographs import **offline**
  with their thumbnails and edits intact, and **Relink** re-attaches them to a
  chosen folder by filename and size. A newer `schemaVersion` is refused before
  anything is created, ids are re-minted so an imported catalog coexists with
  the one it came from, and a failed import deletes only what it just created.
- **Variants and snapshots.** A variant is a second develop state over the same
  file with no pixel copy; it gets its own file handle and a copy of the
  parent's thumbnail, so deleting a parent promotes the eldest variant instead
  of orphaning the group. Snapshots are named states inside one photograph,
  switchable from a develop versions popover.
- **Copy / paste settings with a scope** (tone / colour / film + process /
  optics / geometry). Geometry is off by default and resets to off on every
  open, so a paste never carries a crop nobody asked for; `scan` and the grain
  seed never travel at all — both describe one particular piece of film.
- **Batch work.** Multi-select in the library (click, shift-range, cmd-toggle,
  cmd+A, shift+arrow), batch rate/flag/label/remove/move/copy, batch export
  through the same render and encode path as a single export (per-photo naming
  tokens `{name} {n} {stock} {date}`, and a cancel that stops between
  photographs so every file already written is complete), and a **contact
  sheet** that renders the selection onto one proof sheet through the GPU
  export path — configurable grid, frame numbers, filename captions.
- **Filtering** by colour label, keywords, "has edits", "is variant" and
  "offline", alongside the existing min-rating, flags and text facets.
- **Cull mode** (docs/product.md finding 3): a third app view, full-screen and
  keyboard-only, rendering straight off the catalog thumbnail written at import
  — no RAW decode, no GPU pipeline. Arrows or J/K to move, 1-5 to rate, P/X/U
  to flag, Z/F for a 1:1 focus loupe that decodes only the inspected region, C
  to compare two frames, Enter to develop, Escape to leave one layer at a time.
  Neighbouring frames are prefetched and decode-warmed; frames beyond the window
  have their object URLs revoked. Reached with F or from the top bar.
- **Published benchmarks** (`tools/bench.mjs`, docs/product.md finding 2): five
  budgets measured against the real app, real RAWs and a real IndexedDB
  catalog, with medians over repeated runs, p10/p50/p90/max, a distribution per
  benchmark, and a non-zero exit on any miss. On an Apple M5 Pro (Chrome
  headless, ANGLE Metal): slider to pixel **8.4 ms** (budget 16), photo to
  photo in cull mode **8.3 ms** (budget 100), 200 RAWs to browsable thumbnails
  **22.9 s** (budget 60), catalog list/filter over 10 000 entries **5.9 ms**
  (budget 50). Photo to photo in develop is **476 ms** against a 250 ms budget
  and does not pass — see Known gaps.
- **Storage**: `navigator.storage.persist()` is requested on the first import
  so the browser does not evict the catalog, and the manager shows the granted
  state plus usage and quota from `navigator.storage.estimate()`.

### Changed
- All persistent state moved into one IndexedDB database, `photolab.v2`
  (catalogs / photos / thumbs / handles / styles / settings). Styles (presets)
  are rows in that database rather than a localStorage key; preset JSON remains
  as an interchange format, import and export both validated by the catalog's
  own sanitizer.
- The one-time migration from `photolab.catalog.v1` plus the
  `photolab.presets.v1` localStorage key reads the old data strictly read-only,
  writes it into v2, then **verifies the copy** by reading everything back in
  fresh transactions (per-photo full-record comparison, thumbnail byte size and
  MIME type, handle keys, style JSON). Only a clean comparison writes the
  completion marker, and it is written last; a mismatch rolls back exactly the
  rows the migration wrote and the next open retries from untouched v1 data.
  The v1 database and the localStorage key are deliberately **not** deleted:
  a copy whose source is gone cannot be recovered if the copy proves wrong.
- `CatalogStore.update()` sanitizes every `editState` it writes against the
  contract ranges, closing the path from a corrupt record straight to a GPU
  uniform. A state carrying fields outside `EditState` loses them.
- `CatalogStore.count()` is scoped to the active catalog, as the library view
  is; a global total comes from `listCatalogs()` and its per-catalog counts.

### Fixed
- Catalog list/filter over 10 000 entries went from 55.9 ms to 5.9 ms:
  `localeCompare` with options built a fresh collator per comparison (~130 000
  of them for a 10 000-row name sort). One reused `Intl.Collator` with the same
  collation semantics fixed it, measured on the benchmark that flagged it.

### Known gaps
- **Photo to photo in develop misses its budget**: 476 ms median (p90 630 ms)
  against 250 ms, of which 97 % is `openPhoto()` — dominated by `decode_raw`
  (367 ms of a 438 ms switch on a 24 MP NEF). Neither the UI nor the catalog is
  in the path; closing it needs a preview-first develop path or the decode off
  the main thread, both of which change the develop architecture rather than
  its integration.
- Bundles are whole-archive on both sides (`bundle_finish` returns a `Vec<u8>`,
  `bundle_open` takes a `&[u8]`), so a bundle is bounded by wasm memory and an
  import holds it twice. docs/catalog.md's "20 GB catalog" needs the chunked
  writer and range-backed reader described in docs/contracts.md section 2.
- Smart albums (docs/catalog.md section 6) and sidecar JSON next to the RAW
  (docs/product.md finding 1) are not implemented.

## [0.4.0] - 2026-08-08

Physics and legibility: the grain model the film claim rests on, the scanned-
negative path no competitor offers, and the answer to "designed by a developer
in a hurry" (docs/product.md findings 5, 6 and 8).

### Added
- **Boolean point-process grain** (docs/film-physics.md section 1), replacing
  filtered noise: developed silver grains as a Poisson field of opaque discs
  with log-normal radii, density as area coverage, rendered per pixel from the
  same characteristic-curve machinery. Verified numerically rather than by eye —
  rms granularity through a 48 µm aperture within ±15 % of the datasheet for
  five stocks, the skewness of the density distribution flipping sign between
  low and high coverage (counting statistics, which filtered noise does not
  have), no octave banding in the radially averaged power spectrum, and the
  same statistics at three render scales.
- **Scan module** (docs/product.md finding 8): a scanned colour negative is
  developed by running the stock's own characteristic curves backwards. The
  film base is measured from the rebate or the frame edge and removed as a
  measured density rather than a white-balance hack; inversion runs through the
  chosen stock's real curves; the result lands in the same scene-referred world
  as a digital capture, so the whole develop chain and the print-paper model
  apply unchanged. Camera scans (linear RAW) and flatbed scans are separate
  source types. The settings live in `EditState.scan`, so an inversion is
  undoable, persisted per photograph and reproduced exactly at export
  resolution.
- **Automatic halation strength** from the frame's measured specular content
  (docs/product.md finding 6), so a small highlight and a mostly-blown frame no
  longer need per-image tuning. Measured on a 256 px test frame: the adaptation
  raises the glow around a sparse specular by 1.58x and pulls a blown frame
  back to 0.51x versus the same strength applied flat, narrowing the
  frame-to-frame spread of halation energy from 6.4x to 2.3x across a 35x
  difference in specular area.
- **Film and style browser**: film selection becomes a grid of live thumbnails
  of the open photograph rendered through each stock, GPU-rendered from the
  preview texture, with a 1:1 crop mode so grain and structure are judged at
  true size before committing. Styles moved into a tab of the same browser.
- **Progressive disclosure** (docs/product.md finding 5): every panel has a
  Basic set and a Full set, remembered per section, and every control explains
  itself in physical terms in a help popover rather than requiring a manual.
- Defaults that look right immediately: auto tone runs once on the first open
  of a photograph the catalog has never developed, so the first frame is a
  photograph rather than a flat scene-referred slab. Measured over the five
  sample RAWs, the untouched scene-referred render lands at mean luma 86.7/255
  where 18 % grey encodes to 118; auto tone lands on 118.2, one undo step above
  the untouched state.

## [0.3.0] - 2026-08-08

### Added
- Library: browse, sort, filter, star ratings and pick/reject flags over an
  IndexedDB catalog, with a filmstrip in the develop view and per-photo edit
  state saved and restored on every switch. Thumbnails come from the RAW's
  embedded preview JPEG (header parsing only, no full decode).
- Auto tone: analyses the scene-linear log-luminance histogram and sets
  exposure plus highlight and shadow recovery, anchoring the scene median on
  middle grey without pushing highlights past the clipping ceiling. Button in
  the Light panel header, or the A key.
- rawcore: extract_preview_jpeg, extract_meta_json (header-only metadata
  including capture time) and log_luma_histogram.

### Fixed
- Library and filmstrip thumbnails stayed placeholders forever: both fetched
  the thumbnail once at construction, before the import pipeline had produced
  it, and never retried. Thumbnails are also cached in memory in front of
  IndexedDB.

## [0.2.0] - 2026-08-07

### Added
- Development-process chemistry (docs/chemistry.md): saturating development
  kinetics with Arrhenius temperature scaling; eight developer profiles (D-76,
  D-76 1+1, XTOL, Rodinal 1+25/1+50/stand 1+100, HC-110 dil. B, Ilford DD-X);
  push/pull processing that lifts midtones and fog while shadows stay thin,
  with true speed gain on native E-6 pushes; agitation-scaled compensating
  development and adjacency (Mackie-line) edge effects rendered as a
  coverage-weighted density-domain pass; C-41/E-6 temperature-error crossover;
  E-6-in-C-41 and C-41-in-E-6 cross-processing; bleach bypass computed from
  retained-silver density.
- Process panel with developer, push/pull (1/3 stops), temperature, agitation,
  cross-process and bleach-bypass controls plus a computed development-time
  readout.
- Built-in chemistry presets: Tri-X in Rodinal, HP5+ Stand, Velvia X-Pro,
  800T Bleach Bypass.
- Physics assertions in the headless verification suite (26 checks total).

### Fixed
- Adjacency no longer brightens frame borders under free rotation; black
  content no longer saturates the correction at subtle settings.
- Pushed or expired reversal film loses Dmax and lifts blacks instead of
  dimming highlights.

## [0.1.0] - 2026-08-07

### Added
- Browser RAW decoding via vendored rawler (wasm32): Canon CR2/CR3 (incl.
  lossy CRAW), Nikon NEF, Sony ARW, Fujifilm RAF, DNG incl. Apple ProRAW;
  Malvar-He-Cutler demosaic, camera-matrix color to linear Rec.2020, EXIF
  orientation bake.
- Live WebGL2 float develop pipeline: white balance, exposure, tone regions,
  contrast, monotone-cubic tone curves, vibrance/saturation, vignette,
  crop/rotate/flip, zoom/pan, before/after, clipping warnings, histogram.
- Film simulation: 17 stocks with datasheet-derived H&D characteristic curves,
  density-domain grain from binomial developed-grain statistics (format-aware
  sizing, seeded and stable), halation, spectral B&W weights and mixer,
  parametric expiry model (fog growth, gamma loss, per-layer dye fade by
  storage condition).
- Presets: built-in looks, save/apply/delete, validated JSON import/export,
  localStorage persistence, undo/redo with drag coalescing.
- Export: JPEG, PNG-8, PNG-16, TIFF-16 at full resolution with resize,
  border framing and crop/rotation applied; zero-copy wasm pixel access;
  WebGL context-loss recovery; VRAM-budgeted exports.
- Verification: native Rust test suite, module selftests, and a headless
  Chrome CDP harness driving the production build against real camera files.
