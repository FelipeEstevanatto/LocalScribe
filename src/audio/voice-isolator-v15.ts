/**
 * Voice Isolator v1.5 (Inworld, Apache-2.0) noise removal for the Speech
 * repair tool. Runs the 64M-parameter foreground speech network on WebGPU in
 * a shared worker, one mono 48 kHz channel at a time. First use downloads
 * the official 524 MB checkpoint and caches a 130 MB repacked copy. Keeping
 * the worker warm avoids repacking and creating the GPU engine for every job;
 * it shuts down after 45 seconds idle or immediately on abort.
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

interface PendingRequest {
  resolve: (samples: Float32Array) => void;
  reject: (error: Error) => void;
  onProgress: (progress: VoiceIsolatorProgress) => void;
  onTiming?: (timing: { workerMs: number; modelMs: number }) => void;
}

interface IsolatorSession {
  worker: Worker;
  pending: Map<number, PendingRequest>;
  busy: boolean;
  idle: ReturnType<typeof setTimeout> | null;
}

const IDLE_DISPOSE_MS = 45_000;
let shared: IsolatorSession | null = null;
let nextId = 0;

function failSession(session: IsolatorSession, error: Error): void {
  for (const request of session.pending.values()) request.reject(error);
  session.pending.clear();
}

function disposeSession(session: IsolatorSession, reason: Error): void {
  if (session.idle) clearTimeout(session.idle);
  session.idle = null;
  if (shared === session) shared = null;
  session.worker.terminate();
  failSession(session, reason);
}

function createSession(): IsolatorSession {
  const worker = new Worker(new URL('./voice-isolator-v15-worker.ts', import.meta.url), {
    type: 'module',
    name: 'voice-isolator-v15',
  });
  const session: IsolatorSession = { worker, pending: new Map(), busy: false, idle: null };
  worker.onmessage = ({ data }: MessageEvent<VoiceIsolatorWorkerResponse>) => {
    const request = session.pending.get(data.id);
    if (!request) return;
    if (data.type === 'progress') {
      if (data.stage === 'download') request.onProgress({ stage: 'download', loaded: data.loaded, total: data.total });
      else request.onProgress({ stage: 'denoise', fraction: data.fraction });
      return;
    }
    session.pending.delete(data.id);
    if (data.type === 'error') request.reject(new Error(data.message));
    else {
      if (data.timing) request.onTiming?.(data.timing);
      request.resolve(data.samples);
    }
  };
  worker.onerror = (event) => {
    event.preventDefault();
    disposeSession(session, new Error(event.message || 'The Voice Isolator worker stopped.'));
  };
  return session;
}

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
  onTiming?: (timing: { workerMs: number; modelMs: number }) => void,
): Promise<Float32Array[]> {
  signal.throwIfAborted();
  const session = shared && !shared.busy ? shared : createSession();
  shared ??= session;
  session.busy = true;
  if (session.idle) clearTimeout(session.idle);
  session.idle = null;
  const stop = (): void => {
    disposeSession(session, abortError());
  };
  signal.addEventListener('abort', stop, { once: true });

  const send = (input: Float32Array): Promise<Float32Array> => new Promise((resolve, reject) => {
    const id = ++nextId;
    session.pending.set(id, { resolve, reject, onProgress, onTiming });
    const copy = input.slice();
    const request: VoiceIsolatorWorkerRequest = { type: 'isolate', id, input: copy, attenuation, policy };
    session.worker.postMessage(request, [copy.buffer]);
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
    if (signal.aborted) {
      disposeSession(session, abortError());
    } else if (shared === session) {
      session.busy = false;
      session.idle = setTimeout(() => {
        if (shared === session && !session.busy) disposeSession(session, abortError());
      }, IDLE_DISPOSE_MS);
    } else {
      disposeSession(session, abortError());
    }
  }
}

export { VOICE_ISOLATOR_V15 };
