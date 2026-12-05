# Changelog

All notable changes to `@triforge/compositor-core` are documented here.

## [Unreleased]

### Fixed
- **GaussianBlur is now a real separable blur.** With `passes >= 2` it returns two
  shader channels — horizontal then vertical — which `CompositorOutput` adds to the
  composer in order; previously only a single horizontal channel was built, so the
  vertical pass never ran and the image showed one-directional smearing. `passes = 1`
  keeps a single horizontal-only channel. Sigma and the 7-tap kernel are unchanged.
- GaussianBlur's texel step no longer hard-codes 1920×1080. Each channel overrides
  `setSize()` and tracks the size `EffectComposer` forwards (physical drawing-buffer
  pixels, CSS size × pixel ratio), so the blur radius in pixels stays constant across
  window resizes and pixel-ratio changes instead of drifting with resolution.
- `CompositorOutput` now flattens arrays returned by a pass's `_buildThree()` and adds
  every channel in order; disabled nodes still skip the whole channel group, and
  `remove()` followed by `compile()` leaves no stale channels behind.
- `compile()` / `dispose()` now dispose the previous composer's pass materials and
  full-screen quads in addition to its render targets, so re-compiling no longer leaks
  the previous round's GPU resources.

## [0.1.4] — 2026-11-17

### Fixed
- SSAO clipping planes handled correctly (test added).
- Optional `postprocessing` import no longer uses `Function()` (banned ecosystem-wide); it now uses a variable-specifier dynamic import.
