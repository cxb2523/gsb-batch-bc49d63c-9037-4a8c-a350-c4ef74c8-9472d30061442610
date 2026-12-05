# gpu module — implementation notes for the verifier

Entry point: `createPipeline(canvas)` in `index.ts`, returning the frozen
`GpuPipeline` interface from `web/src/types.ts`. Throws a descriptive `Error`
when WebGL2 or `EXT_color_buffer_float` is unavailable.
`OES_texture_float_linear` is optional: when absent the RGBA32F source texture
falls back to NEAREST filtering (rotation resampling quality only).

## Pass order

Identical code path (`runChain`) for preview `render()` and `exportRender()`:

0. **pre-film prep** (v0.7, `runPrep`) — three optional passes at SOURCE
   resolution, in source geometry, each allocated and drawn only when its
   controls are off their defaults (so a v0.6 state costs exactly nothing):
   - **lens** (`FS_LENS`) — radial distortion, lateral CA and the cos^4
     vignetting gain, in one resample of the source;
   - **noise** (`FS_NR`) — 5x5 bilateral on luminance plus a luma-guided
     filter on chromaticity, and defringe. This is BEFORE the film block on
     purpose (docs/darkroom.md section 4): it cleans the sensor's noise and
     never the grain the film block adds later, which is measured rather than
     asserted (see below);
   - **capture sharpening** (`FS_BLUR` x4 + `FS_VC` x2) — two Van Cittert
     (Landweber) deconvolution steps against a Gaussian PSF of
     `captureRadiusPx`, applied as a luminance gain clamped to +-1 stop.
1. **P0 scene** (`FS_SCENE`, fullscreen triangle) — prepared source RGBA32F/
   RGBA16F ->
   rotated-bounding-box RGBA16F FBO. Inverse UV mapping per fragment:
   perspective (v0.7: a projective keystone plus aspect and scale, composed
   into this same inverse map — `PerspectiveState.rotate` is folded into
   `uRot` and into the bounding box, because it is the same operation as
   `rotateDeg`) -> unrotate (free rotation, clockwise positive) -> unflip -> un-orient
   (90-degree steps). Out-of-frame fragments write `vec4(0)` (alpha 0, later
   composited over the stage color). Then, in order: WB delta matrix (Bradford,
   see below), exposure `*2^ev`, tone regions (log2-luminance smoothstep masks,
   multiplicative and provably monotone; ceilings: highlights/shadows 1.2
   stops, whites 0.9, blacks 1.0; masks `smoothstep(0,3.5,±l2)` and
   `smoothstep(2,5.5,±l2)`), contrast (tanh sigmoid in log2 space pivoted at
   0.18, blended by `|amount|` so 0 is exact identity).
2. **P1 bright-pass** (`FS_BRIGHT`) — half-res, soft knee
   `smoothstep(0.55, 0.85, luma)` (threshold ~0.7 linear).
3. **P2/P3 halation levels** — three progressive levels at 1/2, 1/4, 1/8 of
   the frame, each: linear downsample (`FS_BLIT`; level 0 is the bright-pass
   itself) then separable 9-tap Gaussian (`FS_BLUR`, sigma 2.0). Summed in the
   develop shader with weights (0.5, 0.3, 0.2). The whole chain is skipped
   when `film === null` or `halationStrength <= 0`.
3b. **P3b adjacency density chain** (`FS_DENSITY` + `FS_BLUR`) — only when
   `film !== null && adjacencyAmount > 0`, skipped entirely otherwise (zero
   cost when off). Half-res mono density proxy of the scene texture,
   `D = -log10(max(luma, 1e-6))`, then the separable 9-tap Gaussian at
   sigma = `adjacencyRadiusPx / 2` in full-res px (the kernel is sigma 2.0
   in units of `uStep`, so step = radius/8 half-res texels, clamped to
   [0.175, 5] — usable diffusion lengths up to ~40 full-res px). Ping-pong:
   density -> `adjA`, horizontal -> `adjB`, vertical -> `adjA` (final).
3c. **mask atlas** (`FS_MASK`, off-chain) — only when the photograph has local
   adjustments. One R8 tile per mask over the normalized CROPPED frame,
   rasterized when a mask's shape (or the cropped frame's aspect) changes, not
   per frame. Radial and linear tiles are drawn by `FS_MASK`; brush tiles are
   rasterized by `web/src/masks` and uploaded; luminosity masks own no tile.
3d. **clarity blur** (`FS_BLIT` x3 + `FS_BLUR` x2) — only when some mask
   carries clarity. The scene downsampled to 1/8 and Gaussian-blurred there at
   sigma = 1% of the long edge, as the local-contrast reference.
4. **P4 develop** (`FS_DEVELOP`) — full-frame RGBA16F FBO:
   tone-curve LUT -> vibrance/saturation -> film block (incl. adjacency +
   silver retention) -> vignette -> colour head + eight-range colour editor
   (v0.7) -> local adjustments (up to 8 masks, one pass).
5. **display** (`FS_DISPLAY`, positioned quad) — used for three outputs:
   canvas (crop unless `showUncropped`, zoom/pan; zoom 1 = fit, zoom 0 = 1:1),
   the 256x256 RGBA8 histogram readback, and export finishing (crop; RGBA8 for
   8-bit, RGBA32F for 16-bit). Transform: Rec.2020 -> sRGB matrix
   (row-normalized so white is exact), hue-preserving gamut soft-clip
   (minimal desaturation toward Rec.709 luma for out-of-gamut pixels — no
   per-channel clipping, no hue flips), sRGB encode, interleaved-gradient
   ordered dither at 1/255 (canvas and 8-bit export; histogram and 16-bit
   export are dither-free), composite over stage color `#060607`.
   `opts.bypass === true` feeds the SOURCE texture (no geometry, no crop, no
   develop) through this pass only — the true "before" view. In v0.7 this pass
   also carries **soft proofing** (destination matrix, intent, gamut warning,
   paper simulation). Since the proof-consistency fix the proof parameters are
   resolved by the state-bound `ProofSession` in `optics.ts`, which the canvas
   draw, the `renderDisplay` probe AND the one-shot/banded export all share:
   preview, gamut markers and the file bind the same current-space matrices
   and paper white/black (verified byte-exact in
   `proof-consistency.selftest.ts`). The gamut-warning paint stays a
   screen-only marker — `exportProofOf` suppresses `uProofWarn` for the file —
   and the histogram readback plus browser thumbnails still pass `proof = null`.
6. **print sharpening** (v0.7, `drawFinish`: `FS_BLUR` x2 + `FS_USM`) — when
   `outputAmount > 0` the display pass renders off-screen (undithered) at the
   output size, is blurred at the radius the print size implies, and is
   unsharp-masked into the real destination, where the dither is applied. The
   radius comes from `outputRadiusPx(detail, longEdgeOfTheSurfaceBeingWritten)`:
   the export's own pixel dimensions, or the size the preview is displayed at.
   Thumbnails and the histogram never sharpen.

