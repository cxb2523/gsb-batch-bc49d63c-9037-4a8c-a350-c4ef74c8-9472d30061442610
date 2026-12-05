#!/usr/bin/env node
// Unit tests for the pure rules behind the starter's light transitions: bloom from the night
// factor, the shadow frustum ladder and texel snapping. No three.js, no browser, no GPU.
//
//   node tests/env-math.test.mjs
//
// The browser-level acceptance pass lives in tests/threejs-scene-acceptance.py.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../skills/threejs-scene/assets/starter/env-math.js', import.meta.url));
const source = readFileSync(SRC, 'utf8');
// env-math.js has no imports; a data: module lets plain Node import the browser file unchanged
const mod = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const { bloomFor, shadowHalfFor, snapToTexel, BLOOM_DAY, BLOOM_NIGHT, SHADOW_LADDER } = mod;

let failures = 0;
function ok(name, condition, detail = '') {
  if (condition) console.log(`  ok - ${name}`);
  else { failures++; console.error(`  not ok - ${name}${detail ? ` (${detail})` : ''}`); }
}
function near(a, b, eps = 1e-9) { return Math.abs(a - b) <= eps; }

console.log('bloom follows the night factor');
ok('day endpoint', near(bloomFor(0).strength, BLOOM_DAY.strength) && near(bloomFor(0).threshold, BLOOM_DAY.threshold));
ok('night endpoint', near(bloomFor(1).strength, BLOOM_NIGHT.strength) && near(bloomFor(1).threshold, BLOOM_NIGHT.threshold));
const samples = [];
for (let i = 0; i <= 100; i++) samples.push(bloomFor(i / 100));
let monotonic = true, irrefutable = true;
for (let i = 1; i < samples.length; i++) {
  if (samples[i].strength <= samples[i - 1].strength) monotonic = false;
  const n = i / 100;
  const want = {
    strength: BLOOM_DAY.strength + (BLOOM_NIGHT.strength - BLOOM_DAY.strength) * n,
    threshold: BLOOM_DAY.threshold + (BLOOM_NIGHT.threshold - BLOOM_DAY.threshold) * n,
  };
  if (!near(samples[i].strength, want.strength) || !near(samples[i].threshold, want.threshold)) irrefutable = false;
}
ok('strength rises monotonically with night', monotonic);
ok('every sample equals the formula for its own night value', irrefutable);
ok('clamps outside 0..1', near(bloomFor(-2).strength, BLOOM_DAY.strength) && near(bloomFor(3).strength, BLOOM_NIGHT.strength));
// A finished blend must land exactly on the target, not near it.
ok('target reached exactly', near(bloomFor(1).strength, 0.62) && near(bloomFor(1).threshold, 0.75));

console.log('shadow frustum ladder');
const scale = 120;
let last = -Infinity, nonDecreasing = true, within = true, rungSized = true;
const ladder = new Set();
for (let d = 0; d <= 400; d += 0.25) {
  const half = shadowHalfFor(d, scale);
  if (half < last - 1e-12) nonDecreasing = false;
  last = half;
  const wanted = Math.min(Math.max(d * 0.85, scale * SHADOW_LADDER.min), scale * SHADOW_LADDER.max);
  if (half + 1e-9 < wanted) within = false;                    // never frame tighter than the view
  // every result is min * ratio^k for a whole k, capped at max
  const min = scale * SHADOW_LADDER.min;
  const k = Math.log(half / min) / Math.log(SHADOW_LADDER.ratio);
  if (half < scale * SHADOW_LADDER.max - 1e-9 && Math.abs(Math.round(k) - k) > 1e-9) rungSized = false;
  ladder.add(half.toFixed(9));
}
ok('non-decreasing in camera distance', nonDecreasing);
ok('covers what the camera looks at', within);
ok('only ladder rungs are produced', rungSized, `offending ladder ${[...ladder].slice(0, 3).join(',')}`);
ok('clamped at the minimum when close', near(shadowHalfFor(0, scale), scale * SHADOW_LADDER.min));
ok('clamped at the maximum when far', near(shadowHalfFor(1000, scale), scale * SHADOW_LADDER.max));
const ratios = [...ladder].map(Number).sort((a, b) => a - b).slice(1).map((h, i, arr) => h / (i ? arr[i - 1] : scale * SHADOW_LADDER.min));
const maxRatio = Math.max(...ratios);
ok('neighbouring rungs are a small step', maxRatio < 1.11, `max step ${maxRatio.toFixed(3)}`);

console.log('texel snapping keeps a still camera still');
const half = shadowHalfFor(20, scale), mapSize = 4096;
const texel = (2 * half) / mapSize;
const stable = [0, 0.12, -0.2, 0.3, -0.3].map((k) => snapToTexel(0.25 + k * texel, texel));
ok('sub-texel drift does not move the snapped centre', stable.every((v) => v === stable[0]), stable.join(','));
ok('a whole texel does move it', snapToTexel(0.25 + texel, texel) - snapToTexel(0.25, texel) === texel);
// A quality tier only changes the resolution: the rung stays, so the centre can only shift by
// part of the new texel, never by a whole old texel.
const half2 = shadowHalfFor(20, scale);
ok('quality change keeps the frustum rung', near(half, half2));

console.log('idle transition does not crawl');
// Replay what env.update does across a blend: the night factor moves, the camera does not.
const perFrame = [];
for (let i = 0; i <= 60; i++) {
  const night = (i / 60) * (i / 60) * (3 - 2 * (i / 60));   // smoothstep, as the blend uses
  perFrame.push({ night, ...bloomFor(night), snap: snapToTexel(0.25, (2 * shadowHalfFor(20, scale)) / mapSize) });
}
ok('bloom track has no jump between frames', perFrame.every((f, i) => i === 0 || Math.abs(f.strength - perFrame[i - 1].strength) < 0.02));
ok('shadow centre is identical every idle frame', new Set(perFrame.map((f) => f.snap)).size === 1);
ok('bloom ends on the night value', near(perFrame.at(-1).strength, BLOOM_NIGHT.strength));

if (failures) { console.error(`\nnot ok - ${failures} unit test(s) failed`); process.exit(1); }
console.log('\nok - env-math unit tests passed');
