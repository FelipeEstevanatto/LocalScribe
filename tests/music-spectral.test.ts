import { expect, test } from 'bun:test';
import { formats, musicTransform, spectralPass } from '../src/audio/music-spectral.ts';
import type { OrtModule } from '../src/app/ort-runtime.ts';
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

test('MDX packs independent stereo channels and clears padded frames between passes', async () => {
  class Tensor {
    constructor(public type: string, public data: Float32Array) {}
    dispose() {}
  }
  const session = {
    inputNames: ['mix'], outputNames: ['stems'],
    async run({ mix }: Record<string, Tensor>) {
      return { stems: new Tensor('float32', mix.data.slice()) };
    },
  } as unknown as InferenceSession;
  const separate = spectralPass('kim');
  const ort = { Tensor } as unknown as OrtModule;
  const pcm = Float32Array.from({ length: 560000 }, (_, i) =>
    i % 2 ? Math.cos(i * 0.09) * 0.7 : Math.sin(i * 0.11) * 0.3);
  const out = new Float32Array(pcm.length);
  await separate(session, ort, pcm, 300, [0], 1, [out], () => {});
  for (const i of [12000, 12001, 405360, 405361, 510000, 510001, 540001]) {
    expect(out[i]).toBeCloseTo(pcm[i], 4);
  }
  const silence = new Float32Array(22050);
  const clean = silence.slice();
  await separate(session, ort, silence, 0, [0], 1, [clean], () => {});
  expect(clean.every(x => x === 0)).toBeTrue();
});

test('SCNet GPU chunks crossfade shifted stereo stems without bleeding between outputs', async () => {
  const size = formats.scnet.length;
  const pcm = new Float32Array(2 * (size + 3000));
  const output = [new Float32Array(pcm.length), new Float32Array(pcm.length)];
  const bases: number[] = [];
  await spectralPass('scnet', true)({
    inputNames: [], outputNames: [],
    async run() { throw Error('Unexpected CPU transform'); },
    async release() {},
    async runPcm(samples, base, picks) {
      expect(samples).toBe(pcm);
      expect(picks).toEqual([3, 1]);
      bases.push(base);
      return Float32Array.from({length: 4 * size}, (_, i) =>
        picks[Math.floor(i / (2 * size))] * (i % 2 ? -1 : 1));
    },
  }, {} as OrtModule, pcm, 300, [3, 1], 4, output, () => {});
  expect(bases).toEqual([-300, size - Math.floor(size / 4) - 300]);
  for (const [i, level] of [3, 1].entries()) {
    expect(output[i].every((v, j) => Math.abs(v - (j % 2 ? -level : level)) < 1e-6)).toBe(true);
  }
});
