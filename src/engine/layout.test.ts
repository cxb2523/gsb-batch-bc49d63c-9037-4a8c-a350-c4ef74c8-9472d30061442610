// Unit tests for the DOM-free layout math that drives glyph-atlas packing and
// the character grid.  These verify exactly the synchronization contract the
// WebGL shader depends on: power-of-two atlas, uniform grid strides that tile
// the canvas, and grid counts derived from actual (backing-store) pixels.
//
// Run with: node --test src/engine/layout.test.ts
// Node's type-stripping (>= 22.6) executes the TypeScript source directly.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { computeCellCount, computeGlyphAtlasMetrics, nextPow2 } from './layout.ts';

function isPow2(n: number): boolean {
  return n >= 1 && (n & (n - 1)) === 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// nextPow2
// ─────────────────────────────────────────────────────────────────────────────

test('nextPow2 rounds up to a power of two', () => {
  assert.equal(nextPow2(1), 1);
  assert.equal(nextPow2(2), 2);
  assert.equal(nextPow2(3), 4);
  assert.equal(nextPow2(15), 16);
  assert.equal(nextPow2(17), 32);
  assert.equal(nextPow2(128), 128);
});

// ─────────────────────────────────────────────────────────────────────────────
// computeGlyphAtlasMetrics — grid shape
// ─────────────────────────────────────────────────────────────────────────────

test('grid is square-ish and holds every character', () => {
  for (const charCount of [1, 2, 3, 4, 7, 8, 10, 16, 32, 70, 91, 100, 255]) {
    const m = computeGlyphAtlasMetrics(charCount, 8, 10);
    assert.ok(m.cols * m.rows >= charCount, `capacity >= ${charCount}`);
    assert.ok(m.cols >= m.rows, 'cols >= rows for the ceil(sqrt) packing');
    assert.equal(m.rows, Math.ceil(charCount / m.cols));
    assert.equal(m.charCount, charCount);
    // No partially empty column: the last row may be short, columns stay full.
    assert.ok(m.cols === Math.ceil(Math.sqrt(charCount)));
  }
});

test('single character yields a 1x1 grid', () => {
  const m = computeGlyphAtlasMetrics(1, 8, 10);
  assert.equal(m.cols, 1);
  assert.equal(m.rows, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// computeGlyphAtlasMetrics — power-of-two canvas
// ─────────────────────────────────────────────────────────────────────────────

test('atlas canvas is a power-of-two square large enough for all glyphs', () => {
  for (const [charCount, glyphW, glyphH] of [
    [3, 8, 10], [10, 8, 14], [70, 9, 15], [91, 8, 14], [255, 12, 20],
  ] as const) {
    const m = computeGlyphAtlasMetrics(charCount, glyphW, glyphH);
    assert.ok(isPow2(m.atlasSize), `atlasSize ${m.atlasSize} is power of two`);
    assert.ok(m.atlasSize >= m.cols * glyphW, 'width fits');
    assert.ok(m.atlasSize >= m.rows * glyphH, 'height fits');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// computeGlyphAtlasMetrics — uniform stride tiling (the core shader contract)
// ─────────────────────────────────────────────────────────────────────────────

test('cell strides uniformly tile the atlas with no leftover remainder', () => {
  for (const charCount of [1, 3, 10, 70, 91, 255]) {
    const m = computeGlyphAtlasMetrics(charCount, 8, 14);
    assert.equal(m.cellW * m.cols, m.atlasSize, 'cellW * cols === atlasSize');
    assert.equal(m.cellH * m.rows, m.atlasSize, 'cellH * rows === atlasSize');
  }
});

test('every cell is at least as large as the measured glyph', () => {
  const m = computeGlyphAtlasMetrics(70, 9, 15);
  assert.ok(m.cellW >= m.glyphW);
  assert.ok(m.cellH >= m.glyphH);
});

test('strides recompute consistently across font sizes (no stale-packing drift)', () => {
  // Simulates changing font size at runtime: every new metrics set must remain
  // self-consistent even though the POT canvas and strides change.
  const charCount = 91;
  const results = [10, 12, 16, 24].map((fontSize) => {
    const glyphW = Math.ceil(fontSize * 0.6);
    const glyphH = Math.ceil(fontSize * 1.2);
    return computeGlyphAtlasMetrics(charCount, glyphW, glyphH);
  });

  for (const m of results) {
    assert.equal(m.cellW * m.cols, m.atlasSize);
    assert.equal(m.cellH * m.rows, m.atlasSize);
    assert.ok(isPow2(m.atlasSize));
    assert.ok(m.cellW >= m.glyphW && m.cellH >= m.glyphH);
  }

  // Larger fonts must produce a >= atlas, never a smaller one.
  for (let i = 1; i < results.length; i++) {
    assert.ok(results[i].atlasSize >= results[i - 1].atlasSize);
  }
});

test('rejects invalid inputs', () => {
  assert.throws(() => computeGlyphAtlasMetrics(0, 8, 10));
  assert.throws(() => computeGlyphAtlasMetrics(4, 0, 10));
  assert.throws(() => computeGlyphAtlasMetrics(4, 8, -1));
});

// ─────────────────────────────────────────────────────────────────────────────
// computeCellCount — grid from actual backing-store pixels
// ─────────────────────────────────────────────────────────────────────────────

test('cell count divides physical pixels by cell size', () => {
  // 800x600 backing store, 8px cells
  assert.deepEqual(computeCellCount(800, 600, 8), { cols: 100, rows: 75 });
});

test('cell count floors partial cells', () => {
  assert.deepEqual(computeCellCount(805, 603, 8), { cols: 100, rows: 75 });
});

test('clamps to at least one cell even on tiny/zero canvases', () => {
  assert.deepEqual(computeCellCount(0, 0, 8), { cols: 1, rows: 1 });
  assert.deepEqual(computeCellCount(3, 3, 8), { cols: 1, rows: 1 });
});

test('DPR-scaled backing store yields a denser grid than CSS size alone', () => {
  // Same CSS size, but the real canvas is 2x physical pixels: the grid must
  // follow the physical surface (regression guard for the CSS-pixel bug).
  const cssW = 400, cssH = 304, cell = 8, dpr = 2;
  const cssGrid = computeCellCount(cssW, cssH, cell);
  const physicalGrid = computeCellCount(cssW * dpr, cssH * dpr, cell);
  assert.deepEqual(physicalGrid, { cols: 100, rows: 76 });
  assert.equal(physicalGrid.cols, cssGrid.cols * dpr);
  assert.equal(physicalGrid.rows, cssGrid.rows * dpr);
  assert.ok(physicalGrid.cols > cssGrid.cols && physicalGrid.rows > cssGrid.rows);
});

test('changing cell size at fixed pixel size changes density predictably', () => {
  assert.deepEqual(computeCellCount(800, 600, 4), { cols: 200, rows: 150 });
  assert.deepEqual(computeCellCount(800, 600, 8), { cols: 100, rows: 75 });
  assert.deepEqual(computeCellCount(800, 600, 24), { cols: 33, rows: 25 });
});

test('computeCellCount rejects invalid cell sizes', () => {
  assert.throws(() => computeCellCount(100, 100, 0));
  assert.throws(() => computeCellCount(100, 100, -5));
});
