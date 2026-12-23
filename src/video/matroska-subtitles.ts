import type { SubtitleStreamInfo } from '../audio/audio-ffmpeg.ts';

// Matroska Tracks and TrackEntry elements. Media blocks and attachments
// are skipped by their declared size, without loading whole payloads.
const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const HEADER_WINDOW = 64 * 1024;
const MAX_TRACKS_BYTES = 2 * 1024 * 1024;

interface Element {
  id: number;
  start: number;
  end: number;
  unknownSize: boolean;
}

const subtitleCodecs: Record<string, string> = {
  'S_TEXT/UTF8': 'subrip',
  'S_TEXT/ASS': 'ass',
  'S_TEXT/SSA': 'ssa',
  'S_ASS': 'ass',
  'S_SSA': 'ssa',
  'S_TEXT/WEBVTT': 'webvtt',
  'D_WEBVTT/SUBTITLES': 'webvtt',
  'D_WEBVTT/CAPTIONS': 'webvtt',
  'D_WEBVTT/DESCRIPTIONS': 'webvtt',
  'D_WEBVTT/METADATA': 'webvtt',
  'S_HDMV/PGS': 'hdmv_pgs_subtitle',
  'S_VOBSUB': 'dvd_subtitle',
};

function readVint(bytes: Uint8Array, offset: number, keepMarker: boolean) {
  const first = bytes[offset];
  if (!first) return null;
  let marker = 0x80;
  let width = 1;
  while (!(first & marker)) {
    marker >>= 1;
    width += 1;
  }
  if (width > (keepMarker ? 4 : 8) || offset + width > bytes.length) return null;
  let value = keepMarker ? first : first & (marker - 1);
  let allOnes = !keepMarker && value === marker - 1;
  for (let i = 1; i < width; i += 1) {
    const byte = bytes[offset + i];
    value = value * 256 + byte;
    allOnes &&= byte === 255;
  }
  if (!allOnes && !Number.isSafeInteger(value)) return null;
  return { value, width, allOnes };
}

function elementAt(bytes: Uint8Array, offset: number, limit: number, base = 0): Element | null {
  const id = readVint(bytes, offset, true);
  if (!id) return null;
  const size = readVint(bytes, offset + id.width, false);
  if (!size) return null;
  const start = base + offset + id.width + size.width;
  if (start > limit || (!size.allOnes && size.value > limit - start)) return null;
  return { id: id.value, start, end: size.allOnes ? limit : start + size.value, unknownSize: size.allOnes };
}

function* children(bytes: Uint8Array, start: number, end: number): Generator<Element> {
  while (start < end) {
    const field = elementAt(bytes, start, end);
    if (!field || field.unknownSize) throw new Error('Incomplete Matroska track metadata');
    yield field;
    start = field.end;
  }
}

function readTracks(bytes: Uint8Array): SubtitleStreamInfo[] {
  const tracks: SubtitleStreamInfo[] = [];
  const decoder = new TextDecoder();
  for (const entry of children(bytes, 0, bytes.length)) {
    if (entry.id !== TRACK_ENTRY) continue;
    let subtitle = false;
    let codec = '';
    let language = 'eng';
    let languageTag = '';
    let title = '';
    let isDefault = true;
    let forced = false;
    for (const field of children(bytes, entry.start, entry.end)) {
      const data = bytes.subarray(field.start, field.end);
      switch (field.id) {
        case 0x83: subtitle = data.at(-1) === 17 && !data.subarray(0, -1).some(Boolean); break;
        case 0x86: codec = decoder.decode(data).replace(/\0+$/, ''); break;
        case 0x22b59c: language = decoder.decode(data).replace(/\0+$/, ''); break;
        case 0x22b59d: languageTag = decoder.decode(data).replace(/\0+$/, ''); break;
        case 0x536e: title = decoder.decode(data).replace(/\0+$/, ''); break;
        case 0x88: isDefault = data.some(Boolean); break;
        case 0x55aa: forced = data.some(Boolean); break;
      }
    }
    if (subtitle) {
      if (!codec) throw new Error('Missing Matroska subtitle codec');
      const tag = languageTag || language;
      tracks.push({
        index: tracks.length, codec: subtitleCodecs[codec] ?? codec,
        language: tag && tag !== 'und' ? tag : null, title: title || null, default: isDefault, forced,
      });
    }
  }
  return tracks;
}

