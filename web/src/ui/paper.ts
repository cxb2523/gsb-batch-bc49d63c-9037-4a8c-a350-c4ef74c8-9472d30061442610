// "Print" accordion section (docs/darkroom.md section 3): the paper the
// negative is printed on, and what happens to it in the toning tray.
//
// The naming discipline of the darkroom document is the point of this panel.
// Every control here is a printing operation and says so: a grade is a paper
// grade with an ISO range behind it, an exposure is time under the enlarger
// (more of it makes a DARKER print), a toner is a chemical bath that works
// from one end of the tonal scale, and dry-down is a preview of the print an
// hour later. The readout under the controls quotes the paper's own datasheet
// numbers, so the panel can be checked against the manufacturer rather than
// believed.
//
// All maths lives in web/src/film; this file is a control surface for
// EditState.paper, which the film module bakes into the LUT the GPU samples.
import '../styles/paper.css';
import type {
  EditState, FilmStock, PaperState, PaperStock, Toner, UiHooks,
} from '../types';
import { DEFAULT_PAPER_STATE } from '../types';
import {
  PAPER_STOCKS, TONERS, buildPaperCurve, gradeLabel, paperDescription, paperFor,
} from '../film/index';
import type { SyncFn } from './dom';
import { el } from './dom';
import { BASIC_CONTROLS, HELP } from './help';
import { createSegmented, createSelect, createSlider, section } from './components';

interface Deps {
  addSync(fn: SyncFn): void;
}

export interface PaperSection { root: HTMLElement }

// ---------------------------------------------------------------------------
// Help registry
// ---------------------------------------------------------------------------
// help.ts owns a plain exported registry, so a section can add its own entries
// without that file having to know about them. The numbers below are read off
// the paper data in web/src/film/index.ts and the datasheets in
// web/src/film/SOURCES.md, which is the standard the rest of the registry is
// held to: a line here is a claim the selftest can be pointed at.
Object.assign(HELP, {
  'paper.enabled': {
    label: 'Print',
    line: 'Prints the negative onto a sheet of paper instead of the module’s '
      + 'built-in idealized curve. Half of what a print looks like is the paper.',
    physics: 'Off leaves the rendering exactly as it was. On, the default grade 2 '
      + 'is a little contrastier: the built-in curve measures grade 1 by ISO 6846.',
  },
  'paper.stock': {
    label: 'Paper',
    line: 'The sheet under the enlarger: its base white, its blackest black and '
      + 'the shape of its own toe and shoulder.',
    physics: 'Glossy fibre reaches Dmax 2.10; the RC pearl surface scatters and '
      + 'stops at 1.90 — 0.2 density, two thirds of a stop of black.',
  },
  'paper.grade': {
    label: 'Grade',
    line: 'The contrast grade of the paper, from the softest filter (00) to the '
      + 'hardest (5) in half steps.',
    physics: 'Grade is the paper’s ISO range: Multigrade FB holds 0.95 of '
      + 'negative density at grade 2 and only 0.50 at grade 5.',
  },
  'paper.exposureEv': {
    label: 'Exposure',
    line: 'Time under the enlarger, in stops. More exposure makes a DARKER '
      + 'print — this is the lamp, not a brightness slider.',
    physics: 'The paper’s gamma is about 2, so one stop of enlarger time is '
      + 'about two stops of print. Dodges and burns are measured against this.',
  },
  'paper.toner': {
    label: 'Toner',
    line: 'The bath the finished print goes into. Each toner converts the image '
      + 'silver from a different end of the tonal scale.',
    physics: 'Selenium works inward from the deepest densities, sepia bleaches '
      + 'and redevelops the whole image, gold plates the finest grains first.',
  },
  'paper.tonerAmount': {
    label: 'Strength',
    line: 'How far the toning is taken — dilution and time in the tray.',
    physics: 'Full strength adds 0.17 to Dmax in selenium; an archival dilution '
      + '(about 0.3 here) adds the 0.05 the literature quotes.',
  },
  'paper.tonerB': {
    label: 'Second bath',
    line: 'Split toning: a second toner for the tones above the split density.',
    physics: 'The first bath keeps everything below the split, the second takes '
      + 'everything above it, with a soft crossover in between.',
  },
  'paper.tonerBAmount': {
    label: 'Strength',
    line: 'How far the second bath is taken.',
  },
  'paper.split': {
    label: 'Split',
    line: 'The density where the print is handed over from the first bath to '
      + 'the second — low leaves the second bath most of the picture.',
    physics: 'Measured as a fraction of the print’s own density range, so it '
      + 'follows the paper rather than the picture.',
  },
  'paper.dryDown': {
    label: 'Dry-down',
    line: 'Shows the print as it will look dry, not as it looks wet in the tray.',
    physics: 'The image tones darken about 1/6 stop and Dmax gives up 0.04; the '
      + 'paper base carries no silver, so it does not move.',
  },
});

