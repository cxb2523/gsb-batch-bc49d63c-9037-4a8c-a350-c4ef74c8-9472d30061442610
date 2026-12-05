# lumiere — design excellence brief (phase 4 UI track, v0.4.0)

Goal: a UI that stands next to Capture One / Lightroom Classic / Dehancer and
reads as MORE considered, not a clone. The identity is the darkroom: warmed
near-black surfaces, one amber safelight accent, calm precision. Every agent
working this track researches current reference material first (Capture One,
Lightroom CC/Classic, Dehancer, RNI Films, Filmbox, DaVinci Resolve color page)
via web search and applies judgment — copy nothing literally.

## Signature interactions (features, not decoration)

1. **Hover-to-preview film stocks.** Hovering a stock in the rail renders it
   live on the image after ~150 ms (our pipeline renders in milliseconds; no
   other tool can preview film this instantly). Mouse-leave reverts. Click
   commits. This is THE demo moment — make it flawless (debounced, cancels
   cleanly, never fights the committed state, filmstrip untouched).
2. **The film browser (replaces the plain rail list).** Film selection becomes
   a visual browser: a grid of LIVE THUMBNAILS of the current photo rendered
   through each stock (~148 px, GPU-rendered offscreen from the preview
   texture at thumb resolution, lazily and debounced against edit changes,
   render-queue with cancellation). Grouped by tabs: Color neg / Slide / B&W /
   All, plus maker filter. Each tile: the rendered look, stock name + ISO in a
   bottom scrim, a maker-colored film-canister badge (Kodak warm yellow, Fuji
   green, Ilford neutral, CineStill red — desaturated for the dark UI).
   **Grain/structure detail inside the thumbnail**: hovering a tile expands a
   detail inset — a 100% crop patch of a characteristic region rendered with
   that stock's actual grain realization and structure (MTF/halation once the
   physics phase lands) — so grain character is judged before committing.
   Selected tile gets the amber ring; hover still live-previews on the main
   stage (interaction 1). With no photo loaded, tiles render a bundled
   reference frame. The current characteristic-curve sparkline moves into the
   detail inset.
   **Presets move out of the film rail** into a "Styles" tab of the same
   browser: user presets and built-in looks with the same live-thumbnail
   treatment, save-current button in the tab bar, import/export in an overflow
   menu. The left rail therefore holds exactly one thing done well: the film
   browser.
3. **Split compare.** In addition to hold-\: a draggable vertical divider
   (toggle key B) sweeping developed vs clean across the stage, with a hairline
   handle. GPU renders both sides in one pass (scissor).
4. **Loupe.** Hold M: a 260 px circular loupe at 100% under the cursor for
   grain/sharpness inspection, with the current grain realization. Soft-shadow
   ring, no lag (renders from the existing texture, view-transform math only).
5. **Copy / paste / sync edits.** Cmd+C/Cmd+V of develop settings between
   photos; in library, multi-select + "Sync settings" applies the current
   photo's look to selected (geometry and grain seed excluded, as presets do).
6. **Scrubbable value readouts.** Every numeric readout drags horizontally as
   a fine scrubber (the Resolve/Blender idiom), double-click to type an exact
   value, Esc cancels.
7. **Per-photo snapshots.** A small versions popover in develop: save named
   snapshots of the current state, switch instantly. Stored in the catalog
   entry (schema addition: snapshots: {name, state}[] — additive, validated).

## Visual excellence pass (on top of the v0.3 system)

- **The stage is sacred**: photo on near-black, generous margins, everything
  else recedes. Panels never brighter than the image deserves.
- **Histogram as jewelry**: soft additive RGB fills with proper compositing,
  luma as a hairline, endpoints marked, clipping triangles animate in the
  panel corners when active. No gridlines noise.
- **Filmstrip with film language**: subtle sprocket-hole motif in the strip
  gutter (2 px dots, barely-there), amber frame indicator, smooth
  scroll-into-view. Tasteful, not kitsch — if in doubt, quieter.
- **Library as a light table**: grid tiles on a slightly recessed surface,
  hover lifts (shadow + 1 px), selection is an amber ring plus lifted card;
  rating stars fill with a 100 ms cascade.
- **Empty states and onboarding**: the first-run screen is a composition
  (wordmark, one-line promise, drop target, three keyboard hints), not a hint
  dump.
- **Micro-motion**: 120-180 ms ease-out everywhere; accordion reveals slide
  and fade; toasts rise; nothing bounces, nothing exceeds 200 ms.
- **Type**: current system stack is acceptable; evaluate a self-hosted
  Inter/Geist at 13 px base with tabular numerals — adopt only if it
  measurably improves density and rhythm (compare screenshots side by side).
- **Every scrollbar, focus ring, select popover styled** — zero default
  browser chrome anywhere.

## Native feel — it must not read as a browser app

Target: indistinguishable from a native tool in daily use; Tauri packaging
later should require chrome decisions, not behavior fixes.

- **No browser tells.** user-select: none on all chrome (inputs/editable
  fields excepted); browser context menu suppressed on app surfaces and
  replaced with custom context menus where they earn their place (photo card:
  open/rate/flag/sync/remove; stage: export, copy settings, toggle clip
  warning); no drag ghost-images; no rubber-band overscroll or scroll
  chaining (overscroll-behavior contained everywhere); no pinch/double-tap
  page zoom; no blue links, no default focus outlines (custom amber rings
  only), no FOUC ever (tokens inline-critical or preloaded).
- **Cursor language**: grab/grabbing on pan, ew-resize on scrubbers, crosshair
  in crop, plain arrow on chrome — never the I-beam over labels.
- **App shortcuts override browser defaults** where safe: Cmd/Ctrl+O open,
  Cmd/Ctrl+E export dialog, Cmd/Ctrl+S save style, Cmd/Ctrl+C/V copy/paste
  settings (preventDefault on all).
- **Instant, stable chrome**: zero layout shift between views, panel and
  scroll positions persisted (localStorage) so a relaunch resumes exactly,
  boot shows the app frame immediately (no white flash — html background
  matches --lum-bg-0).
- **Top bar as future title bar**: layout keeps a calm central region that
  becomes the Tauri drag region later; no controls that would collide with
  native traffic lights on macOS (left 80 px kept clean or reassignable).
- **Contained scrolling**: panels scroll internally with styled scrollbars;
  the page itself never scrolls.

## Process requirements

- Reference research first (screenshots of the four reference tools studied,
  notes on what each does best), then implement, then the screenshot-critique
  loop at 1680x1050 and 1280x800 until an iteration yields no findings above
  nitpick. Read every screenshot actually rendered.
- All feature work lands behind the existing contracts (UiHooks extensions are
  additive and go through the frozen-contract update process first).
- Selftests extended for every new interaction (hover-preview state machine,
  scrubber math, sync exclusion list, snapshot roundtrip).
- verify.mjs gains: split-compare renders two halves measurably different;
  hover-preview reverts committed state exactly; sync copies process but not
  crop/seed.
