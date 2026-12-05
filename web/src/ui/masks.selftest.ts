// Dodge-and-burn UI selftest: node web/src/ui/masks.selftest.ts
// Same headless pattern as cull.selftest.ts / library.selftest.ts: a minimal
// DOM stub and a recording UiHooks fake drive buildMasksTool without a
// browser. Only erasable TypeScript syntax is used so node's type stripping
// runs the file directly; module specifiers are built at runtime and CSS
// side-effect imports short-circuit to empty modules.
//
// Covers: the panel (adding each kind of mask, the stack's enable/reorder/
// delete, the eight-mask limit, every control's patch and its readout — the
// exposure one in STOPS, named as a dodge or a burn), and the overlay
// (printed-image geometry against the GPU's own fit/zoom/pan/crop maths,
// dragging a radial's centre, radii and angle, dragging a gradient, painting
// and erasing brush strokes, and the red coverage wash).

import type { EditState, ImageMeta, ViewTransform } from '../types';

// --- minimal DOM stub -------------------------------------------------------

type Listener = (e: unknown) => void;

interface StubImageData { data: Uint8ClampedArray; width: number; height: number }
interface StubCtx {
  puts: StubImageData[];
  createImageData(w: number, h: number): StubImageData;
  putImageData(img: StubImageData, x: number, y: number): void;
}

interface StubEl {
  tagName: string;
  className: string;
  textContent: string;
  innerHTML: string;
  value: string;
  type: string;
  title: string;
  disabled: boolean;
  width: number;
  height: number;
  clientWidth: number;
  clientHeight: number;
  children: StubEl[];
  parentEl: StubEl | null;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  listeners: Map<string, Listener[]>;
  ctx: StubCtx | null;
  firstChild: StubEl | null;
  classList: {
    add(c: string): void;
    remove(c: string): void;
    toggle(c: string, force?: boolean): void;
    contains(c: string): boolean;
  };
  append(...kids: StubEl[]): void;
  replaceChildren(...kids: StubEl[]): void;
  removeChild(k: StubEl): void;
  remove(): void;
  setAttribute(k: string, v: string): void;
  addEventListener(t: string, fn: Listener, opts?: unknown): void;
  removeEventListener(t: string, fn: Listener): void;
  setPointerCapture(id: number): void;
  releasePointerCapture(id: number): void;
  getContext(kind: string): StubCtx | null;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  click(): void;
  dispatch(t: string, ev?: Record<string, unknown>): void;
}

function makeEl(tag: string): StubEl {
  const classes = new Set<string>();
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
    disabled: false,
    width: 0,
    height: 0,
    clientWidth: 0,
    clientHeight: 0,
    children: [],
    parentEl: null,
    style: {},
    dataset: {},
    attrs: {},
    listeners: new Map(),
    ctx: null,
    get firstChild(): StubEl | null { return node.children[0] ?? null; },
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
        if (k.parentEl) k.parentEl.removeChild(k);
        k.parentEl = node;
        node.children.push(k);
      }
    },
    replaceChildren(...kids) {
      for (const c of [...node.children]) c.parentEl = null;
      node.children.length = 0;
      node.append(...kids);
    },
    removeChild(k) {
      const i = node.children.indexOf(k);
      if (i >= 0) {
        node.children.splice(i, 1);
        k.parentEl = null;
      }
    },
    remove() {
      if (node.parentEl) node.parentEl.removeChild(node);
    },
    setAttribute(k, v) { node.attrs[k] = v; },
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
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    getContext() {
      if (!node.ctx) {
        const ctx: StubCtx = {
          puts: [],
          createImageData: (w, h) => ({
            data: new Uint8ClampedArray(w * h * 4), width: w, height: h,
          }),
          putImageData: (img) => { ctx.puts.push(img); },
        };
        node.ctx = ctx;
      }
      return node.ctx;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 20 }),
    click() { node.dispatch('click'); },
    dispatch(t, ev = {}) {
      const e = {
        button: 0, clientX: 0, clientY: 0, shiftKey: false, altKey: false,
        ctrlKey: false, metaKey: false, pointerId: 1, key: '', target: node,
        preventDefault: () => {}, stopPropagation: () => {}, ...ev,
      };
      for (const fn of [...(node.listeners.get(t) ?? [])]) fn(e);
    },
  } as StubEl;
  return node;
}

