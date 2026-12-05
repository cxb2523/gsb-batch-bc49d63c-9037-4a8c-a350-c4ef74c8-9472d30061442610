# Scan module sources

What the inversion model in `index.ts` rests on, and where each piece came
from. Every number in the code is either derived from the film module's own
dataset (which cites its datasheets in `web/src/film/SOURCES.md`) or explained
in place; nothing here is a tuned constant without a physical reason.

## The orange mask is a density offset, not a colour cast

Colour negative film carries **coloured masking couplers**: the unreacted
coupler is itself dyed, and it loses or changes colour exactly where image dye
forms, so the mask cancels the unwanted secondary absorptions of the image
dyes at print time. The consequence for us is that the mask contributes a
**fixed density per layer at every exposure level** — the film's base+fog,
Dmin — and never a per-pixel colour transform.

- Colour-negative masking coupler chemistry and concentrations:
  US patent 6,686,136, "Color negative film element and process for
  developing" (https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/6686136)
- Why the mask exists and what printing does with it:
  Sebastian Schlueter, "Understanding Color Negative Film For Scanning"
  (https://www.sebastian-schlueter.com/blog/2015/8/27/understanding-color-negtaive-film-for-scanning)
- The practical statement of the same fact — the mask is present either as
  visible orange base or as unwanted density under the image, so the three
  channel curves are vertically offset:
  Photrio, "C-41 colour film and the orange mask"
  (https://www.photrio.com/forum/threads/c-41-colour-film-and-the-orange-mask.45189/)

This is why `analyzeScan` measures the base and `invertScan` **subtracts** it
in the density domain. A vertical offset in density is a multiplicative factor
in transmittance, so "white balance on the rebate" gets the same answer for
the base pixel itself — but a white-balance gain is applied to the whole
channel, which also rescales the layer's slope; subtracting a density does not.
The layer gammas are exactly what the next step needs intact.

## Density-domain inversion

`density = log10(1 / transmittance)`, and because density rises approximately
linearly with log exposure, inverting the characteristic curve is what turns a
measured density back into a scene exposure. Practical write-ups of the same
maths (including the observation that a per-channel power in the linear domain
is a per-channel multiplier in the density domain, which is the "density
balance" control every manual workflow ends up with):

- Aaron Buchler, "Scanning Color Negative Film"
  (https://abpy.github.io/2023/08/20/color-neg.html) — density formulas, the
  three-channel density-balance multipliers, and the observation that the
  working colour space materially changes the result.
- darktable / Ansel `negadoctor` module documentation
  (https://ansel.photos/en/doc/views/darkroom/modules/negadoctor/) — the
  closest open-source analogue: per-channel Dmin sliders for the film base,
  a Dmax for the film's dynamic range, a scan exposure bias, then a print
  model `RGB_out = (RGB_in * exposure + black) ^ grade`. It models the
  *paper*, but it still asks the user to dial the film's numbers by hand; we
  read them from the stock instead.

Our print stage is not duplicated here: once `invertScan` has produced
scene-referred linear Rec.2020, the existing film/print model downstream is
the paper.

## Why per-channel auto levels produces crossover

Each emulsion layer has its own gamma and its own characteristic curve, so
"balancing the channels" is exactly what compensates for those differences —
and an affine per-channel stretch cannot do it, because the relationship
between the channels is a power law with three different exponents. The
dataset in `web/src/film` shows the spread directly (average gradient over
logE −0.5..+1.0):

| stock | R | G | B |
|---|---|---|---|
| Portra 400 | 0.57 | 0.60 | 0.63 |
| Portra 160 | 0.55 | 0.58 | 0.61 |
| Ektar 100 | 0.65 | 0.68 | 0.71 |
| Gold 200 | 0.63 | 0.67 | 0.70 |
| Superia X-TRA 400 | 0.60 | 0.64 | 0.68 |
| CineStill 800T | 0.55 | 0.56 | 0.57 |

References for the crossover failure mode and for what manual inversion
actually involves:

- Photrio, "How do scanners color correct C-41 negatives?"
  (https://www.photrio.com/forum/threads/how-do-scanners-color-correct-c-41-negatives.169634/)
  — the mechanism stated directly: inverting the channels of a C-41 negative
  gives a teal cast because the three layer curves are vertically offset, "but
  the curves are not merely offset, but also of different slopes, so simply
  modifying the exposures for each layer won't produce true neutrals throughout
  the full range of luminances". The offset is the mask (a subtraction fixes
  it); the differing slopes are the crossover (only the curves themselves fix
  it). That is exactly the split this module implements.
- Koraks, "Flipped — doing color negative inversions manually"
  (https://tinker.koraks.nl/photography/flipped-doing-color-negative-inversions-manually/)
  — the per-channel histogram workflow, and the author's own note that the
  result is "entirely subjective" and needs iterative re-balancing.
- Alex Burke, "Manual Inversion of Color Negative Film"
  (https://www.alexburkephoto.com/blog/2019/10/16/manual-inversion-of-color-negative-film)
- Large Format Photography Forum thread on C-41 process deviations producing
  crossover that cannot be corrected in printing
  (https://www.largeformatphotography.info/forum/archive/index.php/t-148321.html)

`invertAutoLevels()` implements both flavours of the baseline (affine in the
linear domain, and per-channel min/max in the density domain) so the selftest
can measure the difference rather than assert it.

## Camera scan versus flatbed

The two differ in one way that matters to the maths:

- A **camera scan** is a RAW capture on a lightbox. It is linear in
  transmittance, so measured density is true film density up to one additive
  constant (the lamp brightness and the exposure), and that constant is
  removed by the base subtraction. Negative Lab Pro's own scanning guide
  insists on RAW for exactly this reason: TIFF/JPEG carry "settings built in
  that are intended for regular digital positive capture (and will result in
  distorted colors and tones when you invert)"
  (https://www.negativelabpro.com/guide/scanning/).
- A **flatbed** delivers what its software produced: a per-channel analog gain
  (again an additive density offset, removed by base subtraction) plus a tone
  curve, typically gamma 1.8 or 2.2 depending on platform and settings, which
  is a **multiplier on density** and survives base subtraction. That unknown
  per-channel density scale is what the optional density-range normalization
  estimates, using the stock's layer gamma ratio as the reference. Scanner
  gamma conventions: Epson Scan gamma discussion, Large Format Photography
  Forum
  (https://www.largeformatphotography.info/forum/archive/index.php/t-88011.html);
  linear ("raw") scanner output being gamma 1.0 while normal TIFF output is
  gamma-encoded by the scanner software
  (https://awarewriter.wordpress.com/2009/12/02/how-to-scan-bw-negatives-16-bit-linear/).

Both paths therefore run identical code; the source type only changes
defaults, and the difference is documented at `ScanSourceType`.

## Numbers taken from the film dataset

Computed from `web/src/film/index.ts` (see that module's SOURCES.md for the
datasheets behind each stock), not invented here:

- `GENERIC_C41` — the mean of all 18 layer curves (density above base) of the
  six colour-negative stocks: Portra 400, Portra 160, Ektar 100, Gold 200,
  Superia X-TRA 400, CineStill 800T. Mean gamma 0.621.
- `GENERIC_BW` — the mean of the seven B&W stocks' curves (Tri-X 400, HP5+,
  FP4+, Pan F+, Delta 3200, T-Max P3200, Acros 100). Mean gamma 0.644.
- The per-layer base densities used by `maskAnchoredBase()` are the first
  control point of each stock's curve, i.e. the datasheet Dmin per layer
  (Status M convention: red record lowest, blue highest).

The selftest re-derives both generic curves from the dataset at run time and
fails if they drift.

## Limitations of the model (what the round-trip test cannot see)

**Interimage effects.** Colour negative film uses DIR (development-inhibitor-
releasing) couplers: development in one layer releases an inhibitor that
restrains development in the others. That is how the film corrects the unwanted
absorptions of its own dyes, and it means a layer's gamma under a saturated
single-colour exposure differs from its gamma under a neutral exposure — while
published characteristic curves (and therefore the film module's dataset) are
the neutral-exposure ones.

- DIR couplers and their purpose (gamma control, acutance, granularity, and
  colour correction through interlayer interimage effects): Agfa-Gevaert,
  US 4,830,954, "Color photographic negative film"
  (https://patents.google.com/patent/US4830954A/en)
- Measurement and modelling of the effect: Y. Kaneko et al., "Mechanism of the
  Interimage-Effect in Color Reversal System and Its Application", IS&T
  (https://www.imaging.org/common/uploaded%20files/pdfs/Papers/1997/IST-0-4/62.pdf)

`invertScan` inverts each layer independently through its own curve, so it is
exact on the neutral axis and on moderate saturation, and carries a residual on
strongly saturated colour. The selftest cannot measure that residual, because
`forwardScan` makes the same independence assumption — this section is the
honest statement of it rather than a number the harness could fake. Removing it
would need a per-stock interimage matrix, which the dataset does not carry.

**Range normalization** assumes the frame's brightest and darkest points are
roughly neutral; the selftest measures the harm on a frame where they are not
(section 7) and the option is a visible switch, off by default for camera scans.

**No rebate** means the base estimate lands on the darkest subject rather than
on clear film. `maskAnchoredBase()` keeps that error achromatic when the stock
is named (measured: residual spread < 1e-6 D), so it costs print exposure, not
colour — but a picked rebate is still strictly better and the panel says so.

Note: photrio.com and largeformatphotography.info block automated fetching
(HTTP 403 to scripts); those links open normally in a browser.

## Market context (why this module exists)

docs/product.md finding 8: Negative Lab Pro ($99, Lightroom plugin) leads a
field where every option costs money, and its own users describe inversion as
"more art than science, requiring trial and error", with "some sliders
reversed while others interact in unintuitive ways"
(https://www.dpreview.com/forums/threads/opinions-on-negative-lab-pro-and-digitisation-generally.4528741/).
The answer implemented here is that none of it needs to be art: the film base
is a measurement, the mask is a datasheet constant, and the inversion is the
stock's own curve run backwards.
