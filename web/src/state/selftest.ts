// Node-runnable selftest for the state store: node web/src/state/selftest.ts
// (node's type stripping executes it directly; module specifiers are built at
// runtime because extensionless static imports do not resolve under node and
// literal '.ts' specifiers are rejected by the frozen tsconfig).
// Mocks localStorage; exercises patch/merge/undo/redo, history bounds, presets,
// persistence, corrupt-storage tolerance, import/export roundtrip, and the
// untrusted-import hardening.

import type { EditState, Preset } from '../types';

// --- localStorage mock (installed before any store is created) --------------

const backing = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string): string | null => (backing.has(k) ? (backing.get(k) as string) : null),
  setItem: (k: string, v: string): void => { backing.set(k, String(v)); },
  removeItem: (k: string): void => { backing.delete(k); },
  clear: (): void => { backing.clear(); },
  key: (i: number): string | null => [...backing.keys()][i] ?? null,
  get length(): number { return backing.size; },
};

const STORAGE_KEY = 'lumiere.presets.v1';
/** The key presets lived under before the rename; still read once, never written. */
const LEGACY_STORAGE_KEY = 'photolab.presets.v1';

// state/index.ts value-imports '../types' without an extension; teach node's
// resolver to retry relative specifiers with '.ts' before importing it.
interface ResolveCtx { parentURL?: string }
type NextResolve = (specifier: string, context: ResolveCtx) => unknown;
const nodeModule = (await import('node' + ':module')) as {
  registerHooks?: (hooks: {
    resolve: (specifier: string, context: ResolveCtx, next: NextResolve) => unknown;
  }) => void;
};
nodeModule.registerHooks?.({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (err) {
      if (specifier.startsWith('.') && !specifier.endsWith('.ts')) {
        return next(`${specifier}.ts`, context);
      }
      throw err;
    }
  },
});

const types = (await import('../types' + '.ts')) as typeof import('../types');
const stateMod = (await import('./index' + '.ts')) as typeof import('./index');
const { DEFAULT_EDIT_STATE } = types;
const { createStore } = stateMod;

// --- tiny harness -----------------------------------------------------------

let passed = 0;
let failed = 0;

function check(cond: boolean, msg: string): void {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`FAIL: ${msg}`);
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// --- 1. defaults and structural isolation -----------------------------------
{
  backing.clear();
  const store = createStore();
  check(deepEqual(store.get(), DEFAULT_EDIT_STATE), 'initial state equals DEFAULT_EDIT_STATE');
  const g = store.get();
  g.exposureEv = 5;
  g.curve.luma[0].y = 0.5;
  check(store.get().exposureEv === 0, 'mutating a returned state does not affect the store');
  check(store.get().curve.luma[0].y === 0, 'returned state is a deep clone (nested)');
  check(!store.canUndo() && !store.canRedo(), 'fresh store has no history');
}

// --- 2. patch / undo / redo -------------------------------------------------
{
  backing.clear();
  const store = createStore();
  store.patch({ exposureEv: 1.5, contrast: 20 });
  check(store.get().exposureEv === 1.5 && store.get().contrast === 20, 'patch applies fields');
  check(store.canUndo(), 'canUndo after patch');
  store.undo();
  check(store.get().exposureEv === 0 && store.get().contrast === 0, 'undo restores previous state');
  check(store.canRedo(), 'canRedo after undo');
  store.redo();
  check(store.get().exposureEv === 1.5, 'redo reapplies the patch');
  store.undo();
  store.patch({ shadows: 10 });
  check(!store.canRedo(), 'a new patch clears the redo stack');
}

