// "Colour balance" accordion section (docs/darkroom.md section 6): the
// shadow/midtone/highlight wheels, the SAME operation written as enlarger head
// filtration, and the eight-range colour editor.
//
// The two representations are one operation. Moving a wheel re-derives the
// Y/M/C numbers and moving Y/M/C re-derives the wheel, through
// `filtrationFromWheel` / `wheelFromFiltration` in web/src/gpu/optics.ts —
// which round-trip exactly (measured: 7e-15 printing units, and the two
// representations render bit-identically). The switch below only decides which
// one you are looking at.
//
// A colour head's filters are subtractive, so the numbers behave the way they
// do in a darkroom: adding yellow filtration prints LESS yellow. The common
// component of the three filters is neutral density — it changes exposure, not
// colour — so it is divided out and at least one filter always reads 0, which
// is exactly what a printer dials.
import '../styles/optics.css';
import type { ColorState, ColorWheel, UiHooks } from '../types';
import { DEFAULT_EDIT_STATE } from '../types';
import {
  HSL_CENTERS, HSL_HUE_DEG, HSL_LUM_STOPS, HSL_NAMES, WHEEL_FULL_DENSITY,
  WHEEL_LUMA_STOPS, filtrationFromWheel, wheelFromFiltration,
} from '../gpu/optics';
import type { SyncFn } from './dom';
import { clamp, el } from './dom';
import { BASIC_CONTROLS, HELP } from './help';
import { createSegmented, createSlider, section } from './components';

interface Deps {
  addSync(fn: SyncFn): void;
}

export interface ColorWheelsSection { root: HTMLElement }

const DEF: ColorState = DEFAULT_EDIT_STATE.color;
type WheelKey = 'shadows' | 'midtones' | 'highlights';
const WHEELS: { key: WheelKey; name: string }[] = [
  { key: 'shadows', name: 'Shadows' },
  { key: 'midtones', name: 'Midtones' },
  { key: 'highlights', name: 'Highlights' },
];

Object.assign(HELP, {
  'color.wheels': {
    label: 'Colour balance',
    line: 'Three colour casts: one for the shadows, one for the midtones and '
      + 'one for the highlights. Drag a pad away from its centre to send that '
      + 'part of the tonal scale toward a colour.',
    physics: 'Lift, gamma and gain on display code values. The highlight wheel '
      + 'IS the enlarger head — switch the readout to see it in printing units.',
  },
  'color.filtration': {
    label: 'Head filtration',
    line: 'The same colour balance as a colour head’s yellow, magenta and cyan '
      + 'filters, in printing units.',
    physics: '100 units = 1.00 density of that filter. Adding yellow prints LESS '
      + 'yellow; dialling all three at once is only neutral density, so one always reads 0.',
  },
  'color.luma': {
    label: 'Brightness',
    line: 'How bright that part of the tonal scale is, without touching its colour.',
    physics: '±100 is ±0.5 stop for the highlight wheel; the shadow wheel lifts '
      + 'the black point and the midtone wheel bends the gamma instead.',
  },
  'color.hsl': {
    label: 'Colour editor',
    line: 'Eight ranges of the hue circle, each with its own hue, saturation '
      + 'and luminance.',
    physics: 'The eight raised-cosine weights sum to exactly 1 across the circle, '
      + 'so a range crossfades into its neighbours and cannot move their centres.',
  },
  'color.hslHue': {
    label: 'Hue',
    line: 'Rotates the colours of this range around the circle.',
    physics: `±100 is ±${HSL_HUE_DEG}°, weighted by how strongly the pixel belongs `
      + 'to the range and faded out on near-neutrals.',
  },
  'color.hslSat': {
    label: 'Saturation',
    line: 'How far the colours of this range sit from grey.',
  },
  'color.hslLum': {
    label: 'Luminance',
    line: 'How light the colours of this range are.',
    physics: `±100 is ±${HSL_LUM_STOPS} stop on that range alone (measured: `
      + '0.297 stops of 0.300 predicted at the band centre).',
  },
});

BASIC_CONTROLS.colorbalance = ['color.wheels'];

// ---------------------------------------------------------------------------
// The pad: a colour wheel, drawn by CSS and driven by pointer events
// ---------------------------------------------------------------------------
// Screen y runs downward, so the mathematical angle is measured against -y.
// The three printing primaries sit 120 degrees apart with red to the right.

