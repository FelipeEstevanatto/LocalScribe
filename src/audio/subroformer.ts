import { checkpoint, masks, SubGraph } from './subroformer-gpu.ts';
import { gpuInput, gpuOutput } from './subroformer-dsp.ts';

function frontend(g: SubGraph, input: GPUBuffer, phase: GPUBuffer) {
  // Symmetric FIRs centered on sample 24000, decimated by 60.
  const filtered = g.op(
    1600 * 128 * 4,
    { a: input, w: g.weight('sb_filter.w'), phase },
    `
var<workgroup> sums:array<mat4x4f,128>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) id:vec3u,@builtin(local_invocation_index) lane:u32){
  var acc:mat4x4f;
  for(var i=lane;i<48000u;i+=128u){
    let sample=a[id.x*60u+i];
    let index=id.y*192000u+i;
    acc+=mat4x4f(sample*w[index],sample*w[index+48000u],sample*w[index+96000u],sample*w[index+144000u]);
  }
  sums[lane]=acc;
  for(var s=64u;s>0u;s/=2u){
    workgroupBarrier();if(lane<s){sums[lane]+=sums[lane+s];}
  }
  workgroupBarrier();
  if(lane<4u){
    let i=id.x*128u+id.y*4u+lane;
    let p=phase[i];let v=sums[0][lane];
    out[i]=v*p.x+v.yxwz*vec4f(1,-1,1,-1)*p.y;
  }
}`,
    [1600, 32],
    { a: 'vec4f', phase: 'vec2f', out: 'vec4f' },
  );
  const table = g.constant(
    Float32Array.from({ length: 32 * 32 * 2 }, (_, i) => {
      const j = i >> 1,
        t = j % 32,
        k = j >> 5;
      const angle = (-2 * Math.PI * k * t) / 32;
      return (
        ((i % 2 ? Math.sin(angle) : Math.cos(angle)) * (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / 32))) /
        Math.sqrt(32)
      );
    }),
  );
  const features = g.op(
    204 * 128 * 128,
    { a: filtered, w: table },
    `
    let f=i/8192u;let b=i/64u%128u;let k=i%32u;let c=i/32u%2u;
    var v=vec2f(0);
    if(f<=200u){
      for(var j=0u;j<32u;j++){
        let t=u32(abs(i32(f*8u+j)-16));
        let u=a[(min(t,3198u-t)*128u+b)*2u+c];
        let p=w[k*32u+j];v+=p.x*u+p.y*vec2f(-u.y,u.x);
      }
    }
    out[i]=v;
  `,
    undefined,
    { a: 'vec2f', w: 'vec2f', out: 'vec2f' },
  );
  g.done(filtered);
  return { features, table };
}

function synthesis(
  g: SubGraph,
  x: GPUBuffer,
  mask: GPUBuffer,
  table: GPUBuffer,
  phase: GPUBuffer,
  fine: GPUBuffer,
  up: GPUBuffer,
) {
  const bands = g.op(
    1600 * 128 * 4,
    { a: x, m: mask, w: table },
    `
    let t=i/256u+16u;let c=i%256u;
    var v=vec2f(0);var gain=0.0;
    for(var f=max(3u,t/8u)-3u;f<=min(200u,t/8u);f++){
      let j=t-f*8u;let window=w[j].x;
      gain+=window*window*32.0;
      for(var k=0u;k<32u;k++){
        let idx=(f*256u+c)*32u+k;
        let u=a[idx];let b=m[idx];let p=w[k*32u+j];
        let y=u*b.x+vec2f(-u.y,u.x)*b.y;
        v+=y*p.x+vec2f(y.y,-y.x)*p.y;
      }
    }
    out[i]=v/gain;
  `,
    undefined,
    { a: 'vec2f', m: 'vec2f', w: 'vec2f', out: 'vec2f' },
  );
  g.done(mask);
  const pcm = g.op(
    96000 * 2,
    { a: bands, w: up, phase, fine },
    `
var<workgroup> sums:array<vec2f,128>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) id:vec3u,@builtin(local_invocation_index) lane:u32){
  let offset=id.x;let t=id.y;
  var v=vec4f(0);
  for(var j=0u;j<200u;j++){
    let f=t+100u-j;
    if(f<1600u){v+=a[f*128u+lane]*w[j*60u+offset];}
  }
  let p=phase[t*128u+lane];let q=fine[offset*128u+lane];
  let rot=q*p.x+vec2f(-q.y,q.x)*p.y;
  sums[lane]=(v.xz*rot.x-v.yw*rot.y)*60.0;
  for(var s=64u;s>0u;s/=2u){
    workgroupBarrier();if(lane<s){sums[lane]+=sums[lane+s];}
  }
  workgroupBarrier();
  if(lane==0u){out[t*60u+offset]=sums[0];}
}`,
    [60, 1600],
    { a: 'vec4f', phase: 'vec2f', fine: 'vec2f', out: 'vec2f' },
  );
  g.done(bands);
  return pcm;
}

