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

test('fast path edits skip FFmpeg for PCM, EQ, loudness, and limiter work', () => {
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
  expect(canRenderFast({ ...baseEdit(), denoise: 12 })).toBe(false);
  expect(canRenderFast({ ...baseEdit(), pitch: 2 })).toBe(false);
  expect(canRenderFast({ ...baseEdit(), tempo: 1.1 })).toBe(false);
  expect(canRenderFast({ ...baseEdit(), effect: 'reverb' })).toBe(false);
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
