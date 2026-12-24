/**
 * Voice Isolator v1.5 (Inworld, Apache-2.0) noise removal for the Speech
 * repair tool. Runs the 64M-parameter foreground speech network on WebGPU in
 * a dedicated worker, one mono 48 kHz channel at a time. First use downloads
 * the official 524 MB checkpoint and caches a 130 MB repacked copy.
 */
import { abortError } from '../app/errors.ts';
import type {
  Vi15Policy,
  VoiceIsolatorWorkerRequest,
  VoiceIsolatorWorkerResponse,
} from './voice-isolator-v15-worker.ts';
import { VOICE_ISOLATOR_V15 } from './voice-isolator-v15-config.ts';

export type VoiceIsolatorProgress =
  | { stage: 'download'; loaded: number; total: number }
  | { stage: 'denoise'; fraction: number };

/**
 * Isolates speech in each channel. `policy` selects the main speaker
 * (`foreground`) or everyone talking (`both`). `attenuation` blends the
 * removed background back in when it is below 100 dB. Aborting terminates the
 * worker and frees its GPU memory; the packed weights stay cached on disk.
 */
export async function isolateNoise(
  channels: Float32Array[],
  attenuation: number,
  policy: Vi15Policy,
  signal: AbortSignal,
  onProgress: (progress: VoiceIsolatorProgress) => void,
): Promise<Float32Array[]> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./voice-isolator-v15-worker.ts', import.meta.url), {
    type: 'module',
    name: 'voice-isolator-v15',
  });
  let nextId = 0;
  let failure: Error | null = null;
  const pending = new Map<number, {
    resolve: (samples: Float32Array) => void;
    reject: (error: Error) => void;
  }>();

  const fail = (error: Error): void => {
    failure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  const stop = (): void => {
    worker.terminate();
    fail(abortError());
  };
  signal.addEventListener('abort', stop, { once: true });
  worker.onmessage = ({ data }: MessageEvent<VoiceIsolatorWorkerResponse>) => {
    if (data.type === 'progress') {
      if (data.stage === 'download') onProgress({ stage: 'download', loaded: data.loaded, total: data.total });
      else onProgress({ stage: 'denoise', fraction: data.fraction });
      return;
    }
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.type === 'error') request.reject(new Error(data.message));
    else request.resolve(data.samples);
  };
  worker.onerror = (event) => {
    event.preventDefault();
    fail(new Error(event.message || 'The Voice Isolator worker stopped.'));
  };

  const send = (input: Float32Array): Promise<Float32Array> => new Promise((resolve, reject) => {
    if (failure) {
      reject(failure);
      return;
    }
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    const copy = input.slice();
    const request: VoiceIsolatorWorkerRequest = { type: 'isolate', id, input: copy, attenuation, policy };
    worker.postMessage(request, [copy.buffer]);
  });

  try {
    const outputs: Float32Array[] = [];
    for (const channel of channels) {
      signal.throwIfAborted();
      outputs.push(await send(channel));
    }
    return outputs;
  } finally {
    signal.removeEventListener('abort', stop);
    worker.terminate();
  }
}

export { VOICE_ISOLATOR_V15 };
