import { expect, test } from 'bun:test';
import * as ort from 'onnxruntime-web/wasm';
import { Reader, Writer } from 'protobufjs/minimal';
import { cohereEncoderFeeds, cohereEncoderGraph, cohereEncoderLimit } from '../src/asr/cohere-encoder.ts';
import { fieldText, rewrite } from '../src/asr/onnx-batch.ts';

const MiB = 1024 ** 2;

test('Cohere limits the early convolution output to the adapter binding size', () => {
  expect(cohereEncoderLimit(4, 3200, false, 128 * MiB)).toBe(1);
  expect(cohereEncoderLimit(4, 3200, true, 128 * MiB)).toBe(2);
  expect(cohereEncoderLimit(4, 3200, false, 512 * MiB)).toBe(4);
  expect(cohereEncoderLimit(2, 500, true, 512 * MiB)).toBe(2);
});

for (const half of [false, true]) {
  test('Cohere masks padded keys, temporal convolutions and intermediate frames, half=' + half, () => {
    const feeds = cohereEncoderFeeds(ort, [17, 8].map(frames => ({
      frames, data: new Float32Array(frames * 128).fill(frames),
    })), half);
    expect(feeds.input_features.dims).toEqual([2, 17, 128]);
    expect(feeds.input_features.data[17 * 128]).toBe(8);
    expect(feeds.input_features.data[25 * 128]).toBe(0);
    // ORT may expose the same half-precision bytes as Float16Array or Uint16Array.
    const mask = (name: string) => {
      const data = feeds[name].data as Uint16Array | Float32Array;
      return half ? new Uint16Array(data.buffer, data.byteOffset, data.length) : data;
    };
    const one = half ? 0x3c00 : 1;
    expect(feeds.mask2.dims).toEqual([2, 1, 9, 1]);
    expect(mask('mask2')[12]).toBe(one);
    expect(mask('mask2')[13]).toBe(0);
    expect(feeds.mask4.dims).toEqual([2, 1, 5, 1]);
    expect(mask('mask4')[6]).toBe(one);
    expect(mask('mask4')[7]).toBe(0);
    expect(feeds.conv_mask.dims).toEqual([2, 1, 3]);
    expect([...mask('conv_mask')]).toEqual([one, one, one, one, 0, 0]);
    const bias = half ? 0xfc00 : -Infinity;
    expect([...mask('attention_bias')]).toEqual([0, 0, 0, 0, bias, bias]);
    expect(feeds.attention_bias.dims).toEqual([2, 1, 1, 3]);
  });

  test('Cohere encoder inserts typed mask ports and keeps weight inputs, half=' + half, () => {
    const graph = Writer.create();
    function add(op: string, output: string) {
      const n = Writer.create().uint32(10).string('x');
      if (op === 'Conv') n.uint32(10).string('weight');
      graph.uint32(10).bytes(n.uint32(18).string(output).uint32(34).string(op).finish());
    }
    const layers = half ? 48 : 24;
    for (const i of [2, 5]) add('Conv', '/subsampler/layers.' + i + '/Conv_output_0');
    for (let i = 0; i < layers; i++) {
      add('Softmax', '/layers.' + i + '/self_attn/Softmax_output_0');
      add('Conv', '/layers.' + i + '/conv/depthwise_conv/Conv_output_0');
    }
    const tensor = Writer.create().uint32(8).uint32(1).uint32(18).bytes(Uint8Array.of(10, 2, 8, 1)).finish();
    const type = Writer.create().uint32(10).bytes(tensor).finish();
    graph.uint32(90).bytes(Writer.create().uint32(10).string('input_features').uint32(18).bytes(type).finish());
    const bytes = Uint8Array.from(Writer.create().uint32(58).bytes(graph.finish()).finish());
    const result = cohereEncoderGraph(bytes.buffer, half);
    const inputs: string[] = [], ops: string[] = [];
    rewrite(new Uint8Array(result), 7, body => {
      rewrite(body, 11, (info, i) => {
        inputs.push(fieldText(info, 1));
        // ValueInfo.type -> TypeProto.tensor_type -> Tensor.elem_type
        rewrite(info, 2, type => [rewrite(type, 1, tensor => {
          const port = Reader.create(tensor);
          expect(port.uint32()).toBe(8);
          expect(port.uint32()).toBe(i && half ? 10 : 1);
          return [tensor];
        })]);
        return [info];
      });
      rewrite(body, 1, node => {
        const op = fieldText(node, 4);
        ops.push(op);
        if (op === 'Conv') expect(fieldText(node, 1, 1)).toBe('weight');
        return [node];
      });
      return [body];
    });
    expect(inputs).toEqual(['input_features', 'mask2', 'mask4', 'conv_mask', 'attention_bias']);
    expect(ops.filter(op => op === 'Add')).toHaveLength(layers);
    expect(ops.filter(op => op === 'Mul')).toHaveLength(layers + 2);
    expect(() => cohereEncoderGraph(bytes.buffer, !half)).toThrow('Unsupported Cohere encoder');
  });
}
