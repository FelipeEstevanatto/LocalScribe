import { expect, test } from 'bun:test';
import { alignGraniteAudio } from '../src/asr/granite-audio.ts';

test('Granite preserves samples and pads only exact projector windows', () => {
  for (const length of [144000, 225600]) {
    const source = new Float32Array(length).fill(0.25);
    const padded = alignGraniteAudio(source);
    expect(padded.length).toBe(length + 160);
    expect(padded[length - 1]).toBe(0.25);
    expect(padded[length]).toBe(0);
    expect(alignGraniteAudio(padded)).toBe(padded);
    const shorter = source.subarray(0, length - 161);
    expect(alignGraniteAudio(shorter)).toBe(shorter);
  }
});
