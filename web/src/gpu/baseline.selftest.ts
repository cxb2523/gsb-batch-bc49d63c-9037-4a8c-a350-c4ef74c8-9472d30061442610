// Golden-master harness: proves that a change to the gpu module leaves the
// render of an UNCHANGED EditState bit-identical.
//
//   node web/src/gpu/baseline.selftest.ts            # compare against the baseline
//   BASELINE_WRITE=1 node web/src/gpu/baseline.selftest.ts   # record it
//
// Same self-driving shape as masks.selftest.ts: run under node it bundles
// itself, serves the bundle, drives headless Chrome on SwiftShader over CDP;
// loaded in the page it renders a fixed set of scenes through the REAL
// pipeline (exportRender, 16-bit, dither-free) and returns one FNV-1a digest
// per scene plus a handful of sampled components.
//
// The FilmRuntime objects are hand-built here rather than taken from
// web/src/film, so the baseline measures THIS module: a change in the film
// module's data cannot move it, and a change in this module cannot hide behind
// one.
//
// The digests live in web/src/gpu/selftest/baseline.json, recorded against the
// pipeline as it stood before the v0.7 detail/lens/perspective/colour/proof
// work. Any later edit that moves a default-state render will fail here.

export {}; // module context for top-level await

type TypesModule = typeof import('../types');
type EditState = import('../types').EditState;
type FilmRuntime = import('../types').FilmRuntime;
type LocalAdjustment = import('../types').LocalAdjustment;

interface Scene { name: string; digest: string; samples: number[] }
interface PageOut { scenes: Scene[]; error?: string }

// ---------------------------------------------------------------------------
// Page side
// ---------------------------------------------------------------------------

