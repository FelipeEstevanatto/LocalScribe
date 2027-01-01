import type { WaveSource } from '../audio/wave-source.ts';
import { summarizeWave, openWaveSource, streamWaveChunks, addWavePeaks } from '../audio/wave-source.ts';
import type { DecodedAudio } from './audio.ts';
import { isSupportedFile, formatBytes, decodeAudioFile, formatDuration, computePeaks, splitAtSilence, TARGET_SAMPLE_RATE } from './audio.ts';
import { AppError, isAbortError } from '../app/errors.ts';
import { decodeGroup } from './batch-policy.ts';
import { segmentBatches } from './segment-batches.ts';
import { getModelCacheStatus, type TranscribeOptions, type TranscriptionResult } from './model.ts';
import type { RecoveryRun } from './transcription-recovery.ts';
import { recoveryFile, pendingRecoveryFile, sameRecoveryFile, resumeSegments, isRecoveryEnabled, saveRecoverySegments, clearRecoverySegments } from './transcription-recovery.ts';
import { polishTranscript } from './postprocess.ts';
import { correctVocabulary } from './vocabulary.ts';
import { activeVocabularyRules } from './vocabulary-ui.ts';
import type { ExportFormat } from '../app/exports.ts';
import { realignSpeakerSegments, realignSegments, buildExport } from '../app/exports.ts';
import { clearError, escapeHtml, setBusy, setStatus, showError, showToast, startJob, updateCounts } from '../app/ui.ts';
import { byId } from '../app/dom.ts';
import { navigate } from '../app/router.ts';
import { currentClean, currentBatchSize, reduceBatchSize, currentModel, currentVariant, dropEngine, ensureEngine, modelRunsOnCpu, refreshCacheStatus, refreshStorageStatus, resetProgressBars, setBar } from '../app/model-picker.ts';
import { detectSpeakers, flushHistoryEdit, renderSpeakerLines, scheduleHistoryEditSave, speakerExportSegments } from './speakers.ts';
import { beginReceiptRun, endReceiptRun } from '../app/receipt.ts';
import { currentExportMeta, persistTranscript, saveBlob, showRunStats, warnRecoveryStorage } from './queue-controller.ts';
import { SAMPLE_URL, recorder, runtime, state } from '../main.ts';
import { els } from '../app/dom.ts';
import type { AppState } from '../main.ts';

export function publishSourcePeaks(peaks: Float32Array): void {
  state.sourcePeaks = peaks;
  runtime.waveformPeaksFor = null;
  scheduleWaveformDraw();
}

export function startSourceWaveOverview(source: WaveSource): void {
  if (runtime.sourceWaveComplete || runtime.sourceWaveController) return;
  const controller = new AbortController();
  runtime.sourceWaveController = controller;
  void summarizeWave(source, controller.signal, (peaks) => {
    if (state.audio === source) publishSourcePeaks(peaks);
  }).then(({ peaks }) => {
    if (state.audio !== source || controller.signal.aborted) return;
    runtime.sourceWaveComplete = true;
    publishSourcePeaks(peaks);
  }).catch(() => undefined).finally(() => {
    if (runtime.sourceWaveController === controller) runtime.sourceWaveController = null;
  });
}

export function stopSourceWaveOverview(): void {
  runtime.sourceWaveController?.abort();
  runtime.sourceWaveController = null;
}

