import { SubGraph } from './subroformer-gpu.ts';

// Resampling is phase locked: the 24,000-sample hop at 48 kHz is exactly
// 22,050 samples at 44.1 kHz. Each window includes the 64-tap filter halo.
export function resampleTable(up: number, down: number) {
  const cutoff = Math.min(1, up / down);
  const taps = 64;
  return Array.from({ length: up }, (_, phase) => {
    const a = Float64Array.from({ length: taps }, (_, k) => {
      const d = k - (taps / 2 - 1) - phase / up;
      const sinc = d === 0 ? cutoff : Math.sin(Math.PI * d * cutoff) / (Math.PI * d);
      return sinc * (0.42 + 0.5 * Math.cos((Math.PI * d) / 32) + 0.08 * Math.cos((Math.PI * d) / 16));
    });
    const sum = a.reduce((x, y) => x + y, 0);
    return a.map((x) => x / sum);
  });
}
function bank(g: SubGraph, up: number, down: number) {
  const weights = new Float32Array(up * 64);
  resampleTable(up, down).forEach((a, i) => weights.set(a, i * 64));
  return g.constant(weights);
}

// 96,000 = 256 * 5 * 5 * 5 * 3. First transform the 375 strided
// subsequences in shared memory, then combine them without padding.
function transform(g: SubGraph, a: GPUBuffer, w: GPUBuffer, hilbert: boolean) {
  let x = g.op(
    192000,
    { a, w },
    `
var<workgroup> z:array<vec2f,256>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) id:vec3u,@builtin(local_invocation_index) lane:u32){
  for(var j=lane;j<256u;j+=128u){
    let k=id.x+375u*j;
    let u=a[k];
    z[reverseBits(j)>>24u]=${hilbert ? 'select(u.yx*select(-1.0,1.0,k<48000u),vec2f(0),k==0u||k==48000u)' : 'u'};
  }
  for(var s=1u;s<256u;s*=2u){
    workgroupBarrier();
    let j=lane%s;
    let l=lane*2u-j;
    let v=z[l+s];
    let p=w[j*(48000u/s)];
    let t=v*p.x+vec2f(-v.y,v.x)*p.y;
    let u=z[l];
    z[l]=u+t;
    z[l+s]=u-t;
  }
  workgroupBarrier();
  out[id.x*256u+lane]=z[lane];
  out[id.x*256u+lane+128u]=z[lane+128u];
}`,
    [375],
    { a: 'vec2f', w: 'vec2f', out: 'vec2f' },
  );
  let size = 256;
  for (const radix of [5, 5, 5, 3]) {
    const next = size * radix,
      groups = 96000 / next;
    const y = g.op(
      192000,
      { x, w },
      `
      let offset=i/${next}u*${size}u+i%${size}u;
      var sum=vec2f(0);
      for(var r=0u;r<${radix}u;r++){
        let u=x[offset+r*${groups * size}u];
        let p=w[(i*r*${groups}u)%96000u];
        sum+=u*p.x+vec2f(-u.y,u.x)*p.y;
      }
      out[i]=sum;`,
      undefined,
      { x: 'vec2f', w: 'vec2f', out: 'vec2f' },
    );
    g.done(x);
    x = y;
    size = next;
  }
  return x;
}

export function gpuInput(g: SubGraph) {
  const raw = g.buffer(2 * (88200 + 64));
  const valid = g.buffer(1);
  const weights = bank(g, 160, 147);
  const pcm = g.op(
    192000,
    { raw, valid, weights },
    `
    var sample=vec2f(0);
    if(i<valid[0]){
      let base=i*147u/160u;
      let phase=(i*147u%160u)*64u;
      for(var j=0u;j<64u;j++){sample+=raw[base+j]*weights[phase+j];}
    }
    out[i]=sample;`,
    undefined,
    { raw: 'vec2f', valid: 'u32', out: 'vec2f' },
  );
  const twiddle = g.constant(
    Float32Array.from({ length: 192000 }, (_, i) => {
      const angle = (-2 * Math.PI * (i >> 1)) / 96000;
      return i % 2 ? Math.sin(angle) : Math.cos(angle);
    }),
  );
  const spec = transform(g, pcm, twiddle, false);
  const imag = transform(g, spec, twiddle, true);
  g.done(spec);
  const input = g.op(
    144000 * 4,
    { pcm, imag },
    `
    var v=vec4f(0);
    if(i>=24000u && i<120000u){
      let j=i-24000u;
      v=vec4f(pcm[j].x,imag[j].x/96000.0,pcm[j].y,-imag[j].y/96000.0);
    }
    out[i]=v;`,
    undefined,
    { pcm: 'vec2f', imag: 'vec2f', out: 'vec4f' },
  );
  g.done(pcm, imag);
  return {
    input,
    valid,
    upload(samples: Float32Array, origin: number, length: number) {
      const begin = origin - 31;
      const first = Math.max(0, begin);
      const end = Math.min(samples.length / 2, begin + 88264);
      const queue = g.device.queue;
      const clear = g.device.createCommandEncoder();
      clear.clearBuffer(raw);
      queue.submit([clear.finish()]);
      queue.writeBuffer(valid, 0, new Uint32Array([length]));
      if (end > first)
        queue.writeBuffer(
          raw,
          (first - begin) * 8,
          samples.buffer as ArrayBuffer,
          samples.byteOffset + first * 8,
          (end - first) * 8,
        );
    },
  };
}

// History starts 320 frames before the next section. Emit with 160 frames
// of lookahead so both sides of the reconstruction filter are available.
export function gpuOutput(g: SubGraph, buffers: GPUBuffer[], valid: GPUBuffer) {
  const window = g.constant(
    Float32Array.from({ length: 96000 }, (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / 96000)),
  );
  const weights = bank(g, 147, 160);
  const history = buffers.map(() => g.buffer(72320 * 4));
  const sums = buffers.map((a, s) =>
    g.op(
      96320 * 4,
      { a, w: window, h: history[s], valid },
      `
    var sum=vec4f(0);
    if(i<72320u){sum=h[i];}
    if(i>=320u && i-320u<valid[0]){
      let j=i-320u;
      sum+=vec4f(a[j],1.0,0.0)*w[j];
    }
    out[i]=sum;`,
      undefined,
      { a: 'vec2f', h: 'vec4f', valid: 'u32', out: 'vec4f' },
    ),
  );
  const audio = sums.map((sum) => {
    const signal = g.op(
      96320 * 2,
      { sum },
      `
      let s=sum[i];
      out[i]=s.xy/max(s.z,1e-12);`,
      undefined,
      { sum: 'vec4f', out: 'vec2f' },
    );
    const out = g.op(
      88347 * 2,
      { signal, weights },
      `
      let base=129u+i*160u/147u;
      let phase=(i*160u%147u)*64u;
      var v=vec2f(0);
      for(var j=0u;j<64u;j++){
        if(base+j<96320u){v+=signal[base+j]*weights[phase+j];}
      }
      out[i]=v;`,
      undefined,
      { signal: 'vec2f', out: 'vec2f' },
    );
    g.done(signal);
    return out;
  });
  return { history, sums, audio };
}
