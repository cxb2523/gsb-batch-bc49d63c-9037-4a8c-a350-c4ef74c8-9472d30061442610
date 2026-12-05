// Library selection: the arithmetic behind click / shift-range / cmd-toggle,
// the toolbar that appears on a multi-selection, and the batch dialogs it
// opens (docs/catalog.md sections 4, 5 and 7).
//
// The arithmetic is exported as pure functions over the current grid order so
// the grid, the keyboard handler and the selftest all agree on one definition
// of "what is selected after this gesture". Everything that mutates goes
// through LibraryHooks; this module never touches a store.
//
// It also owns three small controls shared with the grid and the catalog
// manager (star row, checkbox, progress bar) so there is one definition of
// each in the library surface.
import type {
  Catalog, ColorLabel, ContactSheetOptions, ExportOptions, Flag, PasteScope,
  Rating, UiHooks,
} from '../types';
import { btn, clamp, el } from './dom';
import { icon } from './icons';

// ---------------------------------------------------------------------------
// Colour labels (the Capture One convention: five, plus none)
// ---------------------------------------------------------------------------

/** Display names for ColorLabel 0..5; index is the label value. */
export const LABEL_NAMES = ['None', 'Red', 'Orange', 'Yellow', 'Green', 'Blue'];

// ---------------------------------------------------------------------------
// Star row: click to rate, clicking the current rating clears it. The hover
// preview fill is pure CSS (library.css).
// ---------------------------------------------------------------------------

export interface Stars { el: HTMLElement; set(v: number): void }

export function createStars(cls: string, onPick: (v: Rating) => void): Stars {
  const root = el('div', `lui-stars ${cls}`);
  const stars: HTMLButtonElement[] = [];
  let current = 0;
  for (let i = 1; i <= 5; i++) {
    const b = btn('lui-star', '★', (e) => {
      e.stopPropagation();
      onPick((current === i ? 0 : i) as Rating);
    });
    b.title = `${i} star${i === 1 ? '' : 's'}`;
    stars.push(b);
    root.append(b);
  }
  return {
    el: root,
    set(v) {
      current = v;
      for (let i = 0; i < 5; i++) stars[i].classList.toggle('lui-on', i < v);
    },
  };
}

// ---------------------------------------------------------------------------
// Checkbox + progress bar (shared with ui/catalogs.ts)
// ---------------------------------------------------------------------------

export interface Check { el: HTMLElement; get(): boolean; set(on: boolean): void }

/** A labelled checkbox row. `hint` renders a quiet second line under it. */
export function createCheck(
  label: string, initial: boolean, hint?: string, onChange?: (on: boolean) => void,
): Check {
  const root = el('label', 'lui-check');
  const box = el('input', 'lui-check-box');
  box.type = 'checkbox';
  box.checked = initial;
  const text = el('span', 'lui-check-text');
  text.append(el('span', 'lui-check-label', label));
  if (hint) text.append(el('span', 'lui-check-hint', hint));
  root.append(box, text);
  if (onChange) box.addEventListener('change', () => onChange(box.checked));
  return {
    el: root,
    get: () => box.checked,
    set(on) { box.checked = on; },
  };
}

export interface Progress {
  el: HTMLElement;
  /** Determinate step; total 0 renders the bar empty. */
  step(done: number, total: number, label: string): void;
  /** Work of unknown length: a moving bar with a phase label. */
  busy(label: string): void;
  /** Finished: full bar, result line, no animation. */
  finish(label: string): void;
  fail(label: string): void;
  hide(): void;
}

