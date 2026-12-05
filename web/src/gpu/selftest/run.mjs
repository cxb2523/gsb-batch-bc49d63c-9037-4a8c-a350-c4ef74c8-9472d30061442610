// Headless self-test driver for the gpu module chemistry features.
//
// Flow: bundle entry.ts with the workspace esbuild into a temp dir, serve it
// over a local http server, run headless Chrome on SwiftShader (real WebGL2,
// software rasterized), and collect the in-page check results over CDP.
//
// Usage: node web/src/gpu/selftest/run.mjs
//   CHROME_BIN overrides the Chrome binary path.

import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, '..', '..', '..');
const CDP_PORT = Number(process.env.GPU_CDP_PORT ?? 9412);
const CHROME = process.env.CHROME_BIN
  ?? (process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ].find((c) => { try { return statSync(c).isFile(); } catch { return false; } })
    : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

// Windows Node cannot spawn the POSIX .bin/esbuild shim; run the esbuild JS
// entry through the current node binary instead.
const esbuild = (args) => process.platform === 'win32'
  ? { command: process.execPath, args: [path.join(WEB, 'node_modules', 'esbuild', 'bin', 'esbuild'), ...args] }
  : { command: path.join(WEB, 'node_modules', '.bin', 'esbuild'), args };

// The agent host redirects the Windows profile; Chrome 136+ refuses CDP on the
// redirected default data directory unless the real profile env is restored.
function chromeEnv() {
  const env = { ...process.env };
  if (process.platform !== 'win32') return env;
  const up = String(env.USERPROFILE ?? '');
  const realProfile = /^[A-Za-z]:\\Users\\[^\\]+$/.test(up)
    && (() => { try { return statSync(path.join(up, 'AppData', 'Local')).isDirectory(); } catch { return false; } })();
  if (realProfile) return env;
  let real = 'C:\\Users\\Administrator';
  try {
    const usersDir = path.join(env.SystemDrive ?? 'C:', '\\', 'Users');
    for (const name of readdirSync(usersDir)) {
      if (name === 'Public' || name === 'Default' || name.startsWith('Codex')) continue;
      const cand = path.join(usersDir, name);
      try {
        if (statSync(path.join(cand, 'AppData', 'Local', 'Google', 'Chrome')).isDirectory()) { real = cand; break; }
      } catch { /* skip */ }
    }
  } catch { /* fall through */ }
  env.USERPROFILE = real;
  env.HOME = real;
  env.LOCALAPPDATA = path.join(real, 'AppData', 'Local');
  env.APPDATA = path.join(real, 'AppData', 'Roaming');
  return env;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- bundle ---------------------------------------------------------------

const tmp = mkdtempSync(path.join(os.tmpdir(), 'lumiere-gpu-selftest-'));
const bundleCmd = esbuild([
  path.join(HERE, 'entry.ts'), '--bundle', '--format=esm',
  `--outfile=${path.join(tmp, 'bundle.js')}`,
]);
const bundle = spawnSync(bundleCmd.command, bundleCmd.args, { stdio: 'inherit' });
if (bundle.status !== 0) {
  console.error('esbuild bundle failed');
  process.exit(1);
}
writeFileSync(path.join(tmp, 'index.html'),
  '<!doctype html><meta charset="utf-8"><title>gpu selftest</title>'
  + '<script type="module" src="./bundle.js"></script>');

// --- serve ----------------------------------------------------------------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript' };
const server = http.createServer((req, res) => {
  const rel = new URL(req.url, 'http://x').pathname.replace(/^\/+/, '') || 'index.html';
  const file = path.normalize(path.join(tmp, rel));
  if (!file.startsWith(tmp + path.sep) && file !== path.join(tmp, 'index.html')) {
    res.writeHead(403); res.end(); return;
  }
  let st;
  try { st = statSync(file); } catch { res.writeHead(404); res.end(); return; }
  if (!st.isFile()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'content-length': st.size, 'cache-control': 'no-store',
  });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const URL_BASE = `http://127.0.0.1:${server.address().port}/`;

// --- chrome + CDP ----------------------------------------------------------

const chrome = spawn(CHROME, [
  '--headless=new', '--no-first-run', '--disable-extensions',
  '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${path.join(tmp, 'profile')}`,
  '--window-size=800,600', 'about:blank',
], { stdio: 'ignore', env: chromeEnv() });

const getJson = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, (res) => {
    let d = '';
    res.on('data', (c) => (d += c));
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});

let ws = null;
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
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true, timeout: 60000,
    });
    if (r.exceptionDetails) {
      throw new Error('page eval failed: '
        + (r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails)).slice(0, 600));
    }
    return r.result.value;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: URL_BASE });

  let done = false;
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    try {
      if (await evalJs('window.__gpuDone === true')) { done = true; break; }
    } catch { /* navigation in flight */ }
  }
  if (!done) throw new Error('selftest page never finished');

  const err = await evalJs('window.__gpuError');
  if (err) throw new Error(`in-page failure: ${err}`);
  const results = await evalJs('JSON.parse(JSON.stringify(window.__gpuResults))');

  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
  }
  console.log(`\ngpu selftest: ${results.length - failed}/${results.length} checks passed`);
  process.exitCode = failed === 0 ? 0 : 1;
} catch (e) {
  console.error('gpu selftest: fatal:', e);
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  chrome.kill('SIGTERM');
  server.close();
}
