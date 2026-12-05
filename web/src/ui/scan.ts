// "Scan" accordion section (docs/product.md finding 8): develop a scanned
// negative by the curves of the stock it was actually shot on, instead of
// guessing with auto levels.
//
// The section is a control surface for web/src/scan, which owns all the maths.
// Scan settings are NOT part of EditState — the frozen contract has no field
// for them — so they live here, in module-local state, and are applied on
// demand by the "Develop as negative" action. What a fully wired version needs
// from the contract is listed in the module report; nothing here pretends to
// be wired when it is not: with no host registered the action explains exactly
// what is missing and the readout stays empty.
import '../styles/scan.css';
import type { EditState, FilmStock, UiHooks } from '../types';
import { FILM_STOCKS } from '../film/index';
import type {
  ScanAnalysis, ScanRect, ScanSourceType, ScanStock,
} from '../scan/index';
import {
  GENERIC_BW, GENERIC_C41, analyzeScan, describeAnalysis, hasFilmBaseEvidence,
  invertScan, isInvertibleStock, recommendedOpts, scanHost,
} from '../scan/index';
import type { SyncFn } from './dom';
import { btn, el, signed } from './dom';
import { createSegmented, createSelect, createSlider, section } from './components';

interface Deps {
  addSync(fn: SyncFn): void;
  toast?(msg: string, kind?: 'info' | 'error'): void;
}

export interface ScanSection { root: HTMLElement }

/**
 * Stocks that can be inverted, plus the two generic fallbacks. Reversal stocks
 * are excluded: a slide is already a positive, with no mask to remove.
 * `all` defaults to the film module's dataset so the helper is usable (and
 * testable) without a UiHooks; the panel passes `hooks.listStocks()`.
 */
export function scanStockOptions(all: FilmStock[] = FILM_STOCKS): ScanStock[] {
  // The guard narrows FilmStock.type to the two negative kinds, which is all
  // that separates a FilmStock from a ScanStock — no cast needed.
  const negatives: ScanStock[] = all.filter(isInvertibleStock);
  return [GENERIC_C41, GENERIC_BW, ...negatives];
}

interface ScanUiState {
  sourceType: ScanSourceType;
  stockId: string;
  normalizeRange: boolean;
  exposureEv: number;
  contrast: number;
  baseRect: ScanRect | null;
}

