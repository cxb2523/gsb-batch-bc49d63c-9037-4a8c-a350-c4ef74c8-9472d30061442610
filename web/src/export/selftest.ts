// Export module selftest. Run from the repo with:
//   node web/src/export/selftest.ts
//
// Same pattern as web/src/bundle/selftest.ts: only erasable TypeScript syntax
// so node's type stripping executes it directly, and the encoders under test
// are the REAL rawcore wasm exports, not a JS stand-in.
//
// What is proved:
//   * the four export paths — banded or one-shot render, streaming or buffered
//     encode — produce BYTE-IDENTICAL files, for every format, with and
//     without a border, at several band heights;
//   * the border is synthesized per row and lands exactly where the old
//     full-image compositing put it (checked against an independently built
//     reference image);
//   * a banded export's wasm memory growth is bounded by one band plus the
//     compressed output, and is far below the one-shot path's;
//   * a mid-export abort (stale image) leaves no wasm encode session behind;
//   * progress is reported once per band.

export {};

import type { EditState, ExportOptions, ExportRenderSource, GpuPipeline, Store } from '../types';
import type { ExportBandSession, ExportDeps } from './index';

type AnyRecord = Record<string, unknown>;
const nodeImport = async (m: string): Promise<AnyRecord> =>
  (await import(/* @vite-ignore */ m)) as AnyRecord;

const { readFileSync } = (await nodeImport('node:fs')) as {
  readFileSync: (p: unknown) => Uint8Array;
};

// ./index.ts value-imports '../types' without an extension; teach node's
// resolver to retry relative specifiers with '.ts' (as the other selftests do).
interface ResolveCtx { parentURL?: string }
type NextResolve = (specifier: string, context: ResolveCtx) => unknown;
const nodeModule = (await nodeImport('node' + ':module')) as {
  registerHooks?: (hooks: {
    resolve: (specifier: string, context: ResolveCtx, next: NextResolve) => unknown;
  }) => void;
};
nodeModule.registerHooks?.({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (specifier.startsWith('.') && !specifier.endsWith('.ts')) {
        return next(`${specifier}.ts`, context);
      }
      throw err;
    }
  },
});

type ExportModule = typeof import('./index');
type Types = typeof import('../types');

const exportMod = (await import('./index' + '.ts')) as ExportModule;
const types = (await import('../types' + '.ts')) as Types;
const { runExportToBlob, EXPORT_STALE_MESSAGE } = exportMod;
const { DEFAULT_EDIT_STATE } = types;

let failures = 0;
let checks = 0;
function assert(cond: boolean, msg: string): void {
  checks++;
  if (!cond) {
    failures++;
    console.error('FAIL: ' + msg);
  }
}

// ---------------------------------------------------------------------------
// The real rawcore wasm
// ---------------------------------------------------------------------------

const wasmJs = new URL('../wasm/rawcore.js', import.meta.url);
const wasmBin = new URL('../wasm/rawcore_bg.wasm', import.meta.url);
let wasm: Record<string, unknown>;
// `init()` resolves with the raw wasm exports, whose `memory` is what the
// memory measurement below reads (main.ts keeps it for the same reason).
let wasmMemory: { buffer: ArrayBuffer };
try {
  wasm = (await import(wasmJs.href)) as Record<string, unknown>;
  const exports = await (
    wasm.default as (o: { module_or_path: Uint8Array }) => Promise<{ memory: { buffer: ArrayBuffer } }>
  )({ module_or_path: readFileSync(wasmBin) });
  wasmMemory = exports.memory;
} catch (e) {
  console.error('cannot load rawcore wasm — run `bash crates/rawcore/build.sh` first');
  console.error(String(e));
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
  throw e;
}

