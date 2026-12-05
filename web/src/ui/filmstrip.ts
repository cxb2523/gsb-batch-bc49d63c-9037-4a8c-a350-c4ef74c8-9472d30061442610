// Develop-view filmstrip (contract section 11): a horizontal thumbnail strip
// over the same sorted+filtered list as the library grid. Click switches the
// open photo via hooks.library.openPhoto (the integration layer saves edits
// first). Reconciles thumbs by photo id, like the library grid.
import '../styles/library.css';
import type { PhotoEntry, UiHooks } from '../types';
import { btn, el } from './dom';
import { entryChanged } from './library';

const PAGE_FRACTION = 0.8; // arrow click scrolls this fraction of a viewport

interface Thumb {
  root: HTMLElement;
  entry: PhotoEntry;
  url: string | null;
  cancelled: boolean;
  update(e: PhotoEntry): void;
  dispose(): void;
}

export function buildFilmstrip(
  mount: HTMLElement, hooks: UiHooks,
): { refresh(): void; destroy(): void } {
  const lib = hooks.library;
  const root = el('div', 'lui-strip');
  const leftBtn = btn('lui-strip-arrow lui-strip-arrow-l', '‹', () => page(-1));
  leftBtn.title = 'Scroll left';
  const rightBtn = btn('lui-strip-arrow lui-strip-arrow-r', '›', () => page(1));
  rightBtn.title = 'Scroll right';
  const scroller = el('div', 'lui-strip-scroll');
  scroller.scrollLeft = 0;
  root.append(leftBtn, scroller, rightBtn);

  const thumbs = new Map<string, Thumb>();
  let order: string[] = [];
  let destroyed = false;

  function page(dir: number): void {
    scroller.scrollLeft = (scroller.scrollLeft || 0)
      + dir * (scroller.clientWidth || 0) * PAGE_FRACTION;
  }

  scroller.addEventListener('wheel', (e) => {
    const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (d === 0) return;
    e.preventDefault();
    scroller.scrollLeft = (scroller.scrollLeft || 0) + d;
  }, { passive: false });

  function updateArrows(): void {
    const scrollable = (scroller.scrollWidth || 0) > (scroller.clientWidth || 0) + 1;
    root.classList.toggle('lui-strip-scrollable', scrollable);
  }

  function createThumb(entry: PhotoEntry): Thumb {
    const thumbEl = btn('lui-strip-thumb', '', () => {
      if (entry.id !== lib.currentId()) void lib.openPhoto(entry.id);
    });
    thumbEl.dataset.photoId = entry.id;

    const skeleton = el('div', 'lui-strip-skel');
    const img = el('img', 'lui-strip-img');
    img.alt = '';
    img.draggable = false;
    img.style.display = 'none';
    const badges = el('span', 'lui-strip-badges');
    const starB = el('span', 'lui-strip-chip lui-strip-stars');
    const pickB = el('span', 'lui-strip-chip lui-flag-pick', '✓');
    const rejB = el('span', 'lui-strip-chip lui-flag-reject', '✕');
    badges.append(starB, pickB, rejB);
    thumbEl.append(skeleton, img, badges);

    // Retried from update() until a thumbnail exists: strip entries are built
    // as soon as a photo enters the catalog, before its thumbnail is ready.
    let pending = false;
    function loadThumb(): void {
      if (t.cancelled || t.url || pending) return;
      pending = true;
      void lib.thumbnailUrl(entry.id).then((u) => {
        pending = false;
        if (t.cancelled) {
          if (u) URL.revokeObjectURL(u);
          return;
        }
        skeleton.style.display = 'none';
        if (u) {
          t.url = u;
          img.src = u;
          img.style.display = '';
          thumbEl.classList.remove('lui-strip-noimg');
        } else {
          thumbEl.classList.add('lui-strip-noimg');
        }
      }).catch(() => {
        pending = false;
        if (!t.cancelled) {
          skeleton.style.display = 'none';
          thumbEl.classList.add('lui-strip-noimg');
        }
      });
    }

    const t: Thumb = {
      root: thumbEl,
      entry,
      url: null,
      cancelled: false,
      update(e2) {
        t.entry = e2;
        thumbEl.title = e2.name;
        starB.textContent = e2.rating > 0 ? `${e2.rating}★` : '';
        starB.style.display = e2.rating > 0 ? '' : 'none';
        pickB.style.display = e2.flag === 'pick' ? '' : 'none';
        rejB.style.display = e2.flag === 'reject' ? '' : 'none';
        thumbEl.classList.toggle('lui-rejected', e2.flag === 'reject');
        loadThumb();
      },
      dispose() {
        t.cancelled = true;
        if (t.url) {
          URL.revokeObjectURL(t.url);
          t.url = null;
        }
        thumbEl.remove();
      },
    };
    t.update(entry);
    return t;
  }

  function refresh(): void {
    if (destroyed) return;
    const list = lib.list();

    const present = new Set<string>();
    for (const e of list) present.add(e.id);
    for (const [id, t] of [...thumbs]) {
      if (!present.has(id)) {
        t.dispose();
        thumbs.delete(id);
      }
    }

    const newOrder: string[] = [];
    for (const e of list) {
      newOrder.push(e.id);
      const t = thumbs.get(e.id);
      if (t) {
        if (entryChanged(t.entry, e)) t.update(e);
      } else {
        thumbs.set(e.id, createThumb(e));
      }
    }
    const orderChanged = newOrder.length !== order.length
      || newOrder.some((id, i) => order[i] !== id);
    if (orderChanged) {
      for (const id of newOrder) {
        const t = thumbs.get(id);
        if (t) scroller.append(t.root);
      }
    }
    order = newOrder;

    const cur = lib.currentId();
    for (const [id, t] of thumbs) t.root.classList.toggle('lui-current', id === cur);
    if (cur) thumbs.get(cur)?.root.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
    updateArrows();
  }

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => updateArrows());
    ro.observe(scroller);
  }

  const unsub = lib.onCatalogChange(() => refresh());
  mount.append(root);
  refresh();

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    unsub();
    ro?.disconnect();
    for (const t of thumbs.values()) t.dispose();
    thumbs.clear();
    order = [];
    root.remove();
  }

  return { refresh, destroy };
}
