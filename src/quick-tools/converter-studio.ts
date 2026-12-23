/**
 * Universal File Converter Studio (VERT feature implementation).
 *
 * Provides batch conversion, format selection,
 * customized format settings (video/audio/image/document), real-time progress,
 * and ZIP exports — running 100% client-side in the browser.
 */

import {
  type ConverterSettings,
  defaultSettings,
  detectFileFormat,
  type FileCategory,
  FORMAT_REGISTRY,
  type FormatMeta,
  getAvailableTargetFormats,
  getDefaultTargetFormat,
} from './converter-catalog.ts';
import { convertFile } from './converter-engine.ts';
import { videoOptions } from './converter-media.ts';
import { translateUi } from '../app/i18n.ts';
import { formatBytes } from '../asr/audio.ts';
import { createZip } from '../app/zip.ts';

export interface ConverterStudioOptions {
  onConverted?: (item: QueueItem, settings: ConverterSettings[keyof ConverterSettings] | undefined) => void;
  trackJob?: import('../app/jobs.ts').TrackJob;
  download: (blob: Blob, name: string) => void;
  open: (file: File, studio: 'vision' | 'video' | 'audio' | 'documents') => void;
}

export interface QueueItem {
  id: string;
  file: File;
  sourceCategory: FileCategory;
  sourceExt: string;
  targetExt: string;
  settings: ConverterSettings;
  status: 'idle' | 'converting' | 'done' | 'error';
  progress: number;
  stage: string;
  error?: string;
  resultBlob?: Blob;
  resultName?: string;
  resultSize?: number;
  abortController?: AbortController;
}

let nextId = 0;

