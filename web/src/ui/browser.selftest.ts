// Film & style browser selftest: node web/src/ui/browser.selftest.ts
// Headless stub-hooks harness following web/src/ui/library.selftest.ts: a
// minimal DOM stand-in plus a recording UiHooks fake (with stubbed
// requestAnimationFrame and IntersectionObserver) drive buildRail without a
// browser. Uses only erasable TypeScript syntax so node's type stripping
// executes it directly; module specifiers are built at runtime and CSS
// side-effect imports are short-circuited to empty modules.
// Covers: tab switching, film type chips, commit paths (patch / applyPreset),
// hover stage preview + the 100 % detail inset, the composed render state,
// the rAF render queue budget, the byte cache, the no-photo placeholder,
// preset save/delete/import/export and destroy cleanup.

import type {
  EditState, FilmStock, PatchOpts, Preset, ThumbMode, UiHooks,
} from '../types';

// --- minimal DOM stub (installed before the UI modules are imported) --------

type Listener = (e: unknown) => void;

interface StubEl {
  tagName: string;
  className: string;
  textContent: string;
  value: string;
  type: string;
  title: string;
  placeholder: string;
  accept: string;
  innerHTML: string;
  href: string;
  download: string;
  width: number;
  height: number;
  maxLength: number;
  tabIndex: number;
  scrollTop: number;
  files: { size: number; text(): Promise<string> }[] | null;
  children: StubEl[];
  parentEl: StubEl | null;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  listeners: Map<string, Listener[]>;
  classList: {
    add(c: string): void;
    remove(c: string): void;
    toggle(c: string, force?: boolean): void;
    contains(c: string): boolean;
  };
  append(...kids: StubEl[]): void;
  remove(): void;
  addEventListener(type: string, fn: Listener, opts?: unknown): void;
  removeEventListener(type: string, fn: Listener): void;
  setAttribute(k: string, v: string): void;
  getContext(kind: string): unknown;
  click(): void;
  dispatch(type: string, ev?: Record<string, unknown>): void;
}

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
    placeholder: '',
    accept: '',
    innerHTML: '',
    href: '',
    download: '',
    width: 0,
    height: 0,
    maxLength: 0,
    tabIndex: -1,
    scrollTop: 0,
    files: null,
    children: [],
    parentEl: null,
    style: {},
    dataset: {},
    attrs: {},
    listeners: new Map(),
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
    setAttribute(k, v) { node.attrs[k] = v; },
    getContext() { return null; }, // no pixel sink under node: paint() no-ops
    click() { node.dispatch('click'); },
    dispatch(t, ev = {}) {
      const e = {
        button: 0, clientX: 0, clientY: 0, shiftKey: false, pointerId: 1,
        deltaX: 0, deltaY: 0, key: '', target: null,
        metaKey: false, ctrlKey: false, altKey: false, repeat: false,
        preventDefault: () => {}, stopPropagation: () => {}, ...ev,
      };
      for (const fn of [...(node.listeners.get(t) ?? [])]) fn(e);
    },
  } as StubEl;
  return node;
}

(globalThis as Record<string, unknown>).document = {
  createElement: (tag: string) => makeEl(tag),
  activeElement: null,
};
(globalThis as Record<string, unknown>).window = {
  addEventListener() {}, removeEventListener() {},
};

// requestAnimationFrame under our control: frames only advance when the test
// calls frame(), so the per-frame render budget is observable.
const rafQueue: (() => void)[] = [];
(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void): number => {
  rafQueue.push(cb);
  return rafQueue.length;
};
function frame(): void {
  const batch = rafQueue.splice(0, rafQueue.length);
  for (const cb of batch) cb();
}
function frames(n: number): void {
  for (let i = 0; i < n; i++) frame();
}
function drain(limit = 40): number {
  let n = 0;
  while (rafQueue.length > 0 && n < limit) { frame(); n += 1; }
  return n;
}

