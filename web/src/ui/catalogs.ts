// Catalog switcher and catalog manager (docs/catalog.md sections 2, 3 and 7).
//
// The switcher is a top-bar control: the active catalog's name and photo
// count, a dropdown to switch or create, and the way into the manager. The
// manager is the dialog where a catalog is renamed, duplicated, deleted,
// exported to a .lumiere bundle, imported from one, relinked after the RAWs
// moved, and where the browser's storage grant is shown and requested.
//
// Two promises this surface makes and keeps in its own copy:
//   - deleting a catalog deletes catalog records, never a source file;
//   - a failed import says so and leaves the existing catalogs alone.
//
// Mounting: `el` belongs in the top bar, `managerEl` at the application root
// (it is a full-window backdrop). Both come out of one builder so the two
// stay wired to each other.
import type { BundleOptions, Catalog, RelinkResult, StorageStatus, UiHooks } from '../types';
import { btn, el } from './dom';
import { icon } from './icons';
import { createCheck, createProgress, errText } from './selection';

/** The extension a bundle is written with. */
const BUNDLE_EXT = '.lumiere';
/**
 * What the file picker offers. The extension changed with the product name; the
 * archive inside it did not, so a bundle exported under the old name opens here
 * unchanged. An extension is not a format, and refusing a file this application
 * itself wrote would be a gratuitous way to lose somebody's catalog.
 */
const BUNDLE_ACCEPT = `${BUNDLE_EXT},.photolab`;

function fmtDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined,
    { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Bytes in the unit a photographer reads at a glance. */
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 MB';
  const mb = n / 1e6;
  if (mb < 1) return `${(n / 1e3).toFixed(0)} kB`;
  if (mb < 1000) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  return `${(mb / 1000).toFixed(mb < 10000 ? 2 : 1)} GB`;
}

/** Percentage of the quota in use, 0..100; 0 when the quota is unknown. */
export function usagePct(s: StorageStatus): number {
  if (!(s.quotaBytes > 0)) return 0;
  return Math.min(100, (s.usageBytes / s.quotaBytes) * 100);
}

// ---------------------------------------------------------------------------
// Switcher
// ---------------------------------------------------------------------------

export interface CatalogSwitcher {
  /** The top-bar control. */
  el: HTMLElement;
  /** The manager's backdrop; mount at the application root. */
  managerEl: HTMLElement;
  openManager(): void;
  closeMenu(): void;
  /** True when the dropdown or the manager consumed an Escape. */
  handleEscape(): boolean;
  refresh(): void;
  destroy(): void;
}

