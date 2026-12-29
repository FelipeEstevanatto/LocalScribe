import type { Tensor } from 'onnxruntime-web';
import type { OrtModule } from '../app/ort-runtime.ts';
import { buildFftPlan, fft } from '../asr/fft.ts';

// The MDX graphs use interleaved real/imaginary planes and discard high bins.
// The other exports take two separate tensors and preserve the Nyquist bin.
export const formats = {
  kim:   { n: 7680, hop: 1024, bins: 3072, frames: 256, length: 261120 },
  kara:  { n: 5120, hop: 1024, bins: 2048, frames: 256, length: 261120 },
  scnet: { n: 4096, hop: 1024, bins: 2049, frames: 476, length: 485100 },
  mel:   { n: 2048, hop: 441,  bins: 1025, frames: 801, length: 352800 },
};

// Factor the 7680-point MDX transform as 3 x 5 x 512 rather than a
// 15-way combine. KARA uses 5 x 1024. Reuse the scratch space for
// every frame. The inverse caller conjugates the input and scales by 1/N.
export function musicTransform(n: number) {
  if ((n & (n - 1)) === 0) {
    const plan = buildFftPlan(n);
    return (x: Float64Array, y: Float64Array) => fft(x, y, plan);
  }
  const size = n % 3 === 0 ? n / 3 : n % 5 === 0 ? n / 5 : n & -n;
  const radix = n / size;
  const inner = musicTransform(size);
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
      inner(a, b);
      for (let k = 0, j = 0; k < n; k++, j++) {
        if (j === size) j = 0;
        const c = cos[r * n + k], s = sin[r * n + k];
        real[k] += a[j] * c - b[j] * s;
        imag[k] += a[j] * s + b[j] * c;
      }
    }
    x.set(real);
    y.set(imag);
  };
}

export interface MusicSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, Tensor>): Promise<Record<string, Tensor>>;
  runPcm?(pcm: Float32Array, base: number, picks: number[]): Promise<Float32Array>;
  release(): Promise<void>;
}

