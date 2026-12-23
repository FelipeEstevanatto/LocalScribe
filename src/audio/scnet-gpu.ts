import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { OrtModule } from '../app/ort-runtime.ts';
import { gpuSpectralPass } from './music-gpu-fft.ts';
import { splitScnet } from './scnet-graph.ts';

// Each lane computes all four gates of one neuron for four sequences.
// Both directions advance in parallel. A dispatch boundary synchronizes
// the hidden state between successive time steps.
function shader(h: number, batch: number, steps: number) {
  return `
const H = ${h}u;
const B = ${batch}u;
const T = ${steps}u;
@group(0) @binding(0) var<storage, read> x: array<vec4f>;
@group(0) @binding(1) var<storage, read> w: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> y: array<f32>;
@group(0) @binding(3) var<storage, read_write> cell: array<f32>;
@group(1) @binding(0) var<uniform> stepIndex: u32;
@compute @workgroup_size(32,4)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let neuron = id.x;
  let b = id.y * 4u;
  if (b>=B) { return; }
  let d = id.z;
  let t = select(stepIndex,T-1u-stepIndex,d==1u);
  let prev = select(t-1u,t+1u,d==1u);
  let offset = d*(2u*H+1u)*H+neuron;
  var g0 = w[offset];
  var g1 = g0;
  var g2 = g0;
  var g3 = g0;
  let rows = min(vec4u(b)+vec4u(0,1,2,3),vec4u(B-1u))*H;
  for(var k=0u;k<H;k+=4u) {
    let a = offset+(1u+k)*H;
    let m = mat4x4f(w[a],w[a+H],w[a+2u*H],w[a+3u*H]);
    let i = vec4u((t*B*H+k)/4u)+rows/4u;
    g0 += m*x[i.x];
    g1 += m*x[i.y];
    g2 += m*x[i.z];
    g3 += m*x[i.w];
  }
  if(stepIndex!=0u) {
    for(var k=0u;k<H;k++) {
      let a = w[offset+(1u+H+k)*H];
      let i = vec4u((prev*2u+d)*B*H+k)+rows;
      g0 += a*y[i.x];
      g1 += a*y[i.y];
      g2 += a*y[i.z];
      g3 += a*y[i.w];
    }
  }
  let gates = mat4x4f(g0,g1,g2,g3);
  for(var j=0u;j<4u;j++) {
    if (b+j>=B) { break; }
    let i = (d*B+b+j)*H+neuron;
    let g = gates[j];
    let s = vec3f(1)/(vec3f(1)+exp(-g.xyz));
    let c = s.z*cell[i]+s.x*tanh(g.w);
    cell[i] = c;
    y[t*2u*B*H+i] = s.y*tanh(c);
  }
}`;
}

function pack(graph: ReturnType<typeof splitScnet>, index: number, h: number) {
  const data = new Float32Array(2 * (2 * h + 1) * h * 4);
  const view = (name: string) => {
    const bytes = graph.raw(name);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  };
  const bias = view(graph.layers[index].bias);
  const prefix = 'model.separation_net.dp_modules.' + (index >> 1) + '.lstm_layers.' + (index % 2);
  for (let d = 0; d < 2; d++) {
    const weights = ['ih', 'hh'].map((kind) =>
      view(prefix + '.weight_' + kind + '_l0' + (d ? '_reverse' : '') + '_fp16'),
    );
    for (let gate = 0; gate < 4; gate++) {
      // PyTorch stores IFGO. ONNX biases already use IOFG.
      const row = [0, 3, 1, 2][gate] * h;
      for (let j = 0; j < h; j++) {
        const base = (d * (2 * h + 1) * h + j) * 4 + gate;
        const b = ((d * 8 + gate) * h + j) * 4;
        data[base] = bias.getFloat32(b, true) + bias.getFloat32(b + 16 * h, true);
        for (let side = 0; side < 2; side++) {
          const source = weights[side] as DataView & { getFloat16(i: number, le: boolean): number };
          for (let k = 0; k < h; k++)
            data[base + (1 + side * h + k) * h * 4] = source.getFloat16(((row + j) * h + k) * 2, true);
        }
      }
    }
  }
  return data;
}

