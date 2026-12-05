// Self-explaining controls (docs/product.md finding 5).
//
// One registry maps a control id to a short plain-language line and, where the
// engine genuinely models the physics, the number that actually changes. Two
// lines maximum, never a manual page: the numbers below are read off the film
// module's constants (web/src/film/index.ts), the develop shaders
// (web/src/gpu/shaders.ts) and docs/chemistry.md, so a line here is a claim
// the code can be checked against.
//
// The same registry carries the Basic control set per panel section, so the
// progressive-disclosure fold and the help text cannot drift apart, and the
// popover that presents an entry (a refined two-line card, anchored to a small
// info affordance, dismissed by click-away or Escape).

import { el } from './dom';

export interface HelpEntry {
  /** Control name, as the popover titles it. */
  label: string;
  /** What the control does, in the photographer's terms. */
  line: string;
  /** The number that changes. Present only where the model really has one. */
  physics?: string;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const HELP: Record<string, HelpEntry> = {
  // -- light ---------------------------------------------------------------
  exposureEv: {
    label: 'Exposure',
    line: 'Overall brightness, set in stops before any tone shaping or film curve.',
    physics: '+1 EV doubles the scene-linear value, exactly like opening the lens one stop.',
  },
  contrast: {
    label: 'Contrast',
    line: 'Pushes tones away from mid grey without making the photo lighter or darker overall.',
    physics: 'An S-curve in log exposure pivoted on 18 % grey; +100 doubles the slope through it.',
  },
  highlights: {
    label: 'Highlights',
    line: 'Recovers or opens the bright half of the picture, leaving mid grey where it is.',
    physics: 'Up to 1.2 stops, fading in above mid grey and full 3.5 stops above it.',
  },
  shadows: {
    label: 'Shadows',
    line: 'Opens or deepens the dark half of the picture, leaving mid grey where it is.',
    physics: 'Up to 1.2 stops, fading in below mid grey and full 3.5 stops under it.',
  },
  whites: {
    label: 'Whites',
    line: 'The end point of the bright tones — where the picture stops before it clips.',
    physics: 'Up to 0.9 stop, and only above 2 stops from mid grey, so midtones stay put.',
  },
  blacks: {
    label: 'Blacks',
    line: 'The end point of the dark tones — how deep the deepest black sits.',
    physics: 'Up to 1 stop, and only below 2 stops from mid grey, so midtones stay put.',
  },
  'auto-tone': {
    label: 'Auto tone',
    line: 'Measures the scene and sets exposure plus highlight and shadow recovery from it.',
    physics: 'Deterministic and explainable: percentiles of the scene-linear image, no guessing.',
  },

  // -- white balance -------------------------------------------------------
  tempK: {
    label: 'Temp',
    line: 'Warms or cools the picture, relative to the white balance the camera recorded.',
    physics: '6500 K means no change; lower cools toward blue, higher warms toward amber.',
  },
  tint: {
    label: 'Tint',
    line: 'The green-magenta axis — what fluorescent light and mixed sources push against.',
    physics: 'Positive adds magenta, negative adds green; 0 is the as-shot balance.',
  },

  // -- colour --------------------------------------------------------------
  vibrance: {
    label: 'Vibrance',
    line: 'Lifts only the colours that are still muted, and holds back on skin.',
    physics: 'Weighted down as a colour saturates, and cut to a quarter around the 30° skin hue.',
  },
  saturation: {
    label: 'Saturation',
    line: 'Moves every colour away from grey by the same proportion, muted or not.',
    physics: '−100 is fully monochrome, +100 doubles the distance from grey.',
  },
  curve: {
    label: 'Tone curve',
    line: 'Reshapes tone by hand; the shape behind the curve is this photo’s own histogram.',
    physics: 'Luma first, then per channel, applied in display-encoded space.',
  },

  // -- film ----------------------------------------------------------------
  filmStrength: {
    label: 'Strength',
    line: 'How much of the stock’s own tone and colour reproduction is mixed into your rendering.',
    physics: '0 bypasses the film block entirely; 1 is the full characteristic curve.',
  },
  filmFormat: {
    label: 'Format',
    line: 'Frame size on film. A bigger negative is enlarged less, so the same crystals look finer.',
    physics: 'Grain scales with the frame’s long edge: 36 mm, 56 mm, 127 mm.',
  },
  grainAmount: {
    label: 'Grain',
    line: 'Silver grain grown from the local density of the image, not noise laid over the top.',
    physics: '1 is the stock’s measured RMS granularity; grain peaks in the midtones and dies at both ends.',
  },
  grainSizeUm: {
    label: 'Grain size',
    line: 'How large the crystals are on the film itself, before any enlargement.',
    physics: 'Auto uses the stock’s datasheet figure: 3.5 µm for Pan F, 12 µm for Delta 3200.',
  },
  halation: {
    label: 'Halation',
    line: 'Light through the emulsion reflects off the film base and re-exposes the red layer, glowing around highlights.',
    physics: 'Multiplies the stock’s own strength: 0.9 on CineStill 800T with its remjet removed, 0.05 typical.',
  },
  expiryYears: {
    label: 'Expired',
    line: 'Ageing raises base fog and lowers contrast; dye layers fade at different rates, so colour drifts warm.',
    physics: 'At 30 years at room temperature: about a quarter of the contrast gone, the blue-sensitive layer losing speed first.',
  },
  expiryStorage: {
    label: 'Storage',
    line: 'How the film was kept. Cold storage very nearly stops the clock.',
    physics: 'Effective age is scaled ×0.15 frozen, ×1 at room temperature, ×5 hot.',
  },
  bwMixer: {
    label: 'B&W mixer',
    line: 'How the three colour records are weighted into one grey — the filter you would have screwed onto the lens.',
    physics: 'Starts at the stock’s own spectral sensitivity; more red darkens a blue sky, like an orange filter.',
  },

  // -- process (docs/chemistry.md) -----------------------------------------
  'process.developer': {
    label: 'Developer',
    line: 'The developer’s character: how fine the grain, how sharp the edges, how far highlights are held back.',
    physics: 'Rodinal holds no silver solvent (sharp, coarse); D-76 and XTOL dissolve grain edges finer.',
  },
  'process.pushStops': {
    label: 'Push/pull',
    line: 'Develops longer than box speed. +2 raises contrast and fog while shadows stay thin — the classic pushed look.',
    physics: '+50 % development time per stop, but only about 0.3 stop of real shadow speed comes back.',
  },
  'process.tempC': {
    label: 'Temperature',
    line: 'Bath temperature. Warmer develops faster, which reads much like a small push.',
    physics: 'Rate roughly doubles per 9 °C; in C-41 and E-6 even ±1 °C crosses the layers apart.',
  },
  'process.agitation': {
    label: 'Agitation',
    line: 'How often the tank is inverted. Less agitation lets developer exhaust locally: compressed highlights, sharper edges.',
    physics: 'Scales compensation and adjacency — continuous ×0.3, standard ×1, reduced ×2, stand ×4.',
  },
  'process.crossProcess': {
    label: 'Cross-process',
    line: 'Running the film in the wrong chemistry on purpose: slide film in C-41, or colour negative in E-6.',
    physics: 'E-6 in C-41 steepens contrast by about a third and shifts the layers in opposite directions.',
  },
  'process.bleachBypass': {
    label: 'Bleach bypass',
    line: 'Silver is retained instead of bleached, so a black-and-white image sits on top of the colour one: denser, harder, desaturated.',
    physics: 'Computed from the real densities: the colour positive is darkened by the silver the bleach would have removed.',
  },

  // -- optics --------------------------------------------------------------
  vignetteAmount: {
    label: 'Vignette',
    line: 'Darkens (or lightens) the corners, the way a fast lens falls off wide open.',
    physics: 'A gain applied after the film block and inside the crop, so it follows your framing.',
  },
  vignetteMidpoint: {
    label: 'Midpoint',
    line: 'How far out from the centre the fall-off begins.',
    physics: 'Runs from 0.15 to 1.5 of the half-frame: at 100 only the very corners are touched.',
  },
  vignetteRoundness: {
    label: 'Roundness',
    line: 'Whether the darkened area is a circle or follows the shape of the frame.',
    physics: 'Positive corrects toward a true circle; negative bends it into a rounded rectangle.',
  },
  vignetteFeather: {
    label: 'Feather',
    line: 'How gradually the corners fall off — a hard edge or a long, invisible blend.',
  },

  // -- geometry ------------------------------------------------------------
  rotateDeg: {
    label: 'Rotate',
    line: 'Free rotation for levelling a horizon. The frame grows to the rotated bounding box.',
  },
};

/** Registry lookup; undefined for an unknown id. */
export function getHelp(id: string): HelpEntry | undefined {
  return HELP[id];
}

/** The help body: one or two lines, '' when the id is unknown. */
export function helpText(id: string): string {
  const h = HELP[id];
  if (!h) return '';
  return h.physics ? `${h.line}\n${h.physics}` : h.line;
}

// ---------------------------------------------------------------------------
// Progressive disclosure: the Basic set per section
// ---------------------------------------------------------------------------

/**
 * Controls that stay visible in a section's Basic state. Everything else in
 * that section folds away behind "More" — nothing is removed, and a fold with
 * an edited control in it says so on the affordance.
 *
 * Sections absent from this map (White balance, Geometry) have no Full set:
 * every control they own is already a Basic one.
 */
export const BASIC_CONTROLS: Record<string, readonly string[]> = {
  light: ['exposureEv', 'contrast', 'highlights', 'shadows'],
  color: ['vibrance', 'saturation'],
  film: ['filmStrength', 'grainAmount', 'halation'],
  process: ['process.developer', 'process.pushStops'],
  optics: ['vignetteAmount'],
};

export function isBasic(sectionId: string, controlId: string): boolean {
  const set = BASIC_CONTROLS[sectionId];
  return !set || set.includes(controlId);
}

// ---------------------------------------------------------------------------
// Disclosure preference (one localStorage key for every section)
// ---------------------------------------------------------------------------

export const DISCLOSURE_KEY = 'lumiere.ui.disclosure.v1';
/**
 * Where the preference lived before the rename. Read once, when the current key
 * has nothing, and copied forward — losing it would silently re-fold every
 * section a photographer had opened. Never written to and never deleted.
 */
export const LEGACY_DISCLOSURE_KEY = 'photolab.ui.disclosure.v1';

type PrefMap = Record<string, boolean>;

function storage(): Storage | null {
  try {
    const s = (globalThis as { localStorage?: Storage }).localStorage;
    return s ?? null;
  } catch {
    return null; // storage disabled by policy: fall back to session defaults
  }
}

function readPrefs(): PrefMap {
  const s = storage();
  if (!s) return {};
  try {
    // The old key is consulted only while the new one is empty, so a choice
    // made under the new name is never overruled by a stale one under the old.
    const raw = s.getItem(DISCLOSURE_KEY) ?? s.getItem(LEGACY_DISCLOSURE_KEY);
    if (!raw) return {};
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: PrefMap = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === 'boolean') out[k] = val;
    }
    return out;
  } catch {
    return {};
  }
}