// --- 3. mergeKey coalescing --------------------------------------------------
{
  backing.clear();
  const store = createStore();
  store.patch({ exposureEv: 0.1 }, { mergeKey: 'exp' });
  store.patch({ exposureEv: 0.2 }, { mergeKey: 'exp' });
  store.patch({ exposureEv: 0.3 }, { mergeKey: 'exp' });
  check(store.get().exposureEv === 0.3, 'coalesced patches keep latest value');
  store.undo();
  check(store.get().exposureEv === 0, 'coalesced run is a single undo step');
  check(!store.canUndo(), 'no extra undo steps from the coalesced run');
  store.redo();
  check(store.get().exposureEv === 0.3, 'redo restores the whole coalesced run');

  store.patch({ contrast: 5 }, { mergeKey: 'con' });
  store.patch({ contrast: 9 }, { mergeKey: 'con' });
  store.patch({ exposureEv: 0.5 }, { mergeKey: 'exp' });
  // steps so far: [exp run] [con run] [exp run 2]
  store.undo();
  check(store.get().exposureEv === 0.3 && store.get().contrast === 9, 'key change starts a new step');
  store.undo();
  check(store.get().contrast === 0, 'second undo removes the contrast run');

  // undefined mergeKey never coalesces
  const s2 = createStore();
  s2.patch({ blacks: -5 });
  s2.patch({ blacks: -10 });
  s2.undo();
  check(s2.get().blacks === -5, 'patches without mergeKey are separate steps');

  // an undo boundary breaks a merge run even with the same key
  const s3 = createStore();
  s3.patch({ whites: 5 }, { mergeKey: 'w' });
  s3.undo();
  s3.patch({ whites: 9 }, { mergeKey: 'w' });
  check(s3.canUndo(), 'patch after undo starts a fresh step');
  s3.undo();
  check(s3.get().whites === 0, 'no merge across an undo boundary');
}

// --- 4. history bound (100 entries) ------------------------------------------
{
  backing.clear();
  const store = createStore();
  for (let i = 1; i <= 150; i++) store.patch({ contrast: i });
  let undos = 0;
  while (store.canUndo() && undos < 1000) { store.undo(); undos += 1; }
  check(undos === 100, `history is bounded to 100 entries (got ${undos})`);
  check(store.get().contrast === 50, 'oldest retained snapshot is patch #50');
}

// --- 5. subscribe fires on every change --------------------------------------
{
  backing.clear();
  const store = createStore();
  let events = 0;
  let lastSeen: EditState | null = null;
  const unsub = store.subscribe((s) => { events += 1; lastSeen = s; });
  store.patch({ exposureEv: 1 });
  check(events === 1 && (lastSeen as unknown as EditState).exposureEv === 1, 'subscribe fires on patch with new state');
  store.undo();
  check(events === 2, 'subscribe fires on undo');
  store.redo();
  check(events === 3, 'subscribe fires on redo');
  store.reset();
  check(events === 4, 'subscribe fires on reset');
  const anyPreset = store.listPresets()[0];
  store.applyPreset(anyPreset.id);
  check(events === 5, 'subscribe fires on applyPreset');
  unsub();
  store.patch({ contrast: 1 });
  check(events === 5, 'unsubscribed callback no longer fires');
}

// --- 6. reset ----------------------------------------------------------------
{
  backing.clear();
  const store = createStore();
  store.patch({ exposureEv: 2, rotateDeg: 10 });
  store.reset();
  check(deepEqual(store.get(), DEFAULT_EDIT_STATE), 'reset returns to defaults');
  store.undo();
  check(store.get().exposureEv === 2, 'reset is undoable');
}

// --- 7. builtin presets -------------------------------------------------------
{
  backing.clear();
  const store = createStore();
  const builtins = store.listPresets().filter((p) => p.builtin);
  check(builtins.length >= 6, `at least 6 builtin presets (got ${builtins.length})`);
  const bwIds = ['kodak-tri-x-400', 'kodak-tmax-3200', 'ilford-hp5-400', 'ilford-fp4-125', 'ilford-pan-f-50', 'ilford-delta-3200', 'fuji-acros-100'];
  const bwCount = builtins.filter((p) => p.state.filmStockId !== null && bwIds.includes(p.state.filmStockId)).length;
  check(bwCount >= 2, `at least two B&W builtin looks (got ${bwCount})`);
  for (const p of builtins) {
    check(p.state.crop === null && p.state.rotateDeg === 0 && p.state.orient === 0, `builtin ${p.id} has neutral geometry`);
  }
  store.deletePreset(builtins[0].id);
  check(store.listPresets().filter((p) => p.builtin).length === builtins.length, 'builtin presets are not deletable');
  check(!backing.has(STORAGE_KEY) || !(backing.get(STORAGE_KEY) as string).includes('"builtin":true') || !JSON.parse(backing.get(STORAGE_KEY) as string).some((p: Preset) => p.builtin), 'builtins are never persisted');
}

