import type { ModelId, SupportedModel, ModelVariant } from '../asr/catalog.ts';
import { WASM_ONLY_PIPELINES, getModel, findModel, getVariant, SUPPORTED_MODELS } from '../asr/catalog.ts';
import type { JobPreset } from '../asr/presets.ts';
import { JOB_PRESETS } from '../asr/presets.ts';
import { modelFit, modelNeedsWebGpu, prefersCompactModel, readDeviceProfile } from './capabilities.ts';
import { formatBytes, formatDuration } from '../asr/audio.ts';
import { batchDecodingLimit, cpuBatchSupported, tdtBatchSupported } from '../asr/batch-policy.ts';
import { AsrClient } from '../asr/asr-client.ts';
import { AppError, isAbortError, errorMessage as describeError } from './errors.ts';
import type { CacheStatus, Backend } from '../asr/model.ts';
import { requestPersistence, getModelCacheStatus, getStorageInfo, clearModelCacheFor, clearModelCache, getModelCacheStatuses, listOtherCachedModels } from '../asr/model.ts';
import { translateUi } from './i18n.ts';
import { clearPaddleOcrVlStorage } from '../ocr/paddleocr-vl-storage.ts';
import { renderEngineStorage } from './app-ux.ts';
import { sharedFfmpeg } from '../audio/audio-ffmpeg.ts';
import { listVideoProjects } from '../video/video-projects.ts';
import { clearError, escapeHtml, loadAudioEditor, setBusy, setStatus, showError, showToast, startJob } from './ui.ts';
import { byId } from './dom.ts';
import { renderQueueSettings } from '../asr/queue-controller.ts';
import { navigate, setPage } from './router.ts';
import { CACHE_STATUS_TTL_MS, CLEAN_KEY, LANGUAGE_KEY, LEGACY_PRESET_KEY, MODEL_KEY, TTS_PLUGINS, VARIANT_KEY, modelCacheStates, runtime, state } from '../main.ts';
import { els } from './dom.ts';


export function modelRunsOnCpu(model = currentModel()): boolean {
  if (model.requiresWebGPU) return false;
  if (state.forceCpu || !state.webgpu.supported || WASM_ONLY_PIPELINES.has(model.pipeline)) return true;
  // A per-model default until the user picks a device in this session.
  return !runtime.deviceChosen && model.preferCpu === true;
}

const reducedLimits = new Map<ModelId, number>();

function supportsBatchDecoding(): boolean {
  if (modelRunsOnCpu()) return cpuBatchSupported(state.modelId, state.variantId);
  return state.webgpu.supported && (currentModel().pipeline === 'cohere-asr' || tdtBatchSupported(state.modelId, state.variantId));
}

function suggestedBatchSize(): number {
  const model = currentModel();
  const limit = batchDecodingLimit(runtime.deviceProfile, state.webgpu, model.id, state.variantId, modelRunsOnCpu());
  return Math.min(limit, reducedLimits.get(model.id) ?? limit);
}

export function currentBatchSize(): number {
  if (!supportsBatchDecoding()) return 1;
  return els.batchDecoding.value === 'auto' ? suggestedBatchSize() : Number(els.batchDecoding.value) || 1;
}

export function reduceBatchSize(limit: number): void {
  reducedLimits.set(state.modelId, limit);
  renderSession();
  showToast(limit === 1 ? 'Retrying one segment at a time.' : 'Retrying with up to ' + limit + ' segments per batch.');
}

export function renderSessionStatus(
  text: string,
  tone: 'idle' | 'busy' | 'ready' | 'warn',
): void {
  els.sessionStatus.textContent = text;
  const dot = els.sessionStatusDot;
  dot.classList.remove('is-ready', 'is-busy', 'is-warn');
  if (tone === 'ready') dot.classList.add('is-ready');
  else if (tone === 'busy') dot.classList.add('is-busy');
  else if (tone === 'warn') dot.classList.add('is-warn');
}

export function renderSession(): void {
  const model = currentModel();
  const variant = currentVariant();
  const fit = modelFit(model, variant, runtime.deviceProfile);
  const status = modelCacheStates.get(variantCacheKey(model.id, variant.id));
  const loaded =
    state.engine?.modelId === model.id &&
    state.engine.variantId === variant.id;

  els.sessionModel.textContent = model.name;
  els.sessionModelSelect.value = model.id;
  els.lyricsModelSelect.value = model.id;
  els.sessionDetail.textContent = `${variant.label} · ${model.bestFor}`;
  setBadge(els.sessionFit, fit.label, fit.tone);
  els.sessionFit.title = fit.detail;

  if (state.engine?.modelId === model.id) {
    setBadge(els.sessionCache, 'Ready now', 'good');
  } else if (status?.cached) {
    setBadge(els.sessionCache, 'Cached', 'good');
  } else if (status && status.filesCached > 0) {
    setBadge(els.sessionCache, 'Partial', 'warn');
  } else if (status) {
    setBadge(els.sessionCache, 'Not cached', 'muted');
  } else {
    setBadge(els.sessionCache, 'Checking…', 'muted');
  }

  const needsWebGpu = modelNeedsWebGpu(model, state.webgpu);
  const webgpuAvailable = state.webgpu.supported && !needsWebGpu;
  const webgpuOnly = Boolean(model.requiresWebGPU);
  const wasmOnly = WASM_ONLY_PIPELINES.has(model.pipeline);
  const onCpu = modelRunsOnCpu();
  els.batchDecodingField.classList.toggle('hidden', !supportsBatchDecoding() || (!webgpuAvailable && !onCpu));
  if (supportsBatchDecoding()) {
    const limit = suggestedBatchSize();
    els.batchDecoding.options[0].textContent = translateUi('Automatic') + ' · ' + (limit === 1 ? translateUi('Off') : limit);
  }
  // Moonshine and Whisper always run on WASM; do not show WebGPU as active.
  els.deviceWebgpu.disabled = state.busy !== 'idle' || !webgpuAvailable || wasmOnly;
  els.deviceWebgpu.title = wasmOnly ? 'This model runs on the CPU (WASM) only.' : '';
  // A WebGPU-only model cannot run on the CPU, so the toggle shows WebGPU
  // as the active device and explains why CPU is unavailable.
  els.deviceCpu.disabled = state.busy !== 'idle' || webgpuOnly;
  els.deviceCpu.title = webgpuOnly ? 'This model requires WebGPU and cannot run on the CPU.' : '';
  els.deviceWebgpu.setAttribute('aria-pressed', String(webgpuAvailable && !onCpu));
  els.deviceCpu.setAttribute('aria-pressed', String(onCpu));

  if (state.busy === 'loading') {
    renderSessionStatus('Loading model…', 'busy');
  } else if (state.busy === 'transcribing') {
    renderSessionStatus('Transcribing…', 'busy');
  } else if (state.busy === 'decoding') {
    renderSessionStatus('Decoding audio…', 'busy');
  } else if (loaded) {
    renderSessionStatus('Ready', 'ready');
  } else if (needsWebGpu) {
    renderSessionStatus('WebGPU required', 'warn');
  } else if (status?.cached) {
    renderSessionStatus('Cached · ready to load', 'idle');
  } else if (status && status.filesCached > 0) {
    renderSessionStatus('Partial download', 'warn');
  } else if (state.webgpu.supported) {
    renderSessionStatus('Not loaded', 'idle');
  } else {
    renderSessionStatus('WASM CPU', 'idle');
  }

  els.sessionModelSelect.disabled = state.busy !== 'idle';
  els.sessionVariantSelect.disabled = state.busy !== 'idle';
  els.sessionPreload.disabled =
    state.busy !== 'idle' ||
    needsWebGpu;
  setButtonLabel(
    els.sessionPreload,
    state.busy === 'loading'
      ? 'Loading…'
      : loaded
        ? 'Reload model'
        : status?.cached
          ? 'Load model'
          : 'Download & load',
  );

  const cached = Boolean(status?.cached);
  els.downloadHint.textContent =
    needsWebGpu
      ? webGpuRequirement(model)
      : cached
        ? 'Model is cached. This run loads from disk.'
        : `First run downloads about ${formatBytes(variant.approxBytes)} from Hugging Face.`;

}

