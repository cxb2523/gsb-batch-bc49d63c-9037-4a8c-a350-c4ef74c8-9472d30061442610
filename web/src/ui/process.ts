// "Process" accordion section (docs/chemistry.md): development chemistry
// controls shown between Film and Light whenever a stock is selected.
// B&W stocks: developer / push-pull / temperature / agitation. Color stocks:
// push-pull / temperature / cross-process / bleach bypass. A dim mono info row
// shows the computed equivalent development time (film module) plus a one-line
// hint of what the current settings do. All slider/select patches carry a
// per-control 'process.*' mergeKey; double-click resets each field to its
// DEFAULT_EDIT_STATE.process value as a discrete undo step.
import type {
  DeveloperId, EditState, FilmStock, ProcessState, UiHooks,
} from '../types';
import { DEFAULT_EDIT_STATE } from '../types';
import { DEVELOPERS, developmentTimeLabel } from '../film/index';
import type { SyncFn } from './dom';
import { el } from './dom';
import type { Slider } from './components';
import { createSegmented, createSelect, createSlider, section } from './components';

interface Deps {
  addSync(fn: SyncFn): void;
}

export interface ProcessSection { root: HTMLElement }

const DEF = DEFAULT_EDIT_STATE.process;

/** "+1 1/3" style readout for third-stop push/pull values. */
export function fmtStops(v: number): string {
  const t = Math.round(v * 3);
  if (t === 0) return '0';
  const sign = t > 0 ? '+' : '-';
  const a = Math.abs(t);
  const whole = Math.floor(a / 3);
  const frac = a % 3 === 0 ? '' : `${a % 3}/3`;
  if (whole === 0) return `${sign}${frac}`;
  return frac ? `${sign}${whole} ${frac}` : `${sign}${whole}`;
}

/** Standard bath temperature for the chemistry the settings actually run. */
function processStdC(stock: FilmStock, p: ProcessState): number {
  if (stock.type === 'bw-negative') return 20;
  const e6 = p.crossProcess === 'c41-in-e6'
    || (p.crossProcess !== 'e6-in-c41' && stock.type === 'color-slide');
  return e6 ? 38 : 37.8;
}

/** One-line summary of what the current process settings do to the image. */
export function processHint(stock: FilmStock, p: ProcessState): string {
  const parts: string[] = [];
  const bw = stock.type === 'bw-negative';
  if (p.pushStops > 0) {
    parts.push(`push ${fmtStops(p.pushStops)}: contrast and grain up, thin shadows`);
  } else if (p.pushStops < 0) {
    parts.push(`pull ${fmtStops(p.pushStops).slice(1)}: contrast and grain down, softer highlights`);
  }
  if (bw && p.developer) {
    const d = DEVELOPERS.find((x) => x.id === p.developer);
    if (d) {
      const traits: string[] = [];
      if (d.solvency >= 0.5) traits.push('finer grain');
      else if (d.solvency === 0) traits.push('sharp grain');
      if (d.acutance >= 0.5) traits.push('edge effects');
      if (d.compensating >= 0.5) traits.push('compressed highlights');
      if (d.speedShiftStops >= 0.25) traits.push('true speed gain');
      else if (d.speedShiftStops <= -0.25) traits.push('speed loss');
      if (traits.length) parts.push(`${d.name}: ${traits.join(', ')}`);
    }
  }
  if (bw && p.agitation !== 'standard') {
    if (p.agitation === 'stand') parts.push('stand: strong compensation and adjacency');
    else if (p.agitation === 'reduced') parts.push('reduced agitation: more compensation and adjacency');
    else parts.push('continuous agitation: even development, less adjacency');
  }
  if (p.tempC !== null) {
    const d = p.tempC - processStdC(stock, p);
    if (bw && Math.abs(d) >= 0.5) {
      parts.push(d > 0 ? 'warm bath: faster, more contrast' : 'cold bath: slower, flatter');
    } else if (!bw && Math.abs(d) >= 0.3) {
      parts.push(`${d > 0 ? '+' : '-'}${Math.abs(d).toFixed(1)} °C off standard: crossover cast`);
    }
  }
  if (!bw && p.crossProcess === 'e6-in-c41') {
    parts.push('x-pro: steep contrast, crossed colors, fogged base');
  } else if (!bw && p.crossProcess === 'c41-in-e6') {
    parts.push('x-pro: flat muddy positive, orange cast');
  }
  if (!bw && p.bleachBypass > 0) {
    parts.push(`bleach bypass: desaturated, dense${p.bleachBypass < 1 ? ` (${p.bleachBypass.toFixed(2)})` : ''}`);
  }
  return parts.length ? parts.join('; ') : 'standard process';
}

