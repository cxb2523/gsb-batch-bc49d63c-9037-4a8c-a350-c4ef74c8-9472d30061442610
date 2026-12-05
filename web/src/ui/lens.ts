// "Lens" accordion section (docs/darkroom.md section 5): the corrections that
// belong to the piece of glass that made the file — vignetting, distortion,
// lateral chromatic aberration and the purple fringe it leaves behind.
//
// These are applied in SOURCE space, before framing and before the film block,
// because that is where the lens put them. The maths lives in web/src/gpu
// (FS_LENS and optics.ts); this file is a control surface for EditState.lens.
//
// On the profile switch: the frozen `ImageMeta` (types.ts) carries the lens
// NAME and nothing else — no distortion, vignetting or CA coefficients — and
// `GpuPipeline.render` is never handed the metadata at all. So there is no
// correction profile to read, and the panel says so rather than offering an
// Auto that quietly does nothing. See the contract gap noted in
// web/src/gpu/NOTES.md.
import '../styles/optics.css';
import type { LensState, UiHooks } from '../types';
import { DEFAULT_EDIT_STATE } from '../types';
import { CA_SCALE, DISTORTION_K } from '../gpu/optics';
import type { SyncFn } from './dom';
import { el } from './dom';
import { BASIC_CONTROLS, HELP } from './help';
import { createSegmented, createSlider, section } from './components';

interface Deps {
  addSync(fn: SyncFn): void;
}

export interface LensSection { root: HTMLElement }

const DEF: LensState = DEFAULT_EDIT_STATE.lens;

Object.assign(HELP, {
  'lens.useProfile': {
    label: 'Profile',
    line: 'Use the camera’s own correction profile when the file carries one, '
      + 'instead of the sliders below.',
    physics: 'The decoder exposes the lens name but no correction coefficients, '
      + 'so nothing is read yet and the manual controls are what apply.',
  },
  'lens.vignette': {
    label: 'Vignetting',
    line: 'Opens up the corners a fast lens darkened, or darkens them further.',
    physics: 'A 1 + v·r⁴ gain on the source — the cos⁴ fall-off shape — with r = 1 '
      + 'at the corner. At +100 the corners are doubled.',
  },
  'lens.distortion': {
    label: 'Distortion',
    line: 'Straightens lines a wide lens bowed outward (barrel) or pinched '
      + 'inward (pincushion).',
    physics: 'r_src = r(1 + k·r²) with k = ∓0.25 at the ends. Measured: a line '
      + 'bowed 2.9 px comes back straight to 0.01 px.',
  },
  'lens.chromaRed': {
    label: 'CA red / cyan',
    line: 'Pulls the red record back onto the green one — the coloured edging '
      + 'that grows toward the corners.',
    physics: 'A radial rescale of the red record, ±0.5 % of the half-diagonal. '
      + 'Measured: 1.77 px of fringe closed to 0.02 px.',
  },
  'lens.chromaBlue': {
    label: 'CA blue / yellow',
    line: 'The same for the blue record.',
    physics: 'Lateral CA is a magnification difference between the records, so '
      + 'the correction is a scale and not a colour trick.',
  },
  'lens.defringe': {
    label: 'Defringe',
    line: 'Kills the purple (and green) halo left along very high-contrast '
      + 'edges, which no radial correction can remove.',
    physics: 'Pulls purple/green chromaticity toward neutral in proportion to '
      + 'the local luminance gradient, so flat areas keep their colour.',
  },
});

BASIC_CONTROLS.lens = ['lens.vignette', 'lens.distortion'];

export function buildLensSection(hooks: UiHooks, deps: Deps): LensSection {
  const sec = section('Lens', false, undefined, 'lens');
  sec.root.classList.add('lui-lens');
  const disclose = sec.disclosure;

  const lensNow = (): LensState => hooks.getState().lens ?? DEF;

  function patchLens<K extends keyof LensState>(key: K, value: LensState[K]): void {
    hooks.patch({ lens: { ...lensNow(), [key]: value } }, { mergeKey: `lens.${key}` });
  }
  function resetLens<K extends keyof LensState>(key: K): void {
    hooks.patch({ lens: { ...lensNow(), [key]: DEF[key] } });
  }
  const edited = (key: keyof LensState) => (): boolean => lensNow()[key] !== DEF[key];

  const place = (parent: HTMLElement, id: string, node: HTMLElement,
    modified?: () => boolean): void => {
    if (disclose) disclose.add(node, id, modified);
    parent.append(node);
  };

  // -- profile --------------------------------------------------------------

  const profSeg = createSegmented<'profile' | 'manual'>({
    label: 'Corrections',
    help: 'lens.useProfile',
    options: [
      { value: 'profile', label: 'Profile' },
      { value: 'manual', label: 'Manual' },
    ],
    onChange: (v) => patchLens('useProfile', v === 'profile'),
  });
  sec.body.append(profSeg.el);

  const profRow = el('div', 'lui-lens-profile');
  const profLabel = el('span', 'lui-lens-profile-label', 'Lens');
  const profValue = el('span', 'lui-lens-profile-value', '—');
  profRow.append(profLabel, profValue);
  sec.body.append(profRow);

  // -- manual ---------------------------------------------------------------

  const body = el('div', 'lui-optics-group');
  const slider = (
    id: keyof LensState, label: string, min: number, max: number,
  ): { set(v: number): void; el: HTMLElement } => {
    const s = createSlider({
      label,
      min,
      max,
      step: 1,
      def: DEF[id] as number,
      fmt: (v) => (v > 0 ? `+${v.toFixed(0)}` : v.toFixed(0)),
      help: `lens.${id}`,
      onInput: (v) => patchLens(id, v as LensState[typeof id]),
      onReset: () => resetLens(id),
    });
    place(body, `lens.${id}`, s.el, edited(id));
    return s;
  };

  const vig = slider('vignette', 'Vignetting', -100, 100);
  const dist = slider('distortion', 'Distortion', -100, 100);
  const caR = slider('chromaRed', 'CA red / cyan', -100, 100);
  const caB = slider('chromaBlue', 'CA blue / yellow', -100, 100);
  const defr = slider('defringe', 'Defringe', 0, 100);
  sec.body.append(body);

  const readout = el('div', 'lui-optics-readout');
  sec.body.append(readout);

  // -----------------------------------------------------------------------

  deps.addSync((s) => {
    const l = s.lens ?? DEF;
    profSeg.set(l.useProfile ? 'profile' : 'manual');
    vig.set(l.vignette);
    dist.set(l.distortion);
    caR.set(l.chromaRed);
    caB.set(l.chromaBlue);
    defr.set(l.defringe);

    const meta = hooks.getImageMeta();
    const name = meta?.lens ?? null;
    profValue.textContent = name ?? 'not recorded in this file';
    profRow.title = name
      ? `${name}: the file names the lens but carries no correction coefficients`
      : 'This file records no lens name';

    // Honest state: nothing reads a profile, so say what actually applies.
    const k = -DISTORTION_K * (l.distortion / 100);
    const ca = CA_SCALE * (Math.max(Math.abs(l.chromaRed), Math.abs(l.chromaBlue)) / 100);
    readout.textContent = l.useProfile
      ? 'No correction profile is available: the decoder exposes the lens name '
        + 'but not its distortion, vignetting or CA coefficients, so the manual '
        + 'values below are what is applied.'
      : `manual — distortion k ${k.toFixed(4)}, CA up to ${(ca * 100).toFixed(3)} % of `
        + `the half-diagonal, corner gain ${(1 + l.vignette / 100).toFixed(2)}×`;
    disclose?.refresh();
  });

  return { root: sec.root };
}