(globalThis as Record<string, unknown>).document = {
  createElement: (tag: string) => makeEl(tag),
  createElementNS: (_ns: string, tag: string) => makeEl(tag),
  activeElement: null,
};
(globalThis as Record<string, unknown>).window = {
  devicePixelRatio: 2,
  addEventListener: () => {},
  removeEventListener: () => {},
};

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
    if (specifier.endsWith('.css')) return { url: 'data:text/javascript,', shortCircuit: true };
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

const masksUi = (await import('./masks' + '.ts')) as typeof import('./masks');
const types = (await import('../types' + '.ts')) as typeof import('../types');
const { buildMasksTool } = masksUi;
const { DEFAULT_EDIT_STATE } = types;

// --- harness ----------------------------------------------------------------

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
function near(a: number, b: number, eps: number, msg: string): void {
  check(Math.abs(a - b) <= eps, `${msg} (got ${a}, want ${b} +-${eps})`);
}

// --- hooks fake -------------------------------------------------------------

interface Harness {
  state: EditState;
  patches: { keys: string[]; mergeKey?: string }[];
  toasts: string[];
  sync: (s: EditState) => void;
  tool: ReturnType<typeof buildMasksTool>;
  viewport: StubEl;
  view: ViewTransform;
  dims: { width: number; height: number };
  tool_mode: 'develop' | 'crop';
}

function makeHarness(over: Partial<EditState> = {}): Harness {
  const h: Harness = {
    state: { ...structuredClone(DEFAULT_EDIT_STATE), ...over },
    patches: [],
    toasts: [],
    sync: () => {},
    tool: null as unknown as ReturnType<typeof buildMasksTool>,
    viewport: makeEl('canvas'),
    view: { zoom: 1, panX: 0, panY: 0 },
    dims: { width: 6000, height: 4000 },
    tool_mode: 'develop',
  };
  h.viewport.clientWidth = 800;
  h.viewport.clientHeight = 600;
  const hooks = {
    getState: () => h.state,
    patch: (partial: Partial<EditState>, opts?: { mergeKey?: string }) => {
      h.patches.push({ keys: Object.keys(partial), mergeKey: opts?.mergeKey });
      h.state = { ...h.state, ...partial };
      h.sync(h.state);
    },
    getImageDims: () => h.dims,
    getView: () => h.view,
    getTool: () => h.tool_mode,
    getImageMeta: (): ImageMeta | null => null,
  } as unknown as import('../types').UiHooks;
  h.tool = buildMasksTool(h.viewport as unknown as HTMLElement, hooks, {
    addSync: (fn) => { h.sync = fn; },
    toast: (m) => { h.toasts.push(m); },
  });
  return h;
}

// --- tree helpers -----------------------------------------------------------

const asStub = (e: unknown): StubEl => e as unknown as StubEl;

function walk(n: StubEl, fn: (e: StubEl) => void): void {
  fn(n);
  for (const c of n.children) walk(c, fn);
}
function findAll(n: StubEl, pred: (e: StubEl) => boolean): StubEl[] {
  const out: StubEl[] = [];
  walk(n, (e) => { if (pred(e)) out.push(e); });
  return out;
}
function byClass(n: StubEl, cls: string): StubEl[] {
  return findAll(n, (e) => e.classList.contains(cls));
}
/** The slider control whose label is exactly `label`. */
function slider(n: StubEl, label: string): StubEl | null {
  return byClass(n, 'lui-slider').find((s) =>
    byClass(s, 'lui-slider-label').some((l) => l.textContent === label)) ?? null;
}
function sliderValue(s: StubEl): string {
  return byClass(s, 'lui-slider-value')[0]?.textContent ?? '';
}
/** Drag a slider's track to a fraction of its width. */
function setSlider(s: StubEl, frac: number): void {
  const track = byClass(s, 'lui-slider-track')[0];
  track.dispatch('pointerdown', { clientX: frac * 200, button: 0 });
}
function buttonWithText(n: StubEl, text: string): StubEl | null {
  return findAll(n, (e) => e.tagName === 'BUTTON' && e.textContent === text)[0] ?? null;
}
function segButton(seg: StubEl, value: string): StubEl | null {
  return findAll(seg, (e) => e.dataset.value === value)[0] ?? null;
}

