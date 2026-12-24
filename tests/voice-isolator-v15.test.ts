import { describe, expect, test } from 'bun:test';
import manifestJson from '../src/audio/voice-isolator-v15-manifest.json';
import {
  ISOLATOR_BINS,
  ISOLATOR_CHUNK,
  ISOLATOR_HOP,
  ISOLATOR_N_FFT,
  ISOLATOR_OVERLAP,
  ISOLATOR_RATE,
  applyIsolatorStrength,
  isolateVoice,
  isolateVoiceWindow,
  isolatorFrameCount,
  isolatorIstft,
  isolatorStft,
  isolatorWindowStarts,
} from '../src/audio/voice-isolator-v15-dsp.ts';
import {
  f32ToF16,
  packVoiceIsolatorV15,
  packVoiceIsolatorV15FromRanges,
  parseSafetensorsHeader,
  planVoiceIsolatorRanges,
  voiceIsolatorSourceKeys,
} from '../src/audio/voice-isolator-v15-pack.ts';
import type { Vi15Manifest, Vi15TensorInfo } from '../src/audio/voice-isolator-v15-engine.d.ts';

function signal(length: number): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / ISOLATOR_RATE;
    out[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.1 * Math.sin(2 * Math.PI * 1750 * t);
  }
  return out;
}

