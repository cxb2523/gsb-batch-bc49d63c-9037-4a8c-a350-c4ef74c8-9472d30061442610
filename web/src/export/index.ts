// Export module — orchestrates full-resolution render -> encode -> download,
// per docs/contracts.md section 8.
//
// The export runs in BANDS (docs/export-scaling.md): the output image is never
// materialized. A band provider renders horizontal strips of the final image,
// each strip is padded with the border colour as it passes, and the rows go
// straight into a streaming wasm encoder. Peak memory is
//
//     source pixels + one band + the compressed output
//
// and nothing in that sum scales with the output resolution except the last
// term, which is the file being written.
//
// Both halves degrade cleanly, and that is deliberate: this module ships before
// the GPU band renderer exists.
//
//  * If the pipeline offers `exportBegin` / `exportRenderBand` / `exportEnd`
//    (the contract at the bottom of this file), the export is banded.
//    Otherwise the single `exportRender` call becomes band 0 of 1 and the flow
//    is unchanged.
//  * If `deps.encoder` carries the rawcore streaming session
//    (`encode_begin` / `encode_rows8` / `encode_rows16` / `encode_finish` /
//    `encode_abort`), rows are encoded as they arrive. Otherwise they are
//    collected into one buffer and handed to `encode8` / `encode16`, which is
//    what the app did before.
//
// The four combinations produce byte-identical files: the row synthesis is the
// same code, and rawcore's session encoders are byte-identical to their
// one-shot wrappers at every band height (crates/rawcore/tests/streaming.rs).

import type {
  EditState, ExportOptions, ExportRenderSource, FilmRuntime, GpuPipeline, Store,
} from '../types';

/** Dependencies injected by main.ts (shape matches the call site there). */
export interface ExportDeps {
  pipeline: GpuPipeline;
  store: Store;
  /**
   * Full-resolution source pixels. `hintMaxDim` is the export's target long
   * edge (null = full resolution): a provider that has to synthesize its
   * pixels — a scanned negative, which must be inverted — can use it to work
   * at the size actually needed instead of allocating and transforming the
   * whole frame for a small export.
   */
  getFullSource(hintMaxDim: number | null): ExportRenderSource;
  buildFilm(state: EditState): FilmRuntime | null;
  encode8(format: string, rgba: Uint8Array, width: number, height: number, quality: number): Uint8Array;
  encode16(format: string, rgba: Uint16Array, width: number, height: number): Uint8Array;
  /**
   * Returns true when the loaded image changed since the deps were captured
   * (a queued file-open completed during the initial yield). The export then
   * aborts instead of rendering the wrong image with the wrong state.
   */
  isStale?(): boolean;
  /**
   * rawcore's streaming encoders. When present the export encodes band by
   * band; when absent it falls back to one buffer plus `encode8`/`encode16`.
   */
  encoder?: StreamEncoderApi;
  /** Band progress for the busy overlay ("Band 7/23"). */
  onProgress?(done: number, total: number, label: string): void;
}

/** The rawcore streaming encode session (docs/contracts.md section 2, v0.6). */
export interface StreamEncoderApi {
  encode_begin(format: string, w: number, h: number, quality: number): number;
  encode_rows8(session: number, rgba: Uint8Array, rows: number): void;
  encode_rows16(session: number, rgba: Uint16Array, rows: number): void;
  /**
   * Finished output bytes, at most one internal chunk per call; empty when
   * there is nothing to hand out. Optional: without it the file simply stays
   * in wasm until `encode_finish`.
   */
  encode_drain?(session: number, maxBytes: number): Uint8Array;
  encode_finish(session: number): Uint8Array;
  encode_abort(session: number): void;
}

/** What `exportBegin` reports about the banded render it just set up. */
export interface ExportBandSession {
  /** Output width in pixels (after crop and rotation, before any border). */
  width: number;
  /** Output height in pixels. */
  height: number;
  /** Rows per band; the last band may be shorter. */
  bandRows: number;
  /** Number of bands: ceil(height / bandRows). */
  bandCount: number;
}

