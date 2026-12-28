/**
 * Sherpa-onnx Zipformer transducer runner for Peel Listen 1.
 *
 * The export is a stateless transducer: an 80-bin Kaldi fbank frontend (T x 80),
 * a Zipformer2 encoder that subsamples by 4, a 3-token BPE decoder, and a
 * joiner over 500 tokens. Decoding follows sherpa-onnx modified beam search
 * (max_active_paths=4, length-normalized final choice, log-sum-exp merging),
 * which is the setting the model card evaluated. The frontend is implemented
 * in TypeScript so onnxruntime-web only has to run the three ONNX graphs.
 */

import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { TranscribeOptions, TranscriptionResult } from './model.ts';
import type { OrtModule } from '../app/ort-runtime.ts';
import { computeKaldiFbank } from './kaldi-fbank.ts';
import { peelTranscript } from './peel-text.ts';

const SAMPLE_RATE = 16_000;
const CONTEXT_SIZE = 3;
const BLANK_ID = 0;
const UNK_ID = 7;
const DEFAULT_BEAM = 4;
const MIN_SECONDS = 1;
const SPLIT_LONGEST_SECONDS = 25;
const SPLIT_SHORTEST_SECONDS = 15;

export interface ZipformerOptions {
  beamSize?: number;
  digits?: boolean;
}

function parseTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const at = line.lastIndexOf(' ');
    if (at <= 0) continue;
    const id = Number(line.slice(at + 1));
    if (!Number.isInteger(id) || id < 0) continue;
    while (tokens.length < id) tokens.push('');
    tokens[id] = line.slice(0, at);
  }
  return tokens;
}

function disposeTensor(tensor: Tensor | undefined | null): void {
  if (!tensor) return;
  try {
    const disposable = tensor as unknown as { dispose?: () => void };
    disposable.dispose?.();
  } catch {
    // Best effort.
  }
}

function logAdd(left: number, right: number): number {
  if (left === Number.NEGATIVE_INFINITY) return right;
  if (right === Number.NEGATIVE_INFINITY) return left;
  const max = left > right ? left : right;
  const min = left > right ? right : left;
  return max + Math.log1p(Math.exp(min - max));
}

interface Hypothesis {
  ids: number[];
  score: number;
}

interface PieceResult {
  tokens: number[];
  frames: number;
}

function padShort(samples: Float32Array): Float32Array {
  const minimum = SAMPLE_RATE * MIN_SECONDS;
  if (samples.length >= minimum) return samples;
  const padded = new Float32Array(minimum);
  padded.set(samples);
  return padded;
}

/** Split at the quietest point, matching peel_listen.py's 15-25 s window. */
export function splitZipformerAudio(samples: Float32Array): Float32Array[] {
  const pieces: Float32Array[] = [];
  let audio = samples;
  const longest = SPLIT_LONGEST_SECONDS * SAMPLE_RATE;
  const shortest = SPLIT_SHORTEST_SECONDS * SAMPLE_RATE;
  const step = SAMPLE_RATE / 5;
  while (audio.length > longest) {
    const window = audio.subarray(shortest, longest);
    const stride = Math.floor(step / 2);
    let best = 0;
    let bestEnergy = Number.POSITIVE_INFINITY;
    const count = Math.floor((window.length - step) / stride) + 1;
    for (let index = 0; index < count; index += 1) {
      const start = index * stride;
      let energy = 0;
      for (let i = 0; i < step; i += 1) {
        const value = window[start + i];
        energy += value * value;
      }
      if (energy < bestEnergy) {
        bestEnergy = energy;
        best = index;
      }
    }
    const cut = shortest + best * stride + Math.floor(step / 2);
    pieces.push(audio.subarray(0, cut));
    audio = audio.subarray(cut);
  }
  if (audio.length) pieces.push(audio);
  return pieces;
}

export class ZipformerEngine {
  private readonly tokens: string[];
  private readonly vocabularySize: number;
  private readonly encoderFeatures: string;
  private readonly encoderLength: string;
  private readonly encoderOut: string;
  private readonly encoderOutLength: string;
  private readonly decoderInput: string;
  private readonly decoderOut: string;
  private readonly joinerEncoder: string;
  private readonly joinerDecoder: string;
  private readonly joinerOut: string;