export function createProgress(): Progress {
  const root = el('div', 'lui-prog');
  root.style.display = 'none';
  const track = el('div', 'lui-prog-track');
  const fill = el('div', 'lui-prog-fill');
  track.append(fill);
  const label = el('div', 'lui-prog-label');
  root.append(track, label);
  const show = (): void => { root.style.display = ''; };
  return {
    el: root,
    step(done, total, text) {
      show();
      root.classList.remove('lui-prog-busy', 'lui-prog-fail');
      const pct = total > 0 ? clamp(done / total, 0, 1) * 100 : 0;
      fill.style.width = `${pct.toFixed(1)}%`;
      label.textContent = text;
    },
    busy(text) {
      show();
      root.classList.add('lui-prog-busy');
      root.classList.remove('lui-prog-fail');
      fill.style.width = '100%';
      label.textContent = text;
    },
    finish(text) {
      show();
      root.classList.remove('lui-prog-busy', 'lui-prog-fail');
      fill.style.width = '100%';
      label.textContent = text;
    },
    fail(text) {
      show();
      root.classList.remove('lui-prog-busy');
      root.classList.add('lui-prog-fail');
      fill.style.width = '100%';
      label.textContent = text;
    },
    hide() {
      root.style.display = 'none';
      root.classList.remove('lui-prog-busy', 'lui-prog-fail');
      fill.style.width = '0%';
      label.textContent = '';
    },
  };
}

// ---------------------------------------------------------------------------
// Selection arithmetic
// ---------------------------------------------------------------------------

/**
 * A selection over the current (sorted and filtered) grid order.
 *
 * `anchor` is where a shift-range starts — the last photo picked without
 * shift. `lead` is the photo the keyboard acts on and the one a single-photo
 * action (open, inline remove) targets. Both are ids, or null when the
 * selection is empty.
 */
export interface SelectionState {
  ids: string[];
  anchor: string | null;
  lead: string | null;
}

export const EMPTY_SELECTION: SelectionState = { ids: [], anchor: null, lead: null };

export interface ClickMods {
  /** Shift: extend from the anchor to the clicked photo. */
  shift?: boolean;
  /** Cmd on macOS, Ctrl elsewhere: add or remove one photo. */
  toggle?: boolean;
}

/** Ids between a and b inclusive, in grid order. Unknown ids yield []. */
export function rangeBetween(order: string[], a: string, b: string): string[] {
  const i = order.indexOf(a);
  const j = order.indexOf(b);
  if (i < 0 || j < 0) return [];
  return i <= j ? order.slice(i, j + 1) : order.slice(j, i + 1);
}

/** Selection order always follows the grid, never the click sequence. */
function inOrder(order: string[], ids: Iterable<string>): string[] {
  const want = new Set(ids);
  return order.filter((id) => want.has(id));
}

/**
 * The selection after clicking `id` with the given modifiers.
 *
 * - plain click: that photo alone;
 * - cmd/ctrl click: toggle it, keeping the rest;
 * - shift click: the range from the anchor (the last plain click) to it,
 *   replacing the selection — shift+cmd unions the range with what is there,
 *   which is how a photographer picks two runs out of a shoot.
 */
export function selectionOnClick(
  order: string[], state: SelectionState, id: string, mods: ClickMods = {},
): SelectionState {
  if (mods.shift) {
    const from = state.anchor ?? state.lead ?? id;
    const range = rangeBetween(order, from, id);
    if (range.length === 0) return { ids: [id], anchor: id, lead: id };
    const ids = mods.toggle ? inOrder(order, [...state.ids, ...range]) : range;
    return { ids, anchor: from, lead: id };
  }
  if (mods.toggle) {
    const has = state.ids.includes(id);
    const next = has ? state.ids.filter((x) => x !== id) : inOrder(order, [...state.ids, id]);
    return {
      ids: next,
      anchor: id,
      lead: has ? (next.length ? next[next.length - 1] : null) : id,
    };
  }
  return { ids: [id], anchor: id, lead: id };
}

/** Cmd/Ctrl+A. Keeps the lead when it is still on screen. */
export function selectAll(order: string[], state: SelectionState): SelectionState {
  if (order.length === 0) return EMPTY_SELECTION;
  const lead = state.lead && order.includes(state.lead) ? state.lead : order[0];
  return { ids: [...order], anchor: order[0], lead };
}

/**
 * Arrow-key movement. `extend` (shift held) grows the range from the anchor
 * instead of replacing the selection.
 */