// ===========================================================================
// 1. Panel: adding masks
// ===========================================================================

{
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  check(byClass(panel, 'lui-section-title').some((t) => t.textContent === 'Dodge and burn'),
    'panel: the section is named for the operation, not for "local adjustments"');
  check(byClass(panel, 'lui-masks-empty')[0]?.style.display !== 'none',
    'panel: an empty stack says the print is exposed evenly');
  check(byClass(panel, 'lui-masks-editor')[0]?.style.display === 'none',
    'panel: no editor until there is a mask');

  buttonWithText(panel, 'Radial')!.click();
  check(h.state.masks.length === 1, 'add: Radial adds one mask');
  check(h.state.masks[0].shape.kind === 'radial', 'add: of the radial kind');
  check(h.state.masks[0].enabled && h.state.masks[0].amount === 1
    && h.state.masks[0].combine === 'add' && !h.state.masks[0].inverted,
  'add: enabled, full strength, additive, not inverted');
  check(h.state.masks[0].adjust.exposureEv < 0,
    'add: a new mask starts as a small burn, so it does something when drawn');
  check(byClass(panel, 'lui-masks-editor')[0]?.style.display !== 'none',
    'add: the new mask is selected and its editor is shown');

  buttonWithText(panel, 'Gradient')!.click();
  buttonWithText(panel, 'Brush')!.click();
  buttonWithText(panel, 'Tone range')!.click();
  check(h.state.masks.map((m) => m.shape.kind).join(',') === 'radial,linear,brush,luminosity',
    'add: each button adds its own kind, in order');
  const brush = h.state.masks[2].shape;
  check(brush.kind === 'brush' && brush.strokes.length === 0,
    'add: a brush mask starts with no strokes');
  const lumShape = h.state.masks[3].shape;
  check(lumShape.kind === 'luminosity' && lumShape.hi === 1,
    'add: a tone-range mask starts on the highlights');
  check(byClass(panel, 'lui-masks-row').length === 4, 'panel: one row per mask');
}

// ===========================================================================
// 2. Panel: the stack
// ===========================================================================

{
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  buttonWithText(panel, 'Radial')!.click();
  buttonWithText(panel, 'Gradient')!.click();
  const idRadial = h.state.masks[0].id;

  byClass(panel, 'lui-masks-eye')[0].click();
  check(h.state.masks[0].enabled === false, 'stack: the eye turns an adjustment off');
  byClass(panel, 'lui-masks-eye')[0].click();
  check(h.state.masks[0].enabled === true, 'stack: and on again');

  byClass(panel, 'lui-masks-mini')[0].disabled === true;
  check(byClass(panel, 'lui-masks-row')[0].children.some((c) => c.disabled),
    'stack: the top row cannot move up');
  // Move the second mask up.
  const secondRow = byClass(panel, 'lui-masks-row')[1];
  findAll(secondRow, (e) => e.textContent === '↑')[0].click();
  check(h.state.masks[0].shape.kind === 'linear' && h.state.masks[1].id === idRadial,
    'stack: reordering swaps the two, top to bottom');

  const rows = byClass(panel, 'lui-masks-row');
  findAll(rows[0], (e) => e.textContent === '×')[0].click();
  check(h.state.masks.length === 1 && h.state.masks[0].id === idRadial,
    'stack: delete removes exactly that adjustment');
  check(byClass(panel, 'lui-masks-editor')[0]?.style.display !== 'none',
    'stack: the selection falls back to a surviving mask');
}

{
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  for (let i = 0; i < 8; i++) buttonWithText(panel, 'Radial')!.click();
  check(h.state.masks.length === 8, 'limit: eight masks are allowed');
  buttonWithText(panel, 'Radial')!.click();
  check(h.state.masks.length === 8 && h.toasts.length === 1,
    'limit: the ninth is refused and the reason is said out loud');
  check(h.toasts[0].includes('8'), 'limit: the message names the limit');
  // Turning one off frees the slot, because the develop pass counts enabled ones.
  byClass(panel, 'lui-masks-eye')[0].click();
  buttonWithText(panel, 'Radial')!.click();
  check(h.state.masks.length === 9,
    'limit: turning one off frees a slot (the print applies enabled masks)');
  check(byClass(panel, 'lui-masks-over').length > 0,
    'limit: rows beyond the eighth enabled one are marked as not printed');
}