const encode_image8 = wasm.encode_image8 as ExportDeps['encode8'];
const encode_image16 = wasm.encode_image16 as ExportDeps['encode16'];
const streamApi = {
  encode_begin: wasm.encode_begin as (f: string, w: number, h: number, q: number) => number,
  encode_rows8: wasm.encode_rows8 as (s: number, r: Uint8Array, n: number) => void,
  encode_rows16: wasm.encode_rows16 as (s: number, r: Uint16Array, n: number) => void,
  encode_drain: wasm.encode_drain as (s: number, max: number) => Uint8Array,
  encode_finish: wasm.encode_finish as (s: number) => Uint8Array,
  encode_abort: wasm.encode_abort as (s: number) => void,
};
const encode_rows_written = wasm.encode_rows_written as (s: number) => number;

/** True when the session handle is gone (finished or aborted). */
function sessionClosed(handle: number): boolean {
  try {
    encode_rows_written(handle);
    return false;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// A synthetic "rendered image": deterministic, and the same pixels whether it
// is produced in one piece or band by band.
// ---------------------------------------------------------------------------

function fill8(dst: Uint8Array, w: number, y0: number, rows: number): void {
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y0 + y) * w + x;
      const o = (y * w + x) * 4;
      dst[o] = (i * 7) & 0xff;
      dst[o + 1] = (i * 13 + x) & 0xff;
      dst[o + 2] = (255 - (i & 0xff)) & 0xff;
      dst[o + 3] = 255;
    }
  }
}

function fill16(dst: Uint16Array, w: number, y0: number, rows: number): void {
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y0 + y) * w + x;
      const o = (y * w + x) * 4;
      dst[o] = (i * 2551) & 0xffff;
      dst[o + 1] = (i * 7919 + x) & 0xffff;
      dst[o + 2] = 65535 - (i & 0xffff);
      dst[o + 3] = 65535;
    }
  }
}

interface FakePipelineOpts {
  width: number;
  height: number;
  /** null = expose no band API (the one-shot fallback path). */
  bandRows: number | null;
}

interface FakePipeline {
  pipeline: GpuPipeline;
  renders: number;
  bands: number;
  ended: number;
}

function fakePipeline(opts: FakePipelineOpts): FakePipeline {
  const state: FakePipeline = {
    pipeline: null as unknown as GpuPipeline,
    renders: 0,
    bands: 0,
    ended: 0,
  };
  const { width, height } = opts;
  let depth: 8 | 16 = 8;
  let band: Uint8Array | Uint16Array | null = null;
  const api: AnyRecord = {
    maxRenderSize: () => 16384,
    exportRender(
      _source: ExportRenderSource, _s: EditState, _f: unknown, o: { bitDepth: 8 | 16 },
    ) {
      state.renders++;
      const data = o.bitDepth === 16
        ? new Uint16Array(width * height * 4)
        : new Uint8Array(width * height * 4);
      if (o.bitDepth === 16) fill16(data as Uint16Array, width, 0, height);
      else fill8(data as Uint8Array, width, 0, height);
      return { data, width, height };
    },
  };
  if (opts.bandRows !== null) {
    const rows = opts.bandRows;
    api.exportBegin = (
      _source: ExportRenderSource, _s: EditState, _f: unknown, o: { bitDepth: 8 | 16 },
    ): ExportBandSession => {
      depth = o.bitDepth;
      band = depth === 16
        ? new Uint16Array(rows * width * 4)
        : new Uint8Array(rows * width * 4);
      return { width, height, bandRows: rows, bandCount: Math.ceil(height / rows) };
    };
    api.exportRenderBand = (index: number): Uint8Array | Uint16Array => {
      state.bands++;
      const y0 = index * rows;
      const n = Math.min(rows, height - y0);
      if (depth === 16) fill16(band as Uint16Array, width, y0, n);
      else fill8(band as Uint8Array, width, y0, n);
      // Only the band's own rows are valid, exactly as the contract says.
      return depth === 16
        ? (band as Uint16Array).subarray(0, n * width * 4)
        : (band as Uint8Array).subarray(0, n * width * 4);
    };
    api.exportEnd = (): void => {
      state.ended++;
      band = null;
    };
  }
  state.pipeline = api as unknown as GpuPipeline;
  return state;
}