export function selectionOnMove(
  order: string[], state: SelectionState, delta: number, extend: boolean,
): SelectionState {
  if (order.length === 0) return EMPTY_SELECTION;
  const cur = state.lead ? order.indexOf(state.lead) : -1;
  const next = cur < 0
    ? (delta > 0 ? 0 : order.length - 1)
    : clamp(cur + delta, 0, order.length - 1);
  const lead = order[next];
  if (!extend) return { ids: [lead], anchor: lead, lead };
  const anchor = state.anchor ?? lead;
  return { ids: rangeBetween(order, anchor, lead), anchor, lead };
}

/** Drop ids that left the filtered list; used after every catalog change. */
export function pruneSelection(order: string[], state: SelectionState): SelectionState {
  const ids = inOrder(order, state.ids);
  const lead = state.lead && order.includes(state.lead) ? state.lead : null;
  const anchor = state.anchor && order.includes(state.anchor) ? state.anchor : lead;
  return { ids, anchor, lead };
}

// ---------------------------------------------------------------------------
// Paste scope
// ---------------------------------------------------------------------------

/**
 * Geometry is off by default: a paste that silently carried a crop from
 * another frame is the failure mode this dialog exists to prevent
 * (docs/catalog.md section 4).
 */
export const DEFAULT_PASTE_SCOPE: PasteScope = {
  tone: true, color: true, film: true, optics: true, geometry: false,
};

const SCOPE_ROWS: { key: keyof PasteScope; label: string; hint: string }[] = [
  { key: 'tone', label: 'Tone', hint: 'Exposure, contrast, highlights to blacks, tone curve' },
  { key: 'color', label: 'Colour', hint: 'White balance, vibrance, saturation' },
  { key: 'film', label: 'Film and process', hint: 'Stock, grain, halation, expiry, chemistry' },
  { key: 'optics', label: 'Optics', hint: 'Vignette' },
  { key: 'geometry', label: 'Geometry and crop', hint: 'Rotation, orientation, flips, crop' },
];

// ---------------------------------------------------------------------------
// Contact sheet + batch export defaults
// ---------------------------------------------------------------------------

export const DEFAULT_CONTACT_SHEET: ContactSheetOptions = {
  columns: 5, rows: 6, sheetLongEdge: 3000,
  showFilenames: true, showFrameNumbers: true,
  background: '#f2f0ec', format: 'jpeg', filenameBase: 'contact-sheet',
};

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/** Sheets needed for `n` frames at the given grid. */
export function sheetCount(n: number, columns: number, rows: number): number {
  const per = Math.max(1, columns) * Math.max(1, rows);
  return Math.max(1, Math.ceil(n / per));
}

// ---------------------------------------------------------------------------
// Small dialog scaffold (same chrome as the export dialog)
// ---------------------------------------------------------------------------

interface Dialog {
  backdrop: HTMLElement;
  modal: HTMLElement;
  open(): void;
  close(): void;
  isOpen(): boolean;
}

function createDialog(title: string, cls = ''): Dialog {
  const backdrop = el('div', `lui-modal-backdrop ${cls}`.trim());
  backdrop.style.display = 'none';
  const modal = el('div', 'lui-modal');
  backdrop.append(modal);
  const head = el('div', 'lui-modal-head');
  const close = btn('lui-btn lui-btn-icon', '', () => { backdrop.style.display = 'none'; });
  close.append(icon('close'));
  close.title = 'Close (Esc)';
  head.append(el('div', 'lui-modal-title', title), close);
  modal.append(head);
  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop) backdrop.style.display = 'none';
  });
  return {
    backdrop,
    modal,
    open() { backdrop.style.display = ''; },
    close() { backdrop.style.display = 'none'; },
    isOpen: () => backdrop.style.display !== 'none',
  };
}

function field(label: string, control: HTMLElement): HTMLElement {
  const row = el('div', 'lui-field');
  row.append(el('span', 'lui-field-label', label), control);
  return row;
}

function numberInput(value: number, min: number, max: number): HTMLInputElement {
  const inp = el('input', 'lui-input lui-input-mono');
  inp.type = 'number';
  inp.min = String(min);
  inp.max = String(max);
  inp.value = String(value);
  return inp;
}

function readNumber(inp: HTMLInputElement, def: number, min: number, max: number): number {
  const v = Number(inp.value);
  return clamp(Number.isFinite(v) && v !== 0 ? Math.round(v) : def, min, max);
}

