import { expect, test } from 'bun:test';
import { normalizeOmnilingualAudio } from '../src/asr/omnilingual.ts';

test('Omnilingual centers quiet audio and uses population variance with layer norm epsilon', () => {
  const source = Float32Array.of(0.002, 0.004);
  const normalized = normalizeOmnilingualAudio(source);
  const level = 0.001 / Math.sqrt(0.001 ** 2 + 1e-5);
  expect(normalized[0]).toBeCloseTo(-level, 6);
  expect(normalized[1]).toBeCloseTo(level, 6);
  expect(source).toEqual(Float32Array.of(0.002, 0.004));
});

test('Omnilingual keeps silence, DC and empty inputs finite', () => {
  for (const input of [new Float32Array(), new Float32Array(8), Float32Array.of(1, 1)]) {
    expect(normalizeOmnilingualAudio(input)).toEqual(new Float32Array(input.length));
  }
});
