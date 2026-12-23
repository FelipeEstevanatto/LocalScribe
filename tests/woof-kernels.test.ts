import { expect, test } from 'bun:test';
import { WoofKernels } from '../src/tts/woof-kernels.ts';

const bytes = await Bun.file(new URL('../src/tts/native/woof-kernels.wasm', import.meta.url)).arrayBuffer();
const { instance } = await WebAssembly.instantiate(bytes);
const simd = new WoofKernels(instance);
const values = (length: number) => Float32Array.from({ length }, (_, i) => Math.sin(i * 1.234));

test('Woof packed projections preserve signed dot products, bias and residual precision', () => {
  const n = 16, width = 448;
  const q = Int8Array.from({ length: n * width }, (_, i) => (i * 37 % 256) - 128);
  const weights = { q, s: values(n), b: values(n), out: n, in: width };
  for (const rows of [5, 1]) {
    const x = values(rows * width);
    const out = values(rows * n);
    const residual = rows === 1;
    const expected = out.map((v, i) => {
      const o = i % n;
      let sum = 0;
      for (let j = 0; j < width; j++) sum += x[Math.floor(i / n) * width + j] * q[o * width + j];
      return sum * weights.s[o] + (residual ? v : weights.b[o]);
    });
    expect(simd.linear(out, weights, x, rows, residual)).toBeTrue();
    expect(out).toEqual(expected);
  }
  expect(simd.linear(values(321), { ...weights, out: 321 }, values(width), 1)).toBeFalse();
});

test('Woof transformer and SEANet handle partial tiles and reusable output buffers', () => {
  const n = 48, width = 32;
  const w = values(width * n);
  for (const rows of [1, 3, 4, 5, 19]) {
    const x = values(rows * width);
    const out = values(rows * n + 1);
    const guard = out[rows * n];
    for (const kind of ['dense', 'accumulate'] as const) {
      const expected = out.map((v, i) => {
        if (i === rows * n) return guard;
        let acc = kind === 'dense' ? 0 : v;
        for (let j = 0; j < width; j++) {
          const sample = x[Math.floor(i / n) * width + j];
          if (kind === 'dense') acc += sample * w[(i % n) * width + j];
          else acc = Math.fround(acc + Math.fround(sample * w[j * n + i % n]));
        }
        return acc;
      });
      expect(simd.matrix(kind, out, w, x, rows, width, n)).toBeTrue();
      expect(out).toEqual(expected);
    }
  }
  expect(simd.matrix('accumulate', values(1), values(width), values(width), 1, width, 1)).toBeFalse();
});