export async function handleFile(file: File): Promise<'cancelled' | void> {
  if (state.busy !== 'idle') return;

  clearError();

  if (!isSupportedFile(file)) {
    showError(
      new AppError(`“${file.name}” is not a supported audio file.`, {
        code: 'UNSUPPORTED_FILE',
        hint: 'Use OGG, WAV, MP3, M4A, MP4, or WebM. If the file is audio with a different extension, convert it first.',
      }),
    );
    els.fileInput.value = '';
    return;
  }

  resetAudio();
  resetTranscript();

  state.file = file;
  els.fileInfo.classList.remove('hidden');
  els.fileName.textContent = file.name;
  els.fileMeta.textContent = `${formatBytes(file.size)} · decoding locally…`;
  els.progressPanel.classList.remove('hidden');
  els.progressStatus.textContent = 'Reading audio locally…';
  els.downloadProgress.classList.add('hidden');
  els.inferenceProgress.classList.add('hidden');

  const controller = new AbortController();
  state.controller = controller;
  setBusy('decoding');
  const opening = runtime.queueJob ?? startJob('Opening audio', 'transcribe');
  opening.context(file.name);
  opening.onCancel(() => {
    if (runtime.queueRunning) runtime.queuePauseRequested = true;
    controller.abort();
  });

  try {
    const source = await openWaveSource(file);
    const streamed = source ? (source.duration >= 120 ? source : null) : await import('../video/media-wave-source.ts')
      .then(({ openMediaWaveSource }) => openMediaWaveSource(file, controller.signal));
    const decoded = streamed ?? await decodeAudioFile(file, {
      signal: controller.signal,
      onFallback: (message) => {
        els.fileMeta.textContent = `${formatBytes(file.size)} · ${message}`;
      },
    });
    if (controller.signal.aborted) {
      streamed?.dispose?.();
      throw controller.signal.reason;
    }
    state.audio = decoded;

    const url = URL.createObjectURL(file);
    state.objectUrl = url;
    els.audioPlayer.src = url;
    els.audioPlayer.classList.remove('hidden');
    els.waveform.classList.remove('hidden');
    els.fileMeta.textContent = `${formatBytes(file.size)} · ${formatDuration(decoded.duration)} · ${
      decoded.originalChannels === 1 ? 'mono' : `${decoded.originalChannels}ch`
    } ${Math.round(decoded.originalSampleRate / 1000)} kHz → 16 kHz mono`;

    scheduleWaveformDraw();
    els.transcribeBtn.disabled = false;
    setStatus(`Ready to transcribe ${formatDuration(decoded.duration)} of audio on this device.`);
    if (streamed) startSourceWaveOverview(streamed);
    opening.finish('Audio ready.');
  } catch (error) {
    opening.finish(controller.signal.aborted ? 'Cancelled.' : 'Could not open audio.', false);
    resetAudio();
    if (controller.signal.aborted) {
      setStatus('Audio import cancelled.');
      return 'cancelled';
    }
    showError(error);
  } finally {
    state.controller = null;
    els.fileInput.value = '';
    setBusy('idle');
  }
}

export async function getSampleFile(): Promise<File> {
  if (runtime.sampleFile) return runtime.sampleFile;

  const response = await fetch(SAMPLE_URL, { cache: 'force-cache' });
  if (!response.ok) {
    throw new AppError('The sample clip could not be loaded.', {
      code: 'SAMPLE_UNAVAILABLE',
      hint: 'Check the connection, or drop your own audio file instead.',
    });
  }

  const blob = await response.blob();
  runtime.sampleFile = new File([blob], 'jfk-sample.wav', {
    type: 'audio/wav',
    lastModified: Date.now(),
  });
  return runtime.sampleFile;
}

export async function loadSample(): Promise<void> {
  if (state.busy !== 'idle') return;
  navigate('transcribe');
  clearError();

  try {
    const file = await getSampleFile();
    await handleFile(file);
    if (state.busy !== 'idle' || !state.audio) return;

    const model = currentModel();
    const variant = currentVariant();
    const status = await getModelCacheStatus(model.id, variant.id, currentClean()).catch(
      () => null,
    );

    if (status?.cached) {
      await transcribe();
      return;
    }

    setStatus(
      `Sample ready. Transcribe to download ${formatBytes(variant.approxBytes)} and run ${model.name}.`,
    );
    els.transcribeBtn.focus();
    showToast('Sample loaded. One click to transcribe.');
  } catch (error) {
    showError(error);
  }
}

export async function startRecording(): Promise<void> {
  if (state.busy !== 'idle' || runtime.recording) return;

  clearError();
  resetAudio();
  resetTranscript();

  runtime.recording = true;
  els.recordPanel.classList.remove('hidden');
  els.recordLevel.style.width = '2%';
  els.recordTime.textContent = '0:00';
  setBusy('recording');
  setStatus('Requesting microphone access…');

  try {
    await recorder.start(({ elapsed, level }) => {
      els.recordTime.textContent = formatDuration(elapsed);
      els.recordLevel.style.width = `${Math.max(2, Math.round(level * 100))}%`;
    });
    if (!runtime.recording) return;
    runtime.micJob = startJob('Recording microphone', 'transcribe');
    runtime.micJob.context('', 'Stop and transcribe · ' + currentModel().name);
    runtime.micJob.onCancel(() => els.recordStop.click(), 'Stop');
    setStatus('Recording. Press Stop and transcribe when you are done.');
  } catch (error) {
    runtime.recording = false;
    els.recordPanel.classList.add('hidden');
    setBusy('idle');
    showError(error);
  }
}

export async function stopRecording(): Promise<void> {
  if (!runtime.recording) return;

  els.recordStop.disabled = true;
  runtime.micJob?.finish('Recording stopped.');
  runtime.micJob = undefined;
  els.recordStop.textContent = 'Finishing…';

  try {
    const file = await recorder.stop();
    runtime.recording = false;
    els.recordPanel.classList.add('hidden');
    els.recordLevel.style.width = '0%';
    setBusy('idle');
    await handleFile(file);
    if (state.busy === 'idle' && state.audio) await transcribe();
  } catch (error) {
    runtime.recording = false;
    els.recordPanel.classList.add('hidden');
    setBusy('idle');
    if (!isAbortError(error)) showError(error);
  } finally {
    els.recordStop.disabled = false;
    els.recordStop.textContent = 'Stop and transcribe';
  }
}

