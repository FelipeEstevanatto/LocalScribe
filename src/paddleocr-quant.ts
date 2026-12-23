/// <reference lib="esnext.float16" />
import { quantizedCache, quantizedSizes, PADDLEOCR_VL_GRAPH_BYTES as original } from './paddleocr-vl-storage';
import type { PaddleExport } from './paddleocr-vl';

const block = 64;
function halves() {
  const Half = globalThis.Float16Array;
  if (!Half) throw Error('Quantized OCR requires a browser with Float16Array.');
  return Half;
}

export function packedRows(data: ArrayBuffer, length: number) {
  const Half = halves();
  const count = Math.ceil(length / block);
  if (data.byteLength !== length + 2 * count) throw Error('Incorrect Q8 weight length');
  const scales = new Half(data, 0, count);
  const q = new Int8Array(data, 2 * count);
  return (offset: number, out: Float16Array) => {
    if (!Number.isInteger(offset) || offset < 0 || offset % block || offset + out.length > length)
      throw Error('Invalid Q8 range');
    for (let i = 0; i < out.length; i += block) {
      const scale = scales[(offset + i) / block];
      const end = Math.min(i + block, out.length);
      for (let j = i; j < end; j++) out[j] = q[offset + j] * scale;
    }
  };
}

// The pinned token graph consists only of Gather and a cast to float32.
// Expand the requested rows with the same FP16 rounding and retain the packed table.
export function tokenLookup(data: ArrayBuffer, width: number) {
  const Half = halves();
  const row = new Half(width);
  const read = packedRows(data, original.embed_tokens[1] / 2);
  return (ids: number[]) => {
    const result = new Float32Array(ids.length * width);
    ids.forEach((id, i) => {
      read(id * width, row);
      result.set(row, i * width);
    });
    return result;
  };
}

export function quantizedExport(source: string, profile: 'q4' | 'q8'): PaddleExport {
  const decoder = profile === 'q4';
  const sizes = quantizedSizes(profile);
  return {
    cache: quantizedCache(profile),
    source,
    sizes,
    lookup: tokenLookup,
    unpack(name, data) {
      if (decoder && name === 'decoder') return data;
      const length = original[name][1] / 2;
      const Half = halves();
      const out = new Half(length);
      packedRows(data, length)(0, out);
      return out.buffer as ArrayBuffer;
    },
  };
}
