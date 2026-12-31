import { Reader, Writer } from 'protobufjs/minimal';

// Rewrite selected length-delimited ONNX fields without deserializing weights
// or bundling an entire ONNX schema in the browser.
function rewrite(bytes: Uint8Array, field: number, change: (value: Uint8Array, index: number) => Uint8Array[]) {
  const reader = Reader.create(bytes);
  const writer = Writer.create();
  let index = 0;
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    writer.uint32(tag);
    switch (tag & 7) {
      case 0: writer.uint64(reader.uint64()); break;
      case 1: writer.fixed64(reader.fixed64()); break;
      case 5: writer.fixed32(reader.fixed32()); break;
      case 2: {
        const value = reader.bytes();
        if (tag >>> 3 !== field) { writer.bytes(value); break; }
        const [first, ...rest] = change(value, index++);
        writer.bytes(first);
        for (const extra of rest) writer.uint32(tag).bytes(extra);
        break;
      }
      default: throw Error('Unexpected ONNX field');
    }
  }
  return writer.finish();
}

function fieldText(bytes: Uint8Array, field: number) {
  const reader = Reader.create(bytes);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag === field * 8 + 2) return reader.string();
    reader.skipType(tag & 7);
  }
  return '';
}

const batchDim = Writer.create().uint32(18).string('batch').finish();
function batchInfo(info: Uint8Array) {
  // ValueInfo.type -> tensor_type -> shape -> dim[0]
  return rewrite(info, 2, type => [rewrite(type, 1, tensor => [
    rewrite(tensor, 2, shape => [rewrite(shape, 1, (dim, i) => [i ? dim : batchDim])]),
  ])]);
}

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
