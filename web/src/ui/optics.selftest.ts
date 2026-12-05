// Panel selftest for the v0.7 sections: Detail, Lens, Colour balance, Proof.
//
//   node web/src/ui/optics.selftest.ts
//
// Same shape as the other ui selftests: a stub DOM in node (no browser), the
// real panel code, and a fake UiHooks that records every patch. What is being
// checked is that the CONTROLS AND THE STATE agree — that a pad drag really
// writes the wheel and the filtration it implies, that a filtration slider
// really writes the wheel back, and that the readouts quote the numbers the
// gpu module will actually use rather than a plausible-looking string.

export {};

type EditState = import('../types').EditState;
type UiHooks = import('../types').UiHooks;

// --- stub DOM ---------------------------------------------------------------

type Listener = (e: Record<string, unknown>) => void;
interface StubEl {
  tagName: string;
  className: string;
  textContent: string;
  innerHTML: string;
  value: string;
  type: string;
  title: string;
  children: StubEl[];
  parentEl: StubEl | null;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  listeners: Map<string, Listener[]>;
  classList: {
    add(c: string): void; remove(c: string): void;
    toggle(c: string, force?: boolean): void; contains(c: string): boolean;
  };
  append(...k: StubEl[]): void;
  removeChild(k: StubEl): void;
  remove(): void;
  setAttribute(k: string, v: string): void;
  addEventListener(t: string, fn: Listener): void;
  removeEventListener(t: string, fn: Listener): void;
  setPointerCapture(id: number): void;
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
        if (k.parentEl) k.parentEl.removeChild(k);
        k.parentEl = node;
        node.children.push(k);
      }
    },
    removeChild(k) {
      const i = node.children.indexOf(k);
      if (i >= 0) {
        node.children.splice(i, 1);
        k.parentEl = null;
      }
    },
    remove() { if (node.parentEl) node.parentEl.removeChild(node); },
    setAttribute(k, v) { node.attrs[k] = v; },
    addEventListener(t, fn) {
      const l = node.listeners.get(t);
      if (l) l.push(fn); else node.listeners.set(t, [fn]);
    },
    removeEventListener(t, fn) {
      const l = node.listeners.get(t);
      if (!l) return;
      const i = l.indexOf(fn);
      if (i >= 0) l.splice(i, 1);
    },
    setPointerCapture: () => {},
    // Square, so the colour pad's own geometry is exercised honestly; the
    // sliders only read `width`.
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }),
    click() { node.dispatch('click'); },
    dispatch(t, ev = {}) {
      const e = {
        button: 0, clientX: 0, clientY: 0, shiftKey: false, pointerId: 1,
        key: '', target: node,
        preventDefault: () => {}, stopPropagation: () => {}, ...ev,
      };
      for (const fn of [...(node.listeners.get(t) ?? [])]) fn(e as Record<string, unknown>);
    },
  } as StubEl;
  return node;
}

(globalThis as Record<string, unknown>).document = {
  createElement: (tag: string) => makeEl(tag),
  createElementNS: (_ns: string, tag: string) => makeEl(tag),
  activeElement: null,
  addEventListener: () => {},
  removeEventListener: () => {},
};
(globalThis as Record<string, unknown>).window = {
  devicePixelRatio: 2,
  addEventListener: () => {},
  removeEventListener: () => {},
};

// --- extensionless-import + CSS resolver -------------------------------------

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

const types = (await import('../types' + '.ts')) as typeof import('../types');
const optics = (await import('../gpu/optics' + '.ts')) as typeof import('../gpu/optics');
const detailUi = (await import('./detail' + '.ts')) as typeof import('./detail');
const lensUi = (await import('./lens' + '.ts')) as typeof import('./lens');
const cwUi = (await import('./colorwheels' + '.ts')) as typeof import('./colorwheels');
const outUi = (await import('./output' + '.ts')) as typeof import('./output');
const { DEFAULT_EDIT_STATE } = types;