function makeDeps(
  pipeline: GpuPipeline,
  over: Partial<ExportDeps> = {},
  state: EditState = DEFAULT_EDIT_STATE,
): ExportDeps {
  const store = { get: () => state } as unknown as Store;
  return {
    pipeline,
    store,
    // The source is never looked at by the fake pipeline; it only has to exist.
    getFullSource: (): ExportRenderSource => ({
      pixels: new Float32Array(4),
      width: 1,
      height: 1,
    }),
    buildFilm: () => null,
    encode8: encode_image8,
    encode16: encode_image16,
    ...over,
  };
}

const OPTS = (over: Partial<ExportOptions> = {}): ExportOptions => ({
  format: 'png8',
  quality: 90,
  maxDim: null,
  border: null,
  filenameBase: 'test',
  ...over,
});

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

function sameBytes(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return -1;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
  return diff;
}

// ---------------------------------------------------------------------------
// 1. Four paths, one file
// ---------------------------------------------------------------------------

{
  const W = 213;
  const H = 149;
  const formats: ExportOptions['format'][] = ['png8', 'jpeg', 'png16', 'tiff16'];
  const borders: (ExportOptions['border'])[] = [null, { sizePct: 4, color: '#1a2b3c' }];
  for (const format of formats) {
    for (const border of borders) {
      const opts = OPTS({ format, border });
      const results: { label: string; bytes: Uint8Array }[] = [];
      for (const bandRows of [null, 1, 7, 64, H]) {
        for (const streaming of [false, true]) {
          const fake = fakePipeline({ width: W, height: H, bandRows });
          const deps = makeDeps(
            fake.pipeline, streaming ? { encoder: streamApi } : {},
          );
          const { blob, filename } = await runExportToBlob(deps, opts);
          results.push({
            label: `bands=${bandRows ?? 'one-shot'} ${streaming ? 'streamed' : 'buffered'}`,
            bytes: await bytesOf(blob),
          });
          assert(
            filename === `test-clean.${format === 'jpeg' ? 'jpg' : format === 'tiff16' ? 'tif' : 'png'}`,
            `filename for ${format}: ${filename}`,
          );
          if (bandRows !== null) {
            assert(fake.ended === 1, `${format}: exportEnd called exactly once`);
            assert(fake.renders === 0, `${format}: a banded export never calls exportRender`);
          } else {
            assert(fake.renders === 1, `${format}: the fallback renders once`);
          }
        }
      }
      const first = results[0];
      let worst = 0;
      for (const r of results.slice(1)) {
        const diff = sameBytes(first.bytes, r.bytes);
        if (diff !== 0) {
          worst = Math.max(worst, diff < 0 ? 1 : diff);
          console.error(
            `  ${format} border=${border ? 'yes' : 'no'}: ${r.label} differs from `
            + `${first.label} (${diff < 0 ? 'different length' : diff + ' bytes'})`,
          );
        }
      }
      assert(
        worst === 0,
        `${format}${border ? ' with border' : ''}: all ${results.length} render/encode `
        + 'combinations are byte-identical',
      );
    }
  }
  console.log('  path equivalence: 4 formats x 2 borders x 10 combinations, 0 differing bytes');
}

// ---------------------------------------------------------------------------
// 2. The border lands where a full-image composite would put it
// ---------------------------------------------------------------------------

{
  const W = 61;
  const H = 43;
  const pct = 6;
  const borderPx = Math.max(1, Math.round((pct / 100) * Math.max(W, H)));
  const outW = W + 2 * borderPx;
  const outH = H + 2 * borderPx;

  // Reference: composite the whole image the way the module used to.
  const image = new Uint16Array(W * H * 4);
  fill16(image, W, 0, H);
  const ref = new Uint16Array(outW * outH * 4);
  const [r8, g8, b8] = [0x1a, 0x2b, 0x3c];
  for (let i = 0; i < outW * outH; i++) {
    ref[i * 4] = r8 * 257;
    ref[i * 4 + 1] = g8 * 257;
    ref[i * 4 + 2] = b8 * 257;
    ref[i * 4 + 3] = 65535;
  }
  for (let y = 0; y < H; y++) {
    ref.set(
      image.subarray(y * W * 4, (y + 1) * W * 4),
      ((y + borderPx) * outW + borderPx) * 4,
    );
  }
  const wanted = encode_image16('png16', ref, outW, outH);

  const fake = fakePipeline({ width: W, height: H, bandRows: 5 });
  const deps = makeDeps(fake.pipeline, { encoder: streamApi });
  const { blob } = await runExportToBlob(
    deps, OPTS({ format: 'png16', border: { sizePct: pct, color: '#1a2b3c' } }),
  );
  const got = await bytesOf(blob);
  assert(
    sameBytes(wanted, got) === 0,
    'row-synthesized border is byte-identical to a full-image composite',
  );
}

