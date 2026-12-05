# lumiere — deep film physics (phase 4 design, v0.4.0)

Replaces the remaining phenomenological shortcuts with measured-physics models.
The bar: rendered output must MATCH published measurements (RMS granularity,
MTF, spectral response), verified numerically in the harness — not "looks
filmic".

## 1. Grain: boolean point-process model (replaces filtered noise)

Real grain is a random boolean model: developed silver grains are opaque discs
at Poisson-distributed positions with a log-normal radius distribution; density
is area coverage (Nutting), and perceived granularity is the counting
statistics of grains inside the observation aperture. Reference model: Newson,
Delon, Galerne — *A Stochastic Film Grain Model* (resolution-independent
boolean model with Monte Carlo rendering).

GPU implementation (per pixel, in the develop pass or a dedicated grain pass):
- The film plane is divided into a virtual grain lattice at the grain scale
  (cell size = mean grain diameter, from the stock's grainSizeUm and format
  mapping). Each cell holds at most one grain candidate with a hashed
  (seed-stable) position jitter and log-normal radius (σ_r ≈ 0.25 of mean).
- Development is Bernoulli per grain: p = local development probability from
  the pixel's exposure through the SAME characteristic curve machinery
  (p chosen so expected area coverage reproduces the target density:
  D = -log10(1 - coverage) inverted → coverage = 1 - 10^-D).
- The pixel aperture integrates grain coverage: supersample the boolean field
  over the pixel footprint (N=8-16 stratified samples over the disc-overlap
  test of the 3x3 neighboring cells), giving true binomial counting noise,
  correct exposure-dependent skew (low coverage: positively skewed; high
  coverage: negatively skewed — filtered Gaussian noise has neither), and a
  power spectrum that follows the aperture/grain geometry instead of an
  arbitrary octave falloff.
- Color negatives: grains are per-layer dye CLOUDS — larger effective diameter
  (~1.5-2x the silver grain), softer edge (Gaussian disc profile), per-layer
  size differences (blue-sensitive/yellow layer coarsest), three independent
  realizations. B&W: hard silver discs, single realization.
- Downscale/preview correctness: when one output pixel covers many grains, the
  Monte Carlo aperture integration converges to Gaussian with EXACTLY the
  binomial variance — so the existing calibrated σ path becomes the automatic
  large-aperture limit (blend over grainSizePx < ~0.5 px) and preview/export
  stay consistent.
- Density-domain application per layer BEFORE the neg→print conversion, so
  negative grain prints through the paper curve (asymmetric shadow/highlight
  grain in the final positive, as in real prints).

VERIFICATION (mandatory, in the harness):
- Rendered RMS granularity at D=1.0 measured through a 48 µm-equivalent
  aperture matches the stock's datasheet value within ±15%.
- Skewness of the density distribution flips sign between low and high
  coverage; filtered-noise output would fail this.
- Radially-averaged power spectrum shows the boolean-model rolloff (no octave
  banding artifacts); seed-stable across renders; preview vs export
  realizations match where scales overlap.

### What actually ships (measured, 2026-08-08)

Implemented and verified, with one correction to the sketch above that matters
for how the result should be described.

The grain lattice sits at the CRYSTAL scale — 0.13-0.45 µm for the stocks in
the set, solved from their published rms granularity — so on a 35 mm frame a
cell is 0.02-0.11 px even at 12000 px across. The Monte-Carlo aperture
integration therefore does not run on real images: the **analytic
large-aperture limit is the path that renders essentially every frame**, and it
is exact there, because with thousands of crystals under one pixel the boolean
field's aperture integral *is* a Gaussian with the variance the analytic path
uses directly. The Monte-Carlo branch takes over above 0.35 px cells (roughly a
40000 px source across 35 mm, or the grain-size control pushed far up).

So the honest claim is: **the boolean point process derives the grain, and the
renderer draws from its exact limit distribution.** The measured consequence is
granularity within 4% of datasheet values for all five tested stocks with no
per-stock fudge — a number filtered noise cannot reach by construction, since
its amplitude is not tied to any physical crystal count.

The skewness sign-flip acceptance test (positive at low coverage, negative at
high) is a validation of the MODEL, measured on the Monte-Carlo branch. It does
not describe shipped renders, and it should not be quoted as if it did: at
normal magnification the real photograph has no measurable skew either, for
exactly the same central-limit reason. The test earns its place as proof that
the model is a counting process rather than noise wearing the name — the legacy
filtered-noise path was run as a negative control on the same patches and showed
no coverage dependence at all (+0.489 / +0.549 where the model gives +0.405 to
-0.260).

Also shipped: halation strength adapts to the frame's measured specular content
(a single 1x1 fragment, no readback), applied continuously with the user control
as a multiplier of the adapted baseline rather than switching on at one slider
value.

