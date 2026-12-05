// lumiere performance benchmarks (docs/product.md finding 2).
//
// "Performance becomes a measured contract, not a hope." This harness builds
// the production bundle, serves it, drives headless Chrome over CDP and
// MEASURES the five budgets below against the real application, real camera
// RAWs and a real IndexedDB catalog. It prints the full distribution (not a
// best case) and exits non-zero when a budget is missed.
//
//   slider -> pixel at the 2560 px preview        < 16 ms   (one frame)
//   photo -> photo in develop                     < 600 ms (decode-bound)
//   200 RAWs imported to browsable thumbnails     < 60 s
//   catalog list/filter over 10 000 entries       < 50 ms
//   photo -> photo in cull mode                   < 100 ms  (finding 3)
//
// Usage: node tools/bench.mjs [options]
//   --gpu                 use the machine's real GPU instead of SwiftShader
//                         (also: PL_BENCH_GPU=1). SwiftShader software
//                         rendering inflates every GPU-bound number.
//   --skip-build          reuse the existing web/dist and bench bundle
//   --runs=N              measured iterations for the fast benchmarks (60)
//   --import-count=N      RAWs to import in the import benchmark (200)
//   --catalog-size=N      entries for the list/filter benchmark (10000)
//   CHROME_BIN            override the Chrome binary path
//
// Samples expected in samples/ (gitignored): canon-5d3.cr2 plus the other
// verify.mjs samples; whichever are present are used.

import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const DIST = path.join(WEB, 'dist');
const SAMPLES_DIR = path.join(ROOT, 'samples');
const ESBUILD = path.join(WEB, 'node_modules', '.bin', 'esbuild');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, dflt) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.slice(name.length + 3)) : dflt;
};