// IntersectionObserver stub: observe() reports the element as intersecting
// unless it is in `hidden`, so "off-screen tiles are not rendered" is testable.
const hidden = new Set<unknown>();
const observed = new Set<unknown>();
type IoCb = (entries: { target: unknown; isIntersecting: boolean }[]) => void;
const ioCbs: IoCb[] = [];
class StubIntersectionObserver {
  cb: IoCb;
  constructor(cb: IoCb) { this.cb = cb; ioCbs.push(cb); }
  observe(t: unknown): void {
    observed.add(t);
    this.cb([{ target: t, isIntersecting: !hidden.has(t) }]);
  }
  unobserve(t: unknown): void { observed.delete(t); }
  disconnect(): void { observed.clear(); }
}
(globalThis as Record<string, unknown>).IntersectionObserver = StubIntersectionObserver;

// ImageData is absent under node; paint() checks for it and skips the draw.
(globalThis as Record<string, unknown>).Blob = class {
  parts: unknown[];
  constructor(parts: unknown[]) { this.parts = parts; }
};
(URL as unknown as { createObjectURL(b: unknown): string }).createObjectURL = () => 'blob:fake';
(URL as unknown as { revokeObjectURL(u: string): void }).revokeObjectURL = () => {};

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

const types = (await import('../types' + '.ts')) as typeof import('../types');
const filmMod = (await import('../film/index' + '.ts')) as typeof import('../film/index');
const railMod = (await import('./rail' + '.ts')) as typeof import('./rail');
const { DEFAULT_EDIT_STATE } = types;
const { FILM_STOCKS } = filmMod;
const { buildRail } = railMod;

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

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

// --- recording UiHooks stub -------------------------------------------------

interface RenderCall { state: EditState; w: number; h: number; mode: ThumbMode | undefined }

let state: EditState = clone(DEFAULT_EDIT_STATE);
let imageLoaded = true;
let currentPhotoId: string | null = 'photo-1';
let dims: { width: number; height: number } | null = { width: 5760, height: 3840 };

const renders: RenderCall[] = [];
const patches: { partial: Partial<EditState>; opts?: PatchOpts }[] = [];
const previews: (string | null)[] = [];
const applied: string[] = [];
const deleted: string[] = [];
const saved: string[] = [];
const toasts: string[] = [];
const imported: string[] = [];
let exportCount = 0;

const stateCbs: ((s: EditState) => void)[] = [];
const catalogCbs: (() => void)[] = [];

let presets: Preset[] = [
  { id: 'builtin-a', name: 'Portra Warmth', builtin: true, state: preState('kodak-portra-400', 0.25) },
  { id: 'builtin-b', name: 'Street Tri-X', builtin: true, state: preState('kodak-tri-x-400', 0.1) },
  { id: 'user-1', name: 'My Look', builtin: false, state: preState('fuji-velvia-50', -0.2) },
];

function preState(stock: string, ev: number): EditState {
  const s = clone(DEFAULT_EDIT_STATE);
  s.filmStockId = stock;
  s.exposureEv = ev;
  s.contrast = 12;
  return s;
}

function emit(): void {
  for (const cb of [...stateCbs]) cb(state);
}

const hooks = {
  getState: () => state,
  subscribe: (cb: (s: EditState) => void) => {
    stateCbs.push(cb);
    return () => {
      const i = stateCbs.indexOf(cb);
      if (i >= 0) stateCbs.splice(i, 1);
    };
  },
  patch: (partial: Partial<EditState>, opts?: PatchOpts) => {
    patches.push({ partial, opts });
    state = { ...state, ...partial };
    emit();
  },
  getImageDims: () => dims,
  listStocks: (): FilmStock[] => FILM_STOCKS,
  listPresets: () => presets,
  savePreset: (name: string) => {
    saved.push(name);
    presets = [...presets, { id: `user-${presets.length}`, name, builtin: false, state: clone(state) }];
  },
  applyPreset: (id: string) => {
    applied.push(id);
    const p = presets.find((x) => x.id === id);
    if (p) { state = { ...clone(p.state), grainSeed: state.grainSeed, crop: state.crop }; emit(); }
  },
  deletePreset: (id: string) => {
    deleted.push(id);
    presets = presets.filter((p) => p.id !== id);
  },
  importPresetsJson: (json: string) => { imported.push(json); return 2; },
  exportPresetsJson: () => { exportCount += 1; return '{"presets":[]}'; },
  hasImage: () => imageLoaded,
  renderPreview: (s: EditState, w: number, h: number, mode?: ThumbMode) => {
    renders.push({ state: s, w, h, mode });
    return new Uint8ClampedArray(w * h * 4);
  },
  setStockPreview: (id: string | null) => { previews.push(id); },
  library: {
    currentId: () => currentPhotoId,
    onCatalogChange: (cb: () => void) => {
      catalogCbs.push(cb);
      return () => {
        const i = catalogCbs.indexOf(cb);
        if (i >= 0) catalogCbs.splice(i, 1);
      };
    },
  },
} as unknown as UiHooks;

