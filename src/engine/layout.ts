// Pure, DOM-free layout math shared by GlyphAtlas and AsciiRenderer.
//
// Keeping every grid/atlas dimension calculation in one place guarantees that
// the CPU-side atlas packing and the GPU-side shader indexing can never drift
// apart: both consume exactly these numbers.  Nothing in here touches the DOM
// or WebGL, so it can be unit-tested directly with node:test.

import type { GlyphMetrics } from './types';

/** Smallest power of two >= n (n >= 1). */
export function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Compute the packing metrics for a glyph atlas.
 *
 * Glyphs are laid out left-to-right, top-to-bottom in a square-ish grid.  The
 * atlas canvas is a single power-of-two square, and — critically — every grid
 * cell has a *uniform* stride (`cellW` × `cellH`) that exactly tiles the
 * canvas: `cellW * cols === atlasSize` and `cellH * rows === atlasSize`.  The
 * shader addresses glyphs purely by (col, row) index assuming this uniform
 * tiling, so drawing must use these same strides rather than the raw glyph
 * dimensions, otherwise every glyph past index 0 samples at the wrong offset.
 *
 * @param charCount Number of unique characters to pack (must be >= 1).
 * @param glyphW    Measured glyph width in pixels.
 * @param glyphH    Measured glyph height in pixels.
 */
export function computeGlyphAtlasMetrics(
  charCount: number,
  glyphW: number,
  glyphH: number,
): GlyphMetrics {
  if (!Number.isFinite(charCount) || charCount < 1) {
    throw new Error(`[layout] charCount must be >= 1, got ${charCount}`);
  }
  if (!(glyphW >= 1) || !(glyphH >= 1)) {
    throw new Error(`[layout] glyph dimensions must be >= 1, got ${glyphW}x${glyphH}`);
  }

  // Square-ish grid: enough columns/rows to hold every character.
  const cols = Math.ceil(Math.sqrt(charCount));
  const rows = Math.ceil(charCount / cols);

  // Power-of-two square canvas large enough for the measured glyphs.
  const atlasSize = nextPow2(Math.max(cols * glyphW, rows * glyphH));

  // Uniform cell strides that exactly partition the POT canvas.  Each cell is
  // at least as large as the glyph it holds, so nothing is clipped.
  const cellW = atlasSize / cols;
  const cellH = atlasSize / rows;

  return { glyphW, glyphH, cols, rows, cellW, cellH, atlasSize, charCount };
}

/**
 * Number of character columns/rows for a canvas, derived from its *actual
 * backing-store pixel dimensions* (not CSS dimensions) and the cell size.
 *
 * The same function feeds the shader's `uCellCount` uniform and the CPU-side
 * ASCII text readback, so the on-screen grid and the exported text always
 * agree.  The result is clamped to at least one cell in each direction so a
 * zero-sized canvas can never produce a division by zero.
 */
export function computeCellCount(
  pixelWidth: number,
  pixelHeight: number,
  cellSize: number,
): { cols: number; rows: number } {
  if (!(cellSize >= 1)) {
    throw new Error(`[layout] cellSize must be >= 1, got ${cellSize}`);
  }
  const cols = Math.max(1, Math.floor(pixelWidth / cellSize));
  const rows = Math.max(1, Math.floor(pixelHeight / cellSize));
  return { cols, rows };
}