// The Basic set for this section: the paper and the grade are the two
// decisions that make the print. Everything else folds away until asked for
// (docs/product.md finding 5). Registering here keeps the fold and the help
// text in the one registry that owns both.
BASIC_CONTROLS.print = ['paper.stock', 'paper.grade', 'paper.exposureEv'];

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const SIXTHS = ['', '1/6', '1/3', '1/2', '2/3', '5/6'];

/**
 * Print exposure the way a darkroom timer is read: whole stops and sixths.
 * A sixth of a stop is about the smallest change worth walking to the easel
 * for, which is why the slider steps there.
 */
export function fmtPrintStops(v: number): string {
  const t = Math.round(v * 6);
  if (t === 0) return '0';
  const sign = t > 0 ? '+' : '−';
  const a = Math.abs(t);
  const whole = Math.floor(a / 6);
  const frac = SIXTHS[a % 6];
  const body = whole === 0 ? frac : (frac ? `${whole} ${frac}` : String(whole));
  return `${sign}${body}`;
}

/** One line on what the current print settings do, in the printer's terms. */
export function printHint(stock: FilmStock, paper: PaperState | null): string {
  if (stock.type === 'color-slide') {
    return 'A slide is the positive itself: there is nothing to print through, '
      + 'so the paper settings are kept and do nothing.';
  }
  if (!paper) {
    return 'Rendered through the module’s built-in paper curve. Print it to '
      + 'choose the sheet, the grade and the toning.';
  }
  const parts: string[] = [];
  if (paper.exposureEv !== 0) {
    parts.push(`${fmtPrintStops(paper.exposureEv)} stop: `
      + `${paper.exposureEv > 0 ? 'a darker print' : 'a lighter print'}`);
  }
  if (stock.type === 'color-negative') {
    parts.push('RA-4: one contrast, and no silver for a toner to convert');
  }
  const toner = TONERS.find((t) => t.id === paper.toner);
  const tonerB = TONERS.find((t) => t.id === paper.tonerB);
  if (stock.type !== 'color-negative' && toner && paper.tonerAmount > 0) {
    if (tonerB && paper.tonerBAmount > 0) {
      parts.push(`split: ${toner.name.toLowerCase()} below the split, `
        + `${tonerB.name.toLowerCase()} above it`);
    } else {
      parts.push(`${toner.name.toLowerCase()}: works from the ${toner.worksFrom}`);
    }
  }
  if (paper.dryDown) parts.push('dry-down: 1/6 stop darker, a little less Dmax');
  return parts.length ? parts.join('; ') : 'a straight print, wet from the tray';
}

// ---------------------------------------------------------------------------

