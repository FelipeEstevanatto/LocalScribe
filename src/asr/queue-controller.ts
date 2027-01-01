import { isRecoveryEnabled, saveRecoveryQueue, pendingRecoveryFile, sameRecoveryFile } from './transcription-recovery.ts';
import { translateUi } from '../app/i18n.ts';
import { formatBytes, formatDuration } from './audio.ts';
import type { ExportFormat } from '../app/exports.ts';
import { EXPORT_FORMATS } from '../app/exports.ts';
import type { HistoryItem, HistoryEntry } from '../app/history.ts';
import { isHistoryEnabled, listHistory, setHistoryEnabled, deleteHistoryDatabase, newHistoryId, saveHistory, getHistory, deleteHistory, clearHistory } from '../app/history.ts';
import type { AppView } from '../app/app-pages.ts';
import { filterHistory, jobSettings, restoreControls } from '../app/job-history.ts';
import { SUPPORTED_MODELS } from './catalog.ts';
import { errorMessage as describeError } from '../app/errors.ts';
import { getVisionTask } from '../vision/vision.ts';
import { currentClean, currentModel, currentVariant, handleModelSettingsChange, modelRunsOnCpu, renderModelPicker, setButtonLabel } from '../app/model-picker.ts';
import { escapeHtml, loadAudioEditor, loadConverterStudio, loadDocumentStudio, loadQuickTools, loadRecordStudio, loadVideoEditor, setStatus, showToast, updateCounts } from '../app/ui.ts';
import { byId } from '../app/dom.ts';
import { handleFile, renderSegments, segmentRowMarkup, resetAudio, resetTranscript, transcribe, updateTranscriptButtons } from './transcribe-controller.ts';
import { activeTool, navigate } from '../app/router.ts';
import { flushHistoryEdit, speakerExportSegments } from './speakers.ts';
import { selectVisionTool } from '../vision/vision-controller.ts';
import { renderVoiceGallery } from '../tts/tts-controller.ts';
import { VIEW_META, jobTray, queueFiles, runtime, state } from '../main.ts';
import { els } from '../app/dom.ts';
import type { ExportMeta, QueueEntry, RunStats } from '../main.ts';

export function renderQueueSettings(): void {
  const model = currentModel();
  const variant = currentVariant();
  const rawLabel = variant.label;
  const variantLabel = rawLabel.startsWith(model.name)
    ? rawLabel.slice(model.name.length).replace(/^[\s·-]+/, '')
    : rawLabel;
  const parts = [variantLabel || variant.id, modelRunsOnCpu(model) ? 'WASM' : model.requiresWebGPU ? 'WebGPU (required)' : 'WebGPU'];
  if (model.languageOptions?.length) {
    const language = els.languageSelect.selectedOptions[0]?.textContent?.trim();
    parts.push(language || 'Auto-detect');
  }
  if (currentClean()) parts.push('Clean mode');
  els.queueModel.textContent = model.name;
  els.queueConfig.textContent = '· ' + parts.join(' · ');
}

export function warnRecoveryStorage(): void {
  if (runtime.recoveryStorageWarning) return;
  runtime.recoveryStorageWarning = true;
  showToast('Could not save progress for a reload in this tab.');
}

export function checkpointQueue(): void {
  if (isRecoveryEnabled() && !saveRecoveryQueue(queueFiles)) warnRecoveryStorage();
}

export function renderRecoveryControls(): void {
  const enabled = isRecoveryEnabled();
  els.transcriptionRecovery.checked = els.queueRecovery.checked = enabled;
  const saved = pendingRecoveryFile('single');
  const attached = saved && state.file && sameRecoveryFile(saved, state.file);
  els.transcriptionRecoveryHint.textContent = saved
    ? attached
      ? translateUi('Start transcription with the same settings to resume saved segments.')
      : `${translateUi('Reselect this file to resume its saved segments')} · ${saved.name}`
    : '';
}

