/**
 * De-muffle for speech, without a model. Two steps on a short-time spectrum:
 *
 * 1. Match the recording's long-term spectrum to the average spectrum of
 *    speech (LTASS, Byrne et al. 1994): a fixed EQ per third-octave band,
 *    capped at +12 dB, that brings back highs lost to a covered or poor mic.
 *    Bands with almost no signal are not boosted, so noise stays down.
 * 2. When the audio has a hard upper cutoff (phone or low-bitrate audio),
 *    rebuild the missing band by copying the octave below it upward at a
 *    falling level, like the spectral band replication in AAC+.
 *
 * The MossFormer2 super-resolution model (440 MB) and HiFi-GAN-BWE (a WaveNet,
 * about 100 GMAC per second of 48 kHz audio) are too heavy for the browser;
 * this costs a few FFTs per frame.
 */
import { buildFftPlan, fft } from '../asr/fft.ts';

/** Third-octave band centres (Hz) and the long-term average speech spectrum (dB, Byrne et al. 1994, both sexes). */
export const LTASS: readonly (readonly [number, number])[] = [
  [100, 54.4], [125, 57.7], [160, 56.8], [200, 58.2], [250, 59.7], [315, 60.0], [400, 62.4], [500, 62.6],
  [630, 60.6], [800, 55.7], [1000, 53.4], [1250, 51.4], [1600, 49.4], [2000, 48.4], [2500, 47.3], [3150, 46.7],
  [4000, 45.5], [5000, 44.4], [6300, 43.1], [8000, 42.5], [10000, 41.3], [12500, 39.8], [16000, 37.0],
];

export interface DemuffleOptions {
  /** 0-1: how far toward the reference spectrum. */
  strength: number;
  /** Largest boost in dB. */
  maxBoost?: number;
  /** Rebuild the band above a detected cutoff. */
  rebuildHighs?: boolean;
}

export interface DemuffleResult {
  samples: Float32Array;
  /** Detected upper cutoff in Hz, or 0 when the audio reaches the top. */
  cutoff: number;
  /** Largest boost applied, in dB. */
  boost: number;
}

function frameSize(sampleRate: number): number {
  return 2 ** Math.max(9, Math.round(Math.log2(sampleRate * 0.043)));
}

/** Gains per band (dB) that move `measured` toward LTASS, levelled at 300-1000 Hz. */
export function correctionGains(measured: readonly number[], strength: number, maxBoost = 12): number[] {
  const diff = LTASS.map(([, ref], i) => ref - measured[i]);
  const mid = LTASS.map(([hz], i) => (hz >= 300 && hz <= 1000 ? diff[i] : null)).filter((v): v is number => v !== null);
  const level = mid.reduce((sum, v) => sum + v, 0) / Math.max(1, mid.length);
  const raw = diff.map((d) => {
    // A band 40 dB under where speech normally sits holds noise, not speech.
    if (d - level > 40) return 0;
    return Math.min(maxBoost, Math.max(-6, (d - level) * strength));
  });
  // Smooth across neighbours so the EQ has no sharp steps.
  return raw.map((g, i) => (raw[Math.max(0, i - 1)] + 2 * g + raw[Math.min(raw.length - 1, i + 1)]) / 4);
}

/** Highest frequency with real content: where the spectrum falls 35 dB under its 1-4 kHz level and stays there. */
export function detectCutoff(power: Float64Array, sampleRate: number): number {
  const bins = power.length;
  const hz = (bin: number) => (bin * sampleRate) / (2 * (bins - 1));
  const db = (bin: number) => 10 * Math.log10(power[bin] + 1e-20);
  let reference = 0;
  let count = 0;
  for (let bin = 0; bin < bins; bin += 1) {
    if (hz(bin) >= 1000 && hz(bin) <= 4000) { reference += db(bin); count += 1; }
  }
  reference /= Math.max(1, count);
  // Walk down from the top; the cutoff is the first bin from above that is loud enough.
  const window = Math.max(1, Math.round(bins / 256));
  for (let bin = bins - 1 - window; bin > window; bin -= window) {
    let sum = 0;
    for (let k = bin - window; k <= bin + window; k += 1) sum += db(k);
    if (sum / (2 * window + 1) > reference - 35) {
      const cutoff = hz(bin);
      // Content right up to the top is a full-band recording.
      return cutoff > sampleRate * 0.45 ? 0 : cutoff;
    }
  }
  return 0;
}

/** Linear gain per FFT bin from band gains, interpolated on a log-frequency axis. */
function binGains(bandsDb: readonly number[], bins: number, sampleRate: number): Float64Array {
  const out = new Float64Array(bins);
  const logs = LTASS.map(([hz]) => Math.log2(hz));
  for (let bin = 0; bin < bins; bin += 1) {
    const f = Math.max(1, (bin * sampleRate) / (2 * (bins - 1)));
    const x = Math.log2(f);
    let db: number;
    if (x <= logs[0]) db = bandsDb[0];
    else if (x >= logs[logs.length - 1]) db = bandsDb[bandsDb.length - 1];
    else {
      let i = 0;
      while (logs[i + 1] < x) i += 1;
      const t = (x - logs[i]) / (logs[i + 1] - logs[i]);
      db = bandsDb[i] * (1 - t) + bandsDb[i + 1] * t;
    }
    out[bin] = 10 ** (db / 20);
  }
  return out;
}

