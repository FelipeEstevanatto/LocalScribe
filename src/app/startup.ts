import { VIDEO_ACCEPT, MEDIA_ACCEPT, formatBytes, isSupportedFile } from '../asr/audio.ts';
import { setupI18n, translateUi } from './i18n.ts';
import { setupAppLocale } from './app-locale.ts';
import type { ModelId } from '../asr/catalog.ts';
import { SUPPORTED_MODELS, getModel, getVariant } from '../asr/catalog.ts';
import { setupDirectory } from './tool-directory.ts';
import type { WebGpuStatus } from '../asr/model.ts';
import { detectWebGPU, clearOtherCachedModel } from '../asr/model.ts';
import { readDeviceProfile } from './capabilities.ts';
import type { AppView } from './app-pages.ts';
import { pageAtPath } from './app-pages.ts';
import { REVERB_LANGUAGES } from '../tts/reverb.ts';
import type { TtsFormat } from '../tts/tts.ts';
import { getVisionTask } from '../vision/vision.ts';
import { PADDLEOCR_VL_CACHE } from '../ocr/paddleocr-vl-storage.ts';
import { clearRecoverySegments, recoveryFile, sameRecoveryFile, setRecoveryEnabled } from '../asr/transcription-recovery.ts';
import { JOB_PRESETS } from '../asr/presets.ts';
import { errorMessage as describeError } from './errors.ts';
import { installApp, registerServiceWorker, resetReceipt, sendReceiptPing, setupInstallPrompt, updateOfflineBadge } from './receipt.ts';
import { applyPreset, applyUrlState, clearAllCache, clearCache, clearModelCacheForId, handleModelSettingsChange, invalidateCacheStatuses, isVariantSupported, loadPreferences, populateModelOptions, preloadModel, refreshCacheStatus, refreshStorageStatus, renderModelCards, renderModelDetails, renderModelPicker, renderPresets, renderWebGpuStatus, revealModelSection, setBackend, setInferenceDevice, showModelPanel, sortModelReference, updatePresetNote } from './model-picker.ts';
import { closeSidebar, focusQueue, legacyTool, navigate, toggleSidebar, viewFromHash } from './router.ts';
import { checkpointQueue, clearAllHistory, downloadQueue, downloadQueueEntry, viewQueueEntry, drawHistory, openHistoryEntry, refreshHistory, removeHistoryEntry, renderExportFormats, renderHistoryControls, renderQueue, renderRecoveryControls, repeatHistory, runQueue, toggleHistory, updateDownloadLabel, warnRecoveryStorage } from '../asr/queue-controller.ts';
import { buildReverbVoice, generateSpeech, invalidateReverbPreview, kokoroMode, loadReverbClip, previewVoice, refreshTtsFormatHint, renderTtsModel, renderVoiceSelection, updateReverbUi, updateTtsCount, warmTinyVoca } from '../tts/tts-controller.ts';
import { clearError, feedInput, setStatus, showError, showToast, updateCounts } from './ui.ts';
import { byId } from './dom.ts';
import { clearVisionResult, loadVisionImage, renderVisionTask, runVisionTask, showVisionPreview, updateVisionComparison } from '../vision/vision-controller.ts';
import { cancelRecording, copyTranscript, downloadTranscript, handleFile, highlightSegmentAtTime, loadSample, resetAudio, resetTranscript, reviewTranscript, scheduleWaveformDraw, startRecording, startWaveformAnimation, stopRecording, stopWaveformAnimation, transcribe, updateTranscriptButtons } from '../asr/transcribe-controller.ts';
import { setupVocabularyControls } from '../asr/vocabulary-ui.ts';
import { detectSpeakers, renameSpeaker, scheduleHistoryEditSave } from '../asr/speakers.ts';
import { runBenchmark } from './benchmark-panel.ts';
import { AUTO_SPEAKERS_KEY, TTS_MODEL_IDS, TTS_TEXT_LIMIT, VIEW_META, entryPage, queueFiles, runtime, state, visionModelByTask, visionPrecisionByModel } from '../main.ts';
import { els } from './dom.ts';
import type { QueueEntry, TtsModelId } from '../main.ts';