// --- 8. savePreset / applyPreset ---------------------------------------------
{
  backing.clear();
  const store = createStore();
  store.patch({
    exposureEv: 0.8, contrast: 15, filmStockId: 'kodak-portra-400',
    rotateDeg: 12, orient: 90, flipH: true,
    crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, grainSeed: 424242,
  });
  const preset = store.savePreset('My Look');
  check(preset.name === 'My Look' && !preset.builtin, 'savePreset returns the preset');
  check(preset.state.exposureEv === 0.8 && preset.state.filmStockId === 'kodak-portra-400', 'preset captures the look');
  check(
    preset.state.rotateDeg === 0 && preset.state.orient === 0 && !preset.state.flipH
      && preset.state.crop === null && preset.state.grainSeed === DEFAULT_EDIT_STATE.grainSeed,
    'preset strips geometry and grainSeed',
  );
  const persisted = JSON.parse(backing.get(STORAGE_KEY) as string) as Preset[];
  check(persisted.length === 1 && persisted[0].id === preset.id, 'savePreset persists to localStorage');

  // apply onto a different image setup: geometry and seed must survive
  store.patch({ exposureEv: 0, contrast: 0, rotateDeg: -7, orient: 180, grainSeed: 777, filmStockId: null });
  store.applyPreset(preset.id);
  const s = store.get();
  check(s.exposureEv === 0.8 && s.contrast === 15 && s.filmStockId === 'kodak-portra-400', 'applyPreset applies the look');
  check(s.rotateDeg === -7 && s.orient === 180 && s.grainSeed === 777, 'applyPreset preserves geometry and grainSeed');
  store.undo();
  check(store.get().exposureEv === 0, 'applyPreset is a single undo step');
  store.applyPreset('nonexistent-id');
  check(store.get().exposureEv === 0, 'applying an unknown preset is a no-op');
}

// --- 9. deletePreset + persistence across stores ------------------------------
{
  backing.clear();
  const store = createStore();
  store.patch({ vibrance: 30 });
  const p = store.savePreset('Vibe');
  const store2 = createStore();
  check(store2.listPresets().some((x) => x.id === p.id && x.name === 'Vibe'), 'a new store loads persisted presets');
  store2.deletePreset(p.id);
  check(!store2.listPresets().some((x) => x.id === p.id), 'deletePreset removes the preset');
  check((JSON.parse(backing.get(STORAGE_KEY) as string) as Preset[]).length === 0, 'deletePreset persists the removal');
}

// --- 9b. the pre-rename presets key is carried forward, not orphaned ----------
{
  backing.clear();
  // A machine that has been running the application under its previous name:
  // presets exist only under the old key.
  backing.set(LEGACY_STORAGE_KEY, JSON.stringify([
    { id: 'old-1', name: 'From before', builtin: false, state: { contrast: 19 } },
  ]));
  const store = createStore();
  const carried = store.listPresets().filter((p) => !p.builtin);
  check(carried.length === 1 && carried[0].name === 'From before',
    'a preset saved under the old key is still there after the rename');
  check(carried[0].state.contrast === 19, 'the carried preset keeps its state');

  // Saving rewrites under the CURRENT key and leaves the old one untouched:
  // the library migration reads that same key to build styles from it.
  store.patch({ vibrance: 12 });
  store.savePreset('After');
  const now = JSON.parse(backing.get(STORAGE_KEY) as string) as Preset[];
  check(now.length === 2 && now.some((p) => p.name === 'From before'),
    'the first save under the new key carries the old presets with it');
  check(backing.get(LEGACY_STORAGE_KEY) !== undefined,
    'the old key is left in place, never deleted');
  const legacy = JSON.parse(backing.get(LEGACY_STORAGE_KEY) as string) as Preset[];
  check(legacy.length === 1 && legacy[0].name === 'From before',
    'the old key is never written to either');

  // Once the new key holds something, the old one has no say any more.
  backing.set(LEGACY_STORAGE_KEY, JSON.stringify([
    { id: 'old-2', name: 'Should not appear', builtin: false, state: { contrast: 1 } },
  ]));
  const store2 = createStore();
  const names = store2.listPresets().filter((p) => !p.builtin).map((p) => p.name).sort();
  check(deepEqual(names, ['After', 'From before']),
    'the old key is not consulted once the new one has presets');
}