export function renderQueue(): void {
  renderQueueSettings();
  const count = queueFiles.length;
  const hasFiles = count > 0;
  const missing = queueFiles.some((entry) => entry.status !== 'done' && !entry.file);
  if (hasFiles && !els.queueSection.dataset.populated) els.queueSection.open = true;
  els.queueSection.dataset.populated = hasFiles ? "true" : "";
  els.queuePanel.classList.toggle('hidden', !hasFiles);
  els.queueEmpty.classList.toggle('hidden', hasFiles);
  const complete = queueFiles.filter(entry => entry.status === 'done').length;
  const failed = queueFiles.filter(entry => entry.status === 'failed').length;
  byId('queue-add-count').textContent = hasFiles ? `(${count})` : '';
  els.queueCount.textContent = [
    `${translateUi('Files')} ${count}`,
    hasFiles && `${translateUi('Complete')} ${complete}/${count}`,
    failed && `${translateUi('Failed')} ${failed}`,
  ].filter(Boolean).join('  ·  ');
  els.queueProgress.max = count || 1;
  els.queueProgress.value = queueFiles.filter(entry => !['queued', 'running', 'cancelled'].includes(entry.status)).length;
  els.queueZip.disabled = !complete || runtime.queueRunning || packing;
  els.queueZip.textContent = translateUi('Download all (ZIP)') + (complete ? ' · ' + complete : '');
  els.queueStart.disabled =
    !queueFiles.some((entry) => entry.status !== 'done') || missing || runtime.queueRunning || state.busy !== 'idle';
  els.queueRecoveryHint.textContent = missing
    ? translateUi('Add the original files again to resume the queue, or remove files you no longer need.') : '';
  els.queueClear.disabled = runtime.queueRunning || count === 0;
  els.queueCancel.classList.toggle('hidden', !runtime.queueRunning);
  els.queueCancel.disabled = !runtime.queueRunning || Boolean(state.controller?.signal.aborted);
  if (!runtime.queueRunning) els.queueCancel.textContent = translateUi('Pause queue');
  els.queueAddPage.disabled = runtime.queueRunning || state.busy !== 'idle';
  els.queueSettingsChange.disabled = runtime.queueRunning || state.busy !== 'idle';

  els.queueList.innerHTML = queueFiles
    .map(
      ({ file, source, status, text, error }, index) => `
        <div class="queue-row" data-status="${status}">
          <span class="queue-index">${index + 1}</span>
          ${text ? `<button type="button" data-queue-view="${index}" class="queue-file">
            <span class="truncate" data-no-i18n>${escapeHtml(source.name)}</span>
            <span>${escapeHtml(translateUi('View transcript'))}</span>
          </button>` : `<span class="queue-file truncate" data-no-i18n>${escapeHtml(source.name)}</span>`}
          <span class="queue-size">${formatBytes(source.size)}</span>
          <span class="queue-state" role="status">${!file && status !== 'done' ? 'Reselect file' : {
            queued: 'Queued', running: 'Processing', failed: 'Failed',
            cancelled: 'Cancelled', empty: 'No speech found', done: 'Complete',
          }[status]}</span>
          ${text ? `<button type="button" data-queue-download="${index}" class="btn-ghost" aria-label="${escapeHtml(translateUi('Download transcript'))} · ${escapeHtml(source.name)}">TXT</button>` : ''}
          ${file && (status === 'failed' || status === 'cancelled' || status === 'empty')
            ? `<button type="button" data-queue-retry="${index}" class="btn-ghost" ${missing || runtime.queueRunning || state.busy !== 'idle' ? 'disabled' : ''} aria-label="${escapeHtml(translateUi('Retry'))} · ${escapeHtml(source.name)}">${escapeHtml(translateUi('Retry'))}</button>`
            : ''}
          <button
            type="button"
            data-queue-remove="${index}"
            class="icon-btn h-6 w-6 shrink-0"
            aria-label="${escapeHtml(translateUi('Remove from queue'))} · ${escapeHtml(source.name)}"
            ${runtime.queueRunning ? 'disabled' : ''}
          >×</button>
          ${error ? `<p class="w-full text-[10px] text-rose-300">${escapeHtml(error)}</p>` : ''}
        </div>
      `,
    )
    .join('');
}

function transcriptFile(entry: QueueEntry) {
  const stem = entry.source.name.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') || 'transcript';
  return { name: stem + '.txt', blob: new Blob([entry.text ?? '', '\n'], { type: 'text/plain;charset=utf-8' }) };
}

