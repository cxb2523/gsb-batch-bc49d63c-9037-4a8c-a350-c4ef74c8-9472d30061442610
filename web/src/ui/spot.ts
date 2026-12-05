// Spotting: the panel and the on-stage tool (docs/darkroom.md section 2).
//
// The maths lives in web/src/spot; this file is the control surface. What it
// owns is the part a spotting brush actually is to the user: point at the
// dust, and the app finds a patch of clean emulsion that matches the surround
// and lays it over the mark. The source circle is drawn because a spotting
// decision is a decision about WHERE the replacement came from, and hiding
// that would make the tool unauditable — drag it if the automatic choice took
// the wrong patch.
//
// Spots are stored in EditState.spots as vector records, so they cost nothing
// until render, survive a re-crop, and mean the same mark at preview and at
// export resolution.
import '../styles/spot.css';
import type { EditState, SpotRecord, UiHooks } from '../types';
import {
  DEFAULT_SPOT_FEATHER, DEFAULT_SPOT_RADIUS, spotHost, spotWorkPixels,
  suggestSource,
} from '../spot/index';
import type { SyncFn } from './dom';
import { btn, clamp, el } from './dom';
import { createSegmented, createSlider, section } from './components';
import { icon } from './icons';

const NS = 'http://www.w3.org/2000/svg';

interface Deps {
  addSync(fn: SyncFn): void;
  toast?(msg: string, kind?: 'info' | 'error'): void;
}

export interface SpotTool {
  el: HTMLElement;
  /** Re-measure the stage and redraw the markers. */
  layout(): void;
  sync(s: EditState): void;
  /** True when the key was consumed. */
  handleKey(e: KeyboardEvent): boolean;
  isActive(): boolean;
  setActive(on: boolean): void;
}

export interface SpotSection { root: HTMLElement }

export interface Spotting {
  section: SpotSection;
  tool: SpotTool;
}

const RADIUS_MIN = 0.001;
const RADIUS_MAX = 0.06;
const round5 = (v: number): number => Number(v.toFixed(5));

function newId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return 'sp' + Date.now().toString(36) + (idSeq++).toString(36);
}
let idSeq = 0;

// ---------------------------------------------------------------------------
// Stage geometry
// ---------------------------------------------------------------------------

/**
 * Maps between normalized coordinates in the UNROTATED source frame (which is
 * what a SpotRecord stores) and CSS pixels on the stage.
 *
 * The chain is the inverse of the GPU scene pass's geometry, in the same
 * order: source uv -> orient -> flip -> rotate -> rotated-bbox frame -> crop
 * -> the fitted, zoomed, panned quad the display pass draws. Pan is in DEVICE
 * pixels (that is what the pipeline adds to the quad), so it is converted once
 * here and everything else is a ratio.
 */
export interface FrameMap {
  toStage(x: number, y: number): { x: number; y: number };
  toSource(px: number, py: number): { x: number; y: number };
  /** CSS pixels per source pixel — the scale a radius is drawn at. */
  cssPerSourcePx: number;
  longEdge: number;
}

/**
 * Exported so the harness can assert the two directions are inverses under
 * every geometry the pipeline can be in. A mapping this hand-derived is worth
 * measuring rather than trusting.
 */