/**
 * The banded-render contract the GPU module implements. See the notes at the
 * bottom of this file for the invariants a implementation must hold.
 */
export interface ExportBandPipeline {
  exportBegin(
    source: ExportRenderSource, state: EditState, film: FilmRuntime | null,
    opts: { bitDepth: 8 | 16 },
  ): ExportBandSession;
  exportRenderBand(index: number): Uint8Array | Uint16Array;
  exportEnd(): void;
}

/** Thrown when a concurrent file-open invalidated the export mid-flight. */
export const EXPORT_STALE_MESSAGE = 'image changed during export';

// Timing instrumentation is off by default; enable with
// localStorage['lumiere.debug'] = '1' (or automatically in vite dev builds).
const DEBUG: boolean = (() => {
  try {
    const v = globalThis.localStorage?.getItem('lumiere.debug');
    if (v === '1' || v === 'true') return true;
  } catch { /* storage disabled — fall through */ }
  const env = (import.meta as unknown as { env?: { DEV?: boolean } }).env;
  return env?.DEV === true;
})();
const time = (label: string): void => { if (DEBUG) console.time(label); };
const timeEnd = (label: string): void => { if (DEBUG) console.timeEnd(label); };

interface FormatInfo { ext: string; mime: string; bitDepth: 8 | 16 }

const FORMATS: Record<ExportOptions['format'], FormatInfo> = {
  jpeg: { ext: 'jpg', mime: 'image/jpeg', bitDepth: 8 },
  png8: { ext: 'png', mime: 'image/png', bitDepth: 8 },
  png16: { ext: 'png', mime: 'image/png', bitDepth: 16 },
  tiff16: { ext: 'tif', mime: 'image/tiff', bitDepth: 16 },
};

/**
 * Largest border-row chunk pushed at once, in pixels. A 5 % border on a 100 MP
 * export is hundreds of rows; synthesizing them in one buffer would undo the
 * point of banding, so they go out in pieces of at most this many pixels
 * (4 Mpx = 16 MB at 8-bit RGBA, 32 MB at 16-bit).
 */
const BORDER_CHUNK_PIXELS = 4 << 20;

/** Largest buffer pulled out of the encoder per drain call. */
const DRAIN_CHUNK_BYTES = 8 << 20;

export async function runExport(deps: ExportDeps, opts: ExportOptions): Promise<void> {
  const { blob, filename } = await runExportToBlob(deps, opts);
  triggerDownload(blob, filename);
}

/**
 * Same pipeline as runExport but returns the encoded Blob (plus the filename
 * it would have been saved under) instead of triggering a download. Used by
 * the dev/verify hook window.__lum.exportBlob.
 */