export function currentModel(): SupportedModel {
  return getModel(state.modelId);
}

export function scrollToSelectedModel(): void {
  const selected = els.modelPicker.querySelector<HTMLElement>('[aria-checked="true"]');
  if (!selected) return;
  const top = selected.getBoundingClientRect().top - els.modelPicker.getBoundingClientRect().top;
  if (top < 0 || top + selected.offsetHeight > els.modelPicker.clientHeight) {
    els.modelPicker.scrollTop += top - (els.modelPicker.clientHeight - selected.offsetHeight) / 2;
  }
}

export function showModelPanel(id: string): void {
  els.modelChart.querySelector('audio')?.pause();
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-model-section]')) {
    const active = button.dataset.modelSection === id;
    button.setAttribute('aria-pressed', String(active));
    byId<HTMLElement>(button.dataset.modelSection!).hidden = !active;
  }
  if (id === 'engine-storage') renderModelsStorage();
  if (id === 'att-extra') {
    renderModelComparison();
  }
}

export function revealModelSection(id: string): void {
  if (id === 'model-inspector') showModelPanel('models');
  const section = document.getElementById(id);
  if (id === 'model-inspector' && els.modelSearch.value) {
    els.modelSearch.value = '';
    renderModelCards();
  }
  scrollToSelectedModel();
  section?.focus({ preventScroll: true });
  section?.scrollIntoView({ block: 'nearest' });
}

export function currentVariant(): ModelVariant {
  return getVariant(currentModel(), state.variantId);
}

export function webGpuRequirement(model: SupportedModel): string {
  return model.requiresWebGPU === 'shader-f16'
    ? 'This model requires WebGPU with shader-f16 support.'
    : 'This model requires WebGPU and will not run in this browser.';
}

export function isVariantSupported(variant: ModelVariant): boolean {
  return variant.approxBytes < 2_000_000_000;
}

export function languageCountLabel(model: SupportedModel): string {
  if (model.languageCount === 1) return 'English';
  return `${model.languageCount.toLocaleString()}${model.languageCount >= 1000 ? '+' : ''} languages`;
}

export function variantCacheKey(modelId: ModelId, variantId: string): string {
  return `${modelId}:${variantId}`;
}

export function modelCardVariant(model: SupportedModel): ModelVariant {
  return model.id === state.modelId
    ? currentVariant()
    : getVariant(model, model.defaultVariant);
}

export function currentClean(): boolean {
  return currentModel().cleanMode && els.cleanMode.checked;
}

export function populateModelOptions(): void {
  els.modelSelect.replaceChildren();
  els.sessionModelSelect.replaceChildren();

  const rich = CSS.supports('appearance', 'base-select');
  if (rich) {
    const button = document.createElement('button');
    button.type = 'button';
    button.append(document.createElement('selectedcontent'));
    els.sessionModelSelect.append(button);
  }

  for (const model of SUPPORTED_MODELS) {
    const variant = getVariant(model, model.defaultVariant);
    const label = `${model.name} · ${languageCountLabel(model)} · ${formatBytes(
      variant.approxBytes,
    )}`;

    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = label;
    els.modelSelect.append(option);

    const sessionOption = document.createElement('option');
    sessionOption.value = model.id;
    if (rich) {
      const device = model.requiresWebGPU ? 'WebGPU' : WASM_ONLY_PIPELINES.has(model.pipeline) ? 'CPU' : 'CPU / WebGPU';
      sessionOption.innerHTML = `<span><strong>${escapeHtml(model.name)}</strong>
        <small>${escapeHtml(languageCountLabel(model))}</small>
        <small class="model-purpose">${escapeHtml(model.bestFor)}</small></span>
        <span class="model-size">${formatBytes(variant.approxBytes)}<small>${device}</small></span>`;
    } else {
      sessionOption.textContent = label;
    }
    els.sessionModelSelect.append(sessionOption);
  }

  els.modelSelect.value = state.modelId;
  els.lyricsModelSelect.replaceChildren(...Array.from(els.sessionModelSelect.children, child => child.cloneNode(true)));
  els.sessionModelSelect.value = state.modelId;
}

export function renderModelPicker(): void {
  const model = currentModel();
  const availableVariants = model.variants.filter(isVariantSupported);

  if (!availableVariants.some((variant) => variant.id === state.variantId)) {
    state.variantId = availableVariants[0]?.id ?? model.defaultVariant;
  }

  for (const option of [...els.sessionModelSelect.options, ...els.lyricsModelSelect.options]) {
    const size = option.querySelector('.model-size');
    if (!size) continue;
    const item = getModel(option.value as ModelId);
    const bytes = item.id === model.id ? currentVariant().approxBytes : getVariant(item, item.defaultVariant).approxBytes;
    const label = formatBytes(bytes);
    if (size.firstChild?.textContent !== label) size.firstChild!.textContent = label;
  }
  els.modelSelect.value = model.id;
  els.variantSelect.replaceChildren();

  for (const variant of availableVariants) {
    const option = document.createElement('option');
    option.value = variant.id;
    option.textContent = variant.label;
    els.variantSelect.append(option);
  }

  els.variantSelect.value = state.variantId;
  els.variantField.classList.toggle('hidden', availableVariants.length <= 1);
  els.sessionVariantSelect.replaceChildren(
    ...availableVariants.map((variant) => new Option(variant.label, variant.id)),
  );
  els.sessionVariantSelect.value = state.variantId;
  els.sessionVariantSelect.classList.toggle('hidden', availableVariants.length <= 1);
  els.cleanModeField.classList.toggle('hidden', !model.cleanMode);
  els.cleanMode.disabled = state.busy !== 'idle' || !model.cleanMode;
  if (!model.cleanMode) els.cleanMode.checked = false;

  const languageOptions = model.languageOptions ?? [];
  els.languageField.classList.toggle('hidden', languageOptions.length === 0);
  els.languageSelect.replaceChildren();

  if (languageOptions.length > 0) {
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = 'Auto-detect';
    els.languageSelect.append(auto);

    for (const language of languageOptions) {
      const option = document.createElement('option');
      option.value = language;
      option.textContent = language;
      els.languageSelect.append(option);
    }

    if (!languageOptions.includes(state.language)) state.language = '';
    els.languageSelect.value = state.language;
  } else {
    state.language = '';
  }

  renderModelDetails();
  if (runtime.currentView === 'models' && !els.attExtra.hidden) renderModelComparison();
  renderModelCards();
  renderPresets();
  renderSession();
  updatePresetNote();
}

