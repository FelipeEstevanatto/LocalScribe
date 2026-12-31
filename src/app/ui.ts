import { byId } from './dom.ts';
import type { AppView } from './app-pages.ts';
import type { SavedJob } from './history.ts';
import { isHistoryEnabled, newHistoryId, saveHistory } from './history.ts';
import type { JobHandle } from './jobs.ts';
import { captureControls } from './job-history.ts';
import type { setupQuickTools } from '../quick-tools/quick-tools.ts';
import type { setupConverterStudio } from '../quick-tools/converter-studio.ts';
import { TransferMeter } from './transfer.ts';
import { modelNeedsWebGpu } from './capabilities.ts';
import { AppError, errorMessage as describeError } from './errors.ts';
import { activeTool, navigate, setPage } from './router.ts';
import { refreshHistory, renderQueue, renderRecoveryControls, saveBlob } from '../asr/queue-controller.ts';
import { getSampleFile, handleFile, transcribeLyrics } from '../asr/transcribe-controller.ts';
import { currentModel, renderModelCards, renderPresets, renderSession } from './model-picker.ts';
import { openTtsReference } from '../tts/tts-controller.ts';
import { jobTray, runtime, state } from '../main.ts';
import { els } from './dom.ts';
import type { AudioStudio, BusyState, DocumentStudio, RecordStudio, VideoEditor } from '../main.ts';


export function startJob(label: string, view: AppView, repeat?: { audioAction?: SavedJob['audioAction']; controls?: Record<string, string> }): JobHandle {
  const job = jobTray.start(label, view);
  // Transcripts have a dedicated save path with editable segments.
  if (!isHistoryEnabled() || view === 'transcribe' || view === 'models' ||
      /^(Opening |Loading model|Reading voice clip|Voice preview|Importing |Packaging |Writing the ZIP)/.test(label)) return job;
  const tool = activeTool(view);
  const controls = repeat?.controls ?? captureControls(view, tool);
  if (view === 'audio' && (tool === 'remover' || tool === 'batch')) Object.assign(controls, runtime.audioEditor?.separationSettings());
  if (view === 'record') controls.source = document.querySelector<HTMLInputElement>('[name="rec-mode"]:checked')?.value ?? 'screen';
  const entry: SavedJob = { audioAction: repeat?.audioAction, id: newHistoryId(), createdAt: Date.now(), label, view, tool, controls, settings: '', fileName: null };
  let finished = false;
  return {
    ...job,
    context(file, settings = '') {
      entry.fileName = file || null;
      entry.settings = settings;
      // An automatic SCNet job can finish with HTDemucs after GPU failure.
      if (view === 'audio' && (tool === 'remover' || tool === 'batch')) {
        Object.assign(controls, runtime.audioEditor?.separationSettings());
      }
      job.context(file, settings);
    },
    finish(message, ok = true) {
      if (finished) return;
      finished = true;
      job.finish(message, ok);
      if (ok && isHistoryEnabled() && entry.settings !== 'Opening media') {
        void saveHistory(entry).then(refreshHistory).catch(() => showToast('Could not save job history.'));
      }
    },
  };
}

export function loadAudioEditor(): Promise<AudioStudio> {
  return runtime.audioEditorPromise ??= import('../audio/audio-studio.ts').then(({ setupAudioStudio: setup }) => {
    runtime.audioEditor = setup(els.viewAudio, {
      onTool: id => setPage('audio', id),
      useWebGPU: variant => state.webgpu.supported && !state.forceCpu && (variant !== 'mel' || !!state.webgpu.shaderF16),
      trackJob: (label, action) => startJob(label, 'audio', { audioAction: action }),
      transcribe: transcribeLyrics,
      modelName: () => currentModel().name,
      getSample: getSampleFile,
      getTranscribeFile: () => state.file,
      download: saveBlob,
      async sendToTranscribe(file) {
        if (state.busy !== 'idle') throw new Error('Wait for the current transcription task first.');
        navigate('transcribe');
        await handleFile(file);
        if (!state.audio || state.file !== file) throw new Error('Transcribe could not open the edited audio.');
      },
      sendToTts: openTtsReference,
    });
    return runtime.audioEditor;
  }).catch((error) => {
    runtime.audioEditorPromise = null;
    throw error;
  });
}

export function feedInput(input: HTMLInputElement, files: File[]): void {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event('change'));
}