// ---------------------------------------------------------------------------
// Selection toolbar
// ---------------------------------------------------------------------------

/** The grid owns the selection; the toolbar reads and rewrites it through this. */
export interface SelectionSource {
  ids(): string[];
  set(ids: string[]): void;
}

export interface SelectionToolbar {
  /** The bar itself, docked at the bottom of the grid. */
  el: HTMLElement;
  /** Backdrops for the toolbar's dialogs; mounted over the library view. */
  dialogsEl: HTMLElement;
  refresh(): void;
  /** True while one of the batch dialogs is open (Escape closes it). */
  handleEscape(): boolean;
  destroy(): void;
}

export function buildSelectionToolbar(
  hooks: UiHooks, sel: SelectionSource,
): SelectionToolbar {
  const lib = hooks.library;
  const root = el('div', 'lui-selbar');
  root.style.display = 'none';
  const dialogs = el('div', 'lui-seldialogs');

  const count = el('span', 'lui-selbar-count');
  const stars = createStars('lui-stars-selbar', (v) => {
    lib.rateMany(sel.ids(), v);
  });
  stars.el.title = 'Rate the whole selection';

  const flagBtn = (label: string, flag: Flag, title: string): HTMLButtonElement => {
    const b = btn('lui-btn lui-btn-small', label, () => lib.flagMany(sel.ids(), flag));
    b.title = title;
    return b;
  };

  const labels = el('div', 'lui-selbar-labels');
  for (let i = 0; i <= 5; i++) {
    const b = btn('lui-swatch', '', () => lib.labelMany(sel.ids(), i as ColorLabel));
    b.dataset.label = String(i);
    b.title = i === 0 ? 'Clear colour label' : `${LABEL_NAMES[i]} label`;
    if (i === 0) b.classList.add('lui-swatch-none');
    labels.append(b);
  }

  const copyBtn = btn('lui-btn lui-btn-small', 'Copy settings', () => {
    lib.copySettings();
    refresh();
  });
  copyBtn.title = 'Copy the develop state of the photo open in develop';

  const pasteDlg = buildPasteDialog(hooks, sel);
  const pasteBtn = btn('lui-btn lui-btn-small', 'Paste settings…', () => pasteDlg.open());

  const moveDlg = buildMoveDialog(hooks, sel, () => sel.set([]));
  const moveBtn = btn('lui-btn lui-btn-small', 'Move / copy…', () => moveDlg.open());

  const exportDlg = buildBatchExportDialog(hooks, sel);
  const exportBtn = btn('lui-btn lui-btn-small', 'Export…', () => exportDlg.open());

  const sheetDlg = buildContactSheetDialog(hooks, sel);
  const sheetBtn = btn('lui-btn lui-btn-small', 'Contact sheet…', () => sheetDlg.open());

  const removeBtn = btn('lui-btn lui-btn-small lui-btn-danger', 'Remove…', () => {
    root.classList.add('lui-selbar-confirm');
  });
  removeBtn.title = 'Remove the selection from this catalog';

  const clearBtn = btn('lui-btn lui-btn-icon lui-selbar-clear', '', () => sel.set([]));
  clearBtn.append(icon('close'));
  clearBtn.title = 'Clear the selection (Esc)';

  const sep = (): HTMLElement => el('span', 'lui-sep');
  root.append(
    count, sep(),
    stars.el,
    flagBtn('Pick', 'pick', 'Flag the selection as picks (P)'),
    flagBtn('Unflag', 'none', 'Clear flags on the selection (U)'),
    flagBtn('Reject', 'reject', 'Flag the selection as rejected (X)'),
    sep(), labels, sep(),
    copyBtn, pasteBtn, sep(),
    moveBtn, exportBtn, sheetBtn, sep(),
    removeBtn,
    el('span', 'lui-spacer'),
    clearBtn,
  );

  // Removal confirmation: the same promise the single-card confirm makes —
  // catalog records only, never a file on disk.
  const confirm = el('div', 'lui-selbar-confirmrow');
  const confirmMsg = el('div', 'lui-selbar-confirmmsg');
  const confirmGo = btn('lui-btn lui-btn-small lui-btn-danger', 'Remove', () => {
    const ids = sel.ids();
    root.classList.remove('lui-selbar-confirm');
    sel.set([]);
    void lib.removeMany(ids);
  });
  const confirmNo = btn('lui-btn lui-btn-small', 'Cancel', () => {
    root.classList.remove('lui-selbar-confirm');
  });
  confirm.append(confirmMsg, confirmGo, confirmNo);
  root.append(confirm);

  dialogs.append(
    pasteDlg.el, moveDlg.el, exportDlg.el, sheetDlg.el,
  );

  function refresh(): void {
    const ids = sel.ids();
    const n = ids.length;
    root.style.display = n > 1 ? '' : 'none';
    if (n <= 1) {
      root.classList.remove('lui-selbar-confirm');
      return;
    }
    count.textContent = `${n} selected`;
    confirmMsg.textContent =
      `Remove ${n} photos from this catalog? No file on disk is deleted.`;
    pasteBtn.disabled = !lib.hasCopiedSettings();
    pasteBtn.title = lib.hasCopiedSettings()
      ? `Paste the copied develop state onto ${n} photos`
      : 'Copy a develop state first';
    stars.set(0);
    pasteDlg.refresh();
    moveDlg.refresh();
    exportDlg.refresh();
    sheetDlg.refresh();
  }

  return {
    el: root,
    dialogsEl: dialogs,
    refresh,
    handleEscape() {
      for (const d of [pasteDlg, moveDlg, exportDlg, sheetDlg]) {
        if (d.isOpen()) { d.close(); return true; }
      }
      if (root.classList.contains('lui-selbar-confirm')) {
        root.classList.remove('lui-selbar-confirm');
        return true;
      }
      return false;
    },
    destroy() {
      root.remove();
      dialogs.remove();
    },
  };
}

