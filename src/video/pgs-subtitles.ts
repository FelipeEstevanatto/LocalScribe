interface PgsObject {
  width: number;
  height: number;
  chunks: Array<[number, number]>;
}

interface PgsPlacement {
  x: number;
  y: number;
  crop?: [number, number, number, number];
}

export interface PgsFrame {
  start: number;
  end: number;
  width: number;
  height: number;
  /** Five bytes per entry: index, luma, red chroma, blue chroma and alpha. */
  palette: number[];
  images: Array<PgsObject & PgsPlacement>;
}

export interface PgsCaption {
  data: Blob;
  frame: PgsFrame;
}

/** Index a SUP stream. Keep the compressed objects in the source Blob until needed. */
export function readPgsFrames(buffer: ArrayBuffer, duration: number, ends?: ReadonlyMap<number, number>): PgsFrame[] {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const objects = new Map<number, PgsObject & { remaining: number }>();
  const palettes = new Map<number, Map<number, number[]>>();
  const frames: PgsFrame[] = [];
  let pending: (Omit<PgsFrame, 'palette' | 'images'> & {
    paletteId: number;
    placements: Array<PgsPlacement & { id: number }>;
  }) | undefined;
  let previous: PgsFrame | undefined;
  let offset = 0;
  while (offset + 13 <= bytes.length) {
    const at = offset;
    if (view.getUint16(at) !== 0x5047) throw new Error('Invalid PGS subtitle data.');
    const type = bytes[at + 10];
    const start = at + 13;
    offset = start + view.getUint16(at + 11);
    if (offset > bytes.length) throw new Error('Truncated PGS subtitle data.');
    const size = offset - start;
    if (type === 0x16 && size >= 11) {
      const timestamp = view.getUint32(at + 2);
      const time = timestamp / 90_000;
      const width = view.getUint16(start);
      const height = view.getUint16(start + 2);
      if (bytes[start + 7] === 0x80) {
        objects.clear();
        palettes.clear();
      }
      const placements: NonNullable<typeof pending>['placements'] = [];
      let cursor = start + 11;
      for (let index = 0; index < bytes[start + 10] && cursor + 8 <= offset; index += 1) {
        const id = view.getUint16(cursor);
        const x = view.getUint16(cursor + 4);
        const y = view.getUint16(cursor + 6);
        const cropped = (bytes[cursor + 3] & 0x80) !== 0;
        cursor += 8;
        if (cropped) {
          if (cursor + 8 > offset) break;
          placements.push({ id, x, y, crop: [
            view.getUint16(cursor), view.getUint16(cursor + 2), view.getUint16(cursor + 4), view.getUint16(cursor + 6),
          ] });
          cursor += 8;
        } else placements.push({ id, x, y });
      }
      pending = {
        start: time, end: Math.min(duration, ends?.get(timestamp) ?? duration),
        width, height, paletteId: bytes[start + 9], placements,
      };
    } else if (type === 0x14 && size >= 2) {
      const id = bytes[start];
      const palette = palettes.get(id) ?? new Map<number, number[]>();
      for (let cursor = start + 2; cursor + 5 <= offset; cursor += 5) {
        palette.set(bytes[cursor], Array.from(bytes.subarray(cursor, cursor + 5)));
      }
      palettes.set(id, palette);
    } else if (type === 0x15 && size >= 4) {
      const id = view.getUint16(start);
      let cursor = start + 4;
      if (bytes[start + 3] & 0x80) {
        if (size < 11) continue;
        const length = bytes[cursor] * 65536 + view.getUint16(cursor + 1) - 4;
        const width = view.getUint16(cursor + 3);
        const height = view.getUint16(cursor + 5);
        objects.delete(id);
        if (length < 0 || !width || !height || width * height > 16_777_216) continue;
        objects.set(id, { width, height, chunks: [], remaining: length });
        cursor += 7;
      }
      const object = objects.get(id);
      if (object?.remaining) {
        const end = Math.min(offset, cursor + object.remaining);
        object.chunks.push([cursor, end]);
        object.remaining -= end - cursor;
      }
    } else if (type === 0x80 && pending) {
      if (previous) previous.end = Math.min(previous.end, pending.start);
      previous = undefined;
      const { placements, paletteId, ...timing } = pending;
      pending = undefined;
      const palette = palettes.get(paletteId);
      if (!palette || !timing.width || !timing.height) continue;
      const images = placements.flatMap(({ id, ...placement }) => {
        const object = objects.get(id);
        return object && !object.remaining && object.chunks.length
          ? [{ ...placement, width: object.width, height: object.height, chunks: object.chunks }] : [];
      });
      if (!images.length) continue;
      previous = { ...timing, palette: [...palette.values()].flat(), images };
      frames.push(previous);
    }
  }
  return frames.filter((frame) => frame.end > frame.start);
}