// --- build ------------------------------------------------------------------

const rail = buildRail(hooks, { toast: (m) => { toasts.push(m); } });
const root = rail.el as unknown as StubEl;

const tabBtns = byClass(one(root, 'lui-br-tabs'), 'lui-seg-btn');
const panes = byClass(root, 'lui-br-pane');
const filmPane = panes[0];
const stylePane = panes[1];
const chips = byClass(root, 'lui-br-chip');
const grids = byClass(root, 'lui-br-grid');
const filmGrid = grids[0];
const styleGrid = grids[1];

const filmTiles = (): StubEl[] =>
  byClass(filmGrid, 'lui-br-tile');
const styleTiles = (): StubEl[] =>
  byClass(styleGrid, 'lui-br-tile');
const tileById = (scope: StubEl, id: string): StubEl => {
  const t = byClass(scope, 'lui-br-tile').find((n) => n.dataset.tileId === id);
  if (!t) throw new Error(`no tile for "${id}"`);
  return t;
};
const shownFilmTiles = (): StubEl[] => filmTiles().filter(visible);

// --- 1. structure -----------------------------------------------------------
{
  check(root.classList.contains('lui-browser'), 'rail root carries the browser class');
  check(tabBtns.length === 2 && tabBtns[0].textContent === 'Film'
    && tabBtns[1].textContent === 'Styles', 'segmented tab bar offers Film and Styles');
  check(tabBtns[0].classList.contains('lui-active'), 'Film tab starts active');
  check(visible(filmPane) && !visible(stylePane), 'film pane visible, styles pane hidden');
  const tabsIdx = root.children.findIndex((c) => c.classList.contains('lui-br-tabs'));
  check(tabsIdx === 0, 'the tab bar is the first thing in the rail, not the last');
  check(chips.length === 4 && chips.map((c) => c.textContent).join(',') === 'All,Colour,Slide,B&W',
    'four film type chips in order');
  check(chips[0].classList.contains('lui-active'), 'the All chip starts active');
  check(filmTiles().length === FILM_STOCKS.length + 1,
    `film grid has one tile per stock plus clean digital (${FILM_STOCKS.length + 1})`);
  check(filmTiles()[0].dataset.tileId === '' && filmTiles()[0].classList.contains('lui-br-clean'),
    'the clean digital tile is first');
  check(one(filmTiles()[0], 'lui-br-name').textContent === 'Clean digital',
    'clean tile is named "Clean digital"');
  const portra = tileById(filmGrid, 'kodak-portra-400');
  check(one(portra, 'lui-br-name').textContent === 'Portra 400', 'film tile shows the stock name');
  check(one(portra, 'lui-br-sub').textContent === 'Kodak', 'film tile shows the maker');
  check(one(portra, 'lui-br-canister-body').textContent === '400', 'canister badge carries the ISO');
  check(one(portra, 'lui-br-canister').classList.contains('lui-br-mk-kodak'),
    'Kodak stock gets the Kodak canister colour class');
  check(one(tileById(filmGrid, 'fuji-velvia-50'), 'lui-br-canister')
    .classList.contains('lui-br-mk-fuji'), 'Fujifilm stock gets the Fujifilm colour class');
  check(one(tileById(filmGrid, 'ilford-hp5-400'), 'lui-br-canister')
    .classList.contains('lui-br-mk-ilford'), 'Ilford stock gets the Ilford colour class');
  check(one(tileById(filmGrid, 'cinestill-800t'), 'lui-br-canister')
    .classList.contains('lui-br-mk-cinestill'), 'CineStill stock gets the CineStill colour class');
  check(portra.dataset.filmType === 'color-negative', 'film tile records its type for filtering');
  check(byClass(portra, 'lui-br-canvas').length === 1 && byClass(portra, 'lui-br-inset').length === 1,
    'each tile owns a thumbnail canvas and a detail inset');
  check(!visible(one(portra, 'lui-br-inset')), 'the detail inset starts hidden');
  check(observed.size === filmTiles().length + styleTiles().length,
    'every tile is observed for visibility');
}

