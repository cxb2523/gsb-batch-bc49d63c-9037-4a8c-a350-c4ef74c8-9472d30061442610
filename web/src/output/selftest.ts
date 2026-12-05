// Output framing selftest: node --experimental-strip-types web/src/output/selftest.ts
//
// Covers the geometry and the row arithmetic of the rebate and the watermark —
// everything that decides what lands in an exported file. The two things this
// cannot cover without a browser (rasterizing text and decoding an image
// watermark) enter as overlays, and overlays ARE covered: a synthetic patch is
// composited and its blend checked against the arithmetic.

// The module specifiers are built at runtime: extensionless static imports do
// not resolve under node, and a literal '.ts' specifier is rejected by the
// frozen tsconfig (the same shape masks/ and spot/ use).
export {}; // module context for top-level await

type RebateState = import('../types').RebateState;
type WatermarkState = import('../types').WatermarkState;
type OutputModule = typeof import('./index');
type OutputOverlay = import('./index').OutputOverlay;
type PictureBands = import('./index').PictureBands;

const types = (await import('../types' + '.ts')) as typeof import('../types');
const out0 = (await import('./index' + '.ts')) as OutputModule;
const { DEFAULT_EDIT_STATE } = types;
const {
  FrameComposer, REBATE_BASE, REBATE_HOLE, blendOverlay, inSprocketHole,
  planFrame, plainFrame, rowIntrusion, watermarkBox, writePictureRow, writeRebateRow,
} = out0;

let passed = 0;
let failed = 0;
function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`FAIL ${name}${detail ? ` - ${detail}` : ''}`);
  }
}
const near = (a: number, b: number, eps = 1e-9): boolean => Math.abs(a - b) <= eps;

const REB = (o: Partial<RebateState> = {}): RebateState => ({
  ...DEFAULT_EDIT_STATE.rebate, enabled: true, style: 'clean', ...o,
});

// --- 1. geometry -----------------------------------------------------------

{
  const plain = plainFrame(100, 50);
  ok('plain frame is the picture', plain.outW === 100 && plain.outH === 50
    && plain.rebatePx === 0);

  const off = planFrame(100, 50, { ...REB(), enabled: false });
  ok('rebate disabled is a plain frame', off.rebatePx === 0 && off.outW === 100);
  ok('style none is a plain frame', planFrame(100, 50, REB({ style: 'none' })).rebatePx === 0);
  ok('zero width is a plain frame', planFrame(100, 50, REB({ widthPct: 0 })).rebatePx === 0);

  // 4 % of the LONG edge, on all four sides.
  const p = planFrame(1000, 500, REB({ widthPct: 4 }));
  ok('rebate is 4 % of the long edge', p.rebatePx === 40, `${p.rebatePx}`);
  ok('rebate grows the file on both axes equally',
    p.outW === 1080 && p.outH === 580, `${p.outW}x${p.outH}`);
  const tall = planFrame(500, 1000, REB({ widthPct: 4 }));
  ok('a portrait frame gets the same border', tall.rebatePx === 40
    && tall.outW === 580 && tall.outH === 1080);
  ok('width is clamped at 15 %', planFrame(1000, 500, REB({ widthPct: 900 })).rebatePx === 150);
  ok('a sub-pixel rebate still draws one pixel',
    planFrame(10, 10, REB({ widthPct: 0.5 })).rebatePx === 1);
}

// --- 2. the sloppy edge ----------------------------------------------------

