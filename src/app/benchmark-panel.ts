import { AsrClient } from '../asr/asr-client.ts';
import { modelNeedsWebGpu } from './capabilities.ts';
import { WASM_ONLY_PIPELINES, STUDIO_WHISPER_MODEL_ID, STUDIO_WHISPER_VARIANT_ID } from '../asr/catalog.ts';
import { SAMPLE_TRANSCRIPT, wordErrorRate } from './benchmark.ts';
import { decodeAudioFile } from '../asr/audio.ts';
import { getModelCacheStatus } from '../asr/model.ts';
import { errorMessage as describeError } from './errors.ts';
import { currentClean, currentModel, currentVariant, dropEngine, refreshCacheStatus, refreshStorageStatus } from './model-picker.ts';
import { setBusy, startJob } from './ui.ts';
import { getSampleFile } from '../asr/transcribe-controller.ts';
import { runtime, state } from '../main.ts';
import { els } from './dom.ts';


export async function runBenchmark(): Promise<void> {
  if (state.busy !== 'idle') return;

  const model = currentModel();
  const variant = currentVariant();
  const controller = new AbortController();
  const { signal } = controller;
  const jobs: Array<{ label: string; options: ConstructorParameters<typeof AsrClient>[0] }> = [];
  const options = { modelId: model.id, variantId: variant.id, clean: currentClean(), language: state.language };
  const selected = `${model.name} · ${variant.id}`;
  if (state.webgpu.supported && !modelNeedsWebGpu(model, state.webgpu) &&
      !WASM_ONLY_PIPELINES.has(model.pipeline)) {
    jobs.push({ label: `${selected} · WebGPU requested`, options: { ...options, useWebGPU: true } });
  }
  if (!model.requiresWebGPU) {
    jobs.push({ label: `${selected} · CPU`, options: { ...options, useWebGPU: false } });
  }
  if (els.benchmarkReference.checked) {
    jobs.push({ label: 'WebGPU.Studio · Whisper Tiny English WASM preset', options: {
      modelId: STUDIO_WHISPER_MODEL_ID, variantId: STUDIO_WHISPER_VARIANT_ID, clean: false, useWebGPU: false,
    } });
  }
  if (!jobs.length) {
    els.benchmarkStatus.textContent = 'The selected model requires WebGPU.';
    return;
  }

  state.controller = controller;
  setBusy('benchmarking');
  const benchmark = startJob('Benchmarking', runtime.currentView);
  benchmark.onCancel(() => controller.abort());
  els.benchmarkResult.classList.remove('hidden');
  els.benchmarkResult.textContent = 'Reference · ' + SAMPLE_TRANSCRIPT;
  els.benchmarkStatus.textContent = 'Loading the sample clip…';
  let failures = 0;

  try {
    const decoded = await decodeAudioFile(await getSampleFile());
    if (!decoded.samples.length) throw new Error('The sample clip produced no audio.');
    signal.throwIfAborted();
    if (state.engine) await dropEngine();

    for (const job of jobs) {
      signal.throwIfAborted();
      benchmark.context('jfk.wav', job.label);
      benchmark.update(jobs.indexOf(job) / jobs.length, 'Loading…');
      els.benchmarkStatus.textContent = `${job.label} · loading…`;
      const engine = new AsrClient(job.options);
      try {
        const { modelId, variantId, clean } = job.options;
        const cache = await getModelCacheStatus(modelId, variantId, clean).catch(() => null);
        const cacheLabel = !cache?.available ? 'cache unavailable' : cache.cached
          ? 'weights cached' : cache.bytes > 0 ? 'weights partly cached' : 'weights uncached';
        signal.throwIfAborted();
        const loadStart = performance.now();
        await engine.load(signal);
        const loadMs = performance.now() - loadStart;
        els.benchmarkStatus.textContent = `${job.label} · warming up and timing three passes…`;
        const result = await engine.transcribe(decoded.samples, { signal });
        const timings = [];
        for (let pass = 0; pass < 3; pass += 1) {
          benchmark.update((jobs.indexOf(job) + pass / 3) / jobs.length, 'Pass ' + (pass + 1) + ' of 3');
          const start = performance.now();
          await engine.transcribe(decoded.samples, { signal });
          timings.push(performance.now() - start);
        }
        const runMs = timings.sort((a, b) => a - b)[1];
        const wer = wordErrorRate(SAMPLE_TRANSCRIPT, result.text) * 100;
        const speed = decoded.duration / (runMs / 1000);
        els.benchmarkResult.textContent += `\n\n${job.label} (${engine.backend}) · ${wer.toFixed(1)}% WER\nLoad ${(loadMs / 1000).toFixed(2)} s (${cacheLabel}) · Warm ${(runMs / 1000).toFixed(2)} s · ${speed.toFixed(1)}× real time\n${result.text || 'No transcript'}`;
      } catch (error) {
        if (signal.aborted) throw error;
        failures += 1;
        els.benchmarkResult.textContent += `\n\n${job.label} · ${describeError(error)}`;
      } finally {
        await engine.dispose();
      }
    }
    els.benchmarkStatus.textContent = failures
      ? 'Benchmark finished with errors. See results below.'
      : 'Benchmark complete. Load time includes any required downloads.';
  } catch (error) {
    failures++;
    els.benchmarkStatus.textContent = signal.aborted ? 'Benchmark cancelled.' : describeError(error);
  } finally {
    benchmark.finish(els.benchmarkStatus.textContent ?? '', !failures && !signal.aborted);
    state.controller = null;
    setBusy('idle');
    void refreshCacheStatus();
    void refreshStorageStatus();
  }
}
