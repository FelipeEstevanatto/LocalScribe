import type { TtsPlugin } from './tts-plugins.ts';
import type { KokoroMode, TtsResult, TtsFormat, TtsOutput } from './tts.ts';
import { KOKORO_VOICES, ttsResultFromSamples, TinyVocaEngine, TTS_FORMATS, KokoroEngine, convertTtsResult } from './tts.ts';
import type { ReverbProgress, ReverbVoice } from './reverb.ts';
import { REVERB_LANGUAGES, REVERB_STEPS, ReverbEngine, REVERB_LICENSE } from './reverb.ts';
import type { WoofProgress } from './woof-tts.ts';
import { WOOF_VOICES, WoofTtsEngine, WOOF_LICENSE } from './woof-tts.ts';
import { errorMessage as describeError, isAbortError } from '../app/errors.ts';
import { decodeAudioFile, formatDuration, TARGET_SAMPLE_RATE } from '../asr/audio.ts';
import { prepareSpeechText, isEnglishOnlyEngine } from './tts-text.ts';
import { navigate } from '../app/router.ts';
import { downloadPercent, escapeHtml, startJob, withTransfer } from '../app/ui.ts';
import { byId } from '../app/dom.ts';
import { setBar, setButtonLabel } from '../app/model-picker.ts';
import { PREVIEW_TEXT, REVERB_MAX_SECONDS, REVERB_MIN_SECONDS, TTS_PLUGINS, TTS_TEXT_LIMIT, previewUrls, runtime, state, ttsMeter } from '../main.ts';
import { els } from '../app/dom.ts';
import type { VoiceCard } from '../main.ts';

export function registerTtsPlugin(plugin: TtsPlugin): void {
  TTS_PLUGINS.set(plugin.id, plugin);
}

export function ttsPlugin(): TtsPlugin | null {
  return TTS_PLUGINS.get(runtime.ttsModelId) ?? null;
}

export function kokoroMode(): KokoroMode {
  const gpu = state.webgpu.supported && !state.forceCpu;
  if (runtime.kokoroPreference === 'auto') return gpu ? 'webgpu' : runtime.kokoroCpuDefault;
  return runtime.kokoroPreference === 'webgpu' && !gpu ? 'wasm' : runtime.kokoroPreference;
}

export function invalidateReverbPreview(): void {
  const key = 'reverb:reference';
  const url = previewUrls.get(key);
  if (!url) return;
  URL.revokeObjectURL(url);
  previewUrls.delete(key);
  els.ttsPreviewAudio.classList.add('hidden');
}

export async function openTtsReference(file: File): Promise<void> {
  if (runtime.ttsBusy || runtime.reverbBusy || runtime.previewBusy) throw new Error('Wait for the current speech task first.');
  runtime.ttsModelId = 'reverb';
  els.ttsReverbClip.value = '';
  els.ttsReverbTranscript.value = '';
  renderTtsModel();
  navigate('tts');
  if (!await loadReverbClip(file)) throw new Error('Text to Speech could not open the reference clip.');
}

export function currentVoiceCards(): VoiceCard[] {
  const plugin = ttsPlugin();
  if (plugin) {
    return plugin.voices(runtime.ttsLanguage).map((voice) => ({ id: voice.id, title: voice.title, meta: voice.meta, grade: voice.grade ?? '' }));
  }

  if (runtime.ttsModelId === 'reverb') {
    return [
      {
        id: 'reference',
        title: runtime.reverbVoice ? 'Reference voice · ready' : 'Reference voice',
        meta: runtime.reverbClip
          ? `${runtime.reverbClip.name} · ${REVERB_LANGUAGES.find((entry) => entry.id === runtime.reverbLanguage)?.label ?? runtime.reverbLanguage}`
          : 'Add a clip to clone',
        grade: 'NC',
      },
    ];
  }

  if (runtime.ttsModelId === 'woof') {
    return WOOF_VOICES.map((voice) => {
      const [title, meta] = voice.label.split(' · ');
      return {
        id: voice.id,
        title: title ?? voice.label,
        meta: meta ?? '',
        grade: 'NC',
      };
    });
  }

  if (runtime.ttsModelId === 'kokoro') {
    return KOKORO_VOICES.map((voice) => {
      const [title, meta, grade] = voice.label.split(' · ');
      return {
        id: voice.id,
        title: title ?? voice.label,
        meta: meta ?? '',
        grade: grade ?? '',
      };
    });
  }

  return [
    { id: '0', title: 'F2', meta: 'Female · American English', grade: '' },
    { id: '1', title: 'M2', meta: 'Male · American English', grade: '' },
  ];
}

export function renderVoiceGallery(): void {
  const voices = currentVoiceCards();
  const selected = els.ttsVoice.value || voices[0]?.id || '';

  els.ttsVoiceGrid.innerHTML = voices
    .map((voice) => {
      const active = voice.id === selected;
      return `
        <div class="speech-voice">
          <button type="button" data-voice-id="${escapeHtml(voice.id)}" aria-pressed="${active}">
            <span class="speech-radio"></span>
            <span><strong>${escapeHtml(voice.title)}</strong><small>${escapeHtml(voice.meta)}</small></span>
            ${voice.grade ? '<small>' + escapeHtml(voice.grade) + '</small>' : ''}
          </button>
          <button type="button" data-voice-preview="${escapeHtml(voice.id)}" aria-label="Preview ${escapeHtml(voice.title)}" title="Preview">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 4v16l14-8Z"/></svg>
          </button>
        </div>
      `;
    })
    .join('');

  renderVoiceSelection();
}

export function renderVoiceSelection(): void {
  const voices = currentVoiceCards();
  let selected = els.ttsVoice.value;

  if (!voices.some((voice) => voice.id === selected)) {
    const first = voices[0]?.id ?? '';
    els.ttsVoice.value = first;
    selected = first;
  }

  for (const card of els.ttsVoiceGrid.querySelectorAll<HTMLElement>('[data-voice-id]')) {
    const active = card.dataset.voiceId === selected;
    card.setAttribute('aria-pressed', String(active));
  }

  const current = voices.find((voice) => voice.id === selected);
  els.ttsVoiceSummary.textContent = `${voices.length} voice${
    voices.length === 1 ? '' : 's'
  }${current ? ` · ${current.title}` : ''}`;
}