// --- 2. render queue --------------------------------------------------------
{
  check(renders.length === 0, 'building the browser renders nothing synchronously');
  check(rafQueue.length === 1, 'the initial pass schedules exactly one frame, not one per tile');
  frame();
  check(renders.length === 4, `at most 4 tiles render per frame (got ${renders.length})`);
  frame();
  check(renders.length === 8, 'the next frame renders the next 4 tiles');
  const budget = renders.length;
  drain();
  check(renders.length > budget && renders.length === FILM_STOCKS.length + 1,
    `draining the queue renders every visible film tile once (${renders.length})`);
  check(rafQueue.length === 0, 'the queue stops scheduling frames when it is empty');

  const r = renders[0];
  check(r.mode === 'fit', 'tiles render in fit mode');
  check(r.w <= 320 && r.w > 24, `tile render width is capped and sane (${r.w})`);
  check(Math.abs((r.w / r.h) - (5760 / 3840)) < 0.05,
    'tile render size follows the photo aspect, not a fixed box');
}

// --- 3. composed render state ----------------------------------------------
{
  state = { ...state, rotateDeg: 3, orient: 90, flipH: true, grainSeed: 12345 };
  state.crop = { x: 0.1, y: 0.2, w: 0.6, h: 0.5 };
  renders.length = 0;
  rail.refresh();
  drain();
  const byStock = new Map<string | null, EditState>();
  for (const c of renders) byStock.set(c.state.filmStockId, c.state);
  check(byStock.has(null), 'the clean tile renders with filmStockId null');
  check(byStock.get('kodak-portra-400')?.filmStockId === 'kodak-portra-400',
    'a film tile renders with its own stock id swapped into the current state');
  const p = byStock.get('kodak-portra-400');
  check(!!p && p.rotateDeg === 3 && p.orient === 90 && p.flipH === true,
    'film tile state keeps the current geometry');
  check(!!p && p.crop !== null && p.crop.w === 0.6 && p.grainSeed === 12345,
    'film tile state keeps the current crop and grain seed');
  check(renders.every((c) => c.state.exposureEv === state.exposureEv
    && c.state.contrast === state.contrast),
    'film tiles inherit the current light/tone edit');
  check(renders.every((c) => c.state.grainAmount === state.grainAmount),
    'tiles carry the real grain amount; the pipeline rescales grain to the '
    + 'resolution each tile renders at, so no state fudging happens here');
  const aspect = renders[0].w / renders[0].h;
  check(Math.abs(aspect - ((3840 * 0.6) / (5760 * 0.5))) < 0.35,
    `crop + 90 degree orientation changes the tile aspect (${aspect.toFixed(2)})`);
}

// --- 4. film type chips -----------------------------------------------------
{
  chips[1].dispatch('click'); // Colour
  check(chips[1].classList.contains('lui-active') && !chips[0].classList.contains('lui-active'),
    'clicking a chip moves the active marker');
  const shown = shownFilmTiles();
  const negCount = FILM_STOCKS.filter((s) => s.type === 'color-negative').length;
  check(shown.length === negCount + 1,
    `Colour shows the colour-negative stocks plus clean digital (${shown.length})`);
  check(shown.every((t) => t.dataset.filmType === undefined
    || t.dataset.filmType === 'color-negative'), 'no slide or B&W tile survives the Colour chip');

  chips[2].dispatch('click'); // Slide
  const slideCount = FILM_STOCKS.filter((s) => s.type === 'color-slide').length;
  check(shownFilmTiles().length === slideCount + 1, 'Slide filters down to the slide stocks');
  check(!visible(tileById(filmGrid, 'kodak-portra-400')), 'a negative stock hides under Slide');

  chips[3].dispatch('click'); // B&W
  const bwCount = FILM_STOCKS.filter((s) => s.type === 'bw-negative').length;
  check(shownFilmTiles().length === bwCount + 1, 'B&W filters down to the monochrome stocks');
  check(visible(tileById(filmGrid, 'ilford-hp5-400')), 'HP5 is visible under B&W');

  renders.length = 0;
  drain();
  check(renders.length === 0, 'already-rendered tiles do not re-render when a chip changes');

  chips[0].dispatch('click'); // All
  check(shownFilmTiles().length === FILM_STOCKS.length + 1, 'All restores every film tile');
}

