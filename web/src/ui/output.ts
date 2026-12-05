// "Proof" accordion section (docs/darkroom.md section 7): judging a
// print-destined file honestly on a screen.
//
// The proof parameters are resolved by the state-bound ProofSession in
// gpu/optics.ts and applied by the display pass for BOTH the stage preview and
// the export (one-shot and banded), so what the panel shows and what the file
// carries use the same matrices and paper white/black. The gamut-warning paint
// is a screen marker only — like the clipping warning it is never baked into
// the exported pixels. The two CMYK targets are an honest approximation and
// say so: a browser has no colour-management module, so instead of an ICC
// transform they are the RGB hull of the characterization data's solid
// overprints on its paper white, with the black point from the data set's
// Dmax. That reproduces the gamut boundary and the paper — which is what a
// soft proof is for — and not ink limits, GCR or dot gain.
import '../styles/optics.css';
import type { ProofIntent, ProofState, UiHooks } from '../types';
import { DEFAULT_EDIT_STATE } from '../types';
import { PROOF_SPACES, proofSpace } from '../gpu/optics';
import type { SyncFn } from './dom';
import { el } from './dom';
import { BASIC_CONTROLS, HELP } from './help';
import { createSegmented, createSelect, section } from './components';

interface Deps {
  addSync(fn: SyncFn): void;
}

export interface OutputSection { root: HTMLElement }

const DEF: ProofState = DEFAULT_EDIT_STATE.proof;

Object.assign(HELP, {
  'proof.enabled': {
    label: 'Soft proof',
    line: 'Shows the photograph as the chosen output can actually reproduce it, '
      + 'on screen, before anything is printed.',
    physics: 'The same proof matrices and paper white/black drive the stage '
      + 'preview and the exported file; the gamut warning is a screen marker.',
  },
  'proof.space': {
    label: 'Output',
    line: 'What the file is destined for — a screen space or a press.',
    physics: 'The RGB spaces use their published primaries; the CMYK targets are '
      + 'the solid-overprint hull of the characterization data, not an ICC transform.',
  },
  'proof.intent': {
    label: 'Intent',
    line: 'What to do with colours the output cannot reach: move only those '
      + '(relative) or compress everything a little to keep them apart (perceptual).',
    physics: 'Relative desaturates each offender by the minimum that brings it '
      + 'inside; perceptual adds a 6 % pull on every colour so the relationships survive.',
  },
  'proof.gamutWarning': {
    label: 'Gamut warning',
    line: 'Paints the pixels the output cannot reproduce, instead of quietly '
      + 'moving them.',
    physics: 'Flat 50 % grey, the trade convention — and a different colour from '
      + 'the clipping warning’s red and blue, so the two can be read together.',
  },
  'proof.simulatePaper': {
    label: 'Paper',
    line: 'Simulates the paper’s own white and its blackest black, so the print '
      + 'is judged against paper rather than against a backlit screen.',
    physics: 'The media white keeps its chromaticity and the black sits at the '
      + 'data set’s Dmax: FOGRA39 1.75 D is 1.8 % reflectance, GRACoL 1.85 D is 1.4 %.',
  },
});

BASIC_CONTROLS.proof = ['proof.enabled', 'proof.space'];

export function buildOutputSection(hooks: UiHooks, deps: Deps): OutputSection {
  // Turning the proof on and off is the one action of this section, so it sits
  // in the header the way the Print section's toggle does.
  const toggle = el('span', 'lui-btn lui-btn-small lui-proof-toggle', 'Proof');
  toggle.setAttribute('role', 'button');
  toggle.setAttribute('tabindex', '0');
  const proofNow = (): ProofState => hooks.getState().proof ?? DEF;
  const patchProof = <K extends keyof ProofState>(key: K, value: ProofState[K]): void => {
    hooks.patch({ proof: { ...proofNow(), [key]: value } });
  };
  const fire = (): void => { patchProof('enabled', !proofNow().enabled); };
  toggle.addEventListener('click', () => fire());
  toggle.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    fire();
  });

  const sec = section('Proof', false, toggle, 'proof');
  sec.root.classList.add('lui-out');
  const disclose = sec.disclosure;

  const body = el('div', 'lui-optics-group');

  const spaceSel = createSelect<ProofState['space']>({
    label: 'Output',
    help: 'proof.space',
    options: PROOF_SPACES.map((s) => ({ value: s.id, label: s.name })),
    onChange: (v) => patchProof('space', v),
  });
  body.append(spaceSel.el);

  const intentSeg = createSegmented<ProofIntent>({
    label: 'Intent',
    help: 'proof.intent',
    options: [
      { value: 'relative', label: 'Relative' },
      { value: 'perceptual', label: 'Perceptual' },
    ],
    onChange: (v) => patchProof('intent', v),
  });
  disclose?.add(intentSeg.el, 'proof.intent', () => proofNow().intent !== DEF.intent);
  body.append(intentSeg.el);

  const warnSeg = createSegmented<'off' | 'on'>({
    label: 'Gamut warning',
    help: 'proof.gamutWarning',
    options: [
      { value: 'off', label: 'Off' },
      { value: 'on', label: 'Show' },
    ],
    onChange: (v) => patchProof('gamutWarning', v === 'on'),
  });
  disclose?.add(warnSeg.el, 'proof.gamutWarning', () => proofNow().gamutWarning);
  body.append(warnSeg.el);

  const paperSeg = createSegmented<'off' | 'on'>({
    label: 'Paper',
    help: 'proof.simulatePaper',
    options: [
      { value: 'off', label: 'Screen' },
      { value: 'on', label: 'Simulate' },
    ],
    onChange: (v) => patchProof('simulatePaper', v === 'on'),
  });
  disclose?.add(paperSeg.el, 'proof.simulatePaper', () => proofNow().simulatePaper);
  body.append(paperSeg.el);
  sec.body.append(body);

  const stateRow = el('div', 'lui-out-state');
  stateRow.append(
    el('span', 'lui-out-state-label', 'Applies to'),
    el('span', 'lui-out-state-value', 'preview and export — same matrices and paper'),
  );
  sec.body.append(stateRow);

  const readout = el('div', 'lui-optics-readout');
  sec.body.append(readout);

  deps.addSync((s) => {
    const p = s.proof ?? DEF;
    const on = p.enabled;
    body.style.display = on ? '' : 'none';
    stateRow.style.display = on ? '' : 'none';
    readout.style.display = on ? '' : 'none';
    sec.root.classList.toggle('lui-out-off', !on);
    toggle.textContent = on ? 'Stop' : 'Proof';
    toggle.classList.toggle('lui-active', on);
    toggle.title = on
      ? 'Stop proofing: show the photograph as this screen renders it'
      : 'Show the photograph as the chosen output can reproduce it';
    if (!on) {
      disclose?.refresh();
      return;
    }
    spaceSel.set(p.space);
    intentSeg.set(p.intent);
    warnSeg.set(p.gamutWarning ? 'on' : 'off');
    paperSeg.set(p.simulatePaper ? 'on' : 'off');
    const sp = proofSpace(p.space);
    const black = Math.pow(10, -sp.dmax);
    readout.textContent = `${sp.name}: ${sp.note} Dmax ${sp.dmax.toFixed(2)} `
      + `(${(black * 100).toFixed(1)} % reflectance)`
      + (p.simulatePaper ? ', paper white and black simulated' : '')
      + (p.gamutWarning ? ', out-of-gamut painted 50 % grey' : '');
    disclose?.refresh();
  });

  return { root: sec.root };
}
