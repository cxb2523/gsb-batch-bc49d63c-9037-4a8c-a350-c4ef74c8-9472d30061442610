# lumiere — the printing room (v0.6 feature set)

Capture One's toolset exists because a digital photograph needs local control,
lens correction and output sharpening. An analog laboratory needs those too —
but its versions of them are *printing* operations, and naming them honestly is
the difference between a clone and an instrument. Each feature below is stated
as the darkroom operation it actually is.

## 1. Dodging and burning (local adjustments)

The core darkroom skill, and the biggest missing capability. Masked local
adjustment with the same develop parameters already implemented:

- **Mask types**: radial (the classic burning card hole), linear gradient (sky
  burns), brush (freehand dodge/burn with flow and hardness), and luminosity
  range ("burn only the highlights"), plus intersect/subtract combination.
- **Per-mask adjustments**: exposure in stops (a real dodge is measured in
  seconds/stops, so the readout is stops, not a percentage), contrast,
  highlights/shadows, white balance, saturation, clarity, and a local
  **paper-grade** override (section 3).
- GPU: masks render into a single R8 mask atlas; the develop pass applies up to
  8 masks in one pass by accumulating per-mask parameter deltas — no per-mask
  full-chain re-render.
- Masks are stored per photo in the catalog and carried by copy/paste/sync
  (scoped, off by default: a mask drawn for one frame rarely fits another).

## 2. Spotting (dust and scratch removal)

Every scan and every negative has dust. A **spotting tool**: click a spot,
the app picks a source patch by normalized cross-correlation in a local search
window, then clones it with a feathered edge in linear space (heal = clone plus
low-frequency gradient match, computed as a small Poisson solve on the patch).
Spots persist as vector records, so they survive re-crops and re-exports and
cost nothing until render.

## 3. Paper and print rendering

The film module already models the negative. The print is currently an
idealized paper curve baked into the neg→positive conversion. Make it explicit
and controllable, because it is half of what a print looks like:

- **Paper grade** 00–5 (Ilford Multigrade convention): the contrast grade
  applied to the negative's density range, with the real grade curves rather
  than a contrast slider.
- **Paper stock**: fibre vs resin-coated base white, Dmax, and the paper's own
  toe/shoulder (glossy fibre reaches deeper blacks than RC pearl).
- **Exposure time and aperture** as the print controls they are: base exposure
  in seconds at a given lens aperture, which is what a dodge/burn readout is
  measured against.
- **Toning**: selenium (cools and deepens blacks, extends Dmax), sepia
  (bleach-and-redevelop: warm midtones, lifted highlights), gold (cools
  highlights), split-toning between two toners. Modelled as density-dependent
  hue shifts on the print curve, not a colour overlay — selenium acts on the
  silver-rich shadows and barely touches the highlights, which is exactly why
  it looks the way it does.
- **Dry-down**: prints dry ~1/6 stop darker with slightly reduced Dmax; a
  toggle that previews the dried result honestly.

## 4. Sharpening and noise, stated as what they are

- **Output/print sharpening**: unsharp mask with radius in millimetres on the
  final print size, which is how sharpening for print is actually decided.
- **Capture sharpening**: deconvolution-flavoured detail recovery for the RAW,
  before the film block.
- **Scanner grain vs film grain**: a separate luminance/chroma noise reduction
  applied *before* the film block, so digital sensor noise is cleaned without
  touching the film grain the user deliberately added afterwards. Getting the
  order right is the whole point.

## 5. Lens and geometry

- **Lens corrections**: vignetting, distortion and lateral chromatic aberration
  — read from the RAW metadata where the camera provides a correction profile,
  otherwise manual sliders.
- **Perspective / keystone** correction with a guided two-line mode, plus
  auto-level from detected horizontals.

## 6. Colour tools (for the colour-negative path)

- **Colour balance wheels** for lift/gamma/gain — the shadow/mid/highlight
  colour control that colour printing actually uses (a colour head's Y/M/C
  filtration is the same operation).
- **Enlarger head filtration** as an alternative UI on the same math: dial
  yellow/magenta/cyan in printing units for those who think in colour-head
  terms rather than RGB.
- **HSL / colour editor**: per-range hue, saturation and luminance, with a
  picker that selects the range from the image.

## 7. Proofing and output

- **Soft proofing** against an output profile with an out-of-gamut overlay, so
  a print-destined file is judged honestly on screen.
- **Watermarking** on export (text or image, position, opacity, scale).
- **Rebate and edge effects**: film rebate borders with frame numbers and
  edge markings per stock, sloppy-border printing (the negative carrier filed
  out so the frame edge prints black) — the analog signature that no digital
  border can fake, and a natural extension of the existing framing options.

## 8. Sequencing

These land after the catalog work (docs/catalog.md), because masks, spots and
print settings are all per-photo state that must be persisted and carried by
copy/sync from day one. Order within: dodging/burning first (largest
capability gap), then paper/toning (largest analog-authenticity gain), then
spotting, then the remaining tools. Every item gets measured verification, not
a screenshot: masks assert a measured local exposure delta, toning asserts a
density-dependent hue shift, sharpening asserts an edge-contrast increase at a
stated radius.