## Develop-pass detail (order inside the shader)

1. Tone curve: 256x4 R32F LUT (rows: 0 = luma, 1 = r, 2 = g, 3 = b), built in
   TS by Fritsch-Carlson monotone cubic interpolation (`curves.ts`), applied
   in the sRGB-encoded 0..1 domain as `channelRow(lumaRow(x))`, manual linear
   interpolation via `texelFetch`. Values above 1.0 bypass linearly (headroom
   preserved); the mapping is continuous and monotone.
2. Vibrance/saturation: saturation is a plain mix toward Rec.2020 luma;
   vibrance is scaled by (1 - smoothstep(0.25, 0.85, sat)) (protects
   already-saturated colors) and by a hue weight that drops to 0.25 within
   ~15 degrees of 30-degree orange (skin/red protection).
3. Film block (only when `film != null`):
   - halation `halo = Σ w_i * level_i`, luma taken, added pre-curve:
     `filmIn = linear + vec3(1.0, 0.35, 0.10) * halationStrength * halLuma`;
   - `logE = log10(max(filmIn, 1e-6) / 0.18)` per channel; when
     `bwWeights != null` the input is first dotted to mono and a single logE
     is used;
   - characteristic curve: 256x1 RGBA32F LUT, domain logE -4..+4, clamped,
     manual lerp -> linear positive;
   - adjacency (Mackie lines), only when `adjacencyAmount > 0`: per-pixel
     density proxy `D_pix = -log10(max(sceneLuma, 1e-6))` computed from the
     SAME scene sample and formula as the blurred half-res proxy texture
     (`uAdjDen`), so a flat field cancels exactly; the density-domain
     correction `dD = clamp(amount * (D_pix - D_blur), -0.5, +0.5)` is
     applied as `pos *= 10^(-dD)` — adding dD to density multiplies the
     transmittance (linear positive), which IS the density-domain addition,
     applied before the dye matrix (scalar, so it commutes with baseTint);
   - `dyeMatrix` (mat3, row-major, uploaded with transpose=true) applied in the
     DENSITY domain — `f = exp2(dyeMatrix * log2(max(pos, 1e-8)))`, i.e. the
     weighted geometric mean `pos^dyeMatrix`, not the arithmetic `dyeMatrix *
     pos` — then `baseTint` (componentwise). The matrix mixes dye densities,
     and every stage it stands for (dye densities adding, a negative's
     transmittance, an RA-4 layer's dye amount vs log exposure, a print's
     reflection density) is linear there. Rows sum to 1, so both forms agree
     exactly on the neutral axis and to first order near it; they diverge with
     saturation, and the arithmetic form was rotating a saturated red 35
     degrees into orange on the colour-negative path;
   - silver retention (bleach bypass), only when `silverRetain > 0` AND
     `silverLut != null`: `f *= 10^(-silverRetain * silverLut[tS])` where
     `tS` is the pixel's luma-based logE index (the mono path reuses its
     bw-weighted index). After dyeMatrix/baseTint, before grain;
   - grain: in mode 2 (boolean) the density perturbation is computed BEFORE
     the characteristic-curve lookup above and applied by walking the LUT
     index (`t' = t + dt/dD * dD * grainAmount`, clamped), per record; in the
     legacy mode 1 it is added post-curve in linear positive,
     `+ noise * grainSigmaLut[logE index] * grainAmount`, per-channel sigma
     index for color, single shared noise realization for mono. See the grain
     section below;
   - result blended with the non-film path by `filmStrength`.
4. Vignette: radial in crop-frame coordinates (uniform `uCrop` carries the
   crop rect even when the display shows uncropped). Roundness > 0 blends
   toward an aspect-corrected circle, < 0 toward a superellipse (exponent up
   to 8); midpoint maps to start radius 0.15..1.5, feather to the smoothstep
   width; amount is a multiplicative gain `1 + amount * mask` clamped >= 0.
5. Local adjustments (see the section below), only when `uMaskCount > 0`.

## Local adjustments — dodging and burning (v0.6, docs/darkroom.md section 1)

**Where they sit.** At the very END of the develop pass, after the vignette.
These are print operations: the negative has been developed by everything
above, the vignette belongs to the lens that exposed it, and dodging and
burning happen under the enlarger afterwards.

**One pass, not one per mask.** Up to `MASK_LIMIT` = 8 masks are applied by
accumulating their parameter deltas, coverage-weighted, and applying the sum
once. The develop chain issues exactly the same draw calls with 8 masks as
with none (asserted structurally through `GpuPipelineExt.chainWork`, not by a
stopwatch). Per fragment, in mask order:

- coverage `own` comes from the mask's atlas tile (geometric masks) or from
  `lumSelect` against the fragment's own displayed luminance (luminosity
  masks), then inversion, then `amount`;
- `combine` folds it into the running composite exactly as `combineStep()` in
  `web/src/masks/index.ts` does — add is independent, subtract applies only
  where nothing above it does, intersect only where everything above it does;
- the effective coverage weights this mask's parameter deltas into the
  accumulators: exposure (stops), contrast, highlights, shadows, saturation,
  clarity, and a 3x3 print-filtration matrix stored as `M - I`.

Accumulated exposure keeps its stacked authority (clamped to +-8 stops); the
shaping controls are clamped to the +-1 range their maths is monotone over.

**The controls.** Exposure is `c *= exp2(ev)`. Contrast/highlights/shadows go
through `applyToneLocal`, the scene pass's own region machinery (whites and
blacks have no local control, so those terms are absent). Saturation is the
global mix toward Rec.2020 luma. White balance is a RELATIVE shift: the CPU
builds `M = W(tempK + shift, tint + shift) * W(tempK, tint)^-1` per mask and
uploads `M - I`, so a zero shift is exactly nothing against any global white
balance and a non-zero one is what the global control would have done, applied
at the print stage as enlarger-head filtration. Clarity is a mid-frequency
unsharp in the linear domain: `c *= exp2(0.5 * clarity * d)` where `d` is the
pixel's log2 scene luminance against the 1/8-res blur, CLAMPED to one stop
before scaling — so the gain can never leave +-1/2 stop and the control lifts
structure instead of drawing halos (measured: 0.707..1.283x across a hard 2.6
stop step).

**The atlas.** 8 tiles in a 4x2 grid, R8, tile = `min(1024, maxTexture/4)`
(1024 in practice), so 4 MB. A tile stores coverage over the normalized
cropped frame, which makes it resolution-independent: preview, browser
thumbnail and export all sample the same atlas. Tiles are rebuilt only when
their mask's shape digest or the cropped frame's aspect (quantized to 1e-3, so
preview and export rounding do not thrash it) changes. Sampling insets by half
a texel so a bilinear tap cannot reach into the neighbouring mask's tile.