export async function previewVoice(id: string): Promise<void> {
  if (runtime.ttsBusy || runtime.previewBusy) return;
  await runtime.webgpuReady;

  const key = runtime.ttsModelId === 'kokoro'
    ? `${runtime.ttsModelId}:${kokoroMode()}:${id}`
    : `${runtime.ttsModelId}:${runtime.ttsLanguage}:${id}`;
  const cached = previewUrls.get(key);

  if (cached) {
    els.ttsPreviewAudio.src = cached;
    els.ttsPreviewAudio.classList.remove('hidden');
    await els.ttsPreviewAudio.play().catch(() => undefined);
    return;
  }

  const controller = new AbortController();
  const signal = controller.signal;
  const job = startJob('Voice preview', 'tts');
  job.context('', runtime.ttsModelId + ' · ' + id);
  job.onCancel(() => controller.abort());
  let ready = false;
  runtime.previewBusy = true;
  els.ttsLanguage.disabled = true;
  els.ttsModel.disabled = true;
  els.ttsWoofDevice.disabled = true;
  els.ttsKokoroDevice.disabled = true;
  els.ttsStatus.textContent = 'Preparing a local voice preview…';

  try {
    let result: TtsResult;
    const plugin = ttsPlugin();

    if (plugin) {
      await plugin.load((progress) => {
        els.ttsStatus.textContent = withTransfer(ttsMeter, progress.text, progress.loaded, progress.total);
      }, signal);
      signal.throwIfAborted();
      const audio = await plugin.speak({
        signal,
        text: plugin.languages ? previewTextFor(runtime.ttsLanguage || plugin.defaultLanguage || 'en') : PREVIEW_TEXT,
        voice: id,
        speed: 1,
        language: runtime.ttsLanguage || plugin.defaultLanguage,
      });
      result = ttsResultFromSamples(audio.samples, audio.sampleRate);
    } else if (runtime.ttsModelId === 'kokoro') {
      const kokoroEngine = await currentKokoroEngine();
      await kokoroEngine.load((progress) => {
        els.ttsStatus.textContent = withTransfer(ttsMeter, progress.text, progress.loaded, progress.total);
      });
      result = await kokoroEngine.speak(PREVIEW_TEXT, id, 1, undefined, () => signal.aborted, signal);
    } else if (runtime.ttsModelId === 'woof') {
      const woofEngine = currentWoofEngine();
      await woofEngine.load((progress) => {
        els.ttsStatus.textContent = progress.phase === 'download' && !progress.cached
          ? withTransfer(ttsMeter, 'Downloading Woof weights', progress.loaded, progress.total)
          : woofProgressText(progress);
      });
      result = await woofEngine.speak(PREVIEW_TEXT, id, (progress) => {
        els.ttsStatus.textContent = woofProgressText(progress);
      });
    } else if (runtime.ttsModelId === 'reverb') {
      const voice = runtime.reverbVoice ?? (await buildReverbVoice(signal));
      if (!voice || !runtime.reverbEngine) {
        els.ttsStatus.textContent =
          'Add a reference clip and transcript to preview the cloned voice.';
        return;
      }
      const audio = await runtime.reverbEngine.speak(PREVIEW_TEXT, voice);
      result = ttsResultFromSamples(audio.samples, audio.sampleRate);
    } else {
      if (!runtime.ttsEngine) runtime.ttsEngine = new TinyVocaEngine(runtime.ttsPhonemizerMode);
      await runtime.ttsEngine.load((progress) => {
        els.ttsStatus.textContent = withTransfer(ttsMeter, progress.text, progress.loaded, progress.total);
      });
      result = await runtime.ttsEngine.speak(PREVIEW_TEXT, Number(id), 1, undefined, () => signal.aborted);
    }

    if (signal.aborted) {
      URL.revokeObjectURL(result.url);
      signal.throwIfAborted();
    }
    ready = true;
    previewUrls.set(key, result.url);
    els.ttsPreviewAudio.src = result.url;
    els.ttsPreviewAudio.classList.remove('hidden');
    await els.ttsPreviewAudio.play().catch(() => undefined);
    els.ttsStatus.textContent =
      'Preview ready. Pick another voice or generate the full text.';
  } catch (error) {
    els.ttsStatus.textContent = signal.aborted ? 'Preview cancelled.' : describeError(error);
  } finally {
    job.finish(els.ttsStatus.textContent ?? '', ready);
    runtime.previewBusy = false;
    els.ttsLanguage.disabled = runtime.ttsBusy;
    els.ttsModel.disabled = runtime.ttsBusy;
    els.ttsWoofDevice.disabled = runtime.ttsBusy;
    els.ttsKokoroDevice.disabled = runtime.ttsBusy;
  }
}

export function updateTtsCount(): void {
  const length = els.ttsText.value.length;
  byId<HTMLButtonElement>('tts-clear').disabled = !length;
  els.ttsCount.textContent = `${length.toLocaleString()} / ${TTS_TEXT_LIMIT.toLocaleString()}`;
  els.ttsCount.classList.toggle('text-rose-300', length >= TTS_TEXT_LIMIT);
}

export function updateReverbUi(): void {
  if (runtime.ttsModelId !== 'reverb') return;

  const hasClip = Boolean(runtime.reverbClip);
  const hasTranscript = els.ttsReverbTranscript.value.trim().length > 0;
  const ready = Boolean(runtime.reverbVoice);
  const blocked = !state.webgpu.supported;

  els.ttsReverbBuild.disabled = runtime.reverbBusy || blocked || !hasClip || !hasTranscript;
  setButtonLabel(
    els.ttsReverbBuild,
    runtime.reverbBusy
      ? 'Building…'
      : ready
        ? 'Rebuild voice'
        : 'Build voice',
  );

  if (blocked) {
    els.ttsReverbVoiceStatus.textContent =
      'Reverb-TTS needs WebGPU, which this browser does not expose.';
  } else if (runtime.reverbBusy) {
    els.ttsReverbVoiceStatus.textContent = 'Building the reference voice…';
  } else if (ready) {
    els.ttsReverbVoiceStatus.textContent = 'Reference voice ready. Generate speech or preview it below.';
  } else if (!hasClip) {
    els.ttsReverbVoiceStatus.textContent =
      'Add a clip and its transcript to build a reusable voice.';
  } else if (!hasTranscript) {
    els.ttsReverbVoiceStatus.textContent =
      'Type what the reference clip says, then build the voice.';
  } else {
    els.ttsReverbVoiceStatus.textContent = 'Ready to build the reference voice.';
  }
}