export async function runExportToBlob(
  deps: ExportDeps, opts: ExportOptions,
): Promise<{ blob: Blob; filename: string }> {
  time('export:total');
  try {
    // Yield once so the caller's busy overlay can paint before the heavy work.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    // The state and the source are captured here; from this point on a queued
    // file-open is detected between bands and aborts the export.
    if (deps.isStale?.()) throw new Error(EXPORT_STALE_MESSAGE);

    const state = deps.store.get();
    const fmt = FORMATS[opts.format];

    time('export:source');
    // May be a zero-copy view over wasm linear memory: it must be consumed
    // (boxDownscale copy below, or the GPU upload inside exportRender /
    // exportBegin) before any wasm call that can grow memory, which includes
    // every encoder call. The flow below preserves that ordering; keep it that
    // way.
    let source = deps.getFullSource(opts.maxDim);
    timeEnd('export:source');

    // Long edge of the cropped output (coarse orientation + crop; free rotation
    // keeps the same frame scale within the crop rect, so it is neutral here).
    const swap = state.orient === 90 || state.orient === 270;
    const frameW = swap ? source.height : source.width;
    const frameH = swap ? source.width : source.height;
    const cropW = state.crop ? Math.max(1, Math.round(state.crop.w * frameW)) : frameW;
    const cropH = state.crop ? Math.max(1, Math.round(state.crop.h * frameH)) : frameH;
    const outputLongEdge = Math.max(cropW, cropH);

    // Downscale the SOURCE first (box filter) so film grain is rendered at the
    // output scale rather than being minified afterwards.
    let scale = 1;
    if (opts.maxDim !== null && opts.maxDim > 0 && opts.maxDim < outputLongEdge) {
      scale = opts.maxDim / outputLongEdge;
    }
    // Hard cap: a one-shot exportRender requires the ROTATED bounding box (not
    // just the source) to fit maxRenderSize(). Cap the scale against the bbox
    // long edge; the -2 margin absorbs the per-axis rounding in boxDownscale
    // and frameGeometry so the scaled bbox can never exceed the limit by 1 px.
    // A banded pipeline renders one band at a time and states its own limit, so
    // it is asked first.
    const pipeline = deps.pipeline;
    const banded = bandPipelineOf(pipeline);
    const maxSize = banded ? Infinity : pipeline.maxRenderSize();
    if (Number.isFinite(maxSize)) {
      const rad = (state.rotateDeg * Math.PI) / 180;
      const ac = Math.abs(Math.cos(rad));
      const as = Math.abs(Math.sin(rad));
      const bboxLong = Math.max(frameW * ac + frameH * as, frameW * as + frameH * ac);
      if (bboxLong * scale > maxSize - 2) scale = (maxSize - 2) / bboxLong;
    }

    if (scale < 1) {
      time('export:downscale');
      source = boxDownscale(source, scale);
      timeEnd('export:downscale');
    }

    time('export:film');
    let film = deps.buildFilm(state);
    if (film && scale < 1) {
      // The runtime was built for full-resolution dims; grain size and the
      // adjacency diffusion radius are in source pixels, so both shrink with
      // the source and stay physically correct (gpu NOTES.md deviations 1, 7).
      film = {
        ...film,
        grainSizePx: Math.max(1e-3, film.grainSizePx * scale),
        adjacencyRadiusPx: film.adjacencyRadiusPx * scale,
      };
    }
    timeEnd('export:film');

    const parts = await encodeBands(deps, opts, state, film, source, fmt);

    const stockPart = state.filmStockId ?? 'clean';
    const filename = `${opts.filenameBase}-${stockPart}.${fmt.ext}`;
    // The parts are already JS-owned copies — wasm-bindgen copies a returned
    // Vec<u8> out of wasm memory and frees it — and the Blob constructor
    // snapshots what it is given, so nothing here aliases wasm memory and no
    // single allocation is the size of the file. The browser owns the storage
    // from here (it may spill to disk), which is the point.
    const blob = new Blob(parts as BlobPart[], { type: fmt.mime });
    return { blob, filename };
  } finally {
    timeEnd('export:total');
  }
}

// ---------------------------------------------------------------------------
// Band orchestration
// ---------------------------------------------------------------------------

/** The pipeline as a band renderer, or null when it only does one-shot renders. */
function bandPipelineOf(pipeline: GpuPipeline): ExportBandPipeline | null {
  const p = pipeline as unknown as Partial<ExportBandPipeline>;
  return typeof p.exportBegin === 'function'
    && typeof p.exportRenderBand === 'function'
    && typeof p.exportEnd === 'function'
    ? (p as ExportBandPipeline)
    : null;
}

/**
 * A one-shot `exportRender` presented as a single band. This keeps exactly one
 * code path for row synthesis and encoding, so the fallback cannot drift away
 * from the banded path.
 */
