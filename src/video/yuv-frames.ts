/**
 * Decoded video frames as raw YUV, without a trip through a canvas.
 *
 * Drawing a frame into a canvas converts it to sRGB with the browser's guess
 * of its colour matrix. For a file without colour tags, Chrome guesses BT.709
 * for HD while FFmpeg-based tools guess BT.601, so a re-encode through a
 * canvas shows different colours from the source in those tools. Copying the
 * Y, U and V planes and scaling them as they are keeps the source's own values
 * (and, passed on to the encoder, its colour description, or its lack of one).
 */
import {
  BufferTarget,
  Mp4OutputFormat,
  Output,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
  type InputVideoTrack,
} from 'mediabunny';

/** Fixed-point weight scale for the scaling taps. */
const WEIGHT_BITS = 14;

interface Taps {
  /** First source index for each output index. */
  start: Int32Array;
  /** Number of taps for each output index. */
  count: Int32Array;
  /** `size` weights per output index, summing to 1 << WEIGHT_BITS. */
  weights: Int32Array;
  size: number;
}

/**
 * Taps from `source` samples to `target` samples. On a downscale each output
 * sample averages the source span it covers (an area filter), so every source
 * sample counts; plain 2-tap bilinear skips samples past 2x and aliases. On an
 * upscale it is bilinear.
 */
function filterTaps(source: number, target: number): Taps {
  const scale = source / target;
  const size = Math.ceil(scale) + 2;
  const start = new Int32Array(target);
  const count = new Int32Array(target);
  const weights = new Int32Array(target * size);
  const raw = new Float64Array(size);
  for (let i = 0; i < target; i += 1) {
    raw.fill(0);
    let low: number;
    let high: number;
    if (scale > 1) {
      const from = i * scale;
      const to = Math.min(source, (i + 1) * scale);
      low = Math.floor(from);
      high = Math.min(source, Math.ceil(to)) - 1;
      for (let j = low; j <= high; j += 1) raw[j - low] = Math.min(to, j + 1) - Math.max(from, j);
    } else {
      const center = Math.min(source - 1, Math.max(0, (i + 0.5) * scale - 0.5));
      low = Math.floor(center);
      high = Math.min(source - 1, low + 1);
      raw[0] = 1 - (center - low);
      if (high > low) raw[1] = center - low;
    }
    const n = high - low + 1;
    let total = 0;
    for (let k = 0; k < n; k += 1) total += raw[k];
    const offset = i * size;
    let sum = 0;
    let largest = 0;
    for (let k = 0; k < n; k += 1) {
      const weight = Math.round((raw[k] / total) * (1 << WEIGHT_BITS));
      weights[offset + k] = weight;
      sum += weight;
      if (weight > weights[offset + largest]) largest = k;
    }
    // Rounding leftovers go to the largest tap so a flat plane stays flat.
    weights[offset + largest] += (1 << WEIGHT_BITS) - sum;
    start[i] = low;
    count[i] = n;
  }
  return { start, count, weights, size };
}

/**
 * Resample one 8-bit plane with a separable filter (area on a downscale,
 * bilinear on an upscale). `step` is 1 for a planar plane and 2 for
 * one component of an interleaved NV12 chroma plane (with `offset` already
 * pointing at that component).
 */