  constructor(
    private readonly ort: OrtModule,
    private readonly encoder: InferenceSession,
    private readonly decoder: InferenceSession,
    private readonly joiner: InferenceSession,
    tokensText: string,
  ) {
    this.tokens = parseTokens(tokensText);
    if (this.tokens.length < 16) throw new Error('Peel Listen tokens could not be read.');
    this.vocabularySize = this.tokens.length;
    this.encoderFeatures = encoder.inputNames.find((name) => name === 'x') ?? encoder.inputNames[0];
    this.encoderLength = encoder.inputNames.find((name) => name === 'x_lens') ?? encoder.inputNames[1];
    this.encoderOut = encoder.outputNames.find((name) => name === 'encoder_out') ?? encoder.outputNames[0];
    this.encoderOutLength = encoder.outputNames.find((name) => name === 'encoder_out_lens') ?? encoder.outputNames[1];
    this.decoderInput = decoder.inputNames[0];
    this.decoderOut = decoder.outputNames[0];
    this.joinerEncoder = joiner.inputNames.find((name) => name === 'encoder_out') ?? joiner.inputNames[0];
    this.joinerDecoder = joiner.inputNames.find((name) => name === 'decoder_out') ?? joiner.inputNames[1];
    this.joinerOut = joiner.outputNames[0];
  }

  async transcribe(
    samples: Float32Array,
    options: TranscribeOptions = {},
    engineOptions: ZipformerOptions = {},
  ): Promise<TranscriptionResult> {
    const pieces = splitZipformerAudio(samples);
    if (!pieces.length) return { text: '', tokenCount: 0, frames: 0 };
    const beamSize = Math.max(1, Math.round(engineOptions.beamSize ?? DEFAULT_BEAM));
    const digits = engineOptions.digits ?? true;
    const profiler = options.profiler;
    profiler?.set('beamSize', beamSize);
    profiler?.set('pieces', pieces.length);

    const texts: string[] = [];
    let tokenCount = 0;
    let frames = 0;
    const expectedFrames = pieces.reduce((sum, piece) => sum + Math.floor(piece.length / 160), 0);
    for (const piece of pieces) {
      options.signal?.throwIfAborted();
      const result = await this.decodePiece(padShort(piece), beamSize, {
        ...options,
        onProgress: options.onProgress
          ? (progress) => options.onProgress!({
            framesDone: frames + progress.framesDone,
            framesTotal: Math.max(expectedFrames, frames + progress.framesDone),
          })
          : undefined,
      });
      if (result.tokens.length) {
        const postStart = profiler ? performance.now() : 0;
        const words = result.tokens.map((id) => this.tokens[id] ?? '');
        texts.push(peelTranscript(words, digits));
        profiler?.add('postprocess', performance.now() - postStart);
      }
      tokenCount += result.tokens.length;
      frames += result.frames;
    }
    const text = texts.join(' ').replace(/\s+/g, ' ').trim();
    options.onProgress?.({ framesDone: frames, framesTotal: frames });
    options.onPartial?.(text);
    return { text, tokenCount, frames };
  }

