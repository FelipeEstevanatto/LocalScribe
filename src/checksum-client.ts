import { fingerprint, type ChecksumMode, type FileChecksums } from './file-metadata';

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

async function fingerprintOffThread(file: Blob, mode: ChecksumMode): Promise<FileChecksums | string> {
  if (typeof Worker === 'undefined') return fingerprint(file, mode);
  const target = checksumWorker();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      target.postMessage({ id, file, mode });
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

export async function checksumsOffThread(file: Blob): Promise<FileChecksums> {
  return await fingerprintOffThread(file, 'all') as FileChecksums;
}

export async function sha256OffThread(file: Blob): Promise<string> {
  return await fingerprintOffThread(file, 'sha256') as string;
}

export async function crc32OffThread(file: Blob): Promise<number> {
  return Number.parseInt(await fingerprintOffThread(file, 'crc32') as string, 16);
}
