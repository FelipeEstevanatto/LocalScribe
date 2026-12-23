import { describe, expect, test } from 'bun:test';
import {
  ditherToPalette,
  encodeGifFrame,
  gifDelay,
  gifHeader,
  i420ToRgb,
  lzwEncode,
  PaletteMatcher,
  PaletteStats,
  TRANSPARENT,
  yuvToRgbFor,
} from '../src/quick-tools/gif-encoder.ts';

/** Reference GIF LZW decoder for the round trip. */
function lzwDecode(data: Uint8Array): number[] {
  const minimum = data[0];
  const bytes: number[] = [];
  for (let at = 1; data[at] !== 0; at += data[at] + 1) bytes.push(...data.subarray(at + 1, at + 1 + data[at]));
  const clear = 1 << minimum;
  const end = clear + 1;
  let size = minimum + 1;
  let table: number[][] = [];
  const reset = (): void => {
    table = Array.from({ length: clear + 2 }, (_, i) => [i]);
    size = minimum + 1;
  };
  reset();
  const out: number[] = [];
  let bit = 0;
  let previous: number[] | null = null;
  while (bit + size <= bytes.length * 8) {
    let code = 0;
    for (let i = 0; i < size; i += 1, bit += 1) code |= ((bytes[bit >> 3] >> (bit & 7)) & 1) << i;
    if (code === clear) {
      reset();
      previous = null;
      continue;
    }
    if (code === end) break;
    const entry: number[] = code < table.length ? table[code] : [...previous!, previous![0]];
    out.push(...entry);
    if (previous) table.push([...previous, entry[0]]);
    if (table.length === 1 << size && size < 12) size += 1;
    previous = entry;
  }
  return out;
}

describe('GIF encoder', () => {
  test('LZW round-trips short, repetitive and long inputs', () => {
    const cases = [
      new Uint8Array([7]),
      new Uint8Array(5000).fill(3),
      Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7919) % 255),
      Uint8Array.from({ length: 20_000 }, (_, i) => (i % 13) * 19),
    ];
    for (const input of cases) expect(lzwDecode(lzwEncode(input))).toEqual([...input]);
  });

  test('limited-range BT.601 and BT.709 convert to RGB like FFmpeg', () => {
    const frame = new Uint8Array(6).fill(0);
    // 2x2 frame: Y 235, neutral chroma is white; Y 16 is black.
    frame.set([235, 235, 16, 16, 128, 128]);
    const rgb = i420ToRgb(frame, 2, 2, yuvToRgbFor());
    expect([...rgb.subarray(0, 3)]).toEqual([255, 255, 255]);
    expect([...rgb.subarray(6, 9)]).toEqual([0, 0, 0]);
    // A red-ish pixel differs between the matrices.
    const red = new Uint8Array([81, 81, 81, 81, 90, 240]);
    const [r, g, b] = i420ToRgb(red, 2, 2, yuvToRgbFor());
    expect(r).toBeGreaterThanOrEqual(254);
    expect(g).toBeLessThanOrEqual(1);
    expect(b).toBeLessThanOrEqual(1);
    expect(i420ToRgb(red, 2, 2, yuvToRgbFor({ matrix: 'bt709' }))[1]).toBeGreaterThan(20);
  });

  test('the palette comes from changed pixels and keeps distinct colours', () => {
    const stats = new PaletteStats();
    const frame = (colour: number[]) => Uint8Array.from({ length: 16 * 3 }, (_, i) => colour[i % 3]);
    stats.add(frame([250, 10, 10]));
    // Unchanged frames add nothing.
    stats.add(frame([250, 10, 10]));
    stats.add(frame([10, 10, 250]));
    const palette = stats.palette(255);
    expect(palette.length).toBe(6);
    const colours = [[palette[0], palette[1], palette[2]], [palette[3], palette[4], palette[5]]];
    expect(colours).toContainEqual([250, 10, 10]);
    expect(colours).toContainEqual([10, 10, 250]);
  });

  test('dithering keeps a two-colour mix close to the source average', () => {
    const palette = new Uint8Array([0, 0, 0, 255, 255, 255]);
    const grey = new Uint8Array(32 * 32 * 3).fill(128);
    const indices = ditherToPalette(grey, 32, 32, palette, new PaletteMatcher(palette));
    const white = indices.reduce((sum, index) => sum + index, 0) / indices.length;
    expect(Math.abs(white - 128 / 255)).toBeLessThan(0.03);
  });

  test('later frames store only the changed rectangle, with transparency', () => {
    const previous = new Uint8Array(8 * 4).fill(1);
    const next = previous.slice();
    next[1 * 8 + 2] = 5;
    next[2 * 8 + 4] = 6;
    const frame = encodeGifFrame(next, previous, 8, 4, 7);
    // Graphic control: do not dispose, transparency on, delay 7, index 255.
    expect([...frame.subarray(0, 8)]).toEqual([0x21, 0xf9, 4, 5, 7, 0, TRANSPARENT, 0]);
    // Image descriptor: x 2, y 1, 3x2.
    expect([...frame.subarray(8, 18)]).toEqual([0x2c, 2, 0, 1, 0, 3, 0, 2, 0, 0]);
    expect(lzwDecode(frame.subarray(18))).toEqual([5, 255, 255, 255, 255, 6]);
    const still = encodeGifFrame(next, next, 8, 4, 7);
    expect([...still.subarray(8, 18)]).toEqual([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]);
  });

  test('header, loop extension and delays', () => {
    const header = gifHeader(854, 480, new Uint8Array([1, 2, 3]), 0);
    expect(new TextDecoder().decode(header.subarray(0, 6))).toBe('GIF89a');
    expect(header[6] | (header[7] << 8)).toBe(854);
    expect(new TextDecoder().decode(header.subarray(13 + 768 + 3, 13 + 768 + 14))).toBe('NETSCAPE2.0');
    expect(gifHeader(2, 2, new Uint8Array(3), -1).length).toBe(13 + 768);
    const delays = Array.from({ length: 15 }, (_, i) => gifDelay(i, 15));
    expect(delays.reduce((a, b) => a + b, 0)).toBe(100);
    expect(new Set(delays)).toEqual(new Set([6, 7]));
  });
});
