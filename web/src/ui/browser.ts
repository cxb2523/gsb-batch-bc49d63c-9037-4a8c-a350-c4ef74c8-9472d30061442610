// Film & style browser — the left rail's only content (docs/design.md,
// signature interaction 2). Two tabs over one visual grid:
//
//   Film   — "Clean digital" plus every stock, filtered by type chips, each
//            tile a live thumbnail of the CURRENT photo through that stock.
//   Styles — save-current-look, built-in and user presets as the same live
//            tiles, JSON import/export in an overflow row.
//
// Tiles render through hooks.renderPreview (GPU chain at tile size). Work is
// paced: an IntersectionObserver marks which tiles are worth rendering, a
// requestAnimationFrame queue renders at most TILES_PER_FRAME per frame, a
// per-tile generation string skips unchanged tiles, and a small byte cache
// serves repeats (slider dragged out and back) without touching the GPU.
// Look changes are debounced so a slider drag does not re-render the grid on
// every pointermove.
//
// Hovering a film tile leaves the photo on the stage untouched; after
// HOVER_DETAIL_MS it expands a 1:1 detail inset inside the tile so grain and
// structure can be judged before committing.
import '../styles/browser.css';
import type { EditState, FilmStock, FilmType, Preset, ThumbMode, UiHooks } from '../types';
import { btn, el } from './dom';
import { icon } from './icons';
import { createSegmented } from './components';

const MAX_PRESET_FILE_BYTES = 4 * 1024 * 1024; // presets are small; refuse dumps

// Tile geometry in CSS px. The thumbnail box is a letterbox: the rendered
// frame keeps the photo's aspect inside it, never stretched.
const THUMB_BOX_W = 128;
const THUMB_BOX_H = 92;
const MAX_THUMB_PX = 320;   // hard cap on rendered tile width (device px)
const INSET_W = 104;        // 100 % detail inset, CSS px
const INSET_H = 66;

const TILES_PER_FRAME = 4;  // render budget per animation frame
const HOVER_DETAIL_MS = 220;
const LOOK_DEBOUNCE_MS = 250;
const CACHE_LIMIT = 96;     // rendered tiles kept as bytes (~50 kB each)

type Tab = 'film' | 'styles';
type FilmChip = 'all' | FilmType;

const CHIPS: { value: FilmChip; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'color-negative', label: 'Colour' },
  { value: 'color-slide', label: 'Slide' },
  { value: 'bw-negative', label: 'B&W' },
];

const TYPE_LABEL: Record<FilmType, string> = {
  'color-negative': 'neg',
  'color-slide': 'slide',
  'bw-negative': 'b&w',
};

/** Maker identity for the film-canister badge; see browser.css for the hues. */
function makerClass(maker: string): string {
  const m = maker.toLowerCase();
  if (m.startsWith('kodak')) return 'lui-br-mk-kodak';
  if (m.startsWith('fuji')) return 'lui-br-mk-fuji';
  if (m.startsWith('ilford')) return 'lui-br-mk-ilford';
  if (m.startsWith('cinestill')) return 'lui-br-mk-cinestill';
  return 'lui-br-mk-other';
}

interface Tile {
  kind: 'film' | 'preset';
  /** Stable cache key: stock id ('' = clean digital) or preset id. */
  key: string;
  stock: FilmStock | null;
  preset: Preset | null;
  root: HTMLElement;
  canvas: HTMLCanvasElement;
  inset: HTMLElement;
  insetCanvas: HTMLCanvasElement;
  /** Generation the visible pixels were rendered at; '' = nothing rendered. */
  renderedGen: string;
  renderedW: number;
  visible: boolean;
  queued: boolean;
}

export interface FilmBrowser {
  el: HTMLElement;
  /** Called by the UI shell on every state change (see ui/index.ts addSync). */
  sync(s: EditState): void;
  /** Rebuild the preset tiles from hooks.listPresets(). */
  refreshPresets(): void;
  /** Re-render every visible tile that is out of date. */
  refresh(): void;
  destroy(): void;
}

