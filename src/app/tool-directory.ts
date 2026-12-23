import { QUICK_TOOLS, isImageTool, toolIcon } from '../quick-tools/quick-catalog.ts';
import { pageFor, pagePath } from './app-pages.ts';
import { VISION_TASKS } from '../vision/vision.ts';
import { translateUi } from './i18n.ts';
import { QUICK_LOCALE_EVENT } from './app-locale.ts';

type Destination = 'transcribe' | 'tts' | 'audio' | 'video' | 'record' | 'converter' | 'tools' | 'vision' | 'documents' | 'models' | 'history' | 'settings';
interface Tool {
  view: Destination;
  id?: string;
  label: string;
  hint?: string;
  keywords?: string;
  icon?: string;
}

const star = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="m12 3 2.9 5.9 6.6 1-4.8 4.6 1.2 6.5-5.9-3.1L6.1 21l1.2-6.5-4.8-4.6 6.6-1z"/></svg>';

function catalog(): Record<string, Tool[]> {
  const audioNames: Record<string, string> = {
    remover: 'Stem Splitter', pitch: 'Pitch & tempo', cutter: 'Audio cutter', effects: 'Audio effects',
    joiner: 'Audio joiner', keybpm: 'Key & BPM', lyrics: 'Lyrics',
    record: 'Record & karaoke', batch: 'Batch processing',
  };
  const audio = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-studio-tab]'), button => {
    const id = button.dataset.studioTab!;
    return { view: 'audio' as const, id, label: audioNames[id] || button.textContent.trim(),
      keywords: id === 'cutter' ? 'trim split' : id === 'remover' ? 'separate stems instrumental music' : id,
      icon: button.querySelector('svg')?.outerHTML };
  });
  const quick = QUICK_TOOLS.map(([id, label, keywords]) => ({
    view: 'tools' as const, id, label, keywords, icon: toolIcon(id),
  }));
  return {
    Essentials: [
      { view: 'transcribe', label: 'Audio to text', hint: 'Transcribe speech', keywords: 'subtitles captions srt dictation transcript whisper microphone' },
      { view: 'tts', label: 'Text to speech', hint: 'Generate or clone a voice', keywords: 'tts narration' },
      { view: 'converter', label: 'File converter', hint: 'Convert media and documents locally', keywords: 'convert mp3 wav pdf docx png webp mp4' },
      { view: 'video', label: 'Video editor', hint: 'Edit clips on a timeline', keywords: 'merge join captions subtitles' },
      { view: 'record', label: 'Screen recorder', hint: 'Capture screen or camera', keywords: 'webcam' },
      { view: 'vision', id: 'background-removal', label: 'Remove background', hint: 'Cut out an image subject', keywords: 'transparent image' },
    ],
    Audio: audio,
    Video: quick.filter(tool => !isImageTool(tool.id)),
    Images: [
      ...quick.filter(tool => isImageTool(tool.id)),
      ...VISION_TASKS.filter(task => task.id !== 'background-removal').map(task => ({
        view: 'vision' as const, id: task.id, label: task.short, keywords: task.description,
      })),
    ],
    Documents: [
      { view: 'documents', id: 'ocr', label: 'OCR & redaction', keywords: 'pdf read text redact' },
      { view: 'documents', id: 'metadata', label: 'Inspect metadata', keywords: 'exif checksum hash' },
      { view: 'documents', id: 'privacy', label: 'Batch privacy', keywords: 'remove strip clean metadata' },
    ],
    Library: [
      { view: 'models', label: 'Models & storage', keywords: 'download manage cache' },
      { view: 'history', label: 'History', keywords: 'saved transcripts' },
      { view: 'settings', label: 'Settings', keywords: 'verification benchmark device receipt' },
    ],
  };
}

