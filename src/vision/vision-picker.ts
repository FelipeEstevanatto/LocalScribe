import { translateUi } from '../app/i18n.ts';
import { VISION_TASKS, getVisionTask, type VisionTaskId, type VisionModelOption } from './vision.ts';

const groups: Record<VisionTaskId, [string, string]> = {
  'background-removal': ['edit', 'cutout transparent erase remove hair portrait'],
  'select-object': ['edit', 'mask cutout click foreground'],
  'image-segmentation': ['edit', 'clothes clothing mask scene categories'],
  'depth-estimation': ['analyze', 'distance depth map'],
  'object-detection': ['analyze', 'find objects bounding boxes'],
  'image-classification': ['analyze', 'recognition identify labels'],
  'describe-scene': ['analyze', 'objects attributes relationships'],
  'image-to-text': ['text', 'caption description alt text'],
  'ocr': ['text', 'scan screenshot document extract words'],
  'ocr-vl': ['text', 'document column scan paragraph'],
  'page-layout': ['text', 'document headings tables figures regions'],
};

const normalize = (s: string) => s.toLowerCase().normalize('NFD').replace(/[^\p{L}\p{N}]/gu, '');
const terms = (s: string) => s.trim().split(/\s+/).map(normalize).filter(Boolean);
const matches = (words: string[], text: string) => words.every(word => normalize(text).includes(word));

function taskText(id: VisionTaskId) {
  const task = getVisionTask(id);
  return [id, task.short, task.title, task.description, translateUi(task.short), translateUi(task.description), groups[id][1]].join(' ');
}

function nameMatches(words: string[], model: VisionModelOption) {
  return matches(words, model.label + ' ' + model.id);
}

function searchByName(words: string[]) {
  return words.length > 0 && VISION_TASKS.some(task => task.models.some(model => nameMatches(words, model)));
}

function modelText(model: VisionModelOption) {
  return [model.label, model.id, model.note, translateUi(model.note)].join(' ');
}