export function spectralPass(id: keyof typeof formats, gpuFft = false) {
  // Sequential shifted passes share the FFT plan, windows and scratch buffers.
  const { n, hop, bins, frames, length } = formats[id];
  const mdx = id === 'kim' || id === 'kara';
  const scale = id === 'scnet' ? 1 / Math.sqrt(n) : 1;
  const transform = gpuFft ? undefined : musicTransform(n);
  const window = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));
  const x = new Float64Array(n), y = new Float64Array(n);
  const plane = gpuFft ? 0 : bins * frames;
  const re = new Float32Array((mdx ? 4 : 2) * plane);
  const im = mdx ? re : new Float32Array(2 * plane);
  const overlap = Math.floor(length / 4);
  const step = length - overlap;
  const gain = new Float32Array(gpuFft ? 0 : length);
  for (let f = 0; !gpuFft && f < frames; f++) {
    const start = f * hop - n / 2;
    for (let i = Math.max(0, -start); i < Math.min(n, length - start); i++) gain[start + i] += window[i] ** 2;
  }
  const left = new Float32Array(gain.length), right = new Float32Array(gain.length);

  return async (session: MusicSession, ort: OrtModule, pcm: Float32Array, shift: number,
    picks: number[], stemCount: number, output: Float32Array[],
    report: (fraction: number, message: string) => void,
    profile?: Record<string, number>) => {
    const total = pcm.length / 2 + shift;
    const count = 1 + Math.max(0, Math.ceil((total - length) / step));
    for (let part = 0; part < count; part++) {
      report(part / count, 'Separating section ' + (part + 1) + ' of ' + count);
      const base = part * step - shift;
      if (session.runPcm) {
        const gpuStart = performance.now();
        const samples = await session.runPcm(pcm, base, picks);
        if (profile) profile.gpuRunMs = (profile.gpuRunMs ?? 0) + performance.now() - gpuStart;
        const overlapStart = performance.now();
        for (let out=0;out<picks.length;out++) {
          for (let i=Math.max(0,-base);i<Math.min(length,pcm.length/2-base);i++) {
            const target = 2*(base+i);
            const weight = part && i < overlap ? i / overlap :
              part < count - 1 && i >= step ? (length - i) / overlap : 1;
            const source = 2*(out*length+i);
            output[out][target] += weight * samples[source];
            output[out][target + 1] += weight * samples[source + 1];
          }
        }
        if (profile) profile.overlapMs = (profile.overlapMs ?? 0) + performance.now() - overlapStart;
        continue;
      }
      if (!transform) throw Error('Missing GPU spectral transform');
      // The FFT is complex. Pack the two real channels into one transform
      // and recover both spectra from conjugate pairs.
      const edge = (frames - 1) * hop;
      const valid = Math.min(length, pcm.length / 2 - base);
      // Skip only windows lying wholly past the last sample. Keep the full
      // reflected edge if it can still reach real samples.
      const used = Math.min(frames, Math.ceil((valid + n / 2) / hop));
      const forward = valid <= edge - n / 2 ? used : frames;
      if (forward < frames) {
        re.fill(0);
        if (!mdx) im.fill(0);
      }
      const stride = mdx ? 2 * plane : plane;
      const imaginary = mdx ? plane : 0;
      const forwardStart = performance.now();
      for (let f = 0; f < forward; f++) {
        const start = f * hop - n / 2;
        for (let i = 0; i < n; i++) {
          const t = Math.abs(start + i);
          const j = t < edge ? t : 2 * edge - 2 - t;
          const sample = (base + j) * 2;
          const inside = j < valid && sample >= 0;
          x[i] = inside ? pcm[sample] * window[i] : 0;
          y[i] = inside ? pcm[sample + 1] * window[i] : 0;
        }
        transform(x, y);
        for (let k = mdx ? 3 : 0; k < bins; k++) {
          const offset = k * frames + f;
          const mirror = k === 0 ? 0 : n - k;
          re[offset] = (x[k] + x[mirror]) * (scale / 2);
          im[offset + imaginary] = (y[k] - y[mirror]) * (scale / 2);
          re[offset + stride] = (y[k] + y[mirror]) * (scale / 2);
          im[offset + stride + imaginary] = (x[mirror] - x[k]) * (scale / 2);
        }
      }
      if (profile) profile.forwardMs = (profile.forwardMs ?? 0) + performance.now() - forwardStart;
      const inferStart = performance.now();
      const tensor = (data: Float32Array) => new ort.Tensor('float32', data, [1, mdx ? 4 : 2, bins, frames]);
      const feeds: Record<string, Tensor> = mdx ? { [session.inputNames[0]]: tensor(re) }
        : { spec_real: tensor(re), spec_imag: tensor(im) };
      let result: Record<string, Tensor> = {};
      try {
        result = await session.run(feeds);
        if (profile) profile.inferMs = (profile.inferMs ?? 0) + performance.now() - inferStart;
        const real = result[mdx ? session.outputNames[0] : 'out_spec_real'].data;
        const imag = mdx ? real : result.out_spec_imag.data;
        if (!(real instanceof Float32Array) || !(imag instanceof Float32Array) ||
          real.length !== re.length * stemCount || imag.length !== real.length) throw new Error('Unexpected separator spectrum.');
        const inverseStart = performance.now();
        for (const [out, stem] of picks.entries()) {
          left.fill(0);
          right.fill(0);
          for (let f = 0; f < used; f++) {
            if (mdx) {
              x.fill(0, bins, n - bins + 1);
              y.fill(0, bins, n - bins + 1);
            }
            // Conjugate each channel for inverse FFT before combining.
            for (let k = 0; k < bins; k++) {
              const offset = (mdx ? 0 : stem * 2 * plane) + k * frames + f;
              const lr = real[offset], rr = real[offset + stride];
              if (k === 0 || k === n / 2) {
                x[k] = lr;
                y[k] = rr;
                continue;
              }
              const li = imag[offset + imaginary], ri = imag[offset + stride + imaginary];
              x[k] = lr + ri;
              y[k] = rr - li;
              x[n - k] = lr - ri;
              y[n - k] = rr + li;
            }
            transform(x, y);
            const start = f * hop - n / 2;
            for (let i = Math.max(0, -start); i < Math.min(n, length - start); i++) {
              left[start + i] += x[i] * window[i];
              right[start + i] += y[i] * window[i];
            }
          }
          for (let i = Math.max(0, -base); i < Math.min(length, pcm.length / 2 - base); i++) {
            const target = 2 * (base + i);
            const weight = part && i < overlap ? i / overlap :
              part < count - 1 && i >= step ? (length - i) / overlap : 1;
            const divisor = n * scale * gain[i];
            const l = left[i] / divisor, r = right[i] / divisor;
            // KARA predicts the accompaniment. Preserve exact mix reconstruction.
            output[out][target] += weight * (id === 'kara' ? pcm[target] - l * 1.065 : l);
            output[out][target + 1] += weight * (id === 'kara' ? pcm[target + 1] - r * 1.065 : r);
          }
        }
        if (profile) profile.inverseMs = (profile.inverseMs ?? 0) + performance.now() - inverseStart;
      } finally {
        for (const t of [...Object.values(feeds), ...Object.values(result)]) t.dispose();
      }
    }
  };
}
