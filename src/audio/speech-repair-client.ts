/**
 * Speech repair on this device: fix clipping (A-SPADE, no download), then
 * remove noise with DeepFilterNet3 (16 MB), DPDFNet2 (10.5 MB), or Inworld
 * Voice Isolator v1.5 on WebGPU (524 MB first use). The first two run over a
 * pool of ONNX workers (see speech-repair.ts); Voice Isolator runs in its own
 * WebGPU worker.
 */
import { abortError } from '../app/errors.ts';
import type { PcmAudio } from './media-types.ts';
import {
  DENOISE_CROSSFADE,
  DENOISE_PREROLL,
  DENOISE_RATE,
  declipFrame,
  findClipping,
  joinChunks,
  planDenoiseChunks,
  type ChunkPlan,
} from './speech-repair.ts';
import type { RepairWorkerRequest, RepairWorkerResponse } from './speech-repair-worker.ts';
import { fetchWithProgress } from '../app/transfer.ts';
import { isolateNoise } from './voice-isolator-v15.ts';

export type RepairDenoiser = 'deepfilter' | 'dpdf' | 'isolator';

/** DeepFilterNet3 (MIT or Apache-2.0), torchDF streaming export, pinned to a revision. */
export const DENOISE_MODEL = {
  url: 'https://huggingface.co/kimtos-labs/denoiser-dfn3/resolve/888f33c41851d7168ae31c3637c323b9e2f3c2a4/denoiser_model.onnx',
  bytes: 16_104_687,
};
const DPDF_MODEL = {
  url: 'https://huggingface.co/Ceva-IP/DPDFNet/resolve/dd6818d00f50c836fed43a6243ebe49116de5964/onnx/dpdfnet2_48khz_hr.onnx',
  bytes: 10_493_337,
};

export type RepairProgress =
  | { stage: 'download'; loaded: number; total: number }
  | { stage: 'declip' | 'denoise' | 'demuffle'; fraction: number };

export interface RepairOptions {
  declip: boolean;
  denoise: boolean;
  denoiser?: RepairDenoiser;
  /** Most the noise is turned down, in dB (100: as far as the model goes). */
  attenuation: number;
  /** Bring back the highs of a muffled or band-limited recording (no model). */
  demuffle?: boolean;
  /** Voice Isolator v1.5 only: keep every speaker instead of the main one. */
  keepAllSpeakers?: boolean;
  /** Resample to 48 kHz for the denoiser (the studio uses FFmpeg). */
  resample: (pcm: PcmAudio, rate: number) => Promise<PcmAudio>;
}

export interface RepairProfile {
  totalMs: number;
  downloadMs: number;
  declipMs: number;
  resampleMs: number;
  denoiseMs: number;
  demuffleMs: number;
  workerMs: number;
  modelMs: number;
  requests: number;
  workers: number;
  channels: number;
}

export interface RepairResult {
  pcm: PcmAudio;
  /** Share of samples that were clipped, 0 when declipping was off. */
  clipped: number;
  /** De-muffle: largest boost (dB) and the rebuilt band's lower edge (Hz, 0 when none). */
  demuffled?: { boost: number; cutoff: number };
  profile: RepairProfile;
}

async function loadModel(dpdf: boolean, signal: AbortSignal, onProgress: (loaded: number, total: number) => void): Promise<ArrayBuffer> {
  const { url, bytes: size } = dpdf ? DPDF_MODEL : DENOISE_MODEL;
  const cache = typeof caches === 'undefined' ? null : await caches.open(dpdf ? 'localscribe-dpdf-v1' : 'localscribe-deepfilternet3-v1').catch(() => null);
  const cached = await cache?.match(url);
  if (cached) {
    const bytes = await cached.arrayBuffer().catch(() => null);
    if (bytes?.byteLength === size) return bytes;
    await cache?.delete(url);
  }
  const bytes = await fetchWithProgress(url, onProgress, { signal, expectedBytes: size });
  if (bytes.byteLength !== size) throw new Error('The noise removal model download was incomplete.');
  await cache?.put(url, new Response(bytes)).catch(() => undefined);
  return bytes;
}

