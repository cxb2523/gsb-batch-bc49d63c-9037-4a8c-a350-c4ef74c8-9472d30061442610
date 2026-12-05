// Mask-math selftest. Run from the repo with:
//   node web/src/masks/selftest.ts
// Uses only erasable TypeScript syntax so node's type stripping executes it
// directly; the module specifier is built at runtime because extensionless
// static imports do not resolve under node and literal '.ts' specifiers are
// rejected by the frozen tsconfig.
//
// What is measured:
//   1. radial   — coverage at known points, feather monotonicity, aspect
//                 correction (a round card stays round on a 3:2 frame),
//                 rotation, inside/outside;
//   2. linear   — endpoints, midpoint, clamping, perpendicular invariance,
//                 degenerate gradient;
//   3. brush    — stamp profile, hardness plateau, flow, swept strokes,
//                 erase, and rasterizer/evaluator agreement;
//   4. luminosity — band selection, feathered ends, open ends, argument checks;
//   5. combiner — add/subtract/intersect algebra, inversion, amount, order,
//                 the 8-mask limit, composite bounds;
//   6. stability — the same shape at 2x resolution reproduces the 1x coverage.

export {}; // module context for top-level await

type MasksModule = typeof import('./index');
type Types = typeof import('../types');
type LocalAdjustment = import('../types').LocalAdjustment;
type RadialMask = import('../types').RadialMask;
type LinearMask = import('../types').LinearMask;
type BrushMask = import('../types').BrushMask;
type LuminosityMask = import('../types').LuminosityMask;
type MaskShape = import('../types').MaskShape;
type MaskCombine = import('../types').MaskCombine;

const masks = (await import('./index' + '.ts')) as MasksModule;
const types = (await import('../types' + '.ts')) as Types;
const {
  MASK_LIMIT, activeMasks, adjustmentIsInert, brushValueAt, combineStep,
  composeMasks, coverageToBytes, isAtlasShape, linearValueAt, luminosityValueAt,
  maskValueAt, radialValueAt, rasterizeMask, shapeDigest,
} = masks;
const { DEFAULT_LOCAL_ADJUST } = types;

// --- harness ---------------------------------------------------------------

let checks = 0;
let failures = 0;
function assert(cond: boolean, msg: string): void {
  checks++;
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}
function near(a: number, b: number, eps: number, msg: string): void {
  assert(Math.abs(a - b) <= eps, `${msg} (got ${a.toFixed(6)}, want ${b.toFixed(6)} +-${eps})`);
}

/** Bilinear sample of a rasterized field at normalized (x, y). */
function sampleField(f: Float32Array, w: number, h: number, x: number, y: number): number {
  const fx = Math.min(Math.max(x * w - 0.5, 0), w - 1);
  const fy = Math.min(Math.max(y * h - 0.5, 0), h - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, w - 1);
  const y1 = Math.min(y0 + 1, h - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a = f[y0 * w + x0] * (1 - tx) + f[y0 * w + x1] * tx;
  const b = f[y1 * w + x0] * (1 - tx) + f[y1 * w + x1] * tx;
  return a * (1 - ty) + b * ty;
}

/**
 * Rasterize at (w,h) and at (2w,2h) and compare: the mean of each 2x2 block of
 * the fine field must reproduce the coarse pixel. Returns max and rms error.
 */
function resolutionError(
  shape: MaskShape, w: number, h: number, aspect: number,
  luma?: (x: number, y: number) => number,
): { max: number; rms: number } {
  const lumaBuf = (ww: number, hh: number): Float32Array | undefined => {
    if (!luma) return undefined;
    const b = new Float32Array(ww * hh);
    for (let y = 0; y < hh; y++) {
      for (let x = 0; x < ww; x++) b[y * ww + x] = luma((x + 0.5) / ww, (y + 0.5) / hh);
    }
    return b;
  };
  const c = rasterizeMask(shape, w, h, lumaBuf(w, h), aspect);
  const f = rasterizeMask(shape, w * 2, h * 2, lumaBuf(w * 2, h * 2), aspect);
  let max = 0;
  let sum = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const m = (f[(2 * y) * 2 * w + 2 * x] + f[(2 * y) * 2 * w + 2 * x + 1]
        + f[(2 * y + 1) * 2 * w + 2 * x] + f[(2 * y + 1) * 2 * w + 2 * x + 1]) / 4;
      const e = Math.abs(m - c[y * w + x]);
      if (e > max) max = e;
      sum += e * e;
    }
  }
  return { max, rms: Math.sqrt(sum / (w * h)) };
}

const radial = (o: Partial<RadialMask> = {}): RadialMask => ({
  kind: 'radial', cx: 0.5, cy: 0.5, rx: 0.25, ry: 0.25, angle: 0,
  feather: 0.5, inside: true, ...o,
});
const linear = (o: Partial<LinearMask> = {}): LinearMask => ({
  kind: 'linear', x0: 0.5, y0: 0.2, x1: 0.5, y1: 0.8, ...o,
});
const brush = (
  points: { x: number; y: number }[], o: Partial<import('../types').BrushStroke> = {},
): BrushMask => ({
  kind: 'brush',
  strokes: [{ points, radius: 0.1, hardness: 0.5, flow: 1, erase: false, ...o }],
});
const lum = (o: Partial<LuminosityMask> = {}): LuminosityMask => ({
  kind: 'luminosity', lo: 0.3, hi: 0.7, feather: 0.1, ...o,
});

