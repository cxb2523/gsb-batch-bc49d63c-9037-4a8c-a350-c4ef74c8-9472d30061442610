// Cull UI selftest: node web/src/ui/cull.selftest.ts
// Same headless pattern as web/src/ui/library.selftest.ts: a minimal DOM stub
// plus a recording LibraryHooks fake drive buildCullView without a browser.
// Only erasable TypeScript syntax is used so node's type stripping runs the
// file directly; module specifiers are built at runtime and CSS side-effect
// imports short-circuit to empty modules.
//
// Covers: mount + chrome, view gating, every key binding (navigation, rating,
// flags, loupe, compare, develop, library, escape layering), star/flag click
// routing, the prefetch window and its object-URL eviction, warm-vs-cold
// switch accounting, the loupe's three pixel sources (embedded preview, full
// decode, thumbnail fallback) with the text it shows while deciding, catalog
// reconciliation, and destroy cleanup.

import type {
  AppView, Flag, ImageMeta, LibraryFilter, PhotoEntry, Rating, SortKey, UiHooks,
} from '../types';

// --- minimal DOM stub (installed before the UI modules are imported) --------

type Listener = (e: unknown) => void;

interface StubCtx {
  imageSmoothingEnabled: boolean;
  clears: number;
  draws: unknown[][];
  clearRect(...a: number[]): void;
  drawImage(...a: unknown[]): void;
}

interface StubEl {
  tagName: string;
  className: string;
  textContent: string;
  value: string;
  type: string;
  title: string;
  innerHTML: string;
  src: string;
  alt: string;
  width: number;
  height: number;
  naturalWidth: number;
  naturalHeight: number;
  complete: boolean;
  draggable: boolean;
  tabIndex: number;
  children: StubEl[];
  parentEl: StubEl | null;
  style: Record<string, string>;
  dataset: Record<string, string>;
  listeners: Map<string, Listener[]>;
  ctx: StubCtx | null;
  classList: {
    add(c: string): void;
    remove(c: string): void;
    toggle(c: string, force?: boolean): void;
    contains(c: string): boolean;
  };
  append(...kids: StubEl[]): void;
  remove(): void;
  removeAttribute(name: string): void;
  addEventListener(type: string, fn: Listener, opts?: unknown): void;
  removeEventListener(type: string, fn: Listener): void;
  getContext(kind: string): StubCtx | null;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  click(): void;
  dispatch(type: string, ev?: Record<string, unknown>): void;
}

const createdImgs: StubEl[] = [];

