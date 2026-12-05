# Film module data sources

How the numbers in `index.ts` were derived. Characteristic curves are encoded
as `[logE, density]` control points with logE re-centered so 0 = metered middle
grey (datasheets plot absolute log H lux-seconds; for an ISO S negative the
metered mid-grey exposure sits ~1.1 logE above the 0.1-over-fog speed point,
for reversal roughly at log H = log10(10/S)). Densities are absolute
(base+fog included); color negatives use Status M conventions (orange mask:
red record lowest base density, blue highest), reversal uses Status A.

Where a manufacturer publishes a value it is used directly and cited. Where a
value is not published (Ilford grain, several base densities read off small
plots), it is marked *estimated* — derived from the published curve plots,
comparative reviews, and the physics constraints (ISO speed fixes the toe
position; the plotted slope fixes gamma).

## Verified against datasheets

- **Fujichrome Velvia 50 (RVP50)** — Fujifilm Product Information Bulletin
  AF3-0221E2 (fetched and read for this dataset). Diffuse RMS granularity 9
  (48 µm aperture, D = 1.0 above Dmin) — section 17. Characteristic curves
  (section 19, Status A): Dmin ~0.11, Dmax ~3.75-3.8, steep straight section
  ~1.6-1.9, hard shoulder into Dmax below log H −2, clear by log H +0.5. The
  encoded G curve follows that plot; R/B are scaled per the plotted channel
  spread (R tops lower than G/B).
- **Fujifilm Neopan 100 Acros** — Fujifilm AF3-083E: diffuse RMS granularity 7
  (48 µm, D = 1.0 above Dmin), orthopanchromatic spectral sensitivity (reduced
  red response). bwWeights [0.19, 0.46, 0.35] encode the ortho-pan bias.
- **Kodak Tri-X 400 (400TX)** — Kodak publication F-4017: diffuse RMS
  granularity 17, contrast index ~0.56-0.62 at normal development (gamma 0.62
  encoded), base+fog ~0.25 *(estimated from curve plot)*.

## Kodak color negatives

- **Portra 400** — Kodak E-4050: characteristic curve (Status M, log H ref
  −1.44): long straight line with per-layer gammas ~0.55-0.65 (encoded R 0.57 /
  G 0.60 / B 0.63), soft toe, no shoulder before +3 logE. Kodak publishes Print
  Grain Index rather than rms for C-41; grainRms 11 *(estimated, consistent
  with PGI ranking Portra 400 between Portra 160 and consumer 400 stocks)*.
- **Portra 160** — Kodak E-4040: slightly lower contrast and finer grain than
  Portra 400. grainRms 9 *(estimated)*.
- **Ektar 100** — Kodak E-4046: marketed "world's finest grain" color negative;
  higher gamma (~0.65-0.71 encoded) and saturation. grainRms 8 *(estimated)*.
- **Gold 200** — Kodak consumer datasheet (E-4043 family): consumer contrast
  (gamma ~0.63-0.70), earlier shoulder, warm balance. grainRms 12 *(estimated)*.

## Fujifilm color

- **Superia X-TRA 400** — Fujifilm AF3-141E family: consumer 400 with the
  4th (cyan-sensitive) layer; slightly green-forward palette, gamma ~0.60-0.68.
  grainRms 13 *(estimated)*.
- **Provia 100F (RDP III)** — Fujifilm AF3-0223E: diffuse RMS granularity 8,
  neutral balance, average gradient ~1.5, Dmax ~3.5.

## Kodak reversal

- **Ektachrome E100** — Kodak E100 technical data (2018 reissue, publication
  CAT/E100): "extremely fine grain" RMS 8, neutral balance, Dmax ~3.5, base
  density ~0.2.
- **Kodachrome 64** — discontinued; no surviving official curve publication at
  datasheet quality. Curve *(estimated)* from archival K-14 literature and
  scans: gamma ~1.6-1.7, Dmax ~3.4, characteristic dark neutral shadows and
  red/teal separation (encoded in the dye matrix). grainRms 10 *(estimated)*.

## Ilford black & white

Ilford technical information sheets publish curves but not rms granularity;
grain values are *estimated* relative to the verified Kodak/Fuji anchors
(Tri-X 17, Acros 7).