// --- 10. export / import roundtrip -------------------------------------------
{
  backing.clear();
  const store = createStore();
  store.patch({ contrast: 22 });
  const a = store.savePreset('Look A');
  store.patch({ saturation: -15 });
  const b = store.savePreset('Look B');
  const json = store.exportPresetsJson();
  check(!json.includes('"builtin": true') && !json.includes('"builtin":true'), 'export contains no builtins');
  store.deletePreset(a.id);
  store.deletePreset(b.id);
  check(store.listPresets().filter((p) => !p.builtin).length === 0, 'both user presets deleted');
  const count = store.importPresetsJson(json);
  check(count === 2, `import returns count (got ${count})`);
  const names = store.listPresets().filter((p) => !p.builtin).map((p) => p.name).sort();
  check(deepEqual(names, ['Look A', 'Look B']), 'imported presets match exported ones');
  const reimported = store.listPresets().find((p) => p.name === 'Look B');
  check(reimported !== undefined && reimported.state.saturation === -15 && reimported.state.contrast === 22, 'imported state is intact');

  // importing again with colliding ids still imports (fresh ids assigned)
  const count2 = store.importPresetsJson(json);
  check(count2 === 2, 'colliding ids are re-keyed on import');
  const ids = store.listPresets().map((p) => p.id);
  check(new Set(ids).size === ids.length, 'all preset ids unique after re-import');

  check(store.importPresetsJson('this is not json') === 0, 'garbage json imports 0');
  check(store.importPresetsJson('{"not":"an array"}') === 0, 'non-array json imports 0');
  check(store.importPresetsJson('[{"name":""},{"nope":1},42]') === 0, 'invalid entries import 0');
}

// --- 11. corrupt localStorage tolerated ---------------------------------------
{
  backing.clear();
  backing.set(STORAGE_KEY, '{corrupt![');
  let store: ReturnType<typeof createStore> | null = null;
  let threw = false;
  try {
    store = createStore();
  } catch {
    threw = true;
  }
  check(!threw, 'corrupt storage does not throw');
  check(store !== null && store.listPresets().every((p) => p.builtin), 'corrupt storage falls back to builtins only');

  backing.set(STORAGE_KEY, '[{"name":"Ok","state":{"contrast":5}}, {"bad":true}, "junk"]');
  const store3 = createStore();
  const users = store3.listPresets().filter((p) => !p.builtin);
  check(users.length === 1 && users[0].state.contrast === 5 && users[0].state.exposureEv === 0, 'partially valid storage keeps valid entries, fills defaults');
}

