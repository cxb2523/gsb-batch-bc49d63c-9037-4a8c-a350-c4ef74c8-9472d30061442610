// Print-section selftest (docs/darkroom.md section 3):
//   node web/src/ui/paper.selftest.ts
// Same headless approach as web/src/ui/selftest.ts — a minimal DOM stand-in
// plus a recording UiHooks stub drive buildPaperSection without a browser —
// kept self-contained so the two files never have to agree on a shared stub.
// Uses only erasable TypeScript syntax so node's type stripping runs it.
//
// Covers: the section's three states (no paper, printing, and a slide with
// nothing to print), the control set per film type (a colour negative has no
// grade and no toning because RA-4 has neither), the patch shapes and their
// per-control mergeKeys, double-click reset, the datasheet readout, and the
// help entries and Basic set this section registers.

import type { EditState, PatchOpts, UiHooks } from '../types';

// --- module resolution: extensionless specifiers and the CSS import ---------

interface ResolveCtx { parentURL?: string }
type NextResolve = (specifier: string, context: ResolveCtx) => unknown;
type LoadResult = { format: string; source: string; shortCircuit: boolean };
const nodeModule = (await import('node' + ':module')) as {
  registerHooks?: (hooks: {
    resolve: (s: string, c: ResolveCtx, next: NextResolve) => unknown;
    load: (url: string, c: unknown, next: (u: string, c: unknown) => unknown) => unknown;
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
  load(url, context, next) {
    // vite turns a stylesheet import into a side effect; node needs an empty
    // module in its place.
    if (url.endsWith('.css')) {
      const empty: LoadResult = { format: 'module', source: '', shortCircuit: true };
      return empty;
    }
    return next(url, context);
  },
});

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
  releasePointerCapture(id: number): void;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  dispatch(type: string, ev?: Record<string, unknown>): void;
}

function makeEl(tag: string): StubEl {
  const classes = new Set<string>();
  const style: Record<string, string> = {};
  const node: StubEl = {
    tagName: tag.toUpperCase(),
    get className(): string { return [...classes].join(' '); },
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
    }) as StubEl['style'],
    dataset: {},
    attrs: {},
    listeners: new Map<string, Listener[]>(),
    classList: {
      add: (c) => { classes.add(c); },
      remove: (c) => { classes.delete(c); },
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : force;
        if (on) classes.add(c); else classes.delete(c);
      },
      contains: (c) => classes.has(c),
    },
    append(...kids) {
      for (const k of kids) { k.parent = node; node.children.push(k); }
    },
    remove() {
      if (node.parent) {
        node.parent.children = node.parent.children.filter((c) => c !== node);
      }
      node.parent = null;
    },
    contains(n) {
      return n === node || node.children.some((c) => c.contains(n));
    },
    setAttribute(k, v) { node.attrs[k] = v; },
    getAttribute(k) { return node.attrs[k] ?? null; },
    addEventListener(type, fn) {
      const l = node.listeners.get(type) ?? [];
      l.push(fn);
      node.listeners.set(type, l);
    },
    setPointerCapture() { /* no-op */ },
    releasePointerCapture() { /* no-op */ },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 12 }),
    dispatch(type, ev) {
      for (const fn of node.listeners.get(type) ?? []) {
        fn({ ...(ev ?? {}), target: node, preventDefault() {}, stopPropagation() {} });
      }
    },
  };
  return node;
}

const globals = globalThis as unknown as Record<string, unknown>;
globals.document = { createElement: (t: string) => makeEl(t), body: makeEl('body') };
const store = new Map<string, string>();
globals.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
};

