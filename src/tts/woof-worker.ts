/**
 * Underdog Woof inference worker.
 *
 * The CPU port uses synchronous SIMD or typed-array math in a worker to keep
 * the page responsive. Weights are cached in the Cache API after the first
 * download. The model and this port are licensed under the Underdog
 * Non-Commercial License 1.0; credit: "Voice by Underdog Woof".
 */

import {
  enableWoofSimd,
  SAMPLE_RATE,
  TorchRandn,
  WEIGHTS_URL,
  WoofEngine,
  splitWoofText,
} from './woof.ts';
import type { WoofWorkerRequest, WoofWorkerResponse } from './woof-tts.ts';
import type { WoofDecoderRequest, WoofDecoderResponse } from './woof-decoder-worker.ts';
import { WoofGpuDecoder } from './woof-webgpu.ts';

import { transformer } from './woof-transformer.ts';

let engine: WoofEngine | null = null;
let step: Awaited<ReturnType<typeof transformer>> | undefined;
let gpu: WoofGpuDecoder | null = null;

/**
 * Audio decoding in a pool of decoder workers. The SEANet decoder was two
 * thirds of Woof's time on one thread (17.5 of 26 s for 8.2 s of speech);
 * each piece's frames are split into ranges decoded in parallel, while this
 * worker generates the next piece. Null when workers cannot start here.
 */
interface DecoderPool {
  decode(hidden: Float32Array, frames: number, dim: number, context: number): Promise<Float32Array>;
}

let pool: DecoderPool | null = null;

async function startDecoderPool(buffer: ArrayBuffer): Promise<DecoderPool | null> {
  if (typeof Worker === 'undefined') return null;
  const count = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 2));
  const workers: Worker[] = [];
  const pending = new Map<number, { resolve: (samples: Float32Array) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let nextWorker = 0;
  try {
    await Promise.all(Array.from({ length: count }, () => new Promise<void>((resolve, reject) => {
      const worker = new Worker(new URL('./woof-decoder-worker.ts', import.meta.url), { type: 'module', name: 'woof-decoder' });
      workers.push(worker);
      worker.onmessage = (event: MessageEvent<WoofDecoderResponse>) => {
        const message = event.data;
        if (message.type === 'ready') {
          resolve();
          return;
        }
        if (message.id === undefined) {
          reject(new Error(message.type === 'error' ? message.message : 'Woof decoder failed.'));
          return;
        }
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.type === 'range') request.resolve(message.samples);
        else request.reject(new Error(message.message));
      };
      worker.onerror = (event) => {
        event.preventDefault();
        const error = new Error(event.message || 'A Woof decoder worker failed.');
        reject(error);
        for (const request of pending.values()) request.reject(error);
        pending.clear();
      };
      // Structured cloning already copies this buffer once per decoder.
      worker.postMessage({ type: 'init', buffer } satisfies WoofDecoderRequest);
    })));
  } catch {
    for (const worker of workers) worker.terminate();
    return null;
  }
  return {
    async decode(hidden, frames, dim, context) {
      // Ranges of at least 16 frames, so the 8-frame context stays small.
      const ranges = Math.max(1, Math.min(workers.length, Math.floor(frames / 16)));
      const step = Math.ceil(frames / ranges);
      const parts: Promise<Float32Array>[] = [];
      for (let start = 0; start < frames; start += step) {
        const end = Math.min(frames, start + step);
        const from = Math.max(0, start - context);
        const slice = hidden.slice(from * dim, end * dim);
        const id = ++nextId;
        parts.push(new Promise((resolve, reject) => pending.set(id, { resolve, reject })));
        workers[nextWorker].postMessage(
          { type: 'range', id, hidden: slice, start: start - from, end: end - from } satisfies WoofDecoderRequest,
          [slice.buffer],
        );
        nextWorker = (nextWorker + 1) % workers.length;
      }
      const samples = await Promise.all(parts);
      const out = new Float32Array(samples.reduce((sum, part) => sum + part.length, 0));
      let offset = 0;
      for (const part of samples) {
        out.set(part, offset);
        offset += part.length;
      }
      return out;
    },
  };
}

const CACHE_NAME = 'localscribe-woof-v1';

function post(message: WoofWorkerResponse, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(message, transfer);
}

async function openCache(): Promise<Cache | null> {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

async function loadWeights(id: number): Promise<ArrayBuffer> {
  const cache = await openCache();
  const cached = await cache?.match(WEIGHTS_URL);
  if (cached) {
    post({
      id,
      type: 'progress',
      phase: 'download',
      loaded: Number(cached.headers.get('content-length') ?? 0),
      total: Number(cached.headers.get('content-length') ?? 0),
      cached: true,
    });
    return cached.arrayBuffer();
  }

  const response = await fetch(WEIGHTS_URL);
  if (!response.ok) {
    throw new Error(`Failed to download Woof weights (HTTP ${response.status}).`);
  }
  if (!response.body) throw new Error('Woof weights: response has no body.');

  const total = Number(response.headers.get('content-length') ?? 0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    loaded += value.length;
    post({
      id,
      type: 'progress',
      phase: 'download',
      loaded,
      total: total > 0 ? total : loaded,
    });
  }

  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  if (cache) {
    const copy = bytes.slice();
    await cache
      .put(
        WEIGHTS_URL,
        new Response(copy, {
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(loaded) },
        }),
      )
      .catch(() => undefined);
  }

  return bytes.buffer;
}

