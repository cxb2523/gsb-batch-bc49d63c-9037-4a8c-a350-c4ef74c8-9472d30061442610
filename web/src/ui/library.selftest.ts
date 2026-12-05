// Library UI selftest: node web/src/ui/library.selftest.ts
// Headless stub-hooks harness following web/src/ui/selftest.ts: a minimal DOM
// stand-in plus a recording LibraryHooks fake drive buildLibraryView,
// buildFilmstrip, buildCatalogSwitcher and buildVersionsPopover without a
// browser. Uses only erasable TypeScript syntax so node's type stripping
// executes it directly; module specifiers are built at runtime and CSS
// side-effect imports are short-circuited to empty modules.
//
// Covers: grid render + reconcile by id, toolbar sort/filter call flow, the
// debounced search, per-card rating clicks, keyboard rating/flag/navigation,
// open on double click / Enter, the inline remove confirmation, empty states,
// filmstrip highlight/switch/badges/wheel, object-URL revocation, and (v0.5)
// the selection arithmetic, multi-select gestures, batch keyboard, selection
// toolbar and its dialogs, colour labels and facet filters, offline badge and
// relink, the catalog switcher, the catalog manager (rename / duplicate /
// delete / export / import / relink / storage) and the versions popover.

import type {
  AppView, Catalog, ColorLabel, ContactSheetOptions, EditState, ExportOptions,
  Flag, ImageMeta, LibraryFilter, PasteScope, PhotoEntry, Rating, RelinkResult,
  Snapshot, SortKey, StorageStatus, UiHooks,
} from '../types';

// --- minimal DOM stub (installed before the UI modules are imported) --------

type Listener = (e: unknown) => void;

interface StubFile { name: string; size: number }

interface StubEl {
  tagName: string;
  className: string;
  textContent: string;
  value: string;
  type: string;
  title: string;
  placeholder: string;
  accept: string;
  innerHTML: string;
  src: string;
  alt: string;
  min: string;
  max: string;
  maxLength: number;
  spellcheck: boolean;
  multiple: boolean;
  draggable: boolean;
  disabled: boolean;
  checked: boolean;
  scrollLeft: number;
  scrollTop: number;
  offsetTop: number;
  offsetHeight: number;
  clientHeight: number;
  scrollHeight: number;
  files: StubFile[] | null;
  children: StubEl[];
  parentEl: StubEl | null;
  style: Record<string, string>;
  dataset: Record<string, string>;
  listeners: Map<string, Listener[]>;
  classList: {
    add(c: string): void;
    remove(...c: string[]): void;
    toggle(c: string, force?: boolean): void;
    contains(c: string): boolean;
  };
  append(...kids: StubEl[]): void;
  insertBefore(node: StubEl, ref: StubEl | null): StubEl;
  remove(): void;
  removeAttribute(k: string): void;
  contains(n: StubEl | null): boolean;
  addEventListener(type: string, fn: Listener, opts?: unknown): void;
  setAttribute(k: string, v: string): void;
  setPointerCapture(id: number): void;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  click(): void;
  dispatch(type: string, ev?: Record<string, unknown>): void;
}

function makeEl(tag: string): StubEl {
  const classes = new Set<string>();
  let text = '';
  const node: StubEl = {
    tagName: tag.toUpperCase(),
    get className() { return [...classes].join(' '); },
    set className(v: string) {
      classes.clear();
      for (const c of v.split(/\s+/)) if (c) classes.add(c);
    },
    // Assigning textContent replaces the element's contents, children
    // included — the components clear lists with `el.textContent = ''`.
    get textContent() { return text; },
    set textContent(v: string) {
      for (const k of node.children) k.parentEl = null;
      node.children.length = 0;
      text = v;
    },
    value: '',
    type: '',
    title: '',
    placeholder: '',
    accept: '',
    innerHTML: '',
    src: '',
    alt: '',
    min: '',
    max: '',
    maxLength: 0,
    spellcheck: true,
    multiple: false,
    draggable: true,
    disabled: false,
    checked: false,
    scrollLeft: 0,
    scrollTop: 0,
    offsetTop: 0,
    offsetHeight: 0,
    clientHeight: 0,
    scrollHeight: 0,
    files: null,
    children: [],
    parentEl: null,
    style: {},
    dataset: {},
    listeners: new Map(),
    classList: {
      add: (c) => { classes.add(c); },
      remove: (...cs) => { for (const c of cs) classes.delete(c); },
      toggle: (c, force) => {
        const on = force ?? !classes.has(c);
        if (on) classes.add(c); else classes.delete(c);
      },
      contains: (c) => classes.has(c),
    },
    append(...kids) {
      for (const k of kids) {
        if (k.parentEl) {
          const i = k.parentEl.children.indexOf(k);
          if (i >= 0) k.parentEl.children.splice(i, 1);
        }
        k.parentEl = node;
        node.children.push(k);
      }
    },
    insertBefore(kid, ref) {
      if (kid.parentEl) {
        const i = kid.parentEl.children.indexOf(kid);
        if (i >= 0) kid.parentEl.children.splice(i, 1);
      }
      kid.parentEl = node;
      const at = ref === null ? -1 : node.children.indexOf(ref);
      if (at < 0) node.children.push(kid);
      else node.children.splice(at, 0, kid);
      return kid;
    },
    remove() {
      if (node.parentEl) {
        const i = node.parentEl.children.indexOf(node);
        if (i >= 0) node.parentEl.children.splice(i, 1);
        node.parentEl = null;
      }
    },
    removeAttribute(k) {
      if (k === 'src') node.src = '';
    },
    contains(n) {
      for (let p: StubEl | null = n; p; p = p.parentEl) if (p === node) return true;
      return false;
    },
    addEventListener(t, fn) {
      const list = node.listeners.get(t);
      if (list) list.push(fn); else node.listeners.set(t, [fn]);
    },
    setAttribute() {},
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 14 }),
    click() { node.dispatch('click'); },
    dispatch(t, ev = {}) {
      const e = {
        button: 0, clientX: 0, clientY: 0, shiftKey: false, pointerId: 1,
        deltaX: 0, deltaY: 0, key: '', target: null,
        metaKey: false, ctrlKey: false, altKey: false, repeat: false,
        preventDefault: () => {}, stopPropagation: () => {}, ...ev,
      };
      for (const fn of [...(node.listeners.get(t) ?? [])]) fn(e);
    },
  } as StubEl;
  return node;
}

(globalThis as Record<string, unknown>).document = {
  createElement: (tag: string) => makeEl(tag),
  activeElement: null,
};

const winListeners = new Map<string, Listener[]>();
const winStub = {
  addEventListener(t: string, fn: Listener) {
    const list = winListeners.get(t);
    if (list) list.push(fn); else winListeners.set(t, [fn]);
  },
  removeEventListener(t: string, fn: Listener) {
    const list = winListeners.get(t);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  },
  dispatch(t: string, ev: Record<string, unknown> = {}) {
    const e = {
      key: '', target: null, metaKey: false, ctrlKey: false, altKey: false,
      shiftKey: false, repeat: false,
      preventDefault: () => {}, stopPropagation: () => {}, ...ev,
    };
    for (const fn of [...(winListeners.get(t) ?? [])]) fn(e);
  },
};
(globalThis as Record<string, unknown>).window = winStub;

// Record object-URL revocations from the components under test.
const issued: string[] = [];
const revoked: string[] = [];
(URL as unknown as { revokeObjectURL(u: string): void }).revokeObjectURL =
  (u: string) => { revoked.push(u); };

// --- extensionless-import + CSS resolver ------------------------------------