export function loadVideoEditor(): Promise<VideoEditor> {
  return runtime.videoEditorPromise ??= import('../video/video-merge.ts').then(({ setupVideoMerge: setup }) => {
    runtime.videoEditor = setup(els.viewVideo, {
      download: saveBlob,
      getTranscriptCues: () => {
        const cues = state.segments
          .filter((segment) => !segment.partial && segment.text.trim())
          .map((segment) => ({ start: segment.start, end: segment.end, text: segment.text.trim() }));
        return cues.length ? cues : null;
      },
      trackJob: (label, controls) => startJob(label, 'video', { controls }),
      async sendToTranscribe(file) {
        if (state.busy !== 'idle') throw new Error('Wait for the current transcription task first.');
        navigate('transcribe');
        const result = await handleFile(file);
        if (result === 'cancelled' || state.file !== file) throw new Error('Audio to text could not open this clip.');
      },
      sendToAudioStudio(file) {
        navigate('audio');
        void loadAudioEditor().then((editor) => editor.openFile(file, 'effects'));
      },
      openTts: () => navigate('tts'),
    });
    runtime.videoEditor.localizeDefaultName();
    return runtime.videoEditor;
  }).catch((error) => {
    runtime.videoEditorPromise = null;
    throw error;
  });
}

export function loadDocumentStudio(): Promise<DocumentStudio> {
  return runtime.documentStudioPromise ??= import('../documents/document-studio.ts').then(({ setupDocumentStudio: setup }) => {
    runtime.documentStudio = setup(els.viewDocuments, {
      trackJob: label => startJob(label, 'documents'), download: saveBlob, onTool: id => setPage('documents', id) });
    return runtime.documentStudio;
  }).catch((error) => {
    runtime.documentStudioPromise = null;
    throw error;
  });
}

export function loadRecordStudio(): Promise<RecordStudio> {
  return runtime.recordStudioPromise ??= import('../audio/recorder-studio.ts').then(({ setupRecordStudio: setup }) => {
    runtime.recordStudio = setup(els.viewRecord, {
      trackJob: label => startJob(label, 'record'),
      download: saveBlob,
      openInEditor(file) {
        navigate('video');
        void loadVideoEditor().then((editor) => editor.addFiles([file]));
      },
      transcribe(file) {
        navigate('transcribe');
        void handleFile(file);
      },
    });
    return runtime.recordStudio;
  }).catch((error) => {
    runtime.recordStudioPromise = null;
    throw error;
  });
}

export function loadQuickTools(): Promise<ReturnType<typeof setupQuickTools>> {
  return runtime.quickToolsPromise ??= import('../quick-tools/quick-tools.ts').then(({ setupQuickTools }) => {
    runtime.quickTools = setupQuickTools(els.viewTools, {
      trackJob: label => startJob(label, 'tools'),
      onTool: id => setPage('tools', id),
      download: saveBlob,
      open(file, studio) {
        navigate(studio);
        if (studio === 'video') void loadVideoEditor().then((editor) => editor.addFiles([file]));
        else if (studio === 'vision') feedInput(els.visionInput, [file]);
        else void loadAudioEditor().then((editor) => editor.openFile(file, 'effects'));
      },
    });
    return runtime.quickTools;
  }).catch(error => {
    runtime.quickToolsPromise = null;
    throw error;
  });
}

export function loadConverterStudio(): Promise<ReturnType<typeof setupConverterStudio>> {
  return runtime.converterStudioPromise ??= import('../quick-tools/converter-studio.ts').then(({ setupConverterStudio }) => {
    runtime.converterStudio = setupConverterStudio(els.viewConverter, {
      trackJob: label => jobTray.start(label, 'converter'),
      onConverted(item, section) {
        if (!isHistoryEnabled()) return;
        const conversion = structuredClone(item.settings);
        const controls = Object.fromEntries(Object.entries(section ?? {}).map(([k, v]) => [k, String(v)]));
        void saveHistory({
          id: newHistoryId(), createdAt: Date.now(), fileName: item.file.name, view: 'converter',
          label: 'Conversion', settings: item.targetExt.toUpperCase(), conversion, controls,
        }).then(refreshHistory).catch(() => showToast('Could not save conversion history.'));
      },
      download: saveBlob,
      open(file, studio) {
        navigate(studio);
        if (studio === 'video') void loadVideoEditor().then((editor) => editor.addFiles([file]));
        else if (studio === 'vision') feedInput(els.visionInput, [file]);
        else if (studio === 'audio') void loadAudioEditor().then((editor) => editor.openFile(file, 'effects'));
        else if (studio === 'documents') void loadDocumentStudio().then((editor) => editor.open([file]));
      },
    });
    return runtime.converterStudio;
  }).catch(error => {
    runtime.converterStudioPromise = null;
    throw error;
  });
}

export function withTransfer(meter: TransferMeter, text: string, loaded?: number, total?: number): string {
  return loaded !== undefined && total ? `${text} · ${meter.describe(loaded, total)}` : text;
}