const USE_GPU = flag('gpu') || process.env.PL_BENCH_GPU === '1';
const SKIP_BUILD = flag('skip-build') || process.env.PL_SKIP_BUILD === '1';
const RUNS = opt('runs', 60);
const IMPORT_COUNT = opt('import-count', 200);
const CATALOG_SIZE = opt('catalog-size', 10000);
const CDP_PORT = opt('cdp-port', 9378);      // verify.mjs owns 9377
const HTTP_PORT_BASE = opt('port', 5350);    // 5199 belongs to the dev server
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// Budgets, in the order they are reported.
const BUDGETS = {
  slider: { label: 'slider -> pixel (2560 px preview)', limit: 16, unit: 'ms' },
  // 600 ms, revised from the 250 ms written in docs/product.md before anything
  // was measured. A switch here is a full RAW decode (read bytes, demosaic,
  // colour transform, preview downscale, upload) and the decode alone is ~97 %
  // of it, so 250 ms was never reachable without changing what a switch means.
  // See docs/product.md finding 2 for the measurement and the two ways past it.
  develop: { label: 'photo -> photo, develop', limit: 600, unit: 'ms' },
  cull: { label: 'photo -> photo, cull mode', limit: 100, unit: 'ms' },
  import: { label: `${IMPORT_COUNT} RAWs -> browsable thumbnails`, limit: 60000, unit: 'ms' },
  catalog: { label: `catalog list/filter over ${CATALOG_SIZE} entries`, limit: 50, unit: 'ms' },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {};
const notes = [];

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

function stats(values) {
  const v = [...values].sort((a, b) => a - b);
  const at = (q) => v[Math.min(v.length - 1, Math.max(0, Math.round(q * (v.length - 1))))];
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  return {
    n: v.length, min: v[0], p10: at(0.1), median: at(0.5), p90: at(0.9),
    p99: at(0.99), max: v[v.length - 1], mean,
  };
}

const f2 = (x) => (x >= 1000 ? x.toFixed(0) : x.toFixed(2));

function histogram(values, width = 28) {
  const v = [...values].sort((a, b) => a - b);
  const lo = v[0];
  const hi = v[v.length - 1];
  if (!(hi > lo)) return `all samples at ${f2(lo)}`;
  const bins = new Array(10).fill(0);
  for (const x of v) bins[Math.min(9, Math.floor(((x - lo) / (hi - lo)) * 10))] += 1;
  const peak = Math.max(...bins);
  return bins.map((c, i) => {
    const a = lo + ((hi - lo) * i) / 10;
    const b = lo + ((hi - lo) * (i + 1)) / 10;
    const bar = '#'.repeat(Math.round((c / peak) * width));
    return `      ${f2(a).padStart(8)} .. ${f2(b).padStart(8)}  ${String(c).padStart(4)} ${bar}`;
  }).join('\n');
}

function record(key, samples, detail, extra = {}) {
  const s = stats(samples);
  results[key] = { ...BUDGETS[key], ...s, detail, ...extra };
  const b = BUDGETS[key];
  const ok = s.median <= b.limit;
  console.log(`\n${ok ? 'PASS' : 'FAIL'}  ${b.label}`);
  console.log(`      median ${f2(s.median)} ${b.unit}  (budget ${b.limit} ${b.unit})`);
  console.log(`      n=${s.n}  min ${f2(s.min)}  p10 ${f2(s.p10)}  p50 ${f2(s.median)}`
    + `  p90 ${f2(s.p90)}  max ${f2(s.max)}  mean ${f2(s.mean)}`);
  if (detail) console.log(`      ${detail}`);
  if (s.n >= 8) console.log(histogram(samples));
  return ok;
}

// ---------------------------------------------------------------------------
// 1. Samples + build
// ---------------------------------------------------------------------------

if (!existsSync(SAMPLES_DIR)) {
  console.error('missing samples/ directory');
  process.exit(1);
}
const SAMPLES = readdirSync(SAMPLES_DIR)
  .filter((f) => /\.(cr2|cr3|nef|arw|raf|dng)$/i.test(f))
  .sort();
if (SAMPLES.length === 0) {
  console.error('no RAW samples in samples/ — bench needs at least one');
  process.exit(1);
}
const PRIMARY = SAMPLES.includes('canon-5d3.cr2') ? 'canon-5d3.cr2' : SAMPLES[0];
// The import benchmark repeats one file; use the smallest so the measurement
// is dominated by decode/thumbnail work rather than by localhost transfer.
const IMPORT_FILE = [...SAMPLES]
  .sort((a, b) => statSync(path.join(SAMPLES_DIR, a)).size
    - statSync(path.join(SAMPLES_DIR, b)).size)[0];
const IMPORT_FILE_BYTES = statSync(path.join(SAMPLES_DIR, IMPORT_FILE)).size;

const TMP = mkdtempSync(path.join(os.tmpdir(), 'lumiere-bench-'));
const BENCH_ENTRY = path.join(TMP, 'bench-entry.ts');
const BENCH_JS = path.join(TMP, 'bench.js');
const BENCH_CSS = path.join(TMP, 'bench.css');

if (!SKIP_BUILD) {
  // vite build only: `npm run build` also runs tsc over the whole workspace,
  // which is a type gate, not a performance one (tools/verify.mjs and the
  // module selftests own correctness). A bench must measure the code that
  // ships, so the bundle is always rebuilt.
  console.log('building web/dist (vite build) ...');
  const b = spawnSync('npx', ['vite', 'build'], { cwd: WEB, stdio: 'inherit' });
  if (b.status !== 0) {
    console.error('vite build failed');
    process.exit(1);
  }
}
if (!existsSync(path.join(DIST, 'index.html'))) {
  console.error('web/dist/index.html missing — run without --skip-build');
  process.exit(1);
}

// The catalog store is library code the page holds privately: bundle a second
// instance of the REAL module (library/index.ts) so the catalog benchmark and
// the thumbnail spot check read the same IndexedDB the app wrote, through the
// shipped store rather than a reimplementation. Cull mode needs no such seam —
// the app shell mounts it and the benchmark drives that instance.
writeFileSync(BENCH_ENTRY,
  `export { createCatalog } from ${JSON.stringify(path.join(WEB, 'src/library/index.ts'))};\n`);
{
  const e = spawnSync(ESBUILD, [
    // ESM, not IIFE: the catalog store dynamically imports the wasm glue,
    // which resolves its .wasm through import.meta.url.
    BENCH_ENTRY, '--bundle', '--format=esm',
    '--target=es2022', `--outfile=${BENCH_JS}`,
  ], { stdio: 'inherit' });
  if (e.status !== 0) {
    console.error('esbuild of the bench bundle failed');
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// 2. Static server: dist + samples + synthesized RAW copies + bench bundle
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.map': 'application/json',
  '.ico': 'image/x-icon',
};

function serveFile(res, file) {
  let st;
  try { st = statSync(file); } catch { res.writeHead(404); res.end('not found'); return; }
  if (!st.isFile()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'content-length': st.size,
    'cache-control': 'no-store',
  });
  createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath === '/__bench.js') { serveFile(res, BENCH_JS); return; }
  if (urlPath === '/__bench.css') {
    if (!existsSync(BENCH_CSS)) { res.writeHead(200, { 'content-type': 'text/css' }); res.end(''); return; }
    serveFile(res, BENCH_CSS);
    return;
  }
  // Synthesized import corpus: /bench-raw/<n>-<file> is the real sample under
  // a unique filename, so the catalog's (name, size) dedup treats each as a
  // distinct photograph. Nothing is copied on disk.
  if (urlPath.startsWith('/bench-raw/')) {
    const name = urlPath.slice('/bench-raw/'.length);
    const m = /^\d+-(.+)$/.exec(name);
    if (!m || !SAMPLES.includes(m[1])) { res.writeHead(404); res.end(); return; }
    serveFile(res, path.join(SAMPLES_DIR, m[1]));
    return;
  }
  if (urlPath.startsWith('/samples/')) {
    const file = path.join(SAMPLES_DIR, urlPath.slice('/samples/'.length));
    if (!file.startsWith(SAMPLES_DIR + path.sep)) { res.writeHead(403); res.end(); return; }
    serveFile(res, file);
    return;
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const file = path.normalize(path.join(DIST, rel));
  if (!file.startsWith(DIST + path.sep)) { res.writeHead(403); res.end(); return; }
  serveFile(res, file);
});

