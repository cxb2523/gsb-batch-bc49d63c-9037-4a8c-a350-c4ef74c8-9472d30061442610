// Landing-page capture harness: drives headless Chrome over CDP, scrolls the
// whole page so lazy images load, then captures full-page PNGs at a set of
// widths. Scratch tooling for site-src verification; output goes to tools/out.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tools', 'out');
mkdirSync(OUT, { recursive: true });

const URL_ = process.env.SITE_URL ?? 'http://127.0.0.1:5433/';
const CDP_PORT = Number(process.env.CDP_PORT ?? 9412);
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// deviceScaleFactor stays 1 for the full-page captures: a tall page at 2x
// exceeds Chrome's maximum surface size and the capture never returns.
const VIEWPORTS = [
  ['desktop-1680', 1680, 1050, 1],
  ['laptop-1280', 1280, 800, 1],
  ['phone-390', 390, 844, 1],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = path.join(ROOT, 'tools', 'out', '.chrome-site-profile');
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--hide-scrollbars',
  '--force-color-profile=srgb',
  '--disable-gpu',
  'about:blank',
], { stdio: 'ignore' });

const getJSON = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, (res) => {
    let b = '';
    res.on('data', (c) => (b += c));
    res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
  }).on('error', reject);
});

let version = null;
for (let i = 0; i < 60 && !version; i++) {
  try { version = await getJSON('/json/version'); } catch { await sleep(250); }
}
if (!version) { chrome.kill('SIGTERM'); throw new Error('chrome did not start'); }

const { WebSocket } = await import('node:worker_threads').then(() => ({ WebSocket: globalThis.WebSocket }));
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let nextId = 1;
const pending = new Map();
const sessions = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => {
    pending.delete(id);
    reject(new Error(`CDP timeout: ${method}`));
  }, 45000);
  pending.set(id, {
    resolve: (v) => { clearTimeout(timer); resolve(v); },
    reject: (e) => { clearTimeout(timer); reject(e); },
  });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
sessions.set(targetId, sessionId);

await send('Page.enable', {}, sessionId);
await send('Runtime.enable', {}, sessionId);

const failures = [];
await send('Network.enable', {}, sessionId);
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Network.loadingFailed') failures.push(m.params);
  if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
    failures.push({ url: m.params.response.url, status: m.params.response.status });
  }
});

for (const [name, w, h, dsf] of VIEWPORTS) {
  await send('Emulation.setDeviceMetricsOverride', {
    width: w, height: h, deviceScaleFactor: dsf, mobile: w < 500,
  }, sessionId);
  await send('Page.navigate', { url: URL_ }, sessionId);
  await sleep(1400);

  // scroll through so lazy images decode, then return to the top
  // Scroll the whole page so lazy images start loading, then wait for them to
  // finish, bounded so a stalled image cannot hang the capture.
  await send('Runtime.evaluate', {
    expression: `(async () => {
      const nap = (ms) => new Promise((r) => setTimeout(r, ms));
      const step = Math.max(200, window.innerHeight * 0.8);
      for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
        window.scrollTo({ top: y, behavior: 'instant' });
        await nap(80);
      }
      window.scrollTo({ top: 0, behavior: 'instant' });
      for (let i = 0; i < 100; i++) {
        const imgs = [...document.images];
        if (imgs.every((im) => im.complete)) break;
        await nap(100);
      }
      await nap(300);
      return document.documentElement.scrollHeight;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId);
  await sleep(400);

  const { data } = await send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true, fromSurface: true,
  }, sessionId);
  writeFileSync(path.join(OUT, `site-${name}.png`), Buffer.from(data, 'base64'));

  // also a first-viewport-only capture for the hero, at 2x
  await send('Emulation.setDeviceMetricsOverride', {
    width: w, height: h, deviceScaleFactor: 2, mobile: w < 500,
  }, sessionId);
  await sleep(300);
  const { data: fold } = await send('Page.captureScreenshot', {
    format: 'png', fromSurface: true,
  }, sessionId);
  writeFileSync(path.join(OUT, `site-${name}-fold.png`), Buffer.from(fold, 'base64'));
  console.log(`captured ${name}`);
}

const { result } = await send('Runtime.evaluate', {
  expression: `JSON.stringify({
    title: document.title,
    height: document.body.scrollHeight,
    hOverflow: document.documentElement.scrollWidth > window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    links: [...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')),
    imgs: [...document.images].map(i => ({ src: i.getAttribute('src'), ok: i.naturalWidth > 0 })),
  })`,
  returnByValue: true,
}, sessionId);
console.log(result.value);
console.log('network failures:', JSON.stringify(failures, null, 2));

ws.close();
chrome.kill('SIGTERM');
process.exit(0);
