import { Writer } from 'protobufjs/minimal';
import type { Tensor } from 'onnxruntime-web';
import type { OrtModule } from '../app/ort-runtime.ts';
import { batchInfo, fieldText, rewrite } from './onnx-batch.ts';

const masks = [
  ['mask2', 2, ['batch', 1, 'half', 1]],
  ['mask4', 4, ['batch', 1, 'quarter', 1]],
  ['conv_mask', 8, ['batch', 1, 'encoder_sequence_length']],
  ['attention_bias', 8, ['batch', 1, 1, 'encoder_sequence_length']],
] as const;

function maskInput(name: string, dims: readonly (number | string)[], half: boolean) {
  const shape = Writer.create();
  for (const d of dims) {
    const dim = typeof d === 'string' ? Writer.create().uint32(18).string(d) : Writer.create().uint32(8).int64(d);
    shape.uint32(10).bytes(dim.finish());
  }
  const tensor = Writer.create().uint32(8).uint32(half ? 10 : 1).uint32(18).bytes(shape.finish()).finish();
  const type = Writer.create().uint32(10).bytes(tensor).finish();
  return Writer.create().uint32(10).string(name).uint32(18).bytes(type).finish();
}

/** Mask padded frames at each temporal convolution and each attention layer.
 * The first convolution already sees zeros beyond the end of the recording. */
export function cohereEncoderGraph(model: ArrayBuffer, half: boolean): ArrayBuffer {
  const layers = half ? 48 : 24;
  const text = new TextEncoder();
  let attention = 0, conv = 0, subsample = 0, inputs = 0;
  const result = rewrite(new Uint8Array(model), 7, graph => {
    let body = rewrite(graph, 1, node => {
      const op = fieldText(node, 4);
      const out = fieldText(node, 2);
      let mask: string;
      if (op === 'Softmax' && out.includes('/self_attn/')) {
        mask = 'attention_bias';
        attention++;
      } else if (op === 'Conv' && out.includes('/conv/depthwise_conv/')) {
        mask = 'conv_mask';
        conv++;
      } else if (op === 'Conv' && /^\/subsampler\/layers\.[25]\//.test(out)) {
        mask = out.includes('layers.2/') ? 'mask2' : 'mask4';
        subsample++;
      } else return [node];
      const masked = out + '_masked_input';
      const insert = Writer.create().uint32(10).string(fieldText(node, 1)).uint32(10).string(mask)
        .uint32(18).string(masked).uint32(34).string(op === 'Softmax' ? 'Add' : 'Mul').finish();
      return [insert, rewrite(node, 1, (value, i) => [i ? value : text.encode(masked)])];
    });
    body = rewrite(body, 11, input => {
      if (fieldText(input, 1) !== 'input_features') throw Error('Unexpected Cohere encoder input');
      inputs++;
      return [batchInfo(input, 0, true), ...masks.map(([name, , dims]) => maskInput(name, dims, half))];
    });
    return [rewrite(body, 12, output => [batchInfo(output)])];
  });
  if (attention !== layers || conv !== layers || subsample !== 2 || inputs !== 1) {
    throw Error('Unsupported Cohere encoder layout');
  }
  return new Uint8Array(result).buffer;
}

/** The largest early activation is [B, 256, ceil(frames/2), 64]. */
export function cohereEncoderLimit(requested: number, frames: number, half: boolean, binding: number) {
  const bytes = 256 * Math.ceil(frames / 2) * 64 * (half ? 2 : 4);
  return Math.max(1, Math.min(requested, Math.floor(binding / bytes)));
}

export function cohereEncoderFeeds(
  { Tensor }: OrtModule, rows: { data: Float32Array; frames: number }[], half: boolean,
): Record<string, Tensor> {
  const size = rows.length;
  const max = Math.max(...rows.map(r => r.frames));
  const packed = new Float32Array(size * max * 128);
  rows.forEach((r, i) => packed.set(r.data, i * max * 128));
  const feeds: Record<string, Tensor> = { input_features: new Tensor('float32', packed, [size, max, 128]) };
  for (const [name, factor, dims] of masks) {
    const t = Math.ceil(max / factor);
    const shape = dims.map(d => d === 'batch' ? size : d === 1 ? 1 : t);
    const values = half ? new Uint16Array(size * t) : new Float32Array(size * t);
    rows.forEach(({ frames }, i) => {
      const end = i * t + Math.ceil(frames / factor);
      if (name === 'attention_bias') values.fill(half ? 0xfc00 : -Infinity, end, (i + 1) * t);
      else values.fill(half ? 0x3c00 : 1, i * t, end);
    });
    feeds[name] = values instanceof Uint16Array
      ? new Tensor('float16', values, shape) : new Tensor('float32', values, shape);
  }
  return feeds;
}