interface Pool {
  size: number;
  stats: { workerMs: number; modelMs: number; requests: number; workers: number };
  run(request: RepairWorkerRequest, transfer: Transferable[], onProgress?: (done: number, total: number) => void): Promise<Float32Array | undefined>;
  /** Like run, with the worker's extra result details. */
  runWithInfo(request: RepairWorkerRequest, transfer: Transferable[]): Promise<{ samples?: Float32Array; info?: { cutoff: number; boost: number } }>;
  close(): void;
}

function createPool(size: number, signal: AbortSignal, model: Promise<ArrayBuffer> | null): Pool {
  const workers: Worker[] = [];
  const idle: Worker[] = [];
  const waiting: { resolve: (worker: Worker) => void; reject: (error: Error) => void }[] = [];
  const denoisers = new WeakSet<Worker>();
  const stats = { workerMs: 0, modelMs: 0, requests: 0, workers: 0 };
  const pending = new Map<number, { resolve: (samples?: Float32Array, info?: { cutoff: number; boost: number }) => void; reject: (error: Error) => void; progress?: (done: number, total: number) => void }>();
  let nextId = 0;
  let failure: Error | null = null;
  const fail = (error: Error) => {
    failure ??= error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    for (const request of waiting.splice(0)) request.reject(error);
  };
  const startWorker = () => {
    const worker = new Worker(new URL('./speech-repair-worker.ts', import.meta.url), { type: 'module', name: 'speech-repair' });
    workers.push(worker);
    stats.workers = workers.length;
    worker.onmessage = ({ data }: MessageEvent<RepairWorkerResponse>) => {
      const request = pending.get(data.id);
      if (!request) return;
      if (data.type === 'progress') {
        request.progress?.(data.done, data.total);
        return;
      }
      pending.delete(data.id);
      if (data.type === 'error') request.reject(new Error(data.message));
      else {
        if (data.workerMs != null) {
          stats.workerMs += data.workerMs;
          stats.modelMs += data.modelMs ?? 0;
          stats.requests += 1;
        }
        request.resolve(data.samples, data.info);
      }
    };
    worker.onerror = (event) => {
      event.preventDefault();
      fail(new Error(event.message || 'A speech repair worker stopped.'));
    };
    return worker;
  };
  const close = () => {
    for (const worker of workers) worker.terminate();
    fail(abortError());
  };
  signal.addEventListener('abort', close, { once: true });

  const sendWithInfo = (worker: Worker, request: RepairWorkerRequest, transfer: Transferable[], progress?: (done: number, total: number) => void) =>
    new Promise<{ samples?: Float32Array; info?: { cutoff: number; boost: number } }>((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      pending.set(request.id, { resolve: (samples, info) => resolve({ samples, info }), reject, progress });
      worker.postMessage(request, transfer);
    });
  const send = async (worker: Worker, request: RepairWorkerRequest, transfer: Transferable[], progress?: (done: number, total: number) => void) =>
    (await sendWithInfo(worker, request, transfer, progress)).samples;
  const acquire = async () => {
    if (failure) throw failure;
    return idle.pop() ?? (workers.length < size ? startWorker() : new Promise<Worker>((resolve, reject) => waiting.push({ resolve, reject })));
  };
  const releaseWorker = (worker: Worker) => {
    const next = waiting.shift();
    if (next) next.resolve(worker);
    else idle.push(worker);
  };

  return {
    size,
    stats,
    async run(request, transfer, progress) {
      const worker = await acquire();
      try {
        if (request.type === 'denoise' && model && !denoisers.has(worker)) {
          const bytes = await model;
          await send(worker, { type: 'load', id: ++nextId, model: bytes }, []);
          denoisers.add(worker);
        }
        return await send(worker, { ...request, id: ++nextId }, transfer, progress);
      } finally {
        releaseWorker(worker);
      }
    },
    async runWithInfo(request, transfer) {
      const worker = await acquire();
      try {
        return await sendWithInfo(worker, { ...request, id: ++nextId }, transfer);
      } finally {
        releaseWorker(worker);
      }
    },
    close,
  };
}

function poolSize(): number {
  const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency > 0 ? navigator.hardwareConcurrency : 4;
  return Math.max(1, Math.min(8, cores - 1));
}