export async function loadReverbClip(file = els.ttsReverbClip.files?.[0]): Promise<boolean> {
  const request = ++runtime.reverbBuildToken;
  runtime.reverbVoice = null;
  runtime.reverbClip = null;
  invalidateReverbPreview();
  updateReverbUi();

  if (!file) {
    els.ttsReverbClipStatus.textContent =
      'Choose a short recording of one speaker. The clip is decoded locally and never uploaded.';
    renderVoiceGallery();
    return false;
  }

  const job = startJob('Reading voice clip', 'tts');
  const controller = new AbortController();
  job.context(file.name, 'Reverb-TTS');
  job.onCancel(() => controller.abort());
  els.ttsReverbClipStatus.textContent = `Decoding ${file.name}…`;

  try {
    const decoded = await decodeAudioFile(file, {
      signal: controller.signal,
      onFallback: (message) => { els.ttsReverbClipStatus.textContent = `${file.name} · ${message}`; },
    });
    controller.signal.throwIfAborted();
    if (request !== runtime.reverbBuildToken) return false;
    // Reverb needs 3-20 s of one speaker. Shorter clips give a poor voice and
    // longer ones exceed what the reference encoder was built for.
    if (decoded.duration < REVERB_MIN_SECONDS || decoded.duration > REVERB_MAX_SECONDS) {
      els.ttsReverbClipStatus.textContent = `${file.name} · ${formatDuration(decoded.duration)} · ` +
        `the reference clip must be ${REVERB_MIN_SECONDS}-${REVERB_MAX_SECONDS} seconds. ` +
        (decoded.duration < REVERB_MIN_SECONDS ? 'Choose a longer clip.' : 'Trim it in Audio studio, or choose a shorter clip.');
      els.ttsStatus.textContent = 'The reference clip length is outside 3-20 seconds.';
      updateReverbUi();
      renderVoiceGallery();
      return false;
    }
    runtime.reverbClip = {
      samples: decoded.samples,
      sampleRate: TARGET_SAMPLE_RATE,
      name: file.name,
    };
    els.ttsReverbClipStatus.textContent = `${file.name} · ${formatDuration(
      decoded.duration,
    )} · 16 kHz mono · local only`;
    els.ttsStatus.textContent =
      'Reference clip decoded. Add its transcript, then build the voice.';
  } catch (error) {
    if (request !== runtime.reverbBuildToken) return false;
    els.ttsReverbClipStatus.textContent =
      error instanceof Error ? error.message : 'Could not decode that clip.';
    els.ttsStatus.textContent = controller.signal.aborted ? 'Cancelled.' : 'Could not decode the reference clip.';
  } finally {
    const ready = request === runtime.reverbBuildToken && Boolean(runtime.reverbClip);
    job.finish(ready ? 'Reference clip ready.' : controller.signal.aborted ? 'Cancelled.' : 'Clip unavailable.', ready);
  }

  updateReverbUi();
  renderVoiceGallery();
  return Boolean(runtime.reverbClip);
}

const REVERB_VOICE_CACHE = 'localscribe-reverb-voices-v1';

async function reverbVoiceCacheKey(samples: Float32Array, sampleRate: number, transcript: string, language: string): Promise<string | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  const text = new TextEncoder().encode(`${sampleRate}\n${language}\n${transcript}\n`);
  const sampleBytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  const combined = new Uint8Array(text.length + sampleBytes.length);
  combined.set(text, 0);
  combined.set(sampleBytes, text.length);
  const digest = await crypto.subtle.digest('SHA-256', combined);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function loadCachedReverbVoice(
  samples: Float32Array,
  sampleRate: number,
  transcript: string,
  language: ReverbVoice['language'],
): Promise<ReverbVoice | null> {
  if (typeof caches === 'undefined') return null;
  const key = await reverbVoiceCacheKey(samples, sampleRate, transcript, language);
  if (!key) return null;
  try {
    const cache = await caches.open(REVERB_VOICE_CACHE);
    const hit = await cache.match(`${location.origin}/__cache/reverb-voice/${key}`);
    if (!hit) return null;
    const meta = JSON.parse(decodeURIComponent(hit.headers.get('x-voice-meta') ?? 'null')) as {
      frames: number; transcript: string; language: ReverbVoice['language']; speechFrames?: number;
    } | null;
    if (!meta || typeof meta.frames !== 'number') return null;
    const codes = new Int32Array(await hit.arrayBuffer());
    if (!codes.length) return null;
    return { codes, frames: meta.frames, transcript: meta.transcript, language: meta.language, speechFrames: meta.speechFrames };
  } catch {
    return null;
  }
}

async function storeCachedReverbVoice(
  samples: Float32Array,
  sampleRate: number,
  transcript: string,
  language: ReverbVoice['language'],
  voice: ReverbVoice,
): Promise<void> {
  if (typeof caches === 'undefined') return;
  const key = await reverbVoiceCacheKey(samples, sampleRate, transcript, language);
  if (!key || !voice.codes?.length) return;
  try {
    const cache = await caches.open(REVERB_VOICE_CACHE);
    const meta = encodeURIComponent(JSON.stringify({
      frames: voice.frames,
      transcript: voice.transcript,
      language: voice.language,
      speechFrames: voice.speechFrames,
    }));
    const codes = voice.codes.slice();
    await cache.put(
      `${location.origin}/__cache/reverb-voice/${key}`,
      new Response(codes.buffer, { headers: { 'x-voice-meta': meta } }),
    );
  } catch {
    // Best-effort cache; voice creation still succeeds without it.
  }
}

export async function buildReverbVoice(
  signal?: AbortSignal,
  onProgress?: (progress: ReverbProgress) => void,
): Promise<ReverbVoice | null> {
  if (runtime.reverbBusy) return runtime.reverbVoice;
  if (!runtime.reverbClip) {
    els.ttsStatus.textContent = 'Add a reference clip first.';
    return null;
  }

  const transcript = els.ttsReverbTranscript.value.trim();
  if (!transcript) {
    els.ttsStatus.textContent = 'Type what the reference clip says first.';
    els.ttsReverbTranscript.focus();
    return null;
  }

  if (!state.webgpu.supported) {
    els.ttsStatus.textContent =
      'Reverb-TTS needs WebGPU, which this browser does not expose.';
    return null;
  }

  const controller = new AbortController();
  const job = signal ? undefined : startJob('Building voice', 'tts');
  signal ??= controller.signal;
  job?.context(runtime.reverbClip.name, 'Reverb-TTS');
  job?.onCancel(() => controller.abort());
  const token = ++runtime.reverbBuildToken;
  runtime.reverbBusy = true;
  updateReverbUi();
  els.ttsReverbVoiceStatus.textContent = 'Starting the Reverb runtime…';

  try {
    if (!runtime.reverbEngine) runtime.reverbEngine = new ReverbEngine();

    await runtime.reverbEngine.load((progress) => {
      const percent =
        progress.phase === 'runtime'
          ? 5
          : progress.phase === 'ready'
            ? 95
            : progress.total && progress.total > 0
              ? 10 + (progress.loaded ?? 0) / progress.total * 80
              : 30;
      const text = withTransfer(ttsMeter, progress.text, progress.loaded, progress.total);
      job?.update(percent / 100, text);
      els.ttsReverbVoiceStatus.textContent = text;
      if (onProgress) onProgress({ ...progress, text });
      else {
        els.ttsStatus.textContent = text;
        els.ttsProgress.classList.remove('hidden');
        els.ttsProgressLabel.textContent = text;
        els.ttsProgressDetail.textContent = `${Math.round(percent)}%`;
        setBar(els.ttsProgressBar, percent);
      }
    }, signal);

    signal.throwIfAborted();
    if (token !== runtime.reverbBuildToken) return null;

    const cachedVoice = await loadCachedReverbVoice(
      runtime.reverbClip.samples,
      runtime.reverbClip.sampleRate,
      transcript,
      runtime.reverbLanguage,
    );
    els.ttsReverbVoiceStatus.textContent = cachedVoice ? 'Loading the cached reference voice.' : 'Encoding the reference voice.';
    const voice = cachedVoice ?? await runtime.reverbEngine.createVoice(
      runtime.reverbClip.samples,
      runtime.reverbClip.sampleRate,
      transcript,
      runtime.reverbLanguage,
    );
    if (!cachedVoice) {
      void storeCachedReverbVoice(
        runtime.reverbClip.samples,
        runtime.reverbClip.sampleRate,
        transcript,
        runtime.reverbLanguage,
        voice,
      );
    }

    signal.throwIfAborted();
    if (token !== runtime.reverbBuildToken) return null;

    runtime.reverbVoice = voice;
    els.ttsReverbVoiceStatus.textContent = `Voice ready · ${voice.frames} codec frames · ${REVERB_LANGUAGES.find(
      (entry) => entry.id === runtime.reverbLanguage,
    )?.label ?? runtime.reverbLanguage}`;
    els.ttsStatus.textContent =
      'Reference voice ready. Generate speech in that voice.';
    renderVoiceGallery();
    return voice;
  } catch (error) {
    if (!isAbortError(error)) {
      els.ttsReverbVoiceStatus.textContent = describeError(error);
      els.ttsStatus.textContent = describeError(error);
    }
    return null;
  } finally {
    const ready = token === runtime.reverbBuildToken && Boolean(runtime.reverbVoice) && !signal.aborted;
    job?.finish(ready ? 'Voice ready.' : signal.aborted ? 'Cancelled.' : 'Voice unavailable.', ready);
    if (token === runtime.reverbBuildToken) {
      runtime.reverbBusy = false;
      updateReverbUi();
    }
  }
}

