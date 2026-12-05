// "Detail" accordion section (docs/darkroom.md section 4): capture
// sharpening, scanner/sensor noise reduction, and print sharpening.
//
// The naming discipline is the point here too. There are TWO sharpenings and
// they are different jobs: capture sharpening undoes the blur the lens and the
// sensor's filter put in, and it happens before the film block; print
// sharpening is decided against the size of the print and happens last, which
// is why its radius is in millimetres and not in pixels. Noise reduction sits
// between them, before the film block, so it cleans the scanner's noise and
// never the grain the photographer asked for.
//
// All maths lives in web/src/gpu (optics.ts and the pre-film passes); this
// file is a control surface for EditState.detail, plus a readout that says
// what the print-sharpening radius actually comes to in pixels for the
// photograph that is open.
import '../styles/optics.css';
import type { DetailState, UiHooks } from '../types';
import { DEFAULT_EDIT_STATE } from '../types';
import { outputRadiusPx, OUTPUT_RADIUS_MAX_PX } from '../gpu/optics';
import type { SyncFn } from './dom';
import { el } from './dom';
import { BASIC_CONTROLS, HELP } from './help';
import { createSlider, section } from './components';

interface Deps {
  addSync(fn: SyncFn): void;
}

export interface DetailSection { root: HTMLElement }

const DEF: DetailState = DEFAULT_EDIT_STATE.detail;

// ---------------------------------------------------------------------------
// Help registry
// ---------------------------------------------------------------------------
// Every "physics" line below is a number the gpu module actually uses
// (web/src/gpu/optics.ts) or a result the harness measures
// (web/src/gpu/optics.selftest.ts), so a line here can be checked rather than
// believed.
Object.assign(HELP, {
  'detail.captureAmount': {
    label: 'Capture sharpening',
    line: 'Recovers the detail the lens and the sensor’s filter stack blurred '
      + 'away, before the film block ever sees the picture.',
    physics: 'Two Van Cittert deconvolution steps against a Gaussian of the '
      + 'radius below, applied as a luminance gain clamped to ±1 stop.',
  },
  'detail.captureRadiusPx': {
    label: 'Radius',
    line: 'How wide the blur being undone is, in pixels of the file.',
    physics: 'The point-spread function the deconvolution inverts: 0.4 to 3.0 px. '
      + 'Set it to the blur you have, not to taste.',
  },
  'detail.noiseLuma': {
    label: 'Luminance noise',
    line: 'Smooths the sensor’s or the scanner’s grain — not the film’s. This '
      + 'runs before the film block, so it cannot touch the grain you added.',
    physics: 'A 5×5 bilateral whose range term is measured in stops (0.35 at 100), '
      + 'so it is exposure-independent. Measured: variance ÷8, edge contrast 99.8 % kept.',
  },
  'detail.noiseChroma': {
    label: 'Colour noise',
    line: 'Melts the coloured blotches out of shadows and high-ISO frames, '
      + 'leaving the luminance detail alone.',
    physics: 'A guided filter: the chroma weights follow LUMA differences only, '
      + 'never chroma differences — a chroma-similarity weight would preserve the blotches.',
  },
  'detail.outputAmount': {
    label: 'Print sharpening',
    line: 'The last thing that happens to the picture, and the only sharpening '
      + 'that belongs to the print rather than to the file.',
    physics: 'An unsharp mask in the output-encoded domain, applied after every '
      + 'other operation — including the film grain, which it therefore renders crisply.',
  },
  'detail.outputRadiusMm': {
    label: 'Radius on the print',
    line: 'How wide the sharpening halo is ON PAPER. Sharpening for print is '
      + 'decided in millimetres, because that is what a viewer sees.',
    physics: 'Converted to pixels against the print size below: 0.12 mm on a '
      + '300 mm print at 300 dpi is 1.4 px.',
  },
  'detail.printLongEdgeMm': {
    label: 'Print size',
    line: 'The long edge of the print you intend to make. It changes nothing '
      + 'about the picture except how wide the sharpening is.',
    physics: 'The same file sharpened for a 500 mm print gets a radius 1.7× the '
      + 'one it gets for a 300 mm print.',
  },
});

// Capture radius and print size are consequences of a decision, not the
// decision, so they fold away until asked for (docs/product.md finding 5).
BASIC_CONTROLS.detail = [
  'detail.captureAmount', 'detail.noiseLuma', 'detail.noiseChroma',
  'detail.outputAmount',
];

// ---------------------------------------------------------------------------

