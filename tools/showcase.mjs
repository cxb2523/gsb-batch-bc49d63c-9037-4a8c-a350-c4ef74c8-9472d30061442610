// lumiere showcase renderer — produces the README collage and its tiles.
//
// Same harness shape as tools/verify.mjs: build the production bundle, serve
// dist/ (plus samples/) over a small node:http server, drive headless Chrome
// through CDP and use the window.__lum dev hooks. Every tile below is a real
// export through the shipped export path, not a screenshot of the stage.
//
// Usage: node tools/showcase.mjs
//   PL_SKIP_BUILD=1  reuse the existing web/dist instead of rebuilding.
//   CHROME_BIN       override the Chrome binary path.
//
// Source photographs are expected in samples/ — four CC0 files from
// raw.pixls.us as showcase-*.{cr2,dng} and two portraits contributed by the
// repository owner as IMG_*.dng. docs/images/CREDITS.md records where each one
// comes from, under what terms, and how to get the downloadable ones back.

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
const IMAGES_DIR = path.join(ROOT, 'docs', 'images');
// Deliberately clear of tools/verify.mjs (9377) and of port 5199.
const CDP_PORT_BASE = Number(process.env.PL_CDP_PORT ?? 9411);
const HTTP_PORT_BASE = Number(process.env.PL_HTTP_PORT ?? 5390);
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** Long edge of every exported tile, in pixels. */
const EXPORT_DIM = 1100;
/** Long edge of the standalone per-tile WebP files shipped in docs/images. */
const TILE_DIM = 800;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// The tiles. `state` is patched on top of the photograph's opening state (the
// app's own auto tone), so each row of the collage differs only by the film
// and the chemistry — which is the whole claim the picture has to support.
// ---------------------------------------------------------------------------

const P = (o = {}) => ({
  developer: null, pushStops: 0, tempC: null,
  agitation: 'standard', crossProcess: 'none', bleachBypass: 0, ...o,
});

const PHOTOS = {
  'mountain-lake': 'showcase-mountain-lake.cr2',
  'night-street': 'showcase-night-street.cr2',
  'pinup-mustang': 'IMG_3570.dng',
  'pinup-window': 'IMG_3944.dng',
  'street-cyclist': 'showcase-street-cyclist.dng',
  'dry-grass': 'showcase-dry-grass.cr2',
};

const TILES = [
  // Row 1 — one negative, four ways. A portrait, because that is what colour
  // negative film is judged on, and one that also carries a saturated red and
  // its complementary pale teal so the stocks separate at thumbnail size
  // instead of differing by a few degrees of hue.
  {
    name: 'clean', photo: 'pinup-mustang', caption: 'No film — RAW develop',
    state: { filmStockId: null },
  },
  {
    name: 'portra-400', photo: 'pinup-mustang', caption: 'Kodak Portra 400',
    state: { filmStockId: 'kodak-portra-400' },
  },
  {
    name: 'velvia-50', photo: 'pinup-mustang', caption: 'Fujifilm Velvia 50',
    state: { filmStockId: 'fuji-velvia-50' },
  },
  {
    name: 'tri-x-400', photo: 'pinup-mustang', caption: 'Kodak Tri-X 400',
    state: { filmStockId: 'kodak-tri-x-400' },
  },

  // Rows 2 and 3 — five more frames, each given the treatment it was actually
  // used for: a landscape stock on a landscape, halation on night speculars,
  // a push on an available-light frame, a print on a documentary frame.
  {
    name: 'cinestill-800t', photo: 'night-street',
    caption: 'CineStill 800T — halation',
    state: { filmStockId: 'cinestill-800t', halation: 1.5 }, evDelta: 0.5,
  },
  {
    name: 'ektar-100', photo: 'mountain-lake', caption: 'Kodak Ektar 100',
    state: { filmStockId: 'kodak-ektar-100' },
  },
  {
    name: 'expired-gold-200', photo: 'dry-grass',
    caption: 'Gold 200, expired 10 years warm',
    state: { filmStockId: 'kodak-gold-200', expiryYears: 10, expiryStorage: 'hot' },
    // Age fog lifts the whole frame; printing it back down keeps the faded
    // dyes visible instead of letting the tile go to paper white.
    evDelta: -0.4,
  },
  {
    name: 'tri-x-pushed', photo: 'pinup-window',
    caption: 'Tri-X 400, pushed +2 in Rodinal 1+50',
    state: {
      filmStockId: 'kodak-tri-x-400',
      process: P({ developer: 'rodinal-1+50', pushStops: 2 }),
    },
  },

  {
    name: 'cross-process', photo: 'night-street',
    caption: 'Ektachrome E100, cross-processed',
    state: {
      filmStockId: 'kodak-ektachrome-e100',
      process: P({ crossProcess: 'e6-in-c41' }),
    },
    evDelta: 0.5,
  },
  {
    name: 'bleach-bypass', photo: 'mountain-lake',
    caption: 'Superia 400, bleach bypass',
    state: {
      filmStockId: 'fuji-superia-400',
      process: P({ bleachBypass: 0.9 }),
    },
  },
  {
    name: 'tmax-3200', photo: 'dry-grass', caption: 'T-Max P3200, 35 mm grain',
    state: { filmStockId: 'kodak-tmax-3200' },
  },
  {
    name: 'selenium-print', photo: 'street-cyclist',
    caption: 'HP5 Plus, selenium-toned print',
    state: {
      filmStockId: 'ilford-hp5-400',
      paper: {
        // Print exposure runs the other way round from camera exposure:
        // more light on the paper is a darker print, so this lightens it.
        stock: 'ilford-mg-fb-glossy', grade: 2.5, exposureEv: -0.5,
        toner: 'selenium', tonerAmount: 1, tonerB: 'none', tonerBAmount: 0,
        split: 0.5, dryDown: true,
      },
    },
  },
];