export function woofProgressText(progress: WoofProgress): string {
  if (progress.phase === 'download') {
    if (progress.cached) return 'Loading Woof weights from the local cache…';
    const mb = (loaded: number) => (loaded / 1_000_000).toFixed(1);
    const total = progress.total > 0 ? ` of ${mb(progress.total)} MB` : '';
    return `Downloading Woof weights · ${mb(progress.loaded)}${total} MB…`;
  }
  if (progress.phase === 'prepare') return 'Preparing the Woof runtime…';
  if (progress.piece) {
    return `Synthesizing with Woof · sentence ${progress.piece} of ${progress.pieces ?? progress.piece}…`;
  }
  return 'Synthesizing with Woof…';
}

export function updateTtsDownloadHint(): void {
  const plugin = ttsPlugin();
  if (plugin) {
    els.ttsDownloadHint.textContent = plugin.downloadHint;
    return;
  }

  if (runtime.ttsModelId === 'kokoro') {
    els.ttsDownloadHint.textContent =
      kokoroMode() === 'wasm-q8'
        ? 'First generation downloads about 88 MB (Q8). Later runs use the local cache.'
        : 'First generation downloads about 325 MB (FP32). Later runs use the local cache.';
    return;
  }

  if (runtime.ttsModelId === 'woof') {
    els.ttsDownloadHint.textContent =
      'First generation downloads about 41 MB and caches it locally. Voice by Underdog Woof · non-commercial license.';
    return;
  }

  if (runtime.ttsModelId === 'reverb') {
    els.ttsDownloadHint.textContent =
      'First generation downloads the int4 Reverb model (~191 MB) plus the codec and caches them in OPFS. Reverb-TTS is non-commercial.';
    return;
  }

  els.ttsDownloadHint.textContent =
    '21 MB · Included with LocalScribe';
}

export function renderReverbLanguages(): void {
  els.ttsReverbLanguage.replaceChildren();
  for (const language of REVERB_LANGUAGES) {
    const option = document.createElement('option');
    option.value = language.id;
    option.textContent = language.label;
    els.ttsReverbLanguage.append(option);
  }
  els.ttsReverbLanguage.value = runtime.reverbLanguage;
}

export function renderTtsFormats(): void {
  els.ttsFormat.replaceChildren();
  for (const format of TTS_FORMATS) {
    const option = document.createElement('option');
    option.value = format.id;
    option.textContent = format.label;
    els.ttsFormat.append(option);
  }
  els.ttsFormat.value = runtime.ttsFormatId;
}

export function refreshTtsFormatHint(): void {
  const selected = (els.ttsFormat.value as TtsFormat) || 'mp3';
  const fast = new Set<TtsFormat>(['mp3', 'wav', 'flac', 'm4a', 'webm', 'opus']);
  els.ttsFormatHint.textContent = fast.has(selected)
    ? 'Fast local encoder · no FFmpeg download.'
    : 'FFmpeg fallback · loads the audio engine once.';
}

export async function currentKokoroEngine() {
  if (runtime.kokoroPreference === 'auto' && !state.forceCpu) await runtime.webgpuReady;
  const mode = kokoroMode();
  if (runtime.kokoroEngine?.mode !== mode) {
    void runtime.kokoroEngine?.dispose();
    runtime.kokoroEngine = new KokoroEngine(mode);
  }
  return runtime.kokoroEngine;
}

export function currentWoofEngine(): WoofTtsEngine {
  const webgpu = state.webgpu.supported && !state.forceCpu && els.ttsWoofDevice.value !== 'cpu';
  const ar = webgpu && els.ttsWoofDevice.value !== 'hybrid';
  if (runtime.woofEngine?.webgpu !== webgpu || runtime.woofEngine.ar !== ar) {
    runtime.woofEngine?.dispose();
    runtime.woofEngine = new WoofTtsEngine(webgpu, ar);
  }
  return runtime.woofEngine;
}