  private async decodePiece(
    samples: Float32Array,
    beamSize: number,
    options: TranscribeOptions,
  ): Promise<PieceResult> {
    const profiler = options.profiler;
    const featureStart = profiler ? performance.now() : 0;
    const features = computeKaldiFbank(samples);
    profiler?.add('featureExtraction', performance.now() - featureStart);
    if (features.frames <= 0) return { tokens: [], frames: 0 };

    const x = new this.ort.Tensor('float32', features.data, [1, features.frames, 80]);
    const xLens = new this.ort.Tensor('int64', BigInt64Array.of(BigInt(features.frames)), [1]);
    let encoderOut: Tensor | undefined;
    let encoderLens: Tensor | undefined;
    let encodedFrames = 0;
    let encodedData: Float32Array;
    try {
      const encoderStart = profiler ? performance.now() : 0;
      const outputs = await this.encoder.run({
        [this.encoderFeatures]: x,
        [this.encoderLength]: xLens,
      });
      profiler?.add('encoder', performance.now() - encoderStart);
      encoderOut = outputs[this.encoderOut];
      encoderLens = outputs[this.encoderOutLength];
      if (!encoderOut || !(encoderOut.data instanceof Float32Array)) {
        throw new Error('Peel Listen encoder did not return float32 audio features.');
      }
      const dims = encoderOut.dims;
      encodedData = encoderOut.data;
      encodedFrames = Math.min(Number(dims[1]), Number(encoderLens?.data?.[0] ?? dims[1]));
      if (encodedFrames <= 0) {
        disposeTensor(encoderOut);
        disposeTensor(encoderLens);
        return { tokens: [], frames: 0 };
      }
    } finally {
      disposeTensor(x);
      disposeTensor(xLens);
    }

    const hidden = Number(encoderOut.dims[2]);
    profiler?.set('encodedFrames', encodedFrames);
    profiler?.set('vocabSize', this.vocabularySize);
    const settings = options.signal;
    const decoderCache = new Map<string, Float32Array>();
    const maxActive = beamSize;
    const encoderBatch = new Float32Array(maxActive * hidden);
    const decoderBatch = new Float32Array(maxActive * hidden);

    let hypotheses: Hypothesis[] = [{ ids: [-1, -1, 0], score: 0 }];
    const topRows = new Int32Array(beamSize);
    const topTokens = new Int32Array(beamSize);
    const topScores = new Float64Array(beamSize);
    let lastReport = 0;
    let lastPartial = 0;

    try {
      for (let frame = 0; frame < encodedFrames; frame += 1) {
        if (settings?.aborted) settings.throwIfAborted();
        const contextKeys: string[] = [];
        const missing: Array<{ key: string; context: [number, number, number] }> = [];
        for (const hypothesis of hypotheses) {
          const ids = hypothesis.ids;
          const a = ids[ids.length - 3] ?? -1;
          const b = ids[ids.length - 2] ?? -1;
          const c = ids[ids.length - 1] ?? 0;
          const key = `${a},${b},${c}`;
          contextKeys.push(key);
          if (!decoderCache.has(key)) {
            decoderCache.set(key, new Float32Array(0));
            missing.push({ key, context: [a, b, c] });
          }
        }

        profiler?.count('beamFrames');
        profiler?.count('beamPaths', hypotheses.length);
        if (missing.length) {
          profiler?.count('decoderRuns');
          profiler?.count('decoderContexts', missing.length);
          const values = new BigInt64Array(missing.length * CONTEXT_SIZE);
          missing.forEach((item, index) => {
            values[index * CONTEXT_SIZE] = BigInt(item.context[0]);
            values[index * CONTEXT_SIZE + 1] = BigInt(item.context[1]);
            values[index * CONTEXT_SIZE + 2] = BigInt(item.context[2]);
          });
          const input = new this.ort.Tensor('int64', values, [missing.length, CONTEXT_SIZE]);
          try {
            const decoderStart = profiler ? performance.now() : 0;
            const outputs = await this.decoder.run({ [this.decoderInput]: input });
            profiler?.add('decoder', performance.now() - decoderStart);
            const output = outputs[this.decoderOut];
            if (!output || !(output.data instanceof Float32Array)) {
              throw new Error('Peel Listen decoder did not return float32 features.');
            }
            const stride = Number(output.dims[1]);
            for (let index = 0; index < missing.length; index += 1) {
              decoderCache.set(
                missing[index].key,
                new Float32Array(output.data.subarray(index * stride, (index + 1) * stride)),
              );
            }
            disposeTensor(output);
          } finally {
            disposeTensor(input);
          }
        }

        const active = hypotheses.length;
        const encoderFrame = encodedData.subarray(frame * hidden, (frame + 1) * hidden);
        for (let index = 0; index < active; index += 1) {
          encoderBatch.set(encoderFrame, index * hidden);
          decoderBatch.set(decoderCache.get(contextKeys[index])!, index * hidden);
        }
        const encoderTensor = new this.ort.Tensor('float32', encoderBatch.subarray(0, active * hidden), [active, hidden]);
        const decoderTensor = new this.ort.Tensor('float32', decoderBatch.subarray(0, active * hidden), [active, hidden]);
        let logits: Tensor | undefined;
        try {
          profiler?.count('joinerRuns');
          const joinerStart = profiler ? performance.now() : 0;
          const outputs = await this.joiner.run({
            [this.joinerEncoder]: encoderTensor,
            [this.joinerDecoder]: decoderTensor,
          });
          profiler?.add('joiner', performance.now() - joinerStart);
          logits = outputs[this.joinerOut];
          if (!logits || !(logits.data instanceof Float32Array)) {
            throw new Error('Peel Listen joiner did not return float32 logits.');
          }
          const data = logits.data;
          const width = Number(logits.dims[1]);
          if (width !== this.vocabularySize) {
            throw new Error('Peel Listen joiner vocabulary does not match its tokens file.');
          }
          for (let index = 0; index < beamSize; index += 1) topScores[index] = Number.NEGATIVE_INFINITY;

          for (let row = 0; row < active; row += 1) {
            const base = row * width;
            let max = Number.NEGATIVE_INFINITY;
            for (let token = 0; token < width; token += 1) {
              const value = data[base + token];
              if (value > max) max = value;
            }
            let sum = 0;
            for (let token = 0; token < width; token += 1) sum += Math.exp(data[base + token] - max);
            const normalizer = max + Math.log(sum) - hypotheses[row].score;
            for (let token = 0; token < width; token += 1) {
              const score = data[base + token] - normalizer;
              if (score <= topScores[beamSize - 1]) continue;
              let slot = beamSize - 1;
              while (slot > 0 && score > topScores[slot - 1]) {
                topScores[slot] = topScores[slot - 1];
                topTokens[slot] = topTokens[slot - 1];
                topRows[slot] = topRows[slot - 1];
                slot -= 1;
              }
              topScores[slot] = score;
              topTokens[slot] = token;
              topRows[slot] = row;
            }
          }

          const next = new Map<string, Hypothesis>();
          for (let index = 0; index < beamSize; index += 1) {
            if (!Number.isFinite(topScores[index])) break;
            const token = topTokens[index];
            const source = hypotheses[topRows[index]];
            const ids = token === BLANK_ID || token === UNK_ID ? source.ids : [...source.ids, token];
            const key = ids.join(',');
            const existing = next.get(key);
            if (existing) existing.score = logAdd(existing.score, topScores[index]);
            else next.set(key, { ids, score: topScores[index] });
          }
          hypotheses = [...next.values()];
        } finally {
          disposeTensor(encoderTensor);
          disposeTensor(decoderTensor);
          disposeTensor(logits);
        }

        const now = performance.now();
        if (options.onProgress && (frame - lastReport >= 4 || now - lastReport > 80)) {
          options.onProgress({ framesDone: frame + 1, framesTotal: encodedFrames });
          lastReport = frame + 1;
        }
        if (options.onPartial && now - lastPartial > 200) {
          lastPartial = now;
          const best = this.best(hypotheses);
          options.onPartial(peelTranscript(best.ids.slice(CONTEXT_SIZE).map((id) => this.tokens[id] ?? ''), false));
        }
      }
    } finally {
      disposeTensor(encoderOut);
      disposeTensor(encoderLens);
    }

    const best = this.best(hypotheses);
    profiler?.set('decoderCacheSize', decoderCache.size);
    return { tokens: best.ids.slice(CONTEXT_SIZE), frames: encodedFrames };
  }

  private best(hypotheses: readonly Hypothesis[]): Hypothesis {
    let best = hypotheses[0];
    let bestScore = best.score / best.ids.length;
    for (let index = 1; index < hypotheses.length; index += 1) {
      const hypothesis = hypotheses[index];
      const score = hypothesis.score / hypothesis.ids.length;
      if (score > bestScore) {
        best = hypothesis;
        bestScore = score;
      }
    }
    return best;
  }
}
