import { checkpoint, masks, SubGraph } from './subroformer-gpu';
import { musicTransform } from './music-spectral';

// The released Base models operate on two seconds of stereo at 48 kHz.
// Keep worker input/output at 44.1 kHz for the mixer and residual calculation.
const length48 = 96000;
export function resampleStereo(
  input: Float32Array,
  up: number,
  down: number,
  frames = Math.round(((input.length / 2) * up) / down),
  origin = 0,
) {
  const output = new Float32Array(frames * 2);
  const cutoff = Math.min(1, up / down);
  const taps = 64;
  const poly = Array.from({ length: up }, (_, phase) => {
    const a = Float64Array.from({ length: taps }, (_, k) => {
      const d = k - (taps / 2 - 1) - phase / up;
      const sinc = d === 0 ? cutoff : Math.sin(Math.PI * d * cutoff) / (Math.PI * d);
      return sinc * (0.42 + 0.5 * Math.cos((Math.PI * d) / 32) + 0.08 * Math.cos((Math.PI * d) / 16));
    });
    const sum = a.reduce((x, y) => x + y, 0);
    return a.map((x) => x / sum);
  });
  for (let i = 0; i < frames; i++) {
    const base = origin + Math.floor((i * down) / up) - 31;
    const w = poly[(i * down) % up];
    let l = 0,
      r = 0;
    for (let j = Math.max(0, -base); j < Math.min(taps, input.length / 2 - base); j++) {
      l += w[j] * input[2 * (base + j)];
      r += w[j] * input[2 * (base + j) + 1];
    }
    output[i * 2] = l;
    output[i * 2 + 1] = r;
  }
  return output;
}

// Apply a Hilbert transform to both channels packed into one complex FFT.
export function analyticStereo() {
  const fft = musicTransform(length48);
  const l = new Float64Array(length48),
    r = new Float64Array(length48);
  const data = new Float32Array((length48 + 48000) * 4);
  return (pcm: Float32Array) => {
    for (let i = 0; i < length48; i++) {
      l[i] = pcm[i * 2] ?? 0;
      r[i] = pcm[i * 2 + 1] ?? 0;
    }
    fft(l, r);
    for (let i = 0; i < length48; i++) {
      const s = i === 0 || i === 48000 ? 0 : i < 48000 ? 1 : -1;
      const v = l[i];
      l[i] = s * r[i];
      r[i] = s * v;
    }
    fft(l, r);
    for (let i = 0; i < length48; i++) {
      const j = (i + 24000) * 4;
      data[j] = pcm[i * 2] ?? 0;
      data[j + 1] = l[i] / length48;
      data[j + 2] = pcm[i * 2 + 1] ?? 0;
      data[j + 3] = -r[i] / length48;
    }
    return data;
  };
}

function frontend(g: SubGraph, input: GPUBuffer, phase: GPUBuffer) {
  // Symmetric FIRs centered on sample 24000, decimated by 60.
  const filtered = g.op(
    1600 * 128 * 4,
    { a: input, w: g.weight('sb_filter.w'), phase },
    `
var<workgroup> sums:array<vec4f,128>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) id:vec3u,@builtin(local_invocation_index) lane:u32){
  var acc=vec4f(0);
  for(var i=lane;i<48000u;i+=128u){acc+=w[id.y*48000u+i]*a[id.x*60u+i];}
  sums[lane]=acc;
  for(var s=64u;s>0u;s/=2u){
    workgroupBarrier();if(lane<s){sums[lane]+=sums[lane+s];}
  }
  workgroupBarrier();
  if(lane==0u){
    let i=id.x*128u+id.y;
    let p=phase[i];let v=sums[0];
    out[i]=v*p.x+v.yxwz*vec4f(1,-1,1,-1)*p.y;
  }
}`,
    [1600, 128],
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
    const input = graph.buffer(144000 * 4);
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
    const read = device.createBuffer({
      size: buffers.length * 96000 * 8,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    graph.seal();
    const validation = await device.popErrorScope();
    const memory = await device.popErrorScope();
    if (validation || memory) throw Error(validation?.message ?? memory?.message);
    const analytic = analyticStereo();
    return {
      release: async () => graph.destroy(),
      async segment(pcm: Float32Array) {
        device.queue.writeBuffer(input, 0, analytic(pcm));
        const cmd = device.createCommandEncoder();
        graph.execute(cmd);
        buffers.forEach((b, i) => cmd.copyBufferToBuffer(b, 0, read, i * b.size, b.size));
        device.queue.submit([cmd.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        try {
          return new Float32Array(read.getMappedRange().slice(0));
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
  session: Pick<Awaited<ReturnType<typeof createSubRoformer>>, 'segment'>,
  pcm: Float32Array,
  shift: number,
  picks: number[],
  output: Float32Array[],
  report: (fraction: number, message: string) => void,
) {
  // 75% Hamming overlap matches the upstream hop_ratio=4. Retain 320
  // input samples (294 output samples) so the 64-tap resampler sees both
  // sides of every boundary. Scratch space is independent of song length.
  const total = pcm.length / 2 + shift;
  const frames = Math.round((total * 160) / 147);
  const hop = 24000,
    step = 22050,
    guard = 320,
    delay = 147;
  const parts = 1 + Math.max(0, Math.ceil((frames - length48) / hop));
  const gain = new Float32Array(length48 + guard);
  const sums = picks.map(() => new Float32Array(gain.length * 2));
  const window = Float32Array.from(
    { length: length48 },
    (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / length48),
  );
  for (let j = 0; j < parts; j++) {
    report(j / parts, 'Separating section ' + (j + 1) + ' of ' + parts);
    const valid = Math.min(length48, frames - j * hop);
    const samples = resampleStereo(pcm, 160, 147, valid, j * step - shift);
    const part = await session.segment(samples);
    for (let t = 0; t < valid; t++) {
      gain[t + guard] += window[t];
      for (let s = 0; s < sums.length; s++) {
        const k = 2 * (s * length48 + t);
        sums[s][2 * (t + guard)] += part[k] * window[t];
        sums[s][2 * (t + guard) + 1] += part[k + 1] * window[t];
      }
    }
    const end = j === parts - 1 ? total - j * step : step - delay;
    sums.forEach((sum, s) => {
      const normalized = new Float32Array(2 * (valid + guard));
      for (let i = 0; i < normalized.length; i++) if (gain[i >> 1]) normalized[i] = sum[i] / gain[i >> 1];
      const back = resampleStereo(normalized, 147, 160, end + delay, 160);
      for (let t = Math.max(-delay, shift - j * step); t < end; t++) {
        const idx = 2 * (j * step + t - shift);
        output[s][idx] += back[2 * (t + delay)];
        output[s][idx + 1] += back[2 * (t + delay) + 1];
      }
      sum.copyWithin(0, 2 * hop).fill(0, sum.length - 2 * hop);
    });
    gain.copyWithin(0, hop).fill(0, gain.length - hop);
  }
}
