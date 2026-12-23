import type { WoofDecoder } from './woof.ts';

// Keep the autoregressive state and seeded noise on the CPU. Only the
// feed-forward SEANet stack runs here, in FP32, with one readback per range.
type Op = WoofDecoder['ops'][number];
type Conv = Extract<Op, { kind: 'conv' | 'convt' }>;
const framesPerRange = 128;

// Each invocation updates four adjacent output channels. For upsampling,
// combine the two overlapping windows directly instead of materializing
// a second, twice-as-large intermediate signal.
function convolution(op: Conv, residual: boolean) {
  const up = op.kind === 'convt';
  const stride = up ? op.stride : 1;
  const { cin, cout, k } = op;
  const lanes = cout === 1 ? 1 : 4;
  if (cout % lanes || (up && k !== 2 * stride)) throw Error('Unsupported Woof convolution');
  const type = lanes === 1 ? 'f32' : 'vec4f';
  return `
    @group(0) @binding(0) var<storage, read> x: array<f32>;
    @group(0) @binding(1) var<storage, read_write> y: array<${type}>;
    @group(0) @binding(2) var<storage, read> w: array<${type}>;
    @group(0) @binding(3) var<storage, read> bias: array<${type}>;
    ${residual ? '@group(0) @binding(4) var<storage, read> skip: array<vec4f>;' : ''}
    const C = ${cout / lanes}u;
    const N = ${cin}u;
    @compute @workgroup_size(64)
    fn main(@builtin(global_invocation_id) gid: vec3u) {
      let i = gid.x;
      if (i >= arrayLength(&y)) { return; }
      let c = i % C;
      let t = i / C;
      var sum = bias[c];
      ${up ? `
        let frame = t / ${stride}u;
        let col = (t % ${stride}u) * C + c;
        var a = vec4f(0);
        var b = vec4f(0);
        for (var j = 0u; j < N; j++) {
          let weight = j * ${k}u * C + col;
          a += x[frame * N + j] * w[weight];
          if (frame > 0u) { b += x[(frame-1u)*N+j] * w[weight+${stride}u*C]; }
        }
        sum += a + b;` : `
        for (var tap = 0u; tap < ${k}u; tap++) {
          if (t + tap < ${k-1}u) { continue; }
          let off = (t + tap - ${k-1}u) * N;
          for (var j = 0u; j < N; j++) {
            sum += x[off+j] * w[(tap*N+j)*C+c];
          }
        }`}
      y[i] = sum${residual ? ' + skip[i]' : ''};
    }`;
}

const elu = `
  @group(0) @binding(0) var<storage, read> x: array<vec4f>;
  @group(0) @binding(1) var<storage, read_write> y: array<vec4f>;
  @compute @workgroup_size(64)
  fn main(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= arrayLength(&y)) { return; }
    let a = x[gid.x];
    y[gid.x] = select(a, exp(a) - 1.0, a < vec4f(0));
  }`;

interface Stage {
  pipeline: GPUComputePipeline;
  weights: GPUBuffer[];
  width: number;
  lanes: number;
  save: boolean;
  add: boolean;
}

export class WoofGpuDecoder {
  private stages: Stage[] = [];
  private buffers: GPUBuffer[] = [];
  private readback!: GPUBuffer;
  private lost = false;

  private constructor(readonly device: GPUDevice, private decoder: WoofDecoder) {
    void device.lost.then(() => { this.lost = true; });
  }

