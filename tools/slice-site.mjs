// Slice the landing page into readable viewport-sized captures via CDP clip,
// and dump per-section heights so layout problems are visible as numbers.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tools', 'out');
mkdirSync(OUT, { recursive: true });

const URL_ = process.env.SITE_URL ?? 'http://127.0.0.1:5433/';
const CDP_PORT = Number(process.env.CDP_PORT ?? 9413);
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const W = Number(process.env.W ?? 1680);
const H = Number(process.env.H ?? 1050);
const TAG = process.env.TAG ?? 'd';
const SLICE = Number(process.env.SLICE ?? 1400);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = path.join(OUT, '.chrome-slice-profile');
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--hide-scrollbars', '--force-color-profile=srgb', '--disable-gpu', 'about:blank',
], { stdio: 'ignore' });

const getJSON = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, (res) => {
    let b = ''; res.on('data', (c) => (b += c));
    res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
  }).on('error', reject);
});

let version = null;
for (let i = 0; i < 60 && !version; i++) {
  try { version = await getJSON('/json/version'); } catch { await sleep(250); }
}
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let nextId = 1;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id); pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++;
  const t = setTimeout(() => { pending.delete(id); reject(new Error('timeout ' + method)); }, 45000);
  pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
await send('Page.enable', {}, sessionId);
await send('Runtime.enable', {}, sessionId);
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: W < 500 }, sessionId);
await send('Page.navigate', { url: URL_ }, sessionId);
await sleep(1500);

await send('Runtime.evaluate', {
  expression: `(async () => {
    const nap = (ms) => new Promise((r) => setTimeout(r, ms));
    const step = Math.max(200, window.innerHeight * 0.7);
    for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
      window.scrollTo({ top: y, behavior: 'instant' }); await nap(70);
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
    for (let i = 0; i < 100; i++) {
      if ([...document.images].every((im) => im.complete)) break;
      await nap(100);
    }
    await nap(400);
    return 1;
  })()`,
  awaitPromise: true, returnByValue: true,
}, sessionId);

const { result: info } = await send('Runtime.evaluate', {
  expression: `JSON.stringify({
    total: document.documentElement.scrollHeight,
    sections: [...document.querySelectorAll('section, header.topbar, footer')].map(s => ({
      id: s.id || s.className.split(' ')[0],
      top: Math.round(s.getBoundingClientRect().top + window.scrollY),
      h: Math.round(s.getBoundingClientRect().height),
    })),
    hidden: [...document.querySelectorAll('.reveal')].filter(e => !e.classList.contains('is-in')).length,
  })`,
  returnByValue: true,
}, sessionId);
console.log(info.value);

const total = JSON.parse(info.value).total;
let idx = 0;
for (let y = 0; y < total; y += SLICE) {
  const h = Math.min(SLICE, total - y);
  const { data } = await send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true, fromSurface: true,
    clip: { x: 0, y, width: W, height: h, scale: 1 },
  }, sessionId);
  writeFileSync(path.join(OUT, `slice-${TAG}-${String(idx).padStart(2, '0')}.png`), Buffer.from(data, 'base64'));
  idx++;
}
console.log(`wrote ${idx} slices of ${SLICE}px at ${W}px wide`);

ws.close();
chrome.kill('SIGTERM');
process.exit(0);
