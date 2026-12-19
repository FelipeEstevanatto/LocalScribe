import type { InferenceSession, Tensor } from 'onnxruntime-web';
import type { OrtModule } from './ort-runtime';
import type { SpectralModel } from './music-model';
import { buildFftPlan, fft } from './fft';

// The MDX graphs use interleaved real/imaginary planes and discard high bins.
// The other exports take two separate tensors and preserve the Nyquist bin.
export const formats = {
  kim:   { n: 7680, hop: 1024, bins: 3072, frames: 256, length: 261120 },
  kara:  { n: 5120, hop: 1024, bins: 2048, frames: 256, length: 261120 },
  scnet: { n: 4096, hop: 1024, bins: 2049, frames: 476, length: 485100 },
  mel:   { n: 2048, hop: 441,  bins: 1025, frames: 801, length: 352800 },
};

// MDX uses 15 x 512 and 5 x 1024 transforms. Reuse the scratch space for
// every frame. The inverse caller conjugates the input and scales by 1/N.
export function musicTransform(n: number) {
  const size = n & -n;
  const radix = n / size;
  const plan = buildFftPlan(size);
  if (radix === 1) return (x: Float64Array, y: Float64Array) => fft(x, y, plan);
  const a = new Float64Array(size), b = new Float64Array(size);
  const real = new Float64Array(n), imag = new Float64Array(n);
  const angles = Float64Array.from({ length: n * radix }, (_, i) =>
    -2 * Math.PI * Math.floor(i / n) * (i % n) / n);
  const cos = angles.map(Math.cos), sin = angles.map(Math.sin);
  return (x: Float64Array, y: Float64Array) => {
    real.fill(0);
    imag.fill(0);
    for (let r = 0; r < radix; r++) {
      for (let i = 0; i < size; i++) {
        a[i] = x[i * radix + r];
        b[i] = y[i * radix + r];
      }
      fft(a, b, plan);
      for (let k = 0; k < n; k++) {
        const j = k & (size - 1), c = cos[r * n + k], s = sin[r * n + k];
        real[k] += a[j] * c - b[j] * s;
        imag[k] += a[j] * s + b[j] * c;
      }
    }
    x.set(real);
    y.set(imag);
  };
}

export function spectralPass(id: SpectralModel) {
  return async (session: InferenceSession, ort: OrtModule, pcm: Float32Array, shift: number,
    picks: number[], stemCount: number, output: Float32Array[],
    report: (fraction: number, message: string) => void) => {
    const { n, hop, bins, frames, length } = formats[id];
    const mdx = id === 'kim' || id === 'kara';
    const scale = id === 'scnet' ? 1 / Math.sqrt(n) : 1;
    const transform = musicTransform(n);
    const window = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));
    const x = new Float64Array(n), y = new Float64Array(n);
    const plane = bins * frames;
    const re = new Float32Array((mdx ? 4 : 2) * plane);
    const im = mdx ? re : new Float32Array(2 * plane);
    const overlap = Math.floor(length / 4);
    const step = length - overlap;
    const total = pcm.length / 2 + shift;
    const count = 1 + Math.max(0, Math.ceil((total - length) / step));
    const gain = new Float32Array(length);
    for (let f = 0; f < frames; f++) {
      const start = f * hop - n / 2;
      for (let i = Math.max(0, -start); i < Math.min(n, length - start); i++) gain[start + i] += window[i] ** 2;
    }
    const wave = new Float32Array(length);
    for (let part = 0; part < count; part++) {
      report(part / count, 'Separating section ' + (part + 1) + ' of ' + count);
      const base = part * step - shift;
      for (let ch = 0; ch < 2; ch++) {
        for (let f = 0; f < frames; f++) {
          const start = f * hop - n / 2;
          for (let i = 0; i < n; i++) {
            // Centered STFT, reflect at graph edges. SCNet pads 1300 zeros.
            const t = Math.abs(start + i);
            const edge = (frames - 1) * hop;
            const j = t < edge ? t : 2 * edge - 2 - t;
            x[i] = j < length ? (pcm[(base + j) * 2 + ch] ?? 0) * window[i] : 0;
          }
          y.fill(0);
          transform(x, y);
          for (let k = mdx ? 3 : 0; k < bins; k++) {
            const offset = (mdx ? 2 : 1) * ch * plane + k * frames + f;
            re[offset] = x[k] * scale;
            im[offset + (mdx ? plane : 0)] = y[k] * scale;
          }
        }
      }
      const tensor = (data: Float32Array) => new ort.Tensor('float32', data, [1, mdx ? 4 : 2, bins, frames]);
      const feeds: Record<string, Tensor> = mdx ? { [session.inputNames[0]]: tensor(re) }
        : { spec_real: tensor(re), spec_imag: tensor(im) };
      let result: Record<string, Tensor> = {};
      try {
        result = await session.run(feeds);
        const real = result[mdx ? session.outputNames[0] : 'out_spec_real'].data;
        const imag = mdx ? real : result.out_spec_imag.data;
        if (!(real instanceof Float32Array) || !(imag instanceof Float32Array) ||
          real.length !== re.length * stemCount || imag.length !== real.length) throw new Error('Unexpected separator spectrum.');
        for (const [out, stem] of picks.entries()) {
          for (let ch = 0; ch < 2; ch++) {
            wave.fill(0);
            for (let f = 0; f < frames; f++) {
              x.fill(0);
              y.fill(0);
              for (let k = 0; k < bins; k++) {
                const offset = (mdx ? ch * 2 : stem * 2 + ch) * plane + k * frames + f;
                x[k] = real[offset];
                y[k] = -imag[offset + (mdx ? plane : 0)];
                if (k > 0 && k < n / 2) {
                  x[n - k] = x[k];
                  y[n - k] = -y[k];
                }
              }
              transform(x, y);
              const start = f * hop - n / 2;
              for (let i = Math.max(0, -start); i < Math.min(n, length - start); i++) wave[start + i] += x[i] * window[i];
            }
            for (let i = Math.max(0, -base); i < Math.min(length, pcm.length / 2 - base); i++) {
              const target = 2 * (base + i) + ch;
              const weight = part && i < overlap ? i / overlap :
                part < count - 1 && i >= step ? (length - i) / overlap : 1;
              const value = wave[i] / (n * scale * gain[i]);
              if (!Number.isFinite(value)) throw new Error('Invalid audio returned by separator.');
              // KARA predicts the accompaniment. Preserve exact mix reconstruction.
              output[out][target] += weight * (id === 'kara' ? pcm[target] - value * 1.065 : value);
            }
          }
        }
      } finally {
        for (const t of [...Object.values(feeds), ...Object.values(result)]) t.dispose();
      }
    }
  };
}
