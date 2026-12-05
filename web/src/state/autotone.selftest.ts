// Auto-tone algorithm checks. Run: node web/src/state/autotone.selftest.ts
// Module specifier is built at runtime: extensionless static imports do not
// resolve under node, and literal '.ts' specifiers are rejected by the frozen
// tsconfig (same pattern as the sibling module selftests).
const mod = (await import('./autotone' + '.ts')) as typeof import('./autotone');
const { computeAutoTone, toneStats, LOG_LUMA_BINS, LOG_LUMA_MIN, LOG_LUMA_MAX } = mod;

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) { passed++; } else { failed++; console.error(`FAIL ${name} ${detail}`); }
}

function binOf(log2v: number): number {
  const scale = (LOG_LUMA_BINS - 1) / (LOG_LUMA_MAX - LOG_LUMA_MIN);
  return Math.min(LOG_LUMA_BINS - 1, Math.max(0, Math.round((log2v - LOG_LUMA_MIN) * scale)));
}

/** Histogram of a scene whose luminance is uniform over [lo, hi] stops. */
function ramp(loLog2: number, hiLog2: number, count = 100000, black = 0): Uint32Array {
  const bins = new Uint32Array(LOG_LUMA_BINS);
  bins[0] = black;
  for (let i = 0; i < count; i++) {
    bins[binOf(loLog2 + ((hiLog2 - loLog2) * i) / (count - 1))] += 1;
  }
  return bins;
}

const GREY = Math.log2(0.18);

// --- statistics -----------------------------------------------------------
{
  const s = toneStats(ramp(-6, -1));
  check('median of a symmetric ramp sits mid-range', Math.abs(s.anchorLog2 - -3.5) < 0.1,
    `${s.anchorLog2}`);
  check('range spans the ramp', Math.abs(s.rangeStops - 4.85) < 0.35, `${s.rangeStops}`);
  check('highlight percentile near the top', Math.abs(s.highlightLog2 - -1) < 0.15,
    `${s.highlightLog2}`);
}
{
  // Black background must not drag the anchor: bin 0 is excluded as non-scene.
  const withBlack = toneStats(ramp(-6, -1, 100000, 900000));
  const without = toneStats(ramp(-6, -1, 100000, 0));
  check('black pixels do not move the anchor',
    Math.abs(withBlack.anchorLog2 - without.anchorLog2) < 1e-9);
}

// --- exposure correction --------------------------------------------------
{
  // Underexposed by 3 stops: anchor at grey-3, highlights have room.
  const t = computeAutoTone(ramp(GREY - 5, GREY - 1));
  check('underexposed frame gets a positive correction', t.exposureEv > 0.5, `${t.exposureEv}`);
  const corrected = t.stats.anchorLog2 + t.exposureEv;
  check('corrected anchor lands near middle grey', Math.abs(corrected - GREY) < 0.6,
    `${corrected} vs ${GREY}`);
  check('correction does not clip the highlights',
    t.stats.highlightLog2 + t.exposureEv <= Math.log2(1.15) + 1e-6,
    `${t.stats.highlightLog2 + t.exposureEv}`);
}
{
  // Overexposed by 2 stops: correction must be negative.
  const t = computeAutoTone(ramp(GREY, GREY + 4));
  check('overexposed frame gets a negative correction', t.exposureEv < -0.5, `${t.exposureEv}`);
}
{
  // Already correct: near no-op.
  const t = computeAutoTone(ramp(GREY - 2, GREY + 2));
  check('well-exposed frame is nearly a no-op', Math.abs(t.exposureEv) < 0.75, `${t.exposureEv}`);
}
{
  // A dark frame whose highlights are already at white: exposure must not
  // brighten it into clipping; recovery does the work instead.
  const bins = ramp(GREY - 4, GREY - 3, 100000);
  bins[binOf(0.2)] = 3000; // a bright specular tail near sensor white
  const t = computeAutoTone(bins);
  // The specular tail already sits at/above the ceiling, so no exposure can
  // rescue it; the requirement is that auto-tone refuses to push the frame any
  // further into clipping even though the midtones beg for +3.5 EV.
  check('highlight ceiling caps the lift', t.exposureEv <= 0 + 1e-9, `${t.exposureEv}`);
  check('clipped frame is not driven deeper into clipping',
    t.stats.highlightLog2 + t.exposureEv
      <= Math.max(t.stats.highlightLog2, Math.log2(1.15)) + 1e-6,
    `${t.stats.highlightLog2 + t.exposureEv}`);
  check('denied lift becomes highlight recovery', t.highlights < 0, `${t.highlights}`);
  check('denied lift becomes shadow lift', t.shadows > 0, `${t.shadows}`);
}
{
  // Very wide dynamic range: recovery even without an exposure constraint.
  const t = computeAutoTone(ramp(GREY - 7, GREY + 4));
  check('wide-range scene pulls highlights', t.highlights < 0, `${t.highlights}`);
  check('wide-range scene lifts shadows', t.shadows > 0, `${t.shadows}`);
  check('shadow lift is paired with a black point', t.blacks < 0, `${t.blacks}`);
}
{
  // Narrow-range, correctly exposed scene needs no local work.
  const t = computeAutoTone(ramp(GREY - 1, GREY + 1));
  check('narrow-range scene leaves regions alone', t.highlights === 0 && t.shadows === 0,
    `${t.highlights}/${t.shadows}`);
}