export function scalePlane(
  source: Uint8Array,
  offset: number,
  stride: number,
  step: number,
  sourceWidth: number,
  sourceHeight: number,
  target: Uint8Array,
  targetOffset: number,
  targetWidth: number,
  targetHeight: number,
): void {
  if (sourceWidth === targetWidth && sourceHeight === targetHeight) {
    for (let y = 0; y < targetHeight; y += 1) {
      const row = offset + y * stride;
      const out = targetOffset + y * targetWidth;
      if (step === 1) target.set(source.subarray(row, row + targetWidth), out);
      else for (let x = 0; x < targetWidth; x += 1) target[out + x] = source[row + x * step];
    }
    return;
  }
  if (sourceWidth >= targetWidth * 4 && sourceHeight >= targetHeight * 4) {
    // Large downscales: halve with an exact 2x2 average first. The area filter
    // below then needs a third of the taps; the result differs from a direct
    // area filter by rounding only.
    const halfWidth = sourceWidth >> 1;
    const halfHeight = sourceHeight >> 1;
    const reduced = new Uint8Array(halfWidth * halfHeight);
    for (let y = 0; y < halfHeight; y += 1) {
      const top = offset + 2 * y * stride;
      const bottom = top + stride;
      const out = y * halfWidth;
      if (step === 1) {
        for (let x = 0, i = 0; x < halfWidth; x += 1, i += 2) {
          reduced[out + x] = (source[top + i] + source[top + i + 1] + source[bottom + i] + source[bottom + i + 1] + 2) >> 2;
        }
      } else {
        for (let x = 0, i = 0; x < halfWidth; x += 1, i += 2 * step) {
          reduced[out + x] = (source[top + i] + source[top + i + step] + source[bottom + i] + source[bottom + i + step] + 2) >> 2;
        }
      }
    }
    scalePlane(reduced, 0, halfWidth, 1, halfWidth, halfHeight, target, targetOffset, targetWidth, targetHeight);
    return;
  }
  const across = filterTaps(sourceWidth, targetWidth);
  const down = filterTaps(sourceHeight, targetHeight);
  // Vertical pass first, one output row at a time, so the horizontal pass only
  // runs on output rows. The row is kept as value * 256.
  const sums = new Int32Array(sourceWidth);
  const row = new Uint16Array(sourceWidth);
  const shift = WEIGHT_BITS - 8;
  const half = 1 << (shift - 1);
  const finalShift = WEIGHT_BITS + 8;
  const round = 1 << (finalShift - 1);
  // Horizontal taps as flat arrays of `taps` entries per output sample
  // (source index and weight, padded with zero weights).
  let taps = 2;
  for (let x = 0; x < targetWidth; x += 1) taps = Math.max(taps, across.count[x]);
  const at = new Int32Array(targetWidth * taps);
  const wt = new Int32Array(targetWidth * taps);
  for (let x = 0; x < targetWidth; x += 1) {
    for (let k = 0; k < taps; k += 1) {
      const inside = k < across.count[x];
      at[x * taps + k] = inside ? across.start[x] + k : across.start[x];
      wt[x * taps + k] = inside ? across.weights[x * across.size + k] : 0;
    }
  }
  for (let y = 0; y < targetHeight; y += 1) {
    const n = down.count[y];
    const w = y * down.size;
    const line = offset + down.start[y] * stride;
    if (step === 1 && n === 2) {
      // The common cases written out: one pass, no running sums.
      const w0 = down.weights[w];
      const w1 = down.weights[w + 1];
      const l1 = line + stride;
      for (let x = 0; x < sourceWidth; x += 1) row[x] = (source[line + x] * w0 + source[l1 + x] * w1 + half) >> shift;
    } else if (step === 1 && n === 3) {
      const w0 = down.weights[w];
      const w1 = down.weights[w + 1];
      const w2 = down.weights[w + 2];
      const l1 = line + stride;
      const l2 = l1 + stride;
      for (let x = 0; x < sourceWidth; x += 1) {
        row[x] = (source[line + x] * w0 + source[l1 + x] * w1 + source[l2 + x] * w2 + half) >> shift;
      }
    } else {
      sums.fill(0);
      for (let k = 0; k < n; k += 1) {
        const weight = down.weights[w + k];
        const from = line + k * stride;
        if (step === 1) for (let x = 0; x < sourceWidth; x += 1) sums[x] += source[from + x] * weight;
        else for (let x = 0; x < sourceWidth; x += 1) sums[x] += source[from + x * step] * weight;
      }
      for (let x = 0; x < sourceWidth; x += 1) row[x] = (sums[x] + half) >> shift;
    }
    const out = targetOffset + y * targetWidth;
    if (taps === 2) {
      for (let x = 0, t = 0; x < targetWidth; x += 1, t += 2) {
        target[out + x] = (row[at[t]] * wt[t] + row[at[t + 1]] * wt[t + 1] + round) >>> finalShift;
      }
    } else if (taps === 3) {
      for (let x = 0, t = 0; x < targetWidth; x += 1, t += 3) {
        target[out + x] = (row[at[t]] * wt[t] + row[at[t + 1]] * wt[t + 1] + row[at[t + 2]] * wt[t + 2] + round) >>> finalShift;
      }
    } else if (taps === 4) {
      for (let x = 0, t = 0; x < targetWidth; x += 1, t += 4) {
        target[out + x] = (row[at[t]] * wt[t] + row[at[t + 1]] * wt[t + 1] + row[at[t + 2]] * wt[t + 2]
          + row[at[t + 3]] * wt[t + 3] + round) >>> finalShift;
      }
    } else {
      for (let x = 0, t = 0; x < targetWidth; x += 1, t += taps) {
        let sum = round;
        for (let k = 0; k < taps; k += 1) sum += row[at[t + k]] * wt[t + k];
        target[out + x] = sum >>> finalShift;
      }
    }
  }
}

