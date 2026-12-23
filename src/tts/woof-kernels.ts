import type { QLinear } from './woof.ts';

interface Exports {
  memory: WebAssembly.Memory;
  __heap_base: WebAssembly.Global;
  pack(src: number, dst: number, n: number, width: number): void;
  linear(w: number, x: number, y: number, rows: number, n: number, width: number,
    scale: number, bias: number, residual: number): void;
  accumulate(w: number, x: number, y: number, rows: number, n: number, width: number, strip: number): void;
  dense(w: number, x: number, y: number, rows: number, n: number, width: number, strip: number): void;
}

// One arena per worker. Only speech weights persist. Decoder workers reuse
// a single scratch region across all layers, without caching another model.
export class WoofKernels {
  private readonly wasm: Exports;
  private next: number;
  private readonly packed = new WeakMap<QLinear, number>();

  constructor(instance: WebAssembly.Instance) {
    this.wasm = instance.exports as unknown as Exports;
    this.next = this.wasm.__heap_base.value;
  }

  private reserve(end: number) {
    const memory = this.wasm.memory;
    const pages = Math.ceil((end - memory.buffer.byteLength) / 65536);
    if (pages > 0) {
      try {
        memory.grow(pages);
      } catch (error) {
        if (error instanceof RangeError) return null;
        throw error;
      }
    }
    return memory.buffer;
  }

  linear(out: Float32Array, weights: QLinear, x: Float32Array, rows: number, residual = false) {
    const { q, s, b, out: n, in: width } = weights;
    if (n % 8 || q.length !== n * width || x.length < rows * width ||
        out.length < rows * n || s.length !== n || (b && b.length !== n)) return false;
    let w = this.packed.get(weights);
    if (w === undefined) {
      w = this.next;
      const scratch = w + q.length + 8 * n;
      const buffer = this.reserve(scratch + q.length);
      if (!buffer) return false;
      new Int8Array(buffer, scratch, q.length).set(q);
      this.wasm.pack(scratch, w, n, width);
      new Float32Array(buffer, w + q.length, n).set(s);
      const bias = new Float32Array(buffer, w + q.length + 4 * n, n);
      if (b) bias.set(b);
      else bias.fill(0);
      this.next = scratch;
      this.packed.set(weights, w);
    }
    const y = this.next + rows * width * 4;
    const buffer = this.reserve(y + rows * n * 4);
    if (!buffer) return false;
    new Float32Array(buffer, this.next, rows * width).set(x.subarray(0, rows * width));
    const result = new Float32Array(buffer, y, rows * n);
    if (residual) result.set(out);
    this.wasm.linear(w, this.next, y, rows, n, width, w + q.length, w + q.length + n * 4, +residual);
    out.set(result);
    return true;
  }

  matrix(kind: 'dense' | 'accumulate', out: Float32Array, weights: Float32Array,
    x: Float32Array, rows: number, width: number, n: number) {
    if (n % 16 || weights.length !== width * n || out.length < rows * n || x.length !== rows * width) return false;
    // Reserve the last partial four-frame tile. Its unused lanes are discarded.
    const padded = Math.ceil(rows / 4) * 4;
    const input = this.next + weights.byteLength;
    const y = input + padded * width * 4;
    const strip = y + padded * n * 4;
    const buffer = this.reserve(strip + width * 64);
    if (!buffer) return false;
    new Float32Array(buffer, this.next, weights.length).set(weights);
    new Float32Array(buffer, input, x.length).set(x);
    const result = new Float32Array(buffer, y, rows * n);
    if (kind === 'accumulate') result.set(out.subarray(0, result.length));
    this.wasm[kind](this.next, input, y, rows, n, width, strip);
    out.set(result);
    return true;
  }
}

export let kernels: WoofKernels | undefined;

export async function enableWoofSimd() {
  if (kernels) return true;
  try {
    const response = await fetch(new URL('./native/woof-kernels.wasm', import.meta.url));
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
    kernels = new WoofKernels(instance);
    return true;
  } catch {
    // Older browsers and offline loads can still use the scalar routines.
    return false;
  }
}
