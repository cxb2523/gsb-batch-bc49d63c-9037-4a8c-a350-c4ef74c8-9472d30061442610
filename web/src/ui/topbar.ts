// Top bar: wordmark, Library/Develop view switcher, open, undo/redo,
// before/after hold, clipping toggle, crop toggle, zoom controls + readout,
// export (accent, right-aligned). Develop-only controls hide in library view.
import type { AppViewV5, UiHooks } from '../types';
import { btn, el } from './dom';
import { icon } from './icons';

export interface Topbar {
  el: HTMLElement;
  setZoom(text: string): void;
  setCrop(on: boolean): void;
  setView(v: AppViewV5): void;
}

export function buildTopbar(hooks: UiHooks, deps: {
  openPicker(): void;
  openExport(): void;
  toggleCrop(): void;
  zoomCmd(c: 'zoom-fit' | 'zoom-100'): void;
  /** Catalog switcher control (ui/catalogs.ts), placed after the view switch. */
  catalogSwitcher: HTMLElement;
  /** Variants + snapshots popover (ui/versions.ts); develop-only. */
  versions: HTMLElement;
}): Topbar {
  const bar = el('header', 'lui-topbar');

  const title = el('span', 'lui-title');
  title.append(el('span', 'lui-title-lamp'), el('span', 'lui-title-word', 'Lumière'));

  const labeled = (
    name: Parameters<typeof icon>[0], label: string, onClick: () => void,
  ): HTMLButtonElement => {
    const b = btn('lui-btn', '', onClick);
    b.append(icon(name), el('span', 'lui-btn-label', label));
    return b;
  };
  const iconBtn = (
    name: Parameters<typeof icon>[0], onClick?: () => void,
  ): HTMLButtonElement => {
    const b = btn('lui-btn lui-btn-icon', '', onClick);
    b.append(icon(name));
    return b;
  };

  // Library / Develop view switcher (contract section 11).
  const viewSeg = el('div', 'lui-seg lui-view-seg');
  const libBtn = btn('lui-seg-btn lui-view-btn', '', () => hooks.library.setView('library'));
  libBtn.append(icon('grid'), el('span', 'lui-btn-label', 'Library'));
  libBtn.title = 'Library grid (G)';
  const devBtn = btn('lui-seg-btn lui-view-btn', '', () => hooks.library.setView('develop'));
  devBtn.append(icon('develop'), el('span', 'lui-btn-label', 'Develop'));
  devBtn.title = 'Develop view (D / E)';
  // Cull is a peer of Library and Develop, not a mode hidden inside one: it is
  // the view a photographer spends the first hour of a shoot in.
  const cullBtn = btn('lui-seg-btn lui-view-btn', '', () => hooks.library.setView('cull'));
  cullBtn.append(icon('compare'), el('span', 'lui-btn-label', 'Cull'));
  cullBtn.title = 'Full-screen cull mode (F) — straight off the embedded preview';
  viewSeg.append(libBtn, devBtn, cullBtn);

  const open = labeled('open', 'Open', deps.openPicker);
  open.title = 'Open a RAW file';

  const undo = iconBtn('undo', () => hooks.command('undo'));
  undo.title = 'Undo (Cmd/Ctrl+Z)';
  const redo = iconBtn('redo', () => hooks.command('redo'));
  redo.title = 'Redo (Shift+Cmd/Ctrl+Z)';

  const ab = iconBtn('compare');
  ab.title = 'Hold to compare with the unprocessed image (\\)';
  ab.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    ab.setPointerCapture(e.pointerId);
    ab.classList.add('lui-active');
    hooks.setBypass(true);
  });
  const abUp = (): void => {
    ab.classList.remove('lui-active');
    hooks.setBypass(false);
  };
  ab.addEventListener('pointerup', abUp);
  ab.addEventListener('pointercancel', abUp);

  const clip = iconBtn('clip', () => {
    hooks.setClipWarning(!hooks.getClipWarning());
    clip.classList.toggle('lui-active', hooks.getClipWarning());
  });
  clip.title = 'Toggle clipping warnings';

  const crop = iconBtn('crop', deps.toggleCrop);
  crop.title = 'Crop tool (C)';

  const fit = btn('lui-btn lui-btn-quiet', 'Fit', () => deps.zoomCmd('zoom-fit'));
  fit.title = 'Zoom to fit (0)';
  const z100 = btn('lui-btn lui-btn-quiet', '100%', () => deps.zoomCmd('zoom-100'));
  z100.title = 'Zoom to 100% (1)';
  const zoomRead = el('span', 'lui-zoom-read', '—');

  const spacer = el('span', 'lui-spacer');
  const exportB = btn('lui-btn lui-btn-accent', '', deps.openExport);
  exportB.append(icon('export'), el('span', 'lui-btn-label', 'Export…'));

  const sep = (): HTMLElement => el('span', 'lui-sep');
  // Everything between the develop-only separators is meaningless while the
  // library grid is shown; setView hides that group as one unit.
  const devOnly = [undo, redo, ab, clip, crop, fit, z100, zoomRead, exportB];
  const devOnlySeps = [sep(), sep(), sep()];
  for (const n of [...devOnly, ...devOnlySeps]) n.classList.add('lui-develop-only');
  bar.append(
    title, sep(), viewSeg, deps.catalogSwitcher, sep(), open,
    devOnlySeps[0], undo, redo, devOnlySeps[1],
    ab, clip, crop, devOnlySeps[2], fit, z100, zoomRead,
    spacer, deps.versions, exportB,
  );

  return {
    el: bar,
    setZoom: (t) => { zoomRead.textContent = t; },
    setCrop: (on) => crop.classList.toggle('lui-active', on),
    setView: (v) => {
      libBtn.classList.toggle('lui-active', v === 'library');
      devBtn.classList.toggle('lui-active', v === 'develop');
      cullBtn.classList.toggle('lui-active', v === 'cull');
      // The develop-only group hides whenever the stage is not on screen.
      bar.classList.toggle('lui-mode-library', v !== 'develop');
    },
  };
}
