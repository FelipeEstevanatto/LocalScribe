import { expect, test } from 'bun:test';
import {
  addWavePlane, appendWaveformProgress, buildWaveform, makeEnvelope, overviewEnvelope, readWaveRange,
} from '../src/video-waveform';

test('waveform keeps one-sample transients of either polarity across channels and decode chunks', () => {
  const waveform = makeEnvelope(4);
  addWavePlane(waveform, Float32Array.of(0, 1, 0, 0), 0, 8, 0, 2);
  addWavePlane(waveform, Float32Array.of(0, -0.75, 0, 0), 0, 8, 0, 2);
  addWavePlane(waveform, Float32Array.of(0, 0, 0, -0.5), 1, 8, 0, 2);
  expect([...waveform.min]).toEqual([-0.75, 0, -0.5, 0]);
  expect([...waveform.max]).toEqual([1, 0, 0, 0]);
});

test('waveform windows clip decoded samples at both ends and keep timeline gaps', () => {
  const waveform = makeEnvelope(3);
  addWavePlane(waveform, Float32Array.of(1, -0.5, 0.75, -1), 0.25, 4, 0.5, 1.25);
  const later = makeEnvelope(4);
  addWavePlane(later, Float32Array.of(-0.5), 0.75, 4, 0, 1);
  expect([...waveform.min]).toEqual([-0.5, 0, -1]);
  expect([...waveform.max]).toEqual([0, 0.75, 0]);
  expect([...later.min]).toEqual([0, 0, 0, -0.5]);
});

test('cached waveform levels match a direct scan of all intersecting buckets', () => {
  const base = makeEnvelope(35);
  for (let index = 0; index < base.min.length; index += 1) {
    base.min[index] = -(index % 7) / 8;
    base.max[index] = (index % 9) / 16;
  }
  base.max[34] = 1;
  const waveform = buildWaveform(base, 35);
  expect(waveform.loudest).toEqual(1);
  const range = readWaveRange(waveform, 0.5, 37.5, 7);
  for (let column = 0; column < 7; column += 1) {
    const start = Math.floor(0.5 + column * (37 / 7));
    const end = Math.ceil(0.5 + (column + 1) * (37 / 7));
    expect(range.min[column]).toEqual(Math.min(0, ...base.min.subarray(start, end)));
    expect(range.max[column]).toEqual(Math.max(0, ...base.max.subarray(start, end)));
  }
  expect(overviewEnvelope(12 * 60 * 60).min.length).toBe(524_288);
});

test('successive waveform updates preserve exact peaks across chunk boundaries and fill only scanned buckets', () => {
  const base = makeEnvelope(7);
  base.min.set([-0.25, -0.5, -0.125, 0, -1, -0.25, 0]);
  base.max.set([0.25, 0, 0.5, 0.75, 0.125, 0, 1]);
  const live = buildWaveform(makeEnvelope(7), 14);
  appendWaveformProgress(live, {
    kind: 'progress', bucketCount: 7, firstBucket: 0, min: base.min.slice(0, 3), max: base.max.slice(0, 3),
  });
  expect(live.scannedUntil).toBe(6);
  expect(live.loudest).toBe(0.5);
  expect([...readWaveRange(live, 0, 14, 7).max]).toEqual([0.25, 0, 0.5, 0, 0, 0, 0]);
  appendWaveformProgress(live, {
    kind: 'progress', bucketCount: 7, firstBucket: 3, min: base.min.slice(3), max: base.max.slice(3),
  });
  expect(live.scannedUntil).toBe(14);
  expect(live.levels).toEqual(buildWaveform(base, 14).levels);
  expect(live.loudest).toBe(1);
});

test('resuming inside a decoded packet preserves saved peaks and exact remaining extrema', () => {
  const samples = Float32Array.of(-0.9, 0.2, 0.8, -0.75, 0.6, -0.1, 1, -1, 0.45, -0.33, 0.1);
  const fresh = makeEnvelope(4);
  addWavePlane(fresh, samples, 0, 11, 0, 1);
  const resumed = makeEnvelope(4);
  resumed.min.set(fresh.min.subarray(0, 2));
  resumed.max.set(fresh.max.subarray(0, 2));
  const overlap = samples.slice();
  overlap.fill(1, 0, 6);
  addWavePlane(resumed, overlap, 0, 11, 0, 1, 2);
  expect(resumed).toEqual(fresh);
});
