import type { SpeakerLine } from './diarization.ts';
import { formatDuration } from './audio.ts';
import type { ExportSegment } from '../app/exports.ts';
import { realignSpeakerSegments, realignSegments } from '../app/exports.ts';
import { isHistoryEnabled, saveHistory } from '../app/history.ts';
import { TransferMeter, WorkMeter } from '../app/transfer.ts';
import { errorMessage as describeError } from '../app/errors.ts';
import { escapeHtml, startJob, updateCounts } from '../app/ui.ts';
import { refreshHistory } from './queue-controller.ts';
import { updateTranscriptButtons } from './transcribe-controller.ts';
import { setButtonLabel } from '../app/model-picker.ts';
import { SPEAKER_COLORS, runtime, state } from '../main.ts';
import { els } from '../app/dom.ts';


export function speakerName(index: number): string {
  return runtime.speakerNames[index] || `Speaker ${index + 1}`;
}

export function speakerText(lines: SpeakerLine[]): string {
  return lines.map((line) => `${speakerName(line.speaker)}: ${line.text}`).join('\n\n');
}

export function renderSpeakerLines(): void {
  const lines = runtime.speakerLines ?? [];
  els.segmentPanel.classList.toggle('hidden', !lines.length);
  els.segmentList.innerHTML = lines
    .map((line, index) => `
      <div data-speaker-line="${index}" class="segment-row flex w-full cursor-pointer items-start gap-2 rounded-lg border border-transparent px-2 py-1.5 text-left transition hover:border-white/10 hover:bg-white/5">
        <span class="mt-0.5 shrink-0 font-mono text-[9px] text-slate-400">${formatDuration(line.start)}</span>
        <span class="min-w-0 flex-1 text-[11px] leading-relaxed text-slate-300">
          <button type="button" data-speaker-chip="${line.speaker}" class="speaker-chip" style="--speaker:${SPEAKER_COLORS[line.speaker % SPEAKER_COLORS.length]}" title="Rename this speaker">${escapeHtml(speakerName(line.speaker))}</button>
          ${escapeHtml(line.text)}
        </span>
      </div>`)
    .join('');
}

export function renameSpeaker(index: number, chip: HTMLElement): void {
  const input = document.createElement('input');
  input.className = 'speaker-rename';
  input.value = speakerName(index);
  input.setAttribute('aria-label', 'Speaker name');
  chip.replaceWith(input);
  input.focus();
  input.select();
  let committed = false;
  const commit = (save: boolean) => {
    if (committed) return;
    committed = true;
    if (save) {
      const previous = speakerName(index);
      const name = input.value.trim().slice(0, 40);
      const edited = runtime.speakerLines && realignSpeakerSegments(speakerExportSegments(), els.transcript.value);
      runtime.speakerNames[index] = name;
      if (runtime.speakerLines && edited) {
        els.transcript.value = els.transcript.value.split(/(\r?\n)/).map((line) =>
          line.startsWith(`${previous}:`) ? `${speakerName(index)}:${line.slice(previous.length + 1)}` : line,
        ).join('');
        runtime.speakerLines = runtime.speakerLines.map((line, i) => ({ ...line, text: edited[i].text }));
      }
      updateCounts();
      persistSpeakers();
    }
    renderSpeakerLines();
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') commit(true);
    if (event.key === 'Escape') commit(false);
  });
  input.addEventListener('blur', () => commit(true), { once: true });
}

export function scheduleHistoryEditSave(): void {
  window.clearTimeout(runtime.historyEditTimer);
  runtime.pendingHistoryEdit = isHistoryEnabled() ? runtime.lastHistoryEntry : null;
  if (runtime.pendingHistoryEdit) runtime.historyEditTimer = window.setTimeout(() => void flushHistoryEdit(), 800);
}

export function flushHistoryEdit(): Promise<void> | undefined {
  window.clearTimeout(runtime.historyEditTimer);
  const entry = runtime.pendingHistoryEdit;
  runtime.pendingHistoryEdit = null;
  if (!entry || entry !== runtime.lastHistoryEntry || !isHistoryEnabled()) return;
  entry.review = [...runtime.reviewDecisions];
  entry.text = els.transcript.value;
  entry.segments = runtime.speakerLines || entry.segments.some((segment) => segment.speaker)
    ? realignSpeakerSegments(runtime.speakerLines ? speakerExportSegments() : entry.segments, entry.text)
    : realignSegments(entry.segments, entry.text);
  return saveHistory(entry).then(refreshHistory).catch(() => undefined);
}