const types = (await import('../types' + '.ts')) as typeof import('../types');
const film = (await import('../film/index' + '.ts')) as typeof import('../film/index');
const paperMod = (await import('./paper' + '.ts')) as typeof import('./paper');
const helpMod = (await import('./help' + '.ts')) as typeof import('./help');
const { DEFAULT_EDIT_STATE, DEFAULT_PAPER_STATE } = types;
const { FILM_STOCKS } = film;
const { buildPaperSection, fmtPrintStops, printHint } = paperMod;
const { BASIC_CONTROLS, getHelp, isBasic } = helpMod;

// --- harness ---------------------------------------------------------------

let passed = 0;
let failed = 0;
function check(cond: boolean, msg: string): void {
  if (cond) passed += 1;
  else { failed += 1; console.error(`FAIL: ${msg}`); }
}
const clone = <T, >(v: T): T => JSON.parse(JSON.stringify(v)) as T;

interface RecordedPatch { partial: Partial<EditState>; opts?: PatchOpts }
let state: EditState = clone(DEFAULT_EDIT_STATE);
const patches: RecordedPatch[] = [];
const syncs: ((s: EditState) => void)[] = [];
const hooks = {
  getState: () => state,
  patch: (partial: Partial<EditState>, opts?: PatchOpts) => {
    patches.push({ partial, opts });
    state = { ...state, ...partial };
    for (const fn of syncs) fn(state);
  },
  listStocks: () => FILM_STOCKS,
} as unknown as UiHooks;

const api = buildPaperSection(hooks, { addSync: (fn) => { syncs.push(fn); } });
const root = api.root as unknown as StubEl;
const runSync = (): void => { for (const fn of syncs) fn(state); };
const lastPatch = (): RecordedPatch => patches[patches.length - 1];
const paperState = (): typeof DEFAULT_PAPER_STATE =>
  state.paper as typeof DEFAULT_PAPER_STATE;

const findAll = (el: StubEl, cls: string): StubEl[] => {
  const out: StubEl[] = [];
  const walk = (e: StubEl): void => {
    if (e.classList.contains(cls)) out.push(e);
    for (const c of e.children) walk(c);
  };
  walk(el);
  return out;
};
const one = (el: StubEl, cls: string): StubEl => findAll(el, cls)[0];
const deepText = (el: StubEl): string => {
  let s = el.textContent;
  for (const c of el.children) s += deepText(c);
  return s;
};
const sliderNamed = (name: string): StubEl =>
  findAll(root, 'lui-slider').filter(
    (s) => one(s, 'lui-slider-label').textContent === name)[0];
const dragTo = (slider: StubEl, x: number): void => {
  const track = one(slider, 'lui-slider-track');
  track.dispatch('pointerdown', { button: 0, clientX: x, pointerId: 1 });
  track.dispatch('pointerup', { pointerId: 1 });
};

// --- 1. no film stock: there is no print to make ---------------------------

runSync();
check(root.style.display === 'none', 'with no stock chosen the section is hidden');

// --- 2. a black-and-white negative, before any paper is chosen -------------

state = { ...state, filmStockId: 'kodak-tri-x-400' };
runSync();
check(root.style.display !== 'none', 'a stock brings the Print section back');
const body = one(root, 'lui-print-body');
const hint = one(root, 'lui-print-hint');
const toggle = one(root, 'lui-print-toggle');
check(body.style.display === 'none', 'with no paper block the controls stay away');
check(hint.textContent.includes('built-in paper curve'),
  'and the section says what is rendering the negative instead');
check(toggle.textContent === 'Print', 'the one action offered is to print it');
check(state.paper === null, 'showing the section changes nothing by itself');

toggle.dispatch('click');
check(state.paper !== null, 'the action attaches a paper block');
check(JSON.stringify(state.paper) === JSON.stringify(DEFAULT_PAPER_STATE),
  'which is the default sheet from the frozen contract');
check(body.style.display !== 'none', 'and the controls appear');
check(toggle.textContent === 'Remove', 'the action now offers to take it out');

// --- 3. the readout quotes the paper's datasheet --------------------------

