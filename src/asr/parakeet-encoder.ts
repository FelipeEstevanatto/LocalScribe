import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { OrtModule } from '../app/ort-runtime.ts';

type Feeds = Record<string, Tensor>;

// ONNX Runtime WebGPU softmax packs the last dimension into 4, 2 or 1
// components. Changing that width changes its reduction order. Differences
// can accumulate through the 24 quantized layers and alter word boundaries.
export function attentionWidth(frames: number) {
  const steps = Math.ceil(frames / 8);
  return steps % 4 === 0 ? 4 : steps % 2 === 0 ? 2 : 1;
}

// On the five-minute fixture, batching 26-33 second segments slowed both
// variants. Keep the app below that range (256 steps at 80 ms each).
const MAX_STEPS = 256;

// Keep the ordinary serial scheduling when there cannot be a short pair.
// It overlaps GPU inference with CPU feature extraction for the next clip.
export function canGroupParakeet(clips: Float32Array[]) {
  const short = clips.filter(clip => Math.floor(clip.length / 160) <= MAX_STEPS * 8);
  return short.length >= 2;
}

type GroupOptions = { maxSteps?: number; aligned?: boolean };

export function parakeetGroups(feeds: Feeds[], limit: number, { maxSteps = MAX_STEPS, aligned = true }: GroupOptions = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw Error('Invalid Parakeet encoder limit.');
  const ordered = feeds.map((row, index) => ({ row, index, frames: row.audio_signal.dims[2] }));
  ordered.sort((a, b) => b.frames - a.frames);
  const groups: (typeof ordered)[] = [];
  for (const item of ordered) {
    const group = groups.find(rows => rows.length < limit && rows[0].frames <= maxSteps * 8 && (!aligned ||
      (attentionWidth(rows[0].frames) === attentionWidth(item.frames) && rows[0].frames <= item.frames * 1.5)));
    if (group) group.push(item);
    else groups.push([item]);
  }
  return groups;
}

/** Parakeet takes channel-first log-mels and returns channel-first embeddings. */
export async function encodeParakeetRows(
  { Tensor }: OrtModule, session: InferenceSession, feeds: Feeds[], limit: number, options?: GroupOptions,
): Promise<Feeds[]> {
  const outputs: Feeds[] = new Array(feeds.length);
  for (const rows of parakeetGroups(feeds, limit, options)) {
    const size = rows.length;
    if (size === 1) {
      outputs[rows[0].index] = await session.run(rows[0].row);
      continue;
    }
    const max = rows[0].frames;
    const data = new Float32Array(size * 128 * max);
    const lengths = new BigInt64Array(size);
    rows.forEach(({ row, frames }, i) => {
      const src = row.audio_signal.data as Float32Array;
      for (let c = 0; c < 128; c++) {
        data.set(src.subarray(c * frames, (c + 1) * frames), (i * 128 + c) * max);
      }
      lengths[i] = row.length.data[0] as bigint;
    });
    const audio = new Tensor('float32', data, [size, 128, max]);
    const length = new Tensor('int64', lengths, [size]);
    const { outputs: hidden, encoded_lengths: counts } = await session.run({ audio_signal: audio, length })
      .finally(() => { audio.dispose(); length.dispose(); });
    try {
      const [batch, channels, stride] = hidden.dims;
      if (hidden.type !== 'float32' || batch !== size || channels !== 1024 || counts.size !== size) {
        throw Error('Unexpected Parakeet encoder batch shape.');
      }
      const src = hidden.data as Float32Array;
      rows.forEach(({ index, frames }, i) => {
        const steps = Number(counts.data[i]);
        if (steps !== Math.ceil(frames / 8) || steps > stride) throw Error('Unexpected encoded length ' + steps);
        const row = new Float32Array(channels * steps);
        for (let c = 0; c < channels; c++) {
          const offset = (i * channels + c) * stride;
          row.set(src.subarray(offset, offset + steps), c * steps);
        }
        outputs[index] = {
          outputs: new Tensor('float32', row, [1, channels, steps]),
          encoded_lengths: new Tensor('int64', BigInt64Array.of(BigInt(steps)), [1]),
        };
      });
    } finally {
      hidden.dispose();
      counts.dispose();
    }
  }
  return outputs;
}
