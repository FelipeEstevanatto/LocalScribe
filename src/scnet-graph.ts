import { Reader, Writer } from 'protobufjs/minimal';

// Keep the original serialized ONNX nodes. Only cut at the twelve LSTMs
// in the pinned SCNet Small export. Batch size is one stereo section.
function* fields(data: Uint8Array, id: number) {
  const reader = Reader.create(data);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag === 8 * id + 2) yield reader.bytes();
    else reader.skipType(tag & 7);
  }
}

const decoder = new TextDecoder();
const names = (data: Uint8Array, id: number) => Array.from(fields(data, id), (b) => decoder.decode(b));
const first = (data: Uint8Array, id: number) => fields(data, id).next().value!;
const stage = () => ({
  nodes: [] as Uint8Array[],
  inputs: new Set<string>(),
  outputs: new Set<string>(),
  constants: new Set<string>(),
  gpu: new Set<string>(),
});

export function splitScnet(model: Uint8Array) {
  const graph = first(model, 7);
  if (!graph) throw Error('Missing SCNet graph');
  const tensors = new Map(Array.from(fields(graph, 5), (t) => [names(t, 8)[0], t]));
  const info = new Map(
    [11, 12, 13].flatMap((i) => Array.from(fields(graph, i), (v) => [names(v, 1)[0], v] as const)),
  );
  const stages = Array.from({ length: 13 }, stage);
  const owner = new Map<string, number>();
  for (const x of fields(graph, 11)) {
    const key = names(x, 1)[0];
    owner.set(key, 0);
    stages[0].inputs.add(key);
  }
  const layers: { input: string; output: string; bias: string }[] = [];
  const nodes = Array.from(fields(graph, 1), (bytes) => {
    const inputs = names(bytes, 1).filter(Boolean),
      outputs = names(bytes, 2);
    const lstm = names(bytes, 4)[0] === 'LSTM';
    const index = lstm ? layers.length + 1 : Math.max(-1, ...inputs.map((x) => owner.get(x) ?? -1));
    for (const key of outputs) owner.set(key, index);
    if (lstm) {
      if (layers.length >= 12 || owner.get(inputs[0]) !== index - 1)
        throw Error('Unexpected SCNet recurrence');
      layers.push({ input: inputs[0], output: outputs[0], bias: inputs[3] });
      stages[index - 1].outputs.add(inputs[0]);
      stages[index - 1].gpu.add(inputs[0]);
      stages[index].inputs.add(outputs[0]);
    }
    return { inputs, outputs, bytes, lstm };
  });
  if (layers.length !== 12) throw Error('Unsupported SCNet graph');
  for (const x of fields(graph, 12)) stages[12].outputs.add(names(x, 1)[0]);

  // Walk backwards to keep only reachable nodes. Constant-only chains
  // belong to each consumer so ORT can fold them during initialization.
  const needed = stages.map((s) => new Set(s.outputs));
  for (const node of nodes.reverse()) {
    if (node.lstm) continue;
    for (const [i, s] of stages.entries()) {
      if (!node.outputs.some((x) => needed[i].has(x))) continue;
      s.nodes.push(node.bytes);
      for (const x of node.inputs) {
        const producer = owner.get(x) ?? -1;
        if (tensors.has(x)) s.constants.add(x);
        else if (producer >= 0 && producer !== i) {
          stages[producer].outputs.add(x);
          needed[producer].add(x);
          s.inputs.add(x);
          // ValueInfo.type.tensor_type.elem_type. Leave int64 shape data on the CPU.
          const type = Reader.create(first(first(info.get(x)!, 2), 1));
          if (type.uint32() !== 8) throw Error('Unexpected SCNet tensor type');
          if (type.uint32() === 1) stages[producer].gpu.add(x);
        } else needed[i].add(x);
      }
    }
  }
  function encode(s: ReturnType<typeof stage>) {
    const w = Writer.create();
    for (const node of s.nodes.slice().reverse()) w.uint32(10).bytes(node);
    w.uint32(18).string('scnet');
    for (const key of s.constants) w.uint32(42).bytes(tensors.get(key)!);
    for (const key of s.inputs) w.uint32(90).bytes(info.get(key)!);
    for (const key of s.outputs) w.uint32(98).bytes(info.get(key)!);
    return Writer.create()
      .uint32(8)
      .uint32(9)
      .uint32(58)
      .bytes(w.finish())
      .uint32(66)
      .bytes(first(model, 8))
      .finish();
  }
  return { stages, layers, encode, raw: (key: string) => first(tensors.get(key)!, 9) };
}