const spec = one(root, 'lui-print-spec');
check(spec.textContent === 'grade 2 · ISO R 95 · average gradient 1.90 · Dmax 2.10',
  `the readout is the sheet's own numbers (got "${spec.textContent}")`);

// --- 4. grade -------------------------------------------------------------

const grade = sliderNamed('Grade');
check(grade !== undefined, 'there is a Grade control');
dragTo(grade, 100);
check(paperState().grade === 5, 'dragging Grade to the end asks for grade 5');
check(lastPatch().opts?.mergeKey === 'paper.grade',
  'grade patches coalesce into one undo step per drag');
check(one(grade, 'lui-slider-value').textContent === '5',
  'the grade reads as the filter number');
dragTo(grade, 0);
check(paperState().grade === 0 && one(grade, 'lui-slider-value').textContent === '00',
  'and the softest filter is labelled 00, as Ilford labels it');
grade.dispatch('dblclick');
check(paperState().grade === 2, 'double-click returns to grade 2');
check(lastPatch().opts === undefined, 'a reset is its own discrete undo step');

// --- 5. print exposure ----------------------------------------------------

check(fmtPrintStops(0) === '0' && fmtPrintStops(1 / 6) === '+1/6'
  && fmtPrintStops(-0.5) === '−1/2' && fmtPrintStops(7 / 6) === '+1 1/6'
  && fmtPrintStops(-2) === '−2',
  'print exposure is read as whole stops and sixths, the way a timer is set');
const expo = sliderNamed('Exposure');
dragTo(expo, 100);
check(paperState().exposureEv === 3 && lastPatch().opts?.mergeKey === 'paper.exposureEv',
  'exposure runs to +3 stops and carries its own mergeKey');
check(one(expo, 'lui-slider-value').textContent === '+3 stop',
  `the readout is in stops (got "${one(expo, 'lui-slider-value').textContent}")`);
check(hint.textContent.includes('darker print'),
  'and the hint says which way more exposure goes');
expo.dispatch('dblclick');
check(paperState().exposureEv === 0, 'double-click returns to the straight print');

// --- 6. toning ------------------------------------------------------------

const selects = findAll(root, 'lui-select');
const tonerSel = selects[1];
const tonerBSel = selects[2];
const strengths = findAll(root, 'lui-slider').filter(
  (s) => one(s, 'lui-slider-label').textContent === 'Strength');
const split = sliderNamed('Split');
check(strengths.length === 2, 'each bath has its own strength');
check(strengths[0].style.display === 'none' && tonerBSel.parent?.style.display === 'none',
  'with no toner chosen, neither its strength nor the second bath is shown');
tonerSel.value = 'selenium';
tonerSel.dispatch('change');
check(paperState().toner === 'selenium', 'a toner can be chosen');
check(paperState().tonerAmount === 0.5,
  'and choosing one fills the tray, instead of selecting a bath that does nothing');
check(strengths[0].style.display !== 'none', 'its strength appears');
check(strengths[1].style.display === 'none' && split.style.display === 'none',
  'the second bath and the split wait until they are asked for');
check(hint.textContent.includes('shadows'),
  `the hint says where selenium works (got "${hint.textContent}")`);
tonerBSel.value = 'sepia';
tonerBSel.dispatch('change');
check(paperState().tonerB === 'sepia' && paperState().tonerBAmount === 0.5,
  'a second bath is chosen the same way');
check(strengths[1].style.display !== 'none' && split.style.display !== 'none',
  'which brings out its strength and the split density');
check(hint.textContent.includes('split:'), 'and the hint describes the split');
dragTo(strengths[0], 0);
check(paperState().tonerAmount === 0 && lastPatch().opts?.mergeKey === 'paper.tonerAmount',
  'strength patches carry their own mergeKey');
dragTo(split, 100);
check(paperState().split === 1 && lastPatch().opts?.mergeKey === 'paper.split',
  'so does the split');

// --- 7. dry-down ----------------------------------------------------------

