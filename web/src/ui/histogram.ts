// Histogram (soft additive r/g/b fills + luma hairline + clipping markers)
// and the two-line image identity/exposure readout beneath it.
import type { UiHooks } from '../types';
import { el } from './dom';

const CSS_H = 104;
const TOP = 9;            // headroom so the tallest bin is not cut off flat
// A bin at the very end counts as clipped once it holds this share of the
// frame's pixels; below that a few stray samples must not light the marker.
const CLIP_FRACTION = 0.001;

export interface HistogramView {
  el: HTMLElement;
  redraw(): void;
  syncMeta(): void;
}

export function buildHistogram(hooks: UiHooks): HistogramView {
  const wrap = el('div', 'lui-hist');
  const plot = el('div', 'lui-hist-plot');
  const canvas = el('canvas', 'lui-hist-canvas');
  // Clipping markers are DOM, so their appearance animates through CSS
  // instead of needing an animation loop inside the draw path.
  const clipLow = el('span', 'lui-hist-clip lui-hist-clip-low');
  clipLow.title = 'Shadow clipping';
  const clipHigh = el('span', 'lui-hist-clip lui-hist-clip-high');
  clipHigh.title = 'Highlight clipping';
  plot.append(canvas, clipLow, clipHigh);
  const meta = el('div', 'lui-hist-meta', 'No image');
  const exif = el('div', 'lui-hist-exif');
  wrap.append(plot, meta, exif);

  let colors: {
    r: string; g: string; b: string; luma: string; bg: string; edge: string;
  } | null = null;

  function resolveColors(): void {
    const cs = getComputedStyle(canvas);
    const pick = (name: string, fallback: string): string =>
      cs.getPropertyValue(name).trim() || fallback;
    colors = {
      r: pick('--lui-chan-r', '#a63b31'),
      g: pick('--lui-chan-g', '#48853f'),
      b: pick('--lui-chan-b', '#4462a8'),
      luma: pick('--lum-text', '#ddd9d2'),
      bg: pick('--lum-stage', '#060607'),
      edge: pick('--lum-text-faint', '#605c54'),
    };
  }

  function redraw(): void {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    if (w < 4) return;
    const pw = Math.round(w * dpr);
    const ph = Math.round(CSS_H * dpr);
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (!colors) resolveColors();
    const c = colors!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, CSS_H);
    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, w, CSS_H);
    const h = hooks.getHistogram();
    if (!h) {
      clipLow.classList.remove('lui-on');
      clipHigh.classList.remove('lui-on');
      return;
    }

    // Normalize on interior bins so full-black/full-white spikes don't flatten
    // the rest; fall back to the full range if the interior is empty.
    let max = 0;
    let total = 0;
    for (let i = 1; i < 255; i++) {
      if (h.r[i] > max) max = h.r[i];
      if (h.g[i] > max) max = h.g[i];
      if (h.b[i] > max) max = h.b[i];
      if (h.luma[i] > max) max = h.luma[i];
    }
    for (let i = 0; i < 256; i++) total += h.luma[i];
    if (max === 0) {
      for (let i = 0; i < 256; i++) {
        max = Math.max(max, h.r[i], h.g[i], h.b[i], h.luma[i]);
      }
    }
    if (max === 0) return;

    const yOf = (v: number): number =>
      CSS_H - Math.min(1, Math.sqrt(v / max)) * (CSS_H - TOP);

    // Additive channel fills at a gentle alpha: three equal channels land on a
    // mid grey rather than blowing out to white, so neutral and coloured
    // regions of the frame stay tellable apart.
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.46;
    const chans: [Uint32Array, string][] = [[h.r, c.r], [h.g, c.g], [h.b, c.b]];
    for (const [bins, color] of chans) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(0, CSS_H);
      for (let i = 0; i < 256; i++) ctx.lineTo((i / 255) * w, yOf(bins[i]));
      ctx.lineTo(w, CSS_H);
      ctx.closePath();
      ctx.fill();
    }

    // Luma as a hairline over the fills — the reading line, not another mass.
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 0.62;
    ctx.strokeStyle = c.luma;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * w;
      const y = yOf(h.luma[i]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Endpoints: hairlines on the black and white points, nothing in between.
    ctx.globalAlpha = 0.5;
    ctx.strokeStyle = c.edge;
    ctx.beginPath();
    ctx.moveTo(0.5, 0);
    ctx.lineTo(0.5, CSS_H);
    ctx.moveTo(w - 0.5, 0);
    ctx.lineTo(w - 0.5, CSS_H);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const limit = Math.max(1, total * CLIP_FRACTION);
    const lowClipped = h.r[0] > limit || h.g[0] > limit || h.b[0] > limit;
    const highClipped = h.r[255] > limit || h.g[255] > limit || h.b[255] > limit;
    clipLow.classList.toggle('lui-on', lowClipped);
    clipHigh.classList.toggle('lui-on', highClipped);
  }

  function trimNum(v: number): string {
    return String(Number(v.toFixed(1)));
  }

  /** Identity on the first line, exposure on the second: two short reads. */
  function syncMeta(): void {
    const m = hooks.getImageMeta();
    if (!m) {
      meta.textContent = 'No image';
      exif.textContent = '';
      return;
    }
    const dims = hooks.getImageDims();
    const cam = `${m.camera_make} ${m.camera_model}`.trim();
    const id: string[] = [];
    if (cam) id.push(cam);
    if (dims) id.push(`${dims.width}×${dims.height}`);
    meta.textContent = id.length ? id.join('  ·  ') : 'No metadata';

    const shot: string[] = [];
    if (m.iso !== null) shot.push(`ISO ${m.iso}`);
    if (m.exposure_time_s !== null && m.exposure_time_s > 0) {
      shot.push(m.exposure_time_s >= 1
        ? `${trimNum(m.exposure_time_s)} s`
        : `1/${Math.round(1 / m.exposure_time_s)} s`);
    }
    if (m.f_number !== null) shot.push(`f/${trimNum(m.f_number)}`);
    if (m.focal_mm !== null) shot.push(`${trimNum(m.focal_mm)} mm`);
    exif.textContent = shot.join('  ·  ');
  }

  return { el: wrap, redraw, syncMeta };
}
