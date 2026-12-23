import { describe, expect, test } from 'bun:test';
import { blendOverlay, blitI420, fillI420, i420Size, planesToI420, prepareOverlay, rgbToYuv, roundedMask, scalePlane } from '../src/video/yuv-frames.ts';

describe('YUV plane scaling', () => {
  test('same size copies the visible rows (planar and interleaved)', () => {
    const source = Uint8Array.from({ length: 4 * 3 }, (_, i) => i);
    const out = new Uint8Array(3 * 2);
    scalePlane(source, 0, 4, 1, 3, 2, out, 0, 3, 2);
    expect([...out]).toEqual([0, 1, 2, 4, 5, 6]);
    // NV12-style: every second byte, starting at offset 1.
    const nv = Uint8Array.from([10, 20, 11, 21, 12, 22, 13, 23]);
    const v = new Uint8Array(2 * 2);
    scalePlane(nv, 1, 4, 2, 2, 2, v, 0, 2, 2);
    expect([...v]).toEqual([20, 21, 22, 23]);
  });

  test('a flat plane stays flat and a ramp stays a ramp when downscaled', () => {
    const flat = new Uint8Array(1920 * 1080).fill(77);
    const small = new Uint8Array(1280 * 720);
    scalePlane(flat, 0, 1920, 1, 1920, 1080, small, 0, 1280, 720);
    expect(small.every((value) => value === 77)).toBe(true);
    const ramp = Uint8Array.from({ length: 256 * 4 }, (_, i) => i % 256);
    const half = new Uint8Array(128 * 2);
    scalePlane(ramp, 0, 256, 1, 256, 4, half, 0, 128, 2);
    for (let x = 1; x < 128; x += 1) expect(half[x]).toBeGreaterThan(half[x - 1]);
    expect(half[0]).toBeLessThanOrEqual(1);
    expect(half[127]).toBeGreaterThanOrEqual(254);
  });

  test('a 3x downscale averages fine detail instead of picking samples', () => {
    // One bright column in three: plain 2-tap bilinear lands on or between
    // samples and gives stripes; the widened filter gives about the mean.
    const width = 300;
    const stripes = Uint8Array.from({ length: width * 6 }, (_, i) => (i % width) % 3 === 1 ? 255 : 0);
    const small = new Uint8Array(100 * 2);
    scalePlane(stripes, 0, width, 1, width, 6, small, 0, 100, 2);
    for (const value of small.subarray(1, 99)) expect(Math.abs(value - 85)).toBeLessThanOrEqual(15);
  });

  test('a 4x downscale (halved first) keeps a flat plane flat and averages detail', () => {
    const flat = new Uint8Array(400 * 8).fill(90);
    const small = new Uint8Array(100 * 2);
    scalePlane(flat, 0, 400, 1, 400, 8, small, 0, 100, 2);
    expect(small.every((value) => value === 90)).toBe(true);
    const stripes = Uint8Array.from({ length: 400 * 8 }, (_, i) => (i % 400) % 4 === 0 ? 255 : 0);
    scalePlane(stripes, 0, 400, 1, 400, 8, small, 0, 100, 2);
    for (const value of small) expect(Math.abs(value - 64)).toBeLessThanOrEqual(2);
  });

  test('NV12 and I420 planes give the same I420 frame', () => {
    const width = 8;
    const height = 4;
    const luma = Uint8Array.from({ length: width * height }, (_, i) => i * 3);
    const u = Uint8Array.from({ length: 8 }, (_, i) => 100 + i);
    const v = Uint8Array.from({ length: 8 }, (_, i) => 200 + i);
    const i420 = new Uint8Array([...luma, ...u, ...v]);
    const nv12 = new Uint8Array([...luma, ...[...u].flatMap((value, i) => [value, v[i]])]);
    const fromI420 = planesToI420({ buffer: i420, format: 'I420', width, height,
      layout: [{ offset: 0, stride: 8 }, { offset: 32, stride: 4 }, { offset: 40, stride: 4 }] }, 4, 2);
    const fromNv12 = planesToI420({ buffer: nv12, format: 'NV12', width, height,
      layout: [{ offset: 0, stride: 8 }, { offset: 32, stride: 8 }] }, 4, 2);
    expect([...fromNv12]).toEqual([...fromI420]);
    expect(fromI420.length).toBe(i420Size(4, 2));
  });

  test('I420 size', () => {
    expect(i420Size(1280, 720)).toBe(1280 * 720 * 1.5);
  });

  test('an overlay blends only where it is visible, with the frame matrix', () => {
    const width = 8;
    const height = 4;
    const rgba = new Uint8ClampedArray(width * height * 4);
    // Opaque white 2x2 block at (2, 0) and a half-transparent black pixel at (6, 2).
    for (const [x, y] of [[2, 0], [3, 0], [2, 1], [3, 1]]) rgba.set([255, 255, 255, 255], (y * width + x) * 4);
    rgba.set([0, 0, 0, 128], (2 * width + 6) * 4);
    const overlay = prepareOverlay(rgba, width, height, { matrix: 'bt709', fullRange: false })!;
    expect([overlay.x, overlay.y, overlay.width, overlay.height]).toEqual([2, 0, 6, 4]);
    const frame = new Uint8Array(i420Size(width, height)).fill(100);
    blendOverlay(frame, width, height, overlay);
    // Limited-range white is Y 235 with neutral chroma.
    expect(frame[2]).toBe(235);
    expect(frame[width + 3]).toBe(235);
    expect(frame[width * 4 + 1]).toBe(128);
    // Half-transparent black over 100: about halfway to 16.
    expect(frame[2 * width + 6]).toBe(58);
    // Untouched pixels keep their values.
    expect(frame[0]).toBe(100);
    expect(frame[3 * width + 7]).toBe(100);
    expect(frame[width * height]).toBe(100);
    expect(prepareOverlay(new Uint8ClampedArray(16), 2, 2)).toBeNull();
  });

  test('background colours follow the matrix and range', () => {
    expect(rgbToYuv(255, 255, 255, { matrix: 'bt709' })).toEqual([235, 128, 128]);
    expect(rgbToYuv(0, 0, 0)).toEqual([16, 128, 128]);
    expect(rgbToYuv(255, 0, 0)).toEqual([81, 90, 240]);
    expect(rgbToYuv(255, 0, 0, { matrix: 'bt709' })).toEqual([63, 102, 240]);
    expect(rgbToYuv(0, 0, 0, { fullRange: true })).toEqual([0, 128, 128]);
  });

  test('tiles are clipped at the frame edges and keep their values', () => {
    const frame = new Uint8Array(i420Size(8, 4));
    fillI420(frame, 8, 4, [10, 20, 30]);
    const tile = new Uint8Array(i420Size(4, 2));
    fillI420(tile, 4, 2, [200, 100, 50]);
    // Two columns hang off the left edge.
    blitI420(frame, 8, 4, tile, 4, 2, -2, 2);
    expect([...frame.subarray(16, 24)]).toEqual([200, 200, 10, 10, 10, 10, 10, 10]);
    expect([...frame.subarray(0, 8)].every((value) => value === 10)).toBe(true);
    // Chroma lands on the block at (-1, 1): one block visible.
    expect([...frame.subarray(32, 40)]).toEqual([20, 20, 20, 20, 100, 20, 20, 20]);
    expect(frame[44]).toBe(50);
    // Entirely outside: nothing changes.
    const before = frame.slice();
    blitI420(frame, 8, 4, tile, 4, 2, 9, 0);
    expect(frame).toEqual(before);
  });

  test('rounded masks are opaque inside and fade at the corners', () => {
    expect(roundedMask(8, 8, 0)).toBeNull();
    const mask = roundedMask(20, 20, 6)!;
    expect(mask.luma[10 * 20 + 10]).toBe(255);
    expect(mask.luma[0]).toBe(0);
    expect(mask.luma[19 * 20 + 19]).toBe(0);
    expect(mask.luma[10]).toBe(255);
    const corner = mask.luma[1 * 20 + 2];
    expect(corner).toBeGreaterThan(0);
    expect(corner).toBeLessThan(255);
    expect(mask.chroma.length).toBe(100);
    expect(mask.chroma[5 * 10 + 5]).toBe(255);
  });
});