/** Size in bytes of an I420 frame (even dimensions). */
export function i420Size(width: number, height: number): number {
  return width * height + 2 * (width / 2) * (height / 2);
}

/** The decoded formats this module reads. */
export type YuvFormat = 'I420' | 'NV12';

export function isYuvFormat(format: string | null): format is YuvFormat {
  return format === 'I420' || format === 'NV12';
}

/** A decoded frame's bytes as copied out by copyTo, with what is needed to read them. */
export interface YuvPlanes {
  buffer: Uint8Array;
  layout: PlaneLayout[];
  format: YuvFormat;
  width: number;
  height: number;
}

/** Scale copied I420 or NV12 planes into an I420 buffer of the given even size. */
export function planesToI420(planes: YuvPlanes, width: number, height: number): Uint8Array {
  const { buffer, layout, format, width: sourceWidth, height: sourceHeight } = planes;
  const chromaWidth = Math.ceil(sourceWidth / 2);
  const chromaHeight = Math.ceil(sourceHeight / 2);
  const out = new Uint8Array(i420Size(width, height));
  const lumaSize = width * height;
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  scalePlane(buffer, layout[0].offset, layout[0].stride, 1, sourceWidth, sourceHeight, out, 0, width, height);
  if (format === 'I420') {
    scalePlane(buffer, layout[1].offset, layout[1].stride, 1, chromaWidth, chromaHeight, out, lumaSize, halfWidth, halfHeight);
    scalePlane(buffer, layout[2].offset, layout[2].stride, 1, chromaWidth, chromaHeight, out, lumaSize + halfWidth * halfHeight, halfWidth, halfHeight);
  } else {
    scalePlane(buffer, layout[1].offset, layout[1].stride, 2, chromaWidth, chromaHeight, out, lumaSize, halfWidth, halfHeight);
    scalePlane(buffer, layout[1].offset + 1, layout[1].stride, 2, chromaWidth, chromaHeight, out, lumaSize + halfWidth * halfHeight, halfWidth, halfHeight);
  }
  return out;
}

/** Copy a decoded I420 or NV12 sample's planes out of the frame. */
async function copyPlanes(sample: VideoSample, format: YuvFormat, rect?: CropRect): Promise<YuvPlanes> {
  if (rect) {
    const buffer = new Uint8Array(sample.allocationSize({ rect }));
    const layout = await sample.copyTo(buffer, { rect });
    return { buffer, layout, format, width: rect.width, height: rect.height };
  }
  const buffer = new Uint8Array(sample.allocationSize());
  const layout = await sample.copyTo(buffer);
  return { buffer, layout, format, width: sample.visibleRect.width, height: sample.visibleRect.height };
}