export function decodePgsPixels(
  bytes: Uint8Array, width: number, height: number, palette: number[], hd: boolean,
): Uint8ClampedArray<ArrayBuffer> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width * height > 16_777_216) {
    throw new Error('Invalid PGS image dimensions.');
  }
  const colors = new Uint8ClampedArray(256 * 4);
  const red = hd ? 1.793 : 1.596;
  const blue = hd ? 2.112 : 2.017;
  const greenU = hd ? 0.213 : 0.392;
  const greenV = hd ? 0.533 : 0.813;
  for (let index = 0; index + 4 < palette.length; index += 5) {
    const color = 4 * palette[index];
    const y = (palette[index + 1] - 16) * 255 / 219;
    const v = palette[index + 2] - 128;
    const u = palette[index + 3] - 128;
    colors[color] = y + red * v;
    colors[color + 1] = y - greenU * u - greenV * v;
    colors[color + 2] = y + blue * u;
    colors[color + 3] = palette[index + 4];
  }
  const pixels = new Uint8ClampedArray(width * height * 4);
  let offset = 0;
  let x = 0;
  let row = 0;
  while (offset < bytes.length && row < height) {
    let color = bytes[offset++];
    let length = 1;
    if (!color) {
      if (offset >= bytes.length) break;
      const flags = bytes[offset++];
      if (!flags) {
        row += 1;
        x = 0;
        continue;
      }
      length = flags & 0x3f;
      if (flags & 0x40) {
        if (offset >= bytes.length) break;
        length = length * 256 + bytes[offset++];
      }
      if (flags & 0x80) {
        if (offset >= bytes.length) break;
        color = bytes[offset++];
      }
    }
    const end = Math.min(width, x + length);
    const rgba = colors.subarray(color * 4, color * 4 + 4);
    for (; x < end; x += 1) pixels.set(rgba, (row * width + x) * 4);
  }
  return pixels;
}

const bitmaps = new Map<PgsFrame, Promise<ImageBitmap[]>>();

export async function loadPgsImages({ data, frame }: PgsCaption): Promise<ImageBitmap[]> {
  const cached = bitmaps.get(frame);
  if (cached) return cached;
  const pending = Promise.all(frame.images.map(async (image) => {
    const blob = new Blob(image.chunks.map(([start, end]) => data.slice(start, end)));
    const rgba = decodePgsPixels(
      new Uint8Array(await blob.arrayBuffer()), image.width, image.height, frame.palette, frame.height > 576,
    );
    return createImageBitmap(new ImageData(rgba, image.width, image.height));
  }));
  bitmaps.set(frame, pending);
  if (bitmaps.size > 8) bitmaps.delete(bitmaps.keys().next().value!);
  void pending.catch(() => { if (bitmaps.get(frame) === pending) bitmaps.delete(frame); });
  return pending;
}

export function drawPgsImages(
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  frame: PgsFrame, images: ImageBitmap[], width: number, height: number,
): void {
  const scaleX = width / frame.width;
  const scaleY = height / frame.height;
  for (const [index, image] of frame.images.entries()) {
    const [x, y, w, h] = image.crop ?? [0, 0, image.width, image.height];
    if (w && h) context.drawImage(images[index], x, y, w, h, image.x * scaleX, image.y * scaleY, w * scaleX, h * scaleY);
  }
}

/** Repack the indexed images at edited timeline timestamps for FFmpeg burn-in. */
export function writePgsTrack(
  cues: readonly { start: number; end: number; pgs: PgsCaption }[],
): { blob: Blob; width: number; height: number } {
  const { width, height } = cues[0].pgs.frame;
  const parts: BlobPart[] = [];
  const word = (value: number): number[] => [value >> 8 & 255, value & 255];
  let composition = 0;
  const segment = (time: number, type: number, payload: number[], data?: Blob): void => {
    const bytes = new Uint8Array(13 + payload.length);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 0x5047);
    const timestamp = Math.round(time * 90_000);
    view.setUint32(2, timestamp);
    view.setUint32(6, timestamp);
    bytes[10] = type;
    view.setUint16(11, payload.length + (data?.size ?? 0));
    bytes.set(payload, 13);
    parts.push(bytes);
    if (data) parts.push(data);
  };
  const show = (time: number, caption?: PgsCaption): void => {
    const images = caption?.frame.images ?? [];
    segment(time, 0x16, [
      ...word(width), ...word(height), 16, ...word(composition++), caption ? 0x80 : 0, 0, 0, images.length,
      ...images.flatMap((image, index) => [...word(index), index, 0, ...word(image.x), ...word(image.y)]),
    ]);
    if (caption) {
      segment(time, 0x17, [
        images.length,
        ...images.flatMap((image, index) => [
          index, ...word(image.x), ...word(image.y), ...word(image.width), ...word(image.height),
        ]),
      ]);
      segment(time, 0x14, [0, 0, ...caption.frame.palette]);
      for (const [index, image] of images.entries()) {
        const rle = new Blob(image.chunks.map(([start, end]) => caption.data.slice(start, end)));
        const length = rle.size + 4;
        let offset = 0;
        while (offset < rle.size) {
          const first = offset === 0;
          const end = Math.min(rle.size, offset + (first ? 65_524 : 65_531));
          const flags = (first ? 0x80 : 0) | (end === rle.size ? 0x40 : 0);
          const header = [...word(index), 0, flags];
          if (first) header.push(length >> 16, ...word(length), ...word(image.width), ...word(image.height));
          segment(time, 0x15, header, rle.slice(offset, end));
          offset = end;
        }
      }
    }
    segment(time, 0x80, []);
  };
  if (cues[0].start > 0) show(0);
  for (const [index, cue] of cues.entries()) {
    const { frame } = cue.pgs;
    if (frame.width !== width || frame.height !== height || frame.images.some((image) => image.crop)) {
      throw new Error('PGS tracks with cropped images or changing canvas sizes require the browser video encoder.');
    }
    show(cue.start, cue.pgs);
    if (!cues[index + 1] || cues[index + 1].start > cue.end) show(cue.end);
  }
  return { blob: new Blob(parts, { type: 'application/x-pgs' }), width, height };
}
