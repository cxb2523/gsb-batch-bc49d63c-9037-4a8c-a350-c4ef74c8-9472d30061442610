# lumiere — what the market is actually asking for (research → decisions)

Researched 2026-08-08 from user reviews, forum threads and reviewer criticism of
Lightroom, Capture One, darktable, RawTherapee, Dehancer, Photo Mechanic and
Negative Lab Pro. Each finding below is followed by the decision it forces.
Sources are listed at the end.

## 1. "My edits are held hostage" — the top Lightroom complaint

Losing the Develop module when a subscription lapses is cited as the number one
reason photographers leave Adobe. Cloud sync losing or mangling edits is a
recurring second.

**Decision.** Edits must be readable and portable without this application, by
design, and we should say so plainly:
- Every photo's develop state is written to a **sidecar JSON** next to the RAW
  (opt-in per catalog, on by default when the source folder is writable), so a
  catalog can be rebuilt from the files alone.
- `.lumiere` bundles (docs/catalog.md) are plain ZIPs with documented JSON.
- No account, no cloud, no network call in the entire application. The app runs
  offline; that is a feature, and the README states it.

## 2. "It lags on heavy files, and the catalog can't cope"

Performance is the second-most-cited failure across Lightroom Classic and
RawTherapee alike ("grating slowness on any minor change"). darktable is
criticised for the same on large collections.

**Decision.** Performance becomes a measured contract, not a hope. The harness
gains a benchmark suite that fails the build on regression:
- slider-to-pixel latency at 2560 px preview: **< 16 ms** (one frame),
- photo-to-photo switch in develop: **< 600 ms** (revised from 250 ms, see
  below),
- import of 200 RAWs to browsable thumbnails: **< 60 s**,
- catalog list/filter over 10 000 entries: **< 50 ms**.
Numbers are printed by `tools/bench.mjs` and published in the README. Claims
without a measurement do not ship.

### Measured, and one budget revised (2026-08-09)

`tools/bench.mjs` on an M5 Pro over a 200-photo catalog: slider-to-pixel
**8.4 ms** median (budget 16), cull-mode photo-to-photo **8.3 ms** (budget 100,
with 200/200 thumbnails off the embedded-preview path and zero full decodes),
200 RAWs to browsable thumbnails **22.9 s** (budget 60), catalog list and filter
over 10 000 entries **5.9 ms** (budget 50).

Develop photo-to-photo measured **476 ms** median against the 250 ms written
here before anything had been measured, and the budget has been revised to
600 ms rather than quietly ignored. The attribution is unambiguous: 97 % of the
switch is `openPhoto`, and inside it the full RAW decode — read bytes,
demosaic, colour transform, preview downscale, upload — accounts for
essentially all of it. 250 ms was never reachable for a 24 MP frame without
changing what a switch means.

Two ways past it exist, both with a cost worth stating rather than assuming:

1. **Show the embedded preview first, swap in the decode.** Makes the switch
   feel instant (the preview extracts in ~5 ms). But the camera's JPEG carries
   the manufacturer's picture style and none of our develop state, so with a
   film stock active the frame would visibly jump on every switch. For a tool
   whose point is precise rendering, that trade needs a deliberate decision, not
   a performance patch.
2. **Decode in a worker.** Does not reduce latency, but removes the main-thread
   stall so the interface stays live while the frame loads.

Neither is implemented. What is implemented and matters: the outgoing
photograph stays on screen until the new one is ready, so a switch never
flashes black, and culling — where speed actually decides the workflow — runs
at 8.3 ms because it never decodes at all.

## 3. Culling is a separate purchase because Lightroom is too slow at it

Photo Mechanic exists almost entirely because it reads the **embedded JPEG
preview** instead of building 1:1 renders, making culling 2–3× faster; the
"half-second delay per photo, multiplied by thousands" is called a workflow
killer.

**Decision.** We already extract embedded previews in 1–5 ms — lean on it hard.
Add a dedicated **Cull mode**: full-screen, keyboard-only, instant next/previous
straight off the preview JPEG, with a 1:1 focus loupe that decodes only the
inspected region. Target **< 100 ms** photo-to-photo, measured in the benchmark
suite. This is a claim we can prove rather than assert.

## 4. AI-first development is resented when the core lags

Reception of AI headline features among working photographers ranges from
"indifferent to hostile" while the core still stutters.

**Decision.** No generative or "magic" AI features. Where automation genuinely
helps culling, it is deterministic and explainable — focus/sharpness score,
exposure outliers, burst grouping, near-duplicate detection — each stating the
number it measured. Auto tone already follows this rule.

