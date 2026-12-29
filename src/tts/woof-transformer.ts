// Woof 38M transformer. Keep the eight layers' KV caches resident between frames.
import {
  type WoofEngine,
  type QLinear,
  type TorchRandn,
  encodeText,
  TEMP,
  EOS_THRESHOLD,
  MIN_SECONDS_PER_CHAR,
} from './woof.ts';

export async function transformer(device: GPUDevice, engine: WoofEngine) {
  device.pushErrorScope('out-of-memory');
  device.pushErrorScope('validation');
  try {
    return prepare(device, engine);
  } finally {
    const validation = await device.popErrorScope();
    const memory = await device.popErrorScope();
    if (validation || memory) throw Error((validation ?? memory)!.message);
  }
}

function prepare(device: GPUDevice, engine: WoofEngine) {
  const speech = engine.speech;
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
    position = buffer(4);
  const rotation = buffer(rows * 128, new Float32Array([...speech.cos, ...speech.sin]));
  const read = device.createBuffer({ size: 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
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
      Math.ceil(w.out / 64),
      [input, buffer(packed.length / 4, packed), buffer(w.out, w.s), output, buffer(w.out, w.b ?? undefined)],
      `
      @group(0) @binding(0) var<storage,read> x: array<vec4f>;
      @group(0) @binding(1) var<storage,read> w: array<u32>;
      @group(0) @binding(2) var<storage,read> scales: array<f32>;
      @group(0) @binding(3) var<storage,read_write> y: array<f32>;
      @group(0) @binding(4) var<storage,read> bias:array<f32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id:vec3u) {
        if(id.x>=${w.out}u){return;}
        let i=id.x; let base=id.y*${input === gate ? 608 : w.in / 4}u;
        var sum=vec4f(0);
        for(var j=0u;j<${w.in / 4}u;j++){
          let bits=w[j*${w.out}u+i];
          let weights=vec4f(bitcast<vec4i>(vec4u(bits)<<vec4u(24,16,8,0))>>vec4u(24));
          sum+=weights*x[base+j];
        }
        y[id.y*${w.out}u+i] ${add ? '+=' : '='} dot(sum,vec4f(1))*scales[i]+bias[i];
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
  const blocks = commands.splice(0);
  // Read one stop index per batch. A partial batch rolls back unused random draws.
  // 32 frames halves the readback count while keeping output identical to 16.
  const batch = 32;
  const noise = buffer(batch * 32),
    latent = buffer(rows * 32),
    z = buffer(32);
  const context = buffer(324),
    ada = buffer(4480),
    h = buffer(320),
    y = buffer(320),
    tmp = buffer(640);
  // Dense matrices are transposed once so neighboring invocations read neighboring weights.
  function dense(
    input: GPUBuffer,
    output: GPUBuffer,
    w: Float32Array,
    out: number,
    bias?: Float32Array,
    add = false,
    gelu = false,
  ) {
    const n = w.length / out;
    const transposed = new Float32Array(w.length);
    for (let i = 0; i < out; i++) for (let j = 0; j < n; j++) transposed[j * out + i] = w[i * n + j];
    stage(
      Math.ceil(out / 64),
      [input, buffer(w.length, transposed), buffer(out, bias), output],
      `
      @group(0) @binding(0) var<storage,read> x:array<f32>;
      @group(0) @binding(1) var<storage,read> w:array<f32>;
      @group(0) @binding(2) var<storage,read> b:array<f32>;
      @group(0) @binding(3) var<storage,read_write> y:array<f32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id:vec3u){
        if(id.x>=${out}u){return;}
        var v=0.0;
        for(var j=0u;j<${n}u;j++){v+=x[id.y*${n}u+j]*w[j*${out}u+id.x];}
        v+=b[id.x];
        ${
          gelu
            ? `let a=abs(v)*0.70710678; let t=1.0/(1.0+0.3275911*a);
        let poly=((((1.061405429*t-1.453152027)*t+1.421413741)*t-0.284496736)*t+0.254829592)*t;
        v=0.5*v*(1.0+sign(v)*(1.0-poly*exp(-a*a)));`
            : ''
        }
        y[id.y*${out}u+id.x]${add ? '+=' : '='}v;
      }`,
    );
  }
  // Adaptive layer normalization in the flow head and affine normalization in Mimi.
  function layerNorm(input: GPUBuffer, output: GPUBuffer, params: GPUBuffer, n: number, offset = 0) {
    stage(
      1,
      [input, output, params],
      `
      @group(0) @binding(0) var<storage,read> x:array<f32>;
      @group(0) @binding(1) var<storage,read_write> y:array<f32>;
      @group(0) @binding(2) var<storage,read> a:array<f32>;
      var<workgroup> sums:array<vec2f,64>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id:vec3u){
        let i=id.x;let base=id.y*${n}u;
        var sum=vec2f(0);
        for(var j=i;j<${n}u;j+=64u){let v=x[base+j];sum+=vec2f(v,v*v);}
        sums[i]=sum;
        for(var s=32u;s>0u;s/=2u){
          workgroupBarrier();
          if(i<s){sums[i]+=sums[i+s];}
        }
        workgroupBarrier();
        let m=sums[0]/${n}.0;
        let inv=inverseSqrt(max(0.0,m.y-m.x*m.x)+0.00001);
        for(var j=i;j<${n}u;j+=64u){
          y[base+j]=a[${offset}u+j]+(x[base+j]-m.x)*inv*a[${offset + n}u+j];
        }
      }`,
    );
  }
  norm();
  project(speech.ce, normalized, context);
  stage(
    5,
    [context, position, noise, z],
    `
    @group(0) @binding(0) var<storage,read_write> c:array<f32>;
    @group(0) @binding(1) var<storage,read_write> state:array<u32>;
    @group(0) @binding(2) var<storage,read> noise:array<f32>;
    @group(0) @binding(3) var<storage,read_write> z:array<f32>;
    @compute @workgroup_size(64)
    fn main(@builtin(global_invocation_id) id:vec3u){
      let i=id.x;
      if(i==0u && state[1]>state[2] && c[320]>${Math.log(EOS_THRESHOLD / (1 - EOS_THRESHOLD))}){
        state[3]=min(state[3],state[1]);
      }
      c[i]=c[i]/(1.0+exp(-c[i]));
      if(i<32u){z[i]=noise[(state[1]%${batch}u)*32u+i];}
    }`,
  );
  project(speech.ada, context, ada);
  dense(z, h, speech.hInp.w, 320, speech.hInp.b);
  for (let j = 0; j <= 4; j++) {
    layerNorm(h, y, ada, 320, j * 960);
    if (j === 4) break;
    project(speech.hblocks[2 * j], y, tmp);
    stage(
      10,
      [tmp],
      `
      @group(0) @binding(0) var<storage,read_write> t:array<f32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id:vec3u){let i=id.x;t[i]=t[i]/(1.0+exp(-t[i]));}`,
    );
    project(speech.hblocks[2 * j + 1], tmp, y);
    stage(
      5,
      [h, ada, y],
      `
      @group(0) @binding(0) var<storage,read_write> h:array<f32>;
      @group(0) @binding(1) var<storage,read> a:array<f32>;
      @group(0) @binding(2) var<storage,read> y:array<f32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) id:vec3u){let i=id.x;h[i]+=a[${j * 960 + 640}u+i]*y[i];}`,
    );
  }
  dense(y, z, speech.hOut.w, 32, speech.hOut.b, true);
  stage(
    1,
    [z, latent, position],
    `
    @group(0) @binding(0) var<storage,read> z:array<f32>;
    @group(0) @binding(1) var<storage,read_write> lat:array<f32>;
    @group(0) @binding(2) var<storage,read> state:array<u32>;
    @compute @workgroup_size(32)
    fn main(@builtin(global_invocation_id) id:vec3u){lat[state[1]*32u+id.x]=z[id.x];}`,
  );
  dense(z, x, speech.latIn.w, 448, speech.latIn.b);
  commands.push(...blocks);
  stage(
    1,
    [position],
    `
    @group(0) @binding(0) var<storage,read_write> state:array<u32>;
    @compute @workgroup_size(1) fn main(){state[0]++;state[1]++;}`,
  );
  const frame = commands.splice(0);
  const dec = engine.dec;
  if (dec.D !== 512 || dec.headDim !== 64 || dec.window !== 250) throw Error('Unexpected Mimi geometry');
  const hidden = buffer(rows * 512),
    scratch = buffer(rows * 512),
    wide = buffer(rows * 2048);
  stage(
    1,
    [latent, buffer(64, new Float32Array([...engine.std, ...engine.mean])), scratch],
    `
    @group(0) @binding(0) var<storage,read> lat:array<f32>;
    @group(0) @binding(1) var<storage,read> stats:array<f32>;
    @group(0) @binding(2) var<storage,read_write> y:array<f32>;
    @compute @workgroup_size(32)
    fn main(@builtin(global_invocation_id) id:vec3u){
      let i=id.y*32u+id.x;y[i]=lat[i]*stats[id.x]+stats[32u+id.x];
    }`,
  );
  dense(scratch, hidden, dec.inpW, 512, dec.inpB);
  const angles = new Float32Array(rows * 64);
  for (let t = 0; t < rows; t++)
    for (let k = 0; k < 32; k++) {
      angles[t * 64 + k] = Math.cos(t * dec.invFreq[k]);
      angles[t * 64 + k + 32] = Math.sin(t * dec.invFreq[k]);
    }
  const rope = buffer(angles.length, angles);
  for (const layer of dec.tf) {
    layerNorm(hidden, scratch, buffer(1024, new Float32Array([...layer.ln1b, ...layer.ln1g])), 512);
    dense(scratch, wide, layer.qkv, 1536);
    stage(
      16,
      [wide, rope],
      `
      @group(0) @binding(0) var<storage,read_write> q:array<f32>;
      @group(0) @binding(1) var<storage,read> rot:array<f32>;
      @compute @workgroup_size(32)
      fn main(@builtin(global_invocation_id) id:vec3u){
        let i=id.y*1536u+id.x/32u*64u+id.x%32u;
        let r=id.y*64u+id.x%32u;
        let a=q[i];let b=q[i+32u];
        q[i]=a*rot[r]-b*rot[r+32u];q[i+32u]=b*rot[r]+a*rot[r+32u];
      }`,
    );
    stage(
      8,
      [wide, scratch],
      `
      @group(0) @binding(0) var<storage,read> q:array<vec4f>;
      @group(0) @binding(1) var<storage,read_write> y:array<f32>;
      var<workgroup> scores:array<f32,250>;
      @compute @workgroup_size(64)
      fn main(@builtin(workgroup_id) g:vec3u,@builtin(local_invocation_index) i:u32){
        let first=max(g.y,249u)-249u;let h=g.x*16u;
        for(var t=first+i;t<=g.y;t+=64u){
          var sum=0.0;
          for(var j=0u;j<16u;j++){sum+=dot(q[g.y*384u+h+j],q[t*384u+128u+h+j]);}
          scores[t-first]=sum*0.125;
        }
        workgroupBarrier();
        var m=scores[0];
        for(var t=first+1u;t<=g.y;t++){m=max(m,scores[t-first]);}
        var num=0.0;var denom=0.0;
        for(var t=first;t<=g.y;t++){
          let w=exp(scores[t-first]-m);
          num+=w*q[t*384u+256u+h+i/4u][i%4u];denom+=w;
        }
        y[g.y*512u+g.x*64u+i]=num/denom;
      }`,
    );
    dense(scratch, hidden, layer.o, 512, undefined, true);
    layerNorm(hidden, scratch, buffer(1024, new Float32Array([...layer.ln2b, ...layer.ln2g])), 512);
    dense(scratch, wide, layer.fc1, 2048, undefined, false, true);
    dense(wide, hidden, layer.fc2, 512, undefined, true);
  }
  function run(encoder: GPUCommandEncoder, list: typeof commands, count: number, repeat = 1) {
    const pass = encoder.beginComputePass();
    for (let i = 0; i < repeat; i++)
      for (const { pipeline, group, groups } of list) {
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(groups, count);
      }
    pass.end();
  }
  async function submit(encoder: GPUCommandEncoder, bytes: number) {
    device.queue.submit([encoder.finish()]);
    const error = await device.popErrorScope();
    if (error) throw Error(error.message);
    await read.mapAsync(GPUMapMode.READ, 0, bytes);
    const result = read.getMappedRange(0, bytes).slice(0);
    read.unmap();
    return result;
  }
  return async (text: string, voiceId: string, rng: TorchRandn) => {
    const ids = encodeText(text);
    const voice = engine.voices[voiceId];
    if (!voice) throw Error('Unknown Woof voice');
    const p = voice.length / d + ids.length + 1;
    const limit = Math.min(engine.maxFrames, rows - p);
    if (limit <= 0) throw Error('Woof context exceeded');
    const min = Math.max(3, Math.floor(MIN_SECONDS_PER_CHAR * (engine.fps / 12.5) * ids.length));
    const prefix = new Float32Array(p * d);
    prefix.set(voice);
    ids.forEach((id, i) => prefix.set(speech.textEmb.subarray(id * d, (id + 1) * d), voice.length + i * d));
    prefix.set(speech.bos, (p - 1) * d);
    device.pushErrorScope('validation');
    device.queue.writeBuffer(x, 0, prefix);
    device.queue.writeBuffer(position, 0, new Uint32Array([0, 0, min, limit]));
    const pre = device.createCommandEncoder();
    run(pre, blocks, p);
    pre.copyBufferToBuffer(x, (p - 1) * d * 4, normalized, 0, d * 4);
    pre.copyBufferToBuffer(normalized, 0, x, 0, d * 4);
    device.queue.submit([pre.finish()]);
    device.queue.writeBuffer(position, 0, new Uint32Array([p]));
    let frames = limit;
    for (let start = 0; start < limit; start += batch) {
      if (start) device.pushErrorScope('validation');
      const count = Math.min(batch, limit - start);
      const saved = rng.snapshot();
      const values = new Float32Array(count * 32);
      for (let i = 0; i < count; i++) values.set(rng.randn(32), i * 32);
      for (let i = 0; i < values.length; i++) values[i] *= TEMP;
      device.queue.writeBuffer(noise, 0, values);
      const encoder = device.createCommandEncoder();
      run(encoder, frame, 1, count);
      encoder.copyBufferToBuffer(position, 12, read, 0, 4);
      frames = new Uint32Array(await submit(encoder, 4))[0];
      if (frames < start + count) {
        if (frames < start || !frames) throw Error('Invalid Woof stop position');
        rng.restore(saved);
        for (let i = start; i < frames; i++) rng.randn(32);
        break;
      }
    }
    device.pushErrorScope('validation');
    const encoder = device.createCommandEncoder();
    run(encoder, commands, frames);
    device.queue.submit([encoder.finish()]);
    const error = await device.popErrorScope();
    if (error) throw Error(error.message);
    return { hidden, frames };
  };
}
