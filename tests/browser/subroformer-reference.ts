import { musicTransform } from '../../src/audio/music-spectral.ts';

// The released Base models operate on two seconds of stereo at 48 kHz.
// Keep worker input/output at 44.1 kHz for the mixer and residual calculation.
const length48 = 96000;
export function resampleStereo(
  input: Float32Array,
  up: number,
  down: number,
  frames = Math.round(((input.length / 2) * up) / down),
  origin = 0,
) {
  const output = new Float32Array(frames * 2);
  const cutoff = Math.min(1, up / down);
  const taps = 64;
  const poly = Array.from({ length: up }, (_, phase) => {
    const a = Float64Array.from({ length: taps }, (_, k) => {
      const d = k - (taps / 2 - 1) - phase / up;
      const sinc = d === 0 ? cutoff : Math.sin(Math.PI * d * cutoff) / (Math.PI * d);
      return sinc * (0.42 + 0.5 * Math.cos((Math.PI * d) / 32) + 0.08 * Math.cos((Math.PI * d) / 16));
    });
    const sum = a.reduce((x, y) => x + y, 0);
    return a.map((x) => x / sum);
  });
  for (let i = 0; i < frames; i++) {
    const base = origin + Math.floor((i * down) / up) - 31;
    const w = poly[(i * down) % up];
    let l = 0,
      r = 0;
    for (let j = Math.max(0, -base); j < Math.min(taps, input.length / 2 - base); j++) {
      l += w[j] * input[2 * (base + j)];
      r += w[j] * input[2 * (base + j) + 1];
    }
    output[i * 2] = l;
    output[i * 2 + 1] = r;
  }
  return output;
}

// Apply a Hilbert transform to both channels packed into one complex FFT.
export function analyticStereo() {
  const fft = musicTransform(length48);
  const l = new Float64Array(length48),
    r = new Float64Array(length48);
  const data = new Float32Array((length48 + 48000) * 4);
  return (pcm: Float32Array) => {
    for (let i = 0; i < length48; i++) {
      l[i] = pcm[i * 2] ?? 0;
      r[i] = pcm[i * 2 + 1] ?? 0;
    }
    fft(l, r);
    for (let i = 0; i < length48; i++) {
      const s = i === 0 || i === 48000 ? 0 : i < 48000 ? 1 : -1;
      const v = l[i];
      l[i] = s * r[i];
      r[i] = s * v;
    }
    fft(l, r);
    for (let i = 0; i < length48; i++) {
      const j = (i + 24000) * 4;
      data[j] = pcm[i * 2] ?? 0;
      data[j + 1] = l[i] / length48;
      data[j + 2] = pcm[i * 2 + 1] ?? 0;
      data[j + 3] = -r[i] / length48;
    }
    return data;
  };
}

export async function subPass(
  session: { segment(input: Float32Array): Promise<Float32Array> },
  pcm: Float32Array,
  shift: number,
  picks: number[],
  output: Float32Array[],
  report: (fraction: number, message: string) => void,
) {
  // 75% Hamming overlap matches the upstream hop_ratio=4. Retain 320
  // input samples (294 output samples) so the 64-tap resampler sees both
  // sides of every boundary. Scratch space is independent of song length.
  const total = pcm.length / 2 + shift;
  const frames = Math.round((total * 160) / 147);
  const hop = 24000,
    step = 22050,
    guard = 320,
    delay = 147;
  const parts = 1 + Math.max(0, Math.ceil((frames - length48) / hop));
  const gain = new Float32Array(length48 + guard);
  const sums = picks.map(() => new Float32Array(gain.length * 2));
  const window = Float32Array.from(
    { length: length48 },
    (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / length48),
  );
  for (let j = 0; j < parts; j++) {
    report(j / parts, 'Separating section ' + (j + 1) + ' of ' + parts);
    const valid = Math.min(length48, frames - j * hop);
    const samples = resampleStereo(pcm, 160, 147, valid, j * step - shift);
    const part = await session.segment(samples);
    for (let t = 0; t < valid; t++) {
      gain[t + guard] += window[t];
      for (let s = 0; s < sums.length; s++) {
        const k = 2 * (s * length48 + t);
        sums[s][2 * (t + guard)] += part[k] * window[t];
        sums[s][2 * (t + guard) + 1] += part[k + 1] * window[t];
      }
    }
    const end = j === parts - 1 ? total - j * step : step - delay;
    sums.forEach((sum, s) => {
      const normalized = new Float32Array(2 * (valid + guard));
      for (let i = 0; i < normalized.length; i++) if (gain[i >> 1]) normalized[i] = sum[i] / gain[i >> 1];
      const back = resampleStereo(normalized, 147, 160, end + delay, 160);
      for (let t = Math.max(-delay, shift - j * step); t < end; t++) {
        const idx = 2 * (j * step + t - shift);
        output[s][idx] += back[2 * (t + delay)];
        output[s][idx + 1] += back[2 * (t + delay) + 1];
      }
      sum.copyWithin(0, 2 * hop).fill(0, sum.length - 2 * hop);
    });
    gain.copyWithin(0, hop).fill(0, gain.length - hop);
  }
}