**Masks and the crop.** Per types.ts, masks are normalized in the CROPPED
frame. A mask therefore travels with the crop: re-crop and the mask keeps its
place in the new frame rather than staying on the same piece of subject. That
is measured (`masks.selftest.ts` check 6: a mask at (0.5, 0.5) has its
measured coverage centroid at the centre of the printed output for three
different crops, including one that changes the aspect ratio), and the UI
draws its overlay in the cropped frame so what the photographer places is what
applies. Free rotation is the same statement: the mask lives on the print.

**Where the mask maths lives.** `web/src/masks/index.ts` — pure, DOM-free,
GPU-free, and the definition of record. `FS_MASK` mirrors `radialValueAt` and
`linearValueAt`; the brush is not mirrored at all but rasterized by that
module and uploaded. The GPU harness recovers the coverage the pipeline
actually applied (from an exposure-only mask: `coverage = log2(out/base)/ev`)
and compares it against `rasterizeMask` pixel for pixel, so the shader and the
module cannot drift apart unnoticed (measured rms 0.0003-0.0009, max 0.0032 —
R8 quantization). That module carries its own node selftest
(`node web/src/masks/selftest.ts`, 156/156 checks): per-shape coverage at known
points, feather monotonicity, brush stamping and erasing, luminosity band
selection, the combiner algebra, and resolution independence (the same shape at
2x resolution reproduces the 1x field).

## Grain — boolean point process (v0.4, docs/film-physics.md section 1)

