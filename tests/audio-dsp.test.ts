import { expect, test } from 'bun:test';
import { canRenderFast, integratedLoudness, renderFastEdit, sliceFloatWav } from '../src/audio/audio-dsp.ts';
import { resampleMono } from '../src/asr/audio.ts';
import type { AudioEdit } from '../src/audio/audio-edit.ts';
import { inspectEditorAudio } from '../src/audio/audio-edit.ts';
import { readFloatWav, writeFloatWav } from '../src/audio/pcm-audio.ts';

function baseEdit(): AudioEdit {
  return {
    start: 0,
    end: 1,
    cut: 'none',
    gain: 0,
    loudness: null,
    ceiling: null,
    effect: '',
  };
}

function source(): Blob {
  const frames = 8000;
  return writeFloatWav([new Float32Array(frames).fill(0.5), new Float32Array(frames).fill(-0.5)], 8000);
}

test('fast path edits skip FFmpeg for every Audio studio effect', () => {
  expect(canRenderFast(baseEdit())).toBe(true);
  expect(canRenderFast({ ...baseEdit(), gain: 6, effect: 'fades' })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), effect: 'reverse' })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), effect: 'mono' })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), loudness: -16 })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), ceiling: -1 })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), bass: 3 })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), treble: -3 })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), effect: 'rumble' })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), effect: 'voice' })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), denoise: 12 })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), pitch: 2 })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), tempo: 1.1 })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), effect: 'reverb' })).toBe(true);
  expect(canRenderFast({ ...baseEdit(), effect: 'unknown' })).toBe(false);
});

test('gain and fades are applied in the PCM domain', async () => {
  const signal = new AbortController().signal;
  const gained = await renderFastEdit(source(), { ...baseEdit(), gain: 6 }, { signal });
  const audio = await inspectEditorAudio(gained, signal);
  expect(audio.duration).toBeCloseTo(1, 3);
  expect(audio.peak).toBeCloseTo(0.5 * 10 ** (6 / 20), 3);

  const faded = await renderFastEdit(source(), { ...baseEdit(), effect: 'fades', fadeIn: 0.1, fadeOut: 0.1 }, { signal });
  const fadedAudio = await inspectEditorAudio(faded, signal);
  for (const side of [fadedAudio.waveform.upper, fadedAudio.waveform.lower]) {
    expect(Math.abs(side[0])).toBeLessThan(0.01);
    expect(Math.abs(side[side.length - 1])).toBeLessThan(0.01);
  }
});

test('keep/remove cuts preserve the expected length', async () => {
  const signal = new AbortController().signal;
  const kept = await renderFastEdit(source(), { ...baseEdit(), cut: 'keep', start: 0.25, end: 0.75 }, { signal });
  expect((await inspectEditorAudio(kept, signal)).duration).toBeCloseTo(0.5, 3);

  const removed = await renderFastEdit(source(), { ...baseEdit(), cut: 'remove', start: 0.25, end: 0.75 }, { signal });
  expect((await inspectEditorAudio(removed, signal)).duration).toBeCloseTo(0.5, 3);
});

test('mono averages the first two channels', async () => {
  const signal = new AbortController().signal;
  const mono = await renderFastEdit(source(), { ...baseEdit(), effect: 'mono' }, { signal });
  const audio = await inspectEditorAudio(mono, signal);
  expect(audio.channels).toBe(2);
  expect(audio.peak).toBeLessThan(0.001);
});

test('a PCM slice keeps the requested window and sample rate', async () => {
  const signal = new AbortController().signal;
  const sliced = await sliceFloatWav(source(), 0.25, 0.5, { signal });
  const audio = await inspectEditorAudio(sliced, signal);
  expect(audio.duration).toBeCloseTo(0.5, 3);
  expect(audio.sampleRate).toBe(8000);
  expect(audio.peak).toBeCloseTo(0.5, 3);
});

function tone(rate: number, frequency: number, amplitude = 0.1, seconds = 2): Float32Array {
  const out = new Float32Array(rate * seconds);
  for (let i = 0; i < out.length; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / rate);
  return out;
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / samples.length);
}

