import type { Tensor } from 'onnxruntime-web';
import type { OrtModule } from './ort-runtime';

// One workgroup per channel and frame. The shared 4096-point transform
// requires 32 KiB. Smaller devices keep the existing CPU spectral pass.
const fft = `
@group(0) @binding(0) var<storage,read> table: array<vec4f>;
var<workgroup> z: array<vec2f,4096>;
fn transform(lane: u32) {
  for(var halfSize=1u; halfSize<4096u; halfSize*=2u) {
    workgroupBarrier();
    for(var i=lane;i<2048u;i+=256u) {
      let k = i % halfSize;
      let a = i*2u-k;
      let b = a+halfSize;
      let w = table[k*(2048u/halfSize)].xy;
      let v = z[b];
      let p = vec2f(w.x*v.x-w.y*v.y, w.x*v.y+w.y*v.x);
      let u = z[a];
      z[a] = u+p;
      z[b] = u-p;
    }
  }
  workgroupBarrier();
}
`;

const forward =
  fft +
  `
@group(0) @binding(1) var<storage,read> pcm: array<vec2f>;
@group(0) @binding(2) var<storage,read_write> re: array<f32>;
@group(0) @binding(3) var<storage,read_write> im: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) id: vec3u,@builtin(local_invocation_index) lane: u32) {
  for(var i=lane;i<4096u;i+=256u) {
    let t = u32(abs(i32(id.x*1024u+i)-2048));
    let j = min(t,972798u-t);
    var sample = 0.0;
    if (j<485100u) { sample = pcm[j][id.y]; }
    z[reverseBits(i)>>20u] = vec2f(sample*table[i].z,0.0);
  }
  transform(lane);
  for(var k=lane;k<=2048u;k+=256u) {
    let offset = (id.y*2049u+k)*476u+id.x;
    re[offset] = z[k].x/64.0;
    im[offset] = z[k].y/64.0;
  }
}`;

const inverse =
  fft +
  `
@group(0) @binding(1) var<storage,read> re: array<f32>;
@group(0) @binding(2) var<storage,read> im: array<f32>;
@group(0) @binding(3) var<storage,read_write> frames: array<f32>;
@group(0) @binding(4) var<storage,read> picks: array<u32>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) id: vec3u,@builtin(local_invocation_index) lane: u32) {
  let channel = picks[id.y/2u]*2u+id.y%2u;
  for(var i=lane;i<4096u;i+=256u) {
    let k = min(i,4096u-i);
    let offset = (channel*2049u+k)*476u+id.x;
    z[reverseBits(i)>>20u] = vec2f(re[offset],select(im[offset],-im[offset],i<=2048u));
  }
  transform(lane);
  for(var i=lane;i<4096u;i+=256u) {
    frames[(id.y*476u+id.x)*4096u+i] = z[i].x*table[i].z;
  }
}`;

const overlap = `
@group(0) @binding(0) var<storage,read> table: array<vec4f>;
@group(0) @binding(1) var<storage,read> frames: array<f32>;
@group(0) @binding(2) var<storage,read_write> pcm: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if(id.x>=485100u) {return;}
  var sum = 0.0;
  var gain = 0.0;
  let t = id.x+2048u;
  for(var f=max(3u,t/1024u)-3u;f<=min(475u,t/1024u);f++) {
    let i = t-f*1024u;
    sum += frames[(id.y*476u+f)*4096u+i];
    gain += table[i].w;
  }
  pcm[(id.y/2u*485100u+id.x)*2u+id.y%2u] = sum/(64.0*gain);
}`;

export async function scnetFft(
  device: GPUDevice,
  ort: OrtModule,
  allocate: (size: number, usage?: number) => GPUBuffer,
  run: (feeds: Record<string, Tensor>) => Promise<Record<string, Tensor>>,
) {
  const [analysis, synthesis, combine] = await Promise.all(
    [forward, inverse, overlap].map((code, i) =>
      device.createComputePipelineAsync({
        label: 'SCNet ' + ['FFT', 'inverse FFT', 'overlap'][i],
        layout: 'auto',
        compute: { module: device.createShaderModule({ code }), entryPoint: 'main' },
      }),
    ),
  );
  const table = allocate(4096 * 16);
  const data = new Float32Array(4096 * 4);
  for (let i = 0; i < 4096; i++) {
    const phase = (-2 * Math.PI * i) / 4096;
    const w = 0.5 - 0.5 * Math.cos(phase);
    data.set([Math.cos(phase), Math.sin(phase), w, w * w], 4 * i);
  }
  device.queue.writeBuffer(table, 0, data);
  const pcm = allocate(485100 * 8);
  const re = allocate(2 * 2049 * 476 * 4),
    im = allocate(re.size);
  const indices = allocate(16);
  const frames = allocate(8 * 476 * 4096 * 4);
  const output = allocate(4 * pcm.size);
  const read = allocate(output.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  function dispatch(
    encoder: GPUCommandEncoder,
    pipeline: GPUComputePipeline,
    buffers: GPUBuffer[],
    x: number,
    y: number,
  ) {
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
      }),
    );
    pass.dispatchWorkgroups(x, y);
    pass.end();
  }
  return async (samples: Float32Array, base: number, picks: number[]) => {
    const begin = device.createCommandEncoder();
    begin.clearBuffer(pcm);
    device.queue.submit([begin.finish()]);
    const offset = Math.max(0, -base);
    const valid = Math.min(485100, samples.length / 2 - base);
    device.queue.writeBuffer(
      pcm,
      offset * 8,
      samples.buffer as ArrayBuffer,
      samples.byteOffset + (base + offset) * 8,
      (valid - offset) * 8,
    );
    device.queue.writeBuffer(indices, 0, new Uint32Array(picks));
    const encode = device.createCommandEncoder();
    dispatch(encode, analysis, [table, pcm, re, im], 476, 2);
    device.queue.submit([encode.finish()]);
    const tensor = (b: GPUBuffer) =>
      ort.Tensor.fromGpuBuffer(b, { dataType: 'float32', dims: [1, 2, 2049, 476] });
    const feeds = { spec_real: tensor(re), spec_imag: tensor(im) };
    let result: Record<string, Tensor> = {};
    try {
      result = await run(feeds);
      const decode = device.createCommandEncoder();
      dispatch(
        decode,
        synthesis,
        [table, result.out_spec_real.gpuBuffer, result.out_spec_imag.gpuBuffer, frames, indices],
        476,
        picks.length * 2,
      );
      dispatch(decode, combine, [table, frames, output], Math.ceil(485100 / 256), picks.length * 2);
      const size = picks.length * pcm.size;
      decode.copyBufferToBuffer(output, 0, read, 0, size);
      device.queue.submit([decode.finish()]);
      await read.mapAsync(GPUMapMode.READ, 0, size);
      try {
        return new Float32Array(read.getMappedRange(0, size).slice(0));
      } finally {
        read.unmap();
      }
    } finally {
      for (const tensor of [...Object.values(feeds), ...Object.values(result)]) tensor.dispose();
    }
  };
}
