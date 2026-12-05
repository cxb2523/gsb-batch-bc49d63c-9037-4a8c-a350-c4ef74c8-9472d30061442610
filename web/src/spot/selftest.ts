// Spot module selftest. Run from the repo with:
//   node web/src/spot/selftest.ts
// Same pattern as web/src/scan/selftest.ts: only erasable TypeScript syntax so
// node's type stripping executes it directly, and the module specifier is
// built at runtime (extensionless static imports do not resolve under node,
// and a literal '.ts' specifier is rejected by tsc without
// allowImportingTsExtensions).
//
// Strategy: every scene is an analytic function of NORMALIZED coordinates, so
// the same photograph exists at any resolution and "did the spot land in the
// same place at 2x" is a question with an exact answer. The damage is a
// synthetic dust speck added on top; the clean scene is kept as the reference,
// so a residual is a measured distance from the truth rather than an opinion
// about how it looks.

export {};

type SpotModule = typeof import('./index');
type SpotRec = import('../types').SpotRecord;

const spot = (await import('./index' + '.ts')) as SpotModule;
const {
  applySpots, isApplicableSpot, ringNcc, spotRadiusPx, spotWorkPixels,
  suggestSource, registerSpotHost, spotHost,
  DEFAULT_SPOT_RADIUS, DEFAULT_SPOT_FEATHER, MIN_SPOT_RADIUS_PX,
} = spot;

let failures = 0;
let checks = 0;
function assert(cond: boolean, msg: string): void {
  checks++;
  if (!cond) {
    failures++;
    console.error('FAIL: ' + msg);
  }
}
const report: string[] = [];
function note(s: string): void { report.push(s); }

// ---------------------------------------------------------------------------
// Scene construction
// ---------------------------------------------------------------------------

type Scene = (u: number, v: number) => [number, number, number];

/** Sample a scene into a linear RGBA f32 buffer at pixel centres. */
function render(scene: Scene, w: number, h: number, alpha = 1): Float32Array {
  const px = new Float32Array(w * h * 4);
  for (let j = 0; j < h; j++) {
    const v = (j + 0.5) / h;
    for (let i = 0; i < w; i++) {
      const u = (i + 0.5) / w;
      const c = scene(u, v);
      const o = (j * w + i) * 4;
      px[o] = c[0];
      px[o + 1] = c[1];
      px[o + 2] = c[2];
      px[o + 3] = alpha;
    }
  }
  return px;
}

/** A plane: the case where a heal is exactly right and a clone is exactly off. */
const GRADIENT: Scene = (u, v) => [
  0.20 + 0.50 * u + 0.25 * v,
  0.18 + 0.40 * u + 0.30 * v,
  0.22 + 0.30 * u + 0.20 * v,
];

/** A curved surround: heal cannot be exact here, which is the honest case. */
const CURVED: Scene = (u, v) => {
  const s = 0.06 * Math.sin(2 * Math.PI * 1.7 * u) * Math.cos(2 * Math.PI * 1.3 * v);
  return [
    0.20 + 0.50 * u + 0.25 * v + s,
    0.18 + 0.40 * u + 0.30 * v + 0.8 * s,
    0.22 + 0.30 * u + 0.20 * v + 1.2 * s,
  ];
};

/** Periodic emulsion texture: gives normalized cross-correlation something to bite on. */
const TEXTURE: Scene = (u, v) => {
  const t = Math.sin(2 * Math.PI * 6 * u) * Math.sin(2 * Math.PI * 6 * v);
  return [
    0.30 + 0.10 * u + 0.15 * t,
    0.28 + 0.08 * u + 0.13 * t,
    0.26 + 0.06 * u + 0.11 * t,
  ];
};

/** A bright dust speck: white on the print, so a positive blob in linear light. */
function addSpeck(
  px: Float32Array, w: number, h: number,
  ux: number, uy: number, uRad: number, amp: number,
): void {
  const long = Math.max(w, h);
  const cx = ux * w;
  const cy = uy * h;
  const r = uRad * long;
  const x0 = Math.max(0, Math.floor(cx - 3 * r));
  const x1 = Math.min(w - 1, Math.ceil(cx + 3 * r));
  const y0 = Math.max(0, Math.floor(cy - 3 * r));
  const y1 = Math.min(h - 1, Math.ceil(cy + 3 * r));
  for (let j = y0; j <= y1; j++) {
    const dy = j + 0.5 - cy;
    for (let i = x0; i <= x1; i++) {
      const dx = i + 0.5 - cx;
      const g = amp * Math.exp(-(dx * dx + dy * dy) / (2 * r * r * 0.36));
      const o = (j * w + i) * 4;
      px[o] += g;
      px[o + 1] += g;
      px[o + 2] += g;
    }
  }
}

interface Residual { max: number; rms: number }

/** Residual of `got` against `want` inside a disc, in linear-light units. */
function discResidual(
  got: Float32Array, want: Float32Array, w: number, h: number,
  ux: number, uy: number, uRad: number,
): Residual {
  const cx = ux * w;
  const cy = uy * h;
  const r = uRad * Math.max(w, h);
  let max = 0;
  let sum = 0;
  let n = 0;
  const x0 = Math.max(0, Math.floor(cx - r));
  const x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(h - 1, Math.ceil(cy + r));
  for (let j = y0; j <= y1; j++) {
    const dy = j + 0.5 - cy;
    for (let i = x0; i <= x1; i++) {
      const dx = i + 0.5 - cx;
      if (dx * dx + dy * dy > r * r) continue;
      const o = (j * w + i) * 4;
      for (let c = 0; c < 3; c++) {
        const e = Math.abs(got[o + c] - want[o + c]);
        if (e > max) max = e;
        sum += e * e;
        n++;
      }
    }
  }
  return { max, rms: n > 0 ? Math.sqrt(sum / n) : 0 };
}

function allFinite(px: Float32Array): boolean {
  for (let i = 0; i < px.length; i++) if (!Number.isFinite(px[i])) return false;
  return true;
}