export function buildProcessSection(hooks: UiHooks, deps: Deps): ProcessSection {
  // Basic here is developer and push/pull — the two decisions a photographer
  // actually makes at the tank. Temperature, agitation, cross-process and
  // bleach bypass fold away until asked for (docs/product.md finding 5).
  const proc = section('Process', true, undefined, 'process');
  const disclose = proc.disclosure;

  const stockOf = (s: EditState): FilmStock | undefined =>
    s.filmStockId ? hooks.listStocks().find((x) => x.id === s.filmStockId) : undefined;

  function patchProc<K extends keyof ProcessState>(key: K, value: ProcessState[K]): void {
    const next: ProcessState = { ...hooks.getState().process };
    next[key] = value;
    hooks.patch({ process: next }, { mergeKey: `process.${key}` });
  }

  function resetProc<K extends keyof ProcessState>(key: K): void {
    // Reset is a deliberate discrete action: its own undo step.
    const next: ProcessState = { ...hooks.getState().process };
    next[key] = DEF[key];
    hooks.patch({ process: next });
  }

  interface ProcSliderOpts {
    label: string;
    min: number;
    max: number;
    step: number;
    key: 'pushStops' | 'tempC' | 'bleachBypass';
    nullLabel?: string;
    fmt?: (v: number) => string;
  }

  function bindProc(o: ProcSliderOpts): Slider {
    const sl = createSlider({
      label: o.label,
      min: o.min,
      max: o.max,
      step: o.step,
      def: DEF[o.key],
      nullLabel: o.nullLabel,
      fmt: o.fmt,
      help: `process.${o.key}`,
      onInput: (v) => patchProc(o.key, v),
      onReset: () => resetProc(o.key),
    });
    deps.addSync((s) => sl.set(s.process[o.key]));
    return sl;
  }

  /** "Not at its default" test for one ProcessState field. */
  function edited(key: keyof ProcessState): () => boolean {
    return () => hooks.getState().process[key] !== DEF[key];
  }
  /** Append a control row, registering it with the Basic/Full fold. */
  function place(
    parent: HTMLElement, id: string, node: HTMLElement, modified?: () => boolean,
  ): void {
    if (disclose) disclose.add(node, id, modified);
    parent.append(node);
  }

  const pushOpts = {
    label: 'Push/pull', min: -2, max: 3, step: 1 / 3,
    key: 'pushStops' as const, fmt: fmtStops,
  };

  // -- B&W controls --------------------------------------------------------

  const bwBox = el('div', 'lui-process-bw');
  const devSel = createSelect<DeveloperId | ''>({
    label: 'Developer',
    help: 'process.developer',
    options: [
      { value: '', label: 'Standard' },
      ...DEVELOPERS.map((d) => ({ value: d.id, label: d.name })),
    ],
    onChange: (v) => patchProc('developer', v === '' ? null : v),
  });
  place(bwBox, 'process.developer', devSel.el, edited('developer'));
  place(bwBox, 'process.pushStops', bindProc(pushOpts).el, edited('pushStops'));
  place(bwBox, 'process.tempC', bindProc({
    label: 'Temperature', min: 16, max: 26, step: 0.5, key: 'tempC',
    nullLabel: 'std', fmt: (v) => `${v.toFixed(1)} °C`,
  }).el, edited('tempC'));
  // Four fixed options: a segmented control (design language, contract 12).
  const agiSel = createSegmented({
    label: 'Agitation',
    help: 'process.agitation',
    options: [
      { value: 'continuous', label: 'Continuous' },
      { value: 'standard', label: 'Standard' },
      { value: 'reduced', label: 'Reduced' },
      { value: 'stand', label: 'Stand' },
    ],
    onChange: (v) => patchProc('agitation', v),
  });
  place(bwBox, 'process.agitation', agiSel.el, edited('agitation'));
  proc.body.append(bwBox);

  // -- color controls ------------------------------------------------------

  // The colour box mirrors the B&W one for the fields both processes share
  // (push, temperature) with the ranges of its own chemistry. Those duplicated
  // rows register no "edited" predicate: the field behind them is the same one
  // the B&W row already counts, and only one box is ever on screen.
  const colorBox = el('div', 'lui-process-color');
  place(colorBox, 'process.pushStops', bindProc(pushOpts).el);
  place(colorBox, 'process.tempC', bindProc({
    label: 'Temperature', min: 34, max: 41, step: 0.1, key: 'tempC', nullLabel: 'std', fmt: (v) => `${v.toFixed(1)} °C`,
  }).el);
  // Cross-process offers only the direction that matches the stock's native
  // chemistry: slide stocks can run E-6 film in C-41, negative stocks C-41
  // film in E-6. A leftover mismatched state value is inert (types.ts) and
  // displays as None.
  const slideXpro = createSelect({
    label: 'Cross-process',
    help: 'process.crossProcess',
    options: [
      { value: 'none', label: 'None' },
      { value: 'e6-in-c41', label: 'E-6 in C-41' },
    ],
    onChange: (v) => patchProc('crossProcess', v),
  });
  const negXpro = createSelect({
    label: 'Cross-process',
    help: 'process.crossProcess',
    options: [
      { value: 'none', label: 'None' },
      { value: 'c41-in-e6', label: 'C-41 in E-6' },
    ],
    onChange: (v) => patchProc('crossProcess', v),
  });
  place(colorBox, 'process.crossProcess', slideXpro.el, edited('crossProcess'));
  place(colorBox, 'process.crossProcess', negXpro.el);
  place(colorBox, 'process.bleachBypass', bindProc({
    label: 'Bleach bypass', min: 0, max: 1, step: 0.01, key: 'bleachBypass', fmt: (v) => v.toFixed(2),
  }).el, edited('bleachBypass'));
  proc.body.append(colorBox);

  // -- darkroom-aid info row -----------------------------------------------

  const info = el('div', 'lui-process-info');
  const timeRow = el('div', 'lui-process-time');
  const hintRow = el('div', 'lui-process-hint');
  info.append(timeRow, hintRow);
  proc.body.append(info);

  deps.addSync((s) => {
    const stock = stockOf(s);
    proc.root.style.display = stock ? '' : 'none';
    if (!stock) return;
    const bw = stock.type === 'bw-negative';
    bwBox.style.display = bw ? '' : 'none';
    colorBox.style.display = bw ? 'none' : '';
    slideXpro.el.style.display = stock.type === 'color-slide' ? '' : 'none';
    negXpro.el.style.display = stock.type === 'color-negative' ? '' : 'none';
    devSel.set(s.process.developer ?? '');
    agiSel.set(s.process.agitation);
    slideXpro.set(s.process.crossProcess === 'e6-in-c41' ? 'e6-in-c41' : 'none');
    negXpro.set(s.process.crossProcess === 'c41-in-e6' ? 'c41-in-e6' : 'none');
    timeRow.textContent = developmentTimeLabel(stock, s.process);
    hintRow.textContent = processHint(stock, s.process);
    disclose?.refresh();
  });

  return { root: proc.root };
}