export function renderTtsModel(): void {
  const kokoro = runtime.ttsModelId === 'kokoro';
  const woof = runtime.ttsModelId === 'woof';
  const reverb = runtime.ttsModelId === 'reverb';
  const previousVoice = els.ttsVoice.value;
  els.ttsModel.value = runtime.ttsModelId;
  byId('tts-woof-device-field').classList.toggle('hidden', !woof);
  for (const option of Array.from(els.ttsWoofDevice.options)) {
    if (option.value !== 'webgpu' && option.value !== 'hybrid') continue;
    option.disabled = state.forceCpu || !state.webgpu.supported;
    if (option.disabled && option.selected) els.ttsWoofDevice.value = 'auto';
  }
  els.ttsKokoroDeviceField.classList.toggle('hidden', !kokoro);
  els.ttsPhonemizerField.classList.toggle('hidden', kokoro || woof || reverb);
  els.ttsReverbFields.classList.toggle('hidden', !reverb);
  els.ttsPhonemizer.value = runtime.ttsPhonemizerMode;
  const plugin = ttsPlugin();
  els.ttsSpeed.disabled = plugin?.usesSpeed === false;
  els.ttsSpeedValue.textContent = els.ttsSpeed.disabled ? '1.0×' : Number(els.ttsSpeed.value).toFixed(2) + '×';
  if (plugin) els.ttsPhonemizerField.classList.add('hidden');
  const languages = plugin?.languages?.() ?? [];
  els.ttsLanguageField.classList.toggle('hidden', !languages.length);
  if (languages.length) {
    if (!languages.some((entry) => entry.id === runtime.ttsLanguage)) runtime.ttsLanguage = plugin?.defaultLanguage ?? languages[0].id;
    els.ttsLanguage.replaceChildren(...languages.map((entry) => new Option(entry.label, entry.id)));
    els.ttsLanguage.value = runtime.ttsLanguage;
  }

  const webgpuOption = els.ttsKokoroDevice.querySelector<HTMLOptionElement>(
    'option[value="webgpu"]',
  );
  if (webgpuOption) {
    webgpuOption.disabled = !state.webgpu.supported || state.forceCpu;
    webgpuOption.textContent = state.forceCpu ? 'WebGPU · disabled in Settings' : state.webgpu.supported
      ? 'WebGPU · fp32 · ~325 MB'
      : 'WebGPU · unavailable in this browser';
  }
  const auto = els.ttsKokoroDevice.querySelector<HTMLOptionElement>('option[value="auto"]')!;
  auto.textContent = state.webgpu.supported && !state.forceCpu ? 'Auto · WebGPU · FP32 · ~325 MB'
    : runtime.kokoroCpuDefault === 'wasm-q8' ? 'Auto · CPU · Q8 · ~88 MB' : 'Auto · CPU · FP32 · ~325 MB';
  els.ttsKokoroDevice.value = runtime.kokoroPreference === 'webgpu' && webgpuOption?.disabled ? 'wasm' : runtime.kokoroPreference;
  els.ttsVoice.replaceChildren();

  if (plugin) {
    els.ttsModelTitle.textContent = plugin.title;
    els.ttsModelDescription.textContent = plugin.description;
    els.ttsModelFacts.innerHTML = plugin.facts
      .map((fact) => `<div><p class="field-label">${escapeHtml(fact.label)}</p><p class="mt-1 ${fact.warn ? 'text-amber-200/80' : 'text-slate-300'}">${escapeHtml(fact.value)}</p></div>`)
      .join('');
    els.ttsModelCaveat.textContent = plugin.caveat;
    els.ttsModelLink.href = plugin.link.href;
    els.ttsModelLink.textContent = plugin.link.text;
    for (const voice of plugin.voices(runtime.ttsLanguage)) els.ttsVoice.append(new Option(voice.label, voice.id));
  } else if (reverb) {
    els.ttsModelTitle.textContent = 'Reverb-TTS';
    els.ttsModelDescription.textContent =
      'A 297M-parameter zero-shot voice cloner in seven languages. Give it 3–20 seconds of clean speech and its transcript, and it speaks any text in that voice through the ruNNtime WebGPU runtime.';
    els.ttsModelFacts.innerHTML = `
      <div><p class="field-label">Parameters</p><p class="mt-1 text-slate-300">297M</p></div>
      <div><p class="field-label">Model size</p><p class="mt-1 text-slate-300">~191 MB int4</p></div>
      <div><p class="field-label">Output</p><p class="mt-1 text-slate-300">24 kHz mono</p></div>
      <div><p class="field-label">Languages</p><p class="mt-1 text-slate-300">7</p></div>
      <div><p class="field-label">Voices</p><p class="mt-1 text-slate-300">Zero-shot clone</p></div>
      <div><p class="field-label">License</p><p class="mt-1 text-amber-200/80">Non-commercial</p></div>
    `;
    els.ttsModelCaveat.textContent =
      `${REVERB_LICENSE}. Needs WebGPU with shader-f16 for the best path; the runtime and codec are downloaded once and cached in OPFS. The reference clip is decoded locally and never uploaded.`;
    els.ttsModelLink.href = 'https://huggingface.co/software-mansion/Reverb-TTS';
    els.ttsModelLink.textContent = 'Model card ↗';

    const option = document.createElement('option');
    option.value = 'reference';
    option.textContent = 'Reference voice · your clip';
    els.ttsVoice.append(option);
  } else if (woof) {
    els.ttsModelTitle.textContent = 'Underdog Woof';
    els.ttsModelDescription.textContent =
      'A 38.2M-parameter English text-to-speech model in a 41 MB NumPy weight file. Two voices, 24 kHz output, and no ONNX graph: a typed-array port of the reference runtime runs in a local worker.';
    els.ttsModelFacts.innerHTML = `
      <div><p class="field-label">Parameters</p><p class="mt-1 text-slate-300">38.2M</p></div>
      <div><p class="field-label">Model size</p><p class="mt-1 text-slate-300">41 MB NPZ</p></div>
      <div><p class="field-label">Output</p><p class="mt-1 text-slate-300">24 kHz mono</p></div>
      <div><p class="field-label">Language</p><p class="mt-1 text-slate-300">English</p></div>
      <div><p class="field-label">Voices</p><p class="mt-1 text-slate-300">Juno, Mira</p></div>
      <div><p class="field-label">License</p><p class="mt-1 text-amber-200/80">Non-commercial</p></div>
    `;
    els.ttsModelCaveat.textContent =
      `Weights and port: ${WOOF_LICENSE}. Commercial use needs a license from Underdog. The first generation downloads about 41 MB and caches it locally. Auto uses WebGPU when available and falls back to CPU. WebGPU + CPU uses the GPU only for waveform decoding. The speed slider does not affect Woof.`;
    els.ttsModelLink.href =
      'https://huggingface.co/ConwayResearch/Underdog-Woof';
    els.ttsModelLink.textContent = 'Model card ↗';

    for (const voice of WOOF_VOICES) {
      const option = document.createElement('option');
      option.value = voice.id;
      option.textContent = voice.label;
      els.ttsVoice.append(option);
    }
  } else if (kokoro) {
    els.ttsModelTitle.textContent = 'Kokoro-82M';
    els.ttsModelDescription.textContent =
      'An 82M-parameter StyleTTS2 model with 28 English voices. The selected weights download on first use. Apache 2.0.';
    els.ttsModelFacts.innerHTML = `
      <div><p class="field-label">Parameters</p><p class="mt-1 text-slate-300">82M</p></div>
      <div><p class="field-label">Model size</p><p class="mt-1 text-slate-300">${kokoroMode() === 'wasm-q8' ? '~88 MB Q8' : '~325 MB FP32'}</p></div>
      <div><p class="field-label">Output</p><p class="mt-1 text-slate-300">24 kHz mono</p></div>
      <div><p class="field-label">Language</p><p class="mt-1 text-slate-300">English</p></div>
      <div><p class="field-label">Voices</p><p class="mt-1 text-slate-300">28 US/UK</p></div>
      <div><p class="field-label">Released</p><p class="mt-1 text-slate-300">Jan 2025</p></div>
    `;
    els.ttsModelCaveat.textContent =
      kokoroMode() === 'webgpu'
        ? 'WebGPU accelerates FP32 synthesis. Some operations run on CPU. If WebGPU fails, Kokoro retries on CPU.'
        : `Kokoro runs on CPU/WASM with ${kokoroMode() === 'wasm-q8' ? 'Q8' : 'FP32'} weights. The model and voice files are cached locally after the first generation.`;
    els.ttsModelLink.href =
      'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX';
    els.ttsModelLink.textContent = 'Model card ↗';

    for (const voice of KOKORO_VOICES) {
      const option = document.createElement('option');
      option.value = voice.id;
      option.textContent = voice.label;
      els.ttsVoice.append(option);
    }
  } else {
    els.ttsModelTitle.textContent = 'tiny-voca';
    els.ttsModelDescription.textContent =
      'A 4.5M-parameter English text-to-speech model trained from scratch. Two voices, 24 kHz output, and a source-filter waveform generator. Apache 2.0.';
    els.ttsModelFacts.innerHTML = `
      <div><p class="field-label">Parameters</p><p class="mt-1 text-slate-300">4.5M</p></div>
      <div><p class="field-label">Model size</p><p class="mt-1 text-slate-300">21 MB ONNX</p></div>
      <div><p class="field-label">Output</p><p class="mt-1 text-slate-300">24 kHz mono</p></div>
      <div><p class="field-label">Language</p><p class="mt-1 text-slate-300">English</p></div>
      <div><p class="field-label">Voices</p><p class="mt-1 text-slate-300">F2, M2</p></div>
      <div><p class="field-label">Released</p><p class="mt-1 text-slate-300">Nov 2026</p></div>
    `;
    els.ttsModelCaveat.textContent =
      runtime.ttsPhonemizerMode === 'fast'
        ? 'The fast phonemizer uses dizione’s 125k-word IPA lexicon plus a local eSpeak-ng fallback (about 3 MB). It skips Pyodide and NumPy, so the first generation starts almost immediately; unusual names use eSpeak. No text leaves the browser.'
        : 'Text is phonemized by dizione inside a local Pyodide worker. dizione’s context and homograph model is more accurate for unusual names. The first run loads about 25 MB of runtime files plus the 21 MB voice model and 5 MB phonemizer data; no network request carries your text.';
    els.ttsModelLink.href = 'https://github.com/n4ze3m/tiny-voca';
    els.ttsModelLink.textContent = 'Model source ↗';

    for (const [value, label] of [
      ['0', 'F2 · female, American English'],
      ['1', 'M2 · male, American English'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      els.ttsVoice.append(option);
    }
  }

  renderVoiceGallery();
  updateTtsDownloadHint();
  updateTtsCount();
  updateReverbUi();

  if (!runtime.ttsBusy) {
    els.ttsGenerateBtn.disabled = (reverb || Boolean(plugin?.requiresWebgpu)) && !state.webgpu.supported;
  }

  if (reverb && !state.webgpu.supported) {
    els.ttsStatus.textContent =
      'Reverb-TTS needs WebGPU. This browser or device has no usable adapter, so choose another voice engine.';
  }

  if (
    previousVoice &&
    [...els.ttsVoice.options].some((option) => option.value === previousVoice)
  ) {
    els.ttsVoice.value = previousVoice;
    renderVoiceSelection();
  }
}

interface PlaybackOutput {
  context: AudioContext;
  sources: Set<AudioBufferSourceNode>;
}

// Creating and closing an AudioContext costs tens of milliseconds on some
// systems. Keep one context per sample rate for the page lifetime and cancel
// the previous generation when a new one starts playing.
const playbackOutputs = new Map<number, PlaybackOutput>();

function playbackOutput(sampleRate: number): PlaybackOutput {
  let output = playbackOutputs.get(sampleRate);
  if (!output || output.context.state === 'closed') {
    output = { context: new AudioContext({ sampleRate }), sources: new Set() };
    playbackOutputs.set(sampleRate, output);
  }
  if (output.context.state === 'suspended') {
    void output.context.resume().catch(() => undefined);
  }
  return output;
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const output of playbackOutputs.values()) {
      void output.context.close().catch(() => undefined);
    }
    playbackOutputs.clear();
  });
}