export function buildDetailSection(hooks: UiHooks, deps: Deps): DetailSection {
  const sec = section('Detail', false, undefined, 'detail');
  sec.root.classList.add('lui-detail');
  const disclose = sec.disclosure;

  const detailNow = (): DetailState => hooks.getState().detail ?? DEF;

  function patchDetail<K extends keyof DetailState>(key: K, value: DetailState[K]): void {
    hooks.patch({ detail: { ...detailNow(), [key]: value } },
      { mergeKey: `detail.${key}` });
  }
  function resetDetail<K extends keyof DetailState>(key: K): void {
    hooks.patch({ detail: { ...detailNow(), [key]: DEF[key] } });
  }
  const edited = (key: keyof DetailState) => (): boolean => detailNow()[key] !== DEF[key];

  const place = (parent: HTMLElement, id: string, node: HTMLElement,
    modified?: () => boolean): void => {
    if (disclose) disclose.add(node, id, modified);
    parent.append(node);
  };

  const slider = (
    parent: HTMLElement, id: keyof DetailState, label: string,
    min: number, max: number, step: number, fmt: (v: number) => string,
  ): { set(v: number): void; el: HTMLElement } => {
    const s = createSlider({
      label,
      min,
      max,
      step,
      def: DEF[id] as number,
      fmt,
      help: `detail.${id}`,
      onInput: (v) => patchDetail(id, v as DetailState[typeof id]),
      onReset: () => resetDetail(id),
    });
    place(parent, `detail.${id}`, s.el, edited(id));
    return s;
  };

  // -- capture -------------------------------------------------------------

  const capture = el('div', 'lui-optics-group');
  capture.append(el('div', 'lui-optics-group-title', 'Capture'));
  const capAmt = slider(capture, 'captureAmount', 'Sharpening', 0, 100, 1,
    (v) => v.toFixed(0));
  const capRad = slider(capture, 'captureRadiusPx', 'Radius', 0.4, 3, 0.1,
    (v) => `${v.toFixed(1)} px`);
  sec.body.append(capture);

  // -- noise ---------------------------------------------------------------

  const noise = el('div', 'lui-optics-group');
  noise.append(el('div', 'lui-optics-group-title', 'Noise (before the film)'));
  const nLuma = slider(noise, 'noiseLuma', 'Luminance', 0, 100, 1, (v) => v.toFixed(0));
  const nChroma = slider(noise, 'noiseChroma', 'Colour', 0, 100, 1, (v) => v.toFixed(0));
  sec.body.append(noise);

  // -- print ---------------------------------------------------------------

  const print = el('div', 'lui-optics-group');
  print.append(el('div', 'lui-optics-group-title', 'Print (last)'));
  const outAmt = slider(print, 'outputAmount', 'Sharpening', 0, 100, 1, (v) => v.toFixed(0));
  const outRad = slider(print, 'outputRadiusMm', 'Radius', 0.02, 0.6, 0.01,
    (v) => `${v.toFixed(2)} mm`);
  const printMm = slider(print, 'printLongEdgeMm', 'Print size', 50, 1500, 10,
    (v) => `${v.toFixed(0)} mm`);
  sec.body.append(print);

  const readout = el('div', 'lui-optics-readout');
  sec.body.append(readout);
  const note = el('div', 'lui-optics-note',
    'Noise reduction and capture sharpening run before the film block; print '
    + 'sharpening runs after everything, against the size of the print.');
  sec.body.append(note);

  // -----------------------------------------------------------------------

  deps.addSync((s) => {
    const d = s.detail ?? DEF;
    capAmt.set(d.captureAmount);
    capRad.set(d.captureRadiusPx);
    nLuma.set(d.noiseLuma);
    nChroma.set(d.noiseChroma);
    outAmt.set(d.outputAmount);
    outRad.set(d.outputRadiusMm);
    printMm.set(d.printLongEdgeMm);
    capRad.el.style.display = d.captureAmount > 0 ? '' : 'none';
    outRad.el.style.display = d.outputAmount > 0 ? '' : 'none';
    printMm.el.style.display = d.outputAmount > 0 ? '' : 'none';
    readout.style.display = d.outputAmount > 0 ? '' : 'none';
    if (d.outputAmount > 0) {
      const dims = hooks.getImageDims();
      const longEdge = dims ? Math.max(dims.width, dims.height) : 0;
      if (longEdge > 0) {
        const px = outputRadiusPx(d, longEdge);
        const dpi = (longEdge / (d.printLongEdgeMm / 25.4));
        const capped = px >= OUTPUT_RADIUS_MAX_PX - 1e-6;
        readout.textContent = `${d.outputRadiusMm.toFixed(2)} mm on a `
          + `${d.printLongEdgeMm.toFixed(0)} mm print = ${px.toFixed(2)} px at this `
          + `file's ${longEdge} px long edge (${dpi.toFixed(0)} dpi)`
          + (capped ? ` — held at the ${OUTPUT_RADIUS_MAX_PX} px the blur resolves` : '');
      } else {
        readout.textContent = 'The pixel radius is worked out from the file that is '
          + 'open; no photograph is loaded.';
      }
    }
    disclose?.refresh();
  });

  return { root: sec.root };
}

export { DEF as DEFAULT_DETAIL };