export function buildPaperSection(hooks: UiHooks, deps: Deps): PaperSection {
  // Putting a negative in the enlarger and taking it out again is the one
  // action of this section, so it lives in the header beside the title, the
  // way Light's Auto button does.
  const toggle = el('span', 'lui-btn lui-btn-small lui-print-toggle', 'Print');
  toggle.setAttribute('role', 'button');
  toggle.setAttribute('tabindex', '0');
  const fire = (): void => {
    hooks.patch({ paper: hooks.getState().paper ? null : { ...DEFAULT_PAPER_STATE } });
  };
  toggle.addEventListener('click', () => fire());
  toggle.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    fire();
  });

  const print = section('Print', true, toggle, 'print');
  print.root.classList.add('lui-print');
  const disclose = print.disclosure;

  const stockOf = (s: EditState): FilmStock | undefined =>
    s.filmStockId ? hooks.listStocks().find((x) => x.id === s.filmStockId) : undefined;

  /** The paper block as it stands, or the default sheet it would start from. */
  const paperNow = (): PaperState => hooks.getState().paper ?? DEFAULT_PAPER_STATE;

  function patchPaper<K extends keyof PaperState>(key: K, value: PaperState[K]): void {
    const next: PaperState = { ...paperNow(), [key]: value };
    hooks.patch({ paper: next }, { mergeKey: `paper.${key}` });
  }

  function resetPaper<K extends keyof PaperState>(key: K): void {
    // A reset is a deliberate act: its own undo step.
    hooks.patch({ paper: { ...paperNow(), [key]: DEFAULT_PAPER_STATE[key] } });
  }

  /** True when this field is not at the default sheet's value. */
  const edited = (key: keyof PaperState) => (): boolean => {
    const p = hooks.getState().paper;
    return p !== null && p[key] !== DEFAULT_PAPER_STATE[key];
  };

  const place = (parent: HTMLElement, id: string, node: HTMLElement,
    modified?: () => boolean): void => {
    if (disclose) disclose.add(node, id, modified);
    parent.append(node);
  };

  // -- controls ------------------------------------------------------------

  const body = el('div', 'lui-print-body');

  const stockSel = createSelect<PaperStock>({
    label: 'Paper',
    help: 'paper.stock',
    options: PAPER_STOCKS.filter((p) => p.base !== 'ra4')
      .map((p) => ({ value: p.id, label: p.name })),
    onChange: (v) => patchPaper('stock', v),
  });
  place(body, 'paper.stock', stockSel.el, edited('stock'));

  // Colour negatives go through RA-4, which is made in one contrast and has no
  // silver in it. The row states that instead of leaving a grade slider that
  // would quietly do nothing.
  const ra4Row = el('div', 'lui-print-fixed');
  ra4Row.append(
    el('span', 'lui-print-fixed-label', 'Paper'),
    el('span', 'lui-print-fixed-value', 'RA-4 colour paper'),
  );
  body.append(ra4Row);

  const gradeSl = createSlider({
    label: 'Grade',
    min: 0,
    max: 5,
    step: 0.5,
    def: DEFAULT_PAPER_STATE.grade,
    fmt: (v) => gradeLabel(v),
    help: 'paper.grade',
    onInput: (v) => patchPaper('grade', v),
    onReset: () => resetPaper('grade'),
  });
  place(body, 'paper.grade', gradeSl.el, edited('grade'));

  const expoSl = createSlider({
    label: 'Exposure',
    min: -3,
    max: 3,
    step: 1 / 6,
    def: 0,
    fmt: (v) => `${fmtPrintStops(v)} stop`,
    help: 'paper.exposureEv',
    onInput: (v) => patchPaper('exposureEv', v),
    onReset: () => resetPaper('exposureEv'),
  });
  place(body, 'paper.exposureEv', expoSl.el, edited('exposureEv'));

  // -- toning ---------------------------------------------------------------

  const toneBox = el('div', 'lui-print-toning');
  const tonerOptions = [
    { value: 'none' as Toner, label: 'None' },
    ...TONERS.map((t) => ({ value: t.id, label: t.name })),
  ];
  const tonerSel = createSelect<Toner>({
    label: 'Toner',
    help: 'paper.toner',
    options: tonerOptions,
    onChange: (v) => {
      // Choosing a bath with the strength still at zero would do nothing at
      // all, so the first choice fills the tray.
      const cur = paperNow();
      const next: PaperState = { ...cur, toner: v };
      if (v !== 'none' && cur.tonerAmount === 0) next.tonerAmount = 0.5;
      hooks.patch({ paper: next });
    },
  });
  place(toneBox, 'paper.toner', tonerSel.el, edited('toner'));

  const amountSl = createSlider({
    label: 'Strength',
    min: 0,
    max: 1,
    step: 0.01,
    def: DEFAULT_PAPER_STATE.tonerAmount,
    fmt: (v) => v.toFixed(2),
    help: 'paper.tonerAmount',
    onInput: (v) => patchPaper('tonerAmount', v),
    onReset: () => resetPaper('tonerAmount'),
  });
  place(toneBox, 'paper.tonerAmount', amountSl.el, edited('tonerAmount'));

  const tonerBSel = createSelect<Toner>({
    label: 'Second bath',
    help: 'paper.tonerB',
    options: tonerOptions,
    onChange: (v) => {
      const cur = paperNow();
      const next: PaperState = { ...cur, tonerB: v };
      if (v !== 'none' && cur.tonerBAmount === 0) next.tonerBAmount = 0.5;
      hooks.patch({ paper: next });
    },
  });
  place(toneBox, 'paper.tonerB', tonerBSel.el, edited('tonerB'));

  const amountBSl = createSlider({
    label: 'Strength',
    min: 0,
    max: 1,
    step: 0.01,
    def: DEFAULT_PAPER_STATE.tonerBAmount,
    fmt: (v) => v.toFixed(2),
    help: 'paper.tonerBAmount',
    onInput: (v) => patchPaper('tonerBAmount', v),
    onReset: () => resetPaper('tonerBAmount'),
  });
  place(toneBox, 'paper.tonerBAmount', amountBSl.el, edited('tonerBAmount'));

  const splitSl = createSlider({
    label: 'Split',
    min: 0,
    max: 1,
    step: 0.01,
    def: DEFAULT_PAPER_STATE.split,
    fmt: (v) => v.toFixed(2),
    help: 'paper.split',
    onInput: (v) => patchPaper('split', v),
    onReset: () => resetPaper('split'),
  });
  place(toneBox, 'paper.split', splitSl.el, edited('split'));
  body.append(toneBox);

  // -- dry-down -------------------------------------------------------------

  const drySeg = createSegmented<'wet' | 'dry'>({
    label: 'Dry-down',
    help: 'paper.dryDown',
    options: [
      { value: 'wet', label: 'Wet' },
      { value: 'dry', label: 'Dried' },
    ],
    onChange: (v) => patchPaper('dryDown', v === 'dry'),
  });
  place(body, 'paper.dryDown', drySeg.el, edited('dryDown'));
  print.body.append(body);

  // -- readout --------------------------------------------------------------

  const info = el('div', 'lui-print-info');
  const specRow = el('div', 'lui-print-spec');
  const hintRow = el('div', 'lui-print-hint');
  info.append(specRow, hintRow);
  print.body.append(info);

  // -----------------------------------------------------------------------

  deps.addSync((s) => {
    const stock = stockOf(s);
    print.root.style.display = stock ? '' : 'none';
    if (!stock) return;
    const slide = stock.type === 'color-slide';
    const colour = stock.type === 'color-negative';
    const on = s.paper !== null;
    const paper = s.paper;

    print.root.classList.toggle('lui-print-off', !on || slide);
    body.style.display = on && !slide ? '' : 'none';
    toggle.style.display = slide ? 'none' : '';
    toggle.textContent = on ? 'Remove' : 'Print';
    toggle.title = on
      ? 'Take the paper out: render the negative through the built-in curve again'
      : 'Print this negative onto a sheet of paper — glossy fibre at grade 2, a '
        + 'little contrastier than the built-in curve, which measures grade 1';
    toggle.classList.toggle('lui-active', on);

    if (on && !slide && paper) {
      stockSel.el.style.display = colour ? 'none' : '';
      ra4Row.style.display = colour ? '' : 'none';
      gradeSl.el.style.display = colour ? 'none' : '';
      toneBox.style.display = colour ? 'none' : '';
      stockSel.set(paper.stock);
      gradeSl.set(paper.grade);
      expoSl.set(paper.exposureEv);
      tonerSel.set(paper.toner);
      amountSl.set(paper.tonerAmount);
      amountSl.el.style.display = paper.toner === 'none' ? 'none' : '';
      tonerBSel.set(paper.tonerB);
      tonerBSel.el.style.display = paper.toner === 'none' ? 'none' : '';
      amountBSl.set(paper.tonerBAmount);
      splitSl.set(paper.split);
      const splitOn = paper.toner !== 'none' && paper.tonerB !== 'none';
      amountBSl.el.style.display = splitOn ? '' : 'none';
      splitSl.el.style.display = splitOn ? '' : 'none';
      drySeg.set(paper.dryDown ? 'dry' : 'wet');
      // The datasheet numbers for the sheet actually in use — including the
      // substitution a colour negative forces.
      specRow.textContent = paperDescription(buildPaperCurve(paper, paperFor(stock, paper)));
      specRow.style.display = '';
    } else {
      specRow.style.display = 'none';
    }
    hintRow.textContent = printHint(stock, slide ? paper : (on ? paper : null));
    disclose?.refresh();
  });

  return { root: print.root };
}
