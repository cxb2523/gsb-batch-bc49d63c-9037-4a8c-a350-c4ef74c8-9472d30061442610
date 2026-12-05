// Reusable controls: slider, labeled select, segmented control, accordion
// section (with the Basic/Full disclosure fold).
import { clamp, decimalsOf, el, stepRound } from './dom';
import { icon } from './icons';
import { createInfo, isBasic, readFull, writeFull } from './help';

// ---------------------------------------------------------------------------
// Control name + optional info affordance
// ---------------------------------------------------------------------------

/**
 * The name side of a control row: its label, plus the info affordance when the
 * control has a help entry — wrapped together so the "i" travels with the
 * label whatever the row layout does with the rest. A control without help
 * returns the bare label, so rows that never had an affordance keep exactly
 * the DOM (and the CSS hooks) they had before.
 */
function nameGroup(label: HTMLElement, help?: string): HTMLElement {
  if (!help) return label;
  const info = createInfo(help);
  if (!info) return label;
  const g = el('span', 'lui-ctl-head');
  g.append(label, info);
  return g;
}

// ---------------------------------------------------------------------------
// Slider
// ---------------------------------------------------------------------------

export interface SliderOpts {
  label: string;
  min: number;
  max: number;
  step: number;
  /** Default value; null is legal for controls with an "auto" state. */
  def: number | null;
  /** 'log' gives a logarithmic drag feel (Kelvin slider). min must be > 0. */
  scale?: 'linear' | 'log';
  /** Text shown when the value is null (e.g. "auto"). */
  nullLabel?: string;
  fmt?: (v: number) => string;
  onInput: (v: number) => void;
  /** Double-click handler; defaults to onInput(def) when def is a number. */
  onReset?: () => void;
  /** Help-registry id (web/src/ui/help.ts): adds the info affordance. */
  help?: string;
}

export interface Slider {
  el: HTMLElement;
  set(v: number | null): void;
}

export function createSlider(o: SliderOpts): Slider {
  const root = el('div', 'lui-slider');
  const head = el('div', 'lui-slider-head');
  const labelEl = el('span', 'lui-slider-label', o.label);
  const valueEl = el('span', 'lui-slider-value');
  const track = el('div', 'lui-slider-track');
  const rail = el('div', 'lui-slider-rail');
  const fill = el('div', 'lui-slider-fill');
  const thumb = el('div', 'lui-slider-thumb');
  track.append(rail, fill, thumb);
  head.append(nameGroup(labelEl, o.help), valueEl);
  root.append(head, track);

  const dec = decimalsOf(o.step);
  const fmt = o.fmt ?? ((v: number) => v.toFixed(dec));
  const log = o.scale === 'log';
  const lmin = log ? Math.log(o.min) : 0;
  const lspan = log ? Math.log(o.max) - Math.log(o.min) : 1;

  let current: number | null = o.def;
  let dragging = false;

  const posOf = (v: number): number => log
    ? (Math.log(clamp(v, o.min, o.max)) - lmin) / lspan
    : (clamp(v, o.min, o.max) - o.min) / (o.max - o.min);
  const valueAt = (p: number): number => {
    const raw = log
      ? Math.exp(lmin + clamp(p, 0, 1) * lspan)
      : o.min + clamp(p, 0, 1) * (o.max - o.min);
    return clamp(stepRound(raw, o.step), o.min, o.max);
  };

  // The fill runs from the control's neutral point (its default value, or 0
  // for bipolar ranges without one) to the current value, so a glance shows
  // direction and amount of the adjustment, not absolute slider position.
  const anchorPos = (): number => {
    if (o.def !== null) return posOf(o.def);
    return o.min < 0 && o.max > 0 ? posOf(0) : 0;
  };

  function render(): void {
    if (current === null) {
      root.classList.add('lui-slider-null');
      valueEl.textContent = o.nullLabel ?? '—';
      fill.style.left = '0';
      fill.style.width = '0';
      thumb.style.left = '50%';
      return;
    }
    root.classList.remove('lui-slider-null');
    valueEl.textContent = fmt(current);
    const p = posOf(current);
    const anchor = anchorPos();
    const a = Math.min(p, anchor);
    const b = Math.max(p, anchor);
    fill.style.left = `${(a * 100).toFixed(3)}%`;
    fill.style.width = `${((b - a) * 100).toFixed(3)}%`;
    thumb.style.left = `${(p * 100).toFixed(3)}%`;
  }

  function emit(v: number): void {
    if (v === current) return;
    current = v;
    render();
    o.onInput(v);
  }

  let pos = 0;
  let lastX = 0;
  let width = 1;
  track.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    track.setPointerCapture(e.pointerId);
    dragging = true;
    root.classList.add('lui-dragging');
    const r = track.getBoundingClientRect();
    width = Math.max(1, r.width);
    lastX = e.clientX;
    if (e.shiftKey && current !== null) {
      // Fine drag: start from the current value, no jump.
      pos = posOf(current);
    } else {
      pos = clamp((e.clientX - r.left) / width, 0, 1);
      emit(valueAt(pos));
    }
  });
  track.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    lastX = e.clientX;
    pos = clamp(pos + (dx / width) * (e.shiftKey ? 0.1 : 1), 0, 1);
    emit(valueAt(pos));
  });
  const endDrag = (): void => {
    dragging = false;
    root.classList.remove('lui-dragging');
  };
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);

  root.addEventListener('dblclick', () => {
    if (o.onReset) o.onReset();
    else if (o.def !== null) emit(o.def);
  });

  // Sliders deliberately do NOT handle the wheel. A control panel is a
  // scrolling surface, and a wheel gesture over it means "scroll" — swallowing
  // it to nudge whichever slider happens to be under the pointer changes edits
  // by accident and traps the scroll.

  render();
  return {
    el: root,
    set(v) {
      if (dragging) return; // our own patches echo back during a drag
      current = v;
      render();
    },
  };
}