export class LivePlayer {
  private output: PlaybackOutput | null = null;
  private at = 0;
  private sources = new Set<AudioBufferSourceNode>();

  push(pcm: Float32Array, sampleRate: number): void {
    if (!this.output) {
      const output = playbackOutput(sampleRate);
      for (const source of output.sources) {
        try { source.stop(); } catch { /* already stopped */ }
        try { source.disconnect(); } catch { /* already disconnected */ }
      }
      output.sources.clear();
      this.output = output;
    }
    const { context, sources } = this.output;
    const buffer = context.createBuffer(1, pcm.length, sampleRate);
    buffer.getChannelData(0).set(pcm);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.addEventListener('ended', () => {
      sources.delete(source);
      this.sources.delete(source);
      try { source.disconnect(); } catch { /* context may be gone */ }
    }, { once: true });
    // A short lead keeps the first chunks from underrunning.
    this.at = Math.max(this.at, context.currentTime + 0.12);
    source.start(this.at);
    sources.add(source);
    this.sources.add(source);
    this.at += buffer.duration;
  }

  finish(): void {
    // Scheduled sources continue playing in the shared context.
  }

  stop(): void {
    for (const source of this.sources) {
      try { source.stop(); } catch { /* already stopped */ }
      try { source.disconnect(); } catch { /* already disconnected */ }
      this.output?.sources.delete(source);
    }
    this.sources.clear();
  }
}

export function previewTextFor(language: string): string {
  const samples: Record<string, string> = {
    en: PREVIEW_TEXT,
    ar: 'مرحبًا، هذه عينة من صوتي على جهازك.',
    cs: 'Ahoj, toto je ukázka mého hlasu na vašem zařízení.',
    fa: 'سلام، این نمونه‌ای از صدای من روی دستگاه شماست.',
    hi: 'नमस्ते, यह आपके डिवाइस पर बनी मेरी आवाज़ का एक नमूना है।',
    ru: 'Здравствуйте, это пример моего голоса на вашем устройстве.',
    uk: 'Вітаю, це зразок мого голосу на вашому пристрої.',
    zh: '你好，这是在你的设备上生成的语音示例。',
    es: 'Hola, esta es una vista previa de mi voz, generada en tu propio dispositivo.',
    fr: 'Bonjour, ceci est un aperçu de ma voix, généré sur votre appareil.',
    de: 'Hallo, das ist eine Vorschau meiner Stimme, direkt auf deinem Gerät erzeugt.',
    pt: 'Olá, esta é uma prévia da minha voz, gerada no seu próprio aparelho.',
    it: 'Ciao, questa è un’anteprima della mia voce, generata sul tuo dispositivo.',
    ja: 'こんにちは。これはあなたの端末で作られた音声のプレビューです。',
    ko: '안녕하세요. 이 기기에서 만든 목소리 미리 듣기입니다.',
  };
  return samples[language] ?? PREVIEW_TEXT;
}

export function warmTinyVoca(): void {
  if (runtime.ttsWarmStarted || runtime.ttsBusy || runtime.ttsModelId !== 'tiny-voca') return;
  runtime.ttsWarmStarted = true;

  if (!runtime.ttsEngine) runtime.ttsEngine = new TinyVocaEngine(runtime.ttsPhonemizerMode);
  void runtime.ttsEngine.load().catch(() => {
    // A real Generate click will retry and show the error.
    runtime.ttsWarmStarted = false;
  });
}

