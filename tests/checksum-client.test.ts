import { describe, expect, test } from 'bun:test';
import { checksumsOffThread, crc32OffThread, sha256OffThread } from '../src/documents/checksum-client.ts';
import { checksumsFor } from '../src/documents/file-metadata.ts';

describe('checksums off the main thread', () => {
  test('the worker returns the same checksums as the page', async () => {
    const bytes = new Uint8Array(3_000_017);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 2654435761) >>> 24;
    const blob = new Blob([bytes]);
    expect(await checksumsOffThread(blob)).toEqual(await checksumsFor(blob));
  });

  test('Privacy and archive hashing use the same streamed digests as Metadata', async () => {
    const blob = new Blob(['123456789']);
    const full = await checksumsOffThread(blob);
    expect(await sha256OffThread(blob)).toBe(full.sha256);
    expect(await crc32OffThread(blob)).toBe(0xcbf43926);
  });
});
