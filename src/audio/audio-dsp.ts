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

const FAST_EFFECTS = new Set(['', 'fade-in', 'fade-out', 'fades', 'reverse', 'mono', 'rumble', 'voice']);

export function canRenderFast(edit: AudioEdit): boolean {
  if ((edit.denoise ?? 0) > 0) return false;
  if ((edit.pitch ?? 0) !== 0 || (edit.tempo ?? 1) !== 1) return false;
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
  if (on('rumble')) applyFilter(channels, highpassBiquad(sampleRate, 80));
  if (on('voice')) {
    applyFilter(channels, highpassBiquad(sampleRate, 120));
    applyFilter(channels, lowpassBiquad(sampleRate, 3500));
  }
  if (on('reverse')) channels = reverse(channels);
  if (on('mono')) channels = toMono(channels);
  if (edit.bass) applyFilter(channels, shelfBiquad(sampleRate, 100, edit.bass, false));
  if (edit.treble) applyFilter(channels, shelfBiquad(sampleRate, 3000, edit.treble, true));
  applyGain(channels, edit.gain);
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
