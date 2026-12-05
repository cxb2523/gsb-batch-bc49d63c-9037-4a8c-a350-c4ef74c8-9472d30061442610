// "Dodge and burn" — the local-adjustment panel and its on-stage overlay
// (docs/darkroom.md section 1).
//
// The naming here is deliberate. These are printing operations: a dodge is
// measured in stops, not in percent; a burn is the same control with the sign
// reversed; the white-balance pair is the enlarger head's filtration. The
// panel says what the hands under the enlarger are doing.
//
// The module owns no state of its own beyond which mask is selected and
// whether the overlay is showing: everything else is EditState.masks, patched
// through the hooks, so undo/redo, copy/paste and the catalog get it for free.
// All mask mathematics lives in web/src/masks — this file only turns pointer
// gestures into shapes and shapes into pixels for the overlay.
//
// Wiring (for the integration layer): `buildMasksTool(canvas, hooks, deps)`
// returns `{ panel, overlay, sync, layout, setEnabled, isActive }`. Append
// `panel` to the control column, `overlay` to the stage (it positions itself
// over the canvas like the crop overlay does), call `sync` from the UI's state
// subscription and `layout` whenever the stage resizes or the view (zoom/pan)
// changes. The overlay hides itself while the crop tool is open (that tool
// renders the uncropped frame, which is not the space masks live in) and never
// swallows an event it did not act on, so stage panning and zooming keep
// working underneath it; `setEnabled(false)` suspends it outright for the
// moments the stage belongs to something else, e.g. a space-held pan while a
// brush mask is selected.
import '../styles/masks.css';
import type {
  BrushStroke, EditState, LinearMask, LocalAdjust, LocalAdjustment,
  MaskCombine, MaskShape, RadialMask, UiHooks,
} from '../types';
import { DEFAULT_LOCAL_ADJUST } from '../types';
import { MASK_LIMIT, combineStep, rasterizeMask, shapeDigest } from '../masks/index';
import type { SyncFn } from './dom';
import { btn, clamp, el, signed } from './dom';
import { createSegmented, createSlider, section } from './components';
import type { Slider } from './components';

interface Deps {
  addSync?(fn: SyncFn): void;
  toast?(msg: string, kind?: 'info' | 'error'): void;
}

export interface MasksTool {
  /** Accordion section for the right-hand control panel. */
  panel: HTMLElement;
  /** Stage overlay: mask outlines, handles and the red coverage view. */
  overlay: HTMLElement;
  /** Re-read EditState (undo/redo, photo switch, sibling edits). */
  sync(s: EditState): void;
  /** Re-measure the printed image box (stage resize, zoom, pan). */
  layout(): void;
  /** True while a mask is selected and the overlay is live. */
  isActive(): boolean;
  /**
   * Suspend the overlay without losing the selection — for the moments the
   * stage belongs to something else (a space-held pan over a brush mask, a
   * modal). The panel stays usable.
   */
  setEnabled(on: boolean): void;
}

const NS = 'http://www.w3.org/2000/svg';
/** Long edge of the coverage bitmap the overlay paints. */
const OVERLAY_RES = 320;
/** Minimum pointer travel (normalized) between two brush stroke points. */
const BRUSH_STEP = 0.004;

interface Box { x: number; y: number; w: number; h: number }

let seq = 0;
function newId(): string {
  seq += 1;
  return `mask-${Date.now().toString(36)}-${seq}`;
}

const round4 = (v: number): number => Number(v.toFixed(4));

function shapeLabel(shape: MaskShape): string {
  switch (shape.kind) {
    case 'radial': return shape.inside ? 'Radial' : 'Radial (outside)';
    case 'linear': return 'Gradient';
    case 'brush': return 'Brush';
    case 'luminosity': return 'Tone range';
  }
}

/** A fresh mask of each kind, placed where it is immediately visible. */
function newShape(kind: MaskShape['kind']): MaskShape {
  switch (kind) {
    case 'radial':
      return {
        kind: 'radial', cx: 0.5, cy: 0.5, rx: 0.25, ry: 0.25, angle: 0,
        feather: 0.5, inside: true,
      };
    case 'linear':
      return { kind: 'linear', x0: 0.5, y0: 0.15, x1: 0.5, y1: 0.55 };
    case 'brush':
      return { kind: 'brush', strokes: [] };
    case 'luminosity':
      return { kind: 'luminosity', lo: 0.6, hi: 1, feather: 0.15 };
  }
}

function newMask(kind: MaskShape['kind'], n: number): LocalAdjustment {
  return {
    id: newId(),
    name: `${shapeLabel(newShape(kind))} ${n}`,
    enabled: true,
    inverted: false,
    combine: 'add',
    amount: 1,
    shape: newShape(kind),
    // A new mask starts at a burn of a third of a stop: it does something the
    // moment it is drawn, and a third of a stop is what a printer reaches for.
    adjust: { ...DEFAULT_LOCAL_ADJUST, exposureEv: -0.33 },
  };
}

