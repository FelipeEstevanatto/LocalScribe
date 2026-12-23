/**
 * Animated GIF from I420 frames, following FFmpeg's video-to-GIF graph
 * (`palettegen=stats_mode=diff`, `paletteuse=dither=sierra2_4a`, and the GIF
 * encoder's changed-rectangle frames with transparency for unchanged pixels):
 *
 * 1. One global palette of 255 colours from the pixels that change between
 *    frames (the whole first frame), split by median cut. Index 255 is kept
 *    for transparency.
 * 2. Each frame is converted to RGB with the frame's colour matrix (BT.601
 *    when untagged, as FFmpeg does), dithered with Sierra-2-4A and mapped to
 *    the palette.
 * 3. Each frame after the first stores only the rectangle that changed, with
 *    pixels equal to the previous frame written as transparent.
 */

/** RGB conversion constants for a frame's colour description. */
export interface YuvToRgb {
  kr: number;
  kb: number;
  fullRange: boolean;
}

export function yuvToRgbFor(colorSpace: VideoColorSpaceInit = {}): YuvToRgb {
  const matrix: string | null | undefined = colorSpace.matrix;
  const [kr, kb] = matrix === 'bt709' ? [0.2126, 0.0722] : matrix === 'bt2020-ncl' ? [0.2627, 0.0593] : [0.299, 0.114];
  return { kr, kb, fullRange: colorSpace.fullRange === true };
}

/** Convert an I420 frame to packed RGB (3 bytes a pixel). */
export function i420ToRgb(frame: Uint8Array, width: number, height: number, convert: YuvToRgb, out: Uint8Array<ArrayBuffer> = new Uint8Array(width * height * 3)): Uint8Array<ArrayBuffer> {
  const { kr, kb, fullRange } = convert;
  const kg = 1 - kr - kb;
  const yScale = fullRange ? 1 : 255 / 219;
  const yOffset = fullRange ? 0 : 16;
  const cScale = fullRange ? 1 : 255 / 224;
  const rv = 2 * (1 - kr) * cScale;
  const bu = 2 * (1 - kb) * cScale;
  const gu = (kb * 2 * (1 - kb) * cScale) / kg;
  const gv = (kr * 2 * (1 - kr) * cScale) / kg;
  const halfWidth = width / 2;
  const uPlane = width * height;
  const vPlane = uPlane + halfWidth * (height / 2);
  for (let y = 0; y < height; y += 1) {
    const chromaRow = (y >> 1) * halfWidth;
    for (let x = 0; x < width; x += 1) {
      const luma = (frame[y * width + x] - yOffset) * yScale;
      const u = frame[uPlane + chromaRow + (x >> 1)] - 128;
      const v = frame[vPlane + chromaRow + (x >> 1)] - 128;
      const at = (y * width + x) * 3;
      const r = luma + rv * v;
      const g = luma - gu * u - gv * v;
      const b = luma + bu * u;
      out[at] = r < 0 ? 0 : r > 255 ? 255 : r + 0.5;
      out[at + 1] = g < 0 ? 0 : g > 255 ? 255 : g + 0.5;
      out[at + 2] = b < 0 ? 0 : b > 255 ? 255 : b + 0.5;
    }
  }
  return out;
}

const BINS = 1 << 18;
const binOf = (r: number, g: number, b: number): number => ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);

/** Colour histogram of the pixels that changed between frames (6 bits a channel). */
export class PaletteStats {
  readonly count = new Float64Array(BINS);
  readonly sums = new Float64Array(BINS * 3);
  private previous: Uint8Array | null = null;

  /** Add one RGB frame; only pixels that differ from the previous frame count. */
  add(rgb: Uint8Array): void {
    const previous = this.previous;
    const { count, sums } = this;
    for (let at = 0; at < rgb.length; at += 3) {
      const r = rgb[at];
      const g = rgb[at + 1];
      const b = rgb[at + 2];
      if (previous && previous[at] === r && previous[at + 1] === g && previous[at + 2] === b) continue;
      const bin = binOf(r, g, b);
      count[bin] += 1;
      sums[bin * 3] += r;
      sums[bin * 3 + 1] += g;
      sums[bin * 3 + 2] += b;
    }
    this.previous = previous && previous.length === rgb.length ? (previous.set(rgb), previous) : rgb.slice();
  }