// --- harness -----------------------------------------------------------------

let passed = 0;
let failed = 0;
function check(cond: boolean, msg: string): void {
  if (cond) passed += 1;
  else {
    failed += 1;
    console.error(`FAIL: ${msg}`);
  }
}
function near(a: number, b: number, eps: number, msg: string): void {
  check(Math.abs(a - b) <= eps, `${msg} (got ${a}, want ${b} +-${eps})`);
}

interface Harness {
  state: EditState;
  patches: number;
  sync(): void;
  hooks: UiHooks;
}

function harness(dims: { width: number; height: number } | null = {
  width: 6000, height: 4000,
}): Harness {
  const syncs: ((s: EditState) => void)[] = [];
  const h: Harness = {
    state: structuredClone(DEFAULT_EDIT_STATE),
    patches: 0,
    sync() { for (const f of syncs) f(h.state); },
    hooks: {
      getState: () => h.state,
      patch: (partial: Partial<EditState>) => {
        h.patches += 1;
        h.state = { ...h.state, ...partial };
        h.sync();
      },
      getImageDims: () => dims,
      getImageMeta: () => ({
        camera_make: 'Canon', camera_model: 'EOS R5', iso: 100,
        exposure_time_s: 1 / 125, f_number: 4, focal_mm: 35,
        lens: 'RF35mm F1.8 MACRO IS STM', captured_at: null,
      }),
    } as unknown as UiHooks,
  };
  (h as { addSync?: unknown }).addSync = undefined;
  return Object.assign(h, {
    deps: { addSync: (f: (s: EditState) => void) => { syncs.push(f); } },
  });
}

/** Find the first descendant carrying a class. */
function find(root: StubEl, cls: string): StubEl | null {
  if (root.classList.contains(cls)) return root;
  for (const c of root.children) {
    const hit = find(c, cls);
    if (hit) return hit;
  }
  return null;
}
function findAll(root: StubEl, cls: string, out: StubEl[] = []): StubEl[] {
  if (root.classList.contains(cls)) out.push(root);
  for (const c of root.children) findAll(c, cls, out);
  return out;
}
/** The slider row whose label reads `label`. */
function slider(root: StubEl, label: string): StubEl | null {
  for (const s of findAll(root, 'lui-slider')) {
    const head = find(s, 'lui-slider-label');
    if (head && head.textContent === label) return find(s, 'lui-slider-track');
  }
  return null;
}
/** Drag a slider track to a fraction of its width (rect is 200 px wide). */
function dragSlider(track: StubEl, frac: number): void {
  track.dispatch('pointerdown', { clientX: 200 * frac, clientY: 5 });
  track.dispatch('pointerup', {});
}

// =============================================================================
// Detail
// =============================================================================
{
  const h = harness() as Harness & { deps: { addSync(f: (s: EditState) => void): void } };
  const sec = detailUi.buildDetailSection(h.hooks, h.deps).root as unknown as StubEl;
  h.sync();
  check(h.patches === 0, 'detail: building and syncing the panel patches nothing');

  const outAmt = slider(sec, 'Sharpening');
  check(outAmt !== null, 'detail: a Sharpening slider exists');
  // Two sliders share the name (capture and print); take the print one.
  const sharpeners = findAll(sec, 'lui-slider').filter((s) => {
    const l = find(s, 'lui-slider-label');
    return l !== null && l.textContent === 'Sharpening';
  });
  check(sharpeners.length === 2, 'detail: capture and print sharpening are separate controls');
  const printTrack = find(sharpeners[1], 'lui-slider-track');
  if (printTrack) dragSlider(printTrack, 1);
  near(h.state.detail.outputAmount, 100, 0.001, 'detail: print sharpening writes the state');

  const readout = find(sec, 'lui-optics-readout');
  check(readout !== null, 'detail: the print-sharpening readout exists');
  const px = optics.outputRadiusPx(h.state.detail, 6000);
  check(readout !== null && readout.textContent.includes(`${px.toFixed(2)} px`),
    `detail: the readout quotes the computed radius ${px.toFixed(2)} px `
    + `(said "${readout?.textContent ?? ''}")`);
  check(readout !== null && readout.textContent.includes('6000 px long edge'),
    'detail: the readout names the file it was computed against');

  // With the amount back at zero the radius controls have nothing to say.
  if (printTrack) dragSlider(printTrack, 0);
  near(h.state.detail.outputAmount, 0, 0.001, 'detail: print sharpening returns to zero');
  const radRow = slider(sec, 'Radius');
  check(radRow !== null, 'detail: a Radius control exists');
  const printRadius = findAll(sec, 'lui-slider').filter((s) => {
    const l = find(s, 'lui-slider-label');
    return l !== null && l.textContent === 'Radius';
  })[1];
  check(printRadius.style.display === 'none',
    'detail: the print radius is hidden while print sharpening is off');
}