/** True when the section should open in its Full state. Default: Basic. */
export function readFull(sectionId: string): boolean {
  return readPrefs()[sectionId] === true;
}

export function writeFull(sectionId: string, on: boolean): void {
  const s = storage();
  if (!s) return;
  const prefs = readPrefs();
  prefs[sectionId] = on;
  try {
    s.setItem(DISCLOSURE_KEY, JSON.stringify(prefs));
  } catch {
    // quota or private mode: the choice simply does not survive the session
  }
}

// ---------------------------------------------------------------------------
// The popover
// ---------------------------------------------------------------------------

interface OpenPopover {
  el: HTMLElement;
  anchor: HTMLElement;
  id: string;
  detach(): void;
}

let open: OpenPopover | null = null;

export function isHelpOpen(): boolean {
  return open !== null;
}

/** The open popover element, or null. Exposed for the selftest. */
export function helpPopover(): HTMLElement | null {
  return open ? open.el : null;
}

export function closeHelp(): void {
  if (!open) return;
  const p = open;
  open = null;
  p.detach();
  p.el.remove();
  p.anchor.classList.remove('lui-active');
  p.anchor.setAttribute('aria-expanded', 'false');
}

/** Where the popover mounts: the app root, so ui.css and the theme apply. */
function host(anchor: HTMLElement): HTMLElement | null {
  const closest = (anchor as { closest?: (s: string) => HTMLElement | null }).closest;
  const app = typeof closest === 'function' ? anchor.closest<HTMLElement>('.lui-app') : null;
  if (app) return app;
  const body = (document as { body?: HTMLElement }).body;
  return body ?? null;
}

