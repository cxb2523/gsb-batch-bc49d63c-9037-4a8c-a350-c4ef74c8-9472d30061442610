// Boolean-grain acceptance harness (docs/film-physics.md section 1).
//
//   node web/src/gpu/grain.selftest.ts            # SwiftShader (default)
//   GRAIN_GL=hw node web/src/gpu/grain.selftest.ts  # real GPU via ANGLE/Metal
//
// The file is both the driver and the page: run under node it bundles ITSELF
// with esbuild, serves the bundle, drives headless Chrome over CDP and prints
// the measurements; loaded in the page it renders flat patches at KNOWN
// densities through the real pipeline (createPipeline -> exportRender, 16-bit,
// dither-free) and measures the grain that comes back.
//
// Everything is measured on recovered DENSITY, not on pixel values: each
// rendered pixel is walked backwards through the exact transforms the pipeline
// applied (sRGB decode -> sRGB->Rec.2020 -> base tint -> dye matrix -> the
// stock's own characteristic LUT), which turns the render into the density
// field a microdensitometer would read off the film.
//
// Checks:
//   1. rms granularity at D = 1.0 through a 48 µm aperture vs the datasheet
//      (+-15%, five stocks);
//   2. skewness of the density distribution flips sign between low and high
//      coverage (binomial counting statistics; filtered Gaussian noise has
//      none), plus the same measurement on the legacy filtered-noise path as
//      the negative control;
//   3. radially averaged power spectrum: boolean rolloff, no octave banding,
//      again with the legacy path as the negative control;
//   4. seed stability: same seed bit-identical, different seed decorrelated
//      with matching statistics;
//   5. preview/export consistency: the same film measured through the same
//      physical aperture at three resolutions, across a 2x downsample, and
//      across the Monte-Carlo/analytic boundary;
//   6. automatic halation strength from measured specular content;
//   7. added cost per frame at 2560 px preview.

export {}; // module context for top-level await

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

type GpuModule = typeof import('./index');
type FilmModule = typeof import('../film/index');
type TypesModule = typeof import('../types');
type ColorModule = typeof import('./colormath');
type EditState = TypesModule['DEFAULT_EDIT_STATE'];
type FilmRuntimeExt = ReturnType<FilmModule['buildFilmRuntime']>;

interface Check { name: string; ok: boolean; detail: string }
interface PageOut { checks: Check[]; lines: string[] }

// ---------------------------------------------------------------------------
// Page side
// ---------------------------------------------------------------------------

