/**
 * Speech repair: declipping (no model) and the chunk plan for the
 * DeepFilterNet3 denoiser. Pure functions, so the workers and tests share them.
 *
 * Declipping uses A-SPADE (Kitic et al. 2015; Zaviska et al. 2019): in each
 * short frame, find the sparsest spectrum whose time signal equals the input
 * where it was not clipped and goes beyond the clip level where it was.
 */
import { buildFftPlan, fft, type FftPlan } from '../asr/fft.ts';

/** DeepFilterNet3 (torchDF streaming export): 48 kHz, one 480-sample hop per run. */
export const DENOISE_RATE = 48_000;
export const DENOISE_HOP = 480;
/** Samples by which the model's output trails its input (FFT size minus hop, plus 2 hops of lookahead). */
export const DENOISE_DELAY = 1440;
export const DENOISE_STATE_SIZE = 45_304;
/** The model is recurrent: a chunk starts this many seconds early so its state settles. */
export const DENOISE_PREROLL = 2;
/** Seconds over which neighbouring chunks are crossfaded. */
export const DENOISE_CROSSFADE = 0.05;

export interface ClipLevels {
  /** Samples at or above `high`, or at or below `low`, are treated as clipped. */
  high: number;
  low: number;
  /** Clipped samples found. */
  count: number;
}

/**
 * Clip levels of one channel: 99% of the highest and lowest values, so the
 * plateaus of a clipped waveform count even after lossy coding adds ripple.
 */
export function findClipping(samples: Float32Array, margin = 0.01): ClipLevels {
  let max = 0;
  let min = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i];
    if (value > max) max = value;
    else if (value < min) min = value;
  }
  const high = max > 0 ? max * (1 - margin) : Infinity;
  const low = min < 0 ? min * (1 - margin) : -Infinity;
  // Count only runs of 2 or more: a single sample at the peak is not clipping.
  let count = 0;
  let run = 0;
  let side = 0;
  for (let i = 0; i <= samples.length; i += 1) {
    const value = i < samples.length ? samples[i] : 0;
    const now = value >= high ? 1 : value <= low ? -1 : 0;
    if (now !== 0 && now === side) run += 1;
    else {
      if (side !== 0 && run >= 2) count += run;
      run = now === 0 ? 0 : 1;
    }
    side = now;
  }
  return { high, low, count };
}

export interface DeclipOptions {
  /** Frame length in samples (a power of 2). */
  frame: number;
  /** Coefficients added to the sparsity budget per iteration. */
  step?: number;
  /** Convergence threshold on the coefficient residual. */
  epsilon?: number;
  maxIterations?: number;
}

/** Frame length for a sample rate: about 43 ms, a power of 2. */
export function declipFrame(sampleRate: number): number {
  return 2 ** Math.max(8, Math.round(Math.log2(sampleRate * 0.043)));
}

interface SpadeWork {
  /** FFT of half the transform size: the real input is packed two samples per point. */
  plan: FftPlan;
  /** Twiddles e^(-2 pi i k / N) for the real-FFT packing, k = 0..frame. */
  twr: Float64Array;
  twi: Float64Array;
  window: Float64Array;
  /** Packed complex buffer (frame points). */
  pr: Float64Array;
  pi: Float64Array;
  /** Half spectra (bins 0..frame): A x, the sparse estimate z, and the dual u. */
  xr: Float64Array;
  xi: Float64Array;
  zr: Float64Array;
  zi: Float64Array;
  ur: Float64Array;
  ui: Float64Array;
  x: Float64Array;
  lower: Float64Array;
  upper: Float64Array;
  magnitude: Float64Array;
  scratch: Float64Array;
}

const works = new Map<number, SpadeWork>();

