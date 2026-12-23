import type { Tensor } from 'onnxruntime-web';
import type { OrtModule } from '../app/ort-runtime.ts';

import { mdxShaders } from './mdx-fft.ts';
import { formats } from './music-spectral.ts';

// One workgroup per channel and frame. Keep the model's centering,
// reflection, FFT normalization and Hann window identical to the CPU path.
function shaders(id: keyof typeof formats) {
  const { n, hop, length, frames, bins } = formats[id];
  const half = n / 2;
  const shift = 32 - Math.log2(n);
  const tail = Math.ceil(n / hop) - 1;
  const scale = id === 'scnet' ? 64 : 1;
  const edge = (frames - 1) * hop;
  const fft = `
@group(0) @binding(0) var<storage,read> table: array<vec4f>;
var<workgroup> z: array<vec2f,${n}>;
fn transform(lane: u32) {
  for(var halfSize=1u; halfSize<${n}u; halfSize*=2u) {
    workgroupBarrier();
    for(var i=lane;i<${half}u;i+=256u) {
      let k = i % halfSize;
      let a = i*2u-k;
      let b = a+halfSize;
      let w = table[k*(${half}u/halfSize)].xy;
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
  for(var i=lane;i<${n}u;i+=256u) {
    let t = u32(abs(i32(id.x*${hop}u+i)-${half}));
    let j = min(t,${2 * edge - 2}u-t);
    var sample = 0.0;
    if (j<${length}u) { sample = pcm[j][id.y]; }
    z[reverseBits(i)>>${shift}u] = vec2f(sample*table[i].z,0.0);
  }
  transform(lane);
  for(var k=lane;k<=${half}u;k+=256u) {
    let offset = (id.y*${bins}u+k)*${frames}u+id.x;
    re[offset] = z[k].x/${scale}.0;
    im[offset] = z[k].y/${scale}.0;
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
  for(var i=lane;i<${n}u;i+=256u) {
    let k = min(i,${n}u-i);
    let offset = (channel*${bins}u+k)*${frames}u+id.x;
    z[reverseBits(i)>>${shift}u] = vec2f(re[offset],select(im[offset],-im[offset],i<=${half}u));
  }
  transform(lane);
  for(var i=lane;i<${n}u;i+=256u) {
    frames[(id.y*${frames}u+id.x)*${n}u+i] = z[i].x*table[i].z;
  }
}`;

  // KARA estimates the accompaniment. Apply the same 1.065 correction
  // as the CPU path while the original stereo samples are still resident.
  const overlap = `
${id === 'kara' ? '@group(0) @binding(3) var<storage,read> mixPcm: array<f32>;' : ''}
@group(0) @binding(0) var<storage,read> table: array<vec4f>;
@group(0) @binding(1) var<storage,read> frames: array<f32>;
@group(0) @binding(2) var<storage,read_write> pcm: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if(id.x>=${length}u) {return;}
  var sum = 0.0;
  var gain = 0.0;
  let t = id.x+${half}u;
  for(var f=max(${tail}u,t/${hop}u)-${tail}u;f<=min(${frames - 1}u,t/${hop}u);f++) {
    let i = t-f*${hop}u;
    // A frame can end between hops for Mel and Kim.
    if (i>=${n}u) { continue; }
    sum += frames[(id.y*${frames}u+f)*${n}u+i];
    gain += table[i].w;
  }
  let index = (id.y/2u*${length}u+id.x)*2u+id.y%2u;
  let estimate = sum/(${n / scale}.0*gain);
  pcm[index] = ${id === 'kara' ? 'mixPcm[index]-1.065*estimate' : 'estimate'};
}`;

  if (id === 'kim' || id === 'kara') {
    const [analysis, pack] = mdxShaders(id, false);
    const [synthesis, unpack] = mdxShaders(id, true);
    return [analysis, synthesis, overlap, pack, unpack];
  }
  return [forward, inverse, overlap];
}

export async function gpuSpectralPass(
  id: keyof typeof formats,
  device: GPUDevice,
  ort: OrtModule,
  allocate: (size: number, usage?: number) => GPUBuffer,
  run: (feeds: Record<string, Tensor>) => Promise<Record<string, Tensor>>,
  names?: { inputNames: readonly string[]; outputNames: readonly string[] },
) {
  const { n, bins, frames: frameCount, length } = formats[id];
  const stems = id === 'scnet' ? 4 : 1;
  const mdx = id === 'kim' || id === 'kara';
  const label = mdx ? 'MDX ' : id === 'scnet' ? 'SCNet ' : 'Mel ';
  const [analysis, synthesis, combine, pack, unpack] = await Promise.all(
    shaders(id).map((code, i) =>
      device.createComputePipelineAsync({
        label: label + ['FFT', 'inverse FFT', 'overlap', 'pack', 'unpack'][i],
        layout: 'auto',
        compute: { module: device.createShaderModule({ code }), entryPoint: 'main' },
      }),
    ),
  );
  const table = allocate(n * 16);
  const data = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const phase = (-2 * Math.PI * i) / n;
    const w = 0.5 - 0.5 * Math.cos(phase);
    data.set([Math.cos(phase), Math.sin(phase), w, w * w], 4 * i);
  }
  device.queue.writeBuffer(table, 0, data);
  const pcm = allocate(length * 8);
  const re = allocate((mdx ? 4 : 2) * bins * frameCount * 4);
  const im = mdx ? re : allocate(re.size);
  const parts = mdx ? allocate(2 * frameCount * n * 8) : undefined;
  const indices = allocate(16);
  const frames = allocate(stems * 2 * frameCount * n * 4);
  const output = allocate(stems * pcm.size);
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
    const valid = Math.min(length, samples.length / 2 - base);
    device.queue.writeBuffer(
      pcm,
      offset * 8,
      samples.buffer as ArrayBuffer,
      samples.byteOffset + (base + offset) * 8,
      (valid - offset) * 8,
    );
    device.queue.writeBuffer(indices, 0, new Uint32Array(picks));
    const encode = device.createCommandEncoder();
    if (parts) {
      dispatch(encode, analysis, [table, pcm, parts], frameCount * (n / 512), 2);
      dispatch(encode, pack, [table, parts, re], (frameCount * bins) / 256, 2);
    } else {
      dispatch(encode, analysis, [table, pcm, re, im], frameCount, 2);
    }
    device.queue.submit([encode.finish()]);
    const tensor = (b: GPUBuffer) =>
      ort.Tensor.fromGpuBuffer(b, { dataType: 'float32', dims: [1, mdx ? 4 : 2, bins, frameCount] });
    const feeds: Record<string, Tensor> = mdx
      ? { [names!.inputNames[0]]: tensor(re) }
      : { spec_real: tensor(re), spec_imag: tensor(im) };
    let result: Record<string, Tensor> = {};
    try {
      result = await run(feeds);
      const decode = device.createCommandEncoder();
      if (parts) {
        dispatch(
          decode,
          synthesis,
          [table, result[names!.outputNames[0]].gpuBuffer, parts],
          frameCount * (n / 512),
          2,
        );
        dispatch(decode, unpack, [table, parts, frames], (frameCount * n) / 256, 2);
      } else {
        dispatch(
          decode,
          synthesis,
          [table, result.out_spec_real.gpuBuffer, result.out_spec_imag.gpuBuffer, frames, indices],
          frameCount,
          picks.length * 2,
        );
      }
      const mix = id === 'kara' ? [table, frames, output, pcm] : [table, frames, output];
      dispatch(decode, combine, mix, Math.ceil(length / 256), picks.length * 2);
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
