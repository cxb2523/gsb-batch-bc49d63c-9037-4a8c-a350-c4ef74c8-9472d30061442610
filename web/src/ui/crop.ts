// Crop tool overlay: dimmed surround, rule-of-thirds grid, 8 handles + move
// region, aspect presets. Writes normalized state.crop (rotated frame space)
// live with a coalescing mergeKey; Enter/double-click applies, Esc restores
// the crop present when the tool was entered.
//
// Mapping assumption (see module report): while the crop tool is active the
// GPU renders the whole rotated frame fitted to the stage (view is reset to
// fit on entry and zoom/pan are locked), and the rotated frame is the
// axis-aligned bounding box of the orient+rotateDeg transformed image.
import type { EditState, UiHooks } from '../types';
import { btn, clamp, el } from './dom';

interface Rect { x: number; y: number; w: number; h: number }

const NS = 'http://www.w3.org/2000/svg';
const MIN_PX = 24;             // minimum crop edge in stage css px
const FULL: Rect = { x: 0, y: 0, w: 1, h: 1 };
const DIRS = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;

const ASPECTS: { label: string; ratio: number | null }[] = [
  { label: 'Free', ratio: null },
  { label: '1:1', ratio: 1 },
  { label: '3:2', ratio: 3 / 2 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '16:9', ratio: 16 / 9 },
  { label: '65:24', ratio: 65 / 24 },
];

const round4 = (v: number): number => Number(v.toFixed(4));

export interface CropTool {
  el: HTMLElement;
  enter(): void;
  leave(): void;
  layout(): void;
  sync(s: EditState): void;
  /** Returns true when the key was consumed (Enter/Escape while active). */
  handleKey(e: KeyboardEvent): boolean;
  isActive(): boolean;
}

/**
 * `viewport` is the element whose box the GPU renders into (the stage canvas,
 * which is inset from the stage so the print keeps air around it). All overlay
 * geometry is expressed in that box, and .lui-crop-overlay carries the same
 * inset, so overlay coordinates and rendered pixels stay in step.
 */