function makeEl(tag: string): StubEl {
  const classes = new Set<string>();
  const node: StubEl = {
    tagName: tag.toUpperCase(),
    get className() { return [...classes].join(' '); },
    set className(v: string) {
      classes.clear();
      for (const c of v.split(/\s+/)) if (c) classes.add(c);
    },
    textContent: '',
    value: '',
    type: '',
    title: '',
    innerHTML: '',
    src: '',
    alt: '',
    width: 0,
    height: 0,
    naturalWidth: 512,
    naturalHeight: 341,
    complete: false,
    draggable: true,
    tabIndex: 0,
    children: [],
    parentEl: null,
    style: {},
    dataset: {},
    listeners: new Map(),
    ctx: null,
    classList: {
      add: (c) => { classes.add(c); },
      remove: (c) => { classes.delete(c); },
      toggle: (c, force) => {
        const on = force ?? !classes.has(c);
        if (on) classes.add(c); else classes.delete(c);
      },
      contains: (c) => classes.has(c),
    },
    append(...kids) {
      for (const k of kids) {
        if (k.parentEl) {
          const i = k.parentEl.children.indexOf(k);
          if (i >= 0) k.parentEl.children.splice(i, 1);
        }
        k.parentEl = node;
        node.children.push(k);
      }
    },
    remove() {
      if (node.parentEl) {
        const i = node.parentEl.children.indexOf(node);
        if (i >= 0) node.parentEl.children.splice(i, 1);
        node.parentEl = null;
      }
    },
    removeAttribute(name) {
      if (name === 'src') node.src = '';
    },
    addEventListener(t, fn) {
      const list = node.listeners.get(t);
      if (list) list.push(fn); else node.listeners.set(t, [fn]);
    },
    removeEventListener(t, fn) {
      const list = node.listeners.get(t);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    getContext() {
      if (!node.ctx) {
        const ctx: StubCtx = {
          imageSmoothingEnabled: true,
          clears: 0,
          draws: [],
          clearRect: () => { ctx.clears += 1; },
          drawImage: (...a: unknown[]) => { ctx.draws.push(a); },
        };
        node.ctx = ctx;
      }
      return node.ctx;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    click() { node.dispatch('click'); },
    dispatch(t, ev = {}) {
      const e = {
        button: 0, clientX: 0, clientY: 0, shiftKey: false, pointerId: 1,
        key: '', target: null, metaKey: false, ctrlKey: false, altKey: false,
        repeat: false, preventDefault: () => {}, stopPropagation: () => {}, ...ev,
      };
      for (const fn of [...(node.listeners.get(t) ?? [])]) fn(e);
    },
  } as StubEl;
  if (node.tagName === 'IMG') {
    // Model the browser: assigning src starts an asynchronous load that ends
    // in a 'load' event and a true `complete`. Everything the view does with
    // images (prefetch warming, switch settling) hangs off exactly that.
    let srcVal = '';
    Object.defineProperty(node, 'src', {
      configurable: true,
      get: () => srcVal,
      set: (v: string) => {
        srcVal = v;
        node.complete = false;
        if (v === '') return;
        queueMicrotask(() => {
          if (node.src !== v) return;
          node.complete = true;
          node.dispatch('load');
        });
      },
    });
    createdImgs.push(node);
  }
  return node;
}

(globalThis as Record<string, unknown>).document = {
  createElement: (tag: string) => makeEl(tag),
  activeElement: null,
};

const winListeners = new Map<string, Listener[]>();
const winStub = {
  addEventListener(t: string, fn: Listener) {
    const list = winListeners.get(t);
    if (list) list.push(fn); else winListeners.set(t, [fn]);
  },
  removeEventListener(t: string, fn: Listener) {
    const list = winListeners.get(t);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  },
  dispatch(t: string, ev: Record<string, unknown> = {}) {
    const e = {
      key: '', target: null, metaKey: false, ctrlKey: false, altKey: false,
      shiftKey: false, repeat: false,
      preventDefault: () => { prevented += 1; }, stopPropagation: () => {}, ...ev,
    };
    for (const fn of [...(winListeners.get(t) ?? [])]) fn(e);
  },
};
let prevented = 0;
(globalThis as Record<string, unknown>).window = winStub;

const issued: string[] = [];
const revoked: string[] = [];
(URL as unknown as { revokeObjectURL(u: string): void }).revokeObjectURL =
  (u: string) => { revoked.push(u); };

// --- extensionless-import + CSS resolver ------------------------------------

interface ResolveCtx { parentURL?: string }
type NextResolve = (specifier: string, context: ResolveCtx) => unknown;
const nodeModule = (await import('node' + ':module')) as {
  registerHooks?: (hooks: {
    resolve: (specifier: string, context: ResolveCtx, next: NextResolve) => unknown;
  }) => void;
};
nodeModule.registerHooks?.({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.css')) {
      return { url: 'data:text/javascript,', shortCircuit: true };
    }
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

const cullMod = (await import('./cull' + '.ts')) as typeof import('./cull');
const { buildCullView, metaLine } = cullMod;

// --- tiny harness -----------------------------------------------------------

let passed = 0;
let failed = 0;

function check(cond: boolean, msg: string): void {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`FAIL: ${msg}`);
  }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const settleAll = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await tick();
};

// --- DOM query helpers ------------------------------------------------------

function walk(n: StubEl, out: StubEl[], cls: string): void {
  if (n.classList.contains(cls)) out.push(n);
  for (const k of n.children) walk(k, out, cls);
}
function byClass(scope: StubEl, cls: string): StubEl[] {
  const out: StubEl[] = [];
  walk(scope, out, cls);
  return out;
}
function one(scope: StubEl, cls: string): StubEl {
  const all = byClass(scope, cls);
  if (all.length !== 1) throw new Error(`expected 1 .${cls}, found ${all.length}`);
  return all[0];
}
const visible = (n: StubEl): boolean => n.style.display !== 'none';

// --- fake catalog + recording LibraryHooks ----------------------------------

function mkMeta(model: string): ImageMeta {
  return {
    camera_make: 'Canon', camera_model: model,
    iso: 400, exposure_time_s: 1 / 250, f_number: 2.8, focal_mm: 50,
    lens: 'EF 24-70mm f/2.8L', captured_at: null,
  };
}

const N = 24;
const photos: PhotoEntry[] = [];
for (let i = 0; i < N; i++) {
  photos.push({
    id: `p${String(i).padStart(2, '0')}`,
    name: `IMG_${String(1000 + i)}.CR3`,
    addedAt: 1700000000000 + i * 1000,
    capturedAt: 1690000000000 + i * 60000,
    meta: i % 3 === 0 ? mkMeta('EOS R5') : null,
    width: 6000, height: 4000,
    rating: (i % 6) as Rating,
    flag: i === 2 ? 'pick' : i === 3 ? 'reject' : 'none',
  } as unknown as PhotoEntry);
}

let viewState: string = 'cull';
let currentId: string | null = null;
let urlSeq = 0;
let filterOut = new Set<string>();

const calls = {
  thumb: [] as string[],
  rate: [] as [string, Rating][],
  setFlag: [] as [string, Flag][],
  open: [] as string[],
  setView: [] as string[],
  embedded: [] as string[],
  full: [] as string[],
};

const changeCbs: (() => void)[] = [];
const fire = (): void => { for (const cb of [...changeCbs]) cb(); };
const listOf = (): PhotoEntry[] => photos.filter((p) => !filterOut.has(p.id));
const photoIndex = (id: string): number => photos.findIndex((p) => p.id === id);

const fakeLib = {
  view: () => viewState as AppView,
  setView: (v: AppView) => { calls.setView.push(v as string); viewState = v as string; },
  list: () => listOf(),
  sort: () => ({ key: 'addedAt' as SortKey, desc: false }),
  setSort: () => {},
  filter: () => ({ minRating: 0, flags: null, text: '' } as unknown as LibraryFilter),
  setFilter: () => {},
  currentId: () => currentId,
  openPhoto: (id: string) => {
    calls.open.push(id);
    currentId = id;
    viewState = 'develop';
    return Promise.resolve();
  },
  rate: (id: string, rating: Rating) => {
    calls.rate.push([id, rating]);
    const i = photoIndex(id);
    if (i >= 0) photos[i] = { ...photos[i], rating };
    fire();
  },
  setFlag: (id: string, flag: Flag) => {
    calls.setFlag.push([id, flag]);
    const i = photoIndex(id);
    if (i >= 0) photos[i] = { ...photos[i], flag };
    fire();
  },
  thumbnailUrl: (id: string) => {
    calls.thumb.push(id);
    if (id === 'p23') return Promise.resolve(null); // no thumbnail yet
    urlSeq += 1;
    const u = `blob:cull-${id}-${urlSeq}`;
    issued.push(u);
    return Promise.resolve(u);
  },
  importFiles: () => Promise.resolve(),
  importDirectory: () => Promise.resolve(),
  removeFromCatalog: () => Promise.resolve(),
  onCatalogChange: (cb: () => void) => {
    changeCbs.push(cb);
    return () => {
      const i = changeCbs.indexOf(cb);
      if (i >= 0) changeCbs.splice(i, 1);
    };
  },
};

/** Optional 1:1 pixel host (the seam cull.ts probes for). */
let embeddedScale = 1;
let embeddedNull = false;
const fakeHost = {
  embeddedPreview: (id: string) => {
    calls.embedded.push(id);
    if (embeddedNull) return Promise.resolve(null);
    return Promise.resolve({
      blob: null,
      image: makeEl('img') as unknown as CanvasImageSource,
      width: Math.round(6000 * embeddedScale),
      height: Math.round(4000 * embeddedScale),
      scale: embeddedScale,
      source: 'embedded-preview' as const,
    });
  },
  fullPreview: (id: string) => {
    calls.full.push(id);
    return Promise.resolve({
      blob: null,
      image: makeEl('img') as unknown as CanvasImageSource,
      width: 6000, height: 4000, scale: 1, source: 'full-decode' as const,
    });
  },
};

const hooks = { library: fakeLib, cull: fakeHost } as unknown as UiHooks;

// --- build ------------------------------------------------------------------

const mount = makeEl('div');
const view = buildCullView(mount as unknown as HTMLElement, hooks);
await settleAll();

const root = mount.children[0];
const hud = one(root, 'lcull-hud');
const stage = one(root, 'lcull-stage');
const foot = one(root, 'lcull-foot');
const nameEl = one(hud, 'lcull-name');
const counter = one(hud, 'lcull-counter');
const metaEl = one(foot, 'lcull-meta');
const starEls = byClass(one(foot, 'lcull-stars'), 'lcull-star');
const pickBtn = one(foot, 'lcull-flag-pick');
const rejectBtn = one(foot, 'lcull-flag-reject');
const unflagBtn = one(foot, 'lcull-flag-none');
const paneA = one(root, 'lcull-pane-a');
const paneB = one(root, 'lcull-pane-b');
const imgA = one(paneA, 'lcull-img');
const imgB = one(paneB, 'lcull-img');
const loupeEl = one(stage, 'lcull-loupe');
const loupeCanvas = one(loupeEl, 'lcull-loupe-canvas');
const loupeBadge = one(loupeEl, 'lcull-loupe-badge');
const loupeStatus = one(loupeEl, 'lcull-loupe-status');

const key = (k: string, ev: Record<string, unknown> = {}): void => {
  winStub.dispatch('keydown', { key: k, ...ev });
};

// --- 1. mount + initial chrome ----------------------------------------------
{
  check(mount.children.length === 1, 'cull view mounts a single root');
  check(root.classList.contains('lcull-root'), 'root carries the lcull-root class');
  check(visible(root), 'root is visible while the app view is cull');
  check(byClass(root, 'lcull-pane').length === 2, 'stage has two panes (single + compare)');
  check(!visible(paneB), 'the compare pane is hidden until compare mode');
  check(!visible(loupeEl), 'the loupe is hidden until it is asked for');
  check(view.currentId() === 'p00', 'cursor starts at the first photo when none is open');
  check(counter.textContent === '1 / 24', 'counter reads position and total');
  check(nameEl.textContent === 'IMG_1000.CR3', 'filename is shown');
  check(metaEl.textContent.includes('EOS R5') && metaEl.textContent.includes('ISO 400')
    && metaEl.textContent.includes('1/250 s') && metaEl.textContent.includes('f/2.8')
    && metaEl.textContent.includes('6000×4000'),
    `capture line carries camera, exposure and dims: "${metaEl.textContent}"`);
  check(byClass(foot, 'lcull-hint-pair').length >= 8, 'the key hint strip lists the bindings');
  check(imgA.src.includes('p00'), 'the first frame is showing its thumbnail object URL');
  check(byClass(one(foot, 'lcull-stars'), 'lcull-on').length === 0,
    'p00 (rating 0) shows no filled stars');
  check(unflagBtn.classList.contains('lcull-active'), 'unflagged photo highlights Unflag');
}

// --- 2. metaLine formatting --------------------------------------------------
{
  const e = { ...photos[0], meta: { ...mkMeta('EOS R5'), exposure_time_s: 2 } } as PhotoEntry;
  check(metaLine(e).includes('2 s'), 'exposures of a second or more print as seconds');
  const noMeta = { ...photos[1], width: 0, height: 0, capturedAt: null } as PhotoEntry;
  check(metaLine(noMeta) === '', 'a photo with no metadata prints an empty capture line');
  const dupe = {
    ...photos[0],
    meta: { ...mkMeta('Canon EOS R5'), lens: null, focal_mm: null, f_number: null,
      exposure_time_s: null, iso: null },
    width: 0, height: 0, capturedAt: null,
  } as PhotoEntry;
  check(metaLine(dupe) === 'Canon EOS R5', 'a doubled maker prefix is collapsed');
}

// --- 3. prefetch window ------------------------------------------------------
{
  const asked = new Set(calls.thumb);
  check(asked.has('p00') && asked.has('p01') && asked.has('p02') && asked.has('p03'),
    'the cursor and the next three frames are prefetched');
  check(!asked.has('p04'), 'prefetch stops at the radius (p04 not requested)');
  check(view.resident().length === 4, 'four object URLs are resident after mount');
}

// --- 4. navigation -----------------------------------------------------------
{
  key('ArrowRight');
  await settleAll();
  check(view.currentId() === 'p01' && counter.textContent === '2 / 24',
    'ArrowRight advances one frame');
  key('j');
  await settleAll();
  check(view.currentId() === 'p02', 'J advances one frame');
  key('ArrowLeft');
  await settleAll();
  check(view.currentId() === 'p01', 'ArrowLeft steps back');
  key('k');
  await settleAll();
  check(view.currentId() === 'p00', 'K steps back');
  key('ArrowLeft');
  check(view.currentId() === 'p00', 'ArrowLeft at the first frame stays put');
  key('End');
  await settleAll();
  check(view.currentId() === 'p23' && view.index() === 23, 'End jumps to the last frame');
  key('ArrowRight');
  check(view.currentId() === 'p23', 'ArrowRight at the last frame stays put');
  check(imgA.src === '' && visible(one(paneA, 'lcull-missing')),
    'a frame with no thumbnail yet shows the "no preview" note instead of a stale image');
  key('Home');
  await settleAll();
  check(view.currentId() === 'p00', 'Home returns to the first frame');
  check(prevented > 0, 'handled keys call preventDefault');
}

// --- 5. warm vs cold switches + eviction -------------------------------------
{
  view.select('p05');
  await settleAll();
  check(view.currentId() === 'p05', 'select() puts the cursor on a specific frame');
  const resident = view.resident();
  check(resident.includes('p08') && resident.includes('p02'),
    'the prefetch window follows the cursor in both directions');
  check(!resident.includes('p12'), 'frames outside the window are not fetched');

  const revokedBefore = revoked.length;
  view.select('p14');
  await settleAll();
  check(revoked.length > revokedBefore,
    'frames that drift outside the keep window have their object URLs revoked');
  check(!view.resident().includes('p00'), 'p00 is no longer resident after a long jump');

  // A frame already decoded switches without waiting for a load event.
  view.select('p15');
  await settleAll();
  view.select('p14');
  await view.whenSettled();
  const last = view.lastSwitch();
  check(last !== null && last.id === 'p14', 'lastSwitch() reports the frame that was shown');
  check(last !== null && last.ms >= 0 && last.ms < 1000, 'a resident frame switches immediately');
  view.select('p00');
  await settleAll();
}

// --- 6. rating -----------------------------------------------------------------
{
  key('3');
  let r = calls.rate[calls.rate.length - 1];
  check(r[0] === 'p00' && r[1] === 3, 'key 3 rates the cursor frame');
  check(byClass(one(foot, 'lcull-stars'), 'lcull-on').length === 3,
    'the star row reflects the new rating');
  key('5');
  r = calls.rate[calls.rate.length - 1];
  check(r[1] === 5, 'key 5 rates five stars');
  key('0');
  r = calls.rate[calls.rate.length - 1];
  check(r[1] === 0, 'key 0 clears the rating');
  check(byClass(one(foot, 'lcull-stars'), 'lcull-on').length === 0,
    'clearing empties the star row');
  starEls[3].dispatch('click');
  r = calls.rate[calls.rate.length - 1];
  check(r[0] === 'p00' && r[1] === 4, 'clicking the fourth star rates 4');
  starEls[3].dispatch('click');
  r = calls.rate[calls.rate.length - 1];
  check(r[1] === 0, 'clicking the current rating clears it');
}

// --- 7. flags ------------------------------------------------------------------
{
  key('p');
  let f = calls.setFlag[calls.setFlag.length - 1];
  check(f[0] === 'p00' && f[1] === 'pick', 'P picks the cursor frame');
  check(pickBtn.classList.contains('lcull-active'), 'the Pick chip lights up');
  key('x');
  f = calls.setFlag[calls.setFlag.length - 1];
  check(f[1] === 'reject', 'X rejects the cursor frame');
  check(rejectBtn.classList.contains('lcull-active') && !pickBtn.classList.contains('lcull-active'),
    'the Reject chip lights up and Pick goes out');
  check(paneA.classList.contains('lcull-rejected'), 'a rejected frame is dimmed on the stage');
  key('u');
  f = calls.setFlag[calls.setFlag.length - 1];
  check(f[1] === 'none', 'U removes the flag');
  check(!paneA.classList.contains('lcull-rejected'), 'unflagging restores the frame');
  rejectBtn.dispatch('click');
  f = calls.setFlag[calls.setFlag.length - 1];
  check(f[1] === 'reject', 'the Reject chip routes to setFlag');
  unflagBtn.dispatch('click');
  f = calls.setFlag[calls.setFlag.length - 1];
  check(f[1] === 'none', 'the Unflag chip routes to setFlag');
  pickBtn.dispatch('click');
  check(calls.setFlag[calls.setFlag.length - 1][1] === 'pick', 'the Pick chip routes to setFlag');
  key('u');
}

// --- 8. key gating ---------------------------------------------------------------
{
  const rates = calls.rate.length;
  key('4', { target: makeEl('input') });
  check(calls.rate.length === rates, 'keys are inert while typing in a field');
  key('4', { metaKey: true });
  check(calls.rate.length === rates, 'modifier chords are left to the app');
  viewState = 'library';
  key('4');
  check(calls.rate.length === rates, 'cull keys are inert outside the cull view');
  view.refresh();
  check(!visible(root), 'the cull root hides itself when the app view moves away');
  viewState = 'cull';
  view.refresh();
  await settleAll();
  check(visible(root) && view.currentId() === 'p00',
    're-entering cull shows the root again at the open photo');
}

// --- 9. loupe --------------------------------------------------------------------
{
  key('z');
  await settleAll();
  check(view.loupe().open && visible(loupeEl), 'Z opens the 1:1 loupe');
  check(calls.embedded[calls.embedded.length - 1] === 'p00',
    'the loupe asks the host for the embedded preview of the cursor frame');
  check(calls.full.length === 0, 'a full-size embedded preview does not trigger a full decode');
  check(view.loupe().scale === 1 && view.loupe().source === 'embedded-preview',
    'the loupe reports a 1:1 embedded-preview source');
  check(loupeBadge.textContent.includes('1:1') && loupeBadge.textContent.includes('embedded'),
    `the badge states the true magnification: "${loupeBadge.textContent}"`);
  check(loupeStatus.textContent === '', 'nothing to warn about when the loupe is truly 1:1');
  const ctx = loupeCanvas.getContext('2d');
  check(ctx !== null && ctx.draws.length === 1, 'the inspected region is drawn once');
  const draw = ctx!.draws[0];
  check(draw.length === 9 && draw[3] === 460 && draw[4] === 460,
    'only a 460x460 source region is rasterized, not the whole frame');
  check(typeof draw[1] === 'number' && (draw[1] as number) >= 0
    && (draw[1] as number) + 460 <= 6000, 'the source rect stays inside the frame');

  key('z');
  check(!view.loupe().open && !visible(loupeEl), 'Z again closes the loupe');

  // An embedded preview too small for 1:1 must fall back to a full decode and
  // say so while it is decoding.
  embeddedScale = 0.25;
  key('f');
  await settleAll();
  check(view.loupe().open, 'F also toggles the loupe');
  check(calls.full[calls.full.length - 1] === 'p00',
    'a 25 % preview falls back to the full decode path');
  check(view.loupe().source === 'full-decode' && view.loupe().scale === 1,
    'the loupe ends up at 1:1 from the full decode');
  key('f');

  embeddedNull = true;
  key('z');
  await settleAll();
  check(calls.full.length >= 2, 'a file with no embedded preview goes straight to the decode');
  check(view.loupe().source === 'full-decode', 'the decode result is what gets shown');
  key('z');
  embeddedNull = false;
  embeddedScale = 1;
  check(!view.loupe().open, 'the loupe is closed again');
}

// --- 10. compare mode --------------------------------------------------------------
{
  view.select('p04');
  await settleAll();
  key('c');
  await settleAll();
  check(view.compare() === 'p04', 'C pins the current frame as A');
  check(visible(paneB) && root.classList.contains('lcull-comparing'),
    'the second pane appears in compare mode');
  const labels = byClass(root, 'lcull-pane-label').filter(visible);
  check(labels.length === 2 && labels[0].textContent.startsWith('A · IMG_1004')
    && labels[1].textContent.startsWith('B · IMG_1004'),
    `both panes are labelled: ${labels.map((l) => l.textContent).join(' | ')}`);
  key('ArrowRight');
  await settleAll();
  check(view.currentId() === 'p05' && view.compare() === 'p04',
    'navigation moves the B side and leaves A pinned');
  check(imgB.src.includes('p05') && imgA.src.includes('p04'),
    'each pane shows its own frame');
  check(one(paneB, 'lcull-pane-label').textContent.includes('IMG_1005'),
    'the B label follows the cursor');
  key('2');
  const r = calls.rate[calls.rate.length - 1];
  check(r[0] === 'p05', 'rating in compare mode applies to the moving (B) frame');
  key('c');
  await settleAll();
  check(view.compare() === null && !visible(paneB), 'C again leaves compare mode');
  check(imgA.src.includes('p05'), 'the cursor frame returns to the single pane');
}

// --- 11. escape layering, develop, library ------------------------------------------
{
  key('z');
  await settleAll();
  key('c');
  await settleAll();
  check(view.loupe().open && view.compare() !== null, 'loupe and compare can be open together');
  const views = calls.setView.length;
  key('Escape');
  check(!view.loupe().open && view.compare() !== null, 'Escape closes the loupe first');
  key('Escape');
  check(view.compare() === null, 'Escape then leaves compare mode');
  check(calls.setView.length === views, 'neither Escape left the cull view');
  key('Escape');
  check(calls.setView[calls.setView.length - 1] === 'library',
    'a third Escape exits to the view cull was entered from');
  viewState = 'cull';
  view.refresh();
  await settleAll();

  key('g');
  check(calls.setView[calls.setView.length - 1] === 'library', 'G returns to the library');
  viewState = 'cull';
  view.refresh();
  await settleAll();

  view.select('p06');
  await settleAll();
  key('Enter');
  check(calls.open[calls.open.length - 1] === 'p06', 'Enter opens the cursor frame in develop');
  check(viewState === 'develop', 'opening a photo leaves cull mode');
  view.refresh();
  check(!visible(root), 'the cull root hides once develop has the photo');
}

// --- 12. catalog reconciliation -------------------------------------------------
{
  viewState = 'cull';
  view.refresh();
  await settleAll();
  check(view.currentId() === 'p06', 'returning to cull resumes at the photo develop opened');

  // An external rating change repaints the chrome without moving the cursor.
  fakeLib.rate('p06', 5);
  await settleAll();
  check(byClass(one(foot, 'lcull-stars'), 'lcull-on').length === 5
    && view.currentId() === 'p06',
    'a catalog change repaints the rating in place');

  // The cursor frame leaving the filtered list keeps the position, not the id.
  filterOut = new Set(['p06']);
  fire();
  await settleAll();
  check(view.currentId() === 'p07' && counter.textContent.endsWith('/ 23'),
    `a vanished cursor frame keeps the position (now ${view.currentId()})`);
  filterOut = new Set();
  fire();
  await settleAll();
  check(counter.textContent.endsWith('/ 24'), 'restoring the filter restores the count');

  // Empty catalog.
  filterOut = new Set(photos.map((p) => p.id));
  fire();
  await settleAll();
  check(view.currentId() === null && counter.textContent === '0 / 0',
    'an empty list clears the cursor');
  check(visible(one(root, 'lcull-empty')), 'the empty state is shown');
  filterOut = new Set();
  fire();
  await settleAll();
  check(view.currentId() !== null && !visible(one(root, 'lcull-empty')),
    'photos coming back restore the stage');
}

// --- 13. destroy ---------------------------------------------------------------------
{
  const subsBefore = changeCbs.length;
  view.destroy();
  check(mount.children.length === 0, 'destroy unmounts the cull view');
  check(changeCbs.length === subsBefore - 1, 'destroy unsubscribes from onCatalogChange');
  const rates = calls.rate.length;
  key('5');
  check(calls.rate.length === rates, 'the keyboard handler is gone after destroy');
  check((winListeners.get('keydown') ?? []).length === 0, 'no window keydown listener leaks');
  check(view.resident().length === 0, 'no object URL is still held');
  view.destroy(); // idempotent
  check(mount.children.length === 0, 'destroy is idempotent');
}

// --- 14. thumbnail-only loupe (no host hook) ---------------------------------------
// Built after the first view is destroyed so the window key it dispatches
// reaches exactly one view.
{
  const bare = { library: fakeLib } as unknown as UiHooks;
  const mount2 = makeEl('div');
  const v2 = buildCullView(mount2 as unknown as HTMLElement, bare);
  await settleAll();
  const root2 = mount2.children[0];
  const embeddedBefore = calls.embedded.length;
  key('z');
  await settleAll();
  check(calls.embedded.length === embeddedBefore,
    'without the host hook the loupe never asks for an embedded preview');
  check(v2.loupe().open, 'the loupe still opens');
  check(v2.loupe().source === 'thumbnail',
    'the loupe falls back to the catalog thumbnail');
  check(one(one(root2, 'lcull-loupe'), 'lcull-loupe-badge').textContent.includes('thumbnail'),
    'the badge says it is a thumbnail, not a 1:1');
  check(one(one(root2, 'lcull-loupe'), 'lcull-loupe-status').textContent.includes('host'),
    'the status explains why 1:1 is unavailable');
  check(v2.loupe().scale > 0 && v2.loupe().scale < 0.2,
    `the reported magnification is the real one (${v2.loupe().scale.toFixed(3)})`);
  const ctx2 = one(one(root2, 'lcull-loupe'), 'lcull-loupe-canvas').getContext('2d');
  check(ctx2 !== null && ctx2.draws.length === 1,
    'the thumbnail region is still drawn, not left blank');
  v2.destroy();
  check(mount2.children.length === 0, 'the second view unmounts');
  check(v2.resident().length === 0, 'the second view released its object URLs');
}

// --- 15. bitmap + object-URL accounting over a 200-photograph pass ------------------
// The loupe is the only place cull mode rasterizes anything, and it does so
// through createImageBitmap. This walks a 200-frame catalog with the loupe
// open and counts what is alive: the source cache must stay one entry deep
// (dropped when the cursor moves), and no pass may leave a bitmap behind.
{
  let liveBitmaps = 0;
  let peakBitmaps = 0;
  let madeBitmaps = 0;
  (globalThis as Record<string, unknown>).createImageBitmap = (
    _b: unknown, _sx: number, _sy: number, sw: number, sh: number,
  ) => {
    liveBitmaps += 1;
    madeBitmaps += 1;
    if (liveBitmaps > peakBitmaps) peakBitmaps = liveBitmaps;
    let closed = false;
    return Promise.resolve({
      width: sw,
      height: sh,
      close: () => {
        if (closed) return;
        closed = true;
        liveBitmaps -= 1;
      },
    });
  };

  const PASS = 200;
  const passPhotos: PhotoEntry[] = [];
  for (let i = 0; i < PASS; i++) {
    passPhotos.push({
      id: `q${String(i).padStart(3, '0')}`,
      name: `PASS_${String(i).padStart(4, '0')}.CR3`,
      addedAt: 1700000000000 + i * 1000,
      capturedAt: 1690000000000 + i * 60000,
      meta: mkMeta('EOS R5'),
      width: 6000, height: 4000,
      rating: 0, flag: 'none',
    } as unknown as PhotoEntry);
  }
  const passCalls = { embedded: [] as string[] };
  const passLib = {
    ...fakeLib,
    list: () => passPhotos,
    currentId: () => null,
    thumbnailUrl: (id: string) => {
      urlSeq += 1;
      const u = `blob:pass-${id}-${urlSeq}`;
      issued.push(u);
      return Promise.resolve(u);
    },
    onCatalogChange: () => () => {},
  };
  const passHost = {
    // A blob source, so the loupe takes the createImageBitmap path the shipped
    // app takes for a real embedded preview.
    embeddedPreview: (id: string) => {
      passCalls.embedded.push(id);
      return Promise.resolve({
        blob: {} as unknown as Blob,
        image: null,
        width: 6000, height: 4000, scale: 1,
        source: 'embedded-preview' as const,
      });
    },
  };
  viewState = 'cull';
  const passMount = makeEl('div');
  const v3 = buildCullView(
    passMount as unknown as HTMLElement,
    { library: passLib, cull: passHost } as unknown as UiHooks,
  );
  await settleAll();
  const passStage = one(passMount.children[0], 'lcull-stage');

  key('z');
  await settleAll();
  check(v3.loupe().open && v3.loupe().source === 'embedded-preview',
    'the 200-frame pass runs with the loupe open on the embedded preview');

  // Many pointer moves inside ONE frame: the source cache means one host call.
  const embeddedAtFrame = passCalls.embedded.length;
  for (let i = 0; i < 8; i++) {
    passStage.dispatch('pointermove', { clientX: 100 + i * 20, clientY: 100 + i * 10 });
    await tick();
    await new Promise((r) => setTimeout(r, 20));
  }
  check(passCalls.embedded.length === embeddedAtFrame,
    `eight pointer moves re-read no pixels (${passCalls.embedded.length - embeddedAtFrame} host calls)`);
  check(peakBitmaps <= 2,
    `pointer moves never stack bitmaps (peak ${peakBitmaps} live)`);

  let peakResident = 0;
  const embeddedBeforePass = passCalls.embedded.length;
  for (let i = 1; i < PASS; i++) {
    key('j');
    await settleAll();
    const r = v3.resident().length;
    if (r > peakResident) peakResident = r;
  }
  check(v3.currentId() === passPhotos[PASS - 1].id,
    `the pass reached the last of ${PASS} photographs`);
  check(passCalls.embedded.length - embeddedBeforePass === PASS - 1,
    'the loupe re-resolves exactly once per frame: the cache is per photograph');
  check(peakBitmaps <= 2,
    `peak live ImageBitmaps over the ${PASS}-photograph pass: ${peakBitmaps}`);
  check(liveBitmaps === 1,
    `only the frame under the loupe holds a bitmap after the pass (${liveBitmaps})`);
  // One render on open, one per pointer move, one per frame: nothing else
  // rasterizes, and prefetching a neighbour never does.
  check(madeBitmaps === 1 + 8 + (PASS - 1),
    `one bitmap per render, nothing speculative (${madeBitmaps} for ${8 + PASS} renders)`);
  check(peakResident <= 13,
    `resident thumbnails stay inside the keep window (peak ${peakResident} object URLs)`);

  key('z');
  await settleAll();
  check(liveBitmaps === 0, 'closing the loupe closes its bitmap');
  const residentAtEnd = v3.resident().length;
  v3.destroy();
  await settleAll();
  check(v3.resident().length === 0 && residentAtEnd <= 13,
    'the pass view released every object URL it held');
  console.log(`  cull 200-frame pass: peak ${peakBitmaps} live bitmap(s), `
    + `${madeBitmaps} created, peak ${peakResident} resident object URLs`);
  delete (globalThis as Record<string, unknown>).createImageBitmap;
}

// --- 16. object-URL audit -------------------------------------------------------------
{
  await settleAll();
  const issuedSorted = [...new Set(issued)].sort();
  const revokedSorted = [...new Set(revoked)].sort();
  check(issuedSorted.length === revokedSorted.length
    && issuedSorted.every((u, i) => u === revokedSorted[i]),
    `every issued object URL was revoked (${issuedSorted.length} issued, `
    + `${revokedSorted.length} revoked, ${revoked.length} calls)`);
}

// --- summary ---------------------------------------------------------------------------

console.log(`\ncull ui selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  const proc = (globalThis as Record<string, unknown>).process as { exitCode?: number } | undefined;
  if (proc) proc.exitCode = 1;
  throw new Error('selftest failed');
}