export function renderModelDetails(): void {
  const model = currentModel();
  const variant = currentVariant();
  const fit = modelFit(model, variant, runtime.deviceProfile);
  const languagesOpen = els.modelSpecifications.querySelector('details')?.open ?? false;

  els.modelDetails.innerHTML = `
    <div class="model-details-header">
      <div class="min-w-0">
        <h3 id="selected-model-heading" class="text-xl font-semibold tracking-tight text-white sm:text-2xl">${model.name}</h3>
        <div class="mt-2 flex flex-wrap items-center gap-2">
          <span class="text-sm font-medium text-indigo-200">${model.bestFor}</span>
          ${model.recommended ? '<span class="badge badge-good">Recommended</span>' : ''}
        </div>
      </div>
      <a
        class="justify-self-start whitespace-nowrap text-xs font-medium text-indigo-300 underline decoration-indigo-300/40 underline-offset-2 hover:text-white"
        href="https://huggingface.co/${model.repo}"
        target="_blank"
        rel="noreferrer"
      >Model card ↗</a>
    </div>
    <div class="mt-3 flex flex-wrap items-center gap-2" role="status">
      <span id="model-status-badge" class="badge badge-muted">Checking…</span>
      <span id="model-status-detail" class="text-xs leading-relaxed text-slate-400">Checking Cache Storage…</span>
    </div>
  `;
  byId<HTMLElement>('model-notes').innerHTML = `
    <p>${model.description}</p>
    <p>${model.family} · ${formatRelease(model.release)} · <a href="${model.licenseUrl}" target="_blank" rel="noreferrer">${model.license}</a></p>
  `;
  els.modelSpecifications.innerHTML = `
    <dl class="model-facts">
      <div>
        <dt class="field-label">Download size</dt>
        <dd>${formatBytes(variant.approxBytes)}</dd>
      </div>
      <div>
        <dt class="field-label">Languages</dt>
        <dd>${languageCountLabel(model)}</dd>
      </div>
      <div>
        <dt class="field-label">Error rate</dt>
        <dd>${model.wer}</dd>
      </div>
      <div>
        <dt class="field-label">Device fit</dt>
        <dd>
          <span class="${fit.tone === 'warn' ? 'text-amber-300' : 'text-emerald-300'}">${fit.label}</span>
          <span class="block text-slate-400">${fit.detail}</span>
        </dd>
      </div>
    </dl>
    ${model.languageCount > 1 ? `
      <details class="mt-3 text-xs leading-relaxed text-slate-300" ${languagesOpen ? 'open' : ''}>
        <summary class="cursor-pointer font-medium text-indigo-200">Supported languages</summary>
        <p class="mt-1">${model.languagesDetail.join(', ')}</p>
        ${model.dialects?.length ? `<p class="mt-1 text-slate-400">Chinese dialects · ${model.dialects.join(', ')}</p>` : ''}
      </details>` : ''}
  `;

  renderSelectedModelStatus(modelCacheStates.get(variantCacheKey(model.id, variant.id)));
}

export function renderModelCards(): void {
  const normalize = (text: string) => text.toLocaleLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
  const query = normalize(els.modelSearch.value.trim());
  const visible = query ? SUPPORTED_MODELS.filter((model) => {
    const languages = [...model.languagesDetail, ...(model.dialects ?? [])];
    const searchable = normalize([model.name, model.family, model.bestFor, ...languages, ...languages.map(translateUi)].join(' '));
    return query.split(/\s+/).every((term) => searchable.includes(term));
  }) : [...SUPPORTED_MODELS];
  const order = byId<HTMLSelectElement>('model-sort').value;
  if (order === 'size') visible.sort((a, b) => modelCardVariant(a).approxBytes - modelCardVariant(b).approxBytes);
  if (order === 'name') visible.sort((a, b) => a.name.localeCompare(b.name));
  if (order === 'languages') visible.sort((a, b) => b.languageCount - a.languageCount);
  byId<HTMLElement>('model-count').textContent = String(visible.length);
  const focused = document.activeElement instanceof HTMLButtonElement && els.modelPicker.contains(document.activeElement)
    ? document.activeElement.dataset.modelId
    : undefined;
  const tabbable = visible.some(({ id }) => id === state.modelId) ? state.modelId : visible[0]?.id;
  els.modelSearchEmpty.classList.toggle('hidden', visible.length > 0);
  const selectedHasFiles = currentModel().variants.some(({ id }) => {
    const status = modelCacheStates.get(variantCacheKey(state.modelId, id));
    return status?.cached || (status?.filesCached ?? 0) > 0;
  });
  els.clearCacheBtn.disabled = state.busy !== 'idle' || !selectedHasFiles;

  els.modelPicker.innerHTML = visible.map((model) => {
    const variant = modelCardVariant(model);
    const status = modelCacheStates.get(variantCacheKey(model.id, variant.id));
    const selected = model.id === state.modelId;
    const loaded =
      state.engine?.modelId === model.id &&
      state.engine.variantId === variant.id;
    const blocked = modelNeedsWebGpu(model, state.webgpu);
    let badge = '';
    let tone = '';

    if (loaded) {
      badge = 'Ready now';
      tone = 'badge-good';
    } else if (blocked) {
      badge = 'WebGPU needed';
      tone = 'badge-warn';
    } else if (status?.available === false) {
      badge = 'Cache unavailable';
      tone = 'badge-warn';
    } else if (status?.cached) {
      badge = 'Cached';
      tone = 'badge-good';
    } else if (status && status.filesCached > 0) {
      badge = 'Partial';
      tone = 'badge-warn';
    }

    return `
      <button
        type="button"
        role="radio"
        aria-checked="${selected}"
        data-model-id="${model.id}"
        tabindex="${model.id === tabbable ? '0' : '-1'}"
        ${state.busy === 'idle' ? '' : 'disabled'}
        class="model-option"
      >
        <span class="min-w-0">
          <span class="model-option-name">${model.name}</span>
          <span class="model-option-summary">${languageCountLabel(model)} · ${formatBytes(variant.approxBytes)}</span>
        </span>
        ${badge ? `<span class="badge ${tone}">${badge}</span>` : selected ? '<span class="model-check" aria-hidden="true">✓</span>' : ''}
      </button>
    `;
  }).join('');
  if (focused) els.modelPicker.querySelector<HTMLButtonElement>(`[data-model-id="${focused}"]`)?.focus({ preventScroll: true });
}

export function renderSelectedModelStatus(status?: CacheStatus): void {
  const badge = document.getElementById('model-status-badge');
  const detail = document.getElementById('model-status-detail');
  if (!badge || !detail) return;

  const model = currentModel();
  const variant = currentVariant();
  renderSession();
  const loaded =
    state.engine?.modelId === model.id &&
    state.engine.variantId === variant.id;
  const blocked = modelNeedsWebGpu(model, state.webgpu);

  if (loaded) {
    setBadge(badge, 'Ready now', 'good');
    const gpuLabel = model.requiresWebGPU === 'shader-f16' ? 'WebGPU' : 'WebGPU + WASM';
    const backend = state.engine?.backend === 'webgpu' ? gpuLabel : 'WASM CPU';
    detail.textContent = `Loaded and validated · ${backend}`;
    return;
  }

  if (blocked) {
    setBadge(badge, 'WebGPU required', 'warn');
    detail.textContent = webGpuRequirement(model);
    return;
  }

  if (!status) {
    setBadge(badge, 'Checking…', 'muted');
    detail.textContent = 'Checking Cache Storage…';
    return;
  }

  if (status.available === false) {
    setBadge(badge, 'Cache unavailable', 'warn');
    detail.textContent = 'This browser does not allow Cache Storage here.';
  } else if (status.cached) {
    setBadge(badge, 'Cached', 'good');
    detail.textContent = `${formatBytes(status.bytes)} downloaded · ready to load`;
  } else if (status.filesCached > 0) {
    setBadge(badge, 'Partial', 'warn');
    detail.textContent = `${formatBytes(status.bytes)} cached · ${formatBytes(
      Math.max(0, variant.approxBytes - status.bytes),
    )} remaining`;
  } else {
    setBadge(badge, 'Not cached', 'muted');
    detail.textContent = 'Download once to use this model offline.';
  }
}