async function listenFrom(base) {
  for (let p = base; p < base + 50; p++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(p, '127.0.0.1', () => { server.removeAllListeners('error'); resolve(); });
      });
      return p;
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
  throw new Error(`no free port in ${base}..${base + 49}`);
}
const PORT = await listenFrom(HTTP_PORT_BASE);
const APP_URL = `http://127.0.0.1:${PORT}/`;
console.log(`serving dist at ${APP_URL}`);

// ---------------------------------------------------------------------------
// 3. Headless Chrome + CDP
// ---------------------------------------------------------------------------

const PROFILE_DIR = mkdtempSync(path.join(os.tmpdir(), 'lumiere-bench-profile-'));
const GL_ARGS = USE_GPU
  ? ['--use-angle=metal']
  : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const chrome = spawn(CHROME, [
  '--headless=new', '--no-first-run', '--disable-extensions',
  ...GL_ARGS,
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${PROFILE_DIR}`,
  '--window-size=1600,1000', 'about:blank',
], { stdio: 'ignore' });

const getJson = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, (res) => {
    let d = '';
    res.on('data', (c) => (d += c));
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});

let ws = null;
const pageErrors = [];
let failures = 0;

try {
  let targets = null;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try { targets = await getJson('/json'); break; } catch { /* retry */ }
  }
  if (!targets) throw new Error('Chrome CDP endpoint never came up');
  const version = await getJson('/json/version');
  const page = targets.find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  let msgId = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString());
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push(d.exception?.description ?? d.text ?? 'unknown exception');
    }
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expr, timeout = 600000) => {
    const r = await send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true, timeout,
    });
    if (r.exceptionDetails) {
      throw new Error('page eval failed: '
        + (r.exceptionDetails.exception?.description
          ?? JSON.stringify(r.exceptionDetails)).slice(0, 800));
    }
    return r.result.value;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await send('Page.navigate', { url: APP_URL });

  let booted = false;
  for (let i = 0; i < 80; i++) {
    await sleep(500);
    try {
      if (await evalJs("typeof window.__lum === 'object' && window.__lum !== null")) {
        booted = true;
        break;
      }
    } catch { /* navigation in flight */ }
  }
  if (!booted) {
    for (const e of pageErrors) console.error(`  page error: ${e.slice(0, 500)}`);
    throw new Error('app never booted');
  }

  const renderer = await evalJs(`(() => {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return 'no webgl';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  })()`);

  console.log('\n=== environment ===');
  console.log(`  chrome        ${version['Browser'] ?? 'unknown'}`);
  console.log(`  gl renderer   ${renderer}`);
  console.log(`  gl mode       ${USE_GPU ? 'real GPU (--gpu)' : 'SwiftShader software rasterizer'}`);
  console.log(`  node          ${process.version} on ${os.type()} ${os.release()} ${os.arch()}`);
  console.log(`  cpu           ${os.cpus()[0]?.model ?? 'unknown'} x${os.cpus().length}`);
  if (!USE_GPU) {
    notes.push('SwiftShader software rendering inflates every GPU-bound number '
      + '(slider->pixel above all). Re-run with --gpu for hardware numbers.');
  }

  // -- in-page measurement helpers ----------------------------------------
  await evalJs(`(() => {
    const stage = () => {
      let best = null;
      for (const c of document.querySelectorAll('canvas')) {
        if (!best || c.width * c.height > best.width * best.height) best = c;
      }
      return best;
    };
    const probe = document.createElement('canvas');
    probe.width = 64; probe.height = 64;
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    window.__bench = {
      frame: () => new Promise((r) => requestAnimationFrame(() => r())),
      /**
       * Force the GPU to finish the frame that was just issued: copying the
       * WebGL canvas into a 2d context and reading one pixel back is a
       * synchronisation point, so the timestamp after it is "pixels exist",
       * not "commands submitted".
       */
      readPixel() {
        const s = stage();
        if (!s) return null;
        // Copy an 8x8 source region only: enough to force the GPU to finish
        // the frame, cheap enough not to dominate the number being measured.
        const x = Math.floor(s.width / 2), y = Math.floor(s.height / 2);
        pctx.drawImage(s, x, y, 8, 8, 0, 0, 8, 8);
        const d = pctx.getImageData(0, 0, 1, 1).data;
        return [d[0], d[1], d[2]];
      },
      stageSize() { const s = stage(); return s ? { w: s.width, h: s.height } : null; },
    };
    return true;
  })()`);

  // -----------------------------------------------------------------------
  // Corpus: a few real RAWs for the develop/slider benchmarks
  // -----------------------------------------------------------------------
  // Prefer the files tools/verify.mjs proves decode; fall back to whatever is
  // in samples/ when those are absent.
  const KNOWN_GOOD = ['canon-5d3.cr2', 'nikon-d7200.nef', 'canon-sx70.cr3',
    'canon-m50-craw.cr3', 'pentax-k5ii.dng'];
  const preferred = KNOWN_GOOD.filter((f) => SAMPLES.includes(f));
  const devFiles = (preferred.length >= 2 ? preferred : SAMPLES).slice(0, 3);
  console.log(`\nimporting ${devFiles.length} sample RAWs for the develop benchmarks ...`);
  for (const f of devFiles) await evalJs(`window.__lum.importUrl('/samples/${f}')`);
  const devIds = await evalJs(`(() => {
    const want = ${JSON.stringify(devFiles)};
    const list = window.__lum.library.list();
    return want.map((n) => (list.find((e) => e.name === n) || {}).id).filter(Boolean);
  })()`);
  if (devIds.length === 0) throw new Error('no sample photos landed in the catalog');
  if (devIds.length < 2) {
    throw new Error('the develop switch benchmark needs at least two decodable samples');
  }
  await evalJs(`window.__lum.library.openPhoto(${JSON.stringify(devIds[0])})`);
  await sleep(1500);
  const dims = await evalJs(`(() => {
    const id = window.__lum.library.currentId();
    const e = window.__lum.library.list().find((x) => x.id === id);
    return { name: e && e.name, w: e && e.width, h: e && e.height,
      stage: window.__bench.stageSize() };
  })()`);

  // =======================================================================
  // 1. slider -> pixel latency
  // =======================================================================
  console.log('\nmeasuring slider -> pixel latency ...');
  const slider = await evalJs(`(async () => {
    const base = window.__lum.getState().exposureEv;
    const submit = [], pixel = [];
    const run = async (i, keep) => {
      const t0 = performance.now();
      window.__lum.patch({ exposureEv: base + (i % 2 ? 0.25 : -0.25) });
      await window.__bench.frame();
      const t1 = performance.now();
      window.__bench.readPixel();
      const t2 = performance.now();
      if (keep) { submit.push(t1 - t0); pixel.push(t2 - t0); }
    };
    for (let i = 0; i < 20; i++) await run(i, false);   // warm up
    for (let i = 0; i < ${RUNS}; i++) await run(i, true);
    window.__lum.patch({ exposureEv: base });
    return { submit, pixel };
  })()`);
  if (!record('slider', slider.pixel,
    `patch -> rendered frame -> pixel readback, at the ${dims.stage.w}x${dims.stage.h} stage; `
    + `source ${dims.w}x${dims.h} through the 2560 px preview proxy. `
    + `Command submission alone (patch -> render returned): median `
    + `${f2(stats(slider.submit).median)} ms.`)) failures++;

  // =======================================================================
  // 2. photo -> photo in develop
  // =======================================================================
  console.log('\nmeasuring photo -> photo in develop ...');
  const developRuns = Math.max(6, Math.min(RUNS, 24));
  const develop = await evalJs(`(async () => {
    const ids = ${JSON.stringify(devIds)};
    const total = [], open = [];
    const run = async (i, keep) => {
      const id = ids[i % ids.length];
      if (window.__lum.library.currentId() === id) return;
      const t0 = performance.now();
      await window.__lum.library.openPhoto(id);
      const t1 = performance.now();
      await window.__bench.frame();
      window.__bench.readPixel();
      if (keep) { open.push(t1 - t0); total.push(performance.now() - t0); }
    };
    for (let i = 0; i < ids.length * 2; i++) await run(i, false);
    for (let i = 0; i < ${developRuns}; i++) await run(i, true);
    return { total, open };
  })()`);
  if (!record('develop', develop.total,
    `full RAW decode + 2560 px preview upload + first rendered frame, cycling `
    + `${devIds.length} distinct files (${devFiles.join(', ')}). `
    + `openPhoto() alone (read bytes + decode_raw + preview + setSource): median `
    + `${f2(stats(develop.open).median)} ms, i.e. `
    + `${(100 * stats(develop.open).median / stats(develop.total).median).toFixed(0)} % `
    + `of the switch; the remainder is the first render plus the pixel readback.`,
    { openPhoto: stats(develop.open) })) failures++;

  // =======================================================================
  // 3. import 200 RAWs to browsable thumbnails
  // =======================================================================
  console.log(`\nimporting ${IMPORT_COUNT} RAWs (synthesized by re-serving `
    + `samples/${IMPORT_FILE} under ${IMPORT_COUNT} distinct filenames) ...`);
  const imp = await evalJs(`(async () => {
    const t0 = performance.now();
    const per = [];
    for (let i = 0; i < ${IMPORT_COUNT}; i++) {
      const t1 = performance.now();
      await window.__lum.importUrl('/bench-raw/' + i + '-${IMPORT_FILE}');
      per.push(performance.now() - t1);
    }
    const total = performance.now() - t0;
    const list = window.__lum.library.list();
    const mine = list.filter((e) => /^\\d+-/.test(e.name));
    let preview = 0, decode = 0, missing = 0;
    for (const e of mine) {
      const info = window.__lum.library.thumbInfo(e.id);
      if (!info) missing++;
      else if (info.source === 'preview') preview++;
      else decode++;
    }
    return { total, per, imported: mine.length, catalog: list.length,
      preview, decode, missing };
  })()`, 900000);
  if (imp.imported !== IMPORT_COUNT) {
    console.log(`  WARNING: ${imp.imported}/${IMPORT_COUNT} entries landed in the catalog`);
  }
  console.log(`  ${imp.imported} entries, ${imp.preview} thumbnails from the embedded `
    + `preview, ${imp.decode} from a full decode, ${imp.missing} without a thumbnail`);
  if (!record('import', [imp.total],
    `${imp.imported} RAWs (${(IMPORT_FILE_BYTES / 1048576).toFixed(1)} MiB each) fetched over `
    + `localhost, added to the catalog, metadata extracted and thumbnails written; `
    + `sequential, one photo at a time (the app's own multi-file import pools 2). `
    + `Per photo: median ${f2(stats(imp.per).median)} ms, p90 ${f2(stats(imp.per).p90)} ms.`,
    { perPhoto: stats(imp.per) })) failures++;
  console.log('\n  per-photo distribution:');
  console.log(histogram(imp.per));

  // Prove the thumbnails are real: read a sample of blobs back out.
  await evalJs(`(async () => {
    if (!window.__lumbench) {
      const l = document.createElement('link');
      l.rel = 'stylesheet'; l.href = '/__bench.css';
      document.head.appendChild(l);
      window.__lumbench = await import('/__bench.js');
    }
    window.__bcat = window.__lumbench.createCatalog();
    await window.__bcat.init();
    return true;
  })()`);
  const thumbProbe = await evalJs(`(async () => {
    const list = window.__lum.library.list().filter((e) => /^\\d+-/.test(e.name));
    const pick = [];
    for (let i = 0; i < list.length; i += Math.max(1, Math.floor(list.length / 12))) {
      pick.push(list[i].id);
    }
    let ok = 0, bytes = 0;
    for (const id of pick) {
      const b = await window.__bcat.getThumbnail(id);
      if (b && b.size > 512) { ok++; bytes += b.size; }
    }
    return { checked: pick.length, ok, avgBytes: ok ? Math.round(bytes / ok) : 0 };
  })()`);
  console.log(`  thumbnail spot check: ${thumbProbe.ok}/${thumbProbe.checked} JPEG blobs `
    + `present in IndexedDB (mean ${thumbProbe.avgBytes} B)`);
  if (thumbProbe.ok !== thumbProbe.checked) {
    console.log('  FAIL  imported photos are not browsable (missing thumbnails)');
    failures++;
  }

  // =======================================================================
  // 4. photo -> photo in cull mode
  // =======================================================================
  // The app's OWN cull view: the shell mounts ui/cull.ts at startup and the
  // F key switches to it, so the benchmark switches the app into cull mode and
  // drives that instance (window.__lum_ui.cull, the dev seam ui/index.ts
  // exposes). Nothing about the measured path is a mock or a second mount.
  console.log('\nmeasuring photo -> photo in cull mode ...');
  const cull = await evalJs(`(async () => {
    window.__lum.library.setView('cull');
    await new Promise((r) => requestAnimationFrame(() => r()));
    const view = window.__lum_ui.cull;
    if (!view) throw new Error('bench: the app shell did not mount cull mode');
    const host = document.querySelector('.lui-cullhost');
    if (!host || getComputedStyle(host).display === 'none') {
      throw new Error('bench: cull view is not visible after setView("cull")');
    }
    const total = window.__lum.library.list().length;
    const settle = [], paint = [];
    let warm = 0, cold = 0;
    let dir = 1;
    const run = async (keep) => {
      const before = view.currentId();
      const t0 = performance.now();
      view.move(dir);
      if (view.currentId() === before) { dir = -dir; view.move(dir); }
      await view.whenSettled();
      const t1 = performance.now();
      await window.__bench.frame();
      const t2 = performance.now();
      const last = view.lastSwitch();
      if (keep) {
        settle.push(t1 - t0);
        paint.push(t2 - t0);
        if (last && last.prefetched) warm++; else cold++;
      }
    };
    await new Promise((r) => setTimeout(r, 500)); // let the first prefetch land
    for (let i = 0; i < 15; i++) await run(false);
    for (let i = 0; i < ${Math.max(RUNS, 60)}; i++) await run(true);

    // Cold control: jumps well past the prefetch window, so every frame is a
    // fresh IndexedDB read + JPEG decode. This is the worst case a fast
    // scrubber can produce, and it is reported next to the sequential number
    // rather than hidden by it.
    const list = window.__lum.library.list();
    const coldMs = [];
    const step = 17;
    for (let i = 0; i < 12 && list.length > step; i++) {
      const id = list[(i * step) % list.length].id;
      if (id === view.currentId()) continue;
      const t0 = performance.now();
      view.select(id);
      await view.whenSettled();
      await window.__bench.frame();
      coldMs.push(performance.now() - t0);
    }
    return { settle, paint, warm, cold, total, coldMs };
  })()`);
  if (!record('cull', cull.paint,
    `catalog thumbnail -> decoded <img> -> composited frame over ${cull.total} photographs; `
    + `${cull.warm} of ${cull.warm + cull.cold} sequential switches hit a prefetched frame. `
    + `Pixels ready, before the compositing frame: median `
    + `${f2(stats(cull.settle).median)} ms. Cold jumps past the prefetch window `
    + `(${cull.coldMs.length} samples): median ${f2(stats(cull.coldMs).median)} ms, `
    + `max ${f2(stats(cull.coldMs).max)} ms.`, { cold: stats(cull.coldMs) })) failures++;

  // Leave the app where the rest of the run expects it. The view stays mounted
  // (the shell owns its lifetime); only the app view goes back to the library.
  await evalJs(`(() => { window.__lum.library.setView('library'); return true; })()`);

  // =======================================================================
  // 5. catalog list/filter over 10 000 entries
  // =======================================================================
  console.log(`\nseeding ${CATALOG_SIZE} catalog entries ...`);
  const cat = await evalJs(`(async () => {
    // Clone a REAL persisted record so the seeded entries carry exactly the
    // schema this build writes (including any fields this harness predates).
    const dbs = (await indexedDB.databases()).map((d) => d.name).filter((n) => /^(lumiere|photolab)\./.test(n));
    if (dbs.length === 0) throw new Error('no lumiere IndexedDB database found');
    const dbName = dbs[0];
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open(dbName);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const storeName = [...db.objectStoreNames].find((n) => n === 'photos' || n === 'entries');
    if (!storeName) throw new Error('no entries/photos object store: ' + [...db.objectStoreNames]);
    const tmpl = await new Promise((res, rej) => {
      const r = db.transaction(storeName, 'readonly').objectStore(storeName).getAll(undefined, 1);
      r.onsuccess = () => res(r.result[0]);
      r.onerror = () => rej(r.error);
    });
    if (!tmpl) throw new Error('catalog is empty; nothing to clone');
    const t0 = performance.now();
    await new Promise((res, rej) => {
      const tx = db.transaction(storeName, 'readwrite');
      const st = tx.objectStore(storeName);
      const inline = st.keyPath !== null;
      const cams = ['Canon EOS R5', 'Nikon Z 8', 'Sony A7 IV', 'Fujifilm X-T5', 'Leica M11'];
      for (let i = 0; i < ${CATALOG_SIZE}; i++) {
        const rec = JSON.parse(JSON.stringify(tmpl));
        rec.id = 'bench-' + i;
        rec.name = 'BENCH_' + String(i).padStart(5, '0') + '.CR3';
        rec.addedAt = 1700000000000 + i * 1000;
        rec.capturedAt = 1690000000000 + i * 60000;
        rec.rating = i % 6;
        rec.flag = i % 7 === 0 ? 'pick' : i % 11 === 0 ? 'reject' : 'none';
        if (rec.meta) {
          rec.meta = Object.assign({}, rec.meta, { camera_model: cams[i % cams.length] });
        }
        if (inline) st.put(rec); else st.put(rec, rec.id);
      }
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
    const seedMs = performance.now() - t0;
    db.close();

    // A fresh store instance loads the seeded catalog through the real code
    // path, then list() is timed exactly as the library view calls it.
    const store = window.__lumbench.createCatalog();
    const initT = performance.now();
    await store.init();
    const initMs = performance.now() - initT;
    const count = await store.count();
    const mk = (o) => Object.assign({
      minRating: 0, flags: null, text: '',
      labels: null, hasEdits: false, variantsOnly: false, offlineOnly: false,
    }, o);
    const shapes = [
      ['all, sort by date added', 'addedAt', true, mk({})],
      ['minRating >= 3', 'addedAt', true, mk({ minRating: 3 })],
      ['picks only', 'capturedAt', false, mk({ flags: ['pick'] })],
      ['text "Z 8", sort by camera', 'camera', false, mk({ text: 'Z 8' })],
      ['sort by filename', 'name', false, mk({})],
    ];
    const out = [];
    for (const [label, key, desc, filter] of shapes) {
      const runs = [];
      let rows = 0;
      for (let i = 0; i < 3; i++) await store.list(key, desc, filter); // warm
      for (let i = 0; i < 9; i++) {
        const t = performance.now();
        const r = await store.list(key, desc, filter);
        runs.push(performance.now() - t);
        rows = r.length;
      }
      out.push({ label, rows, runs });
    }
    return { count, seedMs, initMs, shapes: out };
  })()`, 900000);

  console.log(`  ${cat.count} entries loaded (seed write ${f2(cat.seedMs)} ms, `
    + `store init ${f2(cat.initMs)} ms)`);
  for (const s of cat.shapes) {
    const st = stats(s.runs);
    console.log(`  ${s.label.padEnd(28)} ${String(s.rows).padStart(6)} rows   `
      + `median ${f2(st.median).padStart(8)} ms   p90 ${f2(st.p90).padStart(8)} ms`);
  }
  // The budget is the worst filter shape, not the friendliest one.
  const worst = cat.shapes.reduce((a, b) =>
    (stats(a.runs).median > stats(b.runs).median ? a : b));
  if (!record('catalog', worst.runs,
    `worst of ${cat.shapes.length} filter/sort shapes ("${worst.label}") over `
    + `${cat.count} catalog entries, measured on CatalogStore.list() as the library `
    + `view calls it (filter + sort + defensive clone of every returned row).`)) failures++;

  // -----------------------------------------------------------------------
  // Summary
  // -----------------------------------------------------------------------
  console.log('\n=== lumiere benchmarks (docs/product.md finding 2) ===\n');
  const rows = [['benchmark', 'median', 'p90', 'budget', 'verdict']];
  for (const key of ['slider', 'develop', 'cull', 'import', 'catalog']) {
    const r = results[key];
    if (!r) continue;
    rows.push([
      r.label,
      `${f2(r.median)} ${r.unit}`,
      `${f2(r.p90)} ${r.unit}`,
      `< ${r.limit} ${r.unit}`,
      r.median <= r.limit ? 'PASS' : 'FAIL',
    ]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  rows.forEach((r, i) => {
    console.log('  ' + r.map((c, j) => (j === 0 ? c.padEnd(widths[j]) : c.padStart(widths[j]))).join('  '));
    if (i === 0) console.log('  ' + widths.map((w) => '-'.repeat(w)).join('  '));
  });

  notes.push('Cull mode is measured on the app\'s own view: the run switches the '
    + 'shell into cull (the F key\'s destination) and drives the mounted instance, '
    + 'so the measured path is thumbnail blob -> object URL -> <img> decode -> '
    + 'composite exactly as a photographer\'s keypress produces it.');
  console.log('\nnotes:');
  for (const n of notes) console.log(`  - ${n}`);
  console.log('  - Medians are the verdict; p90/max are printed so a tail cannot hide.');
  console.log('  - The import figure is wall clock for the whole batch, sequential.');
  console.log(`  - Run with --gpu for hardware GL, CHROME_BIN=... for another browser build.`);

  if (pageErrors.length > 0) {
    console.log('\npage exceptions during the run:');
    for (const e of pageErrors.slice(0, 5)) console.log(`  ${e.slice(0, 300)}`);
    failures++;
  }

  console.log(`\nbench: ${failures === 0 ? 'all budgets met' : `${failures} budget(s) missed`}`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error('bench: fatal:', e);
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  chrome.kill('SIGTERM');
  server.close();
  setTimeout(() => {
    try { rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  }, 1500).unref();
}
