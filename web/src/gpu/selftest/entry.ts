// Browser side of the gpu chemistry self-test (driven by run.mjs through
// headless Chrome + SwiftShader). Exercises the REAL pipeline via
// exportRender (16-bit path: deterministic, dither-free) against synthetic
// sources and hand-built FilmRuntime objects — no film module dependency.
//
// Checks:
//   1. adjacency produces edge overshoot/undershoot on a step image and
//      leaves the far field untouched;
//   2. adjacency on a flat field is a no-op (proxy formulas agree);
//   3. silver retention darkens and desaturates, and is inert without a LUT;
//   4. chemistry disabled renders bit-identically before/after the features
//      were engaged (no state leakage; the off path is untouched);
//   5. free rotation + adjacency paints no rim at the frame border (the
//      coverage-weighted density proxy keeps out-of-frame pixels out of the
//      blur) — this one uses the real film module (Tri-X in Rodinal 1+50).

import type { EditState, FilmRuntime } from '../../types';
import { DEFAULT_EDIT_STATE } from '../../types';
import { buildFilmRuntime, getStock } from '../../film/index';
import { createPipeline } from '../index';

interface CheckResult { name: string; ok: boolean; detail: string }

function makeFilm(overrides: Partial<FilmRuntime>): FilmRuntime {
  // Identity-like stock: linear positive = min(0.18 * 10^logE, 1.2), i.e.
  // the LUT reproduces the input exposure. No grain, no halation.
  const lut = new Float32Array(768);
  for (let i = 0; i < 256; i++) {
    const logE = -4 + (8 * i) / 255;
    const pos = Math.min(0.18 * Math.pow(10, logE), 1.2);
    lut[i * 3] = pos;
    lut[i * 3 + 1] = pos;
    lut[i * 3 + 2] = pos;
  }
  return {
    lut,
    grainSigmaLut: new Float32Array(256),
    dyeMatrix: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
    baseTint: new Float32Array([1, 1, 1]),
    grainSizePx: 1.5,
    grainAmount: 0,
    grainSeed: 1,
    halationStrength: 0,
    bwWeights: null,
    filmStrength: 1,
    adjacencyAmount: 0,
    adjacencyRadiusPx: 0,
    silverRetain: 0,
    silverLut: null,
    ...overrides,
  };
}

function stepImage(w: number, h: number, lo: number, hi: number): Float32Array {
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
}

function flatImage(w: number, h: number, r: number, g: number, b: number): Float32Array {
  const px = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    px[i * 4] = r;
    px[i * 4 + 1] = g;
    px[i * 4 + 2] = b;
    px[i * 4 + 3] = 1;
  }
  return px;
}