export function buildScanSection(hooks: UiHooks, deps: Deps): ScanSection {
  const stocks = scanStockOptions(hooks.listStocks());
  const state: ScanUiState = {
    sourceType: 'camera',
    stockId: GENERIC_C41.id,
    normalizeRange: recommendedOpts('camera').normalizeRange,
    exposureEv: 0,
    contrast: 0,
    baseRect: null,
  };

  const scan = section('Scan', false);
  scan.root.classList.add('lui-scan');

  const intro = el('div', 'lui-scan-intro',
    'Develop a scanned negative through the curves of the stock it was shot on: '
    + 'the film base is measured and subtracted as a density, which removes the '
    + 'orange mask without touching the layer contrasts.');
  scan.body.append(intro);

  // -- source type ---------------------------------------------------------

  const srcSel = createSegmented<ScanSourceType>({
    label: 'Source',
    options: [
      { value: 'camera', label: 'Camera scan' },
      { value: 'flatbed', label: 'Flatbed' },
    ],
    onChange: (v) => {
      state.sourceType = v;
      // A linear RAW capture keeps true density ratios; scanner software adds
      // an unknown per-channel tone curve, so a flatbed starts with the
      // density-range estimate on.
      const rec = recommendedOpts(v);
      state.normalizeRange = rec.normalizeRange;
      rangeSel.set(state.normalizeRange ? 'auto' : 'manual');
      invalidate();
      refresh();
    },
  });
  srcSel.set(state.sourceType);
  srcSel.el.title = 'Camera scan: a linear RAW capture on a lightbox. '
    + 'Flatbed: a TIFF/JPEG from scanner software, which has applied its own '
    + 'per-channel gain and gamma.';
  scan.body.append(srcSel.el);

  // -- stock ---------------------------------------------------------------

  const stockSel = createSelect<string>({
    label: 'Shot on',
    options: stocks.map((s) => ({ value: s.id, label: s.name })),
    onChange: (v) => { state.stockId = v; refresh(); },
  });
  stockSel.set(state.stockId);
  stockSel.el.title = 'The stock the photographer exposed. Its characteristic '
    + 'curves are run backwards to recover scene exposure.';
  scan.body.append(stockSel.el);

  // -- film base -----------------------------------------------------------

  const baseRow = el('div', 'lui-scan-row');
  const pickBtn = btn('lui-btn lui-btn-wide', '', () => { void pickBase(); });
  const clearBtn = btn('lui-btn lui-btn-small', 'Reset', () => {
    if (hooks.getState().scan !== null) {
      undevelop();
      return;
    }
    state.baseRect = null;
    invalidate();
    refresh();
  });
  clearBtn.title = 'Return the photograph to the scan as captured, or forget a '
    + 'picked rectangle and measure the base automatically';
  baseRow.append(pickBtn, clearBtn);
  scan.body.append(baseRow);

  const readout = el('div', 'lui-scan-readout', 'no measurement yet');
  const hint = el('div', 'lui-scan-hint', '');
  scan.body.append(readout, hint);

  // -- density range -------------------------------------------------------

  const rangeSel = createSegmented<'auto' | 'manual'>({
    label: 'Density range',
    options: [
      { value: 'auto', label: 'Auto' },
      { value: 'manual', label: 'Manual' },
    ],
    onChange: (v) => { state.normalizeRange = v === 'auto'; refresh(); },
  });
  rangeSel.set(state.normalizeRange ? 'auto' : 'manual');
  rangeSel.el.title = 'Auto: estimate the scanner\'s per-channel density scale '
    + 'by matching the frame\'s channel ranges to the stock\'s layer gammas. '
    + 'It assumes the brightest and darkest points of the scene are roughly '
    + 'neutral — switch to Manual when they are not.';
  scan.body.append(rangeSel.el);

  const expo = createSlider({
    label: 'Print exposure',
    min: -3,
    max: 3,
    step: 0.05,
    def: 0,
    fmt: (v) => `${signed(v, 2)} EV`,
    onInput: (v) => { state.exposureEv = v; },
    onReset: () => { state.exposureEv = 0; expo.set(0); },
  });
  const contrast = createSlider({
    label: 'Grade',
    min: -100,
    max: 100,
    step: 1,
    def: 0,
    fmt: (v) => signed(v),
    onInput: (v) => { state.contrast = v; },
    onReset: () => { state.contrast = 0; contrast.set(0); },
  });
  expo.el.title = 'Exposure trim applied to the recovered scene, in stops';
  contrast.el.title = 'Printing grade: a gamma on recovered log exposure '
    + '(+100 = 1.5x contrast, -100 = 0.5x)';
  scan.body.append(expo.el, contrast.el);

  // -- action --------------------------------------------------------------

  const goBtn = btn('lui-btn lui-btn-wide lui-btn-accent', 'Develop as negative',
    () => { void develop(); });
  scan.body.append(goBtn);
  const status = el('div', 'lui-scan-status', '');
  scan.body.append(status);

  // -----------------------------------------------------------------------
  // Analysis, cached against the source buffer it was measured on
  // -----------------------------------------------------------------------

  let analysis: ScanAnalysis | null = null;
  let analyzedSource: Float32Array | null = null;
  // The measurement that produced the pixels currently in the pipeline, and
  // those pixels. After an inversion the source IS a positive, so re-measuring
  // it would report a meaningless "film base": the panel keeps showing what it
  // actually did instead, until another photo is loaded.
  let applied: ScanAnalysis | null = null;
  let appliedPixels: Float32Array | null = null;
  let appliedLabel = '';
  const invalidate = (): void => { analysis = null; analyzedSource = null; };

  const stockOf = (id: string): ScanStock =>
    stocks.find((s) => s.id === id) ?? GENERIC_C41;

  function ensureAnalysis(): ScanAnalysis | null {
    const host = scanHost();
    if (!host) return null;
    const src = host.getSource();
    if (!src) return null;
    if (analysis && analyzedSource === src.pixels) return analysis;
    analysis = analyzeScan(src.pixels, src.width, src.height, {
      baseRect: state.baseRect,
      sourceType: state.sourceType,
      basePercentile: recommendedOpts(state.sourceType).basePercentile,
    });
    analyzedSource = src.pixels;
    return analysis;
  }

  async function pickBase(): Promise<void> {
    const host = scanHost();
    if (host && host.pickRect) {
      const rect = await host.pickRect();
      if (rect) {
        state.baseRect = rect;
        invalidate();
      }
    } else {
      // No rectangle-selection hook on the stage yet: fall back to measuring
      // the base from the frame's own density distribution.
      state.baseRect = null;
      invalidate();
    }
    refresh();
  }

  async function develop(): Promise<void> {
    const host = scanHost();
    if (!host) {
      status.textContent = 'Not connected: the app has not exposed the decoded '
        + 'pixels to the scan module.';
      deps.toast?.('Scan inversion needs the app to expose the decoded pixels', 'error');
      return;
    }
    const src = host.getSource();
    if (!src) {
      status.textContent = 'Open a photo first.';
      deps.toast?.('Open a photo first', 'error');
      return;
    }
    const a = ensureAnalysis();
    if (!a) return;
    const name = stockOf(state.stockId).name;
    // The settings are what persist, not the pixels: EditState.scan is stored
    // per photograph and re-applied by the app before the pipeline receives a
    // source, so an inverted scan survives a reload, a photo switch and an
    // export at full resolution. Pushing finished pixels here instead would
    // invert only this session's preview.
    hooks.patch({
      scan: {
        sourceType: state.sourceType,
        stockId: state.stockId === GENERIC_C41.id ? null : state.stockId,
        monochrome: null,
        baseRect: state.baseRect,
        normalizeRange: state.normalizeRange,
        exposureEv: state.exposureEv,
        contrast: state.contrast,
      },
    });
    applied = a;
    appliedLabel = `Developing ${src.width}×${src.height} px as ${name}: `
      + `base D ${a.baseDensity.map((v) => v.toFixed(2)).join(' / ')} subtracted`
      + `${state.normalizeRange ? ', density range normalized' : ''}.`;
    deps.toast?.(`Developing as ${name}`);
    refresh();
  }

  /** Return the photograph to its un-inverted state. */
  function undevelop(): void {
    hooks.patch({ scan: null });
    applied = null;
    appliedPixels = null;
    appliedLabel = '';
    invalidate();
    refresh();
  }

  // -----------------------------------------------------------------------
  // Rendering
  // -----------------------------------------------------------------------

  function refresh(): void {
    const host = scanHost();
    const canPick = !!(host && host.pickRect);
    pickBtn.textContent = canPick ? 'Pick film base…' : 'Measure film base';
    pickBtn.title = canPick
      ? 'Drag a rectangle over the rebate or an unexposed frame edge'
      : 'Measure the base from the frame\'s least dense pixels '
        + '(a rectangle selection on the stage is not available yet)';

    if (!host) {
      readout.textContent = 'base D — / — / —';
      hint.textContent = 'Not connected: the app has not exposed the open '
        + 'photo\'s pixels to the scan module yet.';
      status.textContent = '';
      scan.root.classList.add('lui-scan-idle');
      goBtn.disabled = true;
      clearBtn.disabled = true;
      return;
    }
    scan.root.classList.remove('lui-scan-idle');
    const src = host.getSource();
    clearBtn.disabled = state.baseRect === null;

    // Already inverted: the pipeline holds a positive, so the panel reports the
    // measurement it applied rather than measuring the positive as if it were
    // film, and refuses to invert it a second time.
    if (hooks.getState().scan !== null) {
      goBtn.disabled = false;
      goBtn.textContent = 'Update';
      clearBtn.disabled = false;
      if (applied) {
        readout.textContent = describeAnalysis(applied);
        readout.classList.toggle('lui-scan-weak', applied.confidence < 0.6);
      }
      hint.textContent = 'Developed as a negative. Adjust and update, or clear '
        + 'to return to the scan as captured.';
      status.textContent = appliedLabel;
      return;
    }
    goBtn.textContent = 'Develop as negative';
    applied = null;
    appliedPixels = null;
    status.textContent = '';
    goBtn.disabled = !src;

    const a = ensureAnalysis();
    if (!a) {
      readout.textContent = 'base D — / — / —';
      hint.textContent = 'Open a scanned negative to measure its film base.';
      return;
    }
    readout.textContent = describeAnalysis(a);
    hint.textContent = confidenceHint(a);
    readout.classList.toggle('lui-scan-weak', a.confidence < 0.6);
  }

  deps.addSync((_s: EditState) => {
    // Cheap only: never re-analyze on every slider move (the measurement is
    // tens of ms per megapixel). The buttons and control changes refresh it.
    const host = scanHost();
    const src = host ? host.getSource() : null;
    goBtn.disabled = !src || (applied !== null && src.pixels === appliedPixels);
  });

  refresh();
  return { root: scan.root };
}

/** What the measurement means, in the user's terms. */
export function confidenceHint(a: ScanAnalysis): string {
  if (a.method === 'rect') {
    return a.baseSpread > 0.05
      ? 'The picked area is not uniform — make sure it covers only clear film.'
      : 'Measured on the film base you picked: the mask is removed exactly.';
  }
  if (a.confidence < 0.25) {
    return 'Almost no density range in this frame — the base could not be '
      + 'located. Pick the rebate, or check that this is a negative.';
  }
  if (!hasFilmBaseEvidence(a)) {
    return 'No clear film base in the frame: the darkest subject is standing '
      + 'in for it, so the base reads a little dense. The layer offsets still '
      + 'come from the stock\'s own mask, so the error is print exposure, not '
      + 'colour — include the rebate and pick it to remove it entirely.';
  }
  return 'Measured on a clear film-base plateau in the frame; the layer '
    + 'offsets come from the stock\'s own mask, so scene colour cannot bias '
    + 'them.';
}
