/** File checksums (MD5, SHA, CRC32, Adler32) off the main thread. */
import { fingerprint, type ChecksumMode, type FileChecksums } from './file-metadata';

const scope = self as unknown as {
  postMessage: (message: { id: number; value?: FileChecksums | string; error?: string }) => void;
  onmessage: ((event: MessageEvent<{ id: number; file: Blob; mode: ChecksumMode }>) => void) | null;
};

scope.onmessage = async (event) => {
  const { id, file, mode } = event.data;
  try {
    scope.postMessage({ id, value: await fingerprint(file, mode) });
  } catch (error) {
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