function peakOf(channels: Float32Array[]): number {
  let peak = 0;
  for (const channel of channels) for (const value of channel) peak = Math.max(peak, Math.abs(value));
  return peak;
}

test('bass and treble shelves boost their bands without loading FFmpeg', async () => {
  const signal = new AbortController().signal;
  const rate = 48_000;
  const low = writeFloatWav([tone(rate, 80), tone(rate, 80)], rate);
  const high = writeFloatWav([tone(rate, 8000), tone(rate, 8000)], rate);

  const lowBoosted = await readFloatWav(await renderFastEdit(low, { ...baseEdit(), bass: 6 }, { signal }));
  expect(rms(lowBoosted.channels[0])).toBeGreaterThan(rms(tone(rate, 80)) * 1.5);

  const highCut = await readFloatWav(await renderFastEdit(high, { ...baseEdit(), treble: -12 }, { signal }));
  expect(rms(highCut.channels[0])).toBeLessThan(rms(tone(rate, 8000)) * 0.6);
});

test('rumble filter attenuates low frequencies and keeps speech-band tone', async () => {
  const signal = new AbortController().signal;
  const rate = 48_000;
  const first = tone(rate, 40);
  const second = tone(rate, 1000);
  const mixed = first.map((value, i) => value + second[i]);
  const rendered = await renderFastEdit(writeFloatWav([mixed], rate), { ...baseEdit(), effect: 'rumble' }, { signal });
  const out = (await readFloatWav(rendered)).channels[0];
  // Compare 1 kHz energy against a 40 Hz-only reference: the 40 Hz component should vanish.
  const lowOnly = (await readFloatWav(await renderFastEdit(writeFloatWav([first], rate), { ...baseEdit(), effect: 'rumble' }, { signal }))).channels[0];
  expect(rms(lowOnly)).toBeLessThan(rms(first) * 0.25);
  expect(rms(out)).toBeGreaterThan(rms(second) * 0.8);
});

test('loudness normalization reaches the target LUFS', async () => {
  const signal = new AbortController().signal;
  const rate = 48_000;
  const stereo = writeFloatWav([tone(rate, 1000, 0.1), tone(rate, 1000, 0.1)], rate);
  const rendered = await renderFastEdit(stereo, { ...baseEdit(), loudness: -16 }, { signal });
  const pcm = await readFloatWav(rendered);
  expect(integratedLoudness(pcm.channels, rate)).toBeCloseTo(-16, 0);
  expect(integratedLoudness(pcm.channels, rate)).toBeGreaterThan(-16.5);
  expect(integratedLoudness(pcm.channels, rate)).toBeLessThan(-15.5);
});

test('peak limiter keeps peaks under the ceiling', async () => {
  const signal = new AbortController().signal;
  const rate = 48_000;
  const hot = new Float32Array(rate);
  for (let i = 0; i < hot.length; i += 1) hot[i] = 0.95 * Math.sin((2 * Math.PI * 440 * i) / rate);
  const rendered = await renderFastEdit(writeFloatWav([hot], rate), { ...baseEdit(), ceiling: -6 }, { signal });
  const pcm = await readFloatWav(rendered);
  expect(peakOf(pcm.channels)).toBeLessThanOrEqual(10 ** (-6 / 20) + 1e-5);
  expect(rms(pcm.channels[0])).toBeGreaterThan(0.1);

  const quiet = writeFloatWav([tone(rate, 440, 0.1)], rate);
  const untouched = await renderFastEdit(quiet, { ...baseEdit(), ceiling: -6 }, { signal });
  const quietOut = await readFloatWav(untouched);
  expect(peakOf(quietOut.channels)).toBeCloseTo(0.1, 4);
});

function frequencyOf(samples: Float32Array, rate: number): number {
  let crossings = 0;
  let first = -1;
  let last = -1;
  for (let i = 1; i < samples.length; i += 1) {
    if (samples[i - 1] <= 0 && samples[i] > 0) {
      if (first < 0) first = i;
      last = i;
      crossings += 1;
    }
  }
  return crossings > 1 ? ((crossings - 1) * rate) / (last - first) : 0;
}