// ===========================================================================
// 3. Panel: the controls
// ===========================================================================

{
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  buttonWithText(panel, 'Radial')!.click();
  const id = h.state.masks[0].id;

  const expo = slider(panel, 'Exposure')!;
  check(!!expo, 'controls: there is an Exposure control');
  setSlider(expo, 1); // full right = +4
  near(h.state.masks[0].adjust.exposureEv, 4, 1e-6, 'controls: exposure is patched in stops');
  check(sliderValue(expo).includes('stops') && sliderValue(expo).includes('dodge'),
    `controls: a positive exposure reads as stops and names the dodge (${sliderValue(expo)})`);
  setSlider(expo, 0);
  near(h.state.masks[0].adjust.exposureEv, -4, 1e-6, 'controls: and the other way');
  check(sliderValue(expo).includes('burn'),
    `controls: a negative exposure names the burn (${sliderValue(expo)})`);
  check(sliderValue(expo).includes('-4.00'),
    'controls: the readout is a number of stops, not a percentage');
  const last = h.patches[h.patches.length - 1];
  check(last.mergeKey === `mask-exposureEv-${id}`,
    'controls: a slider drag coalesces into one undo step');

  for (const label of ['Contrast', 'Highlights', 'Shadows', 'Saturation',
    'Filtration warm/cool', 'Filtration green/magenta', 'Clarity', 'Strength']) {
    check(!!slider(panel, label), `controls: ${label} is present`);
  }
  check(slider(panel, 'Filtration warm/cool')!.title.includes('white balance'),
    'controls: the filtration control says it is the enlarger head');
  setSlider(slider(panel, 'Filtration warm/cool')!, 1);
  near(h.state.masks[0].adjust.tempK, 3000, 1e-6, 'controls: filtration is a relative shift in K');
  setSlider(slider(panel, 'Strength')!, 0.5);
  near(h.state.masks[0].amount, 0.5, 0.01, 'controls: strength is the mask amount 0..1');
  setSlider(slider(panel, 'Feather')!, 0);
  near((h.state.masks[0].shape as { feather: number }).feather, 0, 1e-6,
    'controls: feather patches the shape');

  buttonWithText(panel, 'Invert')!.click();
  check(h.state.masks[0].inverted === true, 'controls: invert flips the mask');
  const seg = byClass(panel, 'lui-seg').find((s) => !!segButton(s, 'subtract'))!;
  segButton(seg, 'subtract')!.click();
  check(h.state.masks[0].combine === 'subtract', 'controls: the combine mode is patched');

  check(findAll(panel, (e) => e.textContent.includes('paper-grade')).length > 0,
    'controls: the missing local paper-grade override is stated, not faked');
  check(!slider(panel, 'Paper grade'), 'controls: and no dead control is offered');

  // Kind-specific controls appear only for their kind.
  buttonWithText(panel, 'Tone range')!.click();
  check(!!slider(panel, 'From') && !!slider(panel, 'To'),
    'controls: a tone-range mask gets its band controls');
  setSlider(slider(panel, 'From')!, 0.25);
  const lumNow = h.state.masks[1].shape;
  check(lumNow.kind === 'luminosity' && Math.abs(lumNow.lo - 0.25) < 0.01,
    'controls: the band start is patched on the displayed 0..1 range');
}

{
  // The sync hook fires on every patch in the app. Rebuilding the stack and
  // re-rasterizing the wash inside somebody else's slider drag would be a
  // frame's worth of work per frame, so an unrelated patch must be ignored.
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  const ov = asStub(h.tool.overlay);
  buttonWithText(panel, 'Radial')!.click();
  const row = byClass(panel, 'lui-masks-row')[0];
  const washes = byClass(ov, 'lui-masks-cover')[0].getContext('2d')!.puts.length;
  h.state = { ...h.state, exposureEv: 1.5 };
  h.sync(h.state);
  check(byClass(panel, 'lui-masks-row')[0] === row,
    'sync: a global exposure change does not rebuild the mask stack');
  check(byClass(ov, 'lui-masks-cover')[0].getContext('2d')!.puts.length === washes,
    'sync: nor re-rasterize the mask wash');
  h.state = { ...h.state, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } };
  h.sync(h.state);
  check(byClass(ov, 'lui-masks-cover')[0].getContext('2d')!.puts.length > washes,
    'sync: a crop change does redraw it — the mask lives in the cropped frame');
  const masks = h.state.masks.map((m) => ({
    ...m, adjust: { ...m.adjust, exposureEv: 2 },
  }));
  h.state = { ...h.state, masks };
  h.sync(h.state);
  check(byClass(panel, 'lui-masks-row')[0] !== row,
    'sync: an undo that changes a mask does rebuild the stack');
  check(sliderValue(slider(panel, 'Exposure')!).includes('+2.00'),
    'sync: and the controls follow the state, not the last drag');
}