// ---------------------------------------------------------------------------
// Paste-scope dialog
// ---------------------------------------------------------------------------

interface SubDialog {
  el: HTMLElement;
  open(): void;
  close(): void;
  isOpen(): boolean;
  refresh(): void;
}

function buildPasteDialog(hooks: UiHooks, sel: SelectionSource): SubDialog {
  const dlg = createDialog('Paste settings', 'lui-paste-backdrop');
  const lead = el('div', 'lui-modal-lead');
  dlg.modal.append(lead);

  const scope: PasteScope = { ...DEFAULT_PASTE_SCOPE };
  const checks = new Map<keyof PasteScope, Check>();
  for (const row of SCOPE_ROWS) {
    const c = createCheck(row.label, DEFAULT_PASTE_SCOPE[row.key], row.hint, (on) => {
      scope[row.key] = on;
    });
    c.el.classList.add(`lui-scope-${row.key}`);
    checks.set(row.key, c);
    dlg.modal.append(c.el);
  }

  const note = el('div', 'lui-modal-note',
    'Geometry stays off unless you ask for it: a crop belongs to one frame.');
  dlg.modal.append(note);

  const actions = el('div', 'lui-modal-actions');
  const go = btn('lui-btn lui-btn-accent', 'Paste', () => {
    const ids = sel.ids();
    dlg.close();
    void hooks.library.pasteSettings(ids, { ...scope });
  });
  actions.append(btn('lui-btn', 'Cancel', () => dlg.close()), go);
  dlg.modal.append(actions);

  return {
    el: dlg.backdrop,
    open() {
      // Reopen at the safe default rather than remembering a risky choice.
      for (const row of SCOPE_ROWS) {
        scope[row.key] = DEFAULT_PASTE_SCOPE[row.key];
        checks.get(row.key)?.set(DEFAULT_PASTE_SCOPE[row.key]);
      }
      dlg.open();
      refresh();
    },
    close: dlg.close,
    isOpen: dlg.isOpen,
    refresh,
  };

  function refresh(): void {
    const n = sel.ids().length;
    lead.textContent = `Apply the copied develop state to ${n} photos.`;
  }
}

// ---------------------------------------------------------------------------
// Move / copy to another catalog
// ---------------------------------------------------------------------------