export function setupConverterStudio(root: HTMLElement, options: ConverterStudioOptions) {
  // Elements
  const dropZone = root.querySelector<HTMLElement>('#converter-drop-zone')!;
  const fileInput = root.querySelector<HTMLInputElement>('#converter-file-input')!;
  const browseBtn = root.querySelector<HTMLButtonElement>('#converter-browse-btn')!;
  const queueSection = root.querySelector<HTMLElement>('#converter-queue-section')!;
  const queueList = root.querySelector<HTMLElement>('#converter-queue-list')!;
  const queueCount = root.querySelector<HTMLElement>('#converter-queue-count')!;
  const convertAllBtn = root.querySelector<HTMLButtonElement>('#converter-convert-all')!;
  const cancelAllBtn = root.querySelector<HTMLButtonElement>('#converter-cancel-all')!;
  const downloadZipBtn = root.querySelector<HTMLButtonElement>('#converter-download-zip')!;
  const clearAllBtn = root.querySelector<HTMLButtonElement>('#converter-clear-all')!;
  const batchTargetBtn = root.querySelector<HTMLButtonElement>('#converter-batch-target-btn')!;
  const batchTargetLabel = root.querySelector<HTMLElement>('#converter-batch-target-label')!;

  // Modals
  const formatModal = root.querySelector<HTMLDialogElement>('#converter-format-modal')!;
  const formatModalClose = root.querySelector<HTMLButtonElement>('#converter-format-close')!;
  const formatSearch = root.querySelector<HTMLInputElement>('#converter-format-search')!;
  const formatTabs = root.querySelector<HTMLElement>('#converter-format-tabs')!;
  const formatGrid = root.querySelector<HTMLElement>('#converter-format-grid')!;

  const settingsModal = root.querySelector<HTMLDialogElement>('#converter-settings-modal')!;
  const settingsModalClose = root.querySelector<HTMLButtonElement>('#converter-settings-close')!;
  const settingsForm = root.querySelector<HTMLFormElement>('#converter-settings-form')!;
  const settingsTitle = root.querySelector<HTMLElement>('#converter-settings-title')!;
  const settingsVideoGroup = root.querySelector<HTMLElement>('#converter-settings-video-group')!;
  const settingsAudioGroup = root.querySelector<HTMLElement>('#converter-settings-audio-group')!;
  const settingsImageGroup = root.querySelector<HTMLElement>('#converter-settings-image-group')!;
  const settingsDocumentGroup = root.querySelector<HTMLElement>('#converter-settings-document-group')!;
  const pageMode = root.querySelector<HTMLSelectElement>('#conv-d-pages')!;
  const pageRange = root.querySelector<HTMLInputElement>('#conv-d-range')!;

  // State
  let queue: QueueItem[] = [];
  let batch: AbortController | null = null;
  const active = new Set<QueueItem>();
  const isConverting = () => batch !== null || active.size > 0;
  type SavePicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
  const savePicker = () => (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  let activeFormatPickerItemId: string | null = null; // null means batch target
  const preselect = root.querySelector<HTMLButtonElement>('#converter-default')!;
  const resetTarget = root.querySelector<HTMLButtonElement>('#converter-auto')!;
  const feedback = root.querySelector<HTMLElement>('#converter-feedback')!;
  const batchSettings = root.querySelector<HTMLButtonElement>('#converter-batch-settings')!;
  const groupSelect = root.querySelector<HTMLSelectElement>('#converter-settings-group')!;
  let settingsItems: QueueItem[] = [];
  let preferredTarget = '';
  let choices = new Map<FormatMeta, number>();
  const labelFor = (id: string) => FORMAT_REGISTRY[id]?.label ?? id.toUpperCase();
  const targets = (item: QueueItem) => getAvailableTargetFormats(item.sourceCategory, item.sourceExt);
  function setPreferred(id: string) {
    preferredTarget = id;
    preselect.querySelector('span')!.textContent = id ? labelFor(id) : 'Automatic';
    resetTarget.hidden = !id;
  }
  preselect.onclick = () => openFormatPicker(null);
  resetTarget.onclick = () => setPreferred('');
  let activeFormatTab: 'all' | FileCategory = 'all';

  // ---------------------------------------------------------------------------
  // Queue Management
  // ---------------------------------------------------------------------------

  function addFiles(files: FileList | File[]) {
    if (!files || files.length === 0) return;

    let matched = 0;
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const detected = detectFileFormat(file);
      const compatible = preferredTarget && getAvailableTargetFormats(detected.category, detected.ext).some(f => f.id === preferredTarget);
      if (compatible) matched++;
      const targetExt = compatible ? preferredTarget : getDefaultTargetFormat(detected.category, detected.ext);

      queue.push({
        id: `item-${++nextId}`,
        file,
        sourceCategory: detected.category,
        sourceExt: detected.ext,
        targetExt,
        settings: defaultSettings(),
        status: targetExt ? 'idle' : 'error',
        progress: 0,
        stage: 'Ready',
        error: targetExt ? undefined : 'Unsupported input format.',
      });
    }

    feedback.textContent = preferredTarget && matched !== files.length
      ? labelFor(preferredTarget) + ' · ' + matched + '/' + files.length + ' · ' + translateUi('Other files use defaults.') : '';
    render();
  }

  function removeItem(id: string) {
    const item = queue.find((q) => q.id === id);
    if (item?.status === 'converting') {
      item.abortController?.abort();
    }
    feedback.textContent = '';
    queue = queue.filter((q) => q.id !== id);
    render();
  }

  function clearQueue() {
    for (const item of queue) {
      if (item.status === 'converting') {
        item.abortController?.abort();
      }
    }
    queue = [];
    render();
  }

  // ---------------------------------------------------------------------------
  // Conversion Lifecycle
  // ---------------------------------------------------------------------------

  let batchJob: import('../app/jobs.ts').JobHandle | undefined;
  let batchTotal = 0;
  let batchDone = 0;

  async function convertSingleItem(item: QueueItem, inBatch = false, disk?: FileSystemFileHandle) {
    if (!item.targetExt || !queue.includes(item) || (!inBatch && (active.size || batch))) return;
    active.add(item);

    item.status = 'converting';
    item.progress = 5;
    item.stage = 'Initializing';
    item.error = undefined;
    item.abortController = new AbortController();
    const job = inBatch ? batchJob : options.trackJob?.('Converting');
    const controller = item.abortController;
    if (!inBatch) job?.onCancel(() => controller.abort());
    const target = item.targetExt.toUpperCase();
    job?.context(item.file.name, target);
    renderItem(item);

    try {
      const result = await convertFile(
        item.file,
        item.targetExt,
        item.settings,
        item.abortController.signal,
        (p) => {
          item.progress = Math.round(p.ratio * 100);
          item.stage = p.stage;
          if (inBatch) job?.context(item.file.name, target);
          const completed = inBatch ? batchDone + Array.from(active).reduce((sum, row) => sum + row.progress / 100, 0) : 0;
          job?.update(inBatch ? completed / batchTotal : p.ratio, p.stage);
          renderItem(item);
        },
        disk,
      );

      item.abortController.signal.throwIfAborted();
      item.status = 'done';
      item.progress = 100;
      item.stage = 'Completed';
      item.resultBlob = result.blob;
      item.resultName = result.name;
      item.resultSize = result.blob.size;
      const category = FORMAT_REGISTRY[item.targetExt]?.category ?? item.sourceCategory;
      const section = category === 'audio' ? item.settings.audio : category === 'video' ? item.settings.video
        : item.sourceExt === 'pdf' ? item.settings.document : category === 'image' ? item.settings.image : undefined;
      options.onConverted?.(item, section);
    } catch (err) {
      if (item.abortController?.signal.aborted) {
        item.status = 'idle';
        item.progress = 0;
        item.stage = 'Cancelled';
      } else {
        item.status = 'error';
        item.progress = 0;
        item.stage = 'Failed';
        item.error = err instanceof Error ? err.message : 'Conversion failed';
      }
    } finally {
      if (inBatch) batchDone++;
      else job?.finish(item.error ?? item.stage, item.status === 'done');
      item.abortController = undefined;
      active.delete(item);
      renderItem(item);
      updateActionButtons();
    }
  }

  /** Conversions that are a browser image decode and canvas encode only. */
  function canvasImageJob(item: QueueItem): boolean {
    const { category, ext } = detectFileFormat(item.file);
    return category === 'image' && ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'].includes(ext)
      && ['png', 'jpg', 'jpeg', 'webp'].includes(item.targetExt ?? '');
  }

  async function convertAll() {
    if (isConverting()) return;
    const pending = queue.filter(item => item.targetExt && (item.status === 'idle' || item.status === 'error'));
    if (!pending.length) return;

    const controller = new AbortController();
    batch = controller;
    batchTotal = pending.length;
    batchDone = 0;
    batchJob = options.trackJob?.('Converting ' + batchTotal + (batchTotal === 1 ? ' file' : ' files'));
    batchJob?.onCancel(cancelAll);
    updateActionButtons();
    try {
      // Image to PNG, JPG or WebP is a browser decode and a canvas encode,
      // both mostly off the page thread, so several run at once (one at a
      // time: 174 ms per 1 MP file). Everything else (FFmpeg, AVIF,
      // documents) stays one at a time after them.
      const parallel = pending.filter(canvasImageJob);
      const serial = pending.filter((item) => !canvasImageJob(item));
      const lanes = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 2));
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(lanes, parallel.length) }, async () => {
        while (next < parallel.length && !controller.signal.aborted) await convertSingleItem(parallel[next++], true);
      }));
      for (const item of serial) {
        if (controller.signal.aborted) break;
        await convertSingleItem(item, true);
      }
    } finally {
      const done = pending.filter(item => item.status === 'done').length;
      batchJob?.finish((controller.signal.aborted ? 'Cancelled. ' : '') + done + ' of ' + batchTotal + ' converted.', done === batchTotal);
      batchJob = undefined;
      batch = null;
      updateActionButtons();
    }
  }

  function cancelAll() {
    batch?.abort();
    for (const item of active) item.abortController?.abort();
  }

  // ---------------------------------------------------------------------------
  // Export & Download
  // ---------------------------------------------------------------------------

  function downloadItem(id: string) {
    const item = queue.find((q) => q.id === id);
    if (item?.resultBlob && item.resultName) {
      options.download(item.resultBlob, item.resultName);
    }
  }

  async function downloadAllZip() {
    const doneItems = queue.filter((q) => q.status === 'done' && q.resultBlob && q.resultName);
    if (doneItems.length === 0) return;

    if (doneItems.length === 1) {
      downloadItem(doneItems[0].id);
      return;
    }

    downloadZipBtn.disabled = true;
    downloadZipBtn.textContent = 'Packaging ZIP...';
    const job = options.trackJob?.('Packaging ZIP');
    const controller = new AbortController();
    job?.context(doneItems[0].resultName ?? '', doneItems.length + ' files');
    job?.onCancel(() => controller.abort());

    try {
      const files = doneItems.map((q) => ({ name: q.resultName!, blob: q.resultBlob! }));
      const zipBlob = await createZip(files, new Date(), controller.signal);
      controller.signal.throwIfAborted();
      options.download(zipBlob, `converted-files-${Date.now()}.zip`);
      job?.finish('ZIP ready.');
    } catch (error) {
      job?.finish(controller.signal.aborted ? 'Cancelled.' : 'ZIP failed.', false);
      if (!controller.signal.aborted) throw error;
    } finally {
      downloadZipBtn.disabled = false;
      downloadZipBtn.textContent = 'Download All (ZIP)';
    }
  }

  function handoffItem(id: string, studio: 'vision' | 'video' | 'audio' | 'documents') {
    const item = queue.find((q) => q.id === id);
    if (!item?.resultBlob || !item.resultName || item.resultBlob.type === 'application/zip') return;
    const file = new File([item.resultBlob], item.resultName, { type: item.resultBlob.type });
    options.open(file, studio);
  }

  // ---------------------------------------------------------------------------
  // Format Picker Dialog
  // ---------------------------------------------------------------------------

  function openFormatPicker(itemId: string | null) {
    activeFormatPickerItemId = itemId;
    const items = itemId ? queue.filter(item => item.id === itemId) : queue;
    choices = new Map();
    const sources = items.length ? items : Object.values(FORMAT_REGISTRY).map(f => ({ sourceCategory: f.category, sourceExt: f.id }));
    for (const source of sources) {
      for (const format of getAvailableTargetFormats(source.sourceCategory, source.sourceExt)) {
        choices.set(format, (choices.get(format) ?? 0) + 1);
      }
    }
    root.querySelector('#converter-format-scope')!.textContent = itemId ? items[0].file.name
      : queue.length ? translateUi('Compatible files per format') : 'For compatible files';
    formatSearch.value = '';
    activeFormatTab = 'all';
    renderFormatGrid();
    formatModal.showModal();
    formatSearch.focus();
  }

  function closeFormatPicker() {
    formatModal.close();
    activeFormatPickerItemId = null;
  }

  function renderFormatGrid() {
    formatGrid.replaceChildren();
    const query = formatSearch.value.trim().toLowerCase().replace(/^\./, '');
    const all = [...choices.keys()];
    for (const tab of formatTabs.querySelectorAll<HTMLButtonElement>('button')) {
      tab.hidden = tab.dataset.tab !== 'all' && !all.some(f => f.category === tab.dataset.tab);
      tab.setAttribute('aria-pressed', String(tab.dataset.tab === activeFormatTab));
    }
    const formats = all.filter(f => activeFormatTab === 'all' || f.category === activeFormatTab)
      .filter(f => query.split(/\s+/).every(word =>
        [f.label, f.ext, f.id, f.category, f.description, f.mime].join(' ').toLowerCase().includes(word)));
    const common = ['mp4', 'mp3', 'jpg', 'png', 'webp', 'pdf', 'wav', 'webm'];
    const rank = (f: FormatMeta) => common.includes(f.id) ? common.indexOf(f.id) : common.length;
    const score = (f: FormatMeta) => query && f.id === query ? 3 : query && f.id.startsWith(query) ? 2 : f.popular ? 1 : 0;
    formats.sort((a, b) => score(b) - score(a) || choices.get(b)! - choices.get(a)! || rank(a) - rank(b) || a.label.localeCompare(b.label));
    const current = activeFormatPickerItemId ? queue.find(item => item.id === activeFormatPickerItemId)?.targetExt
      : queue.length ? (queue.every(i => i.targetExt === queue[0].targetExt) ? queue[0].targetExt : '') : preferredTarget;
    if (!formats.length) {
      formatGrid.innerHTML = '<p>No formats match your search.</p>';
    }
    let previous = '';
    for (const f of formats) {
      const heading = query ? '' : f.popular ? 'Popular' : 'More formats';
      if (heading !== previous) {
        const h = document.createElement('h4');
        h.textContent = heading;
        formatGrid.append(h);
        previous = heading;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.format = f.id;
      button.dataset.kind = f.category;
      button.setAttribute('aria-pressed', String(f.id === current));
      const count = !activeFormatPickerItemId && queue.length > 1 ? choices.get(f) + '/' + queue.length : '';
      button.innerHTML = `<strong>${f.label}</strong><small>${f.category} ${count}</small><span>${f.description}</span>`;
      button.onclick = () => {
        selectTargetFormat(f.id);
        closeFormatPicker();
      };
      formatGrid.append(button);
    }
    formatGrid.scrollTop = 0;
  }

  function invalidate(item: QueueItem) {
    Object.assign(item, { status: 'idle', progress: 0, stage: 'Ready', error: undefined,
      resultBlob: undefined, resultSize: undefined, resultName: undefined });
  }

  function selectTargetFormat(formatId: string) {
    if (!activeFormatPickerItemId) setPreferred(formatId);
    let count = 0;
    for (const item of queue) {
      if (activeFormatPickerItemId && item.id !== activeFormatPickerItemId) continue;
      if (item.status === 'converting' || !targets(item).some(f => f.id === formatId)) continue;
      count++;
      if (item.targetExt === formatId) continue;
      item.targetExt = formatId;
      const kind = FORMAT_REGISTRY[formatId].category;
      if (kind === 'video') {
        const limits = videoOptions(formatId);
        if (!limits.codecs.includes(item.settings.video.codec)) item.settings.video.codec = 'auto';
        if (!limits.audio.includes(item.settings.video.audioStream)) item.settings.video.audioStream = 'keep';
      }
      if (kind === 'audio') {
        const rates = fixedRates[formatId];
        if (rates && !rates.includes(item.settings.audio.sampleRate)) item.settings.audio.sampleRate = 'source';
        if (formatId === 'amr') item.settings.audio.channels = 'source';
      }
      invalidate(item);
    }
    feedback.textContent = !activeFormatPickerItemId && count < queue.length
      ? labelFor(formatId) + ' · ' + count + '/' + queue.length + ' · ' + translateUi('Other files unchanged.') : '';
    render();
  }

  const fixedRates: Record<string, string[]> = { amr: [], opus: ['48000'], weba: ['48000'], wma: ['44100'], ac3: ['48000', '44100'] };

  function settingsKind(item: QueueItem): keyof ConverterSettings | undefined {
    if (!item.targetExt || item.targetExt === 'gifv') return;
    if (item.sourceCategory === 'document') return item.sourceExt === 'pdf' ? 'document' : undefined;
    return item.sourceCategory === 'image' ? 'image' : FORMAT_REGISTRY[item.targetExt]?.category;
  }

  const groupKey = (item: QueueItem) => settingsKind(item) + '-' + item.targetExt;
  // Drafts belong to this dialog only. Keep separate output groups editable
  // until Apply, without copying a file's unrelated overrides to its peers.
  const drafts = new Map<string, { settings: ConverterSettings; changed: Set<string>; items: QueueItem[] }>();
  let dirty = false;
  let resetGroup = false;
  const fieldKeys: Record<string, string> = {
    'v-res': 'resolution', 'v-crf': 'crf', 'v-audio': 'audioStream', 'v-abitrate': 'audioBitrate',
    'a-samplerate': 'sampleRate', 'i-resize': 'resizeMode', 'i-aspect': 'keepAspectRatio',
    'i-scale': 'scalePercent', 'i-bg': 'backgroundColor', width: 'customWidth', height: 'customHeight',
    'd-pages': 'pageSelection', 'd-range': 'pageRange',
  };
  const touched = new Set<string>();
  settingsForm.addEventListener('input', event => {
    const id = (event.target as HTMLElement).id.slice(5);
    touched.add(fieldKeys[id] ?? id.slice(2));
    dirty = true;
  });
  settingsForm.addEventListener('change', () => { dirty = true; });

  function openSettings(itemId?: string) {
    const eligible = queue.filter(item => settingsKind(item) && (!itemId || item.id === itemId));
    if (!eligible.length || isConverting()) return;
    drafts.clear();
    dirty = resetGroup = false;
    settingsItems = [];
    groupSelect.replaceChildren();
    for (const key of new Set(eligible.map(groupKey))) {
      const group = eligible.filter(i => groupKey(i) === key);
      const first = group[0];
      const source = first.sourceExt === 'pdf' ? 'PDF → ' : first.sourceCategory === 'image' ? 'Image → ' : '';
      groupSelect.add(new Option(source + labelFor(first.targetExt) + ' · ' + group.length, key));
    }
    root.querySelector<HTMLElement>('#converter-settings-hint')!.hidden = !!itemId;
    groupSelect.hidden = groupSelect.options.length < 2;
    groupSelect.onchange = () => {
      if (dirty && !settingsForm.reportValidity()) {
        groupSelect.value = groupKey(settingsItems[0]);
        return;
      }
      if (dirty) stageSettings();
      touched.clear();
      resetGroup = false;
      settingsItems = eligible.filter(i => groupKey(i) === groupSelect.value);
      const item = settingsItems[0];
      settingsTitle.textContent = translateUi(itemId ? 'Conversion Settings' : 'Batch settings') + ' · ' + labelFor(item.targetExt);
      root.querySelector('#converter-settings-scope')!.textContent = itemId ? item.file.name
        : translateUi('Compatible files per format') + ' · ' + settingsItems.length + '/' + queue.length;
      const draft = drafts.get(groupSelect.value);
      showSettings(draft ? { ...item, settings: draft.settings } : item);
      settingsForm.scrollTop = 0;
    };
    groupSelect.dispatchEvent(new Event('change'));
    settingsModal.showModal();
  }

  const widthInput = root.querySelector<HTMLInputElement>('#conv-width')!;
  const heightInput = root.querySelector<HTMLInputElement>('#conv-height')!;
  const resize = root.querySelector<HTMLSelectElement>('#conv-i-resize')!;
  function updateDimensions() {
    const custom = resize.value === 'custom' && !settingsImageGroup.classList.contains('hidden');
    root.querySelector<HTMLElement>('#conv-dimensions')!.hidden = !custom;
    widthInput.disabled = heightInput.disabled = !custom;
    root.querySelector('#conv-i-aspect')!.closest('label')!.hidden = !custom;
    root.querySelector('#conv-i-scale')!.closest<HTMLElement>('.field')!.hidden = resize.value !== 'percent';
  }

  function showSettings(item: QueueItem) {
    const category = FORMAT_REGISTRY[item.targetExt].category;
    // Hide all groups first
    settingsVideoGroup.classList.add('hidden');
    settingsAudioGroup.classList.add('hidden');
    settingsImageGroup.classList.add('hidden');
    settingsDocumentGroup.classList.add('hidden');
    pageRange.disabled = true;

    if (category === 'video' && item.targetExt !== 'gifv') {
      settingsVideoGroup.classList.remove('hidden');
      populateVideoSettings(item.settings);
      const available = videoOptions(item.targetExt);
      restrictOptions('conv-v-codec', available.codecs, 'auto');
      restrictOptions('conv-v-audio', available.audio, 'keep');
      updateVideoSettings();
    } else if (category === 'audio') {
      // Audio or video-to-audio extraction
      settingsAudioGroup.classList.remove('hidden');
      populateAudioSettings(item.settings);
      const fixedRate = fixedRates[item.targetExt];
      restrictOptions('conv-a-samplerate', fixedRate ? ['source', ...fixedRate] : null, 'source');
      restrictOptions('conv-a-channels', item.targetExt === 'amr' ? ['source', 'mono'] : null, 'source');
    } else if (item.sourceExt === 'pdf') {
      settingsDocumentGroup.classList.remove('hidden');
      populateDocumentSettings(item.settings);
      const raster = category === 'image';
      root.querySelector('#conv-d-dpi')?.closest('.field')?.classList.toggle('hidden', !raster);
    } else if (category === 'image' || item.sourceCategory === 'image') {
      settingsImageGroup.classList.remove('hidden');
      populateImageSettings(item.settings);
    } else {
      return;
    }

    updateDimensions();
    const fixedBitrate = ['wav', 'flac', 'aiff', 'amr', 'caf'];
    root.querySelector('#conv-a-bitrate')!.closest<HTMLElement>('.field')!.hidden = fixedBitrate.includes(item.targetExt);
    root.querySelector('#conv-i-quality')!.closest<HTMLElement>('.field')!.hidden = !['jpg','jpeg','webp','avif'].includes(item.targetExt);
    root.querySelector('#conv-i-bg')!.closest<HTMLElement>('.field')!.hidden = !['jpg','jpeg','bmp'].includes(item.targetExt);
  }

  function restrictOptions(id: string, values: readonly string[] | null, fallback: string) {
    const select = root.querySelector<HTMLSelectElement>('#' + id)!;
    for (const option of select.options) option.disabled = !!values && !values.includes(option.value);
    if (select.selectedOptions[0]?.disabled) select.value = fallback;
  }

  function closeSettings() {
    settingsModal.close();
  }

  function populateVideoSettings(s: ConverterSettings) {
    (root.querySelector('#conv-v-res') as HTMLSelectElement).value = s.video.resolution;
    (root.querySelector('#conv-v-codec') as HTMLSelectElement).value = s.video.codec;
    (root.querySelector('#conv-v-fps') as HTMLSelectElement).value = s.video.fps;
    (root.querySelector('#conv-v-crf') as HTMLInputElement).value = String(s.video.crf);
    (root.querySelector('#conv-v-crf-val') as HTMLElement).textContent = String(s.video.crf);
    (root.querySelector('#conv-v-audio') as HTMLSelectElement).value = s.video.audioStream;
    (root.querySelector('#conv-v-abitrate') as HTMLSelectElement).value = s.video.audioBitrate;
  }

  function populateAudioSettings(s: ConverterSettings) {
    (root.querySelector('#conv-a-bitrate') as HTMLSelectElement).value = s.audio.bitrate;
    (root.querySelector('#conv-a-samplerate') as HTMLSelectElement).value = s.audio.sampleRate;
    (root.querySelector('#conv-a-channels') as HTMLSelectElement).value = s.audio.channels;
    (root.querySelector('#conv-a-volume') as HTMLInputElement).value = String(s.audio.volume);
    (root.querySelector('#conv-a-volume-val') as HTMLElement).textContent = `${Math.round(s.audio.volume * 100)}%`;
  }

  function populateImageSettings(s: ConverterSettings) {
    widthInput.value = String(s.image.customWidth ?? 1920);
    heightInput.value = String(s.image.customHeight ?? 1080);
    (root.querySelector('#conv-i-quality') as HTMLInputElement).value = String(s.image.quality);
    (root.querySelector('#conv-i-quality-val') as HTMLElement).textContent = `${s.image.quality}%`;
    (root.querySelector('#conv-i-resize') as HTMLSelectElement).value = s.image.resizeMode;
    (root.querySelector('#conv-i-scale') as HTMLSelectElement).value = String(s.image.scalePercent);
    (root.querySelector('#conv-i-aspect') as HTMLInputElement).checked = s.image.keepAspectRatio;
    (root.querySelector('#conv-i-grayscale') as HTMLInputElement).checked = s.image.grayscale;
    (root.querySelector('#conv-i-bg') as HTMLSelectElement).value = s.image.backgroundColor;
    (root.querySelector('#conv-i-rotation') as HTMLSelectElement).value = String(s.image.rotation);
  }

  function populateDocumentSettings(s: ConverterSettings) {
    (root.querySelector('#conv-d-dpi') as HTMLSelectElement).value = String(s.document.dpi);
    pageMode.value = s.document.pageSelection;
    pageRange.value = s.document.pageRange ?? '';
    showPageRange();
  }

  function stageSettings() {
    const item = settingsItems[0];
    if (!item || isConverting()) return;
    const kind = settingsKind(item)!;
    const draft = structuredClone(item.settings);
    const value = <T extends string>(id: string): T => root.querySelector<HTMLSelectElement | HTMLInputElement>('#' + id)!.value as T;
    const checked = (id: string): boolean => root.querySelector<HTMLInputElement>('#' + id)!.checked;
    const { video, audio, image, document } = draft;
    if (!settingsVideoGroup.classList.contains('hidden')) {
      video.resolution = value('conv-v-res');
      video.codec = value('conv-v-codec');
      video.fps = value('conv-v-fps');
      video.crf = Number(value('conv-v-crf'));
      video.audioStream = value('conv-v-audio');
      video.audioBitrate = value('conv-v-abitrate');
      if (video.codec === 'copy') {
        video.resolution = 'source';
        video.fps = 'source';
      }
    } else if (!settingsAudioGroup.classList.contains('hidden')) {
      audio.bitrate = value('conv-a-bitrate');
      audio.sampleRate = value('conv-a-samplerate');
      audio.channels = value('conv-a-channels');
      audio.volume = Number(value('conv-a-volume'));
    } else if (!settingsImageGroup.classList.contains('hidden')) {
      image.quality = Number(value('conv-i-quality'));
      image.resizeMode = value('conv-i-resize');
      image.scalePercent = Number(value('conv-i-scale')) as typeof image.scalePercent;
      image.customWidth = image.resizeMode === 'custom' ? widthInput.valueAsNumber : undefined;
      image.customHeight = image.resizeMode === 'custom' ? heightInput.valueAsNumber : undefined;
      image.keepAspectRatio = checked('conv-i-aspect');
      image.grayscale = checked('conv-i-grayscale');
      image.backgroundColor = value('conv-i-bg');
      image.rotation = Number(value('conv-i-rotation')) as typeof image.rotation;
    } else if (!settingsDocumentGroup.classList.contains('hidden')) {
      document.dpi = Number(value('conv-d-dpi')) as typeof document.dpi;
      document.pageSelection = value('conv-d-pages');
      document.pageRange = pageRange.value || undefined;
    }

    const original = item.settings[kind];
    const changed = new Set(Object.keys(draft[kind]).filter(key => resetGroup || Reflect.get(original, key) !== Reflect.get(draft[kind], key)));
    for (const key of drafts.get(groupKey(item))?.changed ?? []) changed.add(key);
    for (const key of touched) if (Object.hasOwn(draft[kind], key)) changed.add(key);
    // Dimensions and copy-mode constraints must be applied together.
    if (kind === 'image' && ['resizeMode', 'customWidth', 'customHeight', 'scalePercent'].some(k => changed.has(k))) {
      for (const k of ['resizeMode', 'customWidth', 'customHeight', 'scalePercent', 'keepAspectRatio']) changed.add(k);
    }
    if (kind === 'video' && changed.has('codec') && video.codec === 'copy') {
      changed.add('resolution');
      changed.add('fps');
    }
    if (kind === 'document' && changed.has('pageSelection')) changed.add('pageRange');
    drafts.set(groupKey(item), { settings: draft, changed, items: settingsItems });
    dirty = false;
  }

  function saveSettings() {
    if (isConverting()) return;
    if (dirty) stageSettings();
    for (const { settings, changed, items } of drafts.values()) {
      const kind = settingsKind(items[0])!;
      for (const target of items) {
        const section = target.settings[kind];
        let modified = false;
        for (const key of changed) {
          const value = Reflect.get(settings[kind], key);
          if (Reflect.get(section, key) === value) continue;
          Reflect.set(section, key, value);
          modified = true;
        }
        if (modified) invalidate(target);
      }
    }
    feedback.textContent = '';
    render();
    closeSettings();
  }

  // ---------------------------------------------------------------------------
  // Rendering UI
  // ---------------------------------------------------------------------------

  function render() {
    const count = queue.length;
    dropZone.classList.toggle('compact', count > 0);
    root.querySelector<HTMLElement>('#converter-preselect')!.hidden = count > 0;
    if (!count) setPreferred('');
    const unique = new Set(queue.map(item => item.targetExt).filter(Boolean));
    batchTargetLabel.textContent = unique.size === 1 ? labelFor([...unique][0]) : 'Mixed';
    batchSettings.hidden = count < 2 || !queue.some(settingsKind);
    batchTargetBtn.hidden = count < 2;
    queueSection.classList.toggle('single', count === 1);
    queueCount.textContent = count ? `${count} ${count === 1 ? 'file' : 'files'}` : '';

    if (count === 0) {
      queueSection.classList.add('hidden');
      queueList.innerHTML = '';
      return;
    }

    queueSection.classList.remove('hidden');
    queueList.innerHTML = '';

    for (const item of queue) {
      const el = createItemElement(item);
      queueList.appendChild(el);
    }

    updateActionButtons();
  }

  function renderItem(item: QueueItem) {
    const existing = queueList.querySelector<HTMLElement>(`[data-queue-id="${item.id}"]`);
    if (!existing) return;

    const stage = existing.querySelector<HTMLElement>('.cv-stage');
    if (stage && item.status === 'converting') {
      stage.textContent = item.stage;
      stage.nextElementSibling!.textContent = item.progress + '%';
      existing.querySelector<HTMLElement>('.bg-gradient-to-r')!.style.width = item.progress + '%';
      return;
    }
    const updated = createItemElement(item);
    existing.replaceWith(updated);
    updateActionButtons();
  }

  function createItemElement(item: QueueItem): HTMLElement {
    const row = document.createElement('div');
    row.dataset.queueId = item.id;
    row.className = 'cv-row';
    const kind = settingsKind(item);
    const customized = kind && JSON.stringify(item.settings[kind]) !== JSON.stringify(defaultSettings()[kind]);
    const { image, audio, video, document: pages } = item.settings;
    const summary = !customized ? '' : kind === 'image'
      ? [image.resizeMode === 'custom' ? image.customWidth + '×' + image.customHeight : image.resizeMode === 'percent' ? image.scalePercent + '%' : '',
         image.rotation ? image.rotation + '°' : '', image.grayscale ? 'Grayscale' : '', image.quality !== 90 ? 'Q' + image.quality : ''].filter(Boolean).join(' · ')
      : kind === 'video' ? [video.resolution, video.codec, video.fps === 'source' ? '' : video.fps + ' fps'].filter(Boolean).join(' · ')
      : kind === 'audio' ? [audio.bitrate, audio.channels, Math.round(audio.volume * 100) + '%'].join(' · ')
      : [pages.pageSelection, pages.dpi + ' DPI'].join(' · ');

    const categoryIcons: Record<FileCategory, string> = {
      video: `<svg class="h-5 w-5 text-rose-400" fill="none" viewBox="0 0 24 24" stroke="currentColor"><rect x="3" y="5" width="13" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3"/></svg>`,
      audio: `<svg class="h-5 w-5 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"/></svg>`,
      image: `<svg class="h-5 w-5 text-sky-400" fill="none" viewBox="0 0 24 24" stroke="currentColor"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>`,
      document: `<svg class="h-5 w-5 text-amber-400" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>`,
    };

    let deltaBadge = '';
    if (item.status === 'done' && item.resultSize && item.file.size) {
      const delta = Math.round(((item.resultSize - item.file.size) / item.file.size) * 100);
      const isSmaller = delta < 0;
      deltaBadge = `
        <span class="rounded px-2 py-0.5 text-[11px] font-semibold ${isSmaller ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-700/50 text-slate-300'}">
          ${formatBytes(item.resultSize)} (${isSmaller ? '' : '+'}${delta}%)
        </span>
      `;
    }

    let statusHtml = '';
    if (item.status === 'converting') {
      statusHtml = `
        <div class="mt-2 w-full">
          <div class="flex justify-between text-xs text-indigo-300 mb-1">
            <span class="cv-stage"></span>
            <span>${item.progress}%</span>
          </div>
          <div class="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <div class="h-full bg-gradient-to-r from-indigo-500 to-emerald-400 transition-all duration-200" style="width: ${item.progress}%"></div>
          </div>
        </div>
      `;
    } else if (item.status === 'error') {
      statusHtml = `
        <p class="converter-error mt-1 text-xs text-rose-400"></p>
      `;
    }

    row.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-3">
        <!-- File Info -->
        <div class="flex items-center gap-3 min-w-0 flex-1">
          <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/5 border border-white/10">
            ${categoryIcons[item.sourceCategory]}
          </div>
          <div class="min-w-0 flex-1">
            <p class="converter-item-name truncate text-sm font-medium text-white"></p>
            <div class="flex items-center gap-2 text-xs text-slate-400">
              <span>${formatBytes(item.file.size)}</span>
              <span>•</span>
              <span class="converter-source-ext uppercase tracking-wider font-semibold text-slate-300"></span>
              ${deltaBadge}
              <span class="cv-custom truncate"></span>
            </div>
          </div>
        </div>

        <div class="cv-controls">
          <button type="button" class="btn-target cv-target">${labelFor(item.targetExt) || 'Unavailable'}</button>

          <!-- Settings Button -->
          <button type="button" class="btn-settings icon-btn rounded-xl" title="Conversion Settings">
            <svg class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"/><circle cx="12" cy="12" r="3"/></svg>
          </button>

          <!-- Action buttons based on status -->
          ${
            item.status === 'done'
              ? `
            <button type="button" class="btn-download btn-secondary text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/10">
              <svg class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
              <span>Save</span>
            </button>
            <button type="button" class="btn-handoff btn-ghost" title="Open in Studio">
              <svg class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg>
            </button>
          `
              : item.status === 'converting'
              ? `
            <button type="button" class="btn-cancel-single icon-btn text-rose-400 hover:text-rose-300" title="Cancel">
              <svg class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
            </button>
          `
              : `
            <button type="button" class="btn-convert-single btn-secondary">Convert</button>
            ${savePicker() && (item.sourceCategory === 'video' || item.sourceCategory === 'audio') && item.targetExt
              ? '<button type="button" class="btn-convert-disk btn-secondary">Convert to file…</button>' : ''}
          `
          }
          ${item.status === 'converting' ? '' : `
            <button type="button" class="btn-remove icon-btn text-slate-500 hover:text-rose-400" title="Remove">
              <svg class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
            </button>
          `
          }
        </div>
      </div>
      ${statusHtml}
    `;

    const name = row.querySelector<HTMLElement>('.converter-item-name')!;
    const stage = row.querySelector('.cv-stage');
    if (stage) stage.textContent = item.stage;
    const info = row.querySelector<HTMLElement>('.cv-custom')!;
    info.textContent = customized ? summary || 'Custom' : '';
    info.title = info.textContent;
    name.title = item.file.name;
    name.textContent = item.file.name;
    row.querySelector<HTMLElement>('.converter-source-ext')!.textContent = item.sourceExt;
    const error = row.querySelector<HTMLElement>('.converter-error');
    if (error) error.textContent = item.error || 'Conversion failed.';
    const target = row.querySelector<HTMLButtonElement>('.btn-target')!;
    target.dataset.available = item.targetExt;
    target.setAttribute('aria-label', item.file.name + ' → ' + target.textContent);
    const settingsButton = row.querySelector<HTMLButtonElement>('.btn-settings')!;
    settingsButton.hidden = !kind;
    settingsButton.classList.toggle('customized', !!customized);
    settingsButton.setAttribute('aria-label', 'Settings · ' + item.file.name);
    const handoffButton = row.querySelector<HTMLButtonElement>('.btn-handoff');
    if (handoffButton) handoffButton.hidden = item.resultBlob?.type === 'application/zip';

    // Event listeners
    row.querySelector('.btn-target')?.addEventListener('click', () => openFormatPicker(item.id));
    row.querySelector('.btn-settings')?.addEventListener('click', () => openSettings(item.id));
    row.querySelector('.btn-remove')?.addEventListener('click', () => removeItem(item.id));
    row.querySelector('.btn-convert-single')?.addEventListener('click', () => void convertSingleItem(item));
    row.querySelector('.btn-convert-disk')?.addEventListener('click', async () => {
      const picker = savePicker();
      if (!picker || isConverting()) return;
      try {
        const extension = FORMAT_REGISTRY[item.targetExt].ext;
        const suggestedName = (item.file.name.replace(/\.[^.]+$/, '') || 'converted') + '.' + extension;
        const handle = await picker.call(window, { suggestedName });
        await convertSingleItem(item, false, handle);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        item.error = error instanceof Error ? error.message : String(error);
        item.status = 'error';
        renderItem(item);
      }
    });
    row.querySelector('.btn-cancel-single')?.addEventListener('click', () => item.abortController?.abort());
    row.querySelector('.btn-download')?.addEventListener('click', () => downloadItem(item.id));
    row.querySelector('.btn-handoff')?.addEventListener('click', () => {
      const targetMeta = FORMAT_REGISTRY[item.targetExt];
      const cat = targetMeta?.category || 'document';
      if (cat === 'video') handoffItem(item.id, 'video');
      else if (cat === 'audio') handoffItem(item.id, 'audio');
      else if (cat === 'image') handoffItem(item.id, 'vision');
      else handoffItem(item.id, 'documents');
    });

    return row;
  }

  function updateActionButtons() {
    const hasItems = queue.length > 0;
    const hasDone = queue.some((q) => q.status === 'done');
    const hasPending = queue.some(q => q.targetExt && (q.status === 'idle' || q.status === 'error'));

    const busy = isConverting();
    convertAllBtn.disabled = !hasPending || busy;
    cancelAllBtn.classList.toggle('hidden', !busy);
    batchSettings.disabled = batchTargetBtn.disabled = busy;
    downloadZipBtn.hidden = !hasDone || queue.length < 2;
    convertAllBtn.hidden = busy || (!hasPending && hasDone);
    root.querySelector('#converter-summary')!.textContent = queue.length > 1 ? '✓ ' + queue.filter(item => item.status === 'done').length + ' / ' + queue.length : '';
    for (const button of queueList.querySelectorAll<HTMLButtonElement>('.btn-settings,.btn-target,.btn-remove')) {
      button.disabled = busy || (button.classList.contains('btn-target') && !button.dataset.available);
    }
    for (const button of queueList.querySelectorAll<HTMLButtonElement>('.btn-convert-single,.btn-convert-disk')) {
      button.disabled = busy || !button.closest('.cv-row')?.querySelector<HTMLElement>('.btn-target')?.dataset.available;
    }
    downloadZipBtn.disabled = !hasDone;
    clearAllBtn.disabled = !hasItems || busy;
  }

  // ---------------------------------------------------------------------------
  // Event Bindings
  // ---------------------------------------------------------------------------

  browseBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files) addFiles(fileInput.files);
    fileInput.value = '';
  });

  dropZone.addEventListener('click', (e) => {
    if (e.target instanceof Node && !browseBtn.contains(e.target) && e.target !== fileInput) fileInput.click();
  });

  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });

  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('drag-over');
  });

  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (e.dataTransfer?.files) {
      addFiles(e.dataTransfer.files);
    }
  });

  convertAllBtn.addEventListener('click', () => void convertAll());
  cancelAllBtn.addEventListener('click', () => cancelAll());
  downloadZipBtn.addEventListener('click', () => void downloadAllZip());
  clearAllBtn.addEventListener('click', () => clearQueue());

  batchSettings.onclick = () => openSettings();
  resize.onchange = updateDimensions;
  root.querySelector<HTMLButtonElement>('#converter-reset')!.onclick = () => {
    dirty = resetGroup = true;
    showSettings({ ...settingsItems[0], settings: defaultSettings() });
  };
  root.querySelector<HTMLButtonElement>('#converter-cancel-settings')!.onclick = closeSettings;
  for (const modal of [settingsModal, formatModal]) {
    modal.addEventListener('close', () => {
      if (modal.open) return;
      if (modal === settingsModal) {
        drafts.clear();
        settingsItems = [];
        groupSelect.onchange = null;
      } else choices.clear();
    });
    modal.onclick = event => { if (event.target === modal) modal.close(); };
  }
  batchTargetBtn.addEventListener('click', () => openFormatPicker(null));

  // Format Modal Events
  formatModalClose.addEventListener('click', closeFormatPicker);
  formatSearch.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      formatGrid.querySelector('button')?.click();
    }
  });
  formatSearch.addEventListener('input', renderFormatGrid);

  for (const tab of formatTabs.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
    tab.addEventListener('click', () => {
      activeFormatTab = tab.dataset.tab as typeof activeFormatTab;
      renderFormatGrid();
    });
  }

  // Settings Modal Events
  const videoCodec = root.querySelector<HTMLSelectElement>('#conv-v-codec')!;
  function updateVideoSettings() {
    const copying = videoCodec.value === 'copy';
    const mute = root.querySelector<HTMLSelectElement>('#conv-v-audio')!.value === 'mute';
    root.querySelector<HTMLSelectElement>('#conv-v-abitrate')!.disabled = mute;
    for (const id of ['conv-v-res', 'conv-v-fps', 'conv-v-crf']) {
      root.querySelector<HTMLSelectElement | HTMLInputElement>('#' + id)!.disabled = copying;
    }
  }
  videoCodec.addEventListener('change', updateVideoSettings);
  root.querySelector('#conv-v-audio')!.addEventListener('change', updateVideoSettings);

  function showPageRange() {
    const visible = pageMode.value === 'range';
    root.querySelector('#conv-d-range-field')?.classList.toggle('hidden', !visible);
    pageRange.disabled = !visible;
    pageRange.required = visible;
  }
  pageMode.addEventListener('change', showPageRange);
  settingsModalClose.addEventListener('click', closeSettings);
  settingsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    saveSettings();
  });

  // Range Slider Readouts
  const crfSlider = root.querySelector<HTMLInputElement>('#conv-v-crf');
  const crfVal = root.querySelector<HTMLElement>('#conv-v-crf-val');
  crfSlider?.addEventListener('input', () => {
    if (crfVal) crfVal.textContent = crfSlider.value;
  });

  const volSlider = root.querySelector<HTMLInputElement>('#conv-a-volume');
  const volVal = root.querySelector<HTMLElement>('#conv-a-volume-val');
  volSlider?.addEventListener('input', () => {
    if (volVal) volVal.textContent = `${Math.round(Number(volSlider.value) * 100)}%`;
  });

  const qualSlider = root.querySelector<HTMLInputElement>('#conv-i-quality');
  const qualVal = root.querySelector<HTMLElement>('#conv-i-quality-val');
  qualSlider?.addEventListener('input', () => {
    if (qualVal) qualVal.textContent = `${qualSlider.value}%`;
  });

  return {
    activity(): { tone: 'busy' | 'ready'; label: string } | null {
      if (isConverting()) return { tone: 'busy', label: 'Converting files' };
      const doneCount = queue.filter((q) => q.status === 'done').length;
      if (doneCount > 0) return { tone: 'ready', label: `${doneCount} converted` };
      return null;
    },
    addFiles,
    repeat(file: File, target: string, settings: ConverterSettings) {
      const source = detectFileFormat(file);
      if (isConverting() || !getAvailableTargetFormats(source.category, source.ext).some(f => f.id === target)) return false;
      addFiles([file]);
      const item = queue[queue.length - 1];
      item.targetExt = target;
      item.settings = structuredClone(settings);
      void convertSingleItem(item);
      return true;
    },
  };
}
