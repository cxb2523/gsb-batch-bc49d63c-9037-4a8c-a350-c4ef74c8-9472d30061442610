// Tone curve editor: SVG, 4 channel tabs, draggable points, double-click to
// add, drag-out to remove. Curve drawn with monotone cubic (Fritsch-Carlson)
// interpolation so segments between points never overshoot.
import type { CurvePoint, EditState, ToneCurve, UiHooks } from '../types';
import { btn, clamp, el } from './dom';

type Ch = keyof ToneCurve;

const CHANNELS: { id: Ch; label: string }[] = [
  { id: 'luma', label: 'Y' },
  { id: 'r', label: 'R' },
  { id: 'g', label: 'G' },
  { id: 'b', label: 'B' },
];

const W = 276;
const H = 190;
const P = 10; // plot padding
const NS = 'http://www.w3.org/2000/svg';
const MIN_DX = 0.01;     // enforced x separation between neighbor points
const OUT_PX = 28;       // drag-out distance that removes a point

function clonePts(pts: CurvePoint[]): CurvePoint[] {
  return pts.map((p) => ({ x: Number(p.x.toFixed(4)), y: Number(p.y.toFixed(4)) }));
}

/** Fritsch-Carlson tangents for a monotone cubic Hermite spline. */
function tangents(p: CurvePoint[]): number[] {
  const n = p.length;
  const m = new Array<number>(n).fill(0);
  if (n < 2) return m;
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    d.push((p[i + 1].y - p[i].y) / Math.max(1e-6, p[i + 1].x - p[i].x));
  }
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) {
    m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const h = Math.hypot(a, b);
    if (h > 3) {
      m[i] = (3 * d[i] * a) / h;
      m[i + 1] = (3 * d[i] * b) / h;
    }
  }
  return m;
}

function evalCurve(p: CurvePoint[], m: number[], x: number): number {
  if (p.length === 0) return x;
  if (x <= p[0].x) return p[0].y;
  if (x >= p[p.length - 1].x) return p[p.length - 1].y;
  let i = 0;
  while (i < p.length - 2 && x > p[i + 1].x) i++;
  const h = Math.max(1e-6, p[i + 1].x - p[i].x);
  const t = (x - p[i].x) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  const y = (2 * t3 - 3 * t2 + 1) * p[i].y
    + (t3 - 2 * t2 + t) * h * m[i]
    + (-2 * t3 + 3 * t2) * p[i + 1].y
    + (t3 - t2) * h * m[i + 1];
  return clamp(y, 0, 1);
}

export interface CurveEditor {
  el: HTMLElement;
  sync(s: EditState): void;
  /** Redraw without a state change (the histogram backdrop moved). */
  redraw(): void;
}