// --- 12. import hardening: ill-typed values never reach the state -------------
{
  backing.clear();
  const store = createStore();
  const evil = JSON.stringify([{
    name: 'Evil',
    state: {
      contrast: '999', exposureEv: 99, tempK: 100, orient: 45, flipH: 'yes',
      crop: { x: -3, y: 0.2, w: 9, h: 0.5 },
      curve: { luma: [{ x: 0.5, y: 0.2 }, { x: 0.2, y: 1 }], r: 'nope' },
      filmFormat: 'imax', expiryStorage: 'freezer', grainSeed: 1.7,
      bwMixer: { r: 'a', g: 1, b: 1 }, grainSizeUm: -5, filmStockId: 42,
      saturation: Number.NaN, unknownKey: { hax: true },
    },
  }]);
  check(store.importPresetsJson(evil) === 1, 'hardening: ill-typed preset still imports (sanitized)');
  const s = store.listPresets().find((x) => x.name === 'Evil')!.state;
  check(s.contrast === 0, 'hardening: string-typed number is dropped');
  check(s.exposureEv === 5, 'hardening: out-of-range number is clamped');
  check(s.tempK === 2000, 'hardening: tempK clamped to contract range');
  check(s.orient === 0, 'hardening: invalid orient is dropped');
  check(s.flipH === false, 'hardening: non-boolean flip is dropped');
  check(s.crop !== null && s.crop.x === 0 && s.crop.w === 1 && s.crop.h === 0.5,
    'hardening: crop clamped into the unit rect');
  check(deepEqual(s.curve.luma, DEFAULT_EDIT_STATE.curve.luma),
    'hardening: non-ascending curve channel falls back to identity');
  check(deepEqual(s.curve.r, DEFAULT_EDIT_STATE.curve.r),
    'hardening: non-array curve channel falls back to identity');
  check(s.filmFormat === '35mm' && s.expiryStorage === 'room', 'hardening: invalid enums dropped');
  check(s.grainSeed === 2, 'hardening: grainSeed rounded to an integer');
  check(s.bwMixer === null, 'hardening: ill-typed bwMixer dropped');
  check(s.grainSizeUm === null, 'hardening: non-positive grainSizeUm dropped');
  check(s.filmStockId === null, 'hardening: non-string filmStockId dropped');
  check(s.saturation === 0, 'hardening: NaN (serialized as null) dropped');
  check(!('unknownKey' in s), 'hardening: unknown keys never enter the state');

  // wrapper-object export format ({ presets: [...] }) is accepted too
  const wrapped = JSON.stringify({ app: 'lumiere', presets: [{ name: 'Wrapped', state: { contrast: 7 } }] });
  check(store.importPresetsJson(wrapped) === 1, 'import accepts { presets: [...] } wrapper');
  const w = store.listPresets().find((x) => x.name === 'Wrapped');
  check(w !== undefined && w.state.contrast === 7, 'wrapped preset state imported');
}

// --- 13. process chemistry validation (docs/chemistry.md, v0.2) ---------------
{
  backing.clear();
  const store = createStore();
  const json = JSON.stringify([
    {
      name: 'Chem Evil',
      state: {
        process: {
          developer: 'caffenol', pushStops: 9, tempC: 100,
          agitation: 'vigorous', crossProcess: 'c41-in-caffenol', bleachBypass: 3,
        },
      },
    },
    {
      name: 'Chem Low',
      state: {
        process: {
          developer: 'rodinal-1+50', pushStops: -7, tempC: 2,
          agitation: 'stand', crossProcess: 'e6-in-c41', bleachBypass: -2,
        },
      },
    },
    {
      name: 'Chem Partial',
      state: { process: { tempC: 'warm', bleachBypass: 0.5, pushStops: '2' } },
    },
    { name: 'Chem Malformed', state: { process: 'soup' } },
    { name: 'Pre v0.2', state: { contrast: 12, filmStockId: 'kodak-tri-x-400' } },
  ]);
  check(store.importPresetsJson(json) === 5, 'process: all five chemistry fixtures import');
  const chem = (name: string) => store.listPresets().find((p) => p.name === name)!.state;

  const evil = chem('Chem Evil').process;
  check(evil.developer === null, 'process: junk developer string dropped to null');
  check(evil.pushStops === 3, 'process: pushStops clamped to +3');
  check(evil.tempC === 45, 'process: tempC clamped to 45');
  check(evil.agitation === 'standard', 'process: invalid agitation falls back to standard');
  check(evil.crossProcess === 'none', 'process: invalid crossProcess falls back to none');
  check(evil.bleachBypass === 1, 'process: bleachBypass clamped to 1');

  const low = chem('Chem Low').process;
  check(low.developer === 'rodinal-1+50', 'process: valid developer kept');
  check(low.pushStops === -2, 'process: pushStops clamped to -2');
  check(low.tempC === 10, 'process: tempC clamped to 10');
  check(low.agitation === 'stand' && low.crossProcess === 'e6-in-c41', 'process: valid enums kept');
  check(low.bleachBypass === 0, 'process: bleachBypass clamped to 0');

  const partial = chem('Chem Partial').process;
  check(partial.tempC === null, 'process: string tempC dropped, stays null (standard)');
  check(partial.pushStops === 0, 'process: string pushStops dropped');
  check(partial.bleachBypass === 0.5, 'process: valid bleachBypass kept alongside dropped keys');
  check(partial.developer === null && partial.agitation === 'standard', 'process: absent keys keep defaults');

  check(deepEqual(chem('Chem Malformed').process, DEFAULT_EDIT_STATE.process),
    'process: malformed container falls back to the default process');

  const pre = chem('Pre v0.2');
  check(deepEqual(pre.process, DEFAULT_EDIT_STATE.process),
    'process: pre-v0.2 preset (no process key) normalizes to the default process');
  check(pre.contrast === 12 && pre.filmStockId === 'kodak-tri-x-400',
    'process: pre-v0.2 preset keeps its other fields');
}