hooks.patch({ paper: { ...DEFAULT_PAPER_STATE } });
const drySeg = findAll(root, 'lui-seg-btn');
check(drySeg.length === 2 && drySeg[0].textContent === 'Wet' && drySeg[1].textContent === 'Dried',
  'dry-down is a two-state view: the print wet, or the print dried');
drySeg[1].dispatch('click');
check(paperState().dryDown === true && lastPatch().opts?.mergeKey === 'paper.dryDown',
  'and it patches dryDown');
check(hint.textContent.includes('1/6 stop darker'),
  'the hint quotes the amount it will darken by');
drySeg[0].dispatch('click');
check(paperState().dryDown === false, 'back to the wet print');

// --- 8. a colour negative: RA-4, one contrast, no silver ------------------

hooks.patch({ paper: { ...DEFAULT_PAPER_STATE } });
state = { ...state, filmStockId: 'kodak-portra-400' };
runSync();
check(grade.style.display === 'none',
  'a colour negative has no grade control: RA-4 is made in one contrast');
check(one(root, 'lui-print-toning').style.display === 'none',
  'and no toning controls: a chromogenic print has no silver to convert');
const fixed = one(root, 'lui-print-fixed');
check(fixed.style.display !== 'none' && deepText(fixed).includes('RA-4'),
  'the paper row states the sheet instead of offering a choice that would be inert');
check(expo.style.display !== 'none', 'print exposure still applies to a colour print');
check(spec.textContent.startsWith('single contrast'),
  `the readout says so too (got "${spec.textContent}")`);
check(hint.textContent.includes('no silver'), 'and the hint explains the missing tray');

// --- 9. a slide: nothing to print through --------------------------------

state = { ...state, filmStockId: 'fuji-velvia-50' };
runSync();
check(body.style.display === 'none', 'a slide shows no paper controls');
check(toggle.style.display === 'none', 'and nothing to put in the enlarger');
check(hint.textContent.includes('nothing to print through'),
  `the section explains why (got "${hint.textContent}")`);
check(state.paper !== null,
  'the paper block is kept, not deleted: inert, not destructive');
{
  const slide = FILM_STOCKS.filter((s) => s.type === 'color-slide')[0];
  check(printHint(slide, DEFAULT_PAPER_STATE).includes('positive itself'),
    'printHint says the same for any slide stock');
}

// --- 10. help entries and the Basic set ----------------------------------

const HELP_IDS = ['paper.stock', 'paper.grade', 'paper.exposureEv', 'paper.toner',
  'paper.tonerAmount', 'paper.tonerB', 'paper.tonerBAmount', 'paper.split',
  'paper.dryDown'];
for (const id of HELP_IDS) {
  const entry = getHelp(id);
  check(entry !== undefined && entry.label.length > 0 && entry.line.length > 30,
    `help entry present and written: ${id}`);
}
check(getHelp('paper.grade')?.physics?.includes('ISO range') === true,
  'the grade entry names the quantity the model actually uses');
check(getHelp('paper.exposureEv')?.line.includes('DARKER') === true,
  'the exposure entry warns that more exposure is a darker print');
check(BASIC_CONTROLS.print !== undefined && BASIC_CONTROLS.print.includes('paper.grade'),
  'the section registers its own Basic set');
check(isBasic('print', 'paper.grade') && !isBasic('print', 'paper.split'),
  'the split folds away behind More, the grade does not');
check(findAll(root, 'lui-info').length >= HELP_IDS.length,
  'every documented control carries its info affordance');
check(findAll(root, 'lui-full-only').length > 0,
  'and the folded controls are marked for the fold');

// --- summary --------------------------------------------------------------

console.log(`\npaper selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  const proc = (globalThis as Record<string, unknown>).process as { exitCode?: number } | undefined;
  if (proc) proc.exitCode = 1;
  throw new Error('selftest failed');
}