const AX: [number, number][] = [
  [1, 0],                                       // red   at 0 deg
  [Math.cos(2.0943951), Math.sin(2.0943951)],   // green at 120 deg
  [Math.cos(4.1887902), Math.sin(4.1887902)],   // blue  at 240 deg
];

/** Pad position (-1..1, y down) from a wheel's r/g/b in interface units. */
function padOf(w: ColorWheel): { x: number; y: number } {
  let x = 0;
  let y = 0;
  const c = [w.r, w.g, w.b];
  for (let i = 0; i < 3; i++) {
    x += (c[i] / 100) * AX[i][0];
    y += (c[i] / 100) * AX[i][1];
  }
  // 2/3 makes the projection its own inverse for mean-free triples: a pad on
  // the red axis at full radius reads (+100, -50, -50).
  x *= 2 / 3;
  y *= -2 / 3;
  const r = Math.hypot(x, y);
  if (r > 1) {
    x /= r;
    y /= r;
  }
  return { x, y };
}

/** The inverse: r/g/b in interface units from a pad position. */
function rgbOfPad(x: number, y: number): { r: number; g: number; b: number } {
  const vy = -y;
  const p = [0, 1, 2].map((i) => 100 * (x * AX[i][0] + vy * AX[i][1]));
  return { r: p[0], g: p[1], b: p[2] };
}

interface Pad {
  el: HTMLElement;
  set(w: ColorWheel): void;
}

function createPad(
  onDrag: (r: number, g: number, b: number, done: boolean) => void,
  onReset: () => void,
): Pad {
  const root = el('div', 'lui-cw-pad');
  const dot = el('div', 'lui-cw-dot');
  root.append(dot);
  let dragging = false;

  const place = (x: number, y: number): void => {
    dot.style.left = `${((x + 1) / 2) * 100}%`;
    dot.style.top = `${((y + 1) / 2) * 100}%`;
  };
  const fromEvent = (e: PointerEvent, done: boolean): void => {
    const b = root.getBoundingClientRect();
    const size = Math.max(b.width, 1);
    let x = ((e.clientX - b.left) / size) * 2 - 1;
    let y = ((e.clientY - b.top) / Math.max(b.height, 1)) * 2 - 1;
    const r = Math.hypot(x, y);
    if (r > 1) {
      x /= r;
      y /= r;
    }
    place(x, y);
    const c = rgbOfPad(x, y);
    onDrag(c.r, c.g, c.b, done);
  };

  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    root.setPointerCapture(e.pointerId);
    dragging = true;
    fromEvent(e, false);
  });
  root.addEventListener('pointermove', (e) => {
    if (dragging) fromEvent(e, false);
  });
  const end = (e: PointerEvent): void => {
    if (!dragging) return;
    dragging = false;
    fromEvent(e, true);
  };
  root.addEventListener('pointerup', end);
  root.addEventListener('pointercancel', end);
  root.addEventListener('dblclick', () => { onReset(); });

  place(0, 0);
  return {
    el: root,
    set(w) {
      if (dragging) return; // our own patches echo back mid-drag
      const p = padOf(w);
      place(p.x, p.y);
    },
  };
}

// ---------------------------------------------------------------------------

