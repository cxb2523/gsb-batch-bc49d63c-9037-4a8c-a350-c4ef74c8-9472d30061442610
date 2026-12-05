// Left rail. It holds exactly one thing, done well: the film & style browser
// (docs/design.md, signature interaction 2). The former flat list of 17 film
// rows with the presets buried underneath is gone — buildBrowser renders both
// as live thumbnails of the current photo, tabbed, so nothing has to be
// scrolled past to reach a style.
//
// The entry point keeps its shape (buildRail(hooks, deps) -> Rail) so the UI
// shell mounts it unchanged; `refresh` and `destroy` are additive.
import type { EditState, UiHooks } from '../types';
import { buildBrowser } from './browser';

export interface Rail {
  el: HTMLElement;
  sync(s: EditState): void;
  refreshPresets(): void;
  refresh(): void;
  destroy(): void;
}

export function buildRail(
  hooks: UiHooks,
  deps: { toast(msg: string, kind?: 'info' | 'error'): void },
): Rail {
  return buildBrowser(hooks, deps);
}