// ---------------------------------------------------------------------------
// 3. The size this whole exercise exists for: a 100 MP 16-bit export
// ---------------------------------------------------------------------------

{
  const W = 12000;
  const H = 8192; // 98.3 MP — beyond every current full-frame sensor
  const MB = 1 << 20;
  const bandRows = 64;
  const before = wasmMemory.buffer.byteLength;
  const t0 = Date.now();
  const fake = fakePipeline({ width: W, height: H, bandRows });
  const { blob } = await runExportToBlob(
    makeDeps(fake.pipeline, { encoder: streamApi }), OPTS({ format: 'png16' }),
  );
  const ms = Date.now() - t0;
  const growth = wasmMemory.buffer.byteLength - before;
  console.log(
    `  ${W}x${H} (${((W * H) / 1e6).toFixed(1)} MP) png16 in ${Math.ceil(H / bandRows)} bands: `
    + `${(blob.size / MB).toFixed(1)} MB file in ${(ms / 1000).toFixed(1)} s, `
    + `wasm grew ${(growth / MB).toFixed(1)} MB `
    + `(total wasm heap ${(wasmMemory.buffer.byteLength / MB).toFixed(1)} MB)`,
  );
  assert(blob.size > 0, 'a 98 MP 16-bit PNG is produced');
  assert(
    growth <= 32 * MB,
    `a 98 MP export grew wasm by ${(growth / MB).toFixed(1)} MB; the point is that it does not`,
  );
  assert(fake.bands === Math.ceil(H / bandRows), 'every band was rendered');
}

// ---------------------------------------------------------------------------
// 4. Memory: side by side with the path that pulls the image into wasm
// ---------------------------------------------------------------------------

{
  const W = 4000;
  const H = 3000;
  const MB = 1 << 20;
  const bandRows = 64;

  const before = wasmMemory.buffer.byteLength;
  const fakeBanded = fakePipeline({ width: W, height: H, bandRows });
  const banded = await runExportToBlob(
    makeDeps(fakeBanded.pipeline, { encoder: streamApi }), OPTS({ format: 'png16' }),
  );
  const afterBanded = wasmMemory.buffer.byteLength;
  const bandedBytes = await bytesOf(banded.blob);

  const fakeOneShot = fakePipeline({ width: W, height: H, bandRows: null });
  const oneShot = await runExportToBlob(makeDeps(fakeOneShot.pipeline), OPTS({ format: 'png16' }));
  const afterOneShot = wasmMemory.buffer.byteLength;
  const oneShotBytes = await bytesOf(oneShot.blob);

  const bandedGrowth = afterBanded - before;
  const oneShotGrowth = afterOneShot - afterBanded;
  const bandBytes = bandRows * W * 4 * 2;
  console.log(
    `  ${W}x${H} png16: banded wasm growth ${(bandedGrowth / MB).toFixed(1)} MB `
    + `(one band ${(bandBytes / MB).toFixed(1)} MB + file ${(bandedBytes.length / MB).toFixed(1)} MB), `
    + `then one-shot grew a further ${(oneShotGrowth / MB).toFixed(1)} MB `
    + `(its RGBA16 buffer alone is ${((W * H * 4 * 2) / MB).toFixed(1)} MB)`,
  );
  assert(
    sameBytes(bandedBytes, oneShotBytes) === 0,
    'a 12 MP banded export is byte-identical to the one-shot export',
  );
  assert(
    bandedGrowth <= bandBytes + 16 * MB,
    `banded wasm growth ${bandedGrowth} exceeds one band + one output chunk`,
  );
  assert(
    oneShotGrowth > W * H * 4 * 2,
    'the one-shot path really does pull the whole image into wasm '
    + `(${(oneShotGrowth / MB).toFixed(1)} MB)`,
  );
}

