import { expect, test } from 'bun:test';
import { Writer } from 'protobufjs/minimal';
import { fieldText, rewrite } from '../src/asr/onnx-batch.ts';
import * as ort from 'onnxruntime-web/wasm';
import { TdtBatch } from '../src/asr/tdt-batch.ts';
import { encodeMiniRows } from '../src/asr/mini-encoder.ts';
import { miniEncoderGraph } from '../src/asr/mini-encoder-graph.ts';

const frames = (length: number, valid: number, id: number) => ({
  hidden_states: new ort.Tensor('float32', new Float32Array(length * 1024).fill(id), [1, length, 1024]),
  length: new ort.Tensor('int64', BigInt64Array.of(BigInt(valid)), [1]),
});

test('Mini groups similar lengths, preserves valid lengths and returns unpadded rows in input order', async () => {
  const calls: number[][] = [];
  const session = {
    async run(feeds: ReturnType<typeof frames>) {
      const hidden = feeds.hidden_states;
      calls.push([...hidden.dims]);
      if (hidden.dims[0] === 2) {
        expect(feeds.length.data).toEqual(BigInt64Array.of(5n, 2n));
        expect(hidden.data[0]).toBe(2);
        expect(hidden.data[5 * 1024]).toBe(3);
        expect(hidden.data[8 * 1024]).toBe(0);
      }
      return { encoder_out: new ort.Tensor('float32', new Float32Array(hidden.data), hidden.dims) };
    },
  } as unknown as ort.InferenceSession;
  const batch = new TdtBatch(ort, session, 4, rows => encodeMiniRows(ort, session, rows, 2));
  const inputs = [frames(1, 1, 1), frames(5, 5, 2), frames(3, 2, 3)];
  const pending = inputs.map(row => batch.encodeFrames(() => { throw Error('serial call'); }, row));
  batch.finish(); // A silent clip did not reach the encoder.
  const results = await Promise.all(pending);
  expect(calls).toEqual([[2, 5, 1024], [1, 1, 1024]]);
  results.forEach(({ encoder_out }, i) => {
    expect(encoder_out.dims).toEqual(inputs[i].hidden_states.dims);
    expect(encoder_out.data).toEqual(inputs[i].hidden_states.data);
  });
});

test('encoder failure releases all waiting TDT rows', async () => {
  const batch = new TdtBatch(ort, {} as ort.InferenceSession, 2, async () => { throw Error('encoder failed'); });
  const results = await Promise.allSettled([1, 2].map(id =>
    batch.encodeFrames(async () => ({}), frames(2, 2, id))));
  expect(results.map(r => r.status === 'rejected' && r.reason.message)).toEqual(['encoder failed', 'encoder failed']);
});

test('Mini rewrites attention shapes, keeps external data and removes stale value hints', () => {
  const graph = Writer.create();
  for (const name of ['hidden_states', 'length', 'encoder_out']) {
    const shape = Writer.create().uint32(10).bytes(Uint8Array.of(8, 1)).finish();
    const tensor = Writer.create().uint32(18).bytes(shape).finish();
    const type = Writer.create().uint32(10).bytes(tensor).finish();
    const info = Writer.create().uint32(10).string(name).uint32(18).bytes(type).finish();
    graph.uint32(name === 'encoder_out' ? 98 : 90).bytes(info);
    graph.uint32(106).bytes(info);
  }
  for (const [name, shape] of [['val_80', [1n, -1n, 8n, 128n]], ['val_2800', [1n, -1n, 1024n]]] as const) {
    const raw = new Uint8Array(BigInt64Array.from(shape).buffer);
    graph.uint32(42).bytes(Writer.create().uint32(66).string(name).uint32(74).bytes(raw).finish());
  }
  const weights = Writer.create().uint32(66).string('weight').uint32(106).string('encoder.onnx.data').finish();
  graph.uint32(42).bytes(weights);
  for (let i = 0; i < 121; i++) {
    graph.uint32(10).bytes(Writer.create().uint32(10).string('x').uint32(10).string(i < 96 ? 'val_80' : 'val_2800')
      .uint32(34).string('Reshape').uint32(42).string('allowzero').finish());
  }
  for (let i = 0; i < 3; i++) {
    graph.uint32(10).bytes(Writer.create().uint32(10).string('val_90').uint32(34).string('Concat').finish());
  }
  const model = Uint8Array.from(Writer.create().uint32(58).bytes(graph.finish()).finish());
  const result = new Uint8Array(miniEncoderGraph(model.buffer));
  rewrite(result, 7, body => {
    expect(fieldText(body, 13)).toBe('');
    rewrite(body, 1, (node, i) => {
      if (!i) expect(fieldText(node, 4)).toBe('Shape');
      else if (i <= 121) expect(fieldText(node, 5)).toBe('');
      else expect(fieldText(node, 1)).toBe('batch_size');
      return [node];
    });
    rewrite(body, 5, (tensor, i) => {
      if (i === 2) expect([...tensor]).toEqual([...weights]);
      else rewrite(tensor, 9, raw => {
        expect(new DataView(raw.buffer, raw.byteOffset).getBigInt64(0, true)).toBe(0n);
        return [raw];
      });
      return [tensor];
    });
    return [body];
  });
});

test('Mini rejects an unknown encoder instead of guessing reshape inputs', () => {
  expect(() => miniEncoderGraph(new ArrayBuffer(0))).toThrow('Unexpected Fluid Mini encoder');
});
