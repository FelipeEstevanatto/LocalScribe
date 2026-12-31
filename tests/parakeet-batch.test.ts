import { expect, test } from 'bun:test';
import * as ort from 'onnxruntime-web/wasm';
import { ParakeetBatch } from '../src/asr/parakeet-batch.ts';

const floats = (values: number[], dims: number[]) => new ort.Tensor('float32', Float32Array.from(values), dims);
const inputs = (id: number) => ({
  encoder_outputs: floats([id, -id], [1, 2, 1]),
  targets: new ort.Tensor('int32', Int32Array.of(id), [1, 1]),
  target_length: new ort.Tensor('int32', Int32Array.of(1), [1]),
  input_states_1: floats([id, id + 10], [2, 1, 1]),
  input_states_2: floats([id + 20, id + 30], [2, 1, 1]),
});

test('Parakeet keeps both recurrent layers aligned when a silent segment finishes early', async () => {
  const decoder = {
    async run(feeds: ReturnType<typeof inputs>) {
      expect(feeds.input_states_1.dims).toEqual([2, 2, 1]);
      expect([...feeds.input_states_1.data]).toEqual([3, 7, 13, 17]);
      expect([...feeds.input_states_2.data]).toEqual([23, 27, 33, 37]);
      expect([...feeds.encoder_outputs.data]).toEqual([3, -3, 7, -7]);
      expect([...feeds.targets.data]).toEqual([3, 7]);
      const logits = new Float32Array(8198 * 2);
      logits[0] = 5;
      logits[8198] = 9;
      return {
        outputs: new ort.Tensor('float32', logits, [2, 1, 1, 8198]),
        output_states_1: floats([4, 8, 14, 18], [2, 2, 1]),
        output_states_2: floats([24, 28, 34, 38], [2, 2, 1]),
      };
    },
  };
  const batch = new ParakeetBatch(ort, decoder as unknown as ort.InferenceSession, 3);
  const pending = [batch.decode(inputs(3)), batch.decode(inputs(7))];
  batch.finish();
  const [first, second] = await Promise.all(pending);
  expect(first.outputs.data[0]).toBe(5);
  expect(second.outputs.data[0]).toBe(9);
  expect(first.output_states_1.data).toEqual(Float32Array.of(4, 14));
  expect(second.output_states_2.data).toEqual(Float32Array.of(28, 38));
});

test('Parakeet serializes encoder calls and propagates a failed step to every waiting row', async () => {
  const decoder = { async run() { throw Error('failed step'); } };
  const batch = new ParakeetBatch(ort, decoder as unknown as ort.InferenceSession, 2);
  const order: number[] = [];
  await Promise.all([1, 2].map(n => batch.encode(async () => {
    order.push(n);
    await Promise.resolve();
    order.push(-n);
  })));
  expect(order).toEqual([1, -1, 2, -2]);
  const results = await Promise.allSettled([batch.decode(inputs(1)), batch.decode(inputs(2))]);
  expect(results.map(r => r.status === 'rejected' && r.reason.message)).toEqual(['failed step', 'failed step']);
});