export function cancelRecording(): void {
  if (!runtime.recording) return;
  recorder.cancel();
  runtime.micJob?.finish('Recording cancelled.', false);
  runtime.micJob = undefined;
  runtime.recording = false;
  els.recordPanel.classList.add('hidden');
  els.recordLevel.style.width = '0%';
  els.recordTime.textContent = '0:00';
  setBusy('idle');
  setStatus('Recording cancelled.');
}

export function planAudioChunks(audio: DecodedAudio, signal: AbortSignal) {
  signal.throwIfAborted();
  const seconds = currentModel().chunkSeconds ?? 30;
  return splitAtSilence(audio.samples, TARGET_SAMPLE_RATE, seconds).map((chunk) => ({
    ...chunk,
    endSample: chunk.startSample + chunk.samples.length,
  }));
}

export async function transcribe(recoveryRun: RecoveryRun = 'single'): Promise<'done' | 'empty' | 'cancelled' | 'failed' | undefined> {
  const audio = state.audio;
  if (!audio || state.busy !== 'idle') return;
  const source = state.file ? recoveryFile(state.file) : null;
  const previous = recoveryRun === 'batch' ? pendingRecoveryFile('batch') : null;
  const canCheckpoint = source && (!previous || sameRecoveryFile(previous, source));
  const automatic = els.batchDecoding.value === 'auto';
  const settings = JSON.stringify([
    state.modelId, state.variantId, state.language, els.cleanMode.checked, modelRunsOnCpu(),
    ...(!automatic && currentBatchSize() > 1 ? [currentBatchSize()] : []),
  ]);

  clearError();
  resetTranscript();
  state.exportMeta = null;
  runtime.lastInferencePercent = -1;
  runtime.lastRunStats = null;
  els.runStats.classList.add('hidden');
  beginReceiptRun();

  state.controller = new AbortController();
  const signal = state.controller.signal;

  stopSourceWaveOverview();
  setBusy('transcribing');
  runtime.transcribeJob = runtime.queueJob ?? startJob('Transcribing', 'transcribe');
  const transcriptionController = state.controller;
  runtime.transcribeJob.onCancel(() => {
    if (runtime.queueRunning) runtime.queuePauseRequested = true;
    transcriptionController.abort();
  });
  runtime.transcribeJob.context(state.file?.name ?? '', [currentModel().name, currentVariant().id, modelRunsOnCpu() ? 'CPU' : 'WebGPU', state.language].filter(Boolean).join(' · '));
  // What the job tray reports when this run ends. Each exit path sets it.
  let jobOutcome: { message: string; ok: boolean } = { message: 'Stopped.', ok: false };
  resetProgressBars();
  els.progressPanel.classList.remove('hidden');
  els.downloadProgress.classList.add('hidden');
  els.inferenceProgress.classList.add('hidden');
  els.progressStatus.textContent = 'Preparing the model…';

  const started = performance.now();
  let modelReady = false;

  try {
    const loadStart = performance.now();
    let engine = await ensureEngine(signal);
    const loadMs = performance.now() - loadStart;
    modelReady = true;
    const runStart = performance.now();
    const wave = audio.samples === null ? audio : null;
    const plan = audio.samples === null ? null : planAudioChunks(audio, signal);
    const chunks = plan ?? streamWaveChunks(wave!, currentModel().chunkSeconds ?? 30, signal);

    if (plan?.length === 0 || wave?.sampleCount === 0) {
      throw new AppError('That file did not contain any audio to transcribe.', {
        code: 'NO_AUDIO',
      });
    }

    els.downloadProgress.classList.add('hidden');
    els.inferenceProgress.classList.remove('hidden');
    els.progressStatus.textContent = 'Transcribing on this device…';

    const segmentFor = (chunk: { startSample: number; endSample: number }) => ({
      start: chunk.startSample / TARGET_SAMPLE_RATE,
      end: chunk.endSample / TARGET_SAMPLE_RATE,
      text: '',
      partial: true,
    });
    const timeline = plan?.map(segmentFor);
    let restored = source ? resumeSegments(recoveryRun, source, settings, timeline) : [];
    state.segments = timeline?.map((segment, index) => index < restored.length
      ? { ...restored[index], partial: false } : segment) ?? [];
    renderSegments();

    let lastPartialUi = 0;
    // Segments fill in order, so the transcript is the finished segments plus
    // the one in progress. Keep the finished part instead of re-joining every
    // segment on each update (O(n²) over a long file).
    let finishedText = plan ? restored.map((segment) => segment.text).filter(Boolean).join(' ') : '';
    if (plan && restored.length) {
      els.transcript.value = finishedText;
      updateCounts();
      updateTranscriptButtons();
      updateInference(restored.length, plan.length, 0, `Resumed after segment ${restored.length} of ${plan.length}`);
    }
    const joinText = (head: string, tail: string): string => (head && tail ? `${head} ${tail}` : head || tail);
    let segmentIndex = 0;
    const peaks = wave ? state.sourcePeaks ?? new Float32Array(900) : null;
    const groupSize = () => engine.canBatch ? currentBatchSize() : 1;
    let pending: TranscriptionResult[] = [];
    for await (const { chunk, batch } of segmentBatches(chunks, groupSize, restored.length)) {
      signal.throwIfAborted();
      const index = segmentIndex++;
      if (plan && index < restored.length) continue;
      const label = `Segment ${index + 1}${plan ? ` of ${plan.length}` : ''} · ${formatDuration(chunk.startSample / TARGET_SAMPLE_RATE)}`;
      const report = (fraction: number, message = label): void => {
        if (wave) updateInference(chunk.startSample, wave.sampleCount, fraction, message, chunk.endSample - chunk.startSample);
        else updateInference(index, plan!.length, fraction, message);
      };
      const samples = chunk.samples;
      if (wave) {
        if (peaks && !runtime.sourceWaveComplete) {
          addWavePeaks(peaks, samples, chunk.startSample, wave.sampleCount);
          publishSourcePeaks(peaks);
        }
        const segment = segmentFor(chunk);
        const saved = restored[index];
        if (saved?.start === segment.start && saved.end === segment.end) {
          state.segments.push({ ...saved, partial: false });
          finishedText = joinText(finishedText, saved.text);
          els.transcript.value = finishedText;
          updateCounts();
          updateTranscriptButtons();
          updateSegmentRow(index);
          report(1, 'Resumed segment ' + (index + 1));
          continue;
        }
        if (saved) restored = restored.slice(0, index);
        state.segments.push(segment);
        updateSegmentRow(index);
      }
      report(0);

      const callbacks: TranscribeOptions = {
        signal,
        onPartial: (text) => {
          const segment = state.segments[index];
          if (!segment) return;
          segment.text = text.trim();
          segment.partial = true;
          const now = performance.now();
          if (now - lastPartialUi >= 150) {
            lastPartialUi = now;
            els.transcript.value = joinText(finishedText, segment.text);
            updateCounts();
            updateTranscriptButtons();
          }
          updateSegmentRow(index);
        },
        onProgress: (progress) => {
          report(progress.framesTotal > 0 ? progress.framesDone / progress.framesTotal : 0);
        },
      };
      if (batch) {
        pending = await decodeGroup(batch, groupSize(), signal, async (part, first) => {
          const options = first ? callbacks : { signal };
          if (part.length === 1) return [await engine.transcribe(part[0].samples, options)];
          return engine.transcribeBatch(part.map(c => c.samples), options);
        }, automatic ? async (limit) => {
          reduceBatchSize(limit);
          engine = await ensureEngine(signal);
        } : undefined);
      }
      const result = pending.shift() ?? await engine.transcribe(samples, callbacks);

      const segment = state.segments[index];
      if (segment) {
        segment.text = result.text.trim();
        segment.partial = false;
        segment.words = result.words?.flatMap((word) => {
          if (!Number.isFinite(word.start)) return [];
          const start = Math.max(segment.start, Math.min(segment.start + word.start, segment.end));
          const end = word.end !== null && Number.isFinite(word.end)
            ? Math.max(start, Math.min(segment.start + word.end, segment.end))
            : null;
          return [{ text: word.text, start, end }];
        });
      }
      if (source && canCheckpoint && isRecoveryEnabled()) {
        if (!saveRecoverySegments(recoveryRun, {
          source, settings, total: plan?.length ?? 0, segments: state.segments.slice(0, index + 1),
        })) warnRecoveryStorage();
      }

      finishedText = joinText(finishedText, segment?.text ?? '');
      els.transcript.value = finishedText;
      updateCounts();
      updateTranscriptButtons();
      // The rows already exist; patch this one instead of rebuilding the list.
      updateSegmentRow(index);
      highlightSegmentAtTime();
      report(1, `Segment ${index + 1}${plan ? ` of ${plan.length}` : ''} complete`);
    }
    if (wave) runtime.sourceWaveComplete = true;

    const rawText = state.segments
      .map((entry) => entry.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    let text = rawText;
    if (els.polishToggle.checked && rawText) {
      const options = { punctuation: true, numbers: true };
      state.segments = state.segments.map((segment) => ({
        ...segment,
        text: polishTranscript(segment.text, options),
      }));
      text = polishTranscript(rawText, options);
      renderSegments();
    }

    const vocabularyRules = activeVocabularyRules();
    if (vocabularyRules.length && rawText) {
      let segmentChanges = 0;
      state.segments = state.segments.map((segment) => {
        const result = correctVocabulary(segment.text, vocabularyRules);
        segmentChanges += result.changes.length;
        return result.changes.length ? { ...segment, text: result.text } : segment;
      });
      const whole = correctVocabulary(text, vocabularyRules);
      if (whole.changes.length || segmentChanges) {
        text = whole.text;
        const changes = Math.max(segmentChanges, whole.changes.length);
        renderSegments();
        els.vocabularyStatus.textContent = `Applied ${changes} vocabulary correction${changes === 1 ? '' : 's'}.`;
      }
    }

    // Punctuation or blank tokens alone are not a transcript.
    if (!/[\p{L}\p{N}]/u.test(text)) text = '';
    els.transcript.value = text;
    updateCounts();
    updateTranscriptButtons();

    if (text) {
      state.exportMeta = {
        duration: audio.duration,
        fileName: state.file?.name ?? null,
        modelName: currentModel().name,
        createdAt: new Date(),
      };
      runtime.lastRunStats = {
        loadMs,
        runMs: performance.now() - runStart,
        audioSeconds: audio.duration,
        backend: engine.backend ?? 'wasm',
        segments: state.segments.length,
      };
      showRunStats(runtime.lastRunStats, currentModel().name);
      persistTranscript(text);
    }

    const elapsed = (performance.now() - started) / 1000;
    const decodeSeconds = (performance.now() - runStart) / 1000;

    if (text) {
      setStatus(
        `Done in ${elapsed.toFixed(1)} s · ${decodeSeconds.toFixed(1)} s decode · ${
          state.segments.length
        } segment${state.segments.length === 1 ? '' : 's'}. The text is fully editable.`,
      );
      if (recoveryRun === 'single') showToast('Transcript ready.');
      jobOutcome = { message: 'Transcript ready.', ok: true };
    } else {
      // Keep empty decodes measurable too. A missed utterance counts against WER.
      els.runStats.dataset.decodeMs = String(decodeSeconds * 1000);
      els.runStats.dataset.audioSeconds = String(audio.duration);
      setStatus('No speech was detected. Try a clearer recording or a different file.');
      jobOutcome = { message: 'No speech detected.', ok: false };
    }

    if (source) clearRecoverySegments(recoveryRun, source);
    if (text && els.autoSpeakers.checked) {
      if (recoveryRun === 'batch') await detectSpeakers();
      else queueMicrotask(() => void detectSpeakers());
    }
    return text ? 'done' : 'empty';
  } catch (error) {
    if (isAbortError(error)) {
      const partial = els.transcript.value.trim();

      if (!modelReady) {
        setStatus('Model setup cancelled. Downloaded chunks are kept for next time.');
        showToast('Model setup cancelled.');
      } else {
        setStatus(
          partial
            ? 'Transcription cancelled. The partial transcript was kept.'
            : 'Transcription cancelled.',
        );
        showToast('Transcription cancelled.');
      }
      jobOutcome = { message: partial ? 'Cancelled. Partial transcript kept.' : 'Cancelled.', ok: false };
      return 'cancelled';
    } else {
      showError(error);
      jobOutcome = { message: 'Transcription failed.', ok: false };
      return 'failed';
    }
  } finally {
    if (state.engine && !state.engine.backend) await dropEngine();
    state.controller = null;
    setBusy('idle');
    runtime.transcribeJob?.finish(jobOutcome.message, jobOutcome.ok);
    runtime.transcribeJob = null;
    els.downloadProgress.classList.add('hidden');
    els.inferenceProgress.classList.add('hidden');
    endReceiptRun();
    if (state.audio === audio && audio.samples === null) startSourceWaveOverview(audio);
    void refreshCacheStatus();
    void refreshStorageStatus();
  }
}

export async function transcribeLyrics(
  file: File,
  signal: AbortSignal,
  onProgress: (fraction: number, message: string) => void,
): Promise<{ start: number; end: number; text: string; words?: { text: string; start: number; end: number | null }[] }[]> {
  if (state.busy !== 'idle') throw new Error('Audio to text is busy. Wait for it to finish first.');
  setBusy('transcribing');
  try {
    onProgress(0, 'Decoding the vocals');
    const decoded = await decodeAudioFile(file, { signal });
    onProgress(0.02, `Loading ${currentModel().name}`);
    const engine = await ensureEngine(signal);
    const chunks = planAudioChunks(decoded, signal);
    const lines: { start: number; end: number; text: string; words?: { text: string; start: number; end: number | null }[] }[] = [];
    for (const [index, chunk] of chunks.entries()) {
      signal.throwIfAborted();
      const start = chunk.startSample / TARGET_SAMPLE_RATE;
      const end = chunk.endSample / TARGET_SAMPLE_RATE;
      const samples = chunk.samples ?? decoded.samples.subarray(chunk.startSample, chunk.endSample);
      const result = await engine.transcribe(samples, {
        signal,
        onProgress: (progress) => onProgress(
          0.05 + 0.95 * ((index + (progress.framesTotal ? progress.framesDone / progress.framesTotal : 0)) / chunks.length),
          `Listening · part ${index + 1} of ${chunks.length}`,
        ),
      });
      const text = result.text.trim();
      if (!text) continue;
      lines.push({
        start,
        end,
        text,
        words: result.words?.filter((word) => Number.isFinite(word.start)).map((word) => ({
          text: word.text,
          start: start + word.start,
          end: word.end !== null && Number.isFinite(word.end) ? start + word.end : null,
        })),
      });
    }
    return lines;
  } finally {
    if (state.engine && !state.engine.backend) await dropEngine();
    setBusy('idle');
  }
}

export function updateInference(
  segmentIndex: number,
  segmentCount: number,
  segmentFraction: number,
  label: string,
  segmentWeight = 1,
): void {
  const fraction = Math.max(0, Math.min(1, segmentFraction));
  const percent = Math.max(
    0,
    Math.min(100, ((segmentIndex + fraction * segmentWeight) / Math.max(1, segmentCount)) * 100),
  );

  if (
    fraction > 0 &&
    fraction < 1 &&
    Math.abs(percent - runtime.lastInferencePercent) < 0.35
  ) {
    return;
  }

  runtime.lastInferencePercent = percent;
  runtime.transcribeJob?.update(percent / 100, label);
  setBar(els.inferenceBar, percent);
  els.inferenceLabel.textContent = label;
  els.inferenceDetail.textContent = `${Math.round(percent)}%`;
}

export function renderSegments(): void {
  if (runtime.speakerLines) {
    renderSpeakerLines();
    return;
  }
  const segments = state.segments;

  if (!segments.length) {
    els.segmentPanel.classList.add('hidden');
    els.segmentList.replaceChildren();
    return;
  }

  els.segmentPanel.classList.remove('hidden');
  els.segmentList.innerHTML = segments.map(segmentRowMarkup).join('');

  highlightSegmentAtTime();
}

export function segmentRowMarkup(segment: AppState['segments'][number], index: number): string {
  return `
        <button
          type="button"
          data-segment-index="${index}"
          class="segment-row flex w-full items-start gap-2 rounded-lg border border-transparent px-2 py-1.5 text-left transition hover:border-white/10 hover:bg-white/5"
        >
          <span class="mt-0.5 shrink-0 font-mono text-[9px] text-slate-400">${formatDuration(
            segment.start,
          )}</span>
          <span data-segment-text class="min-w-0 flex-1 text-[11px] leading-relaxed ${
            segment.text ? 'text-slate-300' : 'text-slate-400'
          }">${escapeHtml(segment.text || (segment.partial ? 'Listening…' : 'No speech'))}</span>
        </button>
      `;
}

export function updateSegmentRow(index: number): void {
  const segment = state.segments[index];
  if (!segment) return;
  const row = els.segmentList.querySelector<HTMLElement>(`[data-segment-index="${index}"]`);
  const text = row?.querySelector<HTMLElement>('[data-segment-text]');
  if (!text) {
    els.segmentPanel.classList.remove('hidden');
    els.segmentList.insertAdjacentHTML('beforeend', segmentRowMarkup(segment, index));
    return;
  }
  const label = segment.text || (segment.partial ? 'Listening…' : 'No speech');
  text.textContent = label;
  text.classList.toggle('text-slate-300', Boolean(segment.text));
  text.classList.toggle('text-slate-400', !segment.text);
}

export function highlightSegmentAtTime(): void {
  const time = els.audioPlayer.currentTime || 0;
  // Only the highlighted rows change; scanning the segment array is cheap,
  // touching every row's classList on each timeupdate was not.
  const active = new Set<number>();
  state.segments.forEach((segment, index) => {
    if (time >= segment.start && time < segment.end + 0.05) active.add(index);
  });
  for (const row of els.segmentList.querySelectorAll<HTMLElement>('.segment-active[data-segment-index]')) {
    if (!active.has(Number(row.dataset.segmentIndex))) row.classList.remove('segment-active');
  }
  for (const index of active) {
    els.segmentList.querySelector<HTMLElement>(`[data-segment-index="${index}"]`)?.classList.add('segment-active');
  }
}

export function scheduleWaveformDraw(): void {
  if (runtime.waveformFrame) cancelAnimationFrame(runtime.waveformFrame);
  runtime.waveformFrame = requestAnimationFrame(() => {
    runtime.waveformFrame = 0;
    drawWaveform();
  });
}

export function startWaveformAnimation(): void {
  if (runtime.waveformAnimation || els.audioPlayer.paused) return;
  const tick = () => {
    runtime.waveformAnimation = 0;
    drawWaveform();
    if (!els.audioPlayer.paused) {
      runtime.waveformAnimation = requestAnimationFrame(tick);
    }
  };
  runtime.waveformAnimation = requestAnimationFrame(tick);
}

export function stopWaveformAnimation(): void {
  if (runtime.waveformAnimation) cancelAnimationFrame(runtime.waveformAnimation);
  runtime.waveformAnimation = 0;
  scheduleWaveformDraw();
}

export function drawWaveform(): void {
  const audio = state.audio;
  if (!audio) return;

  const width = els.waveform.clientWidth;
  const height = els.waveform.clientHeight;
  if (width <= 0 || height <= 0) return;

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  if (els.waveform.width !== pixelWidth) els.waveform.width = pixelWidth;
  if (els.waveform.height !== pixelHeight) els.waveform.height = pixelHeight;

  const context = els.waveform.getContext('2d');
  if (!context) return;

  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);

  const bucketCount = Math.max(120, Math.min(900, Math.round(width / 3)));

  if (runtime.waveformPeaksFor !== audio || runtime.waveformPeaksBuckets !== bucketCount) {
    runtime.waveformPeaks = computePeaks(audio.samples ?? state.sourcePeaks ?? new Float32Array(), bucketCount);
    runtime.waveformPeaksFor = audio;
    runtime.waveformPeaksBuckets = bucketCount;
  }

  const peaks = runtime.waveformPeaks;
  if (!peaks) return;

  const barWidth = width / bucketCount;
  const center = height / 2;
  const duration = audio.duration;
  const progress =
    duration > 0
      ? Math.max(0, Math.min(1, els.audioPlayer.currentTime / duration))
      : 0;
  const progressX = width * progress;

  const drawBars = (fill: string | CanvasGradient) => {
    context.fillStyle = fill;
    for (let index = 0; index < bucketCount; index += 1) {
      const amplitude = Math.max(0.02, peaks[index]);
      const barHeight = Math.max(1.5, amplitude * (height - 6));
      const x = index * barWidth;
      context.fillRect(
        x,
        center - barHeight / 2,
        Math.max(1, barWidth - 1),
        barHeight,
      );
    }
  };

  drawBars('rgba(148, 163, 184, 0.24)');

  if (progress > 0) {
    if (runtime.waveformGradientWidth !== width || !runtime.waveformGradient) {
      runtime.waveformGradient = context.createLinearGradient(0, 0, width, 0);
      runtime.waveformGradient.addColorStop(0, 'rgba(129, 140, 248, 0.95)');
      runtime.waveformGradient.addColorStop(0.5, 'rgba(56, 189, 248, 0.95)');
      runtime.waveformGradient.addColorStop(1, 'rgba(34, 211, 238, 0.9)');
      runtime.waveformGradientWidth = width;
    }

    context.save();
    context.beginPath();
    context.rect(0, 0, progressX, height);
    context.clip();
    drawBars(runtime.waveformGradient);
    context.restore();

    context.fillStyle = 'rgba(224, 231, 255, 0.95)';
    context.fillRect(Math.max(0, progressX - 1), 0, 2, height);
    context.beginPath();
    context.arc(progressX, 4, 3, 0, Math.PI * 2);
    context.fill();
  }

  els.waveform.setAttribute('aria-valuenow', String(Math.round(progress * 100)));
}

