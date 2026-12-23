import { formats } from './music-spectral.ts';

// Split each channel into 15 (Kim) or 10 (KARA) strided 512-point FFTs.
// One workgroup handles each residue. A second dispatch combines the
// residues, so even the 7680-point transform fits in 4 KiB of shared memory.
export function mdxShaders(id: 'kim' | 'kara', inverse: boolean) {
  const { n, bins, hop, frames } = formats[id];
  const radix = n / 512;
  const common = `
const N = ${n}u;
const R = ${radix}u;
const B = ${bins}u;
const F = ${frames}u;
@group(0) @binding(0) var<storage,read> table: array<vec4f>;
fn product(a: vec2f,b: vec2f) -> vec2f {
  return vec2f(a.x*b.x-a.y*b.y,a.x*b.y+a.y*b.x);
}
`;
  const load = inverse
    ? `
  // Rebuild the conjugated spectrum, zero-filling discarded high bins.
  let k = min(i,N-i);
  if(k>=B) {return vec2f(0);}
  let offset = (channel*2u*B+k)*F+frame;
  let im = select(data[offset+B*F],-data[offset+B*F],i<=N/2u);
  return vec2f(data[offset],select(im,0.0,k==0u));`
    : `
  let t = u32(abs(i32(frame*${hop}u+i)-${n / 2}));
  let j = min(t,${2 * (frames - 1) * hop - 2}u-t);
  return vec2f(data[j*2u+channel]*table[i].z,0.0);`;
  const split =
    common +
    `
@group(0) @binding(1) var<storage,read> data: array<f32>;
@group(0) @binding(2) var<storage,read_write> parts: array<vec2f>;
var<workgroup> z: array<vec2f,512>;
fn loadSample(i:u32,frame:u32,channel:u32) -> vec2f {
  ${load}
}
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) id: vec3u,@builtin(local_invocation_index) lane:u32) {
  let frame = id.x/R;
  let r = id.x%R;
  for(var i=lane;i<512u;i+=256u) {
    z[reverseBits(i)>>23u] = loadSample(i*R+r,frame,id.y);
  }
  for(var width=1u;width<512u;width*=2u) {
    workgroupBarrier();
    let k = lane%width;
    let a = 2u*lane-k;
    let b = a+width;
    let p = product(table[k*(N/2u/width)].xy,z[b]);
    let u = z[a];
    z[a] = u+p;
    z[b] = u-p;
  }
  workgroupBarrier();
  let base = (id.y*F*R+id.x)*512u;
  parts[base+lane] = z[lane];
  parts[base+lane+256u] = z[lane+256u];
}`;
  const store = inverse
    ? `
  data[(id.y*F+frame)*N+k] = sum.x*table[k].z;`
    : `
  // MDX expects left real, left imaginary, right real, right imaginary.
  let offset = (id.y*2u*B+k)*F+frame;
  data[offset] = select(sum.x,0.0,k<3u);
  data[offset+B*F] = select(sum.y,0.0,k<3u);`;
  const combine =
    common +
    `
@group(0) @binding(1) var<storage,read> parts: array<vec2f>;
@group(0) @binding(2) var<storage,read_write> data: array<f32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let frame = id.x/${inverse ? 'N' : 'B'};
  let k = id.x%${inverse ? 'N' : 'B'};
  let base = (id.y*F+frame)*N+(k%512u);
  var sum = vec2f(0);
  for(var r=0u;r<R;r++) {
    sum += product(parts[base+r*512u],table[(r*k)%N].xy);
  }
  ${store}
}`;
  return [split, combine];
}