// --- 14. presets carry the process block --------------------------------------
{
  backing.clear();
  const store = createStore();
  store.patch({
    filmStockId: 'kodak-tri-x-400',
    process: {
      developer: 'xtol', pushStops: 2, tempC: 24,
      agitation: 'reduced', crossProcess: 'none', bleachBypass: 0,
    },
    rotateDeg: 8, grainSeed: 12345,
  });
  const p = store.savePreset('Pushed XTOL');
  check(
    p.state.process.developer === 'xtol' && p.state.process.pushStops === 2
      && p.state.process.tempC === 24 && p.state.process.agitation === 'reduced',
    'savePreset captures the process block (part of the look)',
  );
  check(p.state.rotateDeg === 0 && p.state.grainSeed === DEFAULT_EDIT_STATE.grainSeed,
    'savePreset still strips geometry and grainSeed');

  store.reset();
  store.applyPreset(p.id);
  const applied = store.get();
  check(
    applied.process.developer === 'xtol' && applied.process.pushStops === 2
      && applied.process.tempC === 24,
    'applyPreset applies the process block',
  );

  const json = store.exportPresetsJson();
  store.deletePreset(p.id);
  check(store.importPresetsJson(json) === 1, 'process roundtrip: preset re-imported');
  const re = store.listPresets().find((x) => x.name === 'Pushed XTOL')!;
  check(
    re.state.process.developer === 'xtol' && re.state.process.tempC === 24
      && re.state.process.agitation === 'reduced' && re.state.process.pushStops === 2,
    'process survives the export/import roundtrip intact',
  );
}

// --- 15. chemistry builtin presets --------------------------------------------
{
  backing.clear();
  const store = createStore();
  const builtins = store.listPresets().filter((p) => p.builtin);
  const byName = (n: string) => builtins.find((p) => p.name === n);

  const trix = byName('Tri-X in Rodinal');
  check(trix !== undefined, 'builtin "Tri-X in Rodinal" exists');
  check(
    trix!.state.filmStockId === 'kodak-tri-x-400'
      && trix!.state.process.developer === 'rodinal-1+50'
      && trix!.state.process.pushStops === 0
      && trix!.state.process.agitation === 'reduced',
    'Tri-X in Rodinal: tri-x + rodinal-1+50, push 0, reduced agitation',
  );

  const stand = byName('HP5+ Stand');
  check(stand !== undefined, 'builtin "HP5+ Stand" exists');
  check(
    stand!.state.filmStockId === 'ilford-hp5-400'
      && stand!.state.process.developer === 'rodinal-stand-1+100'
      && stand!.state.process.agitation === 'stand',
    'HP5+ Stand: hp5 + rodinal-stand-1+100, stand agitation',
  );

  const xpro = byName('Velvia X-Pro');
  check(xpro !== undefined, 'builtin "Velvia X-Pro" exists');
  check(
    xpro!.state.filmStockId === 'fuji-velvia-50'
      && xpro!.state.process.crossProcess === 'e6-in-c41',
    'Velvia X-Pro: velvia-50 cross-processed e6-in-c41',
  );

  const bypass = byName('800T Bleach Bypass');
  check(bypass !== undefined, 'builtin "800T Bleach Bypass" exists');
  check(
    bypass!.state.filmStockId === 'cinestill-800t'
      && bypass!.state.process.bleachBypass === 0.7,
    '800T Bleach Bypass: cinestill-800t with 0.7 silver retention',
  );

  for (const p of [trix, stand, xpro, bypass]) {
    if (!p) continue;
    check(p.state.crop === null && p.state.rotateDeg === 0 && p.state.orient === 0,
      `chemistry builtin ${p.id} has neutral geometry`);
  }
}

