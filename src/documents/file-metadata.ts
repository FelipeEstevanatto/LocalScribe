/**
 * File-level fingerprints used by the metadata viewer: cryptographic hashes,
 * checksums, and the first-bytes preview shown by tools like exif.tools.
 */

export interface FileChecksums {
  md5: string;
  sha1: string;
  sha256: string;
  sha512: string;
  crc32: string;
  adler32: string;
}

export function hexPreview(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(' ');
}

/** Single-line printable preview, matching the "Head Text" field. */
export function headText(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => {
    if (byte === 9 || byte === 10 || byte === 13) return ' ';
    return byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.';
  }).join('');
}

/** Multi-line ASCII preview that keeps line breaks and tabs. */
export function asciiPreview(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => {
    if (byte === 9 || byte === 10 || byte === 13) return String.fromCharCode(byte);
    return byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.';
  }).join('');
}

let crcTable: Uint32Array | null = null;

function makeCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

export function crc32(bytes: Uint8Array, seed = 0): number {
  crcTable ??= makeCrcTable();
  let crc = ~seed >>> 0;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = crcTable[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return ~crc >>> 0;
}

export function crc32Hex(bytes: Uint8Array): string {
  return crc32(bytes).toString(16).padStart(8, '0');
}

export function adler32Hex(bytes: Uint8Array): string {
  const mod = 65521;
  let a = 1;
  let b = 0;
  for (let index = 0; index < bytes.length;) {
    const end = Math.min(index + 5552, bytes.length);
    for (; index < end; index += 1) {
      a += bytes[index];
      b += a;
    }
    a %= mod;
    b %= mod;
  }
  return (((b << 16) | a) >>> 0).toString(16).padStart(8, '0');
}

export type ChecksumMode = 'all' | 'sha256' | 'crc32';

export async function fingerprint(file: Blob, mode: ChecksumMode, signal?: AbortSignal): Promise<FileChecksums | string> {
  const wasm = await import('hash-wasm');
  const algorithms = mode === 'all'
    ? [wasm.createMD5, wasm.createSHA1, wasm.createSHA256, wasm.createSHA512, wasm.createCRC32, wasm.createAdler32]
    : [mode === 'sha256' ? wasm.createSHA256 : wasm.createCRC32];
  const hashers = await Promise.all(algorithms.map((create) => create()));
  const reader = file.stream().getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      for (const hasher of hashers) hasher.update(value);
    }
  } finally {
    await reader.cancel();
  }
  const [md5, sha1, sha256, sha512, crc32, adler32] = hashers.map((hasher) => hasher.digest());
  return mode === 'all' ? { md5, sha1, sha256, sha512, crc32, adler32 } : md5;
}

export async function checksumsFor(file: Blob): Promise<FileChecksums> {
  return await fingerprint(file, 'all') as FileChecksums;
}
