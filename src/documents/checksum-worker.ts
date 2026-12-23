/** File checksums (MD5, SHA, CRC32, Adler32) off the main thread. */
import { fingerprint, type ChecksumMode, type FileChecksums } from './file-metadata.ts';

const scope = self as unknown as {
  postMessage: (message: { id: number; value?: FileChecksums | string; error?: string }) => void;
  onmessage: ((event: MessageEvent<{ id: number; file: Blob; mode: ChecksumMode } | { id: number; cancel: true }>) => void) | null;
};

const running = new Map<number, AbortController>();
scope.onmessage = async (event) => {
  if ('cancel' in event.data) {
    running.get(event.data.id)?.abort();
    return;
  }
  const { id, file, mode } = event.data;
  const controller = new AbortController();
  running.set(id, controller);
  try {
    scope.postMessage({ id, value: await fingerprint(file, mode, controller.signal) });
  } catch (error) {
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  } finally {
    running.delete(id);
  }
};
