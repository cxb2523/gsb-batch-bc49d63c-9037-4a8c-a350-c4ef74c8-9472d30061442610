// lumiere verification harness (docs/contracts.md section 10).
//
// Flow: build the production bundle, serve dist/ (plus samples/ at the repo
// root) through a small node:http static server, drive headless Chrome via CDP
// (node's built-in WebSocket client), load real camera RAWs, and assert on
// actual rendered pixels sampled through a 2d-canvas copy of the WebGL stage.
//
// Usage: node tools/verify.mjs
//   PL_SKIP_BUILD=1  reuse the existing web/dist instead of rebuilding.
//   CHROME_BIN       override the Chrome binary path.
//
// Samples expected in samples/ (gitignored):
//   canon-5d3.cr2 (primary), nikon-d7200.nef, canon-sx70.cr3,
//   canon-m50-craw.cr3, pentax-k5ii.dng (extra coverage).

import { spawn, spawnSync } from 'node:child_process';
import {
  createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const DIST = path.join(WEB, 'dist');
const SAMPLES_DIR = path.join(ROOT, 'samples');
const OUT_DIR = path.join(ROOT, 'tools', 'out');
const CDP_PORT_BASE = Number(process.env.PL_CDP_PORT ?? 9377);
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const PRIMARY = 'canon-5d3.cr2';
const EXTRA_REQUIRED = ['nikon-d7200.nef', 'canon-sx70.cr3'];
const EXTRA_OPTIONAL = ['canon-m50-craw.cr3', 'pentax-k5ii.dng'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, !!ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
};

// ---------------------------------------------------------------------------
// 1. Preconditions + build
// ---------------------------------------------------------------------------

for (const f of [PRIMARY, ...EXTRA_REQUIRED]) {
  if (!existsSync(path.join(SAMPLES_DIR, f))) {
    console.error(`missing sample: samples/${f}`);
    process.exit(1);
  }
}

if (!process.env.PL_SKIP_BUILD) {
  console.log('building web/dist (npm run build) ...');
  const b = spawnSync('npm', ['run', 'build'], { cwd: WEB, stdio: 'inherit' });
  if (b.status !== 0) {
    console.error('npm run build failed');
    process.exit(1);
  }
}
if (!existsSync(path.join(DIST, 'index.html'))) {
  console.error('web/dist/index.html missing after build');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 2. Static server for dist/ (samples served from the repo-root samples/)
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.map': 'application/json',
  '.ico': 'image/x-icon', '.dng': 'application/octet-stream', '.cr2': 'application/octet-stream',
  '.cr3': 'application/octet-stream', '.nef': 'application/octet-stream',
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file;
  if (urlPath.startsWith('/samples/')) {
    file = path.join(SAMPLES_DIR, urlPath.slice('/samples/'.length));
    if (!file.startsWith(SAMPLES_DIR + path.sep)) { res.writeHead(403).end(); return; }
  } else {
    const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
    file = path.normalize(path.join(DIST, rel));
    if (!file.startsWith(DIST + path.sep)) { res.writeHead(403); res.end(); return; }
  }
  let st;
  try { st = statSync(file); } catch { res.writeHead(404); res.end('not found'); return; }
  if (!st.isFile()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'content-length': st.size,
    'cache-control': 'no-store',
  });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const APP_URL = `http://127.0.0.1:${server.address().port}/`;
console.log(`serving dist at ${APP_URL}`);

// ---------------------------------------------------------------------------
// 3. Headless Chrome + CDP
// ---------------------------------------------------------------------------

/**
 * A free debugging port at or above CDP_PORT_BASE. Chrome does not fail when
 * its port is taken — it just does not listen — and the harness would then
 * attach to whatever Chrome IS on that port, drive somebody else's profile and
 * mis-count the catalog. An orphaned headless Chrome from a killed run is
 * exactly that situation, so the port is chosen rather than assumed.
 */
async function pickPort(base) {
  for (let p = base; p < base + 24; p++) {
    const free = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(p, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (free) return p;
  }
  throw new Error(`no free CDP port in ${base}..${base + 23}`);
}
const CDP_PORT = await pickPort(CDP_PORT_BASE);
if (CDP_PORT !== CDP_PORT_BASE) console.log(`CDP port ${CDP_PORT_BASE} busy; using ${CDP_PORT}`);

mkdirSync(OUT_DIR, { recursive: true });
// Fresh profile per run: the library catalog persists in IndexedDB, so a
// reused profile would leak entries between runs and break the card counts.
const PROFILE_DIR = mkdtempSync(path.join(os.tmpdir(), 'lumiere-verify-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--no-first-run', '--disable-extensions',
  '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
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
const consoleLog = [];   // every console message
const pageErrors = [];   // uncaught exceptions

try {
  let targets = null;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try { targets = await getJson('/json'); break; } catch { /* retry */ }
  }
  if (!targets) throw new Error('Chrome CDP endpoint never came up');
  const page = targets.find((t) => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  let msgId = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString());
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ');
      consoleLog.push(`[${msg.params.type}] ${text}`);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push(d.exception?.description ?? d.text ?? 'unknown exception');
    } else if (msg.method === 'Log.entryAdded') {
      consoleLog.push(`[log:${msg.params.entry.level}] ${msg.params.entry.text}`);
    }
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true, timeout: 180000,
    });
    if (r.exceptionDetails) {
      throw new Error('page eval failed: '
        + (r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails)).slice(0, 600));
    }
    return r.result.value;
  };
  const screenshot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(OUT_DIR, name), Buffer.from(r.data, 'base64'));
    console.log(`  screenshot -> tools/out/${name}`);
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await send('Page.navigate', { url: APP_URL });

  // Wait for the app to boot (wasm init + UI build).
  let booted = false;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      if (await evalJs(`typeof window.__lum === 'object' && window.__lum !== null`)) { booted = true; break; }
    } catch { /* navigation in flight */ }
  }
  const bootInfo = booted ? await evalJs(`({
    lui: document.querySelectorAll('[class*="lui-"]').length,
    canvases: document.querySelectorAll('canvas').length,
  })`) : { lui: 0, canvases: 0 };
  check('boot: __lum + UI present', booted && bootInfo.lui > 10 && bootInfo.canvases >= 1,
    JSON.stringify(bootInfo));
  if (!booted) throw new Error('app never booted');

  // In-page helpers: render-synchronized pixel sampling of the WebGL stage.
  // The pipeline uses preserveDrawingBuffer:false, so the copy must happen in
  // the same animation frame as the app's render (rAF queued after the app's
  // requestRender runs later in the same frame, before compositing clears it).
  const PV_SETUP = `(() => {
    const stage = () => {
      let best = null;
      for (const c of document.querySelectorAll('canvas')) {
        if (!best || c.width * c.height > best.width * best.height) best = c;
      }
      return best;
    };
    window.__pv = {
      canvasSize() { const c = stage(); return { w: c.width, h: c.height }; },
      sample() {
        return new Promise((resolve, reject) => {
          const s = window.__lum.getState();
          const ev = s.exposureEv;
          window.__lum.patch({ exposureEv: ev + 1e-4 }); // queue an app render
          requestAnimationFrame(() => {
            try {
              const src = stage();
              const c2 = document.createElement('canvas');
              c2.width = src.width; c2.height = src.height;
              const ctx = c2.getContext('2d');
              ctx.drawImage(src, 0, 0);
              const pts = [[0.5, 0.5], [0.32, 0.35], [0.68, 0.35], [0.32, 0.65], [0.68, 0.65]];
              const out = pts.map(([fx, fy]) => {
                const d = ctx.getImageData(
                  Math.floor(fx * src.width), Math.floor(fy * src.height), 1, 1).data;
                return [d[0], d[1], d[2]];
              });
              window.__lum.patch({ exposureEv: ev }); // restore exact value
              resolve(out);
            } catch (e) { reject(e); }
          });
        });
      },
      async settle(ms) { await new Promise((r) => setTimeout(r, ms)); },
      // Chemistry helpers: capture the central 50% of the stage (guaranteed
      // inside the fitted image for a 3:2 frame on this stage) and compute
      // region statistics. captureBase() stores the frame plus percentile
      // pixel classes; compareToBase() re-captures and evaluates the SAME
      // pixel positions, so class deltas track physical change, not masking.
      _grab() {
        return new Promise((resolve, reject) => {
          const s = window.__lum.getState();
          const ev = s.exposureEv;
          window.__lum.patch({ exposureEv: ev + 1e-4 }); // queue an app render
          requestAnimationFrame(() => {
            try {
              const src = stage();
              const c2 = document.createElement('canvas');
              c2.width = src.width; c2.height = src.height;
              const ctx = c2.getContext('2d');
              ctx.drawImage(src, 0, 0);
              const x0 = Math.floor(src.width * 0.25);
              const y0 = Math.floor(src.height * 0.25);
              const w = Math.floor(src.width * 0.5);
              const h = Math.floor(src.height * 0.5);
              const d = ctx.getImageData(x0, y0, w, h).data;
              window.__lum.patch({ exposureEv: ev }); // restore exact value
              resolve({ d, n: w * h });
            } catch (e) { reject(e); }
          });
        });
      },
      _stats(d, n, midIdx, shadowIdx) {
        let sumL = 0, sumSat = 0, sumDelta = 0;
        const luma = new Float32Array(n);
        const hist = new Uint32Array(256);
        const base = this._rgb;
        for (let i = 0; i < n; i++) {
          const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
          const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          luma[i] = l;
          sumL += l;
          hist[Math.min(255, Math.round(l))]++;
          sumSat += Math.max(r, g, b) - Math.min(r, g, b);
          if (base) {
            sumDelta += Math.abs(r - base[i * 4]) + Math.abs(g - base[i * 4 + 1])
              + Math.abs(b - base[i * 4 + 2]);
          }
        }
        // 1st-percentile luma = histogram floor (fog level of the darkest pixels)
        let acc = 0, p1 = 0;
        for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= n * 0.01) { p1 = i; break; } }
        const classMean = (idx) => {
          if (!idx || idx.length === 0) return 0;
          let s2 = 0;
          for (const i of idx) s2 += luma[i];
          return s2 / idx.length;
        };
        return {
          luma,
          meanLuma: sumL / n,
          meanSat: sumSat / n,
          meanAbsDelta: base ? sumDelta / (3 * n) : 0,
          p1,
          midMean: classMean(midIdx),
          shadowMean: classMean(shadowIdx),
        };
      },
      async captureBase() {
        const { d, n } = await this._grab();
        this._rgb = null; // stats below must not diff against a stale frame
        // Percentile pixel classes from this baseline frame: mid-grey =
        // 45th..55th percentile band, deep shadow = darkest 1.5%.
        const luma = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          luma[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
        }
        const order = Array.from({ length: n }, (_, i) => i)
          .sort((a, b) => luma[a] - luma[b]);
        this._shadow = order.slice(0, Math.max(16, Math.floor(n * 0.015)));
        this._mid = order.slice(Math.floor(n * 0.45), Math.floor(n * 0.55));
        const st = this._stats(d, n, this._mid, this._shadow);
        this._rgb = d.slice(0); // baseline frame for meanAbsDelta in compareToBase
        delete st.luma;
        return st;
      },
      // Fraction of stage pixels painted with the clipping-warning colours
      // (shader constants 0.85/0.13/0.09 red and 0.13/0.36/0.75 blue, allowing
      // for dither and 8-bit rounding).
      async clipPixels() {
        const { d, n } = await this._grab();
        let red = 0, blue = 0;
        for (let i = 0; i < n; i++) {
          const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
          if (r > 190 && r < 240 && g < 60 && b < 60) red++;
          else if (b > 170 && b < 220 && r < 60 && g > 70 && g < 120) blue++;
        }
        return { red: red / n, blue: blue / n };
      },
      async compareToBase() {
        const { d, n } = await this._grab();
        const st = this._stats(d, n, this._mid, this._shadow);
        delete st.luma;
        return st;
      },
      // --- grain -----------------------------------------------------------
      // Grain is measured as the per-pixel DIFFERENCE from a grain-free
      // baseline of the same frame: the photograph itself cancels exactly, so
      // what is left is only what the grain shader added. Restricted to
      // mid-density pixels (baseline luma 40..200), where a negative's grain
      // actually lives — the toe and the shoulder are quiet by construction.
      async grainBase() {
        const { d, n } = await this._grab();
        this._gbase = d.slice(0);
        const idx = [];
        for (let i = 0; i < n; i++) {
          const l = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
          if (l >= 40 && l <= 200) idx.push(i);
        }
        this._gidx = idx;
        return { n, mid: idx.length };
      },
      /** SD of (frame - grain-free baseline) over the mid-density pixels. */
      async grainSd() {
        const { d } = await this._grab();
        const b = this._gbase;
        let s = 0, s2 = 0;
        for (const i of this._gidx) {
          for (let c = 0; c < 3; c++) {
            const v = d[i * 4 + c] - b[i * 4 + c];
            s += v; s2 += v * v;
          }
        }
        const m = Math.max(1, this._gidx.length * 3);
        const mean = s / m;
        return Math.sqrt(Math.max(0, s2 / m - mean * mean));
      },
      async grainStore() { this._gseed = (await this._grab()).d.slice(0); return true; },
      /** Difference of the current frame from the frame grainStore() kept. */
      async grainDiff() {
        const { d, n } = await this._grab();
        const b = this._gseed;
        let maxAbs = 0, s2 = 0, changed = 0;
        for (let i = 0; i < n * 4; i++) {
          if (i % 4 === 3) continue;
          const v = d[i] - b[i];
          if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
          if (v !== 0) changed++;
          s2 += v * v;
        }
        return { maxAbs, rms: Math.sqrt(s2 / (n * 3)), changed: changed / (n * 3) };
      },
      /** One animation frame of the app, awaited (state -> rAF -> render). */
      frame() {
        return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      },
    };
    return true;
  })()`;

  // Printing-room measurement helpers (docs/darkroom.md). Everything is
  // computed in the page: a full 1600x1000 frame is 6.4 MB of JSON over CDP,
  // so only the summary numbers travel. Two shapes are needed:
  //   * a WHOLE-CANVAS difference, for "the dodge brightened its region and
  //     left the rest of the print bit-identical";
  //   * a class difference (shadows vs highlights, taken by percentile from a
  //     baseline frame), for the tone-range mask, the paper grade and the
  //     toning tray, where the claim is about where on the scale a change
  //     lands rather than where on the print.
  const PV_DARKROOM = `(() => {
    const pv = window.__pv;
    // Whole-canvas grab (the existing _grab takes the central 50%).
    pv._grabWhole = function () {
      return new Promise((resolve, reject) => {
        const s = window.__lum.getState();
        const ev = s.exposureEv;
        window.__lum.patch({ exposureEv: ev + 1e-4 }); // queue an app render
        requestAnimationFrame(() => {
          try {
            let src = null;
            for (const c of document.querySelectorAll('canvas')) {
              if (!src || c.width * c.height > src.width * src.height) src = c;
            }
            const c2 = document.createElement('canvas');
            c2.width = src.width; c2.height = src.height;
            const ctx = c2.getContext('2d');
            ctx.drawImage(src, 0, 0);
            const d = ctx.getImageData(0, 0, src.width, src.height).data;
            window.__lum.patch({ exposureEv: ev });
            resolve({ d, w: src.width, h: src.height });
          } catch (e) { reject(e); }
        });
      });
    };
    pv.printBase = async function () {
      const { d, w, h } = await this._grabWhole();
      this._pb = d; this._pw = w; this._ph = h;
      // Classes come from the central 50% box, which is inside the fitted
      // image for every sample frame, so the letterbox never counts as shadow.
      const x0 = Math.floor(w * 0.25), x1 = Math.floor(w * 0.75);
      const y0 = Math.floor(h * 0.25), y1 = Math.floor(h * 0.75);
      const hist = new Uint32Array(256);
      const idx = [];
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * w + x) * 4;
          const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          hist[Math.min(255, Math.round(l))]++;
          idx.push(i);
        }
      }
      const pct = (p) => {
        let acc = 0;
        for (let k = 0; k < 256; k++) { acc += hist[k]; if (acc >= idx.length * p) return k; }
        return 255;
      };
      const loCut = pct(0.15), hiCut = pct(0.85);
      this._cLo = []; this._cHi = [];
      for (const i of idx) {
        const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
        if (l <= loCut) this._cLo.push(i);
        else if (l >= hiCut) this._cHi.push(i);
      }
      const mean = (list) => {
        let s = 0;
        for (const i of list) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
        return s / Math.max(1, list.length);
      };
      return {
        shadowN: this._cLo.length, highN: this._cHi.length,
        shadowLuma: mean(this._cLo), highLuma: mean(this._cHi),
      };
    };
    /** Signed luma and blue-minus-red change per tonal class vs printBase(). */
    pv.printDelta = async function () {
      const { d } = await this._grabWhole();
      const b = this._pb;
      const stat = (list) => {
        let dl = 0, dh = 0, l = 0;
        for (const i of list) {
          const l1 = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          const l0 = 0.2126 * b[i] + 0.7152 * b[i + 1] + 0.0722 * b[i + 2];
          dl += l1 - l0;
          dh += (d[i + 2] - d[i]) - (b[i + 2] - b[i]);
          l += l1;
        }
        const n = Math.max(1, list.length);
        return { dLuma: dl / n, dHue: dh / n, luma: l / n };
      };
      const lo = stat(this._cLo);
      const hi = stat(this._cHi);
      return { shadow: lo, high: hi, spread: hi.luma - lo.luma };
    };
    /**
     * Whole-canvas difference from printBase(), split at splitX of the
     * canvas width: what changed, how much, and where its centre of mass is.
     */
    pv.regionDelta = async function (splitX) {
      const { d, w, h } = await this._grabWhole();
      const b = this._pb;
      let leftSum = 0, leftN = 0, rightMax = 0, maxAbs = 0, cx = 0, cw = 0;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const dl = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2])
            - (0.2126 * b[i] + 0.7152 * b[i + 1] + 0.0722 * b[i + 2]);
          const a = Math.abs(dl);
          if (a > maxAbs) maxAbs = a;
          if (x < splitX * w) { leftSum += dl; leftN++; } else if (a > rightMax) rightMax = a;
          if (a > 1) { cx += x * a; cw += a; }
        }
      }
      return {
        leftMean: leftSum / Math.max(1, leftN),
        rightMax, maxAbs,
        centroidX: cw > 0 ? cx / cw / w : -1,
      };
    };
    return true;
  })()`;

  /**
   * v0.7 measurement helpers. Everything is computed in the page for the same
   * reason the printing-room helpers are: a full 1600x1000 frame is megabytes
   * of JSON per sample, and only the summary numbers need to travel.
   *
   * `synth` is the one seam that is not the shipped path: it pushes a
   * SYNTHESIZED frame through `__lum.scan.loadPixels` — the dev hook the scan
   * checks already use — because a claim like "this line is straight to a
   * tenth of a pixel" needs a source with a known ground truth, which no
   * camera RAW has. Everything downstream of it is the shipped chain.
   */
  const PV_V07 = `(() => {
    const pv = window.__pv;
    /** Mean r/g/b, mean luma and luma variance over a centred box. */
    pv.stageBox = async function (fw, fh) {
      const { d, w, h } = await this._grabWhole();
      const bw = Math.max(1, Math.floor(w * fw));
      const bh = Math.max(1, Math.floor(h * fh));
      const x0 = Math.floor((w - bw) / 2);
      const y0 = Math.floor((h - bh) / 2);
      let sr = 0, sg = 0, sb = 0, sl = 0, sl2 = 0, n = 0;
      for (let y = y0; y < y0 + bh; y++) {
        for (let x = x0; x < x0 + bw; x++) {
          const i = (y * w + x) * 4;
          const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          sr += d[i]; sg += d[i + 1]; sb += d[i + 2];
          sl += l; sl2 += l * l; n++;
        }
      }
      const mean = sl / n;
      return { n, r: sr / n, g: sg / n, b: sb / n, mean, variance: sl2 / n - mean * mean };
    };
    /** Mean r/g/b of a box in the left and the right half of the stage. */
    pv.halves = async function () {
      const { d, w, h } = await this._grabWhole();
      const box = (x0f, x1f) => {
        let sr = 0, sg = 0, sb = 0, n = 0;
        for (let y = Math.floor(h * 0.35); y < Math.floor(h * 0.65); y++) {
          for (let x = Math.floor(w * x0f); x < Math.floor(w * x1f); x++) {
            const i = (y * w + x) * 4;
            sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; n++;
          }
        }
        return { r: sr / n, g: sg / n, b: sb / n, n };
      };
      return { left: box(0.15, 0.35), mid: box(0.42, 0.58), right: box(0.65, 0.85) };
    };
    /** The centre row of a centred span, per channel. */
    pv.stageRow = async function (fw) {
      const { d, w, h } = await this._grabWhole();
      const bw = Math.max(2, Math.floor(w * fw));
      const x0 = Math.floor((w - bw) / 2);
      const y = Math.floor(h / 2);
      const r = [], g = [], b = [];
      for (let x = x0; x < x0 + bw; x++) {
        const i = (y * w + x) * 4;
        r.push(d[i]); g.push(d[i + 1]); b.push(d[i + 2]);
      }
      return { x0, r, g, b };
    };
    /**
     * Straightness of a bright vertical line: the luma-weighted centroid of
     * the line in each of 17 rows spread over the centre of the frame, and the
     * peak-to-peak spread of those centroids in pixels.
     */
    pv.lineBow = async function () {
      const { d, w, h } = await this._grabWhole();
      const xs = [];
      for (let k = 0; k < 17; k++) {
        const y = Math.floor(h * (0.12 + 0.76 * (k / 16)));
        let lo = 255, hi = 0;
        for (let x = Math.floor(w * 0.55); x < Math.floor(w * 0.95); x++) {
          const l = 0.2126 * d[(y * w + x) * 4] + 0.7152 * d[(y * w + x) * 4 + 1]
            + 0.0722 * d[(y * w + x) * 4 + 2];
          if (l < lo) lo = l;
          if (l > hi) hi = l;
        }
        if (hi - lo < 12) continue;
        const cut = lo + (hi - lo) * 0.5;
        let sw = 0, sx = 0;
        for (let x = Math.floor(w * 0.55); x < Math.floor(w * 0.95); x++) {
          const l = 0.2126 * d[(y * w + x) * 4] + 0.7152 * d[(y * w + x) * 4 + 1]
            + 0.0722 * d[(y * w + x) * 4 + 2];
          const wgt = Math.max(0, l - cut);
          sw += wgt; sx += wgt * x;
        }
        if (sw > 0) xs.push(sx / sw);
      }
      if (xs.length < 2) return { bowPx: -1, rows: xs.length };
      return { bowPx: Math.max(...xs) - Math.min(...xs), rows: xs.length,
        mean: xs.reduce((a, v) => a + v, 0) / xs.length };
    };
    /**
     * Sub-pixel displacement of the red record's edge from the green one, on
     * the centre row: each channel's own 50 % crossing, linearly interpolated.
     */
    pv.edgeSplit = async function () {
      const { d, w, h } = await this._grabWhole();
      const y = Math.floor(h / 2);
      const x0 = Math.floor(w * 0.1), x1 = Math.floor(w * 0.9);
      const crossing = (off) => {
        let lo = 255, hi = 0;
        for (let x = x0; x < x1; x++) {
          const v = d[(y * w + x) * 4 + off];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        const mid = (lo + hi) / 2;
        for (let x = x0 + 1; x < x1; x++) {
          const a = d[(y * w + x - 1) * 4 + off];
          const b = d[(y * w + x) * 4 + off];
          if ((a < mid && b >= mid) || (a > mid && b <= mid)) {
            return x - 1 + (mid - a) / (b - a || 1);
          }
        }
        return -1;
      };
      const r = crossing(0), g = crossing(1);
      return { red: r, green: g, split: r < 0 || g < 0 ? NaN : r - g };
    };
    /** Push a synthesized frame through the shipped source path. */
    pv.synth = function (w, h, fn) {
      const px = new Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const c = fn(x, y);
          const o = (y * w + x) * 4;
          px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = 1;
        }
      }
      window.__lum.scan.loadPixels(px, w, h);
    };
    return true;
  })()`;

  /**
   * The in-page measurement helpers. Installed at boot and again after every
   * reload — a navigation throws them away, and two checks below deliberately
   * reload the app to prove the catalog, not the session, is holding the work.
   */
  const installPv = async () => {
    await evalJs(PV_SETUP);
    await evalJs(PV_DARKROOM);
    await evalJs(PV_V07);
  };
  await installPv();

  const meanLuma = (px) =>
    px.reduce((a, [r, g, b]) => a + 0.2126 * r + 0.7152 * g + 0.0722 * b, 0) / px.length;
  const fmt = (px) => px.map((p) => p.join('/')).join(' ');

  const loadRaw = async (file) => {
    await evalJs(`(window.__lum_ready = false, true)`);
    const t0 = Date.now();
    await evalJs(`window.__lum.loadUrl('/samples/${file}')`);
    const ok = await evalJs('window.__lum_ready === true');
    return { ok, ms: Date.now() - t0 };
  };

  // --- primary: CR2 -------------------------------------------------------
  const cr2 = await loadRaw(PRIMARY);
  check(`decode: ${PRIMARY}`, cr2.ok, `${cr2.ms} ms`);
  if (!cr2.ok) throw new Error('primary CR2 failed to decode; aborting deep checks');
  await evalJs('window.__pv.settle(600)'); // let render + histogram settle

  const size = await evalJs('window.__pv.canvasSize()');
  check('stage: canvas nonzero size', size.w > 100 && size.h > 100, `${size.w}x${size.h}`);

  const clean = await evalJs('window.__pv.sample()');
  const lumas = clean.map(([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b);
  const nonBlack = Math.max(...lumas) > 10;
  const nonUniform = Math.max(...lumas) - Math.min(...lumas) > 2;
  check('render: non-black', nonBlack, fmt(clean));
  check('render: non-uniform', nonUniform,
    `luma spread ${(Math.max(...lumas) - Math.min(...lumas)).toFixed(1)}`);

  // First-render defaults (docs/product.md finding 5, "defaults that look
  // right immediately"). A photo the catalog has never developed opens with
  // the app's own deterministic auto tone applied, so the first frame is a
  // photograph rather than the flat scene-referred slab: 18 % grey encodes to
  // 118/255 through the display pass, and DEFAULT_EDIT_STATE alone renders
  // this frame at mean luma 91.
  const firstOpen = await evalJs(`(async () => {
    const st = await window.__pv.captureBase();
    const s = window.__lum.getState();
    return { meanLuma: st.meanLuma, ev: s.exposureEv, hi: s.highlights, sh: s.shadows };
  })()`);
  check('defaults: first open places the exposure (auto tone)',
    firstOpen.ev > 0.2 && firstOpen.meanLuma > 100 && firstOpen.meanLuma < 175,
    `mean luma ${firstOpen.meanLuma.toFixed(1)}/255 at ${JSON.stringify(firstOpen)}`);

  const histBins = await evalJs(`(() => {
    const h = window.__lum.histogram();
    if (!h) return -1;
    let n = 0;
    for (let i = 0; i < 256; i++) if (h.luma[i] > 0) n++;
    return n;
  })()`);
  check('histogram: mass over > 30 bins', histBins > 30, `${histBins} nonzero bins`);
  await screenshot('01-clean.png');

  // --- B&W path: tri-x ----------------------------------------------------
  await evalJs(`window.__lum.setFilm('kodak-tri-x-400')`);
  await evalJs('window.__pv.settle(350)');
  const trix = await evalJs('window.__pv.sample()');
  const chroma = trix.reduce((a, [r, g, b]) => a + Math.abs(r - g) + Math.abs(g - b), 0)
    / (2 * trix.length);
  check('film: tri-x monochrome (avg |r-g|,|g-b| < 3)',
    chroma < 3 && meanLuma(trix) > 5, `avg chroma ${chroma.toFixed(2)} px=${fmt(trix)}`);
  await screenshot('02-trix.png');

  // --- color path: cinestill-800t ----------------------------------------
  await evalJs(`window.__lum.setFilm('cinestill-800t')`);
  await evalJs('window.__pv.settle(350)');
  const cine = await evalJs('window.__pv.sample()');
  const cineDelta = cine.reduce((a, p, i) =>
    a + (Math.abs(p[0] - clean[i][0]) + Math.abs(p[1] - clean[i][1]) + Math.abs(p[2] - clean[i][2])) / 3, 0)
    / cine.length;
  check('film: cinestill-800t shifts pixels (mean abs delta > 2)', cineDelta > 2,
    `delta ${cineDelta.toFixed(2)} px=${fmt(cine)}`);
  await screenshot('03-cinestill.png');

  // --- exposure control ---------------------------------------------------
  await evalJs(`window.__lum.setFilm(null)`);
  await evalJs('window.__pv.settle(300)');
  const base = await evalJs('window.__pv.sample()');
  await evalJs(`window.__lum.patch({ exposureEv: 2 })`);
  await evalJs('window.__pv.settle(300)');
  const bright = await evalJs('window.__pv.sample()');
  check('exposure: +2 EV brightens mean luma',
    meanLuma(bright) > meanLuma(base) + 5,
    `${meanLuma(base).toFixed(1)} -> ${meanLuma(bright).toFixed(1)}`);
  await evalJs(`window.__lum.patch({ exposureEv: -0 })`);
  // Compare in-page: CDP returnByValue cannot serialize -0 (it comes back as
  // unserializableValue), and -0 === 0 is the semantics we want anyway.
  const restored = await evalJs('window.__lum.getState().exposureEv === 0');
  check('exposure: restored to 0', restored === true, `=== 0: ${restored}`);

  // --- all contract stocks render without exceptions ----------------------
  const allStocks = await evalJs(`(async () => {
    const ids = ['kodak-portra-400','kodak-portra-160','kodak-ektar-100','kodak-gold-200',
      'kodak-kodachrome-64','kodak-ektachrome-e100','kodak-tri-x-400','kodak-tmax-3200',
      'fuji-velvia-50','fuji-provia-100f','fuji-superia-400','fuji-acros-100',
      'ilford-hp5-400','ilford-fp4-125','ilford-pan-f-50','ilford-delta-3200',
      'cinestill-800t'];
    const failed = [];
    for (const id of ids) {
      try {
        window.__lum.setFilm(id);
        await new Promise((res) => setTimeout(res, 120));
        const h = window.__lum.histogram();
        let total = 0;
        for (let i = 0; i < 256; i++) total += h.luma[i];
        if (total === 0) failed.push(id + ':empty');
      } catch (e) { failed.push(id + ':' + e.message); }
    }
    window.__lum.setFilm(null);
    return failed;
  })()`);
  check('film: all 17 stocks render', allStocks.length === 0, allStocks.join(' '));

  // --- exports ------------------------------------------------------------
  await evalJs(`window.__lum.setFilm('kodak-portra-400')`);
  const exp8 = await evalJs(`(async () => {
    const blob = await window.__lum.exportBlob({
      format: 'jpeg', quality: 90, maxDim: 800,
      border: { sizePct: 4, color: '#f2efe9' }, filenameBase: 'verify',
    });
    const img = new Image();
    const url = URL.createObjectURL(blob);
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
    return { size: blob.size, type: blob.type, w: img.naturalWidth, h: img.naturalHeight };
  })()`);
  check('export: jpeg + 4% border decodes', exp8.size > 5000 && exp8.type === 'image/jpeg'
    && exp8.w > 800, JSON.stringify(exp8));

  const exp16 = await evalJs(`(async () => {
    const blob = await window.__lum.exportBlob({ format: 'png16', maxDim: 400, filenameBase: 'verify' });
    const b = new Uint8Array(await blob.arrayBuffer());
    return { size: blob.size, sig: Array.from(b.slice(0, 8)) };
  })()`);
  check('export: png16 signature',
    JSON.stringify(exp16.sig) === JSON.stringify([137, 80, 78, 71, 13, 10, 26, 10]),
    `size=${exp16.size}`);

  // --- portra + grain screenshot -----------------------------------------
  await evalJs(`window.__lum.setFilm('kodak-portra-400')`);
  await evalJs(`window.__lum.patch({ grainAmount: 2 })`);
  await evalJs('window.__pv.settle(400)');
  await screenshot('04-portra-grain2.png');
  await evalJs(`window.__lum.patch({ grainAmount: 1 })`);
  await evalJs(`window.__lum.setFilm(null)`);

  // --- grain: boolean point process (docs/product.md finding 6) ------------
  // Amplitude must follow the control, and a realization must be reproducible
  // from its seed: the same seed has to render bit-identically, a different
  // seed has to redraw the grain without changing its statistics.
  await evalJs(`window.__lum.command('reset')`);
  await evalJs(`window.__lum.setFilm('kodak-tri-x-400')`);
  await evalJs(`window.__lum.patch({ grainAmount: 0, grainSeed: 12345 })`);
  await evalJs('window.__pv.settle(400)');
  const grainRegion = await evalJs('window.__pv.grainBase()');
  await evalJs(`window.__lum.patch({ grainAmount: 1 })`);
  await evalJs('window.__pv.settle(400)');
  const grainSd1 = await evalJs('window.__pv.grainSd()');
  await evalJs(`window.__lum.patch({ grainAmount: 2 })`);
  await evalJs('window.__pv.settle(400)');
  const grainSd2 = await evalJs('window.__pv.grainSd()');
  check('grain: amount 1 adds measurable structure in mid density',
    grainSd1 > 0.5,
    `sd ${grainSd1.toFixed(2)} of 255 over ${grainRegion.mid}/${grainRegion.n} mid-density px`);
  check('grain: amount 2 raises the variance above amount 1',
    grainSd2 > grainSd1 * 1.3,
    `sd ${grainSd1.toFixed(2)} -> ${grainSd2.toFixed(2)} (x${(grainSd2 / grainSd1).toFixed(2)})`);

  await evalJs('window.__pv.grainStore()');
  await evalJs(`window.__lum.patch({ grainSeed: 777 })`);
  await evalJs('window.__pv.settle(400)');
  const grainOtherSeed = await evalJs('window.__pv.grainDiff()');
  await evalJs(`window.__lum.patch({ grainSeed: 12345 })`);
  await evalJs('window.__pv.settle(400)');
  const grainSameSeed = await evalJs('window.__pv.grainDiff()');
  check('grain: the same seed renders identically',
    grainSameSeed.maxAbs === 0,
    `max |delta| ${grainSameSeed.maxAbs}, ${(grainSameSeed.changed * 100).toFixed(2)}% of samples changed`);
  check('grain: a different seed redraws the grain',
    grainOtherSeed.changed > 0.5 && grainOtherSeed.rms > 0.5,
    `${(grainOtherSeed.changed * 100).toFixed(1)}% of samples changed, rms ${grainOtherSeed.rms.toFixed(2)}`);
  await evalJs(`window.__lum.command('reset')`);
  await evalJs(`window.__lum.setFilm(null)`);

  // --- chemistry (docs/chemistry.md "Verification additions") -------------
  const proc = (over = {}) => JSON.stringify({
    developer: null, pushStops: 0, tempC: null,
    agitation: 'standard', crossProcess: 'none', bleachBypass: 0, ...over,
  });

  // Push processing: Tri-X in Rodinal 1+50, +2 stops vs 0. Mid-grey lifts,
  // deep shadows move much less (thin pushed shadows), fog floor rises.
  await evalJs(`window.__lum.setFilm('kodak-tri-x-400')`);
  await evalJs(`window.__lum.patch({ process: ${proc({ developer: 'rodinal-1+50' })} })`);
  await evalJs('window.__pv.settle(400)');
  const pushBase = await evalJs('window.__pv.captureBase()');
  await evalJs(`window.__lum.patch({ process: ${proc({ developer: 'rodinal-1+50', pushStops: 2 })} })`);
  await evalJs('window.__pv.settle(400)');
  const pushed = await evalJs('window.__pv.compareToBase()');
  const dMid = pushed.midMean - pushBase.midMean;
  const dShadow = pushed.shadowMean - pushBase.shadowMean;
  check('chemistry: push +2 lifts mid-grey', dMid > 8,
    `mid ${pushBase.midMean.toFixed(1)} -> ${pushed.midMean.toFixed(1)} (+${dMid.toFixed(1)})`);
  check('chemistry: push +2 leaves deep shadows nearly unchanged',
    Math.abs(dShadow) < 0.6 * dMid,
    `shadow ${pushBase.shadowMean.toFixed(1)} -> ${pushed.shadowMean.toFixed(1)} `
    + `(d ${dShadow.toFixed(1)} vs mid d ${dMid.toFixed(1)})`);
  check('chemistry: push +2 raises fog floor', pushed.p1 > pushBase.p1,
    `p1 luma ${pushBase.p1} -> ${pushed.p1}`);
  await screenshot('05-trix-push2.png');

  // Cross-processing: Velvia 50 in C-41 chemistry vs standard E-6.
  await evalJs(`window.__lum.setFilm('fuji-velvia-50')`);
  await evalJs(`window.__lum.patch({ process: ${proc()} })`);
  await evalJs('window.__pv.settle(400)');
  const xproBase = await evalJs('window.__pv.captureBase()');
  await evalJs(`window.__lum.patch({ process: ${proc({ crossProcess: 'e6-in-c41' })} })`);
  await evalJs('window.__pv.settle(400)');
  const xpro = await evalJs('window.__pv.compareToBase()');
  const satShift = Math.abs(xpro.meanSat - xproBase.meanSat);
  check('chemistry: e6-in-c41 strong pixel delta', xpro.meanAbsDelta > 8,
    `mean abs delta ${xpro.meanAbsDelta.toFixed(1)}`);
  check('chemistry: e6-in-c41 saturation change',
    satShift > Math.max(2, 0.08 * xproBase.meanSat),
    `mean sat ${xproBase.meanSat.toFixed(1)} -> ${xpro.meanSat.toFixed(1)}`);

  // Bleach bypass: CineStill 800T, retained silver 0.9 vs 0. Saturation
  // drops while density rises (darker overall).
  await evalJs(`window.__lum.setFilm('cinestill-800t')`);
  await evalJs(`window.__lum.patch({ process: ${proc()} })`);
  await evalJs('window.__pv.settle(400)');
  const bbBase = await evalJs('window.__pv.captureBase()');
  await evalJs(`window.__lum.patch({ process: ${proc({ bleachBypass: 0.9 })} })`);
  await evalJs('window.__pv.settle(400)');
  const bb = await evalJs('window.__pv.compareToBase()');
  check('chemistry: bleach bypass drops saturation',
    bb.meanSat < bbBase.meanSat - Math.max(1.5, 0.08 * bbBase.meanSat),
    `mean sat ${bbBase.meanSat.toFixed(1)} -> ${bb.meanSat.toFixed(1)}`);
  check('chemistry: bleach bypass raises density',
    bb.meanLuma < bbBase.meanLuma - 4,
    `mean luma ${bbBase.meanLuma.toFixed(1)} -> ${bb.meanLuma.toFixed(1)}`);
  await screenshot('06-bleach-bypass.png');

  await evalJs(`window.__lum.patch({ process: ${proc()} })`);
  await evalJs(`window.__lum.setFilm(null)`);
  await evalJs('window.__pv.settle(200)');

  // --- clipping warning ---------------------------------------------------
  // Drive the frame far enough to clip at both ends, then assert the overlay
  // actually paints: red where the highlights are gone, blue in crushed
  // shadows, and nothing at all while the toggle is off.
  await evalJs(`window.__lum.command('reset')`);
  await evalJs('window.__lum.patch({ exposureEv: 3.5, contrast: 100 })');
  await evalJs('window.__pv.settle(350)');
  const clipOff = await evalJs('window.__pv.clipPixels()');
  await evalJs('window.__lum.setClipWarning(true)');
  await evalJs('window.__pv.settle(350)');
  const clipOn = await evalJs('window.__pv.clipPixels()');
  check('clip warning: off by default paints nothing',
    clipOff.red < 0.001 && clipOff.blue < 0.001,
    `red ${(clipOff.red * 100).toFixed(2)}% blue ${(clipOff.blue * 100).toFixed(2)}%`);
  check('clip warning: blown highlights paint red',
    clipOn.red > 0.02,
    `red ${(clipOn.red * 100).toFixed(2)}% of the frame`);
  // The primary sample is a brightly lit interior: even at -5 EV only its
  // darkest corners reach the bottom of the encoded range, so drive the shadow
  // path unambiguously with a tone curve that maps the whole range to black.
  const FLAT = '{luma:[{x:0,y:0},{x:1,y:0}],r:[{x:0,y:0},{x:1,y:1}],'
    + 'g:[{x:0,y:0},{x:1,y:1}],b:[{x:0,y:0},{x:1,y:1}]}';
  await evalJs(`window.__lum.patch({ exposureEv: 0, contrast: 0, curve: ${FLAT} })`);
  await evalJs('window.__pv.settle(350)');
  const clipDark = await evalJs('window.__pv.clipPixels()');
  check('clip warning: crushed shadows paint blue',
    clipDark.blue > 0.5,
    `blue ${(clipDark.blue * 100).toFixed(2)}% of the frame`);
  await evalJs('window.__lum.setClipWarning(false)');
  await evalJs(`window.__lum.command('reset')`);
  await evalJs('window.__pv.settle(250)');

  // --- auto tone ----------------------------------------------------------
  // Drive the frame 3 stops under, then let auto tone recover it: the
  // correction must be independent of the current edit, so it has to land at
  // roughly the same result from an underexposed and an overexposed start.
  await evalJs('window.__lum.patch({ exposureEv: -3, highlights: 0, shadows: 0, blacks: 0 })');
  await evalJs('window.__pv.settle(300)');
  const darkStats = await evalJs('window.__pv.captureBase()');
  await evalJs(`window.__lum.command('auto-tone')`);
  await evalJs('window.__pv.settle(400)');
  const autoFromDark = await evalJs('window.__pv.compareToBase()');
  const autoState = await evalJs(`(() => {
    const s = window.__lum.getState();
    return { ev: s.exposureEv, hi: s.highlights, sh: s.shadows, bl: s.blacks };
  })()`);
  check('auto tone: recovers an underexposed frame',
    autoFromDark.meanLuma > darkStats.meanLuma + 15,
    `mean luma ${darkStats.meanLuma.toFixed(1)} -> ${autoFromDark.meanLuma.toFixed(1)}, ${JSON.stringify(autoState)}`);
  check('auto tone: lands in a sane midtone range',
    autoFromDark.meanLuma > 40 && autoFromDark.meanLuma < 200,
    `mean luma ${autoFromDark.meanLuma.toFixed(1)}`);

  await evalJs('window.__lum.patch({ exposureEv: 2.5 })');
  await evalJs('window.__pv.settle(300)');
  await evalJs(`window.__lum.command('auto-tone')`);
  await evalJs('window.__pv.settle(400)');
  const autoFromBright = await evalJs('window.__pv.compareToBase()');
  check('auto tone: same result from an overexposed start (scene-referred)',
    Math.abs(autoFromBright.meanLuma - autoFromDark.meanLuma) < 3,
    `${autoFromDark.meanLuma.toFixed(1)} vs ${autoFromBright.meanLuma.toFixed(1)}`);

  await evalJs(`window.__lum.command('reset')`);
  await evalJs('window.__pv.settle(200)');

  // =========================================================================
  // The printing room (docs/darkroom.md) — dodging and burning, the paper, and
  // spotting, each asserted on rendered pixels of a real photograph.
  // =========================================================================

  // --- 1. dodging and burning ----------------------------------------------
  // A radial mask at a quarter of the frame width, dodged one full stop. The
  // claim is local: the region gets lighter, and every pixel on the other side
  // of the frame is bit-identical, which is what "a mask" means.
  await evalJs(`(window.__lum.command('reset'), true)`);
  await evalJs('window.__pv.settle(300)');
  await evalJs('window.__pv.printBase()');
  const dodgeMask = {
    id: 'v-dodge', name: 'Dodge', enabled: true, inverted: false, combine: 'add',
    amount: 1,
    shape: { kind: 'radial', cx: 0.25, cy: 0.5, rx: 0.14, ry: 0.22, angle: 0, feather: 0.5, inside: true },
    adjust: {
      exposureEv: 1, contrast: 0, highlights: 0, shadows: 0, saturation: 0,
      tempK: 0, tint: 0, clarity: 0, paperGrade: null,
    },
  };
  await evalJs(`(window.__lum.patch({ masks: [${JSON.stringify(dodgeMask)}] }), true)`);
  await evalJs('window.__pv.settle(400)');
  const dodge = await evalJs('window.__pv.regionDelta(0.5)');
  // The same mask with its adjustment zeroed must be inert to the last bit:
  // an inactive mask may not cost the photograph a single code value.
  await evalJs(`(() => {
    const m = window.__lum.getState().masks[0];
    window.__lum.patch({ masks: [{ ...m, adjust: { ...m.adjust, exposureEv: 0 } }] });
    return true;
  })()`);
  await evalJs('window.__pv.settle(400)');
  const dodgeOff = await evalJs('window.__pv.regionDelta(0.5)');
  check('masks: a one-stop dodge lightens its own region and nothing else',
    dodge.maxAbs > 10 && dodge.leftMean > 1 && dodge.rightMax === 0
    && dodge.centroidX > 0.15 && dodge.centroidX < 0.45 && dodgeOff.maxAbs === 0,
    `peak +${dodge.maxAbs.toFixed(0)} luma inside the card, left half `
    + `+${dodge.leftMean.toFixed(2)} on average, right half max |delta| `
    + `${dodge.rightMax}, brightening centred at x=${dodge.centroidX.toFixed(3)} of the `
    + `canvas; with the same mask at 0 stops max |delta| ${dodgeOff.maxAbs}`);

  // --- 2. a tone-range mask picks by tone, not by place --------------------
  const lumMask = {
    id: 'v-lum', name: 'Highlights', enabled: true, inverted: false, combine: 'add',
    amount: 1,
    shape: { kind: 'luminosity', lo: 0.62, hi: 1, feather: 0.12 },
    adjust: {
      exposureEv: -1.5, contrast: 0, highlights: 0, shadows: 0, saturation: 0,
      tempK: 0, tint: 0, clarity: 0, paperGrade: null,
    },
  };
  await evalJs(`(window.__lum.patch({ masks: [] }), true)`);
  await evalJs('window.__pv.settle(300)');
  await evalJs('window.__pv.printBase()');
  await evalJs(`(window.__lum.patch({ masks: [${JSON.stringify(lumMask)}] }), true)`);
  await evalJs('window.__pv.settle(400)');
  const lum = await evalJs('window.__pv.printDelta()');
  await evalJs(`(window.__lum.patch({ masks: [] }), true)`);
  check('masks: a tone-range burn darkens the highlights and leaves the shadows',
    lum.high.dLuma < -3 && Math.abs(lum.shadow.dLuma) < 0.5
    && Math.abs(lum.high.dLuma) > 10 * Math.max(Math.abs(lum.shadow.dLuma), 0.05),
    `highlights ${lum.high.dLuma.toFixed(2)} luma, shadows `
    + `${lum.shadow.dLuma.toFixed(2)} luma for a 1.5 stop burn on the top 38 % of the scale`);

  // --- 3. paper grade is a contrast grade ---------------------------------
  // Printed on a black-and-white negative, where the grade is the whole point.
  const PAPER = (over) => JSON.stringify({
    stock: 'ilford-mg-fb-glossy', grade: 2, exposureEv: 0, toner: 'none',
    tonerAmount: 0, tonerB: 'none', tonerBAmount: 0, split: 0.5, dryDown: false,
    ...over,
  });
  await evalJs(`(window.__lum.patch({ filmStockId: 'kodak-tri-x-400', paper: ${PAPER({ grade: 1 })} }), true)`);
  await evalJs('window.__pv.settle(500)');
  const grade1 = await evalJs('window.__pv.printBase()');
  await evalJs(`(window.__lum.patch({ paper: ${PAPER({ grade: 4 })} }), true)`);
  await evalJs('window.__pv.settle(500)');
  const grade4 = await evalJs('window.__pv.printDelta()');
  const spread1 = grade1.highLuma - grade1.shadowLuma;
  check('print: grade 4 prints harder than grade 1 on the same negative',
    grade4.spread > spread1 * 1.15 && grade4.high.dLuma > 2 && grade4.shadow.dLuma < -2,
    `highlight-to-shadow spread ${spread1.toFixed(1)} -> ${grade4.spread.toFixed(1)} luma `
    + `(x${(grade4.spread / spread1).toFixed(2)}); highlights ${grade4.high.dLuma > 0 ? '+' : ''}`
    + `${grade4.high.dLuma.toFixed(1)}, shadows ${grade4.shadow.dLuma.toFixed(1)}`);

  // --- 4. selenium works on the silver, so it works on the shadows ---------
  await evalJs(`(window.__lum.patch({ paper: ${PAPER({ grade: 2 })} }), true)`);
  await evalJs('window.__pv.settle(500)');
  await evalJs('window.__pv.printBase()');
  await evalJs(`(window.__lum.patch({ paper: ${PAPER({ grade: 2, toner: 'selenium', tonerAmount: 1 })} }), true)`);
  await evalJs('window.__pv.settle(500)');
  const sel = await evalJs('window.__pv.printDelta()');
  check('print: selenium shifts the shadow hue and barely touches the highlights',
    sel.shadow.dHue > 1 && Math.abs(sel.shadow.dHue) > 4 * Math.abs(sel.high.dHue),
    `blue-minus-red shift: shadows ${sel.shadow.dHue > 0 ? '+' : ''}${sel.shadow.dHue.toFixed(2)}, `
    + `highlights ${sel.high.dHue > 0 ? '+' : ''}${sel.high.dHue.toFixed(2)} `
    + `(ratio ${(Math.abs(sel.shadow.dHue) / Math.max(Math.abs(sel.high.dHue), 1e-3)).toFixed(1)}x)`);
  await evalJs(`(window.__lum.command('reset'), true)`);
  await evalJs('window.__pv.settle(300)');

  // =========================================================================
  // v0.7 — banded export, detail, optics, colour, proofing and output framing.
  // Every claim below is measured on rendered pixels of the shipped stage or
  // on the bytes of a file the shipped export actually wrote.
  // =========================================================================

  // --- 10. banded full-resolution 16-bit export = the one-shot path --------
  // docs/export-scaling.md: the point of banding is that nothing about the
  // FILE may depend on how the render was cut up. The two independent axes
  // (render banded / one-shot, encode streamed / buffered) must produce one
  // byte-identical artifact. The full-resolution pair is the one that used to
  // be out of reach: 22 MP at 16 bits is a 132 MB TIFF.
  const bandT0 = Date.now();
  await evalJs(`(window.__lum.command('reset'), true)`);
  await evalJs(`window.__lum.setFilm('kodak-portra-400')`);
  await evalJs('window.__pv.settle(400)');
  const bandFull = await evalJs(`(async () => {
    const o = { format: 'tiff16', maxDim: null, filenameBase: 'verify' };
    const streamed = await window.__lum.exportBlobRaw({ ...o, bands: true, stream: true });
    const oneShot = await window.__lum.exportBlobRaw({ ...o, bands: false, stream: false });
    return { streamed, oneShot };
  })()`);
  const bandFullMs = Date.now() - bandT0;
  check('export: a banded, streamed full-resolution 16-bit TIFF is byte-identical '
    + 'to the one-shot buffered export',
    bandFull.streamed.digest === bandFull.oneShot.digest
    && bandFull.streamed.size === bandFull.oneShot.size
    && bandFull.streamed.size > 50 * 1024 * 1024,
    `${(bandFull.streamed.size / 1048576).toFixed(1)} MiB, digest `
    + `${bandFull.streamed.digest} vs ${bandFull.oneShot.digest}, ${bandFullMs} ms for both`);

  // The two axes are independent, so the mixed combinations must agree too;
  // and the export border is synthesized row by row per band rather than
  // composited, which is the case most likely to seam.
  const bandMix = await evalJs(`(async () => {
    const o = { format: 'png16', maxDim: 1400, filenameBase: 'verify',
      border: { sizePct: 6, color: '#f2efe9' } };
    const out = {};
    for (const bands of [true, false]) {
      for (const stream of [true, false]) {
        out[(bands ? 'b' : '-') + (stream ? 's' : '-')] =
          await window.__lum.exportBlobRaw({ ...o, bands, stream });
      }
    }
    return out;
  })()`);
  const mixDigests = Object.values(bandMix).map((r) => r.digest);
  check('export: banded/one-shot x streamed/buffered agree on a bordered png16',
    new Set(mixDigests).size === 1
    && new Set(Object.values(bandMix).map((r) => r.size)).size === 1,
    `4 combinations, digest${mixDigests.length === 4 ? '' : 's'} `
    + `${[...new Set(mixDigests)].join(',')}, ${bandMix.bs.size} bytes each`);

  // --- 11. the watermark and the rebate are the FILE, not the preview -------
  // docs/darkroom.md section 7: both are decided in output pixels and neither
  // belongs on the stage. So the exported file has to carry them, and the very
  // same state has to leave the stage bit-identical.
  await evalJs('window.__pv.settle(300)');
  await evalJs('window.__pv.printBase()');
  const framed = await evalJs(`(async () => {
    const read = async () => {
      const blob = await window.__lum.exportBlob(
        { format: 'png8', maxDim: 900, filenameBase: 'verify' });
      const bmp = await createImageBitmap(blob);
      const c = document.createElement('canvas');
      c.width = bmp.width; c.height = bmp.height;
      c.getContext('2d').drawImage(bmp, 0, 0);
      const d = c.getContext('2d').getImageData(0, 0, bmp.width, bmp.height).data;
      bmp.close();
      return { w: c.width, h: c.height, d };
    };
    const luma = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    const boxMaxDelta = (a, b, W, H, x0, y0, x1, y1) => {
      let mx = 0;
      for (let y = Math.floor(y0 * H); y < Math.floor(y1 * H); y++) {
        for (let x = Math.floor(x0 * W); x < Math.floor(x1 * W); x++) {
          const i = (y * W + x) * 4;
          mx = Math.max(mx, Math.abs(luma(a, i) - luma(b, i)));
        }
      }
      return mx;
    };
    const DEF_WM = { enabled: false, text: '', imageDataUrl: null, corner: 'br',
      opacity: 0.7, scalePct: 12, marginPct: 3, color: '#ffffff' };
    const DEF_RB = { enabled: false, style: 'none', markings: true, widthPct: 4,
      frameNumber: 12 };
    const plain = await read();
    window.__lum.patch({ watermark: { ...DEF_WM, enabled: true, text: 'lumiere',
      opacity: 1, scalePct: 24, marginPct: 3 } });
    await new Promise((r) => setTimeout(r, 350));
    const wm = await read();
    window.__lum.patch({ watermark: DEF_WM,
      rebate: { ...DEF_RB, enabled: true, style: 'clean', widthPct: 6 } });
    await new Promise((r) => setTimeout(r, 350));
    const rb = await read();
    window.__lum.patch({ watermark: DEF_WM, rebate: DEF_RB });
    // Rebate tone: the mean of the outermost 4 px ring of the framed file.
    let edge = 0, edgeN = 0;
    for (let y = 0; y < rb.h; y++) {
      for (let x = 0; x < rb.w; x++) {
        if (x > 3 && x < rb.w - 4 && y > 3 && y < rb.h - 4) continue;
        edge += luma(rb.d, (y * rb.w + x) * 4);
        edgeN++;
      }
    }
    return {
      w: plain.w, h: plain.h, rw: rb.w, rh: rb.h,
      sameSize: wm.w === plain.w && wm.h === plain.h,
      cornerDelta: boxMaxDelta(wm.d, plain.d, plain.w, plain.h, 0.62, 0.72, 0.99, 0.99),
      restDelta: boxMaxDelta(wm.d, plain.d, plain.w, plain.h, 0.0, 0.0, 0.55, 0.6),
      rebateEdge: edge / edgeN,
    };
  })()`);
  const stageAfterFrame = await evalJs('window.__pv.regionDelta(0.5)');
  const grow = framed.rw / framed.w;
  check('output: the watermark prints into its corner of the file and nowhere else',
    framed.sameSize && framed.cornerDelta > 40 && framed.restDelta === 0,
    `${framed.w}x${framed.h} unchanged; bottom-right corner moved by `
    + `${framed.cornerDelta.toFixed(0)}/255, the rest of the frame by ${framed.restDelta}`);
  check('output: the rebate frames the exported file with the tone of clear film base',
    grow > 1.05 && framed.rh / framed.h > 1.05 && framed.rebateEdge < 45,
    `${framed.w}x${framed.h} -> ${framed.rw}x${framed.rh} (+${((grow - 1) * 100).toFixed(1)}%), `
    + `outer ring luma ${framed.rebateEdge.toFixed(1)}/255`);
  check('output: neither the rebate nor the watermark reaches the stage',
    stageAfterFrame.maxAbs === 0,
    `max |delta| over the whole canvas ${stageAfterFrame.maxAbs.toFixed(3)}/255`);

  // --- 12. soft proofing marks what will not print, and the FILE shares it ---
  // A Rec.2020 green sits far outside sRGB. With the gamut warning on it must
  // be painted flat grey on the stage. Since task 68713 the proof transform
  // (same state-bound matrices and paper white/black as the preview) is applied
  // to the exported file too — only the grey marker paint stays screen-only —
  // so a proof-on export digest differs from the unproofed one, while switching
  // proof off reproduces the exact unproofed file.
  await evalJs(`(window.__lum.command('reset'), window.__lum.setFilm(null), true)`);
  await evalJs(`(window.__lum.command('zoom-100'), true)`);
  const proof = await evalJs(`(async () => {
    const s = window.__pv.canvasSize();
    // Three bands: a saturated Rec.2020 green far outside sRGB, then paper
    // white, then a neutral comfortably inside the gamut.
    window.__pv.synth(s.w, s.h, (x) => (x < s.w / 3 ? [0.02, 0.55, 0.02]
      : x < 2 * s.w / 3 ? [1, 1, 1] : [0.3, 0.3, 0.3]));
    await new Promise((r) => setTimeout(r, 600));
    const before = await window.__pv.halves();
    const digestOf = async () => (await window.__lum.exportBlobRaw({
      format: 'png16', maxDim: 700, filenameBase: 'verify', bands: true, stream: true })).digest;
    const setProof = async (p) => {
      window.__lum.patch({ proof: p });
      await new Promise((r) => setTimeout(r, 550));
    };
    const fileOff = await digestOf();
    await setProof({ enabled: true, space: 'srgb', intent: 'relative',
      gamutWarning: true, simulatePaper: false });
    const warned = await window.__pv.halves();
    const fileSrgb = await digestOf();
    await setProof({ enabled: true, space: 'fogra39-cmyk', intent: 'relative',
      gamutWarning: false, simulatePaper: true });
    const paper = await window.__pv.halves();
    const filePaper = await digestOf();
    await setProof({ enabled: false, space: 'srgb', intent: 'relative',
      gamutWarning: false, simulatePaper: false });
    const restored = await window.__pv.halves();
    const fileOffAgain = await digestOf();
    return { before, warned, paper, restored, fileOff, fileSrgb, filePaper, fileOffAgain };
  })()`);
  const grey = (p) => Math.max(Math.abs(p.r - p.g), Math.abs(p.g - p.b));
  check('proof: the gamut warning paints what sRGB cannot print, and only that',
    grey(proof.warned.left) < 4 && grey(proof.before.left) > 40
    && Math.abs(proof.warned.right.g - proof.before.right.g) < 1.5,
    `out-of-gamut half ${proof.before.left.r.toFixed(0)}/${proof.before.left.g.toFixed(0)}/`
    + `${proof.before.left.b.toFixed(0)} -> ${proof.warned.left.r.toFixed(0)}/`
    + `${proof.warned.left.g.toFixed(0)}/${proof.warned.left.b.toFixed(0)}; the in-gamut half `
    + `moved ${Math.abs(proof.warned.right.g - proof.before.right.g).toFixed(2)}/255`);
  check('proof: paper simulation prints white as the paper\'s white, and switching '
    + 'proofing off returns the exact frame',
    Math.abs(proof.before.mid.r - proof.before.mid.b) < 3
    && proof.paper.mid.r - proof.paper.mid.b > 15
    && proof.paper.mid.b < proof.before.mid.b - 10
    && Math.abs(proof.restored.left.g - proof.before.left.g) < 0.01
    && Math.abs(proof.restored.mid.b - proof.before.mid.b) < 0.01,
    `white reads ${proof.before.mid.r.toFixed(0)}/${proof.before.mid.g.toFixed(0)}/`
    + `${proof.before.mid.b.toFixed(0)} unproofed and ${proof.paper.mid.r.toFixed(0)}/`
    + `${proof.paper.mid.g.toFixed(0)}/${proof.paper.mid.b.toFixed(0)} on FOGRA39 paper; `
    + `restoring leaves ${Math.abs(proof.restored.mid.b - proof.before.mid.b).toFixed(4)}/255 `
    + 'of difference');
  check('proof: the exported file shares the preview proof (matrices + paper)',
    String(proof.fileSrgb).length > 0 && proof.fileSrgb !== proof.fileOff
      && proof.filePaper !== proof.fileOff && proof.fileSrgb !== proof.filePaper,
    `digest off=${proof.fileOff} srgb=${proof.fileSrgb} fogra=${proof.filePaper}`);
  check('proof: switching proof off reproduces the exact unproofed file',
    proof.fileOffAgain === proof.fileOff,
    `digest ${proof.fileOff} before, ${proof.fileOffAgain} after switching off`);

  // --- 13. noise reduction cleans the sensor, not the film ------------------
  // docs/darkroom.md section 4 puts noise reduction BEFORE the film block, and
  // the honest way to show it is a variance decomposition: the four
  // combinations of (noise reduction on/off) x (grain on/off) over one
  // synthetic noisy flat field. The two noise sources are independent, so
  // grain's own variance is the difference within each pair — and it has to
  // survive noise reduction untouched.
  const nr = await evalJs(`(async () => {
    const s = window.__pv.canvasSize();
    let seed = 0x9e3779b9 >>> 0;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const n = new Float32Array(s.w * s.h);
    for (let i = 0; i < n.length; i++) n[i] = (rnd() + rnd() + rnd() + rnd() - 2) * 0.055;
    window.__pv.synth(s.w, s.h, (x, y) => {
      const v = Math.max(0.004, 0.18 * (1 + n[y * s.w + x]));
      return [v, v, v];
    });
    window.__lum.command('reset');
    window.__lum.command('zoom-100');
    window.__lum.setFilm('kodak-portra-400');
    window.__lum.patch({ grainSizeUm: 45, filmStrength: 1 });
    const at = async (nrOn, grainOn) => {
      const d = window.__lum.getState().detail;
      window.__lum.patch({
        detail: { ...d, noiseLuma: nrOn ? 90 : 0, noiseChroma: nrOn ? 90 : 0 },
        grainAmount: grainOn ? 2 : 0,
      });
      await new Promise((r) => setTimeout(r, 700));
      return (await window.__pv.stageBox(0.45, 0.45)).variance;
    };
    return {
      a00: await at(false, false), a10: await at(true, false),
      a01: await at(false, true), a11: await at(true, true),
    };
  })()`);
  const grainNoNr = nr.a01 - nr.a00;
  const grainNr = nr.a11 - nr.a10;
  const grainRatio = grainNr / Math.max(Math.abs(grainNoNr), 1e-9);
  check('detail: noise reduction removes sensor noise and leaves film grain alone',
    nr.a10 < nr.a00 * 0.5 && grainNoNr > 1 && Math.abs(grainRatio - 1) < 0.15,
    `sensor-noise variance ${nr.a00.toFixed(2)} -> ${nr.a10.toFixed(2)} `
    + `(x${(nr.a10 / nr.a00).toFixed(3)}); film-grain variance ${grainNoNr.toFixed(2)} -> `
    + `${grainNr.toFixed(2)} (x${grainRatio.toFixed(3)}) across the same switch`);

  // --- 14. print sharpening is measured on the print, in millimetres --------
  // The radius is stated on the paper, so halving the print size has to double
  // the halo in pixels. Measured as the width of the undershoot beside a hard
  // step edge, taken at 20 % of its own peak.
  const usm = await evalJs(`(async () => {
    const s = window.__pv.canvasSize();
    window.__pv.synth(s.w, s.h, (x) => {
      const v = x < s.w / 2 ? 0.05 : 0.42;
      return [v, v, v];
    });
    window.__lum.command('reset');
    window.__lum.command('zoom-100');
    await new Promise((r) => setTimeout(r, 600));
    const grab = async (amount, printMm) => {
      const d = window.__lum.getState().detail;
      window.__lum.patch({ detail: { ...d, outputAmount: amount,
        outputRadiusMm: 0.6, printLongEdgeMm: printMm } });
      await new Promise((r) => setTimeout(r, 600));
      return (await window.__pv.stageRow(0.5)).g;
    };
    const base = await grab(0, 300);
    const p300 = await grab(100, 300);
    const p150 = await grab(100, 150);
    const inert = await grab(0, 300);
    let edge = 0, best = 0;
    for (let i = 1; i < base.length; i++) {
      const dd = Math.abs(base[i] - base[i - 1]);
      if (dd > best) { best = dd; edge = i; }
    }
    const halo = (prof) => {
      let peak = 0;
      for (let i = Math.max(0, edge - 60); i < edge; i++) {
        peak = Math.max(peak, Math.abs(prof[i] - base[i]));
      }
      let width = 0;
      for (let i = edge - 1; i >= 0; i--) {
        if (Math.abs(prof[i] - base[i]) < 0.2 * peak) break;
        width++;
      }
      return { peak, width };
    };
    let maxInert = 0;
    for (let i = 0; i < base.length; i++) {
      maxInert = Math.max(maxInert, Math.abs(inert[i] - base[i]));
    }
    return { edge, h300: halo(p300), h150: halo(p150), maxInert, n: base.length };
  })()`);
  const usmRatio = usm.h150.width / Math.max(usm.h300.width, 1e-9);
  check('detail: print sharpening scales with the stated print size (halving the print '
    + 'doubles the halo)',
    usm.h300.width >= 2 && usm.h300.peak > 3 && usmRatio > 1.6 && usmRatio < 2.5
    && usm.maxInert === 0,
    `a 0.60 mm radius haloes ${usm.h300.width} px on a 300 mm print and `
    + `${usm.h150.width} px on a 150 mm print (ratio ${usmRatio.toFixed(2)}x against the `
    + `2.00x the print size implies); peak overshoot ${usm.h300.peak.toFixed(1)}/255; `
    + `amount 0 is bit-identical (max |delta| ${usm.maxInert})`);

  // --- 15. lens distortion and lateral CA ----------------------------------
  // The source is built as the exact pre-image of a straight line under the
  // correction the slider asks for (the shader's own model, r_src = r(1+k r^2),
  // inverted numerically), so "straight again" is measured rather than judged.
  // The uncorrected render is the control.
  const lens = await evalJs(`(async () => {
    const s = window.__pv.canvasSize();
    const W = s.w, H = s.h;
    const SLIDER = 60;
    const k = -0.25 * (SLIDER / 100);          // gpu/optics.ts DISTORTION_K
    const norm = Math.hypot(W / 2, H / 2);
    const ax = (W / 2) / norm, ay = (H / 2) / norm;
    const inv = (mx, my) => {
      let nx = mx, ny = my;
      for (let it = 0; it < 32; it++) {
        const d = 1 + k * (ax * ax * nx * nx + ay * ay * ny * ny);
        nx = mx / d; ny = my / d;
      }
      return nx;
    };
    const LINE = 0.5, TH = 0.005;
    window.__pv.synth(W, H, (x, y) => {
      const mx = (x + 0.5) / W * 2 - 1, my = (y + 0.5) / H * 2 - 1;
      const v = Math.abs(inv(mx, my) - LINE) < TH ? 0.6 : 0.03;
      return [v, v, v];
    });
    window.__lum.command('reset');
    window.__lum.command('zoom-100');
    const DEF_LENS = { useProfile: true, vignette: 0, distortion: 0,
      chromaRed: 0, chromaBlue: 0, defringe: 0 };
    const bow = async (distortion) => {
      window.__lum.patch({ lens: { ...DEF_LENS, distortion } });
      await new Promise((r) => setTimeout(r, 700));
      return window.__pv.lineBow();
    };
    const off = await bow(0);
    const on = await bow(SLIDER);
    // Lateral CA: with distortion off the red record is sampled at a radial
    // scale of caR = 1 + 0.005 * slider/100 (gpu/optics.ts CA_SCALE), so a
    // source whose red edge sits exactly that much further out has to come
    // back on top of the green one.
    const caR = 1.005, EDGE = 0.42;
    window.__pv.synth(W, H, (x) => {
      const nx = (x + 0.5) / W * 2 - 1;
      const g = nx > EDGE ? 0.55 : 0.05;
      const r = nx > EDGE * caR ? 0.55 : 0.05;
      return [r, g, g];
    });
    window.__lum.patch({ lens: DEF_LENS });
    await new Promise((r) => setTimeout(r, 700));
    const caOff = await window.__pv.edgeSplit();
    window.__lum.patch({ lens: { ...DEF_LENS, chromaRed: 100 } });
    await new Promise((r) => setTimeout(r, 700));
    const caOn = await window.__pv.edgeSplit();
    window.__lum.patch({ lens: DEF_LENS });
    return { off, on, caOff, caOn };
  })()`);
  check('lens: distortion correction straightens a line the lens model bent',
    lens.off.bowPx > 5 && lens.on.bowPx < 1.5 && lens.on.rows >= 5,
    `a line at half the frame width bows ${lens.off.bowPx.toFixed(2)} px uncorrected and `
    + `${lens.on.bowPx.toFixed(2)} px corrected, over ${lens.on.rows} sampled rows`);
  check('lens: lateral CA correction puts the red record back on the green one',
    Math.abs(lens.caOff.split) > 0.8 && Math.abs(lens.caOn.split) < 0.35,
    `red-to-green edge displacement ${lens.caOff.split.toFixed(3)} px -> `
    + `${lens.caOn.split.toFixed(3)} px, from sub-pixel 50 % crossings on the centre row`);

  // --- 16. the colour wheels and the enlarger head are one control ---------
  // Driven through the real panel — a mouse press on the Yellow slider's own
  // track — because the conversion lives there: whichever representation the
  // photographer moves, the other follows, and the render must not be able to
  // tell which one was used.
  await evalJs(`(async () => {
    const s = window.__pv.canvasSize();
    window.__pv.synth(s.w, s.h, () => [0.18, 0.18, 0.18]);
    window.__lum.command('reset');
    window.__lum.command('zoom-100');
    await new Promise((r) => setTimeout(r, 600));
    return true;
  })()`);
  const neutral = await evalJs('window.__pv.stageBox(0.4, 0.4)');
  // Open whatever stands between the panel and that control, remembering
  // exactly what was opened so the disclosure state can be handed back — two
  // later checks measure it.
  const opened = await evalJs(`(() => {
    const lab = [...document.querySelectorAll('.lui-slider-label')]
      .find((l) => l.textContent.trim() === 'Yellow');
    if (!lab) return null;
    const row = lab.closest('.lui-slider');
    const sec = row.closest('.lui-section');
    const acts = [];
    if (sec && sec.classList.contains('lui-closed')) {
      sec.querySelector('.lui-section-head').click();
      acts.push('section');
    }
    // The panel shows ONE of the two representations at a time; the head is
    // behind its own "Read as" switch, which is itself part of the control.
    const seg = [...sec.querySelectorAll('button')]
      .find((b) => b.textContent.trim() === 'Y / M / C');
    if (seg) { seg.click(); acts.push('seg'); }
    if (row.offsetHeight === 0) {
      const more = sec ? sec.querySelector('.lui-more[aria-expanded="false"]') : null;
      if (more) { more.click(); acts.push('more'); }
    }
    row.scrollIntoView({ block: 'center' });
    window.__pv_colourRow = row;
    window.__pv_restoreColour = () => {
      if (acts.includes('more')) {
        const m = sec.querySelector('.lui-more');
        if (m) m.click();
      }
      if (acts.includes('section')) sec.querySelector('.lui-section-head').click();
      return true;
    };
    return { acts };
  })()`);
  // The accordion lays out over a frame or two, so the rectangle is asked for
  // only after it has settled.
  await evalJs('window.__pv.settle(500)');
  const yellowSlider = opened === null ? null : await evalJs(`(() => {
    const row = window.__pv_colourRow;
    const t = row.querySelector('.lui-slider-track').getBoundingClientRect();
    return { x: t.left, y: t.top, w: t.width, h: t.height, visible: row.offsetHeight > 0 };
  })()`);
  let filt = null;
  if (yellowSlider && yellowSlider.w > 20) {
    const tx = yellowSlider.x + yellowSlider.w * (55 / 170);
    const ty = yellowSlider.y + yellowSlider.h / 2;
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tx, y: ty, buttons: 0 });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: tx, y: ty,
      button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx, y: ty,
      button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
    await evalJs('window.__pv.settle(600)');
    filt = await evalJs(`(async () => {
      const c = window.__lum.getState().color;
      const head = await window.__pv.stageBox(0.4, 0.4);
      await window.__pv.printBase();
      // The same colour expressed as the wheel alone: the head numbers go back
      // to zero and the render must not move by one code value.
      window.__lum.patch({ color: { ...c, filtrationY: 0, filtrationM: 0, filtrationC: 0,
        useFiltration: false } });
      await new Promise((r) => setTimeout(r, 550));
      const same = await window.__pv.regionDelta(0.5);
      return { y: c.filtrationY, wheel: c.highlights, head, maxAbs: same.maxAbs };
    })()`);
  }
  // Always hand the panel back exactly as it was found, measurement or not.
  await evalJs(`(window.__pv_restoreColour ? window.__pv_restoreColour() : true)`);
  await evalJs('window.__pv.settle(300)');
  const blueGain = filt ? filt.head.b / neutral.b : 0;
  const redGain = filt ? filt.head.r / neutral.r : 0;
  check('colour: the enlarger head and the highlight wheel are one control',
    !!filt && filt.y >= 50 && filt.y <= 60 && Math.abs(filt.wheel.b) > 1
    && filt.maxAbs === 0 && blueGain > redGain * 1.25,
    filt
      ? `${filt.y.toFixed(0)}Y on the head derived the wheel (${filt.wheel.r.toFixed(1)}, `
        + `${filt.wheel.g.toFixed(1)}, ${filt.wheel.b.toFixed(1)}); printing that wheel with `
        + `the head zeroed is bit-identical (max |delta| ${filt.maxAbs}); and adding yellow `
        + `filtration printed LESS yellow — blue x${blueGain.toFixed(3)} against red `
        + `x${redGain.toFixed(3)}`
      : 'the Yellow control of the colour panel was not reachable');

  // Put the app back on the real photograph for everything that follows.
  await evalJs(`(window.__lum.command('reset'), true)`);
  await evalJs(`window.__lum.loadUrl('/samples/${PRIMARY}')`);
  await evalJs('window.__pv.settle(700)');

  // --- other formats ------------------------------------------------------
  for (const file of EXTRA_REQUIRED) {
    const r = await loadRaw(file);
    let detail = `${r.ms} ms`;
    let ok = r.ok;
    if (r.ok) {
      await evalJs('window.__pv.settle(500)');
      const px = await evalJs('window.__pv.sample()');
      const lu = px.map(([rr, gg, bb]) => 0.2126 * rr + 0.7152 * gg + 0.0722 * bb);
      ok = Math.max(...lu) > 10;
      detail += ` px=${fmt(px)}`;
    }
    check(`decode+render: ${file}`, ok, detail);
  }
  for (const file of EXTRA_OPTIONAL) {
    if (!existsSync(path.join(SAMPLES_DIR, file))) continue;
    const r = await loadRaw(file);
    let detail = `${r.ms} ms`;
    let ok = r.ok;
    if (r.ok) {
      await evalJs('window.__pv.settle(500)');
      const px = await evalJs('window.__pv.sample()');
      const lu = px.map(([rr, gg, bb]) => 0.2126 * rr + 0.7152 * gg + 0.0722 * bb);
      ok = Math.max(...lu) > 10;
      detail += ` px=${fmt(px)}`;
    }
    check(`decode+render (extra): ${file}`, ok, detail);
  }

  // --- library / culling workflow (contract section 11) --------------------
  const LIB_SAMPLES = [PRIMARY, ...EXTRA_REQUIRED, ...EXTRA_OPTIONAL]
    .filter((f) => existsSync(path.join(SAMPLES_DIR, f)));
  for (const f of LIB_SAMPLES) {
    await evalJs(`window.__lum.importUrl('/samples/${f}')`); // dedup: already imported via loadUrl
  }
  // Oldest-first so the primary CR2 sits at index 0 and arrow-right moves forward.
  await evalJs(`(window.__lum.library.setSort('addedAt', false), true)`);
  await evalJs(`(window.__lum.library.setView('library'), true)`);
  await evalJs('window.__pv.settle(500)');

  // Wait for every card to show a real decoded thumbnail image.
  let cardsInfo = null;
  for (let i = 0; i < 40; i++) {
    cardsInfo = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('.lui-card')];
      return cards.map((c) => {
        const img = c.querySelector('.lui-card-img');
        const ph = c.querySelector('.lui-card-ph');
        return {
          name: c.querySelector('.lui-card-file')?.textContent ?? '',
          shown: !!img && img.style.display !== 'none' && img.naturalWidth > 0,
          placeholder: !!ph && ph.style.display !== 'none',
        };
      });
    })()`);
    if (cardsInfo.length === LIB_SAMPLES.length && cardsInfo.every((c) => c.shown)) break;
    await sleep(250);
  }
  check(`library: grid shows ${LIB_SAMPLES.length} cards with real thumbnails`,
    cardsInfo.length === LIB_SAMPLES.length
    && cardsInfo.every((c) => c.shown && !c.placeholder),
    JSON.stringify(cardsInfo));

  // Thumbnails must be distinct image data, not one shared bitmap.
  const sigs = await evalJs(`(() => {
    const out = [];
    for (const img of document.querySelectorAll('.lui-card-img')) {
      const cv = document.createElement('canvas');
      cv.width = 12; cv.height = 12;
      const ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0, 12, 12);
      out.push([...ctx.getImageData(0, 0, 12, 12).data].join(','));
    }
    return out;
  })()`);
  check('library: thumbnails are distinct image data',
    new Set(sigs).size === LIB_SAMPLES.length,
    `${new Set(sigs).size}/${LIB_SAMPLES.length} unique`);

  // The CR2/NEF thumbnails must have come from the fast embedded-preview
  // path, well under the 2 s budget (no full decode for thumbnailing).
  const thumbTiming = await evalJs(`(() => {
    const list = window.__lum.library.list();
    const info = (name) => {
      const e = list.find((x) => x.name === name);
      return e ? window.__lum.library.thumbInfo(e.id) : null;
    };
    return { cr2: info('${PRIMARY}'), nef: info('nikon-d7200.nef') };
  })()`);
  // `source` is the real proof that the embedded preview was used rather than a
  // full decode; the wall-clock bound is a loose sanity check only, since it
  // shares a machine with whatever else the harness is doing.
  check('library: fast preview-path thumbnails (cr2+nef, embedded preview)',
    !!thumbTiming.cr2 && !!thumbTiming.nef
    && thumbTiming.cr2.source === 'preview' && thumbTiming.nef.source === 'preview'
    && thumbTiming.cr2.ms < 6000 && thumbTiming.nef.ms < 6000,
    JSON.stringify(thumbTiming));

  // Rate the CR2 four stars, reject the sx70; filter to minRating 4.
  const libIds = await evalJs(`(() => {
    const list = window.__lum.library.list();
    const id = (name) => list.find((x) => x.name === name)?.id ?? null;
    return { cr2: id('${PRIMARY}'), sx70: id('canon-sx70.cr3'), order: list.map((x) => x.name) };
  })()`);
  await evalJs(`(window.__lum.library.rate('${libIds.cr2}', 4), true)`);
  await evalJs(`(window.__lum.library.setFlag('${libIds.sx70}', 'reject'), true)`);
  await evalJs('window.__pv.settle(400)');
  const flagged = await evalJs(`(() => {
    const list = window.__lum.library.list();
    return {
      rating: list.find((x) => x.id === '${libIds.cr2}')?.rating,
      flag: list.find((x) => x.id === '${libIds.sx70}')?.flag,
    };
  })()`);
  check('library: rate + reject persisted to the catalog',
    flagged.rating === 4 && flagged.flag === 'reject', JSON.stringify(flagged));

  await evalJs(`(window.__lum.library.setFilter({ minRating: 4 }), true)`);
  await evalJs('window.__pv.settle(400)');
  const filteredCards = await evalJs(
    `[...document.querySelectorAll('.lui-card .lui-card-file')].map((n) => n.textContent)`);
  check('library: minRating 4 filter shows exactly the rated photo',
    filteredCards.length === 1 && filteredCards[0] === PRIMARY, JSON.stringify(filteredCards));
  await evalJs(`(window.__lum.library.setFilter({ minRating: 0 }), true)`);
  await evalJs('window.__pv.settle(400)');
  await screenshot('07-library-grid.png');

  // Open the CR2 from the grid: switches to develop with the filmstrip.
  await evalJs(`window.__lum.library.openPhoto('${libIds.cr2}')`);
  await evalJs('window.__pv.settle(500)');
  const devInfo = await evalJs(`(() => {
    const thumbs = [...document.querySelectorAll('.lui-strip-thumb')];
    return {
      view: window.__lum.library.view(),
      currentId: window.__lum.library.currentId(),
      bodyVisible: document.querySelector('.lui-body').style.display !== 'none',
      libVisible: document.querySelector('.lui-libhost').style.display !== 'none',
      thumbs: thumbs.length,
      currentIdx: thumbs.findIndex((t) => t.classList.contains('lui-current')),
      thumbImgs: document.querySelectorAll('.lui-strip-img').length,
    };
  })()`);
  check('library: openPhoto lands in develop with filmstrip',
    devInfo.view === 'develop' && devInfo.currentId === libIds.cr2
    && devInfo.bodyVisible && !devInfo.libVisible
    && devInfo.thumbs === LIB_SAMPLES.length && devInfo.currentIdx === 0,
    JSON.stringify(devInfo));

  // Edit persistence across arrow-key navigation: patch, arrow-right to the
  // next photo, arrow-left back, and the edit must be restored.
  await evalJs(`window.__lum.patch({ exposureEv: 1.2 })`);
  await evalJs(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })), true)`);
  let switched = false;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (await evalJs(`window.__lum.library.currentId() !== '${libIds.cr2}' && window.__lum_ready === true`)) {
      switched = true;
      break;
    }
  }
  // The neighbour must arrive with ITS OWN state, not the 1.2 EV just set on
  // the CR2. Since v0.4 a first open places the exposure with auto tone, so
  // "its own" is checked against what the catalog persisted for that photo
  // rather than against zero.
  const afterRight = await evalJs(`({
    id: window.__lum.library.currentId(),
    name: window.__lum.library.list().find((x) => x.id === window.__lum.library.currentId())?.name,
    ev: window.__lum.getState().exposureEv,
    savedEv: window.__lum.library.list()
      .find((x) => x.id === window.__lum.library.currentId())?.editState?.exposureEv ?? null,
  })`);
  check('library: arrow-right switches to the next photo (own edit state)',
    switched && afterRight.name === libIds.order[1]
    && Math.abs(afterRight.ev - 1.2) > 1e-6
    && afterRight.savedEv !== null && Math.abs(afterRight.ev - afterRight.savedEv) < 1e-6,
    JSON.stringify(afterRight));

  await evalJs(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' })), true)`);
  let backOk = false;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (await evalJs(`window.__lum.library.currentId() === '${libIds.cr2}' && window.__lum_ready === true`)) {
      backOk = true;
      break;
    }
  }
  const backEv = await evalJs(`window.__lum.getState().exposureEv`);
  check('library: edits persist across photo switches (exposure 1.2 restored)',
    backOk && Math.abs(backEv - 1.2) < 1e-6, `ev=${backEv}`);
  // --- the printing room is per-photograph state, and stays that way -------
  //
  // docs/darkroom.md: masks and spots belong to ONE frame — they are carried
  // by the catalog, never by a style. The paper is a look and travels with
  // one. This drives the shipped paths: patch the open photo, switch away and
  // back (which persists through the catalog), then save a style from that
  // state and apply it to a frame that has neither.
  const DARK_MASK = JSON.stringify({
    id: 'v-keep', name: 'Burn 1', enabled: true, inverted: false, combine: 'add',
    amount: 1,
    shape: { kind: 'radial', cx: 0.4, cy: 0.6, rx: 0.2, ry: 0.2, angle: 0, feather: 0.4, inside: true },
    adjust: {
      exposureEv: -0.75, contrast: 0, highlights: 0, shadows: 0, saturation: 0,
      tempK: 0, tint: 0, clarity: 0, paperGrade: null,
    },
  });
  const DARK_SPOT = JSON.stringify({
    id: 'v-keep-spot', x: 0.31, y: 0.42, sx: 0.44, sy: 0.42,
    radius: 0.011, feather: 0.5, heal: true,
  });
  const DARK_PAPER = JSON.stringify({
    stock: 'ilford-mg-rc-pearl', grade: 3.5, exposureEv: 0.5, toner: 'selenium',
    tonerAmount: 0.6, tonerB: 'none', tonerBAmount: 0, split: 0.5, dryDown: true,
  });
  await evalJs(`(window.__lum.patch({ masks: [${DARK_MASK}], spots: [${DARK_SPOT}], `
    + `paper: ${DARK_PAPER}, filmStockId: 'kodak-tri-x-400' }), true)`);
  await sleep(1200); // > EDIT_SAVE_DEBOUNCE_MS: the catalog writes it back
  await evalJs(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })), true)`);
  let leftOk = false;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (await evalJs(`window.__lum.library.currentId() !== '${libIds.cr2}' && window.__lum_ready === true`)) {
      leftOk = true;
      break;
    }
  }
  const neighbourState = await evalJs(`(() => {
    const s = window.__lum.getState();
    return { masks: s.masks.length, spots: s.spots.length, paper: s.paper !== null };
  })()`);
  await evalJs(`window.__lum.library.openPhoto('${libIds.cr2}')`);
  await sleep(600);
  const darkBack = await evalJs(`(() => {
    const s = window.__lum.getState();
    return {
      masks: s.masks.length, maskId: s.masks[0]?.id ?? null,
      ev: s.masks[0]?.adjust.exposureEv ?? null,
      spots: s.spots.length, spotX: s.spots[0]?.x ?? null,
      grade: s.paper?.grade ?? null, toner: s.paper?.toner ?? null,
      dry: s.paper?.dryDown ?? null,
    };
  })()`);
  // A style saved here must carry the paper and neither the masks nor the
  // spots; applying it to the neighbouring frame proves it.
  const styleCarry = await evalJs(`(async () => {
    window.__lum.styles.save('Darkroom style');
    const st = window.__lum.styles.list().find((p) => p.name === 'Darkroom style');
    const saved = {
      masks: st.state.masks.length, spots: st.state.spots.length,
      grade: st.state.paper?.grade ?? null, toner: st.state.paper?.toner ?? null,
    };
    window.__lum.styles.apply(st.id);
    await window.__pv.frame();
    const s = window.__lum.getState();
    return {
      saved,
      applied: { masks: s.masks.length, spots: s.spots.length, grade: s.paper?.grade ?? null },
      id: st.id,
    };
  })()`);
  check('printing room: masks and spots stay with the photograph, the paper travels',
    leftOk && neighbourState.masks === 0 && neighbourState.spots === 0
    && !neighbourState.paper
    && darkBack.masks === 1 && darkBack.maskId === 'v-keep' && darkBack.ev === -0.75
    && darkBack.spots === 1 && darkBack.spotX === 0.31
    && darkBack.grade === 3.5 && darkBack.toner === 'selenium' && darkBack.dry === true
    && styleCarry.saved.masks === 0 && styleCarry.saved.spots === 0
    && styleCarry.saved.grade === 3.5 && styleCarry.saved.toner === 'selenium'
    && styleCarry.applied.masks === 1 && styleCarry.applied.spots === 1,
    `the neighbouring frame has ${neighbourState.masks} masks / ${neighbourState.spots} spots; `
    + `back on the first frame: 1 mask at ${darkBack.ev} stops, 1 spot at x=${darkBack.spotX}, `
    + `grade ${darkBack.grade} ${darkBack.toner}${darkBack.dry ? ' dried' : ''}; the style `
    + `carries grade ${styleCarry.saved.grade} with ${styleCarry.saved.masks} masks and `
    + `${styleCarry.saved.spots} spots, and applying it leaves the frame's own `
    + `${styleCarry.applied.masks} mask and ${styleCarry.applied.spots} spot in place`);
  await evalJs(`(window.__lum.styles.remove('${styleCarry.id}'), true)`);

  // ...and the same work has to be there after a reload, because it lives in
  // the catalog rather than in this session. The app is navigated from under
  // itself; the measurement helpers go back in afterwards.
  //
  // The wait is the edit-save debounce (EDIT_SAVE_DEBOUNCE_MS): the app also
  // flushes on beforeunload, but that write is asynchronous and a navigation
  // does not wait for IndexedDB, so a reload inside the debounce window is
  // allowed to lose the last edit. This check is about persistence, not about
  // that race.
  await sleep(1200);
  await evalJs(`(window.__lum_ready = false, true)`);
  await send('Page.navigate', { url: APP_URL });
  let darkReloaded = false;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      if (await evalJs(`typeof window.__lum === 'object' && window.__lum !== null`)) {
        darkReloaded = true;
        break;
      }
    } catch { /* navigation in flight */ }
  }
  await installPv();
  // Read the persisted work from the CATALOG, not by reopening the frame.
  // These samples were imported from fetched blobs, so they carry no file
  // handle: after a reload their bytes are genuinely gone and the photograph
  // is correctly offline, which is the app behaving properly and not something
  // this check is about. Persistence means the develop state survived in the
  // database, and the catalog listing is where that is visible.
  const darkPersisted = await evalJs(`(() => {
    const e = window.__lum.library.list().find((p) => p.id === '${libIds.cr2}');
    const s = e && e.editState;
    if (!s) return { masks: 0, maskId: null, ev: null, shape: null, spots: 0,
      spotX: null, heal: null, grade: null, toner: null };
    return {
      masks: s.masks.length, maskId: s.masks[0]?.id ?? null,
      ev: s.masks[0]?.adjust.exposureEv ?? null,
      shape: s.masks[0]?.shape.kind ?? null,
      spots: s.spots.length, spotX: s.spots[0]?.x ?? null, heal: s.spots[0]?.heal ?? null,
      grade: s.paper?.grade ?? null, toner: s.paper?.toner ?? null,
    };
  })()`);
  check('printing room: the work is still there after a reload',
    darkReloaded && darkPersisted.masks === 1 && darkPersisted.maskId === 'v-keep'
    && darkPersisted.ev === -0.75 && darkPersisted.shape === 'radial'
    && darkPersisted.spots === 1 && darkPersisted.spotX === 0.31
    && darkPersisted.heal === true
    && darkPersisted.grade === 3.5 && darkPersisted.toner === 'selenium',
    `after a full page load: ${JSON.stringify(darkPersisted)}`);

  // The reload took the session bytes with it — for EVERY photograph, not just
  // this one, because these were imported from fetched blobs and carry no file
  // handle. Re-import them all so the rest of the harness can still open them;
  // each re-import dedups onto its existing catalog entry, which is also a
  // small proof that a re-drop reattaches to the record rather than duplicating
  // it. Then reopen the frame this section was working on.
  for (const f of LIB_SAMPLES) {
    await evalJs(`window.__lum.importUrl('/samples/${f}')`);
  }
  await evalJs(`window.__lum.loadUrl('/samples/${PRIMARY}')`);
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (await evalJs('window.__lum_ready === true')) break;
  }
  // Put the frame back the way the rest of the harness expects to find it.
  await evalJs(`(window.__lum.patch({ masks: [], spots: [], paper: null, `
    + `filmStockId: null, exposureEv: 1.2 }), true)`);
  await sleep(1100); // > EDIT_SAVE_DEBOUNCE_MS

  await evalJs(`window.__lum.patch({ exposureEv: 0 })`);
  await evalJs('window.__pv.settle(400)');
  await screenshot('08-develop-filmstrip.png');

  // --- scan: the inversion reaches the export path -------------------------
  // The preview inverts a 2560 px proxy; an export must invert the full-
  // resolution buffer through the SAME measured film base. Run on the open CR2
  // (developing a positive as if it were a negative is physically meaningless,
  // but it is the identical code path over a real full-resolution frame).
  const scanExport = await evalJs(`(async () => {
    const png = async () => {
      const b = await window.__lum.exportBlob({ format: 'png8', maxDim: 240, filenameBase: 'v' });
      return new Uint8Array(await b.arrayBuffer());
    };
    window.__lum.scan.set(null);
    const plain = await png();
    const t0 = performance.now();
    window.__lum.scan.set({
      sourceType: 'camera', stockId: 'kodak-portra-400', monochrome: null,
      baseRect: null, normalizeRange: false, exposureEv: 0, contrast: 0,
    });
    await window.__pv.frame();
    const inverted = await png();
    const ms = performance.now() - t0;
    // The settings must reach the catalog, which is the whole point of putting
    // them in EditState: reopening the photo must find the inversion again.
    await new Promise((r) => setTimeout(r, 1200)); // > EDIT_SAVE_DEBOUNCE_MS
    const id = window.__lum.library.currentId();
    const saved = window.__lum.library.list().find((x) => x.id === id)?.editState?.scan ?? null;
    window.__lum.scan.set(null);
    await window.__pv.frame();
    let same = plain.length === inverted.length;
    if (same) for (let i = 0; i < plain.length; i++) if (plain[i] !== inverted[i]) { same = false; break; }
    return { plainBytes: plain.length, invertedBytes: inverted.length, same, ms, saved,
      sig: Array.from(inverted.slice(0, 8)) };
  })()`);
  check('scan: EditState.scan is applied at export resolution',
    scanExport.invertedBytes > 1000 && !scanExport.same
    && JSON.stringify(scanExport.sig) === JSON.stringify([137, 80, 78, 71, 13, 10, 26, 10]),
    `png ${scanExport.plainBytes} B clean vs ${scanExport.invertedBytes} B inverted, `
    + `${scanExport.ms.toFixed(0)} ms for the full-resolution inversion + export`);
  check('scan: the inversion is persisted with the photo',
    scanExport.saved !== null && scanExport.saved.stockId === 'kodak-portra-400',
    JSON.stringify(scanExport.saved));

  // --- scan: develop a negative by the stock it was shot on ----------------
  // docs/product.md finding 8. A neutral 13-step wedge (-3..+3 stops around
  // middle grey) plus a saturated patch is EXPOSED onto Portra 400 with the
  // scan module's forward model, together with a strip of unexposed film base.
  // That synthetic negative goes in as the develop source and is then
  // developed through the real application path — EditState.scan, the same
  // field the catalog persists and undo tracks — and the recovered scene is
  // compared against the scene that was exposed.
  const scanRt = await evalJs(`(async () => {
    const W = 104, H = 104, MID = 0.18;
    const BASE_ROWS = 16;             // unexposed rebate along the top
    const STEPS = 13;
    const scene = new Array(W * H * 4).fill(1);
    const stepValue = (k) => MID * Math.pow(2, -3 + 6 * k / (STEPS - 1));
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const p = (y * W + x) * 4;
        let r, g, b;
        if (y < BASE_ROWS) {
          r = g = b = 1e-6;           // unexposed film: the clear rebate
        } else if (y < H - 24) {
          const k = Math.min(STEPS - 1, Math.floor(x / W * STEPS));
          r = g = b = stepValue(k);   // neutral wedge
        } else {
          // A strongly coloured subject owning the frame's extremes: this is
          // where auto-levels inversion falls apart and the stock curves do not.
          r = 0.62; g = 0.09; b = 0.05;
        }
        scene[p] = r; scene[p + 1] = g; scene[p + 2] = b; scene[p + 3] = 1;
      }
    }
    const negative = window.__lum.scan.forward(scene, W, H, 'kodak-portra-400');
    window.__lum.scan.loadPixels(negative, W, H);
    await window.__pv.frame();

    // Sample the middle of each wedge step, in the middle of the wedge band.
    const y = Math.floor((BASE_ROWS + (H - 24)) / 2);
    const develop = async (stockId) => {
      window.__lum.scan.set({
        sourceType: 'camera', stockId, monochrome: null,
        baseRect: { x: 0, y: 0, w: 1, h: BASE_ROWS / H },
        normalizeRange: false, exposureEv: 0, contrast: 0,
      });
      await window.__pv.frame();
      const out = window.__lum.scan.source();
      let maxSpread = 0, maxErr = 0, monotone = true, prev = -Infinity;
      const rows = [];
      for (let k = 0; k < STEPS; k++) {
        const x = Math.floor((k + 0.5) / STEPS * W);
        const p = (y * W + x) * 4;
        const rgb = [out.pixels[p], out.pixels[p + 1], out.pixels[p + 2]];
        const stops = rgb.map((v) => Math.log2(Math.max(v, 1e-9) / MID));
        const spread = Math.max(...stops) - Math.min(...stops);
        const want = Math.log2(stepValue(k) / MID);
        const err = Math.abs((stops[0] + stops[1] + stops[2]) / 3 - want);
        if (spread > maxSpread) maxSpread = spread;
        if (err > maxErr) maxErr = err;
        if (stops[1] <= prev) monotone = false;
        prev = stops[1];
        rows.push({ k, want: +want.toFixed(3), got: +stops[1].toFixed(3) });
      }
      return { maxSpread, maxErr, monotone, rows };
    };

    const right = await develop('kodak-portra-400');
    const a = window.__lum.scan.analysis();
    // Negative control: the same negative developed as a different stock. It
    // proves the assertions above have teeth and is the product claim itself —
    // the inversion follows the stock's own curves, not a generic guess.
    const wrong = await develop('fuji-superia-400');
    const { maxSpread, maxErr, monotone, rows } = right;
    window.__lum.scan.set(null);
    await window.__pv.frame();
    const cleared = window.__lum.scan.source();
    let negBack = 0;
    for (let i = 0; i < cleared.pixels.length; i++) {
      negBack = Math.max(negBack, Math.abs(cleared.pixels[i] - negative[i]));
    }
    return {
      maxSpread, maxErr, monotone, rows, wrong,
      baseDensity: a ? a.baseDensity.map((v) => +v.toFixed(4)) : null,
      confidence: a ? a.confidence : null,
      method: a ? a.method : null,
      negBack,
    };
  })()`);
  check('scan: neutral wedge reconstructs neutral (per-channel spread)',
    scanRt.maxSpread < 0.02 && scanRt.wrong.maxSpread > 10 * Math.max(scanRt.maxSpread, 1e-4),
    `max per-channel spread ${scanRt.maxSpread.toExponential(2)} stops over 13 steps `
    + `(wrong stock: ${scanRt.wrong.maxSpread.toFixed(4)}), base D `
    + `${JSON.stringify(scanRt.baseDensity)} (${scanRt.method}, `
    + `confidence ${(scanRt.confidence * 100).toFixed(0)} %)`);
  check('scan: recovered exposure matches the scene that was exposed',
    scanRt.maxErr < 0.05 && scanRt.monotone
    && scanRt.wrong.maxErr > 5 * Math.max(scanRt.maxErr, 1e-4),
    `max error ${scanRt.maxErr.toExponential(2)} stops vs ${scanRt.wrong.maxErr.toFixed(3)} `
    + `developed as the wrong stock, monotone ${scanRt.monotone}, `
    + JSON.stringify(scanRt.rows.filter((r) => r.k % 4 === 0)));
  check('scan: clearing EditState.scan restores the untouched source',
    scanRt.negBack === 0, `max |delta| ${scanRt.negBack}`);
  // --- spotting: a placed spot removes a speck (docs/darkroom.md section 2) -
  //
  // A synthetic frame goes in through the same dev seam the scan checks use:
  // a smooth gradient with texture, plus one bright speck of dust. The spot
  // record is then patched into EditState exactly as the tool patches it, and
  // the pixels read back are the ones the GPU was handed — so this measures
  // the integration path (decode -> scan -> spots -> setSource), not the spot
  // module's own arithmetic, which web/src/spot/selftest.ts covers.
  const spotRt = await evalJs(`(async () => {
    const W = 128, H = 128;
    // Spot radius, as a fraction of the long edge. It has to comfortably clear
    // the speck: with feather 0.5 the fully-covered core is half the radius, so
    // a 4.5 px speck needs a radius above ~9 px or its outer ring is only
    // partly replaced — which is the brush behaving correctly, not a failure.
    // 0.09 * 128 = 11.5 px, core 5.8 px. This is how the tool is used.
    const R = 0.09;
    const clean = new Array(W * H * 4).fill(1);
    const at = (x, y) => 0.18 * (1 + 0.35 * Math.sin(x * 0.21) * Math.cos(y * 0.17)
      + 0.25 * (x / W));
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const p = (y * W + x) * 4;
        const v = at(x, y);
        clean[p] = v; clean[p + 1] = v * 0.98; clean[p + 2] = v * 0.94; clean[p + 3] = 1;
      }
    }
    const dusty = clean.slice();
    const cx = 0.5 * W, cy = 0.5 * H, rad = 4.5;
    let amp = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        if (d2 > rad * rad) continue;
        const p = (y * W + x) * 4;
        for (let c = 0; c < 3; c++) {
          dusty[p + c] = clean[p + c] + 0.55;   // a bright speck of dust
          amp = Math.max(amp, 0.55);
        }
      }
    }
    window.__lum.scan.set(null);
    window.__lum.patch({ spots: [] });
    window.__lum.scan.loadPixels(dusty, W, H);
    await window.__pv.frame();
    const before = window.__lum.scan.source();

    // The source patch the tool would choose, through the registered host.
    const rec = { id: 'v-spot', x: 0.5, y: 0.5, sx: 0, sy: 0, radius: R, feather: 0.5, heal: true };
    const picked = window.__lum.spots.suggest(rec);
    const gapR = picked
      ? Math.hypot((picked.sx - rec.x) * W, (picked.sy - rec.y) * H) / (R * Math.max(W, H))
      : 0;
    const spot = picked ? { ...rec, sx: picked.sx, sy: picked.sy } : rec;
    window.__lum.patch({ spots: [spot] });
    await window.__pv.frame();
    const after = window.__lum.scan.source();

    const residual = (px) => {
      let maxAbs = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if ((x - cx) * (x - cx) + (y - cy) * (y - cy) > (rad + 1) * (rad + 1)) continue;
          const p = (y * W + x) * 4;
          for (let c = 0; c < 3; c++) maxAbs = Math.max(maxAbs, Math.abs(px[p + c] - clean[p + c]));
        }
      }
      return maxAbs;
    };
    // Everything outside the repaired disc must be untouched, to the bit.
    let outside = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const dt = Math.hypot(x - cx, y - cy);
        const ds = Math.hypot(x - spot.sx * W, y - spot.sy * H);
        if (dt < R * Math.max(W, H) + 2 || ds < R * Math.max(W, H) + 2) continue;
        const p = (y * W + x) * 4;
        for (let c = 0; c < 3; c++) {
          outside = Math.max(outside, Math.abs(after.pixels[p + c] - before.pixels[p + c]));
        }
      }
    }
    window.__lum.patch({ spots: [] });
    await window.__pv.frame();
    const cleared = window.__lum.scan.source();
    let back = 0;
    for (let i = 0; i < cleared.pixels.length; i++) {
      back = Math.max(back, Math.abs(cleared.pixels[i] - dusty[i]));
    }
    return {
      amp,
      dirty: residual(before.pixels),
      healed: residual(after.pixels),
      outside, back, gapR, auto: picked !== null,
    };
  })()`);
  check('spotting: a placed spot removes the speck and touches nothing else',
    // `back` is the residual after the record is removed. It is bounded rather
    // than required to be exactly zero: the spot path takes the pixels through
    // an extra float32 round trip, and 1e-6 on scene values around 0.18 is one
    // part in a hundred thousand — an order of magnitude below the 1/65535 a
    // 16-bit export can represent, so nothing can survive into a file.
    spotRt.auto && spotRt.gapR >= 2 && spotRt.dirty > 0.5
    && spotRt.healed < 0.05 * spotRt.dirty && spotRt.outside === 0
    && spotRt.back < 1e-6,
    `speck ${spotRt.dirty.toFixed(3)} -> ${spotRt.healed.toFixed(4)} `
    + `(${(100 * spotRt.healed / spotRt.dirty).toFixed(1)} % of its amplitude left), source `
    + `chosen by correlation ${spotRt.gapR.toFixed(1)} radii away, max |delta| outside the `
    + `two discs ${spotRt.outside}, removing the record restores the frame (${spotRt.back})`);


  // --- catalogs, bundles, variants, snapshots, batch (docs/catalog.md) -----
  //
  // Runs last, on the rebooted app, because it creates and deletes catalogs
  // and moves photographs between them. Everything below drives the same
  // LibraryHooks the UI drives — window.__lum.catalog / .selection / .versions
  // are thin delegations, not a second implementation.

  const CLEAR_FILTER = `window.__lum.library.setFilter({minRating:0,flags:null,text:'',`
    + `labels:null,hasEdits:false,variantsOnly:false,offlineOnly:false})`;
  await evalJs(`(${CLEAR_FILTER}, true)`);
  await evalJs(`(window.__lum.library.setSort('addedAt', false), true)`);
  await evalJs(`(window.__lum.library.setView('library'), true)`);
  await sleep(500);

  const catA = await evalJs(`window.__lum.catalog.activeId()`);
  const baseIds = await evalJs(`window.__lum.library.list().map((e) => e.id)`);

  // 1. a second catalog, and the switch scoping the library to it.
  await evalJs(`window.__lum.catalog.create('Iceland 2026')`);
  await sleep(300);
  const catsAfterCreate = await evalJs(
    `window.__lum.catalog.list().map((c) => ({ id: c.id, name: c.name, n: c.photoCount }))`);
  const catB = (catsAfterCreate.find((c) => c.name === 'Iceland 2026') ?? {}).id;
  await evalJs(`window.__lum.catalog.setActive(${JSON.stringify(catB)})`);
  await sleep(400);
  const emptyView = await evalJs(`({
    list: window.__lum.library.list().length,
    active: window.__lum.catalog.activeId(),
    switcher: (document.querySelector('.lui-catsw-name') || {}).textContent || '',
    count: (document.querySelector('.lui-catsw-count') || {}).textContent || '',
  })`);
  check('catalog: a second catalog switches instantly and scopes the library',
    catsAfterCreate.length === 2 && emptyView.list === 0 && emptyView.active === catB
    && emptyView.switcher === 'Iceland 2026',
    `${catsAfterCreate.length} catalogs, active "${emptyView.switcher}" `
    + `${emptyView.count}, ${emptyView.list} photos listed`);

  // 2. moving a photograph between catalogs.
  const movedId = baseIds[0];
  await evalJs(`window.__lum.catalog.setActive(${JSON.stringify(catA)})`);
  await sleep(300);
  await evalJs(`window.__lum.catalog.move([${JSON.stringify(movedId)}], ${JSON.stringify(catB)}, false)`);
  await sleep(400);
  const afterMoveA = await evalJs(`window.__lum.library.list().map((e) => e.id)`);
  await evalJs(`window.__lum.catalog.setActive(${JSON.stringify(catB)})`);
  await sleep(400);
  const afterMoveB = await evalJs(`window.__lum.library.list().map((e) => e.id)`);
  check('catalog: move relocates a photo and both catalogs scope correctly',
    !afterMoveA.includes(movedId) && afterMoveA.length === baseIds.length - 1
    && afterMoveB.length === 1 && afterMoveB[0] === movedId,
    `${baseIds.length} -> ${afterMoveA.length} in source, ${afterMoveB.length} in target`);

  // 3. edits + rating on the moved photo, then a bundle WITHOUT originals
  //    re-imported as a third catalog: everything but the pixels survives.
  await evalJs(`window.__lum.library.openPhoto(${JSON.stringify(movedId)})`);
  await sleep(600);
  await evalJs(`(window.__lum.patch({ exposureEv: 1.75, contrast: 22 }), true)`);
  await evalJs(`(window.__lum.library.rate(${JSON.stringify(movedId)}, 4), true)`);
  await sleep(400);
  const preExport = await evalJs(`(() => {
    const s = window.__lum.getState();
    const e = window.__lum.library.list().find((x) => x.id === ${JSON.stringify(movedId)});
    return { open: window.__lum.library.currentId() === ${JSON.stringify(movedId)},
      liveEv: s.exposureEv, liveContrast: s.contrast,
      storedEv: e && e.editState ? e.editState.exposureEv : null,
      offline: e ? e.offline : null };
  })()`);
  const bundleB64 = await evalJs(
    `window.__lum.catalog.exportBundleBase64(${JSON.stringify(catB)}, `
    + `{ includeOriginals: false, photoIds: null })`);
  const imported = await evalJs(
    `window.__lum.catalog.importBundleBase64(${JSON.stringify(bundleB64)})`);
  await evalJs(`window.__lum.catalog.setActive(${JSON.stringify(imported.catalogId)})`);
  await sleep(500);
  const restoredRows = await evalJs(`window.__lum.library.list().map((e) => ({
    name: e.name, rating: e.rating, offline: e.offline,
    ev: e.editState ? e.editState.exposureEv : null,
    contrast: e.editState ? e.editState.contrast : null,
  }))`);
  const r0 = restoredRows[0] ?? {};
  check('bundle: export without originals re-imports edits, ratings and offline flags',
    imported.photos === 1 && imported.offline === 1 && restoredRows.length === 1
    && r0.rating === 4 && r0.offline === true
    && Math.abs(r0.ev - 1.75) < 1e-6 && r0.contrast === 22,
    `${Math.round(bundleB64.length * 0.75)} B bundle -> ${imported.photos} photo(s), `
    + `${imported.offline} offline, rating ${r0.rating}, ${r0.ev} EV, contrast ${r0.contrast}`
    + ` [source: ${JSON.stringify(preExport)}]`);
  let thumbAlive = { cards: 0, shown: 0, offlineBadge: 0 };
  for (let i = 0; i < 20; i++) {
    thumbAlive = await evalJs(`(() => {
      const imgs = [...document.querySelectorAll('.lui-card-img')];
      return {
        cards: document.querySelectorAll('.lui-card').length,
        shown: imgs.filter((c) => c.naturalWidth > 0).length,
        offlineBadge: document.querySelectorAll('.lui-card.lui-offline').length,
      };
    })()`);
    if (thumbAlive.cards === 1 && thumbAlive.shown === 1) break;
    await sleep(250);
  }
  check('bundle: the offline import keeps its thumbnail and says the source is missing',
    thumbAlive.cards === 1 && thumbAlive.shown === 1 && thumbAlive.offlineBadge === 1,
    `${thumbAlive.shown}/${thumbAlive.cards} cards with pixels, `
    + `${thumbAlive.offlineBadge} offline badge(s)`);

  // 4. a variant: a second develop state over the same source file.
  await evalJs(`window.__lum.catalog.setActive(${JSON.stringify(catA)})`);
  await sleep(400);
  const parentId = (await evalJs(`window.__lum.library.list().map((e) => e.id)`))[0];
  await evalJs(`window.__lum.library.openPhoto(${JSON.stringify(parentId)})`);
  await sleep(800);
  await evalJs(`(window.__lum.patch({ exposureEv: 0.5 }), true)`);
  await sleep(1100); // debounced write-back of the parent's state
  await evalJs(`window.__lum.versions.createVariant(${JSON.stringify(parentId)}, false)`);
  await sleep(1000);
  const variantId = await evalJs(`window.__lum.library.currentId()`);
  await evalJs(`(window.__lum.patch({ exposureEv: -1.25 }), true)`);
  await sleep(1100);
  const family = await evalJs(`(() => {
    const byId = new Map(window.__lum.library.list().map((e) => [e.id, e]));
    const p = byId.get(${JSON.stringify(parentId)});
    const v = byId.get(window.__lum.library.currentId());
    const val = (e) => (e && e.editState ? e.editState.exposureEv : null);
    return {
      parentEv: val(p), variantEv: val(v),
      sameName: !!p && !!v && p.name === v.name,
      sameDims: !!p && !!v && p.width === v.width && p.height === v.height,
      variantOf: v ? v.variantOf : null,
    };
  })()`);
  const variantOpens = await evalJs(`(async () => {
    await window.__lum.library.openPhoto(${JSON.stringify(variantId)});
    return window.__lum_ready === true;
  })()`);
  check('variants: a variant is an independent edit state over the same file',
    family.variantOf === parentId && family.sameName && family.sameDims
    && Math.abs(family.parentEv - 0.5) < 1e-6 && Math.abs(family.variantEv + 1.25) < 1e-6
    && variantOpens,
    `parent ${family.parentEv} EV, variant ${family.variantEv} EV, `
    + `same file ${family.sameName}, opens ${variantOpens}`);

  // 5. snapshots inside one photograph.
  await evalJs(`(window.__lum.patch({ exposureEv: 0.9, contrast: 30 }), true)`);
  await sleep(200);
  await evalJs(`window.__lum.versions.saveSnapshot('Warm print')`);
  await sleep(400);
  await evalJs(`(window.__lum.patch({ exposureEv: -2, contrast: -40 }), true)`);
  await sleep(200);
  const snaps = await evalJs(
    `window.__lum.versions.snapshots().map((s) => ({ id: s.id, name: s.name, ev: s.state.exposureEv }))`);
  await evalJs(`(window.__lum.versions.applySnapshot(${JSON.stringify((snaps[0] ?? {}).id)}), true)`);
  await sleep(300);
  const afterSnap = await evalJs(`(() => {
    const s = window.__lum.getState();
    return { ev: s.exposureEv, contrast: s.contrast };
  })()`);
  check('snapshots: a named state is saved inside the photo and applied back',
    snaps.length === 1 && snaps[0].name === 'Warm print'
    && Math.abs(snaps[0].ev - 0.9) < 1e-6
    && Math.abs(afterSnap.ev - 0.9) < 1e-6 && afterSnap.contrast === 30,
    `${snaps.length} snapshot(s); restored ${afterSnap.ev} EV / ${afterSnap.contrast} contrast`);

  // 6. multi-select in the real grid, then a batch rate through the hook the
  //    selection toolbar calls.
  await evalJs(`(window.__lum.library.setView('library'), true)`);
  await sleep(500);
  const multi = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('.lui-card')];
    if (cards.length < 3) return { cards: cards.length };
    const click = (el, mods) => el.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, ...mods }));
    click(cards[0], {});
    click(cards[2], { shiftKey: true });
    return {
      cards: cards.length,
      selected: document.querySelectorAll('.lui-card.lui-selected').length,
      bar: !!document.querySelector('.lui-selbar'),
      barShown: !!document.querySelector('.lui-selbar')
        && document.querySelector('.lui-selbar').offsetHeight > 0,
      ids: window.__lum.selection.get(),
    };
  })()`);
  await evalJs(`(window.__lum.selection.rate(window.__lum.selection.get(), 3), true)`);
  await sleep(600);
  const rated = await evalJs(`(() => {
    const sel = new Set(window.__lum.selection.get());
    const list = window.__lum.library.list();
    return {
      inSel: list.filter((e) => sel.has(e.id) && e.rating === 3).length,
      outSel: list.filter((e) => !sel.has(e.id) && e.rating === 3).length,
      total: list.length,
    };
  })()`);
  check('batch: shift-range multi-select rates exactly the selection',
    multi.selected === 3 && multi.ids.length === 3 && multi.barShown
    && rated.inSel === 3 && rated.outSel === 0,
    `${multi.selected} cards selected of ${multi.cards}, toolbar shown ${multi.barShown}, `
    + `${rated.inSel} rated in selection, ${rated.outSel} outside`);

  await screenshot('09-library-selection.png');

  // 6a. the catalog manager: opened from the top-bar switcher, closed by the
  //     shell's Escape routing (ui/index.ts defers to switcher.handleEscape).
  const manager = await evalJs(`(() => {
    document.querySelector('.lui-catsw-btn').click();
    const menuRows = document.querySelectorAll('.lui-catsw-list .lui-catsw-item').length;
    const manage = [...document.querySelectorAll('.lui-catsw-menu button')]
      .find((b) => /manage/i.test(b.textContent || ''));
    if (manage) manage.click();
    const mgr = document.querySelector('.lui-catmgr-backdrop');
    return { menuRows, open: !!mgr && mgr.style.display !== 'none',
      rows: document.querySelectorAll('.lui-catmgr-rows .lui-catmgr-row').length,
      storage: !!document.querySelector('.lui-catmgr-storage') };
  })()`);
  await sleep(400);
  await screenshot('10-catalog-manager.png');
  await evalJs(`(window.dispatchEvent(new KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true })), true)`);
  await sleep(250);
  const managerClosed = await evalJs(
    `document.querySelector('.lui-catmgr-backdrop').style.display === 'none'`);
  const catCount = await evalJs(`window.__lum.catalog.list().length`);
  check('catalog manager: opens from the switcher, lists every catalog, Escape closes it',
    manager.open && manager.menuRows === catCount && manager.rows === catCount
    && manager.storage && managerClosed,
    `${manager.menuRows} menu rows / ${manager.rows} manager rows for ${catCount} catalogs, `
    + `storage panel ${manager.storage}, closed by Escape ${managerClosed}`);

  // 6b. copy / paste settings honouring the scope: a paste must not carry a
  //     crop the photographer did not ask for (docs/catalog.md section 4).
  const pasteIds = await evalJs(`window.__lum.library.list().map((e) => e.id)`);
  await evalJs(`window.__lum.library.openPhoto(${JSON.stringify(pasteIds[0])})`);
  await sleep(600);
  await evalJs(`(window.__lum.patch({ exposureEv: -0.8, saturation: 44,
    crop: { x: 0.2, y: 0.2, w: 0.5, h: 0.5 } }), true)`);
  await sleep(200);
  await evalJs(`(window.__lum.selection.copySettings(), true)`);
  const targetId = pasteIds[1];
  await evalJs(`window.__lum.selection.pasteSettings([${JSON.stringify(targetId)}], `
    + `{ tone: true, color: false, film: false, optics: false, geometry: false })`);
  await sleep(500);
  const pasted = await evalJs(`(() => {
    const e = window.__lum.library.list().find((x) => x.id === ${JSON.stringify(targetId)});
    const s = e && e.editState;
    return s ? { ev: s.exposureEv, sat: s.saturation, crop: s.crop } : null;
  })()`);
  check('paste settings: the scope is honoured, geometry never travels by default',
    !!pasted && Math.abs(pasted.ev + 0.8) < 1e-6 && pasted.sat === 0 && pasted.crop === null,
    `pasted ${pasted ? pasted.ev : 'nothing'} EV, saturation ${pasted ? pasted.sat : '-'} `
    + `(out of scope), crop ${JSON.stringify(pasted ? pasted.crop : null)}`);

  // 6c. batch export: one complete file per photograph, named through the
  //     tokens, and a cancel that stops cleanly between photographs.
  const batchIds = pasteIds.slice(0, 3);
  const batchOut = await evalJs(`window.__lum.selection.batchExportBlobs(
    ${JSON.stringify(batchIds)},
    { format: 'jpeg', quality: 88, maxDim: 1024, border: null, filenameBase: '{n}-{name}-{stock}' })`);
  const batchCancelled = await evalJs(`window.__lum.selection.batchExportBlobs(
    ${JSON.stringify(batchIds)},
    { format: 'jpeg', quality: 88, maxDim: 512, border: null, filenameBase: '{name}' }, 1)`);
  check('batch export: one complete file per photo, tokens resolved, cancel stops between photos',
    batchOut.length === 3 && batchOut.every((f) => f.size > 5000 && f.type === 'image/jpeg')
    && batchOut.every((f, i) => f.name.startsWith(`${i + 1}-`) && f.name.endsWith('.jpg'))
    && new Set(batchOut.map((f) => f.name)).size === 3
    && batchCancelled.length === 1,
    `${batchOut.map((f) => `${f.name} ${f.size}B`).join(', ')}; `
    + `cancel after 1 produced ${batchCancelled.length} file(s)`);

  // 7. the darkroom proof sheet: a real render of the selection onto one
  //    image, decoded back and measured.
  const sheet = await evalJs(`(async () => {
    const ids = window.__lum.library.list().slice(0, 4).map((e) => e.id);
    const opts = { columns: 2, rows: 2, sheetLongEdge: 1200, showFilenames: true,
      showFrameNumbers: true, background: '#f2f0ec', format: 'jpeg',
      filenameBase: 'proof' };
    const r = await window.__lum.contactSheetBlob(ids, opts);
    const img = new Image();
    img.src = r.dataUrl;
    await img.decode();
    // Downscale into a small canvas and count how much of the sheet is not
    // the paper colour: a sheet of empty cells would be ~all background.
    const cv = document.createElement('canvas');
    cv.width = 120; cv.height = Math.max(1, Math.round(120 * img.naturalHeight / img.naturalWidth));
    const cx = cv.getContext('2d');
    cx.drawImage(img, 0, 0, cv.width, cv.height);
    const d = cx.getImageData(0, 0, cv.width, cv.height).data;
    let ink = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (Math.abs(d[i] - 242) + Math.abs(d[i + 1] - 240) + Math.abs(d[i + 2] - 236) > 30) ink += 1;
    }
    return { frames: ids.length, w: img.naturalWidth, h: img.naturalHeight,
      expW: r.width, expH: r.height, bytes: Math.round(r.dataUrl.length * 0.75),
      inkPct: (100 * ink) / (cv.width * cv.height) };
  })()`);
  check('contact sheet: the selection renders onto one decodable sheet',
    sheet.w === sheet.expW && sheet.h === sheet.expH
    && sheet.w === 1200 && sheet.h === 982 && sheet.bytes > 20000
    && sheet.inkPct > 40,
    `${sheet.frames} frames -> ${sheet.w}x${sheet.h} (expected 1200x982), `
    + `${sheet.bytes} B jpeg, ${sheet.inkPct.toFixed(0)}% of the sheet is image`);

  // 8. styles live in the catalog database, not localStorage.
  const styleState = await evalJs(`(() => {
    const before = window.__lum.styles.list().length;
    window.__lum.styles.save('Verify style');
    return { before, after: window.__lum.styles.list().length,
      json: window.__lum.styles.exportJson().length };
  })()`);
  await sleep(400);
  const styleReload = await evalJs(`(async () => {
    const list = window.__lum.styles.list();
    const mine = list.filter((p) => p.name === 'Verify style');
    return { total: list.length, mine: mine.length,
      ls: Object.keys(window.localStorage).filter(
        (k) => k.startsWith('lumiere.presets') || k.startsWith('photolab.presets')) };
  })()`);
  check('styles: a saved style lands in the catalog database, not localStorage',
    styleState.after === styleState.before + 1 && styleReload.mine === 1
    && styleReload.ls.length === 0,
    `${styleState.before} -> ${styleState.after} styles, `
    + `localStorage preset keys: ${JSON.stringify(styleReload.ls)}`);

  await screenshot('09-catalog-library.png');
  // Back to develop: the disclosure checks below measure panel rows, which
  // only have a layout while the stage is on screen.
  await evalJs(`(window.__lum.library.setView('develop'), true)`);
  await evalJs('window.__pv.settle(400)');

  // --- 9. cull mode, through the shipped shell (docs/product.md finding 3) --
  // The claim is a full-screen keyboard view whose photo-to-photo switch comes
  // straight off the embedded-preview thumbnail rather than a develop render.
  // This exercises the app's own path: F from develop enters it, the arrows
  // move the cursor, a typed rating lands in the catalog, and Escape returns
  // to the view it was entered from. The switch is timed here as well, so the
  // published < 100 ms number is a property of the shipped shell and not only
  // of the benchmark's own mount.
  const cullIds = await evalJs(`window.__lum.library.list().map((e) => e.id)`);
  await evalJs(`window.__lum.library.openPhoto(${JSON.stringify(cullIds[0])})`);
  await evalJs('window.__pv.settle(500)');
  const devStages = await evalJs('window.__lum.library.openStats()');
  await evalJs(`(window.dispatchEvent(new KeyboardEvent('keydown',
    { key: 'f', bubbles: true })), true)`);
  await sleep(700);
  const cullOn = await evalJs(`(() => {
    const root = document.querySelector('.lcull-root');
    const img = document.querySelector('.lcull-pane-a .lcull-img');
    const body = document.querySelector('.lui-body');
    const q = (s) => { const e = document.querySelector(s); return e ? e.textContent : ''; };
    return {
      view: window.__lum.library.view(),
      visible: !!root && root.style.display !== 'none' && root.offsetHeight > 200,
      stageHidden: !!body && getComputedStyle(body).display === 'none',
      name: q('.lcull-name'), counter: q('.lcull-counter'),
      pixels: !!img && img.complete && img.naturalWidth > 0,
      dims: img ? img.naturalWidth + 'x' + img.naturalHeight : 'none',
      keys: document.querySelectorAll('.lcull-hint .lcull-key').length,
    };
  })()`);
  // Timed switches: alternate right/left so the cursor always moves (move()
  // clamps at the ends), and wait for the NEW frame to be decoded, not merely
  // for the keypress to return.
  const cullSwitch = await evalJs(`(async () => {
    const img = document.querySelector('.lcull-pane-a .lcull-img');
    const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
    const step = async (key) => {
      const src0 = img.currentSrc || img.src;
      const t0 = performance.now();
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      for (let i = 0; i < 300; i++) {
        const src = img.currentSrc || img.src;
        if (src !== src0 && img.complete && img.naturalWidth > 0) {
          // The bitmap is ready; charge the compositing frame that puts it on
          // screen, so this is "pixels visible", not "src assigned".
          await raf();
          return performance.now() - t0;
        }
        await raf();
      }
      return -1;
    };
    const ms = [];
    for (let i = 0; i < 8; i++) ms.push(await step(i % 2 === 0 ? 'ArrowRight' : 'ArrowLeft'));
    return { ms, name: document.querySelector('.lcull-name').textContent };
  })()`);
  const cullMs = [...cullSwitch.ms].sort((a, b) => a - b);
  const cullMedian = cullMs.length ? cullMs[Math.floor(cullMs.length / 2)] : -1;
  // Rate the frame under the cursor from the keyboard, then read it back out
  // of the catalog: cull mode is only useful if what it types is persisted.
  const cullCursorName = cullSwitch.name;
  await evalJs(`(window.dispatchEvent(new KeyboardEvent('keydown',
    { key: '2', bubbles: true })), true)`);
  await sleep(500);
  const cullRated = await evalJs(`(() => {
    const e = window.__lum.library.list().find(
      (x) => x.name === ${JSON.stringify(cullCursorName)});
    return e ? e.rating : null;
  })()`);
  await evalJs(`(window.dispatchEvent(new KeyboardEvent('keydown',
    { key: 'Escape', bubbles: true })), true)`);
  await sleep(500);
  const cullBack = await evalJs(`(() => ({
    view: window.__lum.library.view(),
    hidden: document.querySelector('.lcull-root').style.display === 'none',
  }))()`);
  check('cull: F enters a full-screen view, the arrows move, a typed rating persists, '
    + 'Escape returns to develop',
    cullOn.view === 'cull' && cullOn.visible && cullOn.stageHidden && cullOn.pixels
    && cullOn.keys >= 6 && cullSwitch.ms.every((m) => m >= 0)
    && cullRated === 2 && cullBack.view === 'develop' && cullBack.hidden,
    `frame ${cullOn.dims} "${cullOn.name}" ${cullOn.counter}; 8 switches all decoded; `
    + `rating typed in cull read back as ${cullRated}; Escape -> ${cullBack.view}`);
  check('cull: photo-to-photo off the embedded preview stays inside the 100 ms budget',
    cullMedian >= 0 && cullMedian < 100,
    `median ${cullMedian.toFixed(1)} ms over 8 switches, keypress -> decoded frame `
    + `composited (${cullMs.map((m) => m.toFixed(0)).join('/')} ms), budget 100 ms; the same app's `
    + `develop switch decodes the RAW: ${devStages
      ? `${devStages.totalMs.toFixed(0)} ms for ${devStages.name} `
        + `(bytes ${devStages.bytesMs.toFixed(0)}, decode ${devStages.decodeMs.toFixed(0)}, `
        + `preview ${devStages.previewMs.toFixed(0)}, upload ${devStages.uploadMs.toFixed(0)})`
      : 'no stage data'}`);

  // --- 17. sidecars: lose the catalog, get it back from the folder ---------
  // docs/product.md finding 1, end to end through the shipped store: develop a
  // photograph, let the debounced writer put a sidecar next to it, delete the
  // catalog outright, then rebuild from the folder alone and check the work
  // came back. The DIRECTORY is the one synthetic part (headless Chrome has no
  // directory picker); the format, the conflict rule, the rebuild and the
  // catalog underneath are the shipped code.
  const MK_CATALOG = `window.__lum_mkCatalog = async (name) => {
    await window.__lum.catalog.create(name);
    const c = window.__lum.catalog.list().find((x) => x.name === name);
    await window.__lum.catalog.setActive(c.id);
    return c.id;
  }`;
  await evalJs(`(${MK_CATALOG}, true)`);
  const sidecar = await evalJs(`(async () => {
    const before = window.__lum.catalog.activeId();
    const cid = await window.__lum_mkCatalog('sidecar rebuild');
    const empty = window.__lum.library.list().length;
    // The folder has to hold the source file itself: a sidecar is never
    // scattered next to a file that is not there. Its CONTENT is a stand-in
    // (the harness cannot put 25 MB of CR2 into an in-memory handle); the
    // name is what pairs it with the catalog entry and with its sidecar.
    await window.__lum.sidecar.useMemoryDir(
      { '${PRIMARY}': 'stand-in for the source file' });
    await window.__lum.sidecar.setMode('always');
    await window.__lum.importUrl('/samples/${PRIMARY}');
    const list = window.__lum.library.list();
    const photo = list.find((e) => e.name === '${PRIMARY}');
    await window.__lum.library.openPhoto(photo.id);
    window.__lum.patch({ exposureEv: 1.25, contrast: 22,
      detail: { ...window.__lum.getState().detail, captureAmount: 55, printLongEdgeMm: 420 },
      watermark: { ...window.__lum.getState().watermark, enabled: true, text: 'studio' } });
    window.__lum.library.rate(photo.id, 4);
    await new Promise((r) => setTimeout(r, 300));
    await window.__lum.sidecar.flush();
    const files = window.__lum.sidecar.files();
    const names = Object.keys(files);
    const sidecarName = names.find((n) => n.endsWith('.lumiere.json'));
    const doc = sidecarName ? JSON.parse(files[sidecarName]) : null;
    // Now lose the catalog completely and keep only the folder.
    await window.__lum.catalog.setActive(before);
    await window.__lum.catalog.remove(cid);
    await window.__lum_mkCatalog('rebuilt from the folder');
    await window.__lum.sidecar.useMemoryDir(files);
    const report = await window.__lum.sidecar.rebuildFromMemoryDir();
    const back = window.__lum.library.list();
    const one = back.length === 1 ? back[0] : null;
    const st = one ? one.editState : null;
    return {
      empty,
      names, format: doc && doc.format, formatVersion: doc && doc.formatVersion,
      records: doc && doc.photos ? doc.photos.length : -1,
      report, restored: back.length,
      rating: one ? one.rating : -1,
      ev: st ? st.exposureEv : null, contrast: st ? st.contrast : null,
      capture: st && st.detail ? st.detail.captureAmount : null,
      printMm: st && st.detail ? st.detail.printLongEdgeMm : null,
      mark: st && st.watermark ? st.watermark.text : null,
    };
  })()`);
  check('sidecar: a develop state written beside the RAW survives deleting the catalog',
    sidecar.empty === 0 && sidecar.names.length === 2
    && sidecar.names.includes(`${PRIMARY}.lumiere.json`)
    && sidecar.format === 'lumiere-sidecar' && sidecar.formatVersion === 1
    && sidecar.records === 1
    && sidecar.report && sidecar.report.sourcesFound === 1
    && sidecar.report.photosAdded === 1 && sidecar.report.sidecarsFound === 1
    && sidecar.report.conflicts === 0 && sidecar.report.repairs === 0
    && sidecar.restored === 1 && sidecar.rating === 4
    && Math.abs(sidecar.ev - 1.25) < 1e-6 && sidecar.contrast === 22
    && sidecar.capture === 55 && sidecar.printMm === 420 && sidecar.mark === 'studio',
    `wrote ${JSON.stringify(sidecar.names)}; rebuild found ${sidecar.report.sourcesFound} `
    + `source, added ${sidecar.report.photosAdded}, read ${sidecar.report.sidecarsFound} `
    + `sidecar, ${sidecar.report.conflicts} conflicts, ${sidecar.report.repairs} repairs; `
    + `restored ${sidecar.ev} EV / contrast ${sidecar.contrast} / capture sharpening `
    + `${sidecar.capture} / print ${sidecar.printMm} mm / watermark "${sidecar.mark}" / `
    + `${sidecar.rating} stars`);

  // A second pass over the same folder must be a no-op, not a duplicate: the
  // conflict rule's "identical content is not a conflict" clause.
  const sidecarAgain = await evalJs(`(async () => {
    const r = await window.__lum.sidecar.rebuildFromMemoryDir();
    return { r, count: window.__lum.library.list().length };
  })()`);
  check('sidecar: rebuilding the same folder again adds nothing and conflicts with nothing',
    sidecarAgain.r.photosAdded === 0 && sidecarAgain.r.conflicts === 0
    && sidecarAgain.count === 1,
    `${sidecarAgain.r.photosAdded} added, ${sidecarAgain.r.photosUpdated} updated, `
    + `${sidecarAgain.r.conflicts} conflicts, ${sidecarAgain.count} photograph in the catalog`);

  // --- 18. a smart album is a filter you can keep --------------------------
  const album = await evalJs(`(async () => {
    await window.__lum_mkCatalog('smart albums');
    const mk = async (name, rating, flag) => {
      await window.__lum.importUrl('/samples/' + name);
      const e = window.__lum.library.list().find((x) => x.name === name);
      window.__lum.library.rate(e.id, rating);
      window.__lum.library.setFlag(e.id, flag);
      return e.id;
    };
    const a = await mk('${PRIMARY}', 5, 'pick');
    const b = await mk('nikon-d7200.nef', 2, 'none');
    await new Promise((r) => setTimeout(r, 250));
    window.__lum.library.setFilter({ minRating: 4, flags: ['pick'] });
    window.__lum.library.setSort('rating', true);
    await new Promise((r) => setTimeout(r, 250));
    const filtered = window.__lum.library.list().map((e) => e.name);
    const saved = await window.__lum.albums.save('Keepers');
    // Move the view somewhere else, then let the album put it back.
    window.__lum.library.setFilter({ minRating: 0, flags: null });
    window.__lum.library.setSort('name', false);
    await new Promise((r) => setTimeout(r, 250));
    const wide = window.__lum.library.list().map((e) => e.name);
    await window.__lum.albums.activate(saved.id);
    await new Promise((r) => setTimeout(r, 300));
    const back = window.__lum.library.list().map((e) => e.name);
    const sort = window.__lum.library.list().length;
    const listed = window.__lum.albums.list().map((x) => x.name);
    return { filtered, wide, back, listed, saved: { name: saved.name,
      minRating: saved.filter.minRating, flags: saved.filter.flags,
      sort: saved.sort, desc: saved.desc }, sort, a, b };
  })()`);
  check('library: a smart album stores a filter and puts the view back on it',
    album.filtered.length === 1 && album.filtered[0] === PRIMARY
    && album.wide.length === 2 && album.back.length === 1 && album.back[0] === PRIMARY
    && album.saved.minRating === 4 && album.saved.sort === 'rating' && album.saved.desc === true
    && album.listed.includes('Keepers'),
    `filter selected ${JSON.stringify(album.filtered)} of ${album.wide.length}; saved as `
    + `"${album.saved.name}" (>=${album.saved.minRating} stars, ${JSON.stringify(album.saved.flags)}, `
    + `sorted by ${album.saved.sort}); activating it returned ${JSON.stringify(album.back)}`);

  // --- 19. ten thousand photographs in the grid ----------------------------
  // docs/product.md finding 2: the library has to stay a library at catalog
  // scale. The grid renders the rows the scroller shows and recycles the rest,
  // so the DOM stays small and the object URLs stay few no matter how many
  // photographs the catalog holds.
  const bigSeed = await evalJs(`(async () => {
    await window.__lum_mkCatalog('ten thousand');
    window.__lum.library.setFilter({ minRating: 0, flags: null, text: '',
      labels: null, hasEdits: false, variantsOnly: false, offlineOnly: false });
    const t0 = performance.now();
    const n = await window.__lum.library.seed(10000);
    return { n, ms: performance.now() - t0 };
  })()`);
  await evalJs(`(window.__lum.library.setView('library'), true)`);
  await evalJs('window.__pv.settle(1200)');
  const grid = await evalJs(`(() => {
    const scroller = document.querySelector('.lui-lib-scroll') ?? document.querySelector('.lui-lib-grid')?.parentElement;
    const g = document.querySelector('.lui-lib-grid');
    const count = (el) => (el ? el.querySelectorAll('*').length : -1);
    return {
      entries: window.__lum.library.list().length,
      cards: g ? g.querySelectorAll('.lui-card').length : -1,
      nodes: count(scroller),
      blobs: document.querySelectorAll('.lui-card-img[src^="blob:"]').length,
      page: document.querySelectorAll('*').length,
    };
  })()`);
  check('library: a 10 000-photograph catalog renders as a windowed grid '
    + '(fewer than 3 000 DOM nodes, fewer than 120 live thumbnails)',
    bigSeed.n === 10000 && grid.entries >= 10000 && grid.cards > 0 && grid.cards < 120
    && grid.nodes > 0 && grid.nodes < 3000 && grid.blobs < 120,
    `${grid.entries} entries -> ${grid.cards} cards, ${grid.nodes} DOM nodes in the grid `
    + `scroller, ${grid.blobs} live thumbnail object URLs (${grid.page} nodes in the page); `
    + `seeding took ${bigSeed.ms.toFixed(0)} ms`);
  await screenshot('19-grid-10k.png');

  // Scrolling has to keep the window bounded rather than accumulate.
  const scrolled = await evalJs(`(async () => {
    const s = document.querySelector('.lui-lib-scroll')
      ?? document.querySelector('.lui-lib-grid').parentElement;
    let peak = 0;
    for (let i = 1; i <= 12; i++) {
      s.scrollTop = s.scrollHeight * (i / 14);
      s.dispatchEvent(new Event('scroll'));
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 40)));
      peak = Math.max(peak, document.querySelectorAll('.lui-card').length);
    }
    return { peak, blobs: document.querySelectorAll('.lui-card-img[src^="blob:"]').length,
      top: s.scrollTop };
  })()`);
  check('library: scrolling that grid recycles its cards instead of accumulating them',
    scrolled.peak > 0 && scrolled.peak < 160 && scrolled.blobs < 160,
    `peak ${scrolled.peak} cards and ${scrolled.blobs} live thumbnails after scrolling to `
    + `${scrolled.top.toFixed(0)} px`);

  // Leave the harness on a normal catalog again.
  await evalJs(`(async () => {
    const list = window.__lum.catalog.list();
    const first = list[0];
    if (first) await window.__lum.catalog.setActive(first.id);
    window.__lum.library.setView('develop');
    return true;
  })()`);
  await evalJs('window.__pv.settle(500)');

  // --- progressive disclosure (docs/product.md finding 5) ------------------
  // Basic hides the less-used controls of a section behind "More" without
  // removing them, and the choice is remembered per section across a reload.
  const uxBasic = await evalJs(`(() => {
    const panel = document.querySelector('.lui-panel-scroll');
    const rows = [...panel.querySelectorAll('.lui-slider, .lui-field')];
    const shown = rows.filter((r) => r.offsetHeight > 0).length;
    const folds = [...panel.querySelectorAll('.lui-more')];
    return { total: rows.length, shown, folds: folds.length,
      expanded: folds.filter((f) => f.getAttribute('aria-expanded') === 'true').length };
  })()`);
  await evalJs(`(() => {
    for (const f of document.querySelectorAll('.lui-section.lui-closed .lui-section-head')) {
      f.click(); // open every section so visibility measures the fold, not the accordion
    }
    return true;
  })()`);
  await evalJs('window.__pv.settle(250)');
  const uxOpened = await evalJs(`(() => {
    const panel = document.querySelector('.lui-panel-scroll');
    const rows = [...panel.querySelectorAll('.lui-slider, .lui-field')];
    return { total: rows.length, shown: rows.filter((r) => r.offsetHeight > 0).length };
  })()`);
  await evalJs(`(() => {
    for (const f of document.querySelectorAll('.lui-more')) f.click();
    return true;
  })()`);
  await evalJs('window.__pv.settle(250)');
  const uxFull = await evalJs(`(() => {
    const panel = document.querySelector('.lui-panel-scroll');
    const rows = [...panel.querySelectorAll('.lui-slider, .lui-field')];
    const folds = [...panel.querySelectorAll('.lui-more')];
    return { total: rows.length, shown: rows.filter((r) => r.offsetHeight > 0).length,
      expanded: folds.filter((f) => f.getAttribute('aria-expanded') === 'true').length,
      pref: window.localStorage.getItem('lumiere.ui.disclosure.v1') };
  })()`);
  check('ux: Basic/Full changes the visible control count without removing controls',
    uxFull.shown > uxOpened.shown && uxFull.total === uxOpened.total
    && uxBasic.folds > 0 && uxFull.expanded === uxBasic.folds,
    `${uxOpened.shown} -> ${uxFull.shown} of ${uxFull.total} rows visible across `
    + `${uxBasic.folds} folds (started with ${uxBasic.expanded} expanded)`);

  await evalJs(`(window.__lum_ready = false, true)`);
  await send('Page.navigate', { url: APP_URL });
  let rebooted = false;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      if (await evalJs(`typeof window.__lum === 'object' && window.__lum !== null`)) {
        rebooted = true;
        break;
      }
    } catch { /* navigation in flight */ }
  }
  await evalJs(`(window.__lum.library.setView('develop'), true)`);
  await sleep(400);
  const uxReload = await evalJs(`(() => {
    const panel = document.querySelector('.lui-panel-scroll');
    const rows = [...panel.querySelectorAll('.lui-slider, .lui-field')];
    const folds = [...panel.querySelectorAll('.lui-more')];
    for (const s of document.querySelectorAll('.lui-section.lui-closed .lui-section-head')) s.click();
    return { total: rows.length, folds: folds.length,
      expanded: folds.filter((f) => f.getAttribute('aria-expanded') === 'true').length,
      basicSections: document.querySelectorAll('.lui-section.lui-basic').length };
  })()`);
  check('ux: the Basic/Full preference survives a reload',
    rebooted && uxReload.folds === uxBasic.folds
    && uxReload.expanded === uxBasic.folds && uxReload.basicSections === 0,
    `${uxReload.expanded}/${uxReload.folds} folds still expanded, `
    + `${uxReload.basicSections} sections still in Basic`);

  // --- v1 -> v2 migration, on a second origin so it faces a fresh database --
  const server2 = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (urlPath === '/seed.html') {
      const body = '<!doctype html><meta charset="utf-8"><title>seed</title>'
        + '<link rel="icon" href="data:,"><p>seed</p>';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
    const file = path.normalize(path.join(DIST, rel));
    if (!file.startsWith(DIST + path.sep)) { res.writeHead(403); res.end(); return; }
    let st;
    try { st = statSync(file); } catch { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': st.size,
      'cache-control': 'no-store',
    });
    createReadStream(file).pipe(res);
  });
  await new Promise((r) => server2.listen(0, '127.0.0.1', r));
  const MIG_URL = `http://127.0.0.1:${server2.address().port}/`;

  await send('Page.navigate', { url: `${MIG_URL}seed.html` });
  await sleep(600);
  // Write a v0.4-shaped catalog: three photographs with ratings, flags and a
  // develop state, one thumbnail Blob, plus a localStorage preset.
  const seeded = await evalJs(`(async () => {
    const req = (r) => new Promise((res, rej) => {
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    const db = await new Promise((res, rej) => {
      const open = indexedDB.open('photolab.catalog.v1', 1);
      open.onupgradeneeded = () => {
        for (const s of ['entries', 'thumbs', 'handles']) {
          if (!open.result.objectStoreNames.contains(s)) open.result.createObjectStore(s);
        }
      };
      open.onsuccess = () => res(open.result);
      open.onerror = () => rej(open.error);
    });
    const rows = [
      { id: 'v1-a', name: 'roll-01.cr2', addedAt: 1000, capturedAt: 2000, meta: null,
        width: 5760, height: 3840, rating: 5, flag: 'pick',
        editState: { version: 1, exposureEv: 1.5, contrast: 12 }, sizeBytes: 24000000 },
      { id: 'v1-b', name: 'roll-02.nef', addedAt: 2000, capturedAt: null, meta: null,
        width: 6000, height: 4000, rating: 2, flag: 'reject', editState: null, sizeBytes: 23000000 },
      { id: 'v1-c', name: 'roll-03.dng', addedAt: 3000, capturedAt: null, meta: null,
        width: 4928, height: 3264, rating: 0, flag: 'none', editState: null, sizeBytes: 19000000 },
    ];
    const tx = db.transaction(['entries', 'thumbs'], 'readwrite');
    for (const r of rows) await req(tx.objectStore('entries').put(r, r.id));
    const bytes = new Uint8Array(2048); bytes.fill(180);
    await req(tx.objectStore('thumbs').put(new Blob([bytes], { type: 'image/jpeg' }), 'v1-a'));
    db.close();
    localStorage.setItem('photolab.presets.v1', JSON.stringify([
      { id: 'user-legacy', name: 'Legacy style', builtin: false,
        state: { version: 1, contrast: 30 } },
    ]));
    return rows.length;
  })()`);

  await send('Page.navigate', { url: MIG_URL });
  let migBooted = false;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      if (await evalJs(`typeof window.__lum === 'object' && window.__lum !== null`)) {
        migBooted = true;
        break;
      }
    } catch { /* navigation in flight */ }
  }
  await evalJs(`(${CLEAR_FILTER}, true)`);
  await sleep(500);
  const migrated = await evalJs(`(() => {
    const report = window.__lum.catalog.migration();
    const list = window.__lum.library.list();
    const byName = Object.fromEntries(list.map((e) => [e.name, e]));
    const a = byName['roll-01.cr2'];
    return {
      ran: !!report && report.ran, verified: !!report && report.verified,
      photos: report ? report.photos : -1, styles: report ? report.styles : -1,
      thumbs: report ? report.thumbs : -1,
      listed: list.map((e) => e.name).sort(),
      aRating: a ? a.rating : null, aFlag: a ? a.flag : null,
      aEv: a && a.editState ? a.editState.exposureEv : null,
      styleNames: window.__lum.styles.list().filter((p) => !p.builtin).map((p) => p.name),
    };
  })()`);
  check('migration: every v0.4 photo, rating, edit and preset appears in lumiere.v1',
    migBooted && seeded === 3 && migrated.ran && migrated.verified
    && migrated.photos === 3 && migrated.thumbs === 1 && migrated.styles === 1
    && migrated.listed.join(',') === 'roll-01.cr2,roll-02.nef,roll-03.dng'
    && migrated.aRating === 5 && migrated.aFlag === 'pick'
    && Math.abs(migrated.aEv - 1.5) < 1e-6
    && migrated.styleNames.includes('Legacy style'),
    `${migrated.photos} photos / ${migrated.thumbs} thumbs / ${migrated.styles} styles, `
    + `verified ${migrated.verified}, listed ${JSON.stringify(migrated.listed)}`);

  // A second open must be a no-op: the marker is the idempotence gate.
  await send('Page.navigate', { url: MIG_URL });
  let migReboot = false;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      if (await evalJs(`typeof window.__lum === 'object' && window.__lum !== null`)) {
        migReboot = true;
        break;
      }
    } catch { /* navigation in flight */ }
  }
  await evalJs(`(${CLEAR_FILTER}, true)`);
  await sleep(400);
  const migAgain = await evalJs(`(() => {
    const report = window.__lum.catalog.migration();
    return { ran: !!report && report.ran, count: window.__lum.library.list().length,
      styles: window.__lum.styles.list().filter((p) => !p.builtin).length };
  })()`);
  check('migration: reopening does not run again or duplicate anything',
    migReboot && migAgain.ran === false && migAgain.count === 3 && migAgain.styles === 1,
    `ran again: ${migAgain.ran}, ${migAgain.count} photos, ${migAgain.styles} styles`);
  server2.close();

  // --- page health --------------------------------------------------------
  check('health: no page exceptions', pageErrors.length === 0,
    pageErrors.map((e) => e.slice(0, 200)).join(' | '));
  const errConsole = consoleLog.filter((l) => l.startsWith('[error]') || l.startsWith('[log:error]'));
  check('health: no console errors', errConsole.length === 0,
    errConsole.slice(0, 5).join(' | '));

  if (consoleLog.length) {
    console.log('\n--- console messages ---');
    for (const l of consoleLog) console.log(' ', l.slice(0, 300));
  }

  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\nverify: ${results.length - failed}/${results.length} checks passed`);
  process.exitCode = failed === 0 ? 0 : 1;
} catch (e) {
  console.error('verify: fatal:', e);
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  chrome.kill('SIGTERM');
  server.close();
  setTimeout(() => {
    try { rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  }, 1500).unref();
}