- **HP5 Plus 400** — long straight line, gamma ~0.65, fog ~0.22. grainRms 15.
- **FP4 Plus 125** — gamma ~0.68, fog ~0.17. grainRms 11.
- **Pan F Plus 50** — steep (gamma ~0.78), low fog ~0.13. grainRms 8.
- **Delta 3200** — EI 3200 (ISO speed ~1000-1250 per Ilford's own sheet):
  high fog ~0.35, low contrast (~0.55), coarse grain. grainRms 20.

## Kodak T-Max P3200 / CineStill

- **T-Max P3200 (TMZ)** — Kodak F-4001: diffuse RMS granularity 18, EI 3200
  push film (true speed ~800-1250), extended red sensitivity (bwWeights
  [0.35, 0.40, 0.25]), high fog.
- **CineStill 800T** — Kodak Vision3 500T (5219) technical data (H-1-5219)
  without remjet: cine gamma ~0.55 all layers, extended latitude (straight to
  +3 logE), tungsten balance (cool baseTint). Halation 0.9: the remjet
  anti-halation backing is removed, producing the signature red-orange halos.
  grainRms 11 *(estimated from Vision3 fine-grain claims)*.

## Model constants

- **RMS granularity convention** — Kodak/Fuji: rms of density fluctuation
  ×1000, read at net diffuse density 1.0 through a 48 µm aperture (stated in
  F-4017, AF3-0221E2, AF3-083E).
- **Grain statistics** — boolean point process (v0.4, docs/film-physics.md
  section 1), replacing the earlier phenomenological variance curve. The
  developed image is a random boolean model of opaque grains; density follows
  Nutting's law on the developed grain area,
  `D = log10(e) · (grain area per unit area)`, and the fluctuation measured
  through an aperture of area A over a lattice of spacing L with Bernoulli
  development `p = D / kappa` is
  `var(D) = (kappa·psi·D − D²)·L²/A`, `psi = E[a²]/E[a]²`.
  The first term is the classic Selwyn/Nutting law (`var ∝ D·a_eff/A`, with
  `a_eff = E[a²]/E[a]` the area-weighted mean grain area); the `−D²` term is
  the binomial ceiling. Reference model: Newson, Delon, Galerne, *A Stochastic
  Film Grain Model* (IPOL 2017) — resolution-independent boolean model with
  Monte-Carlo rendering; classical granularity theory: Selwyn (1935),
  Nutting (1913), and Dainty & Shaw, *Image Science* ch. 8.
  - **What is derived rather than assumed**: the lattice spacing L and the
    mean grain radius are SOLVED from each stock's published rms granularity
    at D = 1.0 through the 48 µm aperture, together with `kappa` (the density
    at full development, taken from the stock's own developed density range).
    For Tri-X that yields a 0.33 µm lattice with 0.9 µm mean grain diameter —
    the right order for its silver halide crystals — and reproduces rms 17 by
    construction (checked per stock in the film selftest, and measured off
    rendered patches in `web/src/gpu/grain.selftest.ts`).
  - **Clumping**: half of the datasheet variance (`CLUMP_VARIANCE_FRACTION`)
    is assigned to a Cox-process intensity modulation at the stock's *quoted*
    grain size, which is several times the crystal size — the standard
    explanation for why perceived grain is coarser than the crystals
    (Dainty & Shaw ch. 8; Zwick & Brothers, "RMS granularity: determination
    of just-noticeable differences", 1977). The split is the one modelling
    choice in the calibration; both terms are pinned together by the
    datasheet number.
  - **Log-normal radius, CV 0.25** per docs/film-physics.md, truncated at 1.9
    mean radii so the shader's cell neighbourhood is bounded; the moments used
    in the calibration are those of the truncated distribution.
- **Neg->print composition** — RA-4 paper density gamma ~2.4-3.0, grade-2 B&W
  paper ~1.9; overall reproduction gamma ~1.3-1.4 (color) / ~1.15 (B&W),
  matching classic tone-reproduction literature (Hunt, "The Reproduction of
  Colour"; Jones tone-reproduction diagrams).
- **Expiry** — dark fog roughly doubling per decade at room temperature for
  chromogenic emulsions, strongly temperature-dependent (Arrhenius); "one stop
  per decade" photographer's rule bounds the speed-loss rate; cyan-fastest /
  yellow-slowest dye fade ordering per Wilhelm Imaging Research ("The
  Permanence and Care of Color Photographs", ch. 5) — applied to reversal;
  raw-stock aging of negatives modeled as blue-sensitive-layer-first speed
  loss (fast emulsions decay first), which is what turns printed expired
  negatives warm.

## Format frame sizes

35mm full frame 36×24 mm (long edge 36 mm); 120 as 6×6 (56×56 mm); large
format 4×5 in, long edge 127 mm.

## Development chemistry (docs/chemistry.md, v0.2)

### Developer profiles

Character values (`solvency`, `acutance`, `compensating`) are 0..1 model
parameters ranked from the developer literature — primarily Anchell & Troop,
"The Film Developing Cookbook" (solvent vs acutance developer taxonomy), the
manufacturer datasheets below, and long-standing darkroom consensus. They are
*rankings on a defined scale*, not measured quantities; the scale is anchored
so D-76 stock (the granularity measurement reference) is neutral for grain.

- **Kodak D-76 (stock)** — Kodak publication J-78. 100 g/L sodium sulfite:
  the classic high-solvency fine-grain reference. Mild edge effects, nearly
  no compensation at stock strength, full box speed. `solvency 0.6` defines
  the neutral point (datasheet granularity is measured after D-76-class
  development).
- **D-76 1+1** — J-78: dilution halves the effective sulfite concentration
  (less solvent action, slightly coarser but sharper), adds mild
  compensation. Same contrast target at its own (longer) time.
- **Kodak XTOL (stock)** — Kodak J-109: ascorbate developer, finest
  grain-to-speed trade of the Kodak line, and the only one with a documented
  *speed increase* (~1/4-1/3 stop) at full strength. `solvency 0.75`,
  `speedShiftStops 0.25`.
- **Rodinal 1+25 / 1+50** — Agfa/ADOX Rodinal literature: p-aminophenol,
  essentially no silver solvency at working dilutions -> maximum grain
  sharpness and acutance; ~1/4-1/3 stop true speed loss is the accepted
  figure. 1+50 doubles the compensating character of 1+25.
- **Kodak HC-110 dil. B (1+31)** — Kodak J-24: moderate-solvency liquid
  concentrate, slightly contrasty at Kodak's published times.
- **Ilford DD-X 1+4** — Ilford technical sheet: "speed-enhancing fine grain"
  push developer; ~1/3 stop speed gain, slightly elevated fog under push.
- **Rodinal stand 1+100** — community-standard (semi-)stand practice, 60 min,
  minimal agitation: extreme dilution exhaustion -> strongest compensation
  and edge effects, mild shadow-speed gain, lower overall CI
  (`gammaRate 0.9`).

### Kinetics and push/pull

- Saturating development `gamma(t) = gamma_inf (1 - exp(-k t))` is the
  standard first-order development model (James, "The Theory of the
  Photographic Process"). `gamma_inf/gamma_std` 1.5 (B&W) / 1.35 (color,
  runs closer to completion) calibrates the model so the manufacturer push
  convention (~+50 % time/stop, Kodak F-4017 and Ilford push tables; pull
  ~-20 %/stop, gentler) yields CI gains of ~0.10-0.14 per pushed stop with
  diminishing returns, matching Kodak's published pushed-CI curves.
- Fog +0.02-0.04 per pushed stop and grain +~15 %/stop: Kodak/Ilford push
  guidance and the P3200/Delta 3200 datasheets (both are "push films" whose
  elevated fog documents the trend).
- True shadow speed gains only ~0.3 stop per pushed stop (Kodak and Ilford
  both state that push processing raises contrast, not film speed); encoded
  as a 0.3-stop logE curve shift per stop, with the toe-preserving reshape
  keeping the deep toe in place.
- B&W time/temperature: manufacturer time-temperature charts correspond to a
  rate doubling per ~9 C (Ilford's chart: 20 C -> 24 C cuts times by ~30 %).

### Color process

- **C-41**: color developer 3:15 at 37.8 +-0.15 C (Kodak Z-131). **E-6**:
  first developer 6:00 at 38.0 C (Kodak Z-119). Temperature error drives
  per-layer gamma divergence (the layers' coupler/developer activation
  energies differ) -> crossover cast; the +-0.15 C spec tolerance is the
  evidence that single-degree errors are visible.
- **Cross-processing** is phenomenological, encoded per the common results:
  E-6 film in C-41 gains ~1.3-1.4x gamma, crossed toe/shoulder color, extra
  saturation and a warm fogged base; C-41 in E-6 yields a flat, dark positive
  behind the orange mask with lifted blacks.
- **Bleach bypass** (ENR / skip-bleach): retained developed silver adds
  near-neutral density proportional to the silver image on top of the dyes —
  modeled from the actual per-layer density math (luma-weighted developed
  density above base), not a saturation slider.

### Adjacency

Mackie-line edge effects arise from lateral developer/byproduct diffusion in
the emulsion; the relevant diffusion length is of order 0.1-0.2 mm (James;
edge-effect literature), encoded as 150 µm and scaled to source pixels through
the film format exactly like grain size. Agitation replenishes developer at
the surface: continuous agitation nearly eliminates edge effects, reduced and
stand agitation strengthen them (0.3x / 2x / 4x model factors).

### Development times (label)

Base times for Tri-X 400 at 20 C per developer: D-76 stock 6:45 and 1+1 9:45
(Kodak F-4017), HC-110 B 7:30 (F-4017), XTOL stock ~7:00 (J-109), Rodinal
1+25 7:00 / 1+50 13:00 (Massive Dev Chart), DD-X 1+4 ~8:00 (Massive Dev
Chart, *approximate*), stand 1+100 60:00 (convention). Per-stock multipliers
relative to Tri-X are read from the Massive Dev Chart D-76/ID-11 column
(*approximate*): HP5+ 7:30, FP4+ 8:30, Pan F+ 6:30, Acros ~7:00, Delta 3200
10:30 and P3200 11:00 (both at EI 3200). Times scale by the push factor and
the 9 C rate doubling and are rounded to 5 s.

## Printing paper (docs/darkroom.md section 3, v0.6)

The print is a second photographic material with its own characteristic curve.
Its contrast axis is not a slider: variable-contrast papers are specified by
their **ISO range R** (ISO 6846:1992), the log exposure range the paper renders
between the two density points 0.04 above base and 0.90 × Dmax, multiplied by
100. Every grade in `PAPER_STOCKS` is a published R.

### ISO range per grade

- **Ilford Multigrade RC Deluxe** — *MULTIGRADE RC PAPERS technical
  information, Oct 2020* (fetched and read for this dataset; ilfordphoto.com
  /wp/wp-content/uploads/2021/01/MULTIGRADE-RC-Papers-J20.pdf). "ISO Range (R)"
  table, MULTIGRADE RC DELUXE (NEW) row, filters 00–5: **160, 130, 110, 90, 70,
  60, 50** (no filter: 90). The same sheet gives ISO speed P240 for filters
  00–3 and P220 for 4–5, i.e. the hard grades really are a little slower; the
  model re-anchors middle grey per grade instead, which is what a test strip
  does, so grade changes contrast without changing overall print brightness.
  The document also states the twelve filters run 00–5 in half steps and that
  MULTIGRADE papers respond to toning, selenium recommended for display prints
  "there may be some change in image colour depending on the dilution".
- **Ilford Multigrade FB Classic** — same "ISO Range (R)" table format in the
  MULTIGRADE FB CLASSIC technical data sheet, filters 00–5: **170, 140, 110,
  95, 80, 60, 50**. Read through a search index rather than fetched directly
  (ilfordphoto.com serves that PDF behind a 403 to non-browser clients), so it
  carries slightly less confidence than the RC table above — the numbers are
  consistent with the FB paper being a longer-scale sheet than the RC one at
  every grade, which is what the product is.
- **Kodak Polymax Fine-Art** — Kodak publication **G-24** (June 2005; fetched
  and read). "ISO Paper Speed and Range", F (glossy) surface, per Polymax
  filter −1, 0, ½, 1, 1½, 2, 2½, 3, 3½, 4, 4½, 5+: R **180, 130, 130, 120, 120,
  110, 110, 100, 90, 80, 70, 50**. Kodak publishes every half filter, so none
  of the Polymax half grades are interpolated. The same page carries the ANSI
  **LER-to-grade-number** classification used to sanity-check the whole grade
  axis — grade −1 ≥ 2.0, 0 = 1.7, 1 = 1.4, 2 = 1.15, 3 = 0.95, 4 = 0.80,
  5 = 0.65, down to 0.50 — which puts Ilford's own grade-2 R 95 and Kodak's
  R 110 both inside the grade-2/grade-1 band, as the makers label them.
- **Grade axis mapping.** `PaperState.grade` runs 0..5 in half steps with
  0 = the softest filter (Ilford "00", Kodak "−1") per types.ts, so 0.5 = the
  maker's "0", 1 = grade 1, and so on. Half grades Ilford does not publish are
  interpolated **geometrically** (a grade step is a contrast ratio): the half
  grade between R 110 and R 95 is √(110×95) = 102.
- **RA-4 colour paper** is manufactured in a single contrast, so its grade
  table carries one value at every grade. R 90 is chosen to reproduce the
  module's previous colour print gamma (2.4 straight line, 2.31 here) and sits
  inside the 0.8–1.0 log exposure range published for chromogenic papers —
  which is exactly why a colour negative has so little exposure latitude.

### Base white, Dmax, toe and shoulder

Reflection densities are calibrated to the published ranges for each support
and surface rather than to a single measured sheet, and are marked *estimated*:

- Glossy fibre (baryta), **Dmax 2.10, Dmin 0.045** *(estimated)*. Kodak G-24's
  own characteristic-curve plots for the F surface run to just above 2.0
  reflection density; Ilford describes MULTIGRADE FB CLASSIC as having
  "improved maximum density" and "rich deep blacks".
- RC pearl, **Dmax 1.90, Dmin 0.030** *(estimated)*. A pearl/lustre surface
  scatters at the first surface, which is what costs it the last ~0.2 density
  of black against a glossy sheet; the modern RC base (titanium dioxide plus
  optical brighteners) is the whitest of the three, so it is the reference
  white the module's POS_MAX ceiling is anchored to.
- Kodak Polymax Fine-Art, **Dmax 2.05, Dmin 0.035** *(estimated)*; G-24 calls
  the support "brilliant white" with "optical brighteners in the emulsion and
  base" for "crisp, bright whites and neutral image tone", so it is modelled
  with a neutral base tint where the baryta sheet gets a warm one.
- **Base tint** is a per-channel density on the support (±0.006–0.01 density),
  i.e. the colour of the paper white: warm for baryta, faintly cool for the
  brightened RC base, neutral for Polymax and RA-4.
- **Toe and shoulder hardness** are the per-stock shape data (`toeHardness`,
  `shoulderHardness`, in 1/density). They are constrained rather than free: the
  ISO calibration fixes the straight-line gamma once they are chosen, and the
  values used put grade-2 gamma 5–7 % above the average gradient and the whole
  curve about 1.2 log exposure wide from base to Dmax, which is what published
  grade-2 paper curves look like. The fibre sheet gets the softer shoulder (a
  longer approach to a deeper black) and the RC pearl the firmer one.

### Print exposure and middle grey

Print exposure is log paper exposure: one stop is log10(2) = 0.301 at every
point of the picture. Middle grey is placed 0.856 density above the paper base
— the print-exposure reference a dodge or burn is measured against. That number
is also what the module's previous idealized paper put middle grey at, so
attaching a Print block does not move a photograph's overall brightness.

### Toning

Toners replace or coat the developed silver, so both their colour and their
covering-power change are proportional to the silver present — which is what
makes toning density-dependent rather than a colour overlay.

- **Selenium** converts silver to silver selenide. The reaction "proceeds from
  the image surface inward, and from the deepest densities outward — the
  deepest shadows shift first" (darkroom-fyi, *Selenium Toning for Archival
  Permanence*), and the literature figure for the density gain is **+0.05–0.10
  Dmax** at archival dilutions, with the colour shift growing from "minimal
  visible change" at 1:20 through "mild cool-purple in shadows" at 1:9 to a
  strong purple-brown at 1:3. Encoded as conversion q^1.6 (shadows first),
  covering-power gain +8 % of the image density at full strength (+0.17 Dmax,
  i.e. the 1:3 end of that range; amount ≈0.3 gives the quoted 0.05), and a
  cool purple hue vector.
- **Sepia** (bleach and redevelop) converts the whole image to silver sulfide,
  which covers less than silver: "there is always some highlight density loss
  with sepia toning" (Photrio, *Controlling sepia toning*). Encoded as full
  conversion, −3 % density overall plus a loss weighted as (1−q)² toward the
  light tones, and a warm brown hue vector — so the midtones warm and the
  highlights lift, and Dmax gives up about 0.06.
- **Gold** "works largely by coating the silver grains with colloidal gold,
  rather than converting them" (camera-wiki, *Toning*), and reaches the finest
  grains — the light tones — first, giving blue-black tones. Encoded as
  conversion (1−q)³ (highlights first), a small +2 % density and a blue hue
  vector.
- **Split toning** hands the print over from the first bath to the second above
  the split density, with a crossover 0.15 of the density range wide so the
  transition is continuous, as a split-toned print's is. With no second toner
  there is no split and the first bath has the whole print.
- Hue vectors are **luma-neutralised** (their Rec.2020-weighted sum is zero),
  so a toner's lightness effect comes only from its covering-power terms and
  its hue is a pure rotation.

### Dry-down

A print reads about **1/6 stop darker dry than wet**, the figure quoted in
docs/darkroom.md and the reason printers pull a test strip a touch light. It is
modelled as +0.050 density on the image tones (fading in from the base, which
carries no silver and does not dry down) plus a 0.04 reduction of Dmax. In
enlarger terms that is a ~1/12 stop exposure correction, the darkroom rule of
thumb of "give it about 10 % less".

## Deep film physics (docs/film-physics.md sections 2-5, v0.7)

### Spectral colour (section 2)

The dye matrix is no longer hand-tuned. `web/src/film/spectra.js` is generated
by `node tools/spectra/generate.mjs`, which integrates encoded spectral
sensitivity and dye-density curves against the CIE 1931 2° observer and the
process-correct illuminants and emits, per stock, a **taking matrix** (linear
Rec.2020 → relative layer exposure) and a **rendering matrix** (layer density →
linear Rec.2020). Both are row-normalised, so they carry the layers' spectral
crosstalk and nothing else — the stock's colour BALANCE stays where the module
already kept it, in `baseTint`, instead of being applied twice.

**The rendering matrix mixes DENSITIES, and that is not a detail.** The gpu
applies it as `pos^M` — `exp2(M · log2(pos))` — not as `M · pos`. Every stage
the matrix stands for is linear in density and only approximately linear in
transmittance: the image dyes' densities add, the light a negative passes is
10^−D of the enlarger lamp, an RA-4 layer's dye amount is linear in the LOG of
the exposure it received, and the print's reflection density is linear in that
dye amount. So the generator differentiates log(out) against log(pos), and the
runtime composes the layers geometrically.

Through v0.7 it did neither: the generator differentiated out against pos and
the shader mixed arithmetically. The numbers came out almost identical either
way — at the neutral point where the derivative is taken, out and pos are
equal, so the two Jacobians differ only by a factor of 1 — which is exactly why
this was invisible. The coefficients were right and the domain was wrong. Rows
summing to 1 makes both forms map a grey to itself EXACTLY and agree to first
order beside it, so the grey-axis checks passed at 3 ΔE\*ab while a saturated
red went 35° into orange on every colour negative: the print stage puts about
0.25 of off-diagonal into the matrix, and mixing that arithmetically injects a
quarter of the dominant record into the other two, which is a desaturating hue
rotation that grows with chroma.

**How well the 3x3 tracks the model it reduces.** The generator measures this
itself and prints it per stock, so the claim is reproducible rather than
remembered. It walks the density triple away from neutral in the six directions
orthogonal to the grey axis — which is what a saturated colour is — at radii
0.2 / 0.4 / 0.6 D, and compares both compositions against `renderExact`:

| | density (shipped) | arithmetic (through v0.7) |
| --- | --- | --- |
| colour negative | 2.85° mean, 8.4° max, 20.1 ΔE\*ab | 10.2° mean, 37.9° max, 37.8 ΔE\*ab |
| reversal | 2.85° mean, 7.4° max, 8.6-11.1 ΔE\*ab | 2.2° mean, 8.3° max, 7.3-10.1 ΔE\*ab |

On the colour-negative path the density domain is better by a factor of 3.6 in
mean hue and 4.5 in worst case. On the reversal path the two are within a
couple of degrees of each other in either direction — the off-diagonals there
are 0.03-0.05, where an arithmetic and a geometric mix differ by second-order
terms — so a single rule serves both and the reversal rendering barely moves.
The residual is the part of the spectral model that is not a matrix at all.

End to end, through the curves and on real scene colours, the same change takes
Portra 400's mean hue error against the exact render from 9.6° to 7.1°
(24.2 → 16.4 ΔE\*ab), Superia 400's from 11.6° to 6.8°, and Velvia 50's from
6.5° to 3.5°. The saturated-colour section of the film selftest is the standing
check, and it carries the arithmetic mix as a positive control.

**Colorimetric data, and how it is checked.** The CIE 1931 2° observer and the
D65/D50 relative SPDs are the published 10 nm tables (CIE 15:2004 tables 1 and
T.1); illuminant A and the 3200 K/3000 K tungsten sources are Planckian.
Rather than trusting the transcription, the generator computes the white points
from its own tables: D65 → (0.3127, 0.3291) against the published (0.3127,
0.3290), D50 → (0.3457, 0.3586) against (0.3457, 0.3585), illuminant A →
(0.4476, 0.4075) against (0.4476, 0.4074). The Rec.2020 → XYZ matrix derived
from the BT.2020 primaries comes out as 0.63680 0.14464 0.16873 / 0.26263
0.67812 0.05925 / 0 0.02808 1.06005, matching ITU-R BT.2020 — and its middle
row is the `LUMA_W` the module already used.

**Spectral upsampling.** RGB → spectrum uses a Mallett-Yuksel-style
decomposition: three non-negative basis spectra that sum to exactly 1 at every
wavelength, so a neutral RGB upsamples to a perfectly flat reflectance and the
neutral axis is exact by construction. The basis is solved for the **Rec.709**
primaries, not Rec.2020's, and a Rec.2020 triple is expressed in it through the
exact linear conversion. Solved directly against Rec.2020 the optimiser
degenerates: two of those primaries are outside the reflectance gamut, and the
measured primary errors are 47.7 / 62.4 / 6.4 ΔE\*ab with a basis of three
disjoint blocks. Against Rec.709 the errors are **5.64 / 3.91 / 0.37 ΔE\*ab**
and the curves look like the published Mallett-Yuksel set. Sum-to-one holds to
1.1e-16.

**Sensitivity and dye curves.** Datasheets print these as PLOTS. What is
quotable from a plot without a digitiser is the peak wavelength, the
half-height wavelengths on each flank and the yellow-filter cut-off, so each
layer is encoded as an asymmetric-Gaussian mixture set to those points. These
are **reconstructions of the published curves, not digitisations of them**, and
they are per FAMILY rather than per stock, because the sensitising dye sets are:
Kodak modern C-41 (Portra 160/400, Ektar 100, Gold 200 — red 650, green 550,
blue 455 nm), Fuji C-41 (Superia X-TRA, with the fourth cyan-sensitive layer
visible as a 500 nm shoulder on the magenta record), Kodak Vision3 500T
(CineStill 800T — red extended to 700 nm), Fuji E-6 (Velvia, Provia — 665 /
545 / 445), Kodak E-6 (E100 — 660 / 545 / 450), K-14 (Kodachrome 64 — 640 /
545 / 440), and three black-and-white sensitisations. Image dyes are encoded as
a principal band plus explicit UNWANTED absorption bands (a chromogenic cyan
absorbs green, a magenta absorbs blue), C-41 / E-6 / K-14 sets separately, with
K-14's the cleanest.

**The orange mask is modelled, not tinted.** A coloured coupler that survives
development absorbs in exactly the band the dye that did not form would have
absorbed wrongly, so the unwanted absorption becomes independent of exposure.
Encoded as a masking efficiency (0.88-0.90 for the C-41 stocks, 0 for E-6 and
K-14, which have no mask). Leaving it out — the first version of this
generator — inflated the print's green-into-red crosstalk from 0.197 to 0.302.

**Status filters.** ISO 5-3 Status M (camera negatives) 436 / 538 / 638 nm and
Status A (reversal and prints) 436 / 546 / 640 nm, ~50-60 nm FWHM. The width
matters: the ratio between a narrow read band and a broad display primary is
exactly what separates a printing density from a colorimetric one, and it lands
in the rendering matrix's diagonal.

**The print stage.** A colour negative is rendered the way it is actually
looked at: through RA-4 paper (sensitivities placed at the negative's dye
peaks, deep red for the cyan record so the mask matters least) under a 3000 K
enlarger lamp, viewed under D50 and adapted to the pipeline's D65. Enlarger
filtration is not a free parameter — it is fixed by requiring a neutral
negative to print neutral, which is what a lab does. Reversal stocks are
rendered directly under D65.

**What the spectral path costs in parity.** This is the number
docs/film-physics.md asks about, and it is not small. Measured on the 24-patch
ColorChecker through the full film block, each rendering normalised to its own
white patch (film selftest section 8.4):

- **Grey axis: better.** Maximum chroma along the six neutral patches falls
  from 1.63-6.10 ΔE\*ab (hand-tuned) to 1.12-3.73 (spectral), on every stock.
  Both derived matrices map a neutral to a neutral to better than 1e-5, so the
  residual is the film's OWN layer-gamma crossover — Portra's records run
  0.57 / 0.60 / 0.63 — which lives in the characteristic curves and is real.
- **Scene fidelity: much better.** Mean distance from the scene falls from
  13.4-32.4 ΔE\*ab to 7.4-12.6 on every stock. That is the check that says the
  derived matrices are a model rather than a look.
- **Parity with the previous rendering: NOT met.** Mean 13.1-29.9 ΔE\*ab, max
  35.5-76.4. Existing photographs DO move, in the direction of less
  saturation. The mechanism is legitimate (a dye image in Rec.2020 coordinates
  really is less saturated than a per-channel `10^-D` proxy suggests) but the
  size of it says something is missing from the model, and the missing thing is
  named: **inter-image (DIR coupler) effects**. Development in one layer
  inhibits its neighbours, which sharpens colour separation in every modern
  chromogenic film; it does not show up in the datasheet characteristic curves
  because those are measured on a NEUTRAL scale, where it cancels. The
  hand-tuned matrices were standing in for it. Until it is modelled from
  published inter-image data, the spectral matrices under-saturate by about
  that much.
- Both matrices are applied by the gpu today (`uTakingMatrix` before the curve,
  `uDyeMatrix` after it). How the work splits between them is still checked: the
  rendering matrix alone stays within 5.64 ΔE\*ab of the full pair (worst case
  Velvia 50), so the two halves cannot drift apart unnoticed.

**Black-and-white weights are now derived.** For a single-record emulsion the
taking matrix IS the RGB weighting, so `bwWeights` comes from the same
integral. The previous hand-set values (~0.31 / 0.40 / 0.29) were
luminance-like; the derived ones are not, and the classic filter factors say
the derived ones are right. Panchromatic: **0.397 / 0.151 / 0.452**. A Wratten
8 yellow filter removes the blue and has a filter factor of 2, i.e. it takes
about half the signal — which matches a blue weight near 0.45, and is why a
panchromatic film prints a blue sky white without one. A Wratten 58 green
filter has a factor of 6-8, i.e. it passes about 0.14 of the signal, matching
the green weight of 0.151. Acros stays strongly orthopanchromatic (0.088 /
0.357 / 0.555) and P3200 stays extended-red (0.488 / 0.078 / 0.435). The values
in `FILM_STOCKS` are copies of the generated ones and the selftest asserts they
are identical, so the two cannot drift.

`FilmStock.dyeMatrix` keeps its hand-tuned values. It is the fallback for any
stock added without spectra (`NO_SPECTRA`, currently empty) and the baseline
the parity measurement above is taken against.

### Film MTF (section 3)

Light scatters sideways in the gelatin before it exposes anything, so the
emulsion has a transfer function of its own, applied BEFORE grain. The shape is
not Gaussian: a turbid layer has an approximately exponential lateral spread,
whose 2-D transfer function is `M(f) = (1 + (f/fc)^2)^(-3/2)` — the slow,
heavy-tailed rolloff the published film curves show. The shipped approximation
is a two-Gaussian point-spread mixture (separable, two cheap blurs), fitted
once in units of 1/MTF50: **w 0.352 at σ 0.100, 0.648 at σ 0.240, maximum MTF
error 0.0085**. Per stock only MTF50 is data; the sigmas scale with it, and the
worst reproduction of the datasheet value across the 17 stocks is **0.55 %**
(the acceptance gate is 20 %).

MTF50 in cycles/mm, read from the manufacturers' MTF plots at the 50 % crossing
(Kodak E-4050/E-4040/E-4046 and F-4017/F-4001; Fujifilm AF3-0221E2, AF3-0223E,
AF3-083E; Ilford technical sheets). Ilford does not publish MTF for every
stock, so those are *estimated* from the resolving-power figures and the
grain ranking: Portra 400 45, Portra 160 60, Ektar 100 75, Gold 200 50,
Superia 400 45, CineStill 800T 45 (Vision3 500T), Velvia 50 85, Provia 100F 75,
E100 78, Kodachrome 64 65, Tri-X 400 50, HP5+ 45 *(estimated)*, FP4+ 65
*(estimated)*, Pan F+ 90 *(estimated)*, Delta 3200 30 *(estimated)*, P3200 35,
Acros 95. Sigmas are stored in micrometres on the film and converted to source
pixels through the same frame mapping the grain lattice uses, so the format
changes rendered sharpness for the same reason it changes rendered grain
(35mm : 120 : 4x5 = 36 : 56 : 127 mm on the long edge; the selftest checks the
ratios to 1e-4). Portra 400 at 35 mm, 6000 px across: σ 2.22 / 5.33 µm =
0.370 / 0.889 px.

### Halation point spread (section 4)

Parameterised from the film's construction rather than picked. Light inside the
emulsion has already been scattered by the silver halide, so treat it as
diffuse: the flux into an angle band is `2 sinθ cosθ dθ`, and a reflection at
depth d puts it back at `r = 2 d tanθ`. At the base/air surface everything past
the critical angle `asin(1/n) = 41.8°` for n = 1.5 is totally internally
reflected — that is the halo's ring, at `2 d tan(41.8°) = 1.789 d` — and below
it only the Fresnel fraction (~5 %) returns. Absorption in the support
(1.6e-4 density per µm) adds the exponential falloff with path length
`2d / cosθ`.

Two interfaces contribute, and WHERE the antihalation layer sits is the whole
story:

- **Still films** (Kodak, Ilford) carry an antihalation UNDERCOAT between the
  emulsion and the base. Light never reaches the support in quantity: the
  residual reflection is off the undercoat itself, a couple of emulsion
  thicknesses down, and what passes through crosses the base and comes back
  attenuated by the undercoat twice (D 1.2 one way → 10^-2.4).
- **CineStill 800T** is Kodak Vision3 500T with the remjet backing washed off,
  so there is no antihalation layer at all and the base/air reflection returns
  at full strength.

Geometry: 20 µm emulsion pack over a 125 µm acetate base (122 µm for the cine
stock), 12 µm for a single-layer silver emulsion. Measured consequences, at
35 mm and 6000 px across: Portra half-energy radius **40.9 µm (6.8 px)**,
reflected energy 0.031; CineStill **413.4 µm (68.9 px)**, energy 0.438 — a
**10.1x wider halo carrying 14.2x the energy**, from geometry alone. B&W
emulsions land at 27.6 µm.

The three-level Gaussian chain is FITTED to that PSF instead of carrying the
old 0.5 / 0.3 / 0.2 weights: sigmas are searched on a small ladder, weights
solved by non-negative least squares, and the ladder is then pinned so the
mixture's half-energy radius IS the PSF's. Residual, relative to the PSF's
peak: 0.0008-0.0013 for the undercoat stocks. **CineStill is 0.089**, and that
is a structural limit, not a tuning failure — three CENTRED Gaussians cannot
reproduce an annulus, and with no antihalation layer the PSF is genuinely
ring-shaped (nothing inside 254 µm, then a sharp onset). The energy
distribution is right; the hollow centre is not represented.

The red weighting is derived too. Halation light has crossed the yellow filter
layer and the upper emulsions twice, so only the long wavelengths survive:
integrating each layer's sensitivity against that double-pass transmittance
gives (1.00, 0.60, 0.09) for Portra, replacing the hand-picked (1.0, 0.35,
0.10). B&W stocks have one record and no yellow filter layer, so their halation
is neutral (1, 1, 1) and weaker, as docs/film-physics.md asks.

Halation STRENGTH is unchanged: it stays `stock.halation x control`, so no
existing photograph changes its halation level. For reference, the derived
energy ratio CineStill : Portra is 14.2, against the 9.0 the shipped strengths
encode.

### Reciprocity failure (section 5)

Schwarzschild: an exposure of t seconds behaves like one of t^p, so past a
second the film records less than it was metered for, and because p differs
between the layers a long exposure on colour film comes back dark AND crossed
over. Applied as a per-layer shift of the log exposure the characteristic curve
is sampled at — the same currency as every other speed term, so it costs the
runtime nothing. Inert below 1 s, when the control is off, and when the time is
unknown; "inert" is checked as bit-identical LUTs, not as "close".

p per layer is solved from the manufacturers' published reciprocity correction
tables via `correction_stops = (1 - p) * log2(t)`:

- **Portra 160/400** — Kodak E-4040/E-4050 state no filter correction and about
  a stop at 100 s: p 0.880 / 0.875 / 0.868. **Ektar 100** and **Gold 200** are
  progressively worse consumer/high-saturation emulsions *(estimated from the
  same table shape)*.
- **Velvia 50** — Fuji's own sheet does not recommend exposures past a minute
  and calls for both compensation and CC filtration: p 0.770 / 0.746 / 0.720,
  which gives **-1.50 EV and R -4 / B +5 CC at 60 s**.
- **Provia 100F** — Fujifilm's headline claim is no correction to 128 s:
  p 0.965 / 0.960 / 0.955 (-0.24 EV at 60 s). **E100** is close behind.
- **Kodachrome 64** — needed CC filters from 10 s, *(estimated)* 0.870 / 0.855
  / 0.830.
- **HP5+ / FP4+ / Delta 3200** — Ilford publishes the exponent directly as
  `corrected time = measured time^1.31`, i.e. p = 0.69. **Pan F+** is worse
  (0.66); **Delta 3200** 0.70 *(estimated)*.
- **Tri-X 400** — Kodak F-4017's table (+1.5 stops at 100 s) gives p = 0.77.
  **P3200** 0.80. **Acros 100** — Fuji's famous "no correction to 120 s":
  p = 0.99, which is -0.06 EV at 60 s.

CC is quoted relative to the green record in the usual currency: a CC10 filter
is 0.10 density, which is 0.10 logE, so the per-layer number is
`100 x (shift_green - shift_layer)`. A single silver record cannot cross over,
and the selftest checks that it does not.

`ReciprocityState.seconds` is null when the integration layer has nothing to
fill it with. The frozen contract says "null = read from EXIF", and the film
module never sees `ImageMeta` — the caller has to substitute
`ImageMeta.exposure_time_s` before building. A null that survives means the
time is genuinely unknown, and the model stays off rather than guessing.
