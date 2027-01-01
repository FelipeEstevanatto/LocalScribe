import { Reader, Writer } from 'protobufjs/minimal';

// Rewrite selected length-delimited ONNX fields without deserializing weights
// or bundling an entire ONNX schema in the browser.
export function rewrite(bytes: Uint8Array, field: number, change: (value: Uint8Array, index: number) => Uint8Array[]) {
  const reader = Reader.create(bytes);
  const writer = Writer.create();
  let index = 0;
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if ((tag & 7) !== 2) writer.uint32(tag);
    switch (tag & 7) {
      case 0: writer.uint64(reader.uint64()); break;
      case 1: writer.fixed64(reader.fixed64()); break;
      case 5: writer.fixed32(reader.fixed32()); break;
      case 2: {
        const value = reader.bytes();
        if (tag >>> 3 !== field) { writer.uint32(tag).bytes(value); break; }
        for (const replacement of change(value, index++)) writer.uint32(tag).bytes(replacement);
        break;
      }
      default: throw Error('Unexpected ONNX field');
    }
  }
  return writer.finish();
}

export function fieldText(bytes: Uint8Array, field: number, index = 0) {
  const reader = Reader.create(bytes);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag === field * 8 + 2 && index-- === 0) return reader.string();
    reader.skipType(tag & 7);
  }
  return '';
}

export const batchDim = Writer.create().uint32(18).string('batch').finish();
export function batchInfo(info: Uint8Array, axis = 0, requireSingleton = false) {
  // ValueInfo.type -> tensor_type -> shape -> dim[axis]
  let changed = false;
  const result = rewrite(info, 2, type => [rewrite(type, 1, tensor => [
    rewrite(tensor, 2, shape => [rewrite(shape, 1, (dim, i) => {
      if (i !== axis) return [dim];
      if (requireSingleton && (dim.length !== 2 || dim[0] !== 8 || dim[1] !== 1)) {
        throw Error('Expected a fixed batch dimension of one.');
      }
      changed = true;
      return [batchDim];
    })]),
  ])]);
  if (requireSingleton && !changed) throw Error('Missing batch dimension.');
  return result;
}