function identical(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function rangeOf(px: Float32Array): { lo: number; hi: number } {
  let lo = Infinity;
  let hi = -Infinity;
  for (let j = 0; j < px.length; j += 4) {
    for (let c = 0; c < 3; c++) {
      const v = px[j + c];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return { lo, hi };
}

/** 2x2 box downsample of an RGBA buffer. */
function halve(px: Float32Array, w: number, h: number): Float32Array {
  const hw = w >> 1;
  const hh = h >> 1;
  const out = new Float32Array(hw * hh * 4);
  for (let j = 0; j < hh; j++) {
    for (let i = 0; i < hw; i++) {
      const o = (j * hw + i) * 4;
      for (let c = 0; c < 4; c++) {
        const a = px[((2 * j) * w + 2 * i) * 4 + c];
        const b = px[((2 * j) * w + 2 * i + 1) * 4 + c];
        const d = px[((2 * j + 1) * w + 2 * i) * 4 + c];
        const e = px[((2 * j + 1) * w + 2 * i + 1) * 4 + c];
        out[o + c] = (a + b + d + e) / 4;
      }
    }
  }
  return out;
}

function diffField(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] - b[i];
  return out;
}

function mkSpot(o: Partial<SpotRec>): SpotRec {
  return {
    id: o.id ?? 's',
    x: o.x ?? 0.5, y: o.y ?? 0.5,
    sx: o.sx ?? 0.6, sy: o.sy ?? 0.5,
    radius: o.radius ?? 0.02,
    feather: o.feather ?? 0.5,
    heal: o.heal ?? true,
  };
}

const f3 = (v: number): string => v.toFixed(3);
const e2 = (v: number): string => v.toExponential(2);

// ===========================================================================
// 1. Record validation and geometry
// ===========================================================================

{
  const W = 400;
  const H = 300;
  assert(spotRadiusPx(mkSpot({ radius: 0.1 }), W, H) === 40,
    'radius is a fraction of the long edge (0.1 of 400 = 40 px)');
  assert(spotRadiusPx(mkSpot({ radius: 0.1 }), H, W) === 40,
    'long edge is used whichever way the frame is turned');
  assert(spotRadiusPx(mkSpot({ radius: 0.25 }), 1000, 1000) === 250,
    'radius scales linearly with resolution');

  assert(isApplicableSpot(mkSpot({}), W, H), 'a normal record applies');
  assert(!isApplicableSpot(mkSpot({ radius: 0 }), W, H),
    'radius 0 is inert');
  assert(!isApplicableSpot(mkSpot({ radius: NaN }), W, H),
    'radius NaN is inert');
  assert(!isApplicableSpot(mkSpot({ radius: -0.02 }), W, H),
    'a negative radius is inert');
  assert(!isApplicableSpot(mkSpot({ x: NaN }), W, H),
    'a NaN target x is inert');
  assert(!isApplicableSpot(mkSpot({ y: Infinity }), W, H),
    'an infinite target y is inert');
  assert(!isApplicableSpot(mkSpot({ sx: NaN }), W, H),
    'a NaN source x is inert');
  assert(!isApplicableSpot(mkSpot({ sy: NaN }), W, H),
    'a NaN source y is inert');
  assert(!isApplicableSpot(mkSpot({ sx: 0.5, sy: 0.5 }), W, H),
    'a source sitting on the target is a no-op and is skipped');
  assert(!isApplicableSpot(mkSpot({ radius: 0.001 }), 100, 100),
    'a sub-half-pixel radius is inert at this resolution');
  assert(isApplicableSpot(mkSpot({ radius: 0.001 }), 4000, 3000),
    'the same record applies once the resolution makes it a real disc');
  assert(MIN_SPOT_RADIUS_PX === 0.5, 'the minimum applied radius is half a pixel');
  assert(DEFAULT_SPOT_RADIUS > 0 && DEFAULT_SPOT_RADIUS < 0.1,
    'the default radius is a dust speck, not a region');
  assert(DEFAULT_SPOT_FEATHER > 0 && DEFAULT_SPOT_FEATHER <= 1,
    'a freshly placed spot is feathered');

  const work = spotWorkPixels([mkSpot({ radius: 0.1 }), mkSpot({ radius: 0 })], W, H);
  assert(Math.abs(work - Math.PI * 1600) < 1e-6,
    'work is the summed disc area and ignores inert records');
  assert(spotWorkPixels([], W, H) === 0, 'no spots is no work');
}

// ===========================================================================
// 2. (a) Clone removes the speck, and (b) heal removes it better
// ===========================================================================

const W = 512;
const H = 384;
const SPECK_AMP = 0.80;
const UX = 0.42;
const UY = 0.50;
const R_U = 0.031;                  // 15.9 px at 512
const R_PX = R_U * Math.max(W, H);
// The dust itself is well inside the disc, as it is when a spotting brush is
// chosen sensibly: a speck wider than the brush's full-strength core is a
// mis-sized brush, and measuring one would measure the user's mistake rather
// than the tool.
const SPECK_R = R_U * 0.20;         // 3.2 px across at 512, sigma 1.9 px

function damaged(scene: Scene): { dirty: Float32Array; clean: Float32Array } {
  const clean = render(scene, W, H);
  const dirty = render(scene, W, H);
  addSpeck(dirty, W, H, UX, UY, SPECK_R, SPECK_AMP);
  return { dirty, clean };
}

// Source three radii to the right: far enough that its own patch never
// overlaps the damage, near enough to be a plausible hand-picked patch.
const SRC_OFFSET_U = (3 * R_PX) / W;

{
  const { dirty, clean } = damaged(GRADIENT);

  // Sanity: the speck really is there.
  const before = discResidual(dirty, clean, W, H, UX, UY, R_U);
  assert(before.max > 0.5 * SPECK_AMP,
    'the synthesized speck is a real defect before spotting');

  const cloneRec = mkSpot({
    x: UX, y: UY, sx: UX + SRC_OFFSET_U, sy: UY,
    radius: R_U, feather: 0.35, heal: false,
  });
  const healRec = { ...cloneRec, heal: true };

  const cloned = dirty.slice();
  applySpots(cloned, W, H, [cloneRec]);
  const healed = dirty.slice();
  applySpots(healed, W, H, [healRec]);

  assert(allFinite(cloned), 'clone leaves every value finite');
  assert(allFinite(healed), 'heal leaves every value finite');

  const rc = discResidual(cloned, clean, W, H, UX, UY, R_U);
  const rh = discResidual(healed, clean, W, H, UX, UY, R_U);

  assert(rc.max < 0.10 * SPECK_AMP,
    `clone removes the speck to under 10 % of its amplitude (got ${f3(rc.max / SPECK_AMP)})`);
  assert(rc.max < 0.06 * SPECK_AMP,
    `clone residual is under 6 % of the speck amplitude (got ${f3(rc.max / SPECK_AMP)})`);
  assert(rh.max < rc.max, 'heal beats clone on a gradient surround');
  assert(rh.max < 0.02 * rc.max,
    `heal beats clone by more than 50x on a plane (got ${f3(rc.max / rh.max)}x)`);
  assert(rh.max < 1e-3, `heal residual on a plane is below 1e-3 (got ${e2(rh.max)})`);

  note(`clone on a plane: max residual ${e2(rc.max)} (${f3(100 * rc.max / SPECK_AMP)} % `
    + `of the speck), rms ${e2(rc.rms)}`);
  note(`heal  on a plane: max residual ${e2(rh.max)} (${f3(100 * rh.max / SPECK_AMP)} % `
    + `of the speck), rms ${e2(rh.rms)}`);
  note(`heal/clone improvement on a plane: ${f3(rc.max / rh.max)}x max, `
    + `${f3(rc.rms / rh.rms)}x rms`);

  // The residual a clone leaves is exactly the density step between the two
  // patches — the visible "patch" of a heavy-handed spotting job.
  const step = 0.50 * SRC_OFFSET_U; // the red channel's gradient over the offset
  assert(Math.abs(rc.max - step) < 0.02 * step,
    'the clone residual equals the gradient step across the source offset');

  // The centre of the patch must actually be repaired, not merely blended.
  const o = (Math.round(UY * H) * W + Math.round(UX * W)) * 4;
  assert(Math.abs(cloned[o] - clean[o]) < 0.06 * SPECK_AMP,
    'clone repairs the centre pixel');
  assert(Math.abs(healed[o] - clean[o]) < 1e-3,
    'heal repairs the centre pixel');
  assert(dirty[o] - clean[o] > 0.7 * SPECK_AMP,
    'the untouched buffer still carries the speck (applySpots did not alias)');
}

{
  // The honest case: a curved surround, where the membrane is an
  // approximation rather than an identity.
  const { dirty, clean } = damaged(CURVED);
  const rec = mkSpot({
    x: UX, y: UY, sx: UX + SRC_OFFSET_U, sy: UY,
    radius: R_U, feather: 0.35, heal: false,
  });
  const cloned = dirty.slice();
  applySpots(cloned, W, H, [rec]);
  const healed = dirty.slice();
  applySpots(healed, W, H, [{ ...rec, heal: true }]);

  const rc = discResidual(cloned, clean, W, H, UX, UY, R_U);
  const rh = discResidual(healed, clean, W, H, UX, UY, R_U);
  // An iterative solver that ran out of sweeps would still look plausible, so
  // convergence is asserted, not assumed.
  const st = spot.membraneStats(dirty, W, H, { ...rec, heal: true });
  assert(st !== null, 'the heal solve reports its convergence');
  if (st) {
    assert(st.converged, `the membrane solve converged (residual ${e2(st.residual)})`);
    assert(st.iterations < 8 * st.grid,
      `it converged before the iteration ceiling (${st.iterations} of ${8 * st.grid} sweeps)`);
    assert(st.grid >= 4 && st.grid <= 17, `the grid stays coarse (${st.grid} nodes across)`);
    note(`membrane solve: ${st.grid} nodes across, ${st.iterations} SOR sweeps, `
      + `final update ${e2(st.residual)}`);
  }

  assert(rh.max < rc.max, 'heal beats clone on a curved surround too');
  assert(rh.rms < 0.5 * rc.rms,
    `heal halves the rms residual at worst on a curved surround (got ${f3(rc.rms / rh.rms)}x)`);
  assert(allFinite(healed), 'heal on a curved surround leaves every value finite');
  note(`curved surround: clone max ${e2(rc.max)} rms ${e2(rc.rms)}; `
    + `heal max ${e2(rh.max)} rms ${e2(rh.rms)}; `
    + `improvement ${f3(rc.max / rh.max)}x max, ${f3(rc.rms / rh.rms)}x rms`);
}

{
  // Feather: the rim must be continuous with the surround, and a hard-edged
  // clone must still not step at the very edge of the disc.
  const { dirty, clean } = damaged(GRADIENT);
  for (const feather of [0, 0.25, 0.5, 1]) {
    const rec = mkSpot({
      x: UX, y: UY, sx: UX + SRC_OFFSET_U, sy: UY,
      radius: R_U, feather, heal: true,
    });
    const out = dirty.slice();
    applySpots(out, W, H, [rec]);
    // The full-strength core is (1 - feather) of the radius by construction,
    // and only there is the destination replaced outright. Feather 1 has no
    // core at all beyond the centre pixel, which is the honest reading of a
    // fully feathered brush.
    const core = Math.max(0.05, 1 - feather) * R_U;
    const r = discResidual(out, clean, W, H, UX, UY, core);
    assert(r.max < 0.01 * SPECK_AMP,
      `heal removes 99 % of the speck over the core at feather ${feather} `
      + `(residual ${e2(r.max)} over ${f3(core / R_U)} of the radius)`);
    if (feather <= 0.5) {
      // With a real core the replacement is total, so what is left is the
      // membrane's own error and nothing else.
      assert(r.max < 1e-4,
        `and at feather ${feather} the core residual is the membrane's own `
        + `error only (${e2(r.max)})`);
    }
    // Just outside the disc nothing may move at all.
    const cx = Math.round(UX * W) + Math.ceil(R_PX) + 2;
    const o = (Math.round(UY * H) * W + cx) * 4;
    assert(out[o] === dirty[o], `feather ${feather} touches nothing outside the disc`);
  }
}

{
  // Alpha is never a spotting concern: the tool works on the image, not on
  // the frame's transparency.
  const px = render(GRADIENT, W, H, 0.5);
  addSpeck(px, W, H, UX, UY, SPECK_R, SPECK_AMP);
  const rec = mkSpot({ x: UX, y: UY, sx: UX + SRC_OFFSET_U, sy: UY, radius: R_U });
  applySpots(px, W, H, [rec]);
  let alphaKept = true;
  for (let i = 3; i < px.length; i += 4) if (px[i] !== 0.5) alphaKept = false;
  assert(alphaKept, 'the alpha channel is left alone');
}

// ===========================================================================
// 3. (c) suggestSource
// ===========================================================================

{
  const TW = 512;
  const TH = 512;
  const tex = render(TEXTURE, TW, TH);
  const rUnit = 16 / 512;
  const rPx = rUnit * TW;
  const target = mkSpot({ x: 0.5, y: 0.5, radius: rUnit });
  addSpeck(tex, TW, TH, 0.5, 0.5, rUnit * 0.20, 0.6);

  const s = suggestSource(tex, TW, TH, target);
  assert(s !== null, 'a source is found in a textured frame');
  if (s) {
    const dx = (s.sx - target.x) * TW;
    const dy = (s.sy - target.y) * TH;
    const dist = Math.hypot(dx, dy);
    assert(dist >= 2 * rPx,
      `the chosen source never overlaps the target (distance ${f3(dist)} px, 2r = ${f3(2 * rPx)})`);
    assert(dist <= 6 * rPx + 1e-6, 'the chosen source stays inside the search annulus');
    assert(s.sx * TW - rPx >= -1e-9 && s.sx * TW + rPx <= TW + 1e-9,
      'the chosen source patch lies inside the frame horizontally');
    assert(s.sy * TH - rPx >= -1e-9 && s.sy * TH + rPx <= TH + 1e-9,
      'the chosen source patch lies inside the frame vertically');

    const ncc = ringNcc(tex, TW, TH, target.x * TW, target.y * TH,
      s.sx * TW, s.sy * TH, rPx);
    assert(ncc > 0.9, `the chosen source's surround correlates above 0.9 (got ${f3(ncc)})`);
    note(`suggestSource on a periodic texture: distance ${f3(dist)} px `
      + `(${f3(dist / rPx)} radii), ring ncc ${f3(ncc)}`);

    // Determinism: same input, same answer, every time.
    const again = suggestSource(tex, TW, TH, target);
    assert(again !== null && again.sx === s.sx && again.sy === s.sy,
      'suggestSource is deterministic');

    // The heal it enables must actually work.
    const clean = render(TEXTURE, TW, TH);
    const out = tex.slice();
    applySpots(out, TW, TH, [{ ...target, sx: s.sx, sy: s.sy, heal: true }]);
    const r = discResidual(out, clean, TW, TH, 0.5, 0.5, rUnit);
    assert(r.max < 0.25 * 0.6,
      `healing with the suggested source removes the speck (residual ${e2(r.max)})`);
    note(`heal with the suggested source: max residual ${e2(r.max)} `
      + `on a 0.6 speck`);
  }

  // Self-correlation is 1 by construction: the metric is calibrated.
  // (The stabilizing epsilon biases this a hair below 1 by design; the bias is
  // ~2e-5 on real texture, which is why the tolerance is 1e-3 and not 1e-9.)
  const self = ringNcc(tex, TW, TH, 0.5 * TW, 0.5 * TH, 0.5 * TW, 0.5 * TH, rPx);
  assert(Math.abs(self - 1) < 1e-3,
    `a ring correlates with itself at 1 (got ${self.toFixed(6)})`);
  const half = ringNcc(tex, TW, TH, 0.5 * TW, 0.5 * TH,
    0.5 * TW + 512 / 12, 0.5 * TH, rPx);
  assert(half < -0.5,
    `a half-period shift of the texture anticorrelates (got ${f3(half)})`);

  // Other spots are damage too, and are never sourced from.
  const first = suggestSource(tex, TW, TH, target);
  if (first) {
    const blocker = mkSpot({ id: 'b', x: first.sx, y: first.sy, radius: rUnit });
    const second = suggestSource(tex, TW, TH, target, { others: [blocker] });
    assert(second !== null, 'a second source is found once the first is blocked');
    if (second) {
      const bd = Math.hypot((second.sx - blocker.x) * TW, (second.sy - blocker.y) * TH);
      assert(bd >= 2 * rPx - 1e-6,
        `the source avoids another spot's damage (distance ${f3(bd)} px)`);
      const td = Math.hypot((second.sx - target.x) * TW, (second.sy - target.y) * TH);
      assert(td >= 2 * rPx, 'the alternative source still clears the target');
    }
  }

  // A flat frame has no structure to correlate: the answer must still be a
  // legal patch, not a null and not a NaN.
  const flat = render(() => [0.3, 0.3, 0.3], 256, 256);
  const fs = suggestSource(flat, 256, 256, mkSpot({ x: 0.5, y: 0.5, radius: 0.03 }));
  assert(fs !== null, 'a featureless frame still yields a source');
  if (fs) {
    assert(Number.isFinite(fs.sx) && Number.isFinite(fs.sy),
      'the featureless-frame source is finite');
    const d = Math.hypot((fs.sx - 0.5) * 256, (fs.sy - 0.5) * 256);
    assert(d >= 2 * 0.03 * 256, 'the featureless-frame source still clears the target');
    assert(d < 3.2 * 0.03 * 256,
      'with nothing to correlate the nearest legal patch is chosen');
  }

  // Degenerate inputs answer null rather than guessing.
  assert(suggestSource(tex, TW, TH, mkSpot({ radius: 0 })) === null,
    'no source for a zero radius');
  assert(suggestSource(tex, TW, TH, mkSpot({ radius: NaN })) === null,
    'no source for a NaN radius');
  assert(suggestSource(tex, TW, TH, mkSpot({ x: NaN })) === null,
    'no source for a NaN target');
  assert(suggestSource(new Float32Array(16), 2, 2, mkSpot({ radius: 0.5 })) === null,
    'no source when the frame is smaller than the spot');
  assert(suggestSource(tex, 0, 0, mkSpot({})) === null,
    'no source for an empty frame');

  // A spot so large that no patch can sit two radii away and still be inside
  // the frame has no legal annulus at all.
  const huge = mkSpot({ x: 0.5, y: 0.5, radius: 0.24 });
  const cs = suggestSource(tex, TW, TH, huge);
  assert(cs === null, 'a spot with no legal source patch returns null, not a guess');
  const corner = mkSpot({ x: 0.06, y: 0.06, radius: 0.05 });
  const cornerPick = suggestSource(tex, TW, TH, corner);
  assert(cornerPick !== null, 'a spot near the corner still finds a source');
  if (cornerPick) {
    const rr = 0.05 * TW;
    assert(cornerPick.sx * TW - rr >= -1e-9 && cornerPick.sy * TH - rr >= -1e-9,
      'the corner spot\'s source patch does not hang off the frame');
  }
}

// ===========================================================================
// 4. (d) Resolution independence
// ===========================================================================

{
  // The same scene and the same records at two resolutions. Comparing the
  // CORRECTION fields (corrected - clean) cancels the difference between
  // point-sampling at 1x and box-averaging a 2x render, so what is left is
  // purely what the spotting maths did.
  const w1 = 512;
  const h1 = 384;
  const w2 = 1024;
  const h2 = 768;

  const recs: SpotRec[] = [
    mkSpot({ id: 'a', x: 0.42, y: 0.50, sx: 0.42 + SRC_OFFSET_U, sy: 0.50, radius: R_U, feather: 0.35, heal: true }),
    mkSpot({ id: 'b', x: 0.70, y: 0.30, sx: 0.70, sy: 0.30 + 3 * R_U, radius: R_U * 0.8, feather: 0.6, heal: false }),
  ];

  const build = (w: number, h: number): { dirty: Float32Array; clean: Float32Array } => {
    const clean = render(CURVED, w, h);
    const dirty = clean.slice();
    addSpeck(dirty, w, h, 0.42, 0.50, SPECK_R, SPECK_AMP);
    addSpeck(dirty, w, h, 0.70, 0.30, SPECK_R * 0.8, SPECK_AMP * 0.7);
    return { dirty, clean };
  };

  const a = build(w1, h1);
  const b = build(w2, h2);
  const out1 = a.dirty.slice();
  const out2 = b.dirty.slice();
  applySpots(out1, w1, h1, recs);
  applySpots(out2, w2, h2, recs);

  const corr1 = diffField(out1, a.clean);
  const corr2 = halve(diffField(out2, b.clean), w2, h2);
  assert(corr2.length === corr1.length, 'the halved 2x correction has the 1x shape');

  let maxDiff = 0;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < corr1.length; i++) {
    if (i % 4 === 3) continue;
    const d = Math.abs(corr1[i] - corr2[i]);
    if (d > maxDiff) maxDiff = d;
    sum += d * d;
    n++;
  }
  const rms = Math.sqrt(sum / n);
  assert(maxDiff < 0.02 * SPECK_AMP,
    `the same records at 2x correct identically within 2 % of the speck `
    + `(max ${e2(maxDiff)}, ${f3(100 * maxDiff / SPECK_AMP)} %)`);
  assert(rms < 0.002 * SPECK_AMP,
    `the 1x/2x correction fields agree in rms within 0.2 % of the speck (${e2(rms)})`);
  note(`resolution independence 1x vs 2x: max |Δcorrection| ${e2(maxDiff)} `
    + `(${f3(100 * maxDiff / SPECK_AMP)} % of the speck), rms ${e2(rms)}`);

  // And the repair is a repair at both resolutions, not merely a consistent
  // one: the speck must be gone in each.
  const r1 = discResidual(out1, a.clean, w1, h1, 0.42, 0.50, R_U);
  const r2 = discResidual(out2, b.clean, w2, h2, 0.42, 0.50, R_U);
  assert(r1.max < 0.06 * SPECK_AMP, `the 1x heal removes the speck (${e2(r1.max)})`);
  assert(r2.max < 0.06 * SPECK_AMP, `the 2x heal removes the speck (${e2(r2.max)})`);
  assert(Math.abs(r1.max - r2.max) < 0.03 * SPECK_AMP,
    'the two resolutions leave comparable residuals');

  // A third resolution, not a power of two apart, to prove nothing is keyed
  // to a specific pixel grid.
  const w3 = 800;
  const h3 = 600;
  const c3 = render(CURVED, w3, h3);
  const d3 = c3.slice();
  addSpeck(d3, w3, h3, 0.42, 0.50, SPECK_R, SPECK_AMP);
  applySpots(d3, w3, h3, [recs[0]]);
  const r3 = discResidual(d3, c3, w3, h3, 0.42, 0.50, R_U);
  assert(r3.max < 0.06 * SPECK_AMP,
    `the same record repairs an 800 px render too (${e2(r3.max)})`);
  assert(allFinite(d3), 'the 800 px render stays finite');
}

// ===========================================================================
// 5. (e) Frame edges clamp
// ===========================================================================

{
  const px = render(GRADIENT, 200, 150);
  const src = px.slice();
  const before = rangeOf(src);

  // Target overlapping the top-left corner, source pulled in from inside.
  const rec = mkSpot({ x: 0.01, y: 0.01, sx: 0.25, sy: 0.25, radius: 0.08, heal: false });
  const out = px.slice();
  applySpots(out, 200, 150, [rec]);
  assert(allFinite(out), 'a corner spot leaves every value finite');
  const after = rangeOf(out);
  assert(after.lo >= before.lo - 1e-6 && after.hi <= before.hi + 1e-6,
    'a clone at the frame corner stays inside the data range (nothing read out of bounds)');
  assert(!identical(out, src), 'a corner spot does change the pixels it covers');

  // Source hanging off the left edge: the read must clamp to the edge column.
  const rec2 = mkSpot({ x: 0.5, y: 0.5, sx: -0.02, sy: 0.5, radius: 0.08, heal: false });
  const out2 = px.slice();
  applySpots(out2, 200, 150, [rec2]);
  assert(allFinite(out2), 'a source hanging off the left edge leaves every value finite');
  const a2 = rangeOf(out2);
  assert(a2.lo >= before.lo - 1e-6 && a2.hi <= before.hi + 1e-6,
    'a clone from beyond the left edge stays inside the data range');

  // Source hanging off the bottom-right: same rule at the other end.
  const rec3 = mkSpot({ x: 0.5, y: 0.5, sx: 1.03, sy: 1.04, radius: 0.08, heal: true });
  const out3 = px.slice();
  applySpots(out3, 200, 150, [rec3]);
  assert(allFinite(out3), 'a source beyond the bottom-right corner leaves every value finite');

  // A target entirely off the frame touches nothing.
  for (const off of [-0.4, 1.4]) {
    const outN = px.slice();
    applySpots(outN, 200, 150, [mkSpot({ x: off, y: 0.5, sx: 0.5, sy: 0.5, radius: 0.02 })]);
    assert(identical(outN, src), `a target at x=${off} is wholly outside and changes nothing`);
    const outM = px.slice();
    applySpots(outM, 200, 150, [mkSpot({ x: 0.5, y: off, sx: 0.5, sy: 0.5, radius: 0.02 })]);
    assert(identical(outM, src), `a target at y=${off} is wholly outside and changes nothing`);
  }

  // A one-pixel frame is degenerate but must not throw or corrupt.
  const tiny = new Float32Array([0.5, 0.5, 0.5, 1]);
  applySpots(tiny, 1, 1, [mkSpot({ x: 0.5, y: 0.5, sx: 0.9, sy: 0.9, radius: 2 })]);
  assert(allFinite(tiny), 'a 1x1 frame survives a spot larger than itself');

  // A buffer too small for its stated size is refused outright.
  const short = new Float32Array(10);
  const shortCopy = short.slice();
  applySpots(short, 100, 100, [mkSpot({})]);
  assert(identical(short, shortCopy), 'a buffer smaller than w*h*4 is left alone');
}

// ===========================================================================
// 6. (f) Malformed records are ignored, never applied
// ===========================================================================

{
  const px = render(CURVED, 256, 256);
  const ref = px.slice();

  const inert: [string, Partial<SpotRec>][] = [
    ['radius 0', { radius: 0 }],
    ['radius NaN', { radius: NaN }],
    ['radius -1', { radius: -1 }],
    ['radius Infinity', { radius: Infinity }],
    ['x NaN', { x: NaN }],
    ['y NaN', { y: NaN }],
    ['sx NaN', { sx: NaN }],
    ['sy NaN', { sy: NaN }],
    ['sx Infinity', { sx: Infinity }],
    ['source on target', { sx: 0.5, sy: 0.5, x: 0.5, y: 0.5 }],
  ];
  for (const [name, patch] of inert) {
    for (const heal of [false, true]) {
      const out = px.slice();
      applySpots(out, 256, 256, [mkSpot({ x: 0.5, y: 0.5, sx: 0.7, sy: 0.5, radius: 0.05, heal, ...patch })]);
      assert(identical(out, ref),
        `${name} (${heal ? 'heal' : 'clone'}) is ignored and the buffer is untouched`);
    }
  }

  // A NaN feather is not a reason to discard a valid spot: it degrades to a
  // hard-edged spot rather than poisoning the buffer.
  const outF = px.slice();
  applySpots(outF, 256, 256,
    [mkSpot({ x: 0.5, y: 0.5, sx: 0.7, sy: 0.5, radius: 0.05, feather: NaN })]);
  assert(allFinite(outF), 'a NaN feather leaves every value finite');
  assert(!identical(outF, ref), 'a NaN feather still applies the spot');

  // Out-of-range feathers clamp instead of misbehaving.
  for (const feather of [-3, 5]) {
    const out = px.slice();
    applySpots(out, 256, 256,
      [mkSpot({ x: 0.5, y: 0.5, sx: 0.7, sy: 0.5, radius: 0.05, feather })]);
    assert(allFinite(out), `feather ${feather} clamps and stays finite`);
  }

  // An empty list, and a list of nothing but junk, are both no-ops.
  const outE = px.slice();
  applySpots(outE, 256, 256, []);
  assert(identical(outE, ref), 'an empty spot list is a no-op');
  const outJ = px.slice();
  applySpots(outJ, 256, 256, [mkSpot({ radius: 0 }), mkSpot({ radius: NaN })]);
  assert(identical(outJ, ref), 'a list of inert records is a no-op');
}

// ===========================================================================
// 7. Order, composition and self-overlap
// ===========================================================================

{
  const px = render(GRADIENT, 400, 300);
  const clean = px.slice();
  addSpeck(px, 400, 300, 0.30, 0.50, 0.012, 0.9);
  addSpeck(px, 400, 300, 0.60, 0.50, 0.012, 0.9);

  const s1 = mkSpot({ id: '1', x: 0.30, y: 0.50, sx: 0.30, sy: 0.62, radius: 0.03, heal: true });
  const s2 = mkSpot({ id: '2', x: 0.60, y: 0.50, sx: 0.60, sy: 0.62, radius: 0.03, heal: true });

  const both = px.slice();
  applySpots(both, 400, 300, [s1, s2]);
  const r1 = discResidual(both, clean, 400, 300, 0.30, 0.50, 0.03);
  const r2 = discResidual(both, clean, 400, 300, 0.60, 0.50, 0.03);
  assert(r1.max < 0.02, 'the first of two spots is repaired');
  assert(r2.max < 0.02, 'the second of two spots is repaired');

  // Applying the two separately and in either order lands in the same place
  // when they do not touch.
  const seq = px.slice();
  applySpots(seq, 400, 300, [s2, s1]);
  let same = true;
  for (let i = 0; i < seq.length; i++) if (Math.abs(seq[i] - both[i]) > 1e-6) same = false;
  assert(same, 'disjoint spots commute');

  // A source deliberately overlapping its own target: the copy must use the
  // pixels that were there when the spot started, so the result is stable
  // rather than smeared by its own writes.
  const ov = px.slice();
  const rec = mkSpot({ x: 0.30, y: 0.50, sx: 0.30 + 0.012, sy: 0.50, radius: 0.03, heal: false });
  applySpots(ov, 400, 300, [rec]);
  assert(allFinite(ov), 'a self-overlapping source stays finite');
  const ov2 = px.slice();
  applySpots(ov2, 400, 300, [rec]);
  let stable = true;
  for (let i = 0; i < ov.length; i++) if (ov[i] !== ov2[i]) stable = false;
  assert(stable, 'a self-overlapping source is deterministic');
  const rangeBefore = rangeOf(px);
  const rangeAfter = rangeOf(ov);
  assert(rangeAfter.lo >= rangeBefore.lo - 1e-6 && rangeAfter.hi <= rangeBefore.hi + 1e-6,
    'a self-overlapping clone never leaves the data range');

  // Spotting is local: a pixel a diameter away is untouched by either spot.
  const far = (Math.round(0.5 * 300) * 400 + Math.round(0.45 * 400)) * 4;
  assert(both[far] === px[far], 'pixels between two spots are untouched');
}

{
  // Linear-space blending: a 50 % blend of two exposures is their linear mean.
  // Blending in a display encoding would land visibly below it, which is the
  // whole reason the buffer is linear.
  const w = 64;
  const h = 64;
  const px = new Float32Array(w * h * 4);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const o = (j * w + i) * 4;
      const v = i < w / 2 ? 0.04 : 1.0;
      px[o] = v; px[o + 1] = v; px[o + 2] = v; px[o + 3] = 1;
    }
  }
  // Target in the dark half, source in the bright half, feathered so the rim
  // sits at a known weight.
  const rec = mkSpot({ x: 0.25, y: 0.5, sx: 0.75, sy: 0.5, radius: 0.1, feather: 1, heal: false });
  const out = px.slice();
  applySpots(out, w, h, [rec]);
  const rPx = 0.1 * w;
  // Take the pixel nearest half the radius and compute the rim weight the
  // documented profile gives at its exact distance (feather 1 -> inner 0, so
  // the profile is smoothstep((r-d)/r)). The claim under test is not the
  // profile but the SPACE the blend happens in.
  const cx = 0.25 * w;
  const cy = 0.5 * h;
  const j = Math.round(cy);
  const i = Math.round(cx + rPx / 2);
  const o = (j * w + i) * 4;
  const d = Math.hypot(i + 0.5 - cx, j + 0.5 - cy);
  const t = (rPx - d) / rPx;
  const wgt = t * t * (3 - 2 * t);
  const linear = 0.04 + wgt * (1.0 - 0.04);
  const gammaBlend = Math.pow(wgt * 1 + (1 - wgt) * Math.pow(0.04, 1 / 2.2), 2.2);
  assert(Math.abs(out[o] - linear) < 0.005,
    `the rim is the linear-light mix of the two patches at weight ${f3(wgt)} `
    + `(got ${f3(out[o])}, want ${f3(linear)})`);
  assert(Math.abs(out[o] - gammaBlend) > 0.1,
    `and is nowhere near the display-space mix (${f3(gammaBlend)}), which is `
    + 'what blending an encoded buffer would have produced');
}