function maxError(a: Float32Array, b: Float32Array): number {
  let max = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

describe('voice isolator DSP', () => {
  test('8 second window has 801 STFT frames', () => {
    expect(isolatorFrameCount(ISOLATOR_CHUNK)).toBe(801);
    expect(isolatorFrameCount(ISOLATOR_RATE)).toBe(101);
    expect(isolatorFrameCount(3 * ISOLATOR_RATE)).toBe(301);
    expect(ISOLATOR_HOP).toBe(480);
    expect(ISOLATOR_BINS).toBe(ISOLATOR_N_FFT / 2 + 1);
  });

  test('STFT and iSTFT round trip speech-band audio', () => {
    for (const length of [100, 4800, ISOLATOR_RATE, ISOLATOR_CHUNK]) {
      const x = signal(length);
      const frames = isolatorFrameCount(length);
      const spec = isolatorStft(x);
      expect(spec.length).toBe(frames * ISOLATOR_BINS * 2);
      const y = isolatorIstft(spec, frames, length);
      const error = maxError(x, y as unknown as Float32Array);
      expect(error).toBeLessThan(1e-4);
    }
  });

  test('window plan covers long clips and ends at the clip end', () => {
    expect(isolatorWindowStarts(ISOLATOR_CHUNK)).toEqual([0]);
    expect(isolatorWindowStarts(ISOLATOR_CHUNK + 1)).toEqual([0, 1]);
    expect(isolatorWindowStarts(ISOLATOR_CHUNK + 6 * ISOLATOR_RATE)).toEqual([0, 6 * ISOLATOR_RATE]);
    const length = 15 * ISOLATOR_RATE;
    expect(isolatorWindowStarts(length)).toEqual([0, 6 * ISOLATOR_RATE, 7 * ISOLATOR_RATE]);
  });

  test('zero correction is identity, including overlapping windows', async () => {
    const zero = async (spec: Float32Array) => new Float32Array(spec.length);
    for (const seconds of [1, 9, 15]) {
      const x = signal(seconds * ISOLATOR_RATE);
      const voice = await isolateVoice(x, zero);
      expect(maxError(x, voice)).toBeLessThan(1e-5);
    }
    const one = signal(ISOLATOR_RATE);
    const single = await isolateVoiceWindow(one, zero);
    expect(maxError(one, single)).toBeLessThan(1e-5);
  });

  test('window progress reaches 1 and abort stops between windows', async () => {
    const x = signal(15 * ISOLATOR_RATE);
    const zero = async (spec: Float32Array) => new Float32Array(spec.length);
    const seen: number[] = [];
    await isolateVoice(x, zero, (fraction) => seen.push(fraction));
    expect(seen.at(-1)).toBe(1);
    expect(seen.length).toBeGreaterThan(2);
    const abort = new AbortController();
    let windows = 0;
    await expect(isolateVoice(x, async (spec) => {
      windows += 1;
      abort.abort();
      return new Float32Array(spec.length);
    }, () => {}, abort.signal)).rejects.toThrow();
    expect(windows).toBe(1);
  });

  test('strength blends the background back in at the requested dB', () => {
    const input = new Float32Array([1, -0.5, 0.25]);
    const voice = new Float32Array([0.4, -0.1, 0.05]);
    expect(applyIsolatorStrength(input, voice, 100)).toBe(voice);
    const gentle = applyIsolatorStrength(input, voice, 12);
    const gain = 10 ** (-12 / 20);
    for (let i = 0; i < input.length; i += 1) {
      expect(gentle[i]).toBeCloseTo(voice[i] + gain * (input[i] - voice[i]), 6);
    }
    // A silent voice keeps only the background, 12 dB down.
    const background = applyIsolatorStrength(new Float32Array([1]), new Float32Array([0]), 12);
    expect(20 * Math.log10(background[0])).toBeCloseTo(-12, 4);
  });
});

describe('voice isolator manifest and packing', () => {
  test('manifest covers every STFT bin with 46 bands', () => {
    const manifest = manifestJson as unknown as Vi15Manifest;
    expect(manifest.config.bands.length).toBe(46);
    let start = 0;
    for (const [from, to] of manifest.config.bands) {
      expect(from).toBe(start);
      expect(to).toBeGreaterThan(from);
      start = to;
    }
    expect(start).toBe(ISOLATOR_BINS);
  });

  test('tensor layout fits the packed size and is aligned', () => {
    const manifest = manifestJson as unknown as Vi15Manifest;
    expect(manifest.tensors['enc.b_both']).toBeDefined();
    let end = 0;
    for (const [name, info] of Object.entries(manifest.tensors)) {
      expect(info.offset % 256).toBe(0);
      expect(info.offset + info.bytes).toBeLessThanOrEqual(manifest.bytes);
      const size = info.shape.reduce((a, b) => a * b, 1) * (info.dtype === 'f16' ? 2 : 4);
      expect(info.bytes).toBe(size);
      end = Math.max(end, info.offset + info.bytes);
      expect(info.dtype === 'f16' || info.dtype === 'f32').toBe(true);
      expect(name.length).toBeGreaterThan(0);
    }
    expect(end).toBe(manifest.bytes);
  });

  test('f32ToF16 rounds to nearest even and handles subnormals and overflow', () => {
    expect(f32ToF16(0)).toBe(0x0000);
    expect(f32ToF16(-2)).toBe(0xc000);
    expect(f32ToF16(1)).toBe(0x3c00);
    expect(f32ToF16(0.5)).toBe(0x3800);
    expect(f32ToF16(65504)).toBe(0x7bff);
    expect(f32ToF16(1e-5)).toBe(0x00a8);
    expect(f32ToF16(65536)).toBe(0x7c00);
    // Ties round to the even mantissa.
    expect(f32ToF16(1 + 2 ** -11)).toBe(0x3c00);
    expect(f32ToF16(1 + 3 * 2 ** -11)).toBe(0x3c02);
  });

  test('parseSafetensorsHeader reads length-prefixed JSON', () => {
    const json = new TextEncoder().encode(JSON.stringify({ weight: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }));
    const buffer = new ArrayBuffer(8 + json.length + 4);
    new DataView(buffer).setBigUint64(0, BigInt(json.length), true);
    new Uint8Array(buffer, 8, json.length).set(json);
    const parsed = parseSafetensorsHeader(buffer);
    expect(parsed.dataStart).toBe(8 + json.length);
    expect(parsed.header.weight.shape).toEqual([1]);
    expect(() => parseSafetensorsHeader(new ArrayBuffer(4))).toThrow();
  });

  test('packVoiceIsolatorV15 folds embeddings, transposes weights and lays out decoder heads', () => {
    const W = 2;
    const nb = 2;
    const F = 2;
    const inner = 2;
    const NS = 1;
    const KC = 1;
    const DTR = 1;
    const bands: [number, number][] = [[0, 1], [1, 2]];
    const blocks = ['transformer', 'mamba'];

    const sources: Record<string, { dtype: 'F32'; shape: number[]; values: number[] }> = {};
    const addSource = (key: string, shape: number[], values?: number[]) => {
      const count = shape.reduce((a, b) => a * b, 1);
      sources[key] = { dtype: 'F32', shape, values: values ?? Array.from({ length: count }, (_, i) => i + 1) };
    };
    const outs: [string, 'f16' | 'f32', number[]][] = [];
    const addOut = (name: string, dtype: 'f16' | 'f32', shape: number[]) => outs.push([name, dtype, shape]);

    // Encoder.
    for (let b = 0; b < nb; b += 1) {
      addSource(`encoders.${b}.0.weight`, [2], [0, 0]);
      addSource(`encoders.${b}.0.bias`, [2], [0, 0]);
      addSource(`encoders.${b}.1.weight`, [W, 2], [10 + b, 20 + b, 30 + b, 40 + b]);
      addSource(`encoders.${b}.1.bias`, [W], [1 + b, 2 + b]);
    }
    addSource('band_embedding', [nb, W], [100, 200, 300, 400]);
    addSource('policy_embedding.weight', [2, W], [0.5, 1.5, 9, 9]);
    addOut('enc.ln_w', 'f32', [2 * F]);
    addOut('enc.ln_b', 'f32', [2 * F]);
    addOut('enc.w', 'f16', [2 * F, W]);
    addOut('enc.b', 'f32', [nb, W]);
    addOut('enc.b_both', 'f32', [nb, W]);
    {
      for (const axis of ['t', 'b'] as const) {
        const p = `blk0.${axis}.`;
        const q = `blocks.0.${axis === 't' ? 'time_transformer' : 'band_transformer'}.`;
        const attn = axis === 't' ? 'attn.' : 'self_attn.';
        const pre = axis === 't' ? 'ffn.' : '';
        addSource(q + 'norm1.weight', [W], [1, 1]);
        addSource(q + 'norm1.bias', [W], [0, 0]);
        addSource(q + 'norm2.weight', [W], [1, 1]);
        addSource(q + 'norm2.bias', [W], [0, 0]);
        addSource(q + attn + (axis === 't' ? 'qkv.weight' : 'in_proj_weight'), [3 * W, W]);
        addSource(q + attn + (axis === 't' ? 'qkv.bias' : 'in_proj_bias'), [3 * W]);
        addSource(q + attn + (axis === 't' ? 'proj.' : 'out_proj.') + 'weight', [W, W]);
        addSource(q + attn + (axis === 't' ? 'proj.' : 'out_proj.') + 'bias', [W]);
        addSource(q + pre + (axis === 't' ? '0.weight' : 'linear1.weight'), [4 * W, W]);
        addSource(q + pre + (axis === 't' ? '0.bias' : 'linear1.bias'), [4 * W]);
        addSource(q + pre + (axis === 't' ? '3.weight' : 'linear2.weight'), [W, 4 * W]);
        addSource(q + pre + (axis === 't' ? '3.bias' : 'linear2.bias'), [W]);
        addOut(`${p}ln1_w`, 'f32', [W]); addOut(`${p}ln1_b`, 'f32', [W]);
        addOut(`${p}qkv_w`, 'f16', [W, 3 * W]); addOut(`${p}qkv_b`, 'f32', [3 * W]);
        addOut(`${p}proj_w`, 'f16', [W, W]); addOut(`${p}proj_b`, 'f32', [W]);
        addOut(`${p}ln2_w`, 'f32', [W]); addOut(`${p}ln2_b`, 'f32', [W]);
        addOut(`${p}fc1_w`, 'f16', [W, 4 * W]); addOut(`${p}fc1_b`, 'f32', [4 * W]);
        addOut(`${p}fc2_w`, 'f16', [4 * W, W]); addOut(`${p}fc2_b`, 'f32', [W]);
      }
      for (const axis of ['t', 'b'] as const) {
        const p = `blk1.${axis}.`;
        const q = `blocks.1.${axis === 't' ? 'time_mamba' : 'freq_mamba'}.`;
        for (const [d, sub] of [['f', 'forward_blocks'], ['b', 'backward_blocks']] as const) {
          const m = `${q}${sub}.`;
          addSource(`${m}in_proj.weight`, [2 * inner, W]);
          addSource(`${m}conv1d.weight`, [inner, 1, KC]);
          addSource(`${m}conv1d.bias`, [inner], [5, 6]);
          addSource(`${m}x_proj.weight`, [DTR + 2 * NS, inner]);
          addSource(`${m}dt_proj.weight`, [inner, DTR]);
          addSource(`${m}dt_proj.bias`, [inner], [0.5, 1.5]);
          addSource(`${m}A_log`, [inner, NS], [0, 1]);
          addSource(`${m}D`, [inner], [2, 3]);
          addSource(`${m}out_proj.weight`, [W, inner]);
          addOut(`${p}${d}.in_w`, 'f16', [W, 2 * inner]);
          addOut(`${p}${d}.conv_w`, 'f32', [inner, KC]);
          addOut(`${p}${d}.conv_b`, 'f32', [inner]);
          addOut(`${p}${d}.xproj_w`, 'f16', [inner, DTR + 2 * NS]);
          addOut(`${p}${d}.dt_w`, 'f32', [inner, DTR]);
          addOut(`${p}${d}.dt_b`, 'f32', [inner]);
          addOut(`${p}${d}.A`, 'f32', [inner, NS]);
          addOut(`${p}${d}.D`, 'f32', [inner]);
          addOut(`${p}${d}.out_w`, 'f16', [inner, W]);
        }
        addSource(`${q}output_proj.weight`, [W, 2 * W]);
        addSource(`${q}output_proj.bias`, [W]);
        addSource(`${q}norm.weight`, [W], [1, 1]);
        addSource(`${q}norm.bias`, [W], [0, 0]);
        addOut(`${p}oproj_w`, 'f16', [2 * W, W]); addOut(`${p}oproj_b`, 'f32', [W]);
        addOut(`${p}norm_w`, 'f32', [W]); addOut(`${p}norm_b`, 'f32', [W]);
      }
    }
    // Decoder.
    addSource('denoise_decoder.condition.weight', [2 * W, 2], [0.5, 0, 1, 0, 0.25, 0, 2, 0]);
    addSource('denoise_decoder.condition.bias', [2 * W], [0.1, 0.2, 0.3, 0.4]);
    for (let b = 0; b < nb; b += 1) {
      const h = `denoise_decoder.heads.${b}.`;
      addSource(`${h}0.weight`, [W], [1, 1]);
      addSource(`${h}0.bias`, [W], [0, 0]);
      addSource(`${h}1.weight`, [W, W], [1 + b, 2 + b, 3 + b, 4 + b]);
      addSource(`${h}1.bias`, [W], [b, b]);
      addSource(`${h}3.weight`, [4, W], [1 + b, 2 + b, 3 + b, 4 + b, 5 + b, 6 + b, 7 + b, 8 + b]);
      addSource(`${h}3.bias`, [4], [b, b + 1, b + 2, b + 3]);
    }
    addOut('dec.pre_s', 'f32', [W]); addOut('dec.pre_t', 'f32', [W]);
    addOut('dec.ln_w', 'f32', [nb, W]); addOut('dec.ln_b', 'f32', [nb, W]);
    addOut('dec.w1', 'f16', [nb, W, W]); addOut('dec.b1', 'f32', [nb, W]);
    addOut('dec.w2', 'f16', [W, 4 * F]); addOut('dec.b2', 'f32', [4 * F]);

    // Build the safetensors buffer.
    const header: Record<string, { dtype: 'F32'; shape: number[]; data_offsets: [number, number] }> = {};
    let dataBytes = 0;
    for (const [key, src] of Object.entries(sources)) {
      const bytes = src.values.length * 4;
      header[key] = { dtype: 'F32', shape: src.shape, data_offsets: [dataBytes, dataBytes + bytes] };
      dataBytes += bytes;
    }
    const jsonHeader = new TextEncoder().encode(JSON.stringify(header));
    const headerLength = Math.ceil(jsonHeader.length / 8) * 8;
    const headerBytes = new Uint8Array(headerLength);
    headerBytes.fill(0x20);
    headerBytes.set(jsonHeader);
    const safetensors = new ArrayBuffer(8 + headerLength + dataBytes);
    new DataView(safetensors).setBigUint64(0, BigInt(headerLength), true);
    const rawBytes = new Uint8Array(safetensors);
    rawBytes.set(headerBytes, 8);
    for (const [key, src] of Object.entries(sources)) {
      const [start] = header[key].data_offsets;
      new Float32Array(safetensors, 8 + headerLength + start, src.values.length).set(src.values);
    }

    // Minimal output manifest.
    const tensors: Record<string, Vi15TensorInfo> = {};
    let offset = 0;
    for (const [name, dtype, shape] of outs) {
      offset = Math.ceil(offset / 256) * 256;
      const bytes = shape.reduce((a, b) => a * b, 1) * (dtype === 'f16' ? 2 : 4);
      tensors[name] = { offset, dtype, shape, bytes };
      offset += bytes;
    }
    const manifest = {
      format: 1,
      config: { width: W, heads: 1, bands, blocks, inner, d_state: NS, d_conv: KC, dt_rank: DTR, excl_time: true, excl_band: false, bound: 0.5, n_fft: 2, hop: 1, sample_rate: 48000, chunk_seconds: 8, overlap_seconds: 2, causal: false, lookahead: 0, attn_window: 0 },
      tensors,
      bytes: offset,
    } as unknown as Vi15Manifest;

    // Every source key the range planner asks for exists in the fixture.
    for (const key of voiceIsolatorSourceKeys(manifest)) {
      expect(sources[key]).toBeDefined();
    }
    const parsed = parseSafetensorsHeader(safetensors);
    const plan = planVoiceIsolatorRanges(parsed.header, parsed.dataStart, manifest);
    expect(plan.ranges.length).toBeGreaterThan(0);
    expect(plan.totalBytes).toBeLessThan(safetensors.byteLength);
    const buffers = plan.ranges.map(({ start, end }) => safetensors.slice(start, end));
    const fromRanges = packVoiceIsolatorV15FromRanges(manifest, plan, buffers);

    const packed = packVoiceIsolatorV15(safetensors, manifest);
    expect(new Uint8Array(fromRanges)).toEqual(new Uint8Array(packed));
    const f32 = (name: string) => {
      const info = tensors[name];
      return new Float32Array(packed, info.offset, info.bytes / 4);
    };
    const u16 = (name: string) => {
      const info = tensors[name];
      return new Uint16Array(packed, info.offset, info.bytes / 2);
    };
    const f16 = (v: number) => f32ToF16(v);

    // Encoder folds the band embedding and foreground policy bias.
    expect(Array.from(f32('enc.b'))).toEqual([
      Math.fround(1 + 100 + 0.5), Math.fround(2 + 200 + 1.5),
      Math.fround(1 + 1 + 300 + 0.5), Math.fround(2 + 1 + 400 + 1.5),
    ]);
    // The second policy row is stored beside it for the both-speakers mode.
    expect(Array.from(f32('enc.b_both'))).toEqual([
      Math.fround(1 + 100 + 9), Math.fround(2 + 200 + 9),
      Math.fround(1 + 1 + 300 + 9), Math.fround(2 + 1 + 400 + 9),
    ]);
    // enc.w: [band 0 rows, band 1 rows], each [2*bw, W].
    expect(Array.from(u16('enc.w'))).toEqual([10, 30, 20, 40, 11, 31, 21, 41].map(f16));

    // Time attention stores [in, out] transposed; band attention uses in_proj.
    const qkv = sources['blocks.0.time_transformer.attn.qkv.weight'].values;
    expect(Array.from(u16('blk0.t.qkv_w'))).toEqual(
      Array.from({ length: 12 }, (_, i) => qkv[(i % 6) * 2 + Math.floor(i / 6)]).map(f16),
    );
    // Band attention's F32 qkv weight is [6, 2]; check first row transposed into column 0.
    const bqkv = sources['blocks.0.band_transformer.self_attn.in_proj_weight'].values;
    expect(u16('blk0.b.qkv_w')[0]).toBe(f16(bqkv[0]));
    expect(u16('blk0.b.qkv_w')[1]).toBe(f16(bqkv[2]));
    // Mamba forward projection: [in, out] = [W, 2*inner].
    const inW = sources['blocks.1.time_mamba.forward_blocks.in_proj.weight'].values;
    expect(Array.from(u16('blk1.t.f.in_w'))).toEqual([inW[0], inW[2], inW[4], inW[6], inW[1], inW[3], inW[5], inW[7]].map(f16));
    expect(Array.from(f32('blk1.t.f.conv_w'))).toEqual([1, 2]);
    expect(f32('blk1.t.f.A')[0]).toBeCloseTo(-Math.exp(0), 6);
    expect(f32('blk1.t.f.A')[1]).toBeCloseTo(-Math.exp(1), 6);

    // Decoder condition and heads.
    expect(f32('dec.pre_s')[0]).toBeCloseTo(1 + 0.5 + 0.1, 6);
    expect(f32('dec.pre_s')[1]).toBeCloseTo(1 + 1 + 0.2, 6);
    expect(f32('dec.pre_t')[0]).toBeCloseTo(0.25 + 0.3, 6);
    expect(f32('dec.pre_t')[1]).toBeCloseTo(2 + 0.4, 6);
    const w1 = sources['denoise_decoder.heads.1.1.weight'].values;
    const w1Offset = tensors['dec.w1'].offset / 2;
    const w1Packed = new Uint16Array(packed);
    expect(w1Packed[w1Offset + 4 + 0]).toBe(f16(w1[0]));
    expect(w1Packed[w1Offset + 4 + 1]).toBe(f16(w1[2]));
    expect(w1Packed[w1Offset + 4 + 2]).toBe(f16(w1[1]));
    expect(w1Packed[w1Offset + 4 + 3]).toBe(f16(w1[3]));
    // dec.w2: band 0 at W*4*0, band 1 at W*4*1; original [4, W] transposed to [W, 4].
    const w2Offset = tensors['dec.w2'].offset / 2;
    const w20 = sources['denoise_decoder.heads.0.3.weight'].values;
    const w21 = sources['denoise_decoder.heads.1.3.weight'].values;
    expect(Array.from(w1Packed.subarray(w2Offset, w2Offset + 8))).toEqual(
      [w20[0], w20[2], w20[4], w20[6], w20[1], w20[3], w20[5], w20[7]].map(f16),
    );
    expect(Array.from(w1Packed.subarray(w2Offset + 8, w2Offset + 16))).toEqual(
      [w21[0], w21[2], w21[4], w21[6], w21[1], w21[3], w21[5], w21[7]].map(f16),
    );
    expect(Array.from(f32('dec.b2'))).toEqual([0, 1, 2, 3, 1, 2, 3, 4]);
  });
});