const COLS = 4;

// ---------------------------------------------------------------------------
// 1. Preconditions + build
// ---------------------------------------------------------------------------

for (const f of Object.values(PHOTOS)) {
  if (!existsSync(path.join(SAMPLES_DIR, f))) {
    console.error(`missing sample: samples/${f} (see docs/images/CREDITS.md)`);
    process.exit(1);
  }
}
mkdirSync(IMAGES_DIR, { recursive: true });

if (!process.env.PL_SKIP_BUILD) {
  console.log('building web/dist (npm run build) ...');
  const b = spawnSync('npm', ['run', 'build'], { cwd: WEB, stdio: 'inherit' });
  if (b.status !== 0) { console.error('npm run build failed'); process.exit(1); }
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

async function pickPort(base) {
  for (let p = base; p < base + 24; p++) {
    const free = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(p, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (free) return p;
  }
  throw new Error(`no free port in ${base}..${base + 23}`);
}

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

const HTTP_PORT = await pickPort(HTTP_PORT_BASE);
await new Promise((r) => server.listen(HTTP_PORT, '127.0.0.1', r));
const APP_URL = `http://127.0.0.1:${HTTP_PORT}/`;
console.log(`serving dist at ${APP_URL}`);

// ---------------------------------------------------------------------------
// 3. Headless Chrome + CDP
// ---------------------------------------------------------------------------

const CDP_PORT = await pickPort(CDP_PORT_BASE);
const PROFILE_DIR = mkdtempSync(path.join(os.tmpdir(), 'lumiere-showcase-'));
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
let failed = false;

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
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      console.error('page error:', d.exception?.description ?? d.text);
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
      expression: expr, returnByValue: true, awaitPromise: true, timeout: 300000,
    });
    if (r.exceptionDetails) {
      throw new Error('page eval failed: '
        + (r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails)).slice(0, 600));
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
      if (await evalJs(`typeof window.__lum === 'object' && window.__lum !== null`)) { booted = true; break; }
    } catch { /* navigation in flight */ }
  }
  if (!booted) throw new Error('app never booted');
  console.log('app booted');

  // A place to keep the rendered tiles inside the page: the collage is drawn
  // with Canvas2D from these, so the pixels never make a base64 round trip
  // until the two finished files come back at the end.
  await evalJs(`(window.__shots = {}, true)`);

  // ---- render every tile -------------------------------------------------
  const byPhoto = new Map();
  for (const t of TILES) {
    if (!byPhoto.has(t.photo)) byPhoto.set(t.photo, []);
    byPhoto.get(t.photo).push(t);
  }

  for (const [photo, tiles] of byPhoto) {
    const file = PHOTOS[photo];
    process.stdout.write(`load ${file} ... `);
    await evalJs(`(window.__lum_ready = false, true)`);
    const t0 = Date.now();
    await evalJs(`window.__lum.loadUrl('/samples/${file}')`);
    if (await evalJs('window.__lum_ready !== true')) throw new Error(`decode failed: ${file}`);
    console.log(`${Date.now() - t0} ms`);
    await sleep(800);

    // The opening state (auto tone) is the shared baseline for this frame.
    const base = await evalJs('JSON.stringify(window.__lum.getState())');

    for (const t of tiles) {
      process.stdout.write(`  ${t.name} ... `);
      await evalJs(`window.__lum.patch(JSON.parse(${JSON.stringify(base)}))`);
      await evalJs(`window.__lum.patch(${JSON.stringify(t.state)})`);
      // evDelta is relative to the frame's opening exposure, so the two tiles
      // of a column stay comparable however auto tone read the negative.
      if (t.evDelta) {
        await evalJs(`window.__lum.patch({ exposureEv: `
          + `${JSON.parse(base).exposureEv} + ${t.evDelta} })`);
      }
      await sleep(350);
      const info = await evalJs(`(async () => {
        const blob = await window.__lum.exportBlob({
          format: 'jpeg', quality: 95, maxDim: ${EXPORT_DIM},
          filenameBase: ${JSON.stringify(t.name)},
        });
        const bmp = await createImageBitmap(blob);
        window.__shots[${JSON.stringify(t.name)}] = bmp;
        return { size: blob.size, w: bmp.width, h: bmp.height };
      })()`);
      console.log(`${info.w}x${info.h}, ${(info.size / 1024).toFixed(0)} KB`);
    }
  }

  // ---- collage + per-tile WebP, encoded by the browser -------------------
  const files = await evalJs(`(async () => {
    const tiles = ${JSON.stringify(TILES.map((t) => ({ name: t.name, caption: t.caption })))};
    const COLS = ${COLS};
    const BG = '#0b0a09';
    const FG = '#96928a';
    const TW = 384, TH = 256, CAP = 34, GUT = 8;
    const rows = Math.ceil(tiles.length / COLS);
    const W = GUT + COLS * (TW + GUT);
    const H = GUT + rows * (TH + CAP + GUT);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g = c.getContext('2d');
    g.fillStyle = BG; g.fillRect(0, 0, W, H);
    g.imageSmoothingQuality = 'high';
    g.textBaseline = 'middle';
    // --lum-font at a size that still reads once GitHub scales the collage
    // down to the width of a README column.
    const FONT = '16px -apple-system, BlinkMacSystemFont, "Helvetica Neue", Helvetica, Arial, sans-serif';

    const out = {};
    const toWebp = (canvas, q) => new Promise((res) => canvas.toBlob(res, 'image/webp', q));
    const b64 = async (blob) => {
      const b = new Uint8Array(await blob.arrayBuffer());
      let s = '';
      for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
      return btoa(s);
    };

    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      const bmp = window.__shots[t.name];
      const x = GUT + (i % COLS) * (TW + GUT);
      const y = GUT + Math.floor(i / COLS) * (TH + CAP + GUT);
      // cover-fit: every source is 3:2, but crop rather than distort if not.
      const s = Math.max(TW / bmp.width, TH / bmp.height);
      const dw = bmp.width * s, dh = bmp.height * s;
      g.save();
      g.beginPath(); g.rect(x, y, TW, TH); g.clip();
      g.drawImage(bmp, x + (TW - dw) / 2, y + (TH - dh) / 2, dw, dh);
      g.restore();
      g.font = FONT;
      g.fillStyle = FG;
      g.fillText(t.caption, x + 1, y + TH + CAP / 2 + 1);

      // Standalone tile, long edge ${TILE_DIM}.
      const ts = ${TILE_DIM} / Math.max(bmp.width, bmp.height);
      const tc = document.createElement('canvas');
      tc.width = Math.round(bmp.width * ts); tc.height = Math.round(bmp.height * ts);
      const tg = tc.getContext('2d');
      tg.imageSmoothingQuality = 'high';
      tg.drawImage(bmp, 0, 0, tc.width, tc.height);
      const tb = await toWebp(tc, 0.80);
      out['film-' + t.name + '.webp'] = await b64(tb);
    }

    const sheet = await toWebp(c, 0.82);
    out['showcase.webp'] = await b64(sheet);
    return { files: out, width: W, height: H };
  })()`);

  let total = 0;
  for (const [name, data] of Object.entries(files.files)) {
    const buf = Buffer.from(data, 'base64');
    writeFileSync(path.join(IMAGES_DIR, name), buf);
    total += buf.length;
    console.log(`wrote docs/images/${name} (${(buf.length / 1024).toFixed(0)} KB)`);
  }
  console.log(`collage ${files.width}x${files.height}; ${Object.keys(files.files).length} files, `
    + `${(total / 1024).toFixed(0)} KB total`);
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  try { ws?.close(); } catch { /* already gone */ }
  chrome.kill('SIGTERM');
  await sleep(300);
  server.close();
  rmSync(PROFILE_DIR, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