function spadeWork(frame: number): SpadeWork {
  let work = works.get(frame);
  if (work) return work;
  const size = frame * 2;
  const window = new Float64Array(frame);
  for (let i = 0; i < frame; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frame);
  const twr = new Float64Array(frame + 1);
  const twi = new Float64Array(frame + 1);
  for (let k = 0; k <= frame; k += 1) {
    twr[k] = Math.cos((-2 * Math.PI * k) / size);
    twi[k] = Math.sin((-2 * Math.PI * k) / size);
  }
  const half = () => new Float64Array(frame + 1);
  work = {
    plan: buildFftPlan(frame),
    twr,
    twi,
    window,
    pr: new Float64Array(frame),
    pi: new Float64Array(frame),
    xr: half(),
    xi: half(),
    zr: half(),
    zi: half(),
    ur: half(),
    ui: half(),
    x: new Float64Array(frame),
    lower: new Float64Array(frame),
    upper: new Float64Array(frame),
    magnitude: half(),
    scratch: half(),
  };
  works.set(frame, work);
  return work;
}

/** The k-th largest value of `values` (reorders it). */
function kthLargest(values: Float64Array, k: number): number {
  let left = 0;
  let right = values.length - 1;
  const target = Math.min(values.length, Math.max(1, k)) - 1;
  while (left < right) {
    const pivot = values[(left + right) >> 1];
    let i = left;
    let j = right;
    while (i <= j) {
      while (values[i] > pivot) i += 1;
      while (values[j] < pivot) j -= 1;
      if (i <= j) {
        const t = values[i];
        values[i] = values[j];
        values[j] = t;
        i += 1;
        j -= 1;
      }
    }
    if (target <= j) right = j;
    else if (target >= i) left = i;
    else break;
  }
  return values[target];
}

/**
 * Analysis operator A: the unitary DFT of x zero-padded to twice its length
 * (a Parseval tight frame), as bins 0..frame of the Hermitian spectrum.
 */
function analyze(work: SpadeWork, frame: number): void {
  const { pr, pi, xr, xi, twr, twi, x, plan } = work;
  const scale = 1 / Math.sqrt(frame * 2);
  const used = frame >> 1;
  for (let n = 0; n < used; n += 1) {
    pr[n] = x[2 * n] * scale;
    pi[n] = x[2 * n + 1] * scale;
  }
  pr.fill(0, used);
  pi.fill(0, used);
  fft(pr, pi, plan);
  for (let k = 0; k <= frame; k += 1) {
    const a = k === frame ? 0 : k;
    const b = k === 0 ? 0 : frame - k;
    // even = (Z[k] + conj Z[M-k]) / 2, odd = (Z[k] - conj Z[M-k]) / 2i
    const er = (pr[a] + pr[b]) / 2;
    const ei = (pi[a] - pi[b]) / 2;
    const or = (pi[a] + pi[b]) / 2;
    const oi = -(pr[a] - pr[b]) / 2;
    xr[k] = er + twr[k] * or - twi[k] * oi;
    xi[k] = ei + twr[k] * oi + twi[k] * or;
  }
}

/** Synthesis A^H: the first `frame` samples of the inverse of the Hermitian half spectrum (vr, vi). */
function synthesize(work: SpadeWork, frame: number, vr: Float64Array, vi: Float64Array): void {
  const { pr, pi, twr, twi, x, plan } = work;
  for (let k = 0; k < frame; k += 1) {
    const m = frame - k;
    // E = (X[k] + conj X[M-k]) / 2, O = (X[k] - conj X[M-k]) / 2 * e^(+2 pi i k / N)
    const er = (vr[k] + vr[m]) / 2;
    const ei = (vi[k] - vi[m]) / 2;
    const dr = (vr[k] - vr[m]) / 2;
    const di = (vi[k] + vi[m]) / 2;
    const or = dr * twr[k] + di * twi[k];
    const oi = di * twr[k] - dr * twi[k];
    // Z = E + i O
    pr[k] = er - oi;
    pi[k] = ei + or;
  }
  fft(pi, pr, plan); // swapped arguments: an inverse transform, times frame
  const scale = Math.sqrt(frame * 2) / frame;
  const used = frame >> 1;
  for (let n = 0; n < used; n += 1) {
    x[2 * n] = pr[n] * scale;
    x[2 * n + 1] = pi[n] * scale;
  }
}