{
  const clean = planFrame(400, 300, REB({ style: 'clean', widthPct: 5 }));
  let cleanMoved = false;
  for (let y = 0; y < clean.outH; y++) {
    const r = rowIntrusion(clean, y);
    if (r.left !== 0 || r.right !== 0) cleanMoved = true;
  }
  ok('a clean edge never intrudes', !cleanMoved);

  const sloppy = planFrame(400, 300, REB({ style: 'sloppy', widthPct: 5 }));
  let min = Infinity;
  let max = -Infinity;
  let steps = 0;
  let prev = rowIntrusion(sloppy, 0).left;
  for (let y = 0; y < sloppy.outH; y++) {
    const r = rowIntrusion(sloppy, y);
    min = Math.min(min, r.left, r.right);
    max = Math.max(max, r.left, r.right);
    if (Math.abs(r.left - prev) > 2) steps += 1;
    prev = r.left;
  }
  ok('a sloppy edge waves', max > min, `${min}..${max}`);
  ok('a sloppy edge stays inside its jitter bound',
    min >= 0 && max <= sloppy.jitterPx, `${min}..${max} of ${sloppy.jitterPx}`);
  ok('a sloppy edge is smooth (no row jumps over 2 px)', steps === 0, `${steps} jumps`);

  // Deterministic per frame number, and different between frame numbers.
  const a1 = planFrame(400, 300, REB({ style: 'sloppy', widthPct: 5, frameNumber: 12 }));
  const a2 = planFrame(400, 300, REB({ style: 'sloppy', widthPct: 5, frameNumber: 12 }));
  const b1 = planFrame(400, 300, REB({ style: 'sloppy', widthPct: 5, frameNumber: 13 }));
  let same = true;
  let differs = false;
  for (let y = 0; y < 300; y++) {
    if (rowIntrusion(a1, y).left !== rowIntrusion(a2, y).left) same = false;
    if (rowIntrusion(a1, y).left !== rowIntrusion(b1, y).left) differs = true;
  }
  ok('a sloppy edge is the same on every re-export', same);
  ok('a different frame number files the carrier differently', differs);
}

// --- 3. sprocket holes -----------------------------------------------------

{
  const p = planFrame(800, 600, REB({ style: 'sprocket', widthPct: 6 }));
  let holes = 0;
  let inPicture = 0;
  const runs: number[] = [];
  let run = 0;
  const midTop = Math.floor(p.rebatePx / 2);
  for (let x = 0; x < p.outW; x++) {
    if (inSprocketHole(p, x, midTop)) {
      holes += 1;
      run += 1;
    } else if (run > 0) {
      runs.push(run);
      run = 0;
    }
  }
  if (run > 0) runs.push(run);
  ok('sprocket holes appear along the top rebate', holes > 0, `${holes} px`);
  ok('there are eight of them', runs.length === 8, `${runs.length}`);
  for (let y = p.rebatePx; y < p.rebatePx + p.picH; y += 37) {
    for (let x = 0; x < p.outW; x += 13) if (inSprocketHole(p, x, y)) inPicture += 1;
  }
  ok('no hole reaches the picture rows', inPicture === 0, `${inPicture}`);
  ok('a clean rebate has no holes',
    !inSprocketHole(planFrame(800, 600, REB({ style: 'clean', widthPct: 6 })), 40, 10));
}

// --- 4. row composition ----------------------------------------------------

{
  const picW = 20;
  const picH = 8;
  const p = planFrame(picW, picH, REB({ style: 'clean', widthPct: 10 }));
  ok('10 % rebate on a 20 px frame is 2 px', p.rebatePx === 2 && p.outW === 24 && p.outH === 12);

  const pic = new Uint8Array(picW * 4);
  for (let x = 0; x < picW; x++) {
    pic[x * 4] = 100 + x;
    pic[x * 4 + 1] = 50;
    pic[x * 4 + 2] = 25;
    pic[x * 4 + 3] = 255;
  }
  const out = new Uint8Array(p.outW * 4);
  writePictureRow(p, 8, out, 0, p.rebatePx, pic, 0);
  ok('the left rebate is base tone',
    out[0] === REBATE_BASE && out[4] === REBATE_BASE && out[3] === 255);
  ok('the picture lands after the rebate', out[2 * 4] === 100 && out[3 * 4] === 101);
  ok('the right rebate is base tone', out[(p.outW - 1) * 4] === REBATE_BASE);
  ok('the picture is unmodified in between', out[(2 + 19) * 4] === 119);

  const rebRow = new Uint8Array(p.outW * 4);
  writeRebateRow(p, 8, rebRow, 0, 0, null);
  let allBase = true;
  for (let x = 0; x < p.outW; x++) if (rebRow[x * 4] !== REBATE_BASE) allBase = false;
  ok('a rebate row is flat base tone', allBase);

  // 16-bit uses the exact 8->16 expansion.
  const out16 = new Uint16Array(p.outW * 4);
  const pic16 = new Uint16Array(picW * 4);
  pic16[0] = 4242;
  writePictureRow(p, 16, out16, 0, p.rebatePx, pic16, 0);
  ok('16-bit rebate is the exact 8->16 expansion',
    out16[0] === REBATE_BASE * 257 && out16[3] === 65535, `${out16[0]}`);
  ok('16-bit picture samples pass through', out16[2 * 4] === 4242);

  // A sprocket hole is blacker than the base (bare film passes more light).
  const sp = planFrame(160, 100, REB({ style: 'sprocket', widthPct: 10 }));
  const spRow = new Uint8Array(sp.outW * 4);
  writeRebateRow(sp, 8, spRow, 0, Math.floor(sp.rebatePx / 2), null);
  let sawHole = false;
  let sawBase = false;
  for (let x = 0; x < sp.outW; x++) {
    if (spRow[x * 4] === REBATE_HOLE) sawHole = true;
    if (spRow[x * 4] === REBATE_BASE) sawBase = true;
  }
  ok('a sprocket row carries both tones and the hole is the darker',
    sawHole && sawBase && REBATE_HOLE < REBATE_BASE);
}

