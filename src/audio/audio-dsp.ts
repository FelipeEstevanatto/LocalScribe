/**
 * Sample-level fast path for Audio studio edits that do not need FFmpeg:
 * trim/cut, gain, fades, mono, reverse, high-pass/low-pass filters, bass and
 * treble shelves, loudness normalization (EBU R128 K-weighted loudness), and a
 * look-ahead peak limiter. Noise reduction, pitch/tempo, reverb, joins, and
 * stems stay on the FFmpeg filter graph.
 */

import type { AudioEdit } from './audio-edit.ts';
import type { FfmpegProgress } from './audio-ffmpeg.ts';
import { readFloatWav, writeFloatWav } from './pcm-audio.ts';

export interface FastEditOptions {
  signal?: AbortSignal;
  onProgress?: (progress: FfmpegProgress) => void;
}

const FAST_EFFECTS = new Set([
  '', 'fade-in', 'fade-out', 'fades', 'reverse', 'mono', 'rumble', 'voice', 'reverb', 'denoise',
]);

export function canRenderFast(edit: AudioEdit): boolean {
  if (edit.effect && !FAST_EFFECTS.has(edit.effect)) return false;
  for (const effect of edit.effects ?? []) {
    if (!FAST_EFFECTS.has(effect)) return false;
  }
  return true;
}

function slice(channels: Float32Array[], from: number, to: number): Float32Array[] {
  return channels.map((channel) => channel.subarray(from, to));
}

function concat(left: Float32Array[], right: Float32Array[]): Float32Array[] {
  return left.map((channel, index) => {
    const other = right[index];
    const output = new Float32Array(channel.length + other.length);
    output.set(channel, 0);
    output.set(other, channel.length);
    return output;
  });
}

function reverse(channels: Float32Array[]): Float32Array[] {
  return channels.map((channel) => channel.slice().reverse());
}

function toMono(channels: Float32Array[]): Float32Array[] {
  if (channels.length === 1) return [channels[0].slice(), channels[0].slice()];
  const frames = channels[0].length;
  const mono = new Float32Array(frames);
  const a = channels[0];
  const b = channels[1] ?? channels[0];
  for (let frame = 0; frame < frames; frame += 1) mono[frame] = (a[frame] + b[frame]) / 2;
  return [mono, mono.slice()];
}

function applyGain(channels: Float32Array[], db: number): void {
  if (!db) return;
  const gain = 10 ** (db / 20);
  for (const channel of channels) {
    for (let frame = 0; frame < channel.length; frame += 1) channel[frame] *= gain;
  }
}

function applyFade(channels: Float32Array[], sampleRate: number, fadeIn: number, fadeOut: number): void {
  if (!fadeIn && !fadeOut) return;
  const frames = channels[0].length;
  const inFrames = Math.min(frames, Math.round(fadeIn * sampleRate));
  const outFrames = Math.min(frames, Math.round(fadeOut * sampleRate));
  for (const channel of channels) {
    for (let frame = 0; frame < inFrames; frame += 1) channel[frame] *= frame / inFrames;
    for (let frame = 0; frame < outFrames; frame += 1) {
      channel[frames - 1 - frame] *= frame / outFrames;
    }
  }
}

interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function normalizeBiquad(b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): Biquad {
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function highpassBiquad(sampleRate: number, frequency: number, q = Math.SQRT1_2): Biquad {
  const w0 = (2 * Math.PI * Math.min(frequency, sampleRate * 0.45)) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  return normalizeBiquad(
    (1 + cos) / 2, -(1 + cos), (1 + cos) / 2,
    1 + alpha, -2 * cos, 1 - alpha,
  );
}

function lowpassBiquad(sampleRate: number, frequency: number, q = Math.SQRT1_2): Biquad {
  const w0 = (2 * Math.PI * Math.min(frequency, sampleRate * 0.45)) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  return normalizeBiquad(
    (1 - cos) / 2, 1 - cos, (1 - cos) / 2,
    1 + alpha, -2 * cos, 1 - alpha,
  );
}

function shelfBiquad(sampleRate: number, frequency: number, db: number, high: boolean, q = Math.SQRT1_2): Biquad {
  const w0 = (2 * Math.PI * Math.min(frequency, sampleRate * 0.45)) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a = 10 ** (db / 40);
  const root = 2 * Math.sqrt(a) * alpha;
  if (!high) {
    return normalizeBiquad(
      a * ((a + 1) - (a - 1) * cos + root),
      2 * a * ((a - 1) - (a + 1) * cos),
      a * ((a + 1) - (a - 1) * cos - root),
      (a + 1) + (a - 1) * cos + root,
      -2 * ((a - 1) + (a + 1) * cos),
      (a + 1) + (a - 1) * cos - root,
    );
  }
  return normalizeBiquad(
    a * ((a + 1) + (a - 1) * cos + root),
    -2 * a * ((a - 1) + (a + 1) * cos),
    a * ((a + 1) + (a - 1) * cos - root),
    (a + 1) - (a - 1) * cos + root,
    2 * ((a - 1) - (a + 1) * cos),
    (a + 1) - (a - 1) * cos - root,
  );
}

function filterChannel(channel: Float32Array, biquad: Biquad): Float32Array {
  const out = new Float32Array(channel.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < channel.length; i += 1) {
    const x = channel[i];
    const y = biquad.b0 * x + biquad.b1 * x1 + biquad.b2 * x2 - biquad.a1 * y1 - biquad.a2 * y2;
    out[i] = y;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
  }
  return out;
}

function applyFilter(channels: Float32Array[], biquad: Biquad): void {
  for (let index = 0; index < channels.length; index += 1) {
    channels[index] = filterChannel(channels[index], biquad);
  }
}

interface LoudnessBiquads {
  shelf: Biquad;
  highpass: Biquad;
}

function loudnessBiquads(sampleRate: number): LoudnessBiquads {
  // ITU-R BS.1770 K-weighting, from the libebur128 parameterization.
  return {
    shelf: shelfBiquad(sampleRate, 1681.974450955533, 3.999843853973347, true, 0.7071752369554196),
    highpass: highpassBiquad(sampleRate, 38.13547087602444, 0.5003270373238773),
  };
}

function weightedChannel(channel: Float32Array, filters: LoudnessBiquads): Float32Array {
  return filterChannel(filterChannel(channel, filters.shelf), filters.highpass);
}

/** Integrated loudness in LUFS (EBU R128 / ITU-R BS.1770-4). */
export function integratedLoudness(channels: Float32Array[], sampleRate: number): number {
  const frames = channels[0]?.length ?? 0;
  if (!frames) return -Infinity;
  const filters = loudnessBiquads(sampleRate);
  const weighted = channels.map((channel) => weightedChannel(channel, filters));
  const block = Math.max(1, Math.round(0.4 * sampleRate));
  const hop = Math.max(1, Math.round(0.1 * sampleRate));
  const blocks: number[] = [];
  for (let start = 0; start + block <= frames; start += hop) {
    let energy = 0;
    for (const channel of weighted) {
      let sum = 0;
      for (let i = start; i < start + block; i += 1) sum += channel[i] * channel[i];
      energy += sum / block;
    }
    blocks.push(energy);
  }
  if (!blocks.length) {
    // Clips shorter than one 400 ms block: treat the whole clip as one block.
    let energy = 0;
    for (const channel of weighted) {
      let sum = 0;
      for (let i = 0; i < frames; i += 1) sum += channel[i] * channel[i];
      energy += sum / frames;
    }
    blocks.push(energy);
  }
  const absolute = 10 ** ((-70 + 0.691) / 10);
  const gated = blocks.filter((energy) => energy > absolute);
  if (!gated.length) return -Infinity;
  const relative = (gated.reduce((sum, energy) => sum + energy, 0) / gated.length) * 10 ** (-10 / 10);
  const final = gated.filter((energy) => energy > relative);
  const mean = final.reduce((sum, energy) => sum + energy, 0) / Math.max(1, final.length);
  return -0.691 + 10 * Math.log10(Math.max(mean, 1e-20));
}

function applyLoudness(channels: Float32Array[], sampleRate: number, target: number): void {
  const measured = integratedLoudness(channels, sampleRate);
  if (!Number.isFinite(measured)) return;
  const gainDb = target - measured;
  applyGain(channels, gainDb);
  // FFmpeg loudnorm keeps true peak at -1.5 dBFS; the sample peak limiter here
  // keeps the same ceiling so a quiet source cannot clip after normalization.
  applyLimiter(channels, sampleRate, -1.5);
}

function slidingMinimum(values: Float32Array, window: number): Float32Array {
  const out = new Float32Array(values.length);
  const deque = new Int32Array(values.length);
  let head = 0;
  let tail = 0;
  let next = 0;
  for (let i = 0; i < values.length; i += 1) {
    const reach = Math.min(values.length - 1, i + window - 1);
    while (next <= reach) {
      while (tail > head && values[deque[tail - 1]] >= values[next]) tail -= 1;
      deque[tail] = next;
      tail += 1;
      next += 1;
    }
    while (head < tail && deque[head] < i) head += 1;
    out[i] = values[deque[head]];
  }
  return out;
}

/** Look-ahead peak limiter; channel gains are linked. */
export function applyLimiter(channels: Float32Array[], sampleRate: number, ceilingDb: number): void {
  const frames = channels[0]?.length ?? 0;
  if (!frames) return;
  const limit = 10 ** (ceilingDb / 20) * (1 - 1e-6);
  const desired = new Float32Array(frames);
  let peak = 0;
  for (let i = 0; i < frames; i += 1) {
    let magnitude = 0;
    for (const channel of channels) magnitude = Math.max(magnitude, Math.abs(channel[i]));
    peak = Math.max(peak, magnitude);
    desired[i] = magnitude > limit ? limit / magnitude : 1;
  }
  if (peak <= limit) return;
  const lookahead = Math.max(1, Math.round(sampleRate * 0.005));
  const target = slidingMinimum(desired, lookahead);
  const release = Math.exp(-1 / (sampleRate * 0.05));
  let envelope = 1;
  for (let i = 0; i < frames; i += 1) {
    const wanted = target[i];
    envelope = wanted < envelope ? wanted : wanted + (envelope - wanted) * release;
    if (envelope >= 1) continue;
    for (const channel of channels) channel[i] *= envelope;
  }
}

/** FFmpeg's reverb preset: aecho=0.8:0.86:45|95|165:0.26|0.16|0.08. */
function applyReverb(channels: Float32Array[], sampleRate: number): void {
  const delays = [0.045, 0.095, 0.165].map((seconds) => Math.round(seconds * sampleRate));
  const decays = [0.26, 0.16, 0.08];
  const inGain = 0.8;
  const outGain = 0.86;
  for (let index = 0; index < channels.length; index += 1) {
    const input = channels[index];
    const output = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      let value = inGain * input[i];
      for (let tap = 0; tap < delays.length; tap += 1) {
        if (i >= delays[tap]) value += decays[tap] * input[i - delays[tap]];
      }
      output[i] = outGain * value;
    }
    channels[index] = output;
  }
}

