import { Writer } from 'protobufjs/minimal';
import { batchInfo, fieldText, rewrite } from './onnx-batch.ts';

/** Fluid Mini already masks attention and depthwise convolutions by length.
 * Make the pinned export's attention heads and relative position shift dynamic.
 * All weight data stays in the original external file. */
export function miniEncoderGraph(model: ArrayBuffer): ArrayBuffer {
  const unsupported = () => new Error('Unexpected Fluid Mini encoder layout.');
  const text = new TextEncoder();
  let shapes = 0, concats = 0, initializers = 0, ports = 0;
  const result = rewrite(new Uint8Array(model), 7, graph => {
    // Intermediate shape hints in this export still describe one recording.
    let body = rewrite(graph, 13, () => []);
    const batch = Writer.create().uint32(10).string('length').uint32(18).string('batch_size')
      .uint32(34).string('Shape').finish();
    body = rewrite(body, 1, (node, index) => {
      const op = fieldText(node, 4);
      if (op === 'Concat' && fieldText(node, 1) === 'val_90') {
        concats++;
        node = rewrite(node, 1, (input, i) => [i ? input : text.encode('batch_size')]);
      } else if (op === 'Reshape' && ['val_80', 'val_2800'].includes(fieldText(node, 1, 1))) {
        shapes++;
        // Default allowzero=0 copies dimension zero from the input.
        node = rewrite(node, 5, () => []);
      }
      return index === 0 ? [batch, node] : [node];
    });
    body = rewrite(body, 5, tensor => {
      const name = fieldText(tensor, 8);
      if (name !== 'val_80' && name !== 'val_2800') return [tensor];
      return [rewrite(tensor, 9, raw => {
        if (raw.byteLength !== (name === 'val_80' ? 32 : 24) ||
            new DataView(raw.buffer, raw.byteOffset).getBigInt64(0, true) !== 1n) throw unsupported();
        initializers++;
        const next = new Uint8Array(raw);
        next.fill(0, 0, 8);
        return [next];
      })];
    });
    for (const field of [11, 12]) {
      body = rewrite(body, field, info => {
        if (!['hidden_states', 'length', 'encoder_out'].includes(fieldText(info, 1))) throw unsupported();
        ports++;
        return [batchInfo(info, 0, true)];
      });
    }
    return [body];
  });
  if (ports !== 3 || initializers !== 2 || shapes !== 121 || concats !== 3) throw unsupported();
  return new Uint8Array(result).buffer;
}
