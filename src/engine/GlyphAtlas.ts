// GlyphAtlas — renders all characters in a charset onto a single HTMLCanvasElement
// (white-on-black, power-of-two dimensions) so they can be uploaded once as a
// WebGL texture.  The canvas is not appended to the DOM.
//
// Atlas layout: glyphs are packed left-to-right, top-to-bottom in a square-ish
// grid whose cells *uniformly* tile the power-of-two canvas.  Index 0 =
// charset[0] (densest character), index N-1 = charset[N-1] (sparest).
//
// The packing metrics come from the DOM-free computeGlyphAtlasMetrics() helper
// in layout.ts, which is also the reference used by the renderer and the unit
// tests, so CPU drawing and GPU indexing can never disagree.

import type { GlyphMetrics } from './types';
import { computeGlyphAtlasMetrics } from './layout';

export interface GlyphAtlasConfig {
  /** Characters sorted dense-to-sparse. */
  charset: string;
  fontSize: number;
  fontFamily: string;
}

export class GlyphAtlas {
  readonly canvas: HTMLCanvasElement;
  readonly metrics: GlyphMetrics;

  constructor(config: GlyphAtlasConfig) {
    const { charset, fontSize, fontFamily } = config;

    // Deduplicate while preserving order
    const chars = [...new Set([...charset])];
    const charCount = chars.length;
    if (charCount === 0) throw new Error('[GlyphAtlas] charset must contain at least one character');

    // Probe glyph dimensions using an off-screen measurement canvas
    const probe = document.createElement('canvas');
    probe.width  = 64;
    probe.height = 64;
    const probe2d = probe.getContext('2d');
    if (!probe2d) throw new Error('[GlyphAtlas] 2D canvas context unavailable');

    const fontSpec = `${fontSize}px ${fontFamily}`;
    probe2d.font = fontSpec;

    // Use 'M' as the reference character — it is the widest in most monospace fonts
    const glyphW = Math.max(1, Math.ceil(probe2d.measureText('M').width));
    // Line height = 1.2× font size is the standard CSS default
    const glyphH = Math.max(1, Math.ceil(fontSize * 1.2));

    // Grid + power-of-two sizing, including the uniform per-cell strides
    const metrics = computeGlyphAtlasMetrics(charCount, glyphW, glyphH);
    const { cols, cellW, cellH, atlasSize } = metrics;

    // Build the atlas canvas (not added to DOM)
    const canvas = document.createElement('canvas');
    canvas.width  = atlasSize;
    canvas.height = atlasSize;

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('[GlyphAtlas] 2D canvas context unavailable');

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, atlasSize, atlasSize);
    ctx.fillStyle    = '#ffffff';
    ctx.font         = fontSpec;
    ctx.textBaseline = 'top';

    // Draw each glyph at its uniform cell origin.  Using cellW/cellH (not the
    // raw glyph dimensions) keeps the 2D packing identical to the uniform grid
    // the fragment shader walks when it indexes glyphs by (col, row).
    chars.forEach((ch, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      ctx.fillText(ch, col * cellW, row * cellH);
    });

    this.canvas  = canvas;
    this.metrics = metrics;
  }
}
