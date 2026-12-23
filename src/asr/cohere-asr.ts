import { CohereAsrFeatureExtractor, CohereAsrTokenizer } from '@huggingface/transformers';
import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { TranscribeOptions, TranscriptionResult } from './model.ts';
import type { OrtModule } from '../app/ort-runtime.ts';
import { COHERE_LANGUAGES } from './catalog.ts';

/** Cohere 2 Q4 and Q4F16 share the same prompt and tokenizer. Alignment heads are unused. */
export class CohereAsr {
  private readonly processor: CohereAsrFeatureExtractor;
  private readonly tokenizer: CohereAsrTokenizer;
  private readonly prompt: number[];

  constructor(
    private readonly ort: OrtModule,
    private readonly encoder: InferenceSession,
    private readonly decoder: InferenceSession,
    features: string, tokenizer: string, config: string, language: string, clean: boolean,
  ) {
    this.processor = new CohereAsrFeatureExtractor(JSON.parse(features));
    this.tokenizer = new CohereAsrTokenizer(JSON.parse(tokenizer), JSON.parse(config));
    const code = COHERE_LANGUAGES[language] ?? 'unklang';
    const token = this.tokenizer.encode('<|' + code + '|>', { add_special_tokens: false }).at(-1);
    if (token == null) throw new Error('Missing Cohere language token.');
    // Leading space, start of context, start of transcript, punctuation, style, language.
    this.prompt = [13764, 7, 4, 5, clean ? 222 : 221, token];
  }

  async transcribe(samples: Float32Array, options: TranscribeOptions): Promise<TranscriptionResult> {
    options.signal?.throwIfAborted();
    if (!samples.some(value => Math.abs(value) > 1e-6)) return { text: '', tokenCount: 0, frames: 0 };
    const parts: string[] = [];
    let tokenCount = 0;
    let frames = 0;
    for (const audio of this.processor.split_audio(samples)) {
      const result = await this.decode(audio, options);
      parts.push(result.text);
      tokenCount += result.tokenCount;
      frames += result.frames;
    }
    const text = parts.join(' ').trim();
    options.onProgress?.({ framesDone: frames, framesTotal: frames });
    options.onPartial?.(text);
    return { text, tokenCount, frames };
  }

  private async decode(audio: Float32Array | Float64Array, options: TranscribeOptions) {
    const { input_features, attention_mask } = await this.processor(audio);
    const frames = Number(attention_mask.sum().item());
    const Tensor = this.ort.Tensor;
    const features = new Tensor('float32', (input_features.data as Float32Array).subarray(0, frames * 128), [1, frames, 128]);
    options.signal?.throwIfAborted();
    const { last_hidden_state } = await this.encoder.run({ input_features: features }, ['last_hidden_state']);
    const feeds: Record<string, Tensor> = { encoder_hidden_states: last_hidden_state };
    const caches = this.decoder.inputMetadata.filter(input => input.name.startsWith('past_key_values.'));
    for (const cache of caches) {
      if (!cache.isTensor) throw new Error('Invalid Cohere cache metadata.');
      const shape = cache.shape.map(n => typeof n === 'number' ? n : 0);
      feeds[cache.name] = cache.type === 'float16'
        ? new Tensor('float16', new Uint16Array(0), shape)
        : new Tensor('float32', new Float32Array(0), shape);
    }
    let ids = this.prompt;
    const out: number[] = [];
    const text = () => this.tokenizer.decode(out, { skip_special_tokens: true }).trim();
    const limit = Math.min(512 - ids.length, Math.ceil(frames / 5) + 24);
    while (out.length < limit) {
      options.signal?.throwIfAborted();
      feeds.input_ids = new Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]);
      const result = await this.decoder.run(feeds);
      const logits = result.logits.data as Float32Array | Uint16Array;
      const vocab = result.logits.dims.at(-1)!;
      const start = logits.length - vocab;
      let token = 0;
      if (logits instanceof Uint16Array) {
        // Binary16 magnitudes sort as integers, with reversed order for negative values.
        let best = -Infinity;
        for (let i = 0; i < vocab; i++) {
          const bits = logits[start + i];
          const value = bits & 0x8000 ? -(bits & 0x7fff) : bits;
          if (value > best) { best = value; token = i; }
        }
      } else {
        for (let i = 1; i < vocab; i++) {
          if (logits[start + i] > logits[start + token]) token = i;
        }
      }
      if (token === 3) break;
      out.push(token);
      if (out.length % 5 === 0) {
        options.onProgress?.({ framesDone: out.length, framesTotal: limit });
        options.onPartial?.(text());
      }
      // Cross-attention outputs can be empty after the first step. Retain their previous values.
      for (const cache of caches) {
        const next = result[cache.name.replace('past_key_values', 'present')];
        if (next.size) feeds[cache.name] = next;
      }
      ids = [token];
    }
    options.signal?.throwIfAborted();
    return { text: text(), tokenCount: out.length, frames };
  }
}