// --- environment shims ------------------------------------------------------
// The browser module runs under the node DOM stub in browser.selftest.ts, so
// every optional platform API is looked up at call time and degrades cleanly.

interface GlobalShim {
  requestAnimationFrame?: (cb: (t: number) => void) => number;
  IntersectionObserver?: new (
    cb: (entries: { target: unknown; isIntersecting: boolean }[]) => void,
    opts?: unknown,
  ) => { observe(t: unknown): void; unobserve(t: unknown): void; disconnect(): void };
  ImageData?: new (data: Uint8ClampedArray, w: number, h: number) => ImageData;
  devicePixelRatio?: number;
}
const G = globalThis as unknown as GlobalShim;

function nextFrame(cb: () => void): void {
  if (typeof G.requestAnimationFrame === 'function') G.requestAnimationFrame(() => cb());
  else setTimeout(cb, 16);
}

function pixelRatio(): number {
  const r = G.devicePixelRatio;
  return typeof r === 'number' && r > 0 ? Math.min(2, r) : 1;
}

// ---------------------------------------------------------------------------

export function buildBrowser(
  hooks: UiHooks,
  deps: { toast(msg: string, kind?: 'info' | 'error'): void },
): FilmBrowser {
  const root = el('aside', 'lui-rail lui-browser');
  let destroyed = false;

  // -- tab bar -------------------------------------------------------------

  let tab: Tab = 'film';
  const tabs = createSegmented<Tab>({
    label: 'Browser',
    options: [{ value: 'film', label: 'Film' }, { value: 'styles', label: 'Styles' }],
    onChange: (v) => { setTab(v); },
  });
  tabs.el.classList.add('lui-br-tabs');
  root.append(tabs.el);

  const scroll = el('div', 'lui-rail-scroll lui-br-scroll');
  root.append(scroll);

  // -- panes ---------------------------------------------------------------

  const filmPane = el('div', 'lui-br-pane');
  const stylePane = el('div', 'lui-br-pane');
  stylePane.style.display = 'none';
  scroll.append(filmPane, stylePane);

  // Film: type chips + grid.
  const chipRow = el('div', 'lui-br-chips');
  const chipBtns: HTMLButtonElement[] = [];
  for (const c of CHIPS) {
    const b = btn('lui-br-chip', c.label, () => { setChip(c.value); });
    b.dataset.chip = c.value;
    if (c.value === 'all') b.classList.add('lui-active');
    chipBtns.push(b);
    chipRow.append(b);
  }
  const filmGrid = el('div', 'lui-br-grid');
  filmPane.append(chipRow, filmGrid);

  // Styles: save row + grid + JSON overflow row.
  const saveRow = el('div', 'lui-br-save');
  const nameInput = el('input', 'lui-input');
  nameInput.type = 'text';
  nameInput.placeholder = 'Save current look as…';
  nameInput.maxLength = 48;
  const saveBtn = btn('lui-btn lui-btn-accent', 'Save', () => {
    const name = nameInput.value.trim()
      || `Preset ${new Date().toISOString().slice(0, 10)}`;
    hooks.savePreset(name);
    nameInput.value = '';
    refreshPresets();
    deps.toast(`Saved preset "${name}"`);
  });
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveBtn.click(); }
  });
  saveRow.append(nameInput, saveBtn);

  const styleGrid = el('div', 'lui-br-grid');
  const ioRow = el('div', 'lui-br-io');
  stylePane.append(saveRow, styleGrid, ioRow);

  // -- preset JSON import / export -----------------------------------------
  // All preset JSON flows through UiHooks.importPresetsJson/exportPresetsJson:
  // the store validates every untrusted value (types, ranges, curve shapes),
  // so the UI never parses preset JSON or patches unvalidated state.

  const importInput = el('input');
  importInput.type = 'file';
  importInput.accept = '.json,application/json';
  importInput.style.display = 'none';

  function exportJson(): void {
    const count = hooks.listPresets().filter((p) => !p.builtin).length;
    const blob = new Blob([hooks.exportPresetsJson()], { type: 'application/json' });
    const a = el('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'lumiere-presets.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    deps.toast(`Exported ${count} preset${count === 1 ? '' : 's'}`);
  }

  async function importJson(file: File): Promise<void> {
    if (file.size > MAX_PRESET_FILE_BYTES) throw new Error('file too large for a preset file');
    const n = hooks.importPresetsJson(await file.text());
    if (n === 0) throw new Error('no valid presets in file');
    refreshPresets();
    deps.toast(`Imported ${n} preset${n === 1 ? '' : 's'}`);
  }

  importInput.addEventListener('change', () => {
    const file = importInput.files && importInput.files[0];
    importInput.value = '';
    if (!file) return;
    importJson(file).catch((err: unknown) => {
      deps.toast(`Preset import failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    });
  });

  ioRow.append(
    btn('lui-btn lui-btn-small lui-btn-quiet', 'Import JSON', () => importInput.click()),
    btn('lui-btn lui-btn-small lui-btn-quiet', 'Export JSON', exportJson),
    importInput,
  );

  // -- render scheduling ---------------------------------------------------

  const tiles: Tile[] = [];
  const tileOfEl = new Map<unknown, Tile>();
  const queue: Tile[] = [];
  let framePending = false;
  /** Rendered bytes keyed by tile + generation + size; bounded, insertion-LRU. */
  const cache = new Map<string, { w: number; h: number; bytes: Uint8ClampedArray }>();

  const io = typeof G.IntersectionObserver === 'function'
    ? new G.IntersectionObserver((entries) => {
      for (const e of entries) {
        const t = tileOfEl.get(e.target);
        if (!t) continue;
        t.visible = e.isIntersecting;
        if (e.isIntersecting) enqueue(t);
      }
    }, { root: scroll, rootMargin: '160px 0px' })
    : null;

  function enqueue(t: Tile): void {
    if (destroyed || t.queued || !t.visible) return;
    // Never spend GPU on the pane that is not showing, or on a tile the type
    // chips filtered out. Opening that pane enqueues its tiles (setTab).
    if ((t.kind === 'film' ? 'film' : 'styles') !== tab) return;
    if (t.root.style.display === 'none') return;
    t.queued = true;
    queue.push(t);
    schedule();
  }

  function schedule(): void {
    if (destroyed || framePending || queue.length === 0) return;
    framePending = true;
    nextFrame(pump);
  }

  function pump(): void {
    framePending = false;
    if (destroyed) return;
    let n = 0;
    while (queue.length > 0 && n < TILES_PER_FRAME) {
      const t = queue.shift();
      if (!t) break;
      t.queued = false;
      renderTile(t);
      n += 1;
    }
    if (queue.length > 0) schedule();
  }

  function cacheGet(key: string): { w: number; h: number; bytes: Uint8ClampedArray } | null {
    const hit = cache.get(key);
    if (!hit) return null;
    cache.delete(key);       // re-insert: most recently used moves to the end
    cache.set(key, hit);
    return hit;
  }

  function cachePut(key: string, w: number, h: number, bytes: Uint8ClampedArray): void {
    cache.set(key, { w, h, bytes });
    while (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }

  // -- geometry ------------------------------------------------------------

  /** Aspect of the displayed frame: orientation, free rotation, crop applied. */
  function frameAspect(): number {
    const dims = hooks.getImageDims();
    if (!dims || dims.width <= 0 || dims.height <= 0) return 3 / 2;
    const s = hooks.getState();
    let iw = dims.width;
    let ih = dims.height;
    if (s.orient === 90 || s.orient === 270) { const t = iw; iw = ih; ih = t; }
    const th = (Math.abs(s.rotateDeg) * Math.PI) / 180;
    let bw = iw * Math.cos(th) + ih * Math.sin(th);
    let bh = iw * Math.sin(th) + ih * Math.cos(th);
    if (s.crop) { bw *= s.crop.w; bh *= s.crop.h; }
    return bw > 0 && bh > 0 ? bw / bh : 3 / 2;
  }

  interface ThumbSize { cssW: number; cssH: number; pxW: number; pxH: number }

  function thumbSize(): ThumbSize {
    const aspect = frameAspect();
    let cssW = THUMB_BOX_W;
    let cssH = THUMB_BOX_W / aspect;
    if (cssH > THUMB_BOX_H) {
      cssH = THUMB_BOX_H;
      cssW = THUMB_BOX_H * aspect;
    }
    cssW = Math.max(24, Math.round(cssW));
    cssH = Math.max(16, Math.round(cssH));
    const pxW = Math.max(24, Math.min(MAX_THUMB_PX, Math.round(cssW * pixelRatio())));
    const pxH = Math.max(16, Math.round((pxW * cssH) / cssW));
    return { cssW, cssH, pxW, pxH };
  }

  // -- generations ---------------------------------------------------------

  /** Photo identity: catalog id plus full-res dims (a new decode changes one). */
  function photoKey(): string {
    const dims = hooks.getImageDims();
    const id = hooks.library.currentId();
    return `${id ?? '-'}|${dims ? `${dims.width}x${dims.height}` : 'none'}`;
  }

  /** Framing + grain seed: the only current-state parts a preset tile shows. */
  function geoHash(s: EditState): string {
    return JSON.stringify([s.rotateDeg, s.orient, s.flipH, s.flipV, s.crop, s.grainSeed]);
  }

  /** Everything except the stock itself that changes what a film tile looks like. */
  function lookHash(s: EditState): string {
    return JSON.stringify([
      s.exposureEv, s.contrast, s.highlights, s.shadows, s.whites, s.blacks,
      s.tempK, s.tint, s.vibrance, s.saturation, s.curve,
      s.filmStrength, s.filmFormat, s.grainAmount, s.grainSizeUm, s.halation,
      s.expiryYears, s.expiryStorage, s.process, s.bwMixer,
      s.vignetteAmount, s.vignetteMidpoint, s.vignetteRoundness, s.vignetteFeather,
    ]);
  }

  function genOf(t: Tile): string {
    const s = hooks.getState();
    return t.kind === 'film'
      ? `${photoKey()}|F|${lookHash(s)}|${geoHash(s)}`
      : `${photoKey()}|P|${geoHash(s)}`;
  }

  /**
   * The state a tile renders: the current edit with this stock swapped in, or
   * the preset's own look wearing the current photo's framing and grain seed
   * (so a preset tile is never a different crop than the photo on the stage).
   */
  function stateForTile(t: Tile, _mode: ThumbMode): EditState {
    const cur = hooks.getState();
    // Grain needs no special handling here: the pipeline rescales the film
    // runtime's grain to whatever resolution a tile renders at, so a whole
    // frame at tile size shows grain the way the real photograph does at that
    // reduction (invisible), and the 100 % inset shows it at true size.
    if (t.kind === 'film') {
      return { ...cur, filmStockId: t.stock ? t.stock.id : null };
    }
    const base = t.preset ? t.preset.state : cur;
    return {
      ...base,
      rotateDeg: cur.rotateDeg,
      orient: cur.orient,
      flipH: cur.flipH,
      flipV: cur.flipV,
      crop: cur.crop,
      grainSeed: cur.grainSeed,
    };
  }

  // -- painting ------------------------------------------------------------

  function paint(
    canvas: HTMLCanvasElement, bytes: Uint8ClampedArray,
    pxW: number, pxH: number, cssW: number, cssH: number,
  ): void {
    canvas.width = pxW;
    canvas.height = pxH;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    if (typeof G.ImageData !== 'function') return; // node stub: no pixel sink
    const ctx = canvas.getContext ? canvas.getContext('2d') : null;
    if (!ctx) return;
    ctx.putImageData(new G.ImageData(bytes, pxW, pxH), 0, 0);
  }

  function renderTile(t: Tile): void {
    if (destroyed || !t.visible) return;
    if (!hooks.hasImage()) {
      t.root.classList.add('lui-br-noimg');
      t.renderedGen = '';
      return;
    }
    const gen = genOf(t);
    const size = thumbSize();
    if (t.renderedGen === gen && t.renderedW === size.pxW) return;

    const key = `${t.kind}:${t.key}|${gen}|${size.pxW}x${size.pxH}`;
    const hit = cacheGet(key);
    let bytes = hit ? hit.bytes : null;
    if (!bytes) {
      bytes = hooks.renderPreview(stateForTile(t, 'fit'), size.pxW, size.pxH, 'fit');
      if (!bytes) return; // context lost mid-pass: keep the last good pixels
      cachePut(key, size.pxW, size.pxH, bytes);
    }
    paint(t.canvas, bytes, size.pxW, size.pxH, size.cssW, size.cssH);
    t.renderedGen = gen;
    t.renderedW = size.pxW;
    t.root.classList.remove('lui-br-noimg');
  }

  // -- hover: stage preview + 100 % detail inset ---------------------------

  let hoverTile: Tile | null = null;
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;
  let insetTile: Tile | null = null;
  let insetBusy = false;

  function openInset(t: Tile): void {
    if (destroyed || insetBusy || !hooks.hasImage()) return;
    if (insetTile && insetTile !== t) closeInset();
    const pxW = Math.min(MAX_THUMB_PX, Math.round(INSET_W * pixelRatio()));
    const pxH = Math.round((pxW * INSET_H) / INSET_W);
    insetBusy = true;
    let bytes: Uint8ClampedArray | null = null;
    try {
      bytes = hooks.renderPreview(stateForTile(t, 'crop100'), pxW, pxH, 'crop100');
    } finally {
      insetBusy = false;
    }
    if (!bytes || hoverTile !== t) return; // pointer left while it rendered
    paint(t.insetCanvas, bytes, pxW, pxH, INSET_W, INSET_H);
    t.inset.style.display = '';
    t.root.classList.add('lui-br-detail');
    insetTile = t;
  }

  function closeInset(): void {
    if (!insetTile) return;
    insetTile.inset.style.display = 'none';
    insetTile.root.classList.remove('lui-br-detail');
    insetTile = null;
  }

  function clearHover(): void {
    if (hoverTimer !== null) { clearTimeout(hoverTimer); hoverTimer = null; }
    closeInset();
    hoverTile = null;
  }

  function onTileEnter(t: Tile): void {
    if (destroyed || t.kind !== 'film') return;
    if (hoverTile === t) return;
    if (hoverTimer !== null) { clearTimeout(hoverTimer); hoverTimer = null; }
    closeInset();
    hoverTile = t;
    // Hovering never touches the stage: the photo under edit stays exactly as
    // committed, and the tile's own 1:1 inset is where the stock is judged.
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      if (hoverTile === t) openInset(t);
    }, HOVER_DETAIL_MS);
  }

  function onTileLeave(t: Tile): void {
    if (hoverTile !== t) return;
    clearHover();
  }

  // -- tiles ---------------------------------------------------------------

  let activePresetId: string | null = null;

  function makeTile(o: {
    kind: 'film' | 'preset';
    key: string;
    stock: FilmStock | null;
    preset: Preset | null;
    title: string;
    sub: string;
    badge: string;
    badgeCls: string;
  }): Tile {
    const rootEl = el('div', 'lui-br-tile lui-br-noimg');
    rootEl.tabIndex = 0;
    rootEl.setAttribute('role', 'button');
    rootEl.dataset.tileKind = o.kind;
    rootEl.dataset.tileId = o.key;
    rootEl.title = o.stock
      ? `${o.title} — ${o.stock.maker}, ISO ${o.stock.iso}`
      : (o.sub ? `${o.title} — ${o.sub}` : o.title);

    const thumb = el('div', 'lui-br-thumb');
    const canvas = el('canvas', 'lui-br-canvas');
    const ph = el('div', 'lui-br-ph');
    ph.append(el('div', 'lui-br-ph-frame'));
    const inset = el('div', 'lui-br-inset');
    inset.style.display = 'none';
    const insetCanvas = el('canvas', 'lui-br-inset-canvas');
    inset.append(insetCanvas, el('span', 'lui-br-inset-label', '100%'));
    // The canister sits in the frame's bottom-left corner rather than in the
    // caption row: the caption then has the full tile width for the stock
    // name, which otherwise truncates on the longer ones.
    const badge = el('span', `lui-br-canister ${o.badgeCls}`);
    badge.append(el('span', 'lui-br-canister-lip'), el('span', 'lui-br-canister-body', o.badge));
    thumb.append(canvas, ph, badge, inset);

    const meta = el('div', 'lui-br-meta');
    const text = el('div', 'lui-br-text');
    text.append(el('div', 'lui-br-name', o.title), el('div', 'lui-br-sub', o.sub));
    meta.append(text);

    rootEl.append(thumb, meta);

    const tile: Tile = {
      kind: o.kind, key: o.key, stock: o.stock, preset: o.preset,
      root: rootEl, canvas, inset, insetCanvas,
      renderedGen: '', renderedW: 0,
      visible: io === null, queued: false,
    };

    rootEl.addEventListener('click', () => { commit(tile); });
    rootEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); commit(tile); }
    });
    rootEl.addEventListener('pointerenter', () => { onTileEnter(tile); });
    rootEl.addEventListener('pointerleave', () => { onTileLeave(tile); });

    tiles.push(tile);
    tileOfEl.set(rootEl, tile);
    if (io) io.observe(rootEl);
    return tile;
  }

  function commit(t: Tile): void {
    if (t.kind === 'film') {
      const id = t.stock ? t.stock.id : null;
      activePresetId = null;
      hooks.patch({ filmStockId: id });
      return;
    }
    if (!t.preset) return;
    activePresetId = t.preset.id;
    hooks.applyPreset(t.preset.id);
    deps.toast(`Applied "${t.preset.name}"`);
    applyActive(hooks.getState());
  }

  function dropTile(t: Tile): void {
    if (io) io.unobserve(t.root);
    tileOfEl.delete(t.root);
    const i = tiles.indexOf(t);
    if (i >= 0) tiles.splice(i, 1);
    const q = queue.indexOf(t);
    if (q >= 0) queue.splice(q, 1);
    if (hoverTile === t) clearHover();
    if (insetTile === t) closeInset();
    t.root.remove();
  }

  // -- film grid (built once; stocks are static) ---------------------------

  const cleanTile = makeTile({
    kind: 'film', key: '', stock: null, preset: null,
    title: 'Clean digital', sub: 'no film', badge: 'RAW',
    badgeCls: 'lui-br-mk-digital',
  });
  cleanTile.root.classList.add('lui-br-clean');
  filmGrid.append(cleanTile.root);

  for (const st of hooks.listStocks()) {
    const t = makeTile({
      kind: 'film', key: st.id, stock: st, preset: null,
      title: st.name, sub: st.maker,
      badge: String(st.iso), badgeCls: makerClass(st.maker),
    });
    t.root.dataset.filmType = st.type;
    t.root.append(el('span', 'lui-br-type', TYPE_LABEL[st.type]));
    filmGrid.append(t.root);
  }

  function setChip(v: FilmChip): void {
    for (const b of chipBtns) b.classList.toggle('lui-active', b.dataset.chip === v);
    for (const t of tiles) {
      if (t.kind !== 'film') continue;
      const type = t.root.dataset.filmType;
      const show = v === 'all' || type === undefined || type === v;
      t.root.style.display = show ? '' : 'none';
      if (!show && hoverTile === t) clearHover();
      if (show) enqueue(t);
    }
  }

  // -- style grid (rebuilt from the store) ---------------------------------

  function refreshPresets(): void {
    for (const t of [...tiles]) if (t.kind === 'preset') dropTile(t);
    styleGrid.textContent = '';
    const list = hooks.listPresets();
    for (const p of list) {
      const t = makeTile({
        kind: 'preset', key: p.id, stock: null, preset: p,
        title: p.name, sub: p.builtin ? 'built-in' : 'yours',
        badge: p.builtin ? 'STD' : 'MY',
        badgeCls: p.builtin ? 'lui-br-mk-builtin' : 'lui-br-mk-user',
      });
      if (!p.builtin) {
        const del = btn('lui-br-del', '', (e) => {
          e.stopPropagation();
          hooks.deletePreset(p.id);
          if (activePresetId === p.id) activePresetId = null;
          refreshPresets();
        });
        del.append(icon('close', undefined, 11));
        del.title = `Delete "${p.name}"`;
        t.root.append(del);
      }
      styleGrid.append(t.root);
    }
    if (list.length === 0) {
      styleGrid.append(el('div', 'lui-br-none', 'No styles yet — save the current look above.'));
    }
    applyActive(hooks.getState());
    if (tab === 'styles') refresh();
  }

  // -- tab switching -------------------------------------------------------

  function setTab(v: Tab): void {
    if (tab === v) return;
    tab = v;
    clearHover();               // never leave a stage preview behind
    tabs.set(v);
    filmPane.style.display = v === 'film' ? '' : 'none';
    stylePane.style.display = v === 'styles' ? '' : 'none';
    scroll.scrollTop = 0;
    refresh();
  }

  // -- active tile ---------------------------------------------------------

  function applyActive(s: EditState): void {
    const stockId = s.filmStockId ?? '';
    for (const t of tiles) {
      const on = t.kind === 'film'
        ? t.key === stockId
        : t.key === activePresetId;
      t.root.classList.toggle('lui-active', on);
    }
  }

  // -- invalidation --------------------------------------------------------

  let lastPhoto = photoKey();
  let lastLook = lookHash(hooks.getState());
  let lastGeo = geoHash(hooks.getState());
  let debounce: ReturnType<typeof setTimeout> | null = null;

  function refresh(): void {
    if (destroyed) return;
    for (const t of tiles) {
      if (t.root.style.display === 'none') continue;
      if (t.kind === 'film' ? tab !== 'film' : tab !== 'styles') continue;
      if (io === null) t.visible = true;
      enqueue(t);
    }
  }

  function scheduleRefresh(): void {
    if (destroyed) return;
    if (debounce !== null) clearTimeout(debounce);
    debounce = setTimeout(() => { debounce = null; refresh(); }, LOOK_DEBOUNCE_MS);
  }

  function sync(s: EditState): void {
    if (destroyed) return;
    applyActive(s);
    const photo = photoKey();
    const look = lookHash(s);
    const geo = geoHash(s);
    if (photo !== lastPhoto) {
      // A different photo invalidates every tile: drop the byte cache and
      // refresh now rather than after the debounce.
      lastPhoto = photo;
      lastLook = look;
      lastGeo = geo;
      cache.clear();
      clearHover();
      refresh();
      return;
    }
    if (look !== lastLook || geo !== lastGeo) {
      lastLook = look;
      lastGeo = geo;
      scheduleRefresh();
    }
  }

  const unsubscribe = hooks.subscribe(sync);
  const unsubscribeCatalog = hooks.library.onCatalogChange(() => { sync(hooks.getState()); });
  const onScroll = (): void => { if (hoverTile) clearHover(); };
  scroll.addEventListener('scroll', onScroll);
  root.addEventListener('pointerleave', () => { clearHover(); });

  tabs.set('film');
  refreshPresets();
  applyActive(hooks.getState());
  refresh();

  return {
    el: root,
    sync,
    refreshPresets,
    refresh,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (debounce !== null) { clearTimeout(debounce); debounce = null; }
      if (hoverTimer !== null) { clearTimeout(hoverTimer); hoverTimer = null; }
      closeInset();
      hoverTile = null;
      queue.length = 0;
      cache.clear();
      if (io) io.disconnect();
      tileOfEl.clear();
      tiles.length = 0;
      scroll.removeEventListener('scroll', onScroll);
      unsubscribe();
      unsubscribeCatalog();
      root.remove();
    },
  };
}
