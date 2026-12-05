// WebGL2 render pipeline for lumiere. Implements the GpuPipeline contract
// (docs/contracts.md section 4) with the pass graph from docs/architecture.md
// plus the chemistry additions from docs/chemistry.md:
//   P0 scene -> (bright + 3-level Gaussian halation chain)
//            -> (half-res density proxy + Gaussian blur, adjacency)
//            -> P4 develop -> display (canvas) / histogram readback /
//   export finishing.
// Source texture is RGBA32F (linear Rec.2020); every intermediate FBO is
// RGBA16F; the 16-bit export finishing target is RGBA32F.

import type {
  EditState, ExportBandSession, ExportRenderSource, FilmRuntime, GpuPipeline,
  Histogram, LocalAdjustment, ProofState, RenderOpts, ThumbMode, ViewTransform,
} from '../types';
import { computeWbMatrix, rec2020ToSrgbMatrix } from './colormath';
import { buildCurveLut, curveHash, CURVE_LUT_SIZE } from './curves';
import type { Target } from './glutil';
import {
  compileProgram, createTex, deleteTarget, ensureTarget, ensureTargetPadded,
  TARGET_GRANULARITY,
} from './glutil';
import {
  FS_BLIT, FS_BLUR, FS_BRIGHT, FS_DENSITY, FS_DEVELOP, FS_DISPLAY, FS_LENS,
  FS_MASK, FS_NR, FS_SCENE, FS_SPEC, FS_USM, FS_VC, VS_FULLSCREEN, VS_QUAD,
} from './shaders';
import type { ColorParams, DetailParams, LensParams, PerspectiveParams } from './optics';
import {
  CAPTURE_CLAMP_STOPS, HSL_CENTERS_WORKING, HSL_WIDTH_LEFT, HSL_WIDTH_RIGHT,
  PROOF_STATE_OFF, ProofSession, captureIsInert, detailOf, lensIsInert, newColorParams,
  newDetailParams, newLensParams, newPerspectiveParams, noiseIsInert,
  outputAmount, outputRadiusPx, outputSharpenIsInert, perspectiveIsInert,
  proofOf, totalRotateDeg, writeColorParams, writeDetailParams,
  writeLensParams, writePerspectiveParams, exportProofOf,
} from './optics';
import {
  adjustmentIsInert, coverageToBytes, MASK_LIMIT, rasterizeMask, shapeDigest,
} from '../masks/index';
// Type-only (erased at build time): the boolean-grain extension the film
// module adds on top of the frozen FilmRuntime. Runtimes that arrive without
// it fall back to the calibrated-sigma grain path, so this stays optional.
import type { FilmRuntimeExt, GrainRuntime } from '../film/index';

/**
 * Conservative GPU-memory budget for a single export render (source RGBA32F +
 * chain RGBA16F targets + finishing target). Overridable per pipeline via
 * `exportVramBudgetBytes`.
 */
export const DEFAULT_EXPORT_VRAM_BUDGET_BYTES = 1.5 * 1024 * 1024 * 1024;

/**
 * How much GPU memory one band of a banded export may use for its finishing
 * targets. 64 MiB is 1024 rows of a 16-bit 4000-px-wide export, or 256 rows
 * with print sharpening engaged — big enough that the per-band overhead is
 * irrelevant and small enough that the output resolution stops mattering.
 */
export const EXPORT_BAND_BUDGET_BYTES = 64 * 1024 * 1024;
/** Row padding cap for a band's print-sharpening blur (radius is ≤ 10 px). */
const USM_PAD_MAX = 24;

const HAL_LEVELS = 3;
const HAL_WEIGHTS: [number, number, number] = [0.5, 0.3, 0.2];
const HALATION_TINT: [number, number, number] = [1.0, 0.35, 0.10];
// var(--lum-stage) = #060607, already sRGB-encoded.
const STAGE_COLOR: [number, number, number] = [6 / 255, 6 / 255, 7 / 255];
const HIST_SIZE = 256;
// Long edge of the proxy texture backing 'fit' browser thumbnails.
const THUMB_SRC_MAX = 384;
// Boolean-grain Monte-Carlo sampling (docs/film-physics.md section 1). The
// pixel footprint holds 1/cell^2 lattice cells, so the number of samples needed
// to integrate it grows as the cells shrink; below GRAIN_MC_MIN_CELL_PX the
// shader is in the analytic large-aperture limit and takes none.
const GRAIN_MC_MIN_CELL_PX = 0.35;
const GRAIN_MC_SAMPLES_COARSE = 8;  // cell >= 1 px: at most one cell per pixel
const GRAIN_MC_SAMPLES_FINE = 16;   // sub-pixel cells: up to ~8 per pixel

// Mask atlas (docs/darkroom.md section 1): MASK_LIMIT tiles in a 4x2 grid of
// square tiles, each holding one mask's coverage over the normalized cropped
// frame. Tiles are square because the frame's aspect ratio lives in the mask
// maths, not in the sampling. The atlas is R8 (coverage is a fraction) and is
// rebuilt only when a mask's shape or the frame's aspect changes, so a steady
// frame pays nothing for it.
const MASK_ATLAS_COLS = 4;
const MASK_ATLAS_ROWS = 2;
const MASK_TILE_MIN = 256;
// A tile resolves a mask edge to 1/1024 of the frame (2.5 px on a 2560 px
// preview), which is sharper than any real burning card and finer than every
// feather the panel can dial. Radial and linear tiles are drawn by the GPU and
// cost nothing to keep at this size; only brush tiles are rasterized on the
// CPU, and only the mask that changed is rebuilt, only when it changes —
// measured on this machine (best of 7 batches): a typical stroke (20 points,
// 5 % radius) 2.4 ms, an extreme one (60 points, 10 % radius) 14.4 ms.
const MASK_TILE_MAX = 1024;
// Clarity: a mid-frequency unsharp, so its blur radius is a fixed fraction of
// the frame rather than a pixel count. sigma = 1% of the long edge, taken at
// 1/8 resolution where the 9-tap kernel resolves it without undersampling.
const CLARITY_SIGMA_FRAC = 0.01;
const CLARITY_LEVELS = 3; // 1/2, 1/4, 1/8

/** Structural view of the film module's boolean-grain extension. */
function grainOf(film: FilmRuntime | null): GrainRuntime | null {
  const g = (film as FilmRuntimeExt | null)?.grain;
  return g && g.lambdaLut && g.dtPerDLut ? g : null;
}

/** True when the halation control sits at its "auto" (default) position. */
function halationAutoOf(film: FilmRuntime | null): boolean {
  return (film as FilmRuntimeExt | null)?.halationAuto === true;
}

/**
 * The film module's halation point-spread function, when the runtime carries
 * one (docs/film-physics.md section 4). It replaces three hand-picked
 * constants with numbers derived from the stock's construction: the level
 * weights, the red-dominant tint, and — the part that needs the blur ladder to
 * move — the three cumulative sigmas, in the same source pixels
 * `grainSizePx` is measured in. A runtime without it (a hand-built one, or a
 * stock with no geometry) falls back to the fixed ladder below, so this stays
 * optional exactly like the boolean-grain extension.
 */
function halationPsfOf(film: FilmRuntime | null): {
  weights: Float32Array; tint: Float32Array; sigmaPx: Float32Array;
} | null {
  const p = (film as FilmRuntimeExt | null)?.halationPsf;
  if (!p || !p.weights || !p.tint || !p.sigmaPx) return null;
  if (p.weights.length !== HAL_LEVELS || p.tint.length !== 3) return null;
  if (p.sigmaPx.length !== HAL_LEVELS) return null;
  return { weights: p.weights, tint: p.tint, sigmaPx: p.sigmaPx };
}

/**
 * Linear Rec.2020 → relative layer exposure (docs/film-physics.md section 2),
 * or null when the runtime carries no spectral taking matrix. Rows sum to 1,
 * so it only ever moves crosstalk between the layers; it is identity for
 * monochrome stocks and for any stock with no encoded spectra, which is why
 * binding it unconditionally is safe.
 */
function takingMatrixOf(film: FilmRuntime | null): Float32Array | null {
  const m = (film as FilmRuntimeExt | null)?.takingMatrix;
  return m && m.length === 9 ? m : null;
}

/**
 * Per-level blur step for the halation ladder, in texels of the level's own
 * texture. The chain cascades, so level i must add only the sigma the target
 * still lacks; the 9-tap kernel has sigma 2.0 in units of `uStep`, and level i
 * renders at 1/2^(i+1) of the source, hence the /2 and the 2^(i+1).
 *
 * Clamped to HAL_STEP_MAX texels: past that the kernel skips more of its input
 * than the previous level's blur has smoothed, which aliases. CineStill 800T
 * at 6000 px across asks for 3.26 texels on the last level and is the only
 * stock that comes close.
 */
const HAL_STEP_MAX = 4;
function halStepTexels(sigmaPx: Float32Array, level: number): number {
  const cur = Math.max(0, sigmaPx[level]);
  const prev = level === 0 ? 0 : Math.max(0, sigmaPx[level - 1]);
  const inc = Math.sqrt(Math.max(cur * cur - prev * prev, 0));
  const step = inc / (2 * (2 << level));
  return Math.min(Math.max(step, 0.05), HAL_STEP_MAX);
}

// Detail/lens prep targets (source resolution, exact size). Allocated only for
// the blocks that are actually engaged, which is what keeps a photograph with
// the v0.7 controls at their defaults costing exactly nothing.
const DET_LENS = 0;   // lens-corrected source
const DET_NR = 1;     // noise-reduced source
const DET_TMP = 2;    // separable-blur ping-pong, then the second VC estimate
const DET_BLUR = 3;   // Gaussian of the current estimate
const DET_EST = 4;    // first Van Cittert estimate
const DET_COUNT = 5;
// Output (print) sharpening: display result, then its separable blur.
const USM_BASE = 0;
const USM_TMP = 1;
const USM_BLUR = 2;
const USM_COUNT = 3;

interface ChainTargets {
  scene: Target | null;
  develop: Target | null;
  hal: (Target | null)[];
  tmpA: (Target | null)[];
  tmpB: (Target | null)[];
  adjA: Target | null; // half-res adjacency density proxy / final blur
  adjB: Target | null; // blur ping-pong
  loc: (Target | null)[]; // clarity: scene downsampled 1/2, 1/4, 1/8 (final blur)
  locT: Target | null;    // clarity blur ping-pong at 1/8
  det: (Target | null)[]; // pre-film detail/lens chain, source resolution
  usm: (Target | null)[]; // print sharpening, output resolution
}

function emptyChainTargets(): ChainTargets {
  return {
    scene: null,
    develop: null,
    hal: [null, null, null],
    tmpA: [null, null, null],
    tmpB: [null, null, null],
    adjA: null,
    adjB: null,
    loc: [null, null, null],
    locT: null,
    det: [null, null, null, null, null],
    usm: [null, null, null],
  };
}

/** Free every target of a chain (export teardown, destroy). */
function deleteChain(gl: WebGL2RenderingContext, t: ChainTargets): void {
  deleteTarget(gl, t.scene);
  deleteTarget(gl, t.develop);
  for (let i = 0; i < HAL_LEVELS; i++) {
    deleteTarget(gl, t.hal[i]);
    deleteTarget(gl, t.tmpA[i]);
    deleteTarget(gl, t.tmpB[i]);
  }
  deleteTarget(gl, t.adjA);
  deleteTarget(gl, t.adjB);
  for (let i = 0; i < CLARITY_LEVELS; i++) deleteTarget(gl, t.loc[i]);
  deleteTarget(gl, t.locT);
  for (let i = 0; i < DET_COUNT; i++) {
    deleteTarget(gl, t.det[i]);
    t.det[i] = null;
  }
  for (let i = 0; i < USM_COUNT; i++) {
    deleteTarget(gl, t.usm[i]);
    t.usm[i] = null;
  }
}

/** Row-major 3x3 multiply, a then b applied as (a * b). */
function mul3(a: Float32Array, b: Float32Array, out: Float32Array): Float32Array {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return out;
}