// ===========================================================================
// 1. Radial
// ===========================================================================

{
  const m = radial({ feather: 0 });
  near(radialValueAt(m, 0.5, 0.5, 1), 1, 0, 'radial: centre is fully covered');
  near(radialValueAt(m, 0.5 + 0.249, 0.5, 1), 1, 0, 'radial: hard edge covers up to the radius');
  near(radialValueAt(m, 0.5 + 0.251, 0.5, 1), 0, 0, 'radial: hard edge is 0 past the radius');
  near(radialValueAt(m, 0.5, 0.5 + 0.251, 1), 0, 0, 'radial: hard edge on the vertical axis too');
  near(radialValueAt(m, 0.9, 0.9, 1), 0, 0, 'radial: far corner is uncovered');
}

{
  // feather 0.5 -> the outer half of the radius is the ramp; t = 0.75 is its
  // midpoint, where smoothstep is exactly 0.5.
  const m = radial({ feather: 0.5 });
  near(radialValueAt(m, 0.5, 0.5, 1), 1, 1e-9, 'radial: feathered centre still full');
  near(radialValueAt(m, 0.5 + 0.125, 0.5, 1), 1, 1e-9, 'radial: plateau inside 1-feather');
  near(radialValueAt(m, 0.5 + 0.25 * 0.75, 0.5, 1), 0.5, 1e-6,
    'radial: feather midpoint is exactly half coverage');
  near(radialValueAt(m, 0.5 + 0.25, 0.5, 1), 0, 1e-9, 'radial: coverage reaches 0 at the radius');
}

{
  // Monotone falloff along a ray, and strictly decreasing inside the ramp.
  const m = radial({ feather: 0.6 });
  let mono = true;
  let strict = 0;
  let prev = 2;
  for (let i = 0; i <= 200; i++) {
    const v = radialValueAt(m, 0.5 + (i / 200) * 0.4, 0.5, 1);
    if (v > prev + 1e-9) mono = false;
    if (v < prev - 1e-9) strict++;
    prev = v;
  }
  assert(mono, 'radial: coverage is monotone non-increasing along a ray');
  assert(strict > 40, `radial: the feather really ramps (${strict} strictly decreasing steps)`);
}

{
  // Aspect correction: rx is a fraction of the width, ry of the height, so on a
  // 2:1 frame a circle on the print needs rx = ry/2... and a mask with
  // rx = ry reaches twice as far horizontally in PRINT distance.
  const m = radial({ rx: 0.2, ry: 0.4, feather: 0, angle: 0 });
  const A = 2;
  assert(radialValueAt(m, 0.5 + 0.199, 0.5, A) === 1 && radialValueAt(m, 0.5 + 0.201, 0.5, A) === 0,
    'radial: rx is a fraction of the frame WIDTH under aspect correction');
  assert(radialValueAt(m, 0.5, 0.5 + 0.399, A) === 1 && radialValueAt(m, 0.5, 0.5 + 0.401, A) === 0,
    'radial: ry is a fraction of the frame HEIGHT under aspect correction');
  // Round on the print: equal print distances in x and y need rx*A = ry.
  const round = radial({ rx: 0.2, ry: 0.4, feather: 0, angle: 0 });
  const dx = 0.1;      // 0.1 * A = 0.2 frame-height units
  const dy = 0.2;      // 0.2 frame-height units
  near(radialValueAt(round, 0.5 + dx, 0.5, A), radialValueAt(round, 0.5, 0.5 + dy, A), 1e-12,
    'radial: equal print distances give equal coverage (the card is round)');
}

{
  // Rotation is a true rotation on the print: a 90-degree turn swaps the axes.
  const A = 1.5;
  const m0 = radial({ rx: 0.3, ry: 0.1, angle: 0, feather: 0.2 });
  const m90 = radial({ rx: 0.3, ry: 0.1, angle: 90, feather: 0.2 });
  // A point 0.1 frame-height units along +x on the print.
  const px = 0.5 + 0.1 / A;
  near(radialValueAt(m90, px, 0.5, A), radialValueAt(m0, 0.5, 0.6, A), 1e-9,
    'radial: 90 degrees maps the +x print direction onto +y');
  assert(radialValueAt(m0, px, 0.5, A) > radialValueAt(m90, px, 0.5, A) + 0.2,
    'radial: rotating the ellipse actually changes coverage off-axis');
  const m180 = radial({ rx: 0.3, ry: 0.1, angle: 180, feather: 0.2 });
  near(radialValueAt(m180, px, 0.5, A), radialValueAt(m0, px, 0.5, A), 1e-9,
    'radial: 180 degrees is the same ellipse');
}

{
  const inM = radial({ feather: 0.4, inside: true });
  const outM = radial({ feather: 0.4, inside: false });
  for (const [x, y] of [[0.5, 0.5], [0.6, 0.55], [0.1, 0.9], [0.72, 0.5]] as const) {
    near(radialValueAt(inM, x, y, 1) + radialValueAt(outM, x, y, 1), 1, 1e-9,
      `radial: inside and outside are complementary at (${x}, ${y})`);
  }
  near(radialValueAt(outM, 0.5, 0.5, 1), 0, 1e-9,
    'radial: inside=false leaves the centre alone (the burning card hole)');
  near(radialValueAt(outM, 0.02, 0.02, 1), 1, 1e-9,
    'radial: inside=false burns the corners fully');
}