export function buildFrameMap(viewport: HTMLElement, hooks: UiHooks): FrameMap | null {
  const dims = hooks.getImageDims();
  if (!dims) return null;
  const s = hooks.getState();
  const dpr = window.devicePixelRatio || 1;
  const cw = viewport.clientWidth * dpr;
  const ch = viewport.clientHeight * dpr;
  if (cw < 2 || ch < 2) return null;

  const swap = s.orient === 90 || s.orient === 270;
  const ow = swap ? dims.height : dims.width;
  const oh = swap ? dims.width : dims.height;
  const rad = (s.rotateDeg * Math.PI) / 180;
  const cs = Math.cos(rad);
  const sn = Math.sin(rad);
  const bw = Math.max(1, Math.round(ow * Math.abs(cs) + oh * Math.abs(sn)));
  const bh = Math.max(1, Math.round(ow * Math.abs(sn) + oh * Math.abs(cs)));

  const crop = hooks.getTool() === 'crop' ? null : s.crop;
  const u0 = crop ? crop.x : 0;
  const v0 = crop ? crop.y : 0;
  const uw = crop ? crop.w : 1;
  const vh = crop ? crop.h : 1;
  const rw = Math.max(1, uw * bw);
  const rh = Math.max(1, vh * bh);
  const view = hooks.getView();
  const fit = Math.min(cw / rw, ch / rh);
  const scale = view.zoom > 0 ? fit * view.zoom : 1;
  const qw = rw * scale;
  const qh = rh * scale;
  const qx = (cw - qw) / 2 + view.panX;
  const qy = (ch - qh) / 2 + view.panY;

  const fx = s.flipH ? -1 : 1;
  const fy = s.flipV ? -1 : 1;

  const toStage = (x: number, y: number): { x: number; y: number } => {
    // source uv -> oriented uv (inverse of the shader's orient branch)
    let ax = x;
    let ay = y;
    if (s.orient === 90) { const t = ax; ax = 1 - ay; ay = t; }
    else if (s.orient === 180) { ax = 1 - ax; ay = 1 - ay; }
    else if (s.orient === 270) { const t = ax; ax = ay; ay = 1 - t; }
    ax = 0.5 + (ax - 0.5) * fx;
    ay = 0.5 + (ay - 0.5) * fy;
    const qxp = (ax - 0.5) * ow;
    const qyp = (ay - 0.5) * oh;
    // rotate into the frame's bounding box
    const pxp = cs * qxp - sn * qyp;
    const pyp = sn * qxp + cs * qyp;
    const fu = pxp / bw + 0.5;
    const fv = pyp / bh + 0.5;
    const du = (fu - u0) / uw;
    const dv = (fv - v0) / vh;
    return { x: (qx + du * qw) / dpr, y: (qy + dv * qh) / dpr };
  };

  const toSource = (px: number, py: number): { x: number; y: number } => {
    const du = (px * dpr - qx) / qw;
    const dv = (py * dpr - qy) / qh;
    const fu = u0 + du * uw;
    const fv = v0 + dv * vh;
    const pxp = (fu - 0.5) * bw;
    const pyp = (fv - 0.5) * bh;
    const qxp = cs * pxp + sn * pyp;
    const qyp = -sn * pxp + cs * pyp;
    let ax = qxp / ow + 0.5;
    let ay = qyp / oh + 0.5;
    ax = 0.5 + (ax - 0.5) * fx;
    ay = 0.5 + (ay - 0.5) * fy;
    if (s.orient === 90) { const t = ax; ax = ay; ay = 1 - t; }
    else if (s.orient === 180) { ax = 1 - ax; ay = 1 - ay; }
    else if (s.orient === 270) { const t = ax; ax = 1 - ay; ay = t; }
    return { x: ax, y: ay };
  };

  return {
    toStage,
    toSource,
    cssPerSourcePx: scale / dpr,
    longEdge: Math.max(dims.width, dims.height),
  };
}

// ---------------------------------------------------------------------------
// Panel + tool
// ---------------------------------------------------------------------------

/**
 * `viewport` is the element the GPU renders into (the stage canvas). The
 * overlay is appended by the caller over that same box; all marker geometry is
 * expressed in its CSS pixels.
 */