// --- 5. watermark placement and blending -----------------------------------

{
  const WM = (o: Partial<WatermarkState> = {}): WatermarkState => ({
    ...DEFAULT_EDIT_STATE.watermark, enabled: true, ...o,
  });
  const br = watermarkBox(1000, 800, WM({ corner: 'br', scalePct: 10, marginPct: 2 }), 4);
  ok('a 10 % watermark is 10 % of the long edge', br.w === 100 && br.h === 25,
    `${br.w}x${br.h}`);
  ok('the bottom-right corner sits inside its margin',
    br.x === 1000 - 100 - 20 && br.y === 800 - 25 - 20, `${br.x},${br.y}`);
  const tl = watermarkBox(1000, 800, WM({ corner: 'tl', scalePct: 10, marginPct: 2 }), 4);
  ok('the top-left corner is the mirror', tl.x === 20 && tl.y === 20);
  const c = watermarkBox(1000, 800, WM({ corner: 'center', scalePct: 10, marginPct: 2 }), 4);
  ok('centre ignores the margin', c.x === 450 && c.y === Math.round((800 - 25) / 2));

  // Blending: out = out*(1-a) + src*a, a = alpha * opacity.
  const plan = plainFrame(10, 4);
  const ov: OutputOverlay = {
    x: 2, y: 1, w: 3, h: 2, opacity: 0.5,
    rgba: new Uint8Array(3 * 2 * 4).fill(0),
  };
  for (let i = 0; i < 6; i++) {
    ov.rgba[i * 4] = 200;
    ov.rgba[i * 4 + 1] = 200;
    ov.rgba[i * 4 + 2] = 200;
    ov.rgba[i * 4 + 3] = 255;
  }
  const row = new Uint8Array(plan.outW * 4).fill(100);
  blendOverlay(plan, 8, row, 0, 1, ov);
  ok('the watermark blends at its opacity', row[2 * 4] === 150, `${row[2 * 4]}`);
  ok('it does not touch the pixel left of it', row[1 * 4] === 100);
  ok('it does not touch the pixel right of it', row[5 * 4] === 100);
  const other = new Uint8Array(plan.outW * 4).fill(100);
  blendOverlay(plan, 8, other, 0, 3, ov);
  ok('it does not touch a row below it', other[2 * 4] === 100);
  const op0 = new Uint8Array(plan.outW * 4).fill(100);
  blendOverlay(plan, 8, op0, 0, 1, { ...ov, opacity: 0 });
  ok('opacity 0 changes nothing', op0[2 * 4] === 100);
  const row16 = new Uint16Array(plan.outW * 4).fill(100 * 257);
  blendOverlay(plan, 16, row16, 0, 1, ov);
  ok('16-bit blending uses the expanded source',
    near(row16[2 * 4], Math.round(100 * 257 * 0.5 + 200 * 257 * 0.5), 1),
    `${row16[2 * 4]}`);
}

// --- 6. the band composer --------------------------------------------------