export async function init(): Promise<void> {
  registerServiceWorker();
  await setupI18n();
  setupAppLocale();
  applyAcceptLists();

  els.variantCount.textContent = `${SUPPORTED_MODELS.reduce(
    (sum, model) => sum + model.variants.filter(isVariantSupported).length,
    0,
  )} model variants`;

  populateModelOptions();
  loadPreferences();
  const legacyView = viewFromHash();
  const requestedView = legacyView ?? entryPage?.view;
  if (!requestedView || requestedView === 'transcribe') applyUrlState();
  renderModelPicker();
  renderPresets();
  renderExportFormats();
  // Model comparison, research cards, TTS controls, and the Vision task grid
  // are rendered when their view is first opened, not on every app load.
  renderHistoryControls();
  renderRecoveryControls();
  renderQueue();
  els.ttsText.maxLength = TTS_TEXT_LIMIT;
  updateTtsCount();
  els.buildInfo.textContent = 'LocalScribe v1.0.0 · static build';
  bindEvents();
  setupDirectory((view, tool) => navigate(view, { tool }), () => navigate('home'));
  updatePresetNote();
  updateCounts();
  setBackend(null);
  updateOfflineBadge();
  setupInstallPrompt();
  void refreshHistory();
  void sendReceiptPing();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('controllerchange', updateOfflineBadge);
  }

  runtime.webgpuReady = detectWebGPU()
    .then((status) => {
      state.webgpu = status;
      runtime.deviceProfile = readDeviceProfile(status.supported, status.shaderF16);
      renderWebGpuStatus();
      window.dispatchEvent(new Event('localscribe-webgpu-ready'));
      if (runtime.currentView === 'tts') renderTtsModel();
      renderModelPicker();
      updatePresetNote();
      if (runtime.currentView === 'vision') renderVisionTask();
      void refreshCacheStatus();
      return status;
    })
    .catch((error: unknown) => {
      const status: WebGpuStatus = {
        supported: false,
        reason: error instanceof Error ? error.message : 'WebGPU detection failed.',
      };
      state.webgpu = status;
      runtime.deviceProfile = readDeviceProfile(false);
      renderWebGpuStatus();
      window.dispatchEvent(new Event('localscribe-webgpu-ready'));
      if (runtime.currentView === 'tts') renderTtsModel();
      renderModelPicker();
      if (runtime.currentView === 'vision') renderVisionTask();
      return status;
    });

  const startWithSample = (!requestedView || requestedView === 'transcribe') &&
    new URLSearchParams(location.search).get('sample') === '1';
  const legacyQueue = location.hash.startsWith('#/queue');
  const startView = requestedView ?? runtime.initialView;
  const tool = legacyView ? (startView === 'tools' ? legacyTool() : undefined) : entryPage?.tool;
  navigate(startView, { scroll: false, tool, keepSpeechLink: true });
  if (legacyQueue) requestAnimationFrame(focusQueue);

  await Promise.allSettled([refreshCacheStatus(), refreshStorageStatus()]);

  if (startWithSample) {
    navigate('transcribe');
    void loadSample();
  }
}