export function clearWaveform(): void {
  runtime.waveformPeaks = null;
  runtime.waveformPeaksFor = null;
  runtime.waveformPeaksBuckets = 0;
  const context = els.waveform.getContext('2d');
  if (context) {
    context.clearRect(0, 0, els.waveform.width, els.waveform.height);
  }
  els.waveform.width = 0;
  els.waveform.height = 0;
}

export function resetAudio(): void {
  stopSourceWaveOverview();
  if (state.audio?.samples === null) state.audio.dispose?.();
  runtime.sourceWaveComplete = false;
  if (state.objectUrl) {
    URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
  }

  state.file = null;
  state.audio = null;
  state.sourcePeaks = null;
  runtime.speakerProbCache = null;
  state.segments = [];
  state.exportMeta = null;
  runtime.lastRunStats = null;
  renderSegments();

  els.runStats.classList.add('hidden');
  els.runStats.textContent = '';

  els.audioPlayer.pause();
  els.audioPlayer.removeAttribute('src');
  els.audioPlayer.load();
  els.audioPlayer.classList.add('hidden');
  els.waveform.classList.add('hidden');
  els.fileInfo.classList.add('hidden');
  els.fileName.textContent = '';
  els.fileMeta.textContent = '';
  els.fileInput.value = '';
  els.transcribeBtn.disabled = true;

  clearWaveform();
}