export function sortModelReference(): void {
  const header = document.querySelector('.model-reference th[aria-sort]');
  if (!header) return;
  const key = header.querySelector('button')!.dataset.referenceSort;
  const multiplier = header.getAttribute('aria-sort') === 'descending' ? -1 : 1;
  const value = (row: HTMLTableRowElement) => {
    const model = getModel(row.dataset.modelId as ModelId);
    switch (key) {
      case 'languages': return model.languageCount;
      case 'size': return getVariant(model, model.defaultVariant).approxBytes;
      case 'error': return Number.parseFloat(model.wer);
      case 'release': return model.release;
      default: return model.name;
    }
  };
  const rows = Array.from(els.modelComparison.rows);
  rows.sort((a, b) => {
    const left = value(a), right = value(b);
    return multiplier * (typeof left === 'number' && typeof right === 'number'
      ? left - right : String(left).localeCompare(String(right)));
  });
  els.modelComparison.append(...rows);
}

export function renderModelComparison(): void {
  els.modelComparison.innerHTML = SUPPORTED_MODELS.map((model) => {
    const variant = getVariant(model, model.defaultVariant);
    const languages = model.languagesDetail.join(', ');
    const selected = model.id === state.modelId;
    return `
      <tr
        data-model-id="${model.id}"
        class="cursor-pointer align-top transition hover:bg-white/5 ${
          selected ? 'bg-indigo-500/[0.06]' : ''
        }"
        title="Select ${model.name}"
      >
        <td class="px-3 py-2">
          <button type="button" class="text-left font-medium text-slate-200 hover:text-white hover:underline" aria-label="Select ${model.name}">${model.name}</button>
          ${model.recommended ? '<span class="ml-1.5 rounded bg-emerald-400/10 px-1 py-0.5 text-[8px] font-semibold uppercase tracking-wide text-emerald-300">Recommended</span>' : ''}
        </td>
        <td class="max-w-[260px] px-3 py-2 text-slate-400"><details><summary>${languageCountLabel(model)}</summary>${languages}</details></td>
        <td class="whitespace-nowrap px-3 py-2 font-mono text-slate-300">${formatBytes(variant.approxBytes)}</td>
        <td class="px-3 py-2 text-slate-400">${model.wer}</td>
        <td class="whitespace-nowrap px-3 py-2 text-slate-400">${formatRelease(model.release)}</td>
      </tr>
    `;
  }).join('');

  sortModelReference();
  if (runtime.currentView === 'models') renderPerformanceChart();
}

export function renderPerformanceChart(): void {
  void import('./model-chart.ts').then(({ renderModelChart }) => {
    if (runtime.currentView !== 'models' || els.attExtra.hidden) return;
    renderModelChart(els.modelChart, {
      onOpenOcr: () => navigate('vision', { tool: 'ocr-vl' }),
      onSeparate: (mode, engine = 'demucs') => {
        navigate('audio', { tool: 'remover' });
        void loadAudioEditor().then(studio => {
          if (runtime.currentView !== 'audio') return;
          els.viewAudio.querySelector<HTMLButtonElement>(`[data-stem-mode="${mode}"]`)?.click();
          studio.chooseEngine(engine);
        }).catch(error => showToast(describeError(error)));
      },
      onTrial: id => {
        if (id === 'ocr' || id === 'page-layout') {
          navigate('vision', { tool: id });
          return;
        }
        navigate('audio', { tool: 'effects' });
        void loadAudioEditor().then(() => {
          if (runtime.currentView !== 'audio') return;
          const model = byId<HTMLSelectElement>('studio-repair-model');
          const section = model.closest('details')!;
          section.open = true;
          const option = model.querySelector<HTMLOptionElement>(`option[value="${id}"]`);
          if (option?.disabled) {
            showToast(id === 'isolator'
              ? 'Voice Isolator v1.5 needs WebGPU. Use Chrome or Edge with hardware acceleration enabled.'
              : 'This model needs WebGPU in this browser.');
            model.scrollIntoView({ block: 'center' });
            return;
          }
          model.value = id;
          model.dispatchEvent(new Event('change'));
          model.scrollIntoView({ block: 'center' });
        }).catch(error => showToast(describeError(error)));
      },
      selectedModelId: state.modelId,
      selectedVoiceId: runtime.ttsModelId,
      onSelectVoice: (id, language) => {
        if (els.ttsModel.disabled) return;
        navigate('tts');
        els.ttsModel.value = id;
        els.ttsModel.dispatchEvent(new Event('change'));
        if (language) {
          const picker = id === 'reverb' ? els.ttsReverbLanguage : els.ttsLanguage;
          picker.value = language;
          picker.dispatchEvent(new Event('change'));
        }
      },
      onSelectModel: (modelId, variant, language) => {
        if (state.busy !== 'idle') return;
        const model = getModel(modelId as ModelId);
        state.modelId = model.id;
        state.variantId = variant ?? model.defaultVariant;
        if (language !== undefined) state.language = language;
        renderModelPicker();
        handleModelSettingsChange();
        revealModelSection('model-inspector');
      },
    });
  }).catch((error) => showToast(describeError(error)));
}

export function formatRelease(value: string): string {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
}

export function loadPreferences(): void {
  try {
    state.forceCpu = els.forceCpu.checked = localStorage.getItem('localscribe:force-cpu') === '1';
    const savedModel = localStorage.getItem(MODEL_KEY);
    const savedVariant = localStorage.getItem(VARIANT_KEY);
    const legacyPreset = localStorage.getItem(LEGACY_PRESET_KEY);
    const compact = prefersCompactModel(readDeviceProfile('gpu' in navigator));

    const model = findModel(savedModel);

    const preferredVariant = (entry: SupportedModel): string => {
      if (savedVariant && entry.variants.some((variant) => variant.id === savedVariant)) return savedVariant;
      if (compact && entry.variants.some((variant) => variant.id === 'q8')) return 'q8';
      return entry.defaultVariant;
    };

    if (model) {
      state.modelId = model.id;
      state.variantId = preferredVariant(model);
    } else if (legacyPreset === 'compact' || legacyPreset === 'full') {
      state.modelId = 'fluid-pro';
      state.variantId = legacyPreset;
    } else if (compact) {
      state.modelId = 'whisper-tiny-timestamped';
      state.variantId = 'q8';
    }

    const savedLanguage = localStorage.getItem(LANGUAGE_KEY) ?? '';
    state.language = currentModel().languageOptions?.includes(savedLanguage)
      ? savedLanguage
      : '';

    els.cleanMode.checked =
      currentModel().cleanMode && localStorage.getItem(CLEAN_KEY) === '1';

    // Retain the smaller CPU download for compact devices without WebGPU.
    runtime.kokoroCpuDefault = compact ? 'wasm-q8' : 'wasm';
  } catch {
    // Storage can be disabled; defaults are fine.
  }
}

export function savePreferences(): void {
  try {
    localStorage.setItem(MODEL_KEY, state.modelId);
    localStorage.setItem(VARIANT_KEY, state.variantId);
    localStorage.setItem(LANGUAGE_KEY, state.language);
    localStorage.setItem(CLEAN_KEY, els.cleanMode.checked ? '1' : '0');
  } catch {
    // Best effort.
  }
}

export function updatePresetNote(): void {
  const model = currentModel();
  const variant = currentVariant();
  let note = variant.note;

  if (model.id === 'fluid-pro') {
    note += ' The Compact variant fits the browser. Full precision needs a runtime that can memory-map its 2.59 GB weight file.';
  }

  if (!state.webgpu.supported && model.id === 'fluid-pro') {
    note +=
      ' Without WebGPU, Fluid Speech Pro runs on the multi-threaded CPU backend and is still much slower than Fluid Speech Mini or Parakeet Redux on this machine.';
  }

  if (
    variant.approxBytes > 1_000_000_000 &&
    !model.requiresWebGPU
  ) {
    if (!state.webgpu.supported) {
      note +=
        ' WebGPU is unavailable in this browser, so this large model runs on the CPU; watch memory use and prefer Compact.';
    }

    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (typeof memory === 'number' && memory > 0 && memory < 8) {
      note += ` This device reports about ${memory} GB of RAM; a smaller model is the safer choice.`;
    }
  }

  els.presetNote.textContent = note;
}

