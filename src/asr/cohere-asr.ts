import { CohereAsrFeatureExtractor, CohereAsrTokenizer } from '@huggingface/transformers';
import { cohereEncoderFeeds, cohereEncoderLimit } from './cohere-encoder.ts';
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
    private readonly encoderBatchSize = 2,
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
      const [result] = await this.decode([audio], options);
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

  async transcribeBatch(clips: Float32Array[], options: TranscribeOptions): Promise<TranscriptionResult[]> {
    options.signal?.throwIfAborted();
    if (!clips.length || clips.length > 16 || clips.some(c => c.length > 35 * 16000)) {
      throw Error('Invalid Cohere batch size or segment length.');
    }
    // Keep silent segments in their original positions without feeding them to the graph.
    const active = clips.flatMap((clip, i) =>
      clip.some(x => Number.isFinite(x) && Math.abs(x) > 1e-5) ? [i] : []);
    const results = clips.map(() => ({ text: '', tokenCount: 0, frames: 0 }));
    if (active.length) {
      const decoded = await this.decode(active.map(i => clips[i]), {
        ...options, onPartial: active[0] === 0 ? options.onPartial : undefined,
      });
      active.forEach((index, i) => { results[index] = decoded[i]; });
    }
    return results;
  }

  private async encode(
    clips: (Float32Array | Float64Array)[], options: TranscribeOptions, owned: Set<Tensor>,
  ) {
    const { profiler } = options;
    const rows = [];
    for (const [index, audio] of clips.entries()) {
      options.signal?.throwIfAborted();
      const start = profiler ? performance.now() : 0;
      const { input_features, attention_mask } = await this.processor(audio);
      profiler?.add('featureExtraction', performance.now() - start);
      const frames = Number(attention_mask.sum().item());
      profiler?.count('audioFrames', frames);
      rows.push({ index, frames, data: (input_features.data as Float32Array).subarray(0, frames * 128) });
    }
    const bias = this.encoder.inputMetadata.find(input => input.name === 'attention_bias');
    const dynamic = bias?.isTensor;
    const half = dynamic && bias.type === 'float16';
    const encoded: { hidden: Tensor; frames: number; length: number; offset: number }[] = [];
    let size = 1;
    if (dynamic && rows.length > 1) {
      rows.sort((a, b) => b.frames - a.frames);
      const device = await this.ort.env.webgpu.device;
      size = cohereEncoderLimit(this.encoderBatchSize, rows[0].frames, Boolean(half), device.limits.maxStorageBufferBindingSize);
    }
    for (let i = 0; i < rows.length; i += size) {
      options.signal?.throwIfAborted();
      const part = rows.slice(i, i + size);
      const { data, frames } = part[0];
      const feeds = dynamic
        ? cohereEncoderFeeds(this.ort, part, Boolean(half))
        : { input_features: new this.ort.Tensor('float32', data, [1, frames, 128]) };
      const start = profiler ? performance.now() : 0;
      const { last_hidden_state: hidden } = await this.encoder.run(feeds, ['last_hidden_state'])
        .finally(() => Object.values(feeds).forEach(t => t.dispose()));
      owned.add(hidden);
      profiler?.add('encoder', performance.now() - start);
      profiler?.count('encoderRuns');
      const [batch, steps, width] = hidden.dims;
      if (batch !== part.length || steps !== Math.ceil(frames / 8)) throw Error('Unexpected Cohere encoder shape ' + hidden.dims);
      part.forEach(({ index, frames }, j) => {
        encoded[index] = { hidden, frames, length: Math.ceil(frames / 8), offset: j * steps * width };
      });
    }
    return encoded;
  }

  private async decode(clips: (Float32Array | Float64Array)[], options: TranscribeOptions) {
    const { profiler } = options;
    const Tensor = this.ort.Tensor;
    const batch = clips.length;
    const masked = this.decoder.inputNames.includes('encoder_mask');
    if (batch > 1 && !masked) throw Error('Cohere decoder is single-segment only');
    const feeds: Record<string, Tensor> = {};
    const owned = new Set<Tensor>();
    let promptIds: Tensor | undefined;
    let tokenTensor: Tensor | undefined;
    try {
      const encoded = await this.encode(clips, options, owned);
      const width = encoded[0].hidden.dims[2];
      const length = Math.max(...encoded.map(row => row.length));
      const half = encoded[0].hidden.type === 'float16';
      const allocate = (size: number) => half ? new Uint16Array(size) : new Float32Array(size);
      const tensor = (data: Uint16Array | Float32Array, shape: number[]) => data instanceof Uint16Array
        ? new Tensor('float16', data, shape) : new Tensor('float32', data, shape);
      if (masked) {
        const mask = allocate(batch * length);
        for (const [i, row] of encoded.entries()) {
          mask.fill(half ? 0xfc00 : -Infinity, i * length + row.length, (i + 1) * length);
        }
        feeds.encoder_mask = tensor(mask, [batch, 1, 1, length]);
        owned.add(feeds.encoder_mask);
      }
      if (batch === 1) feeds.encoder_hidden_states = encoded[0].hidden;
      else {
        // Preserve FP16 bits and keep all encoded rows on the adapter.
        const device = await this.ort.env.webgpu.device;
        const elementBytes = half ? 2 : 4;
        const stride = length * width * elementBytes;
        const buffer = device.createBuffer({
          size: batch * stride,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        });
        feeds.encoder_hidden_states = Tensor.fromGpuBuffer(buffer, {
          dataType: half ? 'float16' : 'float32', dims: [batch, length, width], dispose: () => buffer.destroy(),
        });
        owned.add(feeds.encoder_hidden_states);
        const commands = device.createCommandEncoder();
        for (const [i, row] of encoded.entries()) {
          commands.copyBufferToBuffer(row.hidden.gpuBuffer, row.offset * elementBytes, buffer, i * stride, row.length * width * elementBytes);
        }
        device.queue.submit([commands.finish()]);
        for (const { hidden } of encoded) {
          if (owned.delete(hidden)) hidden.dispose();
        }
      }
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
        shape[0] = batch;
        const empty = cache.type === 'float16'
          ? new Tensor('float16', new Uint16Array(0), shape)
          : new Tensor('float32', new Float32Array(0), shape);
        feeds[cache.name] = empty;
        owned.add(empty);
      }
      promptIds = new Tensor('int64', BigInt64Array.from(clips.flatMap(() => this.prompt), BigInt), [batch, this.prompt.length]);
      const tokenId = new BigInt64Array(batch);
      tokenTensor = new Tensor('int64', tokenId, [batch, 1]);
      const rows = encoded.map(({ frames }) => ({
        frames, tokens: [] as number[], done: false,
        limit: Math.min(512 - this.prompt.length, Math.ceil(frames / 5) + 24),
      }));
      const text = (tokens: number[]) => this.tokenizer.decode(tokens, { skip_special_tokens: true }).trim();
      const limit = Math.max(...rows.map(row => row.limit));
      let lastPartialTime = 0;
      const loopStart = profiler ? performance.now() : 0;
      for (let step = 0; step < limit; step++) {
        options.signal?.throwIfAborted();
        const prefill = step === 0;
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
        try {
          const logits = logitsTensor.data as Float32Array | Uint16Array;
          const vocab = logitsTensor.dims.at(-1)!;
          if (logitsTensor.dims[0] !== batch) throw Error('Unexpected Cohere logits batch');
          for (const [i, row] of rows.entries()) {
            if (row.done) continue;
            const start = (i + 1) * logits.length / batch - vocab;
            const token = bestToken(logits, start, vocab);
            if (token !== 3) {
              row.tokens.push(token);
              profiler?.count('generatedTokens');
            }
            row.done = token === 3 || row.tokens.length >= row.limit;
            tokenId[i] = row.done ? 3n : BigInt(token);
          }
        } finally {
          logitsTensor.dispose();
        }
        if (rows.every(row => row.done)) break;
        if ((step + 1) % 5 === 0) {
          options.onProgress?.({ framesDone: step + 1, framesTotal: limit });
          const now = performance.now();
          if (now - lastPartialTime >= 80) {
            lastPartialTime = now;
            options.onPartial?.(text(rows[0].tokens));
          }
        }
      }
      profiler?.add('decodeLoop', performance.now() - loopStart);
      options.signal?.throwIfAborted();
      const postStart = profiler ? performance.now() : 0;
      const results = rows.map(({ frames, tokens }) => ({ text: text(tokens), tokenCount: tokens.length, frames }));
      profiler?.add('tokenDecode', performance.now() - postStart);
      return results;
    } finally {
      promptIds?.dispose();
      tokenTensor?.dispose();
      for (const tensor of owned) tensor.dispose();
    }
  }
}

function bestToken(logits: Float32Array | Uint16Array, start: number, vocab: number) {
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
  return token;
}
