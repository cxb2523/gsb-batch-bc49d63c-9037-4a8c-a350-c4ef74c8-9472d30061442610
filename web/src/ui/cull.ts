// Cull mode (docs/product.md finding 3): a full-screen, keyboard-driven pass
// over a shoot that never waits for a develop render.
//
// The reason Photo Mechanic beats Lightroom at culling is that it shows the
// camera's own JPEG instead of building a 1:1 render, so this view renders
// EXCLUSIVELY from the catalog thumbnail (LibraryHooks.thumbnailUrl, written at
// import from the embedded preview) and never touches the GPU pipeline, the
// develop store, or a RAW decode. Moving between frames is therefore an <img>
// src swap against an already-decoded object URL: the neighbours are prefetched
// and decoded before they are asked for, which is what keeps the measured
// photo-to-photo time inside the < 100 ms budget of tools/bench.mjs.
//
// The one place full-resolution pixels are legitimately needed is the focus
// loupe, and even there only the inspected region is rasterized at 1:1 — see
// CullHost below for the (optional) host seam that provides those pixels, and
// the report accompanying this module for the contract gap it documents.
import '../styles/cull.css';
import type {
  AppView, Flag, ImageMeta, PhotoEntry, Rating, UiHooks,
} from '../types';
import { btn, el } from './dom';

// ---------------------------------------------------------------------------
// Host seam for the 1:1 loupe
// ---------------------------------------------------------------------------
//
// UiHooks has no way to ask for a photograph's pixels: LibraryHooks exposes a
// 512 px thumbnail and `openPhoto`, nothing between. Rather than edit the
// frozen contract, cull mode probes for an optional `cull` section on UiHooks
// and degrades honestly when it is absent (the loupe then magnifies the
// thumbnail and the badge says exactly what it is showing, instead of claiming
// a 1:1 it cannot deliver).
//
// The integration layer can satisfy this with what rawcore already does at
// import time — `extract_preview_jpeg` for `embeddedPreview`, `decode_raw` +
// `get_preview_rgba_f32` for `fullPreview`.

export interface CullPixelSource {
  /**
   * Encoded image bytes. Preferred over `image`: a Blob lets the loupe ask the
   * platform to rasterize ONLY the inspected rectangle
   * (`createImageBitmap(blob, sx, sy, sw, sh)`), so a 60 MP preview never
   * becomes a 240 MB RGBA surface.
   */
  blob: Blob | null;
  /** Already-decoded fallback when the host has no encoded bytes to hand. */
  image: CanvasImageSource | null;
  /** Pixel dimensions of `blob`/`image`. */
  width: number;
  height: number;
  /**
   * Long edge of this source divided by the long edge of the RAW. 1 = the
   * loupe can show true 1:1; below 1 the badge reports the real magnification.
   */
  scale: number;
  source: 'embedded-preview' | 'full-decode' | 'thumbnail';
}

export interface CullHost {
  /**
   * Largest embedded preview in the file, WITHOUT a full decode (1-5 ms for
   * the sample RAWs). Returns null when the file carries no usable preview.
   */
  embeddedPreview(id: string): Promise<CullPixelSource | null>;
  /**
   * Full RAW decode. Only called when the embedded preview cannot reach the
   * requested scale; the loupe says it is decoding while this is in flight.
   */
  fullPreview?(id: string): Promise<CullPixelSource | null>;
}

/** UiHooks as cull mode probes it: everything extra is optional. */
type CullCapableHooks = UiHooks & { cull?: CullHost };

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Frames either side of the cursor whose thumbnails are fetched + decoded. */
const PREFETCH_RADIUS = 3;
/** Frames either side kept resident; beyond this the object URL is revoked. */
const KEEP_RADIUS = 6;
/** Loupe viewport in CSS pixels (square); also the source rect at 1:1. */
const LOUPE_SIZE = 460;
/** A loupe source below this fraction of 1:1 triggers the full-decode path. */
const LOUPE_MIN_SCALE = 0.98;

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function fmtShutter(s: number): string {
  if (s <= 0) return '';
  if (s >= 1) return `${Number(s.toFixed(1))} s`;
  return `1/${Math.round(1 / s)} s`;
}

