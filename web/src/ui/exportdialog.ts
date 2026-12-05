// Export dialog: format, JPEG quality, long-edge size, border, filename.
import type { ExportOptions, UiHooks } from '../types';
import { btn, clamp, el } from './dom';
import { createSegmented, createSelect, createSlider } from './components';
import { icon } from './icons';

type SizeChoice = 'full' | '4096' | '2048' | '1024' | 'custom';
type BorderColor = 'white' | 'black' | 'custom';

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export interface ExportDialog {
  el: HTMLElement;
  open(): void;
  close(): void;
  isOpen(): boolean;
}

export function buildExportDialog(
  hooks: UiHooks, getBaseName: () => string,
): ExportDialog {
  const backdrop = el('div', 'lui-modal-backdrop');
  backdrop.style.display = 'none';
  const modal = el('div', 'lui-modal');
  backdrop.append(modal);
  const head = el('div', 'lui-modal-head');
  const closeBtn = btn('lui-btn lui-btn-icon', '', () => close());
  closeBtn.append(icon('close'));
  closeBtn.title = 'Close (Esc)';
  head.append(el('div', 'lui-modal-title', 'Export'), closeBtn);
  modal.append(head);

  let format: ExportOptions['format'] = 'jpeg';
  let quality = 92;
  let sizeChoice: SizeChoice = 'full';
  let borderOn = false;
  let borderPct = 5;
  let borderColor: BorderColor = 'white';

  // format: four fixed options, a segmented control
  const fmtSel = createSegmented<ExportOptions['format']>({
    label: 'Format',
    options: [
      { value: 'jpeg', label: 'JPEG' },
      { value: 'png8', label: 'PNG-8' },
      { value: 'png16', label: 'PNG-16' },
      { value: 'tiff16', label: 'TIFF-16' },
    ],
    onChange: (v) => { format = v; updateVis(); },
  });
  modal.append(fmtSel.el);

  // quality (jpeg only)
  const qualityWrap = el('div', 'lui-modal-row');
  qualityWrap.append(createSlider({
    label: 'Quality', min: 1, max: 100, step: 1, def: 92,
    onInput: (v) => { quality = v; },
  }).el);
  modal.append(qualityWrap);

  // size
  const sizeSel = createSelect<SizeChoice>({
    label: 'Long edge',
    options: [
      { value: 'full', label: 'Full resolution' },
      { value: '4096', label: '4096 px' },
      { value: '2048', label: '2048 px' },
      { value: '1024', label: '1024 px' },
      { value: 'custom', label: 'Custom…' },
    ],
    onChange: (v) => { sizeChoice = v; updateVis(); },
  });
  modal.append(sizeSel.el);

  const customWrap = el('div', 'lui-field');
  customWrap.append(el('span', 'lui-field-label', 'Custom px'));
  const customSize = el('input', 'lui-input');
  customSize.type = 'number';
  customSize.min = '16';
  customSize.max = '32768';
  customSize.value = '3000';
  customWrap.append(customSize);
  modal.append(customWrap);

  // border on/off — a segmented control, like every other small fixed choice
  const borderSel = createSegmented<'off' | 'on'>({
    label: 'Border',
    options: [
      { value: 'off', label: 'Off' },
      { value: 'on', label: 'On' },
    ],
    onChange: (v) => { borderOn = v === 'on'; updateVis(); },
  });
  modal.append(borderSel.el);

  const borderWrap = el('div', 'lui-modal-row');
  borderWrap.append(createSlider({
    label: 'Border width', min: 0.5, max: 20, step: 0.5, def: 5,
    fmt: (v) => `${v.toFixed(1)}%`,
    onInput: (v) => { borderPct = v; },
  }).el);
  const borderColorSel = createSegmented<BorderColor>({
    label: 'Border color',
    options: [
      { value: 'white', label: 'White' },
      { value: 'black', label: 'Black' },
      { value: 'custom', label: 'Hex…' },
    ],
    onChange: (v) => { borderColor = v; updateVis(); },
  });
  borderWrap.append(borderColorSel.el);
  const hexWrap = el('div', 'lui-field');
  hexWrap.append(el('span', 'lui-field-label', 'Hex'));
  const hexInput = el('input', 'lui-input lui-input-mono');
  hexInput.type = 'text';
  hexInput.value = '#f2f0ec';
  hexInput.maxLength = 7;
  hexInput.spellcheck = false;
  hexInput.addEventListener('input', () => {
    hexInput.classList.toggle('lui-invalid', !HEX_RE.test(hexInput.value.trim()));
  });
  hexWrap.append(hexInput);
  borderWrap.append(hexWrap);
  modal.append(borderWrap);

  // filename
  const nameWrap = el('div', 'lui-field');
  nameWrap.append(el('span', 'lui-field-label', 'Filename'));
  const nameInput = el('input', 'lui-input lui-input-mono');
  nameInput.type = 'text';
  nameInput.spellcheck = false;
  nameWrap.append(nameInput);
  modal.append(nameWrap);

  // actions
  const actions = el('div', 'lui-modal-actions');
  const cancel = btn('lui-btn', 'Cancel', () => close());
  const go = btn('lui-btn lui-btn-accent', 'Export', () => doExport());
  actions.append(cancel, go);
  modal.append(actions);

  function updateVis(): void {
    qualityWrap.style.display = format === 'jpeg' ? '' : 'none';
    customWrap.style.display = sizeChoice === 'custom' ? '' : 'none';
    borderWrap.style.display = borderOn ? '' : 'none';
    hexWrap.style.display = borderColor === 'custom' ? '' : 'none';
  }

  function doExport(): void {
    const hexRaw = hexInput.value.trim();
    const hex = HEX_RE.test(hexRaw) ? hexRaw : '#ffffff';
    const maxDim = sizeChoice === 'full'
      ? null
      : sizeChoice === 'custom'
        ? clamp(Math.round(Number(customSize.value) || 2048), 16, 32768)
        : Number(sizeChoice);
    const opts: ExportOptions = {
      format,
      quality,
      maxDim,
      border: borderOn
        ? {
          sizePct: borderPct,
          color: borderColor === 'white' ? '#ffffff'
            : borderColor === 'black' ? '#000000' : hex,
        }
        : null,
      filenameBase: nameInput.value.trim() || getBaseName(),
    };
    close();
    void hooks.export(opts);
  }

  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop) close();
  });

  function open(): void {
    nameInput.value = getBaseName();
    fmtSel.set(format);
    sizeSel.set(sizeChoice);
    borderSel.set(borderOn ? 'on' : 'off');
    borderColorSel.set(borderColor);
    updateVis();
    backdrop.style.display = '';
  }
  function close(): void {
    backdrop.style.display = 'none';
  }

  updateVis();
  return {
    el: backdrop,
    open,
    close,
    isOpen: () => backdrop.style.display !== 'none',
  };
}