  static async create(decoder: WoofDecoder) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw Error('WebGPU unavailable');
    const device = await adapter.requestDevice();
    const gpu = new WoofGpuDecoder(device, decoder);
    try {
      await gpu.prepare();
      return gpu;
    } catch (error) {
      device.destroy();
      throw error;
    }
  }

  private async prepare() {
    const d = this.device;
    d.pushErrorScope('validation');
    d.pushErrorScope('out-of-memory');
    const pipelines = new Map<string, Promise<GPUComputePipeline>>();
    const pipeline = (code: string) => {
      if (!pipelines.has(code)) pipelines.set(code, d.createComputePipelineAsync({
        layout: 'auto', compute: { module: d.createShaderModule({ code }), entryPoint: 'main' },
      }));
      return pipelines.get(code)!;
    };
    const upload = (arrays: Float32Array[]) => {
      const size = arrays.reduce((s, a) => s + a.byteLength, 0);
      const buffer = d.createBuffer({ size, usage: GPUBufferUsage.STORAGE, mappedAtCreation: true });
      const view = new Float32Array(buffer.getMappedRange());
      let offset = 0;
      for (const a of arrays) { view.set(a, offset); offset += a.length; }
      buffer.unmap();
      return buffer;
    };
    let factor = 1, width = this.decoder.D;
    const stages: Promise<Stage>[] = [];
    const activate = (save = false) => {
      const size = width;
      stages.push(pipeline(elu).then(p => ({ pipeline: p, weights: [], lanes: 4, width: size, save, add: false })));
    };
    const conv = (op: Conv, add = false) => {
      if (op.kind === 'convt') factor *= op.stride;
      const size = width = factor * op.cout;
      const weights = [upload(op.kind === 'conv' ? op.taps : [op.m]), upload([op.b])];
      stages.push(pipeline(convolution(op, add)).then(p => ({ pipeline: p, weights, lanes: op.cout === 1 ? 1 : 4, width: size, save: false, add })));
    };
    for (const op of this.decoder.ops) {
      if (op.kind === 'elu') activate();
      else if (op.kind === 'res') { activate(true); conv(op.a); activate(); conv(op.b, true); }
      else conv(op);
    }
    this.stages = await Promise.all(stages);
    const size = 4 * (framesPerRange + this.decoder.seanetContext) * Math.max(...this.stages.map(s => s.width));
    // Two alternating work buffers plus one saved residual.
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    this.buffers = Array.from({length: 3}, () => d.createBuffer({ size, usage }));
    this.readback = d.createBuffer({size: framesPerRange * factor * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
    const oom = await d.popErrorScope();
    const validation = await d.popErrorScope();
    if (oom || validation) throw Error((oom ?? validation)!.message);
  }

  async decode(hidden: Float32Array | GPUBuffer, frames: number) {
    const { D, seanetContext, samplesPerFrame } = this.decoder;
    const result = new Float32Array(frames * samplesPerFrame);
    const d = this.device;
    for (let start = 0; start < frames; start += framesPerRange) {
      if (this.lost) throw Error('Woof GPU device lost');
      const from = Math.max(start - seanetContext, 0);
      const end = Math.min(start + framesPerRange, frames);
      let x = this.buffers[0];
      let skip: GPUBuffer | undefined;
      d.pushErrorScope('validation');
      const encoder = d.createCommandEncoder();
      const offset = from * D * 4;
      const length = (end - from) * D * 4;
      if (hidden instanceof Float32Array) {
        d.queue.writeBuffer(x, 0, hidden.buffer as ArrayBuffer, hidden.byteOffset + offset, length);
      } else {
        encoder.copyBufferToBuffer(hidden, offset, x, 0, length);
      }
      const pass = encoder.beginComputePass();
      for (const stage of this.stages) {
        if (stage.save) skip = x;
        const y = this.buffers.find(b => b !== x && b !== skip)!;
        const size = (end - from) * stage.width * 4;
        const bindings = [x, y, ...stage.weights];
        if (stage.add) bindings.push(skip!);
        pass.setPipeline(stage.pipeline);
        pass.setBindGroup(0, d.createBindGroup({
          layout: stage.pipeline.getBindGroupLayout(0),
          entries: bindings.map((buffer, binding) => ({binding, resource: {buffer, size: binding === 1 ? size : undefined}})),
        }));
        pass.dispatchWorkgroups(Math.ceil(size / (Float32Array.BYTES_PER_ELEMENT * 64 * stage.lanes)));
        if (stage.add) skip = undefined;
        x = y;
      }
      pass.end();
      const bytes = (end - start) * samplesPerFrame * 4;
      encoder.copyBufferToBuffer(x, (start - from) * samplesPerFrame * 4, this.readback, 0, bytes);
      d.queue.submit([encoder.finish()]);
      const error = await d.popErrorScope();
      if (error) throw Error(error.message);
      await this.readback.mapAsync(GPUMapMode.READ, 0, bytes);
      try {
        result.set(new Float32Array(this.readback.getMappedRange(0, bytes)), start * samplesPerFrame);
      } finally { this.readback.unmap(); }
    }
    if (this.lost || !result.every(Number.isFinite)) throw Error('Invalid Woof GPU output');
    return result;
  }

  dispose() { this.device.destroy(); }
}