// ---------------------------------------------------------------------------
// Labeled select
// ---------------------------------------------------------------------------

export interface SelectOpts<T extends string> {
  label: string;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  /** Help-registry id (web/src/ui/help.ts): adds the info affordance. */
  help?: string;
}

export interface Select<T extends string> {
  el: HTMLElement;
  set(v: T): void;
}

export function createSelect<T extends string>(o: SelectOpts<T>): Select<T> {
  const root = el('div', 'lui-field');
  const lab = el('span', 'lui-field-label', o.label);
  const sel = el('select', 'lui-select');
  for (const opt of o.options) {
    const oe = el('option', undefined, opt.label);
    oe.value = opt.value;
    sel.append(oe);
  }
  sel.addEventListener('change', () => o.onChange(sel.value as T));
  root.append(nameGroup(lab, o.help), sel);
  return { el: root, set(v) { sel.value = v; } };
}

// ---------------------------------------------------------------------------
// Segmented control — a select's replacement when the option set is small and
// fixed (contract v0.3 design language). Same value semantics as Select.
// ---------------------------------------------------------------------------

export interface SegmentedOpts<T extends string> {
  label: string;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  /** Help-registry id (web/src/ui/help.ts): adds the info affordance. */
  help?: string;
}

export interface Segmented<T extends string> {
  el: HTMLElement;
  set(v: T): void;
}

export function createSegmented<T extends string>(o: SegmentedOpts<T>): Segmented<T> {
  const root = el('div', 'lui-field lui-field-col');
  const lab = el('span', 'lui-field-label', o.label);
  const seg = el('div', 'lui-seg');
  const btns: HTMLButtonElement[] = [];
  for (const opt of o.options) {
    const b = el('button', 'lui-seg-btn', opt.label);
    b.type = 'button';
    b.dataset.value = opt.value;
    b.addEventListener('click', () => {
      for (const x of btns) x.classList.toggle('lui-active', x === b);
      o.onChange(opt.value);
    });
    btns.push(b);
    seg.append(b);
  }
  root.append(nameGroup(lab, o.help), seg);
  return {
    el: root,
    set(v) {
      for (const b of btns) b.classList.toggle('lui-active', b.dataset.value === v);
    },
  };
}

// ---------------------------------------------------------------------------
// Accordion section
// ---------------------------------------------------------------------------

/**
 * Progressive disclosure for one section (docs/product.md finding 5). Controls
 * outside the section's Basic set (help.ts `BASIC_CONTROLS`) fold away behind
 * a "More" affordance; nothing is removed, and the choice is remembered per
 * section. A fold that hides an edited control says so on the affordance, so
 * Basic never conceals an adjustment the photographer made.
 */