  /**
   * Median cut into at most `size` colours: the box with the largest weighted
   * spread is split at the weighted median of its widest channel. Returns
   * packed RGB (3 bytes a colour).
   */
  palette(size = 255): Uint8Array<ArrayBuffer> {
    const colours: number[] = [];
    for (let bin = 0; bin < BINS; bin += 1) if (this.count[bin] > 0) colours.push(bin);
    if (!colours.length) return new Uint8Array([0, 0, 0]);
    const weight = new Float64Array(colours.length);
    const mean = new Float64Array(colours.length * 3);
    for (const [i, bin] of colours.entries()) {
      const n = this.count[bin];
      weight[i] = n;
      for (let c = 0; c < 3; c += 1) mean[i * 3 + c] = this.sums[bin * 3 + c] / n;
    }
    let order = Int32Array.from(colours.keys());
    interface Box { start: number; end: number; axis: number; score: number }
    const measure = (start: number, end: number): Box => {
      let total = 0;
      const sum = [0, 0, 0];
      const square = [0, 0, 0];
      for (let k = start; k < end; k += 1) {
        const i = order[k];
        const w = weight[i];
        total += w;
        for (let c = 0; c < 3; c += 1) {
          const value = mean[i * 3 + c];
          sum[c] += w * value;
          square[c] += w * value * value;
        }
      }
      let axis = 0;
      let spread = -1;
      for (let c = 0; c < 3; c += 1) {
        const variance = square[c] - (sum[c] * sum[c]) / total;
        if (variance > spread) {
          spread = variance;
          axis = c;
        }
      }
      return { start, end, axis, score: end - start > 1 ? spread : -1 };
    };
    const boxes: Box[] = [measure(0, order.length)];
    while (boxes.length < size) {
      let pick = 0;
      for (let i = 1; i < boxes.length; i += 1) if (boxes[i].score > boxes[pick].score) pick = i;
      const box = boxes[pick];
      if (box.score <= 0) break;
      const slice = Array.from(order.subarray(box.start, box.end)).sort((a, b) => mean[a * 3 + box.axis] - mean[b * 3 + box.axis]);
      order.set(slice, box.start);
      let half = 0;
      for (let k = box.start; k < box.end; k += 1) half += weight[order[k]];
      half /= 2;
      let cut = box.start + 1;
      for (let running = 0, k = box.start; k < box.end - 1; k += 1) {
        running += weight[order[k]];
        cut = k + 1;
        if (running >= half) break;
      }
      boxes.splice(pick, 1, measure(box.start, cut), measure(cut, box.end));
    }
    order = order.slice();
    const out = new Uint8Array(boxes.length * 3);
    for (const [index, box] of boxes.entries()) {
      let total = 0;
      const sum = [0, 0, 0];
      for (let k = box.start; k < box.end; k += 1) {
        const i = order[k];
        total += weight[i];
        for (let c = 0; c < 3; c += 1) sum[c] += weight[i] * mean[i * 3 + c];
      }
      for (let c = 0; c < 3; c += 1) out[index * 3 + c] = Math.round(sum[c] / total);
    }
    return out;
  }
}

/** Nearest palette entry for RGB, cached on 7 bits a channel. */
export class PaletteMatcher {
  private readonly cache = new Int16Array(1 << 21).fill(-1);
  constructor(private readonly palette: Uint8Array) {}

  nearest(r: number, g: number, b: number): number {
    const key = ((r >> 1) << 14) | ((g >> 1) << 7) | (b >> 1);
    const cached = this.cache[key];
    if (cached >= 0) return cached;
    const palette = this.palette;
    let best = 0;
    let bestDistance = Infinity;
    for (let i = 0, at = 0; at < palette.length; i += 1, at += 3) {
      const dr = palette[at] - r;
      const dg = palette[at + 1] - g;
      const db = palette[at + 2] - b;
      const distance = dr * dr + dg * dg + db * db;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    this.cache[key] = best;
    return best;
  }
}

/** Sierra-2-4A error diffusion (2/4 right, 1/4 below-left, 1/4 below) to palette indices. */
export function ditherToPalette(rgb: Uint8Array, width: number, height: number, palette: Uint8Array, matcher: PaletteMatcher): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(width * height);
  // Error carried to this row and the next, per channel, padded by one pixel each side.
  let current = new Int32Array((width + 2) * 3);
  let next = new Int32Array((width + 2) * 3);
  for (let y = 0; y < height; y += 1) {
    next.fill(0);
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3;
      const e = (x + 1) * 3;
      // Errors are kept in quarters of a level.
      const r = clamp(rgb[at] + ((current[e] + 2) >> 2));
      const g = clamp(rgb[at + 1] + ((current[e + 1] + 2) >> 2));
      const b = clamp(rgb[at + 2] + ((current[e + 2] + 2) >> 2));
      const index = matcher.nearest(r, g, b);
      out[y * width + x] = index;
      const er = r - palette[index * 3];
      const eg = g - palette[index * 3 + 1];
      const eb = b - palette[index * 3 + 2];
      current[e + 3] += er * 2;
      current[e + 4] += eg * 2;
      current[e + 5] += eb * 2;
      next[e - 3] += er;
      next[e - 2] += eg;
      next[e - 1] += eb;
      next[e] += er;
      next[e + 1] += eg;
      next[e + 2] += eb;
    }
    [current, next] = [next, current];
  }
  return out;
}

function clamp(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value;
}

/** The transparent palette index (the palette holds at most 255 colours). */
export const TRANSPARENT = 255;

