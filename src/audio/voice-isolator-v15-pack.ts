/**
 * Repack the official inworld/voice-isolator-v1.5 safetensors checkpoint into
 * the compact float16/float32 blob read by voice-isolator-v15-engine.js.
 *
 * Only the 64M-parameter foreground speech network is kept; the gated vocals
 * branch is skipped. Large matrices are stored as float16, norms, biases and
 * Mamba recurrence parameters stay float32. Foreground policy and band
 * embeddings are folded into the encoder biases.
 */
import type { Vi15Manifest, Vi15TensorInfo } from './voice-isolator-v15-engine.d.ts';

interface SafeTensor {
  dtype: string;
  shape: number[];
  data_offsets: [number, number];
}

type SafeHeader = Record<string, SafeTensor>;

const F32 = new Float32Array(1);
const U32 = new Uint32Array(F32.buffer);

/** IEEE-754 float32 to binary16, round-to-nearest-even. */
export function f32ToF16(value: number): number {
  F32[0] = value;
  const bits = U32[0];
  const sign = (bits >>> 16) & 0x8000;
  let exp = ((bits >>> 23) & 0xff) - 127 + 15;
  let mant = bits & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    const half = mant | 0x800000;
    const shift = 14 - exp;
    const rounded = half + (1 << (shift - 1)) - 1 + ((half >>> shift) & 1);
    return sign | (rounded >>> shift);
  }
  if (exp >= 31) return sign | 0x7c00;
  const rounded = mant + 0x0fff + ((mant >>> 13) & 1);
  return sign | ((exp << 10) + (rounded >>> 13));
}

export function parseSafetensorsHeader(buffer: ArrayBuffer): { header: SafeHeader; dataStart: number } {
  if (buffer.byteLength < 8) throw new Error('The voice isolator weights are truncated.');
  const view = new DataView(buffer);
  const low = view.getUint32(0, true);
  const high = view.getUint32(4, true);
  const length = high * 0x1_0000_0000 + low;
  if (!Number.isSafeInteger(length) || length + 8 > buffer.byteLength) {
    throw new Error('The voice isolator weights have an invalid header.');
  }
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, length))) as SafeHeader;
  return { header, dataStart: 8 + length };
}