export function buildCurveEditor(hooks: UiHooks): CurveEditor {
  const root = el('div', 'lui-curve');
  const tabs = el('div', 'lui-curve-tabs');
  const svg = document.createElementNS(NS, 'svg') as SVGSVGElement;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'lui-curve-svg');
  root.append(tabs, svg);

  let ch: Ch = 'luma';
  let pts: CurvePoint[] = clonePts(hooks.getState().curve.luma);
  let dragIdx = -1;
  let removed: CurvePoint | null = null;

  const tabBtns = CHANNELS.map((c) => {
    const b = btn(`lui-curve-tab lui-curve-tab-${c.id}`, c.label, () => {
      ch = c.id;
      pts = clonePts(hooks.getState().curve[ch]);
      dragIdx = -1;
      removed = null;
      updateTabs();
      draw();
    });
    tabs.append(b);
    return b;
  });
  function updateTabs(): void {
    CHANNELS.forEach((c, i) => tabBtns[i].classList.toggle('lui-active', c.id === ch));
  }
  updateTabs();

  const toX = (x: number): number => P + x * (W - 2 * P);
  const toY = (y: number): number => H - P - y * (H - 2 * P);

  function fromEvent(e: { clientX: number; clientY: number }): CurvePoint {
    const m = svg.getScreenCTM();
    let px: number;
    let py: number;
    if (m) {
      const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
      px = p.x; py = p.y;
    } else {
      const r = svg.getBoundingClientRect();
      px = ((e.clientX - r.left) / Math.max(1, r.width)) * W;
      py = ((e.clientY - r.top) / Math.max(1, r.height)) * H;
    }
    return {
      x: clamp((px - P) / (W - 2 * P), 0, 1),
      y: clamp((H - P - py) / (H - 2 * P), 0, 1),
    };
  }

  function line(x1: number, y1: number, x2: number, y2: number, cls: string): SVGLineElement {
    const l = document.createElementNS(NS, 'line');
    l.setAttribute('x1', String(x1));
    l.setAttribute('y1', String(y1));
    l.setAttribute('x2', String(x2));
    l.setAttribute('y2', String(y2));
    l.setAttribute('class', cls);
    return l;
  }

  /**
   * Faint luma silhouette behind the curve: the tonal distribution the curve
   * is being applied to, so shadow/highlight moves are made against the
   * frame's actual tones instead of an empty grid.
   */
  function backdrop(): SVGPathElement | null {
    const h = hooks.getHistogram();
    if (!h) return null;
    let max = 0;
    for (let i = 1; i < 255; i++) if (h.luma[i] > max) max = h.luma[i];
    if (max === 0) return null;
    let d = `M${toX(0).toFixed(1)} ${toY(0).toFixed(1)}`;
    for (let i = 0; i < 256; i++) {
      const v = Math.min(1, Math.sqrt(h.luma[i] / max));
      d += `L${toX(i / 255).toFixed(1)} ${toY(v).toFixed(1)}`;
    }
    d += `L${toX(1).toFixed(1)} ${toY(0).toFixed(1)}Z`;
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    p.setAttribute('class', 'lui-curve-hist');
    return p;
  }

  function draw(): void {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const bg = backdrop();
    if (bg) svg.append(bg);
    // Quarter-tone guides only: enough to place a point, quiet enough to
    // leave the curve as the loudest thing in the plot.
    for (let i = 1; i <= 3; i++) {
      const gx = P + (i / 4) * (W - 2 * P);
      const gy = P + (i / 4) * (H - 2 * P);
      svg.append(line(gx, P, gx, H - P, 'lui-curve-grid'));
      svg.append(line(P, gy, W - P, gy, 'lui-curve-grid'));
    }
    svg.append(line(toX(0), toY(0), toX(1), toY(1), 'lui-curve-diag'));
    const m = tangents(pts);
    const steps = 96;
    let d = '';
    for (let i = 0; i <= steps; i++) {
      const x = i / steps;
      const y = evalCurve(pts, m, x);
      d += `${i === 0 ? 'M' : 'L'}${toX(x).toFixed(1)} ${toY(y).toFixed(1)}`;
    }
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('class', `lui-curve-path lui-curve-path-${ch}`);
    svg.append(path);
    pts.forEach((p, i) => {
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('cx', toX(p.x).toFixed(1));
      c.setAttribute('cy', toY(p.y).toFixed(1));
      c.setAttribute('r', '4.5');
      c.setAttribute('class', `lui-curve-pt${i === dragIdx ? ' lui-active' : ''}`);
      c.setAttribute('data-idx', String(i));
      svg.append(c);
    });
  }

  function commit(): void {
    const cur = hooks.getState().curve;
    const next: ToneCurve = { ...cur, [ch]: clonePts(pts) };
    hooks.patch({ curve: next }, { mergeKey: `curve-${ch}` });
  }

  svg.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const idxAttr = (e.target as Element).getAttribute?.('data-idx');
    if (idxAttr == null) return;
    e.preventDefault();
    svg.setPointerCapture(e.pointerId);
    dragIdx = Number(idxAttr);
    removed = null;
    draw();
  });

  svg.addEventListener('pointermove', (e) => {
    if (dragIdx < 0) return;
    const r = svg.getBoundingClientRect();
    const out = e.clientX < r.left - OUT_PX || e.clientX > r.right + OUT_PX
      || e.clientY < r.top - OUT_PX || e.clientY > r.bottom + OUT_PX;
    if (out && removed === null && pts.length > 2
      && dragIdx > 0 && dragIdx < pts.length - 1) {
      removed = pts.splice(dragIdx, 1)[0];
      commit();
      draw();
      return;
    }
    if (!out && removed !== null) {
      pts.splice(dragIdx, 0, removed);
      removed = null;
    }
    if (removed !== null) return;
    const p = fromEvent(e);
    const lo = dragIdx === 0 ? 0 : pts[dragIdx - 1].x + MIN_DX;
    const hi = dragIdx === pts.length - 1 ? 1 : pts[dragIdx + 1].x - MIN_DX;
    pts[dragIdx] = { x: clamp(p.x, lo, Math.max(lo, hi)), y: p.y };
    commit();
    draw();
  });

  const endDrag = (): void => {
    if (dragIdx < 0) return;
    dragIdx = -1;
    removed = null;
    commit();
    draw();
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);

  svg.addEventListener('dblclick', (e) => {
    if ((e.target as Element).getAttribute?.('data-idx') != null) return;
    const p = fromEvent(e);
    if (pts.some((q) => Math.abs(q.x - p.x) < MIN_DX * 2)) return;
    const m = tangents(pts);
    const np: CurvePoint = { x: p.x, y: evalCurve(pts, m, p.x) };
    const i = pts.findIndex((q) => q.x > p.x);
    if (i < 0) pts.push(np); else pts.splice(i, 0, np);
    commit();
    draw();
  });

  draw();
  return {
    el: root,
    sync(s) {
      if (dragIdx >= 0) return;
      pts = clonePts(s.curve[ch]);
      draw();
    },
    redraw() {
      if (dragIdx >= 0) return;
      draw();
    },
  };
}