async function runPage(): Promise<PageOut> {
  const gpu = (await import('./index')) as GpuModule;
  const film = (await import('../film/index')) as FilmModule;
  const types = (await import('../types')) as TypesModule;
  const color = (await import('./colormath')) as ColorModule;
  const { createPipeline } = gpu;
  const { buildFilmRuntime, getStock, CLUMP_NOISE_SIGMA } = film;
  const { DEFAULT_EDIT_STATE } = types;

  const checks: Check[] = [];
  const lines: string[] = [];
  const check = (name: string, ok: boolean, detail = ''): void => {
    checks.push({ name, ok, detail });
  };
  const say = (s: string): void => { lines.push(s); };

  const LN10 = Math.LN10;
  const FRAME_UM = 36000; // 35mm long edge
  const APERTURE_UM = 48; // Kodak rms granularity aperture

  // ---- small numeric helpers ---------------------------------------------

  const srgbDec = (x: number): number =>
    x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);

  function mat3Inverse(m: ArrayLike<number>): Float64Array {
    const a = m[0], b = m[1], c = m[2];
    const d = m[3], e = m[4], f = m[5];
    const g = m[6], h = m[7], i = m[8];
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    const det = a * A + b * B + c * C;
    const inv = new Float64Array(9);
    inv[0] = A / det;
    inv[1] = -(b * i - c * h) / det;
    inv[2] = (b * f - c * e) / det;
    inv[3] = B / det;
    inv[4] = (a * i - c * g) / det;
    inv[5] = -(a * f - c * d) / det;
    inv[6] = C / det;
    inv[7] = -(a * h - b * g) / det;
    inv[8] = (a * e - b * d) / det;
    return inv;
  }

  const mean = (v: Float64Array): number => {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i];
    return s / v.length;
  };
  const moments = (v: Float64Array): { mean: number; sd: number; skew: number } => {
    const m = mean(v);
    let m2 = 0;
    let m3 = 0;
    for (let i = 0; i < v.length; i++) {
      const d = v[i] - m;
      m2 += d * d;
      m3 += d * d * d;
    }
    m2 /= v.length;
    m3 /= v.length;
    return { mean: m, sd: Math.sqrt(m2), skew: m2 > 0 ? m3 / Math.pow(m2, 1.5) : 0 };
  };

  // ---- pipeline + density recovery ---------------------------------------

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const pipe = createPipeline(canvas);
  const CSC_INV = mat3Inverse(color.rec2020ToSrgbMatrix());

  function baseState(patch: Partial<EditState> = {}): EditState {
    const s = structuredClone(DEFAULT_EDIT_STATE);
    // Halation off and geometry neutral: this measures grain, nothing else.
    s.halation = 0;
    return { ...s, ...patch };
  }

  function runtimeFor(
    stockId: string, state: EditState, declaredLongPx: number,
  ): FilmRuntimeExt {
    const stock = getStock(stockId);
    if (!stock) throw new Error(`unknown stock ${stockId}`);
    return buildFilmRuntime(
      stock, state, declaredLongPx, Math.round(declaredLongPx * 2 / 3));
  }

  /** Cell spacing on film (µm) implied by a runtime built at declaredLongPx. */
  const cellUmOf = (rt: FilmRuntimeExt, declaredLongPx: number): number =>
    (rt.grainSizePx / declaredLongPx) * FRAME_UM;

  /** Flat linear-Rec.2020 source patch. */
  function flatSource(w: number, h: number, v: number): {
    pixels: Float32Array; width: number; height: number;
  } {
    const px = new Float32Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      px[i * 4] = v;
      px[i * 4 + 1] = v;
      px[i * 4 + 2] = v;
      px[i * 4 + 3] = 1;
    }
    return { pixels: px, width: w, height: h };
  }

  /** Scene linear value that lands the green record at density `dAbove`. */
  function exposureForDensity(rt: FilmRuntimeExt, dAbove: number): number {
    const lam = rt.grain.lambdaLut;
    const target = dAbove * LN10;
    let best = 0;
    let bestErr = Infinity;
    for (let i = 0; i < 256; i++) {
      const err = Math.abs(lam[i * 3 + 1] - target);
      if (err < bestErr) { bestErr = err; best = i; }
    }
    const logE = -4 + (8 * best) / 255;
    return 0.18 * Math.pow(10, logE);
  }

  /** Invert a monotone channel of the film LUT: positive -> index t in 0..1. */
  function lutIndexFor(lut: Float32Array, ch: number, pos: number): number {
    const at = (i: number): number => lut[i * 3 + ch];
    const asc = at(255) >= at(0);
    let lo = 0;
    let hi = 255;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      const v = at(mid);
      if (asc ? v <= pos : v >= pos) lo = mid; else hi = mid;
    }
    const a = at(lo);
    const b = at(hi);
    const f = b === a ? 0 : (pos - a) / (b - a);
    return (lo + Math.min(Math.max(f, -1), 2)) / 255;
  }

  function lambdaAt(rt: FilmRuntimeExt, ch: number, t: number): number {
    const x = Math.min(Math.max(t, 0), 1) * 255;
    const i0 = Math.floor(x);
    const i1 = Math.min(i0 + 1, 255);
    const fr = x - i0;
    const lam = rt.grain.lambdaLut;
    return lam[i0 * 3 + ch] * (1 - fr) + lam[i1 * 3 + ch] * fr;
  }

  interface Field { d: Float64Array; w: number; h: number; clipped: number }

  /**
   * Render a flat patch and walk every pixel back to the density of the
   * requested record. `ch` 0/1/2 = red/green/blue record.
   */
  function densityField(
    rt: FilmRuntimeExt, state: EditState, sceneValue: number,
    w: number, h: number, ch = 1, recover: FilmRuntimeExt = rt,
  ): Field {
    const out = pipe.exportRender(
      flatSource(w, h, sceneValue), state, rt, { bitDepth: 16 });
    const data = out.data as Uint16Array;
    const dye = mat3Inverse(recover.dyeMatrix);
    const bt = recover.baseTint;
    const d = new Float64Array(out.width * out.height);
    let clipped = 0;
    const lin = [0, 0, 0];
    const rec = [0, 0, 0];
    const pos = [0, 0, 0];
    for (let i = 0; i < d.length; i++) {
      for (let c = 0; c < 3; c++) {
        const raw = data[i * 4 + c];
        // Clipped = the display range actually saturated, or a value so dark
        // that 16-bit quantization would be a large fraction of it.
        if (raw <= 3 || raw >= 65532) clipped++;
        lin[c] = srgbDec(raw / 65535);
      }
      for (let c = 0; c < 3; c++) {
        rec[c] = CSC_INV[c * 3] * lin[0] + CSC_INV[c * 3 + 1] * lin[1]
          + CSC_INV[c * 3 + 2] * lin[2];
      }
      for (let c = 0; c < 3; c++) rec[c] /= bt[c];
      // The dye matrix mixes DENSITIES (the shader applies pos^M), so undoing
      // it means applying the inverse matrix to the logs, not to the linears.
      for (let c = 0; c < 3; c++) rec[c] = Math.log(Math.max(rec[c], 1e-8));
      for (let c = 0; c < 3; c++) {
        pos[c] = Math.exp(
          dye[c * 3] * rec[0] + dye[c * 3 + 1] * rec[1] + dye[c * 3 + 2] * rec[2]);
      }
      const t = lutIndexFor(recover.lut, ch, pos[ch]);
      // A pixel sitting on the first or last LUT index has had its density
      // excursion clamped by the end of the characteristic curve, which
      // truncates a tail; treat it like a clipped pixel.
      if (t <= 0.5 / 255 || t >= 254.5 / 255) clipped++;
      d[i] = lambdaAt(recover, ch, t) / LN10;
    }
    return { d, w: out.width, h: out.height, clipped };
  }

  /** Mean density over non-overlapping circular apertures of `diaPx`. */
  function apertureSigma(f: Field, diaPx: number): {
    sd: number; mean: number; skew: number; n: number;
  } {
    const r = diaPx / 2;
    const step = Math.max(1, Math.round(diaPx));
    const offs: number[] = [];
    const ri = Math.ceil(r);
    for (let dy = -ri; dy <= ri; dy++) {
      for (let dx = -ri; dx <= ri; dx++) {
        if (dx * dx + dy * dy <= r * r) offs.push(dy * f.w + dx);
      }
    }
    const vals: number[] = [];
    for (let y = ri; y + ri < f.h; y += step) {
      for (let x = ri; x + ri < f.w; x += step) {
        const base = y * f.w + x;
        let s = 0;
        for (let k = 0; k < offs.length; k++) s += f.d[base + offs[k]];
        vals.push(s / offs.length);
      }
    }
    const v = Float64Array.from(vals);
    const m = moments(v);
    return { sd: m.sd, mean: m.mean, skew: m.skew, n: v.length };
  }

  /** Box-downsample a density field by an integer factor. */
  function downsample(f: Field, k: number): Field {
    const w = Math.floor(f.w / k);
    const h = Math.floor(f.h / k);
    const d = new Float64Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let j = 0; j < k; j++) {
          for (let i = 0; i < k; i++) s += f.d[(y * k + j) * f.w + x * k + i];
        }
        d[y * w + x] = s / (k * k);
      }
    }
    return { d, w, h, clipped: f.clipped };
  }

  // A negative is measured THROUGH the print, and the printable window is only
  // about +-0.45 density around mid grey (a print with more range than that
  // would be unprintable film). At full grain amount the per-pixel excursions
  // at D = 1.0 run past that window, and a clipped pixel cannot be walked back
  // to a density. So the field is rendered at a reduced grain amount and the
  // measured sigma divided by it — the density perturbation is proportional to
  // grainAmount by construction, which the linearity check below verifies
  // against the rendered pipeline rather than assuming it.
  const MEASURE_AMOUNT = 0.35;

  interface SigmaOut { sd: number; mean: number; skew: number; n: number; clipped: number }
  function sigmaAt(
    rt: FilmRuntimeExt, state: EditState, dTarget: number, side: number,
    apertureP: number, amount = MEASURE_AMOUNT, ch = 1,
  ): SigmaOut {
    const scaled = { ...rt, grainAmount: rt.grainAmount * amount } as FilmRuntimeExt;
    const f = densityField(
      scaled, state, exposureForDensity(rt, dTarget), side, side, ch, rt);
    const a = apertureSigma(f, apertureP);
    return {
      sd: a.sd / amount, mean: a.mean, skew: a.skew, n: a.n, clipped: f.clipped,
    };
  }

  // ---- 1. rms granularity at D = 1.0, 48 µm aperture ----------------------
  // Declared long edge 6000 px on a 36 mm frame = 6 µm per pixel, so the
  // datasheet's 48 µm aperture is exactly 8 px across.
  const DECL = 6000;
  const APX = (APERTURE_UM / FRAME_UM) * DECL; // 8 px
  const RMS_STOCKS = [
    'kodak-tri-x-400', 'fuji-velvia-50', 'fuji-acros-100',
    'kodak-portra-400', 'kodak-ektar-100',
  ];
  say('1. rms granularity at D=1.0 through a 48 µm aperture (8 px here)');
  say('   stock                 datasheet  measured   ratio   cell µm  cell px  apertures');
  for (const id of RMS_STOCKS) {
    const stock = getStock(id)!;
    const state = baseState({ filmStockId: id });
    const rt = runtimeFor(id, state, DECL);
    const a = sigmaAt(rt, state, 1.0, 1024, APX);
    const target = stock.grainRms / 1000;
    const ratio = a.sd / target;
    const cellUm = cellUmOf(rt, DECL);
    say(`   ${id.padEnd(22)}${target.toFixed(4)}    ${a.sd.toFixed(4)}   `
      + `${ratio.toFixed(3)}   ${cellUm.toFixed(3)}   ${rt.grainSizePx.toFixed(3)}    ${a.n}`);
    check(`rms granularity: ${id} within +-15% of datasheet ${stock.grainRms}`,
      ratio > 0.85 && ratio < 1.15 && a.clipped === 0,
      `measured ${(a.sd * 1000).toFixed(2)} vs ${stock.grainRms}, `
      + `ratio ${ratio.toFixed(3)}, mean D ${a.mean.toFixed(3)}, clipped ${a.clipped}`);
  }
  {
    // The extrapolation the measurement above rests on: sigma must be linear
    // in grainAmount over the range used.
    const id = 'kodak-tri-x-400';
    const state = baseState({ filmStockId: id });
    const rt = runtimeFor(id, state, DECL);
    const s1 = sigmaAt(rt, state, 1.0, 512, APX, 0.175);
    const s2 = sigmaAt(rt, state, 1.0, 512, APX, 0.35);
    const s3 = sigmaAt(rt, state, 1.0, 512, APX, 0.7);
    say(`   linearity in grainAmount (sigma / amount): ${s1.sd.toFixed(4)} `
      + `${s2.sd.toFixed(4)} ${s3.sd.toFixed(4)} at 0.175 / 0.35 / 0.70`);
    const spread = Math.max(s1.sd, s2.sd, s3.sd) / Math.min(s1.sd, s2.sd, s3.sd);
    check('grain amplitude is linear in grainAmount (<6% over a 4x range)',
      spread < 1.06, `spread ${spread.toFixed(3)}`);
  }

  // ---- 2. skewness sign flip ----------------------------------------------
  // Development is Bernoulli per grain, so the grain count in an aperture is
  // binomial and its third cumulant carries a factor (1 - 2p): positively
  // skewed density below half development, negatively skewed above. p = D /
  // kappa. Measured per pixel at a magnification where one lattice cell is one
  // pixel — the counting statistics are strongest there and have not yet been
  // washed out by the central limit theorem (the aperture dependence is
  // reported below).
  //
  // A reversal stock is used because its printable density range covers both
  // sides of p = 0.5: a negative is seen through a print, whose usable window
  // is about +-0.45 D around mid grey, which for every stock in the set sits
  // below half development. That is itself a prediction of the model — printed
  // negative grain is positively skewed throughout.
  say('');
  say('2. skewness of the per-pixel density distribution vs development p');
  say('   stock              p     D      skew      3 s.e.   n');
  // Small amplitude so that neither clear film, Dmax, nor the display range
  // truncates a tail — a truncated tail would fake the sign being measured.
  const SKEW_AMOUNT = 0.05;
  const SKEW_P = [0.3, 0.5, 0.75, 0.85];
  const SKEW_STOCKS = ['fuji-velvia-50', 'fuji-provia-100f'];
  for (const id of SKEW_STOCKS) {
    const probe = runtimeFor(id, baseState({ filmStockId: id }), DECL);
    const cellUm = cellUmOf(probe, DECL);
    const decl = Math.round(FRAME_UM / cellUm); // one cell per pixel
    const state = baseState({ filmStockId: id });
    const rt = runtimeFor(id, state, decl);
    const kappa = rt.grain.kappa;
    const skews: number[] = [];
    let clip = 0;
    let se3 = 0;
    for (const p of SKEW_P) {
      // Amplitude sized so 4.5 sigma of the model's per-pixel density
      // fluctuation still fits between clear film and Dmax; the guard in
      // densityField fails the check if anything is truncated anyway.
      const D = p * kappa;
      const sigModel = rt.grainSizePx
        * Math.sqrt(Math.max(kappa * rt.grain.areaShape * D - D * D, 1e-6));
      const head = Math.min(D, kappa / 1.06 - D);
      const amount = Math.min(SKEW_AMOUNT, head / (4.5 * sigModel));
      const a = sigmaAt(rt, state, D, 768, 1, amount);
      skews.push(a.skew);
      clip += a.clipped;
      se3 = 3 * Math.sqrt(6 / a.n);
      say(`   ${id.padEnd(18)}${p.toFixed(2)}  ${(p * kappa).toFixed(2)}  `
        + `${a.skew >= 0 ? '+' : ''}${a.skew.toFixed(3)}   ${se3.toFixed(3)}   ${a.n}`);
    }
    check(`skewness: ${id} positive at low coverage (p=0.30)`,
      skews[0] > se3 && clip === 0,
      `skew ${skews[0].toFixed(3)} vs 3 s.e. ${se3.toFixed(3)}, clipped ${clip}`);
    check(`skewness: ${id} negative at high coverage (p=0.85)`,
      skews[3] < -se3 && clip === 0,
      `skew ${skews[3].toFixed(3)} vs 3 s.e. ${se3.toFixed(3)}, clipped ${clip}`);
    check(`skewness: ${id} decreases monotonically with coverage`,
      skews[0] > skews[1] && skews[1] > skews[2] && skews[2] > skews[3],
      `${skews.map((v) => v.toFixed(3)).join(' -> ')}`);
  }
  // Aperture dependence, reported for context: the flip is a property of the
  // grain counting statistics, so it is strongest when the aperture is
  // comparable to a grain and fades as the aperture averages many of them.
  {
    const id = 'fuji-provia-100f';
    const probe = runtimeFor(id, baseState({ filmStockId: id }), DECL);
    const decl = Math.round(FRAME_UM / cellUmOf(probe, DECL));
    const state = baseState({ filmStockId: id });
    const rt = runtimeFor(id, state, decl);
    const row: string[] = [];
    for (const ap of [1, 2, 4, 8]) {
      const a = sigmaAt(rt, state, 0.85 * rt.grain.kappa, 768, ap, 0.02);
      row.push(`${ap}px:${a.skew.toFixed(3)}`);
    }
    say(`   aperture dependence at p=0.85 (${id}): ${row.join('  ')}`);
  }

  // Negative control: the legacy filtered-noise grain, same measurement.
  // Symmetric noise added in the positive domain cannot produce the flip.
  {
    const id = 'fuji-velvia-50';
    const probe = runtimeFor(id, baseState({ filmStockId: id }), DECL);
    const decl = Math.round(FRAME_UM / cellUmOf(probe, DECL));
    const state = baseState({ filmStockId: id });
    const rt = runtimeFor(id, state, decl);
    const legacy = legacyRuntime(rt);
    const kappa = rt.grain.kappa;
    const out: number[] = [];
    for (const p of [SKEW_P[0], SKEW_P[3]]) {
      const scaled = { ...legacy, grainAmount: SKEW_AMOUNT } as FilmRuntimeExt;
      const f = densityField(
        scaled, state, exposureForDensity(rt, p * kappa), 768, 768, 1, rt);
      out.push(apertureSigma(f, 1).skew);
    }
    say(`   legacy filtered noise      ${out[0].toFixed(3)} / ${out[1].toFixed(3)}`
      + '  (control: no sign flip expected)');
    check('skewness: legacy filtered-noise control does NOT flip sign',
      !(out[0] > 0.01 && out[1] < -0.01),
      `low ${out[0].toFixed(3)} high ${out[1].toFixed(3)}`);
  }

  /** Same film with the boolean-grain extension stripped (legacy path). */
  function legacyRuntime(rt: FilmRuntimeExt): FilmRuntimeExt {
    const copy = { ...rt } as unknown as Record<string, unknown>;
    delete copy.grain;
    return copy as unknown as FilmRuntimeExt;
  }

  // ---- 3. radially averaged power spectrum --------------------------------
  say('');
  say('3. radially averaged power spectrum of the density field (256x256)');
  {
    const id = 'kodak-tri-x-400';
    const state = baseState({ filmStockId: id });
    const rt = runtimeFor(id, state, DECL);
    const v = exposureForDensity(rt, 1.0);
    const f = densityField(rt, state, v, 256, 256, 1);
    const psd = radialPsd(f);
    const legacy = densityField(legacyRuntime(rt), state, v, 256, 256, 1, rt);
    const psdLegacy = radialPsd(legacy);
    const rip = ripple(psd);
    const ripL = ripple(psdLegacy);
    const roll = psd.p[2] / psd.p[psd.p.length - 1];
    say(`   boolean: ripple ${rip.toFixed(2)} dB, low/high power ratio ${roll.toFixed(2)}`);
    say(`   legacy : ripple ${ripL.toFixed(2)} dB`);
    say('   bins (cyc/px -> dB): '
      + psd.f.map((fr, i) => `${fr.toFixed(2)}:${(10 * Math.log10(psd.p[i])).toFixed(1)}`)
        .filter((_, i) => i % 4 === 0).join(' '));
    check('spectrum: boolean model has no octave banding (ripple < 1.5 dB)',
      rip < 1.5, `${rip.toFixed(2)} dB (legacy filtered noise: ${ripL.toFixed(2)} dB)`);
    check('spectrum: the ripple metric discriminates (legacy is worse)',
      ripL > rip, `legacy ${ripL.toFixed(2)} dB vs boolean ${rip.toFixed(2)} dB`);
    check('spectrum: low frequencies carry more power (boolean rolloff)',
      roll > 1.2, `P(low)/P(nyquist) ${roll.toFixed(2)}`);
  }

  /** Radially averaged power spectrum of a square field (side must be 2^n). */
  function radialPsd(f: Field): { f: number[]; p: number[] } {
    const n = Math.min(f.w, f.h);
    const re = new Float64Array(n * n);
    const im = new Float64Array(n * n);
    const m = mean(f.d);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) re[y * n + x] = f.d[y * f.w + x] - m;
    }
    fft2(re, im, n);
    const bins = Math.floor(n / 2);
    const sum = new Float64Array(bins);
    const cnt = new Float64Array(bins);
    for (let y = 0; y < n; y++) {
      const fy = y <= n / 2 ? y : y - n;
      for (let x = 0; x < n; x++) {
        const fx = x <= n / 2 ? x : x - n;
        const r = Math.round(Math.hypot(fx, fy));
        if (r < 1 || r >= bins) continue;
        const i = y * n + x;
        sum[r] += re[i] * re[i] + im[i] * im[i];
        cnt[r]++;
      }
    }
    const fr: number[] = [];
    const p: number[] = [];
    for (let r = 1; r < bins; r++) {
      if (cnt[r] === 0) continue;
      fr.push(r / n);
      p.push(sum[r] / cnt[r]);
    }
    return { f: fr, p };
  }

  /** Max deviation (dB) of the radial PSD from its own 7-bin moving average. */
  function ripple(psd: { f: number[]; p: number[] }): number {
    const db = psd.p.map((v) => 10 * Math.log10(Math.max(v, 1e-300)));
    let worst = 0;
    for (let i = 3; i < db.length - 3; i++) {
      let s = 0;
      for (let k = -3; k <= 3; k++) s += db[i + k];
      worst = Math.max(worst, Math.abs(db[i] - s / 7));
    }
    return worst;
  }

  function fft2(re: Float64Array, im: Float64Array, n: number): void {
    const rr = new Float64Array(n);
    const ii = new Float64Array(n);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) { rr[x] = re[y * n + x]; ii[x] = im[y * n + x]; }
      fft1(rr, ii, n);
      for (let x = 0; x < n; x++) { re[y * n + x] = rr[x]; im[y * n + x] = ii[x]; }
    }
    for (let x = 0; x < n; x++) {
      for (let y = 0; y < n; y++) { rr[y] = re[y * n + x]; ii[y] = im[y * n + x]; }
      fft1(rr, ii, n);
      for (let y = 0; y < n; y++) { re[y * n + x] = rr[y]; im[y * n + x] = ii[y]; }
    }
  }

  function fft1(re: Float64Array, im: Float64Array, n: number): void {
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const wr = Math.cos(ang);
      const wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1;
        let ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const ur = re[i + k];
          const ui = im[i + k];
          const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
          const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
          re[i + k] = ur + vr;
          im[i + k] = ui + vi;
          re[i + k + len / 2] = ur - vr;
          im[i + k + len / 2] = ui - vi;
          const nr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = nr;
        }
      }
    }
  }

  // ---- 4. seed stability ---------------------------------------------------
  say('');
  say('4. seed stability');
  {
    const id = 'kodak-portra-400';
    const stateA = baseState({ filmStockId: id, grainSeed: 12345 });
    const stateB = baseState({ filmStockId: id, grainSeed: 12345 });
    const stateC = baseState({ filmStockId: id, grainSeed: 999 });
    const rtA = runtimeFor(id, stateA, DECL);
    const rtB = runtimeFor(id, stateB, DECL);
    const rtC = runtimeFor(id, stateC, DECL);
    const v = exposureForDensity(rtA, 1.0);
    const src = flatSource(256, 256, v);
    const a = pipe.exportRender(src, stateA, rtA, { bitDepth: 16 }).data as Uint16Array;
    const b = pipe.exportRender(src, stateB, rtB, { bitDepth: 16 }).data as Uint16Array;
    const c = pipe.exportRender(src, stateC, rtC, { bitDepth: 16 }).data as Uint16Array;
    let same = true;
    for (let i = 0; i < a.length && same; i++) same = a[i] === b[i];
    let diff = 0;
    for (let i = 0; i < a.length; i += 4) if (a[i + 1] !== c[i + 1]) diff++;
    const fa = densityField(rtA, stateA, v, 256, 256, 1);
    const fc = densityField(rtC, stateC, v, 256, 256, 1);
    const sa = moments(fa.d);
    const sc = moments(fc.d);
    say(`   same seed identical: ${same}; different seed differs on `
      + `${((100 * diff) / (a.length / 4)).toFixed(1)}% of pixels`);
    say(`   per-pixel sigma_D: seed 12345 ${sa.sd.toFixed(4)}, seed 999 ${sc.sd.toFixed(4)}`);
    check('seed: identical seed renders bit-identically', same, '');
    check('seed: a different seed changes the realization',
      diff > 0.9 * (a.length / 4), `${diff} of ${a.length / 4} pixels differ`);
    check('seed: statistics are seed-independent',
      Math.abs(sa.sd / sc.sd - 1) < 0.05,
      `sigma ${sa.sd.toFixed(4)} vs ${sc.sd.toFixed(4)}`);
  }

  // ---- 5. preview / export consistency ------------------------------------
  say('');
  say('5. preview vs export: same film, same physical aperture, three scales');
  {
    const id = 'kodak-tri-x-400';
    const target = getStock(id)!.grainRms / 1000;
    const sds: number[] = [];
    for (const decl of [3000, 6000, 12000]) {
      const state = baseState({ filmStockId: id });
      const rt = runtimeFor(id, state, decl);
      const apx = (APERTURE_UM / FRAME_UM) * decl;
      const side = Math.min(1024, Math.round(64 * apx));
      const a = sigmaAt(rt, state, 1.0, side, apx);
      sds.push(a.sd);
      say(`   declared ${String(decl).padStart(5)} px  cell ${rt.grainSizePx.toFixed(3)} px  `
        + `aperture ${apx.toFixed(1)} px  sigma ${a.sd.toFixed(4)}  (n=${a.n})`);
    }
    const spread = Math.max(...sds) / Math.min(...sds);
    check('consistency: 48 µm granularity independent of render scale (<10%)',
      spread < 1.1, `sigma ${sds.map((s) => s.toFixed(4)).join(' / ')}, spread ${spread.toFixed(3)}`);
    check('consistency: all three scales match the datasheet within +-15%',
      sds.every((s) => Math.abs(s / target - 1) < 0.15),
      `${sds.map((s) => (s / target).toFixed(3)).join(' / ')} x datasheet`);

    // Export at 2x then box-downsample must land on the direct 1x render.
    const stateHi = baseState({ filmStockId: id });
    const rtHi = runtimeFor(id, stateHi, 6000);
    const scaledHi = { ...rtHi, grainAmount: MEASURE_AMOUNT } as FilmRuntimeExt;
    const fHi = downsample(densityField(
      scaledHi, stateHi, exposureForDensity(rtHi, 1.0), 1024, 1024, 1, rtHi), 2);
    const stateLo = baseState({ filmStockId: id });
    const rtLo = runtimeFor(id, stateLo, 3000);
    const scaledLo = { ...rtLo, grainAmount: MEASURE_AMOUNT } as FilmRuntimeExt;
    const fLo = densityField(
      scaledLo, stateLo, exposureForDensity(rtLo, 1.0), 512, 512, 1, rtLo);
    const sHi = apertureSigma(fHi, 4).sd / MEASURE_AMOUNT;
    const sLo = apertureSigma(fLo, 4).sd / MEASURE_AMOUNT;
    say(`   2x export downsampled: sigma ${sHi.toFixed(4)} vs direct preview `
      + `${sLo.toFixed(4)} (ratio ${(sHi / sLo).toFixed(3)})`);
    check('consistency: downsampled export matches the direct preview (<12%)',
      Math.abs(sHi / sLo - 1) < 0.12, `ratio ${(sHi / sLo).toFixed(3)}`);
  }

  // Monte-Carlo path vs the analytic large-aperture limit: both must produce
  // the variance the model predicts for the aperture they are measured
  // through, or preview (analytic) and 1:1 crop (Monte-Carlo) would disagree.
  say('   Monte-Carlo vs analytic regime, measured against the model prediction:');
  {
    const id = 'kodak-tri-x-400';
    const probe = runtimeFor(id, baseState({ filmStockId: id }), DECL);
    const cellUm = cellUmOf(probe, DECL);
    for (const cellPx of [0.15, 1.0]) {
      const decl = Math.round((cellPx * FRAME_UM) / cellUm);
      const state = baseState({ filmStockId: id });
      const rt = runtimeFor(id, state, decl);
      const g = rt.grain;
      const D = 1.0;
      const apx = 8;
      // Per-pixel sigma grows with the cell size, so the amplitude used for
      // the measurement has to shrink with it to stay inside the printable
      // window (see the note above test 1).
      const amount = Math.min(MEASURE_AMOUNT, 0.08 / rt.grainSizePx);
      const a = sigmaAt(rt, state, D, 640, apx, amount);
      // Model: counting term over the aperture plus the clump term, both
      // scaled by the aperture area in pixels (pi * r^2).
      const area = Math.PI * (apx / 2) * (apx / 2);
      const clumpPx = g.clumpCells * rt.grainSizePx;
      const varCount = Math.max(g.kappa * g.areaShape * D - D * D, 0)
        * rt.grainSizePx * rt.grainSizePx / area;
      const varClump = g.clumpAmp * g.clumpAmp * D * D
        * Math.min(1, (1.628796 * clumpPx * clumpPx) / area);
      const pred = Math.sqrt(varCount + varClump);
      const ratio = a.sd / pred;
      say(`     cell ${rt.grainSizePx.toFixed(3)} px `
        + `(${rt.grainSizePx >= 0.7 ? 'Monte-Carlo' : 'analytic  '}): measured `
        + `${a.sd.toFixed(4)}  model ${pred.toFixed(4)}  ratio ${ratio.toFixed(3)}`);
      check(`consistency: ${rt.grainSizePx >= 0.7 ? 'Monte-Carlo' : 'analytic'} `
        + `path matches the model variance (+-15%)`,
        ratio > 0.85 && ratio < 1.15, `ratio ${ratio.toFixed(3)}`);
    }
  }

  // ---- 6. automatic halation ----------------------------------------------
  // A frame with one small specular and a frame that is largely blown out get
  // the same stock strength today, which is why halation is criticised as
  // needing per-image tuning. The auto position (the halation control's
  // default) divides the stock strength by the frame's measured specular
  // fraction, normalized to a reference frame, so a given highlight glows
  // about the same amount whatever else is in the frame.
  //
  // The glow is measured as the mean red-minus-blue excess in an annulus
  // OUTSIDE the highlight, at a radius where nothing is clipped (a clipped
  // channel would silently cap the metric and hide the effect).
  say('');
  say('6. automatic halation strength from measured specular content');
  {
    const id = 'cinestill-800t';
    const W = 256;
    const spot = (frac: number): { pixels: Float32Array; width: number; height: number } => {
      const px = new Float32Array(W * W * 4);
      const r = Math.sqrt((frac * W * W) / Math.PI);
      for (let y = 0; y < W; y++) {
        for (let x = 0; x < W; x++) {
          const inSpot = Math.hypot(x - W / 2, y - W / 2) <= r;
          const v = inSpot ? 1.1 : 0.02;
          const o = (y * W + x) * 4;
          px[o] = v; px[o + 1] = v; px[o + 2] = v; px[o + 3] = 1;
        }
      }
      return { pixels: px, width: W, height: W };
    };
    /** Mean red-minus-blue over an annulus, plus a clipped-sample count. */
    const glow = (
      st: EditState, rt: FilmRuntimeExt, src: { pixels: Float32Array; width: number; height: number },
      r0: number, r1: number,
    ): { v: number; clipped: number } => {
      const out = pipe.exportRender(src, st, rt, { bitDepth: 16 });
      const data = out.data as Uint16Array;
      let sum = 0;
      let n = 0;
      let clipped = 0;
      for (let y = 0; y < W; y++) {
        for (let x = 0; x < W; x++) {
          const d = Math.hypot(x - W / 2, y - W / 2);
          if (d < r0 || d > r1) continue;
          const i = (y * W + x) * 4;
          if (data[i] >= 65500 || data[i + 2] >= 65500) clipped++;
          sum += data[i] - data[i + 2];
          n++;
        }
      }
      return { v: n ? sum / n : 0, clipped };
    };
    const SMALL = 0.01;
    const LARGE = 0.35;
    const rS = Math.sqrt((SMALL * W * W) / Math.PI);
    const rL = Math.sqrt((LARGE * W * W) / Math.PI);
    const small = spot(SMALL);
    const large = spot(LARGE);
    // v0.7: the film module engages the frame-adapted baseline for EVERY
    // non-zero halation value (`halationAuto: state.halation > 0`), because
    // keying it on an exact slider position put a 2.5x discontinuity one step
    // away from the default. The old A/B — halation 1 (auto) against 0.999
    // (fixed) — can therefore no longer be constructed from the control, and
    // the control group is built directly instead: the same runtime with
    // `halationAuto` cleared, which is exactly what the gpu module reads.
    // The claim under test is unchanged and no bound was weakened.
    const measure = (frac: number, halation: number, auto = true): {
      local: number; total: number; clipped: number;
    } => {
      const st = baseState({ filmStockId: id, halation, grainAmount: 0 });
      const built = runtimeFor(id, st, DECL);
      const rt: FilmRuntimeExt = auto ? built : { ...built, halationAuto: false };
      const src = frac === SMALL ? small : large;
      const r0 = frac === SMALL ? rS + 4 : rL + 4;
      const g = glow(st, rt, src, r0, r0 + 16);
      // Total halation energy in the frame: the red-minus-blue excess over
      // the whole frame against the same render with halation off. This is
      // the quantity the auto rule normalizes (it is proportional to
      // strength x specular content) and the one that makes a frame look
      // washed when a stock's fixed strength meets a blown-out photograph.
      const off = baseState({ filmStockId: id, halation: 0, grainAmount: 0 });
      const rtOff = runtimeFor(id, off, DECL);
      const total = glow(st, rt, src, 0, W).v - glow(off, rtOff, src, 0, W).v;
      return { local: g.v, total, clipped: g.clipped };
    };
    // Both groups run at the SAME nominal strength (halation 1); the control
    // differs only in having the frame adaptation switched off, which is the
    // one variable under test. Before v0.7 the control was halation 0.999 —
    // that no longer works, see the note above.
    const aS = measure(SMALL, 1);
    const aL = measure(LARGE, 1);
    const fS = measure(SMALL, 1, false);
    const fL = measure(LARGE, 1, false);
    const onState = baseState({ filmStockId: id, halation: 1 });
    const offState = baseState({ filmStockId: id, halation: 0 });
    say(`   local glow just outside the highlight:`);
    say(`     auto  sparse ${aS.local.toFixed(0)}  blown ${aL.local.toFixed(0)}`);
    say(`     fixed sparse ${fS.local.toFixed(0)}  blown ${fL.local.toFixed(0)}`);
    say(`   total halation energy in the frame (what the rule normalizes):`);
    say(`     auto  sparse ${aS.total.toFixed(0)}  blown ${aL.total.toFixed(0)}  `
      + `spread ${(aL.total / Math.max(aS.total, 1)).toFixed(1)}x`);
    say(`     fixed sparse ${fS.total.toFixed(0)}  blown ${fL.total.toFixed(0)}  `
      + `spread ${(fL.total / Math.max(fS.total, 1)).toFixed(1)}x`);
    say(`   clipped samples in the local annulus: `
      + `${aS.clipped + aL.clipped + fS.clipped + fL.clipped}`);
    check('halation auto: engaged whenever halation is on, and only then',
      runtimeFor(id, onState, DECL).halationAuto === true
      && runtimeFor(id, offState, DECL).halationAuto === false, '');
    check('halation auto: measurement annulus is unclipped',
      aS.clipped + aL.clipped + fS.clipped + fL.clipped === 0, '');
    check('halation auto: boosts a frame with sparse speculars',
      aS.local > fS.local * 1.3, `auto ${aS.local.toFixed(0)} vs fixed ${fS.local.toFixed(0)}`);
    check('halation auto: pulls back a frame that is mostly blown',
      aL.local < fL.local * 0.8, `auto ${aL.local.toFixed(0)} vs fixed ${fL.local.toFixed(0)}`);
    const rAuto = aL.total / Math.max(aS.total, 1e-6);
    const rFixed = fL.total / Math.max(fS.total, 1e-6);
    check('halation auto: narrows the frame-to-frame spread of halation energy',
      rAuto < rFixed / 2,
      `auto ${rAuto.toFixed(1)}x vs fixed ${rFixed.toFixed(1)}x across a 35x `
      + 'difference in specular area');
  }

  // ---- 7. cost per frame ---------------------------------------------------
  // The interactive path, measured the way the user experiences it: one
  // preview-sized source uploaded once, then render() per frame with a
  // histogram readback to force the GPU to finish (the same readback in every
  // variant, so the differences are the develop pass). docs/product.md sets
  // the budget at one frame (16 ms) for slider-to-pixel at 2560 px.
  say('');
  say('7. cost per frame at 2560 px preview (render + histogram readback)');
  {
    const id = 'kodak-portra-400';
    const W = 2560;
    const H = 1707;
    const state = baseState({ filmStockId: id });
    const rt = runtimeFor(id, state, W);
    const src = flatSource(W, H, 0.18);
    pipe.setSource(src.pixels, W, H);
    pipe.resize(W, H, 1);
    const view = { zoom: 1, panX: 0, panY: 0 };
    // Monte-Carlo regime: the lattice reaches a pixel only at extreme
    // magnification (a 1:1 view of a scan far finer than 35 mm film resolves),
    // so declare the resolution that puts it there and time the same frame.
    const mcDecl = Math.round(FRAME_UM / cellUmOf(rt, W));
    const variants: { name: string; film: FilmRuntimeExt | null; reps: number }[] = [
      { name: 'noFilm', film: null, reps: 8 },
      { name: 'noGrain', film: { ...rt, grainAmount: 0 } as FilmRuntimeExt, reps: 8 },
      { name: 'boolean', film: rt, reps: 8 },
      { name: 'legacy', film: legacyRuntime(rt), reps: 8 },
      { name: 'mc', film: runtimeFor(id, state, mcDecl), reps: 2 },
    ];
    const best = new Map<string, number>();
    const samples = new Map<string, number[]>();
    // Interleaved A/B/A/B passes: a software rasterizer drifts by tens of
    // percent over a run, and interleaving keeps that drift out of the
    // comparison between variants. Every round's timing is kept, not only the
    // minimum: the marginal cost of grain is a DIFFERENCE between two
    // variants, and a minimum taken independently per variant pairs the
    // luckiest round of one with the luckiest round of the other. On a
    // contended machine that turned a 3 % measurement into 28 % about one run
    // in three. Paired per-round differences cancel the drift they share.
    for (const v of variants) { pipe.render(state, v.film, view); pipe.readHistogram(); }
    for (let i = 0; i < 8; i++) {
      for (const v of variants) {
        if (i >= v.reps) continue;
        const t0 = performance.now();
        pipe.render(state, v.film, view);
        pipe.readHistogram();
        const dt = performance.now() - t0;
        best.set(v.name, Math.min(best.get(v.name) ?? Infinity, dt));
        const list = samples.get(v.name) ?? [];
        list.push(dt);
        samples.set(v.name, list);
      }
    }
    /** Median of the per-round (a - b) differences, over the rounds both ran. */
    const pairedCost = (a: string, b: string): number => {
      const xs = samples.get(a) ?? [];
      const ys = samples.get(b) ?? [];
      const d: number[] = [];
      for (let i = 0; i < Math.min(xs.length, ys.length); i++) d.push(xs[i] - ys[i]);
      if (d.length === 0) return 0;
      d.sort((p, q) => p - q);
      const m = d.length >> 1;
      return d.length % 2 ? d[m] : (d[m - 1] + d[m]) / 2;
    };
    const medianOf = (name: string): number => {
      const xs = [...(samples.get(name) ?? [])].sort((p, q) => p - q);
      if (xs.length === 0) return 0;
      const m = xs.length >> 1;
      return xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2;
    };
    const noFilm = best.get('noFilm')!;
    const noGrain = best.get('noGrain')!;
    const boolean = best.get('boolean')!;
    const legacy = best.get('legacy')!;
    const mc = best.get('mc')!;
    const mcRt = variants[4].film!;
    say(`   no film                       ${noFilm.toFixed(1)} ms`);
    say(`   film block, grain off         ${noGrain.toFixed(1)} ms`);
    say(`   boolean grain (analytic)      ${boolean.toFixed(1)} ms  `
      + `(+${(boolean - noGrain).toFixed(1)} ms for grain)`);
    say(`   legacy filtered noise         ${legacy.toFixed(1)} ms  `
      + `(+${(legacy - noGrain).toFixed(1)} ms for grain)`);
    say(`   boolean grain (Monte-Carlo, cell ${mcRt.grainSizePx.toFixed(2)} px) `
      + `${mc.toFixed(1)} ms  (+${(mc - noGrain).toFixed(1)} ms for grain)`);
    // Absolute milliseconds only mean something on a real GPU; a software
    // rasterizer is ~100x slower and its frame is dominated by fill rate. So
    // the budget check (docs/product.md: one frame, 16 ms, slider-to-pixel at
    // 2560 px) applies when the run is on hardware, and a scale-free bound —
    // grain must not dominate the frame — applies when it is not.
    const software = noFilm > 20;
    say(`   renderer classified as ${software ? 'software (budget check relaxed)'
      : 'hardware (16 ms frame budget enforced)'}`);
    if (software) {
      const grainCost = pairedCost('boolean', 'noGrain');
      const frame = medianOf('boolean');
      const legacyCost = pairedCost('legacy', 'noGrain');
      check('performance: grain does not dominate the frame (software rasterizer)',
        grainCost / frame < 0.25,
        `grain is ${(100 * grainCost / frame).toFixed(0)}% of a ${frame.toFixed(0)} ms `
        + `software frame (median of ${variants[2].reps} paired rounds, `
        + `+${grainCost.toFixed(1)} ms); legacy noise was +${legacyCost.toFixed(1)} ms`);
    } else {
      check('performance: 2560 px preview frame stays inside the 16 ms budget '
        + 'with boolean grain on',
        boolean < 16,
        `${boolean.toFixed(1)} ms total, grain +${(boolean - noGrain).toFixed(1)} ms `
        + `(legacy noise +${(legacy - noGrain).toFixed(1)} ms)`);
    }
  }

  say('');
  say(`clump-field normalization in use: sigma ${CLUMP_NOISE_SIGMA}`);
  pipe.destroy();
  return { checks, lines };
}

