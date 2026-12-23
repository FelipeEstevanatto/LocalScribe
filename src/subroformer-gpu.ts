// Static WebGPU graph for the two pinned Base four-stem checkpoints.
// Decode the FP16 safetensors directly. Accumulation and activations use FP32.
export function checkpoint(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const start = 8 + Number(view.getBigUint64(0, true));
  if (start > 200000 || start > bytes.length) throw Error('Invalid SubRoFormer header');
  const tensors = JSON.parse(new TextDecoder().decode(bytes.subarray(8, start)));
  const half = new Float32Array(65536);
  for (let i = 0; i < 65536; i++) {
    const exp = (i >> 10) & 31;
    half[i] = (i & 32768 ? -1 : 1) * (exp ? 1 + (i & 1023) / 1024 : (i & 1023) / 512) * 2 ** (exp - 15);
  }
  return (key: string) => {
    const t = tensors[key];
    if (t?.dtype !== 'F16') throw Error('Missing FP16 parameter ' + key);
    const [a, b] = t.data_offsets;
    if (a < 0 || start + b > bytes.length || b - a !== 2 * t.shape.reduce((p: number, q: number) => p * q, 1))
      throw Error('Bad parameter ' + key);
    const bits = new Uint16Array(bytes.buffer, bytes.byteOffset + start + a, (b - a) / 2);
    const values = new Float32Array(bits.length);
    for (let i = 0; i < bits.length; i++) {
      if ((bits[i] & 31744) === 31744) throw Error('Non-finite weight ' + key);
      values[i] = half[bits[i]];
    }
    return values;
  };
}