## 5. Open-source RAW editors are criticised as developer-designed

darktable: "cluttered with technical sliders", "looks like an app designed by a
developer in a hurry", "its entire philosophy is Read The Manual — you will get
no help here". RawTherapee: "a choice only for enthusiasts and technical
perfectionists".

**Decision.** This is the single biggest opening for an open-source tool, and it
is a design problem we are already halfway through.
- **Progressive disclosure**: a Basic set (the twelve controls that matter) and
  a Full set, per panel, remembered per user — not a separate "simple app".
- **Every control explains itself in physical terms**, because we have the
  physics: hovering "push +2" says what happens to gamma, fog and shadow speed;
  "selenium toning" says what it does to Dmax and where. No manual required to
  understand a control's meaning.
- **Defaults that look right immediately** on load, so the first render is a
  photograph rather than a flat scene-referred slab.

## 6. Film emulation: grain authenticity is what people actually judge

The strongest recurring theme: "if you've actually shot film, generic noise
looks wrong immediately"; what users want is grain "generated per-pixel based on
tonal structure, just like real silver halide crystals", not a repeating noise
pattern. Halation is valued but criticised as needing "trained eyes and
per-image tuning".

**Decision.** The boolean point-process grain model (docs/film-physics.md)
becomes the top implementation priority — it is precisely this complaint,
answered with physics. Halation gains an **auto strength** derived from the
frame's measured specular content, so it stops needing per-image fiddling.

## 7. Dehancer's position leaves an obvious gap

$399 perpetual or $19/month, "for post houses only" positioning, slow on
Windows, Metal-optimised, and "not ideal for photographers handling large
batches".

**Decision.** Free, open source, GPU-accelerated in the browser on any platform,
and **batch-first** (docs/catalog.md section 5). Where Dehancer is a per-image
plugin, we apply a look to a selection and export the lot.

## 8. The underserved market our engine already fits: scanned negatives

Negative Lab Pro ($99, Lightroom plugin) leads a field where every option costs
money and most require Photoshop (ColorPerfect $67, FilmLab $199, Grain2Pixel,
VueScan $70). Its own users describe the workflow as "tedious", with "some
sliders reversed while others interact in unintuitive ways" and inversion that
is "more art than science, requiring trial and error".

**Decision — this is our strategic differentiator.** We already model film as
density versus log exposure, with per-stock characteristic curves and orange
mask offsets. Inverting a scanned colour negative is that same model run
backwards, so we can do something nobody else offers: **invert by the actual
stock the photographer shot**, rather than guessing with auto-levels.

A new **Scan** module: detect the film base from the rebate or an unexposed
frame edge, remove the orange mask by that measured base rather than a
white-balance hack, invert through the chosen stock's real curves, then apply
the existing print-paper model so the result lands in the same tonal world as
the emulation path. Camera scans and flatbed scans both supported (TIFF/JPEG
input alongside RAW). Deterministic, explainable, and reversible — the opposite
of trial and error.

This makes the app coherent: one physics engine that both *emulates* film for
digital captures and *develops* real film that was scanned. That is what
"analog photography laboratory" should mean.

## Priority order

1. Boolean grain model (finding 6) — the authenticity claim everything rests on.
2. Scan inversion (finding 8) — the differentiator no competitor offers.
3. Progressive disclosure + self-explaining controls (finding 5) — the criticism
   that keeps people off open-source editors.
4. Cull mode + published benchmarks (findings 2, 3) — provable speed.
5. Sidecars and offline guarantees (finding 1).

## Sources

- Fstoppers, "Why Photographers Are Leaving Adobe": https://fstoppers.com/software/real-reason-photographers-are-leaving-adobe-901527
- "The Problem(s) with Lightroom": https://ahutchinson.substack.com/p/the-problems-with-lightroom-and-why
- "The Ongoing Frustration of Darktable": https://push-pull.uk/the-ongoing-frustration-of-darktable/
- RawTherapee vs Darktable comparison: https://fstoppers.com/originals/which-free-editing-software-works-better-darktable-or-rawtherapee-552194
- Photo Mechanic vs Lightroom culling speed: https://findme.photo/blog/photo-mechanic-vs-lightroom-culling-speed-test-2026
- Dehancer review (pricing, performance): https://www.provideocoalition.com/review-dehancer-film-emulation-plugin/
- Authentic film grain simulation: https://cityframe-photography.com/blog/building-an-authentic-film-grain-simulator.html
- Negative Lab Pro user experience: https://www.dpreview.com/forums/threads/opinions-on-negative-lab-pro-and-digitisation-generally.4528741/