async function runPage(): Promise<PageOut> {
  const { createPipeline } = await import('./index');
  const types = (await import('../types')) as TypesModule;
  const { DEFAULT_EDIT_STATE, DEFAULT_LOCAL_ADJUST } = types;

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const pipe = createPipeline(canvas);

  const W = 96;
  const H = 64;

  /** Deterministic pseudo-random scene with colour, an edge and a gradient. */
  const source = (): Float32Array => {
    const px = new Float32Array(W * H * 4);
    let s = 12345 >>> 0;
    const rnd = (): number => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = (y * W + x) * 4;
        const ramp = x / (W - 1);
        const edge = x < W / 2 ? 0.05 : 0.75;
        const v = 0.5 * ramp + 0.5 * edge;
        px[o] = v * (0.8 + 0.4 * rnd());
        px[o + 1] = v * (0.9 + 0.2 * ((y / H) as number));
        px[o + 2] = v * 0.7 + 0.05;
        px[o + 3] = 1;
      }
    }
    return px;
  };
  const src = { pixels: source(), width: W, height: H };

  const film = (over: Partial<FilmRuntime> = {}): FilmRuntime => {
    const lut = new Float32Array(768);
    const sigma = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const logE = -4 + (8 * i) / 255;
      const pos = Math.min(0.18 * Math.pow(10, logE), 1.2);
      lut[i * 3] = pos;
      lut[i * 3 + 1] = pos * 0.98;
      lut[i * 3 + 2] = pos * 0.94;
      sigma[i] = 0.02 * Math.exp(-Math.pow((i - 128) / 60, 2));
    }
    return {
      lut,
      grainSigmaLut: sigma,
      dyeMatrix: new Float32Array([1.05, -0.03, -0.02, -0.04, 1.06, -0.02, -0.02, -0.05, 1.07]),
      baseTint: new Float32Array([1, 0.98, 0.95]),
      grainSizePx: 1.5,
      grainAmount: 0,
      grainSeed: 7,
      halationStrength: 0,
      bwWeights: null,
      filmStrength: 1,
      adjacencyAmount: 0,
      adjacencyRadiusPx: 0,
      silverRetain: 0,
      silverLut: null,
      ...over,
    };
  };

  /** Hand-built boolean-grain extension, so mode 2 is in the baseline too. */
  const booleanFilm = (): FilmRuntime => {
    const base = film({ grainAmount: 1, grainSizePx: 1.2 });
    const lam = new Float32Array(768);
    const dt = new Float32Array(768);
    for (let i = 0; i < 256; i++) {
      const d = 2.0 * (i / 255);
      for (let k = 0; k < 3; k++) {
        lam[i * 3 + k] = Math.LN10 * d;
        dt[i * 3 + k] = 0.12;
      }
    }
    return {
      ...base,
      grain: {
        lambdaLut: lam,
        dtPerDLut: dt,
        kappa: 3.0,
        areaShape: 1.19,
        radiusCells: 0.5,
        radiusLogSigma: 0.246,
        radiusTrunc: 3,
        clumpCells: 4,
        clumpAmp: 0.35,
        layerScale: new Float32Array([1, 1.1, 1.25]),
        softEdge: 0.3,
        mono: false,
      },
      halationAuto: false,
    } as FilmRuntime;
  };

  const st = (over: Partial<EditState> = {}): EditState => ({
    ...structuredClone(DEFAULT_EDIT_STATE), ...over,
  });

  const mask = (over: Partial<LocalAdjustment> = {}): LocalAdjustment => ({
    id: 'm1',
    name: 'm',
    enabled: true,
    inverted: false,
    combine: 'add',
    amount: 1,
    shape: {
      kind: 'radial', cx: 0.4, cy: 0.5, rx: 0.25, ry: 0.3, angle: 12,
      feather: 0.4, inside: true,
    },
    adjust: { ...DEFAULT_LOCAL_ADJUST, exposureEv: 1, saturation: 20 },
    ...over,
  });

  /** FNV-1a over the 16-bit render, as hex. */
  const digest = (d: Uint16Array): string => {
    let h = 0x811c9dc5;
    for (let i = 0; i < d.length; i++) {
      h ^= d[i] & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
      h ^= (d[i] >>> 8) & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };

  const scenes: Scene[] = [];
  const record = (name: string, state: EditState, f: FilmRuntime | null): void => {
    const out = pipe.exportRender(src, state, f, { bitDepth: 16 });
    const d = out.data as Uint16Array;
    const samples: number[] = [];
    for (let i = 0; i < 12; i++) {
      samples.push(d[Math.floor((i * d.length) / 13 / 4) * 4 + (i % 4)]);
    }
    scenes.push({ name, digest: digest(d), samples });
  };

  record('clean-digital', st(), null);
  record('tone+wb', st({
    exposureEv: 0.7, contrast: 35, highlights: -40, shadows: 30,
    whites: 12, blacks: -18, tempK: 8200, tint: 14, vibrance: 25, saturation: -10,
  }), null);
  record('curve', st({
    curve: {
      luma: [{ x: 0, y: 0.04 }, { x: 0.5, y: 0.42 }, { x: 1, y: 1 }],
      r: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      g: [{ x: 0, y: 0.02 }, { x: 1, y: 0.98 }],
      b: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
    },
  }), null);
  record('film-plain', st(), film());
  record('film-halation', st({ halation: 1 }), film({ halationStrength: 0.6 }));
  record('film-adjacency', st(), film({ adjacencyAmount: 0.6, adjacencyRadiusPx: 8 }));
  record('film-silver', st(), film({
    silverRetain: 0.5,
    silverLut: Float32Array.from({ length: 256 }, (_, i) => 1.6 * (i / 255)),
  }));
  record('film-grain-legacy', st(), film({ grainAmount: 1 }));
  record('film-grain-boolean', st(), booleanFilm());
  record('geometry', st({
    rotateDeg: 7, orient: 90, flipH: true,
    crop: { x: 0.1, y: 0.15, w: 0.7, h: 0.6 },
  }), film());
  record('vignette', st({
    vignetteAmount: -60, vignetteMidpoint: 40, vignetteRoundness: 30, vignetteFeather: 60,
  }), null);
  record('masks', st({ masks: [mask()] }), film());
  record('masks-clarity', st({
    masks: [mask({ adjust: { ...DEFAULT_LOCAL_ADJUST, clarity: 80, tempK: 900 } })],
  }), null);
  record('mono-film', st(), film({ bwWeights: new Float32Array([0.3, 0.6, 0.1]) }));

  pipe.destroy();
  return { scenes };
}

// ---------------------------------------------------------------------------
// Node driver
// ---------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyRecord = Record<string, any>;
const nodeImport = async (m: string): Promise<AnyRecord> =>
  (await import(/* @vite-ignore */ m)) as AnyRecord;