export async function scnetGpu(ort: OrtModule, bytes: Uint8Array) {
  const graph = splitScnet(bytes);
  const sessions: InferenceSession[] = [];
  const buffers: GPUBuffer[] = [];
  async function release() {
    for (const b of buffers) b.destroy();
    for (const session of sessions) await session.release();
  }
  try {
    let gpuFft = false;
    for (const stage of graph.stages) {
      if (sessions.length === 12) {
        gpuFft = (await ort.env.webgpu.device).limits.maxComputeWorkgroupStorageSize >= 32768;
        if (gpuFft) stage.gpu = stage.outputs;
      }
      sessions.push(
        await ort.InferenceSession.create(graph.encode(stage), {
          executionProviders: ['webgpu'],
          preferredOutputLocation: Object.fromEntries(
            [...stage.outputs].map((x) => [x, stage.gpu.has(x) ? 'gpu-buffer' : 'cpu']),
          ),
        }),
      );
    }
    const device = await ort.env.webgpu.device;
    function allocate(
      size: number,
      usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    ) {
      const buffer = device.createBuffer({ size, usage });
      buffers.push(buffer);
      return buffer;
    }
    // The worker runs sections serially, so the recurrent state, output
    // and transform buffers can be reused across all layers and passes.
    const uniform = allocate(476 * 256, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(
      uniform,
      0,
      Uint32Array.from({ length: 476 * 64 }, (_, i) => i >> 6),
    );
    const layout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true },
        },
      ],
    });
    const stepsGroup = device.createBindGroup({
      layout,
      entries: [{ binding: 0, resource: { buffer: uniform, size: 16 } }],
    });
    const dataLayout = device.createBindGroupLayout({
      entries: [0, 1, 2, 3].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: binding < 2 ? 'read-only-storage' : 'storage' },
      })),
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [dataLayout, layout] });
    const cell = allocate(2 * 476 * 128 * 4);
    const result = allocate(2 * 239 * 57 * 256 * 4);
    // Alternate frequency and time axes. The frequency-domain representation
    // has 239 time bins and twice the hidden width of the time-domain one.
    const configs = await Promise.all(
      [
        [57, 476, 128],
        [476, 57, 128],
        [57, 239, 256],
        [239, 57, 256],
      ].map(async ([steps, batch, h]) => {
        const module = device.createShaderModule({ code: shader(h, batch, steps) });
        const pipeline = await device.createComputePipelineAsync({
          label: 'SCNet LSTM',
          layout: pipelineLayout,
          compute: { module, entryPoint: 'main' },
        });
        return { steps, batch, h, pipeline };
      }),
    );
    const matrices = graph.layers.map((_, i) => {
      const data = pack(graph, i, configs[i % 4].h);
      const buffer = allocate(data.byteLength);
      device.queue.writeBuffer(buffer, 0, data);
      return buffer;
    });
    async function run(feeds: Record<string, Tensor>) {
      const values = new Map(Object.entries(feeds));
      try {
        for (const [i, session] of sessions.entries()) {
          const inputs = Object.fromEntries(session.inputNames.map((x) => [x, values.get(x)!]));
          const outputs = await session.run(inputs);
          for (const [name, value] of Object.entries(inputs)) {
            if (!feeds[name] && !sessions.slice(i + 1).some((s) => s.inputNames.includes(name))) {
              value.dispose();
              values.delete(name);
            }
          }
          const layer = graph.layers[i];
          if (!layer) return outputs;
          for (const [key, value] of Object.entries(outputs)) values.set(key, value);
          const { steps, batch, h, pipeline } = configs[i % 4];
          const input = values.get(layer.input)!;
          if (
            input.dims.length !== 3 ||
            input.dims[0] !== steps ||
            input.dims[1] !== batch ||
            input.dims[2] !== h
          ) {
            throw Error('Unexpected SCNet recurrent input');
          }
          const bind = device.createBindGroup({
            layout: dataLayout,
            entries: [input.gpuBuffer, matrices[i], result, cell].map((buffer, binding) => ({
              binding,
              resource: { buffer },
            })),
          });
          const encoder = device.createCommandEncoder();
          encoder.clearBuffer(cell);
          const pass = encoder.beginComputePass();
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bind);
          for (let t = 0; t < steps; t++) {
            pass.setBindGroup(1, stepsGroup, [t * 256]);
            pass.dispatchWorkgroups(h / 32, Math.ceil(batch / 16), 2);
          }
          pass.end();
          device.queue.submit([encoder.finish()]);
          input.dispose();
          values.delete(layer.input);
          values.set(
            layer.output,
            ort.Tensor.fromGpuBuffer(result, { dataType: 'float32', dims: [steps, 2, batch, h] }),
          );
        }
        throw Error('Missing SCNet decoder');
      } finally {
        for (const [key, value] of values) if (!feeds[key]) value.dispose();
      }
    }
    device.pushErrorScope('out-of-memory');
    let runPcm;
    try {
      runPcm = gpuFft ? await gpuSpectralPass('scnet', device, ort, allocate, run) : undefined;
    } finally {
      const allocationError = await device.popErrorScope();
      if (allocationError) throw Error(allocationError.message);
    }
    return {
      runPcm,
      inputNames: sessions[0].inputNames,
      outputNames: sessions[12].outputNames,
      run,
      release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}
