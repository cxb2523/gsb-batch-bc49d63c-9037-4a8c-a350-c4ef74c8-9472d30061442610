// Right control panel: histogram + meta, then accordion sections
// Film / Process / Light / White balance / Color (with tone curve) / Optics /
// Geometry.
//
// Every section carries a Basic set and a Full set (docs/product.md finding 5):
// the controls that matter most are always visible, the rest fold behind
// "More" in the section header and the choice is remembered per section. The
// split itself is data in help.ts, which also holds the plain-language line
// each control shows on its info affordance.
import type {
  EditState, FilmStock, PerspectiveState, RebateState, UiHooks, WatermarkState,
} from '../types';
import { DEFAULT_EDIT_STATE } from '../types';
import type { SyncFn } from './dom';
import { btn, el, signed } from './dom';
import type { Disclosure, Slider } from './components';
import { createSegmented, createSelect, createSlider, section } from './components';
import { icon } from './icons';
import { BASIC_CONTROLS, HELP, createInfo, helpText } from './help';
import { buildCurveEditor } from './curve';
import { buildHistogram } from './histogram';
import { buildProcessSection } from './process';
import { buildScanSection } from './scan';
import { buildPaperSection } from './paper';
import { buildDetailSection } from './detail';
import { buildLensSection } from './lens';
import { buildColorWheelsSection } from './colorwheels';
import { buildOutputSection } from './output';
import { reciprocityLabel, reciprocityRuntime } from '../film/index';

interface Deps {
  enterCrop(): void;
  addSync(fn: SyncFn): void;
  /**
   * The two printing-room sections that own a stage overlay, built by the
   * shell because they need the canvas (docs/darkroom.md sections 1 and 2).
   * They are placed here so the control column reads in darkroom order:
   * negative, print, light, colour, then the work done by hand on the print.
   */
  masksPanel?: HTMLElement;
  spotPanel?: HTMLElement;
}

export interface Panels {
  el: HTMLElement;
  redrawHistogram(): void;
  syncMeta(): void;
}

const FALLBACK_BW: [number, number, number] = [0.3, 0.59, 0.11];

// Help for the controls this file owns directly (v0.7). The panels that live
// in their own files register their own; these are the ones that are here
// because they are a handful of rows rather than a section's worth of physics.
Object.assign(HELP, {
  reciprocity: {
    label: 'Reciprocity failure',
    line: 'Long exposures record less than the meter says. Turn this on and the '
      + 'film loses the speed it really loses.',
    physics: 'Schwarzschild: t seconds behave like t^p. Velvia 50 at 60 s loses '
      + '1.50 EV and crosses over R −4 / B +5 CC.',
  },
  'reciprocity.seconds': {
    label: 'Metered time',
    line: 'The shutter time the exposure was metered for. Left on Auto it comes '
      + 'from the file’s own EXIF.',
    physics: 'Below 1 s nothing happens: reciprocity failure is measured from a '
      + 'one-second reference.',
  },
  'persp.vertical': {
    label: 'Vertical',
    line: 'Straightens converging verticals — the building that leans back when '
      + 'the camera was tilted up.',
    physics: 'A keystone term in the same inverse map the frame is resampled '
      + 'with, so it costs no extra pass.',
  },
  'persp.horizontal': {
    label: 'Horizontal',
    line: 'The same correction for a subject photographed from one side.',
    physics: 'The second keystone term of the projective map.',
  },
  'persp.rotate': {
    label: 'Level',
    line: 'Fine levelling, in tenths of a degree, on top of the coarse Rotate.',
    physics: 'Added to rotateDeg before the frame’s bounding box is computed, so '
      + 'nothing is cropped away by surprise.',
  },
  'persp.aspect': {
    label: 'Aspect',
    line: 'Stretches the frame back after a keystone correction has squashed it.',
    physics: 'An anisotropic scale in the same map.',
  },
  'persp.scale': {
    label: 'Scale',
    line: 'Zooms the corrected frame so the empty corners a correction opens up '
      + 'fall outside the picture.',
    physics: '50 to 150 %, applied inside the projective map.',
  },
  'watermark.enabled': {
    label: 'Watermark',
    line: 'A mark on the copies that leave the house. It is applied to the '
      + 'exported file only — never to what you are looking at.',
    physics: 'Composited at output resolution: the size is a percentage of the '
      + 'exported file’s long edge, not of the screen.',
  },
  'watermark.text': {
    label: 'Text',
    line: 'What the watermark says. Leave it empty and pick an image instead.',
  },
  'watermark.corner': {
    label: 'Position',
    line: 'Which corner it sits in, or the middle of the frame.',
  },
  'watermark.opacity': {
    label: 'Opacity',
    line: 'How strongly it is laid over the photograph.',
  },
  'watermark.scalePct': {
    label: 'Size',
    line: 'Width of the mark as a percentage of the exported long edge.',
  },
  'watermark.marginPct': {
    label: 'Margin',
    line: 'Distance from the edge, as a percentage of the long edge.',
  },
  'watermark.color': {
    label: 'Colour',
    line: 'Colour of the text watermark. An image watermark keeps its own.',
  },
  'rebate.enabled': {
    label: 'Film rebate',
    line: 'Prints the frame edge: the negative carrier filed out so the clear '
      + 'film border prints black around the picture.',
    physics: 'Applied to the export at output resolution. The border is a '
      + 'percentage of the long edge, so it is the same width on both axes.',
  },
  'rebate.style': {
    label: 'Edge',
    line: 'Clean is a filed carrier held straight; sloppy wavers the way a real '
      + 'one does; sprocket adds the film’s perforations.',
    physics: 'The sloppy edge is a smoothed hash of the frame number, so one '
      + 'photograph keeps its own border on every re-export.',
  },
  'rebate.markings': {
    label: 'Edge markings',
    line: 'The stock name and frame numbers along the border.',
    physics: 'They print white: on the negative the markings are the one dense '
      + 'thing on an otherwise clear edge.',
  },
  'rebate.widthPct': {
    label: 'Width',
    line: 'How much border, as a percentage of the exported long edge.',
  },
  'rebate.frameNumber': {
    label: 'Frame number',
    line: 'Which frame of the roll this is. It sets the printed numbers and the '
      + 'shape of a sloppy edge.',
  },
});