const nodeProcess = (): AnyRecord =>
  (globalThis as unknown as { process: AnyRecord }).process;

async function runDriver(): Promise<void> {
  const { spawn, spawnSync } = await nodeImport('node:child_process');
  const {
    createReadStream, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync,
  } = await nodeImport('node:fs');
  const http = (await nodeImport('node:http')).default;
  const os = (await nodeImport('node:os')).default;
  const path = (await nodeImport('node:path')).default;
  const { fileURLToPath } = await nodeImport('node:url');
  const process = nodeProcess();

  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const WEB = path.resolve(HERE, '..', '..');
  const BASELINE = path.join(HERE, 'selftest', 'baseline.json');
  const CDP_PORT = Number(process.env.BASELINE_CDP_PORT ?? 9419);
  const CHROME = process.env.CHROME_BIN
    ?? (process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ].find((c: string) => { try { return statSync(c).isFile(); } catch { return false; } })
      : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  // Windows Node cannot spawn the POSIX .bin/esbuild shim.
  const esbuild = (args: string[]): { command: string; args: string[] } =>
    process.platform === 'win32'
      ? { command: process.execPath, args: [path.join(WEB, 'node_modules', 'esbuild', 'bin', 'esbuild'), ...args] }
      : { command: path.join(WEB, 'node_modules', '.bin', 'esbuild'), args };
  // Restore the real Windows profile env for Chrome CDP when the agent host
  // has redirected USERPROFILE/LOCALAPPDATA (Chrome 136+ restriction).
  const chromeEnv = (): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = { ...(process.env as Record<string, string | undefined>) };
    if (process.platform !== 'win32') return env;
    const up = String(env.USERPROFILE ?? '');
    const realProfile = /^[A-Za-z]:\\Users\\[^\\]+$/.test(up)
      && (() => { try { return statSync(path.join(up, 'AppData', 'Local')).isDirectory(); } catch { return false; } })();
    if (realProfile) return env;
    let real = 'C:\\Users\\Administrator';
    try {
      const usersDir = path.join(env.SystemDrive ?? 'C:', '\\', 'Users');
      for (const name of readdirSync(usersDir) as string[]) {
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
  };
  const WRITE = process.env.BASELINE_WRITE === '1';
  const sleep = (ms: number): Promise<void> =>
    new Promise((r) => { setTimeout(r, ms); });

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'lumiere-baseline-'));
  writeFileSync(path.join(tmp, 'entry.ts'),
    `import { runBaselineSelftest } from ${JSON.stringify(path.join(HERE, 'baseline.selftest.ts'))};\n`
    + 'runBaselineSelftest();\n');
  const bundleCmd = esbuild([
    path.join(tmp, 'entry.ts'), '--bundle', '--format=esm', '--external:node:*',
    `--outfile=${path.join(tmp, 'bundle.js')}`,
  ]);
  const bundle = spawnSync(bundleCmd.command, bundleCmd.args, { stdio: 'inherit' });
  if (bundle.status !== 0) {
    console.error('esbuild bundle failed', bundle.error?.message ?? '');
    process.exit(1);
  }
  writeFileSync(path.join(tmp, 'index.html'),
    '<!doctype html><meta charset="utf-8"><title>baseline</title>'
    + '<script type="module" src="./bundle.js"></script>');

  const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript',
  };
  const server = http.createServer((req: AnyRecord, res: AnyRecord) => {
    const rel = new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(tmp, rel));
    if (!file.startsWith(tmp + path.sep)) { res.writeHead(403); res.end(); return; }
    let stat;
    try { stat = statSync(file); } catch { res.writeHead(404); res.end(); return; }
    if (!stat.isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'content-length': stat.size, 'cache-control': 'no-store',
    });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', () => { r(); }); });
  const addr = server.address() as { port: number };
  const URL_BASE = `http://127.0.0.1:${addr.port}/`;

  const chrome = spawn(CHROME, [
    '--headless=new', '--no-first-run', '--disable-extensions',
    '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${path.join(tmp, 'profile')}`,
    '--window-size=800,600', 'about:blank',
  ], { stdio: 'ignore', env: chromeEnv() });

  const getJson = (p: string): Promise<{ type: string; webSocketDebuggerUrl: string }[]> =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: CDP_PORT, path: p }, (res: AnyRecord) => {
        let d = '';
        res.on('data', (c: unknown) => { d += String(c); });
        res.on('end', () => {
          try { resolve(JSON.parse(d)); } catch (e) { reject(e as Error); }
        });
      }).on('error', reject);
    });

  let ws: WebSocket | null = null;
  try {
    let targets = null;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try { targets = await getJson('/json'); break; } catch { /* retry */ }
    }
    if (!targets) throw new Error('Chrome CDP endpoint never came up');
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('no CDP page target');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    let msgId = 0;
    const pending = new Map<number, (m: { error?: { message: string }; result: unknown }) => void>();
    ws.onmessage = (m: MessageEvent): void => {
      const msg = JSON.parse(typeof m.data === 'string' ? m.data : String(m.data));
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)!(msg); pending.delete(msg.id); }
    };
    await new Promise<void>((res, rej) => {
      ws!.onopen = (): void => { res(); };
      ws!.onerror = (): void => { rej(new Error('CDP websocket failed')); };
    });
    const send = (method: string, params: unknown = {}): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = ++msgId;
        pending.set(id, (msg) => (msg.error
          ? reject(new Error(msg.error.message))
          : resolve(msg.result as Record<string, unknown>)));
        ws!.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async (expr: string): Promise<unknown> => {
      const r = await send('Runtime.evaluate', {
        expression: expr, returnByValue: true, awaitPromise: true, timeout: 900000,
      }) as { exceptionDetails?: unknown; result: { value: unknown } };
      if (r.exceptionDetails) {
        throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 800));
      }
      return r.result.value;
    };

    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: URL_BASE });

    let done = false;
    for (let i = 0; i < 600; i++) {
      await sleep(500);
      try {
        if (await evalJs('window.__baseDone === true')) { done = true; break; }
      } catch { /* navigation in flight */ }
    }
    if (!done) throw new Error('baseline page never finished');
    const err = await evalJs('window.__baseError');
    if (err) throw new Error(`in-page failure: ${String(err)}`);
    const out = await evalJs('JSON.parse(JSON.stringify(window.__baseOut))') as PageOut;

    if (WRITE) {
      writeFileSync(BASELINE, `${JSON.stringify(out.scenes, null, 2)}\n`);
      console.log(`baseline: recorded ${out.scenes.length} scenes to ${BASELINE}`);
      process.exitCode = 0;
      return;
    }
    const ref = JSON.parse(readFileSync(BASELINE, 'utf8')) as Scene[];
    let failed = 0;
    for (const s of out.scenes) {
      const r = ref.find((x) => x.name === s.name);
      const ok = r !== undefined && r.digest === s.digest
        && r.samples.join(',') === s.samples.join(',');
      if (!ok) failed++;
      console.log(`${ok ? 'PASS' : 'FAIL'} baseline: ${s.name} - digest ${s.digest}`
        + (r && r.digest !== s.digest ? ` (was ${r.digest})` : ''));
    }
    for (const r of ref) {
      if (!out.scenes.some((s) => s.name === r.name)) {
        failed++;
        console.log(`FAIL baseline: ${r.name} - scene missing from this run`);
      }
    }
    console.log(`\nbaseline selftest: ${out.scenes.length - failed}/${out.scenes.length} `
      + 'scenes bit-identical');
    process.exitCode = failed === 0 ? 0 : 1;
  } catch (e) {
    console.error('baseline selftest: fatal:', e);
    process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    chrome.kill('SIGTERM');
    server.close();
  }
}

declare global {
  interface Window {
    __baseOut: PageOut | null;
    __baseError: string | null;
    __baseDone: boolean;
  }
}

/** Page entry (called by the generated bundle entry). */
export function runBaselineSelftest(): void {
  window.__baseOut = null;
  window.__baseError = null;
  window.__baseDone = false;
  runPage().then((out) => {
    window.__baseOut = out;
  }).catch((e: unknown) => {
    window.__baseError = e instanceof Error ? (e.stack ?? e.message) : String(e);
  }).finally(() => {
    window.__baseDone = true;
  });
}

if (typeof window === 'undefined') await runDriver();