async function declipChannels(pool: Pool, pcm: PcmAudio, onProgress: (fraction: number) => void): Promise<{ channels: Float32Array[]; clipped: number }> {
  const frame = declipFrame(pcm.sampleRate);
  // Small ranges, so busy (clipped) passages spread over the pool.
  const span = Math.max(frame * 8, Math.round(pcm.sampleRate * 2));
  let clippedSamples = 0;
  const jobs: Promise<void>[] = [];
  const channels: Float32Array[] = [];
  let total = 0;
  let done = 0;
  for (const samples of pcm.channels) {
    const levels = findClipping(samples);
    // A few samples at the peak are normal: below 0.01%, leave the channel alone.
    if (levels.count < Math.max(2, samples.length * 1e-4)) {
      channels.push(samples);
      continue;
    }
    clippedSamples += levels.count;
    const out = new Float32Array(samples.length);
    channels.push(out);
    for (let from = 0; from < samples.length; from += span) {
      const to = Math.min(samples.length, from + span);
      const offset = Math.max(0, from - frame);
      const input = samples.slice(offset, Math.min(samples.length, to + frame));
      total += 1;
      jobs.push(pool.run({ type: 'declip', id: 0, input, offset, length: samples.length, from, to, levels, frame }, [input.buffer]).then((result) => {
        out.set(result!, from);
        done += 1;
        onProgress(done / total);
      }));
    }
  }
  await Promise.all(jobs);
  // Rebuilt peaks rise above the clip level: scale down so they fit again.
  let peak = 0;
  for (const channel of channels) for (let i = 0; i < channel.length; i += 1) peak = Math.max(peak, Math.abs(channel[i]));
  if (clippedSamples > 0 && peak > 1) {
    const scale = 0.98 / peak;
    for (let c = 0; c < channels.length; c += 1) {
      if (channels[c] === pcm.channels[c]) channels[c] = channels[c].slice();
      const channel = channels[c];
      for (let i = 0; i < channel.length; i += 1) channel[i] *= scale;
    }
  }
  const all = pcm.channels.reduce((sum, channel) => sum + channel.length, 0);
  return { channels, clipped: all ? clippedSamples / all : 0 };
}

async function denoiseChannels(dpdf: boolean, pool: Pool, channels: Float32Array[], attenuation: number, onProgress: (fraction: number) => void): Promise<Float32Array[]> {
  const perChannel = Math.max(1, Math.floor(pool.size / channels.length));
  const work = channels.map((samples) => {
    const plans = planDenoiseChunks(samples.length, perChannel, DENOISE_RATE * 4, DENOISE_RATE * DENOISE_PREROLL, Math.round(DENOISE_RATE * DENOISE_CROSSFADE), dpdf ? 2400 : undefined);
    return { samples, plans };
  });
  const totals = work.flatMap(({ plans }) => plans.map((plan: ChunkPlan) => plan.inputEnd - plan.inputStart));
  const all = totals.reduce((sum, value) => sum + value, 0) || 1;
  const progress = totals.map(() => 0);
  const report = () => onProgress(progress.reduce((sum, value) => sum + value, 0) / all);
  let index = 0;
  return Promise.all(work.map(async ({ samples, plans }) => {
    const outputs = await Promise.all(plans.map((plan) => {
      const slot = index++;
      const input = samples.slice(plan.inputStart, plan.inputEnd);
      return pool.run({ type: 'denoise', id: 0, input, plan, attenuation }, [input.buffer], (done, total) => {
        progress[slot] = (done / total) * totals[slot];
        report();
      });
    }));
    return joinChunks(samples.length, plans, outputs as Float32Array[]);
  }));
}