/** Cubic Hermite resample to a new length (pitch-shift core). */
function resampleChannel(input: Float32Array, outputLength: number): Float32Array {
  const output = new Float32Array(outputLength);
  if (outputLength <= 0) return output;
  if (input.length === 0) return output;
  const step = input.length / outputLength;
  const at = (index: number): number => input[Math.max(0, Math.min(input.length - 1, index))];
  for (let i = 0; i < outputLength; i += 1) {
    const position = i * step;
    const base = Math.floor(position);
    const t = position - base;
    const p0 = at(base - 1);
    const p1 = at(base);
    const p2 = at(base + 1);
    const p3 = at(base + 2);
    output[i] = 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);
  }
  return output;
}

/**
 * WSOLA time-scale. Alignment is searched on the channel mix so stereo
 * channels stay phase-aligned, then the same frame offsets render all
 * channels. Output has exactly `targetLength` frames.
 */
function timeStretch(channels: Float32Array[], sampleRate: number, targetLength: number): Float32Array[] {
  const inputLength = channels[0].length;
  if (targetLength === inputLength) return channels.map((channel) => channel.slice());
  if (inputLength === 0) return channels.map(() => new Float32Array(0));
  const frame = Math.max(64, 2 * Math.max(1, Math.round(sampleRate * 0.015)));
  const half = frame / 2;
  if (inputLength <= frame || targetLength < frame) {
    return channels.map((channel) => resampleChannel(channel, targetLength));
  }
  const search = Math.max(16, Math.round(sampleRate * 0.005));
  const mix = new Float32Array(inputLength);
  for (let i = 0; i < inputLength; i += 1) {
    let sum = 0;
    for (const channel of channels) sum += channel[i];
    mix[i] = sum / channels.length;
  }
  const window = new Float32Array(frame);
  for (let i = 0; i < frame; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frame);
  const scale = targetLength / inputLength;
  const analysisHop = half / scale;
  const frameCount = Math.ceil(targetLength / half) + 1;
  const starts = new Int32Array(frameCount);
  const maxStart = inputLength - frame;
  const correlationStride = Math.max(1, Math.floor(half / 128));
  let previous = 0;
  for (let k = 1; k < frameCount; k += 1) {
    const nominal = Math.round(previous + analysisHop);
    const continuation = previous + half;
    let bestStart = Math.max(0, Math.min(maxStart, nominal));
    let bestScore = -Infinity;
    const from = Math.max(0, nominal - search);
    const to = Math.min(maxStart, nominal + search);
    for (let candidate = from; candidate <= to; candidate += 2) {
      let dot = 0;
      let energyC = 0;
      let energyT = 0;
      for (let i = 0; i < half; i += correlationStride) {
        const a = mix[candidate + i];
        const targetIndex = continuation + i;
        const b = targetIndex < inputLength ? mix[targetIndex] : 0;
        dot += a * b;
        energyC += a * a;
        energyT += b * b;
      }
      const score = dot / Math.sqrt(Math.max(1e-12, energyC * energyT));
      if (score > bestScore) {
        bestScore = score;
        bestStart = candidate;
      }
    }
    starts[k] = bestStart;
    previous = bestStart;
  }
  return channels.map((channel) => {
    const output = new Float32Array(targetLength);
    for (let k = 0; k < frameCount; k += 1) {
      const outAt = k * half;
      if (outAt >= targetLength) break;
      const startAt = k === 0 ? starts[0] : starts[k];
      for (let i = 0; i < frame && outAt + i < targetLength; i += 1) {
        const sampleIndex = startAt + i;
        if (sampleIndex >= 0 && sampleIndex < inputLength) output[outAt + i] += channel[sampleIndex] * window[i];
      }
    }
    return output;
  });
}

