import { Writer } from 'protobufjs/minimal';
import { batchDim, batchInfo, fieldText, rewrite } from './onnx-batch.ts';

/** Adapt the two pinned Cohere decoders. The encoder still runs once per clip. */
export function batchDecoder(model: ArrayBuffer, half: boolean): ArrayBuffer {
  const layers = half ? 8 : 4;
  let masks = 0, shapes = 0;
  const result = rewrite(new Uint8Array(model), 7, graph => {
    // ONNX Reshape with allowzero=0 copies the input's corresponding axis.
    const zero = Writer.create().uint32(8).int64(1).uint32(16).uint32(7)
      .uint32(56).int64(0).uint32(66).string('copy_batch').finish();
    const shape = Writer.create().uint32(10).bytes(batchDim)
      .uint32(10).bytes(Uint8Array.of(8, 1)).uint32(10).bytes(Uint8Array.of(8, 1))
      .uint32(10).bytes(Writer.create().uint32(18).string('encoder_sequence_length').finish()).finish();
    const tensor = Writer.create().uint32(8).uint32(half ? 10 : 1).uint32(18).bytes(shape).finish();
    const mask = Writer.create().uint32(10).string('encoder_mask').uint32(18)
      .bytes(Writer.create().uint32(10).bytes(tensor).finish()).finish();
    let body = rewrite(graph, 1, node => {
      const name = fieldText(node, 3);
      const op = fieldText(node, 4);
      if (op === 'Concat' && /^\/Concat(_\d+)?$/.test(name) && fieldText(node, 1).startsWith('/Constant')) {
        shapes++;
        return [rewrite(node, 1, (input, i) => [i ? input : new TextEncoder().encode('copy_batch')])];
      }
      if (op !== 'Softmax' || !name.endsWith('/encoder_attn/Softmax')) return [node];
      masks++;
      const masked = name + '_masked';
      const add = Writer.create().uint32(10).string(fieldText(node, 1)).uint32(10).string('encoder_mask')
        .uint32(18).string(masked).uint32(34).string('Add').finish();
      return [add, rewrite(node, 1, () => [new TextEncoder().encode(masked)])];
    });
    body = rewrite(body, 11, input => [batchInfo(input)]);
    body = rewrite(body, 12, output => [batchInfo(output)]);
    const extra = Writer.create().uint32(42).bytes(zero).uint32(90).bytes(mask).finish();
    const joined = new Uint8Array(body.length + extra.length);
    joined.set(body);
    joined.set(extra, body.length);
    return [joined];
  });
  if (masks !== layers || shapes !== layers * 2) throw Error('Unsupported Cohere decoder layout');
  return new Uint8Array(result).buffer;
}
