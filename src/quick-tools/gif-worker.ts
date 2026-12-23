/**
 * GIF work off the page thread (see gif-encoder.ts). One worker collects the
 * palette statistics; several encode runs of frames once the palette is known.
 */
import {
  ditherToPalette,
  encodeGifFrame,
  gifDelay,
  i420ToRgb,
  PaletteMatcher,
  PaletteStats,
  type YuvToRgb,
} from './gif-encoder.ts';

export type GifRequest =
  | { type: 'stats'; frame: Uint8Array; width: number; height: number; convert: YuvToRgb }
  | { type: 'palette'; id: number }
  | {
    type: 'encode';
    id: number;
    /** Frames to encode, plus the frame before the first (null at the start). */
    frames: Uint8Array[];
    previous: Uint8Array | null;
    first: number;
    width: number;
    height: number;
    fps: number;
    convert: YuvToRgb;
    palette: Uint8Array;
  };

export type GifReply =
  | { id: number; palette: Uint8Array<ArrayBuffer> }
  | { id: number; frames: Uint8Array<ArrayBuffer>[] }
  | { id: number; error: string };

const scope = self as unknown as {
  postMessage: (message: GifReply, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<GifRequest>) => void) | null;
};

let stats: PaletteStats | null = null;
let rgb: Uint8Array<ArrayBuffer> | null = null;

scope.onmessage = (event) => {
  const request = event.data;
  if (request.type === 'stats') {
    stats ??= new PaletteStats();
    const size = request.width * request.height * 3;
    if (!rgb || rgb.length !== size) rgb = new Uint8Array(size);
    stats.add(i420ToRgb(request.frame, request.width, request.height, request.convert, rgb));
    return;
  }
  try {
    if (request.type === 'palette') {
      const palette = (stats ?? new PaletteStats()).palette(255);
      stats = null;
      scope.postMessage({ id: request.id, palette }, [palette.buffer]);
      return;
    }
    const { width, height, fps, convert, palette, first } = request;
    const matcher = new PaletteMatcher(palette);
    const buffer = new Uint8Array(width * height * 3);
    const indexOf = (frame: Uint8Array): Uint8Array => ditherToPalette(i420ToRgb(frame, width, height, convert, buffer), width, height, palette, matcher);
    let previous = request.previous ? indexOf(request.previous) : null;
    const frames: Uint8Array<ArrayBuffer>[] = [];
    for (const [offset, frame] of request.frames.entries()) {
      const indices = indexOf(frame);
      frames.push(encodeGifFrame(indices, previous, width, height, gifDelay(first + offset, fps)));
      previous = indices;
    }
    scope.postMessage({ id: request.id, frames }, frames.map((frame) => frame.buffer));
  } catch (error) {
    scope.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) });
  }
};