function singleBandOf(pipeline: GpuPipeline): ExportBandPipeline {
  let rendered: { data: Uint8Array | Uint16Array; width: number; height: number } | null = null;
  return {
    exportBegin(source, state, film, opts): ExportBandSession {
      // Render eagerly: the source may be a view over wasm memory that the
      // first encoder call would detach, and exportRender is what consumes it.
      rendered = pipeline.exportRender(source, state, film, { bitDepth: opts.bitDepth });
      return {
        width: rendered.width,
        height: rendered.height,
        bandRows: rendered.height,
        bandCount: 1,
      };
    },
    exportRenderBand(index: number): Uint8Array | Uint16Array {
      if (!rendered || index !== 0) throw new Error(`no band ${index} in a one-shot export`);
      return rendered.data;
    },
    exportEnd(): void {
      rendered = null;
    },
  };
}

/**
 * Where finished output rows go: a wasm session, or one buffer.
 *
 * The encoded file comes back as PARTS, in order. A streaming session hands
 * them out as it encodes, so neither wasm nor JS ever holds the whole file in
 * one allocation — `new Blob(parts)` is what assembles it, and the browser owns
 * that storage.
 */
interface RowSink {
  /** Push `rows` complete output rows (RGBA, `rows * outW * 4` samples). */
  push(rows: Uint8Array | Uint16Array, count: number): void;
  finish(): Uint8Array[];
  abort(): void;
}

function streamingSink(
  api: StreamEncoderApi, format: string, w: number, h: number, quality: number, bitDepth: 8 | 16,
): RowSink {
  let session: number | null = api.encode_begin(format, w, h, quality);
  const parts: Uint8Array[] = [];
  const drain = (): void => {
    if (session === null || !api.encode_drain) return;
    for (;;) {
      const part = api.encode_drain(session, DRAIN_CHUNK_BYTES);
      if (part.length === 0) return;
      parts.push(part);
    }
  };
  return {
    push(rows, count): void {
      if (session === null) throw new Error('encode session is already finished');
      if (bitDepth === 8) api.encode_rows8(session, rows as Uint8Array, count);
      else api.encode_rows16(session, rows as Uint16Array, count);
      // Move the compressed bytes out of wasm while the encode runs, so wasm
      // holds one band and one chunk rather than the growing file.
      drain();
    },
    finish(): Uint8Array[] {
      if (session === null) throw new Error('encode session is already finished');
      const s = session;
      session = null; // consumed by finish, even if it throws
      parts.push(api.encode_finish(s));
      return parts;
    },
    abort(): void {
      if (session === null) return;
      const s = session;
      session = null;
      parts.length = 0;
      api.encode_abort(s);
    },
  };
}

function bufferSink(
  deps: ExportDeps, format: string, w: number, h: number, quality: number, bitDepth: 8 | 16,
): RowSink {
  const out = bitDepth === 16 ? new Uint16Array(w * h * 4) : new Uint8Array(w * h * 4);
  let at = 0;
  let done = false;
  return {
    push(rows, count): void {
      if (done) throw new Error('encode session is already finished');
      const want = count * w * 4;
      if (at + want > out.length) throw new Error('export produced more rows than the image has');
      (out as Uint16Array).set((rows as Uint16Array).subarray(0, want), at);
      at += want;
    },
    finish(): Uint8Array[] {
      if (done) throw new Error('encode session is already finished');
      done = true;
      if (at !== out.length) {
        throw new Error(`incomplete image: ${at / (w * 4)} of ${h} rows were encoded`);
      }
      return [bitDepth === 8
        ? deps.encode8(format, out as Uint8Array, w, h, quality)
        : deps.encode16(format, out as Uint16Array, w, h)];
    },
    abort(): void { done = true; },
  };
}

/** The first `samples` elements, keeping the concrete typed-array type. */
function exact(v: Uint8Array | Uint16Array, samples: number): Uint8Array | Uint16Array {
  if (v.length === samples) return v;
  return v instanceof Uint16Array ? v.subarray(0, samples) : v.subarray(0, samples);
}

const yieldToEventLoop = (): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Render every band, synthesize the border rows around it, and encode. This is
 * the only place output rows exist, in both the banded and the one-shot case.
 */