function run(): CheckResult[] {
  const results: CheckResult[] = [];
  const check = (name: string, ok: boolean, detail = ''): void => {
    results.push({ name, ok, detail });
  };

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const pipe = createPipeline(canvas);
  const state: EditState = structuredClone(DEFAULT_EDIT_STATE);

  const W = 256;
  const H = 64;
  const step = { pixels: stepImage(W, H, 0.05, 0.6), width: W, height: H };
  const flat = { pixels: flatImage(64, 64, 0.35, 0.2, 0.12), width: 64, height: 64 };
  const render = (
    src: { pixels: Float32Array; width: number; height: number }, film: FilmRuntime,
  ): Uint16Array =>
    pipe.exportRender(src, state, film, { bitDepth: 16 }).data as Uint16Array;
  const at = (d: Uint16Array, w: number, x: number, y: number, ch: number): number =>
    d[(y * w + x) * 4 + ch];

  // ---- 1. adjacency: edge overshoot on a step image ------------------------
  const base = render(step, makeFilm({}));
  const adj = render(step, makeFilm({ adjacencyAmount: 0.6, adjacencyRadiusPx: 8 }));
  const y = H >> 1;
  const g = 1; // green channel
  const farDarkB = at(base, W, 16, y, g);
  const farBrightB = at(base, W, 240, y, g);
  const nearDarkB = at(base, W, 125, y, g);
  const nearBrightB = at(base, W, 130, y, g);
  const farDarkA = at(adj, W, 16, y, g);
  const farBrightA = at(adj, W, 240, y, g);
  const nearDarkA = at(adj, W, 125, y, g);
  const nearBrightA = at(adj, W, 130, y, g);
  check('adjacency: baseline has no edge structure',
    Math.abs(nearBrightB - farBrightB) < 64 && Math.abs(nearDarkB - farDarkB) < 64,
    `bright ${farBrightB}/${nearBrightB} dark ${farDarkB}/${nearDarkB}`);
  check('adjacency: overshoot on the bright side of the edge',
    nearBrightA > farBrightA + 1500,
    `near ${nearBrightA} vs far ${farBrightA}`);
  check('adjacency: undershoot on the dark side of the edge',
    nearDarkA < farDarkA - 1500,
    `near ${nearDarkA} vs far ${farDarkA}`);
  check('adjacency: far field unchanged (blur support is local)',
    Math.abs(farBrightA - farBrightB) < 64 && Math.abs(farDarkA - farDarkB) < 64,
    `bright ${farBrightB}->${farBrightA} dark ${farDarkB}->${farDarkA}`);

  // ---- 2. adjacency: flat field is a no-op ---------------------------------
  const flatBase = render(flat, makeFilm({}));
  const flatAdj = render(flat, makeFilm({ adjacencyAmount: 0.6, adjacencyRadiusPx: 8 }));
  let flatMax = 0;
  for (let i = 0; i < flatBase.length; i++) {
    flatMax = Math.max(flatMax, Math.abs(flatAdj[i] - flatBase[i]));
  }
  // Bound: half-float density-proxy quantization only (RGBA16F targets).
  check('adjacency: flat field unchanged (proxies agree)', flatMax <= 64,
    `max |delta| ${flatMax} / 65535`);

  // ---- 3. silver retention: darkens, desaturates, needs the LUT ------------
  const silverLut = new Float32Array(256);
  for (let i = 0; i < 256; i++) silverLut[i] = 1.6 * (i / 255);
  const silver = render(flat, makeFilm({ silverRetain: 0.6, silverLut }));
  const cB = [at(flatBase, 64, 32, 32, 0), at(flatBase, 64, 32, 32, 1), at(flatBase, 64, 32, 32, 2)];
  const cS = [at(silver, 64, 32, 32, 0), at(silver, 64, 32, 32, 1), at(silver, 64, 32, 32, 2)];
  const lumaB = 0.2126 * cB[0] + 0.7152 * cB[1] + 0.0722 * cB[2];
  const lumaS = 0.2126 * cS[0] + 0.7152 * cS[1] + 0.0722 * cS[2];
  const chromaB = Math.max(...cB) - Math.min(...cB);
  const chromaS = Math.max(...cS) - Math.min(...cS);
  check('silver: darkens', lumaS < lumaB * 0.85,
    `luma ${lumaB.toFixed(0)} -> ${lumaS.toFixed(0)}`);
  check('silver: desaturates (encoded chroma shrinks)', chromaS < chromaB * 0.9,
    `chroma ${chromaB} -> ${chromaS}`);
  const silverNoLut = render(flat, makeFilm({ silverRetain: 0.6, silverLut: null }));
  let noLutMax = 0;
  for (let i = 0; i < flatBase.length; i++) {
    noLutMax = Math.max(noLutMax, Math.abs(silverNoLut[i] - flatBase[i]));
  }
  check('silver: inert without silverLut', noLutMax === 0, `max |delta| ${noLutMax}`);

  // ---- 4. chemistry off is bit-identical after features were engaged -------
  const both = render(step, makeFilm({
    adjacencyAmount: 0.6, adjacencyRadiusPx: 8, silverRetain: 0.6, silverLut,
  }));
  const offAgain = render(step, makeFilm({}));
  let offMax = 0;
  for (let i = 0; i < base.length; i++) {
    offMax = Math.max(offMax, Math.abs(offAgain[i] - base[i]));
  }
  let bothDiff = 0;
  for (let i = 0; i < base.length; i++) {
    if (both[i] !== base[i]) bothDiff++;
  }
  check('off-toggle: chemistry disabled is bit-identical to the pre-engage render',
    offMax === 0, `max |delta| ${offMax}`);
  check('off-toggle: engaged render actually differs', bothDiff > 1000,
    `${bothDiff} differing components`);

  // ---- 5. rotation + adjacency: no rim at the frame border ------------------
  // Free rotation makes the scene pass write vec4(0) outside the rotated
  // source rect; the coverage-weighted density proxy must keep those pixels
  // out of the blur, or an acutance developer paints a bright rim around the
  // image (the old mono proxy mapped them to D = 6). Real Tri-X in Rodinal
  // 1+50 on a flat mid-grey field, rotated 7 degrees: the 4-px border band
  // of the image must not be brighter than the adjacent interior band.
  {
    const RW = 128;
    const rotState: EditState = structuredClone(DEFAULT_EDIT_STATE);
    rotState.rotateDeg = 7;
    rotState.grainAmount = 0; // deterministic band means
    rotState.halation = 0;
    rotState.process = { ...rotState.process, developer: 'rodinal-1+50' };
    const stock = getStock('kodak-tri-x-400');
    if (!stock) throw new Error('film module: kodak-tri-x-400 missing');
    const filmRot = buildFilmRuntime(stock, rotState, RW, RW);
    const rotSrc = { pixels: flatImage(RW, RW, 0.18, 0.18, 0.18), width: RW, height: RW };
    const out = pipe.exportRender(rotSrc, rotState, filmRot, { bitDepth: 16 });
    // Inverse of the scene-pass geometry (shader FS_SCENE, orient 0, no
    // flip): output px -> source uv; distance to the source rect edge in
    // source px classifies the bands.
    const rotRad = (7 * Math.PI) / 180;
    const cs = Math.cos(rotRad);
    const sn = Math.sin(rotRad);
    const bw = out.width;
    const bh = out.height;
    let sumBorder = 0;
    let nBorder = 0; // 0..4 px inside the image edge
    let sumInner = 0;
    let nInner = 0; // 4..8 px inside
    for (let py = 0; py < bh; py++) {
      for (let px = 0; px < bw; px++) {
        const pX = ((px + 0.5) / bw - 0.5) * bw;
        const pY = ((py + 0.5) / bh - 0.5) * bh;
        const ux = (cs * pX + sn * pY) / RW + 0.5;
        const uy = (-sn * pX + cs * pY) / RW + 0.5;
        if (ux < 0 || ux > 1 || uy < 0 || uy > 1) continue;
        const dist = Math.min(ux, 1 - ux, uy, 1 - uy) * RW;
        const v = out.data[(py * bw + px) * 4 + 1];
        if (dist <= 4) { sumBorder += v; nBorder++; }
        else if (dist <= 8) { sumInner += v; nInner++; }
      }
    }
    const meanBorder = nBorder ? sumBorder / nBorder : 0;
    const meanInner = nInner ? sumInner / nInner : 0;
    check('rotation+adjacency: border/interior bands sampled',
      nBorder > 200 && nInner > 200, `border n=${nBorder} interior n=${nInner}`);
    // Epsilon ~1% of the mid-grey level in 16-bit units; the old rim was a
    // 1.5-3x brightening of the first rows (tens of percent of the band mean).
    check('rotation+adjacency: no bright rim at the frame border',
      meanBorder <= meanInner + 300,
      `border ${meanBorder.toFixed(0)} vs interior ${meanInner.toFixed(0)} (16-bit)`);
  }

  pipe.destroy();
  return results;
}

declare global {
  interface Window {
    __gpuResults: CheckResult[] | null;
    __gpuError: string | null;
    __gpuDone: boolean;
  }
}

window.__gpuResults = null;
window.__gpuError = null;
try {
  window.__gpuResults = run();
} catch (e) {
  window.__gpuError = e instanceof Error ? (e.stack ?? e.message) : String(e);
}
window.__gpuDone = true;
