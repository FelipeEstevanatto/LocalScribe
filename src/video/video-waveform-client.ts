import type { WaveEnvelope, Waveform, WaveformProgress, WaveformRequest, WaveformScanStats } from './video-waveform.ts';

export function requestWaveform(
  request: Extract<WaveformRequest, { kind: 'overview' | 'pcm' }>, signal: AbortSignal,
  onProgress?: (progress: WaveformProgress) => void, onStats?: (stats: WaveformScanStats) => void,
): Promise<Waveform | null>;
export function requestWaveform(
  request: Extract<WaveformRequest, { kind: 'range' }>, signal: AbortSignal,
): Promise<WaveEnvelope | null>;
export function requestWaveform(
  request: WaveformRequest, signal: AbortSignal, onProgress?: (progress: WaveformProgress) => void,
  onStats?: (stats: WaveformScanStats) => void,
): Promise<Waveform | WaveEnvelope | null> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./video-waveform-worker.ts', import.meta.url), { type: 'module' });
    const cleanup = (): void => {
      signal.removeEventListener('abort', cancel);
      worker.terminate();
    };
    const cancel = (): void => {
      cleanup();
      reject(signal.reason);
    };
    const fail = (): void => {
      cleanup();
      resolve(null);
    };
    signal.addEventListener('abort', cancel, { once: true });
    worker.onmessage = (event: MessageEvent<Waveform | WaveEnvelope | WaveformProgress | WaveformScanStats | null>) => {
      if (event.data && 'kind' in event.data) {
        if (event.data.kind === 'progress') onProgress?.(event.data);
        else onStats?.(event.data);
        return;
      }
      cleanup();
      resolve(event.data);
    };
    worker.onerror = fail;
    worker.onmessageerror = fail;
    try {
      worker.postMessage(request, request.kind === 'pcm' ? request.channels.map((channel) => channel.buffer) : []);
    } catch {
      fail();
    }
  });
}