// --- 5. cache ---------------------------------------------------------------
{
  renders.length = 0;
  rail.refresh();
  drain();
  check(renders.length === 0, 'a refresh with unchanged state renders nothing');

  const before = renders.length;
  state = { ...state, exposureEv: 1 };
  emit();
  await sleep(300); // debounce
  drain();
  const afterEdit = renders.length;
  check(afterEdit > before, 'an edit invalidates the tiles and re-renders them');

  state = { ...state, exposureEv: 0 };
  emit();
  await sleep(300);
  renders.length = 0;
  drain();
  check(renders.length === 0,
    'returning to a previously rendered look is served from the byte cache');
}

// --- 6. debounce ------------------------------------------------------------
{
  renders.length = 0;
  for (let i = 1; i <= 6; i++) {
    state = { ...state, exposureEv: i * 0.1 };
    emit();
  }
  drain();
  check(renders.length === 0, 'a slider drag renders nothing while the debounce is open');
  await sleep(300);
  drain();
  check(renders.length === FILM_STOCKS.length + 1,
    'the drag collapses into a single re-render pass over the visible tiles');
  state = { ...state, exposureEv: 0 };
  emit();
  await sleep(300);
  drain();
}

// --- 7. off-screen tiles ----------------------------------------------------
{
  const target = tileById(filmGrid, 'kodak-gold-200');
  for (const cb of ioCbs) cb([{ target, isIntersecting: false }]);
  state = { ...state, contrast: 7 };
  emit();
  await sleep(300);
  renders.length = 0;
  drain();
  check(renders.length > 0 && renders.every((c) => c.state.filmStockId !== 'kodak-gold-200'),
    'a tile scrolled out of view is not rendered');
  for (const cb of ioCbs) cb([{ target, isIntersecting: true }]);
  drain();
  check(renders.some((c) => c.state.filmStockId === 'kodak-gold-200'),
    'scrolling the tile back into view renders it');
}

// --- 8. hover: detail inset only, the stage is never touched ----------------
{
  previews.length = 0;
  renders.length = 0;
  const hp5 = tileById(filmGrid, 'ilford-hp5-400');
  hp5.dispatch('pointerenter');
  check(previews.length === 0,
    'hovering a film tile leaves the photo on the stage untouched');
  check(renders.length === 0, 'the detail inset does not render immediately on hover');
  await sleep(300);
  check(renders.length === 1 && renders[0].mode === 'crop100',
    'after the dwell delay one 100 % crop render is issued');
  check(renders[0].state.filmStockId === 'ilford-hp5-400',
    'the detail inset renders the hovered stock');
  check(renders[0].state.grainAmount === state.grainAmount,
    'the 100 % inset keeps the real grain amount — that is what it is for');
  check(visible(one(hp5, 'lui-br-inset')) && hp5.classList.contains('lui-br-detail'),
    'the detail inset is revealed inside the tile');
  check(one(hp5, 'lui-br-inset-label').textContent === '100%', 'the inset is labelled 100%');

  const trix = tileById(filmGrid, 'kodak-tri-x-400');
  trix.dispatch('pointerenter');
  check(!visible(one(hp5, 'lui-br-inset')), 'moving to another tile closes the previous inset');
  check(previews.length === 0, 'moving between tiles still never touches the stage');
  trix.dispatch('pointerleave');
  await sleep(300);
  check(!visible(one(trix, 'lui-br-inset')), 'no inset appears after the pointer has left');

  renders.length = 0;
  hp5.dispatch('pointerenter');
  hp5.dispatch('pointerleave');
  await sleep(300);
  check(renders.length === 0, 'a hover shorter than the dwell delay costs no 100 % render');
  check(previews.length === 0, 'a short hover leaves the stage untouched');

  filmTiles()[0].dispatch('pointerenter');
  check(previews.length === 0, 'hovering clean digital does not touch the stage either');
  filmTiles()[0].dispatch('pointerleave');
}