{
  // The wash cannot know where a tone-range mask lands (that is a property of
  // the render), so when one sits above a mask that combines with it, the
  // panel says the overlay is incomplete instead of showing a confident lie.
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  const noteShown = (): boolean =>
    findAll(panel, (e) => e.textContent.includes('shows this mask without it'))
      .some((e) => e.style.display !== 'none');
  buttonWithText(panel, 'Tone range')!.click();
  buttonWithText(panel, 'Radial')!.click();
  check(!noteShown(), 'wash: an additive mask below a tone mask needs no caveat');
  const seg = byClass(panel, 'lui-seg').find((x) => !!segButton(x, 'intersect'))!;
  segButton(seg, 'intersect')!.click();
  check(noteShown(),
    'wash: intersecting with a tone-range mask above says the overlay is incomplete');
}

// ===========================================================================
// 4. Overlay geometry
// ===========================================================================

/** The GPU's own fit maths, repeated here so the overlay is checked against it. */
function expectBox(h: Harness): { x: number; y: number; w: number; h: number } {
  const s = h.state;
  let bw = h.dims.width;
  let bh = h.dims.height;
  if (s.crop) {
    bw *= s.crop.w;
    bh *= s.crop.h;
  }
  const dpr = 2;
  const fit = Math.min((h.viewport.clientWidth * dpr) / bw, (h.viewport.clientHeight * dpr) / bh);
  const scale = h.view.zoom > 0 ? fit * h.view.zoom : 1;
  const w = (bw * scale) / dpr;
  const hh = (bh * scale) / dpr;
  return {
    x: (h.viewport.clientWidth - w) / 2 + h.view.panX / dpr,
    y: (h.viewport.clientHeight - hh) / 2 + h.view.panY / dpr,
    w,
    h: hh,
  };
}

{
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  const ov = asStub(h.tool.overlay);
  buttonWithText(panel, 'Radial')!.click();
  const b = expectBox(h);
  // 6000x4000 into 800x600 css px: the print is 800 x 533.3, centred.
  near(b.w, 800, 0.01, 'overlay: the printed image fills the stage width');
  near(b.h, 533.333, 0.01, 'overlay: at the frame aspect');
  const centre = byClass(ov, 'lui-masks-h-move')[0];
  near(parseFloat(centre.style.left), b.x + b.w * 0.5, 0.5,
    'overlay: the centre handle sits at the mask centre');
  near(parseFloat(centre.style.top), b.y + b.h * 0.5, 0.5, 'overlay: vertically too');
  // Pointer events reach the overlay with the handle as their target, exactly
  // as they bubble in the browser.
  const press = (t: StubEl, x: number, y: number): void =>
    ov.dispatch('pointerdown', { clientX: x, clientY: y, target: t });
  const outline = findAll(ov, (e) => e.attrs.class?.includes('lui-masks-outline'))[0];
  check(!!outline && outline.attrs.d?.startsWith('M'), 'overlay: the card outline is drawn');

  // Dragging the centre handle moves cx/cy by the pointer travel in frame units.
  press(centre, b.x + b.w * 0.5, b.y + b.h * 0.5);
  ov.dispatch('pointermove', { clientX: b.x + b.w * 0.5 + 80, clientY: b.y + b.h * 0.5 - 40 });
  ov.dispatch('pointerup', {});
  const r1 = h.state.masks[0].shape as { cx: number; cy: number };
  near(r1.cx, 0.5 + 80 / b.w, 1e-3, 'overlay: dragging moves the card by the pointer travel');
  near(r1.cy, 0.5 - 40 / b.h, 1e-3, 'overlay: in both axes');

  // The x handle sets rx in frame-width units.
  const hx = byClass(ov, 'lui-masks-h-x')[0];
  press(hx, parseFloat(hx.style.left), parseFloat(hx.style.top));
  ov.dispatch('pointermove', { clientX: b.x + (r1.cx + 0.3) * b.w, clientY: b.y + r1.cy * b.h });
  ov.dispatch('pointerup', {});
  near((h.state.masks[0].shape as { rx: number }).rx, 0.3, 2e-3,
    'overlay: the x handle sets the radius as a fraction of the frame width');

  // The rotate handle sets the angle, measured on the print.
  const rot = byClass(ov, 'lui-masks-h-rot')[0];
  const cur = h.state.masks[0].shape as { cx: number; cy: number };
  press(rot, parseFloat(rot.style.left), parseFloat(rot.style.top));
  ov.dispatch('pointermove', { clientX: b.x + cur.cx * b.w, clientY: b.y + cur.cy * b.h + 100 });
  ov.dispatch('pointerup', {});
  near((h.state.masks[0].shape as { angle: number }).angle, 90, 0.5,
    'overlay: the rotate handle turns the card, in degrees on the print');
}