const SEEK_HEAD = 0x114d9b74;
const ATTACHMENTS = 0x1941a469;

function uint(bytes: Uint8Array): number {
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

function seekPosition(bytes: Uint8Array, id: number): number | null {
  for (const seek of children(bytes, 0, bytes.length)) {
    if (seek.id !== 0x4dbb) continue;
    let targetId = 0;
    let position = -1;
    for (const field of children(bytes, seek.start, seek.end)) {
      const value = uint(bytes.subarray(field.start, field.end));
      if (field.id === 0x53ab) targetId = value;
      if (field.id === 0x53ac) position = value;
    }
    if (targetId === id && Number.isSafeInteger(position) && position >= 0) return position;
  }
  return null;
}

function matroskaReader(file: Blob, windowSize = HEADER_WINDOW, onRead?: (bytes: number, ms: number) => void) {
  let windowOffset = -1;
  let bytes: Uint8Array = new Uint8Array();
  const read = async (at: number, length: number) => {
    if (at < windowOffset || at + length > windowOffset + bytes.length) {
      windowOffset = at;
      const before = onRead ? performance.now() : 0;
      const slice = file.slice(at, at + Math.max(windowSize, length));
      bytes = new Uint8Array(await slice.arrayBuffer());
      onRead?.(bytes.length, performance.now() - before);
    }
    return bytes.subarray(at - windowOffset, at - windowOffset + length);
  };
  return {
    read,
    async element(at: number, end: number) {
      if (at >= end) return null;
      return elementAt(await read(at, Math.min(12, end - at)), 0, end, at);
    },
  };
}

async function readSegment(file: Blob, reader: ReturnType<typeof matroskaReader>): Promise<Element | null> {
  const header = await reader.element(0, file.size);
  if (header?.id !== EBML || header.unknownSize) return null;
  let segment = await reader.element(header.end, file.size);
  while (segment && (segment.id === 0xec || segment.id === 0xbf) && !segment.unknownSize) {
    segment = await reader.element(segment.end, file.size);
  }
  return segment?.id === SEGMENT ? segment : null;
}

async function findSegmentElement(file: Blob, id: number, reader = matroskaReader(file)): Promise<Element | null> {
  const segment = await readSegment(file, reader);
  if (segment?.id !== SEGMENT) return null;
  let position = segment.start;
  for (let i = 0; i < 128; i += 1) {
    const element = await reader.element(position, segment.end);
    if (!element || element.unknownSize) return null;
    if (element.id === id) return element;
    if (element.id === SEEK_HEAD && element.end - element.start <= HEADER_WINDOW) {
      try {
        const indexed = seekPosition(await reader.read(element.start, element.end - element.start), id);
        if (indexed !== null) {
          const target = await reader.element(segment.start + indexed, segment.end);
          if (target?.id === id && !target.unknownSize) return target;
        }
      } catch {
        // Malformed seek indexes do not prevent scanning the main headers.
      }
    }
    position = element.end;
  }
  return null;
}

const INFO = 0x1549a966;
const CLUSTER = 0x1f43b675;
const MAX_PGS_PACKET = 16 * 1024 * 1024;

/** Remap a Matroska stream to just the requested audio blocks, retaining their timestamps and lacing. */
export async function* matroskaAudioBytes(
  file: Blob, ordinal: number, onRead: (bytes: number, ms: number) => void,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const reader = matroskaReader(file, 4096, onRead);
  const header = await reader.element(0, file.size);
  const segment = await readSegment(file, reader);
  const tracks = segment && await findSegmentElement(file, TRACKS, reader);
  const info = segment && await findSegmentElement(file, INFO, reader);
  if (!header || !segment || !tracks || !info || tracks.end - tracks.start > MAX_TRACKS_BYTES) {
    throw new Error('Matroska audio header is unavailable.');
  }
  const bytes = await reader.read(tracks.start, tracks.end - tracks.start);
  let number = 0;
  let audio = 0;
  for (const entry of children(bytes, 0, bytes.length)) {
    if (entry.id !== TRACK_ENTRY) continue;
    const fields = [...children(bytes, entry.start, entry.end)];
    const value = (id: number) => {
      const field = fields.find((candidate) => candidate.id === id);
      return field ? uint(bytes.subarray(field.start, field.end)) : 0;
    };
    if (value(0x83) !== 2 || audio++ !== ordinal) continue;
    number = value(0xd7);
    break;
  }
  if (!number) throw new Error('Matroska audio track is unavailable.');

  const raw = async (reader: ReturnType<typeof matroskaReader>, at: number, end: number) => {
    if (end - at > MAX_PGS_PACKET) throw new Error('Matroska audio element is too large.');
    return (await reader.read(at, end - at)).slice();
  };
  const idWithSize = (id: number[], size: number) => new Uint8Array([...id,
    0x10 | (size >>> 24), (size >>> 16) & 255, (size >>> 8) & 255, size & 255]);
  const elementBytes = async (id: number[], element: Element) => [
    idWithSize(id, element.end - element.start), await raw(reader, element.start, element.end),
  ];
  yield await raw(reader, 0, header.end);
  yield new Uint8Array([0x18, 0x53, 0x80, 0x67, 0xff]);
  yield* await elementBytes([0x15, 0x49, 0xa9, 0x66], info);
  yield* await elementBytes([0x16, 0x54, 0xae, 0x6b], tracks);

  const audioCluster = async (cluster: Element) => {
    const reader = matroskaReader(file, 4096, onRead);
    const selected = async (block: Element) =>
      readVint(await reader.read(block.start, Math.min(block.end - block.start, 8)), 0, false)?.value === number;
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let timestamp: Uint8Array<ArrayBuffer> | undefined;
    for (let offset = cluster.start; offset < cluster.end;) {
      const field = await reader.element(offset, cluster.end);
      if (!field || field.unknownSize) throw new Error('Unknown Matroska block size.');
      if (field.id === 0xe7) timestamp = await raw(reader, offset, field.end);
      if (field.id === 0xa3 && await selected(field)) parts.push(await raw(reader, offset, field.end));
      if (field.id === 0xa0) {
        for (let child = field.start; child < field.end;) {
          const item = await reader.element(child, field.end);
          if (!item || item.unknownSize) throw new Error('Unknown Matroska BlockGroup size.');
          if (item.id === 0xa1 && await selected(item)) parts.push(await raw(reader, offset, field.end));
          child = item.end;
        }
      }
      offset = field.end;
    }
    if (!timestamp || !parts.length) return null;
    const size = parts.reduce((sum, part) => sum + part.length, timestamp.length);
    if (size >= 0x0fffffff) throw new Error('Matroska audio cluster is too large.');
    const prefix = idWithSize([0x1f, 0x43, 0xb6, 0x75], size);
    const output = new Uint8Array(prefix.length + size);
    let offset = 0;
    for (const part of [prefix, timestamp, ...parts]) {
      output.set(part, offset);
      offset += part.length;
    }
    return output;
  };

  const clusters = async function* () {
    for (let position = segment.start; position < segment.end;) {
      const cluster = await reader.element(position, segment.end);
      if (!cluster || cluster.unknownSize) throw new Error('Unknown Matroska cluster size.');
      position = cluster.end;
      if (cluster.id === CLUSTER) yield cluster;
    }
  }();
  // Deliver the first cluster immediately. Pipeline later header and audio reads
  // across clusters so hundreds of small reads do not serialize behind one another.
  const first = await clusters.next();
  if (first.done) return;
  const initial = await audioCluster(first.value);
  if (initial) yield initial;
  while (true) {
    const batch: Array<Promise<Uint8Array<ArrayBuffer> | null>> = [];
    for (let index = 0; index < 12; index += 1) {
      const next = await clusters.next();
      if (next.done) break;
      const pending = audioCluster(next.value);
      void pending.catch(() => undefined);
      batch.push(pending);
    }
    if (!batch.length) break;
    for (const pending of batch) {
      const chunk = await pending;
      if (chunk) yield chunk;
    }
  }
}

async function inflatePgs(packet: Blob): Promise<ArrayBuffer> {
  const reader = packet.stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return new Blob(chunks).arrayBuffer();
      size += value.byteLength;
      if (size > MAX_PGS_PACKET) throw new Error('Oversized PGS block.');
      chunks.push(new Uint8Array(value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function pgsTrack(bytes: Uint8Array, ordinal: number): { number: number; compressed: boolean } | null {
  let subtitle = 0;
  for (const entry of children(bytes, 0, bytes.length)) {
    if (entry.id !== TRACK_ENTRY) continue;
    const fields = [...children(bytes, entry.start, entry.end)];
    const value = (id: number) => {
      const field = fields.find((candidate) => candidate.id === id);
      return field && bytes.subarray(field.start, field.end);
    };
    if (uint(value(0x83) ?? new Uint8Array()) !== 17 || subtitle++ !== ordinal) continue;
    const codec = new TextDecoder().decode(value(0x86)).replace(/\0+$/, '');
    const trackNumber = value(0xd7);
    if (codec !== 'S_HDMV/PGS' || !trackNumber) return null;
    const encodings = value(0x6d80);
    if (encodings) {
      const [encoding, extra] = children(encodings, 0, encodings.length);
      if (encoding?.id !== 0x6240 || extra) return null;
      let compression = false;
      for (const field of children(encodings, encoding.start, encoding.end)) {
        const content = encodings.subarray(field.start, field.end);
        if (field.id === 0x5035 || (field.id === 0x5033 && uint(content)) ||
            (field.id === 0x5032 && uint(content) !== 1)) return null;
        if (field.id !== 0x5034) continue;
        compression = true;
        for (const option of children(encodings, field.start, field.end)) {
          if (option.id === 0x4254 && uint(encodings.subarray(option.start, option.end)) !== 0) return null;
        }
      }
      if (!compression) return null;
    }
    return { number: uint(trackNumber), compressed: Boolean(encodings) };
  }
  return null;
}

/** Read only Matroska block headers and the requested PGS payloads, skipping video and audio data. */
export async function readMatroskaPgs(
  file: Blob, ordinal: number, signal: AbortSignal,
): Promise<{ data: Blob; ends: Map<number, number> } | null> {
  const reader = matroskaReader(file, 16 * 1024);
  const segment = await readSegment(file, reader);
  if (!segment) return null;
  const tracks = await findSegmentElement(file, TRACKS);
  if (!tracks || tracks.end - tracks.start > MAX_TRACKS_BYTES) return null;
  const track = pgsTrack(await reader.read(tracks.start, tracks.end - tracks.start), ordinal);
  if (!track) return null;
  const info = await findSegmentElement(file, INFO);
  let scale = 1_000_000;
  if (info && info.end - info.start <= HEADER_WINDOW) {
    const bytes = await reader.read(info.start, info.end - info.start);
    for (const field of children(bytes, 0, bytes.length)) {
      if (field.id === 0x2ad7b1) scale = uint(bytes.subarray(field.start, field.end));
    }
  }
  const parts: BlobPart[] = [];
  const ends = new Map<number, number>();
  const copyBlock = async (block: Element, clusterTime: number, duration: number) => {
    const header = await reader.read(block.start, Math.min(11, block.end - block.start));
    const number = readVint(header, 0, false);
    if (!number || number.value !== track.number) return;
    if (number.width + 3 > header.length || header[number.width + 2] & 6) throw new Error('Unsupported PGS block layout.');
    const relative = new DataView(header.buffer, header.byteOffset, header.byteLength).getInt16(number.width);
    const timestamp = Math.max(0, Math.round((clusterTime + relative) * scale * 9 / 100_000));
    const start = block.start + number.width + 3;
    if (block.end - start > MAX_PGS_PACKET) throw new Error('Oversized PGS block.');
    const packet = file.slice(start, block.end);
    const bytes = new Uint8Array(track.compressed ? await inflatePgs(packet) : await packet.arrayBuffer());
    for (let i = 0; i < bytes.length;) {
      if (i + 3 > bytes.length) throw new Error('Truncated Matroska PGS segment.');
      const end = i + 3 + bytes[i + 1] * 256 + bytes[i + 2];
      if (end > bytes.length) throw new Error('Truncated Matroska PGS segment.');
      const sup = new Uint8Array(10);
      const view = new DataView(sup.buffer);
      view.setUint16(0, 0x5047);
      view.setUint32(2, timestamp);
      view.setUint32(6, timestamp);
      if (bytes[i] === 0x16 && duration > 0) ends.set(timestamp, timestamp / 90_000 + duration * scale / 1e9);
      parts.push(sup, bytes.subarray(i, end));
      i = end;
    }
  };
  for (let position = segment.start; position < segment.end;) {
    signal.throwIfAborted();
    const cluster = await reader.element(position, segment.end);
    if (!cluster || cluster.unknownSize) return null;
    position = cluster.end;
    if (cluster.id !== CLUSTER) continue;
    let timestamp = 0;
    for (let offset = cluster.start; offset < cluster.end;) {
      signal.throwIfAborted();
      const field = await reader.element(offset, cluster.end);
      if (!field || field.unknownSize) return null;
      offset = field.end;
      if (field.id === 0xe7) timestamp = uint(await reader.read(field.start, field.end - field.start));
      else if (field.id === 0xa3) await copyBlock(field, timestamp, 0);
      else if (field.id === 0xa0) {
        let block: Element | undefined;
        let duration = 0;
        for (let child = field.start; child < field.end;) {
          const item = await reader.element(child, field.end);
          if (!item || item.unknownSize) return null;
          child = item.end;
          if (item.id === 0xa1) block = item;
          else if (item.id === 0x9b) duration = uint(await reader.read(item.start, item.end - item.start));
        }
        if (block) await copyBlock(block, timestamp, duration);
      }
    }
  }
  return parts.length ? { data: new Blob(parts, { type: 'application/x-pgs' }), ends } : null;
}

/** Read only header metadata. Null leaves discovery to the FFmpeg probe. */
export async function readMatroskaSubtitleTracks(file: Blob): Promise<SubtitleStreamInfo[] | null> {
  const tracks = await findSegmentElement(file, TRACKS);
  if (!tracks || tracks.end - tracks.start > MAX_TRACKS_BYTES) return null;
  try {
    return readTracks(new Uint8Array(await file.slice(tracks.start, tracks.end).arrayBuffer()));
  } catch {
    return null;
  }
}

const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

/** Fonts are read from the source file when needed and stay on-device. */
export async function readMatroskaFonts(file: Blob): Promise<Uint8Array[]> {
  const attachments = await findSegmentElement(file, ATTACHMENTS);
  if (!attachments || attachments.end - attachments.start > MAX_ATTACHMENT_BYTES) return [];
  try {
    const bytes = new Uint8Array(await file.slice(attachments.start, attachments.end).arrayBuffer());
    const fonts: Uint8Array[] = [];
    const decoder = new TextDecoder();
    for (const attachment of children(bytes, 0, bytes.length)) {
      if (attachment.id !== 0x61a7) continue;
      let fontFile = false;
      let data: Uint8Array | undefined;
      for (const field of children(bytes, attachment.start, attachment.end)) {
        const value = bytes.subarray(field.start, field.end);
        if (field.id === 0x466e) fontFile ||= /\.(ttf|otf|ttc|otc|woff2?)\0*$/i.test(decoder.decode(value));
        if (field.id === 0x4660) fontFile ||= /font|opentype|truetype/i.test(decoder.decode(value));
        if (field.id === 0x465c) data = value;
      }
      if (fontFile && data?.length) fonts.push(data.slice());
    }
    return fonts;
  } catch {
    return [];
  }
}
