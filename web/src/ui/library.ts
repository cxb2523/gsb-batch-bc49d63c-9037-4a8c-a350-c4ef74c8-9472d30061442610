// Library view (contract section 11, docs/catalog.md sections 5-7): grid
// browse, cull and batch work over hooks.library.
//
// Pure view: reads the catalog snapshot via hooks.library.list() and mutates
// only through the LibraryHooks methods. Cards reconcile by photo id so a
// rating/flag/label change patches the affected card instead of rebuilding
// the grid.
//
// Selection lives here (the arithmetic is ui/selection.ts) and is mirrored
// into hooks.library.setSelection on every change, so the selection toolbar,
// the keyboard and any other surface read one truth. Keyboard rating and
// flagging act on the whole selection when there is more than one photo in it.
//
// ---------------------------------------------------------------------------
// Virtualization (v0.7)
// ---------------------------------------------------------------------------
// The catalog is designed for ten thousand photographs (contract section 11:
// "list() runs it ten thousand times inside a 50 ms budget"), so the grid may
// not hold one card and one blob URL per listed photograph. Above
// VIRTUAL_MIN entries it renders only the rows the scroller shows plus
// OVERSCAN_ROWS either side, recycles the card elements through a pool, and
// revokes a card's object URL the moment it leaves the window.
//
// The scrollbar stays honest because two spacer elements — siblings of the
// grid inside the scroller, so `grid.children` remains "the cards and nothing
// else" — carry the height of the rows above and below the rendered window.
// That needs ONE row pitch for the whole list, which the grid does not have by
// default (a card with a keyword row is taller than one without, and CSS grid
// sizes each row to its tallest card). So while virtualizing, the grid is
// given an explicit `grid-auto-rows` equal to the tallest card measured in the
// window; it only ever grows within one grid width, so a keyword row scrolling
// into view can never be clipped. Below VIRTUAL_MIN nothing is set and the
// grid lays out exactly as it did before: a small catalog pays nothing for a
// large one's machinery.
import '../styles/library.css';
import type {
  ColorLabel, Flag, LibraryFilter, PhotoEntry, Rating, SortKey, UiHooks,
} from '../types';
import { btn, el } from './dom';
import { createSelect } from './components';
import {
  LABEL_NAMES, type SelectionState, buildSelectionToolbar, createStars,
  errText, pruneSelection, selectAll, selectionOnClick, selectionOnMove,
} from './selection';

const RAW_ACCEPT = '.cr2,.cr3,.nef,.arw,.raf,.dng';
const SUPPORTED_LINE = 'Supported formats: CR2, CR3, NEF, ARW, RAF, DNG (incl. Apple ProRAW)';
const SEARCH_DEBOUNCE_MS = 200;
const MAX_KEYWORD_CHIPS = 3;

/** Below this many photographs the grid renders every card, as it always did. */
export const VIRTUAL_MIN = 120;
/** Rows rendered above and below the viewport so a fast scroll stays covered. */
export const OVERSCAN_ROWS = 2;
/** Recycled cards kept for reuse; beyond this a released card is dropped. */
const POOL_MAX = 48;
/** Used for the first virtual layout, before a card has been measured. */
const FALLBACK_ROW_H = 236;
/** Used when the scroller has no height yet (the library view is hidden). */
const FALLBACK_VIEWPORT_H = 900;
const FALLBACK_COLUMNS = 4;
const FALLBACK_GAP = 14;

const CAMERA_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" '
  + 'stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">'
  + '<path d="M3.5 8.5h3.2l1.9-2.6h6.8l1.9 2.6h3.2a1 1 0 0 1 1 1v8.6a1 1 0 0 1-1 1h-17'
  + 'a1 1 0 0 1-1-1V9.5a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.6" r="3.4"/></svg>';

// ---------------------------------------------------------------------------
// Shared helpers (also used by the filmstrip)
// ---------------------------------------------------------------------------

/** True when a PhotoEntry change is visible in a card and needs a patch. */
export function entryChanged(a: PhotoEntry, b: PhotoEntry): boolean {
  return a !== b && (
    a.name !== b.name || a.capturedAt !== b.capturedAt
    || a.rating !== b.rating || a.flag !== b.flag
    || a.width !== b.width || a.height !== b.height || a.meta !== b.meta
    || a.colorLabel !== b.colorLabel || a.offline !== b.offline
    || a.variantOf !== b.variantOf || a.keywords !== b.keywords
  );
}

function fmtDate(ms: number | null): string {
  if (ms === null) return '';
  return new Date(ms).toLocaleDateString(undefined,
    { year: 'numeric', month: 'short', day: 'numeric' });
}