/**
 * Copy a decoded 8-bit I420 or NV12 sample into an I420 buffer of the given
 * even size. Returns null for other formats (10-bit, RGB), which the caller
 * handles another way.
 */
export async function sampleToI420(sample: VideoSample, width: number, height: number): Promise<Uint8Array | null> {
  const format = sample.format;
  if (!isYuvFormat(format)) return null;
  return planesToI420(await copyPlanes(sample, format), width, height);
}

/** A region of a decoded frame, in coded pixels; even for 4:2:0 frames. */
export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Output size (and source crop) for one scaler call, when not the scaler's own. */
export interface ScaleTarget {
  width: number;
  height: number;
  crop?: CropRect;
}

/** A frame handed to the scaler: its I420 bytes arrive in `result`. */
export interface PendingI420 {
  result: Promise<Uint8Array>;
}

/**
 * Turns decoded samples into I420 at a fixed output size, scaling in a pool of
 * workers. Scaling in JavaScript takes about 8 ms per 1080p frame (17 ms from 4K) on
 * the page thread, which kept the decoder and encoder waiting.
 */
export interface YuvScaler {
  /**
   * Copy the sample's planes (the sample may be closed once this resolves) and
   * start scaling them. Null for a format this module does not read. A
   * target gives this call its own output size and source crop.
   */
  add(sample: VideoSample, target?: ScaleTarget): Promise<PendingI420 | null>;
  close(): void;
}

interface ScaleReply {
  id: number;
  out?: Uint8Array;
  error?: string;
}

/** Workers used for scaling: a few, leaving cores for the decoder and encoder. */
function scalerWorkerCount(): number {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  return Math.max(1, Math.min(4, cores - 2));
}