// =============================================================================
// Lens
// =============================================================================
{
  const h = harness() as Harness & { deps: { addSync(f: (s: EditState) => void): void } };
  const sec = lensUi.buildLensSection(h.hooks, h.deps).root as unknown as StubEl;
  h.sync();
  check(h.patches === 0, 'lens: building and syncing the panel patches nothing');

  const value = find(sec, 'lui-lens-profile-value');
  check(value !== null && value.textContent === 'RF35mm F1.8 MACRO IS STM',
    'lens: the panel names the lens the file records');
  const readout = find(sec, 'lui-optics-readout');
  check(readout !== null && readout.textContent.includes('No correction profile is available'),
    'lens: the panel says plainly that no correction profile can be read');

  const dist = slider(sec, 'Distortion');
  if (dist) dragSlider(dist, 1);
  near(h.state.lens.distortion, 100, 0.001, 'lens: distortion writes the state');
  const readout2 = find(sec, 'lui-optics-readout');
  check(readout2 !== null && readout2.textContent.includes('No correction profile'),
    'lens: the profile switch still reads Profile, so the note stays');
  // Switch to manual and check the readout turns into the applied numbers.
  const segBtns = findAll(sec, 'lui-seg-btn');
  check(segBtns.length >= 2, 'lens: the profile switch has two positions');
  segBtns[1].click();
  check(h.state.lens.useProfile === false, 'lens: the manual position writes the state');
  const k = -optics.DISTORTION_K * (h.state.lens.distortion / 100);
  check(readout2 !== null && readout2.textContent.includes(k.toFixed(4)),
    `lens: the readout quotes the distortion coefficient ${k.toFixed(4)} `
    + `(said "${readout2?.textContent ?? ''}")`);
}