{
  // feather 1 fades from the very centre; degenerate radii do not blow up.
  const m = radial({ feather: 1 });
  near(radialValueAt(m, 0.5, 0.5, 1), 1, 1e-9, 'radial: feather 1 still peaks at the centre');
  near(radialValueAt(m, 0.5 + 0.125, 0.5, 1), 0.5, 1e-6,
    'radial: feather 1 is half way at half the radius');
  const tiny = radial({ rx: 0, ry: 0, feather: 0 });
  assert(Number.isFinite(radialValueAt(tiny, 0.5, 0.5, 1)),
    'radial: a zero-radius mask is finite');
  near(radialValueAt(tiny, 0.6, 0.6, 1), 0, 0, 'radial: a zero-radius mask covers nothing');
}

// ===========================================================================
// 2. Linear
// ===========================================================================

{
  const m = linear({ x0: 0.5, y0: 0.2, x1: 0.5, y1: 0.8 });
  near(linearValueAt(m, 0.5, 0.2, 1), 0, 1e-9, 'linear: no coverage at the start line');
  near(linearValueAt(m, 0.5, 0.8, 1), 1, 1e-9, 'linear: full coverage at the end line');
  near(linearValueAt(m, 0.5, 0.5, 1), 0.5, 1e-9, 'linear: half way is exactly half');
  near(linearValueAt(m, 0.5, 0.05, 1), 0, 1e-9, 'linear: clamped to 0 before the start');
  near(linearValueAt(m, 0.5, 0.99, 1), 1, 1e-9, 'linear: clamped to 1 past the end');
  near(linearValueAt(m, 0.02, 0.5, 1), 0.5, 1e-9,
    'linear: coverage is constant along the gradient line direction');
  near(linearValueAt(m, 0.97, 0.35, 1), linearValueAt(m, 0.13, 0.35, 1), 1e-9,
    'linear: perpendicular position does not matter');
  let mono = true;
  let prev = -1;
  for (let i = 0; i <= 100; i++) {
    const v = linearValueAt(m, 0.5, i / 100, 1);
    if (v < prev - 1e-9) mono = false;
    prev = v;
  }
  assert(mono, 'linear: coverage rises monotonically from start to end');
}

{
  const fwd = linear({ x0: 0.5, y0: 0.2, x1: 0.5, y1: 0.8 });
  const rev = linear({ x0: 0.5, y0: 0.8, x1: 0.5, y1: 0.2 });
  near(linearValueAt(rev, 0.5, 0.35, 1), 1 - linearValueAt(fwd, 0.5, 0.35, 1), 1e-9,
    'linear: reversing the drag mirrors the gradient');
  const diag = linear({ x0: 0.2, y0: 0.2, x1: 0.8, y1: 0.8 });
  const A = 1.5;
  // Level lines are perpendicular to the drag ON THE PRINT: step along the
  // print-perpendicular direction and coverage must not move.
  const dxp = 0.6 * A;   // print-space direction of the drag
  const dyp = 0.6;
  const nlen = Math.hypot(dxp, dyp);
  const nx = -dyp / nlen;
  const ny = dxp / nlen;
  const base = linearValueAt(diag, 0.5, 0.5, A);
  const step = 0.1;
  near(linearValueAt(diag, 0.5 + (nx * step) / A, 0.5 + ny * step, A), base, 1e-9,
    'linear: level lines are perpendicular to the drag on the print, not in uv');
}

{
  const zero = linear({ x0: 0.4, y0: 0.4, x1: 0.4, y1: 0.4 });
  near(linearValueAt(zero, 0.4, 0.4, 1), 0, 0, 'linear: a zero-length gradient selects nothing');
  near(linearValueAt(zero, 0.9, 0.1, 1), 0, 0, 'linear: a zero-length gradient is 0 everywhere');
}

// ===========================================================================
// 3. Brush
// ===========================================================================

{
  const dot = brush([{ x: 0.5, y: 0.5 }], { radius: 0.1, hardness: 1, flow: 1 });
  near(brushValueAt(dot, 0.5, 0.5, 1), 1, 1e-9, 'brush: a hard dot is full at its centre');
  near(brushValueAt(dot, 0.5 + 0.099, 0.5, 1), 1, 1e-9, 'brush: hardness 1 has no falloff');
  near(brushValueAt(dot, 0.5 + 0.101, 0.5, 1), 0, 1e-9, 'brush: nothing past the radius');
  near(brushValueAt(dot, 0.5, 0.5 + 0.101, 1), 0, 1e-9, 'brush: radius is isotropic on a square frame');
}

{
  // Long-edge units: on a 2:1 frame the same radius reaches half as far in y
  // (normalized), because y is measured against the short edge.
  const dot = brush([{ x: 0.5, y: 0.5 }], { radius: 0.1, hardness: 1, flow: 1 });
  const A = 2;
  near(brushValueAt(dot, 0.5 + 0.099, 0.5, A), 1, 1e-9,
    'brush: radius is a fraction of the LONG edge in x');
  near(brushValueAt(dot, 0.5, 0.5 + 0.199, A), 1, 1e-9,
    'brush: the same radius spans twice the normalized y on a 2:1 frame');
  near(brushValueAt(dot, 0.5, 0.5 + 0.201, A), 0, 1e-9,
    'brush: and stops there (the stamp is round on the print)');
}

