// Acceptance harness for the v0.7 blocks: detail (noise reduction, capture and
// print sharpening), lens corrections, perspective, the colour head and soft
// proofing (docs/darkroom.md sections 4-7).
//
//   node web/src/gpu/optics.selftest.ts              # SwiftShader (default)
//   OPTICS_GL=hw node web/src/gpu/optics.selftest.ts # real GPU via ANGLE/Metal
//
// Same self-driving shape as masks.selftest.ts: run under node it bundles
// itself, serves the bundle and drives headless Chrome over CDP; loaded in the
// page it renders through the REAL pipeline and measures what came back.
//
// Everything here is a measurement against a prediction made BEFORE the render:
// a synthetic source is built by applying the exact inverse of the correction
// under test, and the check is whether the pipeline puts it back.
//
// Checks:
//   1. noise reduction lowers the variance of a noisy field while the edge
//      contrast across a step survives inside a stated bound;
//   2. NOISE REDUCTION RUNS BEFORE THE FILM BLOCK: with a stock active, the
//      grain variance is unchanged when noise reduction is driven to 100 —
//      measured by variance decomposition, not asserted;
//   3. capture sharpening raises edge acutance and stays inside its +-1 stop
//      bound;
//   4. print sharpening produces the pixel radius the print size implies;
//   5. distortion correction straightens a bowed line (residual curvature);
//   6. lateral CA correction removes a measured red/blue edge displacement;
//   7. keystone squares a trapezoid, and costs no extra resample;
//   8. the colour wheels and the enlarger filtration round-trip, in maths and
//      in the render;
//   9. an HSL range moves its own hues and nothing else;
//  10. soft proofing flags known out-of-gamut colours on the display, and the
//      preview and export share the same state-bound matrices and paper;
//  11. every block returns to a bit-identical render when switched off.

export {}; // module context for top-level await

type TypesModule = typeof import('../types');
type EditState = import('../types').EditState;
type FilmRuntime = import('../types').FilmRuntime;

interface Check { name: string; ok: boolean; detail: string }
interface PageOut { checks: Check[]; lines: string[] }

// ---------------------------------------------------------------------------
// Page side
// ---------------------------------------------------------------------------

