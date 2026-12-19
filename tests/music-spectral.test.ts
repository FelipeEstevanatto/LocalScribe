import { expect, test } from 'bun:test';
import { formats, musicTransform, spectralPass } from '../src/music-spectral';
import type { OrtModule } from '../src/ort-runtime';
import type { InferenceSession } from 'onnxruntime-web';

for (const [id, { n }] of Object.entries(formats)) {
  test(id + ' stereo transform preserves phase and scale', () => {
    const transform = musicTransform(n);
    const x = Float64Array.from({ length: n }, (_, i) => Math.sin(i * 14 * Math.PI / n));
    const y = new Float64Array(n);
    const original = x.slice();
    transform(x, y);
    expect(y[7]).toBeCloseTo(-n / 2, 6);
    expect(y[n - 7]).toBeCloseTo(n / 2, 6);
    transform(x, y.map(v => -v));
    expect(x.every((v, i) => Math.abs(v / n - original[i]) < 1e-8)).toBe(true);
  });
}

test('SCNet inverse combines shifted stereo chunks and reads the selected stem', async () => {
  class Tensor {
    constructor(public type: string, public data: Float32Array) {}
    dispose() {}
  }
  const session = {
    async run({ spec_real, spec_imag }: Record<string, Tensor>) {
      const makeStem = (input: Tensor) => {
        const data = new Float32Array(input.data.length * 4);
        data.set(input.data, 3 * input.data.length);
        return new Tensor('float32', data);
      };
      return { out_spec_real: makeStem(spec_real), out_spec_imag: makeStem(spec_imag) };
    },
  } as unknown as InferenceSession;
  const pcm = Float32Array.from({ length: 1000000 }, (_, i) => Math.sin(i * 0.02) * (i % 2 ? 0.3 : 0.5));
  const out = new Float32Array(pcm.length);
  await spectralPass('scnet')(session, { Tensor } as unknown as OrtModule, pcm, 300, [3], 4, [out], () => {});
  expect(out.every((v, i) => Math.abs(v - pcm[i]) < 1e-5)).toBe(true);
});