// --- 9. commit --------------------------------------------------------------
{
  patches.length = 0;
  previews.length = 0;
  const velvia = tileById(filmGrid, 'fuji-velvia-50');
  velvia.dispatch('pointerenter');
  velvia.dispatch('click');
  check(patches.length === 1 && patches[0].partial.filmStockId === 'fuji-velvia-50',
    'clicking a film tile commits that stock');
  check(previews.length === 0, 'committing a stock never routes through a stage preview');
  velvia.dispatch('pointerleave');
  check(velvia.classList.contains('lui-active'), 'the committed tile gets the active ring');
  check(filmTiles().filter((t) => t.classList.contains('lui-active')).length === 1,
    'exactly one film tile is active');

  filmTiles()[0].dispatch('click');
  check(patches[patches.length - 1].partial.filmStockId === null,
    'clicking clean digital commits null');
  check(filmTiles()[0].classList.contains('lui-active')
    && !velvia.classList.contains('lui-active'), 'the active ring follows the commit');

  state = { ...state, filmStockId: 'kodak-ektar-100' };
  rail.sync(state);
  check(tileById(filmGrid, 'kodak-ektar-100').classList.contains('lui-active'),
    'an external state change moves the active ring');

  const enterTile = tileById(filmGrid, 'kodak-gold-200');
  enterTile.dispatch('keydown', { key: 'Enter' });
  check(patches[patches.length - 1].partial.filmStockId === 'kodak-gold-200',
    'Enter on a focused tile commits it');
}

// --- 10. styles tab ---------------------------------------------------------
{
  check(styleTiles().length === presets.length, 'the styles grid has one tile per preset');
  const builtin = tileById(styleGrid, 'builtin-a');
  check(one(builtin, 'lui-br-name').textContent === 'Portra Warmth', 'preset tile shows its name');
  check(one(builtin, 'lui-br-sub').textContent === 'built-in', 'built-in presets are marked');
  check(byClass(builtin, 'lui-br-del').length === 0, 'built-in presets have no delete affordance');
  const user = tileById(styleGrid, 'user-1');
  check(one(user, 'lui-br-sub').textContent === 'yours', 'user presets are marked as the user\'s');
  check(byClass(user, 'lui-br-del').length === 1, 'user presets carry a delete affordance');

  renders.length = 0;
  tabBtns[1].dispatch('click');
  check(visible(stylePane) && !visible(filmPane), 'the Styles tab swaps the panes');
  drain();
  check(renders.length === presets.length,
    `switching tabs renders the preset tiles (${renders.length})`);
  const presetRender = renders.find((c) => c.state.exposureEv === 0.25);
  check(!!presetRender, 'a preset tile renders through the preset own look');
  check(!!presetRender && presetRender.state.filmStockId === 'kodak-portra-400',
    'the preset tile carries the preset stock');
  check(!!presetRender && presetRender.state.crop !== null
    && presetRender.state.crop.w === 0.6 && presetRender.state.rotateDeg === 3
    && presetRender.state.grainSeed === 12345,
    'the preset tile keeps the CURRENT photo geometry, not the preset own framing');

  previews.length = 0;
  user.dispatch('pointerenter');
  check(previews.length === 0, 'hovering a preset tile does not touch the stage stock preview');
  user.dispatch('pointerleave');

  applied.length = 0;
  toasts.length = 0;
  tileById(styleGrid, 'builtin-b').dispatch('click');
  check(applied.length === 1 && applied[0] === 'builtin-b',
    'clicking a preset tile applies it through the store');
  check(toasts.some((t) => t.includes('Street Tri-X')), 'applying a preset toasts its name');
  check(tileById(styleGrid, 'builtin-b').classList.contains('lui-active'),
    'the applied preset tile gets the active ring');
  check(styleTiles().filter((t) => t.classList.contains('lui-active')).length === 1,
    'exactly one preset tile is active');
}

