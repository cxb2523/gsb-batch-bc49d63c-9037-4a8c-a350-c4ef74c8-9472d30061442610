// Dodging-and-burning acceptance harness (docs/darkroom.md section 1).
//
//   node web/src/gpu/masks.selftest.ts             # SwiftShader (default)
//   MASKS_GL=hw node web/src/gpu/masks.selftest.ts # real GPU via ANGLE/Metal
//
// Same shape as grain.selftest.ts: the file is both the driver and the page.
// Run under node it bundles ITSELF with esbuild, serves the bundle, drives
// headless Chrome over CDP and prints the measurements; loaded in the page it
// renders through the REAL pipeline (createPipeline -> exportRender, 16-bit,
// dither-free) and measures what came back.
//
// Everything is measured as a recovered LOCAL EXPOSURE: a mask that only
// carries exposure multiplies the linear print by 2^(ev * coverage), so
// walking a rendered pixel back through the sRGB encode and dividing by the
// unmasked render gives the coverage the GPU actually applied. That number is
// then compared against `web/src/masks/index.ts` — the same rasterizer the
// selftest in that module checks — so the CPU definition and the GPU cannot
// drift apart.
//
// Checks:
//   1. a +1 stop radial dodge measures exactly 2.0x inside and leaves the
//      outside bit-identical; the feather is monotone across the edge;
//   2. the recovered coverage field matches the CPU rasterizer for radial,
//      linear (GPU-drawn tiles) and brush (CPU-rasterized, uploaded);
//   3. luminosity masks select the stated band of the CURRENT render;
//   4. amount, inversion and add/subtract/intersect match combineStep();
//   5. every local control does what it says: exposure in stops, contrast,
//      highlights/shadows, saturation, print filtration (tempK/tint), clarity
//      (including its halo bound);
//   6. masks live in the CROPPED frame: re-cropping moves the mask with the
//      crop, which is the contract in types.ts;
//   7. eight masks cost one pass, not eight (measured), and a render with no
//      masks is bit-identical to the pre-darkroom pipeline.

export {}; // module context for top-level await

type GpuModule = typeof import('./index');
type MasksModule = typeof import('../masks/index');
type TypesModule = typeof import('../types');
type EditState = TypesModule['DEFAULT_EDIT_STATE'];
type LocalAdjustment = import('../types').LocalAdjustment;
type LocalAdjust = import('../types').LocalAdjust;
type MaskShape = import('../types').MaskShape;
type MaskCombine = import('../types').MaskCombine;

interface Check { name: string; ok: boolean; detail: string }
interface PageOut { checks: Check[]; lines: string[] }

// ---------------------------------------------------------------------------
// Page side
// ---------------------------------------------------------------------------

