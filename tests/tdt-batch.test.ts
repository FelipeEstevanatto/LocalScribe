import { expect, test } from 'bun:test';
import * as ort from 'onnxruntime-web/wasm';
import { TdtBatch } from '../src/asr/tdt-batch.ts';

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
  const batch = new TdtBatch(ort, decoder as unknown as ort.InferenceSession, 3);
  const pending = [batch.decode(inputs(3)), batch.decode(inputs(7))];
  batch.finish();
  const [first, second] = await Promise.all(pending);
  expect(first.outputs.data[0]).toBe(5);
  expect(second.outputs.data[0]).toBe(9);
  expect(first.output_states_1.data).toEqual(Float32Array.of(4, 14));
  expect(second.output_states_2.data).toEqual(Float32Array.of(28, 38));
});

test('Fluid Mini runs predictors only for new tokens and reunites their rows with blanks at the joint', async () => {
  const calls: string[] = [];
  const predictor = {
    async run({ token, h_in }: Record<string, ort.Tensor>) {
      calls.push('predict');
      expect(token.dims).toEqual([2, 1]);
      expect(token.data).toEqual(BigInt64Array.of(3n, 7n));
      expect(h_in.data).toEqual(Float32Array.of(3, 7, 13, 17));
      return { decoder_out: floats([4, 8], [2, 1]), h_out: floats([5, 9, 15, 19], [2, 2, 1]) };
    },
  } as unknown as ort.InferenceSession;
  const joint = {
    async run({ decoder_out }: Record<string, ort.Tensor>) {
      calls.push('joint');
      expect(decoder_out.dims).toEqual([3, 1]);
      const logits = new Float32Array(3 * 8198);
      (decoder_out.data as Float32Array).forEach((n, i) => { logits[i * 8198] = n; });
      return { logits: new ort.Tensor('float32', logits, [3, 8198]) };
    },
  } as unknown as ort.InferenceSession;
  const batch = new TdtBatch(ort, predictor, 3);
  const rows = await Promise.all([3, 0, 7].map(async id => {
    const prediction = id ? await batch.decode({
      token: new ort.Tensor('int64', BigInt64Array.of(BigInt(id)), [1, 1]),
      h_in: floats([id, id + 10], [2, 1, 1]),
    }) : null;
    if (prediction) expect(prediction.h_out.data).toEqual(Float32Array.of(id + 2, id + 12));
    return batch.decode({ decoder_out: prediction?.decoder_out ?? floats([0], [1, 1]) }, joint);
  }));
  expect(calls).toEqual(['predict', 'joint']);
  expect(rows.map(row => row.logits.data[0])).toEqual([4, 0, 8]);
});

test('a failed Mini predictor also releases waiting joint rows', async () => {
  const decoder = { async run() { throw Error('failed predictor'); } } as unknown as ort.InferenceSession;
  const joint = { async run() { throw Error('should not run'); } } as unknown as ort.InferenceSession;
  const batch = new TdtBatch(ort, decoder, 2);
  const pending = [batch.decode({}, joint), batch.decode({})];
  const results = await Promise.allSettled(pending.map(p => p.finally(() => batch.finish())));
  expect(results.map(r => r.status === 'rejected' && r.reason.message)).toEqual(['failed predictor', 'failed predictor']);
});

test('Phonon keeps rank-one token inputs and batch-first encoded frames', async () => {
  const decoder = {
    async run({ token, encoded, c }: Record<string, ort.Tensor>) {
      expect(token.dims).toEqual([2]);
      expect(encoded.dims).toEqual([2, 2]);
      expect(c.dims).toEqual([2, 2, 1]);
      return { c_out: floats([1, 2, 3, 4], [2, 2, 1]) };
    },
  } as unknown as ort.InferenceSession;
  const batch = new TdtBatch(ort, decoder, 2);
  const rows = await Promise.all([1, 2].map(id => batch.decode({
    token: new ort.Tensor('int32', Int32Array.of(id), [1]),
    encoded: floats([id, -id], [1, 2]),
    c: floats([id, id + 10], [2, 1, 1]),
  })));
  expect(rows[1].c_out.data).toEqual(Float32Array.of(2, 4));
});

test('Parakeet serializes encoder calls and propagates a failed step to every waiting row', async () => {
  const decoder = { async run() { throw Error('failed step'); } };
  const batch = new TdtBatch(ort, decoder as unknown as ort.InferenceSession, 2);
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