export function createYuvScaler(width: number, height: number): YuvScaler {
  if (typeof Worker === 'undefined') {
    return {
      async add(sample, target) {
        const format = sample.format;
        if (!isYuvFormat(format)) return null;
        const planes = await copyPlanes(sample, format, target?.crop);
        return { result: Promise.resolve(planesToI420(planes, target?.width ?? width, target?.height ?? height)) };
      },
      close() {},
    };
  }
  const workers: Worker[] = [];
  const count = scalerWorkerCount();
  const pending = new Map<number, { resolve: (out: Uint8Array) => void; reject: (error: Error) => void }>();
  // Copied source frames waiting for a worker, kept small so a 4K source
  // (12 MB a frame) does not pile up in memory.
  const limit = count * 2;
  const waiting: (() => void)[] = [];
  let nextId = 0;
  let nextWorker = 0;
  let failure: Error | null = null;
  const settle = (id: number): void => {
    pending.delete(id);
    waiting.shift()?.();
  };
  const fail = (error: Error): void => {
    failure ??= error;
    for (const [id, request] of pending) {
      request.reject(error);
      settle(id);
    }
  };
  for (let index = 0; index < count; index += 1) {
    const worker = new Worker(new URL('./yuv-scale-worker.ts', import.meta.url), { type: 'module', name: 'yuv-scale' });
    worker.onmessage = (event: MessageEvent<ScaleReply>) => {
      const request = pending.get(event.data.id);
      if (!request) return;
      settle(event.data.id);
      if (event.data.out) request.resolve(event.data.out);
      else request.reject(new Error(event.data.error ?? 'Scaling failed.'));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      fail(new Error(event.message || 'The scaling worker failed.'));
    };
    workers.push(worker);
  }
  return {
    async add(sample, target) {
      if (failure) throw failure;
      const format = sample.format;
      if (!isYuvFormat(format)) return null;
      const outWidth = target?.width ?? width;
      const outHeight = target?.height ?? height;
      if (format === 'I420' && !target?.crop && sample.visibleRect.width === outWidth && sample.visibleRect.height === outHeight) {
        // Same size: copy straight into a packed I420 buffer, no scaling.
        const out = new Uint8Array(i420Size(outWidth, outHeight));
        const half = (outWidth / 2) * (outHeight / 2);
        await sample.copyTo(out, { layout: [
          { offset: 0, stride: outWidth },
          { offset: outWidth * outHeight, stride: outWidth / 2 },
          { offset: outWidth * outHeight + half, stride: outWidth / 2 },
        ] });
        return { result: Promise.resolve(out) };
      }
      while (pending.size >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
      const planes = await copyPlanes(sample, format, target?.crop);
      const id = ++nextId;
      const result = new Promise<Uint8Array>((resolve, reject) => pending.set(id, { resolve, reject }));
      // Frames dropped after a failure or cancel are never awaited.
      result.catch(() => undefined);
      workers[nextWorker].postMessage({ id, planes, width: outWidth, height: outHeight }, [planes.buffer.buffer]);
      nextWorker = (nextWorker + 1) % workers.length;
      return { result };
    },
    close() {
      for (const worker of workers) worker.terminate();
      fail(new Error('The scaler was closed.'));
    },
  };
}

/**
 * Decoder preference for reading raw frames. A hardware decoder hands out GPU
 * frames, and copying those to memory took 6 ms a 1080p frame and 33 ms a 4K
 * frame; a software decoder's frames are already in memory. Software decoding
 * is used when the browser has it for the codec (Chrome has none for HEVC).
 */
export async function rawFrameDecoding(track: InputVideoTrack): Promise<HardwareAcceleration> {
  try {
    const config = await track.getDecoderConfig();
    if (!config) return 'no-preference';
    const support = await VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration: 'prefer-software' });
    return support.supported ? 'prefer-software' : 'no-preference';
  } catch {
    return 'no-preference';
  }
}

/**
 * Re-encode [start, end) of a track to H.264 in MP4 at the given size from raw
 * frames (software decode, worker scaling, no canvas). Frame times are rebased
 * to the start. Returns null when the decoder hands out a format this module
 * does not read.
 */
export async function transcodeRawFrames(track: InputVideoTrack, job: {
  start: number;
  end: number;
  width: number;
  height: number;
  bitrate: ConstructorParameters<typeof VideoSampleSource>[0]['bitrate'];
  signal?: AbortSignal;
  onProgress?: (ratio: number) => void;
  /** Changes each I420 frame in place before it is encoded. */
  edit?: (frame: Uint8Array) => void;
}): Promise<Blob | null> {
  const { width, height, start, end } = job;
  const sink = new VideoSampleSink(track, { hardwareAcceleration: await rawFrameDecoding(track) });
  const scaler = createYuvScaler(width, height);
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const source = new VideoSampleSource({ codec: 'avc', bitrate: job.bitrate, keyFrameInterval: 2, hardwareAcceleration: 'prefer-hardware' });
  output.addVideoTrack(source);
  const colorSpace = await track.getColorSpace();
  const queue: { pending: PendingI420; timestamp: number; duration: number }[] = [];
  let started = false;
  const encodeNext = async (): Promise<void> => {
    const { pending, timestamp, duration } = queue.shift()!;
    const data = await pending.result;
    job.edit?.(data);
    const frame = new VideoSample(data, {
      format: 'I420', codedWidth: width, codedHeight: height, timestamp, duration, colorSpace,
    });
    try {
      await source.add(frame);
    } finally {
      frame.close();
    }
    job.onProgress?.(Math.min(1, (timestamp + duration) / (end - start)));
  };
  try {
    for await (const sample of sink.samples(start, end)) {
      try {
        job.signal?.throwIfAborted();
        const from = Math.max(start, sample.timestamp);
        const to = Math.min(end, sample.timestamp + sample.duration);
        if (to <= from) continue;
        const pending = await scaler.add(sample);
        if (!pending) {
          if (started) throw new Error(`Unsupported decoded frame format ${sample.format}.`);
          return null;
        }
        if (!started) {
          await output.start();
          started = true;
        }
        queue.push({ pending, timestamp: from - start, duration: to - from });
      } finally {
        sample.close();
      }
      if (queue.length > 8) await encodeNext();
    }
    while (queue.length) await encodeNext();
  } catch (error) {
    if (started) await output.cancel().catch(() => undefined);
    throw error;
  } finally {
    scaler.close();
  }
  if (!started) return null;
  await output.finalize();
  return target.buffer ? new Blob([target.buffer], { type: 'video/mp4' }) : null;
}

