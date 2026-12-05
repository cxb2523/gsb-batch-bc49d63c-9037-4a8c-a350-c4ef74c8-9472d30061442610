// Versions popover: variants and snapshots of the photo open in develop
// (docs/catalog.md sections 4 and 7).
//
// A variant is a second develop state over the same source file — a virtual
// copy, no extra bytes — and lives in the catalog as its own PhotoEntry with
// `variantOf` pointing at the parent. A snapshot is a named state inside one
// photo. The popover shows both, because the question they answer is the same
// one: "let me keep this version and try another".
//
// Mounting: `el` is a trigger button plus its popover; it belongs next to the
// develop-view controls. Everything mutates through LibraryHooks.
import type { PhotoEntry, Snapshot, UiHooks } from '../types';
import { btn, el } from './dom';
import { icon } from './icons';

function fmtStamp(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

/**
 * The photo and every variant sharing its source file: the parent first, then
 * its variants in list order. The parent is whichever entry the variants point
 * at, so the family is the same set — and the same order — whether the open
 * photo is the parent or one of its variants. It is built from the current
 * filtered list, so a family member hidden by a filter is not shown.
 */
export function variantFamily(list: PhotoEntry[], id: string): PhotoEntry[] {
  const self = list.find((e) => e.id === id);
  if (!self) return [];
  const rootId = self.variantOf ?? self.id;
  const root = list.find((e) => e.id === rootId);
  const variants = list.filter((e) => e.variantOf === rootId);
  return root ? [root, ...variants] : variants;
}

/** Index of `id` within its family, 1-based; 0 when it is not in one. */
export function variantIndex(family: PhotoEntry[], id: string): number {
  return family.findIndex((e) => e.id === id) + 1;
}

export interface VersionsPopover {
  el: HTMLElement;
  isOpen(): boolean;
  close(): void;
  refresh(): void;
  destroy(): void;
}

export function buildVersionsPopover(hooks: UiHooks): VersionsPopover {
  const lib = hooks.library;
  const root = el('div', 'lui-versions');

  const trigger = btn('lui-btn lui-versions-btn', '', () => setOpen(!open));
  const countEl = el('span', 'lui-versions-count');
  trigger.append(
    el('span', 'lui-btn-label', 'Versions'),
    countEl,
    icon('chevron-down', 'lui-versions-chev', 12),
  );

  const pop = el('div', 'lui-ver-pop');
  pop.style.display = 'none';

  // -- variants -------------------------------------------------------------

  const varSec = el('div', 'lui-ver-sec lui-ver-variants');
  varSec.append(el('div', 'lui-ver-title', 'Variants'));
  const varList = el('div', 'lui-ver-list');
  const varActions = el('div', 'lui-ver-actions');
  const newVar = btn('lui-btn lui-btn-small lui-ver-new', 'New variant', () => {
    const id = lib.currentId();
    if (id) void lib.createVariant(id, false).then(() => refresh());
  });
  newVar.title = 'Duplicate the current develop state as a new virtual copy';
  const newDefault = btn('lui-btn lui-btn-small lui-ver-newdef', 'From default', () => {
    const id = lib.currentId();
    if (id) void lib.createVariant(id, true).then(() => refresh());
  });
  newDefault.title = 'A virtual copy that starts from the default develop state';
  varActions.append(newVar, newDefault);
  varSec.append(varList, varActions,
    el('div', 'lui-ver-note', 'A variant shares the source file: it costs no extra bytes.'));

  // -- snapshots ------------------------------------------------------------

  const snapSec = el('div', 'lui-ver-sec lui-ver-snapshots');
  snapSec.append(el('div', 'lui-ver-title', 'Snapshots'));
  const snapList = el('div', 'lui-ver-list');
  const snapRow = el('div', 'lui-ver-actions');
  const snapInput = el('input', 'lui-input lui-ver-name');
  snapInput.type = 'text';
  snapInput.placeholder = 'Snapshot name';
  snapInput.spellcheck = false;
  const snapSave = btn('lui-btn lui-btn-small lui-btn-accent lui-ver-save', 'Save', () => {
    const name = snapInput.value.trim();
    if (!name) { snapInput.classList.add('lui-invalid'); return; }
    snapInput.classList.remove('lui-invalid');
    snapInput.value = '';
    void lib.saveSnapshot(name).then(() => refresh());
  });
  snapInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); snapSave.click(); }
  });
  snapRow.append(snapInput, snapSave);
  snapSec.append(snapList, snapRow);

  pop.append(varSec, snapSec);
  root.append(trigger, pop);

  let open = false;

  function setOpen(on: boolean): void {
    open = on;
    pop.style.display = on ? '' : 'none';
    trigger.classList.toggle('lui-active', on);
    if (on) refresh();
  }

  const onDown = (e: Event): void => {
    if (!open) return;
    const t = e.target as Node | null;
    if (t && root.contains(t)) return;
    setOpen(false);
  };
  window.addEventListener('pointerdown', onDown);

  function renderVariants(curId: string | null): void {
    varList.textContent = '';
    if (!curId) return;
    const family = variantFamily(lib.list(), curId);
    let nth = 0;
    for (const e of family) {
      const row = btn('lui-ver-item', '', () => {
        setOpen(false);
        if (e.id !== lib.currentId()) void lib.openPhoto(e.id);
      });
      row.dataset.photoId = e.id;
      row.classList.toggle('lui-current', e.id === curId);
      if (e.variantOf !== null) nth += 1;
      const label = e.variantOf === null ? 'Original' : `Variant ${nth}`;
      row.append(
        el('span', 'lui-ver-itemname', label),
        el('span', 'lui-ver-itemmeta', e.name),
      );
      varList.append(row);
    }
  }

  function renderSnapshots(curId: string | null): void {
    snapList.textContent = '';
    if (!curId) return;
    const snaps: Snapshot[] = lib.snapshots();
    if (snaps.length === 0) {
      snapList.append(el('div', 'lui-ver-empty',
        'No snapshots yet. Save one to keep this state while you try another.'));
      return;
    }
    for (const s of snaps) {
      const row = el('div', 'lui-ver-item lui-ver-snap');
      row.dataset.snapshotId = s.id;
      const apply = btn('lui-ver-apply', '', () => {
        lib.applySnapshot(s.id);
        setOpen(false);
      });
      apply.append(
        el('span', 'lui-ver-itemname', s.name),
        el('span', 'lui-ver-itemmeta', fmtStamp(s.createdAt)),
      );
      apply.title = `Apply “${s.name}”`;
      const del = btn('lui-btn lui-btn-icon lui-ver-del', '', () => {
        void lib.deleteSnapshot(s.id).then(() => refresh());
      });
      del.append(icon('close', undefined, 12));
      del.title = `Delete “${s.name}”`;
      row.append(apply, del);
      snapList.append(row);
    }
  }

  function refresh(): void {
    const curId = lib.currentId();
    const has = curId !== null;
    trigger.disabled = !has;
    trigger.title = has
      ? 'Variants and snapshots of this photo'
      : 'Open a photo in develop to use variants and snapshots';
    newVar.disabled = !has;
    newDefault.disabled = !has;
    snapInput.disabled = !has;
    snapSave.disabled = !has;
    const family = has ? variantFamily(lib.list(), curId) : [];
    const snaps = has ? lib.snapshots() : [];
    // The badge counts what the popover would show: sibling variants plus
    // snapshots, i.e. the number of other states this frame is carrying.
    const extra = Math.max(0, family.length - 1) + snaps.length;
    countEl.textContent = extra > 0 ? String(extra) : '';
    countEl.style.display = extra > 0 ? '' : 'none';
    if (!open) return;
    renderVariants(curId);
    renderSnapshots(curId);
  }

  const unsub = lib.onCatalogChange(() => refresh());
  refresh();

  return {
    el: root,
    isOpen: () => open,
    close: () => setOpen(false),
    refresh,
    destroy() {
      unsub();
      window.removeEventListener('pointerdown', onDown);
      root.remove();
    },
  };
}