export function bindEvents(): void {
  document.querySelector('a[href="#main"]')?.addEventListener('click', event => {
    event.preventDefault();
    document.getElementById('main')?.focus();
  });
  els.menuToggle.addEventListener('click', toggleSidebar);
  els.sidebarOverlay.addEventListener('click', closeSidebar);

  document.addEventListener('click', (event) => {
    const link = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-view-link]',
    );
    if (!link || (link instanceof HTMLAnchorElement && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey))) return;
    event.preventDefault();
    const view = link.dataset.viewLink as AppView | undefined;
    if (view && VIEW_META[view]) navigate(view, { tool: link.dataset.routeTool });
  });

  window.addEventListener('popstate', () => {
    if (location.hash) return;
    const entry = pageAtPath(location.pathname);
    navigate(entry?.view ?? 'home', { tool: entry?.tool, keepSpeechLink: true });
  });

  window.addEventListener('hashchange', () => {
    const legacyQueue = location.hash.startsWith('#/queue');
    const view = viewFromHash();
    // An unknown route goes Home and fixes the URL, matching a fresh load,
    // instead of leaving the previous tool under a bad address. In-page
    // anchors (#section) are not routes and are left alone.
    if (!view && location.hash.startsWith('#/')) {
      navigate('home');
      return;
    }
    if (view) navigate(view, { tool: view === 'tools' ? legacyTool() : undefined });
    if (legacyQueue) requestAnimationFrame(focusQueue);
  });

  els.queueAddPage.addEventListener('click', () => {
    if (state.busy !== 'idle') return;
    els.queueInput.click();
  });

  els.audioPlayer.addEventListener('timeupdate', () => {
    highlightSegmentAtTime();
    // The rAF animation already redraws the waveform while playing.
    if (els.audioPlayer.paused) scheduleWaveformDraw();
  });
  els.audioPlayer.addEventListener('seeking', () => {
    highlightSegmentAtTime();
    scheduleWaveformDraw();
  });
  els.audioPlayer.addEventListener('play', startWaveformAnimation);
  els.audioPlayer.addEventListener('pause', stopWaveformAnimation);
  els.audioPlayer.addEventListener('ended', stopWaveformAnimation);

  els.waveform.addEventListener('click', (event) => {
    const audio = state.audio;
    if (!audio) return;
    const rect = els.waveform.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    els.audioPlayer.currentTime = ratio * audio.duration;
    highlightSegmentAtTime();
    scheduleWaveformDraw();
  });

  els.waveform.addEventListener('keydown', (event) => {
    if (!state.audio) return;
    const step = event.shiftKey ? 10 : 2;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const delta = event.key === 'ArrowLeft' ? -step : step;
      els.audioPlayer.currentTime = Math.max(
        0,
        Math.min(
          state.audio.duration,
          els.audioPlayer.currentTime + delta,
        ),
      );
      scheduleWaveformDraw();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      els.audioPlayer.currentTime =
        event.key === 'Home' ? 0 : state.audio.duration;
      scheduleWaveformDraw();
    }
  });

  els.speakersBtn.addEventListener('click', () => void detectSpeakers());
  try { els.autoSpeakers.checked = localStorage.getItem(AUTO_SPEAKERS_KEY) === '1'; } catch { /* storage unavailable */ }
  els.autoSpeakers.addEventListener('change', () => {
    try { localStorage.setItem(AUTO_SPEAKERS_KEY, els.autoSpeakers.checked ? '1' : '0'); } catch { /* storage unavailable */ }
  });

  els.segmentList.addEventListener('click', (event) => {
    const chip = (event.target as HTMLElement).closest<HTMLElement>('[data-speaker-chip]');
    if (chip) {
      renameSpeaker(Number(chip.dataset.speakerChip), chip);
      return;
    }
    const line = (event.target as HTMLElement).closest<HTMLElement>('[data-speaker-line]');
    if (line && runtime.speakerLines) {
      const entry = runtime.speakerLines[Number(line.dataset.speakerLine)];
      if (entry) {
        els.audioPlayer.currentTime = entry.start;
        void els.audioPlayer.play().catch(() => undefined);
      }
      return;
    }
    const row = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-segment-index]',
    );
    if (!row) return;
    const index = Number(row.dataset.segmentIndex);
    const segment = state.segments[index];
    if (!segment) return;
    els.audioPlayer.currentTime = segment.start;
    void els.audioPlayer.play().catch(() => undefined);
    highlightSegmentAtTime();
  });

  document
    .querySelectorAll<HTMLAnchorElement>('a[href="#models"]')
    .forEach((link) =>
      link.addEventListener('click', (event) => {
        event.preventDefault();
        navigate('models');
      }),
    );

  els.ttsSpeed.addEventListener('input', () => {
    els.ttsSpeedValue.textContent = `${Number(els.ttsSpeed.value).toFixed(2)}×`;
  });

  // tiny-voca's first run is dominated by the local Pyodide + phonemizer
  // startup. Begin that work once the user starts typing, so the Generate click
  // usually finds it already warm. Kokoro is not prefetched because its model
  // is much larger.
  els.ttsText.addEventListener('input', warmTinyVoca);

  els.ttsModel.addEventListener('change', () => {
    const value = els.ttsModel.value as TtsModelId;
    runtime.ttsModelId = TTS_MODEL_IDS.includes(value) ? value : 'tiny-voca';
    runtime.ttsLanguage = '';
    els.ttsPreviewAudio.pause();
    els.ttsPreviewAudio.removeAttribute('src');
    els.ttsPreviewAudio.classList.add('hidden');
    els.ttsStatus.textContent = '';
    renderTtsModel();
  });

  els.ttsLanguage.addEventListener('change', () => {
    runtime.ttsLanguage = els.ttsLanguage.value;
    if (runtime.ttsModelId === 'pokka') renderTtsModel();
  });

  els.ttsReverbClip.addEventListener('change', () => {
    void loadReverbClip();
  });

  els.ttsReverbTranscript.addEventListener('input', () => {
    runtime.reverbVoice = null;
    invalidateReverbPreview();
    updateReverbUi();
  });

  els.ttsReverbLanguage.addEventListener('change', () => {
    runtime.reverbLanguage =
      (els.ttsReverbLanguage.value as (typeof REVERB_LANGUAGES)[number]['id']) ||
      'en';
    runtime.reverbVoice = null;
    invalidateReverbPreview();
    updateReverbUi();
  });

  els.ttsReverbBuild.addEventListener('click', () => {
    void buildReverbVoice();
  });

  els.ttsPhonemizer.addEventListener('change', () => {
    runtime.ttsPhonemizerMode =
      els.ttsPhonemizer.value === 'accurate' ? 'accurate' : 'fast';
    if (runtime.ttsEngine) void runtime.ttsEngine.dispose();
    runtime.ttsEngine = null;
    runtime.ttsWarmStarted = false;
    renderTtsModel();
    els.ttsStatus.textContent =
      runtime.ttsPhonemizerMode === 'fast'
        ? 'Fast phonemizer selected. Start typing to warm it up.'
        : 'Accurate dizione phonemizer selected. The first generation loads the local Python runtime.';
    if (els.ttsText.value.trim()) warmTinyVoca();
  });

  els.ttsKokoroDevice.addEventListener('change', () => {
    const mode = els.ttsKokoroDevice.value;
    runtime.kokoroPreference = mode === 'webgpu' || mode === 'wasm-q8' || mode === 'wasm' ? mode : 'auto';
    if (runtime.kokoroEngine) void runtime.kokoroEngine.dispose();
    runtime.kokoroEngine = null;
    els.ttsPreviewAudio.pause();
    els.ttsPreviewAudio.removeAttribute('src');
    els.ttsPreviewAudio.classList.add('hidden');
    renderTtsModel();
    els.ttsStatus.textContent =
      kokoroMode() === 'webgpu'
        ? 'Kokoro will use WebGPU. The first generation downloads the fp32 model.'
        : 'Kokoro will use the CPU/WASM backend.';
  });

  els.ttsFormat.addEventListener('change', () => {
    runtime.ttsFormatId = (els.ttsFormat.value as TtsFormat) || 'mp3';
    refreshTtsFormatHint();
  });
  els.ttsFormat.addEventListener('focus', refreshTtsFormatHint);

  els.ttsGenerateBtn.addEventListener('click', () => {
    void generateSpeech();
  });

  els.visionSourceView.onclick = () => showVisionPreview(false);
  els.visionResultView.onclick = () => showVisionPreview(true);
  byId<HTMLButtonElement>('vision-reset').onclick = () => {
    const task = getVisionTask(runtime.visionTaskId);
    visionModelByTask.set(task.id, task.defaultModel);
    for (const model of task.models) visionPrecisionByModel.delete(model.id);
    runtime.visionDeviceTouched = false;
    els.visionThreshold.value = '0.5';
    els.visionThresholdValue.textContent = '0.50';
    runtime.visionPoints = [];
    clearVisionResult();
    renderVisionTask();
  };

  // Click-to-select: map the click to image pixels and rerun the decoder.
  const addVisionPoint = (event: MouseEvent, positive: boolean) => {
    if (runtime.visionTaskId !== 'select-object' || !runtime.visionSource || runtime.visionBusy) return;
    const rect = els.visionCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = ((event.clientX - rect.left) / rect.width) * runtime.visionSource.width;
    const y = ((event.clientY - rect.top) / rect.height) * runtime.visionSource.height;
    runtime.visionPoints = [...runtime.visionPoints, { x, y, positive }];
    void runVisionTask();
  };
  els.visionCanvas.addEventListener('click', (event) => addVisionPoint(event, !event.shiftKey));
  els.visionCanvas.addEventListener('contextmenu', (event) => {
    if (runtime.visionTaskId !== 'select-object') return;
    event.preventDefault();
    addVisionPoint(event, false);
  });

  els.visionModel.addEventListener('change', () => {
    visionModelByTask.set(runtime.visionTaskId, els.visionModel.value);
    renderVisionTask();
    clearVisionResult();
  });

  els.visionDevice.addEventListener('change', () => {
    runtime.visionDevice =
      els.visionDevice.value === 'webgpu' ? 'webgpu' : 'wasm';
    runtime.visionDeviceTouched = true;
    clearVisionResult();
    renderVisionTask();
  });

  els.visionThreshold.addEventListener('input', () => {
    els.visionThresholdValue.textContent = Number(
      els.visionThreshold.value,
    ).toFixed(2);
  });

  els.visionPrecision.addEventListener('change', () => {
    const value = els.visionPrecision.value;
    visionPrecisionByModel.set(els.visionModel.value, value === 'fp16' || value === 'q8' ? value : 'fp32');
    clearVisionResult();
    renderVisionTask();
  });

  els.visionInput.addEventListener('change', () => {
    const file = els.visionInput.files?.[0];
    els.visionInput.value = '';
    if (file) void loadVisionImage(file);
  });

  els.visionDrop.addEventListener('click', () => {
    if (!runtime.visionBusy && !runtime.visionImageLoading) els.visionInput.click();
  });
  els.visionDrop.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (!runtime.visionBusy && !runtime.visionImageLoading) els.visionDrop.classList.add('is-dragging');
  });
  els.visionDrop.addEventListener('dragleave', () => {
    els.visionDrop.classList.remove('is-dragging');
  });
  els.visionDrop.addEventListener('drop', (event) => {
    event.preventDefault();
    els.visionDrop.classList.remove('is-dragging');
    const file = event.dataTransfer?.files?.[0];
    if (file) void loadVisionImage(file);
  });

  els.visionRun.addEventListener('click', () => {
    void runVisionTask();
  });
  els.visionLoad.addEventListener('click', () => {
    void runVisionTask(true);
  });

  els.visionComparisonSlider.addEventListener('input', updateVisionComparison);

  els.ttsCancelBtn.addEventListener('click', () => {
    runtime.ttsCancelled = true;
    runtime.ttsAbort?.abort();
    els.ttsCancelBtn.disabled = true;
    els.ttsCancelBtn.textContent = 'Cancelling…';
    els.ttsStatus.textContent = 'Stopping after the current sentence…';
  });

  function openAudioFiles(files: FileList | null | undefined) {
    if (!files?.length || state.busy !== 'idle') return;
    if (files.length === 1) {
      void handleFile(files[0]);
      return;
    }
    feedInput(els.queueInput, [...files]);
    els.fileInput.value = '';
  }

  els.fileInput.addEventListener('change', () => openAudioFiles(els.fileInput.files));

  els.dropZone.addEventListener('click', (event) => {
    if (state.busy !== 'idle') return;
    if (event.target === els.fileInput) return;
    els.fileInput.click();
  });

  els.dropZone.addEventListener('keydown', (event) => {
    if (state.busy !== 'idle') return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      els.fileInput.click();
    }
  });

  for (const type of ['dragenter', 'dragover'] as const) {
    els.dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      if (state.busy === 'idle') els.dropZone.classList.add('drag-over');
    });
  }

  for (const type of ['dragleave', 'dragend'] as const) {
    els.dropZone.addEventListener(type, () => {
      els.dropZone.classList.remove('drag-over');
    });
  }

  els.dropZone.addEventListener('drop', (event) => {
    event.preventDefault();
    els.dropZone.classList.remove('drag-over');
    if (state.busy !== 'idle') return;
    openAudioFiles(event.dataTransfer?.files);
  });

  els.removeFileBtn.addEventListener('click', () => {
    if (state.busy !== 'idle') return;
    resetAudio();
    resetTranscript();
    clearError();
    setStatus('Select an audio file to begin.');
  });

  els.transcribeBtn.addEventListener('click', () => {
    void transcribe();
  });

  els.cancelBtn.addEventListener('click', () => {
    if (!state.controller) return;
    state.controller.abort();
    els.cancelBtn.disabled = true;
    els.cancelBtn.textContent = 'Cancelling…';
    els.progressStatus.textContent = 'Stopping after the current step…';
  });

  els.preloadBtn.addEventListener('click', () => {
    void preloadModel();
  });

  els.clearCacheBtn.addEventListener('click', () => {
    void clearCache();
  });

  els.clearAllCacheBtn.addEventListener('click', () => {
    void clearAllCache();
  });

  const referenceHeaders = document.querySelectorAll<HTMLButtonElement>('[data-reference-sort]');
  for (const button of referenceHeaders) {
    button.onclick = () => {
      const header = button.closest('th')!;
      const descending = header.getAttribute('aria-sort') === 'ascending';
      for (const other of referenceHeaders) other.closest('th')!.removeAttribute('aria-sort');
      header.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
      sortModelReference();
    };
  }

  els.modelComparison.addEventListener('click', (event) => {
    if ((event.target as HTMLElement).closest('details')) return;
    if (state.busy !== 'idle') return;
    const row = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-model-id]',
    );
    const modelId = row?.dataset.modelId as ModelId | undefined;
    if (!modelId) return;

    const model = getModel(modelId);
    state.modelId = model.id;
    state.variantId = model.defaultVariant;
    renderModelPicker();
    handleModelSettingsChange();
    revealModelSection('model-inspector');
  });

  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-model-section]')) {
    button.addEventListener('click', () => showModelPanel(button.dataset.modelSection!));
  }

  byId<HTMLSelectElement>('model-sort').addEventListener('change', () => {
    renderModelCards();
    els.modelPicker.scrollTop = 0;
  });
  els.modelSearch.addEventListener('input', renderModelCards);
  els.modelSearch.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    const button = els.modelPicker.querySelector<HTMLButtonElement>('button:enabled');
    if (!button) return;
    event.preventDefault();
    button.focus();
    button.click();
  });
  els.modelPicker.addEventListener('click', (event) => {
    if (state.busy !== 'idle') return;
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-model-id]',
    );
    if (!button) return;
    const modelId = button.dataset.modelId;
    if (!modelId || modelId === state.modelId) return;
    els.modelSelect.value = modelId;
    els.modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
  });

  els.modelPicker.addEventListener('keydown', (event) => {
    const arrows = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 } as const;
    const direction = arrows[event.key as keyof typeof arrows];
    if (direction === undefined && event.key !== 'Home' && event.key !== 'End') return;
    const radios = Array.from(els.modelPicker.querySelectorAll<HTMLButtonElement>('[role="radio"]:enabled'));
    const start = radios.indexOf(event.target as HTMLButtonElement);
    if (start === -1) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? radios.length - 1 : (start + direction + radios.length) % radios.length;
    const modelId = radios[next].dataset.modelId;
    radios[next].click();
    els.modelPicker.querySelector<HTMLButtonElement>(`[data-model-id="${modelId}"]`)?.focus();
  });

  els.modelSelect.addEventListener('change', () => {
    state.modelId = els.modelSelect.value as ModelId;
    state.variantId = getModel(state.modelId).defaultVariant;
    renderModelPicker();
    handleModelSettingsChange();
  });

  for (const select of [els.sessionModelSelect, els.lyricsModelSelect]) {
    select.addEventListener('change', () => {
      if (state.busy !== 'idle') {
        select.value = state.modelId;
        return;
      }
      state.modelId = select.value as ModelId;
      state.variantId = getModel(state.modelId).defaultVariant;
      renderModelPicker();
      handleModelSettingsChange();
    });
  }

  for (const select of [els.variantSelect, els.sessionVariantSelect]) {
    select.addEventListener('change', () => {
      state.variantId = select.value;
      renderModelPicker();
      handleModelSettingsChange();
    });
  }

  els.languageSelect.addEventListener('change', () => {
    state.language = els.languageSelect.value;
    renderModelDetails();
    updatePresetNote();
    handleModelSettingsChange();
  });

  els.batchDecoding.addEventListener('change', () => handleModelSettingsChange());
  els.cleanMode.addEventListener('change', () => {
    handleModelSettingsChange();
  });

  els.downloadedModels.addEventListener('click', (event) => {
    if (state.busy !== 'idle') return;
    const target = event.target as HTMLElement;
    const clearButton = target.closest<HTMLButtonElement>('[data-clear-model]');
    if (clearButton) {
      event.preventDefault();
      void clearModelCacheForId(clearButton.dataset.clearModel as ModelId);
      return;
    }

    const clearOther = target.closest<HTMLButtonElement>('[data-clear-other]');
    if (clearOther) {
      event.preventDefault();
      const row = runtime.otherCachedModels[Number(clearOther.dataset.clearOther)];
      if (row?.cacheName === PADDLEOCR_VL_CACHE && runtime.visionBusy && runtime.visionTaskId === 'ocr-vl') {
        showToast('Wait for PaddleOCR-VL to finish before clearing its files.');
        return;
      }
      if (!row || !window.confirm(`Delete the cached ${row.label} files (${formatBytes(row.bytes)})? They download again on next use.`)) return;
      clearOther.disabled = true;
      void clearOtherCachedModel(row)
        .then(() => {
          invalidateCacheStatuses();
          return Promise.allSettled([refreshCacheStatus(), refreshStorageStatus()]);
        })
        .then(() => showToast(`${row.label} removed from this browser.`))
        .catch((error) => {
          clearOther.disabled = false;
          showError(error);
        });
      return;
    }

    const selectButton = target.closest<HTMLButtonElement>('[data-model-id]');
    if (selectButton) {
      event.preventDefault();
      const modelId = selectButton.dataset.modelId as ModelId;
      const variantId = selectButton.dataset.variantId ?? '';
      state.modelId = modelId;
      state.variantId = getVariant(getModel(modelId), variantId).id;
      renderModelPicker();
      handleModelSettingsChange();
      revealModelSection('model-inspector');
    }
  });

  els.errorDismiss.addEventListener('click', clearError);

  byId('review-btn').addEventListener('click', () => void reviewTranscript());
  els.transcript.addEventListener('input', () => {
    runtime.reviewDecisions = runtime.reviewDecisions.map(value => value === 'done' ? null : value);
    updateCounts();
    updateTranscriptButtons();
    scheduleHistoryEditSave();
  });

  els.copyBtn.addEventListener('click', () => {
    void copyTranscript();
  });

  els.downloadBtn.addEventListener('click', downloadTranscript);

  els.clearBtn.addEventListener('click', () => {
    if (state.busy !== 'idle') return;
    if (state.file) clearRecoverySegments('single', recoveryFile(state.file));
    resetTranscript();
    renderRecoveryControls();
    setStatus('Transcript cleared.');
  });

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      if (state.busy === 'idle' && state.audio) void transcribe();
    }

    if (event.key === 'Escape' && runtime.recording) {
      event.preventDefault();
      cancelRecording();
    }
  });

  els.trySampleInline.addEventListener('click', () => {
    void loadSample();
  });

  els.queueAdd.addEventListener('click', () => {
    if (state.busy !== 'idle') return;
    els.queueInput.click();
  });

  els.queueSettingsChange.addEventListener('click', () => {
    els.sessionStrip.scrollIntoView({ behavior: 'smooth', block: 'center' });
    window.setTimeout(() => els.sessionModelSelect.focus({ preventScroll: true }), 350);
  });

  els.queueInput.addEventListener('change', () => {
    const files = [...(els.queueInput.files ?? [])];
    els.queueInput.value = '';
    if (!files.length) return;

    els.queueStatus.textContent = '';
    let rejected = 0;
    for (const file of files) {
      if (!isSupportedFile(file)) {
        rejected += 1;
        continue;
      }
      const source = recoveryFile(file);
      const matches = (entry: QueueEntry) => !entry.file && sameRecoveryFile(entry.source, source);
      const existing = queueFiles.find((entry) => entry.status !== 'done' && matches(entry))
        ?? queueFiles.find(matches);
      if (existing) existing.file = file;
      else queueFiles.push({ file, source, status: 'queued' });
    }

    checkpointQueue();
    renderQueue();
    if (files.length > rejected) focusQueue();
    if (rejected) {
      showToast(`${rejected} · ${translateUi('Not audio or video')}`);
    } else {
      showToast(`${translateUi('Added to queue')} · ${files.length}`);
    }
  });

  for (const checkbox of [els.transcriptionRecovery, els.queueRecovery]) {
    checkbox.addEventListener('change', () => {
      runtime.recoveryStorageWarning = false;
      if (!setRecoveryEnabled(checkbox.checked)) warnRecoveryStorage();
      if (!checkbox.checked) {
        for (let i = queueFiles.length - 1; i >= 0; i -= 1) {
          if (!queueFiles[i].file && queueFiles[i].status !== 'done') queueFiles.splice(i, 1);
        }
      }
      checkpointQueue();
      renderRecoveryControls();
      renderQueue();
    });
  }

  els.queueClear.addEventListener('click', () => {
    if (runtime.queueRunning) return;
    queueFiles.length = 0;
    clearRecoverySegments('batch');
    checkpointQueue();
    els.queueStatus.textContent = '';
    renderQueue();
  });

  els.queueStart.addEventListener('click', () => {
    void runQueue();
  });
  els.queueCancel.addEventListener('click', () => {
    // First click: finish the current file, then stop. Second click: stop now.
    if (!runtime.queuePauseRequested) {
      runtime.queuePauseRequested = true;
      els.queueCancel.textContent = translateUi('Stop now');
      els.queueStatus.textContent = translateUi('The queue will pause after this file.');
      return;
    }
    state.controller?.abort();
    els.queueCancel.disabled = true;
    els.queueStatus.textContent = translateUi('Stopping the current file…');
  });

  els.queueZip.addEventListener('click', () => void downloadQueue());

  els.queueList.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const retry = target.closest<HTMLButtonElement>('[data-queue-retry]');
    if (retry) {
      const entry = queueFiles[Number(retry.dataset.queueRetry)];
      if (entry?.file) {
        entry.status = 'queued';
        entry.error = undefined;
        void runQueue(entry);
      }
      return;
    }
    const view = target.closest<HTMLButtonElement>('[data-queue-view]');
    if (view) {
      const entry = queueFiles[Number(view.dataset.queueView)];
      if (entry?.text) viewQueueEntry(entry);
      return;
    }
    const download = target.closest<HTMLButtonElement>('[data-queue-download]');
    if (download) {
      const entry = queueFiles[Number(download.dataset.queueDownload)];
      if (entry?.text) downloadQueueEntry(entry);
      return;
    }
    if (runtime.queueRunning) return;
    const button = target.closest<HTMLButtonElement>('[data-queue-remove]');
    const index = Number(button?.dataset.queueRemove);
    if (!button || Number.isNaN(index)) return;
    const [entry] = queueFiles.splice(index, 1);
    els.queueStatus.textContent = '';
    if (entry && !queueFiles.some((other) => sameRecoveryFile(other.source, entry.source))) {
      clearRecoverySegments('batch', entry.source);
    }
    checkpointQueue();
    renderQueue();
  });

  els.recordBtn.addEventListener('click', () => {
    void startRecording();
  });

  els.recordStop.addEventListener('click', () => {
    void stopRecording();
  });

  els.recordCancel.addEventListener('click', () => {
    cancelRecording();
  });

  els.presetRow.addEventListener('click', (event) => {
    if (state.busy !== 'idle') return;
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-preset-id]',
    );
    if (!button) return;
    const preset = JOB_PRESETS.find((entry) => entry.id === button.dataset.presetId);
    if (preset) applyPreset(preset);
  });

  els.exportFormat.addEventListener('change', () => {
    updateDownloadLabel();
  });

  els.polishToggle.addEventListener('change', () => {
    if (els.polishToggle.checked) {
      setStatus('Dictation clean-up will be applied to the next finished transcript.');
    }
  });
  setupVocabularyControls();

  for (const id of ['history-search', 'history-tool', 'history-period']) {
    document.getElementById(id)!.addEventListener('input', drawHistory);
  }
  els.historyEnabled.addEventListener('change', () => {
    void toggleHistory(els.historyEnabled.checked);
  });

  els.historyClear.addEventListener('click', () => {
    void clearAllHistory();
  });

  els.historyList.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const repeat = target.closest<HTMLButtonElement>('[data-repeat]');
    if (repeat) {
      const entry = runtime.historyItems.find(item => item.id === repeat.dataset.repeat);
      if (entry) void repeatHistory(entry).catch(error => showToast(describeError(error)));
      return;
    }
    const remove = target.closest<HTMLButtonElement>('[data-history-delete]');
    if (remove) {
      const id = remove.dataset.historyDelete;
      if (id) void removeHistoryEntry(id);
      return;
    }

    const open = target.closest<HTMLButtonElement>('[data-history-id]');
    if (open) {
      const id = open.dataset.historyId;
      if (id) void openHistoryEntry(id);
    }
  });

  document.getElementById('settings-change-model')!.onclick = () => navigate('models');
  document.getElementById('settings-storage')!.onclick = () => {
    navigate('models');
    showModelPanel('engine-storage');
  };
  els.settingsHistory.addEventListener('change', () => void toggleHistory(els.settingsHistory.checked));
  els.forceCpu.addEventListener('change', () => {
    runtime.deviceChosen = false;
    state.forceCpu = els.forceCpu.checked;
    runtime.audioEditor?.refreshSeparationDevice();
    try { localStorage.setItem('localscribe:force-cpu', state.forceCpu ? '1' : '0'); } catch { /* Session only. */ }
    handleModelSettingsChange();
  });

  els.deviceWebgpu.addEventListener('click', () => {
    setInferenceDevice(false);
  });

  els.deviceCpu.addEventListener('click', () => {
    setInferenceDevice(true);
  });

  els.sessionPreload.addEventListener('click', () => {
    void preloadModel();
  });

  els.sessionCancel.addEventListener('click', () => {
    if (!state.controller) return;
    state.controller.abort();
    els.sessionCancel.disabled = true;
    els.sessionCancel.textContent = 'Cancelling…';
  });

  els.benchmarkBtn.addEventListener('click', () => {
    void runBenchmark();
  });
  els.benchmarkCancel.addEventListener('click', () => state.controller?.abort());

  els.receiptRun.addEventListener('click', () => {
    runtime.receiptArmed = true;
    runtime.receiptBuckets = new Map();
    els.receiptResult.classList.add('hidden');
    els.receiptStatus.textContent =
      'Armed. Start a transcription; the next run will be recorded.';
  });

  els.receiptClear.addEventListener('click', () => {
    resetReceipt();
  });

  els.installApp.addEventListener('click', () => {
    void installApp();
  });

  els.ttsText.addEventListener('input', updateTtsCount);

  els.ttsVoiceGrid.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const preview = target.closest<HTMLButtonElement>('[data-voice-preview]');
    if (preview) {
      const id = preview.dataset.voicePreview;
      if (id) void previewVoice(id);
      return;
    }

    const card = target.closest<HTMLButtonElement>('[data-voice-id]');
    if (!card || runtime.ttsBusy) return;
    const id = card.dataset.voiceId;
    if (!id) return;
    els.ttsVoice.value = id;
    renderVoiceSelection();
  });

  document.getElementById('tts-clear')!.addEventListener('click', () => {
    els.ttsText.value = '';
    updateTtsCount();
    els.ttsText.focus();
  });

  window.addEventListener('beforeunload', (event) => {
    if (state.busy !== 'idle' || runtime.recording) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver(() => {
      if (state.audio) scheduleWaveformDraw();
    });
    observer.observe(els.waveform);
  }
}

export function applyAcceptLists(): void {
  for (const input of document.querySelectorAll<HTMLInputElement>('input[type="file"]')) {
    const accept = input.accept;
    if (input.dataset.accept === 'video' || (/video\//.test(accept) && !/audio\//.test(accept))) input.accept = VIDEO_ACCEPT;
    else if (/audio\/|video\/|\.wav|\.mp3/.test(accept)) input.accept = MEDIA_ACCEPT;
  }
}
