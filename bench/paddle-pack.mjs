// Convert the pinned FP16 export. Keep the original graph for Q8 storage.
import { onnx } from '../node_modules/onnxruntime-web/lib/onnxjs/ort-schema/protobuf/onnx.js';
import { PADDLEOCR_VL_GRAPH_BYTES } from '../src/ocr/paddleocr-vl-storage.ts';
const root = process.env.PADDLE_DIR || 'temp/perf/paddleocr-vl';
for (const [name, [graphSize, size]] of Object.entries(PADDLEOCR_VL_GRAPH_BYTES)) {
  const stem = name + '_fp16.onnx';
  const read = (f) => Bun.file(root + '/assets/' + f);
  if (read(stem).size !== graphSize || read(stem + '_data').size !== size)
    throw Error('Missing pinned weights: ' + stem);
  const raw = await read(stem + '_data').bytes();
  const weights = new Float16Array(raw.buffer, raw.byteOffset, size / 2);
  const count = Math.ceil(weights.length / 64);
  const packed = new Int8Array(weights.length + 2 * count);
  const scales = new Float16Array(packed.buffer, 0, count);
  for (let i = 0; i < weights.length; i += 64) {
    let peak = 0;
    const end = Math.min(weights.length, i + 64);
    for (let j = i; j < end; j++) peak = Math.max(peak, Math.abs(weights[j]));
    scales[i / 64] = peak / 127;
    const inv = 1 / (scales[i / 64] || 1);
    for (let j = i; j < end; j++)
      packed[2 * count + j] = Math.max(-127, Math.min(127, Math.round(weights[j] * inv)));
  }
  console.log(name, 'Q8', await Bun.write(root + '/q8/' + stem + '_data', packed));
  if (name !== 'decoder') continue;
  const model = onnx.ModelProto.decode(await read(stem).bytes());
  const g = model.graph;
  const chunks = [],
    initializers = [],
    drop = new Set();
  let offset = 0;
  function add(name, dataType, dims, bytes) {
    const externalData = Object.entries({ location: stem + '_data', offset, length: bytes.byteLength }).map(
      ([key, v]) => ({ key, value: String(v) }),
    );
    initializers.push({ name, dataType, dims, dataLocation: 1, externalData });
    offset += bytes.byteLength;
    chunks.push(bytes);
  }
  for (const t of g.initializer) {
    if (!t.externalData.length) {
      initializers.push(t);
      continue;
    }
    const meta = Object.fromEntries(t.externalData.map((e) => [e.key, e.value]));
    const start = Number(meta.offset);
    const [n, k] = t.dims.map(Number);
    if (!k) {
      add(t.name, 10, [n], raw.subarray(start, start + Number(meta.length)));
      continue;
    }
    const trans = g.node.find((m) => m.opType === 'Transpose' && m.input[0] === t.name);
    const users = g.node.filter((m) => m.input.includes(trans.output[0]));
    const [mm] = users;
    if (k % 32 || users.length !== 1 || mm.opType !== 'MatMul' || mm.input[1] !== trans.output[0])
      throw Error(t.name);
    drop.add(trans);
    const q = new Uint8Array((n * k) / 2),
      s = new Float16Array((n * k) / 32);
    for (let i = 0; i < n * k; i += 32) {
      const p = start / 2 + i;
      let maxi = 0;
      for (let j = p; j < p + 32; j++) if (Math.abs(weights[j]) > Math.abs(maxi)) maxi = weights[j];
      s[i / 32] = -maxi / 8;
      const inv = 1 / (s[i / 32] || 1);
      for (let j = 0; j < 32; j += 2) {
        const a = Math.min(15, Math.round(weights[p + j] * inv) + 8);
        const b = Math.min(15, Math.round(weights[p + j + 1] * inv) + 8);
        q[(i + j) / 2] = a | (b << 4);
      }
    }
    add(t.name, 2, [n, k / 32, 16], q);
    add(t.name + '_scales', 10, [s.length], s);
    Object.assign(mm, {
      opType: 'MatMulNBits',
      domain: 'com.microsoft',
      input: [mm.input[0], t.name, t.name + '_scales'],
      attribute: Object.entries({ K: k, N: n, bits: 4, block_size: 32 }).map(([name, i]) => ({
        name,
        type: 2,
        i,
      })),
    });
  }
  g.initializer = initializers;
  g.node = g.node.filter((n) => !drop.has(n));
  if (!model.opsetImport.some((o) => o.domain === 'com.microsoft'))
    model.opsetImport.push({ domain: 'com.microsoft', version: 1 });
  await Bun.write(root + '/q4/' + stem, onnx.ModelProto.encode(model).finish());
  console.log('Q4', await Bun.write(root + '/q4/' + stem + '_data', new Blob(chunks)));
}