export function updateTranscriptButtons(): void {
  const hasText = els.transcript.value.trim().length > 0;
  byId<HTMLButtonElement>('review-btn').disabled = !hasText || state.busy !== 'idle' || runtime.diarizing;
  els.copyBtn.disabled = !hasText;
  els.downloadBtn.disabled = !hasText;
  els.speakersBtn.disabled = !hasText || !state.audio || state.busy !== 'idle' || runtime.diarizing;
  els.clearBtn.disabled = !hasText;
}

export async function reviewTranscript() {
  const { openReview } = await import('../app/transcript-review.ts');
  const { reviewText } = await import('../app/review.ts');
  const text = els.transcript.value;
  if (!text.trim() || state.busy !== 'idle' || runtime.diarizing) return;
  const source = runtime.speakerLines ? speakerExportSegments() : state.segments;
  const segments = source.some(t => t.speaker)
    ? realignSpeakerSegments(source, text) : realignSegments(source, text);
  if (!segments.length) {
    const paragraphs = text.split(/\n\s*\n/).filter(part => part.trim());
    for (const part of paragraphs) segments.push({ start: 0, end: 0, text: part });
  }
  openReview({
    turns: segments.map((segment, index) => ({ ...segment, decision: runtime.reviewDecisions[index] ?? undefined })),
    audio: els.audioPlayer.getAttribute('src') ? els.audioPlayer : undefined,
    formatTime: formatDuration,
    download: body => saveBlob(new Blob([body], { type: 'text/plain;charset=utf-8' }), 'reviewed.txt'),
    apply: turns => {
      runtime.reviewDecisions = turns.map(t => t.decision ?? null);
      const changed = turns.some((t, i) => t.text !== segments[i].text || t.speaker !== segments[i].speaker);
      if (changed) {
        state.segments = turns.map(({ decision, ...segment }) => ({ ...segment, partial: false }));
        if (turns.some(t => t.speaker)) {
          runtime.speakerNames = [...new Set(turns.map(t => t.speaker || 'Unassigned'))];
          runtime.speakerLines = turns.map(t => ({
            start: t.start, end: t.end, text: t.text, speaker: runtime.speakerNames.indexOf(t.speaker || 'Unassigned'),
          }));
        }
        els.transcript.value = reviewText(turns);
        if (runtime.lastHistoryEntry) runtime.lastHistoryEntry.segments = state.segments;
        renderSegments();
      }
      updateCounts();
      updateTranscriptButtons();
      scheduleHistoryEditSave();
    },
  });
}

