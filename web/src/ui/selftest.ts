// UI module selftest (Process section + progressive disclosure + help):
// node web/src/ui/selftest.ts
// Headless stub-hooks harness: a minimal DOM stand-in plus a recording UiHooks
// stub drive buildProcessSection without a browser. Uses only erasable
// TypeScript syntax so node's type stripping executes it directly; module
// specifiers are built at runtime (extensionless static imports do not resolve
// under node and literal '.ts' specifiers are rejected by the frozen tsconfig).
// Covers: bw vs color control sets, per-control 'process.*' patch shapes and
// mergeKeys (agitation via its segmented control), double-click reset to
// DEFAULT_EDIT_STATE.process, dev-time label and hint updates, and
// (docs/product.md finding 5) the Basic/Full fold, its persistence, the help
// registry's coverage and shape, and the help popover's open/close behaviour.

import type { EditState, PatchOpts, ProcessState, UiHooks } from '../types';

// --- minimal DOM stub (installed before the UI modules are imported) --------

type Listener = (e: unknown) => void;

interface StubEl {
  tagName: string;
  className: string;
  textContent: string;
  innerHTML: string;
  value: string;
  type: string;
  title: string;
  parent: StubEl | null;
  children: StubEl[];
  style: Record<string, string> & { setProperty(k: string, v: string): void };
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
  contains(n: StubEl): boolean;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  addEventListener(type: string, fn: Listener, opts?: unknown): void;
  setPointerCapture(id: number): void;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  dispatch(type: string, ev?: Record<string, unknown>): void;
}

function makeEl(tag: string): StubEl {
  const classes = new Set<string>();
  const style: Record<string, string> = {};
  const node: StubEl = {
    tagName: tag.toUpperCase(),
    get className() { return [...classes].join(' '); },
    set className(v: string) {
      classes.clear();
      for (const c of v.split(/\s+/)) if (c) classes.add(c);
    },
    textContent: '',
    innerHTML: '',
    value: '',
    type: '',
    title: '',
    parent: null,
    children: [],
    style: Object.assign(style, {
      setProperty(k: string, v: string) { style[k] = v; },
    }),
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
      for (const k of kids) k.parent = node;
      node.children.push(...kids);
    },
    remove() {
      const p = node.parent;
      if (!p) return;
      const i = p.children.indexOf(node);
      if (i >= 0) p.children.splice(i, 1);
      node.parent = null;
    },
    contains(n) {
      for (let c: StubEl | null = n; c; c = c.parent) if (c === node) return true;
      return false;
    },
    setAttribute(k, v) { node.attrs[k] = v; },
    getAttribute: (k) => (k in node.attrs ? node.attrs[k] : null),
    addEventListener(t, fn) {
      const list = node.listeners.get(t);
      if (list) list.push(fn); else node.listeners.set(t, [fn]);
    },
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 14 }),
    dispatch(t, ev = {}) {
      const e = { button: 0, clientX: 0, clientY: 0, shiftKey: false, pointerId: 1,
        deltaX: 0, deltaY: 0, preventDefault: () => {}, stopPropagation: () => {}, ...ev };
      for (const fn of node.listeners.get(t) ?? []) fn(e);
    },
  } as StubEl;
  return node;
}

// Document-level listeners (the help popover's click-away and Escape) and a
// body to mount into: the popover falls back to document.body when there is no
// .lui-app ancestor, which is exactly this harness's situation.
const docListeners = new Map<string, Listener[]>();
const stubBody = makeEl('body');
(globalThis as Record<string, unknown>).document = {
  createElement: (tag: string) => makeEl(tag),
  body: stubBody,
  addEventListener(t: string, fn: Listener) {
    const l = docListeners.get(t);
    if (l) l.push(fn); else docListeners.set(t, [fn]);
  },
  removeEventListener(t: string, fn: Listener) {
    const l = docListeners.get(t);
    if (!l) return;
    const i = l.indexOf(fn);
    if (i >= 0) l.splice(i, 1);
  },
};
function docDispatch(type: string, ev: Record<string, unknown>): void {
  for (const fn of [...(docListeners.get(type) ?? [])]) fn(ev);
}