export function setupVisionPicker(
  root: HTMLElement,
  choose: (id: VisionTaskId, model?: string) => void,
  describe: (task: VisionTaskId, model: VisionModelOption) => string,
) {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => root.querySelector<T>('#vision-' + id)!;
  const browse = get<HTMLButtonElement>('browse');
  const library = get('library');
  const search = get<HTMLInputElement>('search');
  const grid = get('task-grid');
  const filters = Array.from(get('groups').querySelectorAll('button'));
  const dialog = get<HTMLDialogElement>('model-dialog');
  const modelSearch = get<HTMLInputElement>('model-search');
  const modelList = get('model-options');
  const selected = get<HTMLSelectElement>('model');
  const current = get<HTMLButtonElement>('current-models');
  const all = get<HTMLButtonElement>('all-models');
  let active: VisionTaskId = 'background-removal';
  let group = 'all';

  function filter() {
    let count = 0;
    const words = terms(search.value);
    const byName = searchByName(words);
    for (const button of filters) button.setAttribute('aria-pressed', String(button.dataset.group === group));
    for (const button of grid.querySelectorAll('button')) {
      const id = button.dataset.visionTask as VisionTaskId;
      const task = getVisionTask(id);
      const text = taskText(id);
      const byTask = !byName && matches(words, text);
      const models = byTask ? [] : task.models.filter(model =>
        byName ? nameMatches(words, model) : matches(words, text + ' ' + modelText(model)));
      button.hidden = (group !== 'all' && group !== groups[id][0]) || (!byTask && !models.length);
      const match = models.length === 1 ? models[0] : undefined;
      button.dataset.match = match?.id ?? '';
      button.querySelector('small')!.textContent = match?.label ?? (models.length > 1 ? models.map(m => m.label).join(' · ') : '');
      if (!button.hidden) count++;
    }
    get('empty').hidden = count > 0;
  }

  function resetFilters() {
    search.value = '';
    group = 'all';
    filter();
  }

  function expand(open: boolean) {
    library.hidden = !open;
    browse.setAttribute('aria-expanded', String(open));
    if (open) resetFilters();
  }

  get('count').textContent = String(VISION_TASKS.length);
  for (const id of Object.keys(groups) as VisionTaskId[]) {
    const task = getVisionTask(id);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'vision-task';
    button.dataset.visionTask = id;
    const preview = id === 'ocr-vl' || id === 'page-layout' ? 'ocr' : id;
    button.innerHTML = `<img class="vision-task-preview" src="${import.meta.env.BASE_URL}vision-previews/${preview}.webp" width="48" height="48" alt="" decoding="async" draggable="false" />
      <span><span class="vision-task-title"></span><small data-no-i18n></small></span>`;
    button.querySelector('.vision-task-title')!.textContent = task.short;
    button.title = task.description;
    button.onclick = () => {
      choose(id, button.dataset.match || undefined);
      expand(false);
      browse.focus({ preventScroll: true });
      root.scrollIntoView({ block: 'start' });
    };
    grid.append(button);
  }

  browse.onclick = () => {
    expand(library.hidden);
    if (!library.hidden) search.focus();
  };
  get('empty').querySelector('button')!.onclick = () => { resetFilters(); search.focus(); };
  for (const button of filters) button.onclick = () => { group = button.dataset.group!; filter(); };
  search.oninput = filter;
  search.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      grid.querySelector<HTMLButtonElement>('button:not([hidden])')?.click();
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (search.value) resetFilters();
      else { expand(false); browse.focus(); }
    }
  };

  function listModels(showAll: boolean) {
    const words = terms(modelSearch.value);
    const byName = searchByName(words);
    current.setAttribute('aria-pressed', String(!showAll));
    all.setAttribute('aria-pressed', String(showAll));
    modelList.replaceChildren();
    const task = getVisionTask(active);
    for (const entry of [task, ...VISION_TASKS.filter(other => showAll && other.id !== active)]) {
      const models = entry.models.filter(model => byName ? nameMatches(words, model) : matches(words, taskText(entry.id) + ' ' + modelText(model)));
      if (!models.length) continue;
      if (showAll) {
        const heading = document.createElement('h4');
        heading.textContent = entry.short;
        modelList.append(heading);
      }
      for (const model of models) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.model = model.id;
        button.setAttribute('aria-pressed', String(entry.id === active && selected.value === model.id));
        button.innerHTML = '<strong data-no-i18n></strong><span class="vision-build"></span><span class="vision-note"></span>';
        button.querySelector('strong')!.textContent = model.label;
        button.querySelector('.vision-build')!.textContent = describe(entry.id, model);
        button.querySelector('.vision-note')!.textContent = model.note;
        if (entry.defaultModel === model.id) {
          const badge = document.createElement('small');
          badge.textContent = translateUi('Recommended');
          button.querySelector('strong')!.append(badge);
        }
        button.onclick = () => {
          dialog.close();
          choose(entry.id, model.id);
          expand(false);
        };
        modelList.append(button);
      }
    }
    if (!modelList.childElementCount) modelList.textContent = translateUi('No matching models');
    modelList.scrollTop = 0;
  }

  get('picker-toggle').onclick = () => {
    current.textContent = translateUi(getVisionTask(active).short);
    modelSearch.value = '';
    listModels(false);
    dialog.showModal();
  };
  get('picker-close').onclick = () => dialog.close();
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  current.onclick = () => { modelSearch.value = ''; listModels(false); };
  all.onclick = () => { modelSearch.value = ''; listModels(true); };
  modelSearch.oninput = () => listModels(true);
  modelSearch.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    modelList.querySelector('button')?.click();
  };
  return {
    expand,
    resetFilters,
    update(id: VisionTaskId, busy: boolean) {
      active = id;
      for (const button of grid.querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button.dataset.visionTask === id));
        button.disabled = busy;
      }
      get<HTMLButtonElement>('picker-toggle').disabled = busy;
      get<HTMLButtonElement>('reset').disabled = busy;
    },
  };
}