interface ResolveCtx { parentURL?: string }
type NextResolve = (specifier: string, context: ResolveCtx) => unknown;
const nodeModule = (await import('node' + ':module')) as {
  registerHooks?: (hooks: {
    resolve: (specifier: string, context: ResolveCtx, next: NextResolve) => unknown;
  }) => void;
};
nodeModule.registerHooks?.({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.css')) {
      return { url: 'data:text/javascript,', shortCircuit: true };
    }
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

const libMod = (await import('./library' + '.ts')) as typeof import('./library');
const stripMod = (await import('./filmstrip' + '.ts')) as typeof import('./filmstrip');
const selMod = (await import('./selection' + '.ts')) as typeof import('./selection');
const catMod = (await import('./catalogs' + '.ts')) as typeof import('./catalogs');
const verMod = (await import('./versions' + '.ts')) as typeof import('./versions');
const {
  OVERSCAN_ROWS, VIRTUAL_MIN, buildLibraryView, filterActive, toggleLabel, windowFor,
} = libMod;
const { buildFilmstrip } = stripMod;
const {
  DEFAULT_CONTACT_SHEET, DEFAULT_PASTE_SCOPE, EMPTY_SELECTION, pruneSelection,
  rangeBetween, selectAll, selectionOnClick, selectionOnMove, sheetCount,
} = selMod;
const { buildCatalogSwitcher, fmtBytes, usagePct } = catMod;
const { buildVersionsPopover, variantFamily, variantIndex } = verMod;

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

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const last = <T>(a: T[]): T => a[a.length - 1];

// --- DOM query helpers ------------------------------------------------------

function walk(n: StubEl, out: StubEl[], cls: string): void {
  if (n.classList.contains(cls)) out.push(n);
  for (const k of n.children) walk(k, out, cls);
}
function byClass(scope: StubEl, cls: string): StubEl[] {
  const out: StubEl[] = [];
  walk(scope, out, cls);
  return out;
}
function one(scope: StubEl, cls: string): StubEl {
  const all = byClass(scope, cls);
  if (all.length !== 1) throw new Error(`expected 1 .${cls}, found ${all.length}`);
  return all[0];
}
const visible = (n: StubEl): boolean => n.style.display !== 'none';
function btnText(scope: StubEl, text: string): StubEl {
  const b = byClass(scope, 'lui-btn').find((n) => n.textContent === text);
  if (!b) throw new Error(`no button "${text}"`);
  return b;
}

// --- fake catalog + recording LibraryHooks ----------------------------------

function mkMeta(model: string): ImageMeta {
  return {
    camera_make: model.startsWith('EOS') ? 'Canon' : 'Nikon', camera_model: model,
    iso: 400, exposure_time_s: 0.01, f_number: 2.8, focal_mm: 50, lens: null,
    captured_at: null,
  };
}

let addedSeq = 0;
function mkPhoto(
  id: string, name: string, rating: Rating, flag: Flag, model: string | null,
): PhotoEntry {
  addedSeq += 1;
  return {
    id, name, addedAt: 1700000000000 + addedSeq * 1000,
    capturedAt: 1690000000000 + addedSeq * 60000,
    meta: model ? mkMeta(model) : null, width: 6000, height: 4000,
    rating, flag, editState: null, hasHandle: false,
    catalogId: 'c1', variantOf: null, snapshots: [], keywords: [],
    colorLabel: 0, offline: false,
  };
}

const photos: PhotoEntry[] = [
  mkPhoto('p01', 'IMG_0001.CR3', 5, 'none', 'EOS R5'),
  mkPhoto('p02', 'IMG_0002.CR3', 3, 'pick', 'EOS R5'),
  mkPhoto('p03', 'IMG_0003.CR3', 0, 'none', 'EOS R5'),
  mkPhoto('p04', 'IMG_0004.CR3', 2, 'none', 'EOS R5'),
  mkPhoto('p05', 'DSC_1005.NEF', 0, 'none', 'Z 8'),
  mkPhoto('p06', 'DSC_1006.NEF', 4, 'none', 'Z 8'),
  mkPhoto('p07', 'DSC_1007.NEF', 1, 'reject', 'Z 8'),
  mkPhoto('p08', 'IMG_0008.ARW', 0, 'none', null),
  mkPhoto('p09', 'IMG_0009.ARW', 3, 'none', null),
  mkPhoto('p10', 'IMG_0010.RAF', 0, 'none', null),
  mkPhoto('p11', 'IMG_0011.DNG', 0, 'none', null), // null thumbnail
  mkPhoto('p12', 'IMG_0012.DNG', 5, 'none', 'EOS R5'),
];
// v0.5 fixtures: a colour label, keywords, an offline photo and edits.
photos[2] = { ...photos[2], colorLabel: 1 };
photos[5] = { ...photos[5], colorLabel: 4 };
photos[1] = {
  ...photos[1],
  keywords: ['iceland', 'basalt', 'long exposure', 'dusk'],
};
photos[8] = { ...photos[8], offline: true };
photos[11] = { ...photos[11], editState: {} as EditState };

let sortState: { key: SortKey; desc: boolean } = { key: 'addedAt', desc: true };
let filterState: LibraryFilter = {
  minRating: 0, flags: null, text: '',
  labels: null, hasEdits: false, variantsOnly: false, offlineOnly: false,
};
let viewState: AppView = 'library';
let currentId: string | null = null;
let urlSeq = 0;

let activeCatalog = 'c1';
const catalogRecords: Catalog[] = [
  {
    id: 'c1', name: 'Iceland 2026', createdAt: 1690000000000,
    modifiedAt: 1700000000000, photoCount: 0, coverId: null, notes: '',
  },
  {
    id: 'c2', name: 'Studio: Anna', createdAt: 1695000000000,
    modifiedAt: 1699000000000, photoCount: 4, coverId: null, notes: '',
  },
];
function catalogList(): Catalog[] {
  return catalogRecords.map((c) => (c.id === 'c1'
    ? { ...c, photoCount: photos.filter((p) => p.catalogId === 'c1').length }
    : { ...c }));
}

let selectionState: string[] = [];
let copied = false;
let snapshotList: Snapshot[] = [
  { id: 's1', name: 'Warm print', createdAt: 1700000100000, state: {} as EditState },
  { id: 's2', name: 'Cold print', createdAt: 1700000200000, state: {} as EditState },
];
let storage: StorageStatus = { persisted: false, usageBytes: 512e6, quotaBytes: 8e9 };
let relinkAnswer: RelinkResult | null = { matched: 2, unmatched: ['IMG_0009.ARW'] };
let importMode: 'ok' | 'fail' = 'ok';
let batchExportSteps = 3;

const calls = {
  setSort: [] as [SortKey, boolean][],
  setFilter: [] as Partial<LibraryFilter>[],
  rate: [] as [string, Rating][],
  setFlag: [] as [string, Flag][],
  open: [] as string[],
  removed: [] as string[],
  importedFiles: [] as number[],
  importDir: 0,
  setView: [] as AppView[],
  // v0.5
  setSelection: [] as string[][],
  rateMany: [] as [string[], Rating][],
  flagMany: [] as [string[], Flag][],
  labelMany: [] as [string[], ColorLabel][],
  movePhotos: [] as [string[], string, boolean][],
  removeMany: [] as string[][],
  copySettings: 0,
  pasteSettings: [] as [string[], PasteScope][],
  batchExport: [] as [string[], ExportOptions][],
  contactSheet: [] as [string[], ContactSheetOptions][],
  setActiveCatalog: [] as string[],
  createCatalog: [] as string[],
  renameCatalog: [] as [string, string][],
  duplicateCatalog: [] as [string, string, boolean][],
  deleteCatalog: [] as string[],
  exportCatalog: [] as [string, { includeOriginals: boolean; photoIds: string[] | null }][],
  importCatalog: [] as string[],
  relinkCatalog: [] as string[],
  requestPersistence: 0,
  createVariant: [] as [string, boolean][],
  saveSnapshot: [] as string[],
  applySnapshot: [] as string[],
  deleteSnapshot: [] as string[],
};

const changeCbs: (() => void)[] = [];
const fire = (): void => { for (const cb of [...changeCbs]) cb(); };

function cmp(a: PhotoEntry, b: PhotoEntry, key: SortKey): number {
  switch (key) {
    case 'addedAt': return a.addedAt - b.addedAt;
    case 'capturedAt': return (a.capturedAt ?? 0) - (b.capturedAt ?? 0);
    case 'name': return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    case 'rating': return a.rating - b.rating;
    case 'camera': {
      const ca = a.meta?.camera_model ?? '';
      const cb = b.meta?.camera_model ?? '';
      return ca < cb ? -1 : ca > cb ? 1 : 0;
    }
  }
}

function currentList(): PhotoEntry[] {
  const t = filterState.text.toLowerCase();
  const out = photos.filter((p) =>
    p.catalogId === activeCatalog
    && p.rating >= filterState.minRating
    && (filterState.flags === null || filterState.flags.includes(p.flag))
    && (filterState.labels === null || filterState.labels.includes(p.colorLabel))
    && (!filterState.hasEdits || p.editState !== null)
    && (!filterState.variantsOnly || p.variantOf !== null)
    && (!filterState.offlineOnly || p.offline)
    && (t === '' || p.name.toLowerCase().includes(t)
      || (p.meta?.camera_model ?? '').toLowerCase().includes(t)
      || p.keywords.some((k) => k.toLowerCase().includes(t))));
  const dir = sortState.desc ? -1 : 1;
  return [...out].sort((a, b) => cmp(a, b, sortState.key) * dir);
}

function photoIndex(id: string): number {
  return photos.findIndex((p) => p.id === id);
}

function patchPhoto(id: string, patch: Partial<PhotoEntry>): void {
  const i = photoIndex(id);
  if (i >= 0) photos[i] = { ...photos[i], ...patch };
}

const fakeLib = {
  view: () => viewState,
  setView: (v: AppView) => { calls.setView.push(v); viewState = v; },
  list: () => currentList(),
  sort: () => ({ ...sortState }),
  setSort: (key: SortKey, desc: boolean) => {
    calls.setSort.push([key, desc]);
    sortState = { key, desc };
  },
  filter: () => ({ ...filterState }),
  setFilter: (f: Partial<LibraryFilter>) => {
    calls.setFilter.push(f);
    filterState = { ...filterState, ...f };
  },
  currentId: () => currentId,
  openPhoto: (id: string) => {
    calls.open.push(id);
    currentId = id;
    viewState = 'develop';
    return Promise.resolve();
  },
  rate: (id: string, rating: Rating) => {
    calls.rate.push([id, rating]);
    patchPhoto(id, { rating });
    fire();
  },
  setFlag: (id: string, flag: Flag) => {
    calls.setFlag.push([id, flag]);
    patchPhoto(id, { flag });
    fire();
  },
  thumbnailUrl: (id: string) => {
    if (id === 'p11') return Promise.resolve(null);
    urlSeq += 1;
    const u = `blob:fake-${id}-${urlSeq}`;
    issued.push(u);
    return Promise.resolve(u);
  },
  importFiles: (files: FileList | File[]) => {
    calls.importedFiles.push((files as { length: number }).length);
    return Promise.resolve();
  },
  importDirectory: () => { calls.importDir += 1; return Promise.resolve(); },
  removeFromCatalog: (id: string) => {
    calls.removed.push(id);
    const i = photoIndex(id);
    if (i >= 0) photos.splice(i, 1);
    fire();
    return Promise.resolve();
  },
  onCatalogChange: (cb: () => void) => {
    changeCbs.push(cb);
    return () => {
      const i = changeCbs.indexOf(cb);
      if (i >= 0) changeCbs.splice(i, 1);
    };
  },

  // -- v0.5 -----------------------------------------------------------------
  catalogs: () => catalogList(),
  activeCatalogId: () => activeCatalog,
  setActiveCatalog: (id: string) => {
    calls.setActiveCatalog.push(id);
    activeCatalog = id;
    fire();
    return Promise.resolve();
  },
  createCatalog: (name: string) => {
    calls.createCatalog.push(name);
    catalogRecords.push({
      id: `c${catalogRecords.length + 1}`, name, createdAt: Date.now(),
      modifiedAt: Date.now(), photoCount: 0, coverId: null, notes: '',
    });
    fire();
    return Promise.resolve();
  },
  renameCatalog: (id: string, name: string) => {
    calls.renameCatalog.push([id, name]);
    const c = catalogRecords.find((x) => x.id === id);
    if (c) c.name = name;
    fire();
    return Promise.resolve();
  },
  duplicateCatalog: (id: string, name: string, withEdits: boolean) => {
    calls.duplicateCatalog.push([id, name, withEdits]);
    catalogRecords.push({
      id: `c${catalogRecords.length + 1}`, name, createdAt: Date.now(),
      modifiedAt: Date.now(), photoCount: 0, coverId: null, notes: '',
    });
    fire();
    return Promise.resolve();
  },
  deleteCatalog: (id: string) => {
    calls.deleteCatalog.push(id);
    const i = catalogRecords.findIndex((x) => x.id === id);
    if (i >= 0) catalogRecords.splice(i, 1);
    fire();
    return Promise.resolve();
  },
  exportCatalog: (id: string, opts: { includeOriginals: boolean; photoIds: string[] | null }) => {
    calls.exportCatalog.push([id, opts]);
    return Promise.resolve();
  },
  importCatalog: (file: File) => {
    calls.importCatalog.push(file.name);
    if (importMode === 'fail') {
      return Promise.reject(new Error('bundle schemaVersion 7 is newer than this build'));
    }
    catalogRecords.push({
      id: 'cimp', name: 'Rolls to scan', createdAt: Date.now(),
      modifiedAt: Date.now(), photoCount: 37, coverId: null, notes: '',
    });
    fire();
    return Promise.resolve();
  },
  relinkCatalog: (id: string) => {
    calls.relinkCatalog.push(id);
    return Promise.resolve(relinkAnswer);
  },
  storageStatus: () => Promise.resolve({ ...storage }),
  requestPersistence: () => {
    calls.requestPersistence += 1;
    storage = { ...storage, persisted: true };
    return Promise.resolve(true);
  },
  selection: () => [...selectionState],
  setSelection: (ids: string[]) => {
    calls.setSelection.push([...ids]);
    selectionState = [...ids];
  },
  rateMany: (ids: string[], rating: Rating) => {
    calls.rateMany.push([[...ids], rating]);
    for (const id of ids) patchPhoto(id, { rating });
    fire();
  },
  flagMany: (ids: string[], flag: Flag) => {
    calls.flagMany.push([[...ids], flag]);
    for (const id of ids) patchPhoto(id, { flag });
    fire();
  },
  labelMany: (ids: string[], label: ColorLabel) => {
    calls.labelMany.push([[...ids], label]);
    for (const id of ids) patchPhoto(id, { colorLabel: label });
    fire();
  },
  movePhotos: (ids: string[], to: string, copy: boolean) => {
    calls.movePhotos.push([[...ids], to, copy]);
    if (!copy) for (const id of ids) patchPhoto(id, { catalogId: to });
    fire();
    return Promise.resolve();
  },
  removeMany: (ids: string[]) => {
    calls.removeMany.push([...ids]);
    for (const id of ids) {
      const i = photoIndex(id);
      if (i >= 0) photos.splice(i, 1);
    }
    fire();
    return Promise.resolve();
  },
  copySettings: () => { calls.copySettings += 1; copied = true; },
  pasteSettings: (ids: string[], scope: PasteScope) => {
    calls.pasteSettings.push([[...ids], { ...scope }]);
    return Promise.resolve();
  },
  hasCopiedSettings: () => copied,
  batchExport: (
    ids: string[], opts: ExportOptions, onProgress?: (d: number, t: number) => void,
  ) => {
    calls.batchExport.push([[...ids], { ...opts }]);
    for (let i = 1; i <= batchExportSteps; i++) onProgress?.(i, batchExportSteps);
    return Promise.resolve();
  },
  contactSheet: (ids: string[], opts: ContactSheetOptions) => {
    calls.contactSheet.push([[...ids], { ...opts }]);
    return Promise.resolve();
  },
  createVariant: (id: string, fromDefault: boolean) => {
    calls.createVariant.push([id, fromDefault]);
    return Promise.resolve();
  },
  snapshots: () => [...snapshotList],
  saveSnapshot: (name: string) => {
    calls.saveSnapshot.push(name);
    snapshotList = [...snapshotList,
      { id: `s${snapshotList.length + 1}`, name, createdAt: Date.now(), state: {} as EditState }];
    return Promise.resolve();
  },
  applySnapshot: (sid: string) => { calls.applySnapshot.push(sid); },
  deleteSnapshot: (sid: string) => {
    calls.deleteSnapshot.push(sid);
    snapshotList = snapshotList.filter((s) => s.id !== sid);
    return Promise.resolve();
  },
};

const hooks = { library: fakeLib } as unknown as UiHooks;

// --- build the library view --------------------------------------------------

const mount = makeEl('div');
const libView = buildLibraryView(mount as unknown as HTMLElement, hooks);
await tick();

const root = mount.children[0];
const bar = one(root, 'lui-lib-bar');
const grid = one(root, 'lui-lib-grid');
const empty = one(root, 'lui-lib-empty');
const emptyPanels = byClass(empty, 'lui-lib-empty-panel');
const countEl = one(bar, 'lui-lib-count');
const selCountEl = one(bar, 'lui-lib-selcount');
const searchEl = one(bar, 'lui-lib-search');
const dirBtn = one(bar, 'lui-lib-dir');
const sortSelEl = one(bar, 'lui-select');
const segBtns = byClass(one(bar, 'lui-seg'), 'lui-seg-btn');
const filterStarsEl = one(bar, 'lui-stars-filter');
const labelSwatches = byClass(one(bar, 'lui-lib-labels'), 'lui-swatch');
const facetChips = byClass(one(bar, 'lui-lib-facets'), 'lui-chip');
const statusEl = one(root, 'lui-lib-status');
const selbar = one(root, 'lui-selbar');

const gridIds = (): string[] => grid.children.map((c) => c.dataset.photoId ?? '');
const cardIn = (scope: StubEl, id: string): StubEl => {
  const c = byClass(scope, 'lui-card').find((n) => n.dataset.photoId === id);
  if (!c) throw new Error(`no card for ${id}`);
  return c;
};
const cardOf = (id: string): StubEl => cardIn(grid, id);
const clickCard = (id: string, mods: Record<string, unknown> = {}): void => {
  cardOf(id).dispatch('click', mods);
};

// --- 1. initial render --------------------------------------------------------
{
  check(mount.children.length === 1, 'library view mounts a single root');
  check(byClass(grid, 'lui-card').length === 12, 'grid renders 12 cards');
  check(countEl.textContent === '12 photos', 'count readout shows "12 photos"');
  check(gridIds()[0] === 'p12', 'default sort addedAt desc puts p12 first');
  const c1 = cardOf('p01');
  const img1 = one(c1, 'lui-card-img');
  check(img1.src.includes('p01') && visible(img1), 'p01 thumbnail img has its object URL');
  check(!visible(one(c1, 'lui-card-skeleton')), 'p01 skeleton hidden after thumbnail load');
  const c11 = cardOf('p11');
  check(visible(one(c11, 'lui-card-ph')) && !visible(one(c11, 'lui-card-img')),
    'null thumbnail shows the camera placeholder');
  check(!visible(empty), 'empty state hidden while photos exist');
  check(one(cardOf('p01'), 'lui-card-file').textContent === 'IMG_0001.CR3',
    'card shows the filename');
  check(one(cardOf('p01'), 'lui-card-cap').textContent.includes('EOS R5')
    && one(cardOf('p01'), 'lui-card-cap').textContent.includes('6000×4000'),
    'card caption carries camera and dims');
  check(byClass(cardOf('p02'), 'lui-flag-pick')
    .some((n) => n.classList.contains('lui-flag-badge') && visible(n)),
    'pick badge visible on a picked photo');
  check(cardOf('p07').classList.contains('lui-rejected'),
    'rejected photo card carries the dim class');
}

// --- 2. sort controls ---------------------------------------------------------
{
  check(sortSelEl.children.length === 5, 'sort select offers 5 sort keys');
  sortSelEl.value = 'rating';
  sortSelEl.dispatch('change');
  const l = last(calls.setSort);
  check(l[0] === 'rating' && l[1] === true,
    'sort select calls setSort with the key, keeping direction');
  check(gridIds()[0] === 'p01', 'rating desc puts a 5-star photo first');
  dirBtn.dispatch('click');
  const l2 = last(calls.setSort);
  check(l2[0] === 'rating' && l2[1] === false,
    'direction toggle calls setSort with flipped desc');
  check(dirBtn.textContent === '↑', 'direction button shows ascending arrow');
  check(gridIds()[0] === 'p03', 'rating asc puts a 0-star photo first');
  sortState = { key: 'addedAt', desc: true };
  libView.refresh();
  check(gridIds()[0] === 'p12', 'external sort state change is reflected on refresh');
}

// --- 3. filter controls -------------------------------------------------------
{
  const stars = byClass(filterStarsEl, 'lui-star');
  stars[2].dispatch('click');
  check(last(calls.setFilter).minRating === 3, 'clicking the third filter star sets minRating 3');
  check(byClass(grid, 'lui-card').length === 5 && countEl.textContent === '5 photos',
    'min-rating 3 filter leaves 5 photos');
  check(stars[2].classList.contains('lui-on') && !stars[3].classList.contains('lui-on'),
    'filter star row shows fill up to 3');
  stars[2].dispatch('click');
  check(last(calls.setFilter).minRating === 0,
    'clicking the same star again clears minRating');
  check(byClass(grid, 'lui-card').length === 12, 'clearing min-rating restores 12 cards');

  segBtns[1].dispatch('click'); // Picks
  const f1 = last(calls.setFilter);
  check(Array.isArray(f1.flags) && f1.flags.length === 1 && f1.flags[0] === 'pick',
    'Picks segment sets flags [pick]');
  check(byClass(grid, 'lui-card').length === 1 && gridIds()[0] === 'p02',
    'Picks filter shows only the picked photo');
  check(segBtns[1].classList.contains('lui-active'), 'Picks segment is highlighted');

  segBtns[3].dispatch('click'); // Rejected
  check(Array.isArray(last(calls.setFilter).flags)
    && (last(calls.setFilter).flags as Flag[])[0] === 'reject',
    'Rejected segment sets flags [reject]');
  check(gridIds().length === 1 && cardOf('p07').classList.contains('lui-rejected'),
    'Rejected filter shows the dimmed reject');

  segBtns[2].dispatch('click'); // Unflagged
  check(Array.isArray(last(calls.setFilter).flags)
    && (last(calls.setFilter).flags as Flag[])[0] === 'none',
    'Unflagged segment sets flags [none]');
  check(byClass(grid, 'lui-card').length === 10, 'Unflagged filter shows 10 photos');

  segBtns[0].dispatch('click'); // All
  check(last(calls.setFilter).flags === null, 'All segment sets flags null');
  check(byClass(grid, 'lui-card').length === 12, 'All filter restores 12 cards');
}

// --- 4. debounced text search -------------------------------------------------
{
  const before = calls.setFilter.length;
  searchEl.value = 'IMG_00';
  searchEl.dispatch('input');
  searchEl.value = 'EOS';
  searchEl.dispatch('input');
  check(calls.setFilter.length === before, 'search input does not filter before the debounce');
  await sleep(300);
  check(calls.setFilter.length === before + 1, 'two quick inputs coalesce into one setFilter');
  check(last(calls.setFilter).text === 'EOS', 'debounced search sends the latest text');
  check(byClass(grid, 'lui-card').length === 5, 'text filter matches name and camera (5 photos)');
  filterState = { ...filterState, minRating: 0, flags: null, text: '' };
  libView.refresh();
  check(byClass(grid, 'lui-card').length === 12 && searchEl.value === '',
    'refresh syncs cleared filter into the search box');
}

// --- 5. selection + per-card rating -------------------------------------------
{
  clickCard('p03');
  check(cardOf('p03').classList.contains('lui-selected'), 'click selects a card');
  clickCard('p05');
  check(cardOf('p05').classList.contains('lui-selected')
    && !cardOf('p03').classList.contains('lui-selected'),
    'selection is exclusive and follows the last click');

  const beforeRoot = cardOf('p05');
  const beforeImg = one(beforeRoot, 'lui-card-img');
  const issuedBefore = issued.length;
  const stars5 = byClass(one(beforeRoot, 'lui-stars-card'), 'lui-star');
  stars5[3].dispatch('click');
  const r = last(calls.rate);
  check(r[0] === 'p05' && r[1] === 4, 'clicking the fourth star rates the right photo 4');
  check(cardOf('p05') === beforeRoot, 'rating change patches the card, no rebuild');
  check(one(cardOf('p05'), 'lui-card-img') === beforeImg,
    'thumbnail img survives a rating refresh');
  check(byClass(one(cardOf('p05'), 'lui-stars-card'), 'lui-on').length === 4,
    'card star row shows the new rating');
  check(issued.length === issuedBefore, 'no thumbnail refetch on a rating change');
  stars5[3].dispatch('click');
  const r2 = last(calls.rate);
  check(r2[0] === 'p05' && r2[1] === 0, 'clicking the current rating clears it');
}

// --- 6. keyboard --------------------------------------------------------------
{
  winStub.dispatch('keydown', { key: '3' });
  let r = last(calls.rate);
  check(r[0] === 'p05' && r[1] === 3, 'key 3 rates the selected photo');
  winStub.dispatch('keydown', { key: '0' });
  r = last(calls.rate);
  check(r[0] === 'p05' && r[1] === 0, 'key 0 clears the selected photo rating');

  winStub.dispatch('keydown', { key: 'p' });
  let fl = last(calls.setFlag);
  check(fl[0] === 'p05' && fl[1] === 'pick', 'P picks the selected photo');
  check(byClass(cardOf('p05'), 'lui-flag-pick')
    .some((n) => n.classList.contains('lui-flag-badge') && visible(n)),
    'pick badge appears after P');
  winStub.dispatch('keydown', { key: 'x' });
  fl = last(calls.setFlag);
  check(fl[0] === 'p05' && fl[1] === 'reject', 'X rejects the selected photo');
  check(cardOf('p05').classList.contains('lui-rejected'), 'reject dims the card');
  winStub.dispatch('keydown', { key: 'u' });
  fl = last(calls.setFlag);
  check(fl[0] === 'p05' && fl[1] === 'none', 'U unflags the selected photo');

  winStub.dispatch('keydown', { key: 'ArrowRight' });
  check(cardOf('p04').classList.contains('lui-selected'),
    'ArrowRight moves the selection to the next photo in grid order');
  winStub.dispatch('keydown', { key: 'ArrowLeft' });
  check(cardOf('p05').classList.contains('lui-selected'), 'ArrowLeft moves back');

  const rateCalls = calls.rate.length;
  winStub.dispatch('keydown', { key: '5', target: makeEl('input') });
  check(calls.rate.length === rateCalls, 'keys are ignored while typing in an input');
  viewState = 'develop';
  winStub.dispatch('keydown', { key: '2' });
  check(calls.rate.length === rateCalls, 'library keys are inert outside the library view');
  viewState = 'library';

  winStub.dispatch('keydown', { key: 'Enter' });
  check(last(calls.open) === 'p05', 'Enter opens the selected photo');
  viewState = 'library';
}

// --- 7. open + remove ---------------------------------------------------------
{
  cardOf('p04').dispatch('dblclick');
  check(last(calls.open) === 'p04', 'double click opens the photo in develop');
  viewState = 'library';

  const card = cardOf('p04');
  one(card, 'lui-card-more').dispatch('click');
  check(card.classList.contains('lui-confirm-open'), 'overflow button opens the inline confirm');
  check(one(card, 'lui-card-confirm-msg').textContent.includes('not deleted'),
    'confirm says the file on disk is not deleted');
  const actions = byClass(one(card, 'lui-card-confirm-actions'), 'lui-btn');
  const removeBtn = actions.find((b) => b.textContent === 'Remove');
  const cancelBtn = actions.find((b) => b.textContent === 'Cancel');
  if (!removeBtn || !cancelBtn) throw new Error('confirm buttons missing');
  cancelBtn.dispatch('click');
  check(!card.classList.contains('lui-confirm-open'), 'Cancel closes the confirm');
  card.dispatch('contextmenu');
  check(card.classList.contains('lui-confirm-open'), 'right click reopens the confirm');
  removeBtn.dispatch('click');
  check(last(calls.removed) === 'p04',
    'Remove calls removeFromCatalog with the right id');
  check(byClass(grid, 'lui-card').length === 11 && countEl.textContent === '11 photos',
    'removed photo leaves the grid and the count');
  check(revoked.some((u) => u.includes('p04')), 'removed card revokes its object URL');
  check(byClass(grid, 'lui-selected').length === 0, 'selection clears when its photo is removed');
}

// --- 8. empty states ----------------------------------------------------------
{
  filterState = { ...filterState, minRating: 0, flags: null, text: 'zzz-no-match' };
  libView.refresh();
  check(byClass(grid, 'lui-card').length === 0 && visible(empty),
    'filtered-to-nothing shows the empty state');
  check(!visible(emptyPanels[0]) && visible(emptyPanels[1]),
    'filter variant of the empty state is shown');
  const clearBtn = byClass(emptyPanels[1], 'lui-btn')
    .find((b) => b.textContent === 'Clear filters');
  if (!clearBtn) throw new Error('clear filters button missing');
  clearBtn.dispatch('click');
  check(last(calls.setFilter).text === ''
    && byClass(grid, 'lui-card').length === 11,
    'Clear filters resets the filter and restores the grid');

  const backup = photos.splice(0, photos.length);
  fire();
  check(visible(empty) && visible(emptyPanels[0]) && !visible(emptyPanels[1]),
    'truly empty catalog shows the import guidance');
  check(one(emptyPanels[0], 'lui-lib-empty-formats').textContent.includes('DNG'),
    'empty state lists supported formats');
  photos.push(...backup);
  fire();
  check(byClass(grid, 'lui-card').length === 11, 'restoring the catalog restores the grid');
}

// --- 9. import controls -------------------------------------------------------
{
  const addDir = byClass(bar, 'lui-btn').find((b) => b.textContent === 'Add folder');
  if (!addDir) throw new Error('Add folder button missing');
  addDir.dispatch('click');
  check(calls.importDir === 1, 'Add folder calls importDirectory');

  const fileInput = bar.children.find((c) => c.tagName === 'INPUT' && c.type === 'file');
  if (!fileInput) throw new Error('hidden file input missing');
  check(fileInput.accept.includes('.cr3') && fileInput.multiple,
    'file input accepts RAW extensions and multiple files');
  fileInput.files = [
    { name: 'a.cr3', size: 1 }, { name: 'b.cr3', size: 1 },
  ];
  fileInput.dispatch('change');
  check(last(calls.importedFiles) === 2,
    'file input change imports the chosen files');
  check(fileInput.value === '', 'file input resets after import');
}

// --- 10. filmstrip ------------------------------------------------------------
{
  currentId = null;
  viewState = 'develop';
  const stripMount = makeEl('div');
  const strip = buildFilmstrip(stripMount as unknown as HTMLElement, hooks);
  await tick();

  const stripRoot = stripMount.children[0];
  const scroller = one(stripRoot, 'lui-strip-scroll');
  const thumbOf = (id: string): StubEl => {
    const t = byClass(scroller, 'lui-strip-thumb').find((n) => n.dataset.photoId === id);
    if (!t) throw new Error(`no thumb for ${id}`);
    return t;
  };

  check(byClass(scroller, 'lui-strip-thumb').length === 11,
    'filmstrip renders the same filtered list (11 thumbs)');
  check(byClass(scroller, 'lui-current').length === 0,
    'no thumb highlighted while nothing is open');
  check(one(thumbOf('p01'), 'lui-strip-img').src.includes('p01'),
    'filmstrip thumb loads its own object URL');

  currentId = 'p12';
  strip.refresh();
  check(thumbOf('p12').classList.contains('lui-current'),
    'current photo gets the amber highlight');

  const opens = calls.open.length;
  thumbOf('p10').dispatch('click');
  check(last(calls.open) === 'p10', 'clicking a thumb opens that photo');
  strip.refresh();
  check(thumbOf('p10').classList.contains('lui-current')
    && !thumbOf('p12').classList.contains('lui-current'),
    'highlight follows the newly opened photo');
  thumbOf('p10').dispatch('click');
  check(calls.open.length === opens + 1, 'clicking the current thumb does not reopen it');

  check(one(thumbOf('p01'), 'lui-strip-stars').textContent === '5★',
    'thumb shows a tiny star badge');
  check(!visible(one(thumbOf('p03'), 'lui-strip-stars')),
    'unrated thumb hides the star badge');
  check(visible(one(thumbOf('p02'), 'lui-flag-pick')), 'picked thumb shows the pick chip');
  check(visible(one(thumbOf('p07'), 'lui-flag-reject'))
    && thumbOf('p07').classList.contains('lui-rejected'),
    'rejected thumb shows the chip and dims');

  scroller.dispatch('wheel', { deltaY: 120, deltaX: 0 });
  check(scroller.scrollLeft === 120, 'wheel scrolls the strip horizontally');
  check(!stripRoot.classList.contains('lui-strip-scrollable'),
    'arrow affordances stay hidden while the strip does not overflow');

  const beforeThumb = thumbOf('p01');
  fakeLib.rate('p01', 2);
  check(thumbOf('p01') === beforeThumb, 'catalog change patches the thumb, no rebuild');
  check(one(thumbOf('p01'), 'lui-strip-stars').textContent === '2★',
    'thumb star badge tracks the new rating');
  fakeLib.rate('p01', 5);

  strip.destroy();
  check(stripMount.children.length === 0, 'filmstrip destroy unmounts it');
  strip.destroy(); // idempotent
  viewState = 'library';
}

// ===========================================================================
// v0.5 — catalogs, selection, batch work
// ===========================================================================

// --- 11. selection arithmetic (pure) -----------------------------------------
{
  const order = ['a', 'b', 'c', 'd', 'e'];
  const plain = selectionOnClick(order, EMPTY_SELECTION, 'c', {});
  check(plain.ids.length === 1 && plain.ids[0] === 'c' && plain.lead === 'c'
    && plain.anchor === 'c', 'plain click selects one photo and sets the anchor');

  const range = selectionOnClick(order, plain, 'e', { shift: true });
  check(range.ids.join() === 'c,d,e', 'shift click selects the range from the anchor');
  check(range.anchor === 'c' && range.lead === 'e',
    'shift click keeps the anchor and moves the lead');

  const back = selectionOnClick(order, plain, 'a', { shift: true });
  check(back.ids.join() === 'a,b,c', 'a backwards shift range is in grid order, not click order');

  const toggled = selectionOnClick(order, range, 'a', { toggle: true });
  check(toggled.ids.join() === 'a,c,d,e', 'cmd click adds a photo in grid order');
  const untoggled = selectionOnClick(order, toggled, 'd', { toggle: true });
  check(untoggled.ids.join() === 'a,c,e', 'cmd click on a selected photo removes it');
  check(untoggled.lead === 'e', 'removing the lead moves it to the last remaining photo');

  const union = selectionOnClick(order, { ids: ['a'], anchor: 'a', lead: 'a' }, 'c',
    { shift: true, toggle: true });
  check(union.ids.join() === 'a,b,c', 'shift+cmd unions the range with the selection');

  const noAnchor = selectionOnClick(order, EMPTY_SELECTION, 'b', { shift: true });
  check(noAnchor.ids.join() === 'b', 'shift click without an anchor selects one photo');
  const gone = selectionOnClick(order, { ids: ['z'], anchor: 'z', lead: 'z' }, 'b',
    { shift: true });
  check(gone.ids.join() === 'b', 'shift range from an id that left the list selects one photo');

  check(rangeBetween(order, 'b', 'd').join() === 'b,c,d', 'rangeBetween is inclusive');
  check(rangeBetween(order, 'd', 'b').join() === 'b,c,d', 'rangeBetween is order independent');
  check(rangeBetween(order, 'b', 'zz').length === 0, 'rangeBetween of an unknown id is empty');

  const all = selectAll(order, { ids: ['b'], anchor: 'b', lead: 'b' });
  check(all.ids.length === 5 && all.lead === 'b', 'select all keeps the lead where it was');
  check(selectAll([], EMPTY_SELECTION).ids.length === 0, 'select all over an empty grid is empty');

  const moved = selectionOnMove(order, { ids: ['b'], anchor: 'b', lead: 'b' }, 1, false);
  check(moved.ids.join() === 'c' && moved.anchor === 'c', 'arrow move replaces the selection');
  const extended = selectionOnMove(order, { ids: ['b'], anchor: 'b', lead: 'b' }, 2, true);
  check(extended.ids.join() === 'b,c,d', 'shift+arrow extends the range from the anchor');
  const clamped = selectionOnMove(order, { ids: ['e'], anchor: 'e', lead: 'e' }, 3, false);
  check(clamped.lead === 'e', 'arrow move clamps at the end of the grid');
  check(selectionOnMove([], EMPTY_SELECTION, 1, false).ids.length === 0,
    'arrow move over an empty grid selects nothing');

  const pruned = pruneSelection(['a', 'c'], { ids: ['a', 'b', 'c'], anchor: 'b', lead: 'b' });
  check(pruned.ids.join() === 'a,c', 'pruning drops ids that left the filtered list');
  check(pruned.lead === null && pruned.anchor === null,
    'pruning clears a lead and anchor that are gone');
}

// --- 12. multi-select in the grid ---------------------------------------------
{
  // Sort by filename ascending so grid order differs from catalog order, and
  // the range must follow what is on screen.
  sortState = { key: 'name', desc: false };
  libView.refresh();
  const order = gridIds();
  check(order.length === 11, 'grid holds 11 photos for the selection tests');

  clickCard(order[1]);
  check(selCountEl.style.display === 'none', 'no selection chip for a single photo');
  check(!visible(selbar), 'selection toolbar stays hidden for one photo');

  clickCard(order[4], { shiftKey: true });
  check(byClass(grid, 'lui-selected').length === 4,
    'shift click selects the range across the sorted grid');
  check(last(calls.setSelection).join() === order.slice(1, 5).join(),
    'the grid mirrors the selection into hooks.setSelection in grid order');
  check(selCountEl.textContent === '4 selected' && visible(selCountEl),
    'the filter bar shows the selection count');
  check(visible(selbar), 'selection toolbar appears above one photo');
  check(one(selbar, 'lui-selbar-count').textContent === '4 selected',
    'the toolbar states the count');
  check(cardOf(order[4]).classList.contains('lui-lead'),
    'the last clicked card is the lead');

  clickCard(order[2], { metaKey: true });
  check(byClass(grid, 'lui-selected').length === 3, 'cmd click removes one photo');
  check(!cardOf(order[2]).classList.contains('lui-selected'),
    'the cmd-clicked card is no longer selected');
  clickCard(order[8], { ctrlKey: true });
  check(byClass(grid, 'lui-selected').length === 4, 'ctrl click adds a photo');

  winStub.dispatch('keydown', { key: 'a', metaKey: true });
  check(byClass(grid, 'lui-selected').length === 11, 'cmd+A selects every visible photo');
  check(one(selbar, 'lui-selbar-count').textContent === '11 selected',
    'the toolbar count follows select all');

  winStub.dispatch('keydown', { key: 'Escape' });
  check(byClass(grid, 'lui-selected').length === 0, 'Escape clears the selection');
  check(!visible(selbar), 'the toolbar hides again with nothing selected');
  check(last(calls.setSelection).length === 0, 'clearing mirrors an empty selection into hooks');

  // Column-aware arrow movement: pretend a 4-across grid.
  const cardsInOrder = order.map((id) => cardOf(id));
  for (let i = 0; i < cardsInOrder.length; i++) cardsInOrder[i].offsetTop = Math.floor(i / 4) * 100;
  clickCard(order[0]);
  winStub.dispatch('keydown', { key: 'ArrowDown' });
  check(cardOf(order[4]).classList.contains('lui-lead'),
    'ArrowDown moves one grid row down');
  winStub.dispatch('keydown', { key: 'ArrowUp', shiftKey: true });
  check(byClass(grid, 'lui-selected').length === 5,
    'shift+ArrowUp extends the selection back across the row');
  winStub.dispatch('keydown', { key: 'Escape' });
}

// --- 13. batch keyboard --------------------------------------------------------
{
  const order = gridIds();
  clickCard(order[0]);
  clickCard(order[2], { shiftKey: true });
  const ids = order.slice(0, 3);
  const rateBefore = calls.rate.length;

  winStub.dispatch('keydown', { key: '4' });
  check(last(calls.rateMany)[0].join() === ids.join() && last(calls.rateMany)[1] === 4,
    'a rating key applies to the whole selection');
  check(calls.rate.length === rateBefore, 'the single-photo rate hook is not used for a batch');

  winStub.dispatch('keydown', { key: 'p' });
  check(last(calls.flagMany)[0].join() === ids.join() && last(calls.flagMany)[1] === 'pick',
    'P flags the whole selection');
  winStub.dispatch('keydown', { key: 'x' });
  check(last(calls.flagMany)[1] === 'reject', 'X rejects the whole selection');
  winStub.dispatch('keydown', { key: 'u' });
  check(last(calls.flagMany)[1] === 'none', 'U unflags the whole selection');

  winStub.dispatch('keydown', { key: '7' });
  check(last(calls.labelMany)[0].join() === ids.join() && last(calls.labelMany)[1] === 2,
    'key 7 sets the orange label on the selection');
  winStub.dispatch('keydown', { key: '6' });
  check(last(calls.labelMany)[1] === 1, 'key 6 sets the red label');

  winStub.dispatch('keydown', { key: '0' });
  check(last(calls.rateMany)[1] === 0, 'key 0 clears the rating of the selection');

  // Back to one photo: the single-photo hooks come back.
  clickCard(order[0]);
  const many = calls.rateMany.length;
  winStub.dispatch('keydown', { key: '2' });
  check(last(calls.rate)[0] === order[0] && last(calls.rate)[1] === 2,
    'with one photo selected the single rate hook is used again');
  check(calls.rateMany.length === many, 'no batch call for a single-photo rating');
  winStub.dispatch('keydown', { key: '0' });
}

// --- 14. selection toolbar actions ---------------------------------------------
{
  const order = gridIds();
  clickCard(order[0]);
  clickCard(order[3], { shiftKey: true });
  const ids = order.slice(0, 4);

  const tbStars = byClass(one(selbar, 'lui-stars-selbar'), 'lui-star');
  tbStars[4].dispatch('click');
  check(last(calls.rateMany)[0].join() === ids.join() && last(calls.rateMany)[1] === 5,
    'the toolbar star row rates the selection');

  btnText(selbar, 'Pick').dispatch('click');
  check(last(calls.flagMany)[1] === 'pick', 'the toolbar Pick button flags the selection');
  btnText(selbar, 'Reject').dispatch('click');
  check(last(calls.flagMany)[1] === 'reject', 'the toolbar Reject button rejects the selection');
  btnText(selbar, 'Unflag').dispatch('click');
  check(last(calls.flagMany)[1] === 'none', 'the toolbar Unflag button clears flags');

  const swatches = byClass(one(selbar, 'lui-selbar-labels'), 'lui-swatch');
  check(swatches.length === 6, 'the toolbar offers five colour labels plus none');
  swatches[3].dispatch('click');
  check(last(calls.labelMany)[0].join() === ids.join() && last(calls.labelMany)[1] === 3,
    'a toolbar swatch labels the selection');
  swatches[0].dispatch('click');
  check(last(calls.labelMany)[1] === 0, 'the none swatch clears the label');

  const pasteBtn = btnText(selbar, 'Paste settings…');
  check(pasteBtn.disabled, 'paste is disabled until a develop state is copied');
  btnText(selbar, 'Copy settings').dispatch('click');
  check(calls.copySettings === 1, 'Copy settings calls the hook');
  check(!pasteBtn.disabled, 'paste enables once something is copied');
}

// --- 15. paste-scope dialog -----------------------------------------------------
{
  const ids = [...selectionState];
  const pasteDlg = one(root, 'lui-paste-backdrop');
  btnText(selbar, 'Paste settings…').dispatch('click');
  check(visible(pasteDlg), 'Paste settings opens the scope dialog');
  check(one(pasteDlg, 'lui-modal-lead').textContent.includes(`${ids.length} photos`),
    'the scope dialog says how many photos it will touch');

  const boxes = new Map<string, StubEl>();
  for (const key of ['tone', 'color', 'film', 'optics', 'geometry']) {
    boxes.set(key, one(one(pasteDlg, `lui-scope-${key}`), 'lui-check-box'));
  }
  check(boxes.get('tone')!.checked && boxes.get('color')!.checked
    && boxes.get('film')!.checked && boxes.get('optics')!.checked,
    'tone, colour, film and optics are on by default');
  check(!boxes.get('geometry')!.checked, 'geometry is off by default');
  check(DEFAULT_PASTE_SCOPE.geometry === false && DEFAULT_PASTE_SCOPE.tone === true,
    'the exported default scope keeps geometry off');
  check(one(pasteDlg, 'lui-modal-note').textContent.includes('crop belongs to one frame'),
    'the dialog explains why geometry is off');

  boxes.get('geometry')!.checked = true;
  boxes.get('geometry')!.dispatch('change');
  boxes.get('film')!.checked = false;
  boxes.get('film')!.dispatch('change');
  btnText(pasteDlg, 'Paste').dispatch('click');
  const [pids, scope] = last(calls.pasteSettings);
  check(pids.join() === ids.join(), 'paste applies to the selected ids');
  check(scope.geometry === true && scope.film === false && scope.tone === true,
    'paste carries exactly the scope the dialog shows');
  check(!visible(pasteDlg), 'the dialog closes after pasting');

  btnText(selbar, 'Paste settings…').dispatch('click');
  check(!one(one(pasteDlg, 'lui-scope-geometry'), 'lui-check-box').checked,
    'reopening the dialog returns to the safe default rather than remembering geometry');
  winStub.dispatch('keydown', { key: 'Escape' });
  check(!visible(pasteDlg), 'Escape closes the scope dialog');
  check(byClass(grid, 'lui-selected').length === 4,
    'the Escape that closed a dialog did not also clear the selection');
}

// --- 16. move / copy to another catalog -----------------------------------------
{
  const moveDlg = one(root, 'lui-move-backdrop');
  btnText(selbar, 'Move / copy…').dispatch('click');
  check(visible(moveDlg), 'Move / copy opens its dialog');
  const target = one(moveDlg, 'lui-move-target');
  const optionIds = target.children.map((o) => o.value);
  check(!optionIds.includes('c1'), 'the active catalog is not offered as a target');
  check(optionIds.includes('c2'), 'the other catalog is offered as a target');
  check(target.value === 'c2', 'the first target is preselected');

  const ids = [...selectionState];
  btnText(moveDlg, 'Copy').dispatch('click');
  const [cids, cto, ccopy] = last(calls.movePhotos);
  check(cids.join() === ids.join() && cto === 'c2' && ccopy === true,
    'Copy calls movePhotos with copy=true and the selected ids');
  check(byClass(grid, 'lui-card').length === 11, 'a copy leaves the photos in this catalog');
  check(byClass(grid, 'lui-selected').length === 4, 'a copy keeps the selection');

  btnText(selbar, 'Move / copy…').dispatch('click');
  btnText(moveDlg, 'Move').dispatch('click');
  await tick();
  const [mids, mto, mcopy] = last(calls.movePhotos);
  check(mids.join() === ids.join() && mto === 'c2' && mcopy === false,
    'Move calls movePhotos with copy=false');
  check(byClass(grid, 'lui-card').length === 7, 'moved photos leave the active catalog');
  check(byClass(grid, 'lui-selected').length === 0, 'a move clears the selection');

  // Put them back so the rest of the run has a full catalog again.
  for (const id of ids) patchPhoto(id, { catalogId: 'c1' });
  fire();
  check(byClass(grid, 'lui-card').length === 11, 'the moved photos come back for the next tests');
}

// --- 17. batch export ------------------------------------------------------------
{
  const order = gridIds();
  clickCard(order[0]);
  clickCard(order[2], { shiftKey: true });
  const ids = order.slice(0, 3);
  const dlg = one(root, 'lui-batch-backdrop');
  btnText(selbar, 'Export…').dispatch('click');
  check(visible(dlg), 'Export opens the batch export dialog');
  check(one(dlg, 'lui-modal-lead').textContent.includes('3 photos'),
    'the export dialog states the number of photos');
  check(one(dlg, 'lui-batch-name').value === '{name}',
    'the filename defaults to the per-photo name token');
  check(one(dlg, 'lui-modal-note').textContent.includes('{stock}'),
    'the dialog lists the naming tokens');

  const fmt = one(dlg, 'lui-batch-format');
  const qualityRow = one(dlg, 'lui-batch-qrow');
  check(visible(qualityRow), 'JPEG quality is shown while the format is JPEG');
  fmt.value = 'tiff16';
  fmt.dispatch('change');
  check(!visible(qualityRow), 'JPEG quality hides for a non-JPEG format');
  fmt.value = 'jpeg';
  fmt.dispatch('change');

  one(dlg, 'lui-batch-size').value = '2048';
  btnText(dlg, 'Export').dispatch('click');
  const [eids, opts] = last(calls.batchExport);
  check(eids.join() === ids.join(), 'batch export receives the selected ids');
  check(opts.format === 'jpeg' && opts.maxDim === 2048 && opts.quality === 92,
    'batch export carries the chosen format, size and quality');
  check(opts.filenameBase === '{name}' && opts.border === null,
    'batch export uses the filename template and no border');
  const prog = one(dlg, 'lui-prog');
  check(prog.style.display !== 'none', 'the export dialog shows a progress bar');
  check(one(prog, 'lui-prog-label').textContent.includes('3 of 3'),
    'the progress bar tracks the per-photo callback');
  await tick();
  check(one(prog, 'lui-prog-label').textContent.includes('Exported 3'),
    'the progress bar reports the finished export');
  btnText(dlg, 'Close').dispatch('click');
  check(!visible(dlg), 'Close dismisses the export dialog');
}

// --- 18. contact sheet -------------------------------------------------------------
{
  check(sheetCount(30, 5, 6) === 1, 'a full grid fits on one sheet');
  check(sheetCount(31, 5, 6) === 2, 'one frame over the grid needs a second sheet');
  check(sheetCount(0, 5, 6) === 1, 'an empty selection still counts as one sheet');
  check(DEFAULT_CONTACT_SHEET.columns === 5 && DEFAULT_CONTACT_SHEET.rows === 6,
    'the contact sheet defaults to a 5×6 proof grid');

  const ids = [...selectionState];
  const dlg = one(root, 'lui-sheet-backdrop');
  btnText(selbar, 'Contact sheet…').dispatch('click');
  check(visible(dlg), 'Contact sheet opens its dialog');
  check(one(dlg, 'lui-modal-lead').textContent === '3 photos on 1 sheet of 30 frames.',
    'the dialog states photos, sheets and frames per sheet');

  const cols = one(dlg, 'lui-sheet-cols');
  const rows = one(dlg, 'lui-sheet-rows');
  check(cols.value === '5' && rows.value === '6', 'the grid inputs show the defaults');
  cols.value = '2';
  cols.dispatch('input');
  rows.value = '1';
  rows.dispatch('input');
  check(one(dlg, 'lui-modal-lead').textContent === '3 photos on 2 sheets of 2 frames.',
    'changing the grid recomputes the sheet count');

  const bg = one(dlg, 'lui-sheet-bg');
  bg.value = 'not-a-hex';
  bg.dispatch('input');
  check(bg.classList.contains('lui-invalid'), 'an invalid background hex is marked');
  bg.value = '#101010';
  bg.dispatch('input');
  check(!bg.classList.contains('lui-invalid'), 'a valid hex clears the mark');

  one(dlg, 'lui-sheet-format').value = 'png8';
  one(dlg, 'lui-sheet-name').value = 'iceland-proofs';
  one(one(dlg, 'lui-sheet-frames'), 'lui-check-box').checked = false;
  btnText(dlg, 'Render sheet').dispatch('click');
  const [sids, opts] = last(calls.contactSheet);
  check(sids.join() === ids.join(), 'the contact sheet renders the selected photos');
  check(opts.columns === 2 && opts.rows === 1, 'the sheet options carry the chosen grid');
  check(opts.background === '#101010' && opts.format === 'png8',
    'the sheet options carry the background and format');
  check(opts.showFilenames === true && opts.showFrameNumbers === false,
    'the caption toggles land in the options');
  check(opts.filenameBase === 'iceland-proofs' && opts.sheetLongEdge === 3000,
    'the sheet options carry the filename and sheet size');
  check(one(one(dlg, 'lui-prog'), 'lui-prog-label').textContent.includes('sheet'),
    'the sheet dialog reports progress');
  await tick();
  check(one(one(dlg, 'lui-prog'), 'lui-prog-label').textContent.includes('rendered'),
    'the sheet dialog reports completion');
  btnText(dlg, 'Cancel').dispatch('click');
}

// --- 19. batch remove ---------------------------------------------------------------
{
  const order = gridIds();
  clickCard(order[0]);
  clickCard(order[1], { shiftKey: true });
  const ids = [...selectionState];
  btnText(selbar, 'Remove…').dispatch('click');
  check(selbar.classList.contains('lui-selbar-confirm'), 'Remove opens the confirmation');
  const msg = one(selbar, 'lui-selbar-confirmmsg').textContent;
  check(msg.includes('2 photos') && msg.includes('No file on disk is deleted'),
    'the batch confirm states the count and that no file is deleted');
  btnText(selbar, 'Cancel').dispatch('click');
  check(!selbar.classList.contains('lui-selbar-confirm'), 'Cancel closes the confirmation');

  btnText(selbar, 'Remove…').dispatch('click');
  btnText(selbar, 'Remove').dispatch('click');
  await tick();
  check(last(calls.removeMany).join() === ids.join(),
    'the batch remove calls removeMany with the selected ids');
  check(byClass(grid, 'lui-card').length === 9, 'the removed photos leave the grid');
  check(byClass(grid, 'lui-selected').length === 0, 'the selection is empty after a batch remove');

  // Restore the two photos for the remaining sections.
  photos.push(
    mkPhoto('p13', 'ZZ_0013.CR3', 0, 'none', 'EOS R5'),
    mkPhoto('p14', 'ZZ_0014.CR3', 0, 'none', 'EOS R5'),
  );
  fire();
  check(byClass(grid, 'lui-card').length === 11, 'the grid is back to 11 photos');
}

// --- 20. clearing from the toolbar ---------------------------------------------------
{
  const order = gridIds();
  clickCard(order[0]);
  clickCard(order[1], { shiftKey: true });
  check(visible(selbar), 'the toolbar is up for the clear test');
  one(selbar, 'lui-selbar-clear').dispatch('click');
  check(byClass(grid, 'lui-selected').length === 0, 'the toolbar clear button empties the selection');
  check(!visible(selbar), 'the toolbar hides itself after clearing');
}

// --- 21. colour labels, keywords, facets and offline ----------------------------------
{
  check((toggleLabel(null, 3) ?? []).join() === '3', 'toggleLabel starts a label set');
  check((toggleLabel([1, 3], 2) ?? []).join() === '1,2,3', 'toggleLabel keeps the set sorted');
  check((toggleLabel([1, 3], 3) ?? []).join() === '1', 'toggleLabel removes a label');
  check(toggleLabel([3], 3) === null, 'removing the last label means "all labels"');
  check(filterActive({
    minRating: 0, flags: null, text: '', labels: null,
    hasEdits: false, variantsOnly: false, offlineOnly: false,
  }) === false, 'an untouched filter is not active');
  check(filterActive({
    minRating: 0, flags: null, text: '', labels: null,
    hasEdits: false, variantsOnly: false, offlineOnly: true,
  }) === true, 'a facet alone makes the filter active');

  // Card decorations.
  const p03 = cardOf('p03');
  const dot = one(p03, 'lui-card-label');
  check(visible(dot) && dot.dataset.label === '1', 'a labelled photo shows its colour dot');
  check(!visible(one(cardOf('p01'), 'lui-card-label')), 'an unlabelled photo shows no dot');
  const kws = byClass(cardOf('p02'), 'lui-kw');
  check(kws.length === 4 && kws[0].textContent === 'iceland',
    'keywords render as chips on the card');
  check(kws[3].textContent === '+1' && kws[3].title.includes('dusk'),
    'the fourth chip counts the rest and lists them in its tooltip');
  check(!visible(one(cardOf('p01'), 'lui-card-keywords')),
    'a photo without keywords has no keyword row');

  const p09 = cardOf('p09');
  check(visible(one(p09, 'lui-card-offline')) && p09.classList.contains('lui-offline'),
    'an offline photo carries the offline badge');
  check(visible(one(p09, 'lui-card-relink')), 'an offline photo offers Relink');
  check(!visible(one(cardOf('p01'), 'lui-card-offline')),
    'an online photo shows no offline badge');

  one(p09, 'lui-card-relink').dispatch('click');
  check(last(calls.relinkCatalog) === 'c1', 'Relink runs against the active catalog');
  await tick();
  check(visible(statusEl) && one(statusEl, 'lui-lib-statusmsg').textContent
    === 'Relinked 2 photos. 1 still missing: IMG_0009.ARW.',
    'the relink result reports matched and unmatched files');
  btnText(statusEl, 'Dismiss').dispatch('click');
  check(!visible(statusEl), 'the status strip can be dismissed');

  relinkAnswer = null;
  one(cardOf('p09'), 'lui-card-relink').dispatch('click');
  await tick();
  check(one(statusEl, 'lui-lib-statusmsg').textContent.includes('cannot open a folder picker'),
    'a browser without the folder picker says so instead of failing silently');
  relinkAnswer = { matched: 2, unmatched: [] };
  btnText(statusEl, 'Dismiss').dispatch('click');

  // Filter bar.
  labelSwatches[1].dispatch('click');
  check((last(calls.setFilter).labels ?? []).join() === '1',
    'a filter swatch sets the label filter');
  check(byClass(grid, 'lui-card').length === 1 && gridIds()[0] === 'p03',
    'the label filter narrows the grid');
  check(labelSwatches[1].classList.contains('lui-active'), 'the active swatch is marked');
  labelSwatches[1].dispatch('click');
  check(last(calls.setFilter).labels === null, 'clicking the swatch again clears the label filter');

  facetChips[2].dispatch('click'); // Offline
  check(last(calls.setFilter).offlineOnly === true, 'the Offline chip sets offlineOnly');
  check(byClass(grid, 'lui-card').length === 1 && gridIds()[0] === 'p09',
    'the offline facet shows only the offline photo');
  check(facetChips[2].classList.contains('lui-active'), 'the active facet chip is marked');
  facetChips[2].dispatch('click');
  check(byClass(grid, 'lui-card').length === 11, 'clearing the facet restores the grid');

  facetChips[0].dispatch('click'); // Edited
  check(last(calls.setFilter).hasEdits === true, 'the Edited chip sets hasEdits');
  check(byClass(grid, 'lui-card').length === 1 && gridIds()[0] === 'p12',
    'the edited facet shows only photos with a develop state');
  facetChips[0].dispatch('click');

  searchEl.value = 'basalt';
  searchEl.dispatch('input');
  await sleep(300);
  check(byClass(grid, 'lui-card').length === 1 && gridIds()[0] === 'p02',
    'the search box matches keywords too');
  searchEl.value = '';
  searchEl.dispatch('input');
  await sleep(300);
}

// --- 22. catalog switcher ---------------------------------------------------------
{
  const swMount = makeEl('div');
  const sw = buildCatalogSwitcher(hooks);
  swMount.append(sw.el as unknown as StubEl, sw.managerEl as unknown as StubEl);
  const swEl = swMount.children[0];
  const trigger = one(swEl, 'lui-catsw-btn');
  const menu = one(swEl, 'lui-catsw-menu');

  check(one(trigger, 'lui-catsw-name').textContent === 'Iceland 2026',
    'the switcher names the active catalog');
  check(one(trigger, 'lui-catsw-count').textContent === '11',
    'the switcher shows the active catalog photo count');
  check(!visible(menu), 'the dropdown starts closed');

  trigger.dispatch('click');
  check(visible(menu), 'clicking the switcher opens the dropdown');
  const items = byClass(menu, 'lui-catsw-item');
  check(items.length === 2, 'the dropdown lists both catalogs');
  check(items[0].classList.contains('lui-active')
    && one(items[0], 'lui-catsw-mark').textContent === '●',
    'the active catalog is marked in the dropdown');
  check(one(items[1], 'lui-catsw-itemcount').textContent === '4',
    'each catalog shows its own photo count');

  items[1].dispatch('click');
  await tick();
  check(last(calls.setActiveCatalog) === 'c2', 'picking a catalog switches to it');
  check(!visible(menu), 'the dropdown closes after switching');
  check(one(trigger, 'lui-catsw-name').textContent === 'Studio: Anna',
    'the switcher follows the active catalog');
  check(byClass(grid, 'lui-card').length === 0,
    'the library view is scoped to the active catalog');
  await fakeLib.setActiveCatalog('c1');
  check(byClass(grid, 'lui-card').length === 11, 'switching back restores the library');

  trigger.dispatch('click');
  const nameInput = one(menu, 'lui-catsw-newname');
  const createBtn = btnText(menu, 'Create');
  createBtn.dispatch('click');
  check(calls.createCatalog.length === 0 && nameInput.classList.contains('lui-invalid'),
    'an empty catalog name is refused');
  nameInput.value = 'Rolls to scan';
  createBtn.dispatch('click');
  await tick();
  check(last(calls.createCatalog) === 'Rolls to scan', 'Create makes a catalog with that name');
  check(!visible(menu), 'creating closes the dropdown');

  trigger.dispatch('click');
  check(byClass(one(swEl, 'lui-catsw-list'), 'lui-catsw-item').length === 3,
    'the new catalog appears in the dropdown');
  winStub.dispatch('pointerdown', { target: makeEl('div') });
  check(!visible(menu), 'a click outside closes the dropdown');

  // Clean up the extra catalog so the manager section has a known list.
  await fakeLib.deleteCatalog('c3');
  calls.deleteCatalog.length = 0;

  const managerEl = swMount.children[1];
  check(!visible(managerEl), 'the manager starts closed');
  trigger.dispatch('click');
  btnText(menu, 'Manage catalogs…').dispatch('click');
  check(visible(managerEl) && !visible(menu),
    'Manage catalogs opens the manager and closes the dropdown');
  sw.handleEscape();
  check(!visible(managerEl), 'Escape closes the manager');

  // --- 23. catalog manager ---------------------------------------------------
  sw.openManager();
  await tick();
  const mgr = managerEl;
  const rows = byClass(mgr, 'lui-catmgr-row');
  check(rows.length === 2, 'the manager lists both catalogs');
  check(rows[0].classList.contains('lui-active')
    && one(rows[0], 'lui-catmgr-activetag').textContent === 'active',
    'the active catalog is tagged in the manager');
  check(one(rows[0], 'lui-catmgr-meta').textContent.includes('11 photos')
    && one(rows[0], 'lui-catmgr-meta').textContent.includes('created')
    && one(rows[0], 'lui-catmgr-meta').textContent.includes('modified'),
    'each row shows the count and both dates');
  check(one(rows[0], 'lui-cat-open').disabled && !one(rows[1], 'lui-cat-open').disabled,
    'the active catalog cannot be opened again');
  check(!one(rows[0], 'lui-cat-delete').disabled,
    'delete is available while more than one catalog exists');

  // rename
  one(rows[1], 'lui-cat-rename').dispatch('click');
  const renamePanel = one(byClass(mgr, 'lui-catmgr-row')[1], 'lui-cat-renamep');
  const renameInput = one(renamePanel, 'lui-cat-renameinput');
  check(renameInput.value === 'Studio: Anna', 'rename starts from the current name');
  renameInput.value = '';
  btnText(renamePanel, 'Save').dispatch('click');
  check(calls.renameCatalog.length === 0 && renameInput.classList.contains('lui-invalid'),
    'an empty rename is refused');
  renameInput.value = 'Studio: Anna B';
  btnText(renamePanel, 'Save').dispatch('click');
  await tick();
  check(last(calls.renameCatalog)[0] === 'c2' && last(calls.renameCatalog)[1] === 'Studio: Anna B',
    'Save renames the catalog');
  check(byClass(mgr, 'lui-cat-renamep').length === 0, 'the rename panel closes after saving');

  // duplicate
  one(byClass(mgr, 'lui-catmgr-row')[0], 'lui-cat-dup').dispatch('click');
  const dupPanel = one(mgr, 'lui-cat-dupp');
  check(one(dupPanel, 'lui-cat-dupname').value === 'Iceland 2026 copy',
    'duplicate proposes a name');
  const dupEdits = one(one(dupPanel, 'lui-cat-dupedits'), 'lui-check-box');
  check(dupEdits.checked, 'duplicate includes edits by default');
  dupEdits.checked = false;
  btnText(dupPanel, 'Duplicate').dispatch('click');
  await tick();
  const dup = last(calls.duplicateCatalog);
  check(dup[0] === 'c1' && dup[1] === 'Iceland 2026 copy' && dup[2] === false,
    'duplicate passes the id, the name and the include-edits choice');
  await fakeLib.deleteCatalog(last(catalogList()).id);
  calls.deleteCatalog.length = 0;

  // delete
  one(byClass(mgr, 'lui-catmgr-row')[1], 'lui-cat-delete').dispatch('click');
  const delPanel = one(mgr, 'lui-cat-delp');
  const delMsg = one(delPanel, 'lui-catmgr-confirm').textContent;
  check(delMsg.includes('Studio: Anna B') && delMsg.includes('4 photo records'),
    'the delete confirm names the catalog and its records');
  check(delMsg.includes('No file on disk is deleted.'),
    'the delete confirm states plainly that no source file is deleted');
  btnText(delPanel, 'Cancel').dispatch('click');
  check(byClass(mgr, 'lui-cat-delp').length === 0, 'delete can be cancelled');
  one(byClass(mgr, 'lui-catmgr-row')[1], 'lui-cat-delete').dispatch('click');
  one(mgr, 'lui-cat-delgo').dispatch('click');
  await tick();
  check(last(calls.deleteCatalog) === 'c2', 'Delete catalog removes the right catalog');
  check(byClass(mgr, 'lui-catmgr-row').length === 1, 'the deleted catalog leaves the list');
  check(one(mgr, 'lui-cat-delete').disabled,
    'the last remaining catalog cannot be deleted');

  // export
  one(mgr, 'lui-cat-export').dispatch('click');
  const expPanel = one(mgr, 'lui-cat-expp');
  const expOrig = one(one(expPanel, 'lui-cat-exporiginals'), 'lui-check-box');
  check(!expOrig.checked, 'export leaves originals out by default');
  check(one(expPanel, 'lui-check-hint').textContent.includes('offline'),
    'the export hint explains what leaving originals out means');
  one(expPanel, 'lui-cat-expgo').dispatch('click');
  let [eid, eopts] = last(calls.exportCatalog);
  check(eid === 'c1' && eopts.includeOriginals === false && eopts.photoIds === null,
    'export sends the whole catalog without originals');
  check(one(one(expPanel, 'lui-prog'), 'lui-prog-label').textContent.includes('.lumiere'),
    'the export shows progress naming the bundle');
  await tick();
  check(one(one(expPanel, 'lui-prog'), 'lui-prog-label').textContent.includes('Exported'),
    'the export reports completion');
  expOrig.checked = true;
  one(expPanel, 'lui-cat-expgo').dispatch('click');
  [eid, eopts] = last(calls.exportCatalog);
  check(eopts.includeOriginals === true, 'checking include originals reaches the hook');
  await tick();

  // relink from the manager
  one(mgr, 'lui-cat-relink').dispatch('click');
  await tick();
  check(last(calls.relinkCatalog) === 'c1', 'the manager relinks the catalog of that row');
  check(one(mgr, 'lui-catmgr-result').textContent === 'Relinked 2 photos.',
    'the manager reports the relink result on the row');

  // import
  const importInput = one(mgr, 'lui-catmgr-file');
  check(importInput.accept === '.lumiere,.photolab',
    'the import picker accepts .lumiere bundles and the pre-rename .photolab ones');
  importInput.files = [{ name: 'rolls.lumiere', size: 12345 }];
  importInput.dispatch('change');
  const importProgLabel = one(one(mgr, 'lui-catmgr-import'), 'lui-prog-label');
  check(importProgLabel.textContent.includes('rolls.lumiere'),
    'the import shows progress naming the bundle');
  await tick();
  await tick();
  check(last(calls.importCatalog) === 'rolls.lumiere', 'the chosen bundle reaches importCatalog');
  check(importProgLabel.textContent.includes('Rolls to scan (37 photos)'),
    'the import summarises the catalog it created');
  check(byClass(mgr, 'lui-catmgr-row').length === 2, 'the imported catalog joins the list');

  importMode = 'fail';
  importInput.files = [{ name: 'broken.lumiere', size: 9 }];
  importInput.dispatch('change');
  await tick();
  await tick();
  check(importProgLabel.textContent.includes('newer than this build'),
    'a refused bundle reports why');
  check(importProgLabel.textContent.includes('Existing catalogs are unchanged'),
    'a failed import promises the existing catalogs are untouched');
  check(byClass(mgr, 'lui-catmgr-row').length === 2, 'a failed import adds no catalog');
  importMode = 'ok';

  // storage
  const store = one(mgr, 'lui-catmgr-storage');
  check(one(store, 'lui-storage-read').textContent === '512 MB of 8.00 GB used (6.4 %)',
    'the storage panel reads usage against quota');
  check(one(store, 'lui-storage-fill').style.width === '6.4%',
    'the storage bar is filled to the usage fraction');
  check(one(store, 'lui-storage-persist').textContent.includes('may evict'),
    'a non-persistent database warns about eviction');
  const persistBtn = btnText(store, 'Request persistence');
  check(visible(persistBtn), 'the persistence button is offered while it is not granted');
  persistBtn.dispatch('click');
  await tick();
  await tick();
  check(calls.requestPersistence === 1, 'the button requests persistence');
  check(one(store, 'lui-storage-persist').textContent.includes('granted'),
    'a granted database says so');
  check(!visible(persistBtn), 'the request button disappears once granted');

  check(fmtBytes(0) === '0 MB' && fmtBytes(512000) === '512 kB',
    'fmtBytes prints kB below a megabyte');
  check(fmtBytes(1.5e6) === '1.5 MB' && fmtBytes(2.4e9) === '2.40 GB',
    'fmtBytes switches unit at a thousand megabytes');
  check(usagePct({ persisted: false, usageBytes: 1, quotaBytes: 0 }) === 0,
    'an unknown quota reads as 0 %');

  // An open manager tracks changes made elsewhere (an import finishing, a
  // rename from another surface) instead of showing a stale list.
  await fakeLib.renameCatalog('c1', 'Iceland 2026 (field)');
  check(one(byClass(mgr, 'lui-catmgr-row')[0], 'lui-catmgr-name').textContent
    .startsWith('Iceland 2026 (field)'),
    'an open manager re-renders when a catalog changes elsewhere');
  await fakeLib.renameCatalog('c1', 'Iceland 2026');
  calls.renameCatalog.length = 0;

  sw.destroy();
  check(swMount.children.length === 0, 'destroying the switcher unmounts it and its manager');
}

// --- 24. versions popover ------------------------------------------------------
{
  const verMount = makeEl('div');
  const ver = buildVersionsPopover(hooks);
  verMount.append(ver.el as unknown as StubEl);
  const verEl = verMount.children[0];
  const trigger = one(verEl, 'lui-versions-btn');
  const pop = one(verEl, 'lui-ver-pop');
  const ensureOpen = (): void => { if (!ver.isOpen()) trigger.dispatch('click'); };

  currentId = null;
  ver.refresh();
  check(trigger.disabled, 'the versions button is disabled with no photo open');
  check(trigger.title.includes('Open a photo'), 'the disabled button says what to do');

  // A variant of p12, plus the two snapshots the fake carries.
  photos.push({ ...mkPhoto('p12v', 'IMG_0012.CR3', 0, 'none', 'EOS R5'), variantOf: 'p12' });
  currentId = 'p12';
  fire();
  ver.refresh();
  check(!trigger.disabled, 'the versions button enables once a photo is open');
  check(one(trigger, 'lui-versions-count').textContent === '3',
    'the badge counts sibling variants plus snapshots');

  trigger.dispatch('click');
  check(visible(pop), 'the trigger opens the popover');
  const varItems = byClass(one(verEl, 'lui-ver-variants'), 'lui-ver-item');
  check(varItems.length === 2, 'the popover lists the original and its variant');
  check(one(varItems[0], 'lui-ver-itemname').textContent === 'Original'
    && one(varItems[1], 'lui-ver-itemname').textContent === 'Variant 1',
    'the family is labelled original first, then variants');
  check(varItems[0].classList.contains('lui-current'), 'the open photo is marked current');

  const opensBefore = calls.open.length;
  varItems[1].dispatch('click');
  check(last(calls.open) === 'p12v', 'clicking a variant opens it');
  check(calls.open.length === opensBefore + 1 && !visible(pop),
    'opening a variant closes the popover');

  ensureOpen();
  btnText(one(verEl, 'lui-ver-variants'), 'New variant').dispatch('click');
  check(last(calls.createVariant)[0] === 'p12v' && last(calls.createVariant)[1] === false,
    'New variant duplicates the current develop state');
  btnText(one(verEl, 'lui-ver-variants'), 'From default').dispatch('click');
  check(last(calls.createVariant)[1] === true,
    'From default starts the variant clean');
  await tick();

  ensureOpen();
  const snapSec = one(verEl, 'lui-ver-snapshots');
  const snapItems = byClass(snapSec, 'lui-ver-snap');
  check(snapItems.length === 2, 'the popover lists the snapshots of the open photo');
  check(one(snapItems[0], 'lui-ver-itemname').textContent === 'Warm print',
    'a snapshot shows its name');
  one(snapItems[0], 'lui-ver-apply').dispatch('click');
  check(last(calls.applySnapshot) === 's1', 'clicking a snapshot applies it');

  ensureOpen();
  const nameInput = one(snapSec, 'lui-ver-name');
  one(snapSec, 'lui-ver-save').dispatch('click');
  check(calls.saveSnapshot.length === 0 && nameInput.classList.contains('lui-invalid'),
    'an unnamed snapshot is refused');
  nameInput.value = 'Selenium';
  one(snapSec, 'lui-ver-save').dispatch('click');
  await tick();
  check(last(calls.saveSnapshot) === 'Selenium', 'a named snapshot is saved');
  check(byClass(one(verEl, 'lui-ver-snapshots'), 'lui-ver-snap').length === 3,
    'the new snapshot joins the list');
  one(byClass(one(verEl, 'lui-ver-snapshots'), 'lui-ver-snap')[2], 'lui-ver-del')
    .dispatch('click');
  await tick();
  check(last(calls.deleteSnapshot) === 's3', 'the delete affordance removes that snapshot');
  check(byClass(one(verEl, 'lui-ver-snapshots'), 'lui-ver-snap').length === 2,
    'the deleted snapshot leaves the list');

  winStub.dispatch('pointerdown', { target: makeEl('div') });
  check(!ver.isOpen(), 'a click outside closes the versions popover');

  const family = variantFamily(currentList(), 'p12v');
  check(family.length === 2 && family[0].id === 'p12',
    'variantFamily returns the parent and its variants from either side');
  check(variantIndex(family, 'p12v') === 2, 'variantIndex is 1-based within the family');
  check(variantFamily(currentList(), 'nope').length === 0,
    'variantFamily of an unknown photo is empty');

  ver.destroy();
  check(verMount.children.length === 0, 'destroying the versions popover unmounts it');
  currentId = 'p12';
}

// --- 25. destroy ----------------------------------------------------------------
{
  viewState = 'library';
  libView.destroy();
  check(mount.children.length === 0, 'library destroy unmounts it');
  const rateCalls = calls.rate.length;
  winStub.dispatch('keydown', { key: '4' });
  check(calls.rate.length === rateCalls, 'keyboard handler removed on destroy');
  check((winListeners.get('keydown') ?? []).length === 0,
    'no leaked window keydown listeners');
  check((winListeners.get('pointerdown') ?? []).length === 0,
    'no leaked window pointerdown listeners from the switcher or the popover');
  check(changeCbs.length === 0, 'every component unsubscribed from onCatalogChange');
  libView.destroy(); // idempotent
}

// ===========================================================================
// v0.7 — grid virtualization
// ===========================================================================

// --- 26. the window arithmetic (pure) -------------------------------------------
{
  const g = { viewportH: 900, columns: 4, rowH: 200, gap: 20 }; // pitch 220
  const w0 = windowFor(500, 0, g, true);
  check(w0.rows === 125 && w0.columns === 4, '500 photos over 4 columns are 125 rows');
  check(w0.first === 0 && w0.count === 28,
    'at the top the window is the 5 visible rows plus the overscan below (28 cards)');
  check(w0.rowsAbove === 0 && w0.rowsBelow === 118,
    'the spacers account for every row outside the window');
  check(OVERSCAN_ROWS === 2 && VIRTUAL_MIN === 120,
    'the tuning constants are the documented ones');

  const w1 = windowFor(500, 4400, g, true); // row 20 at the top edge
  check(w1.first === 72 && w1.count === 36,
    'scrolled to row 20 the window starts two rows earlier (index 72)');
  check(w1.rowsAbove === 18 && w1.rowsBelow === 98,
    'the spacers follow the window down the list');
  check(w1.rowsAbove * (w1.rowH + g.gap) === 3960,
    'the top spacer is the exact height of the rows it stands in for');

  const wEnd = windowFor(500, 1e6, g, true);
  check(wEnd.rowsBelow === 0 && wEnd.first + wEnd.count === 500,
    'past the end the window clamps to the last row with no bottom spacer');
  const wSmall = windowFor(500, 0, g, false);
  check(wSmall.count === 500 && !wSmall.virtual && wSmall.rowsBelow === 0,
    'with virtualization off the window is the whole list');
  check(windowFor(0, 0, g, true).count === 0, 'an empty list has an empty window');
  const wPartial = windowFor(3, 0, g, true);
  check(wPartial.rows === 1 && wPartial.count === 3,
    'a partial last row still counts as one row');
}

// --- 27. a virtualized grid over 500 photographs ---------------------------------
{
  viewState = 'library';
  const BIG = 500;
  const bigPhotos: PhotoEntry[] = [];
  for (let i = 0; i < BIG; i++) {
    const id = `v${String(i).padStart(3, '0')}`;
    bigPhotos.push({
      id,
      name: `BIG_${String(i).padStart(4, '0')}.CR3`,
      addedAt: 1700000000000 + i * 1000,
      capturedAt: 1690000000000 + i * 60000,
      meta: i % 2 === 0 ? mkMeta('EOS R5') : null,
      width: 6000, height: 4000,
      rating: (i % 6) as Rating,
      flag: 'none', editState: null, hasHandle: false,
      catalogId: 'c1', variantOf: null, snapshots: [],
      // Every seventh card carries keywords, so the recycled elements have to
      // put the keyword row back and take it away again.
      keywords: i % 7 === 0 ? ['iceland', 'basalt'] : [],
      colorLabel: 0, offline: false,
    });
  }
  const bigIds = bigPhotos.map((p) => p.id);
  let bigSelection: string[] = [];
  const bigChange: (() => void)[] = [];
  const bigCalls = { setSelection: [] as string[][], rate: [] as [string, Rating][] };
  const bigLib = {
    ...fakeLib,
    list: () => bigPhotos,
    selection: () => [...bigSelection],
    setSelection: (ids: string[]) => {
      bigCalls.setSelection.push([...ids]);
      bigSelection = [...ids];
    },
    rate: (id: string, rating: Rating) => {
      bigCalls.rate.push([id, rating]);
      const i = bigPhotos.findIndex((p) => p.id === id);
      if (i >= 0) bigPhotos[i] = { ...bigPhotos[i], rating };
      for (const cb of [...bigChange]) cb();
    },
    thumbnailUrl: (id: string) => {
      urlSeq += 1;
      const u = `blob:big-${id}-${urlSeq}`;
      issued.push(u);
      return Promise.resolve(u);
    },
    onCatalogChange: (cb: () => void) => {
      bigChange.push(cb);
      return () => {
        const i = bigChange.indexOf(cb);
        if (i >= 0) bigChange.splice(i, 1);
      };
    },
  };
  const bigHooks = { library: bigLib } as unknown as UiHooks;
  const geo = { viewportH: 900, columns: 4, rowH: 200, gap: 20 };

  const bigMount = makeEl('div');
  const bigView = buildLibraryView(
    bigMount as unknown as HTMLElement, bigHooks, { geometry: () => geo },
  );
  await tick();
  const bigRoot = bigMount.children[0];
  const bigScroll = one(bigRoot, 'lui-lib-scroll');
  const bigGrid = one(bigRoot, 'lui-lib-grid');
  const spacers = byClass(bigScroll, 'lui-lib-vspace');
  const bigCards = (): StubEl[] => byClass(bigGrid, 'lui-card');
  const bigIdsOf = (): string[] => bigCards().map((c) => c.dataset.photoId ?? '');
  const liveUrls = (): number =>
    issued.filter((u) => u.startsWith('blob:big-')).length
    - revoked.filter((u) => u.startsWith('blob:big-')).length;
  const scrollTo = (px: number): void => {
    bigScroll.scrollTop = px;
    bigScroll.dispatch('scroll');
  };

  // -- only the visible rows exist -------------------------------------------
  check(one(bigRoot, 'lui-lib-count').textContent === '500 photos',
    'the count readout states the whole list, not the window');
  check(bigCards().length === 28,
    `only the visible rows plus overscan are in the DOM (${bigCards().length} of 500)`);
  check(bigView.gridWindow().virtual && bigView.gridWindow().first === 0,
    'a 500-photo list is virtualized from the first row');
  check(bigIdsOf().join() === bigIds.slice(0, 28).join(),
    'the rendered cards are the first 28 entries in list order');
  check(spacers.length === 2 && spacers[0].style.height === '0px'
    && spacers[1].style.height === '25960px',
    'the spacers carry the height of the 118 rows below the window');
  check(bigGrid.style.gridAutoRows === '200px',
    'the grid is pinned to one row height while virtualizing');
  check(liveUrls() === 28, `one object URL per rendered card (${liveUrls()}), not 500`);
  check(one(cardIn(bigGrid, bigIds[0]), 'lui-card-file').textContent === 'BIG_0000.CR3',
    'a virtualized card is a normal card: filename, stars, badges');
  check(byClass(cardIn(bigGrid, bigIds[0]), 'lui-kw').length === 2,
    'the keyword chips render on the cards that have them');

  // -- scrolling reveals the right entries, and recycles the elements --------
  const before = bigCards();
  const beforeFirst = before[0];
  scrollTo(4400); // row 20
  await tick(); // the thumbnails the revealed cards asked for
  const after = bigCards();
  check(after.length === 36 && bigView.gridWindow().first === 72,
    `a scroll to row 20 renders rows 18-26 (${after.length} cards from index 72)`);
  check(bigIdsOf().join() === bigIds.slice(72, 108).join(),
    'the revealed cards are exactly entries 72..107 of the filtered list');
  check(spacers[0].style.height === '3960px' && spacers[1].style.height === '21560px',
    'the spacers move with the window so the scrollbar keeps its length');
  const reused = after.filter((c) => before.includes(c)).length;
  check(reused === 28 && after.length - reused === 8,
    `all 28 scrolled-out elements were recycled, only 8 created (${reused} reused)`);
  check(beforeFirst.parentEl !== null && beforeFirst.dataset.photoId !== bigIds[0],
    'a recycled element is rebound to its new photograph, not left detached');
  const rebound = beforeFirst.dataset.photoId ?? '';
  const reboundEntry = bigPhotos[bigIds.indexOf(rebound)];
  check(one(beforeFirst, 'lui-card-file').textContent === reboundEntry.name
    && byClass(one(beforeFirst, 'lui-stars-card'), 'lui-on').length === reboundEntry.rating,
    'a recycled card shows the new photograph entirely — name, rating, no stale state');
  check(byClass(beforeFirst, 'lui-kw').length
    === (reboundEntry.keywords.length === 0 ? 0 : 2),
    'the keyword row is rebuilt for the photograph the recycled card now shows');
  check(one(beforeFirst, 'lui-card-img').src.includes(rebound),
    'the recycled card fetched its own thumbnail, not the previous one');
  check(revoked.filter((u) => u.startsWith(`blob:big-${bigIds[0]}-`)).length === 1,
    'the scrolled-out card revoked its object URL exactly once');
  check(liveUrls() === 36,
    `resident object URLs track the window, not the list (${liveUrls()})`);

  // -- clicking a recycled card acts on the photograph it now shows ----------
  beforeFirst.dispatch('click');
  check(last(bigCalls.setSelection).join() === rebound,
    'clicking a recycled card selects the photograph it currently shows');
  const stars = byClass(one(beforeFirst, 'lui-stars-card'), 'lui-star');
  stars[1].dispatch('click');
  check(last(bigCalls.rate)[0] === rebound && last(bigCalls.rate)[1] === 2,
    'rating a recycled card rates the photograph it currently shows');

  // -- selection survives scrolling out and back ----------------------------
  const pick = bigIds[84];
  cardIn(bigGrid, pick).dispatch('click');
  check(cardIn(bigGrid, pick).classList.contains('lui-selected'), 'the picked card is selected');
  scrollTo(22000); // ~row 100, far away
  check(bigIdsOf().indexOf(pick) < 0, 'the selected photograph is no longer rendered');
  check(bigSelection.join() === pick,
    'the selection itself is unaffected by the card leaving the DOM');
  scrollTo(4400);
  check(cardIn(bigGrid, pick).classList.contains('lui-selected')
    && cardIn(bigGrid, pick).classList.contains('lui-lead'),
    'scrolling back repaints the selection and the lead on the rebuilt card');

  // -- keyboard navigation across the virtual boundary ----------------------
  const lastRendered = bigIds[107]; // bottom row of the current window
  cardIn(bigGrid, lastRendered).dispatch('click');
  winStub.dispatch('keydown', { key: 'ArrowDown' });
  check(bigSelection.join() === bigIds[111],
    'ArrowDown moves one grid row down (4 columns) past the rendered rows');
  check(bigScroll.scrollTop === 5240,
    `the scroller followed the lead into the unrendered row (${bigScroll.scrollTop})`);
  check(bigIdsOf().includes(bigIds[111])
    && cardIn(bigGrid, bigIds[111]).classList.contains('lui-lead'),
    'the entry that was outside the window is rendered and marked as the lead');
  winStub.dispatch('keydown', { key: 'ArrowUp' });
  check(bigSelection.join() === bigIds[107] && bigIdsOf().includes(bigIds[107]),
    'ArrowUp comes back across the boundary to the row above');
  winStub.dispatch('keydown', { key: 'ArrowRight', shiftKey: true });
  check(bigSelection.join() === [bigIds[107], bigIds[108]].join(),
    'shift+arrow still extends the range across the virtual grid');
  winStub.dispatch('keydown', { key: 'a', metaKey: true });
  check(bigSelection.length === 500,
    'cmd+A selects the whole filtered list, rendered or not');
  check(byClass(bigGrid, 'lui-selected').length === bigCards().length,
    'every rendered card of a select-all is painted');
  winStub.dispatch('keydown', { key: 'Escape' });
  check(bigSelection.length === 0, 'Escape clears the selection');

  // -- a catalog change keeps the window ------------------------------------
  const idsBefore = bigIdsOf().join();
  bigLib.rate(bigIds[100], 5);
  check(bigIdsOf().join() === idsBefore,
    'a rating change re-renders the same window, not the whole list');
  check(byClass(one(cardIn(bigGrid, bigIds[100]), 'lui-stars-card'), 'lui-on').length === 5,
    'the changed photograph is patched in place');

  bigView.destroy();
  check(bigMount.children.length === 0, 'the virtualized view unmounts on destroy');
  await tick(); // let the in-flight thumbnail fetches land on a destroyed view
  check(liveUrls() === 0, 'destroy revokes every object URL the window still held');
}

// --- 28. a small catalog is not virtualized -------------------------------------
{
  const smallPhotos: PhotoEntry[] = [];
  for (let i = 0; i < VIRTUAL_MIN; i++) {
    smallPhotos.push({
      ...mkPhoto(`s${String(i).padStart(3, '0')}`, `S_${i}.CR3`, 0, 'none', null),
      id: `s${String(i).padStart(3, '0')}`,
    });
  }
  const smallLib = {
    ...fakeLib,
    list: () => smallPhotos,
    selection: () => [],
    setSelection: () => {},
    thumbnailUrl: (id: string) => {
      urlSeq += 1;
      const u = `blob:small-${id}-${urlSeq}`;
      issued.push(u);
      return Promise.resolve(u);
    },
    onCatalogChange: () => () => {},
  };
  const smallMount = makeEl('div');
  const smallView = buildLibraryView(
    smallMount as unknown as HTMLElement,
    { library: smallLib } as unknown as UiHooks,
    { geometry: () => ({ viewportH: 900, columns: 4, rowH: 200, gap: 20 }) },
  );
  await tick();
  const smallRoot = smallMount.children[0];
  const smallGrid = one(smallRoot, 'lui-lib-grid');
  check(byClass(smallGrid, 'lui-card').length === VIRTUAL_MIN,
    `at the ${VIRTUAL_MIN}-photo threshold every card is still rendered`);
  check(!smallView.gridWindow().virtual, 'the small grid reports itself unvirtualized');
  check(byClass(smallRoot, 'lui-lib-vspace').every((s) => s.style.height === '0px'),
    'the spacers are collapsed, so the layout is byte-for-byte the old one');
  check(smallGrid.style.gridAutoRows === '',
    'no row height is imposed on a grid that is not virtualized');
  smallView.destroy();
  await tick();
}

// --- 29. object-URL bookkeeping across every view --------------------------------
{
  await tick();
  const issuedSorted = [...issued].sort();
  const revokedSorted = [...revoked].sort();
  check(issuedSorted.length === revokedSorted.length
    && issuedSorted.every((u, i) => u === revokedSorted[i]),
    'every issued object URL was revoked exactly once');
}

// --- summary ------------------------------------------------------------------

console.log(`\nlibrary ui selftest: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  const proc = (globalThis as Record<string, unknown>).process as { exitCode?: number } | undefined;
  if (proc) proc.exitCode = 1;
  throw new Error('selftest failed');
}