/** Row-major 3x3 inverse; falls back to the identity for a singular matrix. */
function inv3(m: Float32Array, out: Float32Array): Float32Array {
  const a = m[0];
  const b = m[1];
  const c = m[2];
  const d = m[3];
  const e = m[4];
  const f = m[5];
  const g = m[6];
  const h = m[7];
  const i = m[8];
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    out.set([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    return out;
  }
  const s = 1 / det;
  out[0] = A * s;
  out[1] = (c * h - b * i) * s;
  out[2] = (b * f - c * e) * s;
  out[3] = B * s;
  out[4] = (a * i - c * g) * s;
  out[5] = (c * d - a * f) * s;
  out[6] = C * s;
  out[7] = (b * g - a * h) * s;
  out[8] = (a * e - b * d) * s;
  return out;
}

interface FrameGeometry {
  bw: number; // rotated bounding-box width, px
  bh: number;
  ow: number; // oriented dims (after 90-step orient), px
  oh: number;
}

function frameGeometry(srcW: number, srcH: number, state: EditState): FrameGeometry {
  const swap = state.orient === 90 || state.orient === 270;
  const ow = swap ? srcH : srcW;
  const oh = swap ? srcW : srcH;
  // The perspective section's fine level is the same operation as rotateDeg,
  // so it composes into the one rotation the scene pass performs AND into the
  // bounding box it renders into (v0.7).
  const rad = (totalRotateDeg(state) * Math.PI) / 180;
  const ac = Math.abs(Math.cos(rad));
  const as = Math.abs(Math.sin(rad));
  const bw = Math.max(1, Math.round(ow * ac + oh * as));
  const bh = Math.max(1, Math.round(ow * as + oh * ac));
  return { bw, bh, ow, oh };
}

/** Everything one open banded export holds (see `exportBegin`). */
interface BandExportState {
  targets: ChainTargets;
  srcTex: WebGLTexture;
  /** The develop target: the whole frame, rendered once. */
  dev: Target;
  state: EditState;
  /**
   * The proof view this export renders: the same enabled-space matrices and
   * paper as the preview, with the gamut-warning paint suppressed (a marker is
   * a screen overlay, not a file pixel). Bound once in exportBegin so every
   * band resolves the identical proof state.
   */
  proof: ProofState;
  bitDepth: 8 | 16;
  outW: number;
  outH: number;
  bandRows: number;
  bandCount: number;
  /** Bands are requested in order; anything else is a caller bug. */
  nextBand: number;
  sx: number;
  sy: number;
  u0: number;
  v0: number;
  uw: number;
  vh: number;
  /** Band-sized finishing target, grown once and reused. */
  band: Target | null;
  floats: Float32Array | null;
  data8: Uint8Array | null;
  data16: Uint16Array | null;
}

/**
 * Extension of the frozen GpuPipeline contract with WebGL context-loss
 * handling and an export GPU-memory budget. `createPipeline` returns this
 * subtype; contract consumers may keep using the plain GpuPipeline shape.
 */
export interface GpuPipelineExt extends GpuPipeline {
  /**
   * Width of the full-resolution photograph. The develop view renders a
   * downscaled proxy, so radii specified in source pixels (capture sharpening,
   * noise-filter tap spacing) need this to render at the right scale. Set it
   * when a photograph is loaded; 0 means "assume full resolution".
   */
  fullSourceWidth: number;
  /**
   * The band trio is optional on the frozen contract (a pipeline may only do
   * one-shot renders); THIS implementation always provides it, so callers
   * holding the concrete type do not have to test for it.
   */
  exportBegin(
    source: ExportRenderSource, state: EditState, film: FilmRuntime | null,
    opts: { bitDepth: 8 | 16 },
  ): ExportBandSession;
  exportRenderBand(index: number): Uint8Array | Uint16Array;
  exportEnd(): void;
  /** Called (after preventDefault) when the WebGL context is lost. */
  onContextLost: (() => void) | null;
  /** Called when the browser restores the context (GL objects are still gone). */
  onContextRestored: (() => void) | null;
  /** Passthrough of gl.isContextLost(). */
  isContextLost(): boolean;
  /** Drop the uploaded source; subsequent renders clear to the stage color. */
  clearSource(): void;
  /**
   * What the canvas would show, rendered off-screen into an RGBA8 buffer of
   * the requested size (rows top-down, ImageData order).
   *
   * This is the measurement mirror of the canvas display pass: it applies the
   * same state-bound soft proof (matrices, paper white/black and the gamut
   * warning) that `render` draws, so proofing and the gamut warning are
   * measurable without a screenshot. `exportRender` and the banded export
   * apply the SAME proof matrices and paper values (via the shared
   * ProofSession); only the gamut-warning paint stays a screen-only marker.
   * `renderThumbnail` and the histogram readback never proof.
   */
  renderDisplay(
    state: EditState, film: FilmRuntime | null, outW: number, outH: number,
    opts?: RenderOpts,
  ): Uint8ClampedArray | null;
  /** Export VRAM budget in bytes; default DEFAULT_EXPORT_VRAM_BUDGET_BYTES. */
  exportVramBudgetBytes: number;
  /**
   * What the last chain run actually cost in GPU work, for the module
   * selftests: `draws` counts the draw calls of the develop chain (scene,
   * halation, adjacency, clarity, develop) and `maskTiles` the mask-atlas
   * tiles that had to be rasterized. Local adjustments are applied in one
   * develop pass, so `draws` does not grow with the number of masks — that is
   * a structural statement a timing measurement cannot make.
   */
  readonly chainWork: { draws: number; maskTiles: number };
}

class Pipeline implements GpuPipelineExt {
  private readonly gl: WebGL2RenderingContext;
  private readonly canvas: HTMLCanvasElement;
  private readonly srcFilter: number;
  private destroyed = false;

  onContextLost: (() => void) | null = null;
  onContextRestored: (() => void) | null = null;
  exportVramBudgetBytes = DEFAULT_EXPORT_VRAM_BUDGET_BYTES;
  readonly chainWork = { draws: 0, maskTiles: 0 };

  private readonly handleContextLost = (e: Event): void => {
    // preventDefault is required for 'webglcontextrestored' to ever fire.
    e.preventDefault();
    this.onContextLost?.();
  };

  private readonly handleContextRestored = (): void => {
    // All GL objects (programs, textures, FBOs) are gone; recovery means
    // building a fresh Pipeline on the same canvas. Just relay the event.
    this.onContextRestored?.();
  };

  // Programs (compiled once, cached).
  private readonly pScene: WebGLProgram;
  private readonly pBright: WebGLProgram;
  private readonly pBlur: WebGLProgram;
  private readonly pBlit: WebGLProgram;
  private readonly pDensity: WebGLProgram;
  private readonly pSpec: WebGLProgram;
  private readonly pDevelop: WebGLProgram;
  private readonly pDisplay: WebGLProgram;
  private readonly pMask: WebGLProgram;
  private readonly pLens: WebGLProgram;
  private readonly pNr: WebGLProgram;
  private readonly pVc: WebGLProgram;
  private readonly pUsm: WebGLProgram;
  private readonly locCache = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();

  // v0.7 parameter scratch: filled per frame from EditState, never allocated.
  private readonly detailP: DetailParams = newDetailParams();
  private readonly lensP: LensParams = newLensParams();
  private readonly perspP: PerspectiveParams = newPerspectiveParams();
  private readonly colorP: ColorParams = newColorParams();

  // Soft-proof binding, one per pipeline. The canvas draw, the renderDisplay
  // preview probe and every export/band draw resolve their proof matrices and
  // paper values through this SAME state-bound session, so the three paths can
  // never disagree about the live space. The session reuses one frame and the
  // per-space matrix bundles are shared immutables: the render loop allocates
  // no matrix object per frame.
  private readonly proofSession = new ProofSession();

  private readonly vao: WebGLVertexArrayObject;

  // Source (preview) texture.
  private srcTex: WebGLTexture | null = null;
  private srcW = 0;
  private srcH = 0;

  private canvasW = 1;
  private canvasH = 1;

  private readonly preview: ChainTargets = emptyChainTargets();

  // Film/style browser thumbnails: their own chain (so a browser refresh does
  // not disturb the preview chain's padded targets), a small source proxy
  // rebuilt whenever setSource runs, and an RGBA8 readback target.
  private readonly thumbChain: ChainTargets = emptyChainTargets();
  private thumbTarget: Target | null = null;
  private thumbSrcTarget: Target | null = null;
  private thumbSrc: { tex: WebGLTexture; w: number; h: number } | null = null;
  private thumbSrcGen = -1;
  // Reused sigma LUT for proxy-scaled tile grain (see renderThumbnail).
  private readonly thumbSigmaScratch = new Float32Array(256);
  private srcGen = 0;
  /**
   * Width of the full-resolution photograph, which is NOT this.srcW when the
   * develop view is showing its downscaled proxy. Used to express
   * source-pixel radii at the resolution actually being rendered. 0 = unknown,
   * treated as "this render is full resolution".
   */
  fullSourceWidth = 0;

  // LUT textures + rebuild tracking.
  private readonly curveTex: WebGLTexture;
  private readonly curveScratch = new Float32Array(CURVE_LUT_SIZE * 4);
  private lastCurveHash = 0;
  private curveUploaded = false;

  private readonly filmLutTex: WebGLTexture;
  private readonly sigmaTex: WebGLTexture;
  private readonly silverTex: WebGLTexture;
  private readonly lamTex: WebGLTexture;   // boolean grain: LAMBDA per record
  private readonly dtTex: WebGLTexture;    // boolean grain: dt/dD per record
  private readonly filmLutScratch = new Float32Array(CURVE_LUT_SIZE * 4);
  private readonly grainLutScratch = new Float32Array(CURVE_LUT_SIZE * 4);
  private lastFilm: FilmRuntime | null = null;
  // 1x1 measurement of the frame's specular content (automatic halation).
  private specTarget: Target | null = null;
  /** 1x1 float target used only to ask what this context can read back. */
  private probeTarget: Target | null = null;

  private readonly blackTex: WebGLTexture;

  // Local adjustments: the R8 mask atlas plus the per-tile cache key (mask
  // shape digest + frame aspect) that decides whether a tile must be redrawn.
  private maskAtlas: Target | null = null;
  private maskTile = 0;
  private readonly maskKeys: string[] = new Array<string>(MASK_LIMIT).fill('');
  private maskBytes: Uint8Array | null = null;
  private maskWbUploaded = false;
  private readonly maskC = new Float32Array(MASK_LIMIT * 4);
  private readonly maskA = new Float32Array(MASK_LIMIT * 4);
  private readonly maskB = new Float32Array(MASK_LIMIT * 4);
  private readonly maskL = new Float32Array(MASK_LIMIT * 4);
  private readonly maskWbArr = new Float32Array(MASK_LIMIT * 9);
  private readonly wbGlobal = new Float32Array(9);
  private readonly wbGlobalInv = new Float32Array(9);
  private readonly wbLocal = new Float32Array(9);
  private readonly wbRel = new Float32Array(9);

  // White balance matrix cache.
  private readonly wbMat = new Float32Array(9);
  private lastTempK = Number.NaN;
  private lastTint = Number.NaN;

  private readonly cscMat: Float32Array;
  private readonly halTintScratch = new Float32Array(3);
  private readonly bwFallback = new Float32Array([0.2627, 0.6780, 0.0593]);
  private readonly identity9 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  private readonly ones3 = new Float32Array([1, 1, 1]);

  // Histogram resources (preallocated; readHistogram is allocation-free).
  private histTarget: Target | null = null;
  private readonly histBytes = new Uint8Array(HIST_SIZE * HIST_SIZE * 4);
  private readonly histR = new Uint32Array(256);
  private readonly histG = new Uint32Array(256);
  private readonly histB = new Uint32Array(256);
  private readonly histL = new Uint32Array(256);
  private readonly histResult: Histogram = {
    r: this.histR, g: this.histG, b: this.histB, luma: this.histL,
  };

  /** The open banded-export session, or null. At most one at a time. */
  private exp: BandExportState | null = null;

  // What the last render() displayed, for readHistogram().
  private lastDispTex: WebGLTexture | null = null;
  private lastDispU0 = 0;
  private lastDispV0 = 0;
  private lastDispUw = 1;
  private lastDispVh = 1;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    }) as WebGL2RenderingContext | null;
    if (!gl) {
      throw new Error(
        'gpu: WebGL2 is not available in this browser; lumiere requires a WebGL2 context',
      );
    }
    if (!gl.getExtension('EXT_color_buffer_float')) {
      throw new Error(
        'gpu: required extension EXT_color_buffer_float is missing; ' +
        'float render targets (RGBA16F/RGBA32F) are not supported on this device',
      );
    }
    const floatLinear = gl.getExtension('OES_texture_float_linear');
    this.srcFilter = floatLinear ? gl.LINEAR : gl.NEAREST;
    this.gl = gl;

    canvas.addEventListener('webglcontextlost', this.handleContextLost);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DITHER);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);

    const vao = gl.createVertexArray();
    if (!vao) throw new Error('gpu: createVertexArray failed');
    this.vao = vao;
    gl.bindVertexArray(vao);

    this.pScene = compileProgram(gl, VS_FULLSCREEN, FS_SCENE, 'scene');
    this.pBright = compileProgram(gl, VS_FULLSCREEN, FS_BRIGHT, 'bright');
    this.pBlur = compileProgram(gl, VS_FULLSCREEN, FS_BLUR, 'blur');
    this.pBlit = compileProgram(gl, VS_FULLSCREEN, FS_BLIT, 'blit');
    this.pDensity = compileProgram(gl, VS_FULLSCREEN, FS_DENSITY, 'density');
    this.pSpec = compileProgram(gl, VS_FULLSCREEN, FS_SPEC, 'spec');
    this.pDevelop = compileProgram(gl, VS_FULLSCREEN, FS_DEVELOP, 'develop');
    this.pDisplay = compileProgram(gl, VS_QUAD, FS_DISPLAY, 'display');
    this.pMask = compileProgram(gl, VS_FULLSCREEN, FS_MASK, 'mask');
    this.pLens = compileProgram(gl, VS_FULLSCREEN, FS_LENS, 'lens');
    this.pNr = compileProgram(gl, VS_FULLSCREEN, FS_NR, 'nr');
    this.pVc = compileProgram(gl, VS_FULLSCREEN, FS_VC, 'capture');
    this.pUsm = compileProgram(gl, VS_FULLSCREEN, FS_USM, 'usm');

    // Fixed texture units per program.
    gl.useProgram(this.pScene);
    gl.uniform1i(this.loc(this.pScene, 'uSrc'), 0);
    gl.useProgram(this.pBright);
    gl.uniform1i(this.loc(this.pBright, 'uTex'), 0);
    gl.useProgram(this.pBlur);
    gl.uniform1i(this.loc(this.pBlur, 'uTex'), 0);
    gl.useProgram(this.pBlit);
    gl.uniform1i(this.loc(this.pBlit, 'uTex'), 0);
    gl.useProgram(this.pDensity);
    gl.uniform1i(this.loc(this.pDensity, 'uTex'), 0);
    gl.useProgram(this.pSpec);
    gl.uniform1i(this.loc(this.pSpec, 'uTex'), 0);
    gl.useProgram(this.pDevelop);
    gl.uniform1i(this.loc(this.pDevelop, 'uScene'), 0);
    gl.uniform1i(this.loc(this.pDevelop, 'uCurveLut'), 1);
    gl.uniform1i(this.loc(this.pDevelop, 'uFilmLut'), 2);
    gl.uniform1i(this.loc(this.pDevelop, 'uSigmaLut'), 3);
    gl.uniform1i(this.loc(this.pDevelop, 'uHal0'), 4);
    gl.uniform1i(this.loc(this.pDevelop, 'uHal1'), 5);
    gl.uniform1i(this.loc(this.pDevelop, 'uHal2'), 6);
    gl.uniform1i(this.loc(this.pDevelop, 'uAdjDen'), 7);
    gl.uniform1i(this.loc(this.pDevelop, 'uSilverLut'), 8);
    gl.uniform1i(this.loc(this.pDevelop, 'uLamLut'), 9);
    gl.uniform1i(this.loc(this.pDevelop, 'uDtLut'), 10);
    gl.uniform1i(this.loc(this.pDevelop, 'uSpec'), 11);
    gl.uniform1i(this.loc(this.pDevelop, 'uMaskAtlas'), 12);
    gl.uniform1i(this.loc(this.pDevelop, 'uLocalBlur'), 13);
    gl.useProgram(this.pDisplay);
    gl.uniform1i(this.loc(this.pDisplay, 'uTex'), 0);
    gl.useProgram(this.pLens);
    gl.uniform1i(this.loc(this.pLens, 'uSrc'), 0);
    gl.useProgram(this.pNr);
    gl.uniform1i(this.loc(this.pNr, 'uTex'), 0);
    gl.useProgram(this.pVc);
    gl.uniform1i(this.loc(this.pVc, 'uX'), 0);
    gl.uniform1i(this.loc(this.pVc, 'uEst'), 1);
    gl.uniform1i(this.loc(this.pVc, 'uBlur'), 2);
    gl.useProgram(this.pUsm);
    gl.uniform1i(this.loc(this.pUsm, 'uBase'), 0);
    gl.uniform1i(this.loc(this.pUsm, 'uBlur'), 1);

    this.cscMat = rec2020ToSrgbMatrix();

    this.curveTex = createTex(gl, CURVE_LUT_SIZE, 4, gl.R32F, gl.NEAREST);
    this.filmLutTex = createTex(gl, CURVE_LUT_SIZE, 1, gl.RGBA32F, gl.NEAREST);
    this.sigmaTex = createTex(gl, CURVE_LUT_SIZE, 1, gl.R32F, gl.NEAREST);
    this.silverTex = createTex(gl, CURVE_LUT_SIZE, 1, gl.R32F, gl.NEAREST);
    this.lamTex = createTex(gl, CURVE_LUT_SIZE, 1, gl.RGBA32F, gl.NEAREST);
    this.dtTex = createTex(gl, CURVE_LUT_SIZE, 1, gl.RGBA32F, gl.NEAREST);
    this.blackTex = createTex(gl, 1, 1, gl.RGBA16F, gl.NEAREST);
    gl.bindTexture(gl.TEXTURE_2D, this.blackTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.FLOAT, new Float32Array(4));
  }

  /** One full-screen pass of the develop chain, counted for `chainWork`. */
  private chainDraw(): void {
    this.chainWork.draws += 1;
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
  }

  private loc(prog: WebGLProgram, name: string): WebGLUniformLocation | null {
    let m = this.locCache.get(prog);
    if (!m) {
      m = new Map();
      this.locCache.set(prog, m);
    }
    if (!m.has(name)) m.set(name, this.gl.getUniformLocation(prog, name));
    return m.get(name) ?? null;
  }

  // ---------------------------------------------------------------- contract

  setSource(pixels: Float32Array, width: number, height: number): void {
    this.assertAlive();
    if (width <= 0 || height <= 0 || pixels.length !== width * height * 4) {
      throw new Error(
        `gpu: setSource pixel buffer length ${pixels.length} does not match ` +
        `${width}x${height} RGBA`,
      );
    }
    const gl = this.gl;
    if (this.srcTex && (this.srcW !== width || this.srcH !== height)) {
      gl.deleteTexture(this.srcTex);
      this.srcTex = null;
    }
    if (!this.srcTex) {
      this.srcTex = createTex(gl, width, height, gl.RGBA32F, this.srcFilter);
      this.srcW = width;
      this.srcH = height;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, pixels);
    this.srcGen += 1; // invalidates the browser-thumbnail source proxy
  }

  resize(cssW: number, cssH: number, dpr: number): void {
    this.assertAlive();
    this.canvasW = Math.max(1, Math.round(cssW * dpr));
    this.canvasH = Math.max(1, Math.round(cssH * dpr));
    this.canvas.width = this.canvasW;
    this.canvas.height = this.canvasH;
  }

  isContextLost(): boolean {
    return this.gl.isContextLost();
  }

  clearSource(): void {
    this.assertAlive();
    if (this.srcTex) this.gl.deleteTexture(this.srcTex);
    this.srcTex = null;
    this.srcW = 0;
    this.srcH = 0;
    this.lastDispTex = null;
    this.thumbSrc = null;
    this.srcGen += 1;
  }

  render(state: EditState, film: FilmRuntime | null, view: ViewTransform, opts?: RenderOpts): void {
    this.assertAlive();
    if (this.gl.isContextLost()) return; // all GL calls would be silent no-ops
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvasW, this.canvasH);
    gl.clearColor(STAGE_COLOR[0], STAGE_COLOR[1], STAGE_COLOR[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.srcTex) {
      this.lastDispTex = null;
      return;
    }

    const bypass = opts?.bypass === true;
    let dispTex: WebGLTexture;
    let frameW: number;
    let frameH: number;
    let texSx = 1; // logical UV -> texture UV (padded develop target)
    let texSy = 1;
    let u0 = 0;
    let v0 = 0;
    let uw = 1;
    let vh = 1;

    if (bypass) {
      // True "before": source through the display color transform only.
      dispTex = this.srcTex;
      frameW = this.srcW;
      frameH = this.srcH;
    } else {
      const dev = this.runChain(this.preview, this.srcTex, this.srcW, this.srcH, state, film);
      dispTex = dev.tex;
      frameW = dev.lw;
      frameH = dev.lh;
      texSx = dev.lw / dev.w;
      texSy = dev.lh / dev.h;
      const crop = state.crop;
      if (crop && opts?.showUncropped !== true) {
        u0 = crop.x;
        v0 = crop.y;
        uw = crop.w;
        vh = crop.h;
      }
    }

    // Region size in frame pixels.
    const rw = Math.max(1, uw * frameW);
    const rh = Math.max(1, vh * frameH);
    const fit = Math.min(this.canvasW / rw, this.canvasH / rh);
    const scale = view.zoom > 0 ? fit * view.zoom : 1; // zoom 0 sentinel = 1:1
    const qw = rw * scale;
    const qh = rh * scale;
    const qx = (this.canvasW - qw) / 2 + view.panX;
    const qy = (this.canvasH - qh) / 2 + view.panY;

    // The "before" view is the source through the display transform only, so
    // it takes no print sharpening; soft proofing stays on, because it is the
    // viewing condition and applies to both halves of a comparison.
    if (bypass) {
      this.drawDisplay(null, this.canvasW, this.canvasH, dispTex,
        qx, qy, qw, qh, u0 * texSx, v0 * texSy, uw * texSx, vh * texSy, 1 / 255, true,
        opts?.clipWarning === true, proofOf(state));
    } else {
      this.drawFinish(this.preview, state, null, this.canvasW, this.canvasH, dispTex,
        qx, qy, qw, qh, u0 * texSx, v0 * texSy, uw * texSx, vh * texSy, 1 / 255, true,
        opts?.clipWarning === true, proofOf(state), this.gl.RGBA8);
    }

    this.lastDispTex = dispTex;
    this.lastDispU0 = u0 * texSx;
    this.lastDispV0 = v0 * texSy;
    this.lastDispUw = uw * texSx;
    this.lastDispVh = vh * texSy;
  }

  readHistogram(): Histogram {
    this.assertAlive();
    this.histR.fill(0);
    this.histG.fill(0);
    this.histB.fill(0);
    this.histL.fill(0);
    if (!this.lastDispTex || this.gl.isContextLost()) return this.histResult;
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    this.histTarget = ensureTarget(gl, this.histTarget, HIST_SIZE, HIST_SIZE, gl.RGBA8, gl.NEAREST);
    this.drawDisplay(this.histTarget, HIST_SIZE, HIST_SIZE, this.lastDispTex,
      0, 0, HIST_SIZE, HIST_SIZE,
      this.lastDispU0, this.lastDispV0, this.lastDispUw, this.lastDispVh,
      0, false);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.histTarget.fbo);
    gl.readPixels(0, 0, HIST_SIZE, HIST_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, this.histBytes);
    const px = this.histBytes;
    for (let i = 0; i < px.length; i += 4) {
      const r = px[i];
      const g = px[i + 1];
      const b = px[i + 2];
      this.histR[r]++;
      this.histG[g]++;
      this.histB[b]++;
      let l = (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.5) | 0;
      if (l > 255) l = 255;
      this.histL[l]++;
    }
    return this.histResult;
  }

  maxRenderSize(): number {
    this.assertAlive();
    const max = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
    return Math.min(max, 16384);
  }

  /**
   * Render the loaded photo through the full develop chain at thumbnail size,
   * for the film and style browser. Returns sRGB-encoded RGBA8 rows top-down
   * (ready for ImageData), or null when no photo is loaded.
   *
   * `mode` decides what the tile is for:
   *  - 'fit' shows the whole frame and answers "what does this stock do to the
   *    colour and tone". It renders from a small proxy of the preview texture,
   *    so a full browser refresh costs a few milliseconds of GPU work rather
   *    than one full-resolution chain per stock. Grain is genuinely invisible
   *    at that magnification, which is also true of the real photograph.
   *  - 'crop100' renders the chain at preview resolution and shows a 1:1 centre
   *    crop, so grain and structure appear at their true size. It costs a full
   *    chain pass, which is fine for the one tile under the cursor.
   */
  renderThumbnail(
    state: EditState, film: FilmRuntime | null,
    outW: number, outH: number, mode: ThumbMode = 'fit',
  ): Uint8ClampedArray | null {
    this.assertAlive();
    const gl = this.gl;
    if (gl.isContextLost() || !this.srcTex) return null;
    const w = Math.max(1, Math.round(outW));
    const h = Math.max(1, Math.round(outH));

    let srcTex = this.srcTex;
    let srcW = this.srcW;
    let srcH = this.srcH;
    let chain = this.thumbChain;
    let tileFilm = film;
    if (mode === 'fit') {
      const proxy = this.ensureThumbSource();
      if (!proxy) return null;
      srcTex = proxy.tex;
      srcW = proxy.w;
      srcH = proxy.h;
      // The runtime's grain and adjacency are sized in preview-texture pixels;
      // this pass renders from a much smaller proxy, so both must be rescaled
      // or grain degenerates into full-amplitude per-pixel speckle. Downscaling
      // by s makes each output pixel the mean of 1/s^2 preview pixels, and the
      // standard deviation of a mean of N independent samples falls by sqrt(N),
      // so sigma scales by s alongside the grain diameter. At tile size that
      // lands well under a pixel and grain becomes invisible — which is exactly
      // what the real photograph looks like at this magnification.
      if (tileFilm && tileFilm.grainAmount > 0) {
        const s = proxy.w / this.srcW;
        const lut = this.thumbSigmaScratch;
        const src = tileFilm.grainSigmaLut;
        for (let i = 0; i < lut.length && i < src.length; i++) lut[i] = src[i] * s;
        tileFilm = {
          ...tileFilm,
          grainSizePx: Math.max(1e-3, tileFilm.grainSizePx * s),
          adjacencyRadiusPx: tileFilm.adjacencyRadiusPx * s,
          grainSigmaLut: lut,
        };
      }
    } else {
      // A 1:1 crop must come from the full-resolution chain, so reuse the
      // preview chain's targets rather than allocating a second set at that
      // size. The next render() overwrites them, which is correct: this call
      // is synchronous and reads its result back before returning.
      chain = this.preview;
    }

    gl.bindVertexArray(this.vao);
    const dev = this.runChain(chain, srcTex, srcW, srcH, state, tileFilm);
    const texSx = dev.lw / dev.w;
    const texSy = dev.lh / dev.h;

    // Region of the developed frame to show, in normalized frame coordinates.
    let u0 = 0;
    let v0 = 0;
    let uw = 1;
    let vh = 1;
    const crop = state.crop;
    if (crop) {
      u0 = crop.x;
      v0 = crop.y;
      uw = crop.w;
      vh = crop.h;
    }
    if (mode === 'crop100') {
      // Centre of the (possibly cropped) frame, sized so one output pixel is
      // one frame pixel.
      const cu = u0 + uw / 2;
      const cv = v0 + vh / 2;
      const halfU = Math.min(uw, w / dev.lw) / 2;
      const halfV = Math.min(vh, h / dev.lh) / 2;
      u0 = cu - halfU;
      v0 = cv - halfV;
      uw = halfU * 2;
      vh = halfV * 2;
    }

    this.thumbTarget = ensureTarget(gl, this.thumbTarget, w, h, gl.RGBA8, gl.NEAREST);
    // Fill the whole tile: aspect is handled by the caller's element box, and
    // letterboxing inside the tile would waste the little space it has.
    this.drawDisplay(this.thumbTarget, w, h, dev.tex, 0, 0, w, h,
      u0 * texSx, v0 * texSy, uw * texSx, vh * texSy, 1 / 255, false);

    const bytes = new Uint8ClampedArray(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.thumbTarget.fbo);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    if (gl.isContextLost()) return null;
    // drawDisplay flips vertically for off-screen targets, so rows already
    // arrive top-down; alpha comes back as rendered, force it opaque.
    for (let i = 3; i < bytes.length; i += 4) bytes[i] = 255;
    // The preview chain was just overwritten in crop100 mode; drop the cached
    // display texture so the next render() rebuilds it instead of compositing
    // a thumbnail-cropped frame onto the stage.
    if (mode === 'crop100') this.lastDispTex = null;
    return bytes;
  }

  renderDisplay(
    state: EditState, film: FilmRuntime | null, outW: number, outH: number,
    opts?: RenderOpts,
  ): Uint8ClampedArray | null {
    this.assertAlive();
    const gl = this.gl;
    if (gl.isContextLost() || !this.srcTex) return null;
    const w = Math.max(1, Math.round(outW));
    const h = Math.max(1, Math.round(outH));
    gl.bindVertexArray(this.vao);
    const dev = this.runChain(this.preview, this.srcTex, this.srcW, this.srcH, state, film);
    const texSx = dev.lw / dev.w;
    const texSy = dev.lh / dev.h;
    const crop = state.crop;
    const showAll = opts?.showUncropped === true;
    const u0 = crop && !showAll ? crop.x : 0;
    const v0 = crop && !showAll ? crop.y : 0;
    const uw = crop && !showAll ? crop.w : 1;
    const vh = crop && !showAll ? crop.h : 1;
    this.thumbTarget = ensureTarget(gl, this.thumbTarget, w, h, gl.RGBA8, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.thumbTarget.fbo);
    gl.viewport(0, 0, w, h);
    gl.clearColor(STAGE_COLOR[0], STAGE_COLOR[1], STAGE_COLOR[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.drawFinish(this.preview, state, this.thumbTarget, w, h, dev.tex, 0, 0, w, h,
      u0 * texSx, v0 * texSy, uw * texSx, vh * texSy, 0, false,
      opts?.clipWarning === true, proofOf(state), gl.RGBA8);
    const bytes = new Uint8ClampedArray(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.thumbTarget.fbo);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    if (gl.isContextLost()) return null;
    for (let i = 3; i < bytes.length; i += 4) bytes[i] = 255;
    // The preview chain was just overwritten; make the next render() rebuild it.
    this.lastDispTex = null;
    return bytes;
  }

  /**
   * Small proxy of the preview texture used for 'fit' thumbnails. Built once
   * per source upload by point-sampling the preview down to THUMB_SRC_MAX on
   * the long edge; tone and colour (what these tiles communicate) survive that
   * intact.
   */
  private ensureThumbSource(): { tex: WebGLTexture; w: number; h: number } | null {
    const gl = this.gl;
    if (!this.srcTex || this.srcW === 0 || this.srcH === 0) return null;
    if (this.thumbSrc && this.thumbSrcGen === this.srcGen) return this.thumbSrc;
    const scale = Math.min(1, THUMB_SRC_MAX / Math.max(this.srcW, this.srcH));
    const w = Math.max(1, Math.round(this.srcW * scale));
    const h = Math.max(1, Math.round(this.srcH * scale));
    this.thumbSrcTarget = ensureTarget(gl, this.thumbSrcTarget, w, h, gl.RGBA32F, gl.LINEAR);
    gl.bindVertexArray(this.vao);
    gl.useProgram(this.pBlit);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.uniform1i(this.loc(this.pBlit, 'uTex'), 0);
    // The source texture is unpadded, so logical UVs are texture UVs. Without
    // this the program keeps whatever uUvScale the halation chain last set (0
    // on a fresh context), and the proxy fills with a single source texel —
    // every browser thumbnail then renders as one flat colour.
    gl.uniform2f(this.loc(this.pBlit, 'uUvScale'), 1, 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.thumbSrcTarget.fbo);
    gl.viewport(0, 0, w, h);
    // VS_FULLSCREEN is a 3-vertex fullscreen triangle, like every other pass.
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.thumbSrc = { tex: this.thumbSrcTarget.tex, w, h };
    this.thumbSrcGen = this.srcGen;
    return this.thumbSrc;
  }

  exportRender(
    source: ExportRenderSource, state: EditState, film: FilmRuntime | null,
    opts: { bitDepth: 8 | 16 },
  ): { data: Uint8Array | Uint16Array; width: number; height: number } {
    this.assertAlive();
    const gl = this.gl;
    if (gl.isContextLost()) {
      throw new Error('gpu: exportRender called on a lost WebGL context; reload the page');
    }
    const { pixels, width, height } = source;
    if (width <= 0 || height <= 0 || pixels.length !== width * height * 4) {
      throw new Error(
        `gpu: exportRender source length ${pixels.length} does not match ` +
        `${width}x${height} RGBA`,
      );
    }
    // Same limit the export module caps against (min(MAX_TEXTURE_SIZE, 16384)).
    const maxTex = this.maxRenderSize();
    const geo = frameGeometry(width, height, state);
    if (Math.max(width, height, geo.bw, geo.bh) > maxTex) {
      throw new Error(
        `gpu: export frame ${geo.bw}x${geo.bh} exceeds the render size limit ${maxTex}`,
      );
    }

    const crop = state.crop;
    const outWEst = Math.max(1, Math.round((crop ? crop.w : 1) * geo.bw));
    const outHEst = Math.max(1, Math.round((crop ? crop.h : 1) * geo.bh));
    const needBytes = estimateExportVramBytes(
      width, height, geo.bw, geo.bh, film, outWEst, outHEst, opts.bitDepth, state,
    );
    if (needBytes > this.exportVramBudgetBytes) {
      const gib = (n: number): string => (n / (1024 * 1024 * 1024)).toFixed(2);
      throw new Error(
        `gpu: export at ${width}x${height} needs ~${gib(needBytes)} GiB of GPU memory, ` +
        `above the ${gib(this.exportVramBudgetBytes)} GiB budget; ` +
        'choose a smaller export size (maxDim)',
      );
    }

    gl.bindVertexArray(this.vao);
    const srcTex = createTex(gl, width, height, gl.RGBA32F, this.srcFilter);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, pixels);

    const targets = emptyChainTargets();
    let final: Target | null = null;
    try {
      const dev = this.runChain(targets, srcTex, width, height, state, film);
      const sx = dev.lw / dev.w; // logical UV -> padded develop texture UV
      const sy = dev.lh / dev.h;

      const u0 = crop ? crop.x : 0;
      const v0 = crop ? crop.y : 0;
      const uw = crop ? crop.w : 1;
      const vh = crop ? crop.h : 1;
      const outW = Math.max(1, Math.round(uw * dev.lw));
      const outH = Math.max(1, Math.round(vh * dev.lh));

      const ifmt = opts.bitDepth === 8 ? gl.RGBA8 : gl.RGBA32F;
      final = ensureTarget(gl, null, outW, outH, ifmt, gl.NEAREST);
      // Dither the 8-bit target at 1/255; the 16-bit target stays clean.
      // Print sharpening happens here and nowhere else — its radius is
      // measured against THIS render's pixel dimensions. Soft proofing is
      // applied with the SAME state-bound matrices and paper values as the
      // preview (exportProofOf only suppresses the gamut-warning paint, which
      // is a screen marker); proofing off resolves to the inactive branch and
      // this render is the unproofed baseline.
      this.drawFinish(targets, state, final, outW, outH, dev.tex, 0, 0, outW, outH,
        u0 * sx, v0 * sy, uw * sx, vh * sy, opts.bitDepth === 8 ? 1 / 255 : 0,
        false, false, exportProofOf(state), ifmt);

      gl.bindFramebuffer(gl.FRAMEBUFFER, final.fbo);
      if (opts.bitDepth === 8) {
        const data = new Uint8Array(outW * outH * 4);
        gl.readPixels(0, 0, outW, outH, gl.RGBA, gl.UNSIGNED_BYTE, data);
        this.assertContextAfterReadback();
        return { data, width: outW, height: outH };
      }
      const readType = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) as number;
      const readFmt = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) as number;
      if (readType !== gl.FLOAT || readFmt !== gl.RGBA) {
        throw new Error(
          'gpu: this WebGL2 implementation does not support RGBA/FLOAT readback ' +
          'required for 16-bit export',
        );
      }
      const floats = new Float32Array(outW * outH * 4);
      gl.readPixels(0, 0, outW, outH, gl.RGBA, gl.FLOAT, floats);
      this.assertContextAfterReadback();
      const data = new Uint16Array(outW * outH * 4);
      for (let i = 0; i < floats.length; i++) {
        let v = floats[i];
        v = v < 0 ? 0 : v > 1 ? 1 : v;
        data[i] = (v * 65535 + 0.5) | 0;
      }
      return { data, width: outW, height: outH };
    } finally {
      gl.deleteTexture(srcTex);
      deleteChain(gl, targets);
      if (final) deleteTarget(gl, final);
    }
  }

  // -------------------------------------------------------- banded export

  /**
   * Set up a banded export (docs/export-scaling.md section 2, contract
   * `GpuPipeline.exportBegin`).
   *
   * What is banded and what is not, stated plainly: the develop CHAIN runs
   * once over the whole frame, exactly as `exportRender` runs it, because
   * halation, adjacency and clarity are global fields and a per-band chain
   * would seam. What bands is everything after it — the display transform,
   * print sharpening, the readback and the encode — which is where the
   * output-resolution memory actually goes: a 16-bit finishing target is
   * 16 B/px and its float readback another 16 B/px, against the 8 B/px of the
   * RGBA16F develop target that is already allocated.
   *
   * The whole-frame limit therefore still applies, and this method enforces it
   * itself rather than letting the export module's dropped clamp turn into a
   * silently truncated render (contract invariant 4).
   */
  exportBegin(
    source: ExportRenderSource, state: EditState, film: FilmRuntime | null,
    opts: { bitDepth: 8 | 16 },
  ): ExportBandSession {
    this.assertAlive();
    const gl = this.gl;
    if (gl.isContextLost()) {
      throw new Error('gpu: exportBegin called on a lost WebGL context; reload the page');
    }
    if (this.exp) throw new Error('gpu: an export band session is already open');
    const { pixels, width, height } = source;
    if (width <= 0 || height <= 0 || pixels.length !== width * height * 4) {
      throw new Error(
        `gpu: exportBegin source length ${pixels.length} does not match ` +
        `${width}x${height} RGBA`,
      );
    }
    const maxTex = this.maxRenderSize();
    const geo = frameGeometry(width, height, state);
    if (Math.max(width, height, geo.bw, geo.bh) > maxTex) {
      throw new Error(
        `gpu: export frame ${geo.bw}x${geo.bh} exceeds the render size limit ${maxTex}`,
      );
    }
    if (opts.bitDepth === 16 && !this.canReadFloat()) {
      throw new Error(
        'gpu: this WebGL2 implementation does not support RGBA/FLOAT readback ' +
        'required for 16-bit export',
      );
    }
    const crop = state.crop;
    const outW = Math.max(1, Math.round((crop ? crop.w : 1) * geo.bw));
    const outH = Math.max(1, Math.round((crop ? crop.h : 1) * geo.bh));

    // Rows per band: whatever keeps the finishing set (band target, and the
    // three print-sharpening targets when it is engaged) inside the band
    // budget. The develop chain's own cost does not depend on this.
    const px = opts.bitDepth === 8 ? 4 : 16;
    const copies = outputSharpenIsInert(state) ? 1 : 4;
    const bandRows = Math.max(1, Math.min(outH,
      Math.floor(EXPORT_BAND_BUDGET_BYTES / Math.max(1, outW * px * copies))));
    const bandCount = Math.ceil(outH / bandRows);

    const needBytes = estimateExportVramBytes(
      width, height, geo.bw, geo.bh, film, outW, Math.min(bandRows + 2 * USM_PAD_MAX, outH),
      opts.bitDepth, state,
    );
    if (needBytes > this.exportVramBudgetBytes) {
      const gib = (n: number): string => (n / (1024 * 1024 * 1024)).toFixed(2);
      throw new Error(
        `gpu: export at ${width}x${height} needs ~${gib(needBytes)} GiB of GPU memory, ` +
        `above the ${gib(this.exportVramBudgetBytes)} GiB budget; ` +
        'choose a smaller export size (maxDim)',
      );
    }

    gl.bindVertexArray(this.vao);
    const srcTex = createTex(gl, width, height, gl.RGBA32F, this.srcFilter);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    // The contract: the caller's Float32Array is consumed here and never read
    // again, because an encoder call between bands can detach it.
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, pixels);

    const targets = emptyChainTargets();
    try {
      const dev = this.runChain(targets, srcTex, width, height, state, film);
      this.exp = {
        targets, srcTex, dev, state, proof: exportProofOf(state), bitDepth: opts.bitDepth,
        outW, outH, bandRows, bandCount, nextBand: 0,
        sx: dev.lw / dev.w, sy: dev.lh / dev.h,
        u0: crop ? crop.x : 0, v0: crop ? crop.y : 0,
        uw: crop ? crop.w : 1, vh: crop ? crop.h : 1,
        band: null, floats: null, data8: null, data16: null,
      };
    } catch (e) {
      // An exportBegin that THROWS cleans up after itself: the export module
      // only pairs exportEnd with a begin that returned.
      gl.deleteTexture(srcTex);
      deleteChain(gl, targets);
      throw e;
    }
    return { width: outW, height: outH, bandRows, bandCount };
  }

  exportRenderBand(index: number): Uint8Array | Uint16Array {
    this.assertAlive();
    const s = this.exp;
    if (!s) throw new Error('gpu: exportRenderBand without an open session');
    if (index !== s.nextBand) {
      throw new Error(`gpu: bands must be rendered in order (wanted ${s.nextBand}, got ${index})`);
    }
    const gl = this.gl;
    if (gl.isContextLost()) {
      throw new Error('gpu: the WebGL context was lost during a banded export; reload the page');
    }
    const y0 = index * s.bandRows;
    const count = Math.min(s.bandRows, s.outH - y0);
    if (count <= 0) throw new Error(`gpu: band ${index} is past the end of the image`);

    // Print sharpening reads across rows, so a band is rendered with enough
    // extra rows above and below for the blur to see its neighbours and the
    // seam to vanish. The 9-tap kernel reaches 4 steps of sigma/2 = 2 sigma.
    const sharpen = !outputSharpenIsInert(s.state);
    const pad = sharpen
      ? Math.min(USM_PAD_MAX,
        Math.ceil(2 * outputRadiusPx(detailOf(s.state), Math.max(s.outW, s.outH))) + 1)
      : 0;
    const padTop = Math.min(pad, y0);
    const padBot = Math.min(pad, s.outH - (y0 + count));
    const vpH = count + padTop + padBot;
    const startRow = y0 - padTop;

    const ifmt = s.bitDepth === 8 ? gl.RGBA8 : gl.RGBA32F;
    gl.bindVertexArray(this.vao);
    s.band = ensureTarget(gl, s.band, s.outW, vpH, ifmt, gl.NEAREST);
    this.drawFinish(
      s.targets, s.state, s.band, s.outW, vpH, s.dev.tex,
      0, -startRow, s.outW, s.outH,
      s.u0 * s.sx, s.v0 * s.sy, s.uw * s.sx, s.vh * s.sy,
      s.bitDepth === 8 ? 1 / 255 : 0, false, false, s.proof, ifmt,
      startRow, Math.max(s.outW, s.outH),
    );

    gl.bindFramebuffer(gl.FRAMEBUFFER, s.band.fbo);
    const samples = count * s.outW * 4;
    if (s.bitDepth === 8) {
      if (!s.data8 || s.data8.length < samples) s.data8 = new Uint8Array(samples);
      gl.readPixels(0, padTop, s.outW, count, gl.RGBA, gl.UNSIGNED_BYTE, s.data8);
      this.assertContextAfterReadback();
      s.nextBand += 1;
      return s.data8.length === samples ? s.data8 : s.data8.subarray(0, samples);
    }
    if (!s.floats || s.floats.length < samples) s.floats = new Float32Array(samples);
    if (!s.data16 || s.data16.length < samples) s.data16 = new Uint16Array(samples);
    gl.readPixels(0, padTop, s.outW, count, gl.RGBA, gl.FLOAT, s.floats);
    this.assertContextAfterReadback();
    const f = s.floats;
    const d = s.data16;
    for (let i = 0; i < samples; i++) {
      let v = f[i];
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      d[i] = (v * 65535 + 0.5) | 0;
    }
    s.nextBand += 1;
    return d.length === samples ? d : d.subarray(0, samples);
  }

  exportEnd(): void {
    const s = this.exp;
    if (!s) return;
    this.exp = null;
    const gl = this.gl;
    gl.deleteTexture(s.srcTex);
    deleteChain(gl, s.targets);
    deleteTarget(gl, s.band);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.exportEnd();
    this.destroyed = true;
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored);
    const gl = this.gl;
    gl.deleteProgram(this.pScene);
    gl.deleteProgram(this.pBright);
    gl.deleteProgram(this.pBlur);
    gl.deleteProgram(this.pBlit);
    gl.deleteProgram(this.pDensity);
    gl.deleteProgram(this.pSpec);
    gl.deleteProgram(this.pDevelop);
    gl.deleteProgram(this.pDisplay);
    gl.deleteProgram(this.pMask);
    gl.deleteProgram(this.pLens);
    gl.deleteProgram(this.pNr);
    gl.deleteProgram(this.pVc);
    gl.deleteProgram(this.pUsm);
    if (this.srcTex) gl.deleteTexture(this.srcTex);
    gl.deleteTexture(this.curveTex);
    gl.deleteTexture(this.filmLutTex);
    gl.deleteTexture(this.sigmaTex);
    gl.deleteTexture(this.silverTex);
    gl.deleteTexture(this.lamTex);
    gl.deleteTexture(this.dtTex);
    gl.deleteTexture(this.blackTex);
    deleteTarget(gl, this.specTarget);
    deleteTarget(gl, this.probeTarget);
    deleteChain(gl, this.preview);
    deleteChain(gl, this.thumbChain);
    deleteTarget(gl, this.maskAtlas);
    deleteTarget(gl, this.thumbTarget);
    deleteTarget(gl, this.thumbSrcTarget);
    deleteTarget(gl, this.histTarget);
    gl.deleteVertexArray(this.vao);
    this.lastDispTex = null;
  }

  // ------------------------------------------------------------------ passes

  /**
   * Run P0 scene -> halation chain -> P4 develop into `t`. Returns the
   * develop target (linear Rec.2020, rotated frame with crop NOT applied).
   * Identical code path for preview and export.
   */
  private runChain(
    t: ChainTargets, srcTex: WebGLTexture, srcW: number, srcH: number,
    state: EditState, film: FilmRuntime | null,
  ): Target {
    const gl = this.gl;
    const geo = frameGeometry(srcW, srcH, state);
    const { bw, bh } = geo;
    this.chainWork.draws = 0;
    this.chainWork.maskTiles = 0;

    // --- pre-film prep: lens corrections, noise reduction, capture sharpening
    const prepTex = this.runPrep(t, srcTex, srcW, srcH, state);

    // Chain targets are padded (64-px granularity, allocate-on-grow) so a
    // rotate drag whose bbox changes by a pixel does not reallocate textures
    // every frame. Rendering uses the logical viewport; sampling scales UVs
    // by logical/alloc, and the padding band is kept cleared to vec4(0) —
    // the same value the scene pass writes outside the frame — so bilinear
    // taps across the logical edge stay consistent.
    // --- P0 scene ---
    t.scene = ensureTargetPadded(gl, t.scene, bw, bh, gl.RGBA16F, gl.LINEAR);
    gl.useProgram(this.pScene);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, prepTex);
    gl.uniform2f(this.loc(this.pScene, 'uOriented'), geo.ow, geo.oh);
    gl.uniform2f(this.loc(this.pScene, 'uFrame'), bw, bh);
    gl.uniform1f(this.loc(this.pScene, 'uRot'), (totalRotateDeg(state) * Math.PI) / 180);
    const perspOn = !perspectiveIsInert(state);
    gl.uniform1i(this.loc(this.pScene, 'uPerspOn'), perspOn ? 1 : 0);
    if (perspOn) {
      writePerspectiveParams(state, this.perspP);
      const p = this.perspP;
      gl.uniform4f(this.loc(this.pScene, 'uPersp'), p.kv, p.kh, p.ax, p.ay);
      gl.uniform1f(this.loc(this.pScene, 'uZoom'), p.zoom);
    }
    gl.uniform1i(this.loc(this.pScene, 'uOrient'), (state.orient / 90) | 0);
    gl.uniform2f(this.loc(this.pScene, 'uFlip'), state.flipH ? -1 : 1, state.flipV ? -1 : 1);
    if (state.tempK !== this.lastTempK || state.tint !== this.lastTint) {
      computeWbMatrix(state.tempK, state.tint, this.wbMat);
      this.lastTempK = state.tempK;
      this.lastTint = state.tint;
    }
    gl.uniformMatrix3fv(this.loc(this.pScene, 'uWb'), true, this.wbMat);
    gl.uniform1f(this.loc(this.pScene, 'uExposure'), Math.pow(2, state.exposureEv));
    gl.uniform4f(this.loc(this.pScene, 'uRegions'),
      state.highlights / 100, state.shadows / 100, state.whites / 100, state.blacks / 100);
    gl.uniform1f(this.loc(this.pScene, 'uContrast'), state.contrast / 100);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.scene.fbo);
    this.clearPadding(t.scene);
    gl.viewport(0, 0, bw, bh);
    this.chainDraw();

    // --- halation chain (skipped entirely when it cannot contribute) ---
    const halOn = film !== null && film.halationStrength > 0;
    const halPsf = halationPsfOf(film);
    if (halOn) {
      let levelSrc: Target = t.scene;
      for (let i = 0; i < HAL_LEVELS; i++) {
        const lw = Math.max(1, Math.ceil(bw / (2 << i)));
        const lh = Math.max(1, Math.ceil(bh / (2 << i)));
        t.tmpA[i] = ensureTargetPadded(gl, t.tmpA[i], lw, lh, gl.RGBA16F, gl.LINEAR);
        t.tmpB[i] = ensureTargetPadded(gl, t.tmpB[i], lw, lh, gl.RGBA16F, gl.LINEAR);
        t.hal[i] = ensureTargetPadded(gl, t.hal[i], lw, lh, gl.RGBA16F, gl.LINEAR);
        const a = t.tmpA[i]!;
        const b = t.tmpB[i]!;
        const lvl = t.hal[i]!;
        // Downsample into the level (level 0 also applies the bright-pass).
        const down = i === 0 ? this.pBright : this.pBlit;
        gl.useProgram(down);
        gl.uniform2f(this.loc(down, 'uUvScale'),
          levelSrc.lw / levelSrc.w, levelSrc.lh / levelSrc.h);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, levelSrc.tex);
        gl.bindFramebuffer(gl.FRAMEBUFFER, a.fbo);
        this.clearPadding(a);
        gl.viewport(0, 0, lw, lh);
        this.chainDraw();
        // Separable Gaussian: horizontal then vertical. uStep/uUvScale/uUvMax
        // are in the INPUT texture's alloc-normalized UV space. One texel per
        // step is the fixed ladder (cumulative sigma 4.0 / 8.94 / 18.33 source
        // px); a runtime carrying a halation PSF sets the step from the
        // stock's own geometry instead, so a CineStill halo is genuinely wider
        // than a Portra one rather than merely stronger.
        const stepTx = halPsf ? halStepTexels(halPsf.sigmaPx, i) : 1;
        gl.useProgram(this.pBlur);
        gl.bindTexture(gl.TEXTURE_2D, a.tex);
        gl.uniform2f(this.loc(this.pBlur, 'uUvScale'), lw / a.w, lh / a.h);
        gl.uniform2f(this.loc(this.pBlur, 'uUvMax'), (lw - 0.5) / a.w, (lh - 0.5) / a.h);
        gl.uniform2f(this.loc(this.pBlur, 'uStep'), stepTx / a.w, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo);
        this.clearPadding(b);
        gl.viewport(0, 0, lw, lh);
        this.chainDraw();
        gl.bindTexture(gl.TEXTURE_2D, b.tex);
        gl.uniform2f(this.loc(this.pBlur, 'uUvScale'), lw / b.w, lh / b.h);
        gl.uniform2f(this.loc(this.pBlur, 'uUvMax'), (lw - 0.5) / b.w, (lh - 0.5) / b.h);
        gl.uniform2f(this.loc(this.pBlur, 'uStep'), 0, stepTx / b.h);
        gl.bindFramebuffer(gl.FRAMEBUFFER, lvl.fbo);
        this.clearPadding(lvl);
        gl.viewport(0, 0, lw, lh);
        this.chainDraw();
        levelSrc = lvl;
      }
    }

    // --- specular measurement for automatic halation (1x1) ---
    // docs/product.md finding 6: halation strength derived from the frame
    // instead of tuned per image. One fragment stratified-samples the scene
    // through the same bright-pass knee the halation source uses and reports
    // the coverage-weighted fraction of the frame above it.
    const specOn = halOn && halationAutoOf(film);
    if (specOn) {
      this.specTarget = ensureTarget(gl, this.specTarget, 1, 1, gl.RGBA16F, gl.NEAREST);
      gl.useProgram(this.pSpec);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, t.scene.tex);
      gl.uniform2f(this.loc(this.pSpec, 'uUvScale'),
        t.scene.lw / t.scene.w, t.scene.lh / t.scene.h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.specTarget.fbo);
      gl.viewport(0, 0, 1, 1);
      this.chainDraw();
    }

    // --- adjacency density chain (skipped entirely when disabled) ---
    // Half-res coverage-weighted density proxy of the scene: R = D * a,
    // G = a, with D = min(-log10(max(luma, 1e-6)), 3.0) and a = scene alpha
    // (0 outside the rotated source rect), then a separable Gaussian at
    // sigma = adjacencyRadiusPx / 2 (full-res px) over both channels. The
    // develop pass reconstructs the in-frame-only blur as R / G, computes
    // the matching per-pixel proxy itself and applies
    // D' = D + amount * (D_pixel - D_blur) in the density domain.
    const adjOn = film !== null && film.adjacencyAmount > 0;
    if (adjOn) {
      const aw = Math.max(1, Math.ceil(bw / 2));
      const ah = Math.max(1, Math.ceil(bh / 2));
      t.adjA = ensureTargetPadded(gl, t.adjA, aw, ah, gl.RGBA16F, gl.LINEAR);
      t.adjB = ensureTargetPadded(gl, t.adjB, aw, ah, gl.RGBA16F, gl.LINEAR);
      const a = t.adjA;
      const b = t.adjB;
      gl.useProgram(this.pDensity);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, t.scene.tex);
      gl.uniform2f(this.loc(this.pDensity, 'uUvScale'),
        t.scene.lw / t.scene.w, t.scene.lh / t.scene.h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, a.fbo);
      this.clearPadding(a);
      gl.viewport(0, 0, aw, ah);
      this.chainDraw();
      // The 9-tap kernel has sigma 2.0 in units of uStep; the target is at
      // half resolution, so sigmaHalf = radiusPx/2/2 and step = sigmaHalf/2
      // texels. Clamped to [0.35, 10] half-res px: below, the blur vanishes
      // against bilinear filtering; above, step > 5 texels undersamples the
      // kernel (limits the diffusion length to ~40 full-res px, plenty for
      // the ~150 um physical scale).
      const sigmaHalf = Math.min(Math.max(film.adjacencyRadiusPx / 4, 0.35), 10);
      const stepTx = sigmaHalf / 2;
      gl.useProgram(this.pBlur);
      gl.bindTexture(gl.TEXTURE_2D, a.tex);
      gl.uniform2f(this.loc(this.pBlur, 'uUvScale'), aw / a.w, ah / a.h);
      gl.uniform2f(this.loc(this.pBlur, 'uUvMax'), (aw - 0.5) / a.w, (ah - 0.5) / a.h);
      gl.uniform2f(this.loc(this.pBlur, 'uStep'), stepTx / a.w, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo);
      this.clearPadding(b);
      gl.viewport(0, 0, aw, ah);
      this.chainDraw();
      gl.bindTexture(gl.TEXTURE_2D, b.tex);
      gl.uniform2f(this.loc(this.pBlur, 'uUvScale'), aw / b.w, ah / b.h);
      gl.uniform2f(this.loc(this.pBlur, 'uUvMax'), (aw - 0.5) / b.w, (ah - 0.5) / b.h);
      gl.uniform2f(this.loc(this.pBlur, 'uStep'), 0, stepTx / b.h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, a.fbo);
      this.clearPadding(a);
      gl.viewport(0, 0, aw, ah);
      this.chainDraw();
      // Final blurred density proxy lives in t.adjA.
    }

    // --- local adjustments: mask atlas + clarity blur -------------------------
    // Both are skipped entirely when the photograph has no local work, which is
    // what keeps a mask-free render byte-identical to the pre-darkroom pipeline.
    const maskList = maskListOf(state);
    const crop = state.crop;
    const maskAspect = crop
      ? (crop.w * bw) / Math.max(crop.h * bh, 1e-6)
      : bw / Math.max(bh, 1);
    if (maskList.length > 0) this.ensureMaskAtlas(maskList, maskAspect);
    const clarityOn = maskList.some((m) => m.adjust.clarity !== 0);
    if (clarityOn) this.runClarityChain(t, bw, bh);

    // --- LUT maintenance (rebuilt only when inputs change) ---
    const ch = curveHash(state.curve);
    if (!this.curveUploaded || ch !== this.lastCurveHash) {
      buildCurveLut(state.curve, this.curveScratch);
      gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CURVE_LUT_SIZE, 4,
        gl.RED, gl.FLOAT, this.curveScratch);
      this.lastCurveHash = ch;
      this.curveUploaded = true;
    }
    if (film !== null && film !== this.lastFilm) {
      const s = this.filmLutScratch;
      for (let i = 0; i < CURVE_LUT_SIZE; i++) {
        s[i * 4] = film.lut[i * 3];
        s[i * 4 + 1] = film.lut[i * 3 + 1];
        s[i * 4 + 2] = film.lut[i * 3 + 2];
        s[i * 4 + 3] = 1;
      }
      gl.bindTexture(gl.TEXTURE_2D, this.filmLutTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CURVE_LUT_SIZE, 1, gl.RGBA, gl.FLOAT, s);
      gl.bindTexture(gl.TEXTURE_2D, this.sigmaTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CURVE_LUT_SIZE, 1,
        gl.RED, gl.FLOAT, film.grainSigmaLut);
      if (film.silverLut) {
        gl.bindTexture(gl.TEXTURE_2D, this.silverTex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CURVE_LUT_SIZE, 1,
          gl.RED, gl.FLOAT, film.silverLut);
      }
      const g = grainOf(film);
      if (g) {
        const gs = this.grainLutScratch;
        for (let i = 0; i < CURVE_LUT_SIZE; i++) {
          gs[i * 4] = g.lambdaLut[i * 3];
          gs[i * 4 + 1] = g.lambdaLut[i * 3 + 1];
          gs[i * 4 + 2] = g.lambdaLut[i * 3 + 2];
          gs[i * 4 + 3] = 1;
        }
        gl.bindTexture(gl.TEXTURE_2D, this.lamTex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CURVE_LUT_SIZE, 1, gl.RGBA, gl.FLOAT, gs);
        for (let i = 0; i < CURVE_LUT_SIZE; i++) {
          gs[i * 4] = g.dtPerDLut[i * 3];
          gs[i * 4 + 1] = g.dtPerDLut[i * 3 + 1];
          gs[i * 4 + 2] = g.dtPerDLut[i * 3 + 2];
          gs[i * 4 + 3] = 1;
        }
        gl.bindTexture(gl.TEXTURE_2D, this.dtTex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CURVE_LUT_SIZE, 1, gl.RGBA, gl.FLOAT, gs);
      }
      this.lastFilm = film;
    }

    // --- P4 develop ---
    t.develop = ensureTargetPadded(gl, t.develop, bw, bh, gl.RGBA16F, gl.LINEAR);
    gl.useProgram(this.pDevelop);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, t.scene.tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, film ? this.filmLutTex : this.blackTex);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, film ? this.sigmaTex : this.blackTex);
    for (let i = 0; i < HAL_LEVELS; i++) {
      gl.activeTexture(gl.TEXTURE4 + i);
      gl.bindTexture(gl.TEXTURE_2D, halOn ? t.hal[i]!.tex : this.blackTex);
    }
    const silverOn = film !== null && film.silverRetain > 0 && film.silverLut !== null;
    const grain = grainOf(film);
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, adjOn ? t.adjA!.tex : this.blackTex);
    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, silverOn ? this.silverTex : this.blackTex);
    gl.activeTexture(gl.TEXTURE9);
    gl.bindTexture(gl.TEXTURE_2D, grain ? this.lamTex : this.blackTex);
    gl.activeTexture(gl.TEXTURE10);
    gl.bindTexture(gl.TEXTURE_2D, grain ? this.dtTex : this.blackTex);
    gl.activeTexture(gl.TEXTURE11);
    gl.bindTexture(gl.TEXTURE_2D, specOn ? this.specTarget!.tex : this.blackTex);
    gl.activeTexture(gl.TEXTURE12);
    gl.bindTexture(gl.TEXTURE_2D, this.maskAtlas ? this.maskAtlas.tex : this.blackTex);
    gl.activeTexture(gl.TEXTURE13);
    gl.bindTexture(gl.TEXTURE_2D, clarityOn ? t.loc[CLARITY_LEVELS - 1]!.tex : this.blackTex);
    gl.activeTexture(gl.TEXTURE0);

    gl.uniform2f(this.loc(this.pDevelop, 'uSceneScale'),
      t.scene.lw / t.scene.w, t.scene.lh / t.scene.h);
    for (let i = 0; i < HAL_LEVELS; i++) {
      const lvl = halOn ? t.hal[i]! : null;
      // For the 1x1 black fallback the scale/clamp are identity.
      gl.uniform4f(this.loc(this.pDevelop, `uHalScale${i}`),
        lvl ? lvl.lw / lvl.w : 1, lvl ? lvl.lh / lvl.h : 1,
        lvl ? (lvl.lw - 0.5) / lvl.w : 1, lvl ? (lvl.lh - 0.5) / lvl.h : 1);
    }
    const adjT = adjOn ? t.adjA! : null;
    gl.uniform4f(this.loc(this.pDevelop, 'uAdjScale'),
      adjT ? adjT.lw / adjT.w : 1, adjT ? adjT.lh / adjT.h : 1,
      adjT ? (adjT.lw - 0.5) / adjT.w : 1, adjT ? (adjT.lh - 0.5) / adjT.h : 1);
    gl.uniform1f(this.loc(this.pDevelop, 'uAdjAmount'), adjOn ? film!.adjacencyAmount : 0);
    gl.uniform1f(this.loc(this.pDevelop, 'uSilverRetain'),
      silverOn ? film!.silverRetain : 0);
    gl.uniform2f(this.loc(this.pDevelop, 'uFrame'), bw, bh);
    const halW = halPsf ? halPsf.weights : HAL_WEIGHTS;
    const halT = halPsf ? halPsf.tint : HALATION_TINT;
    gl.uniform3f(this.loc(this.pDevelop, 'uHalWeights'),
      halOn ? halW[0] : 0, halOn ? halW[1] : 0, halOn ? halW[2] : 0);
    const hs = film ? film.halationStrength : 0;
    this.halTintScratch[0] = halT[0] * hs;
    this.halTintScratch[1] = halT[1] * hs;
    this.halTintScratch[2] = halT[2] * hs;
    gl.uniform3fv(this.loc(this.pDevelop, 'uHalTint'), this.halTintScratch);
    gl.uniform1i(this.loc(this.pDevelop, 'uFilmOn'), film ? 1 : 0);
    gl.uniform1i(this.loc(this.pDevelop, 'uMono'), film && film.bwWeights ? 1 : 0);
    gl.uniform3fv(this.loc(this.pDevelop, 'uBwWeights'),
      film && film.bwWeights ? film.bwWeights : this.bwFallback);
    gl.uniformMatrix3fv(this.loc(this.pDevelop, 'uDyeMatrix'), true,
      film ? film.dyeMatrix : this.identity9);
    // Spectral taking matrix (docs/film-physics.md section 2): the scene value
    // the film actually integrates through its three sensitised layers. Rows
    // sum to 1 and it is identity without spectra, so it is bound
    // unconditionally rather than branched on.
    gl.uniformMatrix3fv(this.loc(this.pDevelop, 'uTakingMatrix'), true,
      takingMatrixOf(film) ?? this.identity9);
    gl.uniform3fv(this.loc(this.pDevelop, 'uBaseTint'), film ? film.baseTint : this.ones3);
    gl.uniform1f(this.loc(this.pDevelop, 'uFilmStrength'), film ? film.filmStrength : 0);
    gl.uniform1f(this.loc(this.pDevelop, 'uGrainAmount'), film ? film.grainAmount : 0);
    gl.uniform1f(this.loc(this.pDevelop, 'uGrainSizePx'),
      film ? Math.max(film.grainSizePx, 1e-6) : 1);
    gl.uniform1ui(this.loc(this.pDevelop, 'uGrainSeed'), film ? film.grainSeed >>> 0 : 0);
    // Grain mode: 0 off, 1 legacy calibrated-sigma noise (runtimes without the
    // boolean-grain extension), 2 boolean point process.
    const grainOn = film !== null && film.grainAmount > 0;
    gl.uniform1i(this.loc(this.pDevelop, 'uGrainMode'),
      !grainOn ? 0 : grain ? 2 : 1);
    if (grain) {
      // The Monte-Carlo aperture integration only runs where the lattice is
      // resolvable; the sample count follows how many cells a pixel spans.
      const cellPx = Math.max(film!.grainSizePx, 1e-6)
        * Math.max(grain.layerScale[0], Math.max(grain.layerScale[1], grain.layerScale[2]));
      const samples = cellPx < GRAIN_MC_MIN_CELL_PX ? 0
        : cellPx >= 1 ? GRAIN_MC_SAMPLES_COARSE : GRAIN_MC_SAMPLES_FINE;
      gl.uniform1f(this.loc(this.pDevelop, 'uGrainKappa'), grain.kappa);
      gl.uniform1f(this.loc(this.pDevelop, 'uGrainPsi'), grain.areaShape);
      gl.uniform1f(this.loc(this.pDevelop, 'uGrainRadCells'), grain.radiusCells);
      gl.uniform1f(this.loc(this.pDevelop, 'uGrainLogSigma'), grain.radiusLogSigma);
      gl.uniform1f(this.loc(this.pDevelop, 'uGrainRadTrunc'), grain.radiusTrunc);
      gl.uniform2f(this.loc(this.pDevelop, 'uGrainClump'), grain.clumpCells, grain.clumpAmp);
      gl.uniform3fv(this.loc(this.pDevelop, 'uGrainLayer'), grain.layerScale);
      gl.uniform1f(this.loc(this.pDevelop, 'uGrainSoft'), grain.softEdge);
      gl.uniform1i(this.loc(this.pDevelop, 'uGrainSamples'), Math.max(samples, 1));
    }
    gl.uniform1f(this.loc(this.pDevelop, 'uHalAuto'), specOn ? 1 : 0);
    gl.uniform1f(this.loc(this.pDevelop, 'uVibrance'), state.vibrance / 100);
    gl.uniform1f(this.loc(this.pDevelop, 'uSaturation'), state.saturation / 100);
    // Colour head + eight-range editor. Both are skipped by a uniform flag when
    // neutral, so a photograph that never opened the Colour panel renders the
    // v0.6 develop pass unchanged.
    writeColorParams(state, this.colorP);
    const cp = this.colorP;
    gl.uniform1i(this.loc(this.pDevelop, 'uWheelsOn'), cp.wheelsActive ? 1 : 0);
    gl.uniform1i(this.loc(this.pDevelop, 'uHslOn'), cp.hslActive ? 1 : 0);
    if (cp.wheelsActive) {
      gl.uniform3fv(this.loc(this.pDevelop, 'uCLift'), cp.lift);
      gl.uniform3fv(this.loc(this.pDevelop, 'uCGamma'), cp.gamma);
      gl.uniform3fv(this.loc(this.pDevelop, 'uCGain'), cp.gain);
    }
    if (cp.hslActive) {
      gl.uniform1fv(this.loc(this.pDevelop, 'uHslHue[0]'), cp.hue);
      gl.uniform1fv(this.loc(this.pDevelop, 'uHslSat[0]'), cp.sat);
      gl.uniform1fv(this.loc(this.pDevelop, 'uHslLum[0]'), cp.lum);
      gl.uniform1fv(this.loc(this.pDevelop, 'uHslC[0]'), HSL_CENTERS_WORKING);
      gl.uniform1fv(this.loc(this.pDevelop, 'uHslWL[0]'), HSL_WIDTH_LEFT);
      gl.uniform1fv(this.loc(this.pDevelop, 'uHslWR[0]'), HSL_WIDTH_RIGHT);
    }
    this.setMaskUniforms(maskList, state, clarityOn ? t.loc[CLARITY_LEVELS - 1]! : null);
    gl.uniform4f(this.loc(this.pDevelop, 'uCrop'),
      crop ? crop.x : 0, crop ? crop.y : 0, crop ? crop.w : 1, crop ? crop.h : 1);
    gl.uniform4f(this.loc(this.pDevelop, 'uVig'),
      state.vignetteAmount / 100, state.vignetteMidpoint / 100,
      state.vignetteRoundness / 100, state.vignetteFeather / 100);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.develop.fbo);
    this.clearPadding(t.develop);
    gl.viewport(0, 0, bw, bh);
    this.chainDraw();

    return t.develop;
  }

  // --------------------------------------------- detail and lens (pre-film)

  /**
   * Everything that happens to the picture BEFORE the film block: lens
   * corrections, noise reduction and capture sharpening, all at source
   * resolution and in source geometry.
   *
   * The order is the substance of docs/darkroom.md section 4. Noise reduction
   * runs here, on the scanner's or the sensor's noise, and the film block's
   * grain is added hundreds of lines later — so raising noise reduction cannot
   * touch the grain the photographer asked for. That is asserted, not assumed
   * (`optics.selftest.ts`, "grain amplitude unchanged").
   *
   * Returns the texture the scene pass should read: the source itself when
   * every one of these controls is at its default, in which case not one
   * target is allocated and not one draw is issued.
   */
  private runPrep(
    t: ChainTargets, srcTex: WebGLTexture, w: number, h: number, state: EditState,
  ): WebGLTexture {
    const gl = this.gl;
    const lensOn = !lensIsInert(state);
    const nrOn = !noiseIsInert(state);
    const capOn = !captureIsInert(state);
    if (!lensOn && !nrOn && !capOn) return srcTex;
    // Radii specified in SOURCE pixels must be scaled to whatever resolution
    // this pass is rendering at, or the downscaled develop preview sharpens and
    // smooths harder than the exported file (grain and adjacency are scaled the
    // same way at the integration seam).
    writeDetailParams(state, this.detailP,
      this.fullSourceWidth > 0 ? w / this.fullSourceWidth : 1);
    const dp = this.detailP;
    const need = (i: number): Target => {
      t.det[i] = ensureTarget(gl, t.det[i], w, h, gl.RGBA16F, gl.LINEAR);
      return t.det[i];
    };
    const draw = (dst: Target): void => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.viewport(0, 0, w, h);
      this.chainDraw();
    };
    let cur = srcTex;

    if (lensOn) {
      writeLensParams(state, this.lensP);
      const lp = this.lensP;
      const dst = need(DET_LENS);
      gl.useProgram(this.pLens);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, cur);
      gl.uniform2f(this.loc(this.pLens, 'uDims'), w, h);
      gl.uniform4f(this.loc(this.pLens, 'uLens'), lp.k, lp.caR, lp.caB, lp.vignette);
      draw(dst);
      cur = dst.tex;
    }

    if (nrOn) {
      const dst = need(DET_NR);
      gl.useProgram(this.pNr);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, cur);
      gl.uniform2f(this.loc(this.pNr, 'uTexel'), 1 / w, 1 / h);
      gl.uniform4f(this.loc(this.pNr, 'uNr'),
        dp.nrStepPx, dp.nrLumaSigma, dp.nrChromaSigma, dp.defringe);
      gl.uniform2f(this.loc(this.pNr, 'uNrMix'), dp.nrLumaMix, dp.nrChromaMix);
      draw(dst);
      cur = dst.tex;
    }

    if (capOn) {
      // Two Van Cittert iterations against a Gaussian PSF of the stated
      // radius: e1 = x + a(x - G x), e2 = e1 + a(x - G e1).
      const x = cur;
      const tmp = need(DET_TMP);
      const blur = need(DET_BLUR);
      const est = need(DET_EST);
      this.blurGauss(tmp, blur, x, w, h, dp.captureSigmaPx);
      const vc = (xTex: WebGLTexture, estTex: WebGLTexture, blurTex: WebGLTexture,
        dst: Target): void => {
        gl.useProgram(this.pVc);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, xTex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, estTex);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, blurTex);
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform1f(this.loc(this.pVc, 'uGain'), dp.captureGain);
        gl.uniform1f(this.loc(this.pVc, 'uClamp'), CAPTURE_CLAMP_STOPS);
        draw(dst);
      };
      vc(x, x, blur.tex, est);
      this.blurGauss(tmp, blur, est.tex, w, h, dp.captureSigmaPx);
      // tmp is free again once the second blur has been resolved into `blur`.
      vc(x, est.tex, blur.tex, tmp);
      cur = tmp.tex;
    }
    return cur;
  }

  /**
   * Separable Gaussian of `srcTex` (exact w x h) into `dst`, via `tmp`. The
   * 9-tap kernel is sigma 2.0 in units of its step, so a step of sigma/2 texels
   * gives a Gaussian of `sigmaPx` pixels, truncated at 2 sigma.
   */
  private blurGauss(
    tmp: Target, dst: Target, srcTex: WebGLTexture, w: number, h: number, sigmaPx: number,
  ): void {
    const gl = this.gl;
    const step = Math.min(Math.max(sigmaPx / 2, 0.15), 5);
    gl.useProgram(this.pBlur);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform2f(this.loc(this.pBlur, 'uUvScale'), 1, 1);
    gl.uniform2f(this.loc(this.pBlur, 'uUvMax'), (w - 0.5) / w, (h - 0.5) / h);
    gl.uniform2f(this.loc(this.pBlur, 'uStep'), step / w, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, tmp.fbo);
    gl.viewport(0, 0, w, h);
    this.chainDraw();
    gl.bindTexture(gl.TEXTURE_2D, tmp.tex);
    gl.uniform2f(this.loc(this.pBlur, 'uStep'), 0, step / h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, w, h);
    this.chainDraw();
  }

  // ------------------------------------------------- local adjustments (masks)

  /**
   * Rebuild the tiles of the R8 mask atlas whose mask changed.
   *
   * A tile holds one mask's coverage over the normalized CROPPED frame, so it
   * is resolution-independent: preview, browser tile and export all sample the
   * same atlas, and it only has to be rebuilt when a shape (or the cropped
   * frame's aspect ratio, which the shapes are measured against) changes.
   * Radial and linear masks are drawn by `FS_MASK`; brush masks are rasterized
   * by the masks module — their strokes are data, not uniforms — and uploaded.
   * Luminosity masks own no tile: they are evaluated per fragment against the
   * render's own luminance.
   */
  private ensureMaskAtlas(list: LocalAdjustment[], aspect: number): void {
    const gl = this.gl;
    // One tile per mask, sized to the device but capped: a feathered mask is
    // smooth, so the tile only has to resolve the sharpest edge a mask can
    // have (see NOTES.md judgment call 13).
    const maxTex = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) as number, 16384);
    const tile = Math.max(MASK_TILE_MIN,
      Math.min(MASK_TILE_MAX, Math.floor(maxTex / MASK_ATLAS_COLS)));
    if (!this.maskAtlas || this.maskTile !== tile) {
      deleteTarget(gl, this.maskAtlas);
      this.maskAtlas = ensureTarget(gl, null, tile * MASK_ATLAS_COLS,
        tile * MASK_ATLAS_ROWS, gl.R8, gl.LINEAR);
      this.maskTile = tile;
      this.maskKeys.fill('');
    }
    // Aspect is quantized: preview and export round their frame dimensions
    // independently, and a 1e-4 difference must not rebuild every tile.
    const aspectKey = Math.round(aspect * 1000);
    let programBound = false;
    for (let i = 0; i < list.length; i++) {
      const shape = list[i].shape;
      if (shape.kind === 'luminosity') {
        this.maskKeys[i] = '';
        continue;
      }
      const key = `${aspectKey}|${shapeDigest(shape)}`;
      if (this.maskKeys[i] === key) continue;
      this.maskKeys[i] = key;
      this.chainWork.maskTiles += 1;
      const tx = (i % MASK_ATLAS_COLS) * tile;
      const ty = Math.floor(i / MASK_ATLAS_COLS) * tile;
      if (shape.kind === 'brush') {
        const cov = rasterizeMask(shape, tile, tile, undefined, aspect);
        this.maskBytes = coverageToBytes(cov, this.maskBytes ?? undefined);
        gl.bindTexture(gl.TEXTURE_2D, this.maskAtlas.tex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, tx, ty, tile, tile,
          gl.RED, gl.UNSIGNED_BYTE, this.maskBytes);
        continue;
      }
      if (!programBound) {
        gl.useProgram(this.pMask);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskAtlas.fbo);
        programBound = true;
      }
      if (shape.kind === 'radial') {
        gl.uniform1i(this.loc(this.pMask, 'uKind'), 0);
        gl.uniform4f(this.loc(this.pMask, 'uShape'),
          shape.cx, shape.cy, shape.rx, shape.ry);
        gl.uniform4f(this.loc(this.pMask, 'uParam'),
          (shape.angle * Math.PI) / 180, shape.feather, shape.inside ? 1 : 0, aspect);
      } else {
        gl.uniform1i(this.loc(this.pMask, 'uKind'), 1);
        gl.uniform4f(this.loc(this.pMask, 'uShape'),
          shape.x0, shape.y0, shape.x1, shape.y1);
        gl.uniform4f(this.loc(this.pMask, 'uParam'), 0, 0, 1, aspect);
      }
      gl.viewport(tx, ty, tile, tile);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    // Tiles past the current mask count keep whatever they held; the develop
    // pass never reads them (the loop stops at uMaskCount). Their cache keys
    // are cleared so a later mask in that slot is always redrawn.
    for (let i = list.length; i < MASK_LIMIT; i++) this.maskKeys[i] = '';
  }

  /**
   * Blurred luminance source for local clarity: the scene downsampled to 1/8
   * and Gaussian-blurred there. Working at 1/8 keeps the 9-tap kernel's step
   * near one texel for a radius of 1% of the long edge — a mid-frequency
   * reference, not an edge detector.
   */
  private runClarityChain(t: ChainTargets, bw: number, bh: number): void {
    const gl = this.gl;
    let src: Target = t.scene!;
    for (let i = 0; i < CLARITY_LEVELS; i++) {
      const lw = Math.max(1, Math.ceil(bw / (2 << i)));
      const lh = Math.max(1, Math.ceil(bh / (2 << i)));
      t.loc[i] = ensureTargetPadded(gl, t.loc[i], lw, lh, gl.RGBA16F, gl.LINEAR);
      const dst = t.loc[i]!;
      gl.useProgram(this.pBlit);
      gl.uniform2f(this.loc(this.pBlit, 'uUvScale'), src.lw / src.w, src.lh / src.h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, src.tex);
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      this.clearPadding(dst);
      gl.viewport(0, 0, lw, lh);
      this.chainDraw();
      src = dst;
    }
    const fine = t.loc[CLARITY_LEVELS - 1]!;
    const lw = fine.lw;
    const lh = fine.lh;
    t.locT = ensureTargetPadded(gl, t.locT, lw, lh, gl.RGBA16F, gl.LINEAR);
    const tmp = t.locT;
    // Kernel sigma is 2.0 in units of uStep; the level is at 1/8 resolution.
    const sigma = (CLARITY_SIGMA_FRAC * Math.max(bw, bh)) / (1 << CLARITY_LEVELS);
    const stepTx = Math.min(Math.max(sigma / 2, 0.35), 5);
    gl.useProgram(this.pBlur);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, fine.tex);
    gl.uniform2f(this.loc(this.pBlur, 'uUvScale'), lw / fine.w, lh / fine.h);
    gl.uniform2f(this.loc(this.pBlur, 'uUvMax'), (lw - 0.5) / fine.w, (lh - 0.5) / fine.h);
    gl.uniform2f(this.loc(this.pBlur, 'uStep'), stepTx / fine.w, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, tmp.fbo);
    this.clearPadding(tmp);
    gl.viewport(0, 0, lw, lh);
    this.chainDraw();
    gl.bindTexture(gl.TEXTURE_2D, tmp.tex);
    gl.uniform2f(this.loc(this.pBlur, 'uUvScale'), lw / tmp.w, lh / tmp.h);
    gl.uniform2f(this.loc(this.pBlur, 'uUvMax'), (lw - 0.5) / tmp.w, (lh - 0.5) / tmp.h);
    gl.uniform2f(this.loc(this.pBlur, 'uStep'), 0, stepTx / tmp.h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fine.fbo);
    this.clearPadding(fine);
    gl.viewport(0, 0, lw, lh);
    this.chainDraw();
  }

  /**
   * Upload the per-mask uniform block. The develop program must be current.
   *
   * White balance is the one local control that is not a scalar: it is
   * uploaded per mask as the RELATIVE print filtration matrix — what the
   * global control would do if it moved from its current position by this
   * mask's shift — stored as (M - I) so the shader can accumulate it
   * coverage-weighted alongside the scalars and an unused mask contributes
   * exactly zero.
   */
  private setMaskUniforms(
    list: LocalAdjustment[], state: EditState, blur: Target | null,
  ): void {
    const gl = this.gl;
    gl.uniform1i(this.loc(this.pDevelop, 'uMaskCount'), list.length);
    gl.uniform1f(this.loc(this.pDevelop, 'uClarityOn'), blur ? 1 : 0);
    gl.uniform4f(this.loc(this.pDevelop, 'uLocalBlurScale'),
      blur ? blur.lw / blur.w : 1, blur ? blur.lh / blur.h : 1,
      blur ? (blur.lw - 0.5) / blur.w : 1, blur ? (blur.lh - 0.5) / blur.h : 1);
    if (list.length === 0) return;
    const tile = this.maskTile > 0 ? this.maskTile : MASK_TILE_MIN;
    gl.uniform4f(this.loc(this.pDevelop, 'uAtlas'),
      MASK_ATLAS_COLS, MASK_ATLAS_ROWS, 0.5 / tile, 0);

    let wbUsed = false;
    computeWbMatrix(state.tempK, state.tint, this.wbGlobal);
    inv3(this.wbGlobal, this.wbGlobalInv);
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      const a = m.adjust;
      const o = i * 4;
      this.maskC[o] = m.shape.kind === 'luminosity' ? 1 : 0;
      this.maskC[o + 1] = m.combine === 'add' ? 0 : m.combine === 'subtract' ? 1 : 2;
      this.maskC[o + 2] = m.inverted ? 1 : 0;
      this.maskC[o + 3] = Math.min(Math.max(m.amount, 0), 1);
      this.maskA[o] = a.exposureEv;
      this.maskA[o + 1] = a.contrast / 100;
      this.maskA[o + 2] = a.highlights / 100;
      this.maskA[o + 3] = a.shadows / 100;
      this.maskB[o] = a.saturation / 100;
      this.maskB[o + 1] = a.clarity / 100;
      this.maskB[o + 2] = 0;
      this.maskB[o + 3] = 0;
      if (m.shape.kind === 'luminosity') {
        this.maskL[o] = m.shape.lo;
        this.maskL[o + 1] = m.shape.hi;
        this.maskL[o + 2] = m.shape.feather;
      } else {
        this.maskL[o] = 0;
        this.maskL[o + 1] = 1;
        this.maskL[o + 2] = 0;
      }
      this.maskL[o + 3] = i; // atlas tile index
      const w = i * 9;
      if (a.tempK === 0 && a.tint === 0) {
        this.maskWbArr.fill(0, w, w + 9);
      } else {
        wbUsed = true;
        computeWbMatrix(
          Math.min(Math.max(state.tempK + a.tempK, 2000), 12000),
          Math.min(Math.max(state.tint + a.tint, -150), 150),
          this.wbLocal,
        );
        mul3(this.wbLocal, this.wbGlobalInv, this.wbRel);
        for (let k = 0; k < 9; k++) {
          this.maskWbArr[w + k] = this.wbRel[k] - (k % 4 === 0 ? 1 : 0);
        }
      }
    }
    for (let i = list.length; i < MASK_LIMIT; i++) {
      this.maskC.fill(0, i * 4, i * 4 + 4);
      this.maskA.fill(0, i * 4, i * 4 + 4);
      this.maskB.fill(0, i * 4, i * 4 + 4);
      this.maskL.fill(0, i * 4, i * 4 + 4);
      this.maskWbArr.fill(0, i * 9, i * 9 + 9);
    }
    gl.uniform4fv(this.loc(this.pDevelop, 'uMaskC[0]'), this.maskC);
    gl.uniform4fv(this.loc(this.pDevelop, 'uMaskA[0]'), this.maskA);
    gl.uniform4fv(this.loc(this.pDevelop, 'uMaskB[0]'), this.maskB);
    gl.uniform4fv(this.loc(this.pDevelop, 'uMaskL[0]'), this.maskL);
    // The matrices are row-major like every other matrix the module uploads.
    if (wbUsed || this.maskWbUploaded) {
      gl.uniformMatrix3fv(this.loc(this.pDevelop, 'uMaskWb[0]'), true, this.maskWbArr);
      this.maskWbUploaded = wbUsed;
    }
  }

  /**
   * Zero the padding band of a padded target (framebuffer must be bound).
   * Written every frame because the logical size may have shrunk since the
   * previous frame, leaving stale pixels between the old and new extents.
   */
  private clearPadding(t: Target): void {
    if (t.w === t.lw && t.h === t.lh) return;
    const gl = this.gl;
    gl.viewport(0, 0, t.w, t.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /**
   * Display finishing pass: draws `tex` (linear Rec.2020) into `target`
   * (or the canvas when null) with the Rec.2020 -> sRGB transform, gamut
   * soft-clip, sRGB encode, dither and stage-color compositing.
   */
  private drawDisplay(
    target: Target | null, vpW: number, vpH: number, tex: WebGLTexture,
    qx: number, qy: number, qw: number, qh: number,
    u0: number, v0: number, uw: number, vh: number,
    dither: number, toCanvas: boolean,
    // Clipping warning is a viewing aid: only the canvas draw may enable it.
    // The histogram readback and every thumbnail path leave it off or pass
    // null proof, so a measurement or a thumbnail does not carry overlay
    // colours.
    clipWarn = false,
    // Soft proofing is resolved through the state-bound ProofSession and is
    // applied by the canvas, the renderDisplay probe AND the export paths:
    // preview, gamut markers and exported files bind the same matrices and
    // paper white/black. The export passes exportProofOf(state), which keeps
    // the gamut-warning PAINT (a screen marker) out of the file. Null means
    // "unproofed" (histogram/thumbnails).
    proof: ProofState | null = null,
    // Row of the whole output image this framebuffer's row 0 holds (banded
    // export). The dither is a function of the OUTPUT pixel, never of the
    // strip, so a banded file is bit-identical to a one-shot one.
    originY = 0,
  ): void {
    const gl = this.gl;
    gl.useProgram(this.pDisplay);
    gl.uniform2f(this.loc(this.pDisplay, 'uOrigin'), 0, originY);
    // Resolve the proof through the pipeline's state-bound session. A null
    // argument (histogram readback, thumbnails) and a disabled ProofState both
    // bind the inactive frame: uProof = 0 and the proof branch in the shader
    // is skipped, so a switched-off proof can never leave old paper/matrix
    // uniforms in the draw. An enabled frame always carries the CURRENT
    // space's shared bundle; switching space rebinds before this draw.
    const pf = this.proofSession.sync(proof ?? PROOF_STATE_OFF);
    gl.uniform1i(this.loc(this.pDisplay, 'uProof'),
      !pf.active ? 0 : pf.intent === 'perceptual' ? 2 : 1);
    if (pf.active && pf.matrices) {
      const pm = pf.matrices;
      gl.uniformMatrix3fv(this.loc(this.pDisplay, 'uProofM'), true, pm.fwd);
      gl.uniformMatrix3fv(this.loc(this.pDisplay, 'uProofBack'), true, pm.back);
      gl.uniform1f(this.loc(this.pDisplay, 'uProofWarn'), pf.gamutWarning ? 1 : 0);
      gl.uniform1f(this.loc(this.pDisplay, 'uProofPaper'), pf.simulatePaper ? 1 : 0);
      gl.uniform3fv(this.loc(this.pDisplay, 'uPaperW'), pm.paperWhite);
      gl.uniform3fv(this.loc(this.pDisplay, 'uPaperB'), pm.paperBlack);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform4f(this.loc(this.pDisplay, 'uQuad'), qx, qy, qw, qh);
    gl.uniform2f(this.loc(this.pDisplay, 'uViewport'), vpW, vpH);
    gl.uniform1f(this.loc(this.pDisplay, 'uYSign'), toCanvas ? 1 : -1);
    gl.uniform4f(this.loc(this.pDisplay, 'uUvRect'), u0, v0, uw, vh);
    gl.uniformMatrix3fv(this.loc(this.pDisplay, 'uCsc'), true, this.cscMat);
    gl.uniform1f(this.loc(this.pDisplay, 'uDither'), dither);
    gl.uniform1f(this.loc(this.pDisplay, 'uClipWarn'), clipWarn ? 1 : 0);
    gl.uniform3f(this.loc(this.pDisplay, 'uStage'),
      STAGE_COLOR[0], STAGE_COLOR[1], STAGE_COLOR[2]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, vpW, vpH);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * The display pass plus print sharpening — the LAST thing that happens to a
   * photograph, and the reason output sharpening is stated in millimetres on
   * the print: the radius is converted against the long edge of the surface
   * actually being written (the export's pixels, or the size the preview is
   * displayed at), so what is judged on screen and what lands in the file are
   * decided by the same rule.
   *
   * With `outputAmount` at 0 this is exactly `drawDisplay` and allocates
   * nothing.
   */
  private drawFinish(
    t: ChainTargets, state: EditState,
    target: Target | null, vpW: number, vpH: number, tex: WebGLTexture,
    qx: number, qy: number, qw: number, qh: number,
    u0: number, v0: number, uw: number, vh: number,
    dither: number, toCanvas: boolean, clipWarn: boolean,
    proof: ProofState | null, ifmt: number,
    // Banded export: the row of the output image this framebuffer starts at,
    // and the print-sharpening radius, which must be measured against the
    // WHOLE print rather than against the strip being written.
    originY = 0, sharpenLongEdge = 0,
  ): void {
    if (outputSharpenIsInert(state)) {
      this.drawDisplay(target, vpW, vpH, tex, qx, qy, qw, qh, u0, v0, uw, vh,
        dither, toCanvas, clipWarn, proof, originY);
      return;
    }
    const gl = this.gl;
    const detail = detailOf(state);
    const base = ensureTarget(gl, t.usm[USM_BASE], vpW, vpH, ifmt, gl.LINEAR);
    const tmp = ensureTarget(gl, t.usm[USM_TMP], vpW, vpH, ifmt, gl.LINEAR);
    const blur = ensureTarget(gl, t.usm[USM_BLUR], vpW, vpH, ifmt, gl.LINEAR);
    t.usm[USM_BASE] = base;
    t.usm[USM_TMP] = tmp;
    t.usm[USM_BLUR] = blur;
    // The display result is rendered off-screen top-down (never dithered: the
    // dither belongs on the final surface, after sharpening, or the unsharp
    // mask would amplify it), then unsharp-masked into the real destination.
    gl.bindFramebuffer(gl.FRAMEBUFFER, base.fbo);
    gl.viewport(0, 0, vpW, vpH);
    gl.clearColor(STAGE_COLOR[0], STAGE_COLOR[1], STAGE_COLOR[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.drawDisplay(base, vpW, vpH, tex, qx, qy, qw, qh, u0, v0, uw, vh,
      0, false, clipWarn, proof, originY);
    const radius = outputRadiusPx(detail,
      sharpenLongEdge > 0 ? sharpenLongEdge : Math.max(qw, qh));
    this.blurGauss(tmp, blur, base.tex, vpW, vpH, radius);
    gl.useProgram(this.pUsm);
    gl.uniform2f(this.loc(this.pUsm, 'uOrigin'), 0, originY);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, base.tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, blur.tex);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1f(this.loc(this.pUsm, 'uAmount'), outputAmount(detail));
    gl.uniform1f(this.loc(this.pUsm, 'uDither'), dither);
    // The off-screen base is stored top-down; the canvas wants row 0 at the
    // bottom, an off-screen target wants it where it already is.
    gl.uniform2f(this.loc(this.pUsm, 'uUvA'), 0, toCanvas ? 1 : 0);
    gl.uniform2f(this.loc(this.pUsm, 'uUvB'), 1, toCanvas ? -1 : 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, vpW, vpH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error('gpu: pipeline used after destroy()');
  }

  /**
   * Whether a 16-bit export can read its float target back.
   *
   * IMPLEMENTATION_COLOR_READ_TYPE/FORMAT describe the framebuffer that is
   * BOUND, not the context: asked while the default RGBA8 drawing buffer is
   * bound, every implementation answers UNSIGNED_BYTE/RGBA and a 16-bit export
   * looks unsupported everywhere. `exportRender` gets the right answer by
   * accident — it only asks once its float target is bound — so the probe has
   * to bind a float target of its own. One texel is enough, and the binding is
   * restored so this can be called from anywhere.
   */
  private canReadFloat(): boolean {
    const gl = this.gl;
    const prev = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    this.probeTarget = ensureTarget(gl, this.probeTarget, 1, 1, gl.RGBA32F, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.probeTarget.fbo);
    const type = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) as number;
    const fmt = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) as number;
    gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
    return type === gl.FLOAT && fmt === gl.RGBA;
  }

  /**
   * readPixels on a lost context silently leaves the buffer zeroed; detect
   * that and fail loudly instead of returning an all-black export.
   */
  private assertContextAfterReadback(): void {
    if (this.gl.isContextLost()) {
      throw new Error(
        'gpu: WebGL context was lost during the export readback; ' +
        'the rendered data is invalid — reload the page and retry the export',
      );
    }
  }
}

/**
 * The local adjustments the develop pass will actually apply, in order:
 * enabled, capable of changing a pixel, and at most MASK_LIMIT of them (the
 * develop pass applies exactly this many in one pass). An empty result means
 * the mask block is skipped entirely.
 */
function maskListOf(state: EditState): LocalAdjustment[] {
  const masks = state.masks;
  if (!masks || masks.length === 0) return [];
  const live = masks.filter((m) => !adjustmentIsInert(m));
  return live.length > MASK_LIMIT ? live.slice(0, MASK_LIMIT) : live;
}

/**
 * Estimate the GPU memory an export render will allocate: source RGBA32F,
 * scene + develop RGBA16F at the (padded) rotated-bbox size, the halation
 * pyramid, the adjacency half-res pair and the clarity pyramid when active,
 * and the finishing target (RGBA8 / RGBA32F). The mask atlas is shared with
 * the preview and is not counted per export.
 */
function estimateExportVramBytes(
  srcW: number, srcH: number, bw: number, bh: number,
  film: FilmRuntime | null, outW: number, outH: number, bitDepth: 8 | 16,
  state?: EditState,
): number {
  const pad = (n: number): number => Math.ceil(n / TARGET_GRANULARITY) * TARGET_GRANULARITY;
  let bytes = srcW * srcH * 16;                 // source RGBA32F
  bytes += 2 * pad(bw) * pad(bh) * 8;           // scene + develop RGBA16F
  if (film !== null && film.halationStrength > 0) {
    for (let i = 0; i < HAL_LEVELS; i++) {
      const lw = pad(Math.max(1, Math.ceil(bw / (2 << i))));
      const lh = pad(Math.max(1, Math.ceil(bh / (2 << i))));
      bytes += 3 * lw * lh * 8;                 // tmpA + tmpB + hal RGBA16F
    }
  }
  if (film !== null && film.adjacencyAmount > 0) {
    const aw = pad(Math.max(1, Math.ceil(bw / 2)));
    const ah = pad(Math.max(1, Math.ceil(bh / 2)));
    bytes += 2 * aw * ah * 8;                   // adjA + adjB RGBA16F
  }
  if (state && maskListOf(state).some((m) => m.adjust.clarity !== 0)) {
    for (let i = 0; i < CLARITY_LEVELS; i++) {
      const lw = pad(Math.max(1, Math.ceil(bw / (2 << i))));
      const lh = pad(Math.max(1, Math.ceil(bh / (2 << i))));
      bytes += (i === CLARITY_LEVELS - 1 ? 2 : 1) * lw * lh * 8; // + blur ping-pong
    }
  }
  bytes += outW * outH * (bitDepth === 8 ? 4 : 16); // finishing target
  if (state) {
    // Pre-film prep targets, source resolution, RGBA16F. Exactly the ones the
    // engaged blocks allocate: lens 1, noise 1, capture 3.
    let det = 0;
    if (!lensIsInert(state)) det += 1;
    if (!noiseIsInert(state)) det += 1;
    if (!captureIsInert(state)) det += 3;
    bytes += det * srcW * srcH * 8;
    // Print sharpening: the display result plus its blur ping-pong, at the
    // output size and in the output's own format.
    if (!outputSharpenIsInert(state)) {
      bytes += 3 * outW * outH * (bitDepth === 8 ? 4 : 16);
    }
  }
  return bytes;
}

/**
 * Create the GPU pipeline on the given canvas.
 * Throws a descriptive Error when WebGL2 or EXT_color_buffer_float is missing.
 * The returned object extends the frozen GpuPipeline contract with context-
 * loss hooks (`onContextLost` / `onContextRestored` / `isContextLost()`).
 */
export function createPipeline(canvas: HTMLCanvasElement): GpuPipelineExt {
  return new Pipeline(canvas);
}