export function buildCropTool(
  viewport: HTMLElement, hooks: UiHooks, exitTool: () => void,
): CropTool {
  const root = el('div', 'lui-crop-overlay');
  root.style.display = 'none';
  const svg = document.createElementNS(NS, 'svg') as SVGSVGElement;
  svg.setAttribute('class', 'lui-crop-svg');
  const moveEl = el('div', 'lui-crop-move');
  root.append(svg, moveEl);

  const handles: Record<string, HTMLElement> = {};
  for (const d of DIRS) {
    const h = el('div', `lui-crop-handle lui-crop-h-${d}`);
    h.dataset.dir = d;
    root.append(h);
    handles[d] = h;
  }

  const bar = el('div', 'lui-crop-aspects');
  const aspectBtns = ASPECTS.map((a) => {
    const b = btn('lui-crop-aspect', a.label, () => applyAspect(a.ratio, b));
    bar.append(b);
    return b;
  });
  root.append(bar);

  let active = false;
  let rect: Rect = { ...FULL };
  let entryCrop: EditState['crop'] = null;
  let lockRatio: number | null = null; // css-px w/h, orientation already resolved

  // -- geometry ------------------------------------------------------------

  function frame(): Rect | null {
    const dims = hooks.getImageDims();
    if (!dims) return null;
    const s = hooks.getState();
    let iw = dims.width;
    let ih = dims.height;
    if (s.orient === 90 || s.orient === 270) { const t = iw; iw = ih; ih = t; }
    const th = (Math.abs(s.rotateDeg) * Math.PI) / 180;
    const bw = iw * Math.cos(th) + ih * Math.sin(th);
    const bh = iw * Math.sin(th) + ih * Math.cos(th);
    const sw = viewport.clientWidth;
    const sh = viewport.clientHeight;
    if (sw < 2 || sh < 2 || bw <= 0 || bh <= 0) return null;
    const k = Math.min(sw / bw, sh / bh);
    const fw = bw * k;
    const fh = bh * k;
    return { x: (sw - fw) / 2, y: (sh - fh) / 2, w: fw, h: fh };
  }

  function svgLine(x1: number, y1: number, x2: number, y2: number, cls: string): SVGLineElement {
    const l = document.createElementNS(NS, 'line');
    l.setAttribute('x1', String(x1));
    l.setAttribute('y1', String(y1));
    l.setAttribute('x2', String(x2));
    l.setAttribute('y2', String(y2));
    l.setAttribute('class', cls);
    return l;
  }

  function render(): void {
    const sw = viewport.clientWidth;
    const sh = viewport.clientHeight;
    svg.setAttribute('width', String(sw));
    svg.setAttribute('height', String(sh));
    svg.setAttribute('viewBox', `0 0 ${sw} ${sh}`);
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const f = frame();
    if (!f) {
      moveEl.style.display = 'none';
      for (const d of DIRS) handles[d].style.display = 'none';
      return;
    }
    const x0 = f.x + rect.x * f.w;
    const y0 = f.y + rect.y * f.h;
    const rw = rect.w * f.w;
    const rh = rect.h * f.h;

    const shade = document.createElementNS(NS, 'path');
    shade.setAttribute('d',
      `M0 0H${sw}V${sh}H0Z M${x0} ${y0}H${x0 + rw}V${y0 + rh}H${x0}Z`);
    shade.setAttribute('fill-rule', 'evenodd');
    shade.setAttribute('class', 'lui-crop-shade');
    svg.append(shade);

    for (let i = 1; i <= 2; i++) {
      svg.append(svgLine(x0 + (rw * i) / 3, y0, x0 + (rw * i) / 3, y0 + rh, 'lui-crop-grid'));
      svg.append(svgLine(x0, y0 + (rh * i) / 3, x0 + rw, y0 + (rh * i) / 3, 'lui-crop-grid'));
    }

    const border = document.createElementNS(NS, 'rect');
    border.setAttribute('x', String(x0));
    border.setAttribute('y', String(y0));
    border.setAttribute('width', String(rw));
    border.setAttribute('height', String(rh));
    border.setAttribute('class', 'lui-crop-border');
    svg.append(border);

    moveEl.style.display = '';
    moveEl.style.left = `${x0}px`;
    moveEl.style.top = `${y0}px`;
    moveEl.style.width = `${rw}px`;
    moveEl.style.height = `${rh}px`;

    const hp: Record<string, [number, number]> = {
      nw: [x0, y0], n: [x0 + rw / 2, y0], ne: [x0 + rw, y0],
      e: [x0 + rw, y0 + rh / 2], se: [x0 + rw, y0 + rh],
      s: [x0 + rw / 2, y0 + rh], sw: [x0, y0 + rh], w: [x0, y0 + rh / 2],
    };
    for (const d of DIRS) {
      handles[d].style.display = '';
      handles[d].style.left = `${hp[d][0]}px`;
      handles[d].style.top = `${hp[d][1]}px`;
    }
  }

  function commit(): void {
    const isFull = rect.x < 0.001 && rect.y < 0.001 && rect.w > 0.999 && rect.h > 0.999;
    hooks.patch({
      crop: isFull ? null : {
        x: round4(rect.x), y: round4(rect.y), w: round4(rect.w), h: round4(rect.h),
      },
    }, { mergeKey: 'crop' });
  }

  // -- aspect presets ------------------------------------------------------

  function applyAspect(ratio: number | null, activeBtn: HTMLElement): void {
    aspectBtns.forEach((b) => b.classList.toggle('lui-active', b === activeBtn));
    if (ratio === null) { lockRatio = null; return; }
    const f = frame();
    if (!f) { lockRatio = ratio; return; }
    // Orient the ratio to the frame (landscape frame gets ratio >= 1).
    const r = f.w >= f.h ? Math.max(ratio, 1 / ratio) : Math.min(ratio, 1 / ratio);
    lockRatio = r;
    let w = f.w;
    let h = w / r;
    if (h > f.h) { h = f.h; w = h * r; }
    rect = {
      x: (1 - w / f.w) / 2, y: (1 - h / f.h) / 2,
      w: w / f.w, h: h / f.h,
    };
    commit();
    render();
  }

  // -- dragging ------------------------------------------------------------

  let mode: string | null = null;
  let f0: Rect | null = null;
  let startPx: { x0: number; y0: number; x1: number; y1: number } | null = null;
  let startPtr = { x: 0, y: 0 };

  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !active) return;
    const t = e.target as HTMLElement;
    if (bar.contains(t)) return;
    const f = frame();
    if (!f) return;
    const dir = t.dataset ? t.dataset.dir : undefined;
    if (dir) mode = dir;
    else if (t === moveEl) mode = 'move';
    else return;
    e.preventDefault();
    root.setPointerCapture(e.pointerId);
    f0 = f;
    const sr = viewport.getBoundingClientRect();
    startPtr = { x: e.clientX - sr.left, y: e.clientY - sr.top };
    startPx = {
      x0: f.x + rect.x * f.w, y0: f.y + rect.y * f.h,
      x1: f.x + (rect.x + rect.w) * f.w, y1: f.y + (rect.y + rect.h) * f.h,
    };
  });

  root.addEventListener('pointermove', (e) => {
    if (!mode || !f0 || !startPx) return;
    const f = f0;
    const sr = viewport.getBoundingClientRect();
    const px = e.clientX - sr.left;
    const py = e.clientY - sr.top;
    let { x0, y0, x1, y1 } = startPx;

    if (mode === 'move') {
      const w = x1 - x0;
      const h = y1 - y0;
      x0 = clamp(x0 + (px - startPtr.x), f.x, f.x + f.w - w);
      y0 = clamp(y0 + (py - startPtr.y), f.y, f.y + f.h - h);
      x1 = x0 + w;
      y1 = y0 + h;
    } else {
      const cx = clamp(px, f.x, f.x + f.w);
      const cy = clamp(py, f.y, f.y + f.h);
      const hasW = mode.includes('w');
      const hasE = mode.includes('e');
      const hasN = mode.includes('n');
      const hasS = mode.includes('s');
      if (hasW) x0 = Math.min(cx, x1 - MIN_PX);
      if (hasE) x1 = Math.max(cx, x0 + MIN_PX);
      if (hasN) y0 = Math.min(cy, y1 - MIN_PX);
      if (hasS) y1 = Math.max(cy, y0 + MIN_PX);

      if (lockRatio !== null) {
        const r = lockRatio;
        if ((hasW || hasE) && (hasN || hasS)) {
          // Corner: anchor is the opposite corner; follow the dominant axis.
          const ax = hasW ? startPx.x1 : startPx.x0;
          const ay = hasN ? startPx.y1 : startPx.y0;
          let w = Math.max(Math.abs(cx - ax), Math.abs(cy - ay) * r, MIN_PX);
          const availX = hasW ? ax - f.x : f.x + f.w - ax;
          const availY = hasN ? ay - f.y : f.y + f.h - ay;
          w = Math.min(w, availX, availY * r);
          const h = w / r;
          x0 = hasW ? ax - w : ax;
          x1 = hasW ? ax : ax + w;
          y0 = hasN ? ay - h : ay;
          y1 = hasN ? ay : ay + h;
        } else if (hasW || hasE) {
          // Edge: keep the vertical center, derive height from width.
          let w = x1 - x0;
          const cyc = (startPx.y0 + startPx.y1) / 2;
          let h = w / r;
          const maxH = 2 * Math.min(cyc - f.y, f.y + f.h - cyc);
          if (h > maxH) {
            h = maxH;
            w = h * r;
            if (hasW) x0 = x1 - w; else x1 = x0 + w;
          }
          y0 = cyc - h / 2;
          y1 = cyc + h / 2;
        } else {
          let h = y1 - y0;
          const cxc = (startPx.x0 + startPx.x1) / 2;
          let w = h * r;
          const maxW = 2 * Math.min(cxc - f.x, f.x + f.w - cxc);
          if (w > maxW) {
            w = maxW;
            h = w / r;
            if (hasN) y0 = y1 - h; else y1 = y0 + h;
          }
          x0 = cxc - w / 2;
          x1 = cxc + w / 2;
        }
      }
    }

    rect = {
      x: clamp((x0 - f.x) / f.w, 0, 1),
      y: clamp((y0 - f.y) / f.h, 0, 1),
      w: clamp((x1 - x0) / f.w, 0.005, 1),
      h: clamp((y1 - y0) / f.h, 0.005, 1),
    };
    if (rect.x + rect.w > 1) rect.w = 1 - rect.x;
    if (rect.y + rect.h > 1) rect.h = 1 - rect.y;
    commit();
    render();
  });

  const endDrag = (): void => { mode = null; f0 = null; startPx = null; };
  root.addEventListener('pointerup', endDrag);
  root.addEventListener('pointercancel', endDrag);

  root.addEventListener('dblclick', (e) => {
    if (active && e.target === moveEl) apply();
  });

  // -- lifecycle -----------------------------------------------------------

  function apply(): void {
    // Live-patched during the drag; applying is just leaving the tool.
    exitTool();
  }

  function cancel(): void {
    hooks.patch({ crop: entryCrop }, { mergeKey: 'crop' });
    exitTool();
  }

  function enter(): void {
    active = true;
    const s = hooks.getState();
    entryCrop = s.crop ? { ...s.crop } : null;
    rect = s.crop ? { ...s.crop } : { ...FULL };
    lockRatio = null;
    aspectBtns.forEach((b, i) => b.classList.toggle('lui-active', i === 0));
    root.style.display = '';
    render();
  }

  function leave(): void {
    active = false;
    mode = null;
    f0 = null;
    startPx = null;
    root.style.display = 'none';
  }

  return {
    el: root,
    enter,
    leave,
    layout: () => { if (active) render(); },
    sync(s) {
      if (!active || mode) return;
      rect = s.crop ? { ...s.crop } : { ...FULL };
      render();
    },
    handleKey(e) {
      if (!active) return false;
      if (e.key === 'Enter') { apply(); return true; }
      if (e.key === 'Escape') { cancel(); return true; }
      return false;
    },
    isActive: () => active,
  };
}