function fmtDateTime(ms: number | null): string {
  if (ms === null) return '';
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

/** The capture line under the frame: what the camera recorded, in one row. */
export function metaLine(e: PhotoEntry): string {
  const parts: string[] = [];
  const m: ImageMeta | null = e.meta;
  if (m) {
    const cam = [m.camera_make, m.camera_model]
      .filter((s) => typeof s === 'string' && s !== '')
      .join(' ')
      .replace(/^(\S+)\s+\1\b/i, '$1'); // "Canon Canon EOS 5D" -> "Canon EOS 5D"
    if (cam) parts.push(cam);
    if (m.lens) parts.push(m.lens);
    if (m.focal_mm) parts.push(`${Math.round(m.focal_mm)} mm`);
    if (m.f_number) parts.push(`f/${Number(m.f_number.toFixed(1))}`);
    if (m.exposure_time_s) parts.push(fmtShutter(m.exposure_time_s));
    if (m.iso) parts.push(`ISO ${m.iso}`);
  }
  if (e.width > 0 && e.height > 0) parts.push(`${e.width}×${e.height}`);
  const when = fmtDateTime(e.capturedAt);
  if (when) parts.push(when);
  return parts.join('  ·  ');
}

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

interface StarRow { el: HTMLElement; set(v: number): void }

function createStars(onPick: (v: Rating) => void): StarRow {
  const root = el('div', 'lcull-stars');
  const stars: HTMLButtonElement[] = [];
  let current = 0;
  for (let i = 1; i <= 5; i++) {
    const b = btn('lcull-star', '★', (e) => {
      e.stopPropagation();
      onPick((current === i ? 0 : i) as Rating);
    });
    b.title = `${i} star${i === 1 ? '' : 's'} (${i})`;
    stars.push(b);
    root.append(b);
  }
  return {
    el: root,
    set(v) {
      current = v;
      for (let i = 0; i < 5; i++) stars[i].classList.toggle('lcull-on', i < v);
    },
  };
}

/** One image pane: the frame itself plus its per-pane caption. */
interface Pane {
  root: HTMLElement;
  img: HTMLImageElement;
  /** Object URL currently assigned to `img`, or null. */
  url: string | null;
  setLabel(text: string): void;
  setActive(on: boolean): void;
  setEntry(e: PhotoEntry | null): void;
}

function createPane(cls: string): Pane {
  const root = el('div', `lcull-pane ${cls}`);
  const frame = el('div', 'lcull-frame');
  const img = el('img', 'lcull-img');
  img.alt = '';
  img.draggable = false;
  const missing = el('div', 'lcull-missing', 'No preview yet');
  missing.style.display = 'none';
  frame.append(img, missing);
  const label = el('div', 'lcull-pane-label');
  label.style.display = 'none';
  root.append(frame, label);
  const pane: Pane = {
    root,
    img,
    url: null,
    setLabel(text) {
      label.textContent = text;
      label.style.display = text === '' ? 'none' : '';
    },
    setActive(on) {
      root.classList.toggle('lcull-pane-active', on);
    },
    setEntry(e) {
      const has = e !== null;
      missing.style.display = has && pane.url === null ? '' : 'none';
      img.style.display = pane.url === null ? 'none' : '';
    },
  };
  return pane;
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export interface CullView {
  refresh(): void;
  destroy(): void;
  // -- seams used by tools/bench.mjs and the selftest; not part of the
  //    frozen UiHooks contract, and safe to ignore --------------------------
  /** Move the cursor by `delta` frames within the filtered list. */
  move(delta: number): void;
  /** Put the cursor on a specific photo id (no-op when it is not listed). */
  select(id: string): void;
  currentId(): string | null;
  index(): number;
  /** Resolves once the cursor frame's pixels are loaded (or known missing). */
  whenSettled(): Promise<void>;
  /** Timing of the last completed frame switch. */
  lastSwitch(): { id: string; ms: number; prefetched: boolean } | null;
  /** Ids whose thumbnail object URL is resident right now. */
  resident(): string[];
  loupe(): { open: boolean; status: string; scale: number; source: string | null };
  compare(): string | null;
}

export function buildCullView(mount: HTMLElement, hooks: UiHooks): CullView {
  const lib = hooks.library;
  const host = (hooks as CullCapableHooks).cull ?? null;

  // LibraryHooks.view()/setView() are typed AppView, which predates 'cull'
  // (types.ts adds AppViewV5 but the hook signatures still say AppView). The
  // two casts below are the whole of that gap: the runtime value is a plain
  // string either way. See the contract-gap note in this module's report.
  const CULL = 'cull' as AppView;
  const viewNow = (): string => lib.view() as string;
  const setView = (v: string): void => { lib.setView(v as AppView); };

  let destroyed = false;
  let order: string[] = [];
  const entries = new Map<string, PhotoEntry>();
  let cursor: string | null = null;
  /** Position of the cursor in the last refresh, so a vanishing frame keeps it. */
  let lastIndex = 0;
  /** View we came from, so Escape puts the photographer back where they were. */
  let cameFrom: string = 'library';
  let wasActive = false;

  // Thumbnail object URLs: one per photo, revoked when it leaves KEEP_RADIUS
  // or on destroy. `decoded` marks URLs whose preload <img> has finished, i.e.
  // the ones a switch can show without waiting.
  const urls = new Map<string, string>();
  const inflight = new Map<string, Promise<string | null>>();
  const decoded = new Set<string>();

  let switchSeq = 0;
  let settleWaiters: (() => void)[] = [];
  let settled = true;
  let lastSwitchInfo: { id: string; ms: number; prefetched: boolean } | null = null;

  let compareId: string | null = null;

  // -- DOM -----------------------------------------------------------------

  const root = el('div', 'lcull-root');
  root.tabIndex = -1;

  const hud = el('div', 'lcull-hud');
  const nameEl = el('div', 'lcull-name');
  const badges = el('div', 'lcull-badges');
  const offlineBadge = el('span', 'lcull-badge lcull-offline', 'Source offline');
  offlineBadge.style.display = 'none';
  const variantBadge = el('span', 'lcull-badge lcull-variant', 'Variant');
  variantBadge.style.display = 'none';
  badges.append(offlineBadge, variantBadge);
  const counter = el('div', 'lcull-counter');
  hud.append(nameEl, badges, el('span', 'lcull-hud-spacer'), counter);

  const stage = el('div', 'lcull-stage');
  const panes = el('div', 'lcull-panes');
  const paneA = createPane('lcull-pane-a');
  const paneB = createPane('lcull-pane-b');
  paneB.root.style.display = 'none';
  panes.append(paneA.root, paneB.root);

  // Loupe: a fixed square viewport showing the inspected region at 1:1.
  const loupeEl = el('div', 'lcull-loupe');
  loupeEl.style.display = 'none';
  const loupeCanvas = el('canvas', 'lcull-loupe-canvas');
  loupeCanvas.width = LOUPE_SIZE;
  loupeCanvas.height = LOUPE_SIZE;
  const loupeStatus = el('div', 'lcull-loupe-status');
  const loupeBadge = el('div', 'lcull-loupe-badge');
  loupeEl.append(loupeCanvas, loupeBadge, loupeStatus);
  stage.append(panes, loupeEl);

  const foot = el('div', 'lcull-foot');
  const stars = createStars((v) => {
    if (cursor) lib.rate(cursor, v);
  });
  const flags = el('div', 'lcull-flags');
  const pickBtn = btn('lcull-flag lcull-flag-pick', 'Pick', () => setFlag('pick'));
  pickBtn.title = 'Pick (P)';
  const rejectBtn = btn('lcull-flag lcull-flag-reject', 'Reject', () => setFlag('reject'));
  rejectBtn.title = 'Reject (X)';
  const unflagBtn = btn('lcull-flag lcull-flag-none', 'Unflag', () => setFlag('none'));
  unflagBtn.title = 'Remove flag (U)';
  flags.append(pickBtn, rejectBtn, unflagBtn);
  const metaEl = el('div', 'lcull-meta');
  const hint = el('div', 'lcull-hint');
  const HINT_KEYS: [string, string][] = [
    ['← → / J K', 'previous / next'],
    ['1–5 · 0', 'rate · clear'],
    ['P X U', 'pick · reject · unflag'],
    ['Z / F', '1:1 loupe'],
    ['C', 'compare'],
    ['⏎', 'develop'],
    ['G', 'library'],
    ['Esc', 'exit'],
  ];
  for (const [k, d] of HINT_KEYS) {
    const pair = el('span', 'lcull-hint-pair');
    pair.append(el('kbd', 'lcull-key', k), el('span', 'lcull-key-desc', d));
    hint.append(pair);
  }
  foot.append(stars.el, flags, metaEl, el('span', 'lcull-foot-spacer'), hint);

  const empty = el('div', 'lcull-empty');
  empty.append(
    el('div', 'lcull-empty-title', 'Nothing to cull'),
    el('div', 'lcull-empty-sub',
      'The current filter selects no photographs. Press G for the library.'),
  );
  empty.style.display = 'none';

  root.append(hud, stage, foot, empty);

  // -- thumbnail cache -----------------------------------------------------

  function noteDecoded(url: string): void {
    decoded.add(url);
  }

  /** Fetch (once) the object URL for `id` and warm the browser's decode. */
  function ensureUrl(id: string): Promise<string | null> {
    const have = urls.get(id);
    if (have) return Promise.resolve(have);
    const pending = inflight.get(id);
    if (pending) return pending;
    const p = lib.thumbnailUrl(id).then((u) => {
      inflight.delete(id);
      if (destroyed || u === null) {
        if (u !== null) URL.revokeObjectURL(u);
        return null;
      }
      if (urls.has(id)) {
        // A concurrent request already stored one: keep the first, drop this.
        URL.revokeObjectURL(u);
        return urls.get(id) ?? null;
      }
      urls.set(id, u);
      // Warm decode: the browser rasterizes this off the critical path so a
      // later src swap paints without a decode stall.
      const pre = el('img');
      pre.addEventListener('load', () => noteDecoded(u));
      pre.src = u;
      const dec = (pre as { decode?: () => Promise<void> }).decode;
      if (typeof dec === 'function') dec.call(pre).then(() => noteDecoded(u), () => {});
      return u;
    }).catch(() => {
      inflight.delete(id);
      return null;
    });
    inflight.set(id, p);
    return p;
  }

  function release(id: string): void {
    const u = urls.get(id);
    if (!u) return;
    if (paneA.url === u || paneB.url === u) return; // still on screen
    URL.revokeObjectURL(u);
    urls.delete(id);
    decoded.delete(u);
  }

  /** Fetch the neighbourhood, drop what has drifted out of it. */
  function prefetch(): void {
    if (order.length === 0) return;
    const i = cursor ? order.indexOf(cursor) : 0;
    if (i < 0) return;
    const keep = new Set<string>();
    if (compareId) keep.add(compareId);
    for (let d = -KEEP_RADIUS; d <= KEEP_RADIUS; d++) {
      const j = i + d;
      if (j >= 0 && j < order.length) keep.add(order[j]);
    }
    for (const id of [...urls.keys()]) if (!keep.has(id)) release(id);
    // Nearest first: the frame the photographer is most likely to ask for next
    // is fetched before the far edge of the window.
    for (let d = 0; d <= PREFETCH_RADIUS; d++) {
      for (const j of d === 0 ? [i] : [i + d, i - d]) {
        if (j >= 0 && j < order.length) void ensureUrl(order[j]);
      }
    }
  }

  // -- frame display -------------------------------------------------------

  function markSettled(): void {
    settled = true;
    const waiters = settleWaiters;
    settleWaiters = [];
    for (const w of waiters) w();
  }

  function applyUrl(pane: Pane, url: string | null, seq: number, t0: number, warm: boolean): void {
    if (seq !== switchSeq || destroyed) return;
    if (url === null) {
      pane.url = null;
      pane.img.removeAttribute('src');
      pane.setEntry(cursor ? entries.get(cursor) ?? null : null);
      finishSwitch(t0, warm);
      return;
    }
    if (pane.url === url) {
      // Same bitmap already mounted (revisiting a frame): no load event will
      // fire, so the switch is complete now.
      pane.setEntry(cursor ? entries.get(cursor) ?? null : null);
      finishSwitch(t0, true);
      return;
    }
    pane.url = url;
    let done = false;
    const onLoad = (): void => {
      if (done) return;
      done = true;
      noteDecoded(url);
      if (seq !== switchSeq || destroyed) return;
      pane.setEntry(cursor ? entries.get(cursor) ?? null : null);
      finishSwitch(t0, warm);
    };
    pane.img.addEventListener('load', onLoad, { once: true } as AddEventListenerOptions);
    pane.img.addEventListener('error', onLoad, { once: true } as AddEventListenerOptions);
    pane.img.src = url;
    pane.setEntry(cursor ? entries.get(cursor) ?? null : null);
    // A blob URL this <img> already holds can complete synchronously; without
    // this the switch would never settle.
    if ((pane.img as { complete?: boolean }).complete === true) onLoad();
  }

  function finishSwitch(t0: number, warm: boolean): void {
    if (cursor === null) return;
    lastSwitchInfo = { id: cursor, ms: nowMs() - t0, prefetched: warm };
    markSettled();
    if (loupeOpen) void renderLoupe();
  }

  function nowMs(): number {
    const p = (globalThis as { performance?: { now(): number } }).performance;
    return p ? p.now() : Date.now();
  }

  /** Put the cursor frame (and, in compare mode, the pinned frame) on screen. */
  function showCursor(): void {
    const seq = ++switchSeq;
    settled = false;
    const t0 = nowMs();
    const id = cursor;
    if (id === null) {
      paneA.url = null;
      paneA.setEntry(null);
      markSettled();
      syncChrome();
      return;
    }
    lastIndex = Math.max(0, order.indexOf(id));
    const target = compareId ? paneB : paneA;
    const cached = urls.get(id);
    if (cached) {
      applyUrl(target, cached, seq, t0, decoded.has(cached));
    } else {
      void ensureUrl(id).then((u) => applyUrl(target, u, seq, t0, false));
    }
    if (compareId) {
      const c = urls.get(compareId);
      if (c) {
        if (paneA.url !== c) { paneA.url = c; paneA.img.src = c; }
        paneA.setEntry(entries.get(compareId) ?? null);
      } else {
        const pinned = compareId;
        void ensureUrl(pinned).then((u) => {
          if (destroyed || compareId !== pinned || u === null) return;
          paneA.url = u;
          paneA.img.src = u;
          paneA.setEntry(entries.get(pinned) ?? null);
        });
      }
    }
    prefetch();
    syncChrome();
  }

  // -- chrome --------------------------------------------------------------

  function syncChrome(): void {
    const e = cursor ? entries.get(cursor) ?? null : null;
    const idx = cursor ? order.indexOf(cursor) : -1;
    nameEl.textContent = e ? e.name : '';
    nameEl.title = e ? e.name : '';
    counter.textContent = order.length > 0
      ? `${idx >= 0 ? idx + 1 : 0} / ${order.length}` : '0 / 0';
    stars.set(e ? e.rating : 0);
    const flag: Flag = e ? e.flag : 'none';
    pickBtn.classList.toggle('lcull-active', flag === 'pick');
    rejectBtn.classList.toggle('lcull-active', flag === 'reject');
    unflagBtn.classList.toggle('lcull-active', flag === 'none');
    metaEl.textContent = e ? metaLine(e) : '';
    const offline = !!(e as (PhotoEntry & { offline?: boolean }) | null)?.offline;
    offlineBadge.style.display = offline ? '' : 'none';
    const variantOf = (e as (PhotoEntry & { variantOf?: string | null }) | null)?.variantOf;
    variantBadge.style.display = variantOf ? '' : 'none';
    const isEmpty = order.length === 0;
    empty.style.display = isEmpty ? '' : 'none';
    panes.style.display = isEmpty ? 'none' : '';
    foot.style.display = isEmpty ? 'none' : '';
    // A rejected frame reads as rejected on the stage, not only in the chips.
    const cursorPane = compareId ? paneB : paneA;
    cursorPane.root.classList.toggle('lcull-rejected', flag === 'reject');
    if (compareId) {
      const pinned = entries.get(compareId) ?? null;
      paneA.root.classList.toggle('lcull-rejected', pinned?.flag === 'reject');
    } else {
      paneB.root.classList.remove('lcull-rejected');
    }
    // Compare panes
    paneB.root.style.display = compareId ? '' : 'none';
    root.classList.toggle('lcull-comparing', compareId !== null);
    if (compareId) {
      const pinned = entries.get(compareId) ?? null;
      paneA.setLabel(pinned ? `A · ${pinned.name}` : 'A');
      paneB.setLabel(e ? `B · ${e.name}` : 'B');
      paneA.setActive(false);
      paneB.setActive(true);
    } else {
      paneA.setLabel('');
      paneB.setLabel('');
      paneA.setActive(false);
      paneB.setActive(false);
    }
  }

  // -- navigation ----------------------------------------------------------

  function setCursor(id: string | null): void {
    if (id === cursor) {
      syncChrome();
      return;
    }
    cursor = id;
    loupeSrc = null; // a different frame needs its own source
    showCursor();
  }

  function move(delta: number): void {
    if (order.length === 0) return;
    const i = cursor ? order.indexOf(cursor) : -1;
    let next = i < 0 ? (delta > 0 ? 0 : order.length - 1) : i + delta;
    if (next < 0) next = 0;
    if (next > order.length - 1) next = order.length - 1;
    setCursor(order[next]);
  }

  function setFlag(f: Flag): void {
    if (cursor) lib.setFlag(cursor, f);
  }

  function rate(v: Rating): void {
    if (cursor) lib.rate(cursor, v);
  }

  function toggleCompare(): void {
    if (compareId) {
      compareId = null;
      // The pinned frame vacates pane A; the cursor moves back into it.
      paneA.url = null;
      paneB.url = null;
      showCursor();
      return;
    }
    if (!cursor) return;
    compareId = cursor;
    paneA.url = null;
    paneB.url = null;
    showCursor();
  }

  // -- loupe ---------------------------------------------------------------

  let loupeOpen = false;
  let loupeStatusText = '';
  let loupeScale = 0;
  let loupeSourceKind: string | null = null;
  let loupeFocus = { x: 0.5, y: 0.5 };
  let loupeSeq = 0;
  let loupeBitmap: { close?: () => void } | null = null;

  function closeLoupeBitmap(): void {
    if (loupeBitmap && typeof loupeBitmap.close === 'function') loupeBitmap.close();
    loupeBitmap = null;
  }

  function setLoupeStatus(text: string): void {
    loupeStatusText = text;
    loupeStatus.textContent = text;
    loupeStatus.style.display = text === '' ? 'none' : '';
  }

  function toggleLoupe(): void {
    if (loupeOpen) {
      loupeOpen = false;
      loupeSrc = null;
      loupeEl.style.display = 'none';
      loupeSeq++;
      closeLoupeBitmap();
      setLoupeStatus('');
      loupeScale = 0;
      loupeSourceKind = null;
      return;
    }
    loupeOpen = true;
    loupeSrc = null; // a new session re-resolves the source
    loupeEl.style.display = '';
    void renderLoupe();
  }

  /**
   * Resolve the best pixels available for the cursor frame. Order: the host's
   * embedded preview (no decode), then a full decode when that preview cannot
   * reach 1:1, and finally the catalog thumbnail — which is not 1:1 and is
   * labelled as such rather than pretending otherwise.
   */
  /**
   * The resolved loupe source for the frame currently under inspection.
   * Without it, moving the pointer across the frame would re-read the RAW and
   * re-extract its preview on every pointermove — and fall through to a full
   * decode for files whose embedded preview is too small — which is exactly
   * the cost cull mode exists to avoid. Scoped to one loupe session on one
   * photograph: it is dropped when the loupe opens and when the cursor moves,
   * so it can never serve a stale frame.
   */
  let loupeSrc: { id: string; src: CullPixelSource } | null = null;

  function cacheLoupeSrc(id: string, src: CullPixelSource): CullPixelSource {
    loupeSrc = { id, src };
    return src;
  }

  async function loupeSourceFor(id: string, seq: number): Promise<CullPixelSource | null> {
    if (loupeSrc && loupeSrc.id === id) return loupeSrc.src;
    if (host) {
      setLoupeStatus('Reading embedded preview…');
      let src: CullPixelSource | null = null;
      try {
        src = await host.embeddedPreview(id);
      } catch {
        src = null;
      }
      if (seq !== loupeSeq) return null;
      if (src && src.scale >= LOUPE_MIN_SCALE) return cacheLoupeSrc(id, src);
      if (typeof host.fullPreview === 'function') {
        setLoupeStatus(src
          ? `Embedded preview is ${Math.round(src.scale * 100)} % of full size — `
            + 'decoding the full frame for 1:1…'
          : 'No embedded preview in this file — decoding the full frame for 1:1…');
        let full: CullPixelSource | null = null;
        try {
          full = await host.fullPreview(id);
        } catch {
          full = null;
        }
        if (seq !== loupeSeq) return null;
        if (full) return cacheLoupeSrc(id, full);
      }
      if (src) return cacheLoupeSrc(id, src);
    }
    const u = urls.get(id) ?? await ensureUrl(id);
    if (seq !== loupeSeq || u === null) return null;
    const e = entries.get(id);
    const img = paneA.url === u ? paneA.img : paneB.url === u ? paneB.img : null;
    const w = img ? (img.naturalWidth || 0) : 0;
    const h = img ? (img.naturalHeight || 0) : 0;
    const long = e && e.width > 0 ? Math.max(e.width, e.height) : 0;
    return {
      blob: null,
      image: img,
      width: w,
      height: h,
      scale: long > 0 && w > 0 ? Math.max(w, h) / long : 0,
      source: 'thumbnail',
    };
  }

  async function renderLoupe(): Promise<void> {
    const id = cursor;
    const seq = ++loupeSeq;
    if (!loupeOpen || id === null) return;
    closeLoupeBitmap();
    const src = await loupeSourceFor(id, seq);
    if (seq !== loupeSeq || !loupeOpen || destroyed) return;
    if (src === null || src.width === 0 || src.height === 0) {
      setLoupeStatus('No pixels available for this frame');
      loupeBadge.textContent = '';
      loupeScale = 0;
      loupeSourceKind = null;
      return;
    }
    loupeScale = src.scale;
    loupeSourceKind = src.source;
    const pct = src.scale > 0 ? `${(src.scale * 100).toFixed(0)} %` : 'unknown scale';
    loupeBadge.textContent = src.source === 'thumbnail'
      ? `${src.width}×${src.height} thumbnail · ${pct} of full size`
      : src.scale >= LOUPE_MIN_SCALE
        ? `1:1 · ${src.source === 'full-decode' ? 'full decode' : 'embedded preview'}`
        : `${pct} of full size · embedded preview`;
    setLoupeStatus(src.source === 'thumbnail' && !host
      ? 'Full-resolution loupe needs the host preview hook (see cull.ts CullHost)'
      : '');

    // Only the inspected rectangle is rasterized: sw/sh are the loupe viewport
    // in SOURCE pixels, so a 6000 px frame costs one 460×460 region.
    const sw = Math.min(src.width, LOUPE_SIZE);
    const sh = Math.min(src.height, LOUPE_SIZE);
    const sx = Math.round(Math.min(Math.max(loupeFocus.x * src.width - sw / 2, 0), src.width - sw));
    const sy = Math.round(Math.min(Math.max(loupeFocus.y * src.height - sh / 2, 0), src.height - sh));
    const ctx = (loupeCanvas as HTMLCanvasElement).getContext?.('2d');
    if (!ctx) return;
    const cib = (globalThis as {
      createImageBitmap?: (
        b: Blob, sx: number, sy: number, sw: number, sh: number,
      ) => Promise<ImageBitmap>;
    }).createImageBitmap;
    if (src.blob && typeof cib === 'function') {
      let bm: ImageBitmap;
      try {
        bm = await cib(src.blob, sx, sy, sw, sh);
      } catch {
        setLoupeStatus('Region decode failed');
        return;
      }
      if (seq !== loupeSeq || !loupeOpen || destroyed) {
        bm.close?.();
        return;
      }
      loupeBitmap = bm as unknown as { close?: () => void };
      ctx.clearRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
      ctx.drawImage(bm as unknown as CanvasImageSource, 0, 0);
    } else if (src.image) {
      ctx.clearRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
      ctx.imageSmoothingEnabled = src.source !== 'thumbnail';
      ctx.drawImage(src.image, sx, sy, sw, sh, 0, 0, sw, sh);
    }
  }

  function pointerFocus(ev: { clientX: number; clientY: number }): void {
    if (!loupeOpen) return;
    const r = panes.getBoundingClientRect?.();
    if (!r || r.width < 2 || r.height < 2) return;
    const x = (ev.clientX - r.left) / r.width;
    const y = (ev.clientY - r.top) / r.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    loupeFocus = { x, y };
    // One render per animation frame: pointermove fires far faster than the
    // loupe can repaint, and every extra call is wasted rasterization.
    if (loupeFrame) return;
    loupeFrame = true;
    const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => number })
      .requestAnimationFrame;
    const run = (): void => {
      loupeFrame = false;
      void renderLoupe();
    };
    if (typeof raf === 'function') raf(run);
    else setTimeout(run, 16);
  }
  let loupeFrame = false;
  stage.addEventListener('pointermove', (ev) => pointerFocus(ev));

  // -- keyboard ------------------------------------------------------------

  function onKeyDown(ev: KeyboardEvent): void {
    if (viewNow() !== 'cull') return;
    const t = ev.target as HTMLElement | null;
    const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'
      || t.tagName === 'SELECT' || t.isContentEditable);
    if (typing) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    switch (ev.key) {
      case 'ArrowRight': case 'j': case 'J':
        move(1);
        break;
      case 'ArrowLeft': case 'k': case 'K':
        move(-1);
        break;
      case 'Home':
        if (order.length) setCursor(order[0]);
        break;
      case 'End':
        if (order.length) setCursor(order[order.length - 1]);
        break;
      case '1': case '2': case '3': case '4': case '5':
        rate(Number(ev.key) as Rating);
        break;
      case '0':
        rate(0);
        break;
      case 'p': case 'P':
        setFlag('pick');
        break;
      case 'x': case 'X':
        setFlag('reject');
        break;
      case 'u': case 'U':
        setFlag('none');
        break;
      case 'z': case 'Z': case 'f': case 'F':
        toggleLoupe();
        break;
      case 'c': case 'C':
        toggleCompare();
        break;
      case 'g': case 'G':
        setView('library');
        break;
      case 'Enter':
        if (cursor) void lib.openPhoto(cursor);
        break;
      case 'Escape':
        // Peel one layer at a time: loupe, then compare, then the view itself.
        if (loupeOpen) toggleLoupe();
        else if (compareId) toggleCompare();
        else setView(cameFrom === 'cull' ? 'library' : cameFrom);
        break;
      default:
        return;
    }
    ev.preventDefault();
  }
  window.addEventListener('keydown', onKeyDown);

  // -- refresh -------------------------------------------------------------

  function refresh(): void {
    if (destroyed) return;
    const active = viewNow() === 'cull';
    root.style.display = active ? '' : 'none';
    if (!active) {
      // Remember where to return to, and let go of the decoded frames: a
      // background cull view must not pin a hundred bitmaps in memory.
      cameFrom = viewNow();
      if (wasActive) {
        wasActive = false;
        if (loupeOpen) toggleLoupe();
        paneA.url = null;
        paneB.url = null;
        for (const id of [...urls.keys()]) release(id);
      }
      return;
    }

    const list = lib.list();
    entries.clear();
    order = [];
    for (const e of list) {
      entries.set(e.id, e);
      order.push(e.id);
    }

    const entering = !wasActive;
    wasActive = true;
    if (entering) {
      const open = lib.currentId();
      const start = open && entries.has(open) ? open : (order[0] ?? null);
      cursor = null;
      compareId = null;
      setCursor(start);
      return;
    }

    if (cursor !== null && !entries.has(cursor)) {
      // The cursor frame left the filtered list (rejected under a "picks only"
      // filter, removed from the catalog): stay at the same position.
      const idx = Math.min(lastIndex, order.length - 1);
      cursor = null;
      setCursor(idx >= 0 ? order[idx] : null);
      return;
    }
    if (cursor === null && order.length > 0) {
      setCursor(order[0]);
      return;
    }
    if (compareId !== null && !entries.has(compareId)) compareId = null;
    lastIndex = cursor ? Math.max(0, order.indexOf(cursor)) : 0;
    prefetch();
    syncChrome();
  }

  const unsub = lib.onCatalogChange(() => refresh());
  mount.append(root);
  refresh();

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    unsub();
    window.removeEventListener('keydown', onKeyDown);
    loupeSeq++;
    loupeOpen = false;
    closeLoupeBitmap();
    switchSeq++;
    paneA.url = null;
    paneB.url = null;
    for (const [id, u] of [...urls]) {
      URL.revokeObjectURL(u);
      urls.delete(id);
    }
    decoded.clear();
    inflight.clear();
    entries.clear();
    order = [];
    settleWaiters = [];
    settled = true;
    root.remove();
  }

  return {
    refresh,
    destroy,
    move,
    select(id) {
      if (entries.has(id)) setCursor(id);
    },
    currentId: () => cursor,
    index: () => (cursor ? order.indexOf(cursor) : -1),
    whenSettled() {
      if (settled) return Promise.resolve();
      return new Promise<void>((res) => settleWaiters.push(res));
    },
    lastSwitch: () => lastSwitchInfo,
    resident: () => [...urls.keys()],
    loupe: () => ({
      open: loupeOpen, status: loupeStatusText, scale: loupeScale, source: loupeSourceKind,
    }),
    compare: () => compareId,
  };
}