/** GIF LZW compression of palette indices (8-bit minimum code size), in sub-blocks. */
export function lzwEncode(indices: Uint8Array): Uint8Array<ArrayBuffer> {
  const clearCode = 256;
  const endCode = 257;
  const out: number[] = [8];
  const block: number[] = [];
  let bitBuffer = 0;
  let bitCount = 0;
  let codeSize = 9;
  const emit = (code: number): void => {
    bitBuffer |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      block.push(bitBuffer & 0xff);
      bitBuffer >>>= 8;
      bitCount -= 8;
      if (block.length === 255) {
        out.push(255, ...block);
        block.length = 0;
      }
    }
  };
  // Dictionary: (prefix code << 8 | byte) -> code, in an open-addressed table.
  const tableSize = 1 << 14;
  const keys = new Int32Array(tableSize);
  const codes = new Int16Array(tableSize);
  let nextCode = endCode + 1;
  const reset = (): void => {
    keys.fill(-1);
    nextCode = endCode + 1;
    codeSize = 9;
  };
  reset();
  emit(clearCode);
  if (indices.length) {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i += 1) {
      const byte = indices[i];
      const key = (prefix << 8) | byte;
      let slot = (key * 2654435761) >>> 18;
      let found = -1;
      while (keys[slot] !== -1) {
        if (keys[slot] === key) {
          found = codes[slot];
          break;
        }
        slot = (slot + 1) & (tableSize - 1);
      }
      if (found >= 0) {
        prefix = found;
        continue;
      }
      emit(prefix);
      if (nextCode < 4096) {
        keys[slot] = key;
        codes[slot] = nextCode;
        nextCode += 1;
        if (nextCode > 1 << codeSize && codeSize < 12) codeSize += 1;
      } else {
        emit(clearCode);
        reset();
      }
      prefix = byte;
    }
    emit(prefix);
  }
  emit(endCode);
  if (bitCount > 0) block.push(bitBuffer & 0xff);
  if (block.length) out.push(block.length, ...block);
  out.push(0);
  return Uint8Array.from(out);
}

/**
 * One GIF frame (graphic control extension, image descriptor, LZW data). After
 * the first frame only the changed rectangle is stored, and pixels equal to
 * the previous frame become transparent.
 */
export function encodeGifFrame(indices: Uint8Array, previous: Uint8Array | null, width: number, height: number, delay: number): Uint8Array<ArrayBuffer> {
  let left = 0;
  let top = 0;
  let right = width - 1;
  let bottom = height - 1;
  if (previous) {
    left = width;
    top = height;
    right = -1;
    bottom = -1;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (indices[y * width + x] === previous[y * width + x]) continue;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
    // Nothing changed: one transparent pixel keeps the frame's delay.
    if (right < 0) left = right = top = bottom = 0;
  }
  const boxWidth = right - left + 1;
  const boxHeight = bottom - top + 1;
  const box = new Uint8Array(boxWidth * boxHeight);
  for (let y = 0; y < boxHeight; y += 1) {
    for (let x = 0; x < boxWidth; x += 1) {
      const at = (top + y) * width + left + x;
      box[y * boxWidth + x] = previous && indices[at] === previous[at] ? TRANSPARENT : indices[at];
    }
  }
  const data = lzwEncode(box);
  const head = [
    0x21, 0xf9, 0x04, (1 << 2) | (previous ? 1 : 0), delay & 0xff, delay >> 8, TRANSPARENT, 0,
    0x2c, left & 0xff, left >> 8, top & 0xff, top >> 8, boxWidth & 0xff, boxWidth >> 8, boxHeight & 0xff, boxHeight >> 8, 0,
  ];
  const out = new Uint8Array(head.length + data.length);
  out.set(head);
  out.set(data, head.length);
  return out;
}

/**
 * GIF header with the global palette and, unless `loop` is -1, a NETSCAPE
 * loop extension (0 loops forever), as FFmpeg's `-loop` writes it.
 */
export function gifHeader(width: number, height: number, palette: Uint8Array, loop: number): Uint8Array<ArrayBuffer> {
  const table = new Uint8Array(256 * 3);
  table.set(palette.subarray(0, 255 * 3));
  const head = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, width & 0xff, width >> 8, height & 0xff, height >> 8, 0xf7, 0, 0];
  const netscape = loop === -1 ? [] : [0x21, 0xff, 0x0b, ...Array.from('NETSCAPE2.0', (c) => c.charCodeAt(0)), 0x03, 0x01, loop & 0xff, loop >> 8, 0];
  const out = new Uint8Array(head.length + table.length + netscape.length);
  out.set(head);
  out.set(table, head.length);
  out.set(netscape, head.length + table.length);
  return out;
}

/** Frame delays in hundredths of a second, rounded so the total keeps time. */
export function gifDelay(index: number, fps: number): number {
  return Math.round(((index + 1) * 100) / fps) - Math.round((index * 100) / fps);
}
