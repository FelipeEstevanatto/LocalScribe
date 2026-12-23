import { expect, test } from 'bun:test';
import { demucsEnvelope, foldDemucsWindow } from '../src/audio/music-demucs.ts';

test('the fixed HTDemucs gain uses the original center crop and all 340 windows', () => {
  const window = new Float64Array(4096);
  for (let j = 0; j < window.length; j++) window[j] = (j + 1) / 4096;
  const gain = demucsEnvelope(new DataView(window.buffer));
  expect(gain.length).toBe(347136);
  for (const sample of [0, 1023, 1024, 1536, 123456, 345515, 347135]) {
    let expected = 0;
    for (let frame = 0; frame < 340; frame++) {
      const index = sample + 2048 - frame * 1024;
      if (index >= 0 && index < window.length) expected += window[index];
    }
    expect(gain[sample]).toBe(Math.fround(expected));
  }
  window.fill(0);
  expect(demucsEnvelope(new DataView(window.buffer))[0]).toBe(Math.fround(1e-11));
});

test('an unrelated ONNX graph stays untouched', () => {
  const bytes = new Uint8Array([8, 8, 58, 5, 10, 3, 26, 1, 65]);
  expect(foldDemucsWindow(bytes.buffer)).toEqual(bytes);
});