async function encodeBands(
  deps: ExportDeps,
  opts: ExportOptions,
  state: EditState,
  film: FilmRuntime | null,
  source: ExportRenderSource,
  fmt: FormatInfo,
): Promise<Uint8Array[]> {
  const bitDepth = fmt.bitDepth;
  const quality = Math.max(1, Math.min(100, Math.round(opts.quality) || 90));
  const provider = bandPipelineOf(deps.pipeline) ?? singleBandOf(deps.pipeline);

  time('export:begin');
  // A throw here is the provider's own to clean up (see the contract note at
  // the bottom of this file); exportEnd pairs with a begin that returned.
  const session = provider.exportBegin(source, state, film, { bitDepth });
  timeEnd('export:begin');
  const { width, height, bandRows, bandCount } = session;
  if (!(width > 0 && height > 0 && bandRows > 0 && bandCount > 0)) {
    provider.exportEnd();
    throw new Error(`export: invalid band session ${width}x${height} / ${bandCount} bands`);
  }

  const border = opts.border && opts.border.sizePct > 0
    ? borderPlan(width, height, opts.border.sizePct, opts.border.color, bitDepth)
    : null;
  const outW = border ? border.outW : width;
  const outH = border ? border.outH : height;

  let sink: RowSink | null = null;
  try {
    sink = deps.encoder
      ? streamingSink(deps.encoder, opts.format, outW, outH, quality, bitDepth)
      : bufferSink(deps, opts.format, outW, outH, quality, bitDepth);

    const total = bandCount;
    deps.onProgress?.(0, total, bandCount > 1 ? `Band 0/${bandCount}` : 'Encoding');

    if (border) pushBorderRows(sink, border, border.borderPx);

    // Padding buffer for one band's worth of rows, allocated once and reused.
    const padded = border
      ? (bitDepth === 16
        ? new Uint16Array(bandRows * outW * 4)
        : new Uint8Array(bandRows * outW * 4))
      : null;

    let rowsDone = 0;
    for (let i = 0; i < bandCount; i++) {
      if (i > 0) {
        // Let the busy overlay paint and the load-generation guard fire.
        await yieldToEventLoop();
        if (deps.isStale?.()) throw new Error(EXPORT_STALE_MESSAGE);
      }
      time(`export:band${i}`);
      const rows = provider.exportRenderBand(i);
      timeEnd(`export:band${i}`);
      const count = Math.min(bandRows, height - rowsDone);
      if (count <= 0) throw new Error(`export: band ${i} has no rows left to fill`);
      if (rows.length < count * width * 4) {
        throw new Error(
          `export: band ${i} returned ${rows.length} samples, expected ${count * width * 4}`,
        );
      }
      // Exactly this band's rows: the band buffer and the padding buffer are
      // both sized for a full band, and the last band is usually shorter.
      if (border && padded) {
        padRows(rows, padded, count, width, border);
        sink.push(exact(padded, count * outW * 4), count);
      } else {
        sink.push(exact(rows, count * width * 4), count);
      }
      rowsDone += count;
      deps.onProgress?.(i + 1, total, bandCount > 1 ? `Band ${i + 1}/${bandCount}` : 'Encoding');
    }
    if (rowsDone !== height) {
      throw new Error(`export: ${rowsDone} of ${height} rows were rendered`);
    }
    if (border) pushBorderRows(sink, border, border.borderPx);

    time('export:encode');
    const parts = sink.finish();
    timeEnd('export:encode');
    sink = null;
    return parts;
  } finally {
    // An abort must not leak a wasm session or a GPU target, whichever threw.
    if (sink) sink.abort();
    provider.exportEnd();
  }
}

// ---------------------------------------------------------------------------
// Border as row synthesis (no full-image compositing buffer)
// ---------------------------------------------------------------------------

interface BorderPlan {
  borderPx: number;
  outW: number;
  outH: number;
  bitDepth: 8 | 16;
  /** One complete border-coloured output row, reused for the top and bottom. */
  row: Uint8Array | Uint16Array;
  /** Border colour as samples at this bit depth. */
  rgba: [number, number, number, number];
}