export function packVoiceIsolatorV15(buffer: ArrayBuffer, manifest: Vi15Manifest): ArrayBuffer {
  const { header, dataStart } = parseSafetensorsHeader(buffer);
  const bytes = new Uint8Array(manifest.bytes);
  const out32 = new Float32Array(bytes.buffer);
  const out16 = new Uint16Array(bytes.buffer);

  const get = (key: string): Float32Array => {
    const info = header[key];
    if (!info || info.dtype !== 'F32') throw new Error(`Missing float32 weight ${key}.`);
    const [start, end] = info.data_offsets;
    const count = (end - start) / 4;
    if (!Number.isInteger(count) || dataStart + end > buffer.byteLength) {
      throw new Error(`Invalid weight range for ${key}.`);
    }
    return new Float32Array(buffer, dataStart + start, count);
  };
  const put32 = (info: Vi15TensorInfo, src: Float32Array): void => {
    const offset = info.offset / 4;
    if (offset + src.length > out32.length) throw new Error(`Output overflow at ${info.bytes}.`);
    out32.set(src, offset);
  };
  const putTransposed16 = (info: Vi15TensorInfo, src: Float32Array, rows: number, cols: number): void => {
    const offset = info.offset / 2;
    if (src.length !== rows * cols || offset + src.length > out16.length) {
      throw new Error(`Invalid transposed weight for ${info.bytes}.`);
    }
    for (let k = 0; k < rows; k += 1) {
      for (let n = 0; n < cols; n += 1) out16[offset + k * cols + n] = f32ToF16(src[n * rows + k]);
    }
  };

  const bands = manifest.config.bands;
  const nb = bands.length;
  const F = manifest.config.n_fft / 2 + 1;
  const W = manifest.config.width;
  const inner = manifest.config.inner;
  const NS = manifest.config.d_state;

  // Encoder: concatenated per-band layer norms and linear maps; fold the
  // learned band embedding and foreground policy row into each band's bias.
  const lnW = new Float32Array(2 * F);
  const lnB = new Float32Array(2 * F);
  const encW = new Float32Array(2 * F * W);
  const encB = new Float32Array(nb * W);
  const bandEmbedding = get('band_embedding');
  const policy = get('policy_embedding.weight');
  let cursor2 = 0;
  let cursorW = 0;
  for (let b = 0; b < nb; b += 1) {
    const w = get(`encoders.${b}.0.weight`);
    const bias = get(`encoders.${b}.0.bias`);
    const linear = get(`encoders.${b}.1.weight`);
    const linearBias = get(`encoders.${b}.1.bias`);
    lnW.set(w, cursor2);
    lnB.set(bias, cursor2);
    // linear is [out=W, in=2*bw]; store transposed [2*bw, W].
    const bw = linear.length / W;
    for (let r = 0; r < W; r += 1) {
      for (let c = 0; c < bw; c += 1) encW[cursorW + c * W + r] = linear[r * bw + c];
    }
    cursorW += bw * W;
    cursor2 += w.length;
    for (let c = 0; c < W; c += 1) encB[b * W + c] = linearBias[c] + bandEmbedding[b * W + c] + policy[c];
  }
  put32(manifest.tensors['enc.ln_w'], lnW);
  put32(manifest.tensors['enc.ln_b'], lnB);
  {
    const info = manifest.tensors['enc.w'];
    const offset = info.offset / 2;
    for (let i = 0; i < encW.length; i += 1) out16[offset + i] = f32ToF16(encW[i]);
  }
  put32(manifest.tensors['enc.b'], encB);

  // Backbone blocks.
  manifest.config.blocks.forEach((kind, bi) => {
    if (kind === 'transformer') {
      for (const axis of ['t', 'b'] as const) {
        const prefix = `blocks.${bi}.${axis === 't' ? 'time_transformer' : 'band_transformer'}.`;
        const attn = axis === 't' ? 'attn.' : 'self_attn.';
        const fc1 = axis === 't' ? 'ffn.0' : 'linear1';
        const fc2 = axis === 't' ? 'ffn.3' : 'linear2';
        put32(manifest.tensors[`blk${bi}.${axis}.ln1_w`], get(prefix + 'norm1.weight'));
        put32(manifest.tensors[`blk${bi}.${axis}.ln1_b`], get(prefix + 'norm1.bias'));
        putTransposed16(
          manifest.tensors[`blk${bi}.${axis}.qkv_w`],
          get(prefix + attn + (axis === 't' ? 'qkv.weight' : 'in_proj_weight')),
          W, 3 * W,
        );
        put32(manifest.tensors[`blk${bi}.${axis}.qkv_b`], get(prefix + attn + (axis === 't' ? 'qkv.bias' : 'in_proj_bias')));
        const outProj = axis === 't' ? 'attn.proj' : 'self_attn.out_proj';
        putTransposed16(manifest.tensors[`blk${bi}.${axis}.proj_w`], get(prefix + outProj + '.weight'), W, W);
        put32(manifest.tensors[`blk${bi}.${axis}.proj_b`], get(prefix + outProj + '.bias'));
        put32(manifest.tensors[`blk${bi}.${axis}.ln2_w`], get(prefix + 'norm2.weight'));
        put32(manifest.tensors[`blk${bi}.${axis}.ln2_b`], get(prefix + 'norm2.bias'));
        putTransposed16(manifest.tensors[`blk${bi}.${axis}.fc1_w`], get(prefix + fc1 + '.weight'), W, 4 * W);
        put32(manifest.tensors[`blk${bi}.${axis}.fc1_b`], get(prefix + fc1 + '.bias'));
        putTransposed16(manifest.tensors[`blk${bi}.${axis}.fc2_w`], get(prefix + fc2 + '.weight'), 4 * W, W);
        put32(manifest.tensors[`blk${bi}.${axis}.fc2_b`], get(prefix + fc2 + '.bias'));
      }
    } else {
      for (const axis of ['t', 'b'] as const) {
        const prefix = `blocks.${bi}.${axis === 't' ? 'time_mamba' : 'freq_mamba'}.`;
        for (const d of ['f', 'b'] as const) {
          const m = prefix + (d === 'f' ? 'forward_blocks.' : 'backward_blocks.');
          putTransposed16(manifest.tensors[`blk${bi}.${axis}.${d}.in_w`], get(m + 'in_proj.weight'), W, 2 * inner);
          put32(manifest.tensors[`blk${bi}.${axis}.${d}.conv_w`], get(m + 'conv1d.weight'));
          put32(manifest.tensors[`blk${bi}.${axis}.${d}.conv_b`], get(m + 'conv1d.bias'));
          putTransposed16(manifest.tensors[`blk${bi}.${axis}.${d}.xproj_w`], get(m + 'x_proj.weight'), inner, manifest.config.dt_rank + 2 * NS);
          put32(manifest.tensors[`blk${bi}.${axis}.${d}.dt_w`], get(m + 'dt_proj.weight'));
          put32(manifest.tensors[`blk${bi}.${axis}.${d}.dt_b`], get(m + 'dt_proj.bias'));
          const aLog = get(m + 'A_log');
          const a = new Float32Array(aLog.length);
          for (let i = 0; i < a.length; i += 1) a[i] = -Math.exp(aLog[i]);
          put32(manifest.tensors[`blk${bi}.${axis}.${d}.A`], a);
          put32(manifest.tensors[`blk${bi}.${axis}.${d}.D`], get(m + 'D'));
          putTransposed16(manifest.tensors[`blk${bi}.${axis}.${d}.out_w`], get(m + 'out_proj.weight'), inner, W);
        }
        putTransposed16(manifest.tensors[`blk${bi}.${axis}.oproj_w`], get(prefix + 'output_proj.weight'), 2 * W, W);
        put32(manifest.tensors[`blk${bi}.${axis}.oproj_b`], get(prefix + 'output_proj.bias'));
        put32(manifest.tensors[`blk${bi}.${axis}.norm_w`], get(prefix + 'norm.weight'));
        put32(manifest.tensors[`blk${bi}.${axis}.norm_b`], get(prefix + 'norm.bias'));
      }
    }
  });

  // Decoder: condition scale/shift plus per-band heads.
  const condWeight = get('denoise_decoder.condition.weight');
  const condBias = get('denoise_decoder.condition.bias');
  const preS = new Float32Array(W);
  const preT = new Float32Array(W);
  for (let c = 0; c < W; c += 1) {
    preS[c] = 1 + condWeight[c * 2] + condBias[c];
    preT[c] = condWeight[(W + c) * 2] + condBias[W + c];
  }
  put32(manifest.tensors['dec.pre_s'], preS);
  put32(manifest.tensors['dec.pre_t'], preT);

  const decLnW = new Float32Array(nb * W);
  const decLnB = new Float32Array(nb * W);
  const decB1 = new Float32Array(nb * W);
  const decW1 = manifest.tensors['dec.w1'];
  const decW1Offset = decW1.offset / 2;
  const decW2 = new Uint16Array(W * 4 * F);
  const decB2 = new Float32Array(4 * F);
  for (let b = 0; b < nb; b += 1) {
    const h = `denoise_decoder.heads.${b}.`;
    decLnW.set(get(h + '0.weight'), b * W);
    decLnB.set(get(h + '0.bias'), b * W);
    const w1 = get(h + '1.weight');
    for (let r = 0; r < W; r += 1) {
      for (let c = 0; c < W; c += 1) out16[decW1Offset + b * W * W + c * W + r] = f32ToF16(w1[r * W + c]);
    }
    decB1.set(get(h + '1.bias'), b * W);
    const [s, e] = bands[b];
    const bw = e - s;
    const w2 = get(h + '3.weight');
    // Engine reads a contiguous [W, 4*bw] block at element offset W*4*s.
    for (let r = 0; r < W; r += 1) {
      for (let c = 0; c < 4 * bw; c += 1) decW2[W * 4 * s + r * 4 * bw + c] = f32ToF16(w2[c * W + r]);
    }
    decB2.set(get(h + '3.bias'), 4 * s);
  }
  put32(manifest.tensors['dec.ln_w'], decLnW);
  put32(manifest.tensors['dec.ln_b'], decLnB);
  out16.set(decW2, manifest.tensors['dec.w2'].offset / 2);
  put32(manifest.tensors['dec.b1'], decB1);
  put32(manifest.tensors['dec.b2'], decB2);

  return bytes.buffer;
}