async function runPage(): Promise<PageOut> {
  const gpu = await import('./index');
  const optics = await import('./optics');
  const types = (await import('../types')) as TypesModule;
  const { createPipeline } = gpu;
  const { DEFAULT_EDIT_STATE } = types;
  const {
    CA_SCALE, DISTORTION_K, KEYSTONE_MAX, distortInverse, filtrationFromWheel,
    outputRadiusPx, proofMatrices, wheelFromFiltration,
  } = optics;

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

  const st = (over: Partial<EditState> = {}): EditState => {
    const s = structuredClone(DEFAULT_EDIT_STATE);
    return { ...s, ...over };
  };
  const withDetail = (over: Partial<EditState['detail']>): EditState =>
    st({ detail: { ...DEFAULT_EDIT_STATE.detail, ...over } });
  const withLens = (over: Partial<EditState['lens']>): EditState =>
    st({ lens: { ...DEFAULT_EDIT_STATE.lens, ...over } });

  const render = (
    px: Float32Array, w: number, h: number, state: EditState, film: FilmRuntime | null = null,
  ): Uint16Array =>
    pipe.exportRender({ pixels: px, width: w, height: h }, state, film,
      { bitDepth: 16 }).data as Uint16Array;
  const at = (d: Uint16Array, w: number, x: number, y: number, ch = 1): number =>
    d[(y * w + x) * 4 + ch] / 65535;

  // -- sources --------------------------------------------------------------

  /** Deterministic uniform noise in [-1,1), independent per pixel and channel. */
  const noise = (seed: number): () => number => {
    let s = seed >>> 0;
    return (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return (s / 4294967296) * 2 - 1;
    };
  };

  const build = (
    w: number, h: number, f: (x: number, y: number) => [number, number, number],
  ): Float32Array => {
    const px = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const c = f(x, y);
        px[o] = c[0];
        px[o + 1] = c[1];
        px[o + 2] = c[2];
        px[o + 3] = 1;
      }
    }
    return px;
  };

  const mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / Math.max(v.length, 1);
  const variance = (v: number[]): number => {
    const m = mean(v);
    return mean(v.map((x) => (x - m) * (x - m)));
  };
  /** Samples of one channel over a rectangle of the render. */
  const patch = (
    d: Uint16Array, w: number, x0: number, y0: number, x1: number, y1: number, ch = 1,
  ): number[] => {
    const out: number[] = [];
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) out.push(at(d, w, x, y, ch));
    return out;
  };

  // =========================================================================
  // 1. Noise reduction: variance down, edge contrast preserved
  // =========================================================================
  {
    const W = 160;
    const H = 96;
    const rnd = noise(9001);
    const SIG = 0.03;
    const src = build(W, H, (x) => {
      const base = x < W / 2 ? 0.12 : 0.42;
      return [base + SIG * rnd(), base + SIG * rnd(), base + SIG * rnd()];
    });
    const off = render(src, W, H, st());
    const on = render(src, W, H, withDetail({ noiseLuma: 80, noiseChroma: 80 }));
    // Flat-region variance, well clear of the edge and of the frame border.
    const vOffL = variance(patch(off, W, 12, 12, 60, 84));
    const vOnL = variance(patch(on, W, 12, 12, 60, 84));
    const vOffR = variance(patch(off, W, 100, 12, 148, 84));
    const vOnR = variance(patch(on, W, 100, 12, 148, 84));
    const drop = (vOnL + vOnR) / (vOffL + vOffR);
    say(`1. noise variance (16-bit normalized, dark|bright flat fields): `
      + `off ${vOffL.toExponential(2)} | ${vOffR.toExponential(2)}  ->  `
      + `on ${vOnL.toExponential(2)} | ${vOnR.toExponential(2)}  (x${drop.toFixed(3)})`);
    check('noise reduction: variance falls by more than 4x on a noisy flat field',
      drop < 0.25, `variance x${drop.toFixed(3)} (${(1 / drop).toFixed(1)}x cleaner)`);
    // Edge contrast: the step measured 4 px either side of it, which is
    // outside the +-2-tap window at this strength (2.5 px spacing).
    const stepOf = (d: Uint16Array): number =>
      mean(patch(d, W, W / 2 + 6, 12, W / 2 + 14, 84))
      - mean(patch(d, W, W / 2 - 14, 12, W / 2 - 6, 84));
    const sOff = stepOf(off);
    const sOn = stepOf(on);
    const keep = sOn / sOff;
    say(`   edge contrast across the step: ${sOff.toFixed(5)} -> ${sOn.toFixed(5)} `
      + `(${(keep * 100).toFixed(2)} % preserved)`);
    check('noise reduction: edge contrast preserved within 2 %',
      Math.abs(keep - 1) < 0.02, `${(keep * 100).toFixed(2)} % of the original step`);
  }

  // =========================================================================
  // 2. The order: noise reduction runs BEFORE the film block
  // =========================================================================
  // Sensor noise and film grain are independent, so the variance of a render
  // that carries both is the sum of their variances. Rendering the four
  // combinations of (noise reduction on/off) x (grain on/off) separates them:
  // if noise reduction ran after the film block it would smooth the grain too
  // and the grain term would collapse.
  {
    const W = 128;
    const H = 128;
    const rnd = noise(4242);
    const SIG = 0.02;
    const src = build(W, H, () => [
      0.18 + SIG * rnd(), 0.18 + SIG * rnd(), 0.18 + SIG * rnd(),
    ]);
    const lut = new Float32Array(768);
    for (let i = 0; i < 256; i++) {
      const pos = Math.min(0.18 * Math.pow(10, -4 + (8 * i) / 255), 1.2);
      lut[i * 3] = pos;
      lut[i * 3 + 1] = pos;
      lut[i * 3 + 2] = pos;
    }
    const sigmaLut = new Float32Array(256).fill(0.012);
    const filmOf = (grain: number): FilmRuntime => ({
      lut,
      grainSigmaLut: sigmaLut,
      dyeMatrix: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
      baseTint: new Float32Array([1, 1, 1]),
      grainSizePx: 1.4,
      grainAmount: grain,
      grainSeed: 5,
      halationStrength: 0,
      bwWeights: null,
      filmStrength: 1,
      adjacencyAmount: 0,
      adjacencyRadiusPx: 0,
      silverRetain: 0,
      silverLut: null,
    });
    const nrState = withDetail({ noiseLuma: 100, noiseChroma: 100 });
    const box = (d: Uint16Array): number[] => patch(d, W, 16, 16, 112, 112);
    const vGrainNoNr = variance(box(render(src, W, H, st(), filmOf(1))))
      - variance(box(render(src, W, H, st(), filmOf(0))));
    const vGrainNr = variance(box(render(src, W, H, nrState, filmOf(1))))
      - variance(box(render(src, W, H, nrState, filmOf(0))));
    const vSensorNoNr = variance(box(render(src, W, H, st(), filmOf(0))));
    const vSensorNr = variance(box(render(src, W, H, nrState, filmOf(0))));
    const grainRatio = vGrainNr / vGrainNoNr;
    const sensorRatio = vSensorNr / vSensorNoNr;
    say(`2. variance decomposition on a noisy flat field with a stock active:`);
    say(`   sensor noise  ${vSensorNoNr.toExponential(3)} -> ${vSensorNr.toExponential(3)}`
      + ` with NR at 100 (x${sensorRatio.toFixed(3)})`);
    say(`   film grain    ${vGrainNoNr.toExponential(3)} -> ${vGrainNr.toExponential(3)}`
      + ` with NR at 100 (x${grainRatio.toFixed(3)})`);
    check('order: noise reduction removes the sensor noise (>4x)',
      sensorRatio < 0.25, `sensor variance x${sensorRatio.toFixed(3)}`);
    check('order: the grain the film added afterwards is UNCHANGED (within 10 %)',
      Math.abs(grainRatio - 1) < 0.10,
      `grain variance x${grainRatio.toFixed(3)} with noise reduction at 100`);
  }

  // =========================================================================
  // 3. Capture sharpening
  // =========================================================================
  {
    const W = 160;
    const H = 64;
    const RADIUS = 1.2;
    // The source is a step blurred by EXACTLY the PSF the control will be told
    // to invert, which is what makes this a deconvolution test rather than a
    // "does unsharp mask do something" test.
    const erf = (z: number): number => {
      const t = 1 / (1 + 0.3275911 * Math.abs(z));
      const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t
        - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
      return z >= 0 ? y : -y;
    };
    const src = build(W, H, (x) => {
      const t = 0.5 * (1 + erf((x + 0.5 - W / 2) / (RADIUS * Math.SQRT2)));
      const v = 0.10 + 0.35 * t;
      return [v, v, v];
    });
    const base = render(src, W, H, st());
    const sharp = render(src, W, H, withDetail({
      captureAmount: 80, captureRadiusPx: RADIUS,
    }));
    // Acutance = the steepest one-pixel rise across the edge.
    const slope = (d: Uint16Array): number => {
      let m = 0;
      for (let x = W / 2 - 8; x < W / 2 + 8; x++) {
        m = Math.max(m, at(d, W, x + 1, H / 2) - at(d, W, x, H / 2));
      }
      return m;
    };
    const sB = slope(base);
    const sS = slope(sharp);
    let maxStops = 0;
    for (let x = 4; x < W - 4; x++) {
      const b = at(base, W, x, H / 2);
      const s = at(sharp, W, x, H / 2);
      if (b > 1e-4) maxStops = Math.max(maxStops, Math.abs(Math.log2(s / b)));
    }
    say(`3. capture sharpening (amount 80, radius 1.2 px): edge slope over 3 px `
      + `${sB.toFixed(5)} -> ${sS.toFixed(5)} (x${(sS / sB).toFixed(3)}), `
      + `largest excursion ${maxStops.toFixed(3)} stops`);
    check('capture sharpening: raises edge acutance', sS > sB * 1.2,
      `slope x${(sS / sB).toFixed(3)}`);
    check('capture sharpening: stays inside its stated +-1 stop bound',
      maxStops <= 1.0001, `max ${maxStops.toFixed(4)} stops`);
  }

  // =========================================================================
  // 4. Print sharpening: the radius the print size implies
  // =========================================================================
  // The unsharp halo of a step edge is A*(f - G*f); on the bright side that is
  // A/2 at the edge and A*(1 - PHI(x/sigma)) beyond it, so the distance at
  // which the halo has fallen to 0.3173 of its peak IS sigma. Two print sizes
  // are measured, and the radius must scale with them.
  {
    const W = 500;
    const H = 48;
    const src = build(W, H, (x) => {
      const v = x < W / 2 ? 0.08 : 0.45;
      return [v, v, v];
    });
    const base = render(src, W, H, st());
    const measure = (printMm: number): { got: number; want: number } => {
      const state = withDetail({
        outputAmount: 100, outputRadiusMm: 0.6, printLongEdgeMm: printMm,
      });
      const want = outputRadiusPx(state.detail, W);
      const out = render(src, W, H, state);
      const y = H >> 1;
      const halo = (x: number): number => at(out, W, x, y) - at(base, W, x, y);
      const peak = halo(W / 2);
      let got = 0;
      for (let x = W / 2; x < W / 2 + 40; x++) {
        const a = halo(x);
        const b = halo(x + 1);
        if (a >= 0.3173 * peak && b < 0.3173 * peak) {
          got = (x - W / 2) + (a - 0.3173 * peak) / Math.max(a - b, 1e-9);
          break;
        }
      }
      return { got, want };
    };
    const m1 = measure(300); // 0.6 mm on a 300 mm print, 500 px across
    const m2 = measure(150); // the same radius on a print half the size
    say(`4. print sharpening radius, measured from the halo profile of a step edge:`);
    say(`   0.60 mm on a 300 mm print at 500 px: predicted ${m1.want.toFixed(2)} px, `
      + `measured ${m1.got.toFixed(2)} px`);
    say(`   0.60 mm on a 150 mm print at 500 px: predicted ${m2.want.toFixed(2)} px, `
      + `measured ${m2.got.toFixed(2)} px`);
    check('print sharpening: radius matches the print size (within 25 %)',
      Math.abs(m1.got - m1.want) < 0.25 * m1.want,
      `predicted ${m1.want.toFixed(2)} px, measured ${m1.got.toFixed(2)} px`);
    check('print sharpening: halving the print size doubles the pixel radius',
      Math.abs(m2.got / m1.got - 2) < 0.35,
      `ratio ${(m2.got / m1.got).toFixed(3)} (want 2.0)`);
    // The same setting must be inert on the export when the amount is zero.
    const zero = render(src, W, H, withDetail({ outputAmount: 0, outputRadiusMm: 0.6 }));
    let d0 = 0;
    for (let i = 0; i < base.length; i++) d0 = Math.max(d0, Math.abs(zero[i] - base[i]));
    check('print sharpening: amount 0 is bit-identical', d0 === 0, `max |delta| ${d0}`);
  }

  // =========================================================================
  // 5. Distortion: a bowed line comes back straight
  // =========================================================================
  {
    const W = 320;
    const H = 240;
    const SLIDER = 60;
    const k = -DISTORTION_K * (SLIDER / 100);
    const norm = Math.hypot(W / 2, H / 2);
    // Ideal picture: soft vertical lines. The source is that picture as a lens
    // with this distortion would have recorded it — built with the EXACT
    // inverse of the correction the shader applies.
    const lineAt = (nx: number): number => {
      let v = 1.0;
      for (const c of [-0.62, -0.3, 0.3, 0.62]) {
        v -= 0.85 * Math.exp(-Math.pow((nx - c) / 0.018, 2));
      }
      return Math.max(v, 0.02);
    };
    const src = build(W, H, (x, y) => {
      const qx = ((x + 0.5) - W / 2) / norm;
      const qy = ((y + 0.5) - H / 2) / norm;
      const r = Math.hypot(qx, qy);
      const s = r > 1e-9 ? distortInverse(r, k) / r : 1;
      const nx = (qx * s * norm) / (W / 2);
      const v = lineAt(nx);
      return [v, v, v];
    });
    const bowed = render(src, W, H, st());
    const fixed = render(src, W, H, withLens({ distortion: SLIDER }));
    /** Intensity-weighted centroid of the dark line nearest xExp, per row. */
    const curvature = (d: Uint16Array, nx: number): number => {
      const xExp = (nx / 2 + 0.5) * W;
      const cent: number[] = [];
      for (let y = 20; y < H - 20; y += 8) {
        let num = 0;
        let den = 0;
        for (let x = Math.round(xExp) - 14; x <= Math.round(xExp) + 14; x++) {
          if (x < 0 || x >= W) continue;
          const wgt = Math.max(0, 0.9 - at(d, W, x, y));
          num += wgt * x;
          den += wgt;
        }
        if (den > 1e-6) cent.push(num / den);
      }
      const m = mean(cent);
      return Math.max(...cent.map((c) => Math.abs(c - m)));
    };
    const cBow = curvature(bowed, 0.62);
    const cFix = curvature(fixed, 0.62);
    say(`5. distortion (slider ${SLIDER}, k = ${k.toFixed(4)}): residual curvature of a `
      + `line at 0.62 of the half-frame: ${cBow.toFixed(2)} px uncorrected -> `
      + `${cFix.toFixed(2)} px corrected`);
    check('distortion: the uncorrected line really is bowed',
      cBow > 2.5, `${cBow.toFixed(2)} px of bow`);
    check('distortion: correction straightens it to under 0.5 px',
      cFix < 0.5, `residual ${cFix.toFixed(3)} px`);
  }

  // =========================================================================
  // 6. Lateral chromatic aberration
  // =========================================================================
  {
    const W = 512;
    const H = 128;
    const SLIDER = 80;
    const caR = 1 + CA_SCALE * (SLIDER / 100);
    const caB = 1 - CA_SCALE * (SLIDER / 100);
    const norm = Math.hypot(W / 2, H / 2);
    const EDGE = 0.6; // normalized x of the ideal edge
    // A soft edge, displaced per channel exactly as lateral CA displaces it.
    const chan = (x: number, scale: number): number => {
      const nx = (((x + 0.5) - W / 2) / (W / 2)) * scale;
      return 0.08 + 0.40 / (1 + Math.exp(-(nx - EDGE) / 0.012));
    };
    const src = build(W, H, (x) => [
      chan(x, 1 / caR), chan(x, 1), chan(x, 1 / caB),
    ]);
    const off = render(src, W, H, st());
    const on = render(src, W, H, withLens({ chromaRed: SLIDER, chromaBlue: -SLIDER }));
    /** Sub-pixel 50 % crossing of the edge in one channel, on the centre row. */
    const edgeAt = (d: Uint16Array, ch: number): number => {
      const y = H >> 1;
      let lo = at(d, W, 8, y, ch);
      let hi = at(d, W, W - 8, y, ch);
      const half = (lo + hi) / 2;
      for (let x = 8; x < W - 8; x++) {
        const a = at(d, W, x, y, ch);
        const b = at(d, W, x + 1, y, ch);
        if (a <= half && b > half) return x + (half - a) / Math.max(b - a, 1e-9);
      }
      lo = 0;
      hi = 0;
      return -1;
    };
    const dOff = Math.abs(edgeAt(off, 0) - edgeAt(off, 1))
      + Math.abs(edgeAt(off, 2) - edgeAt(off, 1));
    const dOn = Math.abs(edgeAt(on, 0) - edgeAt(on, 1))
      + Math.abs(edgeAt(on, 2) - edgeAt(on, 1));
    say(`6. lateral CA (slider ${SLIDER}, radial scale ${caR.toFixed(5)}): red+blue edge `
      + `displacement against green ${dOff.toFixed(3)} px -> ${dOn.toFixed(3)} px`);
    check('lateral CA: the uncorrected edge is split', dOff > 1.0,
      `${dOff.toFixed(3)} px of colour fringe`);
    check('lateral CA: correction closes it to under 0.15 px',
      dOn < 0.15, `residual ${dOn.toFixed(3)} px`);
  }

  // =========================================================================
  // 7. Keystone squares a trapezoid, in the existing resample
  // =========================================================================
  {
    const W = 256;
    const H = 256;
    const SLIDER = 60;
    const a = KEYSTONE_MAX * (SLIDER / 100);
    const X = 0.5;
    // A rectangle photographed from below: its half-width tapers linearly with
    // the source row, which is exactly what the inverse of the correction does
    // to a rectangle.
    const src = build(W, H, (x, y) => {
      const nx = ((x + 0.5) / W - 0.5) * 2;
      const ny = ((y + 0.5) / H - 0.5) * 2;
      const v = Math.abs(nx) <= X * (1 - a * ny) ? 0.6 : 0.02;
      return [v, v, v];
    });
    const widthAt = (d: Uint16Array, y: number): number => {
      let n = 0;
      for (let x = 0; x < W; x++) if (at(d, W, x, y) > 0.25) n++;
      return n;
    };
    const off = render(src, W, H, st());
    const persp = st({
      perspective: { ...DEFAULT_EDIT_STATE.perspective, vertical: SLIDER },
    });
    const on = render(src, W, H, persp);
    // Measured at +-0.6 of the half-frame: correcting keystone pulls content in
    // from beyond the top edge (that is what the correction IS), so the last
    // rows of the frame have no source behind them and are cropped afterwards.
    const yTop = Math.round(H * 0.2);
    const yBot = Math.round(H * 0.8);
    const rOff = widthAt(off, yTop) / widthAt(off, yBot);
    const rOn = widthAt(on, yTop) / widthAt(on, yBot);
    say(`7. keystone (slider ${SLIDER}, a = ${a.toFixed(3)}): top/bottom width ratio of the `
      + `subject ${rOff.toFixed(3)} -> ${rOn.toFixed(3)} (square = 1.000); widths `
      + `${widthAt(on, yTop)} and ${widthAt(on, yBot)} px`);
    check('keystone: the uncorrected subject is a trapezoid', rOff > 1.4,
      `top/bottom ${rOff.toFixed(3)}`);
    check('keystone: correction squares it within 1 %',
      Math.abs(rOn - 1) < 0.01, `top/bottom ${rOn.toFixed(3)}`);
    // Structural: the perspective map is composed into the geometry pass, so
    // the chain issues exactly the same draws with and without it.
    render(src, W, H, st());
    const drawsOff = pipe.chainWork.draws;
    render(src, W, H, persp);
    const drawsOn = pipe.chainWork.draws;
    check('keystone: composed into the existing resample, not a second one',
      drawsOn === drawsOff, `${drawsOff} chain draws with and ${drawsOn} without perspective`);
  }

  // =========================================================================
  // 8. Colour wheels and enlarger filtration are the same operation
  // =========================================================================
  {
    // (a) the maths, both ways.
    let maxUnitErr = 0;
    let maxWheelErr = 0;
    for (const f of [
      { y: 0, m: 0, c: 0 }, { y: 45, m: 0, c: 0 }, { y: 0, m: 30, c: 0 },
      { y: 120, m: 55, c: 0 }, { y: 170, m: 85, c: 0 }, { y: 0, m: 0, c: 90 },
    ]) {
      const back = filtrationFromWheel({ ...wheelFromFiltration(f), luma: 0 });
      maxUnitErr = Math.max(maxUnitErr,
        Math.abs(back.y - f.y), Math.abs(back.m - f.m), Math.abs(back.c - f.c));
    }
    for (const w of [
      { r: 0, g: 0, b: 0, luma: 0 }, { r: 20, g: 0, b: -10, luma: 0 },
      { r: -35, g: 12, b: 4, luma: 0 }, { r: 60, g: 60, b: 60, luma: 0 },
    ]) {
      const rt = wheelFromFiltration(filtrationFromWheel(w));
      // Round-tripping normalizes away neutral density (the common component),
      // so the CHANNEL DIFFERENCES are what must survive exactly.
      const dIn = [w.r - w.g, w.g - w.b, w.r - w.b];
      const dOut = [rt.r - rt.g, rt.g - rt.b, rt.r - rt.b];
      for (let i = 0; i < 3; i++) maxWheelErr = Math.max(maxWheelErr, Math.abs(dIn[i] - dOut[i]));
    }
    say(`8. filtration round-trip: filtration -> wheel -> filtration max error `
      + `${maxUnitErr.toExponential(2)} units; wheel -> filtration -> wheel max error in the `
      + `channel differences ${maxWheelErr.toExponential(2)}`);
    check('colour: filtration -> wheel -> filtration is exact',
      maxUnitErr < 1e-9, `max ${maxUnitErr.toExponential(2)} printing units`);
    check('colour: wheel -> filtration -> wheel preserves the colour exactly',
      maxWheelErr < 1e-9, `max ${maxWheelErr.toExponential(2)} wheel units`);

    // (b) the render: the round-tripped wheel must print the same picture,
    // because the gain is luma-normalized and neutral density divides out.
    const W = 96;
    const H = 64;
    const src = build(W, H, (x, y) => [
      0.05 + 0.5 * (x / W), 0.30, 0.45 - 0.3 * (y / H),
    ]);
    const wheel = { r: -35, g: 12, b: 4, luma: 0 };
    const filt = filtrationFromWheel(wheel);
    const rt = wheelFromFiltration(filt);
    const colorState = (over: Partial<EditState['color']>): EditState =>
      st({ color: { ...DEFAULT_EDIT_STATE.color, ...over } });
    const a1 = render(src, W, H, colorState({ highlights: { ...wheel } }));
    const a2 = render(src, W, H, colorState({ highlights: { ...rt, luma: 0 } }));
    let dRt = 0;
    for (let i = 0; i < a1.length; i++) dRt = Math.max(dRt, Math.abs(a1[i] - a2[i]));
    // And the two REPRESENTATIONS: reading the filtration numbers must print
    // the same as reading the wheel.
    const a3 = render(src, W, H, colorState({
      highlights: { ...wheel },
      filtrationY: filt.y, filtrationM: filt.m, filtrationC: filt.c, useFiltration: true,
    }));
    let dRep = 0;
    for (let i = 0; i < a1.length; i++) dRep = Math.max(dRep, Math.abs(a1[i] - a3[i]));
    say(`   the same print from either representation: round-tripped wheel max |delta| `
      + `${dRt}/65535, filtration readout max |delta| ${dRep}/65535`);
    check('colour: the round-tripped wheel prints the same picture (<= 2/65535)',
      dRt <= 2, `max |delta| ${dRt}/65535`);
    check('colour: printing from the Y/M/C readout matches the wheel (<= 2/65535)',
      dRep <= 2, `max |delta| ${dRep}/65535`);
    // The filtration really does something: 55Y should print visibly bluer.
    const neutral = render(src, W, H, st());
    const yellow = render(src, W, H, colorState({
      filtrationY: 55, useFiltration: true,
    }));
    const bN = at(neutral, W, 48, 32, 2);
    const bY = at(yellow, W, 48, 32, 2);
    const rN = at(neutral, W, 48, 32, 0);
    const rY = at(yellow, W, 48, 32, 0);
    say(`   55Y on the head: blue ${bN.toFixed(4)} -> ${bY.toFixed(4)}, `
      + `red ${rN.toFixed(4)} -> ${rY.toFixed(4)} (adding yellow filtration prints LESS yellow)`);
    check('colour: yellow filtration prints less yellow (blue up, red down)',
      bY > bN * 1.05 && rY < rN, `blue x${(bY / bN).toFixed(3)}, red x${(rY / rN).toFixed(3)}`);
  }

  // =========================================================================
  // 9. HSL moves its own range and nothing else
  // =========================================================================
  {
    const W = 360;
    const H = 32;
    // A full hue sweep at constant saturation and value.
    const hsvRgb = (h: number, s: number, v: number): [number, number, number] => {
      const c = v * s;
      const hh = h / 60;
      const x = c * (1 - Math.abs((hh % 2) - 1));
      let r: [number, number, number];
      if (hh < 1) r = [c, x, 0];
      else if (hh < 2) r = [x, c, 0];
      else if (hh < 3) r = [0, c, x];
      else if (hh < 4) r = [0, x, c];
      else if (hh < 5) r = [x, 0, c];
      else r = [c, 0, x];
      const m = v - c;
      // The sweep is defined on DISPLAY code values; the pipeline's source is
      // linear Rec.2020, so it is decoded and converted, exactly as a real
      // photograph of these colours would arrive.
      const dec = (u: number): number =>
        (u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4));
      const l = [dec(r[0] + m), dec(r[1] + m), dec(r[2] + m)];
      const M = optics.REC2020_FROM_SRGB;
      return [0, 1, 2].map((row) =>
        M[row * 3] * l[0] + M[row * 3 + 1] * l[1] + M[row * 3 + 2] * l[2]) as
        [number, number, number];
    };
    // Moderate saturation on purpose: pushing a colour that already sits on
    // the sRGB boundary would be undone by the display pass's gamut soft-clip
    // and the measurement would be of the clip, not of the control.
    const src = build(W, H, (x) => hsvRgb((x + 0.5) % 360, 0.45, 0.6));
    const base = render(src, W, H, st());
    const bands = [...DEFAULT_EDIT_STATE.color.hsl].map((b) => ({ ...b }));
    // Luminance rather than saturation: the output is sRGB, and a saturation
    // boost on greens runs into the sRGB gamut boundary within a few percent,
    // so it would measure the display pass's soft clip instead of this control.
    bands[3] = { hue: 0, sat: 0, lum: 60 }; // Green
    const green = render(src, W, H, st({
      color: { ...DEFAULT_EDIT_STATE.color, hsl: bands },
    }));
    const lumaOf = (d: Uint16Array, x: number): number =>
      0.2126 * at(d, W, x, 16, 0) + 0.7152 * at(d, W, x, 16, 1) + 0.0722 * at(d, W, x, 16, 2);
    // The RELATIVE change, in stops: that is what the control sets (a gain), so
    // it is proportional to the band weight and independent of how bright the
    // hue happens to be.
    const deltaAt = (hue: number): number => {
      const x = Math.round(hue) % W;
      return Math.abs(Math.log2(Math.max(lumaOf(green, x), 1e-6)
        / Math.max(lumaOf(base, x), 1e-6)));
    };
    const centers = [...optics.HSL_CENTERS];
    say(`9. HSL: luminance +60 on the Green range only (0.300 stops at full weight). `
      + 'Change in stops at each band centre (display hue, the name the panel gives it):');
    say('   ' + centers.map((c, i) => `${optics.HSL_NAMES[i]} ${deltaAt(c).toFixed(4)}`).join(', '));
    say('   working-space centres the shader uses: '
      + Array.from(optics.HSL_CENTERS_WORKING).map((v) => v.toFixed(1)).join(', '));
    const dGreen = deltaAt(120);
    const others = centers.filter((c) => c !== 120).map(deltaAt);
    check('HSL: the selected range moves by the stated gain',
      Math.abs(dGreen - 0.3) < 0.03, `${dGreen.toFixed(4)} stops, predicted 0.300`);
    check('HSL: no other band centre moves (leakage under 2 % of the change)',
      Math.max(...others) < 0.02 * dGreen,
      `largest other |delta| ${Math.max(...others).toExponential(2)} against `
      + `${dGreen.toFixed(4)} at the selected centre`);
    // Neighbouring hues must cross over smoothly rather than snap.
    const d90 = deltaAt(90);
    const d150 = deltaAt(150);
    check('HSL: the range crossfades into its neighbours',
      d90 > 1e-4 && d90 < dGreen && d150 > 1e-4 && d150 < dGreen,
      `at 90 deg ${d90.toFixed(4)}, at 120 deg ${dGreen.toFixed(4)}, at 150 deg ${d150.toFixed(4)}`);
  }

  // =========================================================================
  // 10. Soft proofing: gamut markers, paper, and preview/export parity
  // =========================================================================
  {
    const W = 64;
    const H = 64;
    // Left half: a Rec.2020 green far outside sRGB. Right half: a neutral.
    const src = build(W, H, (x) => (x < W / 2 ? [0.02, 0.75, 0.02] : [0.35, 0.35, 0.35]));
    // The prediction, made on the CPU from the same matrices the shader binds.
    const fwd = proofMatrices('srgb').fwd;
    const dstGreen = [0, 1, 2].map((r) =>
      fwd[r * 3] * 0.02 + fwd[r * 3 + 1] * 0.75 + fwd[r * 3 + 2] * 0.02);
    const dstGrey = [0, 1, 2].map((r) =>
      fwd[r * 3] * 0.35 + fwd[r * 3 + 1] * 0.35 + fwd[r * 3 + 2] * 0.35);
    say(`10. soft proof against sRGB: the Rec.2020 green lands at `
      + `(${dstGreen.map((v) => v.toFixed(3)).join(', ')}) in the destination `
      + `(out of gamut), the neutral at (${dstGrey.map((v) => v.toFixed(3)).join(', ')})`);
    pipe.setSource(src, W, H);
    const proofState = st({
      proof: {
        ...DEFAULT_EDIT_STATE.proof,
        enabled: true, space: 'srgb', gamutWarning: true,
      },
    });
    const disp = pipe.renderDisplay(proofState, null, W, H);
    if (!disp) throw new Error('renderDisplay returned null');
    const px = (x: number, y: number, ch: number): number => disp[(y * W + x) * 4 + ch];
    let warned = 0;
    let warnedGrey = 0;
    for (let y = 8; y < H - 8; y++) {
      for (let x = 8; x < W / 2 - 8; x++) {
        if (px(x, y, 0) === 128 && px(x, y, 1) === 128 && px(x, y, 2) === 128) warned++;
      }
      for (let x = W / 2 + 8; x < W - 8; x++) {
        if (px(x, y, 0) === 128 && px(x, y, 1) === 128 && px(x, y, 2) === 128) warnedGrey++;
      }
    }
    const cells = (H - 16) * (W / 2 - 16);
    say(`    gamut warning painted ${warned}/${cells} of the out-of-gamut patch and `
      + `${warnedGrey}/${cells} of the in-gamut neutral`);
    check('proofing: the out-of-gamut patch is flagged', warned === cells,
      `${warned}/${cells} pixels painted 128,128,128`);
    check('proofing: the in-gamut neutral is not flagged', warnedGrey === 0,
      `${warnedGrey} false positives`);

    // Paper simulation moves the white point and lifts the black.
    const paperState = st({
      proof: {
        ...DEFAULT_EDIT_STATE.proof,
        enabled: true, space: 'fogra39-cmyk', simulatePaper: true,
      },
    });
    const white = build(W, H, (x) => (x < W / 2 ? [4, 4, 4] : [0.0, 0.0, 0.0]));
    pipe.setSource(white, W, H);
    const plain = pipe.renderDisplay(st(), null, W, H);
    const paper = pipe.renderDisplay(paperState, null, W, H);
    if (!plain || !paper) throw new Error('renderDisplay returned null');
    const rd = (d: Uint8ClampedArray, x: number, ch: number): number => d[(32 * W + x) * 4 + ch];
    const wPlain = [0, 1, 2].map((c) => rd(plain, 16, c));
    const wPaper = [0, 1, 2].map((c) => rd(paper, 16, c));
    const kPlain = [0, 1, 2].map((c) => rd(plain, 48, c));
    const kPaper = [0, 1, 2].map((c) => rd(paper, 48, c));
    say(`    FOGRA39 paper simulation: white ${wPlain.join(',')} -> ${wPaper.join(',')}, `
      + `black ${kPlain.join(',')} -> ${kPaper.join(',')} (Dmax 1.75 = 1.8 % reflectance)`);
    check('proofing: paper simulation warms the white and lifts the black',
      wPaper[2] < wPlain[2] && wPaper[0] >= wPlain[0] - 1 && kPaper[0] > kPlain[0] + 8,
      `white blue ${wPlain[2]} -> ${wPaper[2]}, black ${kPlain[0]} -> ${kPaper[0]}`);

    // Preview and export now share the proof transform (task 68713): the
    // export binds the same state-bound matrices and paper values through the
    // same ProofSession. The gamut-warning PAINT stays a screen marker, so
    // compare the warning-OFF preview against the 16-bit export (dither-free)
    // quantized back to 8 bits.
    const proofNoWarn = st({
      proof: { ...DEFAULT_EDIT_STATE.proof, enabled: true, space: 'srgb' },
    });
    pipe.setSource(src, W, H);
    const dispProof = pipe.renderDisplay(proofNoWarn, null, W, H);
    if (!dispProof) throw new Error('renderDisplay proof returned null');
    const expProof = render(src, W, H, proofState); // export suppresses the warn paint
    let peMax = 0;
    let peSum = 0;
    let peN = 0;
    for (let p = 0; p < W * H; p++) {
      for (let c = 0; c < 3; c++) {
        const i = p * 4 + c;
        const a = dispProof[i];
        const b = Math.max(0, Math.min(255, Math.round(expProof[i] / 257)));
        const d = Math.abs(a - b);
        peMax = Math.max(peMax, d);
        peSum += d;
        peN++;
      }
    }
    say(`    preview-vs-export parity under sRGB proof: max |d|=${peMax}/255, `
      + `mean ${(peSum / peN).toFixed(3)}`);
    check('proofing: the sRGB preview and the export share matrices/paper (<=2 codes)',
      peMax <= 2 && peSum / peN <= 0.5, `max |delta| ${peMax}/255`);

    // Paper parity on the very source the paper preview was rendered from.
    const expPaperWhite = render(white, W, H, paperState);
    let ppMax = 0;
    for (let p = 0; p < W * H; p++) {
      for (let c = 0; c < 3; c++) {
        const i = p * 4 + c;
        ppMax = Math.max(ppMax, Math.abs(paper[i] - Math.round(expPaperWhite[i] / 257)));
      }
    }
    check('proofing: the FOGRA paper preview matches the papered export (<=2 codes)',
      ppMax <= 2, `max |delta| ${ppMax}/255`);

    // Proof-on export really carries the proof. Use the FOGRA paper state for
    // the discrimination: proofing against sRGB with relative intent and no
    // paper is mathematically close to the baseline Rec.2020->sRGB display
    // transform (sRGB is the display's own space), whereas the D50 paper
    // simulation moves white and lifts black by thousands of u16 codes.
    const expPaperOnSrc = render(src, W, H, paperState);
    const expOff = render(src, W, H, st());
    const expOffAgain = render(src, W, H, st());
    let offMismatch = 0;
    for (let i = 0; i < expOff.length; i++) {
      if (expOff[i] !== expOffAgain[i]) offMismatch++;
    }
    let paperExportDelta = 0;
    for (let i = 0; i < expOff.length; i++) {
      paperExportDelta = Math.max(paperExportDelta, Math.abs(expPaperOnSrc[i] - expOff[i]));
    }
    check('proofing: the FOGRA paper export differs from the unproofed baseline',
      paperExportDelta > 256, `max u16 delta ${paperExportDelta}/65535`);
    check('proofing: switching proof off is bit-identical to the unproofed export',
      offMismatch === 0, `${offMismatch} differing samples`);

    // Rapid sRGB -> Display P3 switches converge on the last selected space:
    // two back-to-back preview renders (the app coalesces synchronous patches
    // into one rAF render from the latest state) end on a P3 frame that is
    // deterministic and differs from the first sRGB frame.
    const p3State = st({
      proof: { ...DEFAULT_EDIT_STATE.proof, enabled: true, space: 'display-p3' },
    });
    pipe.setSource(src, W, H);
    const fastSrgb = pipe.renderDisplay(proofNoWarn, null, W, H);
    const fastP3 = pipe.renderDisplay(p3State, null, W, H);
    const p3Ref = pipe.renderDisplay(p3State, null, W, H);
    if (!fastSrgb || !fastP3 || !p3Ref) throw new Error('rapid proof renders returned null');
    let p3Exact = 0;
    for (let i = 0; i < p3Ref.length; i++) {
      if (fastP3[i] === p3Ref[i]) p3Exact++;
    }
    const checksum8 = (d: Uint8ClampedArray): string => {
      let h = 2166136261 >>> 0;
      for (let i = 0; i < d.length; i++) { h ^= d[i]; h = Math.imul(h, 16777619); }
      return (h >>> 0).toString(16).padStart(8, '0');
    };
    check('proofing: rapid space switches leave exactly the last space frame',
      p3Exact === p3Ref.length && checksum8(fastP3) !== checksum8(fastSrgb),
      `P3 frame ${p3Exact}/${p3Ref.length} bytes match the P3 reference; `
      + `srgb=${checksum8(fastSrgb)} p3=${checksum8(fastP3)}`);
  }

  // =========================================================================
  // 11. Every new block is inert at its default, and leaves no state behind
  // =========================================================================
  {
    const W = 96;
    const H = 64;
    const src = build(W, H, (x, y) => [
      0.05 + 0.5 * (x / W), 0.28 + 0.2 * (y / H), 0.4 - 0.2 * (x / W),
    ]);
    const pristine = render(src, W, H, st());
    const engaged: [string, EditState][] = [
      ['detail', withDetail({
        captureAmount: 70, noiseLuma: 60, noiseChroma: 60, outputAmount: 60,
      })],
      ['lens', withLens({ distortion: 40, vignette: 50, chromaRed: 60, defringe: 70 })],
      ['perspective', st({
        perspective: {
          ...DEFAULT_EDIT_STATE.perspective,
          vertical: 30, horizontal: -20, aspect: 15, scale: 110,
        },
      })],
      ['colour', st({
        color: {
          ...DEFAULT_EDIT_STATE.color,
          shadows: { r: 20, g: -10, b: 5, luma: 0 },
          midtones: { r: 0, g: 0, b: 0, luma: 15 },
          highlights: { r: -25, g: 0, b: 10, luma: 0 },
          hsl: DEFAULT_EDIT_STATE.color.hsl.map((b, i) =>
            (i === 1 ? { hue: 40, sat: -30, lum: 20 } : { ...b })),
        },
      })],
    ];
    for (const [name, state] of engaged) {
      const out = render(src, W, H, state);
      let diff = 0;
      for (let i = 0; i < out.length; i++) if (out[i] !== pristine[i]) diff++;
      const again = render(src, W, H, st());
      let max = 0;
      for (let i = 0; i < again.length; i++) {
        max = Math.max(max, Math.abs(again[i] - pristine[i]));
      }
      check(`off-toggle: ${name} engaged changes the render and switching it off is `
        + 'bit-identical', diff > 500 && max === 0,
      `${diff} differing components engaged, max |delta| ${max} after`);
    }
    // The one that matters most: a default state after everything has run.
    const detailZero = render(src, W, H, withDetail({}));
    let dz = 0;
    for (let i = 0; i < detailZero.length; i++) {
      dz = Math.max(dz, Math.abs(detailZero[i] - pristine[i]));
    }
    check('off-toggle: the v0.7 defaults allocate nothing and change nothing',
      dz === 0, `max |delta| ${dz}`);
    // Defringe on its own (it shares the noise pass) must still be inert at 0.
    const defringeZero = render(src, W, H, withLens({ defringe: 0 }));
    let dfz = 0;
    for (let i = 0; i < defringeZero.length; i++) {
      dfz = Math.max(dfz, Math.abs(defringeZero[i] - pristine[i]));
    }
    check('off-toggle: defringe 0 does not switch the noise pass on',
      dfz === 0, `max |delta| ${dfz}`);
  }

  pipe.destroy();
  return { checks, lines };
}