/** The nearest scrolling ancestor's viewport rect, or null for the page. */
function clipRect(anchor: HTMLElement): { top: number; bottom: number } | null {
  const closest = (anchor as { closest?: (s: string) => HTMLElement | null }).closest;
  if (typeof closest !== 'function') return null;
  const scroller = anchor.closest<HTMLElement>('.lui-panel-scroll, .lui-rail-scroll');
  if (!scroller) return null;
  const r = scroller.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom };
}

/**
 * True while the affordance is still on screen. A popover whose control has
 * scrolled out of the panel (or off the page) has nothing left to point at, so
 * it is dismissed rather than left hanging beside empty space.
 */
function anchorVisible(anchor: HTMLElement): boolean {
  const r = anchor.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return false;
  const mid = r.top + r.height / 2;
  const clip = clipRect(anchor);
  const top = clip ? clip.top : 0;
  const bottom = clip
    ? clip.bottom
    : (globalThis as { innerHeight?: number }).innerHeight ?? 800;
  return mid >= top && mid <= bottom;
}

/**
 * Place the card beside the column its control lives in — clear of the panel
 * edge rather than hard against the affordance, so it never covers the control
 * it is explaining. Flips to the other side when there is no room, and is
 * clamped inside the viewport vertically.
 */
function place(pop: HTMLElement, anchor: HTMLElement): void {
  const w = (globalThis as { innerWidth?: number }).innerWidth ?? 1280;
  const h = (globalThis as { innerHeight?: number }).innerHeight ?? 800;
  const r = anchor.getBoundingClientRect();
  const closest = (anchor as { closest?: (s: string) => HTMLElement | null }).closest;
  const column = typeof closest === 'function'
    ? anchor.closest<HTMLElement>('.lui-panel, .lui-rail') : null;
  const colRect = column ? column.getBoundingClientRect() : null;
  const pw = pop.offsetWidth || 268;
  const ph = pop.offsetHeight || 84;
  const gap = 10;
  const margin = 8;
  let left = (colRect ? colRect.left : r.left) - gap - pw;
  let flipped = false;
  if (left < margin) {
    const from = colRect ? colRect.right : r.left + r.width;
    left = Math.min(from + gap, w - margin - pw);
    flipped = true;
  }
  let top = r.top + r.height / 2 - ph / 2;
  top = Math.max(margin, Math.min(top, h - margin - ph));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
  pop.classList.toggle('lui-pop-right', flipped);
  // The arrow tracks the affordance even when the card was clamped.
  const arrowY = Math.max(10, Math.min(r.top + r.height / 2 - top, ph - 10));
  pop.style.setProperty('--lui-pop-arrow', `${Math.round(arrowY)}px`);
}