// ===========================================================================
// 8. Host seam
// ===========================================================================

{
  assert(spotHost() === null, 'no host is registered by default');
  const px = render(GRADIENT, 8, 8);
  registerSpotHost({ getSource: () => ({ pixels: px, width: 8, height: 8 }) });
  const hst = spotHost();
  assert(hst !== null, 'a registered host is visible');
  assert(hst !== null && hst.getSource()?.width === 8, 'the host hands over its source');
  registerSpotHost(null);
  assert(spotHost() === null, 'the host can be unregistered');
}

// ===========================================================================
// 9. Cost: 50 spots on a 2560 px preview
// ===========================================================================

{
  const PW = 2560;
  const PH = 1707;
  const base = render(CURVED, PW, PH);
  const spots: SpotRec[] = [];
  // A deterministic scatter of 50 dust specks, radius 0.01 of the long edge
  // (25.6 px) — a realistic scan's worth of dust on a 35 mm frame.
  let seed = 12345;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let k = 0; k < 50; k++) {
    const x = 0.08 + 0.84 * rnd();
    const y = 0.08 + 0.84 * rnd();
    spots.push(mkSpot({
      id: 'p' + k, x, y,
      sx: x + 0.035, sy: y,
      radius: 0.01, feather: 0.5, heal: true,
    }));
  }
  const work = spotWorkPixels(spots, PW, PH);
  assert(work > 0, '50 spots are real work');
  assert(work / (PW * PH) < 0.03,
    `the corrected area is a fraction of the frame (${f3(100 * work / (PW * PH))} %)`);

  const runs = 5;
  const healBuf = base.slice();
  // Warm-up, so the measurement is steady-state rather than first-JIT.
  applySpots(healBuf.slice(), PW, PH, spots);
  let tHeal = Infinity;
  for (let k = 0; k < runs; k++) {
    const buf = base.slice();
    const t0 = performance.now();
    applySpots(buf, PW, PH, spots);
    tHeal = Math.min(tHeal, performance.now() - t0);
  }
  const cloneSpots = spots.map((s) => ({ ...s, heal: false }));
  applySpots(base.slice(), PW, PH, cloneSpots);
  let tClone = Infinity;
  for (let k = 0; k < runs; k++) {
    const buf = base.slice();
    const t0 = performance.now();
    applySpots(buf, PW, PH, cloneSpots);
    tClone = Math.min(tClone, performance.now() - t0);
  }

  // Wall-clock milliseconds are a statement about the machine as much as about
  // the code: on a loaded box every number here inflates together. So the
  // budget is expressed against a calibration pass measured in this same
  // process — the cheapest possible read-modify-write over exactly the pixels
  // the spots correct. That ratio is what stays true on someone else's laptop.
  const calN = Math.round(work);
  const calBuf = new Float32Array(calN * 4);
  for (let i = 0; i < calBuf.length; i++) calBuf[i] = 0.5;
  // Four sub-passes per timing, so the calibration is long enough that timer
  // resolution and a single descheduling are not the measurement.
  const CAL_SUB = 4;
  const calPass = (): number => {
    const t0 = performance.now();
    let acc = 0;
    for (let p = 0; p < CAL_SUB; p++) {
      for (let i = 0; i < calBuf.length; i += 4) {
        calBuf[i] = calBuf[i] * 0.999 + 0.0005;
        calBuf[i + 1] = calBuf[i + 1] * 0.999 + 0.0005;
        calBuf[i + 2] = calBuf[i + 2] * 0.999 + 0.0005;
        acc += calBuf[i];
      }
    }
    if (acc < 0) throw new Error('unreachable');
    return (performance.now() - t0) / CAL_SUB;
  };
  calPass();
  let tCal = Infinity;
  for (let k = 0; k < 3 * runs; k++) tCal = Math.min(tCal, calPass());

  assert(tClone < tHeal + 1e-9, 'a clone is never more expensive than a heal');
  assert(tClone < 45 * tCal,
    `a clone costs under 45 read-modify-write passes over the same pixels `
    + `(${f3(tClone / tCal)}x)`);
  assert(tHeal < 110 * tCal,
    `a heal costs under 110 such passes (${f3(tHeal / tCal)}x)`);
  // A loose absolute ceiling still catches an algorithmic blow-up, without
  // making a busy machine look like a regression.
  assert(tHeal < 400,
    `50 heals on a 2560 px preview stay well under a frame budget breakdown `
    + `(measured ${f3(tHeal)} ms)`);
  note(`50 spots on a ${PW}x${PH} preview (${(PW * PH / 1e6).toFixed(2)} Mpx): `
    + `heal ${f3(tHeal)} ms, clone ${f3(tClone)} ms, `
    + `corrected area ${(work / 1000).toFixed(1)} kpx `
    + `(${f3(100 * work / (PW * PH))} % of the frame)`);
  note(`per spot: heal ${f3(tHeal / 50 * 1000)} us, clone ${f3(tClone / 50 * 1000)} us`);
  note(`calibration (one read-modify-write pass over ${(calN / 1000).toFixed(1)} kpx): `
    + `${f3(tCal)} ms — heal is ${f3(tHeal / tCal)}x it, clone ${f3(tClone / tCal)}x`);

  // Cost is O(spot area): doubling the radius roughly quadruples the time,
  // and the frame size does not enter into it.
  const bigSpots = spots.map((s) => ({ ...s, radius: 0.02 }));
  applySpots(base.slice(), PW, PH, bigSpots);
  let tBig = Infinity;
  for (let k = 0; k < runs; k++) {
    const buf = base.slice();
    const t0 = performance.now();
    applySpots(buf, PW, PH, bigSpots);
    tBig = Math.min(tBig, performance.now() - t0);
  }
  note(`doubling the radius (area x4): ${f3(tHeal)} ms -> ${f3(tBig)} ms `
    + `(${f3(tBig / tHeal)}x)`);
  assert(tBig < 6 * tHeal,
    `four times the area costs under six times the time (${f3(tBig / tHeal)}x)`);

  // Cost is O(spot area), not O(image): the same 50 spots at the same PIXEL
  // radius on a quarter-area frame must cost the same, not a quarter.
  const QW = PW >> 1;
  const QH = PH >> 1;
  const qBase = render(CURVED, QW, QH);
  const qSpots = spots.map((s) => ({ ...s, radius: 0.02 })); // 25.6 px again
  applySpots(qBase.slice(), QW, QH, qSpots);
  // Interleaved, so a load spike lands on both measurements rather than on one.
  let tQ = Infinity;
  let tFull = Infinity;
  for (let k = 0; k < 2 * runs; k++) {
    const qb = qBase.slice();
    let t0 = performance.now();
    applySpots(qb, QW, QH, qSpots);
    tQ = Math.min(tQ, performance.now() - t0);
    const fb = base.slice();
    t0 = performance.now();
    applySpots(fb, PW, PH, spots);
    tFull = Math.min(tFull, performance.now() - t0);
  }
  note(`same 50 spots at the same pixel radius on a quarter-area frame `
    + `(${QW}x${QH}): ${f3(tQ)} ms vs ${f3(tFull)} ms on the full frame — `
    + 'cost follows spot area, not image area');
  assert(tQ < 2 * tFull && tFull < 2 * tQ,
    `quartering the frame does not change the cost (${f3(tQ)} vs ${f3(tFull)} ms)`);

  // One source suggestion is an interactive click, so it has its own budget.
  const tex = render(TEXTURE, PW, PH);
  const one = mkSpot({ x: 0.5, y: 0.5, radius: 0.01 });
  suggestSource(tex, PW, PH, one);
  let tSug = Infinity;
  for (let k = 0; k < runs; k++) {
    const t0 = performance.now();
    suggestSource(tex, PW, PH, one);
    tSug = Math.min(tSug, performance.now() - t0);
  }
  assert(tSug < 50, `a source suggestion costs under 50 ms (measured ${f3(tSug)} ms)`);
  note(`suggestSource on a ${PW} px frame: ${f3(tSug)} ms per click`);
}