/** A picture whose every pixel encodes its own (x, y), so misplacement shows. */
function makeBands(w: number, h: number, bandRows: number, bitDepth: 8 | 16): PictureBands {
  const mul = bitDepth === 16 ? 257 : 1;
  return {
    width: w,
    height: h,
    bandRows,
    bandCount: Math.ceil(h / bandRows),
    render(i: number) {
      const count = Math.min(bandRows, h - i * bandRows);
      const buf = bitDepth === 16
        ? new Uint16Array(count * w * 4) : new Uint8Array(count * w * 4);
      for (let k = 0; k < count; k++) {
        const y = i * bandRows + k;
        for (let x = 0; x < w; x++) {
          const p = (k * w + x) * 4;
          buf[p] = (x % 200) * mul;
          buf[p + 1] = (y % 200) * mul;
          buf[p + 2] = 7 * mul;
          buf[p + 3] = bitDepth === 16 ? 65535 : 255;
        }
      }
      return buf;
    },
  };
}

for (const bandRows of [1, 3, 7, 40]) {
  const w = 37;
  const h = 40;
  const plan = planFrame(w, h, REB({ style: 'clean', widthPct: 10 }));
  const comp = new FrameComposer(makeBands(w, h, bandRows, 8), plan, 8);
  const s = comp.session();
  const whole = new Uint8Array(s.width * s.height * 4);
  let at = 0;
  for (let i = 0; i < s.bandCount; i++) {
    const rows = comp.band(i);
    whole.set(rows, at);
    at += rows.length;
  }
  ok(`composer fills the image exactly (bandRows ${bandRows})`,
    at === whole.length, `${at} of ${whole.length}`);
  // Every picture pixel is where the rebate says it should be.
  let misplaced = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = ((y + plan.rebatePx) * s.width + (x + plan.rebatePx)) * 4;
      if (whole[p] !== x % 200 || whole[p + 1] !== y % 200) misplaced += 1;
    }
  }
  ok(`every picture pixel lands inside the rebate (bandRows ${bandRows})`,
    misplaced === 0, `${misplaced} misplaced`);
  let bad = 0;
  for (let x = 0; x < s.width; x++) {
    if (whole[x * 4] !== REBATE_BASE) bad += 1;
    if (whole[((s.height - 1) * s.width + x) * 4] !== REBATE_BASE) bad += 1;
  }
  ok(`the top and bottom rebate are complete (bandRows ${bandRows})`, bad === 0, `${bad}`);
}

// Band height must not change the file: every banding gives the same bytes.
{
  const w = 29;
  const h = 33;
  const plan = planFrame(w, h, REB({ style: 'sloppy', widthPct: 8, frameNumber: 7 }));
  const ovl: OutputOverlay = {
    x: 3, y: 5, w: 6, h: 6, opacity: 0.6,
    rgba: new Uint8Array(6 * 6 * 4).fill(180),
  };
  const bytesFor = (bandRows: number): Uint16Array => {
    const comp = new FrameComposer(makeBands(w, h, bandRows, 16), plan, 16, { overlays: [ovl] });
    const s = comp.session();
    const whole = new Uint16Array(s.width * s.height * 4);
    let at = 0;
    for (let i = 0; i < s.bandCount; i++) {
      const rows = comp.band(i);
      whole.set(rows, at);
      at += rows.length;
    }
    return whole;
  };
  const ref = bytesFor(33);
  let diffs = 0;
  for (const br of [1, 2, 5, 16, 32]) {
    const got = bytesFor(br);
    for (let i = 0; i < ref.length; i++) if (ref[i] !== got[i]) diffs += 1;
  }
  ok('band height does not change one byte of the file', diffs === 0, `${diffs} differing`);
}

// Out-of-order use is refused rather than producing a scrambled file.
{
  const plan = planFrame(8, 8, REB({ widthPct: 12 }));
  const comp = new FrameComposer(makeBands(8, 8, 4, 8), plan, 8);
  comp.band(0);
  let threw = false;
  try {
    comp.band(2);
  } catch {
    threw = true;
  }
  ok('a skipped band is refused', threw);
  let mismatch = false;
  try {
    // eslint-disable-next-line no-new
    new FrameComposer(makeBands(9, 8, 4, 8), plan, 8);
  } catch {
    mismatch = true;
  }
  ok('a source that does not match the plan is refused', mismatch);
}

console.log(`output selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
}
