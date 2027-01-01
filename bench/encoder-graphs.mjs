// Build a disposable dynamic-batch variant of the pinned Phonon encoder.
// Keep the local schema out of the app bundle.
import { onnx } from '../node_modules/onnxruntime-web/lib/onnxjs/ort-schema/protobuf/onnx.js';

function node(opType, input, output, attrs = {}) {
  return { opType, input, output: [output], attribute: Object.entries(attrs).map(([name, i]) => ({ name, i, type: 2 })) };
}

function phonon(g) {
  // Phonon has no length input. Padding has to be hidden at every operation
  // that mixes frames, including the two intermediate subsampling boundaries.
  for (const [name, dims] of [
    ['mask2', ['batch', 1, 'half', 1]], ['mask4', ['batch', 1, 'quarter', 1]],
    ['conv_mask', ['batch', 1, 'steps']], ['attention_bias', ['batch', 1, 1, 'steps']],
  ]) {
    const dim = dims.map(d => typeof d === 'string' ? { dimParam: d } : { dimValue: d });
    g.input.push({ name, type: { tensorType: { elemType: 1, shape: { dim } } } });
  }
  let relu = 0, conv = 0, attention = 0;
  g.node = g.node.flatMap(n => {
    if (n.opType === 'Relu' && ++relu <= 2) {
      const out = n.output[0];
      n.output[0] += '_raw';
      return [n, node('Mul', [n.output[0], relu === 1 ? 'mask2' : 'mask4'], out)];
    }
    const attn = n.opType === 'Softmax';
    if (attn || (n.opType === 'Conv' && n.output[0].includes('depthwise_conv'))) {
      const output = attn ? 'scores_' + attention++ : 'masked_' + conv++;
      const mask = node(attn ? 'Add' : 'Mul', [n.input[0], attn ? 'attention_bias' : 'conv_mask'], output);
      n.input[0] = output;
      return [mask, n];
    }
    return [n];
  });
  if (relu !== 3 || attention !== 24 || conv !== 24) throw Error('Unexpected Phonon encoder');
}

export async function phononEncoderGraph(path) {
  const model = onnx.ModelProto.decode(await Bun.file(path).bytes());
  const g = model.graph;
  for (const info of [...g.input, ...g.output]) {
    info.type.tensorType.shape.dim[0] = { dimParam: 'batch' };
  }
  phonon(g);
  return onnx.ModelProto.encode(model).finish();
}
