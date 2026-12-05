// Auto-tone: derive exposure and tone-region corrections from the scene-linear
// log-luminance histogram produced by rawcore's log_luma_histogram.
//
// The approach is photographic rather than cosmetic. A well-exposed negative
// places the scene's midtone anchor at middle grey (0.18 linear) and keeps
// specular highlights inside the medium's shoulder. So:
//
//   1. Anchor on the median of the *subject* distribution rather than the mean
//      luminance: the mean is dragged around by large dark or blown regions
//      (backlit skies, black backgrounds), the median is not.
//   2. Compute the exposure that moves the anchor to middle grey.
//   3. Clamp that exposure so the highlight percentile does not push past the
//      clipping ceiling. Highlight detail cannot be recovered after clipping,
//      midtone brightness can always be lifted afterwards, so the highlight
//      constraint wins whenever the two disagree.
//   4. Where the scene's dynamic range exceeds what the ceiling allows, spend
//      the difference on highlight recovery and shadow lift instead of pushing
//      exposure into clipping - the same trade a printer makes with dodging
//      and burning.
//
// All histogram maths is pure and unit-tested; nothing here touches the DOM,
// the GPU or the store.

import type { EditState } from '../types';

/** Mirrors the Rust constants in crates/rawcore/src/lib.rs. */
export const LOG_LUMA_BINS = 512;
export const LOG_LUMA_MIN = -14;
export const LOG_LUMA_MAX = 2;

/** Scene-linear middle grey, in stops relative to sensor white. */
const MIDDLE_GREY_LOG2 = Math.log2(0.18);
/**
 * Highlight ceiling in stops. Slightly above 1.0 sensor white: a handful of
 * specular pixels are allowed to clip (they carry no detail), which stops a
 * single sun glint from underexposing an entire frame.
 */
const HIGHLIGHT_CEILING_LOG2 = Math.log2(1.15);
/** Percentile treated as "the highlights" for the clipping constraint. */
const HIGHLIGHT_PCT = 0.995;
/** Percentile treated as "the shadows" for dynamic-range analysis. */
const SHADOW_PCT = 0.02;
/** Exposure range offered by the UI, in stops. */
const EV_LIMIT = 5;

export interface ToneStats {
  /** Total sample count in the histogram. */
  total: number;
  /** Median log2 luminance of the subject distribution. */
  anchorLog2: number;
  /** Highlight percentile in log2 luminance. */
  highlightLog2: number;
  /** Shadow percentile in log2 luminance. */
  shadowLog2: number;
  /** Scene dynamic range between the shadow and highlight percentiles, stops. */
  rangeStops: number;
}

export interface AutoTone {
  exposureEv: number;
  highlights: number;
  shadows: number;
  blacks: number;
  stats: ToneStats;
}

function binToLog2(bin: number): number {
  return LOG_LUMA_MIN + (bin * (LOG_LUMA_MAX - LOG_LUMA_MIN)) / (LOG_LUMA_BINS - 1);
}

/**
 * Percentile of the histogram in log2 luminance. `bins[0]` collects black and
 * non-finite pixels, which are not scene content; it is excluded so that a
 * letterboxed or black-background frame is analysed on its subject alone.
 */
function percentileLog2(bins: Uint32Array | number[], pct: number): number {
  let total = 0;
  for (let i = 1; i < bins.length; i++) total += bins[i];
  if (total === 0) return MIDDLE_GREY_LOG2;
  const target = total * pct;
  let acc = 0;
  for (let i = 1; i < bins.length; i++) {
    acc += bins[i];
    if (acc >= target) return binToLog2(i);
  }
  return binToLog2(bins.length - 1);
}

export function toneStats(bins: Uint32Array | number[]): ToneStats {
  let total = 0;
  for (let i = 1; i < bins.length; i++) total += bins[i];
  const anchorLog2 = percentileLog2(bins, 0.5);
  const highlightLog2 = percentileLog2(bins, HIGHLIGHT_PCT);
  const shadowLog2 = percentileLog2(bins, SHADOW_PCT);
  return {
    total,
    anchorLog2,
    highlightLog2,
    shadowLog2,
    rangeStops: highlightLog2 - shadowLog2,
  };
}

/**
 * Compute an auto-tone correction from a scene-linear log-luminance histogram.
 * Returns the edit-state fields to patch; an empty histogram yields a no-op.
 */
export function computeAutoTone(bins: Uint32Array | number[]): AutoTone {
  const stats = toneStats(bins);
  if (stats.total === 0) {
    return { exposureEv: 0, highlights: 0, shadows: 0, blacks: 0, stats };
  }

  // 1. Exposure that lands the midtone anchor on middle grey.
  const wanted = MIDDLE_GREY_LOG2 - stats.anchorLog2;
  // 2. Exposure at which the highlight percentile reaches the ceiling.
  const highlightRoom = HIGHLIGHT_CEILING_LOG2 - stats.highlightLog2;
  // The highlight constraint only ever *reduces* a positive correction; it must
  // not force a brightening of an already-clipped frame (that is the highlight
  // recovery slider's job, below).
  const exposureEv = clamp(Math.min(wanted, Math.max(highlightRoom, wanted < 0 ? wanted : 0)),
    -EV_LIMIT, EV_LIMIT);

  // 3. Whatever midtone lift the highlight ceiling denied is recovered locally:
  //    pull highlights down and lift shadows rather than clipping the frame.
  const denied = Math.max(0, wanted - exposureEv);
  // 4. Wide-range scenes need recovery even when exposure was not constrained
  //    (a 12-stop scene cannot fit a print's ~7 stops without local work).
  const EXCESS_RANGE_START = 8;
  const excessRange = Math.max(0, stats.rangeStops - EXCESS_RANGE_START);

  const highlights = clamp(-(denied * 22 + excessRange * 7), -70, 0);
  const shadows = clamp(denied * 18 + excessRange * 6, 0, 60);
  // A touch of black point restores the contrast that shadow lifting costs,
  // scaled to the lift so a flat correction never crushes an already-dark frame.
  const blacks = clamp(-shadows * 0.18, -15, 0);

  return {
    exposureEv: round2(exposureEv),
    highlights: Math.round(highlights),
    shadows: Math.round(shadows),
    blacks: Math.round(blacks),
    stats,
  };
}

/** The subset of EditState an auto-tone patch touches. */
export function autoTonePatch(t: AutoTone): Partial<EditState> {
  return {
    exposureEv: t.exposureEv,
    highlights: t.highlights,
    shadows: t.shadows,
    blacks: t.blacks,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Quantize to the exposure slider's 0.01-stop step, rounding toward zero so a
 * correction constrained by the highlight ceiling cannot be rounded back over
 * it. A hundredth of a stop is invisible; a clipped highlight is not.
 */
function round2(v: number): number {
  return (v < 0 ? Math.ceil(v * 100) : Math.floor(v * 100)) / 100;
}