{
  const soft = brush([{ x: 0.5, y: 0.5 }], { radius: 0.2, hardness: 0, flow: 1 });
  near(brushValueAt(soft, 0.5, 0.5, 1), 1, 1e-9, 'brush: hardness 0 still peaks at 1');
  near(brushValueAt(soft, 0.6, 0.5, 1), 0.5, 1e-6,
    'brush: hardness 0 is half way at half the radius');
  const half = brush([{ x: 0.5, y: 0.5 }], { radius: 0.2, hardness: 0.5, flow: 1 });
  near(brushValueAt(half, 0.5 + 0.1, 0.5, 1), 1, 1e-9,
    'brush: hardness 0.5 holds a plateau to half the radius');
  near(brushValueAt(half, 0.5 + 0.15, 0.5, 1), 0.5, 1e-6,
    'brush: and is half way across the middle of its falloff');
  let mono = true;
  let prev = 2;
  for (let i = 0; i <= 100; i++) {
    const v = brushValueAt(soft, 0.5 + (i / 100) * 0.25, 0.5, 1);
    if (v > prev + 1e-9) mono = false;
    prev = v;
  }
  assert(mono, 'brush: the stamp profile is monotone');
}

{
  const flow = brush([{ x: 0.5, y: 0.5 }], { radius: 0.1, hardness: 1, flow: 0.3 });
  near(brushValueAt(flow, 0.5, 0.5, 1), 0.3, 1e-9, 'brush: flow sets how much one stroke deposits');
  const twice: BrushMask = {
    kind: 'brush',
    strokes: [
      { points: [{ x: 0.5, y: 0.5 }], radius: 0.1, hardness: 1, flow: 0.3, erase: false },
      { points: [{ x: 0.5, y: 0.5 }], radius: 0.1, hardness: 1, flow: 0.3, erase: false },
    ],
  };
  near(brushValueAt(twice, 0.5, 0.5, 1), 0.51, 1e-9,
    'brush: a second pass composites over the first (0.3 then 0.3 -> 0.51)');
  let acc = 0;
  const many: BrushMask = { kind: 'brush', strokes: [] };
  for (let i = 0; i < 40; i++) {
    many.strokes.push({
      points: [{ x: 0.5, y: 0.5 }], radius: 0.1, hardness: 1, flow: 0.3, erase: false,
    });
    acc = acc + 0.3 * (1 - acc);
  }
  assert(brushValueAt(many, 0.5, 0.5, 1) <= 1 && brushValueAt(many, 0.5, 0.5, 1) > 0.999,
    'brush: repeated passes approach but never exceed full coverage');
}

{
  const swept = brush([{ x: 0.2, y: 0.5 }, { x: 0.8, y: 0.5 }],
    { radius: 0.08, hardness: 1, flow: 1 });
  near(brushValueAt(swept, 0.5, 0.5, 1), 1, 1e-9, 'brush: the stroke covers between its points');
  near(brushValueAt(swept, 0.5, 0.5 + 0.079, 1), 1, 1e-9, 'brush: the swept band is radius-wide');
  near(brushValueAt(swept, 0.5, 0.5 + 0.081, 1), 0, 1e-9, 'brush: and ends there');
  near(brushValueAt(swept, 0.15, 0.5, 1), 1, 1e-9, 'brush: the stroke has a round cap');
  near(brushValueAt(swept, 0.11, 0.5, 1), 0, 1e-9, 'brush: the cap ends one radius past the point');
  const dense = brush(
    Array.from({ length: 30 }, (_, i) => ({ x: 0.2 + (i / 29) * 0.6, y: 0.5 })),
    { radius: 0.08, hardness: 1, flow: 0.5 },
  );
  near(brushValueAt(dense, 0.5, 0.5, 1), 0.5, 1e-9,
    'brush: a stroke deposits flow ONCE however many points it has (no speed dependence)');
}

{
  const erased: BrushMask = {
    kind: 'brush',
    strokes: [
      { points: [{ x: 0.5, y: 0.5 }], radius: 0.2, hardness: 1, flow: 1, erase: false },
      { points: [{ x: 0.5, y: 0.5 }], radius: 0.1, hardness: 1, flow: 1, erase: true },
    ],
  };
  near(brushValueAt(erased, 0.5, 0.5, 1), 0, 1e-9, 'brush: an erase stroke removes coverage');
  near(brushValueAt(erased, 0.5 + 0.15, 0.5, 1), 1, 1e-9,
    'brush: erasing only affects its own footprint');
  const partial: BrushMask = {
    kind: 'brush',
    strokes: [
      { points: [{ x: 0.5, y: 0.5 }], radius: 0.2, hardness: 1, flow: 1, erase: false },
      { points: [{ x: 0.5, y: 0.5 }], radius: 0.2, hardness: 1, flow: 0.4, erase: true },
    ],
  };
  near(brushValueAt(partial, 0.5, 0.5, 1), 0.6, 1e-9, 'brush: erase flow is partial');
  const onlyErase = brush([{ x: 0.5, y: 0.5 }], { erase: true });
  near(brushValueAt(onlyErase, 0.5, 0.5, 1), 0, 1e-9,
    'brush: erasing an empty mask stays empty (never negative)');
}

