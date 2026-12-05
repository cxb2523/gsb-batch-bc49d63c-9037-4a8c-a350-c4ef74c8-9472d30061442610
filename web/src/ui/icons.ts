// Inline SVG icon set for the UI module. One visual family: 16 px grid,
// 1.5 px stroke, round caps and joins, currentColor. Consumers get a span
// (.lui-icon) wrapping the svg so icons align on the text baseline grid and
// inherit color from the surrounding control.

export type IconName =
  | 'open' | 'export' | 'undo' | 'redo'
  | 'flip-h' | 'flip-v' | 'rotate-cw' | 'rotate-ccw'
  | 'crop' | 'compare' | 'clip' | 'zoom'
  | 'star' | 'flag-pick' | 'flag-reject'
  | 'grid' | 'develop'
  | 'chevron-down' | 'chevron-right' | 'close';

// Inner markup per icon (paths only; the svg wrapper is shared).
const PATHS: Record<IconName, string> = {
  open:
    '<path d="M1.75 12.5V3.9c0-.36.29-.65.65-.65h3.1l1.55 1.7h6.1c.36 0 .65.29.65.65v1.15"/>'
    + '<path d="M1.75 12.5h10.62a.65.65 0 0 0 .63-.48l1.19-4.22a.5.5 0 0 0-.48-.63H3.55a.65.65 0 0 0-.63.48z"/>',
  export:
    '<path d="M8 10.25V2.4M5.1 5.2 8 2.4l2.9 2.8"/>'
    + '<path d="M2.6 10.6v1.9c0 .61.5 1.1 1.1 1.1h8.6c.61 0 1.1-.49 1.1-1.1v-1.9"/>',
  undo:
    '<path d="M3.1 6.4h6.3a3.55 3.55 0 0 1 0 7.1H6.2"/>'
    + '<path d="M5.7 3.8 3.1 6.4 5.7 9"/>',
  redo:
    '<path d="M12.9 6.4H6.6a3.55 3.55 0 0 0 0 7.1h3.2"/>'
    + '<path d="M10.3 3.8 12.9 6.4 10.3 9"/>',
  'flip-h':
    '<path d="M8 1.6v12.8" stroke-dasharray="1.8 2.1"/>'
    + '<path d="M5.6 4.6v6.8L2 8z"/>'
    + '<path d="M10.4 4.6v6.8L14 8z"/>',
  'flip-v':
    '<path d="M1.6 8h12.8" stroke-dasharray="1.8 2.1"/>'
    + '<path d="M4.6 5.6h6.8L8 2z"/>'
    + '<path d="M4.6 10.4h6.8L8 14z"/>',
  'rotate-cw':
    '<path d="M13.9 2.9v3.8h-3.8"/>'
    + '<path d="M13.55 9.1a5.65 5.65 0 1 1-1.2-4.9l1.55 1.7"/>',
  'rotate-ccw':
    '<path d="M2.1 2.9v3.8h3.8"/>'
    + '<path d="M2.45 9.1a5.65 5.65 0 1 0 1.2-4.9L2.1 5.9"/>',
  crop:
    '<path d="M4.35 1.2 4.25 10.4c0 .75.6 1.35 1.35 1.35h9.2"/>'
    + '<path d="M1.2 4.35 10.4 4.25c.75 0 1.35.6 1.35 1.35v9.2"/>',
  compare:
    '<rect x="1.9" y="3.25" width="12.2" height="9.5" rx="1.4"/>'
    + '<path d="M8 3.25v9.5" stroke-dasharray="1.8 2.1"/>',
  clip:
    '<path d="M8 2.3 14.35 13.2H1.65z"/>'
    + '<path d="M8 6.6v3.1"/>'
    + '<path d="M8 11.55h.01"/>',
  zoom:
    '<circle cx="7" cy="7" r="4.7"/>'
    + '<path d="m10.45 10.45 3.8 3.8"/>',
  star:
    '<path d="m8 1.9 1.85 3.8 4.2.58-3.05 2.9.76 4.15L8 11.35l-3.76 1.98.76-4.15-3.05-2.9 4.2-.58z"/>',
  'flag-pick':
    '<path d="M3.6 14.6V2.4"/>'
    + '<path d="M3.6 2.9h8.55l-1.95 2.8 1.95 2.8H3.6"/>',
  'flag-reject':
    '<path d="M3.6 14.6V2.4"/>'
    + '<path d="M3.6 2.9h8.55l-1.95 2.8 1.95 2.8H3.6"/>'
    + '<path d="m6.1 4.35 2.3 2.3M8.4 4.35l-2.3 2.3"/>',
  grid:
    '<rect x="1.9" y="1.9" width="5.1" height="5.1" rx="1"/>'
    + '<rect x="9" y="1.9" width="5.1" height="5.1" rx="1"/>'
    + '<rect x="1.9" y="9" width="5.1" height="5.1" rx="1"/>'
    + '<rect x="9" y="9" width="5.1" height="5.1" rx="1"/>',
  develop:
    '<path d="M1.9 4.3h12.2M1.9 8h12.2M1.9 11.7h12.2"/>'
    + '<path d="M10.6 2.5v3.6M5.2 6.2v3.6M11.4 9.9v3.6"/>',
  'chevron-down': '<path d="m4.1 6.1 3.9 3.8 3.9-3.8"/>',
  'chevron-right': '<path d="m6.1 4.1 3.8 3.9-3.8 3.9"/>',
  close: '<path d="m4.2 4.2 7.6 7.6M11.8 4.2l-7.6 7.6"/>',
};

/**
 * Build an icon element. `cls` appends extra classes to the wrapping span
 * (which always carries `lui-icon`); `size` is the rendered square in px.
 */
export function icon(name: IconName, cls?: string, size = 16): HTMLElement {
  const span = document.createElement('span');
  span.className = cls ? `lui-icon ${cls}` : 'lui-icon';
  span.innerHTML =
    `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" `
    + 'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" '
    + `stroke-linejoin="round" aria-hidden="true">${PATHS[name]}</svg>`;
  return span;
}
