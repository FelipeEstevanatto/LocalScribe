import { expect, test } from 'bun:test';
import { batchDecoder } from '../src/asr/cohere-batch.ts';
import { segmentBatches } from '../src/asr/segment-batches.ts';
import { CohereAsr } from '../src/asr/cohere-asr.ts';

test('segment batches skip restored segments, bound read-ahead and preserve the tail', async () => {
  let read = 0;
  async function* chunks() {
    while (read < 7) yield ++read;
  }
  const rows = [];
  for await (const { chunk, batch } of segmentBatches(chunks(), 2, 2)) {
    rows.push([chunk, batch ?? null, read]);
  }
  expect(rows).toEqual([
    [1, null, 1], [2, null, 2], [3, [3, 4], 4], [4, null, 4],
    [5, [5, 6], 6], [6, null, 6], [7, null, 7],
  ]);
});

test('batch graph rejects an unrecognized export', () => {
  for (const half of [true, false]) {
    expect(() => batchDecoder(new ArrayBuffer(0), half)).toThrow('Unsupported Cohere');
  }
});

test('silence retains its segment position and does not borrow partial text', async () => {
  const model = Object.create(CohereAsr.prototype) as CohereAsr;
  const clip = Float32Array.of(0.5, -0.2);
  const silent = new Float32Array(16);
  const blank = { text: '', tokenCount: 0, frames: 0 };
  const spoken = { text: 'hello', tokenCount: 1, frames: 2 };
  Object.assign(model, {
    async decode(clips: Float32Array[], options: { onPartial?: unknown }) {
      expect(clips).toEqual([clip]);
      expect(options.onPartial).toBeUndefined();
      return [spoken];
    },
  });
  expect(await model.transcribeBatch([silent, clip, silent], { onPartial() {} })).toEqual([blank, spoken, blank]);
  expect(await model.transcribeBatch([silent, silent], {})).toEqual([blank, blank]);
  await expect(model.transcribeBatch(Array(17).fill(clip), {})).rejects.toThrow('Invalid Cohere');
});