function benchmarkSeed(): number | undefined {
  if (typeof location === 'undefined') return undefined;
  const value = new URLSearchParams(location.search).get('tts-seed');
  if (value === null || value === '') return undefined;
  const seed = Number(value);
  return Number.isFinite(seed) ? seed : undefined;
}

export async function generateSpeech(): Promise<void> {
  if (runtime.ttsBusy) return;

  const prepared = prepareSpeechText(els.ttsText.value);
  const text = prepared.text;
  if (!text) {
    els.ttsStatus.textContent = 'Type some English text first.';
    els.ttsText.focus();
    return;
  }
  if (isEnglishOnlyEngine(runtime.ttsModelId) && prepared.nonLatinShare > 0.3) {
    els.ttsStatus.textContent = 'This voice only speaks English, and most of this text is in another script. Choose Supertonic 3 or Reverb-TTS for other languages.';
    els.ttsText.focus();
    return;
  }

  if (text.length > TTS_TEXT_LIMIT) {
    els.ttsStatus.textContent = `Shorten the text to ${TTS_TEXT_LIMIT.toLocaleString()} characters.`;
    els.ttsText.focus();
    return;
  }

  // Plugin and engine backend selection depends on WebGPU availability.
  await runtime.webgpuReady;
  const format = runtime.ttsFormatId;

  runtime.ttsBusy = true;
  els.ttsKokoroDevice.disabled = true;
  // Switching engine or voice mid-generation used to warm another engine on
  // the shared phonemizer and leave Kokoro stuck. Lock them until it ends.
  els.ttsModel.disabled = true;
  els.ttsLanguage.disabled = true;
  els.ttsVoice.disabled = true;
  runtime.ttsCancelled = false;
  runtime.ttsAbort = new AbortController();
  els.ttsWoofDevice.disabled = true;
  els.ttsGenerateBtn.disabled = true;
  els.ttsCancelBtn.classList.remove('hidden');
  els.ttsCancelBtn.disabled = false;
  els.ttsCancelBtn.textContent = 'Cancel';
  els.ttsResult.classList.add('hidden');
  els.ttsProgress.classList.remove('hidden');
  els.ttsProgressLabel.textContent = 'Starting the local voice…';
  els.ttsProgressDetail.textContent = '0%';
  setBar(els.ttsProgressBar, 0);

  const speechJob = startJob('Generating speech', 'tts');
  speechJob.onCancel(() => els.ttsCancelBtn.click());
  speechJob.context('', [els.ttsModel.selectedOptions[0]?.text || runtime.ttsModelId, els.ttsVoice.value, runtime.ttsFormatId.toUpperCase()].filter(Boolean).join(' · '));
  const speechProgress = (percent: number) => {
    setBar(els.ttsProgressBar, percent);
    speechJob.update(percent / 100, els.ttsProgressLabel.textContent ?? '');
  };
  let completed = false;
  let result: TtsResult | null = null;
  const plugin = ttsPlugin();
  const seed = benchmarkSeed();
  let live: LivePlayer | null = plugin ? (plugin.streams ? new LivePlayer() : null) : new LivePlayer();
  const streamChunk = live ? (pcm: Float32Array, rate: number) => live!.push(pcm, rate) : undefined;

  try {
    if (plugin) {
      await plugin.load((progress) => {
        const percent = downloadPercent(progress.loaded, progress.total, 5, 5, 85);
        els.ttsProgressLabel.textContent = withTransfer(ttsMeter, progress.text, progress.loaded, progress.total);
        els.ttsProgressDetail.textContent = `${Math.round(percent)}%`;
        speechProgress(percent);
      }, runtime.ttsAbort.signal);
      const audio = await plugin.speak({
        text,
        voice: els.ttsVoice.value,
        speed: Number(els.ttsSpeed.value),
        language: runtime.ttsLanguage || plugin.defaultLanguage,
        signal: runtime.ttsAbort.signal,
        ...(seed === undefined ? {} : { seed }),
        onChunk: streamChunk,
        onProgress: (fraction, label) => {
          els.ttsProgressLabel.textContent = label + (live ? ' · playing as it speaks' : '');
          els.ttsProgressDetail.textContent = fraction === null ? '' : `${Math.round(fraction * 100)}%`;
          speechProgress(fraction === null ? 90 : fraction * 100);
        },
      });
      live?.finish();
      result = ttsResultFromSamples(audio.samples, audio.sampleRate);
    } else if (runtime.ttsModelId === 'kokoro') {
      const kokoroEngine = await currentKokoroEngine();
      await kokoroEngine.load((progress) => {
        const percent = progress.phase === 'ready' ? 100 : downloadPercent(progress.loaded, progress.total, 10, 5, 90);
        els.ttsProgressLabel.textContent = withTransfer(ttsMeter, progress.text, progress.loaded, progress.total);
        els.ttsProgressDetail.textContent = `${Math.round(percent)}%`;
        speechProgress(percent);
      });

      result = await kokoroEngine.speak(
        text,
        els.ttsVoice.value,
        Number(els.ttsSpeed.value),
        (done, total) => {
          const percent = total > 0 ? (done / total) * 100 : 0;
          els.ttsProgressLabel.textContent =
            done >= total
              ? 'Finishing the audio…'
              : `Synthesizing sentence ${Math.min(done + 1, total)} of ${total}…`;
          els.ttsProgressDetail.textContent = `${Math.round(percent)}%`;
          speechProgress(percent);
        },
        () => runtime.ttsCancelled,
        runtime.ttsAbort.signal,
        streamChunk,
      );
    } else if (runtime.ttsModelId === 'woof') {
      const woofEngine = currentWoofEngine();

      await woofEngine.load((progress) => {
        const percent =
          progress.phase === 'prepare'
            ? 95
            : progress.total > 0
              ? Math.min(90, (progress.loaded / progress.total) * 90)
              : 5;
        els.ttsProgressLabel.textContent = progress.phase === 'download' && !progress.cached
          ? withTransfer(ttsMeter, 'Downloading Woof weights', progress.loaded, progress.total)
          : woofProgressText(progress);
        els.ttsProgressDetail.textContent = `${Math.round(percent)}%`;
        speechProgress(percent);
      }, runtime.ttsAbort.signal);

      result = await woofEngine.speak(
        text,
        els.ttsVoice.value,
        (progress) => {
          const percent =
            progress.pieces && progress.pieces > 0
              ? ((progress.piece ?? 0) / progress.pieces) * 100
              : 0;
          els.ttsProgressLabel.textContent = woofProgressText(progress);
          els.ttsProgressDetail.textContent = `${Math.round(percent)}%`;
          speechProgress(percent);
        },
        runtime.ttsAbort.signal,
        streamChunk,
      );
    } else if (runtime.ttsModelId === 'reverb') {
      if (!runtime.reverbClip) {
        throw new Error('Add a reference clip and its transcript first.');
      }
      if (!els.ttsReverbTranscript.value.trim()) {
        throw new Error('Type what the reference clip says first.');
      }

      const voice =
        runtime.reverbVoice ??
        (await buildReverbVoice(runtime.ttsAbort.signal, (progress) => {
          const percent = progress.phase === 'ready' ? 90 : downloadPercent(progress.loaded, progress.total, 25, 5, 80);
          els.ttsProgressLabel.textContent = progress.text;
          els.ttsProgressDetail.textContent = `${percent}%`;
          speechProgress(percent);
        }));

      if (!voice || !runtime.reverbEngine) {
        throw new Error('The reference voice could not be built.');
      }

      els.ttsProgressLabel.textContent = 'Cloning the reference voice…';
      els.ttsProgressDetail.textContent = '92%';
      speechProgress(92);

      const audio = await runtime.reverbEngine.speak(
        text,
        voice,
        { steps: REVERB_STEPS, seed: 0, onChunk: streamChunk },
        (done, total) => {
          const percent = total > 0 ? 92 + (done / total) * 8 : 92;
          els.ttsProgressLabel.textContent = `Cloning the reference voice · ${Math.min(
            done + 1,
            total,
          )} of ${total}…`;
          els.ttsProgressDetail.textContent = `${Math.round(percent)}%`;
          speechProgress(percent);
        },
      );
      result = ttsResultFromSamples(audio.samples, audio.sampleRate);
    } else {
      if (!runtime.ttsEngine) runtime.ttsEngine = new TinyVocaEngine(runtime.ttsPhonemizerMode);

      await runtime.ttsEngine.load((progress) => {
        const percent =
          progress.phase === 'ready'
            ? 100
            : progress.phase === 'model'
              ? downloadPercent(progress.loaded, progress.total, 55, 40, 55)
              : progress.phase === 'phonemes'
                ? 35
                : 15;
        els.ttsProgressLabel.textContent = withTransfer(ttsMeter, progress.text, progress.loaded, progress.total);
        els.ttsProgressDetail.textContent = `${Math.round(percent)}%`;
        speechProgress(percent);
      });

      result = await runtime.ttsEngine.speak(
        text,
        Number(els.ttsVoice.value),
        Number(els.ttsSpeed.value),
        (done, total) => {
          const percent = total > 0 ? (done / total) * 100 : 0;
          els.ttsProgressLabel.textContent =
            done >= total
              ? 'Finishing the audio…'
              : `Synthesizing sentence ${Math.min(done + 1, total)} of ${total}…`;
          els.ttsProgressDetail.textContent = `${Math.round(percent)}%`;
          speechProgress(percent);
        },
        () => runtime.ttsCancelled,
        streamChunk,
      );
    }

    els.ttsProgressLabel.textContent = 'Encoding the selected format…';
    els.ttsProgressDetail.textContent = '100%';
    speechProgress(100);

    runtime.ttsAbort.signal.throwIfAborted();
    const generated = result;
    const output = await convertTtsResult(generated, format, (status) => {
      els.ttsProgressLabel.textContent = status;
    });

    if (runtime.ttsAbort.signal.aborted && output.url !== generated.url) URL.revokeObjectURL(output.url);
    runtime.ttsAbort.signal.throwIfAborted();
    if (output.url !== generated.url) URL.revokeObjectURL(generated.url);
    result = null;

    els.ttsProgressLabel.textContent = 'Speech ready.';
    els.ttsProgressDetail.textContent = '100%';
    speechProgress(100);
    showSpeechResult(output);
    if (runtime.ttsModelId === 'kokoro' && runtime.kokoroEngine) {
      const backend = runtime.kokoroEngine.backend;
      els.ttsMeta.dataset.backend = backend;
      els.ttsMeta.textContent += ' · ' + (backend === 'webgpu' ? 'WebGPU · FP32' :
        backend === 'wasm-q8' ? 'CPU · Q8' : runtime.kokoroEngine.mode === 'webgpu' ? 'CPU fallback · FP32' : 'CPU · FP32');
    }
    if (runtime.ttsModelId === 'woof' && runtime.woofEngine) {
      els.ttsMeta.dataset.backend = runtime.woofEngine.backend;
      els.ttsMeta.textContent += ' · ' + (runtime.woofEngine.backend === 'Hybrid' ? 'WebGPU + CPU' : runtime.woofEngine.backend);
    }
    if (!els.ttsMeta.dataset.backend) {
      const runsOn = plugin && 'runsOn' in plugin
        ? String((plugin as { runsOn?: string }).runsOn ?? '')
        : runtime.ttsModelId === 'reverb' ? 'WebGPU' : runtime.ttsEngine ? 'CPU (WASM)' : '';
      if (runsOn) els.ttsMeta.dataset.backend = runsOn;
    }
    completed = true;
    els.ttsStatus.textContent = `The ${output.extension.toUpperCase()} audio is ready. Play it here or download it; everything was generated locally.`;
  } catch (error) {
    live?.stop();
    if (result) URL.revokeObjectURL(result.url);
    if (isAbortError(error) || (error instanceof Error && error.name === 'AbortError')) {
      els.ttsStatus.textContent = 'Speech generation cancelled.';
    } else {
      els.ttsStatus.textContent = describeError(error);
    }
    els.ttsProgress.classList.add('hidden');
  } finally {
    speechJob.finish(els.ttsStatus.textContent ?? '', completed);
    runtime.ttsBusy = false;
    els.ttsWoofDevice.disabled = runtime.previewBusy;
    els.ttsKokoroDevice.disabled = runtime.previewBusy;
    els.ttsModel.disabled = false;
    els.ttsLanguage.disabled = false;
    els.ttsVoice.disabled = false;
    runtime.ttsAbort = null;
    els.ttsGenerateBtn.disabled = false;
    els.ttsCancelBtn.classList.add('hidden');
    els.ttsCancelBtn.disabled = false;
    els.ttsCancelBtn.textContent = 'Cancel';
  }
}