export function buildSpotting(
  viewport: HTMLElement, hooks: UiHooks, deps: Deps,
): Spotting {
  // Brush settings for the NEXT spot. Once a spot is selected the same
  // controls edit that spot, because that is what a photographer means when
  // they change the brush with a mark selected.
  let brushRadius = DEFAULT_SPOT_RADIUS;
  let brushFeather = DEFAULT_SPOT_FEATHER;
  let brushHeal = true;
  let selectedId: string | null = null;
  let hoverId: string | null = null;
  let active = false;
  let showMarkers = true;

  const spots = (): SpotRecord[] => hooks.getState().spots ?? [];
  const findSpot = (id: string | null): SpotRecord | null =>
    (id ? spots().find((s) => s.id === id) ?? null : null);

  function writeSpots(next: SpotRecord[], mergeKey?: string): void {
    hooks.patch({ spots: next }, mergeKey ? { mergeKey } : undefined);
  }

  function updateSpot(id: string, patch: Partial<SpotRecord>, mergeKey?: string): void {
    writeSpots(spots().map((s) => (s.id === id ? { ...s, ...patch } : s)), mergeKey);
  }

  // -- the on-stage overlay ------------------------------------------------

  const overlay = el('div', 'lui-spot-overlay');
  overlay.style.display = 'none';
  const svg = document.createElementNS(NS, 'svg') as SVGSVGElement;
  svg.setAttribute('class', 'lui-spot-svg');
  overlay.append(svg);

  let map: FrameMap | null = null;

  function svgEl<K extends keyof SVGElementTagNameMap>(
    tag: K, cls: string,
  ): SVGElementTagNameMap[K] {
    const n = document.createElementNS(NS, tag);
    n.setAttribute('class', cls);
    return n;
  }

  function circle(cx: number, cy: number, r: number, cls: string): SVGCircleElement {
    const c = svgEl('circle', cls);
    c.setAttribute('cx', String(cx));
    c.setAttribute('cy', String(cy));
    c.setAttribute('r', String(Math.max(1, r)));
    return c;
  }

  // The markers and the brush cursor are separate: the cursor moves with every
  // pointer event and the markers do not, so a mouse move must not rebuild
  // four SVG nodes per spot.
  const marks = svgEl('g', 'lui-spot-marks');
  const brush = circle(0, 0, 1, 'lui-spot-brush');
  svg.append(marks, brush);

  function renderBrush(): void {
    const show = active && cursor !== null && drag === null && map !== null;
    brush.setAttribute('display', show ? 'inline' : 'none');
    if (!show || !cursor || !map) return;
    const r = Math.max(2, brushRadius * map.longEdge * map.cssPerSourcePx);
    brush.setAttribute('cx', String(cursor.x));
    brush.setAttribute('cy', String(cursor.y));
    brush.setAttribute('r', String(r));
  }

  function renderOverlay(): void {
    const visible = active || (showMarkers && spots().length > 0);
    overlay.style.display = visible ? '' : 'none';
    overlay.classList.toggle('lui-spot-live', active);
    if (!visible) return;
    const w = viewport.clientWidth;
    const h = viewport.clientHeight;
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    while (marks.firstChild) marks.removeChild(marks.firstChild);
    map = buildFrameMap(viewport, hooks);
    if (!map) return;
    renderBrush();
    if (!showMarkers) return;

    for (const s of spots()) {
      if (!Number.isFinite(s.x) || !Number.isFinite(s.y)) continue;
      const t = map.toStage(s.x, s.y);
      const src = map.toStage(s.sx, s.sy);
      const r = Math.max(2, s.radius * map.longEdge * map.cssPerSourcePx);
      const sel = s.id === selectedId;
      const hov = s.id === hoverId;
      const mark = `lui-spot-mark${sel ? ' lui-sel' : ''}${hov ? ' lui-hover' : ''}`;

      const line = svgEl('line', `lui-spot-link ${mark}`);
      line.setAttribute('x1', String(src.x));
      line.setAttribute('y1', String(src.y));
      line.setAttribute('x2', String(t.x));
      line.setAttribute('y2', String(t.y));
      marks.append(line);
      marks.append(circle(src.x, src.y, r, `lui-spot-src ${mark}`));
      marks.append(circle(t.x, t.y, r, `lui-spot-target ${mark}`));
      if (!s.heal) {
        // A clone is a different operation from a heal and must not look like
        // one on the stage.
        marks.append(circle(t.x, t.y, r * 0.35, `lui-spot-clone ${mark}`));
      }
    }
  }

  // -- placing and dragging ------------------------------------------------

  interface Drag {
    id: string;
    what: 'target' | 'source';
    grabX: number;   // pointer offset from the circle centre, in source units
    grabY: number;
  }
  let drag: Drag | null = null;
  let cursor: { x: number; y: number } | null = null;

  function localPoint(e: PointerEvent | MouseEvent): { x: number; y: number } {
    const r = viewport.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** The spot and handle under a stage point, nearest first. */
  function hit(p: { x: number; y: number }): { id: string; what: 'target' | 'source' } | null {
    if (!map) return null;
    const m = map;
    let best: { id: string; what: 'target' | 'source'; d: number } | null = null;
    for (const s of spots()) {
      const r = Math.max(6, s.radius * m.longEdge * m.cssPerSourcePx);
      const t = m.toStage(s.x, s.y);
      const src = m.toStage(s.sx, s.sy);
      const dt = Math.hypot(p.x - t.x, p.y - t.y);
      const ds = Math.hypot(p.x - src.x, p.y - src.y);
      // The source handle wins ties: it is the one a user reaches for to
      // correct a bad automatic choice.
      if (ds <= r && (!best || ds < best.d)) best = { id: s.id, what: 'source', d: ds };
      if (dt <= r && (!best || dt < best.d)) best = { id: s.id, what: 'target', d: dt };
    }
    return best ? { id: best.id, what: best.what } : null;
  }

  /** Whether the last placed spot got a measured source or the fallback. */
  let lastPickAuto: boolean | null = null;

  /** Place a spot at a normalized source position, choosing its source patch. */
  function place(x: number, y: number): void {
    const rec: SpotRecord = {
      id: newId(),
      x: round5(clamp(x, 0, 1)),
      y: round5(clamp(y, 0, 1)),
      sx: 0, sy: 0,
      radius: round5(brushRadius),
      feather: round5(brushFeather),
      heal: brushHeal,
    };
    const picked = pickSource(rec);
    rec.sx = round5(picked.sx);
    rec.sy = round5(picked.sy);
    lastPickAuto = picked.auto;
    writeSpots([...spots(), rec]);
    selectedId = rec.id;
    renderOverlay();
    renderList();
  }

  /**
   * The automatic source patch, or a plain offset when the app has not exposed
   * the decoded pixels. The fallback is stated in the panel rather than
   * dressed up as a measurement.
   */
  function pickSource(rec: SpotRecord): { sx: number; sy: number; auto: boolean } {
    const host = spotHost();
    const src = host ? host.getSource() : null;
    if (src) {
      const s = suggestSource(src.pixels, src.width, src.height, rec, {
        others: spots().filter((o) => o.id !== rec.id),
      });
      if (s) return { sx: s.sx, sy: s.sy, auto: true };
    }
    // One diameter to the right, mirrored at the frame edge.
    const long = Math.max(1, rec.radius);
    const dx = 2.5 * long;
    const sx = rec.x + dx <= 1 ? rec.x + dx : rec.x - dx;
    return { sx: clamp(sx, 0, 1), sy: rec.y, auto: false };
  }

  overlay.addEventListener('pointerdown', (e) => {
    if (!active || e.button !== 0) return;
    map = buildFrameMap(viewport, hooks);
    if (!map) return;
    e.preventDefault();
    const p = localPoint(e);
    const h = hit(p);
    if (h) {
      const s = findSpot(h.id);
      if (!s) return;
      const at = map.toSource(p.x, p.y);
      selectedId = h.id;
      drag = {
        id: h.id,
        what: h.what,
        grabX: (h.what === 'source' ? s.sx : s.x) - at.x,
        grabY: (h.what === 'source' ? s.sy : s.y) - at.y,
      };
      overlay.setPointerCapture(e.pointerId);
      syncControlsToSelection();
      renderOverlay();
      renderList();
      return;
    }
    const at = map.toSource(p.x, p.y);
    if (at.x < 0 || at.x > 1 || at.y < 0 || at.y > 1) return; // outside the frame
    place(at.x, at.y);
  });

  overlay.addEventListener('pointermove', (e) => {
    if (!active) return;
    const p = localPoint(e);
    cursor = p;
    if (!drag) {
      const h = hit(p);
      const nextHover = h ? h.id : null;
      overlay.classList.toggle('lui-spot-onhandle', h !== null);
      if (nextHover !== hoverId) {
        hoverId = nextHover;
        renderList();
        renderOverlay();
      } else {
        // Nothing but the cursor moved: move the cursor.
        renderBrush();
      }
      return;
    }
    if (!map) return;
    const at = map.toSource(p.x, p.y);
    const nx = round5(clamp(at.x + drag.grabX, 0, 1));
    const ny = round5(clamp(at.y + drag.grabY, 0, 1));
    const s = findSpot(drag.id);
    if (!s) return;
    if (drag.what === 'source') {
      updateSpot(drag.id, { sx: nx, sy: ny }, 'spot-src:' + drag.id);
    } else {
      // Moving the mark carries its source with it: the patch that matched
      // here is the patch that matches a pixel away.
      updateSpot(drag.id, {
        x: nx, y: ny,
        sx: round5(clamp(s.sx + (nx - s.x), 0, 1)),
        sy: round5(clamp(s.sy + (ny - s.y), 0, 1)),
      }, 'spot-move:' + drag.id);
    }
    renderOverlay();
  });

  const endDrag = (): void => {
    if (!drag) return;
    drag = null;
    renderOverlay();
    renderList();
  };
  overlay.addEventListener('pointerup', endDrag);
  overlay.addEventListener('pointercancel', endDrag);
  overlay.addEventListener('pointerleave', () => {
    if (drag) return;
    cursor = null;
    renderBrush();
  });

  function removeSpot(id: string): void {
    writeSpots(spots().filter((s) => s.id !== id));
    if (selectedId === id) selectedId = null;
    if (hoverId === id) hoverId = null;
    renderOverlay();
    renderList();
  }

  function nudgeRadius(mult: number): void {
    const next = clamp(brushRadius * mult, RADIUS_MIN, RADIUS_MAX);
    brushRadius = next;
    radiusSlider.set(next * 100);
    const sel = findSpot(selectedId);
    if (sel) updateSpot(sel.id, { radius: round5(next) }, 'spot-radius:' + sel.id);
    renderOverlay();
    renderList();
  }

  // -- panel ---------------------------------------------------------------

  const toolBtn = btn('lui-btn lui-btn-wide', 'Spot dust', () => setActive(!active));
  toolBtn.title = 'Spot dust and scratches: click each speck on the print';
  const sec = section('Spotting', false, undefined);
  sec.root.classList.add('lui-spot');

  const intro = el('div', 'lui-spot-intro',
    'Every scan and every negative has dust. Click a speck: a patch of clean '
    + 'emulsion is found nearby by cross-correlating the surround, and laid '
    + 'over the mark with a feathered edge. Heal also matches the surrounding '
    + 'gradient, so the join does not show on a sky.');
  sec.body.append(intro);

  const modeSel = createSegmented<'heal' | 'clone'>({
    label: 'Method',
    options: [
      { value: 'heal', label: 'Heal' },
      { value: 'clone', label: 'Clone' },
    ],
    onChange: (v) => {
      brushHeal = v === 'heal';
      const sel = findSpot(selectedId);
      if (sel) updateSpot(sel.id, { heal: brushHeal });
      renderOverlay();
      renderList();
    },
  });
  modeSel.set('heal');
  modeSel.el.title = 'Clone copies the patch across. Heal copies its detail '
    + 'and takes its level from the destination, by solving a membrane over '
    + 'the patch boundary — the join disappears on a gradient.';
  sec.body.append(modeSel.el);

  const radiusSlider = createSlider({
    label: 'Brush',
    min: RADIUS_MIN * 100,
    max: RADIUS_MAX * 100,
    step: 0.05,
    def: DEFAULT_SPOT_RADIUS * 100,
    fmt: (v) => {
      const dims = hooks.getImageDims();
      const px = dims ? Math.round((v / 100) * 2 * Math.max(dims.width, dims.height)) : 0;
      return dims ? `${v.toFixed(2)} % · ${px} px` : `${v.toFixed(2)} %`;
    },
    onInput: (v) => {
      brushRadius = v / 100;
      const sel = findSpot(selectedId);
      if (sel) updateSpot(sel.id, { radius: round5(brushRadius) }, 'spot-radius:' + sel.id);
      renderOverlay();
      renderList();
    },
    onReset: () => {
      brushRadius = DEFAULT_SPOT_RADIUS;
      radiusSlider.set(DEFAULT_SPOT_RADIUS * 100);
      const sel = findSpot(selectedId);
      if (sel) updateSpot(sel.id, { radius: round5(brushRadius) });
      renderOverlay();
      renderList();
    },
  });
  radiusSlider.el.title = 'Spot diameter as a percentage of the frame\'s long '
    + 'edge, so the same record covers the same mark at any resolution. '
    + '[ and ] resize while the tool is active.';
  sec.body.append(radiusSlider.el);

  const featherSlider = createSlider({
    label: 'Edge',
    min: 0,
    max: 100,
    step: 1,
    def: DEFAULT_SPOT_FEATHER * 100,
    fmt: (v) => `${Math.round(v)} %`,
    onInput: (v) => {
      brushFeather = v / 100;
      const sel = findSpot(selectedId);
      if (sel) updateSpot(sel.id, { feather: round5(brushFeather) }, 'spot-feather:' + sel.id);
    },
    onReset: () => {
      brushFeather = DEFAULT_SPOT_FEATHER;
      featherSlider.set(DEFAULT_SPOT_FEATHER * 100);
      const sel = findSpot(selectedId);
      if (sel) updateSpot(sel.id, { feather: round5(brushFeather) });
    },
  });
  featherSlider.el.title = 'How much of the radius is the soft rim. A wide '
    + 'edge hides the join; a narrow one keeps more of the replacement.';
  sec.body.append(featherSlider.el);

  const row = el('div', 'lui-spot-row');
  const markersBtn = btn('lui-btn lui-btn-small', 'Markers', () => {
    showMarkers = !showMarkers;
    markersBtn.classList.toggle('lui-active', showMarkers);
    renderOverlay();
  });
  markersBtn.classList.add('lui-active');
  markersBtn.title = 'Show the target and source circles on the print';
  row.append(toolBtn, markersBtn);
  sec.body.append(row);

  const hint = el('div', 'lui-spot-hint', '');
  sec.body.append(hint);

  const list = el('div', 'lui-spot-list');
  sec.body.append(list);

  const foot = el('div', 'lui-spot-foot');
  const clearBtn = btn('lui-btn lui-btn-small', 'Clear all', () => {
    if (spots().length === 0) return;
    const n = spots().length;
    writeSpots([]);
    selectedId = null;
    hoverId = null;
    renderOverlay();
    renderList();
    deps.toast?.(`${n} spot${n === 1 ? '' : 's'} removed`);
  });
  const workout = el('div', 'lui-spot-work', '');
  foot.append(workout, clearBtn);
  sec.body.append(foot);

  // -- list ----------------------------------------------------------------

  function renderList(): void {
    const all = spots();
    while (list.firstChild) list.removeChild(list.firstChild);
    clearBtn.disabled = all.length === 0;

    if (all.length === 0) {
      list.append(el('div', 'lui-spot-empty',
        active
          ? 'Click the dust on the print.'
          : 'No spots yet.'));
    }
    all.forEach((s, i) => {
      const rowEl = el('div', 'lui-spot-item');
      if (s.id === selectedId) rowEl.classList.add('lui-sel');
      if (s.id === hoverId) rowEl.classList.add('lui-hover');
      const dims = hooks.getImageDims();
      const px = dims ? Math.round(s.radius * Math.max(dims.width, dims.height)) : 0;
      rowEl.append(
        el('span', 'lui-spot-idx', String(i + 1)),
        el('span', `lui-spot-kind${s.heal ? ' lui-heal' : ''}`, s.heal ? 'heal' : 'clone'),
        el('span', 'lui-spot-size',
          dims ? `${(s.radius * 100).toFixed(2)} % · ${px} px` : `${(s.radius * 100).toFixed(2)} %`),
      );
      const del = btn('lui-btn-icon lui-spot-del', '', (e) => {
        e.stopPropagation();
        removeSpot(s.id);
      });
      del.append(icon('close', undefined, 11));
      del.title = 'Remove this spot';
      rowEl.append(del);
      rowEl.addEventListener('click', () => {
        selectedId = s.id;
        syncControlsToSelection();
        renderOverlay();
        renderList();
      });
      rowEl.addEventListener('pointerenter', () => {
        hoverId = s.id;
        renderOverlay();
      });
      rowEl.addEventListener('pointerleave', () => {
        if (hoverId === s.id) { hoverId = null; renderOverlay(); }
      });
      list.append(rowEl);
    });

    const dims = hooks.getImageDims();
    if (all.length === 0) {
      workout.textContent = '';
    } else if (dims) {
      const work = spotWorkPixels(all, dims.width, dims.height);
      workout.textContent = `${all.length} spot${all.length === 1 ? '' : 's'} · `
        + `${(work / 1000).toFixed(1)} kpx corrected `
        + `(${((100 * work) / (dims.width * dims.height)).toFixed(2)} % of the frame)`;
    } else {
      workout.textContent = `${all.length} spot${all.length === 1 ? '' : 's'}`;
    }

    const sel = findSpot(selectedId);
    if (!active) {
      hint.textContent = spotHost()
        ? 'Turn the tool on, then click each speck.'
        : 'Turn the tool on to place spots. Sources are picked by '
          + 'correlation once the app hands the decoded pixels to the spot '
          + 'module; until then a new spot takes a fixed offset you can drag.';
    } else if (sel) {
      hint.textContent = (lastPickAuto === false
        ? 'The source was placed at a fixed offset, not measured — drag it onto '
          + 'clean emulsion. '
        : '')
        + 'Editing the selected spot: drag its source circle to take the patch '
        + 'from somewhere else; [ and ] resize; Delete removes it.';
    } else {
      hint.textContent = 'Click a speck to spot it. [ and ] resize the brush, '
        + 'Esc puts the tool away.';
    }
    drawnSig = signature(all);
  }

  function syncControlsToSelection(): void {
    const sel = findSpot(selectedId);
    if (!sel) return;
    brushRadius = sel.radius;
    brushFeather = sel.feather;
    brushHeal = sel.heal;
    radiusSlider.set(sel.radius * 100);
    featherSlider.set(sel.feather * 100);
    modeSel.set(sel.heal ? 'heal' : 'clone');
  }

  // -- activation ----------------------------------------------------------

  function setActive(on: boolean): void {
    if (on === active) return;
    active = on;
    toolBtn.classList.toggle('lui-active', active);
    toolBtn.title = active
      ? 'Put the spotting brush away'
      : 'Spot dust and scratches: click each speck on the print';
    if (active) {
      sec.root.classList.remove('lui-closed');
      startWatch();
    } else {
      cursor = null;
      drag = null;
      stopWatch();
    }
    renderOverlay();
    renderList();
  }

  // The stage's zoom and pan do not travel through EditState, so while the
  // overlay is up it watches the numbers it draws against and redraws when any
  // of them moves. It is five comparisons a frame and only while visible.
  let raf = 0;
  let watchKey = '';
  function watch(): void {
    const v = hooks.getView();
    const key = [
      v.zoom, v.panX, v.panY, viewport.clientWidth, viewport.clientHeight,
      window.devicePixelRatio || 1,
    ].join(',');
    if (key !== watchKey) {
      watchKey = key;
      renderOverlay();
    }
    raf = requestAnimationFrame(watch);
  }
  function startWatch(): void {
    if (raf === 0) raf = requestAnimationFrame(watch);
  }
  function stopWatch(): void {
    if (raf !== 0) { cancelAnimationFrame(raf); raf = 0; }
  }

  // Every control in the app pushes state through here, so the overlay and the
  // list redraw only when something they actually show has changed. Moving an
  // exposure slider must not rebuild fifty marker rows per frame.
  let drawnSig = '';
  function signature(list: readonly SpotRecord[]): string {
    let s = String(list.length) + '|' + (selectedId ?? '') + '|' + (hoverId ?? '');
    for (const p of list) {
      s += `|${p.id},${p.x},${p.y},${p.sx},${p.sy},${p.radius},${p.feather},${p.heal ? 1 : 0}`;
    }
    return s;
  }

  deps.addSync((s: EditState) => {
    const list = s.spots ?? [];
    if (list.length === 0) {
      selectedId = null;
      hoverId = null;
    }
    // Markers follow undo/redo and preset changes; keep the watcher running
    // whenever anything is drawn.
    if (active || (showMarkers && list.length > 0)) startWatch();
    else stopWatch();
    const sig = signature(list);
    if (sig === drawnSig) return;
    drawnSig = sig;
    renderOverlay();
    renderList();
  });

  renderList();
  renderOverlay();

  const tool: SpotTool = {
    el: overlay,
    layout: () => { renderOverlay(); },
    sync: () => { renderOverlay(); renderList(); },
    handleKey(e) {
      if (!active) return false;
      if (e.key === 'Escape') { setActive(false); return true; }
      if (e.key === '[') { nudgeRadius(1 / 1.25); return true; }
      if (e.key === ']') { nudgeRadius(1.25); return true; }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        removeSpot(selectedId);
        return true;
      }
      return false;
    },
    isActive: () => active,
    setActive,
  };

  return { section: { root: sec.root }, tool };
}