function buildMoveDialog(
  hooks: UiHooks, sel: SelectionSource, onDone: () => void,
): SubDialog {
  const lib = hooks.library;
  const dlg = createDialog('Move or copy to catalog', 'lui-move-backdrop');
  const lead = el('div', 'lui-modal-lead');
  dlg.modal.append(lead);

  const select = el('select', 'lui-select lui-move-target');
  dlg.modal.append(field('Catalog', select));

  const note = el('div', 'lui-modal-note',
    'Copies share the source file: a copy costs no extra disk space.');
  dlg.modal.append(note);

  const actions = el('div', 'lui-modal-actions');
  const run = (copy: boolean): void => {
    const to = select.value;
    if (!to) return;
    const ids = sel.ids();
    dlg.close();
    void lib.movePhotos(ids, to, copy).then(() => { if (!copy) onDone(); });
  };
  const copyBtn = btn('lui-btn', 'Copy', () => run(true));
  const moveBtn = btn('lui-btn lui-btn-accent', 'Move', () => run(false));
  actions.append(btn('lui-btn', 'Cancel', () => dlg.close()), copyBtn, moveBtn);
  dlg.modal.append(actions);

  function refresh(): void {
    const n = sel.ids().length;
    lead.textContent = `${n} photos selected.`;
    const active = lib.activeCatalogId();
    const targets = lib.catalogs().filter((c: Catalog) => c.id !== active);
    const keep = select.value;
    select.textContent = '';
    for (const c of targets) {
      const o = el('option', undefined, `${c.name} (${c.photoCount})`);
      o.value = c.id;
      select.append(o);
    }
    // A rebuilt <select> selects its first option; keep the previous choice
    // when it is still a target so a reopen does not silently retarget.
    select.value = targets.some((c) => c.id === keep) ? keep
      : targets.length > 0 ? targets[0].id : '';
    const none = targets.length === 0;
    copyBtn.disabled = none;
    moveBtn.disabled = none;
    note.textContent = none
      ? 'This is the only catalog. Create another one to move photos into it.'
      : 'Copies share the source file: a copy costs no extra disk space.';
  }

  return {
    el: dlg.backdrop,
    open() { refresh(); dlg.open(); },
    close: dlg.close,
    isOpen: dlg.isOpen,
    refresh,
  };
}

// ---------------------------------------------------------------------------
// Batch export
// ---------------------------------------------------------------------------

const TOKEN_HINT = '{name} {n} {stock} {date}';