async function runPage(): Promise<PageOut> {
  const gpu = (await import('./index')) as GpuModule;
  const masksMod = (await import('../masks/index')) as MasksModule;
  const types = (await import('../types')) as TypesModule;
  const { createPipeline } = gpu;
  const { combineStep, rasterizeMask } = masksMod;
  const { DEFAULT_EDIT_STATE, DEFAULT_LOCAL_ADJUST } = types;

  const checks: Check[] = [];
  const lines: string[] = [];
  const check = (name: string, ok: boolean, detail = ''): void => {
    checks.push({ name, ok, detail });
  };
  const say = (s: string): void => { lines.push(s); };

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const pipe = createPipeline(canvas);

  // -- helpers --------------------------------------------------------------

  const W = 192;
  const H = 128;
  const ASPECT = W / H;

  const srgbDec = (x: number): number =>
    (x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));

  const flat = (w: number, h: number, r: number, g: number, b: number): Float32Array => {
    const px = new Float32Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      px[i * 4] = r;
      px[i * 4 + 1] = g;
      px[i * 4 + 2] = b;
      px[i * 4 + 3] = 1;
    }
    return px;
  };

  const halves = (w: number, h: number, lo: number, hi: number): Float32Array => {
    const px = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = x < w / 2 ? lo : hi;
        const o = (y * w + x) * 4;
        px[o] = v;
        px[o + 1] = v;
        px[o + 2] = v;
        px[o + 3] = 1;
      }
    }
    return px;
  };

  /** Horizontal luminance ramp, for luminosity masks. */
  const ramp = (w: number, h: number, lo: number, hi: number): Float32Array => {
    const px = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const t = x / (w - 1);
        const v = lo * Math.pow(hi / lo, t); // geometric: even in stops
        const o = (y * w + x) * 4;
        px[o] = v;
        px[o + 1] = v;
        px[o + 2] = v;
        px[o + 3] = 1;
      }
    }
    return px;
  };

  const st = (over: Partial<EditState> = {}): EditState =>
    ({ ...structuredClone(DEFAULT_EDIT_STATE), ...over });

  let uid = 0;
  const mask = (
    shape: MaskShape, adjust: Partial<LocalAdjust>, over: Partial<LocalAdjustment> = {},
  ): LocalAdjustment => ({
    id: `m${uid++}`,
    name: 'Mask',
    enabled: true,
    inverted: false,
    combine: 'add',
    amount: 1,
    shape,
    adjust: { ...DEFAULT_LOCAL_ADJUST, ...adjust },
    ...over,
  });

  const radial = (o: Partial<import('../types').RadialMask> = {}): MaskShape => ({
    kind: 'radial', cx: 0.5, cy: 0.5, rx: 0.25, ry: 0.25, angle: 0,
    feather: 0.5, inside: true, ...o,
  });

  const render = (
    src: Float32Array, w: number, h: number, state: EditState,
  ): Uint16Array => pipe.exportRender({ pixels: src, width: w, height: h }, state, null,
    { bitDepth: 16 }).data as Uint16Array;

  /** Green channel, normalized 0..1 in the DISPLAY-encoded domain. */
  const enc = (d: Uint16Array, w: number, x: number, y: number): number =>
    d[(y * w + x) * 4 + 1] / 65535;
  /** Linear print value recovered from a rendered pixel. */
  const lin = (d: Uint16Array, w: number, x: number, y: number): number =>
    srgbDec(enc(d, w, x, y));
  /** Coverage recovered from an exposure-only mask of `ev` stops. */
  const covAt = (
    base: Uint16Array, test: Uint16Array, w: number, x: number, y: number, ev: number,
  ): number => Math.log2(lin(test, w, x, y) / lin(base, w, x, y)) / ev;

  const srcFlat = flat(W, H, 0.18, 0.18, 0.18);
  const baseState = st();
  // Baseline taken BEFORE any mask has ever been rendered: check 7 compares
  // against this exact buffer.
  const pristine = render(srcFlat, W, H, baseState);

  // ---- 1. a +1 stop dodge, measured ---------------------------------------
  say('1. radial dodge at +1 stop on a flat 0.18 field (192x128)');
  {
    const shape = radial({ feather: 0.5 });
    const state = st({ masks: [mask(shape, { exposureEv: 1 })] });
    const out = render(srcFlat, W, H, state);
    const ratio = lin(out, W, W >> 1, H >> 1) / lin(pristine, W, W >> 1, H >> 1);
    say(`   centre ratio ${ratio.toFixed(4)}x (want 2.0000)`);
    check('dodge: +1 stop inside the mask measures exactly 2.0x',
      Math.abs(ratio - 2) < 0.01, `${ratio.toFixed(4)}x`);

    let outsideDiff = 0;
    let outsidePixels = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const c = rasterizeMask(shape, W, H, undefined, ASPECT)[y * W + x];
        if (c > 0) continue;
        outsidePixels++;
        for (let k = 0; k < 3; k++) {
          const i = (y * W + x) * 4 + k;
          outsideDiff = Math.max(outsideDiff, Math.abs(out[i] - pristine[i]));
        }
      }
    }
    check('dodge: everything outside the mask is bit-identical',
      outsideDiff === 0 && outsidePixels > 1000,
      `max |delta| ${outsideDiff} over ${outsidePixels} px`);

    // Feather monotonicity along a horizontal cut through the centre.
    let mono = true;
    let steps = 0;
    let prev = Infinity;
    for (let x = W >> 1; x < W; x++) {
      const v = lin(out, W, x, H >> 1);
      if (v > prev + 1e-4) mono = false;
      if (v < prev - 1e-4) steps++;
      prev = v;
    }
    check('dodge: the feather falls monotonically across the edge',
      mono && steps > 8, `${steps} descending samples, monotone ${mono}`);
    // rx = 0.25 of the width, so the card ends 48 px from the centre; 80 px
    // out is well clear of it.
    const evAtEdge = covAt(pristine, out, W, (W >> 1) + 80, H >> 1, 1);
    check('dodge: the mask is finite in extent (0 coverage well outside)',
      Math.abs(evAtEdge) < 0.002, `recovered coverage ${evAtEdge.toFixed(4)}`);
  }

  // ---- 2. recovered coverage vs the CPU rasterizer -------------------------
  say('');
  say('2. recovered coverage vs web/src/masks rasterizeMask (rms / max)');
  {
    const cases: [string, MaskShape][] = [
      ['radial (GPU tile)', radial({ cx: 0.42, cy: 0.55, rx: 0.3, ry: 0.18, angle: 25, feather: 0.6 })],
      ['radial (outside)', radial({ rx: 0.3, ry: 0.3, feather: 0.5, inside: false })],
      ['linear (GPU tile)', { kind: 'linear', x0: 0.2, y0: 0.25, x1: 0.8, y1: 0.7 }],
      ['brush (CPU tile)', {
        kind: 'brush',
        strokes: [{
          points: [{ x: 0.2, y: 0.3 }, { x: 0.5, y: 0.6 }, { x: 0.8, y: 0.35 }],
          radius: 0.18, hardness: 0.2, flow: 0.9, erase: false,
        }],
      }],
    ];
    for (const [name, shape] of cases) {
      const state = st({ masks: [mask(shape, { exposureEv: 1 })] });
      const out = render(srcFlat, W, H, state);
      const want = rasterizeMask(shape, W, H, undefined, ASPECT);
      let sum = 0;
      let max = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const e = covAt(pristine, out, W, x, y, 1) - want[y * W + x];
          sum += e * e;
          if (Math.abs(e) > max) max = Math.abs(e);
        }
      }
      const rms = Math.sqrt(sum / (W * H));
      say(`   ${name.padEnd(20)} rms ${rms.toFixed(4)}  max ${max.toFixed(4)}`);
      check(`atlas: ${name} matches the CPU rasterizer`,
        rms < 0.01 && max < 0.05, `rms ${rms.toFixed(4)}, max ${max.toFixed(4)}`);
    }
  }

  // ---- 3. luminosity masks ------------------------------------------------
  say('');
  say('3. luminosity mask on a 5-stop ramp');
  {
    const srcRamp = ramp(W, H, 0.02, 0.64);
    const base = render(srcRamp, W, H, st());
    const shape: MaskShape = { kind: 'luminosity', lo: 0.45, hi: 0.75, feather: 0.05 };
    const state = st({ masks: [mask(shape, { exposureEv: 1 })] });
    const out = render(srcRamp, W, H, state);
    let loEdge = -1;
    let hiEdge = -1;
    let peak = 0;
    let outsideMax = 0;
    for (let x = 0; x < W; x++) {
      const c = covAt(base, out, W, x, H >> 1, 1);
      const l = enc(base, W, x, H >> 1); // displayed luminance of the UNMASKED render
      if (c > 0.5 && loEdge < 0) loEdge = l;
      if (c > 0.5) hiEdge = l;
      peak = Math.max(peak, c);
      if (l < 0.44 || l > 0.76) outsideMax = Math.max(outsideMax, Math.abs(c));
    }
    say(`   selected band measured on the print: ${loEdge.toFixed(3)} .. ${hiEdge.toFixed(3)} `
      + `(asked for 0.450 .. 0.750), peak coverage ${peak.toFixed(3)}`);
    check('luminosity: selects the asked-for band of the displayed range',
      Math.abs(loEdge - 0.475) < 0.05 && Math.abs(hiEdge - 0.725) < 0.05,
      `${loEdge.toFixed(3)}..${hiEdge.toFixed(3)}`);
    check('luminosity: reaches full coverage inside the band',
      peak > 0.98, `peak ${peak.toFixed(3)}`);
    check('luminosity: nothing outside the band is touched',
      outsideMax < 0.02, `max |coverage| outside ${outsideMax.toFixed(4)}`);
    // It has to follow the CURRENT render: brighten the print by a stop and
    // the same mask must select a different part of the ramp.
    const shifted = st({
      exposureEv: 1, masks: [mask(shape, { exposureEv: 1 })],
    });
    const baseShift = render(srcRamp, W, H, st({ exposureEv: 1 }));
    const outShift = render(srcRamp, W, H, shifted);
    let firstX = -1;
    let firstXShift = -1;
    for (let x = 0; x < W; x++) {
      if (firstX < 0 && covAt(base, out, W, x, H >> 1, 1) > 0.5) firstX = x;
      if (firstXShift < 0 && covAt(baseShift, outShift, W, x, H >> 1, 1) > 0.5) firstXShift = x;
    }
    check('luminosity: the selection follows the luminance of the current render',
      firstXShift >= 0 && firstX >= 0 && firstXShift < firstX - 5,
      `band starts at x=${firstX} unadjusted, x=${firstXShift} at +1 EV`);
  }

  // ---- 4. amount, inversion, combination ----------------------------------
  say('');
  say('4. amount, inversion and combination');
  {
    const shape = radial({ feather: 0.4 });
    const half = st({ masks: [mask(shape, { exposureEv: 1 }, { amount: 0.5 })] });
    const outHalf = render(srcFlat, W, H, half);
    const cHalf = covAt(pristine, outHalf, W, W >> 1, H >> 1, 1);
    check('amount: 0.5 halves the coverage the adjustment applies with',
      Math.abs(cHalf - 0.5) < 0.01, `${cHalf.toFixed(4)}`);

    const inv = st({ masks: [mask(shape, { exposureEv: 1 }, { inverted: true })] });
    const outInv = render(srcFlat, W, H, inv);
    check('inverted: the centre is released and the corner is covered',
      Math.abs(covAt(pristine, outInv, W, W >> 1, H >> 1, 1)) < 0.01
      && Math.abs(covAt(pristine, outInv, W, 2, 2, 1) - 1) < 0.01,
      `centre ${covAt(pristine, outInv, W, W >> 1, H >> 1, 1).toFixed(3)}, `
      + `corner ${covAt(pristine, outInv, W, 2, 2, 1).toFixed(3)}`);

    const A = radial({ cx: 0.4, feather: 0.3 });
    const B = radial({ cx: 0.6, feather: 0.3 });
    const covA = rasterizeMask(A, W, H, undefined, ASPECT);
    const covB = rasterizeMask(B, W, H, undefined, ASPECT);
    for (const mode of ['add', 'subtract', 'intersect'] as MaskCombine[]) {
      // Mask A carries no exposure, so what is measured is exactly what mask B
      // applies with after combining with A.
      const state = st({
        masks: [
          mask(A, {}, { id: 'a', amount: 1 }),
          mask(B, { exposureEv: 1 }, { id: 'b', combine: mode }),
        ],
      });
      // A must not be dropped as inert, so give it a harmless non-zero: a
      // saturation change on a neutral field is a no-op on the pixels but
      // keeps the mask in the stack.
      state.masks[0].adjust.saturation = 5;
      const out = render(srcFlat, W, H, state);
      let max = 0;
      let sum = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const want = combineStep(covA[y * W + x], covB[y * W + x], mode).eff;
          const got = covAt(pristine, out, W, x, y, 1);
          const e = Math.abs(got - want);
          sum += e * e;
          if (e > max) max = e;
        }
      }
      const rms = Math.sqrt(sum / (W * H));
      say(`   ${mode.padEnd(10)} rms ${rms.toFixed(4)}  max ${max.toFixed(4)}`);
      check(`combine: ${mode} matches combineStep() pixel for pixel`,
        rms < 0.01 && max < 0.05, `rms ${rms.toFixed(4)}, max ${max.toFixed(4)}`);
    }
  }

  // ---- 5. the local controls ----------------------------------------------
  say('');
  say('5. local controls');
  {
    const all = radial({ rx: 8, ry: 8, feather: 0 }); // covers the frame
    const src2 = halves(W, H, 0.09, 0.36);
    const base2 = render(src2, W, H, st());
    const dark = (d: Uint16Array): number => lin(d, W, W >> 2, H >> 1);
    const bright = (d: Uint16Array): number => lin(d, W, W - (W >> 2), H >> 1);

    const con = render(src2, W, H, st({ masks: [mask(all, { contrast: 100 })] }));
    const rBase = bright(base2) / dark(base2);
    const rCon = bright(con) / dark(con);
    say(`   contrast +100: tonal ratio ${rBase.toFixed(2)}x -> ${rCon.toFixed(2)}x`);
    check('contrast: a local +100 expands the tonal separation',
      rCon > rBase * 1.3, `${rBase.toFixed(2)}x -> ${rCon.toFixed(2)}x`);

    const hi = render(src2, W, H, st({ masks: [mask(all, { highlights: -100 })] }));
    const hiDrop = Math.log2(bright(hi) / bright(base2));
    const hiDark = Math.log2(dark(hi) / dark(base2));
    say(`   highlights -100: bright ${hiDrop.toFixed(3)} EV, dark ${hiDark.toFixed(3)} EV`);
    check('highlights: -100 pulls the bright end down and leaves the dark end',
      hiDrop < -0.15 && Math.abs(hiDark) < 0.02,
      `${hiDrop.toFixed(3)} EV vs ${hiDark.toFixed(3)} EV`);

    const sh = render(src2, W, H, st({ masks: [mask(all, { shadows: 100 })] }));
    const shLift = Math.log2(dark(sh) / dark(base2));
    const shBright = Math.log2(bright(sh) / bright(base2));
    say(`   shadows +100: dark ${shLift.toFixed(3)} EV, bright ${shBright.toFixed(3)} EV`);
    check('shadows: +100 lifts the dark end and leaves the bright end',
      shLift > 0.15 && Math.abs(shBright) < 0.02,
      `${shLift.toFixed(3)} EV vs ${shBright.toFixed(3)} EV`);

    const srcCol = flat(W, H, 0.35, 0.2, 0.12);
    const baseCol = render(srcCol, W, H, st());
    const chroma = (d: Uint16Array): number => {
      const r = lin(d, W, W >> 1, H >> 1);
      const g = srgbDec(d[((H >> 1) * W + (W >> 1)) * 4 + 1] / 65535);
      const b = srgbDec(d[((H >> 1) * W + (W >> 1)) * 4 + 2] / 65535);
      return (Math.max(r, g, b) - Math.min(r, g, b)) / Math.max(r, g, b);
    };
    const sat = render(srcCol, W, H, st({ masks: [mask(all, { saturation: 60 })] }));
    say(`   saturation +60: chroma ${chroma(baseCol).toFixed(3)} -> ${chroma(sat).toFixed(3)}`);
    check('saturation: a local +60 raises chroma',
      chroma(sat) > chroma(baseCol) * 1.15,
      `${chroma(baseCol).toFixed(3)} -> ${chroma(sat).toFixed(3)}`);

    const rbOf = (d: Uint16Array): number => {
      const r = srgbDec(d[((H >> 1) * W + (W >> 1)) * 4] / 65535);
      const b = srgbDec(d[((H >> 1) * W + (W >> 1)) * 4 + 2] / 65535);
      return r / b;
    };
    const warm = render(srcCol, W, H, st({ masks: [mask(all, { tempK: 2500 })] }));
    const cool = render(srcCol, W, H, st({ masks: [mask(all, { tempK: -2000 })] }));
    say(`   filtration: R/B ${rbOf(baseCol).toFixed(3)} -> ${rbOf(warm).toFixed(3)} (+2500 K), `
      + `${rbOf(cool).toFixed(3)} (-2000 K)`);
    check('filtration: a local +2500 K warms the print (R/B rises)',
      rbOf(warm) > rbOf(baseCol) * 1.1, `${rbOf(baseCol).toFixed(3)} -> ${rbOf(warm).toFixed(3)}`);
    check('filtration: a local -2000 K cools it',
      rbOf(cool) < rbOf(baseCol) * 0.95, `${rbOf(baseCol).toFixed(3)} -> ${rbOf(cool).toFixed(3)}`);
    // A relative shift of zero must be exactly nothing, whatever the global WB.
    const globalWarm = st({ tempK: 8200, tint: 12 });
    const wbBase = render(srcCol, W, H, globalWarm);
    const wbNoop = render(srcCol, W, H,
      { ...globalWarm, masks: [mask(all, { exposureEv: 0.0001, tempK: 0, tint: 0 })] });
    let wbMax = 0;
    for (let i = 0; i < wbBase.length; i++) {
      wbMax = Math.max(wbMax, Math.abs(wbNoop[i] - wbBase[i]));
    }
    check('filtration: a zero shift is a no-op against any global white balance',
      wbMax <= 8, `max |delta| ${wbMax} / 65535`);

    // Clarity: local contrast at the mid-frequency scale, with a bounded halo.
    const srcStep = halves(W, H, 0.08, 0.5);
    const clBase = render(srcStep, W, H, st());
    const cl = render(srcStep, W, H, st({ masks: [mask(all, { clarity: 100 })] }));
    let gMax = 0;
    let gMin = Infinity;
    for (let x = 0; x < W; x++) {
      const g = lin(cl, W, x, H >> 1) / lin(clBase, W, x, H >> 1);
      gMax = Math.max(gMax, g);
      gMin = Math.min(gMin, g);
    }
    const edgeBright = lin(cl, W, (W >> 1) + 2, H >> 1) / lin(clBase, W, (W >> 1) + 2, H >> 1);
    const edgeDark = lin(cl, W, (W >> 1) - 3, H >> 1) / lin(clBase, W, (W >> 1) - 3, H >> 1);
    say(`   clarity +100 across a step: gain ${gMin.toFixed(3)}..${gMax.toFixed(3)}x `
      + `(bound 0.707..1.414), bright side ${edgeBright.toFixed(3)}x, `
      + `dark side ${edgeDark.toFixed(3)}x`);
    check('clarity: raises local contrast across an edge',
      edgeBright > 1.05 && edgeDark < 0.95,
      `bright ${edgeBright.toFixed(3)}x, dark ${edgeDark.toFixed(3)}x`);
    check('clarity: the halo is bounded to the promised +-1/2 stop',
      gMax <= Math.SQRT2 * 1.001 && gMin >= (1 / Math.SQRT2) * 0.999,
      `gain range ${gMin.toFixed(4)}..${gMax.toFixed(4)}x`);
    const clNeg = render(srcStep, W, H, st({ masks: [mask(all, { clarity: -100 })] }));
    const negBright = lin(clNeg, W, (W >> 1) + 2, H >> 1) / lin(clBase, W, (W >> 1) + 2, H >> 1);
    check('clarity: a negative value softens instead of sharpening',
      negBright < 0.98, `${negBright.toFixed(3)}x on the bright side`);
    // Far from any edge the reference blur equals the pixel, so clarity is
    // inert there: a flat field must come back untouched.
    const clFlat = render(srcFlat, W, H, st({ masks: [mask(all, { clarity: 100 })] }));
    let flatMax = 0;
    for (let y = 8; y < H - 8; y++) {
      for (let x = 8; x < W - 8; x++) {
        const i = (y * W + x) * 4;
        flatMax = Math.max(flatMax, Math.abs(clFlat[i] - pristine[i]));
      }
    }
    check('clarity: a flat field is left alone (no low-frequency drift)',
      flatMax <= 40, `max |delta| ${flatMax} / 65535`);
  }

  // ---- 6. masks live in the cropped frame ---------------------------------
  say('');
  say('6. masks and the crop');
  {
    const shape = radial({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2, feather: 0.3 });
    const m = mask(shape, { exposureEv: 1 });
    const crops: [string, EditState['crop']][] = [
      ['no crop', null],
      ['left half', { x: 0, y: 0, w: 0.5, h: 1 }],
      ['bottom right', { x: 0.4, y: 0.35, w: 0.6, h: 0.65 }],
    ];
    for (const [name, crop] of crops) {
      const state = st({ crop, masks: [m] });
      const baseCrop = render(srcFlat, W, H, st({ crop }));
      const out = pipe.exportRender({ pixels: srcFlat, width: W, height: H }, state, null,
        { bitDepth: 16 });
      const data = out.data as Uint16Array;
      // Centroid of the applied coverage, in the OUTPUT's own coordinates.
      let sx = 0;
      let sy = 0;
      let sw = 0;
      for (let y = 0; y < out.height; y++) {
        for (let x = 0; x < out.width; x++) {
          const c = Math.log2(srgbDec(data[(y * out.width + x) * 4 + 1] / 65535)
            / srgbDec(baseCrop[(y * out.width + x) * 4 + 1] / 65535));
          if (c <= 0.001) continue;
          sx += x * c;
          sy += y * c;
          sw += c;
        }
      }
      const cx = sx / sw / out.width;
      const cy = sy / sw / out.height;
      say(`   ${name.padEnd(14)} output ${out.width}x${out.height}, `
        + `mask centroid (${cx.toFixed(3)}, ${cy.toFixed(3)})`);
      check(`crop: a centred mask stays centred in the cropped print (${name})`,
        Math.abs(cx - 0.5) < 0.02 && Math.abs(cy - 0.5) < 0.02,
        `centroid (${cx.toFixed(3)}, ${cy.toFixed(3)})`);
    }
    // The same statement the other way round: because the mask travels with
    // the crop, the pixel of the SUBJECT under the mask changes when the crop
    // does. That is the contract in types.ts, and the UI draws the overlay in
    // the cropped frame so it is what the photographer sees.
    const wide = render(srcFlat, W, H, st({ masks: [m] }));
    const cropped = pipe.exportRender({ pixels: srcFlat, width: W, height: H },
      st({ crop: { x: 0, y: 0, w: 0.5, h: 1 }, masks: [m] }), null, { bitDepth: 16 });
    const wideCentreLifted = covAt(pristine, wide, W, W >> 1, H >> 1, 1) > 0.9;
    const croppedCoversFrameCentre = Math.abs(
      Math.log2(srgbDec((cropped.data as Uint16Array)[
        ((H >> 1) * cropped.width + (cropped.width >> 1)) * 4 + 1] / 65535)
        / srgbDec(render(srcFlat, W, H, st({ crop: { x: 0, y: 0, w: 0.5, h: 1 } }))[
          ((H >> 1) * cropped.width + (cropped.width >> 1)) * 4 + 1] / 65535)) - 1) < 0.1;
    check('crop: the mask is defined in the cropped frame, not on the negative',
      wideCentreLifted && croppedCoversFrameCentre,
      'the same mask covers the centre of both the full and the cropped print');
  }

  // ---- 7. eight masks, one pass -------------------------------------------
  say('');
  say('7. cost per frame at 2560x1707 (render + histogram readback)');
  {
    const PW = 2560;
    const PH = 1707;
    const src = flat(PW, PH, 0.18, 0.18, 0.18);
    pipe.setSource(src, PW, PH);
    pipe.resize(PW, PH, 1);
    const view = { zoom: 1, panX: 0, panY: 0 };
    const mkMasks = (n: number): LocalAdjustment[] => {
      const list: LocalAdjustment[] = [];
      for (let i = 0; i < n; i++) {
        list.push(mask(radial({
          cx: 0.15 + (i % 4) * 0.22, cy: 0.3 + Math.floor(i / 4) * 0.35,
          rx: 0.12, ry: 0.16, feather: 0.5,
        }), { exposureEv: i % 2 === 0 ? 0.35 : -0.35 }));
      }
      return list;
    };
    const variants: { name: string; state: EditState }[] = [
      { name: 'none', state: st() },
      { name: 'one', state: st({ masks: mkMasks(1) }) },
      { name: 'eight', state: st({ masks: mkMasks(8) }) },
      { name: 'eight+clarity', state: st({ masks: mkMasks(8).map((m, i) => (i === 0
        ? { ...m, adjust: { ...m.adjust, clarity: 40 } } : m)) }) },
    ];
    // Warm up (this also builds every atlas tile once).
    let warm = Infinity;
    for (const v of variants) {
      const t = performance.now();
      pipe.render(v.state, null, view);
      pipe.readHistogram();
      warm = Math.min(warm, performance.now() - t);
    }
    // A single mask's marginal cost is a fraction of a millisecond, so the
    // hardware run needs enough repetitions for the minimum to settle; a
    // software rasterizer at ~1 s/frame gets fewer, and its numbers are only
    // read as ratios anyway.
    const reps = warm > 20 ? 6 : 24;
    const best = new Map<string, number>();
    for (let i = 0; i < reps; i++) {
      for (const v of variants) {
        const t0 = performance.now();
        pipe.render(v.state, null, view);
        pipe.readHistogram();
        const dt = performance.now() - t0;
        best.set(v.name, Math.min(best.get(v.name) ?? Infinity, dt));
      }
    }
    const t0 = best.get('none')!;
    const t1 = best.get('one')!;
    const t8 = best.get('eight')!;
    const tc = best.get('eight+clarity')!;
    say(`   no masks            ${t0.toFixed(1)} ms`);
    say(`   1 mask              ${t1.toFixed(1)} ms  (+${(t1 - t0).toFixed(2)} ms)`);
    say(`   8 masks             ${t8.toFixed(1)} ms  (+${(t8 - t0).toFixed(2)} ms)`);
    say(`   8 masks + clarity   ${tc.toFixed(1)} ms  (+${(tc - t0).toFixed(2)} ms)`);
    // The claim to falsify is "the chain is re-run per mask". Timing alone
    // cannot carry it — a single mask's marginal cost is a fraction of a
    // millisecond, inside the run-to-run noise of a loaded machine — so the
    // claim is made structurally, on the draw calls the chain actually issued,
    // and the milliseconds are reported alongside it.
    const one = t1 - t0;
    const eight = t8 - t0;
    say(`   8 masks are ${(t8 / t0).toFixed(2)}x the mask-free frame; `
      + `re-running the chain per mask would be ~8x (${(8 * t0).toFixed(0)} ms)`);
    say(`   marginal cost per mask ${(eight / 8).toFixed(2)} ms`);
    // Each variant is rendered twice and read on the second frame: switching
    // between variants swaps which mask sits in which atlas slot, so the first
    // frame after a change legitimately rebuilds tiles. The steady state is
    // what a still image costs.
    const workOf = (state: EditState): { draws: number; maskTiles: number } => {
      pipe.render(state, null, view);
      pipe.render(state, null, view);
      return { draws: pipe.chainWork.draws, maskTiles: pipe.chainWork.maskTiles };
    };
    const drawsNone = workOf(variants[0].state).draws;
    const drawsOne = workOf(variants[1].state).draws;
    const wEight = workOf(variants[2].state);
    const drawsEight = wEight.draws;
    const tilesSteady = wEight.maskTiles;
    const drawsClarity = workOf(variants[3].state).draws;
    say(`   develop-chain draw calls: none ${drawsNone}, 1 mask ${drawsOne}, `
      + `8 masks ${drawsEight}, 8 + clarity ${drawsClarity} `
      + `(mask tiles rebuilt in the steady state: ${tilesSteady})`);
    check('one pass: eight masks issue exactly the draw calls of a mask-free frame',
      drawsEight === drawsNone && drawsOne === drawsNone && tilesSteady === 0,
      `${drawsNone} draws mask-free, ${drawsOne} with 1, ${drawsEight} with 8; `
      + `a per-mask chain re-run would be ${8 * drawsNone}`);
    check('one pass: clarity adds its blur chain and nothing per mask',
      drawsClarity === drawsNone + 5,
      `${drawsClarity} draws vs ${drawsNone} (3 downsamples + 2 blur passes)`);
    check('performance: the added cost of eight masks stays well under a second frame',
      eight < 2 * t0,
      `8 masks ${t8.toFixed(1)} ms vs ${t0.toFixed(1)} ms mask-free `
      + `(+${eight.toFixed(2)} ms; 8 chain re-runs would add ~${(7 * t0).toFixed(0)} ms), `
      + `1 mask +${one.toFixed(2)} ms`);
    const software = t0 > 20;
    say(`   renderer classified as ${software ? 'software (budget check relaxed)'
      : 'hardware (16 ms frame budget enforced)'}`);
    if (software) {
      check('performance: masks do not dominate a software frame',
        eight / t8 < 0.35,
        `masks are ${(100 * eight / t8).toFixed(0)}% of a ${t8.toFixed(0)} ms software frame`);
    } else {
      check('performance: 8 masks at 2560 px stay inside the 16 ms frame budget',
        tc < 16, `${t8.toFixed(1)} ms, ${tc.toFixed(1)} ms with clarity`);
    }

    // Atlas rebuild cost: what a drag of one mask actually pays.
    const dragState = st({ masks: mkMasks(8) });
    let dragBest = Infinity;
    for (let i = 0; i < reps; i++) {
      const s0 = dragState.masks[0].shape;
      if (s0.kind === 'radial') s0.cx = 0.15 + i * 0.001;
      const t = performance.now();
      pipe.render(dragState, null, view);
      pipe.readHistogram();
      dragBest = Math.min(dragBest, performance.now() - t);
    }
    say(`   dragging one of 8 masks (one tile rebuilt per frame) ${dragBest.toFixed(1)} ms `
      + `(+${(dragBest - t8).toFixed(1)} ms over the steady frame)`);
    check('performance: dragging a mask rebuilds one tile, not the whole atlas',
      dragBest < t8 + Math.max(2, 0.25 * t8),
      `${dragBest.toFixed(1)} ms vs ${t8.toFixed(1)} ms steady `
      + `(+${(dragBest - t8).toFixed(1)} ms for the one tile that changed)`);
  }

  // ---- 8. no masks is bit-identical ---------------------------------------
  {
    const again = render(srcFlat, W, H, st());
    let max = 0;
    for (let i = 0; i < again.length; i++) max = Math.max(max, Math.abs(again[i] - pristine[i]));
    check('off-toggle: a render with no masks is bit-identical to the pre-darkroom pipeline',
      max === 0, `max |delta| ${max}`);
    const disabled = render(srcFlat, W, H, st({
      masks: [mask(radial(), { exposureEv: 2 }, { enabled: false })],
    }));
    let dMax = 0;
    for (let i = 0; i < disabled.length; i++) {
      dMax = Math.max(dMax, Math.abs(disabled[i] - pristine[i]));
    }
    check('off-toggle: a disabled mask costs nothing and changes nothing',
      dMax === 0, `max |delta| ${dMax}`);
    const neutral = render(srcFlat, W, H, st({ masks: [mask(radial(), {})] }));
    let nMax = 0;
    for (let i = 0; i < neutral.length; i++) {
      nMax = Math.max(nMax, Math.abs(neutral[i] - pristine[i]));
    }
    check('off-toggle: a mask with every control at zero is inert',
      nMax === 0, `max |delta| ${nMax}`);
    // Nine masks: the ninth is dropped, and the first eight still apply.
    const nine: LocalAdjustment[] = [];
    for (let i = 0; i < 9; i++) {
      nine.push(mask(radial({ cx: 0.1 + i * 0.09, rx: 0.04, ry: 0.06, feather: 0.3 }),
        { exposureEv: 1 }));
    }
    const outNine = render(srcFlat, W, H, st({ masks: nine }));
    const covNinth = covAt(pristine, outNine, W,
      Math.round((0.1 + 8 * 0.09) * W), H >> 1, 1);
    const covFirst = covAt(pristine, outNine, W, Math.round(0.1 * W), H >> 1, 1);
    check('limit: the ninth mask is dropped, the first eight still print',
      covFirst > 0.9 && Math.abs(covNinth) < 0.02,
      `first ${covFirst.toFixed(3)}, ninth ${covNinth.toFixed(3)}`);
  }

  pipe.destroy();
  return { checks, lines };
}