function borderPlan(
  width: number, height: number, sizePct: number, colorHex: string, bitDepth: 8 | 16,
): BorderPlan {
  const borderPx = Math.max(1, Math.round((sizePct / 100) * Math.max(width, height)));
  const outW = width + 2 * borderPx;
  const outH = height + 2 * borderPx;
  const [r8, g8, b8] = parseHexColor(colorHex);
  // The GPU hands back display-referred sRGB-encoded values, so an 8-bit sRGB
  // border color maps directly; 16-bit uses the exact 8->16 expansion (x*257).
  const mul = bitDepth === 16 ? 257 : 1;
  const maxV = bitDepth === 16 ? 65535 : 255;
  const rgba: [number, number, number, number] = [r8 * mul, g8 * mul, b8 * mul, maxV];
  const row = bitDepth === 16 ? new Uint16Array(outW * 4) : new Uint8Array(outW * 4);
  for (let x = 0; x < outW; x++) {
    const p = x * 4;
    row[p] = rgba[0];
    row[p + 1] = rgba[1];
    row[p + 2] = rgba[2];
    row[p + 3] = rgba[3];
  }
  return { borderPx, outW, outH, bitDepth, row, rgba };
}

/** Push `count` rows of pure border colour, in chunks bounded by memory. */
function pushBorderRows(sink: RowSink, plan: BorderPlan, count: number): void {
  const perChunk = Math.max(1, Math.min(count, Math.floor(BORDER_CHUNK_PIXELS / plan.outW)));
  const chunk = plan.bitDepth === 16
    ? new Uint16Array(perChunk * plan.outW * 4)
    : new Uint8Array(perChunk * plan.outW * 4);
  for (let y = 0; y < perChunk; y++) {
    (chunk as Uint16Array).set(plan.row as Uint16Array, y * plan.outW * 4);
  }
  let left = count;
  while (left > 0) {
    const n = Math.min(perChunk, left);
    const samples = n * plan.outW * 4;
    sink.push(
      plan.bitDepth === 16
        ? (chunk as Uint16Array).subarray(0, samples)
        : (chunk as Uint8Array).subarray(0, samples),
      n,
    );
    left -= n;
  }
}

/** Prepend and append border pixels to every row of a band. */
function padRows(
  rows: Uint8Array | Uint16Array,
  out: Uint8Array | Uint16Array,
  count: number,
  width: number,
  plan: BorderPlan,
): void {
  const b = plan.borderPx;
  const outW = plan.outW;
  for (let y = 0; y < count; y++) {
    const dst = y * outW * 4;
    // Left and right margins.
    for (let x = 0; x < b; x++) {
      const l = dst + x * 4;
      const r = dst + (b + width + x) * 4;
      out[l] = plan.rgba[0];
      out[l + 1] = plan.rgba[1];
      out[l + 2] = plan.rgba[2];
      out[l + 3] = plan.rgba[3];
      out[r] = plan.rgba[0];
      out[r + 1] = plan.rgba[1];
      out[r + 2] = plan.rgba[2];
      out[r + 3] = plan.rgba[3];
    }
    (out as Uint16Array).set(
      (rows as Uint16Array).subarray(y * width * 4, (y + 1) * width * 4),
      dst + b * 4,
    );
  }
}

// ---------------------------------------------------------------------------
// Box downscale of linear f32 RGBA (exact area average, downscale only)
// ---------------------------------------------------------------------------