{
  // Zoom and pan: the overlay must follow the GPU's quad exactly.
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  const ov = asStub(h.tool.overlay);
  buttonWithText(panel, 'Radial')!.click();
  h.view = { zoom: 2, panX: 120, panY: -60 };
  h.tool.layout();
  const b = expectBox(h);
  const centre = byClass(ov, 'lui-masks-h-move')[0];
  near(parseFloat(centre.style.left), b.x + b.w * 0.5, 0.5,
    'overlay: zoom and pan move the handles with the print');
  ov.dispatch('pointerdown', {
    clientX: b.x + b.w * 0.5, clientY: b.y + b.h * 0.5, target: centre,
  });
  ov.dispatch('pointermove', { clientX: b.x + b.w * 0.5 + 100, clientY: b.y + b.h * 0.5 });
  ov.dispatch('pointerup', {});
  near((h.state.masks[0].shape as { cx: number }).cx, 0.5 + 100 / b.w, 1e-3,
    'overlay: at 2x zoom the same pointer travel is half the frame motion');
}

{
  // Crop: masks are normalized in the CROPPED frame, so the overlay box is the
  // cropped print and a centred mask stays centred in it.
  const h = makeHarness({ crop: { x: 0.1, y: 0.2, w: 0.5, h: 0.4 } });
  const panel = asStub(h.tool.panel);
  const ov = asStub(h.tool.overlay);
  buttonWithText(panel, 'Radial')!.click();
  const b = expectBox(h);
  near(b.w / b.h, (6000 * 0.5) / (4000 * 0.4), 1e-6,
    'overlay: the box takes the cropped frame\'s aspect');
  const centre = byClass(ov, 'lui-masks-h-move')[0];
  near(parseFloat(centre.style.left), b.x + b.w * 0.5, 0.5,
    'overlay: a mask at 0.5, 0.5 is centred in the CROPPED print');
  ov.dispatch('pointerdown', {
    clientX: b.x + b.w * 0.5, clientY: b.y + b.h * 0.5, target: centre,
  });
  ov.dispatch('pointermove', { clientX: b.x + b.w * 0.75, clientY: b.y + b.h * 0.5 });
  ov.dispatch('pointerup', {});
  near((h.state.masks[0].shape as { cx: number }).cx, 0.75, 1e-3,
    'overlay: drags are measured in cropped-frame units');
}

