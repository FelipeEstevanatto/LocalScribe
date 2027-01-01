import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { OrtModule } from '../app/ort-runtime.ts';

type Feeds = Record<string, Tensor>;

/** Mini's frontend has already reduced the input by 8x. Pad those embeddings
 * and preserve each recording's valid length, which may exclude a final frame. */
export async function encodeMiniRows(
  ort: OrtModule, session: InferenceSession, feeds: Feeds[], limit: number,
): Promise<Feeds[]> {
  if (!Number.isInteger(limit) || limit < 1) throw Error('Invalid encoder batch limit.');
  const ordered = feeds.map((row, index) => ({ row, index, frames: row.hidden_states.dims[1] }));
  ordered.sort((a, b) => b.frames - a.frames);
  const outputs: Feeds[] = new Array(feeds.length);
  const width = 1024;
  for (let start = 0; start < ordered.length; start += limit) {
    const rows = ordered.slice(start, start + limit);
    const size = rows.length;
    if (size === 1) {
      outputs[rows[0].index] = await session.run(rows[0].row);
      continue;
    }
    const frames = rows[0].frames;
    const stride = frames * width;
    const packed = new Float32Array(size * stride);
    const lengths = new BigInt64Array(size);
    rows.forEach(({ row }, i) => {
      packed.set(row.hidden_states.data as Float32Array, i * stride);
      lengths[i] = row.length.data[0] as bigint;
    });
    const hidden = new ort.Tensor('float32', packed, [size, frames, width]);
    const length = new ort.Tensor('int64', lengths, [size]);
    const { encoder_out: encoded } = await session.run({ hidden_states: hidden, length })
      .finally(() => { hidden.dispose(); length.dispose(); });
    try {
      if (encoded.type !== 'float32' || encoded.dims.length !== 3 || encoded.dims[0] !== size ||
          encoded.dims[1] !== frames || encoded.dims[2] !== width) {
        throw Error('Unexpected Fluid Mini encoder batch shape.');
      }
      const data = encoded.data as Float32Array;
      rows.forEach(({ index, frames }, i) => {
        const view = data.subarray(i * stride, i * stride + frames * width);
        outputs[index] = { encoder_out: new ort.Tensor('float32', view, [1, frames, width]) };
      });
    } finally {
      encoded.dispose();
    }
  }
  return outputs;
}