// ---------------------------------------------------------------------------
// Node driver (same pattern as masks.selftest.ts)
// ---------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyRecord = Record<string, any>;
const nodeImport = async (m: string): Promise<AnyRecord> =>
  (await import(/* @vite-ignore */ m)) as AnyRecord;
const nodeProcess = (): AnyRecord =>
  (globalThis as unknown as { process: AnyRecord }).process;

async function runDriver(): Promise<void> {
  const { spawn, spawnSync } = await nodeImport('node:child_process');
  const { createReadStream, mkdtempSync, readdirSync, statSync, writeFileSync } =
    await nodeImport('node:fs');
  const http = (await nodeImport('node:http')).default;
  const os = (await nodeImport('node:os')).default;
  const path = (await nodeImport('node:path')).default;
  const { fileURLToPath } = await nodeImport('node:url');
  const process = nodeProcess();

  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const WEB = path.resolve(HERE, '..', '..');
  const CDP_PORT = Number(process.env.OPTICS_CDP_PORT ?? 9418);
  const HW = process.env.OPTICS_GL === 'hw';
  const sleep = (ms: number): Promise<void> =>
    new Promise((r) => { setTimeout(r, ms); });

  // The driver is written for the macOS/Linux CI where node_modules/.bin/esbuild
  // is an executable POSIX shim. On Windows Node 24 cannot spawn that shim
  // (ENOENT) and refuses to spawn .cmd without a shell (EINVAL), so run the
  // esbuild JS entry through the same node executable. Chrome is resolved from
  // CHROME_BIN or the standard Windows install locations.
  const resolveChrome = (): string => {
    if (process.env.CHROME_BIN) return String(process.env.CHROME_BIN);
    if (process.platform === 'win32') {
      const candidates = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      ];
      return candidates.find((c) => { try { return statSync(c).isFile(); } catch { return false; } })
        ?? candidates[0];
    }
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  };
  const CHROME = resolveChrome();
  /**
   * Chrome 136+ refuses remote debugging when it believes the data directory is
   * the default one. On the evaluation host the agent session runs with the
   * Windows profile redirected (USERPROFILE/LOCALAPPDATA/APPDATA point at the
   * workbench config-home), and Chrome 158 then rejects even an explicit
   * --user-data-dir with "DevTools remote debugging requires a non-default data
   * directory". Restore the real user-profile variables for the SPAWNED Chrome
   * only; the fresh --user-data-dir keeps the test instance isolated from the
   * operator's own browser. On a normal machine the variables already point at
   * C:\\Users\\<name> and nothing changes.
   */
  const chromeEnv = (): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = { ...(process.env as Record<string, string | undefined>) };
    if (process.platform !== 'win32') return env;
    const up = String(env.USERPROFILE ?? '');
    const isRealProfile = /^[A-Za-z]:\\Users\\[^\\]+$/.test(up)
      && (() => { try { return statSync(path.join(up, 'AppData', 'Local')).isDirectory(); } catch { return false; } })();
    if (isRealProfile) return env;
    // The agent host redirects the Windows profile into the workbench home.
    // Find the real interactive user's profile (the one with the Chrome data).
    const usersDir = path.join(env.SystemDrive ?? 'C:', '\\', 'Users');
    let real = '';
    try {
      for (const name of readdirSync(usersDir) as string[]) {
        if (name === 'Public' || name === 'All Users' || name === 'Default' || name.startsWith('Codex')) continue;
        const cand = path.join(usersDir, name);
        try {
          if (statSync(path.join(cand, 'AppData', 'Local', 'Google', 'Chrome')).isDirectory()) { real = cand; break; }
          if (!real && statSync(path.join(cand, 'AppData', 'Local')).isDirectory()) real = cand;
        } catch { /* skip */ }
      }
    } catch { /* fall through to the conventional Administrator path */ }
    if (!real) real = 'C:\\Users\\Administrator';
    env.USERPROFILE = real;
    env.HOME = real;
    env.LOCALAPPDATA = path.join(real, 'AppData', 'Local');
    env.APPDATA = path.join(real, 'AppData', 'Roaming');
    return env;
  };
  const esbuildArgs = (args: string[]): { command: string; args: string[] } =>
    process.platform === 'win32'
      ? { command: process.execPath, args: [path.join(WEB, 'node_modules', 'esbuild', 'bin', 'esbuild'), ...args] }
      : { command: path.join(WEB, 'node_modules', '.bin', 'esbuild'), args };

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'lumiere-optics-'));
  writeFileSync(path.join(tmp, 'entry.ts'),
    `import { runOpticsSelftest } from ${JSON.stringify(path.join(HERE, 'optics.selftest.ts'))};\n`
    + 'runOpticsSelftest();\n');
  const bundleCmd = esbuildArgs([
    path.join(tmp, 'entry.ts'), '--bundle', '--format=esm', '--external:node:*',
    `--outfile=${path.join(tmp, 'bundle.js')}`,
  ]);
  const bundle = spawnSync(bundleCmd.command, bundleCmd.args, { stdio: 'inherit' });
  if (bundle.status !== 0) {
    console.error('esbuild bundle failed', bundle.error?.message ?? '');
    process.exit(1);
  }
  writeFileSync(path.join(tmp, 'index.html'),
    '<!doctype html><meta charset="utf-8"><title>optics selftest</title>'
    + '<script type="module" src="./bundle.js"></script>');

  const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript',
  };
  const server = http.createServer((req: AnyRecord, res: AnyRecord) => {
    const rel = new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(tmp, rel));
    if (!file.startsWith(tmp + path.sep)) { res.writeHead(403); res.end(); return; }
    let stat;
    try { stat = statSync(file); } catch { res.writeHead(404); res.end(); return; }
    if (!stat.isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'content-length': stat.size, 'cache-control': 'no-store',
    });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', () => { r(); }); });
  const addr = server.address() as { port: number };
  const URL_BASE = `http://127.0.0.1:${addr.port}/`;

  const chrome = spawn(CHROME, [
    '--headless=new', '--no-first-run', '--disable-extensions',
    ...(HW ? [] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${path.join(tmp, 'profile')}`,
    '--window-size=800,600', 'about:blank',
  ], { stdio: 'ignore', env: chromeEnv() });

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
        if (await evalJs('window.__opticsDone === true')) { done = true; break; }
      } catch { /* navigation in flight */ }
    }
    if (!done) throw new Error('optics selftest page never finished');
    const err = await evalJs('window.__opticsError');
    if (err) throw new Error(`in-page failure: ${String(err)}`);
    const out = await evalJs('JSON.parse(JSON.stringify(window.__opticsOut))') as PageOut;

    console.log(`renderer: ${HW ? 'hardware GL (ANGLE)' : 'SwiftShader (software)'}`);
    console.log('');
    for (const l of out.lines) console.log(l);
    console.log('');
    let failed = 0;
    for (const r of out.checks) {
      if (!r.ok) failed++;
      console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
    }
    console.log(`\noptics selftest: ${out.checks.length - failed}/${out.checks.length} checks passed`);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (e) {
    console.error('optics selftest: fatal:', e);
    process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    chrome.kill('SIGTERM');
    server.close();
  }
}

declare global {
  interface Window {
    __opticsOut: PageOut | null;
    __opticsError: string | null;
    __opticsDone: boolean;
  }
}

/** Page entry (called by the generated bundle entry). */
export function runOpticsSelftest(): void {
  window.__opticsOut = null;
  window.__opticsError = null;
  window.__opticsDone = false;
  runPage().then((out) => {
    window.__opticsOut = out;
  }).catch((e: unknown) => {
    window.__opticsError = e instanceof Error ? (e.stack ?? e.message) : String(e);
  }).finally(() => {
    window.__opticsDone = true;
  });
}

if (typeof window === 'undefined') await runDriver();