export function buildColorWheelsSection(hooks: UiHooks, deps: Deps): ColorWheelsSection {
  const sec = section('Colour balance', false, undefined, 'colorbalance');
  sec.root.classList.add('lui-cw');
  const disclose = sec.disclosure;

  const colorNow = (): ColorState => hooks.getState().color ?? DEF;

  /**
   * Commit a colour state, keeping the wheel and the filtration readout in
   * agreement. Whichever one the photographer moved, the other is re-derived
   * here, so the switch between them is never a jump.
   */
  function commit(next: ColorState, mergeKey?: string): void {
    const f = filtrationFromWheel(next.highlights);
    const synced: ColorState = {
      ...next, filtrationY: f.y, filtrationM: f.m, filtrationC: f.c,
    };
    hooks.patch({ color: synced }, mergeKey ? { mergeKey } : undefined);
  }

  function setWheel(key: WheelKey, w: Partial<ColorWheel>, mergeKey?: string): void {
    const cur = colorNow();
    commit({ ...cur, [key]: { ...cur[key], ...w } }, mergeKey);
  }

  function setFiltration(part: 'y' | 'm' | 'c', value: number): void {
    const cur = colorNow();
    const f = {
      y: part === 'y' ? value : cur.filtrationY,
      m: part === 'm' ? value : cur.filtrationM,
      c: part === 'c' ? value : cur.filtrationC,
    };
    const rgb = wheelFromFiltration(f);
    commit({ ...cur, highlights: { ...cur.highlights, ...rgb } }, `color.filt.${part}`);
  }

  // -- representation switch ------------------------------------------------

  const modeSeg = createSegmented<'wheels' | 'filtration'>({
    label: 'Read as',
    help: 'color.filtration',
    options: [
      { value: 'wheels', label: 'Wheels' },
      { value: 'filtration', label: 'Y / M / C' },
    ],
    onChange: (v) => {
      const cur = colorNow();
      commit({ ...cur, useFiltration: v === 'filtration' });
    },
  });
  sec.body.append(modeSeg.el);

  // -- the three wheels -----------------------------------------------------

  const wheelBox = el('div', 'lui-optics-group');
  const row = el('div', 'lui-cw-wheels');
  const pads: Record<WheelKey, Pad> = {} as Record<WheelKey, Pad>;
  const values: Record<WheelKey, HTMLElement> = {} as Record<WheelKey, HTMLElement>;
  for (const w of WHEELS) {
    const cell = el('div', 'lui-cw-wheel');
    cell.append(el('div', 'lui-cw-name', w.name));
    const pad = createPad(
      (r, g, b, done) => setWheel(w.key, { r, g, b }, done ? undefined : `color.${w.key}`),
      () => setWheel(w.key, { r: 0, g: 0, b: 0 }),
    );
    const val = el('div', 'lui-cw-value', '0 0 0');
    cell.append(pad.el, val);
    pads[w.key] = pad;
    values[w.key] = val;
    row.append(cell);
  }
  wheelBox.append(row);

  const lumaSliders: Record<WheelKey, { set(v: number): void }> =
    {} as Record<WheelKey, { set(v: number): void }>;
  for (const w of WHEELS) {
    const s = createSlider({
      label: `${w.name} brightness`,
      min: -100,
      max: 100,
      step: 1,
      def: 0,
      help: 'color.luma',
      fmt: (v) => (v > 0 ? `+${v.toFixed(0)}` : v.toFixed(0)),
      onInput: (v) => setWheel(w.key, { luma: v }, `color.${w.key}.luma`),
      onReset: () => setWheel(w.key, { luma: 0 }),
    });
    lumaSliders[w.key] = s;
    disclose?.add(s.el, `color.luma.${w.key}`, () => colorNow()[w.key].luma !== 0);
    wheelBox.append(s.el);
  }
  sec.body.append(wheelBox);

  // -- the same thing as head filtration ------------------------------------

  const filtBox = el('div', 'lui-optics-group');
  filtBox.append(el('div', 'lui-optics-group-title', 'Enlarger head'));
  const filtSliders: { set(v: number): void }[] = [];
  const FILTERS: { part: 'y' | 'm' | 'c'; label: string }[] = [
    { part: 'y', label: 'Yellow' },
    { part: 'm', label: 'Magenta' },
    { part: 'c', label: 'Cyan' },
  ];
  for (const f of FILTERS) {
    const s = createSlider({
      label: f.label,
      min: 0,
      max: 170,
      step: 1,
      def: 0,
      help: 'color.filtration',
      fmt: (v) => `${v.toFixed(0)}`,
      onInput: (v) => setFiltration(f.part, v),
      onReset: () => setFiltration(f.part, 0),
    });
    filtSliders.push(s);
    filtBox.append(s.el);
  }
  const filtRead = el('div', 'lui-optics-readout');
  filtBox.append(filtRead);
  sec.body.append(filtBox);

  // -- the eight-range colour editor ----------------------------------------

  const hslBox = el('div', 'lui-optics-group');
  hslBox.append(el('div', 'lui-optics-group-title', 'Colour editor'));
  const bandRow = el('div', 'lui-cw-bands');
  const bandBtns: HTMLButtonElement[] = [];
  let band = 0;
  for (let i = 0; i < 8; i++) {
    const b = el('button', 'lui-cw-band');
    b.type = 'button';
    b.style.background = `hsl(${HSL_CENTERS[i]}deg 62% 46%)`;
    b.title = HSL_NAMES[i];
    b.setAttribute('aria-label', HSL_NAMES[i]);
    b.addEventListener('click', () => {
      band = i;
      syncBands();
      syncBandSliders();
    });
    bandBtns.push(b);
    bandRow.append(b);
  }
  hslBox.append(bandRow);
  const bandName = el('div', 'lui-cw-name', HSL_NAMES[0]);
  hslBox.append(bandName);

  function setBand(field: 'hue' | 'sat' | 'lum', value: number): void {
    const cur = colorNow();
    const hsl = cur.hsl.map((x, i) => (i === band ? { ...x, [field]: value } : { ...x }));
    commit({ ...cur, hsl }, `color.hsl.${band}.${field}`);
  }
  const hueSl = createSlider({
    label: 'Hue',
    min: -100,
    max: 100,
    step: 1,
    def: 0,
    help: 'color.hslHue',
    fmt: (v) => `${v > 0 ? '+' : ''}${((v / 100) * HSL_HUE_DEG).toFixed(1)}°`,
    onInput: (v) => setBand('hue', v),
    onReset: () => setBand('hue', 0),
  });
  const satSl = createSlider({
    label: 'Saturation',
    min: -100,
    max: 100,
    step: 1,
    def: 0,
    help: 'color.hslSat',
    fmt: (v) => (v > 0 ? `+${v.toFixed(0)}` : v.toFixed(0)),
    onInput: (v) => setBand('sat', v),
    onReset: () => setBand('sat', 0),
  });
  const lumSl = createSlider({
    label: 'Luminance',
    min: -100,
    max: 100,
    step: 1,
    def: 0,
    help: 'color.hslLum',
    fmt: (v) => `${v > 0 ? '+' : ''}${((v / 100) * HSL_LUM_STOPS).toFixed(2)} stop`,
    onInput: (v) => setBand('lum', v),
    onReset: () => setBand('lum', 0),
  });
  hslBox.append(hueSl.el, satSl.el, lumSl.el);
  sec.body.append(hslBox);

  function syncBands(): void {
    const hsl = colorNow().hsl;
    for (let i = 0; i < 8; i++) {
      bandBtns[i].classList.toggle('lui-active', i === band);
      const b = hsl[i];
      bandBtns[i].classList.toggle('lui-edited',
        !!b && (b.hue !== 0 || b.sat !== 0 || b.lum !== 0));
    }
    bandName.textContent = HSL_NAMES[band];
  }
  function syncBandSliders(): void {
    const b = colorNow().hsl[band] ?? { hue: 0, sat: 0, lum: 0 };
    hueSl.set(b.hue);
    satSl.set(b.sat);
    lumSl.set(b.lum);
  }

  // -----------------------------------------------------------------------

  deps.addSync((s) => {
    const c = s.color ?? DEF;
    const filt = c.useFiltration;
    wheelBox.style.display = filt ? 'none' : '';
    filtBox.style.display = filt ? '' : 'none';
    modeSeg.set(filt ? 'filtration' : 'wheels');
    for (const w of WHEELS) {
      const wheel = c[w.key];
      pads[w.key].set(wheel);
      values[w.key].textContent =
        `${fmtUnit(wheel.r)} ${fmtUnit(wheel.g)} ${fmtUnit(wheel.b)}`;
      lumaSliders[w.key].set(wheel.luma);
    }
    filtSliders[0].set(clamp(c.filtrationY, 0, 170));
    filtSliders[1].set(clamp(c.filtrationM, 0, 170));
    filtSliders[2].set(clamp(c.filtrationC, 0, 170));
    const dens = (u: number): string => (u * 0.01).toFixed(2);
    filtRead.textContent =
      `${c.filtrationY.toFixed(0)}Y ${c.filtrationM.toFixed(0)}M ${c.filtrationC.toFixed(0)}C `
      + `= ${dens(c.filtrationY)} / ${dens(c.filtrationM)} / ${dens(c.filtrationC)} density; `
      + `the highlight wheel reads ${fmtUnit(c.highlights.r)} ${fmtUnit(c.highlights.g)} `
      + `${fmtUnit(c.highlights.b)} (±100 = ±${WHEEL_FULL_DENSITY.toFixed(2)} density, `
      + `brightness ±${WHEEL_LUMA_STOPS} stop)`;
    syncBands();
    syncBandSliders();
    disclose?.refresh();
  });

  return { root: sec.root };
}

function fmtUnit(v: number): string {
  const r = Math.round(v);
  return r > 0 ? `+${r}` : String(r);
}
