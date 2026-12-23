import { expect, test } from 'bun:test';
import { readMatroskaPgs } from '../src/video/matroska-subtitles.ts';
import { decodePgsPixels, readPgsFrames, writePgsTrack } from '../src/video/pgs-subtitles.ts';
import { mapEmbeddedCaptions, supportsEmbeddedSubtitle } from '../src/video/video-source-media.ts';

function segment(time: number, type: number, payload: number[] = []): number[] {
  const header = new DataView(new ArrayBuffer(13));
  header.setUint16(0, 0x5047);
  header.setUint32(2, Math.round(time * 90_000));
  header.setUint8(10, type);
  header.setUint16(11, payload.length);
  return [...new Uint8Array(header.buffer), ...payload];
}

test('PGS uses the clear display set as the end time and keeps fragmented images and placement', () => {
  const composition = [7, 128, 4, 56, 16, 0, 1, 128, 0, 0];
  const data = Uint8Array.from([
    ...segment(1, 0x16, [...composition, 1, 0, 1, 0, 0x80, 0, 100, 0, 200, 0, 1, 0, 0, 0, 1, 0, 1]),
    ...segment(1, 0x14, [0, 0, 1, 235, 128, 128, 255]),
    ...segment(1, 0x15, [0, 1, 0, 0x80, 0, 0, 9, 0, 3, 0, 1, 1, 1]),
    ...segment(1, 0x15, [0, 1, 0, 0x40, 1, 0, 0]),
    ...segment(1, 0x80),
    ...segment(2.5, 0x16, [...composition.slice(0, 7), 0, 0, 0, 0]),
    ...segment(2.5, 0x80),
  ]);
  const [frame] = readPgsFrames(data.buffer, 10);
  expect([frame.start, frame.end, frame.width, frame.height]).toEqual([1, 2.5, 1920, 1080]);
  const [image] = frame.images;
  expect([image.x, image.y, image.crop]).toEqual([100, 200, [1, 0, 1, 1]]);
  expect(image.chunks.flatMap(([start, end]) => [...data.subarray(start, end)])).toEqual([1, 1, 1, 0, 0]);
  const blob = new Blob([data]);
  const stream = { index: 0, codec: 'hdmv_pgs_subtitle', title: 'SDH', language: 'eng', default: true, forced: false };
  expect(supportsEmbeddedSubtitle(stream)).toBe(true);
  const [cue] = mapEmbeddedCaptions({
    duration: 10, start: 4, trimStart: 2,
    embeddedCaptions: { stream, cues: [{ start: 1, end: 2.5, text: 'PGS subtitle' }], pgs: { data: blob, frames: [frame] } },
  });
  expect([cue.start, cue.end]).toEqual([4, 4.5]);
  expect(cue.pgs).toEqual({ data: blob, frame });
});

test('PGS RLE preserves palette alpha and renders literal pixels, runs and new lines', () => {
  const pixels = decodePgsPixels(
    Uint8Array.of(1, 0, 0x82, 2, 0, 0, 0, 3, 0, 0),
    3, 2, [1, 235, 128, 128, 255, 2, 16, 128, 128, 128], true,
  );
  expect([...pixels]).toEqual([
    255, 255, 255, 255, 0, 0, 0, 128, 0, 0, 0, 128,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
});

test('PGS export keeps the original image bytes and writes the edited display and clear times', async () => {
  const rle = Uint8Array.of(1, 1, 0, 0);
  const exported = writePgsTrack([{
    start: 2, end: 2.75,
    pgs: {
      data: new Blob([rle]),
      frame: {
        start: 10, end: 12, width: 1920, height: 1080, palette: [1, 235, 128, 128, 255],
        images: [{ x: 100, y: 200, width: 2, height: 1, chunks: [[0, rle.length]] }],
      },
    },
  }]);
  const bytes = await exported.blob.arrayBuffer();
  const [frame] = readPgsFrames(bytes, 20);
  expect([frame.start, frame.end]).toEqual([2, 2.75]);
  const [[from, to]] = frame.images[0].chunks;
  expect(new Uint8Array(bytes, from, to - from)).toEqual(rle);
});

test('Matroska extraction selects the requested zlib-compressed subtitle block and keeps its duration', async () => {
  const element = (id: number[], payload: number[]) => [...id, 128 + payload.length, ...payload];
  const video = element([0xae], [...element([0xd7], [1]), ...element([0x83], [1])]);
  const compression = element([0x6d, 0x80], element([0x62, 0x40], element([0x50, 0x34], [0x42, 0x54, 0x81, 0])));
  const pgs = element([0xae], [
    ...element([0xd7], [2]), ...element([0x83], [17]),
    ...element([0x86], [...new TextEncoder().encode('S_HDMV/PGS')]), ...compression,
  ]);
  const payload = [
    0x16, 0, 19, 1, 64, 0, 180, 16, 0, 1, 0x80, 0, 0, 1, 0, 1, 0, 0, 0, 10, 0, 20,
    0x14, 0, 7, 0, 0, 1, 235, 128, 128, 255,
    0x15, 0, 14, 0, 1, 0, 0xc0, 0, 0, 7, 0, 1, 0, 1, 1, 0, 0,
    0x80, 0, 0,
  ];
  const compressed = [...new Uint8Array(await new Response(
    new Blob([Uint8Array.from(payload)]).stream().pipeThrough(new CompressionStream('deflate')),
  ).arrayBuffer())];
  const cluster = element([0x1f, 0x43, 0xb6, 0x75], [
    ...element([0xe7], [3, 232]),
    ...element([0xa3], [0x81, 0, 0, 0, 0]),
    ...element([0xa0], [...element([0xa1], [0x82, 0, 100, 0, ...compressed]), ...element([0x9b], [1, 244])]),
  ]);
  const file = new Blob([Uint8Array.from([
    ...element([0x1a, 0x45, 0xdf, 0xa3], []),
    0x18, 0x53, 0x80, 0x67, 0xff,
    ...element([0x16, 0x54, 0xae, 0x6b], [...video, ...pgs]), ...cluster,
  ])]);
  const result = await readMatroskaPgs(file, 0, new AbortController().signal);
  expect(result).not.toBeNull();
  const [frame] = readPgsFrames(await result!.data.arrayBuffer(), 4, result!.ends);
  expect([frame.start, frame.end]).toEqual([1.1, 1.6]);
  expect([frame.images[0].x, frame.images[0].y]).toEqual([10, 20]);
});