// --- 16. presets carry the v0.7 blocks ---------------------------------------
// savePreset always captured detail/lens/perspective/colour/proofing/watermark/
// rebate/reciprocity (they are a look, so NON_LOOK_KEYS does not exclude them)
// and exportPresetsJson wrote them out — but importPresetsJson used to drop
// every one of them again. Measured before the fix: a preset exported with
// detail.captureAmount = 55 re-imported as 0.
{
  backing.clear();
  const store = createStore();
  store.patch({
    detail: {
      captureAmount: 55, captureRadiusPx: 2.2, noiseLuma: 30, noiseChroma: 40,
      outputAmount: 65, outputRadiusMm: 0.24, printLongEdgeMm: 600,
    },
    lens: {
      useProfile: false, vignette: -40, distortion: 15,
      chromaRed: -6, chromaBlue: 9, defringe: 33,
    },
    perspective: {
      vertical: -22, horizontal: 8, rotate: -3.5, aspect: 11, scale: 96, autoLevel: true,
    },
    color: {
      shadows: { r: -10, g: 3, b: 15, luma: -2 },
      midtones: { r: 4, g: -1, b: -6, luma: 3 },
      highlights: { r: 12, g: 1, b: -14, luma: -5 },
      filtrationY: 30, filtrationM: 75, filtrationC: 10, useFiltration: true,
      hsl: Array.from({ length: 8 }, (_v, i) => ({ hue: i, sat: -i, lum: i * 2 })),
    },
    proof: {
      enabled: true, space: 'display-p3', intent: 'perceptual',
      gamutWarning: true, simulatePaper: true,
    },
    watermark: {
      enabled: true, text: 'studio', imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      corner: 'bl', opacity: 0.33, scalePct: 22, marginPct: 9, color: '#00ff99',
    },
    rebate: { enabled: true, style: 'clean', markings: false, widthPct: 8, frameNumber: 33 },
    reciprocity: { enabled: true, seconds: 120 },
  });
  const saved = store.savePreset('Full v0.7');
  check(saved.state.detail.captureAmount === 55, 'savePreset keeps the detail block');
  const json = store.exportPresetsJson();
  check(JSON.parse(json)[0].state.watermark.text === 'studio',
    'exportPresetsJson writes the v0.7 blocks');

  const fresh = createStore();
  backing.clear();
  check(fresh.importPresetsJson(json) === 1, 'the exported preset re-imports');
  const s = fresh.listPresets().find((p) => p.name === 'Full v0.7')!.state;
  check(s.detail.captureAmount === 55 && s.detail.captureRadiusPx === 2.2
    && s.detail.noiseLuma === 30 && s.detail.noiseChroma === 40
    && s.detail.outputAmount === 65 && s.detail.outputRadiusMm === 0.24
    && s.detail.printLongEdgeMm === 600, 'all seven detail fields survive a preset round trip');
  check(s.lens.useProfile === false && s.lens.vignette === -40 && s.lens.distortion === 15
    && s.lens.chromaRed === -6 && s.lens.chromaBlue === 9 && s.lens.defringe === 33,
  'all six lens fields survive');
  // Perspective does NOT travel with a preset, and that is deliberate: its
  // rotate folds into the same frame transform as rotateDeg, so a style
  // carrying it would re-level and re-keystone every photograph it was applied
  // to. It is on NON_LOOK_KEYS with the rest of the geometry.
  check(s.perspective.vertical === 0 && s.perspective.rotate === 0
    && s.perspective.scale === 100 && s.perspective.autoLevel === false,
  'the perspective block is left behind: it is geometry, not a look');
  check(deepEqual(s.color.shadows, { r: -10, g: 3, b: 15, luma: -2 })
    && s.color.filtrationM === 75 && s.color.useFiltration === true
    && s.color.hsl.length === 8 && s.color.hsl[7].lum === 14,
  'the colour wheels, filtration and all eight HSL ranges survive');
  check(s.proof.space === 'display-p3' && s.proof.intent === 'perceptual'
    && s.proof.gamutWarning === true, 'the proofing block survives');
  check(s.watermark.text === 'studio' && s.watermark.corner === 'bl'
    && s.watermark.opacity === 0.33 && s.watermark.color === '#00ff99'
    && s.watermark.imageDataUrl === 'data:image/png;base64,iVBORw0KGgo=',
  'the watermark survives, image included');
  check(s.rebate.style === 'clean' && s.rebate.frameNumber === 33 && s.rebate.markings === false,
    'the rebate survives');
  // Reciprocity is one exposure's metered shutter time. Stamping it onto
  // another photograph would claim that frame was exposed for 120 s, so it is
  // excluded from a look alongside the geometry.
  check(s.reciprocity.enabled === false && s.reciprocity.seconds === null,
    'reciprocity is left behind: it describes one exposure');

  // Hardening, same rules the catalog applies.
  const evil = JSON.stringify([{
    name: 'Evil v0.7',
    state: {
      detail: { captureAmount: 1e9, captureRadiusPx: -3, printLongEdgeMm: 'big' },
      lens: 'nope',
      perspective: { scale: 9000, rotate: Number.NaN },
      color: { hsl: [{ hue: 'x' }], filtrationY: -50 },
      proof: { space: 'cmyk-mystery', intent: 'absolute' },
      watermark: { imageDataUrl: 'javascript:alert(1)', color: 'red', text: 'x'.repeat(9000) },
      rebate: { style: 'burnt', frameNumber: 99.6 },
      reciprocity: { seconds: 0 },
    },
  }]);
  check(fresh.importPresetsJson(evil) === 1, 'an ill-typed v0.7 preset still imports, sanitized');
  const e = fresh.listPresets().find((p) => p.name === 'Evil v0.7')!.state;
  check(e.detail.captureAmount === 100 && e.detail.captureRadiusPx === 0.4,
    'detail values are clamped to their contract ranges');
  check(e.detail.printLongEdgeMm === DEFAULT_EDIT_STATE.detail.printLongEdgeMm,
    'a string-typed detail value falls back to the default');
  check(deepEqual(e.lens, DEFAULT_EDIT_STATE.lens), 'a non-object lens block keeps the defaults');
  check(e.perspective.scale === 150 && e.perspective.rotate === 0,
    'perspective is clamped and NaN is dropped');
  check(e.color.hsl.length === 8 && e.color.hsl[0].hue === 0 && e.color.filtrationY === 0,
    'the HSL array is padded to eight ranges and filtration clamps at zero');
  check(e.proof.space === 'srgb' && e.proof.intent === 'relative',
    'unknown proofing enums fall back to the defaults');
  check(e.watermark.imageDataUrl === null,
    'a non-image data URL is refused (it would reach an image element)');
  check(e.watermark.color === '#ffffff' && e.watermark.text.length === 200,
    'the watermark colour and caption length are bounded');
  check(e.rebate.style === 'none' && e.rebate.frameNumber === 40,
    'an unknown rebate style falls back and the frame number is a clamped integer');
  check(e.reciprocity.seconds === null, 'a non-positive exposure time is refused');
}

// --- summary ------------------------------------------------------------------

console.log(`\nstate selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  const proc = (globalThis as Record<string, unknown>).process as { exitCode?: number } | undefined;
  if (proc) proc.exitCode = 1;
  throw new Error('selftest failed');
}