// --- 11. save, delete, import/export ----------------------------------------
{
  const input = one(stylePane, 'lui-input');
  const saveBtn = byClass(one(root, 'lui-br-save'), 'lui-btn')[0];
  input.value = '  Golden hour  ';
  saveBtn.dispatch('click');
  check(saved.length === 1 && saved[0] === 'Golden hour', 'Save trims and saves the typed name');
  check(input.value === '', 'the name field clears after saving');
  check(styleTiles().length === presets.length, 'the new preset appears as a tile');
  check(toasts.some((t) => t.includes('Golden hour')), 'saving toasts the preset name');

  input.value = 'Keyboard';
  input.dispatch('keydown', { key: 'Enter' });
  check(saved[saved.length - 1] === 'Keyboard', 'Enter in the name field saves');

  const victim = tileById(styleGrid, 'user-1');
  const before = styleTiles().length;
  one(victim, 'lui-br-del').dispatch('click');
  check(deleted[deleted.length - 1] === 'user-1', 'the delete affordance deletes that preset');
  check(styleTiles().length === before - 1, 'the deleted preset tile is gone');

  const ioBtns = byClass(one(root, 'lui-br-io'), 'lui-btn');
  check(ioBtns.length === 2 && ioBtns[0].textContent === 'Import JSON'
    && ioBtns[1].textContent === 'Export JSON', 'the overflow row offers JSON import and export');
  ioBtns[1].dispatch('click');
  check(exportCount === 1, 'Export JSON goes through hooks.exportPresetsJson');

  const fileInput = byClass(one(root, 'lui-br-io'), 'lui-btn').length >= 0
    ? one(root, 'lui-br-io').children.find((c) => c.tagName === 'INPUT' && c.type === 'file')
    : undefined;
  if (!fileInput) throw new Error('hidden preset file input missing');
  fileInput.files = [{ size: 128, text: () => Promise.resolve('{"presets":[]}') }];
  fileInput.dispatch('change');
  await sleep(10);
  check(imported.length === 1, 'choosing a file imports it through hooks.importPresetsJson');
  check(toasts.some((t) => t.includes('Imported 2 presets')), 'the import count is toasted');
}

// --- 12. no photo loaded ----------------------------------------------------
{
  tabBtns[0].dispatch('click'); // back to Film
  drain();
  imageLoaded = false;
  currentPhotoId = null;
  dims = null;
  renders.length = 0;
  rail.refresh();
  drain();
  check(renders.length === 0, 'with no photo loaded no tile calls renderPreview');
  check(filmTiles().every((t) => t.classList.contains('lui-br-noimg')),
    'every tile falls back to the placeholder');
  const hp5 = tileById(filmGrid, 'ilford-hp5-400');
  hp5.dispatch('pointerenter');
  await sleep(300);
  check(renders.length === 0, 'no 100 % inset render is attempted without a photo');
  hp5.dispatch('pointerleave');

  imageLoaded = true;
  currentPhotoId = 'photo-2';
  dims = { width: 4000, height: 6000 };
  state = clone(DEFAULT_EDIT_STATE);
  emit();
  drain();
  check(renders.length > 0, 'loading a photo renders the tiles again');
  check(!filmTiles()[0].classList.contains('lui-br-noimg'),
    'the placeholder clears once pixels arrive');
  const portrait = renders[renders.length - 1];
  check(portrait.h > portrait.w, 'a portrait photo renders portrait tiles');
}

// --- 13. photo switch invalidates -------------------------------------------
{
  renders.length = 0;
  currentPhotoId = 'photo-3';
  for (const cb of [...catalogCbs]) cb();
  drain();
  check(renders.length === FILM_STOCKS.length + 1,
    'switching photos re-renders every visible tile immediately (no debounce)');
}

// --- 14. destroy ------------------------------------------------------------
{
  const hp5 = tileById(filmGrid, 'ilford-hp5-400');
  hp5.dispatch('pointerenter');
  previews.length = 0;
  renders.length = 0;
  rail.destroy();
  check(previews.length === 0, 'destroy never touches the stage preview');
  check(observed.size === 0, 'destroy disconnects the intersection observer');
  check(stateCbs.length === 0 && catalogCbs.length === 0,
    'destroy unsubscribes from state and catalog changes');
  check(root.parentEl === null, 'destroy unmounts the rail');
  rail.refresh();
  drain();
  check(renders.length === 0, 'a destroyed browser renders nothing');
  await sleep(300);
  drain();
  check(renders.length === 0, 'no timer survives destroy');
  rail.destroy(); // idempotent
  check(previews.length === 0, 'destroy is idempotent');
}

// --- summary ------------------------------------------------------------------

console.log(`\nbrowser ui selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  const proc = (globalThis as Record<string, unknown>).process as { exitCode?: number } | undefined;
  if (proc) proc.exitCode = 1;
  throw new Error('selftest failed');
}