// ---------------------------------------------------------------------------
// Node driver
// ---------------------------------------------------------------------------

// The project has no node type declarations (the web tsconfig is DOM-only and
// package.json is not this module's to change), and the browser bundle must
// not try to resolve node builtins either. Both are solved by importing them
// through a non-literal specifier: tsc types it as `any`, esbuild leaves it
// alone, and the branch never runs in the page.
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
  const CDP_PORT = 9414;
  const CHROME = process.env.CHROME_BIN
    ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const HW = process.env.GRAIN_GL === 'hw';
  const sleep = (ms: number): Promise<void> =>
    new Promise((r) => { setTimeout(r, ms); });

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'lumiere-grain-'));
  writeFileSync(path.join(tmp, 'entry.ts'),
    `import { runGrainSelftest } from ${JSON.stringify(path.join(HERE, 'grain.selftest.ts'))};\n`
    + 'runGrainSelftest();\n');
  const bundle = spawnSync(path.join(WEB, 'node_modules', '.bin', 'esbuild'), [
    path.join(tmp, 'entry.ts'), '--bundle', '--format=esm', '--external:node:*',
    `--outfile=${path.join(tmp, 'bundle.js')}`,
  ], { stdio: 'inherit' });
  if (bundle.status !== 0) {
    console.error('esbuild bundle failed');
    process.exit(1);
  }
  writeFileSync(path.join(tmp, 'index.html'),
    '<!doctype html><meta charset="utf-8"><title>grain selftest</title>'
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
        if (await evalJs('window.__grainDone === true')) { done = true; break; }
      } catch { /* navigation in flight */ }
    }
    if (!done) throw new Error('grain selftest page never finished');
    const err = await evalJs('window.__grainError');
    if (err) throw new Error(`in-page failure: ${String(err)}`);
    const out = await evalJs('JSON.parse(JSON.stringify(window.__grainOut))') as PageOut;

    console.log(`renderer: ${HW ? 'hardware GL (ANGLE)' : 'SwiftShader (software)'}`);
    console.log('');
    for (const l of out.lines) console.log(l);
    console.log('');
    let failed = 0;
    for (const r of out.checks) {
      if (!r.ok) failed++;
      console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
    }
    console.log(`\ngrain selftest: ${out.checks.length - failed}/${out.checks.length} checks passed`);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (e) {
    console.error('grain selftest: fatal:', e);
    process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    chrome.kill('SIGTERM');
    server.close();
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

declare global {
  interface Window {
    __grainOut: PageOut | null;
    __grainError: string | null;
    __grainDone: boolean;
  }
}

/** Page entry (called by the generated bundle entry). */
export function runGrainSelftest(): void {
  window.__grainOut = null;
  window.__grainError = null;
  window.__grainDone = false;
  runPage().then((out) => {
    window.__grainOut = out;
  }).catch((e: unknown) => {
    window.__grainError = e instanceof Error ? (e.stack ?? e.message) : String(e);
  }).finally(() => {
    window.__grainDone = true;
  });
}

if (typeof window === 'undefined') await runDriver();