{
  // Gradient handles.
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  const ov = asStub(h.tool.overlay);
  buttonWithText(panel, 'Gradient')!.click();
  const b = expectBox(h);
  const hs = byClass(ov, 'lui-masks-h-move');
  check(hs.length === 2, 'gradient: two end handles');
  check(byClass(ov, 'lui-masks-h-mid').length === 1, 'gradient: and one to move the pair');
  const s0 = h.state.masks[0].shape as { x0: number; y0: number; x1: number; y1: number };
  ov.dispatch('pointerdown', {
    clientX: b.x + s0.x1 * b.w, clientY: b.y + s0.y1 * b.h, target: hs[1],
  });
  ov.dispatch('pointermove', { clientX: b.x + s0.x1 * b.w, clientY: b.y + s0.y1 * b.h + 60 });
  ov.dispatch('pointerup', {});
  const s1 = h.state.masks[0].shape as { x0: number; y0: number; y1: number };
  near(s1.y1, s0.y1 + 60 / b.h, 1e-3, 'gradient: dragging the far line moves only it');
  near(s1.y0, s0.y0, 1e-9, 'gradient: the near line stays put');
  const mid = byClass(ov, 'lui-masks-h-mid')[0];
  ov.dispatch('pointerdown', {
    clientX: parseFloat(mid.style.left), clientY: parseFloat(mid.style.top), target: mid,
  });
  ov.dispatch('pointermove', {
    clientX: parseFloat(mid.style.left), clientY: parseFloat(mid.style.top) + 30,
  });
  ov.dispatch('pointerup', {});
  const s2 = h.state.masks[0].shape as { y0: number; y1: number };
  near(s2.y0 - s1.y0, 30 / b.h, 1e-3, 'gradient: the middle handle moves both lines');
  near(s2.y1 - s1.y1, 30 / b.h, 1e-3, 'gradient: by the same amount');
}

// ===========================================================================
// 5. Brush painting
// ===========================================================================

{
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  const ov = asStub(h.tool.overlay);
  buttonWithText(panel, 'Brush')!.click();
  const b = expectBox(h);
  const at = (x: number, y: number): { clientX: number; clientY: number } =>
    ({ clientX: b.x + x * b.w, clientY: b.y + y * b.h });

  ov.dispatch('pointerdown', { ...at(0.3, 0.5), target: ov });
  let shape = h.state.masks[0].shape as { kind: string; strokes: { points: unknown[] }[] };
  check(shape.strokes.length === 1, 'brush: pointer down starts a stroke');
  check(shape.strokes[0].points.length === 1, 'brush: with the point under the pointer');
  ov.dispatch('pointermove', { ...at(0.3005, 0.5) }); // below the step threshold
  shape = h.state.masks[0].shape as { kind: string; strokes: { points: unknown[] }[] };
  check(shape.strokes[0].points.length === 1,
    'brush: a pointer that has barely moved adds no point');
  ov.dispatch('pointermove', { ...at(0.5, 0.5) });
  ov.dispatch('pointermove', { ...at(0.7, 0.6) });
  shape = h.state.masks[0].shape as { kind: string; strokes: { points: unknown[] }[] };
  check(shape.strokes[0].points.length === 3, 'brush: the stroke follows the hand');
  ov.dispatch('pointerup', {});

  const st0 = (h.state.masks[0].shape as {
    strokes: { radius: number; hardness: number; flow: number; erase: boolean }[];
  }).strokes[0];
  near(st0.radius, 0.12, 1e-9, 'brush: the stroke takes the panel\'s size');
  near(st0.hardness, 0.5, 1e-9, 'brush: and hardness');
  near(st0.flow, 0.6, 1e-9, 'brush: and flow');
  check(st0.erase === false, 'brush: painting by default');

  // Alt inverts the current mode; the Erase segment sets it outright.
  ov.dispatch('pointerdown', { ...at(0.4, 0.4), altKey: true, target: ov });
  ov.dispatch('pointerup', {});
  const strokes = (h.state.masks[0].shape as { strokes: { erase: boolean }[] }).strokes;
  check(strokes.length === 2 && strokes[1].erase === true,
    'brush: Alt turns the stroke into an erase');
  const eraseSeg = byClass(panel, 'lui-seg').find((s) => !!segButton(s, 'erase'))!;
  segButton(eraseSeg, 'erase')!.click();
  ov.dispatch('pointerdown', { ...at(0.45, 0.45), target: ov });
  ov.dispatch('pointerup', {});
  const s3 = (h.state.masks[0].shape as { strokes: { erase: boolean }[] }).strokes;
  check(s3.length === 3 && s3[2].erase === true, 'brush: the Erase mode sticks');
  ov.dispatch('pointerdown', { ...at(0.55, 0.45), altKey: true, target: ov });
  ov.dispatch('pointerup', {});
  const s4 = (h.state.masks[0].shape as { strokes: { erase: boolean }[] }).strokes;
  check(s4[3].erase === false, 'brush: and Alt inverts it back to painting');

  buttonWithText(panel, 'Clear strokes')!.click();
  check((h.state.masks[0].shape as { strokes: unknown[] }).strokes.length === 0,
    'brush: clearing removes every stroke');
}