export function speakerExportSegments(): ExportSegment[] {
  return (runtime.speakerLines ?? []).map((line) => ({
    start: line.start, end: line.end, text: line.text, speaker: speakerName(line.speaker),
  }));
}

export function persistSpeakers(): void {
  if (!runtime.speakerLines || !runtime.lastHistoryEntry || !isHistoryEnabled()) return;
  window.clearTimeout(runtime.historyEditTimer);
  runtime.pendingHistoryEdit = null;
  runtime.lastHistoryEntry.text = els.transcript.value;
  runtime.lastHistoryEntry.segments = realignSpeakerSegments(speakerExportSegments(), runtime.lastHistoryEntry.text);
  void saveHistory(runtime.lastHistoryEntry).then(refreshHistory).catch(() => undefined);
}

export async function detectSpeakers(): Promise<void> {
  const audio = state.audio;
  if (!audio || runtime.diarizing || !state.segments.some((segment) => segment.text.trim())) return;
  runtime.diarizing = true;
  updateTranscriptButtons();
  setButtonLabel(els.speakersBtn, 'Detecting…');
  els.speakersStatus.classList.remove('hidden');
  const job = runtime.queueJob ?? startJob('Detecting speakers', 'transcribe');
  job.onCancel(() => controller.abort());
  job.context(state.file?.name ?? '', 'Nemotron 3 Diarization');
  const meter = new TransferMeter();
  const controller = new AbortController();
  const signal = runtime.queueJob ? state.controller?.signal : undefined;
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort);
  try {
    const { alignSpeakers, loadDiarizer, speakerProbabilities, speakerTurns, wordsFromSegments } =
      await import('./diarization.ts');
    await loadDiarizer({
      webgpu: state.webgpu.supported && !state.forceCpu,
      shaderF16: Boolean(state.webgpu.shaderF16),
      signal: controller.signal,
      onProgress: (progress) => {
        els.speakersStatus.textContent = progress.loaded !== undefined && progress.total
          ? `${progress.text} · ${meter.describe(progress.loaded, progress.total)}`
          : progress.text;
        if (progress.loaded !== undefined && progress.total) job.update(progress.loaded / progress.total, progress.text);
      },
    });
    const webgpu = state.webgpu.supported && !state.forceCpu;
    const shaderF16 = Boolean(state.webgpu.shaderF16);
    let probs: Float32Array;
    let frames: number;
    if (
      runtime.speakerProbCache?.audio === audio &&
      runtime.speakerProbCache.webgpu === webgpu &&
      runtime.speakerProbCache.shaderF16 === shaderF16
    ) {
      ({ probs, frames } = runtime.speakerProbCache);
      els.speakersStatus.textContent = 'Reusing the speaker analysis for this audio.';
    } else {
      const work = new WorkMeter();
      ({ probs, frames } = await speakerProbabilities(audio.samples === null ? audio : audio.samples, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (progress.fraction === undefined) return;
          els.speakersStatus.textContent = `${progress.text} · ${work.describe(progress.fraction)}`;
          job.update(progress.fraction, progress.text);
        },
      }));
      runtime.speakerProbCache = { audio, webgpu, shaderF16, probs, frames };
    }
    controller.signal.throwIfAborted();
    const turns = speakerTurns(probs, frames);
    const words = wordsFromSegments(state.segments, turns);
    runtime.reviewDecisions = [];
    runtime.speakerLines = alignSpeakers(words, turns);
    runtime.speakerNames = [];
    const count = new Set(runtime.speakerLines.map((line) => line.speaker)).size;
    els.transcript.value = speakerText(runtime.speakerLines);
    updateCounts();
    renderSpeakerLines();
    persistSpeakers();
    const timing = state.segments.some((segment) => segment.words?.length) ? 'word timings' : 'estimated word timings';
    els.speakersStatus.textContent = `${count} speaker${count === 1 ? '' : 's'} found · ${runtime.speakerLines.length} turns · aligned with ${timing}. Click a name to rename it.`;
    job.finish(`${count} speaker${count === 1 ? '' : 's'} found.`);
  } catch (error) {
    els.speakersStatus.textContent = describeError(error);
    job.finish(controller.signal.aborted ? 'Cancelled.' : 'Speaker detection failed.', false);
  } finally {
    signal?.removeEventListener('abort', abort);
    runtime.diarizing = false;
    setButtonLabel(els.speakersBtn, 'Detect speakers');
    updateTranscriptButtons();
  }
}
