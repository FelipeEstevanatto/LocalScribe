/**
 * Minimal ZIP writer (stored, no compression). Audio and video are already
 * compressed, so storing keeps it fast and the archive streams from Blobs
 * without loading every file into memory at once.
 */

import { crc32OffThread } from '../documents/checksum-client.ts';
export { crc32 } from '../documents/file-metadata.ts';

function dosTime(date: Date): { time: number; date: number } {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/** Unique names inside the archive ("a.mp3", "a (2).mp3", …). */
export function uniqueNames(names: string[]): string[] {
  const reserved = new Set(names);
  const nextSuffix = new Map<string, number>();
  return names.map((name) => {
    let suffix = nextSuffix.get(name);
    if (suffix === undefined) {
      nextSuffix.set(name, 2);
      return name;
    }
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : '';
    let candidate: string;
    do {
      candidate = `${stem} (${suffix})${extension}`;
      suffix += 1;
    } while (reserved.has(candidate));
    reserved.add(candidate);
    nextSuffix.set(name, suffix);
    return candidate;
  });
}

const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;
const ZIP64_FIELD = 1;

function zip64Extra(values: number[]): DataView<ArrayBuffer> {
  const view = new DataView(new ArrayBuffer(values.length ? 4 + values.length * 8 : 0));
  if (values.length) {
    view.setUint16(0, ZIP64_FIELD, true);
    view.setUint16(2, values.length * 8, true);
    values.forEach((value, index) => view.setBigUint64(4 + index * 8, BigInt(value), true));
  }
  return view;
}

export async function createZip(files: { name: string; blob: Blob }[], now = new Date(), signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  const encoder = new TextEncoder();
  const { time, date } = dosTime(now);
  const parts: BlobPart[] = [];
  const central: BlobPart[] = [];
  let offset = 0;
  let centralSize = 0;
  let zip64 = files.length >= MAX_U16;
  const names = uniqueNames(files.map(({ name }) => name));
  for (const [index, { blob }] of files.entries()) {
    const name = encoder.encode(names[index]);
    if (name.length > MAX_U16) throw new Error('A ZIP entry name is too long.');
    const large = blob.size >= MAX_U32;
    const distant = offset >= MAX_U32;
    zip64 ||= large || distant;
    const sizes64 = large ? [blob.size, blob.size] : [];
    const localExtra = zip64Extra(sizes64);
    const centralExtra = zip64Extra(distant ? [...sizes64, offset] : sizes64);
    const size32 = Math.min(MAX_U32, blob.size);
    signal?.throwIfAborted();
    const crc = await crc32OffThread(blob, signal);
    signal?.throwIfAborted();

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, large ? 45 : 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size32, true);
    local.setUint32(22, size32, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, localExtra.byteLength, true);
    parts.push(local.buffer, name, localExtra.buffer, blob);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 45, true);
    entry.setUint16(6, large || distant ? 45 : 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(12, time, true);
    entry.setUint16(14, date, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, size32, true);
    entry.setUint32(24, size32, true);
    entry.setUint16(28, name.length, true);
    entry.setUint16(30, centralExtra.byteLength, true);
    entry.setUint32(42, Math.min(MAX_U32, offset), true);
    central.push(entry.buffer, name, centralExtra.buffer);
    centralSize += entry.byteLength + name.length + centralExtra.byteLength;
    offset += local.byteLength + name.length + localExtra.byteLength + blob.size;
  }
  zip64 ||= offset >= MAX_U32 || centralSize >= MAX_U32;
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Math.min(MAX_U16, files.length), true);
  end.setUint16(10, Math.min(MAX_U16, files.length), true);
  end.setUint32(12, Math.min(MAX_U32, centralSize), true);
  end.setUint32(16, Math.min(MAX_U32, offset), true);
  const trailers: BlobPart[] = [];
  if (zip64) {
    const end64 = new DataView(new ArrayBuffer(56));
    end64.setUint32(0, 0x06064b50, true);
    end64.setBigUint64(4, 44n, true);
    end64.setUint16(12, 45, true);
    end64.setUint16(14, 45, true);
    end64.setBigUint64(24, BigInt(files.length), true);
    end64.setBigUint64(32, BigInt(files.length), true);
    end64.setBigUint64(40, BigInt(centralSize), true);
    end64.setBigUint64(48, BigInt(offset), true);
    const locator = new DataView(new ArrayBuffer(20));
    locator.setUint32(0, 0x07064b50, true);
    locator.setBigUint64(8, BigInt(offset + centralSize), true);
    locator.setUint32(16, 1, true);
    trailers.push(end64.buffer, locator.buffer);
  }
  return new Blob([...parts, ...central, ...trailers, end.buffer], { type: 'application/zip' });
}

interface ZipEntry {
  name: string;
  blob: Blob;
}

function zipNumber(view: DataView, offset: number): number {
  const value = Number(view.getBigUint64(offset, true));
  if (!Number.isSafeInteger(value)) throw new Error('The ZIP archive is too large to address.');
  return value;
}

