import { expect, test } from 'bun:test';
import { bufferEnvelope, createEnvelope, detailedEnvelope, visibleEnvelope } from '../src/audio/studio-waveform.ts';

test('equal peaks still show the difference between a transient and sustained sound', () => {
  const waveform = createEnvelope(8);
  waveform.upper.set([0, 1, 0, 0, 1, 1, 1, 1]);
  waveform.energy.set(waveform.upper);
  const view = visibleEnvelope(waveform, 0, 8, 2);
  expect([...view.upper]).toEqual([1, 1]);
  expect([...view.rms]).toEqual([0.5, 1]);
});

test('stem overview retains off-stride peaks, opposite channels and the last partial bucket', () => {
  const a = new Float32Array(8193);
  const b = a.slice();
  a[1] = 1;
  b[1] = -1;
  b[8192] = -0.5;
  const waveform = bufferEnvelope({
    length: a.length, numberOfChannels: 2, getChannelData: (ch: number) => ch ? b : a,
  } as AudioBuffer);
  const view = visibleEnvelope(waveform, 0, a.length, 1);
  expect(view.upper[0]).toBe(1);
  expect(view.lower[0]).toBe(-1);
  expect(view.rms[0]).toBeCloseTo(Math.sqrt(1.125 / a.length), 7);
  const tail = visibleEnvelope(waveform, 8192, 1, 1);
  expect(tail.lower[0]).toBe(-0.5);
  expect(tail.rms[0]).toBeCloseTo(Math.sqrt(0.125));
});

test('a zoomed window reads the correct stereo frames after the WAV header', async () => {
  const samples = new Float32Array([1, 1, 0, 0, -0.5, 0.25, 0, 0, 1, 1]);
  const blob = new Blob([new Uint8Array(44), samples]);
  const view = await detailedEnvelope({ blob, dataOffset: 44, channels: 2 }, 1, 3, 3);
  expect([...view.upper]).toEqual([0, 0.25, 0]);
  expect([...view.lower]).toEqual([0, -0.5, 0]);
  expect(view.rms[1]).toBeCloseTo(Math.sqrt(0.3125 / 2));
});

test('silent regions stay flat at every zoom level', () => {
  const waveform = createEnvelope(300000);
  const view = visibleEnvelope(waveform, 300, 10, 400);
  expect(view.rms.every(v => v === 0)).toBe(true);
  expect(view.upper.every(v => v === 0)).toBe(true);
  expect(view.lower.every(v => v === 0)).toBe(true);
});