export function buildCatalogSwitcher(hooks: UiHooks): CatalogSwitcher {
  const lib = hooks.library;
  const manager = buildCatalogManager(hooks);

  const root = el('div', 'lui-catsw');
  const trigger = btn('lui-btn lui-catsw-btn', '', () => toggle());
  const nameEl = el('span', 'lui-catsw-name');
  const countEl = el('span', 'lui-catsw-count');
  trigger.append(nameEl, countEl, icon('chevron-down', 'lui-catsw-chev', 12));
  trigger.title = 'Active catalog';

  const menu = el('div', 'lui-catsw-menu');
  menu.style.display = 'none';
  const list = el('div', 'lui-catsw-list');
  menu.append(list);

  // Inline "new catalog" row: a name field that commits on Enter, so making a
  // catalog never costs a dialog.
  const newRow = el('div', 'lui-catsw-new');
  const newInput = el('input', 'lui-input lui-catsw-newname');
  newInput.type = 'text';
  newInput.placeholder = 'New catalog name';
  newInput.spellcheck = false;
  const newBtn = btn('lui-btn lui-btn-small lui-btn-accent', 'Create', () => create());
  newRow.append(newInput, newBtn);
  newInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); create(); }
  });

  const manageBtn = btn('lui-btn lui-btn-small lui-catsw-manage', 'Manage catalogs…', () => {
    setOpen(false);
    manager.open();
  });
  menu.append(el('div', 'lui-catsw-sep'), newRow, manageBtn);
  root.append(trigger, menu);

  let open = false;

  function create(): void {
    const name = newInput.value.trim();
    if (!name) {
      newInput.classList.add('lui-invalid');
      return;
    }
    newInput.classList.remove('lui-invalid');
    newInput.value = '';
    setOpen(false);
    void lib.createCatalog(name).then(() => refresh());
  }

  function setOpen(on: boolean): void {
    open = on;
    menu.style.display = on ? '' : 'none';
    trigger.classList.toggle('lui-active', on);
    if (on) refresh();
  }
  const toggle = (): void => setOpen(!open);

  // Click-away: anything outside the control closes the dropdown.
  const onDown = (e: Event): void => {
    if (!open) return;
    const t = e.target as Node | null;
    if (t && root.contains(t)) return;
    setOpen(false);
  };
  window.addEventListener('pointerdown', onDown);

  function refresh(): void {
    const cats = lib.catalogs();
    const activeId = lib.activeCatalogId();
    const active = cats.find((c) => c.id === activeId) ?? null;
    nameEl.textContent = active ? active.name : 'No catalog';
    const n = active ? active.photoCount : 0;
    countEl.textContent = `${n}`;
    countEl.title = `${n} photo${n === 1 ? '' : 's'} in this catalog`;
    // An open manager tracks catalog changes even when the dropdown is not.
    if (manager.isOpen()) manager.refresh();
    if (!open) return;
    list.textContent = '';
    for (const c of cats) {
      const row = btn('lui-catsw-item', '', () => {
        setOpen(false);
        if (c.id !== lib.activeCatalogId()) void lib.setActiveCatalog(c.id).then(() => refresh());
      });
      row.dataset.catalogId = c.id;
      const mark = el('span', 'lui-catsw-mark', c.id === activeId ? '●' : '');
      row.append(mark, el('span', 'lui-catsw-itemname', c.name),
        el('span', 'lui-catsw-itemcount', String(c.photoCount)));
      row.classList.toggle('lui-active', c.id === activeId);
      list.append(row);
    }
  }

  const unsub = lib.onCatalogChange(() => refresh());
  refresh();

  return {
    el: root,
    managerEl: manager.el,
    openManager: () => { setOpen(false); manager.open(); },
    closeMenu: () => setOpen(false),
    handleEscape() {
      if (manager.isOpen()) { manager.close(); return true; }
      if (open) { setOpen(false); return true; }
      return false;
    },
    refresh,
    destroy() {
      unsub();
      window.removeEventListener('pointerdown', onDown);
      manager.destroy();
      root.remove();
    },
  };
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export interface CatalogManager {
  el: HTMLElement;
  open(): void;
  close(): void;
  isOpen(): boolean;
  refresh(): void;
  destroy(): void;
}