{
  // rasterizeMask runs specialized loops (hoisted trig, incrementally stepped
  // projections, squared distances) while maskValueAt is the plain statement
  // of the same maths — and the GLSL mirrors the plain one. They must agree.
  const W = 97;
  const H = 61;
  const A = 1.6;
  const cases: [string, MaskShape][] = [
    ['radial', radial({ cx: 0.42, cy: 0.55, rx: 0.3, ry: 0.18, angle: 37, feather: 0.45 })],
    ['radial (hard, outside)', radial({ feather: 0, inside: false })],
    ['linear', linear({ x0: 0.15, y0: 0.8, x1: 0.75, y1: 0.2 })],
  ];
  for (const [name, shape] of cases) {
    const field = rasterizeMask(shape, W, H, undefined, A);
    let max = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        max = Math.max(max, Math.abs(field[y * W + x]
          - maskValueAt(shape, (x + 0.5) / W, (y + 0.5) / H, A)));
      }
    }
    // Bound is float32 storage of the coverage field (eps ~6e-8), not drift:
    // the stepped projections are carried in float64.
    assert(max < 1e-7,
      `${name}: the fast rasterizer matches the plain evaluator (max ${max.toExponential(2)})`);
  }
}

{
  // The bounding-box rasterizer must agree with the plain evaluator.
  const m: BrushMask = {
    kind: 'brush',
    strokes: [
      {
        points: [{ x: 0.15, y: 0.2 }, { x: 0.5, y: 0.45 }, { x: 0.8, y: 0.3 }],
        radius: 0.12, hardness: 0.4, flow: 0.8, erase: false,
      },
      {
        points: [{ x: 0.4, y: 0.35 }, { x: 0.9, y: 0.85 }],
        radius: 0.09, hardness: 0.9, flow: 0.6, erase: false,
      },
      {
        points: [{ x: 0.5, y: 0.4 }], radius: 0.07, hardness: 0.2, flow: 0.5, erase: true,
      },
    ],
  };
  const W = 61;
  const H = 43;
  const A = W / H;
  const field = rasterizeMask(m, W, H, undefined, A);
  let max = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const want = maskValueAt(m, (x + 0.5) / W, (y + 0.5) / H, A);
      max = Math.max(max, Math.abs(field[y * W + x] - want));
    }
  }
  assert(max < 1e-6, `brush: rasterizer matches the evaluator everywhere (max ${max.toExponential(2)})`);
  assert(field.length === W * H, 'brush: rasterized field has one sample per pixel');
  let inRange = true;
  for (const v of field) if (!(v >= 0 && v <= 1)) inRange = false;
  assert(inRange, 'brush: coverage stays inside 0..1');
}

{
  const empty: BrushMask = { kind: 'brush', strokes: [] };
  near(brushValueAt(empty, 0.5, 0.5, 1), 0, 0, 'brush: a mask with no strokes covers nothing');
  const noPoints: BrushMask = {
    kind: 'brush',
    strokes: [{ points: [], radius: 0.1, hardness: 1, flow: 1, erase: false }],
  };
  near(brushValueAt(noPoints, 0.5, 0.5, 1), 0, 0, 'brush: a stroke with no points is inert');
  const f = rasterizeMask(noPoints, 8, 8);
  assert(f.every((v) => v === 0), 'brush: rasterizing an empty stroke gives an empty field');
}

// ===========================================================================
// 4. Luminosity
// ===========================================================================

{
  const m = lum({ lo: 0.3, hi: 0.7, feather: 0 });
  near(luminosityValueAt(m, 0.5), 1, 0, 'luminosity: inside the band is fully selected');
  near(luminosityValueAt(m, 0.29), 0, 0, 'luminosity: below the band is not selected');
  near(luminosityValueAt(m, 0.71), 0, 0, 'luminosity: above the band is not selected');
  near(luminosityValueAt(m, 0.3), 1, 0, 'luminosity: the band is closed at lo');
  near(luminosityValueAt(m, 0.7), 1, 0, 'luminosity: the band is closed at hi');
}

{
  const m = lum({ lo: 0.3, hi: 0.7, feather: 0.2 });
  near(luminosityValueAt(m, 0.3), 0, 1e-9, 'luminosity: the feathered ramp starts at lo');
  near(luminosityValueAt(m, 0.5), 1, 1e-9, 'luminosity: and reaches full at lo+feather');
  near(luminosityValueAt(m, 0.4), 0.5, 1e-6, 'luminosity: half way up the ramp');
  near(luminosityValueAt(m, 0.6), 0.5, 1e-6, 'luminosity: half way down the ramp');
  near(luminosityValueAt(m, 0.7), 0, 1e-9, 'luminosity: back to nothing at hi');
  near(luminosityValueAt(m, 0.05), 0, 1e-9, 'luminosity: far below the band is 0');
  near(luminosityValueAt(m, 0.95), 0, 1e-9, 'luminosity: far above the band is 0');
  let mono = true;
  let prev = -1;
  for (let i = 0; i <= 50; i++) {
    const v = luminosityValueAt(m, 0.3 + (i / 50) * 0.1);
    if (v < prev - 1e-9) mono = false;
    prev = v;
  }
  assert(mono, 'luminosity: the low ramp is monotone');
}