function buildBatchExportDialog(hooks: UiHooks, sel: SelectionSource): SubDialog {
  const dlg = createDialog('Export selection', 'lui-batch-backdrop');
  const lead = el('div', 'lui-modal-lead');
  dlg.modal.append(lead);

  const format = el('select', 'lui-select lui-batch-format');
  for (const [v, label] of [
    ['jpeg', 'JPEG'], ['png8', 'PNG-8'], ['png16', 'PNG-16'], ['tiff16', 'TIFF-16'],
  ] as [ExportOptions['format'], string][]) {
    const o = el('option', undefined, label);
    o.value = v;
    format.append(o);
  }
  format.value = 'jpeg';
  dlg.modal.append(field('Format', format));

  const quality = numberInput(92, 1, 100);
  quality.classList.add('lui-batch-quality');
  const qualityRow = field('JPEG quality', quality);
  qualityRow.classList.add('lui-batch-qrow');
  dlg.modal.append(qualityRow);
  format.addEventListener('change', () => {
    qualityRow.style.display = format.value === 'jpeg' ? '' : 'none';
  });

  const size = el('select', 'lui-select lui-batch-size');
  for (const [v, label] of [
    ['0', 'Full resolution'], ['4096', '4096 px'], ['2048', '2048 px'], ['1024', '1024 px'],
  ]) {
    const o = el('option', undefined, label);
    o.value = v;
    size.append(o);
  }
  size.value = '0';
  dlg.modal.append(field('Long edge', size));

  const nameInput = el('input', 'lui-input lui-input-mono lui-batch-name');
  nameInput.type = 'text';
  nameInput.spellcheck = false;
  nameInput.value = '{name}';
  dlg.modal.append(field('Filename', nameInput));
  dlg.modal.append(el('div', 'lui-modal-note', `Tokens: ${TOKEN_HINT}`));

  const prog = createProgress();
  dlg.modal.append(prog.el);

  const actions = el('div', 'lui-modal-actions');
  const closeBtn = btn('lui-btn', 'Close', () => dlg.close());
  // A batch of a few hundred frames runs for minutes; it has to be stoppable.
  // The abort is honoured between photographs, so the exports already written
  // are kept and nothing is left half-encoded.
  const stopBtn = btn('lui-btn lui-btn-danger', 'Stop', () => {
    aborter?.abort();
    stopBtn.disabled = true;
  });
  stopBtn.style.display = 'none';
  const go = btn('lui-btn lui-btn-accent', 'Export', () => run());
  actions.append(closeBtn, stopBtn, go);
  dlg.modal.append(actions);

  let running = false;
  let aborter: AbortController | null = null;

  function options(): ExportOptions {
    const maxDim = Number(size.value) || 0;
    return {
      format: format.value as ExportOptions['format'],
      quality: readNumber(quality, 92, 1, 100),
      maxDim: maxDim === 0 ? null : maxDim,
      border: null,
      filenameBase: nameInput.value.trim() || '{name}',
    };
  }

  function run(): void {
    if (running) return;
    const ids = sel.ids();
    running = true;
    go.disabled = true;
    closeBtn.disabled = true;
    stopBtn.disabled = false;
    stopBtn.style.display = '';
    aborter = typeof AbortController === 'function' ? new AbortController() : null;
    let done = 0;
    prog.step(0, ids.length, `Exporting 0 of ${ids.length}…`);
    void hooks.library.batchExport(ids, options(), (d, total) => {
      done = d;
      prog.step(d, total, `Exporting ${d} of ${total}…`);
    }, aborter?.signal).then(() => {
      prog.finish(aborter?.signal.aborted
        ? `Stopped after ${done} of ${ids.length}. The photographs already exported were kept.`
        : `Exported ${ids.length} photo${ids.length === 1 ? '' : 's'}.`);
    }).catch((err: unknown) => {
      if (aborter?.signal.aborted) {
        prog.finish(`Stopped after ${done} of ${ids.length}. `
          + 'The photographs already exported were kept.');
        return;
      }
      prog.fail(`Export failed: ${errText(err)}`);
    }).finally(() => {
      running = false;
      go.disabled = false;
      closeBtn.disabled = false;
      stopBtn.style.display = 'none';
      aborter = null;
    });
  }

  function refresh(): void {
    const n = sel.ids().length;
    lead.textContent = `${n} photos, exported one after another.`;
    qualityRow.style.display = format.value === 'jpeg' ? '' : 'none';
  }

  return {
    el: dlg.backdrop,
    open() { prog.hide(); refresh(); dlg.open(); },
    close: dlg.close,
    isOpen: dlg.isOpen,
    refresh,
  };
}

// ---------------------------------------------------------------------------
// Contact sheet
// ---------------------------------------------------------------------------