export async function refreshCacheStatus(): Promise<void> {
  const requestId = ++runtime.cacheRequestId;
  const model = currentModel();
  const variant = currentVariant();

  try {
    const status = await getModelCacheStatus(model.id, variant.id, currentClean());
    if (requestId !== runtime.cacheRequestId) return;

    state.cacheAvailable = status.available;
    modelCacheStates.set(variantCacheKey(model.id, variant.id), status);
    renderSelectedModelStatus(status);
    renderModelCards();
    updatePresetNote();

    const blocked = modelNeedsWebGpu(model, state.webgpu);

    if (blocked) {
      setTone(els.cacheStatus, 'WebGPU required', 'warn');
      setButtonLabel(els.preloadBtn, 'WebGPU required');
    } else if (!status.available) {
      setTone(els.cacheStatus, 'Unavailable', 'warn');
      setButtonLabel(els.preloadBtn, 'Download model');
    } else if (status.cached) {
      setTone(els.cacheStatus, `Cached · ${formatBytes(status.bytes)}`, 'good');
      setButtonLabel(els.preloadBtn, 'Load cached model');
    } else if (status.filesCached > 0) {
      setTone(els.cacheStatus, `Partial · ${formatBytes(status.bytes)}`, 'warn');
      setButtonLabel(els.preloadBtn, 'Resume download');
    } else {
      setTone(els.cacheStatus, 'Not cached', 'muted');
      setButtonLabel(els.preloadBtn, 'Download model');
    }

    els.preloadBtn.disabled = state.busy !== 'idle' || blocked;
    void refreshDownloadedModels();
  } catch {
    if (requestId !== runtime.cacheRequestId) return;
    state.cacheAvailable = false;
    modelCacheStates.delete(variantCacheKey(model.id, variant.id));
    renderModelCards();
    updatePresetNote();
    const badge = document.getElementById('model-status-badge');
    const detail = document.getElementById('model-status-detail');
    if (badge) setBadge(badge, 'Cache unavailable', 'warn');
    if (detail) detail.textContent = 'This browser does not allow Cache Storage here.';
    setTone(els.cacheStatus, 'Unavailable', 'warn');
    els.clearCacheBtn.disabled = true;
    els.clearAllCacheBtn.disabled = true;
  }
}

export async function refreshDownloadedModels(): Promise<void> {
  const now = Date.now();
  if (runtime.cacheStatusScan) return runtime.cacheStatusScan;
  if (
    runtime.cacheStatusSnapshotAt &&
    now - runtime.cacheStatusSnapshotAt < CACHE_STATUS_TTL_MS &&
    modelCacheStates.size > 0
  ) {
    return;
  }

  runtime.cacheStatusScan = (async () => {
    const targets = SUPPORTED_MODELS.flatMap((model) =>
      model.variants.filter(isVariantSupported).map((variant) => ({
        model,
        variant,
        clean: model.cleanMode ? currentClean() : false,
      })),
    );
    const statuses = await getModelCacheStatuses(
      targets.map(({ model, variant, clean }) => ({
        modelId: model.id,
        variantId: variant.id,
        clean,
      })),
    );

    const entries: Array<{
      model: SupportedModel;
      variant: ModelVariant;
      bytes: number;
      cached: boolean;
    }> = [];
    targets.forEach(({ model, variant }, index) => {
      const status = statuses[index];
      modelCacheStates.set(variantCacheKey(model.id, variant.id), status);
      if (status.bytes > 0 || status.cached) {
        entries.push({ model, variant, bytes: status.bytes, cached: status.cached });
      }
    });

    entries.sort((a, b) =>
      a.model.name === b.model.name
        ? a.variant.label.localeCompare(b.variant.label)
        : a.model.name.localeCompare(b.model.name),
    );

    runtime.speechCachedBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (!entries.length) {
      renderModelCards();
      els.downloadedModels.innerHTML =
        '<p class="storage-empty">Nothing downloaded yet. Models appear here after their first download.</p>';
      els.clearAllCacheBtn.disabled = true;
      runtime.cacheStatusSnapshotAt = Date.now();
      await appendOtherCachedModels(true);
      return;
    }

    els.downloadedModels.innerHTML = '<p class="downloaded-group">Speech models</p>' + entries
      .map(({ model, variant, bytes, cached }) => {
        const loaded =
          state.engine?.modelId === model.id &&
          state.engine.variantId === variant.id;
        const badge = loaded ? 'Ready now' : cached ? 'Cached' : 'Partial';
        const tone = loaded || cached ? 'badge-good' : 'badge-warn';
        return `
        <div class="downloaded-row">
          <button type="button" class="min-w-0 flex-1 text-left" data-model-id="${model.id}" data-variant-id="${variant.id}">
            <span class="flex items-center gap-2">
              <span class="truncate text-xs font-medium text-slate-200">${model.name}</span>
              <span class="badge ${tone}">${badge}</span>
            </span>
            <span class="mt-0.5 block truncate text-[10px] text-slate-400">${variant.label}${cached ? '' : ' · download can resume'}</span>
          </button>
          <span class="downloaded-size">${formatBytes(bytes)}</span>
          <button type="button" class="icon-btn shrink-0" data-clear-model="${model.id}" aria-label="Delete cached ${model.name}">
            <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
              <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v5M14 11v5" />
            </svg>
          </button>
        </div>
      `;
      })
      .join('');

    renderModelCards();
    els.clearAllCacheBtn.disabled = state.busy !== 'idle';
    runtime.cacheStatusSnapshotAt = Date.now();
    await appendOtherCachedModels(false);
  })();

  try {
    await runtime.cacheStatusScan;
  } finally {
    runtime.cacheStatusScan = null;
  }
}

export function renderDownloadedTotal(): void {
  const total = runtime.speechCachedBytes + runtime.otherCachedModels.reduce((sum, row) => sum + row.bytes, 0);
  const label = document.getElementById('downloaded-total');
  if (label) label.textContent = total > 0 ? formatBytes(total) : '';
}

export async function appendOtherCachedModels(speechListEmpty: boolean): Promise<void> {
  runtime.otherCachedModels = await listOtherCachedModels().catch(() => []);
  renderDownloadedTotal();
  if (!runtime.otherCachedModels.length) return;
  if (speechListEmpty) els.downloadedModels.innerHTML = '';
  const rows = runtime.otherCachedModels.map((row, index) => `
    <div class="downloaded-row">
      <span class="min-w-0 flex-1">
        <span class="flex items-center gap-2">
          <span class="truncate text-xs font-medium text-slate-200" data-no-i18n>${escapeHtml(row.label)}</span>
          <span class="badge ${row.partial ? 'badge-warn' : 'badge-good'}">${row.partial ? 'Partial' : 'Cached'}</span>
        </span>
        ${row.detail ? `<span class="mt-0.5 block truncate text-[10px] text-slate-400" data-no-i18n>${escapeHtml(row.detail)}</span>` : ''}
      </span>
      <span class="downloaded-size">${formatBytes(row.bytes)}</span>
      <button type="button" class="icon-btn shrink-0" data-clear-other="${index}" aria-label="Delete cached ${escapeHtml(row.label)}">
        <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
          <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v5M14 11v5" />
        </svg>
      </button>
    </div>`).join('');
  els.downloadedModels.insertAdjacentHTML(
    'beforeend',
    `<p class="downloaded-group">Voice, vision, and tool models</p>${rows}`,
  );
  els.clearAllCacheBtn.disabled = state.busy !== 'idle';
}

