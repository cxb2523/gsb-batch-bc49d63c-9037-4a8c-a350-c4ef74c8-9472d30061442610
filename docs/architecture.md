# lumiere — architecture

A browser-based RAW development studio (Rust/WASM + WebGL2) focused on analog film
emulation. All heavy decode work happens once in WASM; every interactive control runs
a full float GPU pipeline per frame, so tweaking is live at any image size.

## High-level data flow

```
RAW file (CR2/CR3/NEF/ARW/RAF/DNG incl. Apple ProRAW)
   │  rawler 0.7 (pure Rust, wasm32)
   ▼
crates/rawcore (WASM)
   decode → black/white level → as-shot WB → demosaic (Malvar-He-Cutler)
   → camera RGB → XYZ(D50) → Bradford → linear Rec.2020 (D65) f32
   │
   ├─ preview pixels (long edge ≤ 2560, box-filtered)  ──► GPU preview texture
   └─ full-res pixels (kept in wasm memory)            ──► GPU export render
   ▼
web/src/gpu (WebGL2, all RGBA16F float FBOs)
   P0 "scene" pass: WB delta → exposure → tone regions → contrast   (+ orientation/flip/rotation)
   P1..P3: bright-pass + 3-level Gaussian chain (halation source)
   P4 "develop" pass: tone curve → vibrance/sat → FILM BLOCK → grain → vignette
   display pass: crop/zoom/pan → Rec.2020→sRGB (soft gamut clip) → EOTF → dither
   ▼
canvas (live) / full-res offscreen render → wasm encoders (JPEG / PNG-8 / PNG-16 / TIFF-16)
```

## Film block (the point of the app)

Film science lives in `web/src/film` as data + CPU code, not in shaders. When any
film parameter changes, TS rebuilds a `FilmRuntime`: a 256-wide RGB LUT of the
characteristic curve (density D vs log10 relative exposure), plus dye matrix, base
tint, grain and halation parameters. The shader only samples LUTs — precise and fast.

- Characteristic curves are density-domain (D vs logE) with real toe/shoulder shapes
  per stock; negatives are inverted via `positive = 10^-(D - Dmin)`, slides are direct.
- Expired film is a parametric model applied at LUT build time: base fog raises the
  toe, contrast drops, dye layers fade at different rates (cyan fastest → red/magenta
  cast), grain multiplier grows. Driven by `expiryYears` × storage condition.
- B&W stocks route through a spectral-sensitivity weighting (panchromatic vs
  orthochromatic RGB weights per stock) before a single density curve.
- Grain is applied in the density domain with variance ∝ D(Dmax−D) (binomial developed-
  grain statistics — grain peaks in mid densities, vanishes at Dmin/Dmax), three
  uncorrelated layers for color stocks, band-limited procedural noise whose size in
  screen pixels is derived from grain size in µm × film format frame size vs image
  resolution. Seeded and stable: one photograph has one grain realization.
- Halation: bright-pass Gaussian chain added with a red-orange tint before the film
  curve (CineStill 800T-style, strength per stock × user control).

## Precision

f32 end to end: rawcore outputs f32, GPU uses RGBA16F FBOs (source texture RGBA32F),
LUTs are f32 textures, export renders at full resolution in one offscreen pass
(bounded by GPU max texture size) and encodes 16-bit PNG/TIFF for print.

## Module ownership (frozen — see docs/contracts.md)

| dir                | owns                                            |
|--------------------|-------------------------------------------------|
| crates/rawcore     | decode, demosaic, color, downscale, encoders    |
| web/src/gpu        | WebGL2 engine + all GLSL                        |
| web/src/film       | film stock dataset + LUT/expiry/grain math      |
| web/src/ui         | layout, panels, controls, crop tool, histogram  |
| web/src/state      | EditState store, undo, presets, persistence     |
| web/src/export     | export orchestration (render → encode → save)   |
| web/src/main.ts    | wiring (integration only)                       |
