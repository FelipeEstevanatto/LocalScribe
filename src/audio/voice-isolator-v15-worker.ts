/**
 * WebGPU worker for Inworld Voice Isolator v1.5 (64M-parameter speech network,
 * foreground or both-speaker policy). First use reads only the speech-network
 * tensors from the official safetensors checkpoint with HTTP Range requests
 * (about 260 MB instead of the full 524 MB file), repacks them into a cached
 * 130 MB float16/float32 blob, then runs the hand-written WebGPU engine over
 * 8 s windows.
 */
import manifestJson from './voice-isolator-v15-manifest.json';
import { VOICE_ISOLATOR_V15 } from './voice-isolator-v15-config.ts';
import { applyIsolatorStrength, isolateVoice } from './voice-isolator-v15-dsp.ts';
import {
  createEngine,
  type Vi15Engine,
  type Vi15Manifest,
} from './voice-isolator-v15-engine.js';
import {
  packVoiceIsolatorV15,
  packVoiceIsolatorV15FromRanges,
  parseSafetensorsHeader,
  planVoiceIsolatorRanges,
} from './voice-isolator-v15-pack.ts';

export type Vi15Policy = 'foreground' | 'both';

export type VoiceIsolatorWorkerRequest = {
  type: 'isolate';
  id: number;
  input: Float32Array;
  attenuation: number;
  policy?: Vi15Policy;
};

export type VoiceIsolatorWorkerResponse =
  | { type: 'progress'; id: number; stage: 'download'; loaded: number; total: number }
  | { type: 'progress'; id: number; stage: 'denoise'; fraction: number }
  | { type: 'result'; id: number; samples: Float32Array; timing?: { workerMs: number; modelMs: number } }
  | { type: 'error'; id: number; message: string };

const manifest = manifestJson as unknown as Vi15Manifest;
const GPU_BUDGET_BYTES = 768 * 2 ** 20;
const RANGE_CONCURRENCY = 4;

const scope = self as unknown as {
  postMessage: (message: VoiceIsolatorWorkerResponse, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<VoiceIsolatorWorkerRequest>) => void) | null;
};

const progress = (message: VoiceIsolatorWorkerResponse): void => scope.postMessage(message);

async function readResponse(
  response: Response,
  expectedBytes: number,
  onProgress: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  if (!response.body) {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== expectedBytes) throw new Error('The Voice Isolator model download was incomplete.');
    onProgress(bytes.byteLength, expectedBytes);
    return bytes;
  }
  const out = new Uint8Array(expectedBytes);
  const reader = response.body.getReader();
  let offset = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.byteLength > expectedBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('The Voice Isolator model download was larger than expected.');
    }
    out.set(value, offset);
    offset += value.byteLength;
    const now = performance.now();
    if (now - lastReport > 100) {
      lastReport = now;
      onProgress(offset, expectedBytes);
    }
  }
  onProgress(offset, expectedBytes);
  if (offset !== expectedBytes) throw new Error('The Voice Isolator model download was incomplete.');
  return out.buffer;
}

async function downloadFull(id: number): Promise<ArrayBuffer> {
  const response = await fetch(VOICE_ISOLATOR_V15.url);
  if (!response.ok) throw new Error(`The Voice Isolator model download failed (HTTP ${response.status}).`);
  return readResponse(response, VOICE_ISOLATOR_V15.bytes, (loaded, total) => {
    progress({ type: 'progress', id, stage: 'download', loaded, total });
  });
}