export async function createSubRoformer(bytes: Uint8Array, perceptual: boolean, picks: number[]) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw Error('SubRoFormer requires WebGPU.');
  const device = await adapter.requestDevice();
  try {
    device.pushErrorScope('out-of-memory');
    device.pushErrorScope('validation');
    const graph = new SubGraph(device, checkpoint(bytes));
    const { input, valid, upload } = gpuInput(graph);
    const center = graph.read('sb_filter.f_center');
    const rotation = (n: number, step: number) =>
      graph.constant(
        Float32Array.from({ length: n * 128 * 2 }, (_, i) => {
          const angle = (2 * Math.PI * center[(i >> 1) % 128] * Math.floor(i / 256) * step) / 48000;
          return i % 2 ? Math.sin(angle) : Math.cos(angle);
        }),
      );
    const phase = rotation(1600, 60),
      fine = rotation(60, 1);
    const { features, table } = frontend(graph, input, phase);
    const heads = masks(graph, features, perceptual, picks);
    const up = graph.weight('sb_filter.up');
    const buffers = heads.map((head) => synthesis(graph, features, head, table, phase, fine, up));
    const { sums, history, audio } = gpuOutput(graph, buffers, valid);
    const read = device.createBuffer({
      size: buffers.length * 88347 * 8,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    graph.seal();
    const validation = await device.popErrorScope();
    const memory = await device.popErrorScope();
    if (validation || memory) throw Error(validation?.message ?? memory?.message);
    return {
      release: async () => graph.destroy(),
      async segment(
        pcm: Float32Array,
        origin: number,
        count: number,
        first: boolean,
        start: number,
        size: number,
        outputs: Float32Array[],
        target: number,
      ) {
        upload(pcm, origin, count);
        const cmd = device.createCommandEncoder();
        if (first) for (const b of history) cmd.clearBuffer(b);
        graph.execute(cmd);
        audio.forEach((b, i) => {
          cmd.copyBufferToBuffer(sums[i], 24000 * 16, history[i], 0, history[i].size);
          cmd.copyBufferToBuffer(b, start * 8, read, i * size * 8, size * 8);
        });
        device.queue.submit([cmd.finish()]);
        const bytes = size * 8 * audio.length;
        await read.mapAsync(GPUMapMode.READ, 0, bytes);
        try {
          const data = new Float32Array(read.getMappedRange(0, bytes));
          for (let i = 0; i < audio.length; i++) {
            const out = outputs[i];
            for (let j = 0; j < size * 2; j++) out[target * 2 + j] += data[i * size * 2 + j];
          }
        } finally {
          read.unmap();
        }
      },
    };
  } catch (error) {
    device.destroy();
    throw error;
  }
}

export async function subPass(
  session: Awaited<ReturnType<typeof createSubRoformer>>,
  pcm: Float32Array,
  shift: number,
  output: Float32Array[],
  report: (fraction: number, message: string) => void,
) {
  const total = pcm.length / 2 + shift;
  const frames = Math.round((total * 160) / 147);
  const parts = 1 + Math.max(0, Math.ceil((frames - 96000) / 24000));
  for (let j = 0; j < parts; j++) {
    report(j / parts, 'Separating section ' + (j + 1) + ' of ' + parts);
    const origin = j * 22050 - shift;
    const start = Math.max(-147, -origin);
    const end = j === parts - 1 ? total - j * 22050 : 22050 - 147;
    await session.segment(
      pcm,
      origin,
      Math.min(96000, frames - j * 24000),
      j === 0,
      start + 147,
      end - start,
      output,
      origin + start,
    );
  }
}
