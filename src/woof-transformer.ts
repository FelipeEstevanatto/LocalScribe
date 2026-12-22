// Woof 38M transformer. Keep the eight layers' KV caches resident between frames.
import type { WoofEngine, QLinear } from './woof';

export async function transformer(device: GPUDevice, speech: WoofEngine['speech']) {
  device.pushErrorScope('out-of-memory');
  device.pushErrorScope('validation');
  try {
    return prepare(device, speech);
  } finally {
    const validation = await device.popErrorScope();
    const memory = await device.popErrorScope();
    if (validation || memory) throw Error((validation ?? memory)!.message);
  }
}

function prepare(device: GPUDevice, speech: WoofEngine['speech']) {
  const { d, L, H, ff } = speech.cfg;
  if (d !== 448 || L !== 8 || H !== 7 || ff !== 1216 || speech.maxLen !== 1100)
    throw Error('Unexpected Woof geometry');
  const buffer = (n: number, data?: Float32Array | Int8Array) => {
    const b = device.createBuffer({
      size: n * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    if (data) device.queue.writeBuffer(b, 0, data as GPUAllowSharedBufferSource);
    return b;
  };
  // The shaders specialize the 448-wide model to seven 64-channel heads.
  // KV uses two contiguous [1100,448] planes, indexed by absolute position.
  const rows = speech.maxLen;
  const x = buffer(rows * d),
    normalized = buffer(rows * d),
    qkv = buffer(rows * 3 * d);
  const gate = buffer(rows * ff * 2),
    attention = buffer(rows * d),
    position = buffer(1);
  const rotation = buffer(rows * 128, new Float32Array([...speech.cos, ...speech.sin]));
  const read = device.createBuffer({ size: d * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const pipelines = new Map<string, GPUComputePipeline>(),
    commands: { pipeline: GPUComputePipeline; group: GPUBindGroup; groups: number }[] = [];
  function stage(groups: number, buffers: GPUBuffer[], code: string) {
    let pipeline = pipelines.get(code);
    if (!pipeline) {
      const module = device.createShaderModule({ code });
      pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
      pipelines.set(code, pipeline);
    }
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    commands.push({ pipeline, group, groups });
  }
  function norm() {
    stage(
      1,
      [x, normalized],
      `
      @group(0) @binding(0) var<storage,read> x: array<f32>;
      @group(0) @binding(1) var<storage,read_write> y: array<f32>;
      var<workgroup> sums: array<f32,64>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id:vec3u) {
        let i=id.x; let base=id.y*448u+i;
        var sum=0.0;
        for(var j=0u;j<448u;j+=64u){ let v=x[base+j]; sum+=v*v; }
        sums[i]=sum;
        for(var s=32u;s>0u;s/=2u){
          workgroupBarrier();
          if(i<s){sums[i]+=sums[i+s];}
        }
        workgroupBarrier();
        let scale=inverseSqrt(sums[0]/448.0+1.1920929e-7);
        for(var j=0u;j<448u;j+=64u){y[base+j]=x[base+j]*scale;}
      }`,
    );
  }
  function project(w: QLinear, input: GPUBuffer, output: GPUBuffer, add = false) {
    // Pack four signed bytes per word. Adjacent threads load adjacent columns.
    const packed = new Int8Array(w.q.length);
    for (let o = 0; o < w.out; o++)
      for (let j = 0; j < w.in; j++) packed[((j >> 2) * w.out + o) * 4 + (j & 3)] = w.q[o * w.in + j];
    stage(
      w.out / 64,
      [input, buffer(packed.length / 4, packed), buffer(w.out, w.s), output],
      `
      @group(0) @binding(0) var<storage,read> x: array<vec4f>;
      @group(0) @binding(1) var<storage,read> w: array<u32>;
      @group(0) @binding(2) var<storage,read> scales: array<f32>;
      @group(0) @binding(3) var<storage,read_write> y: array<f32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id:vec3u) {
        let i=id.x; let base=id.y*${input === gate ? 608 : w.in / 4}u;
        var sum=vec4f(0);
        for(var j=0u;j<${w.in / 4}u;j++){
          let bits=w[j*${w.out}u+i];
          let weights=vec4f(bitcast<vec4i>(vec4u(bits)<<vec4u(24,16,8,0))>>vec4u(24));
          sum+=weights*x[base+j];
        }
        y[id.y*${w.out}u+i] ${add ? '+=' : '='} dot(sum,vec4f(1))*scales[i];
      }`,
    );
  }
  for (let l = 0; l < L; l++) {
    const kv = buffer(rows * d * 2);
    norm();
    project(speech.layers[l * 4], normalized, qkv);
    stage(
      H,
      [qkv, rotation, position, kv],
      `
      @group(0) @binding(0) var<storage,read_write> q:array<f32>;
      @group(0) @binding(1) var<storage,read> rot:array<f32>;
      @group(0) @binding(2) var<storage,read> pos:array<u32>;
      @group(0) @binding(3) var<storage,read_write> kv:array<f32>;
      @compute @workgroup_size(32)
      fn main(@builtin(global_invocation_id) id:vec3u){
        let p=pos[0]+id.y; let a=id.y*1344u+id.x/32u*64u+id.x%32u;
        let b=p*448u+id.x/32u*64u+id.x%32u;
        let c=rot[p*64u+id.x%32u]; let s=rot[70400u+p*64u+id.x%32u];
        let u=q[a]; let v=q[a+32u];
        q[a]=u*c+v*s; q[a+32u]=v*c-u*s;
        kv[b]=q[a+448u]*c+q[a+480u]*s; kv[b+32u]=q[a+480u]*c-q[a+448u]*s;
        kv[492800u+b]=q[a+896u]; kv[492832u+b]=q[a+928u];
      }`,
    );
    stage(
      H,
      [qkv, position, kv, attention],
      `
      @group(0) @binding(0) var<storage,read> q:array<vec4f>;
      @group(0) @binding(1) var<storage,read> pos:array<u32>;
      @group(0) @binding(2) var<storage,read> kv:array<vec4f>;
      @group(0) @binding(3) var<storage,read_write> y:array<f32>;
      var<workgroup> scores:array<f32,1100>;
      @compute @workgroup_size(64)
      fn main(@builtin(workgroup_id) g:vec3u,@builtin(local_invocation_index) i:u32){
        let p=pos[0]+g.y; let h=g.x*16u;
        for(var t=i;t<=p;t+=64u){
          var sum=0.0;
          for(var j=0u;j<16u;j++){sum+=dot(q[g.y*336u+h+j],kv[t*112u+h+j]);}
          scores[t]=sum*0.125;
        }
        workgroupBarrier();
        var m=scores[0];
        for(var t=1u;t<=p;t++){m=max(m,scores[t]);}
        var num=0.0; var denom=0.0;
        for(var t=0u;t<=p;t++){
          let w=exp(scores[t]-m);
          num+=w*kv[123200u+t*112u+h+i/4u][i%4u]; denom+=w;
        }
        y[g.y*448u+g.x*64u+i]=num/denom;
      }`,
    );
    project(speech.layers[l * 4 + 1], attention, x, true);
    norm();
    project(speech.layers[l * 4 + 2], normalized, gate);
    stage(
      ff / 64,
      [gate],
      `
      @group(0) @binding(0) var<storage,read_write> gate:array<f32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id:vec3u){
        let i=id.y*2432u+id.x; let a=gate[i];
        gate[i]=a/(1.0+exp(-a))*gate[i+1216u];
      }`,
    );
    project(speech.layers[l * 4 + 3], gate, x, true);
  }
  return async (input: Float32Array, p: number) => {
    const count = input.length / d;
    if (!Number.isInteger(count) || count < 1 || p + count > rows) throw Error('Invalid Woof context');
    device.pushErrorScope('validation');
    device.queue.writeBuffer(position, 0, new Uint32Array([p]));
    device.queue.writeBuffer(x, 0, input as GPUAllowSharedBufferSource);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    for (const { pipeline, group, groups } of commands) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(groups, count);
    }
    pass.end();
    encoder.copyBufferToBuffer(x, (count - 1) * d * 4, read, 0, d * 4);
    device.queue.submit([encoder.finish()]);
    const error = await device.popErrorScope();
    if (error) throw Error(error.message);
    await read.mapAsync(GPUMapMode.READ);
    const output = new Float32Array(read.getMappedRange().slice(0));
    read.unmap();
    if (!output.every(Number.isFinite)) throw Error('Invalid Woof transformer output');
    return output;
  };
}