/** Downloads only the speech-network tensors; falls back to the full file. */
async function downloadPacked(id: number): Promise<ArrayBuffer> {
  const url = VOICE_ISOLATOR_V15.url;
  try {
    const probe = await fetch(url, { headers: { Range: 'bytes=0-7' } });
    if (probe.status === 200) {
      // The server ignored Range and is returning the whole checkpoint.
      return packVoiceIsolatorV15(
        await readResponse(probe, VOICE_ISOLATOR_V15.bytes, (loaded, total) => {
          progress({ type: 'progress', id, stage: 'download', loaded, total });
        }),
        manifest,
      );
    }
    if (probe.status !== 206) {
      throw new Error(`The Voice Isolator model download failed (HTTP ${probe.status}).`);
    }
    const probeBytes = new Uint8Array(await probe.arrayBuffer());
    if (probeBytes.byteLength !== 8) throw new Error('The Voice Isolator header probe was incomplete.');
    const total = /bytes 0-7\/(\d+)/.exec(probe.headers.get('content-range') ?? '')?.[1];
    if (total && Number(total) !== VOICE_ISOLATOR_V15.bytes) {
      throw new Error('The Voice Isolator checkpoint size does not match the pinned release.');
    }
    const headerLength = new DataView(probeBytes.buffer).getUint32(0, true)
      + new DataView(probeBytes.buffer).getUint32(4, true) * 0x1_0000_0000;
    if (!Number.isSafeInteger(headerLength) || headerLength <= 0 || headerLength > 8_000_000) {
      throw new Error('The Voice Isolator weights have an invalid header.');
    }
    const headerResponse = await fetch(url, {
      headers: { Range: `bytes=8-${8 + headerLength - 1}` },
    });
    if (headerResponse.status !== 206) throw new Error('The Voice Isolator header could not be read.');
    const headerBytes = await headerResponse.arrayBuffer();
    if (headerBytes.byteLength !== headerLength) throw new Error('The Voice Isolator header was incomplete.');
    const combined = new Uint8Array(8 + headerLength);
    combined.set(probeBytes, 0);
    combined.set(new Uint8Array(headerBytes), 8);
    const { header, dataStart } = parseSafetensorsHeader(combined.buffer);
    const plan = planVoiceIsolatorRanges(header, dataStart, manifest);
    const totalBytes = 8 + headerLength + plan.totalBytes;
    let loaded = 8 + headerLength;
    let lastReport = 0;
    const report = (): void => {
      const now = performance.now();
      if (now - lastReport < 100 && loaded < totalBytes) return;
      lastReport = now;
      progress({ type: 'progress', id, stage: 'download', loaded, total: totalBytes });
    };
    report();
    const buffers = new Array<ArrayBuffer>(plan.ranges.length);
    let next = 0;
    const fetchRange = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= plan.ranges.length) return;
        const range = plan.ranges[index];
        const response = await fetch(url, {
          headers: { Range: `bytes=${range.start}-${range.end - 1}` },
        });
        if (response.status !== 206) throw new Error('The Voice Isolator range download failed.');
        const body = await response.arrayBuffer();
        if (body.byteLength !== range.end - range.start) {
          throw new Error('A Voice Isolator weight range was incomplete.');
        }
        buffers[index] = body;
        loaded += body.byteLength;
        report();
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(RANGE_CONCURRENCY, plan.ranges.length) },
      () => fetchRange(),
    ));
    report();
    return packVoiceIsolatorV15FromRanges(manifest, plan, buffers);
  } catch (error) {
    // Range requests can be blocked by a proxy or a mirror. Fall back to the
    // ordinary full-file download; the packed blob is identical.
    if (error instanceof Error && /pinned release/.test(error.message)) throw error;
    return downloadFull(id);
  }
}

async function loadPacked(id: number): Promise<ArrayBuffer> {
  const cache = typeof caches === 'undefined'
    ? null
    : await caches.open(VOICE_ISOLATOR_V15.cache).catch(() => null);
  const cached = await cache?.match(VOICE_ISOLATOR_V15.packedKey).catch(() => undefined);
  if (cached) {
    const bytes = await cached.arrayBuffer().catch(() => null);
    if (bytes?.byteLength === VOICE_ISOLATOR_V15.packedBytes) {
      void Promise.all(VOICE_ISOLATOR_V15.legacyCaches.map((name) => caches.delete(name).catch(() => false)));
      return bytes;
    }
    await cache?.delete(VOICE_ISOLATOR_V15.packedKey).catch(() => undefined);
  }
  const packed = await downloadPacked(id);
  await cache?.put(VOICE_ISOLATOR_V15.packedKey, new Response(packed)).catch(() => undefined);
  void Promise.all(VOICE_ISOLATOR_V15.legacyCaches.map((name) => caches.delete(name).catch(() => false)));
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
    const started = performance.now();
    try {
      if (request.type !== 'isolate') return;
      const policy: Vi15Policy = request.policy === 'both' ? 'both' : 'foreground';
      progress({ type: 'progress', id: request.id, stage: 'denoise', fraction: 0 });
      if (!enginePromise) {
        enginePromise = loadEngine(request.id);
        void enginePromise.catch(() => { enginePromise = null; });
      }
      const engine = await enginePromise;
      let modelMs = 0;
      const voice = await isolateVoice(
        request.input,
        async (spec, frames) => {
          const inferStart = performance.now();
          const output = await engine.run(spec, frames, { policy });
          modelMs += performance.now() - inferStart;
          return output;
        },
        (fraction) => progress({ type: 'progress', id: request.id, stage: 'denoise', fraction }),
      );
      const samples = applyIsolatorStrength(request.input, voice, request.attenuation);
      scope.postMessage(
        { type: 'result', id: request.id, samples, timing: { workerMs: performance.now() - started, modelMs } },
        [samples.buffer],
      );
    } catch (error) {
      progress({
        type: 'error',
        id: request.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  })();
};