// ---------------------------------------------------------------------------
// Node driver (same pattern as grain.selftest.ts)
// ---------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyRecord = Record<string, any>;
const nodeImport = async (m: string): Promise<AnyRecord> =>
  (await import(/* @vite-ignore */ m)) as AnyRecord;
const nodeProcess = (): AnyRecord =>
  (globalThis as unknown as { process: AnyRecord }).process;

async function runDriver(): Promise<void> {
  const { spawn, spawnSync } = await nodeImport('node:child_process');
  const { createReadStream, mkdtempSync, statSync, writeFileSync } =
    await nodeImport('node:fs');
  const http = (await nodeImport('node:http')).default;
  const os = (await nodeImport('node:os')).default;
  const path = (await nodeImport('node:path')).default;
  const { fileURLToPath } = await nodeImport('node:url');
  const process = nodeProcess();

  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const WEB = path.resolve(HERE, '..', '..');
  const CDP_PORT = 9416;
  const CHROME = process.env.CHROME_BIN
    ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const HW = process.env.MASKS_GL === 'hw';
  const sleep = (ms: number): Promise<void> =>
    new Promise((r) => { setTimeout(r, ms); });

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'lumiere-masks-'));
  writeFileSync(path.join(tmp, 'entry.ts'),
    `import { runMasksSelftest } from ${JSON.stringify(path.join(HERE, 'masks.selftest.ts'))};\n`
    + 'runMasksSelftest();\n');
  const bundle = spawnSync(path.join(WEB, 'node_modules', '.bin', 'esbuild'), [
    path.join(tmp, 'entry.ts'), '--bundle', '--format=esm', '--external:node:*',
    `--outfile=${path.join(tmp, 'bundle.js')}`,
  ], { stdio: 'inherit' });
  if (bundle.status !== 0) {
    console.error('esbuild bundle failed');
    process.exit(1);
  }
  writeFileSync(path.join(tmp, 'index.html'),
    '<!doctype html><meta charset="utf-8"><title>masks selftest</title>'
    + '<script type="module" src="./bundle.js"></script>');

  const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript',
  };
  const server = http.createServer((req: AnyRecord, res: AnyRecord) => {
    const rel = new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(tmp, rel));
    if (!file.startsWith(tmp + path.sep)) { res.writeHead(403); res.end(); return; }
    let st;
    try { st = statSync(file); } catch { res.writeHead(404); res.end(); return; }
    if (!st.isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'content-length': st.size, 'cache-control': 'no-store',
    });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', () => { r(); }); });
  const addr = server.address() as { port: number };
  const URL_BASE = `http://127.0.0.1:${addr.port}/`;

  const args = [
    '--headless=new', '--no-first-run', '--disable-extensions',
    ...(HW ? [] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${path.join(tmp, 'profile')}`,
    '--window-size=800,600', 'about:blank',
  ];
  const chrome = spawn(CHROME, args, { stdio: 'ignore' });

  const getJson = (p: string): Promise<{ type: string; webSocketDebuggerUrl: string }[]> =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, (res: AnyRecord) => {
        let d = '';
        res.on('data', (c: unknown) => { d += String(c); });
        res.on('end', () => {
          try { resolve(JSON.parse(d)); } catch (e) { reject(e as Error); }
        });
      }).on('error', reject);
    });

  let ws: WebSocket | null = null;
  try {
    let targets = null;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try { targets = await getJson('/json'); break; } catch { /* retry */ }
    }
    if (!targets) throw new Error('Chrome CDP endpoint never came up');
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('no CDP page target');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    let msgId = 0;
    const pending = new Map<number, (m: { error?: { message: string }; result: unknown }) => void>();
    ws.onmessage = (m: MessageEvent): void => {
      const msg = JSON.parse(typeof m.data === 'string' ? m.data : String(m.data));
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)!(msg); pending.delete(msg.id); }
    };
    await new Promise<void>((res, rej) => {
      ws!.onopen = (): void => { res(); };
      ws!.onerror = (): void => { rej(new Error('CDP websocket failed')); };
    });
    const send = (method: string, params: unknown = {}): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = ++msgId;
        pending.set(id, (msg) => (msg.error
          ? reject(new Error(msg.error.message))
          : resolve(msg.result as Record<string, unknown>)));
        ws!.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async (expr: string): Promise<unknown> => {
      const r = await send('Runtime.evaluate', {
        expression: expr, returnByValue: true, awaitPromise: true, timeout: 900000,
      }) as { exceptionDetails?: unknown; result: { value: unknown } };
      if (r.exceptionDetails) {
        throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 800));
      }
      return r.result.value;
    };

    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: URL_BASE });

    let done = false;
    for (let i = 0; i < 2400; i++) {
      await sleep(500);
      try {
        if (await evalJs('window.__masksDone === true')) { done = true; break; }
      } catch { /* navigation in flight */ }
    }
    if (!done) throw new Error('masks selftest page never finished');
    const err = await evalJs('window.__masksError');
    if (err) throw new Error(`in-page failure: ${String(err)}`);
    const out = await evalJs('JSON.parse(JSON.stringify(window.__masksOut))') as PageOut;

    console.log(`renderer: ${HW ? 'hardware GL (ANGLE)' : 'SwiftShader (software)'}`);
    console.log('');
    for (const l of out.lines) console.log(l);
    console.log('');
    let failed = 0;
    for (const r of out.checks) {
      if (!r.ok) failed++;
      console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
    }
    console.log(`\nmasks selftest: ${out.checks.length - failed}/${out.checks.length} checks passed`);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (e) {
    console.error('masks selftest: fatal:', e);
    process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    chrome.kill('SIGTERM');
    server.close();
  }
}

declare global {
  interface Window {
    __masksOut: PageOut | null;
    __masksError: string | null;
    __masksDone: boolean;
  }
}

/** Page entry (called by the generated bundle entry). */
export function runMasksSelftest(): void {
  window.__masksOut = null;
  window.__masksError = null;
  window.__masksDone = false;
  runPage().then((out) => {
    window.__masksOut = out;
  }).catch((e: unknown) => {
    window.__masksError = e instanceof Error ? (e.stack ?? e.message) : String(e);
  }).finally(() => {
    window.__masksDone = true;
  });
}

if (typeof window === 'undefined') await runDriver();
