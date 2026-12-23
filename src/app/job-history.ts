import type { AppView } from './app-pages.ts';
import type { SavedJob, HistoryItem } from './history.ts';

// Only capture reusable controls. Never serialize text, paths, credentials,
// device IDs, project contents or arbitrary form state.
function controlIds(view: AppView, tool?: string): string[] {
  switch (view) {
    case 'tts': return ['tts-model', 'tts-language', 'tts-reverb-language', 'tts-voice', 'tts-speed', 'tts-kokoro-device', 'tts-phonemizer', 'tts-format'];
    case 'vision': return ['vision-model', 'vision-device', 'vision-precision', 'vision-threshold'];
    case 'documents': return ['doc-privacy-action'];
    case 'record': return ['rec-format', 'rec-quality', 'rec-fps', 'rec-bitrate', 'rec-countdown'];
    case 'tools': return Array.from(document.querySelectorAll<HTMLElement>('#view-tools [id^="q-"]'), el => el.id);
    case 'audio': {
      const ids: Record<string, string[]> = {
        remover: ['model-variant', 'passes'],
        pitch: ['pitch', 'tempo'],
        effects: ['gain', 'bass', 'treble', 'denoise', 'loudness', 'ceiling', 'repair-model', 'repair-strength', 'repair-declip', 'repair-denoise', 'repair-demuffle'],
        joiner: ['crossfade'],
        lyrics: ['lyrics-model'],
        batch: ['batch-op', 'model-variant', 'passes', 'pitch', 'tempo'],
        cutter: ['fade-in', 'fade-out'],
      };
      return [...(ids[tool ?? ''] ?? []), 'format'].map(id => 'studio-' + id);
    }
    default: return [];
  }
}

function setting(id: string) {
  const el = document.getElementById(id);
  if (el instanceof HTMLSelectElement) return el;
  if (el instanceof HTMLInputElement && ['checkbox', 'range', 'number'].includes(el.type)) return el;
}

export function captureControls(view: AppView, tool?: string) {
  const controls: Record<string, string> = {};
  for (const id of controlIds(view, tool)) {
    const el = setting(id);
    if (el && (el.value || id === 'studio-loudness' || id === 'studio-ceiling')) controls[id] = el instanceof HTMLInputElement && el.type === 'checkbox' ? String(el.checked) : el.value;
  }
  if (view === 'audio' && tool === 'effects') {
    for (const el of document.querySelectorAll<HTMLInputElement>('#view-audio [data-effect]')) controls['effect-' + el.dataset.effect] = String(el.checked);
  }
  return controls;
}

export function restoreControls({ view, tool, controls }: SavedJob) {
  let complete = true;
  function apply(el: HTMLInputElement | HTMLSelectElement, value: string) {
    if (el instanceof HTMLSelectElement && !Array.from(el.options).some(o => o.value === value && !o.disabled)) {
      complete = false;
      return;
    }
    if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = value === 'true';
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  for (const id of controlIds(view, tool)) {
    const el = setting(id);
    if (el && id in controls) apply(el, controls[id]);
  }
  if (view === 'audio' && tool === 'effects') {
    for (const el of document.querySelectorAll<HTMLInputElement>('#view-audio [data-effect]')) apply(el, controls['effect-' + el.dataset.effect]);
  }
  return complete;
}

export function jobSettings(entry: HistoryItem) {
  if ('view' in entry) return entry.settings;
  return [entry.modelName, entry.variantId, entry.backend, entry.language ?? null,
    entry.clean ? 'Clean text' : ''].filter(Boolean).join(' · ');
}

export function filterHistory(entries: HistoryItem[], query: string, view: string, days: number, title: (item: HistoryItem) => string) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const since = new Date();
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - days + 1);
  return entries.filter(item => {
    if (view && view !== ('view' in item ? item.view : 'transcribe')) return false;
    if (days && item.createdAt < since.getTime()) return false;
    if (!terms.length) return true;
    const text = [item.fileName, title(item), jobSettings(item), 'view' in item
      ? [item.label, item.tool, ...Object.values(item.controls)].join(' ') : item.text].join(' ').toLowerCase();
    return terms.every(term => text.includes(term));
  });
}