export function setupDirectory(open: (view: Destination, id?: string) => void, home: () => void) {
  const root = new URL(document.baseURI).pathname;
  const search = document.querySelector<HTMLInputElement>('#tool-search')!;
  const directory = document.querySelector<HTMLElement>('#tool-directory')!;
  const filters = document.querySelector<HTMLElement>('#tool-filters')!;
  const empty = document.querySelector<HTMLElement>('#tool-empty')!;
  const key = 'localscribe.favorites';
  const favorites = new Set<string>();
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '[]');
    if (Array.isArray(saved)) saved.forEach(id => favorites.add(id));
  } catch { /* Session-only favorites when storage is unavailable. */ }

  let filter = 'All';
  const categories: Partial<Record<Destination, string>> = {
    transcribe: 'Audio', tts: 'Audio', record: 'Video', video: 'Video', vision: 'Images',
  };
  const groups = Object.entries(catalog()).map(([name, tools]) => {
    const section = document.createElement('section');
    section.dataset.group = name;
    const heading = document.createElement('h2');
    heading.textContent = name;
    section.append(heading);
    directory.append(section);
    const entries = tools.map(tool => {
      const id = tool.id ? tool.view + '/' + tool.id : tool.view;
      const card = document.createElement('div');
      card.className = 'directory-card';
      card.dataset.target = tool.view;
      const run = document.createElement('a');
      const destination = pageFor(tool.view, tool.id);
      const updateLink = () => { run.href = pagePath(destination, root, location.search); };
      updateLink();
      run.className = 'directory-open';
      const icon = document.createElement('span');
      icon.className = 'directory-icon';
      icon.innerHTML = tool.icon || document.querySelector(`#sidebar [data-view-link="${tool.view}"] svg`)!.outerHTML;
      const copy = document.createElement('span');
      copy.textContent = tool.label;
      if (tool.hint) {
        const hint = document.createElement('small');
        hint.textContent = tool.hint;
        copy.append(hint);
      }
      run.append(icon, copy);
      run.onclick = event => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        search.blur();
        open(tool.view, tool.id);
        document.getElementById('main')?.focus({ preventScroll: true });
      };
      const save = document.createElement('button');
      save.className = 'directory-star';
      save.innerHTML = star;
      const labelFavorite = () => save.setAttribute('aria-label', translateUi('Favorite') + ' ' + translateUi(tool.label));
      labelFavorite();
      save.setAttribute('aria-pressed', String(favorites.has(id)));
      save.onclick = () => {
        if (favorites.has(id)) favorites.delete(id);
        else favorites.add(id);
        save.setAttribute('aria-pressed', String(favorites.has(id)));
        try { localStorage.setItem(key, JSON.stringify([...favorites])); } catch { /* Session only. */ }
        update();
      };
      card.append(run, save);
      section.append(card);
      const category = categories[tool.view] || name;
      const terms = [category, tool.label, tool.hint, tool.keywords, tool.id, tool.view].join(' ').toLowerCase();
      return { card, id, category, terms, copy, labelFavorite, updateLink };
    });
    return { section, entries };
  });

  for (const name of ['All', 'Audio', 'Video', 'Images', 'Documents', 'Library', 'Favorites']) {
    const button = document.createElement('button');
    button.dataset.filter = name;
    if (name === 'Favorites') button.innerHTML = star;
    button.append(name);
    button.onclick = () => { filter = name; update(); };
    filters.append(button);
  }

  function update() {
    const words = search.value.toLowerCase().trim().split(/\s+/);
    for (const button of filters.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
    }
    let total = 0;
    for (const { section, entries } of groups) {
      const before = total;
      for (const { card, id, category, terms, copy } of entries) {
        const matches = filter === 'All' || filter === category ||
          (filter === 'Favorites' && favorites.has(id)) ||
          (id === 'converter' && ['Audio', 'Video', 'Images', 'Documents'].includes(filter));
        const localized = copy.textContent?.toLowerCase() ?? '';
        card.hidden = !matches || !words.every(word => terms.includes(word) || localized.includes(word));
        if (!card.hidden) total++;
      }
      section.hidden = total === before;
    }
    empty.hidden = total > 0;
    empty.textContent = filter === 'Favorites' && !favorites.size ? 'Star a tool to save it here.' : 'No matching tools';
  }
  window.addEventListener(QUICK_LOCALE_EVENT, () => {
    for (const group of groups) for (const entry of group.entries) {
      entry.labelFavorite();
      entry.updateLink();
    }
    update();
  });
  search.oninput = update;
  search.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) directory.querySelector<HTMLAnchorElement>('.directory-card:not([hidden]) .directory-open')?.click();
  };
  document.addEventListener('keydown', event => {
    if (event.key !== '/' || event.ctrlKey || event.altKey || event.metaKey || document.querySelector('dialog[open]') ||
        (event.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return;
    event.preventDefault();
    home();
    filter = 'All';
    update();
    search.focus();
    search.select();
  });
  update();
}
