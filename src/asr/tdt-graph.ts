import { batchInfo, fieldText, rewrite } from './onnx-batch.ts';

const layouts = {
  mini: [['token', 'h_in', 'c_in'], ['decoder_out', 'h_out', 'c_out']],
  joint: [['encoder_frame', 'decoder_out'], ['logits']],
  phonon: [['encoded', 'token', 'h', 'c'], ['logits', 'h_out', 'c_out']],
} as const;

/** Only the graph boundaries fix the batch size in these pinned exports.
 * LSTM states are [layers, batch, width]. All other tensors are batch-first.
 * The weights, quantization and computation nodes are left intact. */
export function tdtBatchGraph(model: ArrayBuffer, kind: keyof typeof layouts): ArrayBuffer {
  const [inputs, outputs] = layouts[kind];
  const error = () => new Error('Unexpected ' + kind + ' TDT graph layout.');
  let graphs = 0;
  const updated = rewrite(new Uint8Array(model), 7, graph => {
    graphs++;
    function patch(field: number, names: readonly string[]) {
      const remaining = new Set(names);
      graph = rewrite(graph, field, info => {
        const name = fieldText(info, 1);
        if (!remaining.delete(name)) throw error();
        return [batchInfo(info, /^[hc](_in|_out)?$/.test(name) ? 1 : 0, true)];
      });
      if (remaining.size) throw error();
    }
    patch(11, inputs);
    patch(12, outputs);
    return [graph];
  });
  if (graphs !== 1) throw error();
  return updated.buffer as ArrayBuffer;
}
