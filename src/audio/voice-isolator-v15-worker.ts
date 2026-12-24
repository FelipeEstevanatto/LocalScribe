/**
 * WebGPU worker for Inworld Voice Isolator v1.5 (foreground policy, 64M
 * parameters). Downloads the official checkpoint once, repacks only the
 * speech network into a 130 MB float16/float32 blob cached in Cache Storage,
 * then runs the hand-written WebGPU engine over 8 s windows.
 */
import manifestJson from './voice-isolator-v15-manifest.json';
import { VOICE_ISOLATOR_V15 } from './voice-isolator-v15-config.ts';
import { applyIsolatorStrength, isolateVoice } from './voice-isolator-v15-dsp.ts';
import {
  createEngine,
  type Vi15Engine,
  type Vi15Manifest,
} from './voice-isolator-v15-engine.js';
import { packVoiceIsolatorV15 } from './voice-isolator-v15-pack.ts';

export type VoiceIsolatorWorkerRequest = {
  type: 'isolate';
  id: number;
  input: Float32Array;
  attenuation: number;
};

export type VoiceIsolatorWorkerResponse =
  | { type: 'progress'; id: number; stage: 'download'; loaded: number; total: number }
  | { type: 'progress'; id: number; stage: 'denoise'; fraction: number }
  | { type: 'result'; id: number; samples: Float32Array }
  | { type: 'error'; id: number; message: string };

const manifest = manifestJson as unknown as Vi15Manifest;
const GPU_BUDGET_BYTES = 768 * 2 ** 20;

const scope = self as unknown as {
  postMessage: (message: VoiceIsolatorWorkerResponse, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<VoiceIsolatorWorkerRequest>) => void) | null;
};

const progress = (message: VoiceIsolatorWorkerResponse): void => scope.postMessage(message);

async function downloadCheckpoint(id: number): Promise<ArrayBuffer> {
  const response = await fetch(VOICE_ISOLATOR_V15.url);
  if (!response.ok) throw new Error(`The Voice Isolator model download failed (HTTP ${response.status}).`);
  const total = VOICE_ISOLATOR_V15.bytes;
  if (!response.body) {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== total) throw new Error('The Voice Isolator model download was incomplete.');
    return bytes;
  }
  const out = new Uint8Array(total);
  const reader = response.body.getReader();
  let offset = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.byteLength > total) {
      await reader.cancel().catch(() => undefined);
      throw new Error('The Voice Isolator model download was larger than expected.');
    }
    out.set(value, offset);
    offset += value.byteLength;
    const now = performance.now();
    if (now - lastReport > 100) {
      lastReport = now;
      progress({ type: 'progress', id, stage: 'download', loaded: offset, total });
    }
  }
  progress({ type: 'progress', id, stage: 'download', loaded: offset, total });
  if (offset !== total) throw new Error('The Voice Isolator model download was incomplete.');
  return out.buffer;
}

async function loadPacked(id: number): Promise<ArrayBuffer> {
  const cache = typeof caches === 'undefined'
    ? null
    : await caches.open(VOICE_ISOLATOR_V15.cache).catch(() => null);
  const cached = await cache?.match(VOICE_ISOLATOR_V15.packedKey).catch(() => undefined);
  if (cached) {
    const bytes = await cached.arrayBuffer().catch(() => null);
    if (bytes?.byteLength === VOICE_ISOLATOR_V15.packedBytes) return bytes;
    await cache?.delete(VOICE_ISOLATOR_V15.packedKey).catch(() => undefined);
  }
  const checkpoint = await downloadCheckpoint(id);
  const packed = packVoiceIsolatorV15(checkpoint, manifest);
  await cache?.put(VOICE_ISOLATOR_V15.packedKey, new Response(packed)).catch(() => undefined);
  return packed;
}

async function loadEngine(id: number): Promise<Vi15Engine> {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
  if (!gpu) {
    throw new Error('Voice Isolator v1.5 needs WebGPU. Use Chrome or Edge with hardware acceleration enabled.');
  }
  const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('No WebGPU adapter is available for Voice Isolator v1.5.');
  const packed = await loadPacked(id);
  const f16 = adapter.features.has('shader-f16');
  const device = await adapter.requestDevice({
    requiredFeatures: f16 ? ['shader-f16'] : [],
    requiredLimits: {
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
    },
  });
  return createEngine(device, manifest, packed, { f16, budget: GPU_BUDGET_BYTES });
}

let enginePromise: Promise<Vi15Engine> | null = null;

scope.onmessage = (event) => {
  const request = event.data;
  void (async () => {
    try {
      if (request.type !== 'isolate') return;
      progress({ type: 'progress', id: request.id, stage: 'denoise', fraction: 0 });
      if (!enginePromise) {
        enginePromise = loadEngine(request.id);
        void enginePromise.catch(() => { enginePromise = null; });
      }
      const engine = await enginePromise;
      const voice = await isolateVoice(
        request.input,
        (spec, frames) => engine.run(spec, frames),
        (fraction) => progress({ type: 'progress', id: request.id, stage: 'denoise', fraction }),
      );
      const samples = applyIsolatorStrength(request.input, voice, request.attenuation);
      scope.postMessage({ type: 'result', id: request.id, samples }, [samples.buffer]);
    } catch (error) {
      progress({
        type: 'error',
        id: request.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  })();
};
