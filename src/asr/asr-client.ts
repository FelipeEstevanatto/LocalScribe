import { cpuBatchSupported } from './batch-policy.ts';
import { abortError, AppError } from '../app/errors.ts';
import type {
  Backend,
  EngineOptions,
  LoadProgress,
  TranscribeOptions,
  TranscribeProgress,
  TranscriptionResult,
} from './model.ts';

type WorkerOptions = Omit<EngineOptions, 'onProgress' | 'onWarning'>;

export type AsrRequest =
  | { type: 'load'; options: WorkerOptions }
  | { type: 'transcribe'; id: number; samples: Float32Array; profile?: boolean }
  | { type: 'batch'; id: number; clips: Float32Array[] }
  | { type: 'cancel'; id: number };

export type AsrResponse =
  | { type: 'loadProgress'; progress: LoadProgress }
  | { type: 'warning'; message: string }
  | { type: 'loaded'; backend: Backend | null }
  | { type: 'transcribeProgress'; id: number; progress: TranscribeProgress }
  | { type: 'partial'; id: number; text: string }
  | { type: 'result'; id: number; result: TranscriptionResult }
  | { type: 'batchResult'; id: number; results: TranscriptionResult[] }
  | { type: 'error'; id?: number; message: string; code?: string; hint?: string };

/** One worker owns one model session and runs one request at a time. */
export class AsrClient {
  backend: Backend | null = null;
  private worker: Worker | null = null;
  private cancelPending: (() => void) | undefined;
  private nextRequest = 1;

  constructor(private readonly options: EngineOptions) {}

  get modelId() { return this.options.modelId; }
  get variantId() { return this.options.variantId; }
  get useWebGPU() { return this.options.useWebGPU; }
  get batchDecoding() { return Boolean(this.options.batchDecoding); }
  get canBatch() {
    return this.batchDecoding && (this.backend === 'webgpu' ||
      (this.backend === 'wasm' && cpuBatchSupported(this.modelId, this.variantId)));
  }
  get clean() { return this.options.clean; }
  get language() { return this.options.language; }

  async load(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError();
    if (this.backend) return;
    const { onProgress, onWarning, ...options } = this.options;
    await this.request<void>({ type: 'load', options }, signal, (message, complete) => {
      if (message.type === 'loadProgress') onProgress?.(message.progress);
      if (message.type === 'warning') onWarning?.(message.message);
      if (message.type === 'loaded') {
        this.backend = message.backend;
        complete();
      }
    });
  }

  async transcribe(samples: Float32Array, options: TranscribeOptions = {}): Promise<TranscriptionResult> {
    if (options.signal?.aborted) throw abortError();
    if (!this.backend) throw new AppError('Load a speech model before transcribing.');
    // The source may be a view into the audio used for playback and retry.
    const owned = new Float32Array(samples);
    const id = this.nextRequest++;
    const request: AsrRequest = options.profile === true
      ? { type: 'transcribe', id, samples: owned, profile: true }
      : { type: 'transcribe', id, samples: owned };
    return this.request<TranscriptionResult>(
      request, options.signal,
      (message, complete) => {
        if (message.type === 'transcribeProgress') options.onProgress?.(message.progress);
        if (message.type === 'partial') options.onPartial?.(message.text);
        if (message.type === 'result') complete(message.result);
      },
      [owned.buffer],
      id,
    );
  }

  async transcribeBatch(samples: Float32Array[], options: TranscribeOptions): Promise<TranscriptionResult[]> {
    options.signal?.throwIfAborted();
    if (!this.canBatch) throw Error('Batch decoding unavailable.');
    const id = this.nextRequest++;
    const clips = samples.map(clip => new Float32Array(clip));
    return this.request<TranscriptionResult[]>({ type: 'batch', id, clips }, options.signal, (message, complete) => {
      if (message.type === 'transcribeProgress') options.onProgress?.(message.progress);
      if (message.type === 'partial') options.onPartial?.(message.text);
      if (message.type === 'batchResult') {
        if (message.results.length !== clips.length) throw Error('Incomplete transcription batch.');
        complete(message.results);
      }
    }, clips.map(clip => clip.buffer), id);
  }

  async dispose(): Promise<void> {
    this.cancelPending?.();
    this.terminate();
  }

  private terminate(): void {
    this.worker?.terminate();
    this.worker = null;
    this.backend = null;
  }

  private request<T>(
    request: AsrRequest,
    signal: AbortSignal | undefined,
    receive: (message: AsrResponse, complete: (result: T) => void) => void,
    transfer: Transferable[] = [],
    id?: number,
  ): Promise<T> {
    if (this.cancelPending) return Promise.reject(new AppError('The speech model is already busy.'));
    const worker = this.worker ??= new Worker(new URL('./asr-worker.ts', import.meta.url), { type: 'module' });

    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        signal?.removeEventListener('abort', cancel);
        this.cancelPending = undefined;
      };
      const fail = (error: unknown) => {
        cleanup();
        this.terminate();
        reject(error);
      };
      const cancel = () => {
        cleanup();
        // Keep the loaded model alive. The worker aborts its own controller
        // and serializes the next request behind the cancelled one.
        if (id !== undefined) worker.postMessage({ type: 'cancel', id });
        reject(abortError());
      };
      this.cancelPending = cancel;
      signal?.addEventListener('abort', cancel, { once: true });
      worker.onmessage = ({ data }: MessageEvent<AsrResponse>) => {
        if (id !== undefined && 'id' in data && data.id !== undefined && data.id !== id) return;
        if (data.type === 'error') {
          fail(new AppError(data.message, { code: data.code, hint: data.hint }));
          return;
        }
        try {
          receive(data, (result) => {
            cleanup();
            resolve(result);
          });
        } catch (error) {
          fail(error);
        }
      };
      worker.onerror = (event) => fail(new AppError('The speech worker stopped unexpectedly.', {
        code: 'ASR_WORKER_FAILED',
        hint: 'Retry the transcription, or select a smaller model or the CPU backend.',
        cause: event.message,
      }));
      worker.onmessageerror = () => fail(new AppError('The speech worker returned an unreadable response.'));
      try {
        worker.postMessage(request, transfer);
      } catch (error) {
        fail(error);
      }
    });
  }
}