/**
 * An RGBA overlay converted once to I420 values and alpha, cropped to the box
 * it covers (even-aligned), for blending into frames of the same size.
 */
export interface YuvOverlay {
  x: number;
  y: number;
  width: number;
  height: number;
  luma: Uint8Array;
  lumaAlpha: Uint8Array;
  /** U and V interleaved per 2x2 block, with the block's mean alpha. */
  chroma: Uint8Array;
  chromaAlpha: Uint8Array;
}

/** Luma coefficients (Kr, Kb) for a colour matrix; BT.601 when unknown. */
function lumaWeights(matrix: string | null | undefined): [number, number] {
  if (matrix === 'bt709') return [0.2126, 0.0722];
  if (matrix === 'bt2020-ncl') return [0.2627, 0.0593];
  return [0.299, 0.114];
}

/**
 * Convert an RGBA overlay (unpremultiplied, as getImageData gives it) to I420
 * values with the frame's colour matrix and range. An untagged frame uses
 * BT.601, as FFmpeg's overlay filter does. Null when nothing is visible.
 */
export function prepareOverlay(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number, colorSpace: VideoColorSpaceInit = {}): YuvOverlay | null {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (rgba[(y * width + x) * 4 + 3] === 0) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return null;
  const x0 = left & ~1;
  const y0 = top & ~1;
  const boxWidth = Math.min(width, (right + 2) & ~1) - x0;
  const boxHeight = Math.min(height, (bottom + 2) & ~1) - y0;
  const [kr, kb] = lumaWeights(colorSpace.matrix);
  const kg = 1 - kr - kb;
  const full = colorSpace.fullRange === true;
  const lumaScale = full ? 255 : 219;
  const lumaBase = full ? 0 : 16;
  const chromaScale = full ? 255 : 224;
  const luma = new Uint8Array(boxWidth * boxHeight);
  const lumaAlpha = new Uint8Array(boxWidth * boxHeight);
  const chroma = new Uint8Array((boxWidth / 2) * (boxHeight / 2) * 2);
  const chromaAlpha = new Uint8Array((boxWidth / 2) * (boxHeight / 2));
  const clamp = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));
  for (let by = 0; by < boxHeight; by += 2) {
    for (let bx = 0; bx < boxWidth; bx += 2) {
      let alphaSum = 0;
      let uSum = 0;
      let vSum = 0;
      for (let dy = 0; dy < 2; dy += 1) {
        for (let dx = 0; dx < 2; dx += 1) {
          const sx = x0 + bx + dx;
          const sy = y0 + by + dy;
          const at = (sy * width + sx) * 4;
          const alpha = sx < width && sy < height ? rgba[at + 3] : 0;
          const r = rgba[at] / 255;
          const g = rgba[at + 1] / 255;
          const b = rgba[at + 2] / 255;
          const yValue = kr * r + kg * g + kb * b;
          const index = (by + dy) * boxWidth + bx + dx;
          luma[index] = clamp(lumaBase + lumaScale * yValue);
          lumaAlpha[index] = alpha;
          // Chroma is the alpha-weighted mean of the block's colours.
          alphaSum += alpha;
          uSum += alpha * ((b - yValue) / (2 * (1 - kb)));
          vSum += alpha * ((r - yValue) / (2 * (1 - kr)));
        }
      }
      const block = (by / 2) * (boxWidth / 2) + bx / 2;
      chromaAlpha[block] = Math.round(alphaSum / 4);
      chroma[block * 2] = alphaSum ? clamp(128 + chromaScale * (uSum / alphaSum)) : 128;
      chroma[block * 2 + 1] = alphaSum ? clamp(128 + chromaScale * (vSum / alphaSum)) : 128;
    }
  }
  return { x: x0, y: y0, width: boxWidth, height: boxHeight, luma, lumaAlpha, chroma, chromaAlpha };
}

