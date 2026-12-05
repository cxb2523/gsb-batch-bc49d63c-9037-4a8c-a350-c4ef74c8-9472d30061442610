// UI module entry point (contract section 6): buildUi(root, hooks).
// Pure view: reads state via hooks, mutates only via hooks.patch/command.
import '../styles/ui.css';
import type { Rating, ToolMode, UiController, UiHooks } from '../types';
import type { SyncFn } from './dom';
import { clamp, el } from './dom';
import { buildTopbar } from './topbar';
import { buildRail } from './rail';
import { buildPanels } from './panels';
import { buildCropTool } from './crop';
import { buildMasksTool } from './masks';
import { buildSpotting } from './spot';
import { buildExportDialog } from './exportdialog';
import { buildLibraryView } from './library';
import { buildFilmstrip } from './filmstrip';
import { buildCatalogSwitcher } from './catalogs';
import { buildVersionsPopover } from './versions';
import type { CullView } from './cull';
import { buildCullView } from './cull';

export function buildUi(root: HTMLElement, hooks: UiHooks): UiController {
  const app = el('div', 'lui-app');
  const body = el('div', 'lui-body');
  const center = el('div', 'lui-center');
  const stage = el('div', 'lui-stage');
  const canvas = el('canvas', 'lui-stage-canvas');
  const stripMount = el('div', 'lui-strip-host');
  const libHost = el('div', 'lui-libhost');
  const cullHost = el('div', 'lui-cullhost');
  const empty = buildEmptyState();
  stage.append(canvas, empty);
  center.append(stage, stripMount);

  let loaded = false;
  let baseName = 'lumiere';
  let spaceDown = false;

  const syncs: SyncFn[] = [];
  const addSync = (fn: SyncFn): void => { syncs.push(fn); };

  // -- toasts --------------------------------------------------------------

  const toastWrap = el('div', 'lui-toasts');
  function toast(msg: string, kind: 'info' | 'error' = 'info'): void {
    const t = el('div', `lui-toast${kind === 'error' ? ' lui-toast-error' : ''}`, msg);
    toastWrap.append(t);
    while (toastWrap.children.length > 4) toastWrap.firstChild?.remove();
    requestAnimationFrame(() => t.classList.add('lui-show'));
    const ttl = kind === 'error' ? 6000 : 3200;
    setTimeout(() => {
      t.classList.remove('lui-show');
      setTimeout(() => t.remove(), 250);
    }, ttl);
  }

  // -- busy overlay --------------------------------------------------------

  const busy = el('div', 'lui-busy');
  busy.style.display = 'none';
  const busyMsg = el('div', 'lui-busy-msg');
  busy.append(el('div', 'lui-spinner'), busyMsg);

  // -- file opening --------------------------------------------------------

  const picker = el('input');
  picker.type = 'file';
  picker.accept = '.cr2,.cr3,.nef,.arw,.raf,.dng';
  picker.style.display = 'none';
  picker.addEventListener('change', () => {
    if (picker.files && picker.files.length) openFiles(picker.files);
    picker.value = '';
  });

  function openFiles(files: FileList | File[]): void {
    const f = files[0];
    if (f) {
      const base = f.name.replace(/\.[^.]*$/, '');
      if (base) baseName = base;
    }
    void hooks.openFiles(files);
  }

  // -- view / zoom math ----------------------------------------------------
  // Displayed-image dims: rotated-frame bounding box, crop applied outside
  // the crop tool. Fit scale is device px per full-res image px; the readout
  // treats 100% as one full-res pixel per device pixel.

  function displayedDims(): { w: number; h: number } | null {
    const dims = hooks.getImageDims();
    if (!dims) return null;
    const s = hooks.getState();
    let iw = dims.width;
    let ih = dims.height;
    if (s.orient === 90 || s.orient === 270) { const t = iw; iw = ih; ih = t; }
    const th = (Math.abs(s.rotateDeg) * Math.PI) / 180;
    let bw = iw * Math.cos(th) + ih * Math.sin(th);
    let bh = iw * Math.sin(th) + ih * Math.cos(th);
    if (s.crop && hooks.getTool() !== 'crop') {
      bw *= s.crop.w;
      bh *= s.crop.h;
    }
    return bw > 0 && bh > 0 ? { w: bw, h: bh } : null;
  }

  interface ViewInfo { sFit: number; z: number; panX: number; panY: number; dims: { w: number; h: number } }

  function viewInfo(): ViewInfo | null {
    const dims = displayedDims();
    if (!dims) return null;
    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.clientWidth * dpr;
    const ch = canvas.clientHeight * dpr;
    if (cw < 2 || ch < 2) return null;
    const sFit = Math.min(cw / dims.w, ch / dims.h);
    const v = hooks.getView();
    const z = v.zoom === 0 ? 1 / sFit : v.zoom;
    return { sFit, z, panX: v.panX, panY: v.panY, dims };
  }

  function clampPan(vi: ViewInfo, panX: number, panY: number): { panX: number; panY: number } {
    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.clientWidth * dpr;
    const ch = canvas.clientHeight * dpr;
    const iw = vi.dims.w * vi.z * vi.sFit;
    const ih = vi.dims.h * vi.z * vi.sFit;
    const ex = Math.max(0, (iw - cw) / 2);
    const ey = Math.max(0, (ih - ch) / 2);
    return { panX: clamp(panX, -ex, ex), panY: clamp(panY, -ey, ey) };
  }

  function fmtPct(p: number): string {
    return p >= 9.95 ? `${Math.round(p)}%` : `${p.toFixed(1)}%`;
  }

  function updateZoom(): void {
    const vi = viewInfo();
    topbar.setZoom(vi && loaded ? fmtPct(vi.z * vi.sFit * 100) : '—');
    // Zoom and pan do not travel through EditState, so the mask overlay has no
    // subscription that would tell it the print moved: this is the one funnel
    // every view change passes through. (The spotting overlay watches the same
    // numbers itself while it is up.)
    masks.layout();
  }

  function zoomAround(pt: { clientX: number; clientY: number }, vi: ViewInfo, z1: number): void {
    if (Math.abs(z1 - 1) < 1e-3) {
      hooks.setView({ zoom: 1, panX: 0, panY: 0 });
      updateZoom();
      return;
    }
    const r = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const cx = (pt.clientX - r.left - r.width / 2) * dpr;
    const cy = (pt.clientY - r.top - r.height / 2) * dpr;
    const k0 = vi.z * vi.sFit;
    const k1 = z1 * vi.sFit;
    const panX = cx - ((cx - vi.panX) / k0) * k1;
    const panY = cy - ((cy - vi.panY) / k0) * k1;
    const c = clampPan({ ...vi, z: z1 }, panX, panY);
    hooks.setView({ zoom: z1, ...c });
    updateZoom();
  }

  const maxZoom = (sFit: number): number => Math.max(4, 16 / sFit);

  // -- stage interactions --------------------------------------------------

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!loaded || hooks.getTool() === 'crop') return;
    const vi = viewInfo();
    if (!vi) return;
    const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0022));
    zoomAround(e, vi, clamp(vi.z * factor, 1, maxZoom(vi.sFit)));
  }, { passive: false });

  let panDrag: { x: number; y: number } | null = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !loaded || hooks.getTool() === 'crop') return;
    // While the spotting brush is up a plain drag belongs to the marks, not to
    // the image: panning is on the space bar, which also lets the overlays
    // through (see setStagePassthrough).
    if (hooks.getTool() === 'spot' && !spaceDown) return;
    const vi = viewInfo();
    if (!vi) return;
    if (!spaceDown && vi.z <= 1.001) return;
    stage.setPointerCapture(e.pointerId);
    panDrag = { x: e.clientX, y: e.clientY };
    stage.classList.add('lui-panning');
  });
  stage.addEventListener('pointermove', (e) => {
    if (!panDrag) return;
    const vi = viewInfo();
    if (!vi) return;
    const dpr = window.devicePixelRatio || 1;
    const panX = vi.panX + (e.clientX - panDrag.x) * dpr;
    const panY = vi.panY + (e.clientY - panDrag.y) * dpr;
    panDrag = { x: e.clientX, y: e.clientY };
    hooks.setView(clampPan(vi, panX, panY));
    masks.layout(); // the print moved under the mask handles
  });
  const endPan = (): void => {
    panDrag = null;
    stage.classList.remove('lui-panning');
  };
  stage.addEventListener('pointerup', endPan);
  stage.addEventListener('pointercancel', endPan);

  stage.addEventListener('dblclick', (e) => {
    if (!loaded || hooks.getTool() === 'crop') return;
    const vi = viewInfo();
    if (!vi) return;
    if (vi.z > 1.001) {
      hooks.setView({ zoom: 1, panX: 0, panY: 0 });
      updateZoom();
    } else {
      zoomAround(e, vi, 1 / vi.sFit);
    }
  });

  // -- tool switching ------------------------------------------------------

  const dialog = buildExportDialog(hooks, () => baseName);
  // The three stage overlays all measure the canvas: it is the box the GPU
  // renders into, so every one of them expresses its geometry in its pixels.
  const crop = buildCropTool(canvas, hooks, () => setTool('develop'));
  const masks = buildMasksTool(canvas, hooks, { addSync, toast });
  const spotting = buildSpotting(canvas, hooks, { addSync, toast });
  stage.append(crop.el, masks.overlay, spotting.tool.el);

  /**
   * One tool owns the stage at a time. Crop renders the uncropped frame and
   * takes every pointer, spotting takes clicks to place marks; the mask
   * overlay is not a mode (a mask is edited whenever one is selected) but it
   * must stand aside for both, or two overlays would answer the same click.
   */
  function setTool(t: ToolMode): void {
    hooks.setTool(t);
    if (t === 'crop') {
      hooks.setView({ zoom: 1, panX: 0, panY: 0 });
      crop.enter();
    } else {
      crop.leave();
    }
    spotting.tool.setActive(t === 'spot');
    masks.setEnabled(t === 'develop');
    topbar.setCrop(t === 'crop');
    updateZoom();
  }
  function toggleCrop(): void {
    if (!loaded) { toast('No image loaded', 'error'); return; }
    setTool(hooks.getTool() === 'crop' ? 'develop' : 'crop');
  }
  function toggleSpot(): void {
    if (!loaded) { toast('No image loaded', 'error'); return; }
    setTool(hooks.getTool() === 'spot' ? 'develop' : 'spot');
  }
  /**
   * The Spotting panel carries its own on/off button and the Spotting
   * interface has no callback that announces it, so the shell reconciles
   * after any click that bubbled up to the application root: the button's own
   * handler has already run by then. One comparison, no polling, and the tool
   * mode ends up the same whether the brush was reached from the panel or
   * from the keyboard.
   */
  /**
   * Hold space and the stage belongs to the image again: both printing-room
   * overlays step out of the way so a drag pans the print instead of moving a
   * mask handle or dropping a spot where the photographer meant to scroll.
   */
  function setStagePassthrough(on: boolean): void {
    spotting.tool.el.style.pointerEvents = on ? 'none' : '';
    masks.setEnabled(!on && hooks.getTool() === 'develop');
  }

  function reconcileSpotTool(): void {
    const on = spotting.tool.isActive();
    const cur = hooks.getTool();
    if (on && cur !== 'spot') setTool('spot');
    else if (!on && cur === 'spot') setTool('develop');
  }

  // Catalog switcher (top bar) + its manager dialog (application root), and
  // the develop-only versions popover. Built before the top bar so it can
  // place them; the manager backdrop is appended at the root, never inside the
  // bar, because it covers the whole window.
  const switcher = buildCatalogSwitcher(hooks);
  const versions = buildVersionsPopover(hooks);
  versions.el.classList.add('lui-develop-only');

  const topbar = buildTopbar(hooks, {
    openPicker: () => picker.click(),
    openExport: () => {
      if (!loaded) { toast('No image loaded', 'error'); return; }
      dialog.open();
    },
    toggleCrop,
    zoomCmd: (c) => { hooks.command(c); updateZoom(); },
    catalogSwitcher: switcher.el,
    versions: versions.el,
  });

  const rail = buildRail(hooks, { toast });
  // The printing-room sections are built here because two of them own a stage
  // overlay and therefore need the canvas; the panel column places them
  // between the develop controls and the geometry section.
  const panels = buildPanels(hooks, {
    enterCrop: () => setTool('crop'),
    addSync,
    masksPanel: masks.panel,
    spotPanel: spotting.section.root,
  });
  addSync((s) => rail.sync(s));
  addSync((s) => crop.sync(s));

  // -- library view + filmstrip + view switching ---------------------------

  buildLibraryView(libHost, hooks);
  buildFilmstrip(stripMount, hooks);
  // Cull mode is a third app view (docs/product.md finding 3). It manages its
  // own visibility and key gating off hooks.library.view(), so mounting it
  // once at startup is all the shell owes it.
  const cullView = buildCullView(cullHost, hooks);
  // Dev seam (contract section 10): tools/bench.mjs measures photo-to-photo in
  // cull mode on THIS instance — the one the shipped shell mounts and the F key
  // reaches — rather than on a second view built over a hooks facade. The tool
  // switch is here for the same reason: a harness that wants the spotting
  // brush must go through the shell that owns the overlays, not set a flag.
  (window as unknown as {
    __lum_ui?: {
      cull: CullView;
      setTool(t: ToolMode): void;
      masksActive(): boolean;
      spotActive(): boolean;
    };
  }).__lum_ui = {
    cull: cullView,
    setTool: (t: ToolMode) => setTool(t),
    masksActive: () => masks.isActive(),
    spotActive: () => spotting.tool.isActive(),
  };

  function navPhoto(delta: number): void {
    const list = hooks.library.list();
    if (list.length === 0) return;
    const cur = hooks.library.currentId();
    const idx = list.findIndex((e) => e.id === cur);
    const next = idx < 0 ? (delta > 0 ? 0 : list.length - 1) : idx + delta;
    if (next < 0 || next >= list.length) return;
    const id = list[next].id;
    if (id !== cur) void hooks.library.openPhoto(id);
  }

  /** Apply the app view + derived bits (filmstrip visibility, export name). */
  function syncLibrary(): void {
    const v = hooks.library.view();
    const inLibrary = v === 'library';
    const inCull = v === 'cull';
    body.style.display = inLibrary || inCull ? 'none' : '';
    libHost.style.display = inLibrary ? '' : 'none';
    topbar.setView(v);
    switcher.refresh();
    versions.refresh();
    const list = hooks.library.list();
    const stripShown = list.length > 0;
    stripMount.style.display = stripShown ? '' : 'none';
    // Toasts sit above the filmstrip rather than on top of its thumbnails.
    app.style.setProperty(
      '--lui-toast-lift', !inLibrary && !inCull && stripShown ? '80px' : '0px',
    );
    const cur = hooks.library.currentId();
    if (cur) {
      const entry = list.find((e) => e.id === cur);
      if (entry) {
        const base = entry.name.replace(/\.[^.]*$/, '');
        if (base) baseName = base;
      }
    }
    if (!inLibrary && !inCull) {
      crop.layout();
      updateZoom();
    }
    if (inCull) stripMount.style.display = 'none';
  }
  hooks.library.onCatalogChange(syncLibrary);

  // -- keyboard ------------------------------------------------------------

  function nudgeExposure(d: number): void {
    if (!loaded) return;
    const v = clamp(Number((hooks.getState().exposureEv + d).toFixed(2)), -5, 5);
    hooks.patch({ exposureEv: v }, { mergeKey: 'kbd-exposure' });
  }

  window.addEventListener('keydown', (e) => {
    if (dialog.isOpen()) {
      if (e.key === 'Escape') { e.preventDefault(); dialog.close(); }
      return;
    }
    const t = e.target as HTMLElement | null;
    const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'
      || t.tagName === 'SELECT' || t.isContentEditable);
    if (typing) return;
    // The catalog switcher's dropdown and its manager dialog own Escape while
    // either is open, in every view; they say so by returning true.
    if (e.key === 'Escape' && switcher.handleEscape()) { e.preventDefault(); return; }
    // Cull mode owns the keyboard entirely while it is the active view
    // (ui/cull.ts registers its own gated handler).
    if (hooks.library.view() === 'cull') return;
    // The library grid registers its own view-gated handler (ui/library.ts).
    if (hooks.library.view() === 'library') return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      hooks.command(e.shiftKey ? 'redo' : 'undo');
      return;
    }
    if (crop.handleKey(e)) { e.preventDefault(); return; }
    // The spotting brush owns Escape, [ , ] and Delete while it is up; Escape
    // puts it away, which has to come back through setTool so the mask overlay
    // and the render path learn about it too.
    if (spotting.tool.handleKey(e)) {
      reconcileSpotTool();
      e.preventDefault();
      return;
    }
    if (mod || e.altKey) return;
    // Develop-view catalog keys (contract section 11): rating/flags act on
    // the open photo, left/right arrows navigate the filmstrip order (the
    // integration layer persists edits before switching), G returns to the
    // library grid. With no catalog photo open, the v0.1 bindings below
    // (zoom on 0/1, exposure on arrows) remain reachable.
    const curId = hooks.library.currentId();
    if (curId !== null) {
      switch (e.key) {
        case '1': case '2': case '3': case '4': case '5':
          hooks.library.rate(curId, Number(e.key) as Rating);
          e.preventDefault();
          return;
        case '0':
          hooks.library.rate(curId, 0);
          e.preventDefault();
          return;
        case 'p': case 'P':
          hooks.library.setFlag(curId, 'pick');
          e.preventDefault();
          return;
        case 'x': case 'X':
          hooks.library.setFlag(curId, 'reject');
          e.preventDefault();
          return;
        case 'u': case 'U':
          hooks.library.setFlag(curId, 'none');
          e.preventDefault();
          return;
        case 'ArrowLeft':
          navPhoto(-1);
          e.preventDefault();
          return;
        case 'ArrowRight':
          navPhoto(1);
          e.preventDefault();
          return;
      }
    }
    if (e.key === 'g' || e.key === 'G') {
      hooks.library.setView('library');
      e.preventDefault();
      return;
    }
    if (e.key === 'f' || e.key === 'F') {
      // Full-screen cull straight off the embedded preview (product.md
      // finding 3). Escape inside cull comes back here.
      hooks.library.setView('cull');
      e.preventDefault();
      return;
    }
    if (e.key === 'd' || e.key === 'D' || e.key === 'e' || e.key === 'E') {
      hooks.library.setView('develop'); // already here: no-op by contract
      e.preventDefault();
      return;
    }
    switch (e.key) {
      case '\\':
        if (!e.repeat) hooks.setBypass(true);
        e.preventDefault();
        break;
      case ' ':
        if (!spaceDown) {
          spaceDown = true;
          stage.classList.add('lui-space');
          setStagePassthrough(true);
        }
        e.preventDefault();
        break;
      case 'c': case 'C':
        toggleCrop();
        e.preventDefault();
        break;
      case 's': case 'S':
        // The spotting brush, reached the way the crop tool is reached.
        toggleSpot();
        e.preventDefault();
        break;
      case 'a': case 'A':
        hooks.command('auto-tone');
        e.preventDefault();
        break;
      case '0':
        hooks.command('zoom-fit');
        updateZoom();
        e.preventDefault();
        break;
      case '1':
        hooks.command('zoom-100');
        updateZoom();
        e.preventDefault();
        break;
      case 'ArrowLeft': case 'ArrowDown':
        nudgeExposure(-0.05);
        e.preventDefault();
        break;
      case 'ArrowRight': case 'ArrowUp':
        nudgeExposure(0.05);
        e.preventDefault();
        break;
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === '\\') hooks.setBypass(false);
    if (e.key === ' ') {
      spaceDown = false;
      stage.classList.remove('lui-space');
      setStagePassthrough(false);
    }
  });
  window.addEventListener('blur', () => {
    hooks.setBypass(false);
    spaceDown = false;
    stage.classList.remove('lui-space');
    setStagePassthrough(false);
    endPan();
  });

  // The browser's own context menu is a web tell; app surfaces suppress it.
  // Text fields keep theirs so cut/copy/paste stays available, and components
  // with their own menu (the library card's remove confirm) still get the
  // event because this listener only prevents the default.
  app.addEventListener('click', reconcileSpotTool);

  app.addEventListener('contextmenu', (e) => {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    e.preventDefault();
  });

  // -- drag & drop ---------------------------------------------------------

  let dragDepth = 0;
  app.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    app.classList.add('lui-dropping');
  });
  app.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  app.addEventListener('dragleave', () => {
    if (--dragDepth <= 0) {
      dragDepth = 0;
      app.classList.remove('lui-dropping');
    }
  });
  app.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    app.classList.remove('lui-dropping');
    if (e.dataTransfer && e.dataTransfer.files.length) openFiles(e.dataTransfer.files);
  });

  // -- assembly ------------------------------------------------------------

  body.append(rail.el, center, panels.el);
  app.append(
    topbar.el, body, libHost, cullHost, toastWrap,
    dialog.el, switcher.managerEl, busy, picker,
  );
  root.append(app);
  rail.refreshPresets();
  syncLibrary();

  hooks.subscribe((s) => {
    for (const fn of syncs) fn(s);
    updateZoom();
  });
  const initState = hooks.getState();
  for (const fn of syncs) fn(initState);

  // -- resize --------------------------------------------------------------

  const resizeCbs: (() => void)[] = [];
  const ro = new ResizeObserver(() => {
    crop.layout();
    // Both printing-room overlays draw in stage pixels, so a resized stage
    // moves every mask handle and every spot marker.
    masks.layout();
    spotting.tool.layout();
    updateZoom();
    panels.redrawHistogram();
    for (const cb of resizeCbs) cb();
  });
  ro.observe(stage);

  // -- controller ----------------------------------------------------------

  return {
    stageCanvas: canvas,
    stageSize: () => ({
      cssW: canvas.clientWidth,
      cssH: canvas.clientHeight,
      dpr: window.devicePixelRatio || 1,
    }),
    onStageResize: (cb) => { resizeCbs.push(cb); },
    notifyImageLoaded: () => {
      // Reflect the actual load state: main.ts also calls this after a FAILED
      // decode (previous image already freed), in which case getImageDims()
      // is null and the empty state must come back instead of a stale render.
      loaded = hooks.getImageDims() !== null;
      empty.style.display = loaded ? 'none' : '';
      panels.syncMeta();
      crop.layout();
      // A new photograph is a new frame: put the stage tools away and
      // re-measure the overlays against its dimensions.
      if (hooks.getTool() !== 'develop') setTool('develop');
      masks.layout();
      spotting.tool.layout();
      updateZoom();
    },
    notifyHistogram: () => {
      panels.redrawHistogram();
      updateZoom();
    },
    setBusy: (msg) => {
      busy.style.display = msg === null ? 'none' : '';
      busyMsg.textContent = msg ?? '';
    },
    toast,
  };
}

// ---------------------------------------------------------------------------

function buildEmptyState(): HTMLElement {
  const wrap = el('div', 'lui-empty');
  const inner = el('div', 'lui-empty-inner');
  inner.append(el('div', 'lui-empty-lamp'));
  inner.append(el('div', 'lui-empty-title', 'Lumière'));
  inner.append(el('div', 'lui-empty-sub', 'Drop a RAW file anywhere, or press Open.'));
  // Keyboard cheatsheet: key/description pairs flowing into two columns.
  const grid = el('div', 'lui-keys');
  const rows: [string, string][] = [
    ['⌘Z / ⇧⌘Z', 'undo / redo'],
    ['\\ (hold)', 'before / after'],
    ['C', 'crop tool'],
    ['S', 'spot dust'],
    ['1–5 / 0', 'rate / clear'],
    ['← →', 'previous / next photo'],
    ['G / E', 'library / develop'],
  ];
  for (const [k, d] of rows) {
    const pair = el('span', 'lui-key-pair');
    pair.append(el('span', 'lui-key', k), el('span', 'lui-key-desc', d));
    grid.append(pair);
  }
  inner.append(grid);
  wrap.append(inner);
  return wrap;
}