async function handleLoad(id: number, webgpu: boolean, ar?: boolean): Promise<void> {
  if (engine) {
    post({ id, type: 'loaded' });
    return;
  }
  post({ id, type: 'progress', phase: 'prepare', loaded: 0, total: 0 });
  const [buffer] = await Promise.all([loadWeights(id), enableWoofSimd()]);
  post({ id, type: 'progress', phase: 'prepare', loaded: buffer.byteLength, total: buffer.byteLength });
  engine = WoofEngine.load(buffer);
  if (webgpu) {
    try { gpu = await WoofGpuDecoder.create(engine.dec); }
    catch (error) { console.warn('Woof WebGPU unavailable, using CPU', error); }
  }
  if (gpu && ar) {
    try {
      step = await transformer(gpu.device, engine);
    } catch (error) { console.warn('Woof transformer unavailable', error); }
  }
  if (!gpu) pool = await startDecoderPool(buffer);
  post({ id, type: 'loaded' });
}

async function handleSynthesize(
  id: number,
  text: string,
  voice: string,
  seed: number,
): Promise<void> {
  if (!engine) throw new Error('Woof is not loaded yet.');

  const rng = new TorchRandn();
  rng.seed(seed);

  const pieces = splitWoofText(text);
  const queue = pieces.length > 0 ? pieces : [text];
  // Each piece is decoded in the pool while the next piece is generated here.
  const chunks: Promise<Float32Array>[] = [];
  let streamed = Promise.resolve();
  const enqueue = (chunk: Promise<Float32Array>) => {
    chunks.push(chunk);
    streamed = streamed.then(async () => {
      const samples = await chunk;
      const copy = samples.slice();
      post({ id, type: 'chunk', samples: copy, sampleRate: SAMPLE_RATE }, [copy.buffer]);
    }).catch(() => undefined);
  };

  for (let index = 0; index < queue.length; index += 1) {
    const piece = queue[index];
    if (!piece.trim()) continue;
    post({
      id,
      type: 'progress',
      phase: 'synthesize',
      piece: index + 1,
      pieces: queue.length,
      loaded: 0,
      total: 0,
    });
    if (!pool && !gpu) {
      chunks.push(Promise.resolve(engine.synthesizePiece(piece, voice, rng)));
      continue;
    }
    if (step && gpu) {
      const saved = rng.snapshot();
      try {
        const { hidden, frames } = await step(piece, voice, rng);
        enqueue(Promise.resolve(await gpu.decode(hidden, frames)));
        continue;
      } catch (error) {
        console.warn('Woof GPU generation failed, retrying on CPU', error);
        step = undefined;
        rng.restore(saved);
      }
    }
    const lat = engine.generateLatents(piece, voice, rng);
    const hidden = engine.dec.hidden(lat, lat.length / engine.mean.length, engine.mean, engine.std);
    const frames = hidden.length / engine.dec.D;
    if (gpu) {
      try {
        enqueue(Promise.resolve(await gpu.decode(hidden, frames)));
      } catch (error) {
        console.warn('Woof WebGPU failed, continuing on CPU', error);
        step = undefined;
        gpu.dispose();
        gpu = null;
        // Reuse the same hidden states. Repeating generation would advance the RNG.
        enqueue(Promise.resolve(engine.dec.seanetRange(hidden, 0, frames)));
      }
    } else {
      enqueue(pool!.decode(hidden, frames, engine.dec.D, engine.dec.seanetContext));
    }
  }

  await streamed;
  const decoded = await Promise.all(chunks);
  const length = decoded.reduce((sum, chunk) => sum + chunk.length, 0);
  if (length === 0) throw new Error('Woof returned empty audio.');

  const samples = new Float32Array(length);
  let offset = 0;
  for (const chunk of decoded) {
    samples.set(chunk, offset);
    offset += chunk.length;
  }

  post({ id, type: 'result', samples, sampleRate: SAMPLE_RATE, ar: !!step, webgpu: !!gpu }, [samples.buffer]);
}

self.onmessage = (event: MessageEvent<WoofWorkerRequest>) => {
  const request = event.data;

  if (request.type === 'load') {
    void handleLoad(request.id, request.webgpu, request.ar).catch((error: unknown) => {
      engine = null;
      post({
        id: request.id,
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    });
    return;
  }

  if (request.type === 'synthesize') {
    void handleSynthesize(request.id, request.text, request.voice, request.seed ?? 0).catch((error: unknown) => {
      post({
        id: request.id,
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }
};