export function downloadPercent(loaded: number | undefined, total: number | undefined, fallback: number, from = 10, span = 80): number {
  return loaded !== undefined && total ? from + (loaded / total) * span : fallback;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

export function setStatus(message: string): void {
  els.statusLine.textContent = message;
}

export function clearError(): void {
  els.errorBanner.classList.add('hidden');
  els.errorMessage.textContent = '';
  els.errorHint.textContent = '';
  els.errorHint.classList.add('hidden');
}

export function showError(error: unknown): void {
  console.error('[LocalScribe]', error);

  let title = 'Something went wrong';
  let hint = '';

  if (error instanceof AppError) {
    hint = error.hint ?? '';

    if (error.code.includes('AUDIO') || error.code.includes('FILE') || error.code === 'RESAMPLE_FAILED') {
      title = 'Could not read that audio';
    } else if (
      error.code.includes('STORAGE') ||
      error.code.includes('QUOTA') ||
      error.code.includes('CACHE')
    ) {
      title = 'Storage problem';
    } else if (
      error.code.includes('MODEL') ||
      error.code.includes('DOWNLOAD') ||
      error.code.includes('TENSOR') ||
      error.code.includes('DECODER') ||
      error.code.includes('ENCODER') ||
      error.code.includes('FRONTEND') ||
      error.code.includes('RANGE') ||
      error.code.includes('VOCAB') ||
      error.code.includes('TDT')
    ) {
      title = 'Model problem';
    }
  }

  els.errorTitle.textContent = title;
  els.errorMessage.textContent = describeError(error);
  els.errorHint.textContent = hint;
  els.errorHint.classList.toggle('hidden', !hint);
  els.errorBanner.classList.remove('hidden');
  els.errorBanner.scrollIntoView({ behavior: 'smooth', block: 'center' });

  setStatus('See the message above for details.');
}

export function showToast(message: string): void {
  if (runtime.toastTimer !== null) {
    window.clearTimeout(runtime.toastTimer);
    runtime.toastTimer = null;
  }

  els.toast.textContent = message;
  els.toast.classList.remove('hidden');

  runtime.toastTimer = window.setTimeout(() => {
    els.toast.classList.add('hidden');
    runtime.toastTimer = null;
  }, 3200);
}

export function setBusy(next: BusyState): void {
  state.busy = next;
  const idle = next === 'idle';
  const recordingNow = next === 'recording';
  const cancellable = next === 'decoding' || next === 'loading' || next === 'transcribing';

  els.fileInput.disabled = !idle;
  els.modelSelect.disabled = !idle;
  els.variantSelect.disabled = !idle;
  els.languageSelect.disabled =
    !idle || !(currentModel().languageOptions?.length);
  els.batchDecoding.disabled = !idle;
  els.cleanMode.disabled = !idle || !currentModel().cleanMode;
  els.preloadBtn.disabled =
    !idle ||
    modelNeedsWebGpu(currentModel(), state.webgpu);
  els.sessionPreload.disabled =
    !idle ||
    modelNeedsWebGpu(currentModel(), state.webgpu);
  els.sessionModelSelect.disabled = els.lyricsModelSelect.disabled = !idle;
  els.sessionCancel.classList.toggle('hidden', next !== 'loading');
  if (next !== 'loading') {
    els.sessionCancel.disabled = false;
  }
  els.clearCacheBtn.disabled = !idle || !state.cacheAvailable;
  els.clearAllCacheBtn.disabled = !idle || !state.cacheAvailable;
  els.removeFileBtn.disabled = !idle;
  els.transcribeBtn.disabled = !idle || !state.audio;
  els.recordBtn.disabled = !idle;
  els.trySampleInline.disabled = !idle;
  byId<HTMLButtonElement>('review-btn').disabled = !idle || runtime.diarizing || !els.transcript.value.trim();
  els.speakersBtn.disabled = !idle || runtime.diarizing || !state.audio || !els.transcript.value.trim();
  els.queueAdd.disabled = !idle;
  els.benchmarkBtn.disabled = !idle;
  els.benchmarkReference.disabled = !idle;
  els.benchmarkCancel.classList.toggle('hidden', next !== 'benchmarking');
  els.forceCpu.disabled = !idle;
  els.exportFormat.disabled = !idle;
  els.transcript.readOnly = !idle;
  els.dropZone.setAttribute('aria-disabled', String(!idle));
  els.dropZone.classList.toggle('opacity-60', !idle);
  renderModelCards();
  renderPresets();
  renderQueue();
  renderSession();

  els.cancelBtn.classList.toggle('hidden', !cancellable);
  els.cancelBtn.disabled = false;
  els.cancelBtn.textContent = 'Cancel';

  document.body.classList.toggle('is-busy', !idle && !recordingNow);
  document.body.classList.toggle('is-recording', recordingNow);
  els.progressPanel.classList.toggle('hidden', idle || recordingNow);

  if (idle) {
    renderRecoveryControls();
    els.downloadProgress.classList.add('hidden');
    els.inferenceProgress.classList.add('hidden');
  }
}

export function updateCounts(): void {
  const text = els.transcript.value;
  const trimmed = text.trim();
  const words = trimmed ? trimmed.split(/\s+/).length : 0;

  const panel = byId<HTMLDetailsElement>('transcript-panel');
  if (trimmed && !panel.dataset.populated) panel.open = true;
  panel.dataset.populated = trimmed ? 'true' : '';
  els.wordCount.textContent = `${words} word${words === 1 ? '' : 's'}`;
  els.charCount.textContent = `${text.length} char${text.length === 1 ? '' : 's'}`;
}
