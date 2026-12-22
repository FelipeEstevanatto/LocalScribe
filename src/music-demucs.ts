import { Reader, Writer } from 'protobufjs/minimal';

// HTDemucs exports build a fixed overlap-add denominator with 680 ScatterND
// operations. Fold only that subgraph. Keep the model's stored squared window,
// summation order, double precision accumulation and final float32 cast.
export function demucsEnvelope(window: DataView): Float32Array {
  const length = 347136;
  const sum = new Float64Array(length + 4096);
  for (let frame = 0; frame < 340; frame++) {
    for (let j = 0; j < 4096; j++) sum[frame * 1024 + j] += window.getFloat64(j * 8, true);
  }
  return Float32Array.from(sum.subarray(2048, 2048 + length), x => Math.max(1e-11, x));
}

// Read only selected length-delimited protobuf fields. Subarrays leave all
// large ONNX weights in place instead of decoding and re-encoding them.
function* fields(bytes: Uint8Array, number: number) {
  const reader = Reader.create(bytes);
  while (reader.pos < reader.len) {
    const start = reader.pos;
    const tag = reader.uint32();
    if (tag === number * 8 + 2) {
      const value = reader.bytes();
      yield { start, end: reader.pos, value };
    } else reader.skipType(tag & 7);
  }
}

function field(bytes: Uint8Array, number: number) {
  return fields(bytes, number).next().value?.value;
}

export function foldDemucsWindow(weights: ArrayBuffer): Uint8Array {
  const bytes = new Uint8Array(weights);
  const graph = fields(bytes, 7).next().value;
  if (!graph) return bytes;
  const decoder = new TextDecoder();
  let start = -1, end = -1, updates = 0;
  let window: Uint8Array | undefined;
  for (const node of fields(graph.value, 1)) {
    const name = decoder.decode(field(node.value, 3));
    if (name === '/real_istft/Shape_5') start = node.start;
    if (start < 0) continue;
    if (name === '/real_istft/Constant_19') {
      const attribute = field(node.value, 5);
      const tensor = attribute && field(attribute, 5);
      window = tensor && field(tensor, 9);
    }
    if (name.startsWith('/real_istft/ScatterND')) updates++;
    if (name === '/real_istft/Cast_1') {
      if (decoder.decode(field(node.value, 2)) !== '/real_istft/Cast_1_output_0') return bytes;
      end = node.end;
      break;
    }
  }
  if (!window || window.length !== 4096 * 8 || start < 0 || end <= start || updates !== 680) return bytes;
  const gain = demucsEnvelope(new DataView(window.buffer, window.byteOffset, window.byteLength));
  // GraphProto.node -> NodeProto(Constant) -> AttributeProto(value) -> TensorProto
  const replacement = Writer.create().uint32(10).fork()
    .uint32(18).string('/real_istft/Cast_1_output_0').uint32(34).string('Constant')
    .uint32(42).fork().uint32(10).string('value').uint32(160).uint32(4)
    .uint32(42).fork().uint32(8).uint32(gain.length).uint32(16).uint32(1)
    .uint32(74).bytes(new Uint8Array(gain.buffer)).ldelim().ldelim().ldelim().finish();
  const header = Writer.create().uint32(58).uint32(graph.value.length - (end - start) + replacement.length).finish();
  const prefix = graph.value.byteOffset - bytes.byteOffset;
  const target = graph.start + header.length;
  // The pinned models shrink. Preserve any fields after GraphProto.
  if (target > prefix || replacement.length > end - start) return bytes;
  bytes.set(header, graph.start);
  if (target !== prefix) bytes.copyWithin(target, prefix, prefix + start);
  bytes.set(replacement, target + start);
  bytes.copyWithin(target + start + replacement.length, prefix + end);
  return bytes.subarray(0, bytes.length - (prefix - target) - (end - start - replacement.length));
}