export async function repairSpeech(pcm: PcmAudio, options: RepairOptions, signal: AbortSignal, onProgress: (progress: RepairProgress) => void): Promise<RepairResult> {
  signal.throwIfAborted();
  const totalStarted = performance.now();
  const dpdf = options.denoiser === 'dpdf';
  const isolator = options.denoiser === 'isolator';
  const profile: RepairProfile = {
    totalMs: 0, downloadMs: 0, declipMs: 0, resampleMs: 0, denoiseMs: 0,
    demuffleMs: 0, workerMs: 0, modelMs: 0, requests: 0, workers: 0, channels: pcm.channels.length,
  };
  const modelStarted = performance.now();
  const model = options.denoise && !isolator
    ? loadModel(dpdf, signal, (loaded, total) => onProgress({ stage: 'download', loaded, total: total || (dpdf ? DPDF_MODEL : DENOISE_MODEL).bytes }))
      .then((bytes) => {
        profile.downloadMs = performance.now() - modelStarted;
        return bytes;
      })
    : null;
  model?.catch(() => undefined);
  const local = new AbortController();
  const stop = () => local.abort(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  const pool = createPool(poolSize(), local.signal, model);
  try {
    let current = pcm;
    let clipped = 0;
    if (options.declip) {
      onProgress({ stage: 'declip', fraction: 0 });
      const started = performance.now();
      const result = await declipChannels(pool, current, (fraction) => onProgress({ stage: 'declip', fraction }));
      profile.declipMs += performance.now() - started;
      current = { ...current, channels: result.channels };
      clipped = result.clipped;
    }
    if (model) {
      await model;
      onProgress({ stage: 'denoise', fraction: 0 });
      if (current.sampleRate !== DENOISE_RATE) {
        const started = performance.now();
        current = await options.resample(current, DENOISE_RATE);
        profile.resampleMs += performance.now() - started;
      }
      signal.throwIfAborted();
      const started = performance.now();
      const channels = await denoiseChannels(dpdf, pool, current.channels, options.attenuation, (fraction) => onProgress({ stage: 'denoise', fraction }));
      profile.denoiseMs += performance.now() - started;
      current = { ...current, channels, frames: channels[0]?.length ?? 0 };
    } else if (options.denoise && isolator) {
      onProgress({ stage: 'denoise', fraction: 0 });
      if (current.sampleRate !== DENOISE_RATE) {
        const started = performance.now();
        current = await options.resample(current, DENOISE_RATE);
        profile.resampleMs += performance.now() - started;
      }
      signal.throwIfAborted();
      const started = performance.now();
      const channels = await isolateNoise(
        current.channels,
        options.attenuation,
        options.keepAllSpeakers ? 'both' : 'foreground',
        signal,
        (update) => {
          if (update.stage === 'download') onProgress({ stage: 'download', loaded: update.loaded, total: update.total });
          else onProgress({ stage: 'denoise', fraction: update.fraction });
        },
        (timing) => {
          profile.workerMs += timing.workerMs;
          profile.modelMs += timing.modelMs;
          profile.requests += 1;
        },
      );
      profile.denoiseMs += performance.now() - started;
      current = { ...current, channels, frames: channels[0]?.length ?? 0 };
    }
    let demuffled: RepairResult['demuffled'];
    if (options.demuffle) {
      // After noise removal, so the EQ does not brighten the noise. One worker per channel.
      onProgress({ stage: 'demuffle', fraction: 0 });
      const started = performance.now();
      let done = 0;
      const results = await Promise.all(current.channels.map(async (samples) => {
        const input = samples.slice();
        const result = await pool.runWithInfo({ type: 'demuffle', id: 0, input, sampleRate: current.sampleRate, strength: 1 }, [input.buffer]);
        done += 1;
        onProgress({ stage: 'demuffle', fraction: done / current.channels.length });
        return result;
      }));
      profile.demuffleMs += performance.now() - started;
      current = { ...current, channels: results.map((result, i) => result.samples ?? current.channels[i]) };
      demuffled = {
        boost: Math.max(0, ...results.map((result) => result.info?.boost ?? 0)),
        cutoff: Math.max(0, ...results.map((result) => result.info?.cutoff ?? 0)),
      };
    }
    profile.workerMs += pool.stats.workerMs;
    profile.modelMs += pool.stats.modelMs;
    profile.requests += pool.stats.requests;
    profile.workers = pool.stats.workers;
    profile.totalMs = performance.now() - totalStarted;
    return { pcm: current, clipped, demuffled, profile };
  } finally {
    signal.removeEventListener('abort', stop);
    pool.close();
  }
}