export function buildCatalogManager(hooks: UiHooks): CatalogManager {
  const lib = hooks.library;

  const backdrop = el('div', 'lui-modal-backdrop lui-catmgr-backdrop');
  backdrop.style.display = 'none';
  const modal = el('div', 'lui-modal lui-modal-wide lui-catmgr');
  backdrop.append(modal);

  const head = el('div', 'lui-modal-head');
  const closeBtn = btn('lui-btn lui-btn-icon', '', () => close());
  closeBtn.append(icon('close'));
  closeBtn.title = 'Close (Esc)';
  head.append(el('div', 'lui-modal-title', 'Catalogs'), closeBtn);
  modal.append(head);

  const rowsEl = el('div', 'lui-catmgr-rows');
  modal.append(rowsEl);

  // -- import ---------------------------------------------------------------

  const importSec = el('div', 'lui-catmgr-sec lui-catmgr-import');
  importSec.append(el('div', 'lui-catmgr-sectitle', 'Import'));
  const importInput = el('input', 'lui-catmgr-file');
  importInput.type = 'file';
  importInput.accept = BUNDLE_ACCEPT;
  importInput.style.display = 'none';
  const importBtn = btn('lui-btn', 'Import catalog…', () => importInput.click());
  const importNote = el('div', 'lui-catmgr-note',
    'A .lumiere bundle carries the catalog, its edits, snapshots and thumbnails. '
    + 'Bundles written as .photolab by earlier versions open too. '
    + 'Without the originals it imports offline — Relink attaches the files afterwards.');
  const importProg = createProgress();
  importSec.append(importBtn, importInput, importNote, importProg.el);
  modal.append(importSec);

  importInput.addEventListener('change', () => {
    const f = importInput.files && importInput.files[0];
    importInput.value = '';
    if (!f) return;
    const before = new Map(lib.catalogs().map((c) => [c.id, c] as const));
    importProg.busy(`Reading ${f.name}…`);
    void lib.importCatalog(f).then(() => {
      // importCatalog resolves without a result (see the note in the module
      // header of ui/library.ts); the summary is read back off the catalog
      // list, which is the same thing the user is about to look at.
      const added = lib.catalogs().filter((c) => !before.has(c.id));
      if (added.length === 0) {
        importProg.finish('Import finished. No new catalog was created.');
      } else {
        const names = added.map((c) => `${c.name} (${c.photoCount} photos)`).join(', ');
        importProg.finish(`Imported ${names}. Offline photos can be relinked below.`);
      }
      refresh();
    }).catch((err: unknown) => {
      importProg.fail(`Import failed: ${errText(err)}. Existing catalogs are unchanged.`);
    });
  });

  // -- storage --------------------------------------------------------------

  const storeSec = el('div', 'lui-catmgr-sec lui-catmgr-storage');
  storeSec.append(el('div', 'lui-catmgr-sectitle', 'Storage'));
  const storeBar = el('div', 'lui-storage-track');
  const storeFill = el('div', 'lui-storage-fill');
  storeBar.append(storeFill);
  const storeRead = el('div', 'lui-storage-read', 'Reading storage estimate…');
  const persistRead = el('div', 'lui-storage-persist');
  const persistBtn = btn('lui-btn lui-btn-small', 'Request persistence', () => {
    persistBtn.disabled = true;
    void lib.requestPersistence().then((ok) => {
      persistBtn.disabled = false;
      if (!ok) persistRead.textContent = 'The browser declined persistent storage.';
      void refreshStorage();
    }).catch(() => { persistBtn.disabled = false; });
  });
  storeSec.append(storeBar, storeRead, persistRead, persistBtn);
  modal.append(storeSec);

  function refreshStorage(): Promise<void> {
    return lib.storageStatus().then((s) => {
      const pct = usagePct(s);
      storeFill.style.width = `${pct.toFixed(1)}%`;
      storeRead.textContent = s.quotaBytes > 0
        ? `${fmtBytes(s.usageBytes)} of ${fmtBytes(s.quotaBytes)} used (${pct.toFixed(1)} %)`
        : `${fmtBytes(s.usageBytes)} used`;
      persistRead.textContent = s.persisted
        ? 'Persistent storage granted: the browser will not evict this database.'
        : 'Not persistent: the browser may evict catalogs under storage pressure.';
      persistRead.classList.toggle('lui-ok', s.persisted);
      persistBtn.style.display = s.persisted ? 'none' : '';
    }).catch((err: unknown) => {
      storeRead.textContent = `Storage estimate unavailable: ${errText(err)}`;
    });
  }

  // -- rows -----------------------------------------------------------------

  interface RowMode { kind: 'idle' | 'rename' | 'duplicate' | 'delete' | 'export' }
  const modes = new Map<string, RowMode['kind']>();
  const results = new Map<string, string>();

  function setMode(id: string, kind: RowMode['kind']): void {
    modes.set(id, kind);
    render();
  }

  function buildRow(c: Catalog, isActive: boolean, total: number): HTMLElement {
    const row = el('div', 'lui-catmgr-row');
    row.dataset.catalogId = c.id;
    if (isActive) row.classList.add('lui-active');

    const main = el('div', 'lui-catmgr-main');
    const nameEl = el('div', 'lui-catmgr-name', c.name);
    if (isActive) nameEl.append(el('span', 'lui-catmgr-activetag', 'active'));
    const meta = el('div', 'lui-catmgr-meta',
      `${c.photoCount} photo${c.photoCount === 1 ? '' : 's'} · created ${fmtDate(c.createdAt)}`
      + ` · modified ${fmtDate(c.modifiedAt)}`);
    main.append(nameEl, meta);

    const acts = el('div', 'lui-catmgr-acts');
    const openBtn = btn('lui-btn lui-btn-small lui-cat-open', 'Open', () => {
      void lib.setActiveCatalog(c.id).then(() => refresh());
    });
    openBtn.disabled = isActive;
    openBtn.title = isActive ? 'This catalog is already open' : `Switch to ${c.name}`;
    const renameBtn = btn('lui-btn lui-btn-small lui-cat-rename', 'Rename',
      () => setMode(c.id, 'rename'));
    const dupBtn = btn('lui-btn lui-btn-small lui-cat-dup', 'Duplicate',
      () => setMode(c.id, 'duplicate'));
    const expBtn = btn('lui-btn lui-btn-small lui-cat-export', 'Export…',
      () => setMode(c.id, 'export'));
    const relinkBtn = btn('lui-btn lui-btn-small lui-cat-relink', 'Relink…', () => {
      results.set(c.id, 'Choosing a folder…');
      render();
      void lib.relinkCatalog(c.id).then((r: RelinkResult | null) => {
        if (r === null) {
          results.set(c.id, 'This browser cannot open a folder picker.');
        } else if (r.matched === 0 && r.unmatched.length === 0) {
          results.set(c.id, 'Nothing to relink: every photo resolved.');
        } else {
          const miss = r.unmatched.length === 0
            ? ''
            : ` Not found: ${r.unmatched.slice(0, 3).join(', ')}`
              + `${r.unmatched.length > 3 ? ` and ${r.unmatched.length - 3} more` : ''}.`;
          results.set(c.id, `Relinked ${r.matched} photo${r.matched === 1 ? '' : 's'}.${miss}`);
        }
        render();
      }).catch((err: unknown) => {
        results.set(c.id, `Relink failed: ${errText(err)}`);
        render();
      });
    });
    relinkBtn.title = 'Re-attach offline photos by filename and size from a folder';
    const delBtn = btn('lui-btn lui-btn-small lui-btn-danger lui-cat-delete', 'Delete',
      () => setMode(c.id, 'delete'));
    delBtn.disabled = total <= 1;
    delBtn.title = total <= 1
      ? 'The last catalog cannot be deleted'
      : 'Delete this catalog — source files are untouched';
    acts.append(openBtn, renameBtn, dupBtn, expBtn, relinkBtn, delBtn);

    row.append(main, acts);

    const mode = modes.get(c.id) ?? 'idle';
    if (mode === 'rename') row.append(renamePanel(c));
    if (mode === 'duplicate') row.append(duplicatePanel(c));
    if (mode === 'delete') row.append(deletePanel(c));
    if (mode === 'export') row.append(exportPanel(c));

    const res = results.get(c.id);
    if (res) row.append(el('div', 'lui-catmgr-result', res));
    return row;
  }

  function panel(cls: string): HTMLElement {
    return el('div', `lui-catmgr-panel ${cls}`);
  }

  function renamePanel(c: Catalog): HTMLElement {
    const p = panel('lui-cat-renamep');
    const input = el('input', 'lui-input lui-cat-renameinput');
    input.type = 'text';
    input.value = c.name;
    input.spellcheck = false;
    const save = (): void => {
      const name = input.value.trim();
      if (!name) { input.classList.add('lui-invalid'); return; }
      modes.set(c.id, 'idle');
      void lib.renameCatalog(c.id, name).then(() => refresh());
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); save(); }
    });
    p.append(input,
      btn('lui-btn lui-btn-small lui-btn-accent', 'Save', save),
      btn('lui-btn lui-btn-small', 'Cancel', () => setMode(c.id, 'idle')));
    return p;
  }

  function duplicatePanel(c: Catalog): HTMLElement {
    const p = panel('lui-cat-dupp');
    const input = el('input', 'lui-input lui-cat-dupname');
    input.type = 'text';
    input.value = `${c.name} copy`;
    input.spellcheck = false;
    const withEdits = createCheck('Include edits', true,
      'Off copies the photo list and leaves every frame at its default develop state');
    withEdits.el.classList.add('lui-cat-dupedits');
    const go = btn('lui-btn lui-btn-small lui-btn-accent', 'Duplicate', () => {
      const name = input.value.trim();
      if (!name) { input.classList.add('lui-invalid'); return; }
      modes.set(c.id, 'idle');
      void lib.duplicateCatalog(c.id, name, withEdits.get()).then(() => refresh());
    });
    p.append(input, withEdits.el, go,
      btn('lui-btn lui-btn-small', 'Cancel', () => setMode(c.id, 'idle')));
    return p;
  }

  function deletePanel(c: Catalog): HTMLElement {
    const p = panel('lui-cat-delp');
    p.append(el('div', 'lui-catmgr-confirm',
      `Delete “${c.name}”? Its ${c.photoCount} photo record`
      + `${c.photoCount === 1 ? '' : 's'}, edits and thumbnails are removed from lumiere. `
      + 'No file on disk is deleted.'));
    p.append(
      btn('lui-btn lui-btn-small lui-btn-danger lui-cat-delgo', 'Delete catalog', () => {
        modes.set(c.id, 'idle');
        void lib.deleteCatalog(c.id).then(() => refresh());
      }),
      btn('lui-btn lui-btn-small', 'Cancel', () => setMode(c.id, 'idle')));
    return p;
  }

  function exportPanel(c: Catalog): HTMLElement {
    const p = panel('lui-cat-expp');
    const originals = createCheck('Include originals', false,
      'Copies the RAW files into the bundle. Without them the import is offline.');
    originals.el.classList.add('lui-cat-exporiginals');
    const prog = createProgress();
    const go = btn('lui-btn lui-btn-small lui-btn-accent lui-cat-expgo', 'Export', () => {
      const opts: BundleOptions = { includeOriginals: originals.get(), photoIds: null };
      go.disabled = true;
      prog.busy(opts.includeOriginals
        ? `Writing ${c.name}${BUNDLE_EXT} with originals…`
        : `Writing ${c.name}${BUNDLE_EXT}…`);
      void lib.exportCatalog(c.id, opts).then(() => {
        prog.finish(`Exported ${c.name}${BUNDLE_EXT}.`);
      }).catch((err: unknown) => {
        prog.fail(`Export failed: ${errText(err)}`);
      }).finally(() => { go.disabled = false; });
    });
    p.append(originals.el, go,
      btn('lui-btn lui-btn-small', 'Done', () => setMode(c.id, 'idle')), prog.el);
    return p;
  }

  function render(): void {
    const cats = lib.catalogs();
    const activeId = lib.activeCatalogId();
    rowsEl.textContent = '';
    if (cats.length === 0) {
      rowsEl.append(el('div', 'lui-catmgr-empty',
        'No catalogs yet. Create one from the catalog switcher, or import a bundle below.'));
      return;
    }
    for (const c of cats) rowsEl.append(buildRow(c, c.id === activeId, cats.length));
  }

  function refresh(): void {
    render();
    if (backdrop.style.display !== 'none') void refreshStorage();
  }

  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop) close();
  });

  function open(): void {
    modes.clear();
    results.clear();
    importProg.hide();
    backdrop.style.display = '';
    render();
    void refreshStorage();
  }
  function close(): void {
    backdrop.style.display = 'none';
  }

  render();

  return {
    el: backdrop,
    open,
    close,
    isOpen: () => backdrop.style.display !== 'none',
    refresh,
    destroy() { backdrop.remove(); },
  };
}
