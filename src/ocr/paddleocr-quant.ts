/// <reference lib="esnext.float16" />
import { quantizedCache, quantizedSizes, PADDLEOCR_VL_GRAPH_BYTES as original } from './paddleocr-vl-storage.ts';
import type { PaddleExport } from './paddleocr-vl.ts';

const block = 64;
function halves() {
  const Half = globalThis.Float16Array;
  if (!Half) throw Error('Quantized OCR requires a browser with Float16Array.');
  return Half;
}

// Stage complete blocks across arbitrary response chunks. Write the scale
// header last so memory stays bounded even for the 878 MB vision graph.
export async function packStream(
  input: ReadableStream<Uint8Array>,
  writer: FileSystemWritableFileStream,
  bytes: number,
) {
  const Half = halves();
  const scales = new Half(Math.ceil(bytes / 128));
  const buffer = new Uint8Array(1024 * 1024);
  let used = 0,
    processed = 0;
  async function flush() {
    const data = new Half(buffer.buffer, 0, used / 2);
    const packed = new Int8Array(data.length);
    for (let i = 0; i < data.length; i += block) {
      const end = Math.min(i + block, data.length);
      let peak = 0;
      for (let j = i; j < end; j++) peak = Math.max(peak, Math.abs(data[j]));
      const index = (processed + i) / block;
      scales[index] = peak / 127;
      const inv = 1 / (scales[index] || 1);
      for (let j = i; j < end; j++) packed[j] = Math.max(-127, Math.min(127, Math.round(data[j] * inv)));
    }
    await writer.write({ type: 'write', position: scales.byteLength + processed, data: packed });
    processed += data.length;
    used = 0;
  }
  try {
    await input.pipeTo(
      new WritableStream({
        async write(chunk: Uint8Array) {
          for (let i = 0; i < chunk.length; ) {
            const n = Math.min(buffer.length - used, chunk.length - i);
            buffer.set(chunk.subarray(i, i + n), used);
            used += n;
            i += n;
            if (used === buffer.length) await flush();
          }
        },
      }),
    );
    if (processed * 2 + used !== bytes) throw Error('Incomplete FP16 data');
    if (used) await flush();
    await writer.write({ type: 'write', position: 0, data: new Uint8Array(scales.buffer) });
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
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