{
  const shadows = lum({ lo: 0, hi: 0.3, feather: 0.15 });
  near(luminosityValueAt(shadows, 0), 1, 1e-9,
    'luminosity: a shadow mask (lo = 0) selects pure black completely');
  near(luminosityValueAt(shadows, 0.3), 0, 1e-9, 'luminosity: and releases at hi');
  const highs = lum({ lo: 0.7, hi: 1, feather: 0.15 });
  near(luminosityValueAt(highs, 1), 1, 1e-9,
    'luminosity: a highlight mask (hi = 1) selects paper white completely');
  near(luminosityValueAt(highs, 0.7), 0, 1e-9, 'luminosity: and releases at lo');
  const all = lum({ lo: 0, hi: 1, feather: 0.2 });
  near(luminosityValueAt(all, 0.5), 1, 1e-9, 'luminosity: a full-range mask selects everything');
}

{
  const swapped = lum({ lo: 0.7, hi: 0.3, feather: 0 });
  near(luminosityValueAt(swapped, 0.5), 1, 0,
    'luminosity: lo and hi are ordered by the maths, not by the caller');
  const narrow = lum({ lo: 0.45, hi: 0.55, feather: 0.4 });
  const peak = luminosityValueAt(narrow, 0.5);
  assert(peak > 0 && peak < 1,
    `luminosity: overlapping ramps in a narrow band peak below 1 (${peak.toFixed(3)})`);
  near(luminosityValueAt(narrow, 0.44), 0, 1e-9,
    'luminosity: an overlapped band still selects nothing outside [lo, hi]');
}

{
  const buf = new Float32Array(16);
  for (let i = 0; i < 16; i++) buf[i] = i / 15;
  const field = rasterizeMask(lum({ lo: 0.4, hi: 0.8, feather: 0 }), 4, 4, buf);
  let ok = true;
  for (let i = 0; i < 16; i++) {
    const want = buf[i] >= 0.4 && buf[i] <= 0.8 ? 1 : 0;
    if (field[i] !== want) ok = false;
  }
  assert(ok, 'luminosity: rasterizing selects exactly the pixels inside the range');
  let threw = false;
  try {
    rasterizeMask(lum(), 4, 4);
  } catch {
    threw = true;
  }
  assert(threw, 'luminosity: rasterizing without a luma buffer is an error, not a silent zero');
  let threw2 = false;
  try {
    maskValueAt(lum(), 0.5, 0.5, 1);
  } catch {
    threw2 = true;
  }
  assert(threw2, 'luminosity: evaluating without a luminance is an error');
  assert(!isAtlasShape(lum()) && isAtlasShape(radial()) && isAtlasShape(linear())
    && isAtlasShape(brush([{ x: 0.5, y: 0.5 }])),
  'luminosity: only the geometric shapes go into the GPU atlas');
}

// ===========================================================================
// 5. Combiner
// ===========================================================================

{
  near(combineStep(0, 0.7, 'add').eff, 0.7, 1e-12, 'combine: add ignores what is above it');
  near(combineStep(0.4, 0.7, 'add').eff, 0.7, 1e-12, 'combine: add stands on its own');
  near(combineStep(0.4, 0.7, 'add').acc, 0.82, 1e-12, 'combine: the composite unions (screen)');
  near(combineStep(0.4, 0.7, 'subtract').eff, 0.42, 1e-12,
    'combine: subtract applies only outside the masks above');
  near(combineStep(1, 0.7, 'subtract').eff, 0, 1e-12,
    'combine: subtract is fully carved away under a full mask');
  near(combineStep(0.4, 0.7, 'intersect').eff, 0.28, 1e-12,
    'combine: intersect applies only inside the masks above');
  near(combineStep(0, 0.7, 'intersect').eff, 0, 1e-12,
    'combine: intersect with nothing above it applies nothing');
  near(combineStep(0, 0.7, 'subtract').eff, 0.7, 1e-12,
    'combine: subtract with nothing above it is unconstrained');
  for (const mode of ['add', 'subtract', 'intersect'] as MaskCombine[]) {
    const r = combineStep(0.55, 0.35, mode);
    assert(r.acc >= 0 && r.acc <= 1 && r.eff >= 0 && r.eff <= 1,
      `combine: ${mode} stays inside 0..1`);
    assert(r.acc >= 0.55 - 1e-12, `combine: ${mode} never shrinks the composite`);
  }
  near(combineStep(2, -1, 'add').eff, 0, 1e-12, 'combine: inputs are clamped');
}

const adj = (o: Partial<LocalAdjustment> = {}): LocalAdjustment => ({
  id: 'm', name: 'Mask', enabled: true, inverted: false, combine: 'add',
  amount: 1, shape: radial({ feather: 0 }), adjust: { ...DEFAULT_LOCAL_ADJUST }, ...o,
});