/** Alpha-blend a prepared overlay into an I420 frame of the given size, in place. */
export function blendOverlay(frame: Uint8Array, width: number, height: number, overlay: YuvOverlay): void {
  const { x, y, width: boxWidth, height: boxHeight, luma, lumaAlpha, chroma, chromaAlpha } = overlay;
  for (let row = 0; row < boxHeight; row += 1) {
    const out = (y + row) * width + x;
    const from = row * boxWidth;
    for (let column = 0; column < boxWidth; column += 1) {
      const alpha = lumaAlpha[from + column];
      if (alpha === 0) continue;
      const at = out + column;
      frame[at] = (frame[at] * (255 - alpha) + luma[from + column] * alpha + 127) / 255 | 0;
    }
  }
  const halfWidth = width / 2;
  const uPlane = width * height;
  const vPlane = uPlane + halfWidth * (height / 2);
  const blockWidth = boxWidth / 2;
  for (let row = 0; row < boxHeight / 2; row += 1) {
    const out = (y / 2 + row) * halfWidth + x / 2;
    const from = row * blockWidth;
    for (let column = 0; column < blockWidth; column += 1) {
      const alpha = chromaAlpha[from + column];
      if (alpha === 0) continue;
      const u = uPlane + out + column;
      const v = vPlane + out + column;
      frame[u] = (frame[u] * (255 - alpha) + chroma[(from + column) * 2] * alpha + 127) / 255 | 0;
      frame[v] = (frame[v] * (255 - alpha) + chroma[(from + column) * 2 + 1] * alpha + 127) / 255 | 0;
    }
  }
}

/** One RGB colour (0 to 255 each) as I420 values with a frame's matrix and range. */
export function rgbToYuv(red: number, green: number, blue: number, colorSpace: VideoColorSpaceInit = {}): [number, number, number] {
  const [kr, kb] = lumaWeights(colorSpace.matrix);
  const r = red / 255;
  const g = green / 255;
  const b = blue / 255;
  const y = kr * r + (1 - kr - kb) * g + kb * b;
  const full = colorSpace.fullRange === true;
  const clamp = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));
  return [
    clamp((full ? 0 : 16) + (full ? 255 : 219) * y),
    clamp(128 + (full ? 255 : 224) * ((b - y) / (2 * (1 - kb)))),
    clamp(128 + (full ? 255 : 224) * ((r - y) / (2 * (1 - kr)))),
  ];
}

/** Fill an I420 frame with one colour. */
export function fillI420(frame: Uint8Array, width: number, height: number, [y, u, v]: [number, number, number]): void {
  const luma = width * height;
  const chroma = (width / 2) * (height / 2);
  frame.fill(y, 0, luma);
  frame.fill(u, luma, luma + chroma);
  frame.fill(v, luma + chroma, luma + 2 * chroma);
}

/** Coverage masks for a tile: per luma pixel and per 2x2 chroma block (0 to 255). */
export interface TileMask {
  luma: Uint8Array;
  chroma: Uint8Array;
}