test('pitch shifting changes frequency and tempo changes length', async () => {
  const signal = new AbortController().signal;
  const rate = 48_000;
  const seconds = 1.5;
  const stereo = writeFloatWav([tone(rate, 440, 0.2, seconds), tone(rate, 440, 0.2, seconds)], rate);

  const up = await readFloatWav(await renderFastEdit(stereo, { ...baseEdit(), pitch: 12 }, { signal }));
  expect(up.frames).toBe(Math.round(rate * seconds));
  expect(frequencyOf(up.channels[0].subarray(4000, 40_000), rate)).toBeCloseTo(880, -1);

  const fast = await readFloatWav(await renderFastEdit(stereo, { ...baseEdit(), tempo: 2 }, { signal }));
  expect(fast.frames).toBe(Math.round(rate * seconds * 0.5));
  expect(frequencyOf(fast.channels[0].subarray(4000, 20_000), rate)).toBeCloseTo(440, -1);

  const both = await readFloatWav(await renderFastEdit(stereo, { ...baseEdit(), pitch: -12, tempo: 0.5 }, { signal }));
  expect(both.frames).toBe(Math.round(rate * seconds * 2));
  expect(frequencyOf(both.channels[0].subarray(8000, 40_000), rate)).toBeCloseTo(220, -1);
});

test('reverb matches the FFmpeg echo preset taps', async () => {
  const signal = new AbortController().signal;
  const rate = 48_000;
  const impulse = new Float32Array(rate);
  impulse[0] = 1;
  const out = await readFloatWav(await renderFastEdit(writeFloatWav([impulse], rate), { ...baseEdit(), effect: 'reverb' }, { signal }));
  const channel = out.channels[0];
  expect(channel[0]).toBeCloseTo(0.688, 4);
  expect(channel[2160]).toBeCloseTo(0.2236, 4);
  expect(channel[4560]).toBeCloseTo(0.1376, 4);
  expect(channel[7920]).toBeCloseTo(0.0688, 4);
});

test('noise reduction lowers steady background noise and keeps a tone', async () => {
  const signal = new AbortController().signal;
  const rate = 48_000;
  let seed = 12345;
  const noisy = new Float32Array(rate * 2);
  for (let i = 0; i < noisy.length; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const noise = (seed / 2 ** 32) * 2 - 1;
    const t = i / rate;
    const speech = t >= 0.6 && t < 1.4 ? 0.25 * Math.sin(2 * Math.PI * 1000 * t) : 0;
    noisy[i] = speech + noise * 0.05;
  }
  const out = await readFloatWav(await renderFastEdit(writeFloatWav([noisy], rate), { ...baseEdit(), denoise: 24 }, { signal }));
  const channel = out.channels[0];
  expect(channel.length).toBe(noisy.length);
  expect(channel.every(Number.isFinite)).toBe(true);
  const gapStart = Math.round(0.15 * rate);
  const gapEnd = Math.round(0.45 * rate);
  const before = rms(noisy.subarray(gapStart, gapEnd));
  const after = rms(channel.subarray(gapStart, gapEnd));
  expect(after).toBeLessThan(before * 0.35);
  const toneStart = Math.round(0.8 * rate);
  const toneEnd = Math.round(1.2 * rate);
  expect(rms(channel.subarray(toneStart, toneEnd))).toBeGreaterThan(rms(noisy.subarray(toneStart, toneEnd)) * 0.6);
});

test('resampling downmixes and preserves the duration', () => {
  const rate = 48_000;
  const left = new Float32Array(rate);
  const right = new Float32Array(rate).fill(-1);
  left.fill(1);
  const mono = resampleMono([left, right], rate, 16_000);
  expect(mono.length).toBe(16_000);
  expect(mono[0]).toBeCloseTo(0, 5);
  expect(mono.every((value) => Math.abs(value) < 0.001)).toBe(true);
});