export class SubGraph {
  private free: GPUBuffer[] = [];
  private pipelines = new Map<string, GPUComputePipeline>();
  private calls: { pipeline: GPUComputePipeline; bind: GPUBindGroup; x: number; y: number; z: number }[] = [];
  constructor(
    readonly device: GPUDevice,
    public read: ReturnType<typeof checkpoint>,
  ) {}
  buffer(count: number) {
    const b = this.device.createBuffer({
      size: count * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    return b;
  }
  constant(values: Float32Array) {
    const b = this.buffer(values.length);
    this.device.queue.writeBuffer(b, 0, values.buffer as ArrayBuffer, values.byteOffset, values.byteLength);
    return b;
  }
  weight(key: string) {
    return this.constant(this.read(key));
  }
  done(...buffers: GPUBuffer[]) {
    this.free.push(...buffers);
  }
  // Each operation writes its entire output. Recycle scratch memory only
  // after the last recorded consumer, preserving residual and skip edges.
  op(
    count: number,
    inputs: Record<string, GPUBuffer>,
    code: string,
    grid?: number[],
    types: Record<string, string> = {},
  ) {
    const i = this.free.findIndex((b) => b.size === count * 4);
    const out = i < 0 ? this.buffer(count) : this.free.splice(i, 1)[0];
    const args = { ...inputs, out };
    const jobs = count / (types.out === 'vec2f' ? 2 : types.out === 'vec4f' ? 4 : 1);
    const wgsl =
      Object.keys(args)
        .map(
          (name, j) =>
            '@group(0) @binding(' +
            j +
            ') var<storage,' +
            (name === 'out' ? 'read_write' : 'read') +
            '> ' +
            name +
            ':array<' +
            (types[name] || 'f32') +
            '>;',
        )
        .join('\n') +
      '\n' +
      (grid
        ? code
        : `@compute @workgroup_size(128) fn main(@builtin(global_invocation_id) id:vec3u){
      let i=id.x+id.y*65536u; if(i>=${jobs}u){return;} ${code}
    }`);
    let pipeline = this.pipelines.get(wgsl);
    if (!pipeline) {
      pipeline = this.device.createComputePipeline({
        label: 'SubRoFormer',
        layout: 'auto',
        compute: { module: this.device.createShaderModule({ code: wgsl }), entryPoint: 'main' },
      });
      this.pipelines.set(wgsl, pipeline);
    }
    const bind = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: Object.values(args).map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const [x, y = 1, z = 1] = grid ?? [Math.min(512, Math.ceil(jobs / 128)), Math.ceil(jobs / 65536)];
    this.calls.push({ pipeline, bind, x, y, z });
    return out;
  }
  seal() {
    // Bind groups now own the GPU resources. Drop the checkpoint and CPU caches.
    this.read = () => {
      throw Error('SubRoFormer graph is sealed');
    };
    this.pipelines.clear();
    this.free.length = 0;
  }
  execute(encoder: GPUCommandEncoder) {
    const pass = encoder.beginComputePass();
    for (const { pipeline, bind, x, y, z } of this.calls) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(x, y, z);
    }
    pass.end();
  }
  destroy() {
    this.device.destroy();
  }
}

// Four rows and four output columns per invocation. Use larger tiles for
// the transformer and pad the shared row stride to avoid bank conflicts.
// Pre/post hidden width 341 is padded to 352, including both gate halves.
export function linear(
  g: SubGraph,
  x: GPUBuffer,
  key: string,
  rows: number,
  skip?: GPUBuffer,
  transpose = false,
) {
  const bias = g.read(key + '.bias'),
    raw = g.read(key + '.weight');
  const k = x.size / 4 / rows;
  const n = transpose ? 512 : bias.length === 341 ? 352 : bias.length === 682 ? 704 : bias.length;
  const w = new Float32Array(k * n),
    b = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const src = n === 704 ? Math.floor(j / 352) * 341 + (j % 352) : j;
    if (bias.length % 32 && j % 352 >= 341) continue;
    b[j] = bias[transpose ? j >> 2 : src];
    if (transpose) for (let l = 0; l < k; l++) w[j * k + l] = raw[l * n + j];
    else {
      const width = raw.length / bias.length;
      w.set(raw.subarray(src * width, (src + 1) * width), j * k);
    }
  }
  const side = n % 64 === 0 ? 16 : 8;
  const inputs: Record<string, GPUBuffer> = { a: x, w: g.constant(w), b: g.constant(b) };
  if (skip) inputs.residual = skip;
  return g.op(
    rows * n,
    inputs,
    `
const K=${k / 4}u;
const N=${n / 4}u;
const SIDE=${side}u;
var<workgroup> tileA:array<vec4f,${side * 4 * 5}>;
var<workgroup> tileW:array<vec4f,${side * 4 * 5}>;
@compute @workgroup_size(${side},${side})
fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) lane:vec3u){
  let col=group.x*SIDE+lane.x;
  let row=(group.y*SIDE+lane.y)*4u;
  let slot=lane.y*SIDE+lane.x;
  var acc0=vec4f(0);var acc1=vec4f(0);var acc2=vec4f(0);var acc3=vec4f(0);
  for(var p=0u;p<K;p+=4u){
    workgroupBarrier();
    for(var r=slot;r<SIDE*16u;r+=SIDE*SIDE){
      let j=r/4u;
      let t=j*5u+r%4u;
      tileA[t]=a[(group.y*SIDE*4u+j)*K+p+r%4u];
      tileW[t]=w[(group.x*SIDE*4u+j)*K+p+r%4u];
    }
    workgroupBarrier();
    for(var l=0u;l<4u;l++){
      let t=lane.x*20u+l;
      let weights=mat4x4f(tileW[t],tileW[t+5u],tileW[t+10u],tileW[t+15u]);
      let j=lane.y*20u+l;
      acc0+=tileA[j]*weights;
      acc1+=tileA[j+5u]*weights;
      acc2+=tileA[j+10u]*weights;
      acc3+=tileA[j+15u]*weights;
    }
  }
  let acc=array<vec4f,4>(acc0,acc1,acc2,acc3);
  for(var r=0u;r<4u;r++){
    let j=(row+r)*N+col;
    out[j]=acc[r]+b[col]${skip ? '+residual[j]' : ''};
  }
}`,
    [n / (4 * side), rows / (4 * side)],
    { a: 'vec4f', w: 'vec4f', out: 'vec4f', b: 'vec4f', residual: 'vec4f' },
  );
}

function norm(g: SubGraph, x: GPUBuffer, key: string, d: number, part = -1, axis = 0, rope?: GPUBuffer) {
  const rows = x.size / 4 / d / (part < 0 ? 1 : 3);
  const inputs: Record<string, GPUBuffer> = { a: x, scale: g.weight(key + '.scale') };
  if (rope) inputs.rot = rope;
  const pos = axis === 1 ? 'id.x%128u' : 'id.x/128u';
  return g.op(
    rows * d,
    inputs,
    `
const D=${d}u;
var<workgroup> sums:array<f32,64>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) id:vec3u,@builtin(local_invocation_index) lane:u32){
  let base=(id.x*${part < 0 ? 1 : 3}u+${Math.max(0, part)}u)*D;
  var sum=0.0;
  for(var i=lane;i<D;i+=64u){let v=a[base+i];sum+=v*v;}
  sums[lane]=sum;
  for(var s=32u;s>0u;s/=2u){
    workgroupBarrier();
    if(lane<s){sums[lane]+=sums[lane+s];}
  }
  workgroupBarrier();
  let inv=${key.startsWith('fusion') ? '1.0/(sqrt(sums[0]/f32(D))+1e-8)' : 'inverseSqrt(sums[0]/f32(D)+1e-6)'};
  for(var i=lane;i<D;i+=64u){
    var v=a[base+i]*scale[i];
    ${
      rope
        ? `let pair=i^1u;
    let t=(${pos})*32u+(i&30u);
    v=v*rot[t]+select(-1.0,1.0,i%2u==1u)*a[base+pair]*scale[pair]*rot[t+1u];`
        : ''
    }
    out[id.x*D+i]=v*inv;
  }
}`,
    [rows],
  );
}