// --- bounds and degenerate input ------------------------------------------
{
  const t = computeAutoTone(new Uint32Array(LOG_LUMA_BINS));
  check('empty histogram is a no-op',
    t.exposureEv === 0 && t.highlights === 0 && t.shadows === 0 && t.blacks === 0);
}
{
  const allBlack = new Uint32Array(LOG_LUMA_BINS);
  allBlack[0] = 50000;
  const t = computeAutoTone(allBlack);
  check('all-black frame is a no-op (no scene content)', t.exposureEv === 0, `${t.exposureEv}`);
}
{
  // Extreme underexposure must stay inside the slider range.
  const t = computeAutoTone(ramp(-13, -12));
  check('exposure stays within +-5 EV', t.exposureEv <= 5 && t.exposureEv >= -5, `${t.exposureEv}`);
}
{
  const t = computeAutoTone(ramp(1.0, 1.9));
  check('negative exposure stays within range', t.exposureEv >= -5, `${t.exposureEv}`);
}
{
  // Every field must land inside the contract's UI ranges.
  for (const [lo, hi] of [[-13, -12], [-8, -2], [-3, 1], [0, 1.9], [-10, 1.5]]) {
    const t = computeAutoTone(ramp(lo, hi));
    check(`ranges valid for scene ${lo}..${hi}`,
      t.exposureEv >= -5 && t.exposureEv <= 5
      && t.highlights >= -100 && t.highlights <= 100
      && t.shadows >= -100 && t.shadows <= 100
      && t.blacks >= -100 && t.blacks <= 100
      && Number.isFinite(t.exposureEv),
      JSON.stringify(t));
  }
}
{
  // Monotonicity: a darker scene must never get a smaller correction.
  let prev = Infinity;
  for (let shift = 0; shift <= 6; shift++) {
    const t = computeAutoTone(ramp(GREY - 1 - shift, GREY + 1 - shift));
    check(`darker scene gets at least as much lift (shift ${shift})`, t.exposureEv >= prev - 1e-6
      || shift === 0, `${t.exposureEv} vs ${prev}`);
    prev = shift === 0 ? -Infinity : t.exposureEv;
  }
}

console.log(`autotone selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  const proc = (globalThis as Record<string, unknown>).process as { exitCode?: number } | undefined;
  if (proc) proc.exitCode = 1;
}

export {}; // top-level await requires module scope under the frozen tsconfig