`uGrainMode` selects the path: 0 off, 1 the legacy calibrated-sigma noise
(runtimes that arrive without the film module's `grain` extension), 2 the
boolean model. Everything below is mode 2.

**The model.** A virtual grain lattice of spacing `grainSizePx` (the cell
spacing, a fixed length on film converted to the current render's pixels) with
one grain candidate per cell: hashed sub-cell position, log-normal radius
(CV 0.25, truncated at `radiusTrunc` mean radii), developed with probability
`p = D / kappa` (Bernoulli), where `D` is the record's density above Dmin read
from `uLamLut` and `kappa` is the density at full development. Density is
Nutting's law on the developed grain area, `D = log10(e) * (grain area per
unit area)`; grains overlap heavily (`phi = kappa / log10 e` is 6-9 cell
areas), which is how a real multi-layer emulsion reaches D = 2.5 where a
single tiling layer of opaque discs would saturate at 0.36.

**Two regimes of the same model**, blended over `cell = 0.35..0.7 px` with
amplitudes `sqrt(1-w)` / `sqrt(w)` so the two independent draws sum to the
model variance rather than to a weighted average of it:
- *Monte-Carlo* (cells resolvable): `uGrainSamples` low-discrepancy points
  (R2 sequence, per-pixel random offset) over the pixel footprint, each tested
  against the surrounding cells; the estimate is the mean grain multiplicity,
  i.e. the aperture integral of the grain field. Sample count adapts to how
  many cells a pixel spans (8 at cell >= 1 px, 16 below).
- *Analytic large-aperture limit* (the common case: at 35 mm the lattice is a
  few hundredths of a pixel): a per-pixel Gaussian with exactly this model's
  variance, `var(D) = (kappa * psi * D - D^2) * cell^2`, `psi = E[a^2]/E[a]^2`.
  The `-D^2` term is the binomial ceiling: grain fades again as development
  saturates.

**Clumping.** Grains are not independent; the visible structure of film sits
at the stock's quoted grain size, several times the crystal. A single-octave
quintic value-noise field at `clumpCells * cell` modulates the local density
log-normally (`exp(c*n - c^2/2)`, mean-preserving). Its amplitude fades as
`min(1, sqrt(corrArea) * clumpPx)` once its correlation area drops below a
pixel, which is what keeps preview, browser tile and export describing the
same film. One octave, not three: the octave stack the old grain used puts
measurable steps in the radially averaged power spectrum.

**Application.** Per record, in the DENSITY domain, as a walk along the
characteristic curve: `t' = t + dt/dD * dD` with `dt/dD` from `uDtLut`, so a
negative's grain is printed through the paper curve instead of being added to
the printed positive. Colour stocks get three independent realizations with
per-layer cloud sizes (`uGrainLayer`, blue-sensitive layer coarsest) and a
soft, area-preserving cloud edge (`uGrainSoft`); B&W gets one hard-disc silver
realization shared by r, g and b.

Coordinates are `fragPx = frameUV * uFrame`, so the realization is anchored to
the image, not the screen — stable under crop, zoom and pan; seeded by
`grainSeed` (uint uniform, three decorrelated per-layer seeds).

## Automatic halation (docs/product.md finding 6)

`FS_SPEC` renders a 1x1 RGBA16F measurement of the frame's specular content:
one fragment stratified-samples the scene on a 48x48 grid through the SAME
soft-knee bright-pass the halation source uses, coverage-weighted by the scene
alpha so the out-of-frame border of a rotated image is excluded from both
numerator and denominator. The develop pass divides the reference specular
fraction (2% of the frame) by the measurement, clamped to 0.4..2.5, and scales
the halation tint by it. The pass runs only when the halation control sits at
its default (`FilmRuntimeExt.halationAuto`), which is the "auto" position; any
other value is the plain multiplier it always was.

## Uniform names

| program | uniforms |
|---|---|
| scene (`pScene`) | `uSrc` (unit 0), `uOriented`, `uFrame`, `uRot`, `uOrient`, `uFlip`, `uWb` (mat3), `uExposure`, `uRegions` (vec4: highlights, shadows, whites, blacks in -1..1), `uContrast` |
| bright (`pBright`) | `uTex` (0), `uUvScale` |
| blur (`pBlur`) | `uTex` (0), `uStep`, `uUvScale`, `uUvMax` |
| blit (`pBlit`) | `uTex` (0), `uUvScale` |
| density (`pDensity`) | `uTex` (0), `uUvScale` |
| spec (`pSpec`) | `uTex` (0), `uUvScale` |
| develop (`pDevelop`) | `uScene` (0), `uCurveLut` (1), `uFilmLut` (2), `uSigmaLut` (3), `uHal0` (4), `uHal1` (5), `uHal2` (6), `uAdjDen` (7), `uSilverLut` (8), `uLamLut` (9), `uDtLut` (10), `uSpec` (11), `uMaskAtlas` (12), `uLocalBlur` (13), `uSceneScale`, `uHalScale0..2` (vec4: uv scale xy, uv clamp zw), `uAdjScale` (vec4, same layout), `uFrame`, `uHalWeights`, `uHalTint`, `uHalAuto`, `uFilmOn`, `uMono`, `uBwWeights`, `uDyeMatrix` (mat3), `uBaseTint`, `uFilmStrength`, `uGrainAmount`, `uGrainSizePx`, `uGrainSeed` (uint), `uGrainMode`, `uGrainKappa`, `uGrainPsi`, `uGrainRadCells`, `uGrainLogSigma`, `uGrainRadTrunc`, `uGrainClump` (vec2: lattice in cells, log-amplitude), `uGrainLayer` (vec3), `uGrainSoft`, `uGrainSamples`, `uAdjAmount`, `uSilverRetain`, `uVibrance`, `uSaturation`, `uCrop`, `uVig` (vec4: amount, midpoint, roundness, feather), `uMaskCount`, `uMaskC[8]` (kind, combine, inverted, amount), `uMaskA[8]` (exposure stops, contrast, highlights, shadows), `uMaskB[8]` (saturation, clarity), `uMaskL[8]` (luminosity lo, hi, feather, tile index), `uMaskWb[8]` (mat3, relative filtration minus identity), `uAtlas` (cols, rows, half-texel inset), `uLocalBlurScale` (vec4), `uClarityOn` |
| mask (`pMask`) | `uKind` (0 radial, 1 linear), `uShape` (vec4), `uParam` (angle, feather, inside, frame aspect) |
| display (`pDisplay`) | vertex: `uQuad`, `uViewport`, `uYSign`, `uUvRect`; fragment: `uTex` (0), `uCsc` (mat3), `uDither`, `uStage`, `uClipWarn`, `uProof` (0 off, 1 relative, 2 perceptual), `uProofM` (mat3), `uProofBack` (mat3), `uProofWarn`, `uProofPaper`, `uPaperW`, `uPaperB` |
| lens (`pLens`) | `uSrc` (0), `uDims`, `uLens` (vec4: k, red radial scale, blue radial scale, vignette) |
| nr (`pNr`) | `uTex` (0), `uTexel`, `uNr` (vec4: tap spacing px, luma sigma in stops, chroma guide sigma, defringe), `uNrMix` (luma mix, chroma mix) |
| capture (`pVc`) | `uX` (0), `uEst` (1), `uBlur` (2), `uGain`, `uClamp` (stops) |
| usm (`pUsm`) | `uBase` (0), `uBlur` (1), `uAmount`, `uDither`, `uUvA`, `uUvB` |

The develop pass gained, in v0.7: `uPerspOn`/`uPersp`/`uZoom` (on the scene
program), `uWheelsOn`, `uHslOn`, `uCLift`, `uCGamma`, `uCGain`, `uHslHue[8]`,
`uHslSat[8]`, `uHslLum[8]`, `uHslC[8]`, `uHslWL[8]`, `uHslWR[8]`.

## White balance

`colormath.ts`: Kelvin -> xy via the Kim et al. (2002) Planckian-locus
approximation; tint moves the assumed scene illuminant along the
iso-temperature line in CIE 1960 uv (perpendicular to the locus, |tint| = 150
-> |Duv| = 0.05; positive tint offsets the source white toward green so the
adapted image renders magenta). Bradford CAT from that illuminant to 6500 K on
the same locus, wrapped in Rec.2020 <-> XYZ. `tempK = 6500, tint = 0` is an
exact identity (early return). Higher tempK renders warmer (verified).

## Caching / allocations

- Programs compiled once; uniform locations cached per program.
- Chain FBOs (scene/develop/halation) are padded: allocation rounded up to a
  64-px granularity and grown monotonically (`ensureTargetPadded`), shrinking
  only when the needed alloc drops below 75 % of the current one — a rotate
  drag whose bbox changes per-frame performs zero GL reallocations. Rendering
  uses the logical viewport; samplers scale UVs by logical/alloc
  (`uUvScale` / `uSceneScale` / `uHalScale*`), and the padding band is kept
  cleared to `vec4(0)` so edge taps match the out-of-frame convention. Exact-
  size targets (histogram, export finishing) still use `ensureTarget`.
- Curve LUT rebuilt only when the numeric hash of `state.curve` changes;
  film LUT/sigma/silver textures re-uploaded only when the `FilmRuntime`
  reference changes (`silverLut` uploads only when non-null; when the
  runtime has no silver LUT the develop pass binds the black fallback and
  `uSilverRetain` is forced to 0, so stale texture content is never read);
  WB matrix recomputed only when (tempK, tint) changes.
- Chemistry defaults are inert: `uAdjAmount`/`uSilverRetain` are 0 whenever
  the features are off, both shader branches are `if (x > 0.0)` guarded, and
  the adjacency chain (`adjA`/`adjB` padded half-res RGBA16F targets, counted
  in the export VRAM estimate) is not even allocated until the first render
  with `adjacencyAmount > 0`.
- The render loop performs zero allocations. `readHistogram()` reuses its
  four `Uint32Array`s and returns the same `Histogram` object each call —
  consumers that need to diff successive histograms must copy.
- Export resources (full-res source texture, chain FBOs, finishing FBO) are
  created per call and deleted in a `finally` block.

## Row order / orientation convention

v = 0 is the image top everywhere. FBO row 0 therefore holds the top image
row, which means `readPixels` output is already top-row-first: export buffers
need no CPU flip (verified: red top-left test patch lands at offset 0). The
canvas display pass flips y in the vertex shader instead.

## Verified behavior (headless Chrome + SwiftShader, real pipeline)

22/22 checks: mid-grey 0.18 -> sRGB 118 exact; +1 EV -> 162; bypass parity;
identity film LUT ~= passthrough; grain raises histogram variance and is
seed-deterministic; halation shifts brights toward red; B&W path is exactly
r=g=b; vignette darkens; curve pull darkens; tempK 10000 warms; orient 90 +
rotate 10 + crop renders; export dims match the cropped rotated bbox; 8-bit vs
16-bit parity (max diff 0.0026, = dither amplitude); 16-bit mid-grey 0.4614
(expected 0.4613).

Chemistry (v0.2, `selftest/run.mjs` — bundles `selftest/entry.ts` with
esbuild, drives headless Chrome + SwiftShader, exercises the real pipeline
via the 16-bit dither-free export path; run
`node web/src/gpu/selftest/run.mjs`), 10/10 checks:
- adjacency on a 0.05/0.6 step (amount 0.6, radius 8 px): bright side
  overshoots 52284 -> 62202 and dark side undershoots 16238 -> 13249 near
  the edge (16-bit counts), far field unchanged; baseline has no edge
  structure; flat field max delta 18/65535 (half-float density-proxy
  quantization only).
- silver retention (retain 0.6, linear-ramp LUT to 1.6 D): luma 33269 ->
  19355, encoded chroma 22487 -> 13999 on a flat color patch; inert
  (bit-identical) when `silverLut` is null.
- off-toggle: with both features engaged the render differs in every RGB
  component; re-rendering with a chemistry-disabled runtime afterwards is
  bit-identical to the pre-engage render (no GL state leakage; the disabled
  path is byte-exact the pre-chemistry pipeline).

Boolean grain (v0.4, `grain.selftest.ts` — same bundle-and-drive pattern,
runs on SwiftShader by default and on the real GPU with `GRAIN_GL=hw`; it
renders flat patches at known densities and walks every pixel back through the
pipeline's own transforms into density before measuring), 30/30 checks on both
renderers:
- **rms granularity at D = 1.0 through a 48 µm aperture**, measured against
  the datasheet: Tri-X 16.4 vs 17 (0.965x), Velvia 50 9.31 vs 9 (1.035x),
  Acros 100 7.05 vs 7 (1.008x), Portra 400 10.94 vs 11 (0.994x), Ektar 100
  8.10 vs 8 (1.013x) — all inside +-4%, band +-15%. Recovered mean density
  0.996-1.009 (the recovery itself is validated by that). Measured at a
  reduced grain amount and scaled back, because the printable window of a
  negative is ~+-0.45 D and full-amplitude excursions at D = 1 leave it;
  linearity in `grainAmount` is checked over a 4x range (spread 1.001).
- **skewness of the per-pixel density distribution** (one lattice cell per
  pixel, 3 s.e. = 0.010, no truncated tails):
  Velvia 50 +0.405 / +0.171 / -0.011 / -0.260 at p = 0.30 / 0.50 / 0.75 / 0.85;
  Provia 100F +0.410 / +0.214 / -0.063 / -0.171. Monotone, and the sign flips.
  Legacy filtered noise as the control: +0.489 / +0.549 — no coverage
  dependence at all. Aperture dependence at p = 0.85 (Provia): -0.117 (1 px),
  -0.117 (2 px), -0.083 (4 px), -0.044 (8 px), i.e. strongest where the
  aperture is comparable to a grain, as counting statistics should be.
- **radially averaged power spectrum**: ripple against a 7-bin moving average
  1.00 dB (boolean) vs 1.91 dB (legacy octave stack) — no octave banding — and
  a low/Nyquist power ratio of 2.0 (the clump rolloff).
- **seed stability**: same seed bit-identical; a different seed changes
  65526/65536 pixels with sigma 0.0714 vs 0.0715.
- **preview/export consistency**: 48 µm granularity 0.0168 / 0.0161 / 0.0166
  at declared 3000 / 6000 / 12000 px (spread 1.045); a 2x export downsampled
  to preview scale lands within 6.4% of the direct preview render; the
  Monte-Carlo path (cell 1.00 px) and the analytic path (cell 0.15 px) match
  the model's variance for their aperture to 0.876x and 0.909x (the
  Monte-Carlo estimate sits low because grains partly overlapping the aperture
  contribute clipped areas, which the closed form does not model).
- **automatic halation**: total halation energy across a sparse-specular frame
  and a 35%-blown frame spreads 6.4x with a fixed strength and 2.3x on auto;
  the local glow outside a small specular rises 11728 -> 18591 while the blown
  frame's falls 18147 -> 9329 (16-bit counts).
- **cost per frame at 2560x1707** (render + histogram readback, interleaved
  A/B passes, minimum of 8): hardware GL (ANGLE/Metal, Apple Silicon) 1.0 ms
  no film, 1.6 ms film block, **3.1 ms with boolean grain (+1.5 ms)** vs 2.6 ms
  with the legacy noise (+1.0 ms) — inside the 16 ms frame budget with 5x
  headroom. SwiftShader: 160.3 / 166.7 / 179.5 ms (+12.8 ms) vs +4.8 ms legacy.
  The Monte-Carlo branch costs 172.3 ms/frame on hardware at cell = 1 px; it is
  only reached above 0.35 px cells (see judgment call 9).

Local adjustments (v0.6, `masks.selftest.ts` — same bundle-and-drive pattern;
run `node web/src/gpu/masks.selftest.ts`, or `MASKS_GL=hw` for the real GPU),
41/41 checks on both renderers:
- a +1 stop radial dodge measures **2.0000x** at its centre and leaves every
  pixel outside the mask **bit-identical**; the feather falls monotonically
  across the edge and is exactly 0 well outside it.
- recovered coverage vs `web/src/masks/index.ts`, over a whole 192x128 frame:
  radial rms 0.0003 / max 0.0032, radial-outside 0.0004 / 0.0026, linear
  0.0008 / 0.0026, brush 0.0009 / 0.0028 (R8 tile quantization is 1/255).
- add / subtract / intersect each match `combineStep()` pixel for pixel
  (rms 0.0002-0.0003), amount 0.5 measures 0.4996, inversion is exact.
- controls: contrast +100 opens a 4.00x tonal ratio to 13.92x; highlights -100
  takes 0.238 EV off the bright end and 0.000 EV off the dark one (shadows
  +100 the mirror image); saturation +60 lifts chroma 0.408 -> 0.789;
  filtration +2500 K raises R/B 4.22 -> 6.25 and -2000 K drops it to 2.22,
  while a zero shift is bit-identical against a global 8200 K / +12 tint;
  clarity +100 raises a step edge 1.183x on the bright side and 0.707x on the
  dark side with the whole gain range inside 0.707..1.283x (the promised
  +-1/2 stop), goes the other way at -100, and leaves a flat field untouched.
- luminosity masks select the asked-for band of the displayed range (0.477 to
  0.721 measured for a 0.45..0.75 band with 0.05 feather), reach full coverage
  inside it, touch nothing outside it, and FOLLOW the render: a +1 EV print
  moves the selected band to a different part of the same ramp.
- crop: the measured coverage centroid of a centred mask lands at
  (0.497, 0.496), (0.495, 0.496) and (0.496, 0.494) of the printed output for
  no crop, a half-frame crop and an aspect-changing crop.
- off-toggle: no masks, a disabled mask, and a mask with every control at zero
  are each bit-identical to the pre-darkroom pipeline; the ninth mask is
  dropped while the first eight still print.
- **cost per frame at 2560x1707** (render + histogram readback, minimum of 24
  interleaved passes, film-free scene, hardware GL / ANGLE-Metal on Apple
  Silicon, idle machine, three runs): mask-free 1.1 ms, **1 mask 1.2-1.3 ms
  (+0.1 to +0.2 ms)**, **8 masks 2.1-2.3 ms (+1.0 to +1.2 ms, 0.13-0.15 ms per
  mask)**, 8 masks + clarity 2.1-2.3 ms — clarity's blur chain runs at 1/8
  resolution and does not register above the noise. Dragging one of the eight
  (a tile rebuilt every frame) is inside the noise of the steady frame
  (+-0.1 ms). Under heavy machine load the same harness reported 3.2 / 3.4-4.0
  / 5.9-8.0 ms; the ratios held, which is what the check asserts on. The
  develop chain issues 2 draw calls with 0, 1 and 8 masks alike (7 with
  clarity: three downsamples and two blur passes); a per-mask chain re-run
  would be 16. SwiftShader: 190 / 198 / 266 / 276 ms.

## Detail, lens, perspective, colour and proofing (v0.7, docs/darkroom.md 4-7)

Where each block sits and what it is:

- **Noise reduction is before the film block.** The luma half is a 5x5
  bilateral whose range term is in STOPS (0.35 at strength 100), so it behaves
  the same in a shadow and in a highlight; the chroma half is a guided filter
  over a wider spatial support whose weights depend on LUMA differences only —
  a chroma-similarity weight would preserve exactly the blotches the control
  exists to remove. Chromaticity is `c / luma`, so the two halves never touch
  each other's domain. Defringe re-uses the same neighbourhood: purple
  (r and b above g) or green chromaticity is pulled toward neutral in
  proportion to the local normalized luminance gradient.
- **Capture sharpening is a truncated deconvolution, not an unsharp mask.**
  Two Van Cittert iterations `e_{n+1} = e_n + a (x - G e_n)` against a Gaussian
  of the stated radius — the first terms of the Neumann series for `G^-1`. It
  is applied as a luminance gain on the original colour (so it cannot invent
  chroma) and the gain is clamped to +-1 stop, which is a bound the harness
  checks rather than a hope.
- **Print sharpening is last and is measured in millimetres on the print.**
  `radius_px = (radiusMm / printLongEdgeMm) * longEdgeOfTheSurfaceBeingWritten`,
  clamped to 0.3..10 px — the whole realistic range lands inside (0.12 mm on a
  300 mm print at 300 dpi is 1.4 px; 0.60 mm is 7.1 px) and the panel prints
  the resulting pixel figure so a saturated radius is visible, not silent.
- **Perspective is composed into the existing resample.** The keystone is a
  projective map in the frame's normalized coordinates, applied inside
  `FS_SCENE` before the existing unrotate; aspect is area-preserving
  (`ax * ay = 1` exactly); `PerspectiveState.rotate` is added to `rotateDeg`
  for both the shader and the rotated bounding box. The chain issues the same
  number of draws with and without perspective — asserted structurally through
  `chainWork.draws`, not timed.
- **The colour head and the wheels are one operation.** The highlight wheel's
  r/g/b IS the enlarger filtration: `filtrationFromWheel` /
  `wheelFromFiltration` in `optics.ts` convert both ways with 100 units = 1.00
  density and +-100 wheel units = +-1.70 density (= the frozen 0..170 range).
  The common component of the three filters is neutral density, so it is
  subtracted out (one filter always reads 0, as a printer dials) and the
  shader's gain is luma-normalized — which is what makes the two
  representations render identically rather than merely similarly.
  `useFiltration` picks which one is authoritative; the panel keeps them equal,
  so the switch is a no-op on a synced state.
- **The colour editor's eight ranges partition the hue circle.** Raised-cosine
  weights over the gaps between neighbouring centres sum to exactly 1, so a
  range crossfades into its neighbours and cannot move their centres. The
  centres arrive as uniforms because the names (Red, Orange, ...) are DISPLAY
  hues while this pass works in Rec.2020: `optics.ts` converts them once
  (sRGB's green sits at 93.5 degrees in Rec.2020), rather than doing a matrix
  round trip per fragment that would have to clip everything outside sRGB.
- **Soft proofing is one transform on every path.** The display pass converts
  to the destination's primaries, flags anything outside [0,1] with the current
  space's fwd matrix, applies the intent (relative = the minimal desaturation
  toward luma; perceptual = that plus a 6 % pull on every colour so
  near-boundary relationships survive), converts back to sRGB and optionally
  maps the result into the paper's white and black. A single state-bound
  `ProofSession` in `optics.ts` supplies the matrices/paper to the canvas, the
  `renderDisplay` probe and the export (one-shot and banded); the export only
  switches off the flat-grey marker paint. The harness proves preview and
  export are pixel-exact for the same state and that off returns the baseline.

## Verified behavior, v0.7 (`optics.selftest.ts`)

Run `node web/src/gpu/optics.selftest.ts` (SwiftShader; the driver is
Windows-compatible and auto-detects Chrome) or with `OPTICS_GL=hw`. The
focused consistency suite is `node web/src/gpu/proof-consistency.selftest.ts`
(30 checks, A1-A5). Every number below is measured through `exportRender`
(16-bit, dither-free) or through `renderDisplay`, against a synthetic source
built by applying the exact inverse of the correction under test.

- **noise reduction**: variance of a noisy flat field 9.01e-4 / 2.05e-4 ->
  1.22e-4 / 1.92e-5 (x0.127, i.e. 7.9x cleaner) at strength 80, while the
  contrast across a hard step keeps **99.79 %** of its height.
- **the order** (the whole point of section 4): with a stock active and noise
  reduction at 100, the sensor-noise variance falls from 2.487e-4 to 7.816e-6
  (x0.031) while the FILM GRAIN variance goes 2.642e-4 -> 2.656e-4, i.e.
  **x1.005 — unchanged**. Measured by variance decomposition over the four
  combinations of (noise reduction on/off) x (grain on/off), since the two
  noises are independent.
- **capture sharpening**: on a step blurred by exactly the PSF it is told to
  invert (sigma 1.2 px), the steepest one-pixel rise goes x1.433, and the
  largest excursion anywhere on the frame is 0.241 stops against the +-1 stop
  bound.
- **print sharpening**: the halo of a step edge falls to 0.3173 of its peak at
  the Gaussian's sigma, so that distance IS the radius. 0.60 mm on a 300 mm
  print at 500 px predicts 1.00 px and measures 0.85 px; on a 150 mm print it
  predicts 2.00 px and measures 1.74 px — a ratio of 2.044 against the 2.0 the
  print size implies. (The 15 % low bias is the 9-tap kernel's truncation at
  2 sigma; it is consistent between the two sizes, which is what the scaling
  check pins down.) Amount 0 is bit-identical.
- **distortion**: a line at 0.62 of the half-frame, bowed **2.93 px** by a
  synthesized barrel lens, comes back straight to **0.009 px** of residual
  curvature at the matching slider.
- **lateral CA**: red+blue edge displacement against green **1.766 px ->
  0.023 px**.
- **keystone**: a trapezoid whose top/bottom width ratio is **1.442** squares
  to **1.000** (128 px and 128 px), and the chain issues 2 draws with and
  without perspective.
- **colour**: filtration -> wheel -> filtration is exact to 7.11e-15 printing
  units; wheel -> filtration -> wheel preserves the channel differences to
  0.00e+0; and the round-tripped wheel and the Y/M/C readout both render
  **max |delta| 0/65535** against the original wheel. 55Y on the head takes the
  blue channel x1.713 and the red x0.883 — adding yellow filtration prints less
  yellow, as it does in a darkroom.
- **HSL**: luminance +60 on the Green range measures **0.2966 stops** against
  the 0.300 predicted, the largest change at any other band centre is
  **2.1e-4** stops (0.07 % of it), and the neighbours at 90 and 150 degrees
  read 0.2107 and 0.1756 — a crossfade, not a snap.
- **proofing**: a Rec.2020 green that lands at (-0.409, 0.847, -0.053) in sRGB
  is painted 128,128,128 on **768/768** of its pixels with **0** false
  positives on the in-gamut neutral beside it; FOGRA39 paper simulation takes
  white 255,255,255 -> 255,235,205 and black 0,0,0 -> 36,32,27 (Dmax 1.75 =
  1.8 % reflectance). The proof-consistency harness
  (`proof-consistency.selftest.ts`, 30 checks) additionally measures that for
  all five spaces the `renderDisplay` preview and the 16-bit export agree at
  **max |delta| 0/255 (100 % exact)**, the banded and one-shot exports are
  sample-identical, switching proof off returns preview and export to the
  exact unproofed baseline, a colour that is sRGB-out but Display-P3-in is
  flagged on 1024/1024 cells under sRGB and 0/1024 under P3 (and repainted on
  switch back), and a rapid sRGB -> P3 sequence ends on the P3 frame only.
- **off-toggles**: engaging detail, lens, perspective or colour changes 14k-18k
  components of the render, and switching each back off is bit-identical to the
  render before it was ever engaged.

**Bit-identity against the pre-v0.7 pipeline** is a golden master, not an
argument: `baseline.selftest.ts` renders 14 scenes (clean digital, tone+WB,
curve, film, halation, adjacency, silver, legacy grain, boolean grain,
geometry, vignette, masks, clarity, mono) through the real pipeline and
compares an FNV-1a digest of every 16-bit component against
`selftest/baseline.json`, which was recorded from the pipeline as it stood
BEFORE this work. All **14/14 scenes are bit-identical** afterwards. Re-record
deliberately with `BASELINE_WRITE=1 node web/src/gpu/baseline.selftest.ts` and
say why in the commit.

## Deviations / judgment calls

1. **Grain preview scale**: the shader implements
   `coords = frameUV * (framePx / grainSizePx)` with `framePx` in the pixels
   of the CURRENT render, so it needs `grainSizePx` expressed in that render's
   own pixels. The integration layer already provides exactly that — do NOT
   apply the scaling again anywhere else:
   - preview: `main.ts` (`updateFilmRuntime`) builds the runtime against
     full-res dims and then multiplies `grainSizePx` by
     `previewW / fullW` before handing it to `render()`;
   - export: `web/src/export/index.ts` multiplies `grainSizePx` by the
     source downscale factor when `maxDim` shrinks the export source.
   Grain is therefore physically consistent between preview and export up to
   the preview's resolution limit.
2. **Grain placement**: mode 2 (boolean) perturbs the DENSITY per record
   before the characteristic-curve lookup, by walking the LUT index — so a
   negative's grain goes through the neg->print conversion and shows the
   asymmetric shadow/highlight grain of a real print. The legacy mode-1 path
   still adds its noise after `dyeMatrix`/`baseTint` in linear positive.
3. **Curve domain**: the tone curve operates on sRGB-encoded values (standard
   editor behavior); scene-referred values > 1.0 pass through linearly.
4. **zoom 0 (1:1)**: one texel of the current source (preview texture) per
   canvas pixel; true full-res 1:1 would need full-res pixels at render time.
5. **Bypass geometry**: the "before" view shows the un-rotated, un-cropped
   source per the "source directly through only the display color transform"
   contract wording; zoom/pan still apply so the view stays navigable.
6. **Halation without film**: the halation chain only runs inside the film
   block (`FilmRuntime` carries `halationStrength`); clean-digital renders
   skip those passes entirely.
7. **`adjacencyRadiusPx` scale**: like `grainSizePx`, it is interpreted in
   the pixels of the CURRENT render's source. The integration layer must
   scale it by the same preview/export downscale factor it already applies
   to `grainSizePx` (main.ts for preview, export module for `maxDim`
   exports); the gpu module applies no additional scaling.
8. **Adjacency density proxy is pre-tone-curve**: both the half-res proxy
   and the develop pass's per-pixel proxy are computed from the P0 scene
   texture (post WB/exposure/regions/contrast, pre tone-curve/vibrance),
   which keeps them in the same domain as the film block's logE input and
   guarantees flat-field cancellation. The blurred proxy lives in an
   RGBA16F target, so the cancellation is exact to half-float precision
   (measured max 18/65535 on a flat field), not bit-exact.
9. **Silver LUT index for color stocks**: `silverLut` is one density per
   logE index, but the color path has three per-channel logE values; the
   shader uses the Rec.2020-luma logE of the film input (`filmIn`), matching
   the "luma-weighted layer densities" definition in docs/chemistry.md. The
   mono path reuses its bw-weighted index.
10. **Where the Monte-Carlo branch actually runs.** The grain lattice is at
    the CRYSTAL scale (0.13-0.45 µm for the stocks in the set, derived from
    their published granularity), so on a 35 mm frame it is 0.02-0.11 px even
    at 12000 px across: the analytic large-aperture limit is the path that
    renders essentially every real image, and it is exact there — the Monte
    Carlo would be estimating an integral whose answer is a Gaussian with the
    variance the analytic path uses directly. The Monte-Carlo branch takes
    over above 0.35 px cells, which needs either a ~40000 px source across
    35 mm or the grain-size control pushed far up (or a small-format/large
    grain combination). It costs 171.8 ms/frame at 2560 px there, which is not
    interactive; the sample count already adapts (8 above one cell per pixel,
    16 below), and going further would mean fewer samples than the doc's
    minimum of 8. This is the honest trade: the branch that is reachable in
    practice is fast and exact, the branch that is exotic is slow.
11. **Skew of the density distribution.** The sign flip the model produces
    comes from Bernoulli development against a finite grain population. The
    log-normal radius dispersion the model also carries (CV 0.25, per
    docs/film-physics.md) contributes a POSITIVE third cumulant that partly
    cancels it, which is why the measured flip lands between p = 0.75 and
    p = 0.85 rather than exactly at p = 0.5, and why it is strongest through
    an aperture comparable to a grain (numbers in the section above). Both
    effects are physical; neither is tuned.
12. **Halation auto normalizes total halation energy**, not the local glow.
    Dividing the stock strength by the measured specular fraction makes the
    added halation across a frame roughly frame-independent (measured 6.4x ->
    2.3x across a 35x change in specular area); the local glow around one
    highlight still differs between frames, which is correct — a highlight
    surrounded by more bright area really does receive more scattered light.
    The clamp (0.4..2.5) keeps the measurement from ever inverting the
    control.
13. **Mask atlas tile resolution.** Tiles are square and capped at 1024 px, so
    at a 2560 px preview a mask is upsampled ~2.5x. Every mask the UI can
    place except one is smooth at that scale, and the measured agreement with
    the CPU rasterizer is R8-quantization-limited (rms <= 0.0009). The
    exception is a radial with feather 0: its edge is resolved at tile
    resolution, so a hard-edged card lands within ~2.5 px of where an infinite
    rasterization would put it. A burning card in a darkroom has a softer edge
    than that; the trade buys a tile that is rebuilt in well under a
    millisecond and never per frame.
14. **Local adjustments are applied after the vignette**, i.e. last in the
    chain. The vignette models the taking lens and the masks model the
    printing; the physical order is capture, film, print.
15. **Accumulated parameters are clamped.** Stacked masks can sum past the
    range one control offers. Exposure keeps its stacked authority (a burn on
    a burn is a longer burn, clamped only at +-8 stops); contrast, highlights,
    shadows, saturation and clarity are clamped to +-1 because their maths is
    only monotone / bounded there.
16. **The luminosity domain is the DISPLAYED tonal range.** `LuminosityMask`
    carries both wordings in types.ts: the field comments say "0..1 over the
    displayed tonal range" and the interface docstring says "the same
    log-exposure domain the film block works in". The implementation follows
    the field comments — the fragment's sRGB-encoded luminance at the end of
    the develop pass — because that is the scale the histogram and the panel's
    two handles speak, and because a print's tone range is what a printer
    selects on. The docstring is a contract wording to reconcile. The
    luminance is the Rec.2020 luma of the develop pass's own output, encoded
    with the sRGB transfer function; the display pass converts primaries
    first, so a heavily saturated colour can read a percent or two away from
    what the histogram shows. Neutrals — which is what a tone-range selection
    is aimed at — are exact.
17. **`LocalAdjust.paperGrade` is not implemented.** A local paper-grade
    override needs the print module of docs/darkroom.md section 3, which does
    not exist in the pipeline yet; the field is carried through EditState
    untouched and the UI offers no control for it rather than a dead slider.
18. **Brush tiles are rasterized on the CPU.** A stroke is a polyline with
    hardness and flow, i.e. data, not uniforms. `web/src/masks` rasterizes it
    per stroke over the strokes' own bounding boxes and the tile is uploaded;
    only the mask that changed is redrawn, and only when it changes.
19. **Reading of `MaskCombine`.** types.ts puts `combine` on the adjustment
    ("how a mask combines with the ones above it") while every adjustment also
    carries its own parameters. The implementation keeps both alive: each
    adjustment applies its OWN parameters, and `combine` decides the coverage
    it applies with — add is independent, subtract applies only outside the
    composite above it, intersect only inside it. A first mask set to subtract
    or intersect therefore behaves as "nothing above me to carve or meet":
    subtract is unconstrained, intersect applies nowhere.
20. **No lens correction profile is available to read.** docs/darkroom.md
    section 5 asks for lens corrections "read from the RAW metadata where the
    camera provides a correction profile". The frozen contract cannot deliver
    that: `ImageMeta` (types.ts) carries the lens NAME and nothing else — no
    distortion, vignetting or CA coefficients — and `GpuPipeline.render` /
    `exportRender` are never handed the metadata at all. `LensState.useProfile`
    is therefore carried through and honoured as a UI state, the manual path is
    fully implemented, and the panel says plainly that no profile can be read
    rather than offering an Auto that quietly does nothing. Closing this needs
    (a) `ImageMeta` (or a sibling type) to carry the coefficients rawler
    exposes, and (b) a way to hand them to the pipeline — the contract gap is
    reported rather than worked around.
21. **The two CMYK proofing targets are a matrix approximation, and say so.**
    A browser has no colour-management module, so GRACoL and FOGRA39 are
    modelled as the RGB hull of the characterization data's solid overprints
    (red = M+Y, green = C+Y, blue = C+M) on its paper white, with the black
    point from the data set's Dmax. That reproduces the gamut boundary and the
    paper — which is what a soft proof is for — and not ink limits, GCR or dot
    gain. The three RGB targets use their published primaries and are exact.
22. **Print sharpening is applied to the surface being written**, so the
    preview sharpens for the size the print is displayed at and the export
    sharpens for the export's pixel dimensions. Both follow the one rule
    (millimetres on the print -> pixels), which is why a 6000 px export and a
    1200 px screen view of the same photograph look consistent at their own
    scales rather than one of them lying. The consequence to know: the halo you
    see at fit-zoom is narrower in file pixels than the one in the exported
    file, because it is a smaller print.
23. **Print sharpening rings at the frame border in the preview.** The unsharp
    mask runs on the display result, which composites the print over the stage
    colour, so a band `radius` px wide at the edge of the image sees the stage.
    At realistic radii (about 1 px) it is invisible; on an export the whole
    target is picture, so the export is unaffected.
24. **The colour editor works in the display's hues, not the working space's.**
    The eight range centres are converted from sRGB hue angles into Rec.2020
    once, on the CPU (`HSL_CENTERS_WORKING`), so "Green" selects the colours
    the photographer sees. The conversion is exact at full saturation and value
    and drifts a few degrees at low saturation (sRGB 120 deg lands at 94.7 in
    the working space at s=0.45,v=0.6 against the 93.5 the centre was computed
    at); the measured leakage into a neighbouring band's centre is 0.07 % of
    the change applied, which is what the alternative — a matrix round trip per
    fragment that clips everything outside sRGB — would have cost far more to
    beat.
25. **Soft proofing is one state-bound binding across preview, markers and
    export.** The proof lives in the display pass; `GpuPipelineExt.renderDisplay`
    mirrors the canvas (proof + clipping/gamut warning) into an off-screen
    RGBA8 buffer so the pass is measurable without a screenshot. Since the
    consistency fix every proof draw resolves through the pipeline's single
    `ProofSession` (`optics.ts`), whose lifecycle is bound to the current
    `ProofState`: off -> inactive frame and no proof branch; enabled in X ->
    X's shared matrix/paper bundle; X -> Y -> rebind before the draw; off ->
    on -> rebind the current space. The canvas, `renderDisplay`, `exportRender`
    and the banded `exportRenderBand` all pass the same session (the export
    uses `exportProofOf`, which keeps the gamut-warning paint screen-only), so
    preview and file are pixel-exact for the same state. `renderThumbnail` and
    the histogram still pass `proof = null`. `proof-consistency.selftest.ts`
    is the local, browser-driven verification of the A1-A5 guarantees.