// ---------------------------------------------------------------------------
// 5. Abort: no wasm session, no GPU resources left behind
// ---------------------------------------------------------------------------

{
  const W = 64;
  const H = 40;
  let opened = -1;
  const spy = {
    ...streamApi,
    encode_begin(f: string, w: number, h: number, q: number): number {
      opened = streamApi.encode_begin(f, w, h, q);
      return opened;
    },
  };
  const fake = fakePipeline({ width: W, height: H, bandRows: 8 });
  let calls = 0;
  const deps = makeDeps(fake.pipeline, {
    encoder: spy,
    // Stale from the third band on.
    isStale: () => ++calls > 3,
  });
  let message = '';
  try {
    await runExportToBlob(deps, OPTS({ format: 'png16' }));
  } catch (e) {
    message = (e as Error).message;
  }
  assert(message === EXPORT_STALE_MESSAGE, `an aborted export throws the stale error (${message})`);
  assert(sessionClosed(opened), 'the wasm encode session is aborted, not leaked');
  assert(fake.ended === 1, 'exportEnd runs on the abort path too');
  assert(fake.bands < 5, `the export stopped early (${fake.bands} bands rendered)`);
}

// ---------------------------------------------------------------------------
// 6. Progress is reported once per band
// ---------------------------------------------------------------------------

{
  const W = 40;
  const H = 100;
  const seen: string[] = [];
  const fake = fakePipeline({ width: W, height: H, bandRows: 25 });
  const deps = makeDeps(fake.pipeline, {
    encoder: streamApi,
    onProgress: (done, total, label) => seen.push(`${done}/${total} ${label}`),
  });
  await runExportToBlob(deps, OPTS({ format: 'png8' }));
  assert(seen.length === 5, `one progress event per band plus the opening one (${seen.length})`);
  assert(seen[0] === '0/4 Band 0/4' && seen[4] === '4/4 Band 4/4', `progress labels: ${seen.join(', ')}`);
  assert(fake.bands === 4, 'every band was rendered exactly once');
}

// ---------------------------------------------------------------------------
// 7. A malformed band provider is refused, not encoded into a broken file
// ---------------------------------------------------------------------------

{
  const bad = {
    maxRenderSize: () => 16384,
    exportBegin: () => ({ width: 10, height: 10, bandRows: 4, bandCount: 3 }),
    exportRenderBand: () => new Uint8Array(4 * 10 * 4 - 8), // one row short
    exportEnd: () => {},
  } as unknown as GpuPipeline;
  let message = '';
  try {
    await runExportToBlob(makeDeps(bad, { encoder: streamApi }), OPTS({ format: 'png8' }));
  } catch (e) {
    message = (e as Error).message;
  }
  assert(message.includes('band 0 returned'), `a short band is refused (${message})`);

  const zero = {
    maxRenderSize: () => 16384,
    exportBegin: () => ({ width: 0, height: 10, bandRows: 4, bandCount: 3 }),
    exportRenderBand: () => new Uint8Array(0),
    exportEnd: () => {},
  } as unknown as GpuPipeline;
  message = '';
  try {
    await runExportToBlob(makeDeps(zero, { encoder: streamApi }), OPTS({ format: 'png8' }));
  } catch (e) {
    message = (e as Error).message;
  }
  assert(message.includes('invalid band session'), `an empty band session is refused (${message})`);
}

// ---------------------------------------------------------------------------
console.log(`\nselftest: ${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`selftest FAILED: ${failures} failing check(s)`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log('selftest OK');
}