function buildContactSheetDialog(hooks: UiHooks, sel: SelectionSource): SubDialog {
  const dlg = createDialog('Contact sheet', 'lui-sheet-backdrop');
  const lead = el('div', 'lui-modal-lead');
  dlg.modal.append(lead);

  const cols = numberInput(DEFAULT_CONTACT_SHEET.columns, 1, 12);
  cols.classList.add('lui-sheet-cols');
  const rows = numberInput(DEFAULT_CONTACT_SHEET.rows, 1, 12);
  rows.classList.add('lui-sheet-rows');
  const grid = el('div', 'lui-sheet-grid');
  grid.append(cols, el('span', 'lui-sheet-x', '×'), rows);
  dlg.modal.append(field('Grid', grid));

  const sheetSize = el('select', 'lui-select lui-sheet-size');
  for (const [v, label] of [
    ['2000', '2000 px'], ['3000', '3000 px'], ['4000', '4000 px'], ['6000', '6000 px'],
  ]) {
    const o = el('option', undefined, label);
    o.value = v;
    sheetSize.append(o);
  }
  sheetSize.value = String(DEFAULT_CONTACT_SHEET.sheetLongEdge);
  dlg.modal.append(field('Sheet long edge', sheetSize));

  const names = createCheck('Filenames under each frame',
    DEFAULT_CONTACT_SHEET.showFilenames);
  names.el.classList.add('lui-sheet-names');
  const frames = createCheck('Frame numbers',
    DEFAULT_CONTACT_SHEET.showFrameNumbers, 'Numbered like a proof sheet from the roll');
  frames.el.classList.add('lui-sheet-frames');
  const captions = el('div', 'lui-check-group');
  captions.append(names.el, frames.el);
  dlg.modal.append(field('Captions', captions));

  const bg = el('input', 'lui-input lui-input-mono lui-sheet-bg');
  bg.type = 'text';
  bg.maxLength = 7;
  bg.spellcheck = false;
  bg.value = DEFAULT_CONTACT_SHEET.background;
  bg.addEventListener('input', () => {
    bg.classList.toggle('lui-invalid', !HEX_RE.test(bg.value.trim()));
  });
  dlg.modal.append(field('Background', bg));

  const format = el('select', 'lui-select lui-sheet-format');
  for (const [v, label] of [['jpeg', 'JPEG'], ['png8', 'PNG-8']]) {
    const o = el('option', undefined, label);
    o.value = v;
    format.append(o);
  }
  format.value = DEFAULT_CONTACT_SHEET.format;
  dlg.modal.append(field('Format', format));

  const nameInput = el('input', 'lui-input lui-input-mono lui-sheet-name');
  nameInput.type = 'text';
  nameInput.spellcheck = false;
  nameInput.value = DEFAULT_CONTACT_SHEET.filenameBase;
  dlg.modal.append(field('Filename', nameInput));

  const prog = createProgress();
  dlg.modal.append(prog.el);

  const actions = el('div', 'lui-modal-actions');
  const go = btn('lui-btn lui-btn-accent', 'Render sheet', () => run());
  actions.append(btn('lui-btn', 'Cancel', () => dlg.close()), go);
  dlg.modal.append(actions);

  cols.addEventListener('input', () => refresh());
  rows.addEventListener('input', () => refresh());

  /** Read the form into the frozen ContactSheetOptions shape. */
  function options(): ContactSheetOptions {
    const hex = bg.value.trim();
    return {
      columns: readNumber(cols, DEFAULT_CONTACT_SHEET.columns, 1, 12),
      rows: readNumber(rows, DEFAULT_CONTACT_SHEET.rows, 1, 12),
      sheetLongEdge: Number(sheetSize.value) || DEFAULT_CONTACT_SHEET.sheetLongEdge,
      showFilenames: names.get(),
      showFrameNumbers: frames.get(),
      background: HEX_RE.test(hex) ? hex : DEFAULT_CONTACT_SHEET.background,
      format: format.value as ContactSheetOptions['format'],
      filenameBase: nameInput.value.trim() || DEFAULT_CONTACT_SHEET.filenameBase,
    };
  }

  function run(): void {
    const ids = sel.ids();
    const opts = options();
    prog.busy(`Rendering ${sheetCount(ids.length, opts.columns, opts.rows)} sheet…`);
    go.disabled = true;
    void hooks.library.contactSheet(ids, opts).then(() => {
      prog.finish('Contact sheet rendered.');
    }).catch((err: unknown) => {
      prog.fail(`Contact sheet failed: ${errText(err)}`);
    }).finally(() => { go.disabled = false; });
  }

  function refresh(): void {
    const n = sel.ids().length;
    const c = readNumber(cols, DEFAULT_CONTACT_SHEET.columns, 1, 12);
    const r = readNumber(rows, DEFAULT_CONTACT_SHEET.rows, 1, 12);
    const sheets = sheetCount(n, c, r);
    lead.textContent =
      `${n} photos on ${sheets} sheet${sheets === 1 ? '' : 's'} of ${c * r} frames.`;
  }

  return {
    el: dlg.backdrop,
    open() { prog.hide(); refresh(); dlg.open(); },
    close: dlg.close,
    isOpen: dlg.isOpen,
    refresh,
  };
}

/** Message text of a rejected promise, without leaking an object into the UI. */
export function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : 'unknown error';
}