/**
 * Anti-aliased rounded-rectangle mask for a tile of even size (4x4 samples a
 * pixel). Null when the radius is zero (the tile is fully opaque).
 */
export function roundedMask(width: number, height: number, radius: number): TileMask | null {
  const r = Math.min(radius, width / 2, height / 2);
  if (r <= 0) return null;
  const luma = new Uint8Array(width * height);
  const inside = (px: number, py: number): boolean => {
    const cx = Math.min(Math.max(px, r), width - r);
    const cy = Math.min(Math.max(py, r), height - r);
    return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // Only the corner squares can be partly covered.
      if ((x >= r && x < width - r) || (y >= r && y < height - r)) {
        luma[y * width + x] = 255;
        continue;
      }
      let hits = 0;
      for (let sy = 0; sy < 4; sy += 1) for (let sx = 0; sx < 4; sx += 1) if (inside(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4)) hits += 1;
      luma[y * width + x] = Math.round((hits * 255) / 16);
    }
  }
  const chroma = new Uint8Array((width / 2) * (height / 2));
  for (let y = 0; y < height / 2; y += 1) {
    for (let x = 0; x < width / 2; x += 1) {
      const at = 2 * y * width + 2 * x;
      chroma[y * (width / 2) + x] = (luma[at] + luma[at + 1] + luma[at + width] + luma[at + width + 1] + 2) >> 2;
    }
  }
  return { luma, chroma };
}

/** Blend one plane of a tile into a frame plane at (x, y), clipped to the frame. */
function blitPlane(
  frame: Uint8Array, frameOffset: number, frameWidth: number, frameHeight: number,
  tile: Uint8Array, tileOffset: number, tileWidth: number, tileHeight: number,
  x: number, y: number, mask: Uint8Array | null,
): void {
  const left = Math.max(0, -x);
  const top = Math.max(0, -y);
  const right = Math.min(tileWidth, frameWidth - x);
  const bottom = Math.min(tileHeight, frameHeight - y);
  if (right <= left || bottom <= top) return;
  for (let row = top; row < bottom; row += 1) {
    const from = tileOffset + row * tileWidth;
    const to = frameOffset + (y + row) * frameWidth + x;
    if (!mask) {
      frame.set(tile.subarray(from + left, from + right), to + left);
      continue;
    }
    const maskRow = row * tileWidth;
    for (let column = left; column < right; column += 1) {
      const alpha = mask[maskRow + column];
      if (alpha === 255) frame[to + column] = tile[from + column];
      else if (alpha !== 0) frame[to + column] = (frame[to + column] * (255 - alpha) + tile[from + column] * alpha + 127) / 255 | 0;
    }
  }
}

/**
 * Draw an I420 tile into an I420 frame with its top-left corner at (x, y),
 * which may lie partly outside the frame. Chroma lands at (x / 2, y / 2)
 * rounded down. The mask, when given, blends the tile's edges.
 */
export function blitI420(
  frame: Uint8Array, width: number, height: number,
  tile: Uint8Array, tileWidth: number, tileHeight: number,
  x: number, y: number, mask: TileMask | null = null,
): void {
  blitPlane(frame, 0, width, height, tile, 0, tileWidth, tileHeight, x, y, mask?.luma ?? null);
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const tileHalfWidth = tileWidth / 2;
  const tileHalfHeight = tileHeight / 2;
  const cx = Math.floor(x / 2);
  const cy = Math.floor(y / 2);
  const chroma = mask?.chroma ?? null;
  const frameU = width * height;
  const tileU = tileWidth * tileHeight;
  blitPlane(frame, frameU, halfWidth, halfHeight, tile, tileU, tileHalfWidth, tileHalfHeight, cx, cy, chroma);
  blitPlane(frame, frameU + halfWidth * halfHeight, halfWidth, halfHeight, tile, tileU + tileHalfWidth * tileHalfHeight, tileHalfWidth, tileHalfHeight, cx, cy, chroma);
}