export function renderModelsStorage(): void {
  if (runtime.currentView !== 'models' || byId<HTMLElement>('engine-storage').hidden) return;
  void renderEngineStorage(
    { summary: byId<HTMLDivElement>('engine-storage-summary'), details: byId<HTMLDivElement>('engine-storage-list') },
    () => sharedFfmpeg().multithreaded,
  );
}

export async function refreshStorageStatus(): Promise<void> {
  renderModelsStorage();
  const [info, projects] = await Promise.all([
    getStorageInfo(),
    listVideoProjects().catch(() => []),
  ]);
  const projectBytes = projects.reduce((sum, project) => sum + (project.bytes || 0), 0);
  const projectsLine = document.createElement('span');
  projectsLine.className = 'storage-detail-projects';
  const projectsName = document.createElement('span');
  projectsName.textContent = 'Video projects';
  const projectsValue = document.createElement('strong');
  projectsValue.textContent = `${projects.length} · ${formatBytes(projectBytes)}`;
  projectsLine.append(projectsName, projectsValue);
  const note = document.createElement('span');
  note.className = 'storage-detail-note';

  if (!info.available) {
    setTone(els.storageStatus, 'Unavailable', 'warn');
    els.storageUsageLabel.textContent = '-';
    els.storageQuotaLabel.textContent = '-';
    setBar(els.storageBar, 0);
    note.textContent = 'Storage estimation is not available in this browser.';
    els.storageDetail.replaceChildren(note, projectsLine);
    return;
  }

  const used = Math.max(info.usage, projectBytes);
  const percent = info.quota > 0 ? (used / info.quota) * 100 : 0;
  setTone(
    els.storageStatus,
    info.persisted ? 'Persistent' : 'Best effort',
    info.persisted ? 'good' : 'warn',
  );

  els.storageUsageLabel.textContent = formatBytes(used);
  els.storageQuotaLabel.textContent = `/ ${formatBytes(info.quota)} · ${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
  setBar(els.storageBar, percent);
  note.textContent = info.persisted
    ? 'Storage is persistent.'
    : 'The browser may evict the cached model under storage pressure.';
  els.storageDetail.replaceChildren(projectsLine, note);
}

export function renderWebGpuStatus(): void {
  runtime.audioEditor?.refreshSeparationDevice();
  if (state.webgpu.supported) {
    setTone(els.webgpuStatus, 'Available', 'good');
    els.webgpuStatus.title = 'The encoder will request the WebGPU execution provider first.';
  } else {
    setTone(els.webgpuStatus, 'Unavailable', 'warn');
    els.webgpuStatus.title =
      state.webgpu.reason ?? 'WebGPU is unavailable. The WASM CPU backend will be used.';
  }
}

export function setBackend(backend: Backend | null): void {
  if (!backend) {
    setBadge(els.backendBadge, 'Not loaded', 'muted');
    els.backendBadge.title = '';
    return;
  }

  if (backend === 'webgpu') {
    const gpuOnly = currentModel().requiresWebGPU === 'shader-f16';
    setBadge(els.backendBadge, gpuOnly ? 'WebGPU' : 'WebGPU + WASM', 'good');
    els.backendBadge.title = gpuOnly
      ? 'The encoder and decoder run on WebGPU.'
      : 'The encoder initialized with WebGPU. The small TDT decoder runs on WASM to avoid per-token GPU round trips.';
  } else {
    setBadge(els.backendBadge, 'WASM (CPU)', 'warn');
    els.backendBadge.title = 'The encoder and decoder are running on the CPU via WebAssembly.';
  }
}

export function setBadge(
  element: HTMLElement,
  text: string,
  tone: 'good' | 'warn' | 'muted',
): void {
  const label = element.querySelector<HTMLElement>('[data-badge-text]');
  if (label) label.textContent = text;
  else element.textContent = text;

  element.classList.remove('badge-good', 'badge-warn', 'badge-muted');
  element.classList.add(
    tone === 'good' ? 'badge-good' : tone === 'warn' ? 'badge-warn' : 'badge-muted',
  );
}

export function setTone(
  element: HTMLElement,
  text: string,
  tone: 'good' | 'warn' | 'muted' | 'normal',
): void {
  element.textContent = text;
  element.classList.remove(
    'text-emerald-300',
    'text-amber-300',
    'text-slate-400',
    'text-slate-300',
  );
  element.classList.add(
    tone === 'good'
      ? 'text-emerald-300'
      : tone === 'warn'
        ? 'text-amber-300'
        : tone === 'muted'
          ? 'text-slate-400'
          : 'text-slate-300',
  );
}

export function setButtonLabel(button: HTMLButtonElement, label: string): void {
  const span = button.querySelector<HTMLElement>('[data-label]');
  if (span) span.textContent = label;
  else button.textContent = label;
}

export async function ensureEngine(signal: AbortSignal): Promise<AsrClient> {
  const gpu = await runtime.webgpuReady;
  const model = currentModel();
  const variant = currentVariant();
  const clean = currentClean();
  const forceCpu = modelRunsOnCpu(model);
  const wantWebgpu = gpu.supported && !forceCpu;
  const batchDecoding = currentBatchSize() > 1;

  if (state.engine && forceCpu && state.engine.backend === 'webgpu') {
    await dropEngine();
  }

  if (
    state.engine?.backend &&
    state.engine.modelId === model.id &&
    state.engine.variantId === variant.id &&
    state.engine.clean === clean &&
    state.engine.useWebGPU === wantWebgpu &&
    state.engine.batchDecoding === batchDecoding &&
    state.engine.language === state.language
  ) {
    setBackend(state.engine.backend);
    return state.engine;
  }

  if (state.engine) {
    await dropEngine();
  }

  if (modelNeedsWebGpu(model, gpu)) {
    throw new AppError(webGpuRequirement(model), {
      code: 'WEBGPU_REQUIRED',
      hint: 'Choose Qwen3-ASR 0.6B or another CPU-capable model on this device.',
    });
  }

  await requestPersistence().catch(() => false);

  const cacheStatus = await getModelCacheStatus(model.id, variant.id, clean);
  const needed = Math.max(0, variant.approxBytes - cacheStatus.bytes);

  if (needed > 0) {
    const storage = await getStorageInfo();
    if (
      storage.available &&
      storage.quota > 0 &&
      storage.quota - storage.usage < needed * 1.05
    ) {
      throw new AppError(
        `There may not be enough browser storage for ${model.name}.`,
        {
          code: 'LOW_STORAGE',
          hint:
            `It needs about ${formatBytes(needed)} more. ` +
            (variant.approxBytes > 500_000_000
              ? 'Free up disk space or choose a smaller model, such as Parakeet Redux (208 MB).'
              : 'Free up disk space, or clear a cached model you no longer need.'),
        },
      );
    }
  }

  const engine = new AsrClient({
    modelId: model.id,
    variantId: variant.id,
    clean,
    language: state.language,
    useWebGPU: wantWebgpu,
    batchDecoding,
    onProgress: renderLoadProgress,
    onWarning: (message) => showToast(message),
  });

  state.engine = engine;

  try {
    await engine.load(signal);
    setBackend(engine.backend);

    invalidateCacheStatuses();
    await Promise.allSettled([refreshCacheStatus(), refreshStorageStatus()]);
    return engine;
  } catch (error) {
    await engine.dispose().catch(() => undefined);
    if (state.engine === engine) state.engine = null;
    if (batchDecoding && els.batchDecoding.value === 'auto' && !signal.aborted &&
        error instanceof AppError && error.code === 'BATCH_DECODER_LOAD') {
      reduceBatchSize(1);
      return ensureEngine(signal);
    }
    throw error;
  }
}

export async function dropEngine(): Promise<void> {
  const engine = state.engine;
  if (!engine) return;
  state.engine = null;
  setBackend(null);
  await engine.dispose().catch(() => undefined);
}

export function setInferenceDevice(cpu: boolean): void {
  if (state.busy !== 'idle') {
    els.forceCpu.checked = state.forceCpu;
    renderSession();
    return;
  }

  if (!cpu && !state.webgpu.supported) {
    els.forceCpu.checked = state.forceCpu;
    renderSession();
    showToast('WebGPU is not available in this browser.');
    return;
  }

  const wasOnCpu = modelRunsOnCpu();
  runtime.deviceChosen = true;
  if (state.forceCpu === cpu && wasOnCpu === modelRunsOnCpu()) {
    renderSession();
    return;
  }

  state.forceCpu = cpu;
  runtime.audioEditor?.refreshSeparationDevice();
  els.forceCpu.checked = cpu;
  handleModelSettingsChange();
  showToast(
    cpu
      ? 'WASM CPU selected for the next model load.'
      : 'WebGPU selected for the next model load.',
  );
}

export async function preloadModel(): Promise<void> {
  if (state.busy !== 'idle') return;

  const model = currentModel();
  const variant = currentVariant();
  const clean = currentClean();

  if (
    state.engine &&
    state.engine.modelId === model.id &&
    state.engine.variantId === variant.id &&
    state.engine.clean === clean &&
    state.engine.useWebGPU === (state.webgpu.supported && !modelRunsOnCpu(model)) &&
    state.engine.batchDecoding === (currentBatchSize() > 1) &&
    state.engine.language === state.language
  ) {
    showToast('Model is already loaded.');
    setStatus('Model ready.');
    return;
  }

  clearError();
  state.controller = new AbortController();
  setBusy('loading');
  const downloadController = state.controller;
  const downloadJob = startJob('Loading model', runtime.currentView);
  runtime.loadingJob = downloadJob;
  downloadJob.context('', [model.name, variant.id].join(' · '));
  downloadJob.onCancel(() => downloadController.abort());
  resetProgressBars();
  els.downloadProgress.classList.remove('hidden');
  els.progressStatus.textContent = 'Preparing the model…';
  els.sessionProgress.classList.remove('hidden');
  els.sessionCancel.classList.remove('hidden');
  els.sessionCancel.disabled = false;
  els.sessionCancel.textContent = 'Cancel';
  els.sessionProgressLabel.textContent = 'Preparing the model…';
  els.sessionProgressDetail.textContent = '0%';
  setBar(els.sessionProgressBar, 0);

  const panelRect = els.progressPanel.getBoundingClientRect();
  if (panelRect.top < 0 || panelRect.bottom > window.innerHeight) {
    els.progressPanel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  try {
    await ensureEngine(state.controller.signal);
    downloadController.signal.throwIfAborted();
    downloadJob.finish('Model ready.');
    setStatus('Model loaded and ready. Select an audio file to transcribe.');
    showToast('Model ready.');
  } catch (error) {
    downloadJob.finish(isAbortError(error) ? 'Cancelled.' : describeError(error), false);
    if (isAbortError(error)) {
      setStatus('Model download cancelled. Completed chunks are kept for next time.');
    } else {
      showError(error);
    }
  } finally {
    state.controller = null;
    runtime.loadingJob = undefined;
    setBusy('idle');
    els.sessionProgress.classList.add('hidden');
    els.sessionCancel.classList.add('hidden');
    void refreshCacheStatus();
    void refreshStorageStatus();
  }
}

export function handleModelSettingsChange(): void {
  savePreferences();
  updatePresetNote();
  renderSession();
  renderQueueSettings();
  renderPresets();
  if (runtime.currentView === 'transcribe') setPage('transcribe');
  void refreshCacheStatus();

  const engine = state.engine;
  if (!engine) return;

  const model = currentModel();
  const variant = currentVariant();
  if (
    engine.modelId === model.id &&
    engine.variantId === variant.id &&
    engine.clean === currentClean() &&
    engine.useWebGPU === (state.webgpu.supported && !modelRunsOnCpu(model)) &&
    engine.batchDecoding === (currentBatchSize() > 1) &&
    engine.language === state.language
  ) {
    // The selected model, precision, language, and clean mode are unchanged;
    // keep the loaded sessions so the next run starts immediately.
    return;
  }

  state.engine = null;
  setBackend(null);
  setStatus('Model settings changed. The new model will load on next use.');
  void engine.dispose().catch(() => undefined);
}

export async function clearCache(): Promise<void> {
  if (state.busy !== 'idle') return;

  const model = currentModel();
  const confirmed = window.confirm(
    `${model.name}\n\n${translateUi('Delete this model from this browser? You will need to download it again before using it.')}`,
  );
  if (!confirmed) return;

  clearError();
  setBusy('clearing');
  els.progressPanel.classList.remove('hidden');
  els.downloadProgress.classList.add('hidden');
  els.inferenceProgress.classList.add('hidden');
  els.progressStatus.textContent = `Deleting cached ${model.name} files…`;

  try {
    const engine = state.engine;
    if (engine && engine.modelId === model.id) {
      state.engine = null;
      setBackend(null);
      await engine.dispose().catch(() => undefined);
    }

    await clearModelCacheFor(model.id);
    invalidateCacheStatuses();
    await Promise.allSettled([refreshCacheStatus(), refreshStorageStatus()]);
    setStatus(`${model.name} was removed from the cache.`);
    showToast('Model cache cleared.');
  } catch (error) {
    showError(error);
  } finally {
    setBusy('idle');
  }
}

export async function clearModelCacheForId(modelId: ModelId): Promise<void> {
  if (state.busy !== 'idle') return;
  const model = getModel(modelId);
  const confirmed = window.confirm(
    `${model.name}\n\n${translateUi('Delete this model from this browser? You will need to download it again before using it.')}`,
  );
  if (!confirmed) return;

  clearError();

  try {
    const engine = state.engine;
    if (engine && engine.modelId === modelId) {
      state.engine = null;
      setBackend(null);
      await engine.dispose().catch(() => undefined);
    }

    await clearModelCacheFor(modelId);
    invalidateCacheStatuses();
    await Promise.allSettled([refreshCacheStatus(), refreshStorageStatus()]);
    setStatus(`${model.name} was removed from the cache.`);
    showToast('Model cache cleared.');
  } catch (error) {
    showError(error);
  }
}

export async function clearAllCache(): Promise<void> {
  if (state.busy !== 'idle') return;
  if (runtime.visionBusy && runtime.visionTaskId === 'ocr-vl') {
    showToast('Wait for PaddleOCR-VL to finish before clearing model files.');
    return;
  }

  const confirmed = window.confirm(
    translateUi('Delete every cached speech, voice, and vision model from this browser? You will need to download them again before the next run.'),
  );
  if (!confirmed) return;

  clearError();
  setBusy('clearing');
  els.progressPanel.classList.remove('hidden');
  els.downloadProgress.classList.add('hidden');
  els.inferenceProgress.classList.add('hidden');
  els.progressStatus.textContent = 'Deleting all cached model files…';

  try {
    const engine = state.engine;
    state.engine = null;
    setBackend(null);
    if (engine) await engine.dispose().catch(() => undefined);

    await clearModelCache();
    invalidateCacheStatuses();
    if (typeof caches !== 'undefined') {
      // Speaker detection, OCR, and the Cactus engine (Mirage) keep their own caches.
      await Promise.all(
        ['localscribe-woof-v1', 'localscribe-diarization-v1', 'localscribe-ocr-v1', 'localscribe-cactus-v1', 'localscribe-deepfilternet3-v1', 'localscribe-voice-isolator-v15-v1']
          .map((name) => caches.delete(name).catch(() => false)),
      );
    }
    // Phonon and Supertonic own their caches and loaded sessions.
    await Promise.allSettled([...TTS_PLUGINS.values()].map((plugin) => plugin.clearCache?.()));
    if (navigator.storage?.getDirectory) {
      await Promise.allSettled([
        navigator.storage.getDirectory().then((root) => root.removeEntry('localscribe-reverb', { recursive: true })),
        clearPaddleOcrVlStorage(),
      ]);
    }
    runtime.reverbEngine?.dispose();
    runtime.reverbEngine = null;
    runtime.reverbVoice = null;
    runtime.woofEngine?.dispose();
    runtime.woofEngine = null;
    invalidateCacheStatuses();
    await Promise.allSettled([refreshCacheStatus(), refreshStorageStatus()]);
    setStatus('All cached models deleted.');
    showToast('All model caches cleared.');
  } catch (error) {
    showError(error);
  } finally {
    setBusy('idle');
  }
}

export function invalidateCacheStatuses(): void {
  runtime.cacheStatusSnapshotAt = 0;
}

export function renderLoadProgress(progress: {
  phase: 'storage' | 'download' | 'session' | 'ready';
  message: string;
  download?: {
    file: string;
    fileLoaded: number;
    fileTotal: number;
    loaded: number;
    total: number;
    networkLoaded: number;
    bytesPerSecond: number | null;
    etaSeconds: number | null;
  };
}): void {
  els.progressPanel.classList.remove('hidden');
  els.progressStatus.textContent = progress.message;

  const percent = Math.max(
    0,
    Math.min(
      100,
      progress.download && progress.download.total > 0
        ? (progress.download.loaded / progress.download.total) * 100
        : progress.phase === 'session' || progress.phase === 'ready'
          ? 100
          : 0,
    ),
  );

  els.sessionProgress.classList.remove('hidden');
  (runtime.loadingJob ?? runtime.transcribeJob)?.update(percent / 100, progress.message);
  els.sessionProgressLabel.textContent = progress.message;
  els.sessionProgressDetail.textContent = `${Math.round(percent)}%`;
  setBar(els.sessionProgressBar, percent);
  if (progress.phase === 'ready') {
    els.sessionCancel.classList.add('hidden');
  }

  if (progress.download) {
    els.downloadProgress.classList.remove('hidden');
    els.inferenceProgress.classList.add('hidden');

    setBar(els.downloadBar, percent);
    els.downloadLabel.textContent = `Model download · ${progress.download.file}`;
    els.downloadDetail.textContent = `${Math.round(percent)}% · ${formatBytes(
      progress.download.loaded,
    )} / ${formatBytes(progress.download.total)}`;
    els.downloadRate.textContent = formatDownloadStats(progress.download);
  }

  if (progress.phase === 'session' || progress.phase === 'ready') {
    els.downloadProgress.classList.remove('hidden');
    setBar(els.downloadBar, 100);
    els.downloadLabel.textContent = 'Model files';
    els.downloadDetail.textContent = progress.phase === 'ready' ? 'Ready' : 'Downloaded';
    els.downloadRate.textContent =
      progress.phase === 'ready' ? 'Initializing inference sessions…' : 'Download complete';
  }

  if (progress.phase === 'download' && !progress.download) {
    els.downloadRate.textContent = 'Finalizing model files…';
  }

  if (progress.phase === 'storage') {
    els.downloadProgress.classList.add('hidden');
    els.inferenceProgress.classList.add('hidden');
  }
}

export function formatDownloadStats(download: {
  loaded: number;
  total: number;
  networkLoaded: number;
  bytesPerSecond: number | null;
  etaSeconds: number | null;
}): string {
  if (download.loaded >= download.total) return 'Download complete';

  if (download.networkLoaded === 0) {
    return 'Checking cached chunks…';
  }

  if (download.bytesPerSecond && download.bytesPerSecond > 0) {
    const speed = `${formatBytes(download.bytesPerSecond)}/s`;
    if (download.etaSeconds === null) return `${speed} · estimating time…`;
    if (download.etaSeconds <= 0.5) return `${speed} · finishing…`;
    return `${speed} · ${formatEta(download.etaSeconds)} left`;
  }

  return 'Calculating download speed…';
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'finishing';
  if (seconds < 60) return `~${Math.max(1, Math.ceil(seconds))}s`;
  return `~${formatDuration(seconds)}`;
}

export function setBar(bar: HTMLElement, percent: number): void {
  const clamped = Math.max(0, Math.min(100, percent));
  bar.style.width = `${clamped}%`;
  bar.setAttribute('aria-valuenow', String(Math.round(clamped)));
}

export function resetProgressBars(): void {
  setBar(els.downloadBar, 0);
  setBar(els.inferenceBar, 0);
  els.downloadDetail.textContent = '0%';
  els.inferenceDetail.textContent = '0%';
  els.downloadLabel.textContent = 'Model download';
  els.inferenceLabel.textContent = 'Transcription';
  els.downloadRate.textContent = 'Calculating download speed…';
  runtime.lastInferencePercent = -1;
}

export function renderPresets(): void {
  els.presetRow.innerHTML = JOB_PRESETS.map((preset) => {
    const active = preset.modelId === state.modelId;
    const blocked = Boolean(preset.requiresWebGPU && !state.webgpu.supported);
    const classes = active
      ? 'border-indigo-400/50 bg-indigo-500/[0.10] text-white'
      : 'border-white/10 bg-white/[0.03] text-slate-300 hover:border-white/20 hover:text-white';

    return `
      <button
        type="button"
        data-preset-id="${preset.id}"
        aria-pressed="${active}"
        ${blocked ? 'disabled' : ''}
        title="${blocked ? 'This preset needs WebGPU, which is unavailable here.' : preset.detail}"
        class="rounded-xl border px-3 py-2 text-left transition disabled:cursor-not-allowed disabled:opacity-40 ${classes}"
      >
        <span class="block text-xs font-semibold">${preset.label}</span>
        <span class="mt-0.5 block text-[11px] text-slate-400">${preset.detail}</span>
      </button>
    `;
  }).join('');
}

export function applyPreset(preset: JobPreset): void {
  const model = getModel(preset.modelId);
  state.modelId = model.id;
  state.variantId = model.defaultVariant;
  state.language =
    preset.language && model.languageOptions?.includes(preset.language)
      ? preset.language
      : '';
  els.cleanMode.checked = Boolean(preset.clean && model.cleanMode);

  renderModelPicker();
  handleModelSettingsChange();
  els.dropZone.scrollIntoView({ behavior: 'smooth', block: 'center' });
  showToast(`Preset: ${preset.label} · ${model.name}`);
}

export function applyUrlState(): void {
  const params = new URLSearchParams(location.search);
  const preset = JOB_PRESETS.find((entry) => entry.id === params.get('preset'));

  if (preset) {
    const model = getModel(preset.modelId);
    state.modelId = model.id;
    state.variantId = model.defaultVariant;
    state.language =
      preset.language && model.languageOptions?.includes(preset.language)
        ? preset.language
        : '';
    els.cleanMode.checked = Boolean(preset.clean && model.cleanMode);
  }

  const model = findModel(params.get('model'));
  if (model) {
    state.modelId = model.id;
    state.variantId = model.defaultVariant;
  }

  const variant = params.get('variant');
  if (
    variant &&
    getModel(state.modelId).variants.some((entry) => entry.id === variant)
  ) {
    state.variantId = variant;
  }

  const language = params.get('lang');
  if (language && getModel(state.modelId).languageOptions?.includes(language)) {
    state.language = language;
  }

  if (params.get('clean') === '1' && getModel(state.modelId).cleanMode) {
    els.cleanMode.checked = true;
  }

  if (params.get('cpu') === '1') {
    state.forceCpu = true;
    els.forceCpu.checked = true;
  }

  if (preset || params.get('model')) runtime.initialView = 'transcribe';
  if (params.get('tab') === 'tts') runtime.initialView = 'tts';
}