function boxDownscale(src: ExportRenderSource, scale: number): ExportRenderSource {
  const sw = src.width;
  const sh = src.height;
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));
  if (dw >= sw && dh >= sh) return src;
  const rx = sw / dw;
  const ry = sh / dh;
  const input = src.pixels;
  const out = new Float32Array(dw * dh * 4);

  for (let oy = 0; oy < dh; oy++) {
    const y0 = oy * ry;
    const y1 = Math.min((oy + 1) * ry, sh);
    const iy0 = Math.floor(y0);
    const iy1 = Math.min(Math.ceil(y1), sh);
    for (let ox = 0; ox < dw; ox++) {
      const x0 = ox * rx;
      const x1 = Math.min((ox + 1) * rx, sw);
      const ix0 = Math.floor(x0);
      const ix1 = Math.min(Math.ceil(x1), sw);
      let r = 0;
      let g = 0;
      let b = 0;
      let area = 0;
      for (let iy = iy0; iy < iy1; iy++) {
        const wy = Math.min(iy + 1, y1) - Math.max(iy, y0);
        if (wy <= 0) continue;
        const rowBase = iy * sw;
        for (let ix = ix0; ix < ix1; ix++) {
          const wx = Math.min(ix + 1, x1) - Math.max(ix, x0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const p = (rowBase + ix) * 4;
          r += input[p] * w;
          g += input[p + 1] * w;
          b += input[p + 2] * w;
          area += w;
        }
      }
      const q = (oy * dw + ox) * 4;
      const inv = area > 0 ? 1 / area : 0;
      out[q] = r * inv;
      out[q + 1] = g * inv;
      out[q + 2] = b * inv;
      out[q + 3] = 1;
    }
  }
  return { pixels: out, width: dw, height: dh };
}

// ---------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------

/** Parse #rgb / #rrggbb (leading # optional) to 8-bit RGB; falls back to white. */
export function parseHexColor(hex: string): [number, number, number] {
  const s = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return [
      parseInt(s[0] + s[0], 16),
      parseInt(s[1] + s[1], 16),
      parseInt(s[2] + s[2], 16),
    ];
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    return [
      parseInt(s.slice(0, 2), 16),
      parseInt(s.slice(2, 4), 16),
      parseInt(s.slice(4, 6), 16),
    ];
  }
  return [255, 255, 255];
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoke after the click has been processed; immediate revoke can cancel
  // the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---------------------------------------------------------------------------
// The band contract, for whoever implements exportBegin/exportRenderBand/
// exportEnd in web/src/gpu (docs/export-scaling.md section 2)
// ---------------------------------------------------------------------------
//
//  1. `exportBegin(source, state, film, { bitDepth })` uploads `source.pixels`
//     to the GPU **before it returns**, and never reads that Float32Array
//     again. It may be a zero-copy view over wasm linear memory, and every
//     encoder call between bands can grow wasm memory and detach it.
//  2. It returns `{ width, height, bandRows, bandCount }` describing the FINAL
//     output image (crop, coarse orientation and free rotation applied, border
//     NOT applied — this module adds the border). `bandCount` must equal
//     `ceil(height / bandRows)`.
//  3. `exportRenderBand(i)` returns the rows of output band `i`, top-down,
//     RGBA interleaved, sRGB-encoded, `min(bandRows, height - i*bandRows)` rows
//     of `width` pixels — Uint8Array at bitDepth 8, Uint16Array at 16. Bands
//     are requested in order, 0..bandCount-1, exactly once each. The returned
//     view is consumed before the next call, so it may be reused.
//     Any spatial support (adjacency, resample, halation) is handled by
//     rendering into a padded target and returning only the band's own rows;
//     global low-frequency fields (the halation pyramid) are computed once in
//     `exportBegin` and sampled with global UVs, so band boundaries cannot seam.
//  4. `exportEnd()` frees every GPU resource. It is called exactly once for
//     every `exportBegin` that RETURNED, in a `finally`, including when a band
//     throws or the export is aborted mid-flight. An `exportBegin` that throws
//     releases whatever it had already allocated itself — this module cannot
//     end a session that was never handed to it.
//  5. A banded pipeline is not subject to `maxRenderSize()` for the whole
//     image — only for one band plus its padding — which is why this module
//     stops clamping the export scale when the pipeline offers the band API.
//     A pipeline that cannot honour that must not expose `exportBegin`.