export function demuffle(samples: Float32Array, sampleRate: number, options: DemuffleOptions): DemuffleResult {
  const size = frameSize(sampleRate);
  const hop = size / 2;
  const bins = size / 2 + 1;
  const plan = buildFftPlan(size);
  // sqrt-Hann on both sides: the squared windows sum to one at 50% overlap.
  const window = new Float64Array(size);
  for (let i = 0; i < size; i += 1) window[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const frames = Math.ceil((samples.length + size) / hop);
  const sample = (index: number) => (index >= 0 && index < samples.length ? samples[index] : 0);
  const load = (frame: number) => {
    const start = frame * hop - hop;
    for (let i = 0; i < size; i += 1) re[i] = sample(start + i) * window[i];
    im.fill(0);
    fft(re, im, plan);
  };

  // Pass 1: average power over the louder (speech) frames.
  const energies = new Float64Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    const start = frame * hop - hop;
    let energy = 0;
    for (let i = 0; i < size; i += 1) energy += sample(start + i) ** 2;
    energies[frame] = energy;
  }
  const sorted = Float64Array.from(energies).sort();
  const floor = Math.max(sorted[Math.floor(sorted.length * 0.4)], size * 1e-7);
  const power = new Float64Array(bins);
  let used = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    if (energies[frame] < floor) continue;
    load(frame);
    for (let bin = 0; bin < bins; bin += 1) power[bin] += re[bin] ** 2 + im[bin] ** 2;
    used += 1;
  }
  if (!used) return { samples: samples.slice(), cutoff: 0, boost: 0 };

  // Band levels in dB (relative; only their shape matters).
  const measured = LTASS.map(([hz]) => {
    const low = hz / 2 ** (1 / 6);
    const high = hz * 2 ** (1 / 6);
    let sum = 0;
    let count = 0;
    for (let bin = 0; bin < bins; bin += 1) {
      const f = (bin * sampleRate) / size;
      if (f >= low && f < high) { sum += power[bin]; count += 1; }
    }
    return 10 * Math.log10(sum / Math.max(1, count) + 1e-20);
  });
  const usable = LTASS.map(([hz]) => hz < sampleRate / 2);
  const reference = measured.map((value, i) => (usable[i] ? value : -Infinity));
  const gains = correctionGains(reference.map((v) => (Number.isFinite(v) ? v : -200)), options.strength, options.maxBoost ?? 12);
  const cutoff = options.rebuildHighs === false ? 0 : detectCutoff(power, sampleRate);
  const gainBins = binGains(gains, bins, sampleRate);

  // Rebuild: copy [cutoff/2, cutoff] up to [cutoff, 2*cutoff] (and again above),
  // 6 dB down per copy and tapered, and scaled by the EQ at the source band.
  const cutoffBin = cutoff ? Math.round((cutoff * size) / sampleRate) : 0;
  const rebuild = cutoffBin > 8 && cutoffBin < bins - 8;
  const shift = Math.floor(cutoffBin / 2);

  // Pass 2: apply the EQ and the rebuilt band, overlap-add.
  const output = new Float64Array(samples.length + size);
  for (let frame = 0; frame < frames; frame += 1) {
    load(frame);
    for (let bin = 0; bin < bins; bin += 1) {
      re[bin] *= gainBins[bin];
      im[bin] *= gainBins[bin];
    }
    if (rebuild) {
      for (let bin = cutoffBin; bin < bins; bin += 1) {
        const copies = Math.floor((bin - cutoffBin) / shift) + 1;
        const from = bin - copies * shift;
        if (from < shift) break;
        const fade = Math.min(1, (bin - cutoffBin + 1) / 8);
        const scale = 0.5 ** copies * fade * options.strength;
        re[bin] += re[from] * scale;
        im[bin] += im[from] * scale;
      }
    }
    for (let bin = 1; bin < bins - 1; bin += 1) {
      re[size - bin] = re[bin];
      im[size - bin] = -im[bin];
    }
    fft(im, re, plan); // swapped: inverse transform, times size
    const start = frame * hop - hop;
    for (let i = 0; i < size; i += 1) {
      const at = start + i;
      if (at >= 0 && at < samples.length) output[at] += (re[i] / size) * window[i];
    }
  }
  // Keep the loudness (an EQ that trims boomy lows makes speech quieter),
  // without raising the peak above the original's.
  let inEnergy = 0;
  let outEnergy = 0;
  let inPeak = 0;
  let outPeak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    inEnergy += samples[i] ** 2;
    outEnergy += output[i] ** 2;
    inPeak = Math.max(inPeak, Math.abs(samples[i]));
    outPeak = Math.max(outPeak, Math.abs(output[i]));
  }
  let scale = outEnergy > 0 ? Math.sqrt(inEnergy / outEnergy) : 1;
  if (outPeak * scale > Math.max(inPeak, 1e-9)) scale = Math.max(inPeak, 1e-9) / outPeak;
  const result = new Float32Array(samples.length);
  for (let i = 0; i < result.length; i += 1) result[i] = output[i] * scale;
  return { samples: result, cutoff: rebuild ? cutoff : 0, boost: Math.max(0, ...gains) };
}
