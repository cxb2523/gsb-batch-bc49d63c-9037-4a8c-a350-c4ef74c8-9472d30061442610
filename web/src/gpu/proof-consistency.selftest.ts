// Locally runnable verification for the soft-proof consistency fix
// (task 68713: "软打样切换后渲染缓存与画布状态的一致性").
//
//   node web/src/gpu/proof-consistency.selftest.ts
//   CHROME_BIN=/path/to/chrome node web/src/gpu/proof-consistency.selftest.ts
//   PROOF_GL=hw node ...   # real GPU via ANGLE instead of SwiftShader
//
// Same self-driving shape as optics.selftest.ts: under node this file bundles
// its page side with esbuild, serves it over loopback and drives headless
// Chrome over CDP; the page side exercises the REAL WebGL2 pipeline and the
// state-bound ProofSession. It covers exactly the three verifications the task
// asks for, plus the cache-lifecycle contract behind them:
//
//   A1  switching space while proofing stays on rebinds the new space's
//       matrices/paper (sRGB -> Display P3 / GRACoL / FOGRA);
//   A2  switching proof OFF returns preview AND export to the bit-identical
//       unproofed baseline, and re-enabling rebinds the current space;
//   A3  gamut markers are decided by the CURRENT space's fwd matrix: a colour
//       that is out of sRGB but inside Display P3 is flagged under sRGB and
//       not under P3, and switching back repaints the markers (no stale layer);
//   A4  two rapid space switches leave only the LAST selected space in the
//       session frame and in the rendered final frame (the app's rAF loop
//       coalesces patches and renders once from the latest store state);
//   A5  under one proof state the renderDisplay preview and the export
//       (one-shot 16-bit AND the banded path) bind the same matrices and
//       paper white/black and agree to quantization (same shader maths).
//
// The driver is cross-platform: it spawns esbuild through node on Windows (the
// .bin/esbuild POSIX shim cannot be spawned by Windows Node 24) and restores
// the real Windows profile environment for Chrome when the agent host has
// redirected USERPROFILE/LOCALAPPDATA (Chrome 136+ refuses CDP on the
// redirected "default" data directory otherwise).

export {}; // module context for top-level await

type EditState = import('../types').EditState;
type ProofState = import('../types').ProofState;
type FilmRuntime = import('../types').FilmRuntime;

interface Check { name: string; ok: boolean; detail: string }
interface PageOut { checks: Check[]; lines: string[] }

// ---------------------------------------------------------------------------
// Page side
// ---------------------------------------------------------------------------