// =============================================================================
// Colour balance
// =============================================================================
{
  const h = harness() as Harness & { deps: { addSync(f: (s: EditState) => void): void } };
  const sec = cwUi.buildColorWheelsSection(h.hooks, h.deps).root as unknown as StubEl;
  h.sync();
  check(h.patches === 0, 'colour: building and syncing the panel patches nothing');

  const pads = findAll(sec, 'lui-cw-pad');
  check(pads.length === 3, 'colour: three wheels — shadows, midtones, highlights');

  // Drag the highlight pad half way toward the red axis: (0.5, 0) on the pad.
  pads[2].dispatch('pointerdown', { clientX: 150, clientY: 100 });
  pads[2].dispatch('pointerup', { clientX: 150, clientY: 100 });
  const hi = h.state.color.highlights;
  near(hi.r, 50, 0.5, 'colour: the pad writes the red axis of the highlight wheel');
  near(hi.g, -25, 0.5, 'colour: and the green axis, mean-free');
  near(hi.b, -25, 0.5, 'colour: and the blue axis');

  // The filtration must have been re-derived from it, canonically.
  const f = optics.filtrationFromWheel(hi);
  near(h.state.color.filtrationY, f.y, 1e-6, 'colour: yellow filtration follows the wheel');
  near(h.state.color.filtrationM, f.m, 1e-6, 'colour: magenta filtration follows the wheel');
  near(h.state.color.filtrationC, f.c, 1e-6, 'colour: cyan filtration follows the wheel');
  check(Math.min(h.state.color.filtrationY, h.state.color.filtrationM,
    h.state.color.filtrationC) === 0,
  'colour: one filter always reads 0 — the common part is only neutral density');
  near(h.state.color.filtrationC, 127.5, 0.5,
    'colour: a half-radius pull toward red is 127.5 units of cyan (0.5 x 1.7 x 150 D)');

  // Now the other direction: move the yellow filter and the wheel must follow.
  const before = { ...h.state.color.highlights };
  const yellow = slider(sec, 'Yellow');
  check(yellow !== null, 'colour: the head has a yellow filter');
  if (yellow) dragSlider(yellow, 85 / 170); // 85 units = 0.85 density
  near(h.state.color.filtrationY, 85, 0.5, 'colour: the yellow filter writes 85 units');
  const rgb = optics.wheelFromFiltration({
    y: h.state.color.filtrationY, m: h.state.color.filtrationM, c: h.state.color.filtrationC,
  });
  near(h.state.color.highlights.b, rgb.b, 1e-6, 'colour: the wheel follows the filter');
  check(h.state.color.highlights.b > before.b,
    'colour: adding yellow filtration moves the print toward blue');

  // The eight-range editor.
  const bands = findAll(sec, 'lui-cw-band');
  check(bands.length === 8, 'colour: eight ranges, the frozen order of ColorState.hsl');
  bands[5].click(); // Blue
  const lum = slider(sec, 'Luminance');
  if (lum) dragSlider(lum, 1);
  near(h.state.color.hsl[5].lum, 100, 0.001, 'colour: the range editor writes its own band');
  check(h.state.color.hsl.filter((b) => b.lum !== 0).length === 1,
    'colour: and only its own band');
  check(bands[5].classList.contains('lui-edited'),
    'colour: an edited range says so on its swatch');
}

// =============================================================================
// Proof
// =============================================================================
{
  const h = harness() as Harness & { deps: { addSync(f: (s: EditState) => void): void } };
  const sec = outUi.buildOutputSection(h.hooks, h.deps).root as unknown as StubEl;
  h.sync();
  check(h.patches === 0, 'proof: building and syncing the panel patches nothing');

  const stateRow = find(sec, 'lui-out-state-value');
  check(stateRow !== null && stateRow.textContent.includes('preview and export'),
    'proof: the panel states that preview and export share the proof');

  const toggle = find(sec, 'lui-proof-toggle');
  check(toggle !== null, 'proof: the section header carries the proof toggle');
  toggle?.click();
  check(h.state.proof.enabled, 'proof: the toggle turns proofing on');

  const sel = find(sec, 'lui-select');
  check(sel !== null, 'proof: an output space can be chosen');
  if (sel) {
    sel.value = 'fogra39-cmyk';
    sel.dispatch('change');
  }
  check(h.state.proof.space === 'fogra39-cmyk', 'proof: the space writes the state');
  const readout = find(sec, 'lui-optics-readout');
  const sp = optics.proofSpace('fogra39-cmyk');
  check(readout !== null && readout.textContent.includes(sp.name)
    && readout.textContent.includes(sp.dmax.toFixed(2)),
  `proof: the readout names the space and its Dmax (said "${readout?.textContent ?? ''}")`);
  check(readout !== null && readout.textContent.includes('1.8 % reflectance'),
    'proof: and converts the Dmax into a reflectance');
}

console.log(`ui optics selftest: ${passed}/${passed + failed} checks passed`);
(globalThis as { process?: { exitCode?: number } }).process!.exitCode = failed === 0 ? 0 : 1;