/** How a dodge/burn readout speaks: stops, with the operation named. */
function stopsLabel(v: number): string {
  if (Math.abs(v) < 0.005) return '0 stops';
  const s = `${signed(v, 2)} stops`;
  return v > 0 ? `${s} (dodge)` : `${s} (burn)`;
}

export function buildMasksTool(
  viewport: HTMLElement, hooks: UiHooks, deps: Deps = {},
): MasksTool {
  // ------------------------------------------------------------------ state
  let selectedId: string | null = null;
  let showOverlay = true;
  let brushRadius = 0.12;
  let brushHardness = 0.5;
  let brushFlow = 0.6;
  let brushErase = false;
  let painting = false;
  let enabled = true;

  const masksOf = (): LocalAdjustment[] => hooks.getState().masks ?? [];
  const selected = (): LocalAdjustment | null =>
    masksOf().find((m) => m.id === selectedId) ?? null;

  /** Replace one mask, preserving order. `mergeKey` coalesces a drag. */
  function patchMask(id: string, patch: Partial<LocalAdjustment>, mergeKey?: string): void {
    const next = masksOf().map((m) => (m.id === id ? { ...m, ...patch } : m));
    hooks.patch({ masks: next }, mergeKey ? { mergeKey } : undefined);
  }
  function patchAdjust(id: string, patch: Partial<LocalAdjust>, mergeKey?: string): void {
    const m = masksOf().find((x) => x.id === id);
    if (!m) return;
    patchMask(id, { adjust: { ...m.adjust, ...patch } }, mergeKey);
  }
  function patchShape(id: string, shape: MaskShape, mergeKey?: string): void {
    patchMask(id, { shape }, mergeKey);
  }

  // ------------------------------------------------------------------ panel

  const sec = section('Dodge and burn', false);
  sec.root.classList.add('lui-masks');
  const body = sec.body;

  const intro = el('div', 'lui-masks-intro',
    'Local work on the print. A mask is where your hands go under the enlarger: '
    + 'the exposure readout is in stops, because that is what a dodge is measured in.');
  body.append(intro);

  const addRow = el('div', 'lui-masks-add');
  const addLabel = el('span', 'lui-masks-add-label', 'Add');
  addRow.append(addLabel);
  const KINDS: { kind: MaskShape['kind']; label: string; title: string }[] = [
    { kind: 'radial', label: 'Radial', title: 'The burning card with a hole in it: an ellipse, feathered, inside or outside' },
    { kind: 'linear', label: 'Gradient', title: 'The card pulled across the easel: a linear gradient, for sky burns' },
    { kind: 'brush', label: 'Brush', title: 'Freehand dodging and burning; paint to add, hold Alt to take away' },
    { kind: 'luminosity', label: 'Tone range', title: 'Select by tone instead of place — burn only the highlights' },
  ];
  for (const k of KINDS) {
    const b = btn('lui-masks-add-btn', k.label, () => addMask(k.kind));
    b.title = k.title;
    addRow.append(b);
  }
  body.append(addRow);

  const listEl = el('div', 'lui-masks-list');
  body.append(listEl);
  const emptyEl = el('div', 'lui-masks-empty',
    'No local adjustments. The print is exposed evenly across the frame.');
  body.append(emptyEl);

  const editor = el('div', 'lui-masks-editor');
  body.append(editor);

  // -- shape controls (per kind) -------------------------------------------

  const shapeBox = el('div', 'lui-masks-shape');
  editor.append(shapeBox);

  const featherSl = createSlider({
    label: 'Feather', min: 0, max: 100, step: 1, def: 50,
    fmt: (v) => `${v.toFixed(0)}%`,
    onInput: (v) => {
      const m = selected();
      if (!m || m.shape.kind !== 'radial') return;
      patchShape(m.id, { ...m.shape, feather: v / 100 }, `mask-feather-${m.id}`);
    },
  });
  featherSl.el.title = 'Softness of the card edge, as a fraction of the radius';
  const sideSeg = createSegmented<'inside' | 'outside'>({
    label: 'Affects',
    options: [{ value: 'inside', label: 'Inside' }, { value: 'outside', label: 'Outside' }],
    onChange: (v) => {
      const m = selected();
      if (!m || m.shape.kind !== 'radial') return;
      patchShape(m.id, { ...m.shape, inside: v === 'inside' });
    },
  });
  sideSeg.el.title = 'Whether the adjustment lands inside the card\'s hole or everywhere else';
  const radialBox = el('div', 'lui-masks-kind');
  radialBox.append(featherSl.el, sideSeg.el);

  const brushBox = el('div', 'lui-masks-kind');
  const sizeSl = createSlider({
    label: 'Brush size', min: 1, max: 50, step: 1, def: 12,
    fmt: (v) => `${v.toFixed(0)}%`,
    onInput: (v) => { brushRadius = v / 100; },
  });
  sizeSl.el.title = 'Radius as a percentage of the frame\'s long edge';
  const hardSl = createSlider({
    label: 'Hardness', min: 0, max: 100, step: 1, def: 50,
    fmt: (v) => `${v.toFixed(0)}%`,
    onInput: (v) => { brushHardness = v / 100; },
  });
  const flowSl = createSlider({
    label: 'Flow', min: 5, max: 100, step: 1, def: 60,
    fmt: (v) => `${v.toFixed(0)}%`,
    onInput: (v) => { brushFlow = v / 100; },
  });
  flowSl.el.title = 'How much one stroke lays down; build up with repeated strokes';
  const eraseSeg = createSegmented<'paint' | 'erase'>({
    label: 'Stroke',
    options: [{ value: 'paint', label: 'Paint' }, { value: 'erase', label: 'Erase' }],
    onChange: (v) => { brushErase = v === 'erase'; },
  });
  eraseSeg.set('paint');
  eraseSeg.el.title = 'Erase takes the mask away again; holding Alt while painting does the same';
  const clearBtn = btn('lui-btn lui-btn-small', 'Clear strokes', () => {
    const m = selected();
    if (!m || m.shape.kind !== 'brush') return;
    patchShape(m.id, { kind: 'brush', strokes: [] });
  });
  brushBox.append(sizeSl.el, hardSl.el, flowSl.el, eraseSeg.el, clearBtn);

  const lumBox = el('div', 'lui-masks-kind');
  const loSl = createSlider({
    label: 'From', min: 0, max: 100, step: 1, def: 60,
    fmt: (v) => `${v.toFixed(0)}%`,
    onInput: (v) => {
      const m = selected();
      if (!m || m.shape.kind !== 'luminosity') return;
      patchShape(m.id, { ...m.shape, lo: v / 100 }, `mask-lo-${m.id}`);
    },
  });
  const hiSl = createSlider({
    label: 'To', min: 0, max: 100, step: 1, def: 100,
    fmt: (v) => `${v.toFixed(0)}%`,
    onInput: (v) => {
      const m = selected();
      if (!m || m.shape.kind !== 'luminosity') return;
      patchShape(m.id, { ...m.shape, hi: v / 100 }, `mask-hi-${m.id}`);
    },
  });
  const lumFeatherSl = createSlider({
    label: 'Feather', min: 0, max: 50, step: 1, def: 15,
    fmt: (v) => `${v.toFixed(0)}%`,
    onInput: (v) => {
      const m = selected();
      if (!m || m.shape.kind !== 'luminosity') return;
      patchShape(m.id, { ...m.shape, feather: v / 100 }, `mask-lfeather-${m.id}`);
    },
  });
  const lumNote = el('div', 'lui-masks-note',
    'Selected on the print you are looking at: 0% is paper white in the shadows, '
    + '100% the brightest the print goes. The stage overlay cannot draw this one — '
    + 'it follows the render, not the frame.');
  lumBox.append(loSl.el, hiSl.el, lumFeatherSl.el, lumNote);

  const gradNote = el('div', 'lui-masks-note lui-masks-kind',
    'Drag the two handles on the stage: the print is unchanged at the first line '
    + 'and fully adjusted from the second on.');

  shapeBox.append(radialBox, brushBox, lumBox, gradNote);

  // -- mask-level controls --------------------------------------------------

  const combineSeg = createSegmented<MaskCombine>({
    label: 'Combine',
    options: [
      { value: 'add', label: 'Add' },
      { value: 'subtract', label: 'Subtract' },
      { value: 'intersect', label: 'Intersect' },
    ],
    onChange: (v) => {
      const m = selected();
      if (m) patchMask(m.id, { combine: v });
    },
  });
  combineSeg.el.title = 'How this mask meets the ones above it: Add stands on its own, '
    + 'Subtract applies only outside them, Intersect only inside them';

  const invertBtn = btn('lui-masks-toggle', 'Invert', () => {
    const m = selected();
    if (m) patchMask(m.id, { inverted: !m.inverted });
  });
  invertBtn.title = 'Swap what the mask covers for what it does not';

  const overlayBtn = btn('lui-masks-toggle', 'Show mask', () => {
    showOverlay = !showOverlay;
    refresh();
  });
  overlayBtn.title = 'Paint the mask over the print in red while you place it';

  const toggles = el('div', 'lui-masks-toggles');
  toggles.append(invertBtn, overlayBtn);

  const amountSl = createSlider({
    label: 'Strength', min: 0, max: 100, step: 1, def: 100,
    fmt: (v) => `${v.toFixed(0)}%`,
    onInput: (v) => {
      const m = selected();
      if (m) patchMask(m.id, { amount: v / 100 }, `mask-amount-${m.id}`);
    },
  });
  amountSl.el.title = 'Overall strength of this adjustment, everywhere the mask reaches';

  editor.append(combineSeg.el, toggles, amountSl.el);

  // -- the adjustment itself ------------------------------------------------

  const adjBox = el('div', 'lui-masks-adjust');
  editor.append(adjBox);

  interface Bound { slider: Slider; get(a: LocalAdjust): number }
  const bounds: Bound[] = [];
  function bindAdjust(
    label: string, key: keyof LocalAdjust & string, min: number, max: number,
    step: number, fmt: (v: number) => string, title: string,
  ): void {
    const sl = createSlider({
      label, min, max, step, def: 0, fmt,
      onInput: (v) => {
        const m = selected();
        if (m) patchAdjust(m.id, { [key]: v } as Partial<LocalAdjust>, `mask-${key}-${m.id}`);
      },
      onReset: () => {
        const m = selected();
        if (m) patchAdjust(m.id, { [key]: 0 } as Partial<LocalAdjust>);
      },
    });
    sl.el.title = title;
    adjBox.append(sl.el);
    bounds.push({ slider: sl, get: (a) => (a[key] as number) ?? 0 });
  }

  bindAdjust('Exposure', 'exposureEv', -4, 4, 0.05, stopsLabel,
    'Print exposure over the mask, in stops. Positive holds light back (a dodge, '
    + 'a lighter print); negative gives it more (a burn).');
  bindAdjust('Contrast', 'contrast', -100, 100, 1, (v) => signed(v),
    'Local contrast grade over the mask');
  bindAdjust('Highlights', 'highlights', -100, 100, 1, (v) => signed(v),
    'Holds back or opens the bright end inside the mask');
  bindAdjust('Shadows', 'shadows', -100, 100, 1, (v) => signed(v),
    'Holds back or opens the dark end inside the mask');
  bindAdjust('Saturation', 'saturation', -100, 100, 1, (v) => signed(v),
    'Local saturation');
  bindAdjust('Filtration warm/cool', 'tempK', -3000, 3000, 50,
    (v) => `${signed(v, 0)} K`,
    'Enlarger-head filtration over the mask, as a shift from the print\'s own '
    + 'white balance. Warmer to the right.');
  bindAdjust('Filtration green/magenta', 'tint', -75, 75, 1, (v) => signed(v),
    'The magenta/green axis of the same filtration');
  bindAdjust('Clarity', 'clarity', -100, 100, 1, (v) => signed(v),
    'Mid-frequency local contrast inside the mask, bounded to half a stop so it '
    + 'lifts structure instead of drawing halos');

  const gradeNote = el('div', 'lui-masks-note',
    'A local paper-grade override is in the contract but has no print module to '
    + 'act on yet, so it is not offered here.');
  const toneAboveNote = el('div', 'lui-masks-note',
    'A tone-range mask sits above this one. Its region depends on the render, '
    + 'so the red overlay below shows this mask without it — the print itself '
    + 'combines them correctly.');
  editor.append(toneAboveNote, gradeNote);

  // ---------------------------------------------------------------- overlay

  const root = el('div', 'lui-masks-overlay');
  const cover = el('canvas', 'lui-masks-cover');
  const svg = document.createElementNS(NS, 'svg') as SVGSVGElement;
  svg.setAttribute('class', 'lui-masks-svg');
  root.append(cover, svg);
  const handles: HTMLElement[] = [];
  const ctx = cover.getContext('2d');

  /** The printed image's box inside the overlay, in css px. */
  function printBox(): Box | null {
    const dims = hooks.getImageDims();
    if (!dims) return null;
    const s = hooks.getState();
    let iw = dims.width;
    let ih = dims.height;
    if (s.orient === 90 || s.orient === 270) { const t = iw; iw = ih; ih = t; }
    const th = (Math.abs(s.rotateDeg) * Math.PI) / 180;
    let bw = iw * Math.cos(th) + ih * Math.sin(th);
    let bh = iw * Math.sin(th) + ih * Math.cos(th);
    if (s.crop) {
      bw *= s.crop.w;
      bh *= s.crop.h;
    }
    const cw = viewport.clientWidth;
    const chh = viewport.clientHeight;
    if (cw < 2 || chh < 2 || bw <= 0 || bh <= 0) return null;
    // Same fit the GPU uses (index.ts render()): fit the cropped frame into the
    // canvas, then zoom about the centre and pan. Pan is in device pixels.
    const dpr = window.devicePixelRatio || 1;
    const v = hooks.getView();
    const fit = Math.min((cw * dpr) / bw, (chh * dpr) / bh);
    const scale = v.zoom > 0 ? fit * v.zoom : 1;
    const qw = (bw * scale) / dpr;
    const qh = (bh * scale) / dpr;
    return {
      x: (cw - qw) / 2 + v.panX / dpr,
      y: (chh - qh) / 2 + v.panY / dpr,
      w: qw,
      h: qh,
    };
  }

  /** Aspect ratio of the cropped frame, which is what the mask maths uses. */
  function frameAspect(): number {
    const b = printBox();
    return b && b.h > 0 ? b.w / b.h : 1;
  }

  const toNorm = (b: Box, px: number, py: number): { x: number; y: number } =>
    ({ x: (px - b.x) / b.w, y: (py - b.y) / b.h });
  const toPx = (b: Box, p: { x: number; y: number }): { x: number; y: number } =>
    ({ x: b.x + p.x * b.w, y: b.y + p.y * b.h });

  /** Point on a radial mask's boundary at parametric angle `t` (ellipse frame). */
  function ellipsePoint(m: RadialMask, t: number, aspect: number): { x: number; y: number } {
    const th = (m.angle * Math.PI) / 180;
    const cs = Math.cos(th);
    const sn = Math.sin(th);
    const a = m.rx * aspect * Math.cos(t);
    const b = m.ry * Math.sin(t);
    return { x: m.cx + (a * cs - b * sn) / aspect, y: m.cy + (a * sn + b * cs) };
  }

  /** Pointer position in the mask's own (rotated, aspect-corrected) frame. */
  function inEllipseFrame(
    m: RadialMask, x: number, y: number, aspect: number,
  ): { u: number; v: number } {
    const th = (m.angle * Math.PI) / 180;
    const cs = Math.cos(th);
    const sn = Math.sin(th);
    const u = (x - m.cx) * aspect;
    const v = y - m.cy;
    return { u: u * cs + v * sn, v: -u * sn + v * cs };
  }

  // -- overlay rendering ----------------------------------------------------

  function clearHandles(): void {
    for (const h of handles) h.remove();
    handles.length = 0;
  }

  function addHandle(cls: string, p: { x: number; y: number }, role: string): HTMLElement {
    const h = el('div', `lui-masks-handle ${cls}`);
    h.dataset.role = role;
    h.style.left = `${p.x}px`;
    h.style.top = `${p.y}px`;
    root.append(h);
    handles.push(h);
    return h;
  }

  function svgClear(): void {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
  }

  /**
   * Effective coverage of the selected mask at overlay resolution: its own
   * shape, inverted and scaled by strength, combined with everything above it
   * exactly as the develop pass does. Luminosity masks are not drawable here —
   * their region is a property of the render, not of the frame — so they are
   * skipped and reported instead.
   */
  function overlayCoverage(w: number, h: number): Float32Array | null {
    const list = (masksOf().filter((m) => m.enabled)).slice(0, MASK_LIMIT);
    const sel = selected();
    if (!sel || sel.shape.kind === 'luminosity') return null;
    const aspect = frameAspect();
    const acc = new Float32Array(w * h);
    let out: Float32Array | null = null;
    for (const m of list) {
      if (m.shape.kind === 'luminosity') continue; // unknowable without the render
      const own = rasterizeMask(m.shape, w, h, undefined, aspect);
      const amt = clamp(m.amount, 0, 1);
      const eff = new Float32Array(w * h);
      for (let i = 0; i < eff.length; i++) {
        const o = (m.inverted ? 1 - own[i] : own[i]) * amt;
        const r = combineStep(acc[i], o, m.combine);
        eff[i] = r.eff;
        acc[i] = r.acc;
      }
      if (m.id === sel.id) out = eff;
    }
    return out;
  }

  function paintCoverage(b: Box): void {
    if (!ctx) return;
    const long = Math.max(1, Math.round(OVERLAY_RES));
    const aspect = b.w / Math.max(b.h, 1e-6);
    const w = aspect >= 1 ? long : Math.max(1, Math.round(long * aspect));
    const h = aspect >= 1 ? Math.max(1, Math.round(long / aspect)) : long;
    const cov = overlayCoverage(w, h);
    cover.width = w;
    cover.height = h;
    cover.style.left = `${b.x}px`;
    cover.style.top = `${b.y}px`;
    cover.style.width = `${b.w}px`;
    cover.style.height = `${b.h}px`;
    if (!cov) {
      cover.style.display = 'none';
      return;
    }
    cover.style.display = '';
    const img = ctx.createImageData(w, h);
    for (let i = 0; i < cov.length; i++) {
      // The darkroom-software convention: the mask is a translucent red wash.
      img.data[i * 4] = 214;
      img.data[i * 4 + 1] = 60;
      img.data[i * 4 + 2] = 48;
      img.data[i * 4 + 3] = Math.round(clamp(cov[i], 0, 1) * 130);
    }
    ctx.putImageData(img, 0, 0);
  }

  function renderOverlay(): void {
    const m = selected();
    const b = printBox();
    svgClear();
    clearHandles();
    // The crop tool owns the stage while it is open — and it renders the
    // UNCROPPED frame, which is not the space masks are defined in, so an
    // overlay drawn then would point at the wrong pixels.
    const cropping = hooks.getTool() === 'crop';
    if (!m || !b || !showOverlay || !enabled || cropping) {
      root.style.display = 'none';
      return;
    }
    root.style.display = '';
    root.classList.toggle('lui-masks-painting', m.shape.kind === 'brush');
    svg.setAttribute('width', String(viewport.clientWidth));
    svg.setAttribute('height', String(viewport.clientHeight));
    svg.setAttribute('viewBox', `0 0 ${viewport.clientWidth} ${viewport.clientHeight}`);
    paintCoverage(b);

    const aspect = frameAspect();
    if (m.shape.kind === 'radial') {
      const s = m.shape;
      const path = document.createElementNS(NS, 'path');
      let d = '';
      const N = 96;
      for (let i = 0; i <= N; i++) {
        const p = toPx(b, ellipsePoint(s, (i / N) * Math.PI * 2, aspect));
        d += `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
      }
      path.setAttribute('d', `${d}Z`);
      path.setAttribute('class', 'lui-masks-outline');
      svg.append(path);
      addHandle('lui-masks-h-move', toPx(b, { x: s.cx, y: s.cy }), 'move');
      addHandle('lui-masks-h-x', toPx(b, ellipsePoint(s, 0, aspect)), 'rx');
      addHandle('lui-masks-h-x', toPx(b, ellipsePoint(s, Math.PI, aspect)), 'rx');
      addHandle('lui-masks-h-y', toPx(b, ellipsePoint(s, Math.PI / 2, aspect)), 'ry');
      addHandle('lui-masks-h-y', toPx(b, ellipsePoint(s, -Math.PI / 2, aspect)), 'ry');
      const rp = ellipsePoint({ ...s, rx: s.rx * 1.35, ry: s.ry * 1.35 }, 0, aspect);
      const rh = addHandle('lui-masks-h-rot', toPx(b, rp), 'rotate');
      rh.title = 'Turn the card';
    } else if (m.shape.kind === 'linear') {
      const s = m.shape;
      const p0 = toPx(b, { x: s.x0, y: s.y0 });
      const p1 = toPx(b, { x: s.x1, y: s.y1 });
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const span = Math.max(viewport.clientWidth, viewport.clientHeight);
      for (const [p, cls] of [[p0, 'lui-masks-line-start'], [p1, 'lui-masks-line-end']] as const) {
        const l = document.createElementNS(NS, 'line');
        l.setAttribute('x1', String(p.x - nx * span));
        l.setAttribute('y1', String(p.y - ny * span));
        l.setAttribute('x2', String(p.x + nx * span));
        l.setAttribute('y2', String(p.y + ny * span));
        l.setAttribute('class', `lui-masks-outline ${cls}`);
        svg.append(l);
      }
      const axis = document.createElementNS(NS, 'line');
      axis.setAttribute('x1', String(p0.x));
      axis.setAttribute('y1', String(p0.y));
      axis.setAttribute('x2', String(p1.x));
      axis.setAttribute('y2', String(p1.y));
      axis.setAttribute('class', 'lui-masks-axis');
      svg.append(axis);
      addHandle('lui-masks-h-move', p0, 'p0');
      addHandle('lui-masks-h-move', p1, 'p1');
      addHandle('lui-masks-h-mid',
        { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 }, 'gmove');
    }
  }

  // -- pointer handling -----------------------------------------------------

  interface Drag {
    role: string;
    box: Box;
    start: { x: number; y: number };
    shape: MaskShape;
    id: string;
  }
  let drag: Drag | null = null;

  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const m = selected();
    const b = printBox();
    if (!m || !b) return;
    const r = viewport.getBoundingClientRect();
    const px = e.clientX - r.left;
    const py = e.clientY - r.top;
    const n = toNorm(b, px, py);
    const target = e.target as HTMLElement;
    const role = target.dataset ? target.dataset.role : undefined;

    if (m.shape.kind === 'brush') {
      // Painting starts anywhere on the print.
      if (n.x < -0.05 || n.x > 1.05 || n.y < -0.05 || n.y > 1.05) return;
      e.preventDefault();
      root.setPointerCapture(e.pointerId);
      painting = true;
      const stroke: BrushStroke = {
        points: [{ x: round4(n.x), y: round4(n.y) }],
        radius: brushRadius,
        hardness: brushHardness,
        flow: brushFlow,
        erase: brushErase !== e.altKey, // Alt inverts the current mode
      };
      patchShape(m.id, { kind: 'brush', strokes: [...m.shape.strokes, stroke] },
        `mask-stroke-${m.id}-${m.shape.strokes.length}`);
      renderOverlay();
      return;
    }

    if (!role) {
      // Clicking the print with a radial selected moves it there; a gradient
      // is only moved by its handles (its lines are infinite).
      if (m.shape.kind !== 'radial') return;
      const f = inEllipseFrame(m.shape, n.x, n.y, frameAspect());
      const inside = Math.hypot(f.u / Math.max(m.shape.rx * frameAspect(), 1e-6),
        f.v / Math.max(m.shape.ry, 1e-6)) <= 1;
      if (!inside) return;
      e.preventDefault();
      root.setPointerCapture(e.pointerId);
      drag = { role: 'move', box: b, start: n, shape: m.shape, id: m.id };
      return;
    }
    e.preventDefault();
    root.setPointerCapture(e.pointerId);
    drag = { role, box: b, start: n, shape: m.shape, id: m.id };
  });

  root.addEventListener('pointermove', (e) => {
    const m = selected();
    if (!m) return;
    const b = drag ? drag.box : printBox();
    if (!b) return;
    const r = viewport.getBoundingClientRect();
    const n = toNorm(b, e.clientX - r.left, e.clientY - r.top);

    if (painting && m.shape.kind === 'brush') {
      const strokes = m.shape.strokes;
      const cur = strokes[strokes.length - 1];
      if (!cur) return;
      const last = cur.points[cur.points.length - 1];
      if (Math.hypot(n.x - last.x, n.y - last.y) < BRUSH_STEP) return;
      const next: BrushStroke = {
        ...cur, points: [...cur.points, { x: round4(n.x), y: round4(n.y) }],
      };
      patchShape(m.id, { kind: 'brush', strokes: [...strokes.slice(0, -1), next] },
        `mask-stroke-${m.id}-${strokes.length - 1}`);
      renderOverlay();
      return;
    }
    if (!drag) return;
    const aspect = b.w / Math.max(b.h, 1e-6);

    if (drag.shape.kind === 'radial') {
      const s0 = drag.shape;
      if (drag.role === 'move') {
        patchShape(drag.id, {
          ...s0,
          cx: round4(clamp(s0.cx + (n.x - drag.start.x), -0.5, 1.5)),
          cy: round4(clamp(s0.cy + (n.y - drag.start.y), -0.5, 1.5)),
        }, `mask-move-${drag.id}`);
      } else if (drag.role === 'rx' || drag.role === 'ry') {
        const f = inEllipseFrame(s0, n.x, n.y, aspect);
        const next: RadialMask = drag.role === 'rx'
          ? { ...s0, rx: round4(clamp(Math.abs(f.u) / aspect, 0.005, 4)) }
          : { ...s0, ry: round4(clamp(Math.abs(f.v), 0.005, 4)) };
        patchShape(drag.id, next, `mask-size-${drag.id}`);
      } else if (drag.role === 'rotate') {
        const u = (n.x - s0.cx) * aspect;
        const v = n.y - s0.cy;
        const deg = (Math.atan2(v, u) * 180) / Math.PI;
        patchShape(drag.id, { ...s0, angle: round4(deg) }, `mask-rot-${drag.id}`);
      }
      renderOverlay();
      return;
    }
    if (drag.shape.kind === 'linear') {
      const s0 = drag.shape;
      const dx = n.x - drag.start.x;
      const dy = n.y - drag.start.y;
      let next: LinearMask;
      if (drag.role === 'p0') {
        next = { ...s0, x0: round4(s0.x0 + dx), y0: round4(s0.y0 + dy) };
      } else if (drag.role === 'p1') {
        next = { ...s0, x1: round4(s0.x1 + dx), y1: round4(s0.y1 + dy) };
      } else {
        next = {
          ...s0,
          x0: round4(s0.x0 + dx), y0: round4(s0.y0 + dy),
          x1: round4(s0.x1 + dx), y1: round4(s0.y1 + dy),
        };
      }
      patchShape(drag.id, next, `mask-grad-${drag.id}`);
      renderOverlay();
    }
  });

  const endDrag = (): void => {
    drag = null;
    painting = false;
  };
  root.addEventListener('pointerup', endDrag);
  root.addEventListener('pointercancel', endDrag);

  // ------------------------------------------------------------------ list

  function buildRow(m: LocalAdjustment, i: number, n: number): HTMLElement {
    const row = el('div', 'lui-masks-row');
    row.classList.toggle('lui-active', m.id === selectedId);
    const eye = btn('lui-masks-eye', m.enabled ? '●' : '○', (e) => {
      e.stopPropagation();
      patchMask(m.id, { enabled: !m.enabled });
    });
    eye.title = m.enabled ? 'Turn this adjustment off' : 'Turn this adjustment on';
    eye.classList.toggle('lui-off', !m.enabled);
    const name = el('span', 'lui-masks-name', m.name);
    const kind = el('span', 'lui-masks-kind-tag', shapeLabel(m.shape));
    const ev = el('span', 'lui-masks-ev',
      m.adjust.exposureEv === 0 ? '' : `${signed(m.adjust.exposureEv, 2)}`);
    ev.title = m.adjust.exposureEv > 0 ? 'dodged' : 'burned';
    const up = btn('lui-masks-mini', '↑', (e) => { e.stopPropagation(); move(i, -1); });
    up.disabled = i === 0;
    up.title = 'Move up: masks combine from the top down';
    const down = btn('lui-masks-mini', '↓', (e) => { e.stopPropagation(); move(i, 1); });
    down.disabled = i === n - 1;
    const del = btn('lui-masks-mini lui-masks-del', '×', (e) => {
      e.stopPropagation();
      remove(m.id);
    });
    del.title = 'Delete this adjustment';
    row.append(eye, name, kind, ev, up, down, del);
    row.addEventListener('click', () => {
      selectedId = m.id;
      refresh();
    });
    if (i >= MASK_LIMIT) {
      row.classList.add('lui-masks-over');
      row.title = `Only the first ${MASK_LIMIT} enabled adjustments are printed`;
    }
    return row;
  }

  function addMask(kind: MaskShape['kind']): void {
    const list = masksOf();
    if (list.filter((m) => m.enabled).length >= MASK_LIMIT) {
      deps.toast?.(`The print applies ${MASK_LIMIT} masks at once; turn one off first`,
        'error');
      return;
    }
    const m = newMask(kind, list.length + 1);
    hooks.patch({ masks: [...list, m] });
    selectedId = m.id;
    showOverlay = true;
    refresh();
  }

  function remove(id: string): void {
    hooks.patch({ masks: masksOf().filter((m) => m.id !== id) });
    if (selectedId === id) selectedId = null;
    refresh();
  }

  function move(i: number, d: number): void {
    const list = [...masksOf()];
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    const t = list[i];
    list[i] = list[j];
    list[j] = t;
    hooks.patch({ masks: list });
    refresh();
  }

  // --------------------------------------------------------------- refresh

  function refresh(): void {
    const list = masksOf();
    if (selectedId && !list.some((m) => m.id === selectedId)) selectedId = null;
    if (!selectedId && list.length > 0) selectedId = list[list.length - 1].id;

    listEl.replaceChildren(...list.map((m, i) => buildRow(m, i, list.length)));
    emptyEl.style.display = list.length ? 'none' : '';
    const m = selected();
    editor.style.display = m ? '' : 'none';
    if (m) {
      combineSeg.set(m.combine);
      invertBtn.classList.toggle('lui-active', m.inverted);
      overlayBtn.classList.toggle('lui-active', showOverlay);
      amountSl.set(Math.round(m.amount * 100));
      for (const b of bounds) b.slider.set(b.get(m.adjust));
      // The wash cannot include a tone-range mask above this one (its region
      // is a property of the render, not of the frame), and combine modes read
      // from what is above — so say when the two differ.
      const above = list.slice(0, list.indexOf(m));
      toneAboveNote.style.display = m.combine !== 'add'
        && m.shape.kind !== 'luminosity'
        && above.some((x) => x.enabled && x.shape.kind === 'luminosity') ? '' : 'none';
      radialBox.style.display = m.shape.kind === 'radial' ? '' : 'none';
      brushBox.style.display = m.shape.kind === 'brush' ? '' : 'none';
      lumBox.style.display = m.shape.kind === 'luminosity' ? '' : 'none';
      gradNote.style.display = m.shape.kind === 'linear' ? '' : 'none';
      if (m.shape.kind === 'radial') {
        featherSl.set(Math.round(m.shape.feather * 100));
        sideSeg.set(m.shape.inside ? 'inside' : 'outside');
      } else if (m.shape.kind === 'luminosity') {
        loSl.set(Math.round(m.shape.lo * 100));
        hiSl.set(Math.round(m.shape.hi * 100));
        lumFeatherSl.set(Math.round(m.shape.feather * 100));
      } else if (m.shape.kind === 'brush') {
        sizeSl.set(Math.round(brushRadius * 100));
        hardSl.set(Math.round(brushHardness * 100));
        flowSl.set(Math.round(brushFlow * 100));
        eraseSeg.set(brushErase ? 'erase' : 'paint');
      }
    }
    renderOverlay();
    signature = stackSignature(hooks.getState());
  }

  /**
   * Everything this panel and its overlay draw from EditState. The sync hook
   * fires on every patch in the application — a global exposure drag included
   * — and rebuilding the stack and re-rasterizing the wash on each of those
   * would put milliseconds of DOM and CPU work inside another control's drag.
   */
  function stackSignature(s: EditState): string {
    const parts: string[] = [
      s.crop ? `${s.crop.x},${s.crop.y},${s.crop.w},${s.crop.h}` : '-',
      String(s.orient), String(s.rotateDeg), s.flipH ? '1' : '0', s.flipV ? '1' : '0',
    ];
    for (const m of s.masks ?? []) {
      parts.push(`${m.id}:${m.enabled ? 1 : 0}:${m.inverted ? 1 : 0}:${m.combine}:`
        + `${m.amount}:${JSON.stringify(m.adjust)}:${shapeDigest(m.shape)}`);
    }
    return parts.join('|');
  }
  let signature = ' '; // never equal to a real signature

  function syncState(s: EditState): void {
    if (drag || painting) return; // our own patches echo back mid-drag
    if (stackSignature(s) === signature) return;
    refresh();
  }

  deps.addSync?.(syncState);

  refresh();

  return {
    panel: sec.root,
    overlay: root,
    sync: syncState,
    layout: () => renderOverlay(),
    isActive: () => enabled && showOverlay && selected() !== null
      && hooks.getTool() !== 'crop',
    setEnabled: (on) => {
      if (on === enabled) return;
      enabled = on;
      if (!on) {
        drag = null;
        painting = false;
      }
      renderOverlay();
    },
  };
}