function captionOf(e: PhotoEntry): string {
  const parts: string[] = [];
  if (e.meta) {
    const cam = e.meta.camera_model || e.meta.camera_make;
    if (cam) parts.push(cam);
  }
  if (e.width > 0 && e.height > 0) parts.push(`${e.width}×${e.height}`);
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Virtual-window arithmetic (pure, so the selftest can assert on it directly)
// ---------------------------------------------------------------------------

export interface GridGeometry {
  /** Height of the scrolling viewport in CSS pixels. */
  viewportH: number;
  /** Cards per row. */
  columns: number;
  /** Height of one grid row in CSS pixels, gap excluded. */
  rowH: number;
  /** Grid row gap in CSS pixels. */
  gap: number;
}

export interface GridWindow {
  /** Index of the first rendered entry in the filtered list. */
  first: number;
  /** Number of rendered entries. */
  count: number;
  /** Rows entirely above the window; their height is the top spacer. */
  rowsAbove: number;
  /** Rows entirely below the window; their height is the bottom spacer. */
  rowsBelow: number;
  /** Total rows the whole list occupies. */
  rows: number;
  columns: number;
  rowH: number;
  /** False when the whole list is rendered (a small catalog). */
  virtual: boolean;
}

/**
 * Which entries the scroller can show, in whole rows. Always covers the
 * viewport plus `OVERSCAN_ROWS` either side, and always starts on a row
 * boundary so column alignment is exactly the unvirtualized grid's.
 */
export function windowFor(
  total: number, scrollTop: number, g: GridGeometry, virtual: boolean,
): GridWindow {
  const columns = Math.max(1, Math.floor(g.columns) || 1);
  const rowH = Math.max(1, g.rowH);
  const rows = Math.max(0, Math.ceil(total / columns));
  if (!virtual || total === 0) {
    return {
      first: 0, count: total, rowsAbove: 0, rowsBelow: 0,
      rows, columns, rowH, virtual: false,
    };
  }
  const pitch = rowH + Math.max(0, g.gap);
  const viewportH = g.viewportH > 0 ? g.viewportH : FALLBACK_VIEWPORT_H;
  const top = Math.max(0, scrollTop);
  let firstRow = Math.floor(top / pitch) - OVERSCAN_ROWS;
  if (firstRow > rows - 1) firstRow = rows - 1;
  if (firstRow < 0) firstRow = 0;
  let lastRow = Math.ceil((top + viewportH) / pitch) - 1 + OVERSCAN_ROWS;
  if (lastRow > rows - 1) lastRow = rows - 1;
  if (lastRow < firstRow) lastRow = firstRow;
  const first = firstRow * columns;
  return {
    first,
    count: Math.min(total - first, (lastRow - firstRow + 1) * columns),
    rowsAbove: firstRow,
    rowsBelow: rows - 1 - lastRow,
    rows,
    columns,
    rowH,
    virtual: true,
  };
}

// ---------------------------------------------------------------------------
// Library view
// ---------------------------------------------------------------------------

interface Card {
  root: HTMLElement;
  /** The photograph this card currently shows; null while it sits in the pool. */
  entry: PhotoEntry | null;
  url: string | null;
  /** Bumped on every rebind/release so a late thumbnail cannot land elsewhere. */
  seq: number;
  bind(e: PhotoEntry): void;
  update(e: PhotoEntry): void;
  /** Detach, revoke the object URL, keep the element for the next photograph. */
  release(): void;
  dispose(): void;
}

const FLAG_SEGMENTS: { label: string; flags: Flag[] | null }[] = [
  { label: 'All', flags: null },
  { label: 'Picks', flags: ['pick'] },
  { label: 'Unflagged', flags: ['none'] },
  { label: 'Rejected', flags: ['reject'] },
];

function segIndexOf(f: LibraryFilter): number {
  if (f.flags === null) return 0;
  if (f.flags.length === 1) {
    if (f.flags[0] === 'pick') return 1;
    if (f.flags[0] === 'none') return 2;
    if (f.flags[0] === 'reject') return 3;
  }
  return -1; // custom combination set elsewhere: no segment highlighted
}

/** Label filter toggle: adds or removes one label, empty set means "all". */
export function toggleLabel(
  current: ColorLabel[] | null, label: ColorLabel,
): ColorLabel[] | null {
  const set = current ?? [];
  const next = set.includes(label)
    ? set.filter((l) => l !== label)
    : [...set, label].sort((a, b) => a - b);
  return next.length === 0 ? null : next;
}

/** True when any filter constrains the list (drives the empty-state variant). */
export function filterActive(f: LibraryFilter): boolean {
  return f.minRating > 0 || f.flags !== null || f.text !== ''
    || (f.labels !== null && f.labels.length > 0)
    || f.hasEdits || f.variantsOnly || f.offlineOnly;
}

export interface LibraryViewOpts {
  /**
   * Grid geometry, injected instead of measured. The selftest drives the
   * virtualization from node, where no element has a layout; the shipped app
   * never passes this and measures the real scroller.
   */
  geometry?: () => GridGeometry | null;
}

export interface LibraryView {
  refresh(): void;
  destroy(): void;
  /** Re-run the window computation (after a programmatic scroll, say). */
  relayout(): void;
  /** What the grid is currently rendering — introspection for harnesses. */
  gridWindow(): GridWindow;
}

export function buildLibraryView(
  mount: HTMLElement, hooks: UiHooks, opts?: LibraryViewOpts,
): LibraryView {
  const lib = hooks.library;
  const root = el('div', 'lui-library');

  /** Cards bound to a photograph and attached to the grid, keyed by photo id. */
  const cards = new Map<string, Card>();
  /** Released cards kept for the next photograph that scrolls in. */
  const pool: Card[] = [];
  let order: string[] = [];
  let entryById = new Map<string, PhotoEntry>();
  const initial = lib.selection();
  let sel: SelectionState = {
    ids: [...initial],
    anchor: initial.length ? initial[0] : null,
    lead: initial.length ? initial[initial.length - 1] : null,
  };
  // Membership is asked once per rendered card per layout, and a layout runs
  // per scrolled frame; a select-all over ten thousand photographs must not
  // rebuild its set sixty times a second.
  let selSet = new Set(sel.ids);
  let destroyed = false;

  // Virtual-window state, all of it derived in layout().
  let win: GridWindow = {
    first: 0, count: 0, rowsAbove: 0, rowsBelow: 0,
    rows: 0, columns: 1, rowH: FALLBACK_ROW_H, virtual: false,
  };
  let geom: GridGeometry = {
    viewportH: 0, columns: FALLBACK_COLUMNS, rowH: FALLBACK_ROW_H, gap: FALLBACK_GAP,
  };
  /** True once the geometry came from a real measurement (or an injection). */
  let geometryKnown = false;
  /** Tallest card measured in the window; the grid's row height while virtual. */
  let measuredRowH = 0;
  /** A resize or a list change may make the rows shorter; a scroll may not. */
  let allowShrink = true;

  // -- toolbar -------------------------------------------------------------

  const bar = el('div', 'lui-lib-bar');

  const fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = RAW_ACCEPT;
  fileInput.multiple = true;
  fileInput.style.display = 'none';
  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length) void lib.importFiles(fileInput.files);
    fileInput.value = '';
  });

  const addFilesBtn = btn('lui-btn', 'Add files', () => fileInput.click());
  const addDirBtn = btn('lui-btn', 'Add folder', () => { void lib.importDirectory(); });

  const sortSel = createSelect<SortKey>({
    label: 'Sort',
    options: [
      { value: 'addedAt', label: 'Date added' },
      { value: 'capturedAt', label: 'Capture date' },
      { value: 'name', label: 'Filename' },
      { value: 'rating', label: 'Rating' },
      { value: 'camera', label: 'Camera' },
    ],
    onChange: (v) => { lib.setSort(v, lib.sort().desc); refresh(); },
  });
  const dirBtn = btn('lui-btn lui-btn-icon lui-lib-dir', '↓', () => {
    const s = lib.sort();
    lib.setSort(s.key, !s.desc);
    refresh();
  });
  dirBtn.title = 'Toggle sort direction';

  const filterStars = createStars('lui-stars-filter', (v) => {
    lib.setFilter({ minRating: v });
    refresh();
  });
  filterStars.el.title = 'Minimum rating';

  const seg = el('div', 'lui-seg');
  const segBtns = FLAG_SEGMENTS.map((s) => btn('lui-seg-btn', s.label, () => {
    lib.setFilter({ flags: s.flags });
    refresh();
  }));
  seg.append(...segBtns);

  // Colour labels: the five Capture One labels plus "unlabelled", as filter
  // toggles. Clicking an active swatch removes it; none active means "all".
  const labelBar = el('div', 'lui-lib-labels');
  const labelBtns: HTMLButtonElement[] = [];
  for (let i = 0; i <= 5; i++) {
    const b = btn('lui-swatch', '', () => {
      lib.setFilter({ labels: toggleLabel(lib.filter().labels, i as ColorLabel) });
      refresh();
    });
    b.dataset.label = String(i);
    b.title = i === 0 ? 'Unlabelled only' : `${LABEL_NAMES[i]} label`;
    if (i === 0) b.classList.add('lui-swatch-none');
    labelBtns.push(b);
    labelBar.append(b);
  }

  // Facets that are either on or off; each is one boolean on LibraryFilter.
  const facets: { key: 'hasEdits' | 'variantsOnly' | 'offlineOnly'; label: string; title: string }[] = [
    { key: 'hasEdits', label: 'Edited', title: 'Only photos with a develop state' },
    { key: 'variantsOnly', label: 'Variants', title: 'Only virtual copies' },
    { key: 'offlineOnly', label: 'Offline', title: 'Only photos whose source file is missing' },
  ];
  const facetBar = el('div', 'lui-lib-facets');
  const facetBtns = facets.map((f) => {
    const b = btn('lui-chip', f.label, () => {
      lib.setFilter({ [f.key]: !lib.filter()[f.key] } as Partial<LibraryFilter>);
      refresh();
    });
    b.title = f.title;
    b.dataset.facet = f.key;
    facetBar.append(b);
    return b;
  });

  const search = el('input', 'lui-input lui-lib-search');
  search.type = 'text';
  search.placeholder = 'Search name, camera or keyword';
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  search.addEventListener('input', () => {
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      lib.setFilter({ text: search.value.trim() });
      refresh();
    }, SEARCH_DEBOUNCE_MS);
  });

  const countEl = el('span', 'lui-lib-count');
  const selCountEl = el('span', 'lui-lib-selcount');
  selCountEl.style.display = 'none';

  // The two readouts travel together so they stay right-aligned even when the
  // bar wraps to a second row on a narrow window.
  const counts = el('div', 'lui-lib-counts');
  counts.append(selCountEl, countEl);

  bar.append(
    addFilesBtn, addDirBtn, fileInput,
    el('span', 'lui-sep'),
    sortSel.el, dirBtn,
    el('span', 'lui-sep'),
    filterStars.el, seg, labelBar, facetBar, search,
    counts,
  );

  // Relink and other one-shot results report here rather than in a toast, so
  // the message stays readable while the photographer acts on it.
  const status = el('div', 'lui-lib-status');
  status.style.display = 'none';
  const statusMsg = el('span', 'lui-lib-statusmsg');
  const statusClose = btn('lui-btn lui-btn-small lui-lib-statusx', 'Dismiss',
    () => setStatus(null));
  status.append(statusMsg, statusClose);

  function setStatus(msg: string | null): void {
    statusMsg.textContent = msg ?? '';
    status.style.display = msg === null ? 'none' : '';
  }

  // -- grid + empty states -------------------------------------------------

  const scroller = el('div', 'lui-lib-scroll');
  const grid = el('div', 'lui-lib-grid');
  // Stand-ins for the rows outside the rendered window. They are siblings of
  // the grid, not children, so the grid holds cards and nothing else.
  const topSpacer = el('div', 'lui-lib-vspace');
  const botSpacer = el('div', 'lui-lib-vspace');

  const empty = el('div', 'lui-lib-empty');
  const emptyImport = el('div', 'lui-lib-empty-panel');
  // The safelight lamp anchors both first-run screens (develop and library).
  emptyImport.append(
    el('div', 'lui-empty-lamp'),
    el('div', 'lui-lib-empty-title', 'Your library is empty'),
    el('div', 'lui-lib-empty-sub',
      'Add RAW files or a whole folder to start browsing and culling. '
      + 'Files stay where they are; the catalog only references them.'),
  );
  const emptyActions = el('div', 'lui-lib-empty-actions');
  emptyActions.append(
    btn('lui-btn lui-btn-accent', 'Add files', () => fileInput.click()),
    btn('lui-btn', 'Add folder', () => { void lib.importDirectory(); }),
  );
  emptyImport.append(emptyActions, el('div', 'lui-lib-empty-formats', SUPPORTED_LINE));

  const emptyFilter = el('div', 'lui-lib-empty-panel');
  emptyFilter.append(
    el('div', 'lui-lib-empty-title', 'No photos match the current filter'),
    el('div', 'lui-lib-empty-sub', 'Loosen the rating, flag, label or search filters to see more.'),
  );
  const emptyClear = el('div', 'lui-lib-empty-actions');
  emptyClear.append(btn('lui-btn', 'Clear filters', () => {
    lib.setFilter({
      minRating: 0, flags: null, text: '', labels: null,
      hasEdits: false, variantsOnly: false, offlineOnly: false,
    });
    refresh();
  }));
  emptyFilter.append(emptyClear);

  empty.append(emptyImport, emptyFilter);
  scroller.append(topSpacer, grid, botSpacer, empty);

  // -- selection toolbar ----------------------------------------------------

  const toolbar = buildSelectionToolbar(hooks, {
    ids: () => sel.ids,
    set: (ids) => {
      const lead = ids.length ? ids[ids.length - 1] : null;
      commit({ ids: [...ids], anchor: ids.length ? ids[0] : null, lead });
    },
  });

  root.append(bar, status, scroller, toolbar.el, toolbar.dialogsEl);

  // -- cards ---------------------------------------------------------------

  function createCard(): Card {
    const cardEl = el('div', 'lui-card');

    const thumbBox = el('div', 'lui-card-thumb');
    const skeleton = el('div', 'lui-card-skeleton');
    const img = el('img', 'lui-card-img');
    img.alt = '';
    img.draggable = false;
    img.style.display = 'none';
    const ph = el('div', 'lui-card-ph');
    ph.innerHTML = CAMERA_SVG;
    ph.style.display = 'none';
    const pickBadge = el('span', 'lui-flag-badge lui-flag-pick', '✓');
    pickBadge.title = 'Pick';
    const rejBadge = el('span', 'lui-flag-badge lui-flag-reject', '✕');
    rejBadge.title = 'Rejected';
    const variantBadge = el('span', 'lui-card-variant', 'Variant');
    variantBadge.title = 'A virtual copy: a second develop state over the same file';
    variantBadge.style.display = 'none';
    // Offline: the source file did not open at the last attempt. The catalog
    // still holds the edits and the thumbnail, so the fix is a relink, not a
    // re-import — and the card says so instead of failing silently.
    const offlineBadge = el('span', 'lui-card-offline', 'Offline');
    offlineBadge.title = 'The source file was not found at its last known location';
    offlineBadge.style.display = 'none';
    const relinkBtn = btn('lui-btn lui-btn-small lui-card-relink', 'Relink…', (e) => {
      e.stopPropagation();
      relinkCatalog();
    });
    relinkBtn.title = 'Point this catalog at the folder the files moved to';
    relinkBtn.style.display = 'none';
    const more = btn('lui-card-more', '⋯', (e) => {
      e.stopPropagation();
      const id = card.entry?.id;
      if (id === undefined) return;
      commit(selectionOnClick(order, sel, id, {}));
      setConfirm(true);
    });
    more.title = 'Remove from catalog';
    thumbBox.append(skeleton, img, ph, pickBadge, rejBadge, variantBadge,
      offlineBadge, relinkBtn, more);

    const nameRow = el('div', 'lui-card-name');
    const labelDot = el('span', 'lui-card-label');
    labelDot.style.display = 'none';
    const nameEl = el('span', 'lui-card-file');
    const dateEl = el('span', 'lui-card-date');
    nameRow.append(labelDot, nameEl, dateEl);

    const foot = el('div', 'lui-card-foot');
    const stars = createStars('lui-stars-card', (v) => {
      const id = card.entry?.id;
      if (id !== undefined) lib.rate(id, v);
    });
    const capEl = el('div', 'lui-card-cap');
    foot.append(stars.el, capEl);

    const kwRow = el('div', 'lui-card-keywords');
    kwRow.style.display = 'none';

    // Inline remove confirmation. Removal never touches source files and the
    // confirm text says so explicitly.
    const confirm = el('div', 'lui-card-confirm');
    confirm.append(el('div', 'lui-card-confirm-msg',
      'Remove from catalog? The file on disk is not deleted.'));
    const confirmRow = el('div', 'lui-card-confirm-actions');
    confirmRow.append(
      btn('lui-btn lui-btn-small lui-btn-danger', 'Remove', (e) => {
        e.stopPropagation();
        const id = card.entry?.id;
        if (id !== undefined) void lib.removeFromCatalog(id);
      }),
      btn('lui-btn lui-btn-small', 'Cancel', (e) => {
        e.stopPropagation();
        setConfirm(false);
      }),
    );
    confirm.append(confirmRow);

    function setConfirm(on: boolean): void {
      cardEl.classList.toggle('lui-confirm-open', on);
    }

    cardEl.append(thumbBox, nameRow, foot, kwRow, confirm);
    cardEl.addEventListener('click', (e) => {
      const id = card.entry?.id;
      if (id === undefined) return;
      commit(selectionOnClick(order, sel, id, {
        shift: e.shiftKey,
        toggle: e.metaKey || e.ctrlKey,
      }));
    });
    cardEl.addEventListener('dblclick', () => {
      const id = card.entry?.id;
      if (id !== undefined) void lib.openPhoto(id);
    });
    cardEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const id = card.entry?.id;
      if (id === undefined) return;
      commit(selectionOnClick(order, sel, id, {}));
      setConfirm(true);
    });

    // Thumbnails are generated asynchronously after import, so a card is
    // normally created before its thumbnail exists. loadThumb() is therefore
    // retried from update() until one arrives; `pending` keeps concurrent
    // catalog-change notifications from issuing duplicate fetches, and `seq`
    // makes a fetch that resolves after the card was recycled revoke its URL
    // instead of showing another photograph's thumbnail.
    let pending = false;
    function loadThumb(): void {
      const e = card.entry;
      if (e === null || destroyed || card.url || pending) return;
      const seq = card.seq;
      pending = true;
      void lib.thumbnailUrl(e.id).then((u) => {
        pending = false;
        if (destroyed || seq !== card.seq) {
          if (u) URL.revokeObjectURL(u);
          return;
        }
        if (u) {
          skeleton.style.display = 'none';
          card.url = u;
          img.src = u;
          img.style.display = '';
          ph.style.display = 'none';
        } else {
          // No thumbnail yet: keep the skeleton up while an import is still
          // working, and fall back to the placeholder once it has settled.
          skeleton.style.display = 'none';
          ph.style.display = '';
        }
      }).catch(() => {
        pending = false;
        if (!destroyed && seq === card.seq) {
          skeleton.style.display = 'none';
          ph.style.display = '';
        }
      });
    }

    /** Back to the state a freshly created card is in, minus the DOM build. */
    function resetVisuals(): void {
      card.seq += 1;
      pending = false;
      if (card.url) {
        URL.revokeObjectURL(card.url);
        card.url = null;
      }
      img.removeAttribute('src');
      img.style.display = 'none';
      ph.style.display = 'none';
      skeleton.style.display = '';
      setConfirm(false);
      cardEl.classList.remove('lui-selected', 'lui-lead');
    }

    const card: Card = {
      root: cardEl,
      entry: null,
      url: null,
      seq: 0,
      bind(e2) {
        if (card.entry !== null && card.entry.id === e2.id) {
          card.update(e2);
          return;
        }
        resetVisuals();
        card.entry = e2;
        cardEl.dataset.photoId = e2.id;
        card.update(e2);
      },
      update(e2) {
        card.entry = e2;
        nameEl.textContent = e2.name;
        nameEl.title = e2.name;
        dateEl.textContent = fmtDate(e2.capturedAt);
        capEl.textContent = captionOf(e2);
        stars.set(e2.rating);
        pickBadge.style.display = e2.flag === 'pick' ? '' : 'none';
        rejBadge.style.display = e2.flag === 'reject' ? '' : 'none';
        cardEl.classList.toggle('lui-rejected', e2.flag === 'reject');
        labelDot.style.display = e2.colorLabel > 0 ? '' : 'none';
        labelDot.dataset.label = String(e2.colorLabel);
        labelDot.title = `${LABEL_NAMES[e2.colorLabel]} label`;
        variantBadge.style.display = e2.variantOf === null ? 'none' : '';
        offlineBadge.style.display = e2.offline ? '' : 'none';
        relinkBtn.style.display = e2.offline ? '' : 'none';
        cardEl.classList.toggle('lui-offline', e2.offline);
        renderKeywords(e2);
        loadThumb();
      },
      release() {
        resetVisuals();
        card.entry = null;
        cardEl.remove();
      },
      dispose() {
        card.release();
        card.seq += 1;
      },
    };

    function renderKeywords(e2: PhotoEntry): void {
      kwRow.textContent = '';
      const kws = e2.keywords;
      if (kws.length === 0) {
        kwRow.style.display = 'none';
        return;
      }
      kwRow.style.display = '';
      for (const k of kws.slice(0, MAX_KEYWORD_CHIPS)) {
        kwRow.append(el('span', 'lui-kw', k));
      }
      if (kws.length > MAX_KEYWORD_CHIPS) {
        const rest = el('span', 'lui-kw lui-kw-more', `+${kws.length - MAX_KEYWORD_CHIPS}`);
        rest.title = kws.join(', ');
        kwRow.append(rest);
      }
    }

    return card;
  }

  /** A recycled card if one is free, otherwise a fresh one. */
  function takeCard(): Card {
    const reused = pool.pop();
    return reused ?? createCard();
  }

  function recycle(c: Card): void {
    if (pool.length < POOL_MAX) pool.push(c);
    else c.dispose();
  }

  // -- selection ------------------------------------------------------------

  /** Apply a selection state: paint it, mirror it into the hooks, redraw. */
  function commit(next: SelectionState): void {
    const changed = next.ids.length !== sel.ids.length
      || next.ids.some((id, i) => sel.ids[i] !== id);
    sel = next;
    selSet = new Set(next.ids);
    paintSelection();
    if (changed) lib.setSelection([...next.ids]);
    toolbar.refresh();
    updateCounts();
    if (next.lead) ensureVisible(next.lead);
  }

  function paintSelection(): void {
    for (const [cid, c] of cards) {
      c.root.classList.toggle('lui-selected', selSet.has(cid));
      c.root.classList.toggle('lui-lead', cid === sel.lead);
    }
  }

  /**
   * Bring a photograph into view. A rendered card scrolls itself; one outside
   * the virtual window has no element yet, so the scroller is moved to its row
   * and the window re-rendered around it — that is what makes arrow keys and
   * shift-ranges work across the whole ten-thousand-photograph list.
   */
  function ensureVisible(id: string): void {
    const c = cards.get(id);
    if (c) {
      c.root.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    if (!win.virtual) return;
    const i = order.indexOf(id);
    if (i < 0) return;
    const pitch = win.rowH + Math.max(0, geom.gap);
    const top = Math.floor(i / win.columns) * pitch;
    const viewportH = geom.viewportH > 0 ? geom.viewportH : FALLBACK_VIEWPORT_H;
    const at = Math.max(0, scroller.scrollTop || 0);
    let next = at;
    if (top < at) next = top;
    else if (top + win.rowH > at + viewportH) next = top + win.rowH - viewportH;
    if (next !== at) scroller.scrollTop = next;
    layout();
  }

  function updateCounts(): void {
    const n = sel.ids.length;
    selCountEl.textContent = n > 1 ? `${n} selected` : '';
    selCountEl.style.display = n > 1 ? '' : 'none';
  }

  function relinkCatalog(): void {
    setStatus('Choose the folder the files were moved to…');
    void lib.relinkCatalog(lib.activeCatalogId()).then((r) => {
      if (r === null) {
        setStatus('This browser cannot open a folder picker, so relinking is unavailable.');
        return;
      }
      const miss = r.unmatched.length === 0
        ? ''
        : ` ${r.unmatched.length} still missing: ${r.unmatched.slice(0, 3).join(', ')}.`;
      setStatus(`Relinked ${r.matched} photo${r.matched === 1 ? '' : 's'}.${miss}`);
    }).catch((err: unknown) => {
      setStatus(`Relink failed: ${errText(err)}`);
    });
  }

  /**
   * Cards per row. A measured grid knows exactly; without a layout (node) the
   * first row's offsetTop run is read from the rendered cards, which is what
   * this did before virtualization.
   */
  function columns(): number {
    if (geometryKnown && win.columns > 0) return win.columns;
    if (order.length < 2) return 1;
    const firstCard = cards.get(order[win.first]);
    if (!firstCard) return 1;
    const top0 = firstCard.root.offsetTop;
    let n = 1;
    for (let i = win.first + 1; i < order.length; i++) {
      const c = cards.get(order[i]);
      if (c && c.root.offsetTop === top0) n++;
      else break;
    }
    return Math.max(1, n);
  }

  // -- geometry + windowing --------------------------------------------------

  function readGeometry(): GridGeometry {
    const injected = opts?.geometry?.();
    if (injected) {
      geometryKnown = true;
      return injected;
    }
    const gcs = (globalThis as {
      getComputedStyle?: (e: Element) => CSSStyleDeclaration;
    }).getComputedStyle;
    const cs = typeof gcs === 'function' ? gcs(grid) : null;
    if (!cs) {
      geometryKnown = false;
      return { viewportH: 0, columns: FALLBACK_COLUMNS, rowH: rowHNow(), gap: FALLBACK_GAP };
    }
    // A laid-out grid resolves its track list to used pixel values ("318px
    // 318px ..."). An unlaid-out one (the library view is hidden, or the grid
    // is display:none behind an empty state) hands back the SPECIFIED value
    // instead — "repeat(auto-fill, minmax(220px, 1fr))" — whose whitespace
    // would otherwise be counted as three columns. Only pixel tracks count;
    // anything else keeps the last known column count.
    const tracks = (cs.gridTemplateColumns || '').trim();
    const parts = tracks === '' || tracks === 'none' ? [] : tracks.split(/\s+/);
    const resolved = parts.length > 0 && parts.every((t) => t.endsWith('px'));
    const gapRaw = parseFloat(cs.rowGap || '');
    const gap = Number.isFinite(gapRaw) ? gapRaw : FALLBACK_GAP;
    geometryKnown = resolved;
    return {
      viewportH: scroller.clientHeight || 0,
      columns: Math.max(1, resolved ? parts.length : geom.columns),
      rowH: rowHNow(),
      gap,
    };
  }

  function rowHNow(): number {
    return measuredRowH > 0 ? measuredRowH : FALLBACK_ROW_H;
  }

  /**
   * Tallest card in the window, border box. `scrollHeight` reports the card's
   * CONTENT height even while the grid stretches it to the imposed row height,
   * so a card that no longer fits is visible here — which is what makes
   * growing the row height self-correcting rather than a guess.
   */
  function neededRowH(): number {
    let need = 0;
    for (const c of cards.values()) {
      const r = c.root;
      const border = (r.offsetHeight || 0) - (r.clientHeight || 0);
      const h = (r.scrollHeight || 0) + border;
      if (h > need) need = h;
    }
    return need;
  }

  /**
   * The row height the grid would choose on its own. A card stretched to an
   * imposed row can only report that it needs MORE, never less, so shrinking
   * (the window got narrower, the cards got shorter) needs the auto layout
   * back for one measurement. Costs two forced reflows and happens on a
   * resize or a list change, never on a scroll.
   */
  function naturalRowH(): number {
    const prev = grid.style.gridAutoRows;
    grid.style.gridAutoRows = '';
    const need = neededRowH();
    grid.style.gridAutoRows = prev;
    return need;
  }

  function virtualizing(total: number): boolean {
    if (total <= VIRTUAL_MIN) return false;
    // Measurement seam: tools compare the virtualized grid against the plain
    // one in the same build rather than against a different build.
    return (globalThis as { __lum_no_virtual?: boolean }).__lum_no_virtual !== true;
  }

  /** Render exactly the window the scroller shows, recycling everything else. */
  function layout(pass = 0): void {
    if (destroyed) return;
    const total = order.length;
    geom = readGeometry();
    win = windowFor(total, scroller.scrollTop || 0, geom, virtualizing(total));

    const wanted = order.slice(win.first, win.first + win.count);
    const keep = new Set(wanted);
    for (const [id, c] of [...cards]) {
      if (keep.has(id)) continue;
      c.release();
      cards.delete(id);
      recycle(c);
    }
    const nodes: HTMLElement[] = [];
    for (const id of wanted) {
      const e = entryById.get(id);
      if (!e) continue;
      let c = cards.get(id);
      if (c) {
        if (entryChanged(c.entry as PhotoEntry, e)) c.update(e);
      } else {
        c = takeCard();
        c.bind(e);
        cards.set(id, c);
      }
      nodes.push(c.root);
    }
    // Minimal moves: only positions whose node differs are touched, so a scroll
    // that shifts by one row moves one row's worth of cards.
    for (let i = 0; i < nodes.length; i++) {
      const cur = grid.children[i] as HTMLElement | undefined;
      if (cur !== nodes[i]) grid.insertBefore(nodes[i], cur ?? null);
    }

    const pitch = win.rowH + Math.max(0, geom.gap);
    topSpacer.style.height = win.virtual ? `${Math.round(win.rowsAbove * pitch)}px` : '0px';
    botSpacer.style.height = win.virtual ? `${Math.round(win.rowsBelow * pitch)}px` : '0px';
    grid.style.gridAutoRows = win.virtual ? `${win.rowH}px` : '';

    paintSelection();

    // One row height for the whole list only holds if it fits the tallest card;
    // measure what was just rendered and, when it does not fit (a keyword row
    // scrolled in), grow and lay out once more.
    if (!win.virtual || pass >= 2 || opts?.geometry || cards.size === 0) return;
    const shrinkPass = allowShrink;
    allowShrink = false;
    const need = shrinkPass ? naturalRowH() : neededRowH();
    if (need <= 0) return;
    if (Math.abs(need - measuredRowH) > 0.5) {
      measuredRowH = need;
      layout(pass + 1);
    }
  }

  // -- keyboard -------------------------------------------------------------

  /** Ids a rating/flag/label key applies to: the selection, or the lead. */
  function targets(): string[] {
    if (sel.ids.length > 1) return sel.ids;
    return sel.lead ? [sel.lead] : [];
  }

  function rateTargets(rating: Rating): boolean {
    const ids = targets();
    if (ids.length === 0) return false;
    if (ids.length === 1) lib.rate(ids[0], rating);
    else lib.rateMany(ids, rating);
    return true;
  }

  function flagTargets(flag: Flag): boolean {
    const ids = targets();
    if (ids.length === 0) return false;
    if (ids.length === 1) lib.setFlag(ids[0], flag);
    else lib.flagMany(ids, flag);
    return true;
  }

  function labelTargets(label: ColorLabel): boolean {
    const ids = targets();
    if (ids.length === 0) return false;
    lib.labelMany(ids, label);
    return true;
  }

  function onKeyDown(ev: KeyboardEvent): void {
    if (lib.view() !== 'library') return;
    const t = ev.target as HTMLElement | null;
    const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'
      || t.tagName === 'SELECT' || t.isContentEditable);
    if (typing) return;
    const mod = ev.metaKey || ev.ctrlKey;
    if (mod && (ev.key === 'a' || ev.key === 'A')) {
      commit(selectAll(order, sel));
      ev.preventDefault();
      return;
    }
    if (ev.key === 'Escape') {
      // A batch dialog or the remove confirmation goes first; then the
      // selection itself.
      if (!toolbar.handleEscape() && sel.ids.length > 0) {
        commit({ ids: [], anchor: null, lead: null });
      }
      ev.preventDefault();
      return;
    }
    if (mod || ev.altKey) return;
    const id = sel.lead;
    switch (ev.key) {
      case '1': case '2': case '3': case '4': case '5':
        if (rateTargets(Number(ev.key) as Rating)) ev.preventDefault();
        break;
      case '0':
        if (rateTargets(0)) ev.preventDefault();
        break;
      case '6': case '7': case '8': case '9':
        // Colour labels 1-4 on the keys beside the ratings, Lightroom-style.
        if (labelTargets((Number(ev.key) - 5) as ColorLabel)) ev.preventDefault();
        break;
      case 'p': case 'P':
        if (flagTargets('pick')) ev.preventDefault();
        break;
      case 'x': case 'X':
        if (flagTargets('reject')) ev.preventDefault();
        break;
      case 'u': case 'U':
        if (flagTargets('none')) ev.preventDefault();
        break;
      case 'g': case 'G':
        lib.setView('library');
        ev.preventDefault();
        break;
      case 'd': case 'D': case 'e': case 'E':
        if (id && id !== lib.currentId()) void lib.openPhoto(id);
        else lib.setView('develop');
        ev.preventDefault();
        break;
      case 'Enter':
        if (id) { void lib.openPhoto(id); ev.preventDefault(); }
        break;
      case 'ArrowLeft':
        commit(selectionOnMove(order, sel, -1, ev.shiftKey));
        ev.preventDefault();
        break;
      case 'ArrowRight':
        commit(selectionOnMove(order, sel, 1, ev.shiftKey));
        ev.preventDefault();
        break;
      case 'ArrowUp':
        commit(selectionOnMove(order, sel, -columns(), ev.shiftKey));
        ev.preventDefault();
        break;
      case 'ArrowDown':
        commit(selectionOnMove(order, sel, columns(), ev.shiftKey));
        ev.preventDefault();
        break;
    }
  }
  window.addEventListener('keydown', onKeyDown);

  // -- scrolling and resizing ------------------------------------------------

  let scrollScheduled = false;
  function schedule(): void {
    if (destroyed) return;
    const raf = (globalThis as {
      requestAnimationFrame?: (cb: () => void) => number;
    }).requestAnimationFrame;
    if (typeof raf !== 'function') {
      layout();
      return;
    }
    if (scrollScheduled) return;
    scrollScheduled = true;
    raf(() => {
      scrollScheduled = false;
      layout();
    });
  }
  scroller.addEventListener('scroll', schedule, { passive: true } as AddEventListenerOptions);

  type ROCtor = new (cb: () => void) => { observe(t: Element): void; disconnect(): void };
  const RO = (globalThis as { ResizeObserver?: ROCtor }).ResizeObserver;
  const ro = typeof RO === 'function'
    ? new RO(() => {
      // A width change moves the column count and the card height; a height
      // change (the view becoming visible) moves the window.
      allowShrink = true;
      schedule();
    })
    : null;
  ro?.observe(scroller);

  // -- refresh (reconcile by photo id) -------------------------------------

  function refresh(): void {
    if (destroyed) return;
    const list = lib.list();

    // Toolbar reflects the hooks' sort/filter state.
    const s = lib.sort();
    sortSel.set(s.key);
    dirBtn.textContent = s.desc ? '↓' : '↑';
    const f = lib.filter();
    filterStars.set(f.minRating);
    const segIdx = segIndexOf(f);
    for (let i = 0; i < segBtns.length; i++) {
      segBtns[i].classList.toggle('lui-active', i === segIdx);
    }
    for (let i = 0; i < labelBtns.length; i++) {
      labelBtns[i].classList.toggle('lui-active', (f.labels ?? []).includes(i as ColorLabel));
    }
    for (let i = 0; i < facetBtns.length; i++) {
      facetBtns[i].classList.toggle('lui-active', f[facets[i].key]);
    }
    if (document.activeElement !== search) search.value = f.text;
    countEl.textContent = `${list.length} photo${list.length === 1 ? '' : 's'}`;

    const newOrder: string[] = [];
    const byId = new Map<string, PhotoEntry>();
    for (const e of list) {
      newOrder.push(e.id);
      byId.set(e.id, e);
    }
    order = newOrder;
    entryById = byId;

    // The empty states switch BEFORE the window is laid out: a grid that is
    // still display:none from the last refresh measures nothing, and the
    // window would be computed from stale geometry.
    const isEmpty = list.length === 0;
    grid.style.display = isEmpty ? 'none' : '';
    empty.style.display = isEmpty ? '' : 'none';
    emptyImport.style.display = isEmpty && !filterActive(f) ? '' : 'none';
    emptyFilter.style.display = isEmpty && filterActive(f) ? '' : 'none';

    // Cards whose photo left the (filtered) list go back to the pool with
    // their object URL revoked; layout() does that as part of windowing.
    allowShrink = true;
    layout();

    // Photos can leave under a filter change or a removal; the selection
    // follows the list rather than keeping ids that are no longer on screen.
    const pruned = pruneSelection(order, sel);
    if (pruned.ids.length !== sel.ids.length || pruned.lead !== sel.lead) commit(pruned);
    else {
      paintSelection();
      toolbar.refresh();
      updateCounts();
    }
  }

  // -- wiring --------------------------------------------------------------

  const unsub = lib.onCatalogChange(() => refresh());
  mount.append(root);
  refresh();

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    unsub();
    window.removeEventListener('keydown', onKeyDown);
    ro?.disconnect();
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    toolbar.destroy();
    for (const c of cards.values()) c.dispose();
    cards.clear();
    for (const c of pool) c.dispose();
    pool.length = 0;
    order = [];
    entryById = new Map();
    root.remove();
  }

  return {
    refresh,
    destroy,
    relayout: () => layout(),
    gridWindow: () => ({ ...win }),
  };
}
