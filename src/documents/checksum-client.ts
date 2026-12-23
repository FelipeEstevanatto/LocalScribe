import { fingerprint, type ChecksumMode, type FileChecksums } from './file-metadata.ts';

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, { resolve: (value: FileChecksums | string) => void; reject: (error: Error) => void }>();

function checksumWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(new URL('./checksum-worker.ts', import.meta.url), { type: 'module', name: 'checksums' });
  created.onmessage = (event: MessageEvent<{ id: number; value?: FileChecksums | string; error?: string }>) => {
    const request = pending.get(event.data.id);
    if (!request) return;
    pending.delete(event.data.id);
    if (event.data.error !== undefined) request.reject(new Error(event.data.error));
    else if (event.data.value !== undefined) request.resolve(event.data.value);
    else request.reject(new Error('The checksum worker returned no result.'));
  };
  created.onerror = (event) => {
    event.preventDefault();
    created.terminate();
    if (worker === created) worker = null;
    const error = new Error(event.message || 'The checksum worker failed.');
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  worker = created;
  return created;
}

async function fingerprintOffThread(file: Blob, mode: ChecksumMode, signal?: AbortSignal): Promise<FileChecksums | string> {
  signal?.throwIfAborted();
  if (typeof Worker === 'undefined') return fingerprint(file, mode, signal);
  const target = checksumWorker();
  const id = ++nextId;
  const cancel = () => target.postMessage({ id, cancel: true });
  signal?.addEventListener('abort', cancel, { once: true });
  return new Promise<FileChecksums | string>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      target.postMessage({ id, file, mode });
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  }).finally(() => signal?.removeEventListener('abort', cancel));
}

export async function checksumsOffThread(file: Blob, signal?: AbortSignal): Promise<FileChecksums> {
  return await fingerprintOffThread(file, 'all', signal) as FileChecksums;
}

export async function sha256OffThread(file: Blob, signal?: AbortSignal): Promise<string> {
  return await fingerprintOffThread(file, 'sha256', signal) as string;
}

export async function crc32OffThread(file: Blob, signal?: AbortSignal): Promise<number> {
  return Number.parseInt(await fingerprintOffThread(file, 'crc32', signal) as string, 16);
}
