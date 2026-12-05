// Pure helpers shared by env.js and by the tests. No imports: this file runs in plain Node as
// well as in the browser, so the rules below can be checked without three.js or a GPU.
//
// Both helpers are written against the *current* night factor, never against a preset name, so
// a preset blend cannot leave bloom or the shadow fit a frame behind its own state.

// Bloom scale. Day is what a sunlit scene wants; night is what the emissive lamps and windows
// are tuned for. Anything in between is a straight lerp of the night factor.
export const BLOOM_DAY = { strength: 0.12, threshold: 0.9 };
export const BLOOM_NIGHT = { strength: 0.62, threshold: 0.75 };

// The shadow frustum half-width is picked from a geometric ladder: one rung per eighth of an
// octave, so neighbouring sizes differ by about 9%. Inside a rung the texel size is constant,
// which lets the centre be snapped to whole texels without the snapped centre crawling every
// frame as the camera drifts. min/max are shares of the scene scale; ratio is the rung step.
export const SHADOW_LADDER = { min: 0.25, max: 4, ratio: Math.pow(2, 1 / 8) };

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Bloom strength and threshold for a night factor in [0, 1]. */
export function bloomFor(night) {
  const n = clamp(night, 0, 1);
  return {
    strength: BLOOM_DAY.strength + (BLOOM_NIGHT.strength - BLOOM_DAY.strength) * n,
    threshold: BLOOM_DAY.threshold + (BLOOM_NIGHT.threshold - BLOOM_DAY.threshold) * n,
  };
}

/**
 * Shadow frustum half-width for a camera distance and scene scale.
 * The returned value is one rung of the ladder, never smaller than the wanted size (so the
 * frustum still covers what the camera looks at), unless the wanted size is clamped at max.
 */
export function shadowHalfFor(distance, scale) {
  const min = scale * SHADOW_LADDER.min;
  const max = scale * SHADOW_LADDER.max;
  const wanted = clamp(distance * 0.85, min, max);
  const rungs = Math.round(Math.log(max / min) / Math.log(SHADOW_LADDER.ratio));
  const rung = clamp(Math.ceil(Math.log(wanted / min) / Math.log(SHADOW_LADDER.ratio)), 0, rungs);
  return Math.min(min * Math.pow(SHADOW_LADDER.ratio, rung), max);
}

/** Snap a world coordinate to the nearest whole shadow texel. */
export function snapToTexel(value, texel) {
  return Math.round(value / texel) * texel;
}