{
  const W = 32;
  const H = 32;
  const one = composeMasks([adj({ id: 'a' })], W, H);
  assert(one.masks.length === 1, 'compose: one enabled mask composes to one entry');
  near(one.masks[0].coverage[16 * W + 16], 1, 1e-9, 'compose: centre of a radial is covered');
  near(one.composite[0], 0, 1e-9, 'compose: the corner is not');

  const halfAmt = composeMasks([adj({ id: 'a', amount: 0.5 })], W, H);
  near(halfAmt.masks[0].coverage[16 * W + 16], 0.5, 1e-9,
    'compose: amount scales the coverage the adjustment applies with');

  const inv = composeMasks([adj({ id: 'a', inverted: true })], W, H);
  near(inv.masks[0].coverage[16 * W + 16], 0, 1e-9, 'compose: inverted flips the centre off');
  near(inv.masks[0].coverage[0], 1, 1e-9, 'compose: inverted flips the corner on');

  const off = composeMasks([adj({ id: 'a', enabled: false }), adj({ id: 'b' })], W, H);
  assert(off.masks.length === 1 && off.masks[0].index === 1,
    'compose: a disabled mask is skipped and indices still point at the input');

  const overlap = [
    adj({ id: 'a', shape: radial({ cx: 0.4, feather: 0 }) }),
    adj({ id: 'b', combine: 'subtract', shape: radial({ cx: 0.6, feather: 0 }) }),
  ];
  const sub = composeMasks(overlap, W, H);
  const at = (f: Float32Array, x: number, y: number): number =>
    f[Math.floor(y * H) * W + Math.floor(x * W)];
  near(at(sub.masks[1].coverage, 0.5, 0.5), 0, 1e-9,
    'compose: subtract yields nothing where the mask above it already applies');
  assert(at(sub.masks[1].coverage, 0.72, 0.5) === 1,
    'compose: subtract applies fully outside the mask above it');
  const inter = composeMasks([overlap[0], { ...overlap[1], combine: 'intersect' }], W, H);
  assert(at(inter.masks[1].coverage, 0.5, 0.5) === 1,
    'compose: intersect applies where both overlap');
  near(at(inter.masks[1].coverage, 0.72, 0.5), 0, 1e-9,
    'compose: intersect applies nowhere else');
  // Order matters: swapping the two changes which region is carved.
  const swapped = composeMasks([overlap[1], { ...overlap[0], combine: 'subtract' }], W, H);
  assert(at(swapped.masks[1].coverage, 0.5, 0.5) === 0
    && at(swapped.masks[1].coverage, 0.28, 0.5) === 1,
  'compose: the stack is order dependent (top to bottom)');

  let compositeOk = true;
  for (const v of sub.composite) if (!(v >= 0 && v <= 1)) compositeOk = false;
  assert(compositeOk, 'compose: the composite stays inside 0..1');
  assert(at(sub.composite, 0.5, 0.5) === 1 && at(sub.composite, 0.72, 0.5) === 1,
    'compose: the composite is the union of what was applied');
}

{
  const many = Array.from({ length: 12 }, (_, i) => adj({ id: `m${i}` }));
  const r = composeMasks(many, 8, 8);
  assert(r.masks.length === MASK_LIMIT,
    `compose: at most ${MASK_LIMIT} masks are applied (got ${r.masks.length})`);
  assert(activeMasks(many).length === MASK_LIMIT, 'activeMasks: same limit');
  const mixed = [adj({ id: 'a', enabled: false }), ...Array.from({ length: 9 },
    (_, i) => adj({ id: `b${i}` }))];
  assert(activeMasks(mixed).length === MASK_LIMIT && activeMasks(mixed)[0].id === 'b0',
    'activeMasks: disabled masks do not consume a slot');
  assert(composeMasks([], 4, 4).masks.length === 0, 'compose: an empty stack composes to nothing');
}

{
  assert(adjustmentIsInert(adj({})), 'inert: a neutral adjustment changes nothing');
  assert(adjustmentIsInert(adj({ adjust: { ...DEFAULT_LOCAL_ADJUST, exposureEv: 1 }, amount: 0 })),
    'inert: amount 0 is inert whatever the parameters');
  assert(adjustmentIsInert(adj({ enabled: false, adjust: { ...DEFAULT_LOCAL_ADJUST, exposureEv: 1 } })),
    'inert: a disabled mask is inert');
  assert(!adjustmentIsInert(adj({ adjust: { ...DEFAULT_LOCAL_ADJUST, exposureEv: -0.5 } })),
    'inert: a burn is not inert');
  assert(!adjustmentIsInert(adj({ adjust: { ...DEFAULT_LOCAL_ADJUST, clarity: 10 } })),
    'inert: clarity alone is not inert');
}

{
  const cov = new Float32Array([0, 0.5, 1, -0.2, 1.4, 1 / 255]);
  const b = coverageToBytes(cov);
  assert(b[0] === 0 && b[2] === 255, 'bytes: the ends map to 0 and 255');
  assert(b[1] === 128, `bytes: 0.5 rounds to 128 (got ${b[1]})`);
  assert(b[3] === 0 && b[4] === 255, 'bytes: out-of-range coverage is clamped');
  assert(b[5] === 1, 'bytes: one 8-bit step survives the round trip');
  const reused = new Uint8Array(8);
  assert(coverageToBytes(cov, reused) === reused, 'bytes: an output buffer is reused');
}

{
  const a = radial({ cx: 0.5 });
  const b = radial({ cx: 0.5 });
  const c = radial({ cx: 0.5001 });
  assert(shapeDigest(a) === shapeDigest(b), 'digest: identical shapes digest the same');
  assert(shapeDigest(a) !== shapeDigest(c), 'digest: a moved centre changes the digest');
  assert(shapeDigest(linear()) !== shapeDigest(a), 'digest: kinds are distinguished');
  const s1 = brush([{ x: 0.5, y: 0.5 }]);
  const s2 = brush([{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.5 }]);
  assert(shapeDigest(s1) !== shapeDigest(s2), 'digest: an extra stroke point changes the digest');
  assert(shapeDigest(lum({ lo: 0.2 })) !== shapeDigest(lum({ lo: 0.3 })),
    'digest: a luminosity range change is visible');
}