export function openHelp(anchor: HTMLElement, id: string): void {
  const entry = HELP[id];
  const sameAgain = open !== null && open.anchor === anchor;
  closeHelp();
  if (!entry || sameAgain) return;
  const mount = host(anchor);
  if (!mount) return;

  const pop = el('div', 'lui-pop');
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', `${entry.label}: what this control does`);
  pop.append(el('div', 'lui-pop-title', entry.label));
  pop.append(el('div', 'lui-pop-line', entry.line));
  if (entry.physics) pop.append(el('div', 'lui-pop-phys', entry.physics));
  mount.append(pop);
  place(pop, anchor);
  anchor.classList.add('lui-active');
  anchor.setAttribute('aria-expanded', 'true');

  // Dismissal. Pointerdown in capture phase so a click anywhere else in the
  // app — including on another control — closes before that control acts.
  const onDown = (e: Event): void => {
    const t = e.target as Node | null;
    if (t && (pop.contains(t) || anchor.contains(t))) return;
    closeHelp();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') closeHelp();
  };
  // Scrolling the panel moves the control, so the card travels with it rather
  // than vanishing: a click that lands while the panel is still gliding (any
  // trackpad flick) must not throw the explanation away. It closes only once
  // the control it documents has left the panel's visible area.
  const onMove = (): void => {
    if (!anchorVisible(anchor)) {
      closeHelp();
      return;
    }
    place(pop, anchor);
  };
  const doc = document as unknown as {
    addEventListener?: (t: string, f: unknown, o?: unknown) => void;
    removeEventListener?: (t: string, f: unknown, o?: unknown) => void;
  };
  const win = globalThis as unknown as {
    addEventListener?: (t: string, f: unknown, o?: unknown) => void;
    removeEventListener?: (t: string, f: unknown, o?: unknown) => void;
  };
  doc.addEventListener?.('pointerdown', onDown, true);
  doc.addEventListener?.('keydown', onKey, true);
  win.addEventListener?.('scroll', onMove, true);
  win.addEventListener?.('resize', onMove);

  open = {
    el: pop,
    anchor,
    id,
    detach() {
      doc.removeEventListener?.('pointerdown', onDown, true);
      doc.removeEventListener?.('keydown', onKey, true);
      win.removeEventListener?.('scroll', onMove, true);
      win.removeEventListener?.('resize', onMove);
    },
  };
}

// ---------------------------------------------------------------------------
// The affordance
// ---------------------------------------------------------------------------

/**
 * Small info button for a control row. Returns null when the id carries no
 * entry, so a control without documented behaviour simply shows nothing rather
 * than an empty popover. The full text is also the button's `title`, which is
 * what a screen reader and a plain hover get.
 */
export function createInfo(id: string): HTMLButtonElement | null {
  const entry = HELP[id];
  if (!entry) return null;
  const b = el('button', 'lui-info');
  b.type = 'button';
  b.dataset.help = id;
  b.title = helpText(id);
  b.setAttribute('aria-label', `About ${entry.label}`);
  b.setAttribute('aria-expanded', 'false');
  b.innerHTML =
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" '
    + 'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<circle cx="8" cy="8" r="6.4"/><path d="M8 7.3v3.9"/><path d="M8 4.9h.01"/></svg>';
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    openHelp(b, id);
  });
  // The capture-phase dismissal above fires first and closes the popover; the
  // click handler then reopens it for a different affordance. Guard the row's
  // own gestures: an info click must never start a slider drag, and two quick
  // clicks on it must never reach the row's double-click reset.
  b.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
  b.addEventListener('dblclick', (e) => { e.stopPropagation(); });
  return b;
}