function attention(g: SubGraph, qkv: GPUBuffer, key: string, d: number, freq: boolean, rope: GPUBuffer) {
  const rows = qkv.size / 12 / d;
  const q = norm(g, qkv, key + '.norm_q', d, 0, freq ? 1 : 0, rope);
  const k = norm(g, qkv, key + '.norm_k', d, 1, freq ? 1 : 0, rope);
  const len = freq ? 128 : 51;
  // Four queries share every key and value fetch. Time sequences have
  // 51 rows, so the last group writes just the three valid positions.
  const result = g.op(
    rows * d,
    { q, k, v: qkv },
    `
const D=${d / 4}u;
const L=${len}u;
var<workgroup> scores:array<vec4f,128>;
var<workgroup> tmp:array<vec4f,128>;
var<workgroup> partial:array<mat4x4f,128>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) id:vec3u,@builtin(local_invocation_index) lane:u32){
  let base=${freq ? 'id.x*128u' : 'id.x'};
  let h=id.y*8u;
  let stride=${freq ? 1 : 128}u;
  let start=id.z*4u;
  let row=base+start*stride;
  var value=vec4f(-1e30);
  if(lane<L){
    var sum=vec4f(0);
    for(var t=0u;t<8u;t++){
      let key=k[(base+lane*stride)*D+h+t];
      let offset=row*D+h+t;
      let stepD=stride*D;
      sum+=vec4f(dot(q[offset],key),dot(q[offset+stepD],key),
        dot(q[offset+2u*stepD],key),dot(q[offset+min(3u,L-1u-start)*stepD],key));
    }
    value=sum*0.1767766953;
  }
  tmp[lane]=value;
  for(var s=64u;s>0u;s/=2u){
    workgroupBarrier();
    if(lane<s){tmp[lane]=max(tmp[lane],tmp[lane+s]);}
  }
  workgroupBarrier();
  let e=exp(value-tmp[0]);
  workgroupBarrier();
  scores[lane]=e; tmp[lane]=e;
  for(var s=64u;s>0u;s/=2u){
    workgroupBarrier();
    if(lane<s){tmp[lane]+=tmp[lane+s];}
  }
  workgroupBarrier();
  let j=lane%8u;
  var weighted:mat4x4f;
  for(var i=lane/8u;i<L;i+=16u){
    let val=v[((base+i*stride)*3u+2u)*D+h+j];
    let s=scores[i];
    weighted+=mat4x4f(s.x*val,s.y*val,s.z*val,s.w*val);
  }
  partial[lane]=weighted;
  for(var s=64u;s>=8u;s/=2u){
    workgroupBarrier();
    if(lane<s){partial[lane]+=partial[lane+s];}
  }
  workgroupBarrier();
  if(lane<32u && start+lane/8u<L){
    let r=lane/8u;
    out[(row+r*stride)*D+h+j]=partial[j][r]/tmp[0][r];
  }
}`,
    [rows / len, d / 32, Math.ceil(len / 4)],
    { q: 'vec4f', k: 'vec4f', v: 'vec4f', out: 'vec4f' },
  );
  g.done(q, k, qkv);
  return result;
}

function gate(g: SubGraph, a: GPUBuffer, rows: number, gelu = false, b?: GPUBuffer) {
  const n = a.size / 4 / (b ? 1 : 2);
  const width = n / rows;
  const inputs: Record<string, GPUBuffer> = { a };
  if (b) inputs.b = b;
  const out = g.op(
    n,
    inputs,
    `
    let j=${b ? 'i' : `i+i/${width}u*${width}u`};
    let v=a[j];
    ${
      gelu
        ? `let u=abs(v)*0.70710678;
    let t=1.0/(1.0+0.3275911*u);
    let erf=1.0-(((((1.061405429*t-1.453152027)*t)+1.421413741)*t-0.284496736)*t+0.254829592)*t*exp(-u*u);
    let activated=0.5*v*(1.0+sign(v)*erf);`
        : 'let activated=v/(1.0+exp(-v));'
    }
    out[i]=activated*${b ? 'b[i]' : `a[j+${width}u]`};
  `,
  );
  g.done(a);
  if (b) g.done(b);
  return out;
}