async function runPage(): Promise<PageOut> {
  const gpu = await import('./index');
  const optics = await import('./optics');
  const types = (await import('../types')) as typeof import('../types');
  const { createPipeline } = gpu;
  const { DEFAULT_EDIT_STATE } = types;
  const { ProofSession, proofMatrices, proofFrameOutOfGamut } = optics;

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

  // -- helpers ---------------------------------------------------------------

  const cloneDefault = (): EditState => structuredClone(DEFAULT_EDIT_STATE);
  const proofState = (
    space: ProofState['space'],
    over: Partial<ProofState> = {},
  ): EditState => {
    const s = cloneDefault();
    s.proof = { ...DEFAULT_EDIT_STATE.proof, enabled: true, space, ...over };
    return s;
  };
  const offState = (): EditState => cloneDefault();

  /** Deterministic RGBA Float32 source (linear Rec.2020), opaque. */
  const build = (
    w: number, h: number, f: (x: number, y: number) => [number, number, number],
  ): Float32Array => {
    const px = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const c = f(x, y);
        px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = 1;
      }
    }
    return px;
  };

  /** 16-bit export -> 8-bit code values with the standard x*257 expansion. */
  const u8from16 = (v: number): number =>
    Math.max(0, Math.min(255, Math.round(v / 257)));

  /** Compare an RGBA8 preview buffer against an RGBA u16 export (RGB only). */
  const previewExportDelta = (
    preview: Uint8ClampedArray, exp16: Uint16Array,
  ): { max: number; mean: number; exactPct: number } => {
    let max = 0; let sum = 0; let n = 0; let exact = 0;
    const pxCount = preview.length / 4;
    for (let p = 0; p < pxCount; p++) {
      for (let c = 0; c < 3; c++) {
        const i = p * 4 + c;
        const a = preview[i];
        const b = u8from16(exp16[i]);
        const d = Math.abs(a - b);
        if (d > max) max = d;
        sum += d; n++;
        if (d === 0) exact++;
      }
    }
    return { max, mean: sum / n, exactPct: (exact / n) * 100 };
  };

  const checksum = (d: ArrayLike<number>): string => {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < d.length; i++) {
      h ^= d[i] & 0xff;
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };

  /** Count exact trade-grey (128,128,128) marker pixels in a rectangle. */
  const countGrey = (
    d: Uint8ClampedArray, w: number,
    x0: number, y0: number, x1: number, y1: number,
  ): number => {
    let n = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4;
        if (d[i] === 128 && d[i + 1] === 128 && d[i + 2] === 128) n++;
      }
    }
    return n;
  };

  // A rich frame: saturated Rec.2020 green, a warm bright patch (paper-heavy)
  // and a neutral mid field. 128x64 keeps padded chain targets 1:1.
  const W = 128;
  const H = 64;
  const rich = build(W, H, (x, y) => {
    if (x < W / 3) return [0.02, 0.75, 0.02];
    if (x < (2 * W) / 3) return [1.6, 1.35, 1.05];
    return [0.35 + 0.03 * Math.sin(y * 0.35), 0.35, 0.35];
  });

  // -------------------------------------------------------------------------
  // 0. Cache lifecycle / allocation contract at the optics layer
  // -------------------------------------------------------------------------
  {
    const sess = new ProofSession();
    const off = sess.sync(offState().proof);
    check('session: disabled state is inactive with no bound matrices',
      off.active === false && off.matrices === null && off.space === null,
      `active=${off.active} matrices=${off.matrices ? 'set' : 'null'}`);

    const srgb = proofState('srgb').proof;
    const f1 = sess.sync(srgb);
    const m1 = f1.matrices;
    const f2 = sess.sync(srgb); // identical signature: no rebind, no allocation
    check('session: unchanged state reuses the SAME frame and matrix bundle',
      f2 === f1 && f2.matrices === m1 && m1 === proofMatrices('srgb'),
      `frameSame=${f2 === f1} bundleSame=${f2.matrices === m1}`);

    const p3 = proofState('display-p3').proof;
    const fp3 = sess.sync(p3);
    const mp3 = fp3.matrices;
    let fwdDiff = 0;
    for (let i = 0; i < 9; i++) fwdDiff = Math.max(fwdDiff, Math.abs(mp3!.fwd[i] - m1!.fwd[i]));
    check('A1/session: switching sRGB -> Display P3 rebinds the P3 fwd matrix',
      fp3.active && fp3.space === 'display-p3' && mp3 === proofMatrices('display-p3')
        && fwdDiff > 1e-4,
      `max |fwdP3 - fwdSrgb| ${fwdDiff.toExponential(2)}`);

    // Paper white differs between the D65 RGB targets and the D50 CMYK papers.
    const gracol = sess.sync(proofState('gracol-cmyk').proof).matrices!;
    const fogra = sess.sync(proofState('fogra39-cmyk').proof).matrices!;
    const paperWarm = gracol.paperWhite[2] < m1!.paperWhite[2] - 0.05
      && fogra.paperWhite[2] < m1!.paperWhite[2] - 0.05;
    check('A1/session: the D50 CMYK paper white is warmer than D65 sRGB paper',
      paperWarm,
      `paperWhite srgb=[${Array.from(m1!.paperWhite).map((v) => v.toFixed(3)).join(',')}] `
      + `gracol=[${Array.from(gracol.paperWhite).map((v) => v.toFixed(3)).join(',')}] `
      + `fogra=[${Array.from(fogra.paperWhite).map((v) => v.toFixed(3)).join(',')}]`);

    // Off -> on must bind the CURRENT space, not a captured earlier one.
    sess.sync(offState().proof);
    const reOn = sess.sync(proofState('fogra39-cmyk').proof);
    check('A2/session: off then on rebuilds the binding for the current space',
      reOn.active && reOn.space === 'fogra39-cmyk'
        && reOn.matrices === proofMatrices('fogra39-cmyk'),
      `space=${reOn.space}`);
  }

  // -------------------------------------------------------------------------
  // 1. A2 baseline captured BEFORE any proof render (preview + export)
  // -------------------------------------------------------------------------
  pipe.setSource(rich, W, H);
  const baselinePreview = pipe.renderDisplay(offState(), null, W, H);
  if (!baselinePreview) throw new Error('baseline renderDisplay returned null');
  const baselineExport16 = pipe.exportRender(
    { pixels: rich, width: W, height: H }, offState(), null, { bitDepth: 16 },
  ).data as Uint16Array;

  // -------------------------------------------------------------------------
  // 2. A5 + verification item 1: preview and export agree for every space
  // -------------------------------------------------------------------------
  const fingerprints: Record<string, { preview: string; mean: [number, number, number] }> = {};
  const parity: { space: string; max: number; mean: number; exactPct: number; bandExact: boolean }[] = [];
  for (const space of ['srgb', 'adobe-rgb', 'display-p3', 'gracol-cmyk', 'fogra39-cmyk'] as const) {
    const state = proofState(space, { gamutWarning: false, simulatePaper: true });
    pipe.setSource(rich, W, H);
    const preview = pipe.renderDisplay(state, null, W, H);
    if (!preview) throw new Error(`renderDisplay returned null for ${space}`);
    const exp = pipe.exportRender(
      { pixels: rich, width: W, height: H }, state, null, { bitDepth: 16 },
    );
    const exp16 = exp.data as Uint16Array;
    const d = previewExportDelta(preview, exp16);
    parity.push({ space, max: d.max, mean: d.mean, exactPct: d.exactPct, bandExact: false });

    // The SHIPPED export path is the banded API; it must carry the same proof.
    const bandSession = pipe.exportBegin(
      { pixels: rich, width: W, height: H }, state, null, { bitDepth: 16 },
    );
    const bandParts: Uint16Array[] = [];
    for (let b = 0; b < bandSession.bandCount; b++) {
      bandParts.push(pipe.exportRenderBand(b) as Uint16Array);
    }
    pipe.exportEnd();
    let bandMismatch = 0;
    let bandCompared = 0;
    for (const part of bandParts) {
      for (let i = 0; i < part.length; i++) {
        // Bands concatenate in order and each returned buffer may be a
        // subarray; compare against the one-shot buffer by sequential index.
        const idx = bandCompared + i;
        if (idx < exp16.length && part[i] !== exp16[idx]) bandMismatch++;
      }
      bandCompared += part.length;
    }
    parity[parity.length - 1].bandExact = bandMismatch === 0 && bandCompared === exp16.length;

    const mean = [0, 1, 2].map((c) => {
      let s = 0;
      for (let p = 0; p < W * H; p++) s += preview[p * 4 + c];
      return s / (W * H);
    }) as [number, number, number];
    fingerprints[space] = { preview: checksum(preview), mean };
    say(`A5 ${space.padEnd(14)} preview-vs-export16 max|d|=${d.max} mean=${d.mean.toFixed(3)} `
      + `exact=${d.exactPct.toFixed(1)}% banded==oneshot=${parity[parity.length - 1].bandExact} `
      + `meanRGB=(${mean.map((v) => v.toFixed(1)).join(',')})`);

    check(`A5/${space}: preview pixels match the proofed export (same matrices/paper)`,
      d.max <= 2 && d.mean <= 0.5,
      `max per-channel delta ${d.max}/255, mean ${d.mean.toFixed(3)}`);
    check(`A5/${space}: the banded export is identical to the one-shot export`,
      parity[parity.length - 1].bandExact,
      `band samples ${bandCompared} vs one-shot ${exp16.length}, mismatches ${bandMismatch}`);
  }

  // Different spaces must produce different proofed pictures (the binding is
  // really switching), and the D50 papers must read warmer than sRGB.
  check('A1/pixels: sRGB, Display P3 and FOGRA produce distinct preview frames',
    new Set([fingerprints['srgb'].preview, fingerprints['display-p3'].preview,
      fingerprints['fogra39-cmyk'].preview]).size === 3,
    Object.entries(fingerprints).map(([k, v]) => `${k}:${v.preview}`).join(' '));
  check('A1/pixels: FOGRA paper shifts the warm band toward red/yellow',
    fingerprints['fogra39-cmyk'].mean[2] < fingerprints['srgb'].mean[2] - 4
      && fingerprints['fogra39-cmyk'].mean[0] >= fingerprints['srgb'].mean[0] - 2,
    `meanRGB srgb=${fingerprints['srgb'].mean.map((v) => v.toFixed(1)).join('/')} `
      + `fogra=${fingerprints['fogra39-cmyk'].mean.map((v) => v.toFixed(1)).join('/')}`);

  // The proofed export must actually differ from the unproofed baseline.
  const proofExpFogra = pipe.exportRender(
    { pixels: rich, width: W, height: H },
    proofState('fogra39-cmyk', { simulatePaper: true }), null, { bitDepth: 16 },
  ).data as Uint16Array;
  let proofExportDelta = 0;
  for (let i = 0; i < baselineExport16.length; i++) {
    proofExportDelta = Math.max(proofExportDelta, Math.abs(proofExpFogra[i] - baselineExport16[i]));
  }
  check('A5/export: proof-on export differs from the unproofed baseline',
    proofExportDelta > 256, `max u16 delta ${proofExportDelta}/65535`);

  // -------------------------------------------------------------------------
  // 3. A2: switching proof off returns preview and export to the baseline
  // -------------------------------------------------------------------------
  pipe.setSource(rich, W, H);
  const restoredPreview = pipe.renderDisplay(offState(), null, W, H);
  if (!restoredPreview) throw new Error('restored renderDisplay returned null');
  const restoredExport16 = pipe.exportRender(
    { pixels: rich, width: W, height: H }, offState(), null, { bitDepth: 16 },
  ).data as Uint16Array;
  let previewBackDiff = 0;
  for (let i = 0; i < baselinePreview.length; i++) {
    previewBackDiff = Math.max(previewBackDiff, Math.abs(restoredPreview[i] - baselinePreview[i]));
  }
  let exportBackMismatch = 0;
  for (let i = 0; i < baselineExport16.length; i++) {
    if (restoredExport16[i] !== baselineExport16[i]) exportBackMismatch++;
  }
  check('A2/preview: proof off returns the exact unproofed preview baseline',
    previewBackDiff === 0, `max |delta| ${previewBackDiff}/255`);
  check('A2/export: proof off returns the exact unproofed export baseline',
    exportBackMismatch === 0, `${exportBackMismatch} differing u16 samples`);

  // -------------------------------------------------------------------------
  // 4. A3: gamut markers follow the CURRENT space fwd; old markers clear
  // -------------------------------------------------------------------------
  const MW = 96;
  const MH = 48;
  const session = new ProofSession();
  const fSrgb = session.sync(proofState('srgb').proof).matrices!.fwd;
  const fP3 = session.sync(proofState('display-p3').proof).matrices!.fwd;
  const mapVec = (f: Float32Array, c: number[]): number[] =>
    [0, 1, 2].map((r) => f[r * 3] * c[0] + f[r * 3 + 1] * c[1] + f[r * 3 + 2] * c[2]);
  // Find a saturated Rec.2020 colour that is CLEARLY out of sRGB yet COMFORTABLY
  // inside Display P3. Gamut semantics are strict (any destination component
  // outside [0,1] is marked), so the P3 vector must sit well inside [0,1] while
  // the sRGB vector has a real excursion — margin so the shader's +-0.0005
  // threshold and the CPU +-1e-4 predicate agree with the search.
  const searchColors: number[][] = [];
  for (let i = 0; i <= 32; i++) {
    for (let j = 0; j <= 32; j++) {
      for (let k = 0; k <= 32; k++) {
        const c = [(i / 32) * 1.15, (j / 32) * 1.15, (k / 32) * 1.15];
        if (Math.max(c[0], c[1], c[2]) >= 0.35) searchColors.push(c);
      }
    }
  }
  for (const base of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1], [1, 1, 1]]) {
    for (const s of [0.6, 0.85, 1, 1.15]) searchColors.push(base.map((v) => v * s));
  }
  let best: { c: number[]; score: number; ds: number[]; dp: number[] } | null = null;
  for (const c of searchColors) {
    const ds = mapVec(fSrgb, c);
    const dp = mapVec(fP3, c);
    const sExc = Math.max(...ds.map((v) => Math.max(-v, v - 1, 0)));
    const pLo = Math.min(...dp);
    const pHi = Math.max(...dp);
    if (sExc >= 0.03 && pLo >= 0.02 && pHi <= 0.98) {
      const score = sExc + Math.min(pLo, 1 - pHi);
      if (!best || score > best.score) best = { c, score, ds, dp };
    }
  }
  const markerColor: number[] | null = best ? best.c : null;
  check('A3/setup: found a colour that is sRGB-out but Display-P3-in',
    markerColor !== null,
    best
      ? `c2020=[${best.c.map((v) => v.toFixed(3)).join(',')}] `
        + `srgbDst=[${best.ds.map((v) => v.toFixed(3)).join(',')}] `
        + `p3Dst=[${best.dp.map((v) => v.toFixed(3)).join(',')}]`
      : 'no such colour in the search grid');

  if (markerColor) {
    // CPU predicate through the session's CURRENT frame agrees with the search.
    const frameS = new ProofSession().sync(proofState('srgb').proof);
    const frameP = new ProofSession().sync(proofState('display-p3').proof);
    check('A3/cpu: the session gamut predicate uses the current space fwd',
      proofFrameOutOfGamut(frameS, markerColor) === true
        && proofFrameOutOfGamut(frameP, markerColor) === false,
      `srgb=${proofFrameOutOfGamut(frameS, markerColor)} p3=${proofFrameOutOfGamut(frameP, markerColor)}`);

    const markerSrc = build(MW, MH, (x) =>
      (x < MW / 2 ? markerColor! : [0.35, 0.35, 0.35]) as [number, number, number]);
    pipe.setSource(markerSrc, MW, MH);
    const region = { x0: 8, y0: 8, x1: MW / 2 - 8, y1: MH - 8 };
    const cells = (region.y1 - region.y0) * (region.x1 - region.x0);

    const srgbWarn = proofState('srgb', { gamutWarning: true });
    const p3Warn = proofState('display-p3', { gamutWarning: true });

    const dSrgb = pipe.renderDisplay(srgbWarn, null, MW, MH);
    const dP3 = pipe.renderDisplay(p3Warn, null, MW, MH);
    const dSrgbAgain = pipe.renderDisplay(srgbWarn, null, MW, MH);
    if (!dSrgb || !dP3 || !dSrgbAgain) throw new Error('marker renderDisplay returned null');

    const greyS = countGrey(dSrgb, MW, region.x0, region.y0, region.x1, region.y1);
    const greyP = countGrey(dP3, MW, region.x0, region.y0, region.x1, region.y1);
    const greyS2 = countGrey(dSrgbAgain, MW, region.x0, region.y0, region.x1, region.y1);
    const greyNeutralP = countGrey(dP3, MW, MW / 2 + 8, 8, MW - 8, MH - 8);
    say(`A3 markers: candidate patch ${cells} cells; sRGB grey=${greyS}, `
      + `Display-P3 grey=${greyP}, sRGB again grey=${greyS2}; P3 neutral false-positives=${greyNeutralP}`);

    check('A3: under sRGB the out-of-gamut patch is fully marked', greyS === cells,
      `${greyS}/${cells} grey marker pixels`);
    check('A3: switching to Display P3 recomputes markers (old marks cleared)',
      greyP === 0, `${greyP} stale/remaining grey pixels under P3`);
    check('A3: switching back to sRGB repaints the markers', greyS2 === cells,
      `${greyS2}/${cells} grey marker pixels on return`);
    check('A3: the in-gamut neutral is never marked under P3', greyNeutralP === 0,
      `${greyNeutralP} false positives`);

    // -----------------------------------------------------------------------
    // 5. A4: two rapid space switches -> only the last space survives
    // -----------------------------------------------------------------------
    // At the session layer the two synchronous switches leave the P3 frame.
    const race = new ProofSession();
    race.sync(proofState('srgb').proof); // first selected space
    const finalFrame = race.sync(proofState('display-p3').proof); // second, last
    check('A4/session: rapid sRGB -> P3 leaves only the P3 binding',
      finalFrame.space === 'display-p3'
        && finalFrame.matrices === proofMatrices('display-p3')
        && !proofFrameOutOfGamut(finalFrame, markerColor),
      `final space=${finalFrame.space}`);

    // At the render layer the two switches are issued back-to-back (the app
    // coalesces synchronous patches into one rAF render from the latest state;
    // here each call is a full synchronous display render, and the LAST buffer
    // is what the final canvas holds). The final P3 frame must equal a standalone
    // P3 render and carry none of the sRGB markers.
    const fastFinal = pipe.renderDisplay(p3Warn, null, MW, MH);
    if (!fastFinal) throw new Error('rapid final render returned null');
    let fastMatchesRef = 0;
    for (let i = 0; i < dP3.length; i++) if (fastFinal[i] === dP3[i]) fastMatchesRef++;
    check('A4/render: the rapid-switch final frame is exactly the last space render',
      fastMatchesRef === dP3.length, `${fastMatchesRef}/${dP3.length} bytes equal the P3 reference`);
    check('A4/render: the final frame differs from the first-selected sRGB frame',
      checksum(fastFinal) !== checksum(dSrgb),
      `p3=${checksum(fastFinal)} srgb=${checksum(dSrgb)}`);
    const greyFast = countGrey(fastFinal, MW, region.x0, region.y0, region.x1, region.y1);
    check('A4/render: the rapid final frame has only the last space\'s markers',
      greyFast === 0 && greyS === cells, `final P3 grey=${greyFast}, earlier sRGB grey=${greyS}`);
  }

  pipe.destroy();
  return { checks, lines };
}