export interface Disclosure {
  /** Register a control row. Returns the row, so calls can wrap `.append`. */
  add(row: HTMLElement, controlId: string, modified?: () => boolean): HTMLElement;
  /** Re-count folded-away controls that are no longer at their default. */
  refresh(): void;
  isFull(): boolean;
  setFull(on: boolean): void;
}

export interface Section {
  root: HTMLElement;
  body: HTMLElement;
  head: HTMLElement;
  /** Non-null when the section was created with a disclosure id. */
  disclosure: Disclosure | null;
}

/**
 * Collapsible panel section. `action` renders a control in the header (e.g. the
 * Light section's Auto button); its clicks are kept from toggling the section.
 * `discloseId` turns on the Basic/Full fold and names the preference slot.
 */
export function section(
  title: string, open = true, action?: HTMLElement, discloseId?: string,
): Section {
  const root = el('section', 'lui-section');
  const head = el('button', 'lui-section-head');
  head.type = 'button';
  head.append(
    icon('chevron-right', 'lui-section-chev', 12),
    el('span', 'lui-section-title', title),
  );
  // Header controls live in one right-aligned group so a section can carry
  // both an action and the disclosure toggle without either drifting.
  const actions = el('span', 'lui-section-actions');
  head.append(actions);
  if (action) {
    action.classList.add('lui-section-action');
    action.addEventListener('click', (e) => { e.stopPropagation(); });
    actions.append(action);
  }
  // The body sits in a grid wrapper so open/close animates height (0fr/1fr).
  const wrap = el('div', 'lui-section-wrap');
  const body = el('div', 'lui-section-body');
  wrap.append(body);
  root.append(head, wrap);
  if (!open) root.classList.add('lui-closed');
  head.addEventListener('click', () => root.classList.toggle('lui-closed'));

  let disclosure: Disclosure | null = null;
  if (discloseId) disclosure = attachDisclosure(root, actions, discloseId);
  return { root, body, head, disclosure };
}

function attachDisclosure(
  root: HTMLElement, actions: HTMLElement, id: string,
): Disclosure {
  // The header is a <button>; a nested button would be invalid markup, so the
  // affordance is a span with the button role and its own key handling.
  const more = el('span', 'lui-more');
  const label = el('span', 'lui-more-label', 'More');
  const count = el('span', 'lui-more-count');
  more.append(label, count, icon('chevron-down', 'lui-more-chev', 10));
  more.setAttribute('role', 'button');
  more.setAttribute('tabindex', '0');
  actions.append(more);

  const folded: { row: HTMLElement; modified?: () => boolean }[] = [];
  let full = readFull(id);

  function render(): void {
    root.classList.toggle('lui-basic', !full);
    more.classList.toggle('lui-active', full);
    label.textContent = full ? 'Less' : 'More';
    more.setAttribute('aria-expanded', full ? 'true' : 'false');
    refresh();
  }

  function refresh(): void {
    let n = 0;
    if (!full) {
      for (const f of folded) if (f.modified && f.modified()) n += 1;
    }
    count.textContent = n > 0 ? String(n) : '';
    count.classList.toggle('lui-on', n > 0);
    const edited = n === 1
      ? '1 of them is not at its default'
      : `${n} of them are not at their defaults`;
    more.title = full
      ? 'Hide the less-used controls of this section'
      : n > 0
        ? `Show the less-used controls — ${edited}`
        : 'Show the less-used controls of this section';
  }

  function setFull(on: boolean): void {
    if (on === full) return;
    full = on;
    // Asking for more from a collapsed section means "show me": open it too,
    // otherwise the click appears to do nothing.
    if (on) root.classList.remove('lui-closed');
    writeFull(id, on);
    render();
  }

  more.addEventListener('click', (e) => {
    e.stopPropagation();
    setFull(!full);
  });
  more.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    setFull(!full);
  });

  render();
  return {
    add(row, controlId, modified) {
      if (!isBasic(id, controlId)) {
        row.classList.add('lui-full-only');
        folded.push({ row, modified });
        refresh();
      }
      return row;
    },
    refresh,
    isFull: () => full,
    setFull,
  };
}