{
  let threw = 0;
  for (const [w, h] of [[0, 4], [4, 0], [-1, 4], [4.5, 4]] as [number, number][]) {
    try {
      rasterizeMask(radial(), w, h);
    } catch {
      threw++;
    }
  }
  assert(threw === 4, 'rasterize: rejects non-positive / non-integer dimensions');
  // With angle 0 the aspect cancels by construction (rx is a fraction of the
  // width), so the override is exercised on a rotated ellipse, where it does
  // not: a square-frame rasterization of a rotated card is a different field
  // from the 2:1-frame one.
  const tilted = radial({ feather: 0, angle: 30, rx: 0.3, ry: 0.15 });
  const asSquare = rasterizeMask(tilted, 40, 20, undefined, 1);
  const asFrame = rasterizeMask(tilted, 40, 20);
  let differs = 0;
  for (let i = 0; i < asSquare.length; i++) if (asSquare[i] !== asFrame[i]) differs++;
  assert(differs > 20, `rasterize: the aspect override really overrides w/h (${differs} pixels)`);
  const matched = rasterizeMask(tilted, 40, 20, undefined, 2);
  let eq = true;
  for (let i = 0; i < matched.length; i++) if (matched[i] !== asFrame[i]) eq = false;
  assert(eq, 'rasterize: passing the frame aspect explicitly matches the implicit w/h');
}

// ===========================================================================
// 6. Resolution stability
// ===========================================================================

{
  const cases: [string, MaskShape, number][] = [
    ['radial (feathered)', radial({ feather: 0.5, rx: 0.3, ry: 0.2, angle: 25 }), 1.5],
    ['radial (outside)', radial({ feather: 0.35, inside: false }), 1.5],
    ['linear', linear({ x0: 0.2, y0: 0.25, x1: 0.85, y1: 0.7 }), 1.5],
    ['brush (soft)', brush([{ x: 0.25, y: 0.3 }, { x: 0.7, y: 0.6 }],
      { radius: 0.15, hardness: 0.2, flow: 0.8 }), 1.5],
  ];
  for (const [name, shape, aspect] of cases) {
    const e = resolutionError(shape, 96, 64, aspect);
    assert(e.max < 0.02 && e.rms < 0.004,
      `stability: ${name} at 2x reproduces the 1x coverage `
      + `(max ${e.max.toFixed(4)}, rms ${e.rms.toFixed(5)})`);
  }
  // A hard edge is the worst case: a coarse pixel is 0 or 1 while the fine
  // 2x2 mean can be a quarter, a half or three quarters. That difference must
  // be confined to the pixels the boundary actually crosses — everywhere else
  // the two resolutions have to agree exactly.
  {
    const shape = radial({ feather: 0 });
    const W = 96;
    const H = 64;
    const A = 1.5;
    const c = rasterizeMask(shape, W, H, undefined, A);
    const f = rasterizeMask(shape, W * 2, H * 2, undefined, A);
    let offEdge = 0;
    let onEdge = 0;
    // One coarse pixel spans 1/W in x, i.e. (A/W)/rx in elliptical radius.
    const band = 2 * (A / W) / shape.rx;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const mean = (f[(2 * y) * 2 * W + 2 * x] + f[(2 * y) * 2 * W + 2 * x + 1]
          + f[(2 * y + 1) * 2 * W + 2 * x] + f[(2 * y + 1) * 2 * W + 2 * x + 1]) / 4;
        if (Math.abs(mean - c[y * W + x]) <= 1e-6) continue;
        const dx = (((x + 0.5) / W) - shape.cx) * A / (shape.rx * A);
        const dy = (((y + 0.5) / H) - shape.cy) / shape.ry;
        if (Math.abs(Math.hypot(dx, dy) - 1) <= band) onEdge++; else offEdge++;
      }
    }
    assert(offEdge === 0 && onEdge > 0,
      `stability: a hard-edged card differs only along its edge `
      + `(${onEdge} edge pixels, ${offEdge} elsewhere)`);
  }
  const lumCase = resolutionError(lum({ lo: 0.25, hi: 0.75, feather: 0.2 }), 96, 64, 1.5,
    (x, y) => (x + y) / 2);
  assert(lumCase.max < 0.02 && lumCase.rms < 0.004,
    `stability: luminosity over a ramp is resolution-free `
    + `(max ${lumCase.max.toFixed(4)}, rms ${lumCase.rms.toFixed(5)})`);
}

{
  // The field a coarse rasterization gives, sampled bilinearly, must track the
  // exact evaluator — this is what makes the GPU's 512-px atlas tile honest.
  const shape = radial({ feather: 0.4, rx: 0.32, ry: 0.22, angle: 15 });
  const A = 1.5;
  const coarse = rasterizeMask(shape, 128, 128, undefined, A);
  let max = 0;
  for (let i = 0; i < 500; i++) {
    const x = (i * 0.6180339887) % 1;
    const y = (i * 0.3819660113) % 1;
    max = Math.max(max, Math.abs(sampleField(coarse, 128, 128, x, y)
      - radialValueAt(shape, x, y, A)));
  }
  assert(max < 0.01,
    `stability: a 128-px rasterization tracks the exact field within ${max.toFixed(4)}`);
}

// ---------------------------------------------------------------------------
console.log(`masks selftest: ${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`masks selftest FAILED: ${failures} failing check(s)`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log('masks selftest OK');
}
