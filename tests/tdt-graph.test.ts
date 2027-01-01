import { expect, test } from 'bun:test';
import { Writer } from 'protobufjs/minimal';
import { tdtBatchGraph } from '../src/asr/tdt-graph.ts';

// Minimal ModelProto with a sentinel initializer. Build the expected output
// independently so the comparison covers every byte outside the batch axes.
function model(kind: 'mini' | 'phonon' | 'joint', batch: number | string) {
  const graph = Writer.create().uint32(42).bytes(Uint8Array.of(1, 2, 3));
  function info(field: number, name: string, ...dims: (number | string)[]) {
    const shape = Writer.create();
    for (const d of dims) {
      const dim = typeof d === 'string' ? Writer.create().uint32(18).string(d) : Writer.create().uint32(8).int64(d);
      shape.uint32(10).bytes(dim.finish());
    }
    const tensor = Writer.create().uint32(8).uint32(1).uint32(18).bytes(shape.finish());
    const type = Writer.create().uint32(10).bytes(tensor.finish());
    graph.uint32(field * 8 + 2).bytes(Writer.create().uint32(10).string(name).uint32(18).bytes(type.finish()).finish());
  }
  if (kind === 'joint') {
    info(11, 'encoder_frame', batch, 1024);
    info(11, 'decoder_out', batch, 640);
  } else {
    if (kind === 'phonon') info(11, 'encoded', batch, 640);
    info(11, 'token', batch, ...(kind === 'mini' ? [1] : []));
    for (const name of ['h', 'c']) {
      info(11, kind === 'mini' ? name + '_in' : name, 2, batch, 640);
      info(12, name + '_out', 2, batch, 640);
    }
  }
  if (kind === 'mini') info(12, 'decoder_out', batch, 640);
  else info(12, 'logits', batch, 8198);
  return Uint8Array.from(Writer.create().uint32(58).bytes(graph.finish()).finish()).buffer;
}

for (const kind of ['mini', 'joint', 'phonon'] as const) {
  test(kind + ' only changes the fixed batch dimensions and rejects other layouts', () => {
    const bytes = model(kind, 1);
    expect(new Uint8Array(tdtBatchGraph(bytes, kind))).toEqual(new Uint8Array(model(kind, 'batch')));
    expect(bytes).toEqual(model(kind, 1));
    expect(() => tdtBatchGraph(model(kind, 2), kind)).toThrow('fixed batch');
    expect(() => tdtBatchGraph(bytes, kind === 'mini' ? 'phonon' : 'mini')).toThrow('layout');
  });
}