/**
 * A-SPADE on one windowed frame. `work.x` holds the frame and is replaced by
 * the estimate; `lower`/`upper` bound each sample (equal where it is reliable).
 */
function spadeFrame(work: SpadeWork, frame: number, step: number, epsilon: number, maxIterations: number): void {
  const { xr, xi, zr, zi, ur, ui, x, lower, upper, magnitude, scratch } = work;
  const bins = frame + 1;
  ur.fill(0);
  ui.fill(0);
  analyze(work, frame);
  let k = step;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    // z = H_k(A x + u): keep the k largest bins (with their mirror images).
    for (let j = 0; j < bins; j += 1) {
      const r = xr[j] + ur[j];
      const i = xi[j] + ui[j];
      magnitude[j] = r * r + i * i;
    }
    scratch.set(magnitude);
    const threshold = kthLargest(scratch, k);
    for (let j = 0; j < bins; j += 1) {
      const keep = magnitude[j] >= threshold && threshold > 0;
      zr[j] = keep ? xr[j] + ur[j] : 0;
      zi[j] = keep ? xi[j] + ui[j] : 0;
    }
    // x = proj(A^H (z - u)): back to samples, then clamp to the constraints.
    for (let j = 0; j < bins; j += 1) {
      magnitude[j] = zr[j] - ur[j];
      scratch[j] = zi[j] - ui[j];
    }
    synthesize(work, frame, magnitude, scratch);
    for (let i = 0; i < frame; i += 1) {
      const value = x[i];
      x[i] = value < lower[i] ? lower[i] : value > upper[i] ? upper[i] : value;
    }
    analyze(work, frame);
    // Residual over the full spectrum: inner bins stand for two.
    let residual = 0;
    for (let j = 0; j < bins; j += 1) {
      const dr = xr[j] - zr[j];
      const di = xi[j] - zi[j];
      const energy = dr * dr + di * di;
      residual += j === 0 || j === frame ? energy : 2 * energy;
      ur[j] += dr;
      ui[j] += di;
    }
    if (Math.sqrt(residual) <= epsilon) break;
    k = Math.min(bins, k + step);
  }
}

/**
 * Declip samples [from, to) of a channel. `input` holds the channel's samples
 * from `offset`; it must cover [from - frame, to + frame) where the channel
 * has samples, so the result matches a whole-channel pass. Frames sit on a
 * global grid (every frame/4 samples), so ranges can run in parallel.
 */
export function declipRange(
  input: Float32Array,
  offset: number,
  length: number,
  from: number,
  to: number,
  levels: ClipLevels,
  options: DeclipOptions,
): Float32Array {
  const { frame } = options;
  const hop = frame / 4;
  const step = options.step ?? Math.max(1, frame / 1024);
  const epsilon = options.epsilon ?? 0.1 * Math.sqrt(frame / 1024);
  const maxIterations = options.maxIterations ?? frame / 2;
  const work = spadeWork(frame);
  const { window, x, lower, upper } = work;
  const sample = (index: number) => (index >= 0 && index < length ? input[index - offset] : 0);
  const out = new Float64Array(to - from);
  const weight = new Float64Array(to - from);
  // Frames are numbered from -frame so the first samples get full overlap.
  const first = Math.floor((from - frame) / hop) + 1;
  const last = Math.floor((to - 1) / hop);
  for (let index = first; index <= last; index += 1) {
    const start = index * hop;
    let clipped = false;
    for (let i = 0; i < frame; i += 1) {
      const value = sample(start + i);
      const g = window[i];
      const windowed = value * g;
      x[i] = windowed;
      if (value >= levels.high) {
        lower[i] = windowed;
        upper[i] = Infinity;
        clipped = true;
      } else if (value <= levels.low) {
        lower[i] = -Infinity;
        upper[i] = windowed;
        clipped = true;
      } else {
        lower[i] = upper[i] = windowed;
      }
    }
    if (clipped) spadeFrame(work, frame, step, epsilon, maxIterations);
    const lo = Math.max(start, from);
    const hi = Math.min(start + frame, to);
    for (let t = lo; t < hi; t += 1) {
      out[t - from] += x[t - start];
      weight[t - from] += window[t - start];
    }
  }
  const result = new Float32Array(to - from);
  for (let i = 0; i < result.length; i += 1) result[i] = weight[i] > 0 ? out[i] / weight[i] : sample(from + i);
  return result;
}