// ---------------------------------------------------------------------------
// Node driver (bundles + serves + drives headless Chrome over CDP)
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
  const CDP_PORT = Number(process.env.PROOF_CDP_PORT ?? 9424);
  const HW = process.env.PROOF_GL === 'hw';
  const sleep = (ms: number): Promise<void> =>
    new Promise((r) => { setTimeout(r, ms); });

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
      return candidates.find((c: string) => { try { return statSync(c).isFile(); } catch { return false; } })
        ?? candidates[0];
    }
    if (process.platform === 'darwin') {
      return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    }
    return 'google-chrome';
  };
  const CHROME = resolveChrome();

  // See the note in optics.selftest.ts: the redirected Windows profile breaks
  // Chrome's remote-debugging data-directory check (Chrome 136+).
  const chromeEnv = (): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = { ...(process.env as Record<string, string | undefined>) };
    if (process.platform !== 'win32') return env;
    const up = String(env.USERPROFILE ?? '');
    const realProfile = /^[A-Za-z]:\\Users\\[^\\]+$/.test(up)
      && (() => { try { return statSync(path.join(up, 'AppData', 'Local')).isDirectory(); } catch { return false; } })();
    if (realProfile) return env;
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
    } catch { /* fall through */ }
    if (!real) real = 'C:\\Users\\Administrator';
    env.USERPROFILE = real;
    env.HOME = real;
    env.LOCALAPPDATA = path.join(real, 'AppData', 'Local');
    env.APPDATA = path.join(real, 'AppData', 'Roaming');
    return env;
  };

  const esbuildCommand = (args: string[]): { command: string; args: string[] } =>
    process.platform === 'win32'
      ? { command: process.execPath, args: [path.join(WEB, 'node_modules', 'esbuild', 'bin', 'esbuild'), ...args] }
      : { command: path.join(WEB, 'node_modules', '.bin', 'esbuild'), args };

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'lumiere-proof-'));
  writeFileSync(path.join(tmp, 'entry.ts'),
    `import { runProofConsistency } from ${JSON.stringify(path.join(HERE, 'proof-consistency.selftest.ts'))};\n`
    + 'runProofConsistency();\n');
  const bundleCmd = esbuildCommand([
    path.join(tmp, 'entry.ts'), '--bundle', '--format=esm', '--external:node:*',
    `--outfile=${path.join(tmp, 'bundle.js')}`,
  ]);
  const bundle = spawnSync(bundleCmd.command, bundleCmd.args, { stdio: 'inherit' });
  if (bundle.status !== 0) {
    console.error('proof-consistency: esbuild bundle failed', bundle.error?.message ?? '');
    process.exit(1);
  }
  writeFileSync(path.join(tmp, 'index.html'),
    '<!doctype html><meta charset="utf-8"><title>proof consistency selftest</title>'
    + '<script type="module" src="./bundle.js"></script>');

  const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript' };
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

  const chrome = spawn(CHROME, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    ...(HW ? [] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${path.join(tmp, 'profile')}`,
    '--window-size=1024,768', 'about:blank',
  ], { stdio: 'ignore', env: chromeEnv() });

  const getJson = (p: string): Promise<{ type: string; webSocketDebuggerUrl: string }[]> =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, (res: AnyRecord) => {
        let d = '';
        res.on('data', (c: unknown) => { d += String(c); });
        res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e as Error); } });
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
    ws.onmessage = (m: MessageEvent) => {
      const msg = JSON.parse(typeof m.data === 'string' ? m.data : String(m.data));
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)!(msg); pending.delete(msg.id); }
    };
    await new Promise<void>((res, rej) => {
      ws!.onopen = () => { res(); };
      ws!.onerror = () => { rej(new Error('CDP websocket failed')); };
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
        if (await evalJs('window.__proofDone === true')) { done = true; break; }
      } catch { /* navigation in flight */ }
    }
    if (!done) throw new Error('proof-consistency page never finished');
    const err = await evalJs('window.__proofError');
    if (err) throw new Error(`in-page failure: ${String(err)}`);
    const out = await evalJs('JSON.parse(JSON.stringify(window.__proofOut))') as PageOut;

    console.log(`renderer: ${HW ? 'hardware GL (ANGLE)' : 'SwiftShader (software)'}`);
    console.log('');
    for (const l of out.lines) console.log(l);
    console.log('');
    let failed = 0;
    for (const r of out.checks) {
      if (!r.ok) failed++;
      console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
    }
    console.log(`\nproof-consistency: ${out.checks.length - failed}/${out.checks.length} checks passed`);
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (e) {
    console.error('proof-consistency: fatal:', e);
    process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    chrome.kill('SIGTERM');
    server.close();
  }
}

declare global {
  interface Window {
    __proofOut: PageOut | null;
    __proofError: string | null;
    __proofDone: boolean;
  }
}

/** Page entry (called by the generated bundle entry). */
export function runProofConsistency(): void {
  window.__proofOut = null;
  window.__proofError = null;
  window.__proofDone = false;
  runPage().then((out) => {
    window.__proofOut = out;
  }).catch((e: unknown) => {
    window.__proofError = e instanceof Error ? (e.stack ?? e.message) : String(e);
  }).finally(() => {
    window.__proofDone = true;
  });
}

if (typeof window === 'undefined') await runDriver();