export async function copyTranscript(): Promise<void> {
  const text = els.transcript.value;
  if (!text) return;

  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable.');
    await navigator.clipboard.writeText(text);
  } catch {
    try {
      els.transcript.focus();
      els.transcript.select();
      const copied = document.execCommand('copy');
      window.getSelection()?.removeAllRanges();
      if (!copied) throw new Error('execCommand copy failed.');
    } catch (error) {
      showError(
        new AppError('Could not copy the transcript automatically.', {
          code: 'COPY_FAILED',
          cause: error,
          hint: 'Select the text and copy it manually with Ctrl+C or Cmd+C.',
        }),
      );
      return;
    }
  }

  showToast('Copied to clipboard.');
}

export function downloadTranscript(): void {
  const text = els.transcript.value.trim();
  if (!text) return;

  const format = (els.exportFormat.value as ExportFormat) || 'txt';
  const meta = currentExportMeta();
  const savedSpeakers = state.segments.some((segment) => segment.speaker) ? state.segments : null;
  const speakers = runtime.speakerLines ? speakerExportSegments() : savedSpeakers;
  const file = buildExport(format, {
    text,
    segments: speakers ? realignSpeakerSegments(speakers, text) : realignSegments(state.segments, text),
    duration: meta.duration,
    fileName: meta.fileName,
    modelName: meta.modelName,
    createdAt: meta.createdAt,
  });

  const baseName =
    (meta.fileName ?? 'transcript')
      .replace(/\.[^.]+$/, '')
      .replace(/[^\w.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'transcript';

  saveBlob(new Blob([file.body], { type: file.mime }), `${baseName}.${file.extension}`);
  showToast(`${file.label} downloaded.`);
}

export function resetTranscript(): void {
  void flushHistoryEdit();
  els.transcript.value = '';
  state.segments = [];
  runtime.speakerLines = null;
  runtime.reviewDecisions = [];
  runtime.lastHistoryEntry = null;
  els.speakersStatus.classList.add('hidden');
  state.exportMeta = null;
  els.runStats.classList.add('hidden');
  els.runStats.textContent = '';
  renderSegments();
  updateCounts();
  updateTranscriptButtons();
}