export function downloadQueueEntry(entry: QueueEntry): void {
  const { name, blob } = transcriptFile(entry);
  saveBlob(blob, name);
}

let packing = false;

export async function downloadQueue(): Promise<void> {
  const files = queueFiles.filter(entry => entry.status === 'done' && entry.text).map(transcriptFile);
  if (!files.length || packing || runtime.queueRunning) return;
  packing = true;
  els.queueZip.disabled = true;
  try {
    const { createZip } = await import('../app/zip.ts');
    saveBlob(await createZip(files), 'transcripts.zip');
  } catch (error) {
    showToast(describeError(error));
  } finally {
    packing = false;
    renderQueue();
  }
}

export function viewQueueEntry(entry: QueueEntry): void {
  const dialog = document.createElement('dialog');
  dialog.className = 'queue-preview';
  dialog.setAttribute('aria-labelledby', 'queue-preview-title');
  dialog.innerHTML = `
    <header>
      <h2 id="queue-preview-title" class="truncate" data-no-i18n>${escapeHtml(entry.source.name)}</h2>
      <button type="button" class="btn-secondary">${escapeHtml(translateUi('Download transcript'))}</button>
      <button type="button" class="icon-btn" aria-label="${escapeHtml(translateUi('Close transcript'))}" autofocus>×</button>
    </header>
    <audio controls preload="metadata" class="w-full"></audio>
    <div class="queue-passages" data-no-i18n></div>`;
  const audio = dialog.querySelector('audio')!;
  const list = dialog.querySelector<HTMLElement>('.queue-passages')!;
  const segments = entry.segments ?? [];
  const url = entry.file && URL.createObjectURL(entry.file);
  if (url) {
    els.audioPlayer.pause();
    audio.src = url;
  } else {
    audio.replaceWith(translateUi('Add the original file again to play the audio.'));
  }
  if (segments.length) {
    list.innerHTML = segments.map(segment => ({ ...segment, partial: false })).map(segmentRowMarkup).join('');
    const rows = Array.from(list.querySelectorAll('button'));
    if (!url) rows.forEach(row => row.disabled = true);
    list.onclick = event => {
      const row = (event.target as Element).closest<HTMLButtonElement>('[data-segment-index]');
      if (!row || !url) return;
      audio.currentTime = segments[Number(row.dataset.segmentIndex)].start;
      void audio.play().catch(error => {
        if (dialog.open && error.name !== 'AbortError') showToast(describeError(error));
      });
    };
    let active = -1;
    audio.ontimeupdate = () => {
      const time = audio.currentTime;
      const next = segments.findIndex(s => time >= s.start && time < s.end);
      if (next === active) return;
      rows[active]?.classList.remove('segment-active');
      active = next;
      rows[active]?.classList.add('segment-active');
      rows[active]?.scrollIntoView({ block: 'nearest' });
    };
  } else {
    list.textContent = entry.text ?? '';
  }
  dialog.querySelector<HTMLButtonElement>('.btn-secondary')!.onclick = () => downloadQueueEntry(entry);
  dialog.querySelector<HTMLButtonElement>('.icon-btn')!.onclick = () => dialog.close();
  dialog.onclose = () => {
    audio.pause();
    if (url) URL.revokeObjectURL(url);
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
}

export async function runQueue(only?: QueueEntry): Promise<void> {
  if (runtime.queueRunning || state.busy !== 'idle') return;
  const pending = only ? [only] : queueFiles.filter((entry) => entry.status !== 'done');
  if (!pending.length || queueFiles.some((entry) => entry.status !== 'done' && !entry.file)) return;
  const saved = pendingRecoveryFile('batch');
  const interrupted = saved ? pending.findIndex((entry) => sameRecoveryFile(entry.source, saved)) : -1;
  if (interrupted > 0) pending.unshift(...pending.splice(interrupted, 1));

  runtime.queueRunning = true;
  runtime.queuePauseRequested = false;
  renderQueue();

  const total = pending.length;
  let done = 0;
  let cancelled = false;
  const job = jobTray.start(translateUi('Queue'), 'transcribe');
  let processed = 0;
  let message = '';
  // Opening, recognition and speaker detection share one notification and cancel action.
  runtime.queueJob = {
    ...job,
    context: (file, config) => job.context(`${processed + 1}/${total} · ${file}`, config),
    update: (fraction, detail) => job.update((processed + (fraction ?? 0)) / total, detail),
    finish: () => {},
  };

  try {
    for (const entry of pending) {
      const file = entry.file;
      if (!file) continue;
      entry.status = 'running';
      entry.error = undefined;
      els.queueStatus.textContent = `${translateUi('Processing')} ${processed + 1}/${total} · ${file.name}`;
      job.update(processed / total, translateUi('Processing'));
      checkpointQueue();
      renderQueue();
      const imported = await handleFile(file);
      const outcome = imported ?? (state.audio && state.file === file ? await transcribe('batch') : 'failed');
      processed++;
      entry.status = outcome ?? 'failed';
      if (entry.status === 'failed') {
        entry.error = els.errorMessage.textContent || 'The file could not be transcribed.';
      }
      if (entry.status === 'done') {
        entry.text = els.transcript.value;
        const timed = runtime.speakerLines ? speakerExportSegments() : state.segments;
        entry.segments = timed.map(({ start, end, text, speaker }) => ({
          start, end, text: speaker ? speaker + ' · ' + text : text,
        }));
        done += 1;
      }
      checkpointQueue();
      renderQueue();
      if (entry.status === 'cancelled' || runtime.queuePauseRequested) {
        cancelled = true;
        break;
      }
    }
  } finally {
    runtime.queueJob = undefined;
    message = `${translateUi(cancelled ? 'Queue paused' : 'Queue finished')} · ${done}/${total}`;
    job.finish(message, !cancelled && processed === total);
    runtime.queueRunning = false;
    renderQueue();
  }

  els.queueStatus.textContent = message;
  setStatus(message);
  showToast(message);
}

export function renderExportFormats(): void {
  els.exportFormat.replaceChildren();
  for (const format of EXPORT_FORMATS) {
    const option = document.createElement('option');
    option.value = format.id;
    option.textContent = `${format.label} · .${format.extension}`;
    els.exportFormat.append(option);
  }
  els.exportFormat.value = 'txt';
  updateDownloadLabel();
}

export function updateDownloadLabel(): void {
  const format = els.exportFormat.value as ExportFormat;
  const meta = EXPORT_FORMATS.find((entry) => entry.id === format);
  setButtonLabel(els.downloadBtn, `Download .${meta?.extension ?? 'txt'}`);
}

export function currentExportMeta(): ExportMeta {
  return (
    state.exportMeta ?? {
      duration: state.audio?.duration ?? 0,
      fileName: state.file?.name ?? null,
      modelName: currentModel().name,
      createdAt: new Date(),
    }
  );
}

export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function renderHistoryControls(): void {
  const enabled = els.historyEnabled.checked = isHistoryEnabled();
  document.getElementById('history-browser')!.hidden = !enabled;
  if (!enabled) {
    runtime.historyItems = [];
    byId<HTMLInputElement>('history-search').value = '';
    els.historyList.innerHTML = '<div class="history-empty"><strong>History is off</strong>Enable Save history to keep completed jobs and reuse their settings here.</div>';
  }
}

export async function refreshHistory(): Promise<void> {
  if (runtime.currentView !== 'history' || els.historyEnabled.disabled) return;
  renderHistoryControls();
  if (!isHistoryEnabled()) return;
  try {
    const entries = await listHistory();
    if (!isHistoryEnabled() || runtime.currentView !== 'history') return;
    runtime.historyItems = entries;
    const selector = byId<HTMLSelectElement>('history-tool');
    const previous = selector.value;
    const views = new Set(entries.map(historyView));
    selector.replaceChildren(new Option('All tools', ''));
    for (const view of views) selector.add(new Option(VIEW_META[view].title, view));
    if (views.has(previous as AppView)) selector.value = previous;
    drawHistory();
  } catch {
    els.historyList.textContent = 'History storage is unavailable in this browser.';
  }
}

export function historyView(item: HistoryItem): AppView {
  return 'view' in item ? item.view : 'transcribe';
}

export function drawHistory(): void {
  const search = byId<HTMLInputElement>('history-search');
  const tool = byId<HTMLSelectElement>('history-tool');
  const period = byId<HTMLSelectElement>('history-period');
  const title = (item: HistoryItem) => VIEW_META[historyView(item)].title;
  const items = filterHistory(runtime.historyItems, search.value, tool.value, Number(period.value), title);
  els.historyClear.disabled = !runtime.historyItems.length;
  document.getElementById('history-count')!.textContent = items.length + (items.length === 1 ? ' job' : ' jobs');
  if (!items.length) {
    els.historyList.innerHTML = runtime.historyItems.length
      ? '<div class="history-empty"><strong>No matching jobs</strong><button class="btn-ghost">Reset filters</button></div>'
      : '<div class="history-empty"><strong>No saved jobs yet</strong>Completed jobs will appear here. Turning history off deletes them.</div>';
    els.historyList.querySelector('button')?.addEventListener('click', () => {
      search.value = tool.value = '';
      period.value = '0';
      drawHistory();
    });
    return;
  }
  const esc = escapeHtml;
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  let group = '';
  const expanded = new Set(Array.from(els.historyList.querySelectorAll('details[open]'), node => node.id));
  els.historyList.innerHTML = items.map(item => {
    const date = new Date(item.createdAt);
    const day = date.toDateString();
    const heading = day === today.toDateString() ? 'Today' : day === yesterday.toDateString() ? 'Yesterday'
      : date.toLocaleDateString(undefined, { dateStyle: 'medium' });
    const header = group !== day ? '<h3>' + esc(heading) + '</h3>' : '';
    group = day;
    const id = esc(item.id);
    const job = 'view' in item;
    const label = job ? item.label : 'Transcription';
    const name = item.fileName || (job ? label : 'Untitled recording');
    const settings = jobSettings(item);
    const summary = [item.fileName ? label : title(item), settings].filter(Boolean).join(' · ');
    const extra = job ? Object.entries(item.controls).map(([key, value]) =>
      [key.replace(/^(studio|tts|rec|q|vision|doc)-/, '').replaceAll('-', ' ').replace(/([a-z])([A-Z])/g, '$1 $2'), value])
      : [['Duration', formatDuration(item.duration)], ['Model', item.modelName], ['Variant', item.variantId],
         ['Backend', item.backend], ...(item.language === undefined ? [] : [['Language', item.language || 'Auto'], ['Clean text', item.clean ? 'On' : 'Off']])];
    const details = extra.map(([key, value]) => '<div><dt>' + esc(key) + '</dt><dd>' + esc(value === 'true' ? 'On' : value === 'false' || !value ? 'Off' : value) + '</dd></div>').join('');
    const action = !job || item.audioAction || item.view === 'converter' ? 'Run again' : Object.keys(item.controls).length ? 'Reuse settings' : 'Open tool';
    return header + `<article class="history-row" data-kind="${historyView(item)}">
      <details id="saved-${id}" ${expanded.has('saved-' + item.id) ? 'open' : ''}>
        <summary>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg>
          <span class="history-copy"><strong title="${esc(name)}">${esc(name)}</strong><span>${esc(summary)}</span></span>
          <time title="${esc(date.toLocaleString())}">${esc(date.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}))}</time>
        </summary>
        <div class="history-details"><strong>${esc(title(item))} · ${esc(date.toLocaleString())}</strong>
          <p>${esc(summary)}</p><dl>${details}</dl>
          ${job ? '' : '<p>' + esc(item.text.slice(0, 420)) + (item.text.length > 420 ? '…' : '') + '</p>'}
          <button type="button" class="btn-ghost" data-history-delete="${id}">Delete job</button>
        </div>
      </details>
      <div class="history-actions">
        ${job ? '' : '<button type="button" class="btn-ghost" data-history-id="' + id + '">Transcript</button>'}
        <button type="button" data-repeat="${id}" title="${action === 'Run again' ? 'Choose a source file to run again' : action}">${action}</button>
      </div>
    </article>`;
  }).join('');
}

export async function repeatHistory(item: HistoryItem): Promise<void> {
  const view = historyView(item);
  if (jobTray.running(view) || (view === 'transcribe' && state.busy !== 'idle')) {
    showToast('Wait for the current job in this tool to finish.');
    return;
  }
  if (!('view' in item) || item.audioAction || view === 'converter') {
    const picker = document.createElement('input');
    picker.type = 'file';
    if (view === 'audio' || view === 'transcribe') picker.accept = els.fileInput.accept;
    picker.onchange = () => {
      const files = Array.from(picker.files ?? []);
      if (!files.length || jobTray.running(view)) return;
      void (async () => {
        if ('view' in item) {
          if (item.audioAction) {
            navigate('audio', { tool: item.tool });
            const studio = await loadAudioEditor();
            if (runtime.currentView !== 'audio' || !await studio.prepareRepeat(files[0])) return;
            if (activeTool('audio') !== item.tool) return;
            if (item.controls.engine) studio.restoreSeparation(item.controls.mode, item.controls.engine);
            if (!restoreControls(item) || !studio.repeat(item.audioAction)) showToast('Review the settings before starting.');
            return;
          }
          const converter = await loadConverterStudio();
          navigate('converter');
          if (!item.conversion || !converter.repeat(files[0], item.settings.toLowerCase(), item.conversion)) {
            showToast('This file cannot use that conversion. Choose another source or format.');
          }
          return;
        }
        const model = SUPPORTED_MODELS.find(m => m.id === item.modelId);
        if (!model || state.busy !== 'idle') return showToast('This model is unavailable right now.');
        await flushHistoryEdit();
        navigate('transcribe');
        state.modelId = model.id;
        state.variantId = item.variantId;
        state.language = item.language || '';
        els.cleanMode.checked = Boolean(item.clean && model.cleanMode);
        if (item.cpu !== undefined) {
          runtime.deviceChosen = true;
          state.forceCpu = els.forceCpu.checked = item.cpu;
        }
        renderModelPicker();
        handleModelSettingsChange();
        await handleFile(files[0]);
        if (!state.audio || state.file !== files[0]) return;
        if (state.variantId !== item.variantId || (item.cpu !== undefined && modelRunsOnCpu() !== item.cpu)
          || state.language !== (item.language ?? '') || Boolean(item.clean) !== currentClean()) {
          return showToast('Some settings changed on this device. Review them before starting.');
        }
        await transcribe();
      })().catch(error => showToast(describeError(error)));
    };
    picker.click();
    return;
  }
  navigate(view, { tool: item.tool });
  if (view === 'audio') {
    const studio = await loadAudioEditor();
    if (runtime.currentView !== view) return;
    if (item.controls.engine) studio.restoreSeparation(item.controls.mode, item.controls.engine);
  }
  if (view === 'video' && (item.controls.container || item.controls.audioFormat)) {
    const editor = await loadVideoEditor();
    if (runtime.currentView !== view) return;
    showToast(editor.restoreExport(item.controls)
      ? 'Check the current project, frame rate and range before exporting.'
      : 'Open a project first, then reuse the export settings.');
    return;
  }
  if (view === 'documents') await loadDocumentStudio();
  if (view === 'tools') await loadQuickTools();
  if (view === 'record') await loadRecordStudio();
  if (runtime.currentView !== view) return;
  if (view === 'record') {
    Array.from(document.querySelectorAll<HTMLInputElement>('[name="rec-mode"]')).find(el => el.value === item.controls.source)?.click();
  }
  if (view === 'vision') {
    if (item.tool) selectVisionTool(getVisionTask(item.tool).id);
    runtime.visionPicker?.expand(false);
  }
  const complete = restoreControls(item);
  if (view === 'tts') renderVoiceGallery();
  if (Object.keys(item.controls).length) showToast(complete ? 'Settings restored. Review the input before starting.' : 'Some settings are unavailable. Review before starting.');
}

export async function toggleHistory(enabled: boolean): Promise<void> {
  if (!enabled && !window.confirm(translateUi('Turn off history and delete all saved jobs and transcripts?'))) {
    els.settingsHistory.checked = els.historyEnabled.checked = true;
    return;
  }
  setHistoryEnabled(enabled);
  els.settingsHistory.checked = els.historyEnabled.checked = isHistoryEnabled();
  els.historyClear.disabled = !enabled;

  if (!enabled) {
    runtime.lastHistoryEntry = null;
    els.settingsHistory.disabled = els.historyEnabled.disabled = true;
    els.historyList.textContent = translateUi('Deleting saved history…');
    try {
      await deleteHistoryDatabase(() => {
        const message = 'Close other LocalScribe tabs to finish deleting history.';
        els.historyList.textContent = translateUi(message);
        showToast(message);
      });
      renderHistoryControls();
      showToast('History deleted from this device.');
    } catch {
      const message = 'Saved history could not be deleted. Turn history on and off to retry.';
      els.historyList.textContent = translateUi(message);
      showToast(message);
    } finally {
      els.settingsHistory.disabled = els.historyEnabled.disabled = false;
    }
    return;
  }

  showToast('History is on. New jobs are saved locally.');
  await refreshHistory();
}

export function persistTranscript(text: string): void {
  if (!isHistoryEnabled() || !state.exportMeta) return;

  const entry: HistoryEntry = runtime.lastHistoryEntry = {
    id: newHistoryId(),
    createdAt: Date.now(),
    modelId: state.modelId,
    modelName: state.exportMeta.modelName,
    variantId: state.variantId,
    language: state.language,
    clean: els.cleanMode.checked && Boolean(currentModel().cleanMode),
    cpu: modelRunsOnCpu(),
    fileName: state.exportMeta.fileName,
    duration: state.exportMeta.duration,
    backend: state.engine?.backend ?? 'wasm',
    text,
    segments: state.segments.map((segment) => ({
      start: segment.start,
      end: segment.end,
      text: segment.text,
      words: segment.words,
    })),
  };

  void saveHistory(entry)
    .then(refreshHistory)
    .catch(() => showToast('The transcript could not be saved to history.'));
}

export async function openHistoryEntry(id: string): Promise<void> {
  if (state.busy !== 'idle') return;

  await flushHistoryEdit();
  const entry = await getHistory(id);
  if (!entry) {
    showToast('That history entry is gone.');
    await refreshHistory();
    return;
  }

  resetAudio();
  resetTranscript();
  state.segments = entry.segments.map((segment) => ({
    ...segment,
    partial: false,
  }));
  state.exportMeta = {
    duration: entry.duration,
    fileName: entry.fileName,
    modelName: entry.modelName,
    createdAt: new Date(entry.createdAt),
  };

  els.transcript.value = entry.text;
  runtime.lastHistoryEntry = entry;
  runtime.reviewDecisions = entry.review ?? [];
  navigate('transcribe');
  renderSegments();
  updateCounts();
  updateTranscriptButtons();

  els.runStats.classList.remove('hidden');
  els.runStats.textContent = `${formatDuration(entry.duration)} audio · ${
    entry.modelName
  } · saved ${new Date(entry.createdAt).toLocaleString()} · audio is not stored`;
  setStatus('History entry loaded. The original audio is not kept by this app.');
  showToast('Loaded from history.');
}

export async function removeHistoryEntry(id: string): Promise<void> {
  try {
    await deleteHistory(id);
    if (runtime.lastHistoryEntry?.id === id) runtime.lastHistoryEntry = null;
    await refreshHistory();
  } catch {
    showToast('This transcript could not be deleted.');
  }
}

export async function clearAllHistory(): Promise<void> {
  const confirmed = window.confirm(
    translateUi('Delete all saved jobs and transcripts from this browser? This cannot be undone.'),
  );
  if (!confirmed) return;

  try {
    await clearHistory();
    runtime.lastHistoryEntry = null;
    await refreshHistory();
    showToast('Saved transcripts deleted.');
  } catch {
    showToast('Saved transcripts could not be deleted.');
  }
}

export function showRunStats(stats: RunStats, modelName: string): void {
  els.runStats.dataset.decodeMs = String(stats.runMs);
  els.runStats.dataset.audioSeconds = String(stats.audioSeconds);
  const seconds = stats.runMs / 1000;
  const speed = seconds > 0 ? stats.audioSeconds / seconds : 0;
  els.runStats.classList.remove('hidden');
  els.runStats.textContent =
    `${formatDuration(stats.audioSeconds)} audio · ${seconds.toFixed(1)} s decode · ${speed.toFixed(
      1,
    )}× real time · ${stats.segments} segment${stats.segments === 1 ? '' : 's'} · ${
      stats.backend
    }${stats.loadMs > 0 ? ` · ${(stats.loadMs / 1000).toFixed(1)} s model load` : ''}`;
  els.runStats.title = `Model: ${modelName}`;
}