export function showSpeechResult(result: TtsOutput): void {
  if (runtime.ttsObjectUrl) URL.revokeObjectURL(runtime.ttsObjectUrl);
  runtime.ttsObjectUrl = result.url;

  delete els.ttsMeta.dataset.backend;
  els.ttsAudio.src = result.url;
  els.ttsDownload.href = result.url;
  const plugin = ttsPlugin();
  els.ttsDownload.download = `${
    plugin ? plugin.slug : runtime.ttsModelId === 'kokoro'
      ? 'kokoro'
      : runtime.ttsModelId === 'woof'
        ? 'underdog-woof'
        : runtime.ttsModelId === 'reverb'
          ? 'reverb-tts'
          : 'tiny-voca'
  }.${result.extension}`;
  els.ttsDownload.querySelector('[data-label]')!.textContent = `Download ${result.extension.toUpperCase()}`;
  els.ttsMeta.textContent = `${result.sampleRate / 1000} kHz mono · ${result.extension.toUpperCase()} · ${formatDuration(result.duration)} · ${
    plugin ? plugin.title : runtime.ttsModelId === 'kokoro'
      ? 'Kokoro-82M'
      : runtime.ttsModelId === 'woof'
        ? 'Underdog Woof'
        : runtime.ttsModelId === 'reverb'
          ? 'Reverb-TTS'
          : 'tiny-voca'
  }`;
  els.ttsResult.classList.remove('hidden');
}