export interface ChunkPlan {
  /** Output samples this chunk owns, before crossfading. */
  start: number;
  end: number;
  /** Input samples it reads (with warm-up before and lookahead after). */
  inputStart: number;
  inputEnd: number;
  /** Output samples it produces: [outputStart, outputEnd). */
  outputStart: number;
  outputEnd: number;
}

/**
 * Split `length` samples into up to `parts` chunks for parallel denoising.
 * Each chunk starts `preroll` samples early (on the hop grid) to warm up the
 * model's state, and produces `crossfade` extra samples on each side.
 */
export function planDenoiseChunks(length: number, parts: number, minimum: number, preroll: number, crossfade: number, delay = DENOISE_DELAY): ChunkPlan[] {
  const count = Math.max(1, Math.min(parts, Math.floor(length / Math.max(1, minimum))));
  const plans: ChunkPlan[] = [];
  for (let i = 0; i < count; i += 1) {
    const start = Math.round((length * i) / count);
    const end = Math.round((length * (i + 1)) / count);
    const outputStart = i === 0 ? 0 : start - crossfade;
    const outputEnd = i === count - 1 ? length : end + crossfade;
    const inputStart = Math.max(0, Math.floor((outputStart - preroll) / DENOISE_HOP) * DENOISE_HOP);
    const inputEnd = Math.min(length, outputEnd + delay);
    plans.push({ start, end, inputStart, inputEnd, outputStart, outputEnd });
  }
  return plans;
}

/**
 * Run the model over `input` (samples [inputStart, inputEnd) of the channel)
 * and return samples [outputStart, outputEnd), delay removed. `step` runs the
 * model on one hop and returns its output.
 */
export async function denoiseChunk(
  input: Float32Array,
  plan: ChunkPlan,
  step: (frame: Float32Array) => Float32Array | Promise<Float32Array>,
  onFrames?: (done: number, total: number) => void,
): Promise<Float32Array> {
  const needed = plan.outputEnd - plan.inputStart + DENOISE_DELAY;
  const frames = Math.ceil(needed / DENOISE_HOP);
  const produced = new Float32Array(frames * DENOISE_HOP);
  const frame = new Float32Array(DENOISE_HOP);
  for (let f = 0; f < frames; f += 1) {
    frame.fill(0);
    const from = f * DENOISE_HOP;
    if (from < input.length) frame.set(input.subarray(from, Math.min(input.length, from + DENOISE_HOP)));
    produced.set(await step(frame), from);
    if (onFrames && (f % 50 === 49 || f === frames - 1)) onFrames(f + 1, frames);
  }
  const begin = plan.outputStart - plan.inputStart + DENOISE_DELAY;
  return produced.slice(begin, begin + plan.outputEnd - plan.outputStart);
}

/** Join chunk outputs, crossfading linearly where neighbours overlap. */
export function joinChunks(length: number, plans: ChunkPlan[], outputs: Float32Array[]): Float32Array {
  const result = new Float32Array(length);
  plans.forEach((plan, index) => {
    const data = outputs[index];
    for (let t = plan.outputStart; t < plan.outputEnd; t += 1) {
      let weight = 1;
      const fadeIn = index > 0 ? plan.start + (plan.start - plan.outputStart) : -Infinity;
      if (index > 0 && t < fadeIn) weight = (t - plan.outputStart + 0.5) / (fadeIn - plan.outputStart);
      const fadeOutStart = index < plans.length - 1 ? plan.end - (plan.outputEnd - plan.end) : Infinity;
      if (t >= fadeOutStart) weight = (plan.outputEnd - t - 0.5) / (plan.outputEnd - fadeOutStart);
      result[t] += data[t - plan.outputStart] * weight;
    }
  });
  return result;
}
