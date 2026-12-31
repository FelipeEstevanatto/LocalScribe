import { expect, test } from 'bun:test';
import { splitAtSilence } from '../src/asr/audio.ts';
import { trimSilenceBounds } from '../src/asr/audio-silence.ts';

test('decoded audio keeps the original frame grid and covers every sample once', () => {
  const samples = new Float32Array(75_007).fill(0.25);
  // Exercise opposite ends of consecutive search windows, including a tie.
  samples.fill(0, 27_500, 27_800);
  samples.fill(0, 59_990, 60_100);
  const chunks = splitAtSilence(samples, 1000, 30);
  expect(chunks.map(chunk => chunk.startSample)).toEqual([0, 27_600, 60_090]);
  for (const [i, chunk] of chunks.entries()) {
    const end = chunks[i + 1]?.startSample ?? samples.length;
    expect(chunk.samples.buffer).toBe(samples.buffer);
    expect(chunk.samples.byteOffset).toBe(chunk.startSample * samples.BYTES_PER_ELEMENT);
    expect(chunk.samples.length).toBe(end - chunk.startSample);
  }
});

test('short decoded files need no splits and narrow searches respect the minimum chunk', () => {
  expect(splitAtSilence(new Float32Array())).toEqual([]);
  const samples = new Float32Array(32_500);
  expect(splitAtSilence(samples, 1000, 30)).toEqual([{ startSample: 0, samples }]);
  expect(splitAtSilence(samples, 1000, 5, 0.5).map(chunk => chunk.startSample))
    .toEqual([0, 5100, 10200, 15300, 20400, 25500, 30600]);
});

test('silence trim keeps 100 ms around the audible region', () => {
  const rate = 1000;
  const samples = new Float32Array(3000);
  for (let index = 1000; index < 2000; index += 1) samples[index] = 0.5;
  expect(trimSilenceBounds([samples], rate)).toEqual({ start: 900, end: 2100 });
});

test('silence trim measures the loudest channel and handles a silent file', () => {
  const rate = 1000;
  const left = new Float32Array(2000);
  const right = new Float32Array(2000);
  right[1200] = -0.4;
  expect(trimSilenceBounds([left, right], rate)).toEqual({ start: 1100, end: 1301 });

  expect(trimSilenceBounds([new Float32Array(2000)], rate)).toEqual({ start: 0, end: 100 });
});
