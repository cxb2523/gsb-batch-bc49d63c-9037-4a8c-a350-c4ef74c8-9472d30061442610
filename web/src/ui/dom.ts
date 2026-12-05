// Shared DOM helpers for the UI module.
import type { EditState } from '../types';

export type SyncFn = (s: EditState) => void;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, cls?: string, text?: string,
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

export function btn(
  cls: string, label: string, onClick?: (e: MouseEvent) => void,
): HTMLButtonElement {
  const b = el('button', cls, label);
  b.type = 'button';
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function decimalsOf(step: number): number {
  const s = String(step);
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/** Quantize v to the step grid, avoiding float noise in the printed value. */
export function stepRound(v: number, step: number): number {
  return Number((Math.round(v / step) * step).toFixed(decimalsOf(step)));
}

/** Format with an explicit + sign for positive values. */
export function signed(v: number, dec = 0): string {
  const s = v.toFixed(dec);
  return v > 0 ? `+${s}` : s;
}
