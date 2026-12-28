import { CohereAsrFeatureExtractor, CohereAsrTokenizer } from '@huggingface/transformers';
import { Reader } from 'protobufjs/minimal';
import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { TranscribeOptions, TranscriptionResult } from './model.ts';
import type { OrtModule } from '../app/ort-runtime.ts';
import { COHERE_LANGUAGES } from './catalog.ts';

function* lengthFields(bytes: Uint8Array, number: number) {
  const reader = Reader.create(bytes);
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag === number * 8 + 2) yield reader.bytes();
    else reader.skipType(tag & 7);
  }
}

function graphOutputNames(graph: ArrayBuffer | Uint8Array): string[] {
  const bytes = graph instanceof Uint8Array ? graph : new Uint8Array(graph);
  const serialized = lengthFields(bytes, 7).next().value;
  if (!serialized) return [];
  const decoder = new TextDecoder();
  const names: string[] = [];
  for (const output of lengthFields(serialized, 12)) {
    const name = lengthFields(output, 1).next().value;
    if (name) names.push(decoder.decode(name));
  }
  return names;
}

export function cohereEncoderOutputLocations(graph: ArrayBuffer | Uint8Array) {
  return graphOutputNames(graph).includes('last_hidden_state')
    ? { last_hidden_state: 'gpu-buffer' as const } : undefined;
}

export function cohereDecoderOutputLocations(graph: ArrayBuffer | Uint8Array) {
  const outputs = graphOutputNames(graph);
  if (!outputs.includes('logits') || !outputs.some((name) => name.startsWith('present.'))) return undefined;
  return Object.fromEntries([
    ['logits', 'cpu' as const],
    ...outputs.filter((name) => name.startsWith('present.')).map((name) => [name, 'gpu-buffer' as const]),
  ]);
}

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
    const profiler = options.profiler;
    const splitStart = profiler ? performance.now() : 0;
    const pieces = this.processor.split_audio(samples);
    profiler?.add('splitAudio', performance.now() - splitStart);
    profiler?.count('segments', pieces.length);
    const parts: string[] = [];
    let tokenCount = 0;
    let frames = 0;
    for (const audio of pieces) {
      const result = await this.decode(audio, options);
      parts.push(result.text);
      tokenCount += result.tokenCount;
      frames += result.frames;
    }
    const postStart = profiler ? performance.now() : 0;
    const text = parts.join(' ').trim();
    profiler?.add('postprocess', performance.now() - postStart);
    options.onProgress?.({ framesDone: frames, framesTotal: frames });
    options.onPartial?.(text);
    return { text, tokenCount, frames };
  }

  private async decode(audio: Float32Array | Float64Array, options: TranscribeOptions) {
    const profiler = options.profiler;
    const featureStart = profiler ? performance.now() : 0;
    const { input_features, attention_mask } = await this.processor(audio);
    profiler?.add('featureExtraction', performance.now() - featureStart);
    const frames = Number(attention_mask.sum().item());
    profiler?.count('audioFrames', frames);
    const Tensor = this.ort.Tensor;
    const features = new Tensor('float32', (input_features.data as Float32Array).subarray(0, frames * 128), [1, frames, 128]);
    options.signal?.throwIfAborted();
    let hidden: Tensor | undefined;
    const feeds: Record<string, Tensor> = {};
    const owned = new Set<Tensor>();
    let promptIds: Tensor | undefined;
    let tokenTensor: Tensor | undefined;
    try {
      const encoderStart = profiler ? performance.now() : 0;
      const encoderResult = await this.encoder.run({ input_features: features }, ['last_hidden_state'])
        .finally(() => features.dispose());
      profiler?.add('encoder', performance.now() - encoderStart);
      profiler?.count('encoderRuns');
      hidden = encoderResult.last_hidden_state;
      feeds.encoder_hidden_states = hidden;
      const caches = this.decoder.inputMetadata.filter(input => input.name.startsWith('past_key_values.'));
      // Cross-attention caches are produced once by the prompt pass and stay
      // constant for every generated token. Requesting their present outputs
      // on later steps would reallocate and copy the full encoder cache for
      // each token, so only fetch the self-attention cache updates after the
      // prompt pass.
      const stepCaches = caches.filter(cache => cache.name.includes('.decoder.'));
      const stepFetches = [
        'logits',
        ...stepCaches.map(cache => cache.name.replace('past_key_values', 'present')),
      ];
      for (const cache of caches) {
        if (!cache.isTensor) throw new Error('Invalid Cohere cache metadata.');
        const shape = cache.shape.map(n => typeof n === 'number' ? n : 0);
        const empty = cache.type === 'float16'
          ? new Tensor('float16', new Uint16Array(0), shape)
          : new Tensor('float32', new Float32Array(0), shape);
        feeds[cache.name] = empty;
        owned.add(empty);
      }
      promptIds = new Tensor('int64', BigInt64Array.from(this.prompt, BigInt), [1, this.prompt.length]);
      const tokenId = new BigInt64Array(1);
      tokenTensor = new Tensor('int64', tokenId, [1, 1]);
      const out: number[] = [];
      const text = () => this.tokenizer.decode(out, { skip_special_tokens: true }).trim();
      const limit = Math.min(512 - this.prompt.length, Math.ceil(frames / 5) + 24);
      let lastPartialTime = 0;
      const loopStart = profiler ? performance.now() : 0;
      while (out.length < limit) {
        options.signal?.throwIfAborted();
        const prefill = out.length === 0;
        feeds.input_ids = prefill ? promptIds : tokenTensor;
        const decoderStart = profiler ? performance.now() : 0;
        const result = prefill
          ? await this.decoder.run(feeds)
          : await this.decoder.run(feeds, stepFetches);
        profiler?.add('decoder', performance.now() - decoderStart);
        profiler?.count('decoderRuns');
        for (const cache of prefill ? caches : stepCaches) {
          const next = result[cache.name.replace('past_key_values', 'present')];
          if (!next) continue;
          if (!next.size) {
            next.dispose();
            continue;
          }
          const previous = feeds[cache.name];
          feeds[cache.name] = next;
          if (owned.delete(previous)) previous.dispose();
          owned.add(next);
        }
        const logitsTensor = result.logits;
        let token = 0;
        try {
          const logits = logitsTensor.data as Float32Array | Uint16Array;
          const vocab = logitsTensor.dims.at(-1)!;
          const start = logits.length - vocab;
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
        } finally {
          logitsTensor.dispose();
        }
        if (token === 3) break;
        out.push(token);
        profiler?.count('generatedTokens');
        if (out.length % 5 === 0) {
          options.onProgress?.({ framesDone: out.length, framesTotal: limit });
          const now = performance.now();
          if (now - lastPartialTime >= 80) {
            lastPartialTime = now;
            options.onPartial?.(text());
          }
        }
        tokenId[0] = BigInt(token);
      }
      profiler?.add('decodeLoop', performance.now() - loopStart);
      options.signal?.throwIfAborted();
      const postStart = profiler ? performance.now() : 0;
      const transcript = text();
      profiler?.add('tokenDecode', performance.now() - postStart);
      return { text: transcript, tokenCount: out.length, frames };
    } finally {
      promptIds?.dispose();
      tokenTensor?.dispose();
      hidden?.dispose();
      for (const tensor of owned) tensor.dispose();
    }
  }
}
