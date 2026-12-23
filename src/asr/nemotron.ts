import { computeNemoLogMel } from './mel.ts';
import { nemotronPrompt } from './nemotron-languages.ts';
import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { OrtModule } from '../app/ort-runtime.ts';
import type { TranscribeOptions } from './model.ts';

const BLANK = 13087;
const STEP = 56;
const LEFT = 9;

/** Pinned 560 ms streaming RNNT export. Each file segment starts with empty caches. */
export class Nemotron {
  private readonly vocab: string[];

  constructor(
    private readonly ort: OrtModule,
    private readonly encoder: InferenceSession,
    private readonly decoder: InferenceSession,
    private readonly joint: InferenceSession,
    vocabulary: string,
    private readonly language: string,
  ) {
    this.vocab = vocabulary.split(/\r?\n/);
    if (this.vocab[BLANK] !== '<blank>') throw new Error('Invalid Nemotron vocabulary.');
  }

  async transcribe(audio: Float32Array, options: TranscribeOptions) {
    const T = this.ort.Tensor;
    const float = (dims: number[], data = new Float32Array(dims.reduce((a, b) => a * b))) =>
      new T('float32', data, dims);
    const int = (value: number, dims = [1]) => new T('int64', BigInt64Array.of(BigInt(value)), dims);
    options.signal?.throwIfAborted();
    if (!audio.some(v => Math.abs(v) > 1e-6)) return { text: '', tokenCount: 0, frames: 0 };
    const { data, frames } = computeNemoLogMel(audio, { normalize: false, layout: 'time-first' });
    let channel: Tensor = float([1, 24, 56, 1024]);
    let time: Tensor = float([1, 24, 1024, 8]);
    let length: Tensor = int(0);
    let hidden: Tensor = float([2, 1, 640]);
    let cell: Tensor = float([2, 1, 640]);
    let prediction: Record<string, Tensor> | null = null;
    let token = BLANK;
    const langId = int(nemotronPrompt(this.language));
    const tokens: number[] = [];
    const transcript = () => tokens.map(id => this.vocab[id]).join('')
      .replace(/<(?:[a-z]{2,3}-[A-Z]{2}|unk)>/g, '').replaceAll('▁', ' ').trim();

    // Pad the last chunk and flush one extra step for the encoder's right context.
    for (let frame = 0; frame < frames + STEP; frame += STEP) {
      options.signal?.throwIfAborted();
      const chunk = new Float32Array((LEFT + STEP) * 128);
      chunk.set(data.subarray(Math.max(frame - LEFT, 0) * 128, (frame + STEP) * 128), frame ? 0 : LEFT * 128);
      const result = await this.encoder.run({
        audio_signal: float([1, LEFT + STEP, 128], chunk),
        length: int(LEFT + STEP), lang_id: langId,
        cache_last_channel: channel, cache_last_time: time, cache_last_channel_len: length,
      });
      channel = result.cache_last_channel_next;
      time = result.cache_last_time_next;
      length = result.cache_last_channel_len_next;
      for (let step = 0; step < 7; step++) {
        const vector = (result.outputs.data as Float32Array).slice(step * 1024, (step + 1) * 1024);
        for (let symbol = 0; symbol < 10; symbol++) {
          options.signal?.throwIfAborted();
          prediction ??= await this.decoder.run({ targets: int(token, [1, 1]), h_in: hidden, c_in: cell });
          const joined = await this.joint.run({
            encoder_output: float([1, 1, 1024], vector),
            decoder_output: float([1, 1, 640], prediction.decoder_output.data as Float32Array<ArrayBuffer>),
          });
          const logits = joined.joint_output.data as Float32Array;
          let best = 0;
          for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
          if (best === BLANK) break;
          tokens.push(best);
          token = best;
          hidden = prediction.h_out;
          cell = prediction.c_out;
          prediction = null;
        }
      }
      options.onProgress?.({ framesDone: Math.min(frames, frame + STEP), framesTotal: frames });
      options.onPartial?.(transcript());
    }
    return { text: transcript(), tokenCount: tokens.length, frames };
  }
}
