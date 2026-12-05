# Tests

Two suites cover the `threejs-scene` starter's light transitions. Both run locally; the second is
also part of `.github/workflows/check.yml`.

## `env-math.test.mjs` (no browser, no GPU)

```bash
node tests/env-math.test.mjs
```

Unit tests for the pure rules in `skills/threejs-scene/assets/starter/env-math.js`:

- bloom strength and threshold follow the night factor, are monotonic, and land exactly on the
  day and night endpoints;
- the shadow frustum half-width only takes ladder rungs, never frames tighter than the view,
  and each rung is within about 9% of the next;
- texel snapping leaves a still camera's shadow centre fixed, while a whole texel of movement
  still moves it.

## `threejs-scene-acceptance.py` (real browser)

```bash
python3 -m pip install playwright
python3 -m playwright install chromium
python3 tests/threejs-scene-acceptance.py            # bundled Chromium
python3 tests/threejs-scene-acceptance.py --browser chrome   # installed Chrome
python3 tests/threejs-scene-acceptance.py --headed   # watch it run
```

Starts a static server for the starter and drives it in Chromium on a paused virtual clock
(Playwright's `clock`), so about 21 seconds of page time take a few seconds and are deterministic.
It checks the paths the brief names:

| Path | What it asserts |
| --- | --- |
| normal | a preset switch finishes on the target night, the shadow map is the tier size, bloom on every frame equals the formula for that frame's own night factor, and a still camera's shadow centre never moves; near/far stay constant |
| following | during a blend, a camera flight makes the frustum resize with the view (it never frames tighter than what the camera looks at), and the blend still finishes |
| midquality | a quality change made mid-blend does not reset the blend, the map lands on the new tier's size and is re-allocated, the frustum rung survives the resize, and bloom still ends on the night values |
| record | the `?record=1` tour's night switch lands on the same night, shadow size, frustum, bloom, camera and target as a hand-driven replay of the same tour (flyTo / Night) at the same clock time |

Use `--base http://127.0.0.1:8000` to point it at an already-running server, and `--out out.json`
to keep the per-frame samples from the recorded and manually driven pages for inspection.

Exit code is 0 only when every check passes.
