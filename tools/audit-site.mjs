// Contrast + resource audit for the landing page, read from COMPUTED styles in
// a real browser rather than from the stylesheet. Reports every text element
// whose rendered colour falls below the WCAG AA ratio for its size, plus any
// image that failed to load and any request that left the origin.
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const URL_ = process.env.SITE_URL ?? 'http://127.0.0.1:5433/';
const CDP_PORT = Number(process.env.CDP_PORT ?? 9431);
const W = Number(process.env.W ?? 1680);
const H = Number(process.env.H ?? 1050);
const CHROME = process.env.CHROME_BIN
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${path.join(ROOT, 'tools', 'out', '.chrome-audit-profile')}`,
  '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
  '--force-color-profile=srgb', '--disable-gpu', 'about:blank',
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
const requests = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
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
await send('Network.enable', {}, sessionId);
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: W < 500 }, sessionId);
await send('Page.navigate', { url: URL_ }, sessionId);
await sleep(1600);

await send('Runtime.evaluate', {
  expression: `(async () => {
    const nap = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let y = 0; y < document.documentElement.scrollHeight; y += window.innerHeight * 0.7) {
      window.scrollTo({ top: y, behavior: 'instant' }); await nap(60);
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
    for (let i = 0; i < 120; i++) {
      if ([...document.images].every((im) => im.complete)) break;
      await nap(100);
    }
    await nap(400); return 1;
  })()`,
  awaitPromise: true, returnByValue: true,
}, sessionId);

const { result } = await send('Runtime.evaluate', {
  expression: `(() => {
    const parse = (c) => {
      const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null;
      const p = m[1].split(',').map((v) => parseFloat(v));
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    };
    const over = (fg, bg) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1,
    });
    const lum = (c) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const ratio = (a, b) => {
      const l1 = lum(a), l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const bgOf = (el) => {
      let cur = el, acc = null;
      while (cur && cur !== document.documentElement.parentNode) {
        const c = parse(getComputedStyle(cur).backgroundColor);
        if (c && c.a > 0) { acc = acc ? over(acc, c) : c; if (acc.a >= 1 || c.a >= 1) return acc.a >= 1 ? acc : over(acc, { r: 11, g: 10, b: 9, a: 1 }); }
        cur = cur.parentElement;
      }
      return acc ? over(acc, { r: 11, g: 10, b: 9, a: 1 }) : { r: 11, g: 10, b: 9, a: 1 };
    };
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
      if (!hasText) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const fg = parse(cs.color); if (!fg) continue;
      const bg = bgOf(el);
      const eff = fg.a < 1 ? over(fg, bg) : fg;
      const size = parseFloat(cs.fontSize);
      const bold = parseInt(cs.fontWeight, 10) >= 700;
      const large = size >= 24 || (bold && size >= 18.66);
      const need = large ? 3 : 4.5;
      const cr = ratio(eff, bg);
      if (cr < need) {
        out.push({
          sel: el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).join('.') : ''),
          text: (el.textContent || '').trim().slice(0, 46),
          color: cs.color, bg: 'rgb(' + Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b) + ')',
          size: size, ratio: Math.round(cr * 100) / 100, need,
        });
      }
    }
    // Links whose text is present but not actually drawn: a container rule
    // (display:block, line-height:0, opaque background) can swallow an inline
    // link inside a caption, which no contrast check would notice.
    const invisibleLinks = [];
    for (const a of document.querySelectorAll('a')) {
      const txt = (a.textContent || '').trim();
      if (!txt || a.querySelector('img')) continue;
      const r = a.getBoundingClientRect();
      const cs = getComputedStyle(a);
      const lh = parseFloat(cs.lineHeight);
      if (r.height < 8 || lh < 6) {
        invisibleLinks.push({ text: txt.slice(0, 40), height: Math.round(r.height), lineHeight: cs.lineHeight });
      }
    }

    const btn = document.querySelector('.topbar .btn-primary');
    const btnCs = btn ? getComputedStyle(btn) : null;
    return JSON.stringify({
      failures: out,
      invisibleLinks: invisibleLinks,
      primaryButton: btnCs ? { color: btnCs.color, background: btnCs.backgroundColor } : null,
      brokenImages: [...document.images].filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.getAttribute('src')),
      imageCount: document.images.length,
      hOverflow: document.documentElement.scrollWidth > window.innerWidth,
      height: document.documentElement.scrollHeight,
    }, null, 1);
  })()`,
  returnByValue: true,
}, sessionId);

console.log(result.value);
const external = requests.filter((u) => !u.startsWith(URL_) && !u.startsWith('data:'));
console.log('external requests:', JSON.stringify(external));

ws.close();
chrome.kill('SIGTERM');
process.exit(0);
