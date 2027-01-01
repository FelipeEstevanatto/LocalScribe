import { expect, test } from 'bun:test';
import * as ort from 'onnxruntime-web/wasm';
import { attentionWidth, canGroupParakeet, encodeParakeetRows, parakeetGroups } from '../src/asr/parakeet-encoder.ts';

function input(frames: number, id: number) {
  const data = new Float32Array(128 * frames);
  for (let c = 0; c < 128; c++) data.fill(id + c, c * frames, (c + 1) * frames);
  return {
    audio_signal: new ort.Tensor('float32', data, [1, 128, frames]),
    length: new ort.Tensor('int64', BigInt64Array.of(BigInt(frames)), [1]),
  };
}

test('Parakeet keeps the WebGPU softmax width and bounds padding', () => {
  expect([406, 407, 398, 396, 382, 378, 345].map(n => attentionWidth(n * 8 - 1))).toEqual([2, 1, 2, 4, 2, 2, 1]);
  const feeds = [406, 407, 398, 396, 382, 378, 345, 73].map(n => input(n * 8 - 1, 1));
  expect(parakeetGroups(feeds, 3, { maxSteps: Infinity }).map(g => g.map(row => row.index))).toEqual([[1, 6], [0, 2, 4], [3], [5], [7]]);
  expect(() => parakeetGroups(feeds, 0)).toThrow('limit');
});

test('Parakeet bypasses grouping when at most one short clip remains', () => {
  const long = new Float32Array(30 * 16000);
  const short = new Float32Array(10 * 16000);
  expect(canGroupParakeet([long, long, short])).toBe(false);
  expect(canGroupParakeet([long, short, short])).toBe(true);
});

test('Parakeet keeps long clips serial even if attention widths match', () => {
  const feeds = [260, 256, 252, 264].map(n => input(n * 8, 1));
  expect(parakeetGroups(feeds, 4).map(g => g.map(row => row.index))).toEqual([[3], [0], [1, 2]]);
});

test('Parakeet pads and trims individual channels and restores input order', async () => {
  const session = {
    async run(feeds: ReturnType<typeof input>) {
      expect(feeds.audio_signal.dims).toEqual([2, 128, 56]);
      expect(feeds.length.data).toEqual(BigInt64Array.of(56n, 39n));
      const data = feeds.audio_signal.data;
      expect(data[56]).toBe(21);
      expect(data[128 * 56 + 38]).toBe(10);
      expect(data[128 * 56 + 39]).toBe(0);
      expect(data[129 * 56]).toBe(11);
      const output = Float32Array.from({ length: 2 * 1024 * 7 }, (_, i) => i);
      return {
        outputs: new ort.Tensor('float32', output, [2, 1024, 7]),
        encoded_lengths: new ort.Tensor('int64', BigInt64Array.of(7n, 5n), [2]),
      };
    },
  } as unknown as ort.InferenceSession;
  const [a, b] = await encodeParakeetRows(ort, session, [input(39, 10), input(56, 20)], 2);
  expect(a.outputs.dims).toEqual([1, 1024, 5]);
  expect(a.outputs.data[5]).toBe(1024 * 7 + 7);
  expect(a.encoded_lengths.data[0]).toBe(5n);
  expect(b.outputs.dims).toEqual([1, 1024, 7]);
  expect(b.outputs.data[0]).toBe(0);
});