// Window-level listeners (the popover follows its control while the panel
// scrolls). Node's globalThis is not an EventTarget, so the harness installs
// the same shape the browser gives us.
const winListeners = new Map<string, Listener[]>();
(globalThis as Record<string, unknown>).addEventListener = (t: string, fn: Listener) => {
  const l = winListeners.get(t);
  if (l) l.push(fn); else winListeners.set(t, [fn]);
};
(globalThis as Record<string, unknown>).removeEventListener = (t: string, fn: Listener) => {
  const l = winListeners.get(t);
  if (!l) return;
  const i = l.indexOf(fn);
  if (i >= 0) l.splice(i, 1);
};
function winDispatch(type: string): void {
  for (const fn of [...(winListeners.get(type) ?? [])]) fn({});
}

// localStorage stand-in: the disclosure preference has to survive a rebuild of
// the section, which is what this harness checks.
const storeMap = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => (storeMap.has(k) ? storeMap.get(k) : null),
  setItem: (k: string, v: string) => { storeMap.set(k, String(v)); },
  removeItem: (k: string) => { storeMap.delete(k); },
};

// --- extensionless-import resolver (same trick as state/selftest.ts) --------

interface ResolveCtx { parentURL?: string }
type NextResolve = (specifier: string, context: ResolveCtx) => unknown;
const nodeModule = (await import('node' + ':module')) as {
  registerHooks?: (hooks: {
    resolve: (specifier: string, context: ResolveCtx, next: NextResolve) => unknown;
  }) => void;
};
nodeModule.registerHooks?.({
  resolve(specifier, context, next) {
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
const film = (await import('../film/index' + '.ts')) as typeof import('../film/index');
const procMod = (await import('./process' + '.ts')) as typeof import('./process');
const helpMod = (await import('./help' + '.ts')) as typeof import('./help');
const nodeFs = (await import('node' + ':fs')) as { readFileSync(p: string, enc: string): string };
const { DEFAULT_EDIT_STATE } = types;
const { FILM_STOCKS, DEVELOPERS, developmentTimeLabel } = film;
const { buildProcessSection, fmtStops } = procMod;
const {
  HELP, BASIC_CONTROLS, DISCLOSURE_KEY, LEGACY_DISCLOSURE_KEY,
  helpText, isBasic, isHelpOpen, helpPopover, readFull, writeFull,
} = helpMod;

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

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

// --- recording stub hooks ---------------------------------------------------

interface RecordedPatch { partial: Partial<EditState>; opts?: PatchOpts }

let state: EditState = clone(DEFAULT_EDIT_STATE);
const patches: RecordedPatch[] = [];
const syncs: ((s: EditState) => void)[] = [];

const hooks = {
  getState: () => state,
  patch: (partial: Partial<EditState>, opts?: PatchOpts) => {
    patches.push({ partial, opts });
    state = { ...state, ...partial };
  },
  listStocks: () => FILM_STOCKS,
} as unknown as UiHooks;

const sectionApi = buildProcessSection(hooks, {
  addSync: (fn) => { syncs.push(fn); },
});
const root = sectionApi.root as unknown as StubEl;
const runSync = (): void => { for (const fn of syncs) fn(state); };
const lastPatch = (): RecordedPatch => patches[patches.length - 1];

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
function sliderByLabel(scope: StubEl, label: string): StubEl {
  for (const sl of byClass(scope, 'lui-slider')) {
    if (one(sl, 'lui-slider-label').textContent === label) return sl;
  }
  throw new Error(`no slider labeled "${label}"`);
}
function selectByLabel(scope: StubEl, label: string): { field: StubEl; sel: StubEl } {
  for (const f of byClass(scope, 'lui-field')) {
    if (one(f, 'lui-field-label').textContent === label) {
      return { field: f, sel: f.children.find((c) => c.tagName === 'SELECT') as StubEl };
    }
  }
  throw new Error(`no select labeled "${label}"`);
}
function segmentedByLabel(scope: StubEl, label: string): { field: StubEl; btns: StubEl[] } {
  for (const f of byClass(scope, 'lui-field')) {
    if (one(f, 'lui-field-label').textContent === label
      && byClass(f, 'lui-seg').length === 1) {
      return { field: f, btns: byClass(f, 'lui-seg-btn') };
    }
  }
  throw new Error(`no segmented control labeled "${label}"`);
}
function dragTo(slider: StubEl, frac: number): void {
  const track = one(slider, 'lui-slider-track');
  track.dispatch('pointerdown', { clientX: frac * 100 });
  track.dispatch('pointerup');
}
const visible = (n: StubEl): boolean => n.style.display !== 'none';
const fullProcessShape = (p: RecordedPatch): boolean => {
  const proc = p.partial.process;
  if (!proc) return false;
  const keys: (keyof ProcessState)[] =
    ['developer', 'pushStops', 'tempC', 'agitation', 'crossProcess', 'bleachBypass'];
  return keys.every((k) => k in proc);
};

const bwBox = one(root, 'lui-process-bw');
const colorBox = one(root, 'lui-process-color');
const timeRow = one(root, 'lui-process-time');
const hintRow = one(root, 'lui-process-hint');

// --- 1. fmtStops readout ----------------------------------------------------
{
  check(fmtStops(0) === '0', 'fmtStops(0) is "0"');
  check(fmtStops(1 / 3) === '+1/3', 'fmtStops(1/3) is "+1/3"');
  check(fmtStops(4 / 3) === '+1 1/3', 'fmtStops(4/3) is "+1 1/3"');
  check(fmtStops(2) === '+2', 'fmtStops(2) is "+2"');
  check(fmtStops(-2 / 3) === '-2/3', 'fmtStops(-2/3) is "-2/3"');
  check(fmtStops(-2) === '-2', 'fmtStops(-2) is "-2"');
}

// --- 2. hidden without a stock ----------------------------------------------
{
  runSync();
  check(!visible(root), 'section hidden when no film stock is selected');
}

// --- 3. B&W stock: control set ----------------------------------------------
{
  state.filmStockId = 'ilford-hp5-400';
  runSync();
  check(visible(root), 'section visible for a bw stock');
  check(visible(bwBox) && !visible(colorBox), 'bw controls shown, color controls hidden');
  const dev = selectByLabel(bwBox, 'Developer');
  check(dev.sel.children.length === 1 + DEVELOPERS.length,
    `developer select has Standard + ${DEVELOPERS.length} developers`);
  check(dev.sel.children[0].textContent === 'Standard' && dev.sel.children[0].value === '',
    'first developer option is "Standard" (null)');
  check(byClass(bwBox, 'lui-slider').length === 2, 'bw box has push and temperature sliders');
  // Agitation is a segmented control (v0.3 design language: <=4 fixed options).
  const agi = segmentedByLabel(bwBox, 'Agitation');
  check(agi.btns.length === 4, 'agitation segmented control has 4 options');
  const agiValues = agi.btns.map((b) => b.dataset.value).join(',');
  check(agiValues === 'continuous,standard,reduced,stand',
    `agitation options in order (got ${agiValues})`);
}

// --- 4. B&W patches: shapes, mergeKeys, resets --------------------------------
{
  const push = sliderByLabel(bwBox, 'Push/pull');
  dragTo(push, 1); // right end: +3 stops
  let p = lastPatch();
  check(fullProcessShape(p), 'push patch carries the full ProcessState object');
  check(p.partial.process?.pushStops === 3, 'push drag to max patches pushStops = 3');
  check(p.opts?.mergeKey === 'process.pushStops', 'push patch mergeKey is process.pushStops');
  runSync();
  check(one(push, 'lui-slider-value').textContent === '+3', 'push readout shows "+3"');

  state.process = { ...state.process, pushStops: 4 / 3 };
  runSync();
  check(one(push, 'lui-slider-value').textContent === '+1 1/3', 'push readout shows "+1 1/3"');

  const temp = sliderByLabel(bwBox, 'Temperature');
  runSync();
  check(one(temp, 'lui-slider-value').textContent === 'std', 'bw temp shows "std" at null');
  dragTo(temp, 1);
  p = lastPatch();
  check(p.partial.process?.tempC === 26 && p.opts?.mergeKey === 'process.tempC',
    'bw temp drag to max patches tempC = 26 with process.tempC mergeKey');
  temp.dispatch('dblclick');
  p = lastPatch();
  check(fullProcessShape(p) && p.partial.process?.tempC === null,
    'temp double-click resets tempC to the default (null)');
  check(p.opts === undefined, 'reset patch is a discrete undo step (no mergeKey)');

  const dev = selectByLabel(bwBox, 'Developer');
  dev.sel.value = 'rodinal-1+50';
  dev.sel.dispatch('change');
  p = lastPatch();
  check(p.partial.process?.developer === 'rodinal-1+50'
    && p.opts?.mergeKey === 'process.developer',
    'developer select patches developer with process.developer mergeKey');
  dev.sel.value = '';
  dev.sel.dispatch('change');
  check(lastPatch().partial.process?.developer === null, '"Standard" maps back to null');

  const agi = segmentedByLabel(bwBox, 'Agitation');
  const standBtn = agi.btns.find((b) => b.dataset.value === 'stand');
  if (!standBtn) throw new Error('no "stand" segment');
  standBtn.dispatch('click');
  p = lastPatch();
  check(fullProcessShape(p) && p.partial.process?.agitation === 'stand'
    && p.opts?.mergeKey === 'process.agitation',
    'agitation segment click patches agitation with process.agitation mergeKey');
  runSync();
  check(standBtn.classList.contains('lui-active')
    && agi.btns.filter((b) => b.classList.contains('lui-active')).length === 1,
    'exactly the active agitation segment is highlighted after sync');

  const pushReset = sliderByLabel(bwBox, 'Push/pull');
  pushReset.dispatch('dblclick');
  check(lastPatch().partial.process?.pushStops === 0, 'push double-click resets to 0');
}

// --- 5. dev-time label and hint update ---------------------------------------
{
  const stock = FILM_STOCKS.find((s) => s.id === 'ilford-hp5-400');
  if (!stock) throw new Error('ilford-hp5-400 missing');
  state.process = clone(DEFAULT_EDIT_STATE.process);
  runSync();
  const label0 = timeRow.textContent;
  check(label0 === developmentTimeLabel(stock, state.process) && label0.length > 0,
    'info row shows developmentTimeLabel for the standard process');
  check(hintRow.textContent === 'standard process', 'hint reads "standard process" at defaults');

  state.process = { ...state.process, pushStops: 2 };
  runSync();
  const label2 = timeRow.textContent;
  check(label2 === developmentTimeLabel(stock, state.process),
    'info row tracks developmentTimeLabel after a push change');
  check(label2 !== label0, 'push +2 changes the computed dev time label');
  check(hintRow.textContent.includes('push +2'), 'hint names the push amount');
}

// --- 6. color negative stock -------------------------------------------------
{
  state.filmStockId = 'kodak-portra-400';
  state.process = clone(DEFAULT_EDIT_STATE.process);
  runSync();
  check(!visible(bwBox) && visible(colorBox), 'color controls shown, bw controls hidden');
  // Two cross-process fields exist; visibility resolves per stock type.
  const xFields = byClass(colorBox, 'lui-field')
    .filter((f) => one(f, 'lui-field-label').textContent === 'Cross-process');
  check(xFields.length === 2, 'both cross-process variants are built');
  const vis = xFields.filter(visible);
  check(vis.length === 1, 'exactly one cross-process select is visible');
  const negSel = vis[0].children.find((c) => c.tagName === 'SELECT') as StubEl;
  check(negSel.children.some((o) => o.value === 'c41-in-e6')
    && !negSel.children.some((o) => o.value === 'e6-in-c41'),
    'color negative offers C-41 in E-6 only');
  negSel.value = 'c41-in-e6';
  negSel.dispatch('change');
  let p = lastPatch();
  check(fullProcessShape(p) && p.partial.process?.crossProcess === 'c41-in-e6'
    && p.opts?.mergeKey === 'process.crossProcess',
    'cross-process select patches crossProcess with process.crossProcess mergeKey');

  const temp = sliderByLabel(colorBox, 'Temperature');
  runSync();
  check(one(temp, 'lui-slider-value').textContent === 'std', 'color temp shows "std" at null');
  dragTo(temp, 0); // left end: 34.0
  p = lastPatch();
  check(p.partial.process?.tempC === 34 && p.opts?.mergeKey === 'process.tempC',
    'color temp drag to min patches tempC = 34');

  const bleach = sliderByLabel(colorBox, 'Bleach bypass');
  dragTo(bleach, 1);
  p = lastPatch();
  check(fullProcessShape(p) && p.partial.process?.bleachBypass === 1
    && p.opts?.mergeKey === 'process.bleachBypass',
    'bleach bypass drag patches bleachBypass with process.bleachBypass mergeKey');
  runSync();
  check(hintRow.textContent.includes('bleach bypass'), 'hint mentions bleach bypass');
  const stock = FILM_STOCKS.find((s) => s.id === 'kodak-portra-400');
  check(!!stock && timeRow.textContent === developmentTimeLabel(stock, state.process),
    'color info row shows developmentTimeLabel');
}

// --- 7. color slide stock ----------------------------------------------------
{
  state.filmStockId = 'fuji-velvia-50';
  state.process = clone(DEFAULT_EDIT_STATE.process);
  runSync();
  const xFields = byClass(colorBox, 'lui-field')
    .filter((f) => one(f, 'lui-field-label').textContent === 'Cross-process');
  const vis = xFields.filter(visible);
  check(vis.length === 1, 'slide stock shows exactly one cross-process select');
  const slideSel = vis[0].children.find((c) => c.tagName === 'SELECT') as StubEl;
  check(slideSel.children.some((o) => o.value === 'e6-in-c41')
    && !slideSel.children.some((o) => o.value === 'c41-in-e6'),
    'slide stock offers E-6 in C-41 only');
  slideSel.value = 'e6-in-c41';
  slideSel.dispatch('change');
  check(lastPatch().partial.process?.crossProcess === 'e6-in-c41',
    'slide cross-process patches e6-in-c41');
  runSync();
  check(hintRow.textContent.includes('x-pro'), 'hint mentions cross-processing');
}

// --- 8. help registry: coverage and shape ------------------------------------
{
  const ids = Object.keys(HELP);
  check(ids.length >= 25, `help registry covers the panel (${ids.length} entries)`);

  let shapeOk = true;
  let tooLong = '';
  let tooManyLines = '';
  for (const [id, h] of Object.entries(HELP)) {
    if (!h.label || !h.line) { shapeOk = false; break; }
    const text = helpText(id);
    if (text.length === 0) { shapeOk = false; break; }
    const lines = text.split('\n');
    if (lines.length > 2) tooManyLines = id;
    for (const l of lines) if (l.length > 140) tooLong = `${id} (${l.length} chars)`;
  }
  check(shapeOk, 'every help entry has a label and a non-empty plain-language line');
  check(tooManyLines === '', `no help entry exceeds two lines${tooManyLines ? `: ${tooManyLines}` : ''}`);
  check(tooLong === '', `no help line runs past 140 characters${tooLong ? `: ${tooLong}` : ''}`);

  // Every control named in a Basic set must explain itself: that is the whole
  // promise of finding 5 and the one that cannot silently regress.
  const missing = Object.values(BASIC_CONTROLS).flat().filter((id) => !HELP[id]);
  check(missing.length === 0, `every Basic control has a help entry${missing.length ? `: missing ${missing.join(', ')}` : ''}`);

  // The Basic sets themselves are the ones docs/product.md finding 5 names.
  check(BASIC_CONTROLS.light.join(',') === 'exposureEv,contrast,highlights,shadows',
    'Light Basic set is exposure, contrast, highlights, shadows');
  check(BASIC_CONTROLS.color.join(',') === 'vibrance,saturation',
    'Color Basic set is vibrance, saturation');
  check(BASIC_CONTROLS.film.join(',') === 'filmStrength,grainAmount,halation',
    'Film Basic set is strength, grain, halation');
  check(BASIC_CONTROLS.process.join(',') === 'process.developer,process.pushStops',
    'Process Basic set is developer, push/pull');
  check(BASIC_CONTROLS.optics.join(',') === 'vignetteAmount',
    'Optics Basic set is vignette amount');
  // White balance owns only temp and tint, so it has no fold at all.
  check(BASIC_CONTROLS.wb === undefined && isBasic('wb', 'tempK') && isBasic('wb', 'tint'),
    'White balance has no Full set: every control it owns is Basic');

  // The physics half is a claim about the model, so it must read like one.
  check((HELP['process.pushStops'].physics ?? '').includes('0.3 stop'),
    'push/pull help states the 0.3 stop of real shadow speed the model uses');
  check((HELP.expiryStorage.physics ?? '').includes('0.15'),
    'storage help states the cold-storage age factor the film module applies');
}

// --- 9. every control in the Process section explains itself ------------------
{
  const rows = [...byClass(root, 'lui-slider'), ...byClass(root, 'lui-field')];
  let withInfo = 0;
  let bad = '';
  for (const r of rows) {
    const infos = byClass(r, 'lui-info');
    if (infos.length === 0) { bad = 'a control row has no info affordance'; continue; }
    const id = infos[0].dataset.help;
    if (!id || !HELP[id]) bad = `info affordance points at an unknown help id (${id})`;
    else if (infos[0].title !== helpText(id)) bad = `info title is not the help text (${id})`;
    withInfo += 1;
  }
  check(rows.length >= 7, `process section builds its control rows (${rows.length})`);
  check(bad === '' && withInfo === rows.length,
    `every process control carries a resolving info affordance${bad ? ` — ${bad}` : ''}`);
}

// --- 10. Basic/Full fold ------------------------------------------------------

const more = one(root, 'lui-more');
// The B&W box is the one on screen for the stock selected below; the colour
// box's folded controls (cross-process, bleach bypass) are checked in 12.
const foldedIds = ['process.tempC', 'process.agitation'];

/** Effective visibility: the CSS fold plus any inline display the sync set. */
function shown(n: StubEl): boolean {
  for (let c: StubEl | null = n; c; c = c.parent) {
    if (c.style.display === 'none') return false;
    if (c.classList.contains('lui-full-only')) {
      // Folded rows disappear while their section is in its Basic state.
      let sec: StubEl | null = c;
      while (sec && !sec.classList.contains('lui-section')) sec = sec.parent;
      if (sec && sec.classList.contains('lui-basic')) return false;
    }
  }
  return true;
}

function rowIn(scope: StubEl, id: string): StubEl {
  for (const r of [...byClass(scope, 'lui-slider'), ...byClass(scope, 'lui-field')]) {
    const infos = byClass(r, 'lui-info');
    if (infos.length && infos[0].dataset.help === id) return r;
  }
  throw new Error(`no control row for help id ${id}`);
}
const rowFor = (id: string): StubEl => rowIn(root, id);

{
  state.filmStockId = 'ilford-hp5-400';
  state.process = clone(DEFAULT_EDIT_STATE.process);
  runSync();

  check(root.classList.contains('lui-basic'), 'sections start in their Basic state');
  check(more.textContent === '' && one(more, 'lui-more-label').textContent === 'More',
    'the fold affordance reads "More" while Basic');

  const dev = rowFor('process.developer');
  const push = rowFor('process.pushStops');
  check(!dev.classList.contains('lui-full-only')
    && !push.classList.contains('lui-full-only'),
    'developer and push/pull are Basic controls');
  check(shown(dev) && shown(push), 'Basic controls are visible in the Basic state');

  let allFolded = true;
  for (const id of foldedIds) {
    const r = rowFor(id);
    if (!r.classList.contains('lui-full-only') || shown(r)) allFolded = false;
  }
  check(allFolded, 'temperature, agitation, cross-process and bleach bypass fold away');

  // The fold is a CSS rule, so assert the rule the markup relies on exists.
  const css = nodeFs.readFileSync(
    new URL('../styles/ui.css', import.meta.url).pathname, 'utf8');
  const rule = /\.lui-section\.lui-basic\s+\.lui-full-only\s*\{\s*display:\s*none;?\s*\}/;
  check(rule.test(css), 'ui.css hides .lui-full-only inside a .lui-basic section');

  // Expand.
  more.dispatch('click');
  check(!root.classList.contains('lui-basic'), 'clicking More expands the section to Full');
  check(one(more, 'lui-more-label').textContent === 'Less', 'the affordance now reads "Less"');
  let allShown = true;
  for (const id of foldedIds) if (!shown(rowFor(id))) allShown = false;
  check(allShown, 'every folded control is visible in the Full state');

  // Persistence: one localStorage key, and a freshly built section honours it.
  const raw = storeMap.get(DISCLOSURE_KEY) ?? '';
  check(JSON.parse(raw || '{}').process === true,
    `the choice persists under ${DISCLOSURE_KEY} (${raw})`);
  const syncs2: ((s: EditState) => void)[] = [];
  const rebuilt = buildProcessSection(hooks, { addSync: (fn) => { syncs2.push(fn); } });
  check(!(rebuilt.root as unknown as StubEl).classList.contains('lui-basic'),
    'a rebuilt section opens in the remembered Full state');

  // The rename: a preference saved under the pre-rename key is still honoured,
  // and the first save under the new one carries it forward. The old key is
  // never written to and never deleted.
  storeMap.clear();
  storeMap.set(LEGACY_DISCLOSURE_KEY, JSON.stringify({ process: true, light: true }));
  check(readFull('process') && readFull('light'),
    'a disclosure preference saved under the pre-rename key is still read');
  const carried = buildProcessSection(hooks, { addSync: (fn) => { syncs2.push(fn); } });
  check(!(carried.root as unknown as StubEl).classList.contains('lui-basic'),
    'and a section built from it opens in the remembered Full state');
  writeFull('colour', true);
  const movedRaw = JSON.parse(storeMap.get(DISCLOSURE_KEY) ?? '{}') as Record<string, boolean>;
  check(movedRaw.process === true && movedRaw.light === true && movedRaw.colour === true,
    'the first save under the new key carries the old preferences with it');
  check(storeMap.get(LEGACY_DISCLOSURE_KEY) === JSON.stringify({ process: true, light: true }),
    'the pre-rename key is left exactly as it was');
  storeMap.set(LEGACY_DISCLOSURE_KEY, JSON.stringify({ process: false }));
  check(readFull('process'),
    'the pre-rename key has no say once the current one holds a preference');
  storeMap.clear();
  storeMap.set(DISCLOSURE_KEY, JSON.stringify({ process: true }));

  // Keyboard: the affordance is a span inside a <button> header, so it carries
  // the button role and handles Enter itself.
  check(more.getAttribute('role') === 'button' && more.getAttribute('tabindex') === '0',
    'the fold affordance is keyboard reachable');
  more.dispatch('keydown', { key: 'Enter' });
  check(root.classList.contains('lui-basic'), 'Enter on the affordance folds the section back');

  // Asking for more from a collapsed section opens it as well, so the click
  // cannot look like a no-op.
  root.classList.add('lui-closed');
  more.dispatch('click');
  check(!root.classList.contains('lui-closed') && !root.classList.contains('lui-basic'),
    'More on a collapsed section opens it and expands it');
  more.dispatch('click');
  check(root.classList.contains('lui-basic'), 'folding back leaves the section open');

  // A folded control that is no longer at its default is announced, never
  // silently hidden.
  const countEl = one(more, 'lui-more-count');
  check(countEl.textContent === '', 'no count while every folded control is at its default');
  state.process = { ...state.process, agitation: 'stand' };
  runSync();
  check(countEl.textContent === '1' && countEl.classList.contains('lui-on'),
    'a folded control away from its default is counted on the affordance');
  state.process = clone(DEFAULT_EDIT_STATE.process);
  runSync();
  check(countEl.textContent === '', 'the count clears when the control returns to its default');
}

// --- 11. help popover ---------------------------------------------------------
{
  const pushRow = rowFor('process.pushStops');
  const info = one(pushRow, 'lui-info');
  check(!isHelpOpen(), 'no popover is open to begin with');

  info.dispatch('click');
  check(isHelpOpen(), 'clicking the info affordance opens the popover');
  const pop = helpPopover() as unknown as StubEl;
  check(stubBody.contains(pop), 'the popover mounts inside the app');
  check(one(pop, 'lui-pop-title').textContent === HELP['process.pushStops'].label,
    'the popover is titled with the control name');
  check(one(pop, 'lui-pop-line').textContent === HELP['process.pushStops'].line
    && one(pop, 'lui-pop-phys').textContent === HELP['process.pushStops'].physics,
    'the popover shows the plain line and the physics line');
  check(byClass(pop, 'lui-pop-line').length + byClass(pop, 'lui-pop-phys').length === 2,
    'the popover is two lines of text, never a wall');
  check(info.classList.contains('lui-active') && info.getAttribute('aria-expanded') === 'true',
    'the open affordance marks itself expanded');

  // Same affordance again closes it (the capture-phase dismissal runs first).
  docDispatch('pointerdown', { target: info });
  info.dispatch('click');
  check(!isHelpOpen() && !stubBody.contains(pop), 'clicking the affordance again closes it');
  check(info.getAttribute('aria-expanded') === 'false', 'the affordance is marked collapsed again');

  // Escape closes.
  info.dispatch('click');
  check(isHelpOpen(), 'popover reopens');
  docDispatch('keydown', { key: 'Escape' });
  check(!isHelpOpen(), 'Escape closes the popover');

  // A click anywhere else closes.
  info.dispatch('click');
  const elsewhere = one(root, 'lui-process-hint');
  docDispatch('pointerdown', { target: elsewhere });
  check(!isHelpOpen(), 'a click outside closes the popover');

  // Scrolling the panel moves the control, so the card follows it instead of
  // vanishing — a click landing while the panel still glides keeps its answer.
  info.dispatch('click');
  check(isHelpOpen(), 'popover reopens for the scroll checks');
  const popScroll = helpPopover() as unknown as StubEl;
  winDispatch('scroll');
  check(isHelpOpen() && helpPopover() === (popScroll as unknown as HTMLElement),
    'a scroll with the control still on screen keeps the popover open');
  check(typeof popScroll.style.top === 'string' && popScroll.style.top.endsWith('px'),
    'the popover is re-placed against the control on scroll');

  // Once the control has scrolled out of the panel, the card has nothing left
  // to point at and closes.
  const realRect = info.getBoundingClientRect;
  info.getBoundingClientRect = () => ({ left: 0, top: -900, width: 14, height: 14 });
  winDispatch('scroll');
  check(!isHelpOpen(), 'a control scrolled out of view closes its popover');
  info.getBoundingClientRect = realRect;

  // An unknown id yields no affordance at all rather than an empty card.
  check(helpMod.createInfo('no-such-control') === null,
    'an unknown control id produces no info affordance');
  check(helpText('no-such-control') === '', 'helpText is empty for an unknown id');
}

// --- 12. controls keep their patch behaviour across the fold ------------------
{
  state.filmStockId = 'kodak-portra-400';
  state.process = clone(DEFAULT_EDIT_STATE.process);
  runSync();
  const before = patches.length;

  // Fold state must not touch behaviour: expand, drive a folded control, fold
  // back, drive a Basic one.
  more.dispatch('click');
  runSync();
  // Cross-process has two rows built (one per stock type); the stock decides
  // which of them the sync leaves on screen.
  const xproShown = byClass(colorBox, 'lui-field')
    .filter((f) => byClass(f, 'lui-info')[0]?.dataset.help === 'process.crossProcess')
    .filter(shown);
  check(shown(rowIn(colorBox, 'process.bleachBypass')) && xproShown.length === 1,
    'the colour box folded controls appear in the Full state');
  const bleach = sliderByLabel(colorBox, 'Bleach bypass');
  dragTo(bleach, 1);
  let p = lastPatch();
  check(fullProcessShape(p) && p.partial.process?.bleachBypass === 1
    && p.opts?.mergeKey === 'process.bleachBypass',
    'a control revealed by More patches exactly as before');

  more.dispatch('click');
  runSync();
  const push = sliderByLabel(colorBox, 'Push/pull');
  dragTo(push, 1);
  p = lastPatch();
  check(fullProcessShape(p) && p.partial.process?.pushStops === 3
    && p.opts?.mergeKey === 'process.pushStops',
    'a Basic control still patches after folding back');
  push.dispatch('dblclick');
  check(lastPatch().partial.process?.pushStops === 0 && lastPatch().opts === undefined,
    'double-click reset is still a discrete undo step');
  check(patches.length === before + 3, 'no stray patches came from the fold itself');

  // Opening a popover must not disturb the control it documents.
  const n = patches.length;
  one(rowFor('process.pushStops'), 'lui-info').dispatch('click');
  check(patches.length === n, 'opening help patches nothing');
  docDispatch('keydown', { key: 'Escape' });
}

// --- summary ------------------------------------------------------------------

console.log(`\nui selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  const proc = (globalThis as Record<string, unknown>).process as { exitCode?: number } | undefined;
  if (proc) proc.exitCode = 1;
  throw new Error('selftest failed');
}