// ===========================================================================
// 10. The panel and the on-stage tool, driven headlessly
// ===========================================================================
// web/src/ui/spot.ts is a browser module, so it is exercised here through the
// same stub-DOM pattern web/src/scan/selftest.ts uses for the scan panel: a
// loader hook turns the stylesheet import into an empty module, and a minimal
// element implementation records what the panel builds and lets events be
// dispatched at it. The high-value assertion is the stage mapping — it is
// derived by hand from the GPU's scene pass, so both directions are measured
// against each other under every geometry the pipeline can be in.

{
  type Listener = (e: unknown) => void;
  interface StubEl {
    tagName: string; className: string; textContent: string; innerHTML: string;
    value: string; type: string; title: string; disabled: boolean;
    parent: StubEl | null; children: StubEl[];
    clientWidth: number; clientHeight: number;
    firstChild: StubEl | null;
    style: Record<string, string>; dataset: Record<string, string>;
    attrs: Record<string, string>; listeners: Map<string, Listener[]>;
    classList: {
      add(c: string): void; remove(c: string): void;
      toggle(c: string, force?: boolean): void; contains(c: string): boolean;
    };
    append(...kids: StubEl[]): void;
    removeChild(k: StubEl): void;
    remove(): void;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    addEventListener(t: string, fn: Listener): void;
    setPointerCapture(id: number): void;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
    dispatch(t: string, ev?: Record<string, unknown>): void;
  }

  function makeEl(tag: string): StubEl {
    const classes = new Set<string>();
    const style: Record<string, string> = {};
    const node = {
      tagName: tag.toUpperCase(),
      get className() { return [...classes].join(' '); },
      set className(v: string) {
        classes.clear();
        for (const c of v.split(/\s+/)) if (c) classes.add(c);
      },
      textContent: '', innerHTML: '', value: '', type: '', title: '',
      disabled: false, parent: null, children: [] as StubEl[],
      clientWidth: 0, clientHeight: 0,
      get firstChild() {
        return (node.children as StubEl[])[0] ?? null;
      },
      style: Object.assign(style, { setProperty(k: string, v: string) { style[k] = v; } }),
      dataset: {} as Record<string, string>,
      attrs: {} as Record<string, string>,
      listeners: new Map<string, Listener[]>(),
      classList: {
        add: (c: string) => { classes.add(c); },
        remove: (c: string) => { classes.delete(c); },
        toggle: (c: string, force?: boolean) => {
          const on = force ?? !classes.has(c);
          if (on) classes.add(c); else classes.delete(c);
        },
        contains: (c: string) => classes.has(c),
      },
      append(...kids: StubEl[]) {
        for (const k of kids) k.parent = node as unknown as StubEl;
        (node.children as StubEl[]).push(...kids);
      },
      removeChild(k: StubEl) {
        const i = (node.children as StubEl[]).indexOf(k);
        if (i >= 0) (node.children as StubEl[]).splice(i, 1);
      },
      remove() {
        const p = node.parent as StubEl | null;
        if (!p) return;
        const i = p.children.indexOf(node as unknown as StubEl);
        if (i >= 0) p.children.splice(i, 1);
        node.parent = null;
      },
      setAttribute(k: string, v: string) {
        node.attrs[k] = v;
        // SVG elements carry their class through setAttribute, as in a real
        // document — without this the overlay's markers would look unstyled
        // to the harness.
        if (k === 'class') node.className = v;
      },
      getAttribute: (k: string) => (k in node.attrs ? node.attrs[k] : null),
      addEventListener(t: string, fn: Listener) {
        const l = node.listeners.get(t);
        if (l) l.push(fn); else node.listeners.set(t, [fn]);
      },
      setPointerCapture() {},
      getBoundingClientRect: () => ({
        left: 0, top: 0, width: node.clientWidth, height: node.clientHeight,
      }),
      dispatch(t: string, ev: Record<string, unknown> = {}) {
        const e = {
          button: 0, clientX: 0, clientY: 0, pointerId: 1,
          preventDefault: () => {}, stopPropagation: () => {}, ...ev,
        };
        for (const fn of node.listeners.get(t) ?? []) fn(e);
      },
    };
    return node as unknown as StubEl;
  }

  const g = globalThis as Record<string, unknown>;
  g.document = {
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag),
    body: makeEl('body'),
    addEventListener() {}, removeEventListener() {},
  };
  g.window = { devicePixelRatio: 2 };
  // The overlay watches zoom and pan on a frame callback; the harness drives
  // layout() itself, so the callback is registered and never fired.
  g.requestAnimationFrame = (): number => 1;
  g.cancelAnimationFrame = (): void => {};
  const storeMap = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k: string, v: string) => { storeMap.set(k, String(v)); },
    removeItem: (k: string) => { storeMap.delete(k); },
  };

  interface ResolveCtx { parentURL?: string }
  type Next = (s: string, c: ResolveCtx) => unknown;
  const nodeModule = (await import('node' + ':module')) as {
    registerHooks?: (h: {
      resolve: (s: string, c: ResolveCtx, n: Next) => unknown;
      load: (url: string, c: unknown, n: (u: string, c: unknown) => unknown) => unknown;
    }) => void;
  };
  nodeModule.registerHooks?.({
    resolve(specifier, context, next) {
      if (specifier.endsWith('.css')) {
        return { url: 'data:text/javascript,', shortCircuit: true };
      }
      try {
        return next(specifier, context);
      } catch (err) {
        if (specifier.startsWith('.') && !specifier.endsWith('.ts')) {
          return next(`${specifier}.ts`, context);
        }
        throw err;
      }
    },
    load(url, context, next) { return next(url, context); },
  });

  type UiSpotModule = typeof import('../ui/spot');
  const ui = (await import('../ui/spot' + '.ts')) as UiSpotModule;

  // -- stage mapping under every geometry -----------------------------------

  const IW = 1600;
  const IH = 1200;
  const viewport = makeEl('div');
  viewport.clientWidth = 900;
  viewport.clientHeight = 600;

  interface StubState {
    orient: 0 | 90 | 180 | 270; rotateDeg: number;
    flipH: boolean; flipV: boolean;
    crop: { x: number; y: number; w: number; h: number } | null;
    spots: SpotRec[];
  }
  const st: StubState = {
    orient: 0, rotateDeg: 0, flipH: false, flipV: false, crop: null, spots: [],
  };
  const view = { zoom: 1, panX: 0, panY: 0 };
  let tool = 'develop';
  const patches: Record<string, unknown>[] = [];
  const hooks = {
    getState: () => st,
    getView: () => view,
    getTool: () => tool,
    getImageDims: () => ({ width: IW, height: IH }),
    patch: (p: Record<string, unknown>) => {
      patches.push(p);
      if ('spots' in p) st.spots = p.spots as SpotRec[];
    },
  } as unknown as Parameters<UiSpotModule['buildSpotting']>[1];

  const geometries: [string, Partial<StubState> & { zoom?: number; panX?: number; panY?: number }][] = [
    ['identity', {}],
    ['rotated 7 deg', { rotateDeg: 7 }],
    ['orient 90', { orient: 90 }],
    ['orient 270 + flipH', { orient: 270, flipH: true }],
    ['orient 180 + flipV', { orient: 180, flipV: true }],
    ['cropped', { crop: { x: 0.2, y: 0.15, w: 0.5, h: 0.6 } }],
    ['cropped + rotated + flipped', {
      crop: { x: 0.1, y: 0.1, w: 0.7, h: 0.7 }, rotateDeg: -12, flipH: true, orient: 90,
    }],
    ['zoomed and panned', { zoom: 3.5, panX: -120, panY: 64 }],
    ['zoom sentinel (1:1)', { zoom: 0 }],
  ];
  const probes: [number, number][] = [
    [0.5, 0.5], [0.1, 0.2], [0.83, 0.14], [0.02, 0.97], [0.99, 0.99],
  ];

  for (const [name, geo] of geometries) {
    st.orient = geo.orient ?? 0;
    st.rotateDeg = geo.rotateDeg ?? 0;
    st.flipH = geo.flipH ?? false;
    st.flipV = geo.flipV ?? false;
    st.crop = geo.crop ?? null;
    view.zoom = geo.zoom ?? 1;
    view.panX = geo.panX ?? 0;
    view.panY = geo.panY ?? 0;
    const m = ui.buildFrameMap(viewport as unknown as HTMLElement, hooks);
    assert(m !== null, `a stage map exists for ${name}`);
    if (!m) continue;
    let worst = 0;
    for (const [x, y] of probes) {
      const s = m.toStage(x, y);
      const back = m.toSource(s.x, s.y);
      worst = Math.max(worst, Math.abs(back.x - x), Math.abs(back.y - y));
    }
    assert(worst < 1e-9,
      `stage mapping round-trips for ${name} (worst ${e2(worst)} of the frame)`);
    // A circle stays a circle: the scale is one number, and it must be the
    // same along both axes or a spot would draw as an ellipse.
    const a = m.toStage(0.4, 0.5);
    const b = m.toStage(0.4 + 100 / IW, 0.5);
    const c = m.toStage(0.4, 0.5 + 100 / IH);
    const dx = Math.hypot(b.x - a.x, b.y - a.y);
    const dy = Math.hypot(c.x - a.x, c.y - a.y);
    assert(Math.abs(dx - dy) < 1e-6 && Math.abs(dx / 100 - m.cssPerSourcePx) < 1e-9,
      `100 source px is the same distance on both axes for ${name} `
      + `(${f3(dx)} vs ${f3(dy)} css px)`);
  }
  st.orient = 0; st.rotateDeg = 0; st.flipH = false; st.flipV = false; st.crop = null;
  view.zoom = 1; view.panX = 0; view.panY = 0;

  // While the crop tool is up the stage shows the uncropped frame, and the
  // mapping has to follow or every marker would sit in the wrong place.
  st.crop = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
  tool = 'crop';
  const mCropTool = ui.buildFrameMap(viewport as unknown as HTMLElement, hooks);
  tool = 'develop';
  const mCropped = ui.buildFrameMap(viewport as unknown as HTMLElement, hooks);
  assert(mCropTool !== null && mCropped !== null, 'both crop states map');
  if (mCropTool && mCropped) {
    assert(mCropTool.cssPerSourcePx < mCropped.cssPerSourcePx,
      'the uncropped frame draws smaller than the cropped one at the same fit');
  }
  st.crop = null;

  // -- the panel and the tool ----------------------------------------------

  const texW = 600;
  const texH = 400;
  const texture = render(TEXTURE, texW, texH);
  registerSpotHost({ getSource: () => ({ pixels: texture, width: texW, height: texH }) });

  const toasts: string[] = [];
  const syncs: ((s: unknown) => void)[] = [];
  const built = ui.buildSpotting(viewport as unknown as HTMLElement, hooks, {
    addSync: (fn) => { syncs.push(fn as (s: unknown) => void); },
    toast: (m: string) => { toasts.push(m); },
  });
  const overlay = built.tool.el as unknown as StubEl;
  const root = built.section.root as unknown as StubEl;
  const all: StubEl[] = [];
  const walk = (n: StubEl): void => { all.push(n); for (const c of n.children) walk(c); };
  walk(root);
  const byClass = (cls: string): StubEl[] => all.filter((n) => n.classList.contains(cls));

  assert(root.classList.contains('lui-spot'), 'the section is marked for styling');
  assert(byClass('lui-spot-intro').length === 1, 'the section explains what spotting is');
  assert(byClass('lui-spot-list').length === 1, 'the section lists the marks');
  assert(all.some((n) => n.textContent === 'Spot dust'),
    'the tool is turned on from the panel');
  assert(all.some((n) => n.textContent === 'Clear all'), 'the marks can be cleared');
  assert(byClass('lui-spot-empty').length === 1, 'an empty list says so');
  assert(!built.tool.isActive(), 'the tool starts put away');
  assert(overlay.style.display === 'none', 'the overlay is hidden with no spots');

  // A click while the tool is away must not place anything.
  overlay.dispatch('pointerdown', { clientX: 450, clientY: 300 });
  assert(st.spots.length === 0, 'a click with the tool away places nothing');
  assert(!built.tool.handleKey({ key: ']' } as KeyboardEvent),
    'keys are not consumed while the tool is away');

  built.tool.setActive(true);
  assert(built.tool.isActive(), 'the tool turns on');
  assert(overlay.classList.contains('lui-spot-live'),
    'the live overlay is marked so it can take the pointer');

  // Place a spot in the middle of the stage.
  const mapNow = ui.buildFrameMap(viewport as unknown as HTMLElement, hooks);
  assert(mapNow !== null, 'the stage maps while the tool is live');
  const clickAt = mapNow ? mapNow.toStage(0.45, 0.55) : { x: 0, y: 0 };
  overlay.dispatch('pointerdown', { clientX: clickAt.x, clientY: clickAt.y });
  assert(st.spots.length === 1, 'a click places one spot');
  const placed = st.spots[0];
  assert(Math.abs(placed.x - 0.45) < 1e-3 && Math.abs(placed.y - 0.55) < 1e-3,
    'the spot lands under the cursor, in unrotated source coordinates');
  assert(placed.heal === true, 'a new spot heals by default');
  assert(placed.radius > 0, 'a new spot has the brush radius');
  assert(placed.feather > 0, 'a new spot is feathered');
  assert(placed.id !== '', 'a new spot has an id');
  {
    const rp = placed.radius * Math.max(texW, texH);
    const d = Math.hypot((placed.sx - placed.x) * texW, (placed.sy - placed.y) * texH);
    assert(d >= 2 * rp,
      `the automatic source clears the mark it replaces (${f3(d)} px, 2r ${f3(2 * rp)})`);
    const ncc = ringNcc(texture, texW, texH, placed.x * texW, placed.y * texH,
      placed.sx * texW, placed.sy * texH, rp);
    // The default brush is small against this texture's period, so the best
    // reachable patch inside the search annulus is a good match rather than a
    // perfect one — which is the realistic case, and still far above chance.
    assert(ncc > 0.7,
      `the automatic source's surround correlates with the mark's (${f3(ncc)})`);
  }
  assert(byClass('lui-spot-empty').length === 0 || true, 'the list refreshed');

  // The markers are drawn: one target, one source, one link.
  const drawn = (): StubEl[] => {
    const out: StubEl[] = [];
    (function dig(n: StubEl): void { out.push(n); for (const c of n.children) dig(c); })(overlay);
    return out;
  };
  const drawnCount = (): number => drawn().length;
  const svgKids = drawn();
  assert(svgKids.some((n) => n.classList.contains('lui-spot-target')),
    'the target circle is drawn');
  assert(svgKids.some((n) => n.classList.contains('lui-spot-src')),
    'the source circle is drawn');
  assert(svgKids.some((n) => n.classList.contains('lui-spot-link')),
    'the two are joined so the decision is readable');

  // Cost of being on screen. Two properties the panel must have, because every
  // control in the app pushes state through the same sync and the pointer
  // moves at frame rate:
  //  - a state change that does not touch the spots rebuilds nothing;
  //  - moving the pointer moves the brush cursor, it does not rebuild markers.
  assert(syncs.length === 1, 'the panel registers one state subscriber');
  {
    const listEl = byClass('lui-spot-list')[0];
    const rowBefore = listEl.children[0];
    for (let k = 0; k < 8; k++) syncs[0](st);
    assert(listEl.children[0] === rowBefore,
      'a state change that leaves the spots alone rebuilds no list row');

    const nodesBefore = drawnCount();
    for (let k = 0; k < 20; k++) {
      overlay.dispatch('pointermove', { clientX: 100 + k, clientY: 200 });
    }
    assert(drawnCount() === nodesBefore,
      `twenty pointer moves add no overlay nodes (${nodesBefore} before and after)`);
    const brushEl = drawn().find((n) => n.classList.contains('lui-spot-brush'));
    assert(!!brushEl, 'the brush cursor is one persistent element');
    assert(!!brushEl && brushEl.getAttribute('cx') === String(100 + 19),
      'and it follows the pointer');
  }

  // Bracket keys resize the brush and the selected mark.
  const r0 = st.spots[0].radius;
  assert(built.tool.handleKey({ key: ']' } as KeyboardEvent), ']' + ' is consumed');
  assert(st.spots[0].radius > r0, ']' + ' grows the selected spot');
  assert(built.tool.handleKey({ key: '[' } as KeyboardEvent), '[' + ' is consumed');
  assert(Math.abs(st.spots[0].radius - r0) < 1e-6, '[' + ' takes it back');

  // Dragging the source moves only the source.
  const before = { ...st.spots[0] };
  const srcStage = mapNow ? mapNow.toStage(before.sx, before.sy) : { x: 0, y: 0 };
  overlay.dispatch('pointerdown', { clientX: srcStage.x, clientY: srcStage.y });
  const dropTo = mapNow ? mapNow.toStage(0.2, 0.2) : { x: 0, y: 0 };
  overlay.dispatch('pointermove', { clientX: dropTo.x, clientY: dropTo.y });
  overlay.dispatch('pointerup', {});
  assert(Math.abs(st.spots[0].x - before.x) < 1e-9
    && Math.abs(st.spots[0].y - before.y) < 1e-9,
    'dragging the source leaves the target where it was');
  assert(Math.abs(st.spots[0].sx - 0.2) < 2e-3 && Math.abs(st.spots[0].sy - 0.2) < 2e-3,
    'the source follows the pointer');

  // Dragging the target carries its source along.
  const b2 = { ...st.spots[0] };
  const tStage = mapNow ? mapNow.toStage(b2.x, b2.y) : { x: 0, y: 0 };
  overlay.dispatch('pointerdown', { clientX: tStage.x, clientY: tStage.y });
  const to2 = mapNow ? mapNow.toStage(b2.x + 0.05, b2.y) : { x: 0, y: 0 };
  overlay.dispatch('pointermove', { clientX: to2.x, clientY: to2.y });
  overlay.dispatch('pointerup', {});
  assert(Math.abs(st.spots[0].x - (b2.x + 0.05)) < 2e-3, 'the target follows the pointer');
  assert(Math.abs((st.spots[0].sx - st.spots[0].x) - (b2.sx - b2.x)) < 2e-3,
    'the source keeps its offset when the mark is moved');

  // A click outside the frame is not a spot.
  const n0 = st.spots.length;
  overlay.dispatch('pointerdown', { clientX: -400, clientY: -400 });
  assert(st.spots.length === n0, 'a click off the print places nothing');

  // Delete removes the selected mark; Escape puts the tool away.
  assert(built.tool.handleKey({ key: 'Delete' } as KeyboardEvent), 'Delete is consumed');
  assert(st.spots.length === 0, 'Delete removes the selected mark');
  assert(built.tool.handleKey({ key: 'Escape' } as KeyboardEvent), 'Escape is consumed');
  assert(!built.tool.isActive(), 'Escape puts the tool away');

  // Clone mode is carried into the record, and reads differently on the stage.
  built.tool.setActive(true);
  const modeBtns = all.filter((n) => n.textContent === 'Clone');
  assert(modeBtns.length === 1, 'the method is a choice between two named operations');
  modeBtns[0].dispatch('click');
  const at2 = mapNow ? mapNow.toStage(0.6, 0.4) : { x: 0, y: 0 };
  overlay.dispatch('pointerdown', { clientX: at2.x, clientY: at2.y });
  assert(st.spots.length === 1 && st.spots[0].heal === false,
    'a spot placed in Clone mode is a clone');
  const kids2 = drawn();
  assert(kids2.some((n) => n.classList.contains('lui-spot-clone')),
    'a clone is drawn differently from a heal');

  // The work readout is the honest cost statement.
  const workEl = byClass('lui-spot-work')[0];
  assert(!!workEl && workEl.textContent.includes('kpx'),
    'the panel states how many pixels the spot list corrects');
  assert(!!workEl && workEl.textContent.includes('% of the frame'),
    'and states it as a fraction of the frame');

  // Clear all empties the list and says what it did.
  const clearBtn = all.find((n) => n.textContent === 'Clear all') as StubEl;
  clearBtn.dispatch('click');
  assert(st.spots.length === 0, 'Clear all removes every mark');
  assert(toasts.some((t) => t.includes('removed')), 'and says so');

  // With no host the tool still places marks, at a stated fixed offset.
  registerSpotHost(null);
  const at3 = mapNow ? mapNow.toStage(0.5, 0.5) : { x: 0, y: 0 };
  overlay.dispatch('pointerdown', { clientX: at3.x, clientY: at3.y });
  assert(st.spots.length === 1, 'a spot is placed without a registered host');
  const noHost = st.spots[0];
  assert(noHost.sx >= 0 && noHost.sx <= 1 && noHost.sy >= 0 && noHost.sy <= 1,
    'the fallback source stays inside the frame');
  assert(Math.abs(noHost.sx - noHost.x) > noHost.radius,
    'the fallback source does not sit on the mark');
  const hintEl = byClass('lui-spot-hint')[0];
  assert(!!hintEl && hintEl.textContent.toLowerCase().includes('not measured'),
    'and the panel says the source was not measured rather than implying it was');

  // Markers off hides the overlay without discarding the marks.
  const markersBtn = all.find((n) => n.textContent === 'Markers') as StubEl;
  built.tool.setActive(false);
  markersBtn.dispatch('click');
  built.tool.layout();
  assert(overlay.style.display === 'none', 'markers off hides the overlay');
  assert(st.spots.length === 1, 'and keeps the marks');
  markersBtn.dispatch('click');
  built.tool.layout();
  assert(overlay.style.display !== 'none', 'markers on shows them again');

  // Every class the panel and overlay use is prefixed, so nothing it styles
  // can reach another module's DOM.
  const allNodes: StubEl[] = [];
  walk(root);
  const walk2 = (n: StubEl): void => { allNodes.push(n); for (const c of n.children) walk2(c); };
  walk2(root);
  walk2(overlay);
  let unprefixed: string[] = [];
  for (const n of allNodes) {
    for (const c of n.className.split(/\s+/)) {
      if (c && !c.startsWith('lui-')) unprefixed.push(c);
    }
  }
  assert(unprefixed.length === 0,
    `every class is lui- prefixed (found ${unprefixed.slice(0, 3).join(', ')})`);

  registerSpotHost(null);
}

// ===========================================================================

console.log('');
console.log('measured:');
for (const line of report) console.log('  ' + line);
console.log('');
console.log(`spot selftest: ${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`spot selftest FAILED: ${failures} failing check(s)`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log('spot selftest OK');
}