// ===========================================================================
// 6. The red coverage wash
// ===========================================================================

{
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  const ov = asStub(h.tool.overlay);
  buttonWithText(panel, 'Radial')!.click();
  const cover = byClass(ov, 'lui-masks-cover')[0];
  const ctx = cover.getContext('2d')!;
  const img = ctx.puts[ctx.puts.length - 1];
  check(!!img, 'wash: the mask is painted over the print');
  const idx = (x: number, y: number): number =>
    ((Math.floor(y * img.height) * img.width) + Math.floor(x * img.width)) * 4;
  check(img.data[idx(0.5, 0.5) + 3] > 100, 'wash: opaque at the centre of the card');
  check(img.data[idx(0.02, 0.02) + 3] === 0, 'wash: transparent outside it');
  check(img.data[idx(0.5, 0.5)] > 200 && img.data[idx(0.5, 0.5) + 1] < 100,
    'wash: red, the darkroom-software convention');
  check(cover.style.display !== 'none', 'wash: shown while placing the mask');

  buttonWithText(panel, 'Show mask')!.click();
  check(ov.style.display === 'none', 'wash: the overlay can be turned off');
  buttonWithText(panel, 'Show mask')!.click();
  check(ov.style.display !== 'none', 'wash: and back on');

  // A tone-range mask cannot be drawn on the frame: its region is a property
  // of the render. The overlay says so instead of drawing something false.
  buttonWithText(panel, 'Tone range')!.click();
  check(byClass(ov, 'lui-masks-cover')[0].style.display === 'none',
    'wash: no wash for a tone-range mask');
  check(findAll(panel, (e) => e.textContent.includes('follows the render')).length > 0,
    'wash: and the panel explains why');

  // A subtract mask shows what it will actually apply with, not its raw shape.
  const h2 = makeHarness();
  const p2 = asStub(h2.tool.panel);
  const o2 = asStub(h2.tool.overlay);
  buttonWithText(p2, 'Radial')!.click();
  buttonWithText(p2, 'Radial')!.click();
  const seg = byClass(p2, 'lui-seg').find((s) => !!segButton(s, 'subtract'))!;
  segButton(seg, 'subtract')!.click();
  const ctx2 = byClass(o2, 'lui-masks-cover')[0].getContext('2d')!;
  const img2 = ctx2.puts[ctx2.puts.length - 1];
  const mid = ((Math.floor(0.5 * img2.height) * img2.width) + Math.floor(0.5 * img2.width)) * 4;
  check(img2.data[mid + 3] === 0,
    'wash: a subtract mask shows nothing where the mask above it already applies');
}

{
  // The overlay must get out of the way when the stage belongs to something
  // else: the crop tool renders the UNCROPPED frame, which is not the space a
  // mask is defined in.
  const h = makeHarness();
  const panel = asStub(h.tool.panel);
  const ov = asStub(h.tool.overlay);
  buttonWithText(panel, 'Radial')!.click();
  check(h.tool.isActive(), 'stage: the overlay is live with a mask selected');
  h.tool_mode = 'crop';
  h.tool.layout();
  check(ov.style.display === 'none' && !h.tool.isActive(),
    'stage: the overlay hides while the crop tool is open');
  h.tool_mode = 'develop';
  h.tool.layout();
  check(ov.style.display !== 'none', 'stage: and comes back when it closes');
  h.tool.setEnabled(false);
  check(ov.style.display === 'none' && !h.tool.isActive(),
    'stage: setEnabled(false) suspends it without losing the selection');
  h.tool.setEnabled(true);
  check(ov.style.display !== 'none' && h.tool.isActive(), 'stage: and resumes it');
  check(byClass(panel, 'lui-masks-editor')[0].style.display !== 'none',
    'stage: the panel stayed usable throughout');
}

// ---------------------------------------------------------------------------
console.log(`masks UI selftest: ${passed}/${passed + failed} checks passed`);
if (failed > 0) {
  console.error(`masks UI selftest FAILED: ${failed} failing check(s)`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
} else {
  console.log('masks UI selftest OK');
}