function transformer(g: SubGraph, x: GPUBuffer, key: string, d: number, rope: GPUBuffer) {
  const rows = x.size / 4 / d;
  const normalized = norm(g, x, key + '.norm1', d);
  const qkv = linear(g, normalized, key + '.attn.qkv_linear', rows);
  g.done(normalized);
  const a = attention(g, qkv, key + '.attn', d, key.endsWith('freq_block'), rope);
  const h = linear(g, a, key + '.attn.proj', rows, x);
  g.done(x, a);
  const z = norm(g, h, key + '.norm2', d);
  const f = gate(
    g,
    linear(g, z, key + '.ffn.gate_proj', rows),
    rows,
    false,
    linear(g, z, key + '.ffn.up_proj', rows),
  );
  g.done(z);
  const out = linear(g, f, key + '.ffn.down_proj', rows, h);
  g.done(h, f);
  return out;
}

const rows = 204 * 128;
function outerBlock(g: SubGraph, x: GPUBuffer, prefix: string, rope: GPUBuffer) {
  const key = prefix + '.time_block';
  const depth = g.op(
    rows * 128,
    { a: x, w: g.weight(key + '.pwconv.weight'), b: g.weight(key + '.pwconv.bias') },
    `
    let c=i%128u;
    var v=b[c];
    for(var j=0u;j<7u;j++){
      let t=i32(i/16384u+j)-3;
      if(t>=0 && t<204){v+=a[u32(t)*16384u+i%16384u]*w[c*7u+j];}
    }
    out[i]=v;
  `,
  );
  const normal = norm(g, depth, key + '.norm', 128);
  g.done(depth);
  const h = gate(g, linear(g, normal, key + '.proj', rows), rows);
  g.done(normal);
  const lengths = g.op(
    128 * 352,
    { a: h },
    `
    var sum=0.0;
    for(var t=0u;t<204u;t++){let v=a[t*45056u+i];sum+=v*v;}
    out[i]=sqrt(sum);
  `,
  );
  const factors = g.op(
    128 * 352,
    { a: lengths, gamma: g.weight(key + '.grn.gamma') },
    `
    let c=i%352u;
    var sum=0.0;
    for(var j=0u;j<341u;j++){sum+=a[i-c+j];}
    out[i]=0.0;
    if(c<341u){out[i]=gamma[c]*a[i]/(sum/341.0+1e-6);}
  `,
  );
  g.done(lengths);
  const grn = g.op(
    rows * 352,
    { a: h, f: factors, b: g.weight(key + '.grn.beta') },
    `
    let c=i%352u;
    out[i]=0.0;
    if(c<341u){out[i]=a[i]*(1.0+f[i%45056u])+b[c];}
  `,
  );
  g.done(h, factors);
  const mixed = linear(g, grn, key + '.proj_out', rows, x);
  g.done(grn);
  return transformer(g, mixed, prefix + '.freq_block', 128, rope);
}

export function masks(g: SubGraph, features: GPUBuffer, perceptual: boolean, picks: number[]) {
  const rope = g.weight('rope.w');
  const skip = outerBlock(g, features, 'pre_blocks.0', rope);
  // Patch four adjacent frames in the channel-major order of Conv2d.
  const patch = g.op(rows * 128, { a: skip }, 'out[i]=a[(i/65536u*4u+i%4u)*16384u+i%65536u/4u];');
  let x = linear(g, patch, 'down', rows / 4);
  g.done(patch);
  for (let i = 0; i < 12; i++) {
    for (const axis of ['time', 'freq'])
      x = transformer(g, x, 'blocks.' + i + '.' + axis + '_block', 576, rope);
  }
  const up = linear(g, x, 'up', rows / 4, undefined, true);
  g.done(x);
  const dec = g.op(rows * 128, { a: up }, 'out[i]=a[i/65536u*65536u+(i%16384u)*4u+i/16384u%4u];');
  g.done(up);
  const a = norm(g, dec, 'fusion.norm_dec', 128),
    b = norm(g, skip, 'fusion.norm_enc', 128);
  g.done(skip);
  const joined = g.op(
    rows * 256,
    { a, b },
    'let j=i/256u*128u+i%128u; out[i]=select(a[j],b[j],i%256u>=128u);',
  );
  g.done(a, b);
  const gated = gate(g, linear(g, joined, 'fusion.proj_in', rows), rows, !perceptual);
  g.done(joined);
  const fused = linear(g, gated, 'fusion.proj_out', rows, dec);
  g.done(dec, gated);
  const post = outerBlock(g, fused, 'post_blocks.0', rope);
  g.done(fused);
  return picks.map((i) => linear(g, post, 'stem_mask_heads.' + i, rows));
}