async function zipDirectory(archive: Blob) {
  const origin = Math.max(0, archive.size - 22 - MAX_U16 - 20);
  const tail = new DataView(await archive.slice(origin).arrayBuffer());
  let end = tail.byteLength - 22;
  for (; end >= 0; end -= 1) {
    if (tail.getUint32(end, true) === 0x06054b50 && end + 22 + tail.getUint16(end + 20, true) === tail.byteLength) break;
  }
  if (end < 0) throw new Error('This is not a readable ZIP archive.');
  const locator = end - 20;
  if (tail.getUint16(end + 4, true) || tail.getUint16(end + 6, true)) {
    throw new Error('Multi-disk ZIP archives are unsupported.');
  }
  if (locator >= 0 && tail.getUint32(locator, true) === 0x07064b50) {
    const at = zipNumber(tail, locator + 8);
    if (tail.getUint32(locator + 4, true) || tail.getUint32(locator + 16, true) !== 1 ||
        at + 56 > origin + locator) throw new Error('The ZIP64 directory locator is invalid.');
    const record = new DataView(await archive.slice(at, at + 56).arrayBuffer());
    if (record.getUint32(0, true) !== 0x06064b50 || record.getBigUint64(4, true) < 44n ||
        record.getUint32(16, true) || record.getUint32(20, true) ||
        record.getBigUint64(24, true) !== record.getBigUint64(32, true)) {
      throw new Error('The ZIP64 directory record is invalid.');
    }
    return { count: zipNumber(record, 32), size: zipNumber(record, 40), offset: zipNumber(record, 48), limit: at };
  }
  const count = tail.getUint16(end + 10, true);
  if (tail.getUint16(end + 8, true) !== count) throw new Error('Multi-disk ZIP archives are unsupported.');
  return { count, size: tail.getUint32(end + 12, true), offset: tail.getUint32(end + 16, true), limit: origin + end };
}

function zipEntryLocation(header: DataView, extra: DataView) {
  let uncompressed = header.getUint32(24, true);
  let compressed = header.getUint32(20, true);
  let offset = header.getUint32(42, true);
  const disk = header.getUint16(34, true);
  if (disk !== 0) throw new Error('Multi-disk ZIP archives are unsupported.');
  if (uncompressed === MAX_U32 || compressed === MAX_U32 || offset === MAX_U32) {
    let found = false;
    for (let at = 0; at + 4 <= extra.byteLength;) {
      const tag = extra.getUint16(at, true);
      const length = extra.getUint16(at + 2, true);
      at += 4;
      if (at + length > extra.byteLength) break;
      if (tag === ZIP64_FIELD) {
        const needed = Number(uncompressed === MAX_U32) + Number(compressed === MAX_U32) + Number(offset === MAX_U32);
        if (length < 8 * needed) break;
        let field = at;
        if (uncompressed === MAX_U32) { uncompressed = zipNumber(extra, field); field += 8; }
        if (compressed === MAX_U32) { compressed = zipNumber(extra, field); field += 8; }
        if (offset === MAX_U32) offset = zipNumber(extra, field);
        found = true;
        break;
      }
      at += length;
    }
    if (!found) throw new Error('A ZIP64 entry is missing its sizes or offset.');
  }
  return { uncompressed, compressed, offset };
}

/** Read stored or deflated ZIP entries. Read only the tail, directory and local headers. */
export async function readZip(archive: Blob, signal?: AbortSignal): Promise<ZipEntry[]> {
  signal?.throwIfAborted();
  const directory = await zipDirectory(archive);
  const end = directory.offset + directory.size;
  if (end > directory.limit || directory.count > Math.floor(directory.size / 46)) {
    throw new Error('The ZIP central directory is incomplete.');
  }
  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  let windowOffset = directory.offset;
  let window = new DataView(new ArrayBuffer(0));
  async function directoryBytes(at: number, count: number): Promise<DataView> {
    if (at + count > end) throw new Error('The ZIP central directory is incomplete.');
    if (at + count > windowOffset + window.byteLength) {
      windowOffset = at;
      window = new DataView(await archive.slice(at, Math.min(end, at + Math.max(count, 1024 * 1024))).arrayBuffer());
    }
    return new DataView(window.buffer, at - windowOffset, count);
  }
  let cursor = directory.offset;
  for (let index = 0; index < directory.count; index += 1) {
    signal?.throwIfAborted();
    const header = await directoryBytes(cursor, 46);
    if (header.getUint32(0, true) !== 0x02014b50) throw new Error('The ZIP directory entry is invalid.');
    const method = header.getUint16(10, true);
    const nameLength = header.getUint16(28, true);
    const extraLength = header.getUint16(30, true);
    const commentLength = header.getUint16(32, true);
    const data = await directoryBytes(cursor + 46, nameLength + extraLength + commentLength);
    cursor += 46 + data.byteLength;
    const name = decoder.decode(new Uint8Array(data.buffer, data.byteOffset, nameLength));
    if (name.endsWith('/')) continue;
    if (header.getUint16(8, true) & 1) throw new Error('Encrypted ZIP entries are unsupported.');
    const extra = new DataView(data.buffer, data.byteOffset + nameLength, extraLength);
    const { compressed, uncompressed, offset } = zipEntryLocation(header, extra);
    if (offset + 30 > directory.offset) throw new Error('A ZIP entry offset is invalid.');
    const local = new DataView(await archive.slice(offset, offset + 30).arrayBuffer());
    if (local.getUint32(0, true) !== 0x04034b50) throw new Error('A ZIP entry header is corrupt.');
    const start = offset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
    if (start + compressed > directory.offset) throw new Error('A ZIP entry is truncated.');
    const raw = archive.slice(start, start + compressed);
    let blob: Blob;
    if (method === 0) blob = raw;
    else if (method === 8) blob = await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    else throw new Error('The ZIP entry ' + name + ' uses an unsupported compression method (' + method + ').');
    if (blob.size !== uncompressed) throw new Error('The ZIP entry ' + name + ' has an invalid size.');
    entries.push({ name, blob });
  }
  if (!entries.length) throw new Error('The ZIP archive is empty.');
  return entries;
}