## 2. Spectral color: derived matrices (replaces hand-tuned dyeMatrix)

- Encode published SPECTRAL SENSITIVITY curves (log sensitivity vs wavelength,
  380-720 nm, ~20 nm samples) per stock layer, and spectral DYE DENSITY curves
  (normalized c/m/y absorption + minimum density) per stock family — both are
  printed in Kodak/Fujifilm datasheets.
- Taking side: spectrally upsample the working-space RGB (Mallett-Yuksel-style
  basis over Rec.2020 primaries is sufficient for reflective scenes) →
  integrate against layer sensitivities → per-stock 3x3 taking matrix from
  linear Rec.2020 to layer exposures, computed OFFLINE by a generator script
  (tools/spectra/) that emits TS data; runtime cost unchanged.
- Rendering side: layer densities → spectral transmittance via dye density
  curves → viewed against the process-correct illuminant (slides: D65
  projection; negatives: printed through paper sensitivities then viewed D50)
  → CIE XYZ → Rec.2020. Precomputed as either a 3x3 + 1D curves or a small
  3D LUT (17^3) per stock when the matrix approximation drifts >2 ΔE.
  **Not met, and now measured**: `tools/spectra/generate.mjs` reports the 3x3's
  residual against its own spectral render, and at 0.6 D from neutral it is
  20 ΔE\*ab on the colour negatives and 9-11 on the reversal stocks. The hue is
  close (2.9° mean, 8.4° worst case); most of that ΔE is lightness and chroma,
  which the curves and `baseTint` own. The 3D LUT the criterion asks for is
  still the open item.
- The rendering 3x3 mixes DENSITIES (`pos^M`), not linear positives (`M·pos`):
  the dye densities add, the negative's transmittance is 10^-D, an RA-4 layer's
  dye amount is linear in log exposure, and the print's reflection density is
  linear in dye amount — the chain is a matrix in log and nowhere else. The two
  forms coincide on the neutral axis (rows sum to 1) and diverge with chroma,
  so getting this wrong is invisible to a grey-axis check and rotates saturated
  hues. See SOURCES.md, "the rendering matrix mixes DENSITIES".
- Hand-tuned dyeMatrix remains only for stocks with no published spectra
  (flagged in SOURCES.md).
- Cross-processing and temperature crossover keep operating in density domain
  on top — unchanged.
- VERIFY: a 24-patch ColorChecker rendered through Portra 400 + print must
  land within published/reference render distances (sanity vs known
  film-scan references, documented tolerances); neutral axis stays neutral
  through the full spectral path for every stock (ΔE < 1 for greys).
- VERIFY, off the neutral axis: a grey-axis check cannot see a rendering matrix
  applied in the wrong domain, because every rows-sum-to-1 mixing rule agrees
  on a grey. Saturated patches at several exposures must hold their hue through
  every stock within a stated budget, with the reversal path as the control.

## 3. Film MTF (new)

Light diffusion in the emulsion softens detail before grain: apply the
stock's published MTF (e.g. Portra 400: ~50% at 40 cyc/mm) as a separable
approximation in film-frame space (radius scales with format exactly like
grain). Implemented as a small Gaussian-mixture fit to the MTF curve, applied
to the pre-grain image in the film block. VERIFY: slanted-edge measurement in
the harness reproduces the datasheet MTF50 within ±20% at 35mm scaling.

## 4. Halation PSF (upgrade)

Parameterize physically: light transmitted through the emulsion reflects off
the base (strength = 1 - antihalation absorption; CineStill = no AH layer),
re-exposing primarily the red-sensitive layer with an annular-ish PSF whose
radius follows base thickness x2 and whose weight follows the red layer's
sensitivity. Falloff exponential with distance; current 3-level Gaussian chain
is re-fit to that PSF instead of ad-hoc 0.5/0.3/0.2 weights. B&W stocks get
their (weaker, neutral) halation. VERIFY: point-source render shows the
expected radial profile; CineStill red ring visibly wider than Portra.

## 5. Reciprocity failure (optional, from EXIF)

When the source exposure time exceeds ~1 s, offer a "simulate reciprocity"
toggle: effective exposure follows t^p (Schwarzschild, p per stock ~0.62-0.9),
per-layer p differences produce the real long-exposure color crossover
(tungsten-shift on color neg). Off by default; a development aid chip shows
"reciprocity: -0.7 EV, +8 CC green" style info when active.

## Sequencing

Runs AFTER the library/design phase lands (film + gpu modules are untouched by
that phase's builders, but integration/verify files overlap). Builders:
grain (gpu+film split per ownership), spectra generator + film data, MTF +
halation, verify extensions. The measurement harness assertions above are the
acceptance gate; no "looks right" sign-offs.