function applyPitchTempo(
  channels: Float32Array[],
  sampleRate: number,
  pitchSemitones: number,
  tempo: number,
): Float32Array[] {
  if (!pitchSemitones && tempo === 1) return channels;
  if (!Number.isFinite(pitchSemitones) || Math.abs(pitchSemitones) > 12) {
    throw new Error('Use -12 to +12 semitones and a tempo from 0.5x to 2x.');
  }
  if (!Number.isFinite(tempo) || tempo < 0.5 || tempo > 2) {
    throw new Error('Use -12 to +12 semitones and a tempo from 0.5x to 2x.');
  }
  const frames = channels[0].length;
  let current = channels;
  const pitchFactor = 2 ** (pitchSemitones / 12);
  if (Math.abs(pitchFactor - 1) > 1e-9) {
    const shiftedLength = Math.max(1, Math.round(frames / pitchFactor));
    current = current.map((channel) => resampleChannel(channel, shiftedLength));
  }
  const targetLength = Math.max(1, Math.round(frames / tempo));
  if (current[0].length !== targetLength) {
    current = timeStretch(current, sampleRate, targetLength);
  }
  return current;
}

function radix2Fft(real: Float64Array, imag: Float64Array, inverse: boolean): void {
  const length = real.length;
  for (let i = 1, j = 0; i < length; i += 1) {
    let bit = length >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = real[i]; real[i] = real[j]; real[j] = tr;
      const ti = imag[i]; imag[i] = imag[j]; imag[j] = ti;
    }
  }
  for (let size = 2; size <= length; size <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / size;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let start = 0; start < length; start += size) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < size / 2; k += 1) {
        const a = start + k;
        const b = a + size / 2;
        const tr = real[b] * cr - imag[b] * ci;
        const ti = real[b] * ci + imag[b] * cr;
        real[b] = real[a] - tr;
        imag[b] = imag[a] - ti;
        real[a] += tr;
        imag[a] += ti;
        const nextCr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nextCr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < length; i += 1) {
      real[i] /= length;
      imag[i] /= length;
    }
  }
}