BASIC_CONTROLS.perspective = ['persp.vertical', 'persp.horizontal', 'persp.rotate'];
BASIC_CONTROLS.frame = ['rebate.enabled', 'rebate.style', 'watermark.enabled'];

export function buildPanels(hooks: UiHooks, deps: Deps): Panels {
  const root = el('aside', 'lui-panel');
  const scroll = el('div', 'lui-panel-scroll');
  root.append(scroll);

  // -- disclosure plumbing -------------------------------------------------

  const disclosures: Disclosure[] = [];
  function fold(sec: { disclosure: Disclosure | null }): Disclosure | null {
    if (sec.disclosure) disclosures.push(sec.disclosure);
    return sec.disclosure;
  }
  /** Append a control row, registering it with its section's Basic/Full fold. */
  function place(
    parent: HTMLElement, d: Disclosure | null, id: string, node: HTMLElement,
    modified?: () => boolean,
  ): void {
    if (d) d.add(node, id, modified);
    parent.append(node);
  }
  /** "Not at its default" test for one EditState key. */
  function edited(key: keyof EditState): () => boolean {
    return () => {
      const v = hooks.getState()[key];
      const d = DEFAULT_EDIT_STATE[key];
      return typeof v === 'object' && v !== null
        ? JSON.stringify(v) !== JSON.stringify(d)
        : v !== d;
    };
  }

  interface BindOpts {
    /** Help-registry id; also decides Basic vs Full membership. */
    id?: string;
    label: string;
    min: number;
    max: number;
    step: number;
    def: number | null;
    mergeKey: string;
    scale?: 'linear' | 'log';
    nullLabel?: string;
    fmt?: (v: number) => string;
    get(s: EditState): number | null;
    put(v: number): Partial<EditState>;
    /** Patch used on double-click reset (defaults to put(def)). */
    resetPatch?: () => Partial<EditState>;
  }

  function bind(o: BindOpts): Slider {
    const sl = createSlider({
      label: o.label,
      min: o.min,
      max: o.max,
      step: o.step,
      def: o.def,
      scale: o.scale,
      nullLabel: o.nullLabel,
      fmt: o.fmt,
      help: o.id,
      onInput: (v) => hooks.patch(o.put(v), { mergeKey: o.mergeKey }),
      onReset: () => {
        // Reset is a deliberate discrete action: its own undo step.
        if (o.resetPatch) hooks.patch(o.resetPatch());
        else if (o.def !== null) hooks.patch(o.put(o.def));
      },
    });
    deps.addSync((s) => sl.set(o.get(s)));
    return sl;
  }

  // -- 1. histogram + meta -------------------------------------------------

  const hist = buildHistogram(hooks);
  scroll.append(hist.el);
  scroll.append(buildScanSection(hooks, { addSync: deps.addSync }).root);

  // -- 2. film -------------------------------------------------------------

  const film = section('Film', true, undefined, 'film');
  const filmD = fold(film);
  const filmBody = el('div', 'lui-film-controls');
  film.body.append(filmBody);

  place(filmBody, filmD, 'filmStrength', bind({
    id: 'filmStrength',
    label: 'Strength', min: 0, max: 1, step: 0.01, def: 1, mergeKey: 'filmStrength', fmt: (v) => v.toFixed(2),
    get: (s) => s.filmStrength, put: (v) => ({ filmStrength: v }),
  }).el, edited('filmStrength'));

  const fmtSel = createSegmented({
    label: 'Format',
    help: 'filmFormat',
    options: [
      { value: '35mm', label: '35mm' },
      { value: '120', label: '120' },
      { value: '4x5', label: '4×5' },
    ],
    onChange: (v) => hooks.patch({ filmFormat: v }),
  });
  deps.addSync((s) => fmtSel.set(s.filmFormat));
  place(filmBody, filmD, 'filmFormat', fmtSel.el, edited('filmFormat'));

  place(filmBody, filmD, 'grainAmount', bind({
    id: 'grainAmount',
    label: 'Grain', min: 0, max: 2, step: 0.01, def: 1, mergeKey: 'grainAmount', fmt: (v) => v.toFixed(2),
    get: (s) => s.grainAmount, put: (v) => ({ grainAmount: v }),
  }).el, edited('grainAmount'));

  place(filmBody, filmD, 'grainSizeUm', bind({
    id: 'grainSizeUm',
    label: 'Grain size', min: 0.5, max: 25, step: 0.1, def: null, mergeKey: 'grainSizeUm', nullLabel: 'auto', fmt: (v) => `${v.toFixed(1)} µm`,
    get: (s) => s.grainSizeUm, put: (v) => ({ grainSizeUm: v }),
    resetPatch: () => ({ grainSizeUm: null }),
  }).el, edited('grainSizeUm'));

  place(filmBody, filmD, 'halation', bind({
    id: 'halation',
    label: 'Halation', min: 0, max: 2, step: 0.01, def: 1, mergeKey: 'halation', fmt: (v) => v.toFixed(2),
    get: (s) => s.halation, put: (v) => ({ halation: v }),
  }).el, edited('halation'));

  // Reciprocity failure (docs/film-physics.md section 5). The exposure time
  // itself is not a develop control — it is what the camera did — so the
  // default reads it from the file's EXIF and the slider is an override for a
  // frame whose metadata does not carry it.
  const recipBox = el('div', 'lui-recip');
  const recipSeg = createSegmented<'off' | 'on'>({
    label: 'Reciprocity',
    help: 'reciprocity',
    options: [{ value: 'off', label: 'Off' }, { value: 'on', label: 'Apply' }],
    onChange: (v) => hooks.patch({
      reciprocity: { ...hooks.getState().reciprocity, enabled: v === 'on' },
    }),
  });
  deps.addSync((s) => recipSeg.set(s.reciprocity?.enabled ? 'on' : 'off'));
  const recipSec = bind({
    id: 'reciprocity.seconds',
    label: 'Metered time', min: 0.5, max: 3600, step: 0.5, def: null,
    mergeKey: 'reciprocity.seconds', scale: 'log', nullLabel: 'from EXIF',
    fmt: (v) => (v >= 60 ? `${(v / 60).toFixed(1)} min` : `${v.toFixed(1)} s`),
    get: (s) => s.reciprocity?.seconds ?? null,
    put: (v) => ({ reciprocity: { ...hooks.getState().reciprocity, seconds: v } }),
    resetPatch: () => ({ reciprocity: { ...hooks.getState().reciprocity, seconds: null } }),
  });
  const recipRead = el('div', 'lui-optics-readout');
  recipBox.append(recipSeg.el, recipSec.el, recipRead);
  deps.addSync((s) => {
    const on = s.reciprocity?.enabled === true;
    recipSec.el.style.display = on ? '' : 'none';
    recipRead.style.display = on ? '' : 'none';
    if (!on) return;
    const stock = stockOf(s);
    const exif = hooks.getImageMeta()?.exposure_time_s ?? null;
    const seconds = s.reciprocity.seconds ?? exif;
    if (!stock) {
      recipRead.textContent = 'Pick a film stock: reciprocity failure is a property '
        + 'of the emulsion.';
      return;
    }
    const rt = reciprocityRuntime(stock, { enabled: true, seconds });
    if (!rt.active) {
      recipRead.textContent = seconds === null
        ? 'This file records no shutter time; set one above.'
        : `${seconds} s is at or under the one-second reference: nothing to correct.`;
      return;
    }
    recipRead.textContent = `${reciprocityLabel(rt)}`
      + (s.reciprocity.seconds === null ? ' (from EXIF)' : '');
  });
  place(filmBody, filmD, 'reciprocity', recipBox,
    () => hooks.getState().reciprocity?.enabled === true);

  place(filmBody, filmD, 'expiryYears', bind({
    id: 'expiryYears',
    label: 'Expired', min: 0, max: 30, step: 1, def: 0, mergeKey: 'expiryYears',
    fmt: (v) => (v === 0 ? 'fresh' : `${v} y`),
    get: (s) => s.expiryYears, put: (v) => ({ expiryYears: v }),
  }).el, edited('expiryYears'));

  const storSel = createSegmented({
    label: 'Storage',
    help: 'expiryStorage',
    options: [
      { value: 'cold', label: 'Cold' },
      { value: 'room', label: 'Room' },
      { value: 'hot', label: 'Hot' },
    ],
    onChange: (v) => hooks.patch({ expiryStorage: v }),
  });
  deps.addSync((s) => storSel.set(s.expiryStorage));
  place(filmBody, filmD, 'expiryStorage', storSel.el, edited('expiryStorage'));

  // B&W channel mixer (only for bw stocks); writes state.bwMixer.
  const stockOf = (s: EditState): FilmStock | undefined =>
    s.filmStockId ? hooks.listStocks().find((x) => x.id === s.filmStockId) : undefined;
  const defWeight = (s: EditState, i: 0 | 1 | 2): number => {
    const w = stockOf(s)?.bwWeights;
    return w ? w[i] : FALLBACK_BW[i];
  };

  const bwBox = el('div', 'lui-bw-mixer');
  const bwHead = el('div', 'lui-subhead');
  bwHead.append(el('span', undefined, 'B&W mixer'));
  const bwInfo = createInfo('bwMixer');
  if (bwInfo) bwHead.append(bwInfo);
  bwBox.append(bwHead);
  const mixerChannels: { key: 'r' | 'g' | 'b'; idx: 0 | 1 | 2; label: string }[] = [
    { key: 'r', idx: 0, label: 'Red' },
    { key: 'g', idx: 1, label: 'Green' },
    { key: 'b', idx: 2, label: 'Blue' },
  ];
  for (const mc of mixerChannels) {
    bwBox.append(bind({
      label: mc.label, min: 0, max: 2, step: 0.01, def: null, mergeKey: `bwMixer-${mc.key}`, fmt: (v) => v.toFixed(2),
      get: (s) => (s.bwMixer ? s.bwMixer[mc.key] : defWeight(s, mc.idx)),
      put: (v) => {
        const s = hooks.getState();
        const cur = s.bwMixer ?? {
          r: defWeight(s, 0), g: defWeight(s, 1), b: defWeight(s, 2),
        };
        return { bwMixer: { ...cur, [mc.key]: v } };
      },
      resetPatch: () => ({ bwMixer: null }),
    }).el);
  }
  place(filmBody, filmD, 'bwMixer', bwBox, edited('bwMixer'));
  scroll.append(film.root);

  deps.addSync((s) => {
    filmBody.classList.toggle('lui-disabled', !s.filmStockId);
    bwBox.style.display = stockOf(s)?.type === 'bw-negative' ? '' : 'none';
  });

  // -- 3. process (docs/chemistry.md) --------------------------------------

  const process = buildProcessSection(hooks, { addSync: deps.addSync });
  scroll.append(process.root);

  // -- 3b. print (docs/darkroom.md section 3) -------------------------------
  //
  // The paper the negative is printed on, straight after the chemistry that
  // developed it: grade, print exposure, the toning tray and dry-down. With
  // EditState.paper null the film module keeps its own idealized paper, so
  // this section is inert until a sheet is put in the easel.

  const paper = buildPaperSection(hooks, { addSync: deps.addSync });
  scroll.append(paper.root);

  // -- 4. light ------------------------------------------------------------

  // Auto tone analyses the scene-linear image and sets exposure plus highlight
  // and shadow recovery; it lives in the section header, next to the sliders it
  // writes, so its effect is visible on the controls themselves.
  const autoBtn = el('span', 'lui-btn lui-btn-small lui-auto-btn', 'Auto');
  autoBtn.title = `Auto tone (A)\n${helpText('auto-tone')}`;
  autoBtn.setAttribute('role', 'button');
  autoBtn.setAttribute('tabindex', '0');
  autoBtn.addEventListener('click', () => hooks.command('auto-tone'));
  autoBtn.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    hooks.command('auto-tone');
  });
  const light = section('Light', true, autoBtn, 'light');
  const lightD = fold(light);
  place(light.body, lightD, 'exposureEv', bind({
    id: 'exposureEv',
    label: 'Exposure', min: -5, max: 5, step: 0.01, def: 0, mergeKey: 'exposureEv', fmt: (v) => `${signed(v, 2)} EV`,
    get: (s) => s.exposureEv, put: (v) => ({ exposureEv: v }),
  }).el, edited('exposureEv'));
  const pct = (label: string, key: 'contrast' | 'highlights' | 'shadows' | 'whites' | 'blacks'): void => {
    place(light.body, lightD, key, bind({
      id: key,
      label, min: -100, max: 100, step: 1, def: 0, mergeKey: key,
      fmt: (v) => signed(v),
      get: (s) => s[key], put: (v) => ({ [key]: v }),
    }).el, edited(key));
  };
  pct('Contrast', 'contrast');
  pct('Highlights', 'highlights');
  pct('Shadows', 'shadows');
  pct('Whites', 'whites');
  pct('Blacks', 'blacks');
  scroll.append(light.root);

  // -- 5. white balance ----------------------------------------------------

  // Temp and tint are the whole section: no Full set, so no fold.
  const wb = section('White balance');
  wb.body.append(bind({
    id: 'tempK',
    label: 'Temp', min: 2000, max: 12000, step: 10, def: 6500, mergeKey: 'tempK',
    scale: 'log', fmt: (v) => `${Math.round(v)} K`,
    get: (s) => s.tempK, put: (v) => ({ tempK: v }),
  }).el);
  wb.body.append(bind({
    id: 'tint',
    label: 'Tint', min: -150, max: 150, step: 1, def: 0, mergeKey: 'tint',
    fmt: (v) => signed(v),
    get: (s) => s.tint, put: (v) => ({ tint: v }),
  }).el);
  scroll.append(wb.root);

  // -- 6. color ------------------------------------------------------------

  const color = section('Color', true, undefined, 'color');
  const colorD = fold(color);
  place(color.body, colorD, 'vibrance', bind({
    id: 'vibrance',
    label: 'Vibrance', min: -100, max: 100, step: 1, def: 0, mergeKey: 'vibrance',
    fmt: (v) => signed(v),
    get: (s) => s.vibrance, put: (v) => ({ vibrance: v }),
  }).el, edited('vibrance'));
  place(color.body, colorD, 'saturation', bind({
    id: 'saturation',
    label: 'Saturation', min: -100, max: 100, step: 1, def: 0, mergeKey: 'saturation',
    fmt: (v) => signed(v),
    get: (s) => s.saturation, put: (v) => ({ saturation: v }),
  }).el, edited('saturation'));
  // The curve travels with a named header so the fold has something to label
  // and the editor gets an info affordance of its own.
  const curveBox = el('div', 'lui-curve-box');
  const curveHead = el('div', 'lui-subhead');
  curveHead.append(el('span', undefined, 'Tone curve'));
  const curveInfo = createInfo('curve');
  if (curveInfo) curveHead.append(curveInfo);
  const curve = buildCurveEditor(hooks);
  deps.addSync((s) => curve.sync(s));
  curveBox.append(curveHead, curve.el);
  place(color.body, colorD, 'curve', curveBox, edited('curve'));
  scroll.append(color.root);

  // -- 6a. colour balance: the enlarger head (docs/darkroom.md section 6) ----
  scroll.append(buildColorWheelsSection(hooks, { addSync: deps.addSync }).root);

  // -- 6b. the work done by hand on the print (docs/darkroom.md 1 and 2) ----
  //
  // Dodging and burning, then spotting: both are things a printer does to one
  // particular sheet, which is why they sit below the develop controls that
  // describe the look and above the geometry that describes the frame.

  if (deps.masksPanel) scroll.append(deps.masksPanel);
  if (deps.spotPanel) scroll.append(deps.spotPanel);

  // -- 7. optics -----------------------------------------------------------

  const optics = section('Optics', true, undefined, 'optics');
  const opticsD = fold(optics);
  place(optics.body, opticsD, 'vignetteAmount', bind({
    id: 'vignetteAmount',
    label: 'Vignette', min: -100, max: 100, step: 1, def: 0, mergeKey: 'vignetteAmount',
    fmt: (v) => signed(v),
    get: (s) => s.vignetteAmount, put: (v) => ({ vignetteAmount: v }),
  }).el, edited('vignetteAmount'));
  place(optics.body, opticsD, 'vignetteMidpoint', bind({
    id: 'vignetteMidpoint',
    label: 'Midpoint', min: 0, max: 100, step: 1, def: 50, mergeKey: 'vignetteMidpoint',
    get: (s) => s.vignetteMidpoint, put: (v) => ({ vignetteMidpoint: v }),
  }).el, edited('vignetteMidpoint'));
  place(optics.body, opticsD, 'vignetteRoundness', bind({
    id: 'vignetteRoundness',
    label: 'Roundness', min: -100, max: 100, step: 1, def: 0, mergeKey: 'vignetteRoundness',
    fmt: (v) => signed(v),
    get: (s) => s.vignetteRoundness, put: (v) => ({ vignetteRoundness: v }),
  }).el, edited('vignetteRoundness'));
  place(optics.body, opticsD, 'vignetteFeather', bind({
    id: 'vignetteFeather',
    label: 'Feather', min: 0, max: 100, step: 1, def: 50, mergeKey: 'vignetteFeather',
    get: (s) => s.vignetteFeather, put: (v) => ({ vignetteFeather: v }),
  }).el, edited('vignetteFeather'));
  scroll.append(optics.root);

  // -- 7b. lens corrections and perspective (docs/darkroom.md section 5) ----

  scroll.append(buildLensSection(hooks, { addSync: deps.addSync }).root);

  const persp = section('Perspective', false, undefined, 'perspective');
  const perspD = fold(persp);
  const perspNow = (): PerspectiveState =>
    hooks.getState().perspective ?? DEFAULT_EDIT_STATE.perspective;
  const perspSlider = (
    key: keyof PerspectiveState, label: string, min: number, max: number,
    step: number, fmt: (v: number) => string,
  ): void => {
    const def = DEFAULT_EDIT_STATE.perspective[key] as number;
    const s = createSlider({
      label,
      min,
      max,
      step,
      def,
      fmt,
      help: `persp.${key}`,
      onInput: (v) => hooks.patch(
        { perspective: { ...perspNow(), [key]: v } }, { mergeKey: `persp.${key}` },
      ),
      onReset: () => hooks.patch({ perspective: { ...perspNow(), [key]: def } }),
    });
    deps.addSync((st) => s.set((st.perspective ?? DEFAULT_EDIT_STATE.perspective)[key] as number));
    place(persp.body, perspD, `persp.${key}`, s.el,
      () => perspNow()[key] !== DEFAULT_EDIT_STATE.perspective[key]);
  };
  perspSlider('vertical', 'Vertical', -100, 100, 1, (v) => signed(v));
  perspSlider('horizontal', 'Horizontal', -100, 100, 1, (v) => signed(v));
  perspSlider('rotate', 'Level', -10, 10, 0.1, (v) => `${signed(v, 1)}°`);
  perspSlider('aspect', 'Aspect', -100, 100, 1, (v) => signed(v));
  perspSlider('scale', 'Scale', 50, 150, 1, (v) => `${v.toFixed(0)} %`);
  scroll.append(persp.root);

  // -- 7c. detail: capture sharpening, noise, print sharpening --------------

  scroll.append(buildDetailSection(hooks, { addSync: deps.addSync }).root);

  // -- 8. geometry ---------------------------------------------------------

  // Rotate, the four orientation buttons and the crop entry: all Basic.
  const geo = section('Geometry');
  geo.body.append(bind({
    id: 'rotateDeg',
    label: 'Rotate', min: -45, max: 45, step: 0.1, def: 0, mergeKey: 'rotateDeg', fmt: (v) => `${signed(v, 1)}°`,
    get: (s) => s.rotateDeg, put: (v) => ({ rotateDeg: v }),
  }).el);
  const grid = el('div', 'lui-btn-grid');
  const geoBtn = (
    name: Parameters<typeof icon>[0], label: string, onClick: () => void,
  ): HTMLButtonElement => {
    const b = btn('lui-btn', '', onClick);
    b.append(icon(name), el('span', 'lui-btn-label', label));
    return b;
  };
  const ccw = geoBtn('rotate-ccw', '90°', () => hooks.command('orient-ccw'));
  ccw.title = 'Rotate counter-clockwise';
  const cw = geoBtn('rotate-cw', '90°', () => hooks.command('orient-cw'));
  cw.title = 'Rotate clockwise';
  const fh = geoBtn('flip-h', 'Flip H', () => hooks.command('flip-h'));
  fh.title = 'Flip horizontally';
  const fv = geoBtn('flip-v', 'Flip V', () => hooks.command('flip-v'));
  fv.title = 'Flip vertically';
  grid.append(ccw, cw, fh, fv);
  deps.addSync((s) => {
    fh.classList.toggle('lui-active', s.flipH);
    fv.classList.toggle('lui-active', s.flipV);
  });
  const cropBtn = btn('lui-btn lui-btn-wide', '', deps.enterCrop);
  cropBtn.append(icon('crop'), el('span', 'lui-btn-label', 'Crop…'));
  cropBtn.title = 'Crop tool (C)';
  geo.body.append(grid, cropBtn);
  scroll.append(geo.root);

  // -- 9. proof (docs/darkroom.md section 7) --------------------------------

  scroll.append(buildOutputSection(hooks, { addSync: deps.addSync }).root);

  // -- 10. frame: the rebate and the watermark ------------------------------
  //
  // Both belong to the FILE rather than to the photograph, and both are
  // applied by the export at output resolution. The stage deliberately does
  // not show them: a border drawn over a fitted preview would be the wrong
  // width for the file being written, and a watermark on the working view is
  // something to look past rather than at. The section says so, and
  // tools/verify.mjs asserts both halves.

  const frameSec = section('Frame', false, undefined, 'frame');
  const frameD = fold(frameSec);
  const rebNow = (): RebateState => hooks.getState().rebate ?? DEFAULT_EDIT_STATE.rebate;
  const wmNow = (): WatermarkState => hooks.getState().watermark ?? DEFAULT_EDIT_STATE.watermark;
  const patchReb = <K extends keyof RebateState>(k: K, v: RebateState[K]): void => {
    hooks.patch({ rebate: { ...rebNow(), [k]: v } }, { mergeKey: `rebate.${k}` });
  };
  const patchWm = <K extends keyof WatermarkState>(k: K, v: WatermarkState[K]): void => {
    hooks.patch({ watermark: { ...wmNow(), [k]: v } }, { mergeKey: `watermark.${k}` });
  };

  const rebSeg = createSegmented<RebateState['style']>({
    label: 'Film rebate',
    help: 'rebate.style',
    options: [
      { value: 'none', label: 'Off' },
      { value: 'clean', label: 'Clean' },
      { value: 'sloppy', label: 'Sloppy' },
      { value: 'sprocket', label: 'Sprocket' },
    ],
    onChange: (v) => hooks.patch({
      rebate: { ...rebNow(), style: v, enabled: v !== 'none' },
    }),
  });
  deps.addSync((s) => {
    const r = s.rebate ?? DEFAULT_EDIT_STATE.rebate;
    rebSeg.set(r.enabled ? r.style : 'none');
  });
  place(frameSec.body, frameD, 'rebate.enabled', rebSeg.el,
    () => rebNow().enabled && rebNow().style !== 'none');

  const rebBody = el('div', 'lui-optics-group');
  const rebWidth = createSlider({
    label: 'Width',
    min: 1,
    max: 15,
    step: 0.5,
    def: DEFAULT_EDIT_STATE.rebate.widthPct,
    fmt: (v) => `${v.toFixed(1)} %`,
    help: 'rebate.widthPct',
    onInput: (v) => patchReb('widthPct', v),
    onReset: () => patchReb('widthPct', DEFAULT_EDIT_STATE.rebate.widthPct),
  });
  const rebFrame = createSlider({
    label: 'Frame number',
    min: 1,
    max: 40,
    step: 1,
    def: DEFAULT_EDIT_STATE.rebate.frameNumber,
    fmt: (v) => `${v.toFixed(0)}`,
    help: 'rebate.frameNumber',
    onInput: (v) => patchReb('frameNumber', v),
    onReset: () => patchReb('frameNumber', DEFAULT_EDIT_STATE.rebate.frameNumber),
  });
  const rebMark = createSegmented<'off' | 'on'>({
    label: 'Edge markings',
    help: 'rebate.markings',
    options: [{ value: 'off', label: 'Plain' }, { value: 'on', label: 'Printed' }],
    onChange: (v) => patchReb('markings', v === 'on'),
  });
  rebBody.append(rebWidth.el, rebMark.el, rebFrame.el);
  frameSec.body.append(rebBody);

  const wmSeg = createSegmented<'off' | 'on'>({
    label: 'Watermark',
    help: 'watermark.enabled',
    options: [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }],
    onChange: (v) => patchWm('enabled', v === 'on'),
  });
  place(frameSec.body, frameD, 'watermark.enabled', wmSeg.el, () => wmNow().enabled);

  const wmBody = el('div', 'lui-optics-group');
  const wmText = el('input', 'lui-text-input') as HTMLInputElement;
  wmText.type = 'text';
  wmText.placeholder = '© your name';
  wmText.addEventListener('input', () => patchWm('text', wmText.value.slice(0, 200)));
  const wmTextRow = el('div', 'lui-field');
  const wmTextLabel = el('span', 'lui-field-label', 'Text');
  const wmTextInfo = createInfo('watermark.text');
  if (wmTextInfo) wmTextLabel.append(wmTextInfo);
  wmTextRow.append(wmTextLabel, wmText);
  const wmCorner = createSelect<WatermarkState['corner']>({
    label: 'Position',
    help: 'watermark.corner',
    options: [
      { value: 'br', label: 'Bottom right' },
      { value: 'bl', label: 'Bottom left' },
      { value: 'tr', label: 'Top right' },
      { value: 'tl', label: 'Top left' },
      { value: 'center', label: 'Centre' },
    ],
    onChange: (v) => patchWm('corner', v),
  });
  const wmOpacity = createSlider({
    label: 'Opacity',
    min: 0,
    max: 1,
    step: 0.01,
    def: DEFAULT_EDIT_STATE.watermark.opacity,
    fmt: (v) => `${Math.round(v * 100)} %`,
    help: 'watermark.opacity',
    onInput: (v) => patchWm('opacity', v),
    onReset: () => patchWm('opacity', DEFAULT_EDIT_STATE.watermark.opacity),
  });
  const wmScale = createSlider({
    label: 'Size',
    min: 1,
    max: 50,
    step: 1,
    def: DEFAULT_EDIT_STATE.watermark.scalePct,
    fmt: (v) => `${v.toFixed(0)} %`,
    help: 'watermark.scalePct',
    onInput: (v) => patchWm('scalePct', v),
    onReset: () => patchWm('scalePct', DEFAULT_EDIT_STATE.watermark.scalePct),
  });
  const wmMargin = createSlider({
    label: 'Margin',
    min: 0,
    max: 20,
    step: 0.5,
    def: DEFAULT_EDIT_STATE.watermark.marginPct,
    fmt: (v) => `${v.toFixed(1)} %`,
    help: 'watermark.marginPct',
    onInput: (v) => patchWm('marginPct', v),
    onReset: () => patchWm('marginPct', DEFAULT_EDIT_STATE.watermark.marginPct),
  });
  wmBody.append(wmTextRow, wmCorner.el, wmScale.el, wmMargin.el, wmOpacity.el);
  frameSec.body.append(wmBody);

  const frameRead = el('div', 'lui-optics-readout');
  frameSec.body.append(frameRead);

  deps.addSync((s) => {
    const r = s.rebate ?? DEFAULT_EDIT_STATE.rebate;
    const w = s.watermark ?? DEFAULT_EDIT_STATE.watermark;
    const rebOn = r.enabled && r.style !== 'none';
    rebBody.style.display = rebOn ? '' : 'none';
    if (rebOn) {
      rebWidth.set(r.widthPct);
      rebFrame.set(r.frameNumber);
      rebMark.set(r.markings ? 'on' : 'off');
    }
    wmSeg.set(w.enabled ? 'on' : 'off');
    wmBody.style.display = w.enabled ? '' : 'none';
    if (w.enabled) {
      if (wmText.value !== w.text) wmText.value = w.text;
      wmCorner.set(w.corner);
      wmOpacity.set(w.opacity);
      wmScale.set(w.scalePct);
      wmMargin.set(w.marginPct);
    }
    const dims = hooks.getImageDims();
    const parts: string[] = [];
    if (rebOn && dims) {
      const long = Math.max(dims.width, dims.height);
      const px = Math.max(1, Math.round((r.widthPct / 100) * long));
      parts.push(`rebate ${px} px on a ${long} px export`);
    }
    if (w.enabled && dims) {
      const long = Math.max(dims.width, dims.height);
      parts.push(`watermark ${Math.round((w.scalePct / 100) * long)} px wide`);
    }
    frameRead.textContent = parts.length === 0
      ? 'Applied to the exported file, never to the stage.'
      : `${parts.join(', ')} — applied to the exported file, never to the stage.`;
  });
  scroll.append(frameSec.root);

  // A folded control that is no longer at its default gets counted on its
  // section header, so Basic can never hide an edit without saying so.
  deps.addSync(() => {
    for (const d of disclosures) d.refresh();
  });

  return {
    el: root,
    redrawHistogram: () => {
      hist.redraw();
      curve.redraw(); // the curve plots the same distribution behind itself
    },
    syncMeta: () => hist.syncMeta(),
  };
}