/**
 * Spectral-gate noise reduction. Estimates a per-bin noise floor from quiet
 * frames, then applies a smoothed Wiener-like gain with a floor around the
 * requested reduction depth (dB).
 */
function applyNoiseReduction(channels: Float32Array[], reductionDb: number): void {
  const size = 1024;
  const hop = size / 4;
  const frames = Math.ceil((channels[0]?.length ?? 0) / hop);
  if (!frames || frames < 4) return;
  const window = new Float64Array(size);
  for (let i = 0; i < size; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  const bins = size / 2 + 1;
  const sampleStride = Math.max(1, Math.floor(frames / 96));
  const sampled: Float64Array[] = [];
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  const first = channels[0];
  for (let frame = 0; frame < frames; frame += sampleStride) {
    real.fill(0);
    imag.fill(0);
    const offset = frame * hop;
    for (let i = 0; i < size; i += 1) {
      const index = offset + i;
      real[i] = (index < first.length ? first[index] : 0) * window[i];
    }
    radix2Fft(real, imag, false);
    const magnitudes = new Float64Array(bins);
    for (let b = 0; b < bins; b += 1) magnitudes[b] = Math.hypot(real[b], imag[b]);
    sampled.push(magnitudes);
  }
  const noise = new Float64Array(bins);
  for (let b = 0; b < bins; b += 1) {
    const values = sampled.map((row) => row[b]).sort((a, c) => a - c);
    // Rayleigh magnitude: the 25th percentile sits about 0.61 of the mean.
    noise[b] = (values[Math.floor((values.length - 1) * 0.25)] ?? 0) * 1.65;
  }
  const depth = Math.max(0, Math.min(40, reductionDb || 12));
  const floor = 10 ** (-Math.max(6, depth) / 20);
  const envelope = new Float32Array(channels[0].length);
  for (let frame = 0; frame < frames; frame += 1) {
    const offset = frame * hop;
    if (offset >= envelope.length) break;
    for (let i = 0; i < size && offset + i < envelope.length; i += 1) envelope[offset + i] += window[i] * window[i];
  }
  for (let c = 0; c < channels.length; c += 1) {
    const input = channels[c];
    const output = new Float32Array(input.length);
    const previousGain = new Float64Array(bins).fill(1);
    for (let frame = 0; frame < frames; frame += 1) {
      const offset = frame * hop;
      if (offset >= input.length) break;
      real.fill(0);
      imag.fill(0);
      for (let i = 0; i < size; i += 1) {
        const index = offset + i;
        real[i] = (index < input.length ? input[index] : 0) * window[i];
      }
      radix2Fft(real, imag, false);
      for (let b = 0; b < bins; b += 1) {
        const power = real[b] * real[b] + imag[b] * imag[b];
        const ratio = (noise[b] * 2) ** 2 / Math.max(power, 1e-12);
        const target = ratio >= 1 ? floor : Math.max(floor, Math.sqrt(1 - ratio));
        const previous = previousGain[b];
        const gain = target > previous ? previous * 0.5 + target * 0.5 : previous * 0.8 + target * 0.2;
        previousGain[b] = gain;
        real[b] *= gain;
        imag[b] *= gain;
      }
      for (let b = 1; b < size / 2; b += 1) {
        real[size - b] = real[b];
        imag[size - b] = -imag[b];
      }
      radix2Fft(real, imag, true);
      for (let i = 0; i < size && offset + i < input.length; i += 1) {
        output[offset + i] += real[i] * window[i];
      }
    }
    for (let i = 0; i < input.length; i += 1) {
      output[i] = envelope[i] > 1e-4 ? output[i] / envelope[i] : input[i];
    }
    channels[c] = output;
  }
}

/** Slice an existing float WAV without loading FFmpeg. */
export async function sliceFloatWav(
  source: Blob,
  start: number,
  duration: number,
  options: FastEditOptions = {},
): Promise<Blob> {
  options.signal?.throwIfAborted();
  const pcm = await readFloatWav(source);
  options.signal?.throwIfAborted();
  const from = Math.max(0, Math.min(pcm.frames, Math.round(start * pcm.sampleRate)));
  const to = Math.max(from, Math.min(pcm.frames, from + Math.round(duration * pcm.sampleRate)));
  return writeFloatWav(pcm.channels.map((channel) => channel.subarray(from, to)), pcm.sampleRate);
}

export async function renderFastEdit(
  source: Blob,
  edit: AudioEdit,
  options: FastEditOptions = {},
): Promise<Blob> {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  onProgress?.({ ratio: 0.05, time: 0 });
  const pcm = await readFloatWav(source);
  signal?.throwIfAborted();
  onProgress?.({ ratio: 0.25, time: 0 });
  const sampleRate = pcm.sampleRate;
  const total = pcm.frames;
  const start = Math.max(0, Math.min(total, Math.round(edit.start * sampleRate)));
  const end = Math.max(start, Math.min(total, Math.round(edit.end * sampleRate)));

  let channels = pcm.channels;
  if (edit.cut === 'keep') {
    channels = slice(channels, start, end);
  } else if (edit.cut === 'remove') {
    if (start === 0) channels = slice(channels, end, total);
    else if (end === total) channels = slice(channels, 0, start);
    else channels = concat(slice(channels, 0, start), slice(channels, end, total));
  }
  signal?.throwIfAborted();

  const on = (name: string): boolean => edit.effect === name || (edit.effects ?? []).includes(name);
  if ((edit.denoise ?? 0) > 0 || on('denoise')) applyNoiseReduction(channels, edit.denoise && edit.denoise > 0 ? edit.denoise : 12);
  if (on('rumble')) applyFilter(channels, highpassBiquad(sampleRate, 80));
  if (on('voice')) {
    applyFilter(channels, highpassBiquad(sampleRate, 120));
    applyFilter(channels, lowpassBiquad(sampleRate, 3500));
  }
  if (on('reverb')) applyReverb(channels, sampleRate);
  if (on('reverse')) channels = reverse(channels);
  if (on('mono')) channels = toMono(channels);
  if (edit.bass) applyFilter(channels, shelfBiquad(sampleRate, 100, edit.bass, false));
  if (edit.treble) applyFilter(channels, shelfBiquad(sampleRate, 3000, edit.treble, true));
  applyGain(channels, edit.gain);
  channels = applyPitchTempo(channels, sampleRate, edit.pitch ?? 0, edit.tempo ?? 1);
  if (edit.loudness !== null) applyLoudness(channels, sampleRate, edit.loudness);

  const duration = channels[0].length / sampleRate;
  const preset = Math.min(1, duration / 2);
  const fadeIn = Math.min(duration, edit.fadeIn ?? (edit.effect === 'fade-in' || edit.effect === 'fades' ? preset : 0));
  const fadeOut = Math.min(duration, edit.fadeOut ?? (edit.effect === 'fade-out' || edit.effect === 'fades' ? preset : 0));
  applyFade(channels, sampleRate, fadeIn, fadeOut);
  if (edit.ceiling !== null) applyLimiter(channels, sampleRate, edit.ceiling);
  signal?.throwIfAborted();
  onProgress?.({ ratio: 0.85, time: duration });

  const output = writeFloatWav(channels, sampleRate);
  onProgress?.({ ratio: 1, time: duration });
  return output;
}
