/**
 * Signal processing around the Inworld Voice Isolator v1.5 network: 48 kHz
 * STFT/iSTFT (2048-point Hann, 10 ms hop) and the overlapping 8 s windows with
 * 2 s crossfades used by the offline checkpoint's `enhance`. The network call
 * is injected (`run`) so this stays pure and testable on Bun.
 */
export const ISOLATOR_RATE = 48_000;
export const ISOLATOR_N_FFT = 2048;
export const ISOLATOR_HOP = 480;
export const ISOLATOR_BINS = ISOLATOR_N_FFT / 2 + 1;
/** Longest window one network pass takes (the checkpoint's training length). */
export const ISOLATOR_CHUNK = 8 * ISOLATOR_RATE;
/** Crossfade between consecutive windows. */
export const ISOLATOR_OVERLAP = 2 * ISOLATOR_RATE;

const LOG2 = Math.log2(ISOLATOR_N_FFT);
const REV = new Uint32Array(ISOLATOR_N_FFT);
for (let i = 0; i < ISOLATOR_N_FFT; i += 1) {
  let r = 0;
  for (let b = 0; b < LOG2; b += 1) r |= ((i >> b) & 1) << (LOG2 - 1 - b);
  REV[i] = r;
}
// Periodic Hann window, matching torch.hann_window(2048).
const WINDOW = new Float64Array(ISOLATOR_N_FFT);
for (let n = 0; n < ISOLATOR_N_FFT; n += 1) {
  WINDOW[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / ISOLATOR_N_FFT);
}
const COS = new Float64Array(ISOLATOR_N_FFT / 2);
const SIN = new Float64Array(ISOLATOR_N_FFT / 2);
for (let i = 0; i < ISOLATOR_N_FFT / 2; i += 1) {
  COS[i] = Math.cos((2 * Math.PI * i) / ISOLATOR_N_FFT);
  SIN[i] = Math.sin((2 * Math.PI * i) / ISOLATOR_N_FFT);
}

/** In-place radix-2 complex FFT; sign -1 forward, +1 inverse (unscaled). */
function fft(re: Float64Array, im: Float64Array, sign: number): void {
  const n = ISOLATOR_N_FFT;
  for (let i = 0; i < n; i += 1) {
    const j = REV[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k += 1) {
        const wr = COS[k * step];
        const wi = sign * SIN[k * step];
        const a = start + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
}

export function isolatorFrameCount(length: number): number {
  return 1 + Math.floor(length / ISOLATOR_HOP);
}

/**
 * torch.stft(center=True) with a reflect-padded left/right edge (zeros for
 * clips no longer than n_fft / 2). Output is packed [frames, bins, 2] as
 * (real, imaginary) float32.
 */
export function isolatorStft(samples: Float32Array): Float32Array {
  const length = samples.length;
  const pad = ISOLATOR_N_FFT / 2;
  const reflect = length > pad;
  const at = (i: number): number => {
    const j = i - pad;
    if (j >= 0 && j < length) return samples[j];
    if (!reflect) return 0;
    return j < 0 ? samples[-j] : samples[2 * length - 2 - j];
  };
  const frames = isolatorFrameCount(length);
  const out = new Float32Array(frames * ISOLATOR_BINS * 2);
  const re = new Float64Array(ISOLATOR_N_FFT);
  const im = new Float64Array(ISOLATOR_N_FFT);
  for (let t = 0; t < frames; t += 1) {
    const offset = t * ISOLATOR_HOP;
    for (let n = 0; n < ISOLATOR_N_FFT; n += 1) {
      re[n] = at(offset + n) * WINDOW[n];
      im[n] = 0;
    }
    fft(re, im, -1);
    const base = t * ISOLATOR_BINS * 2;
    for (let k = 0; k < ISOLATOR_BINS; k += 1) {
      out[base + 2 * k] = re[k];
      out[base + 2 * k + 1] = im[k];
    }
  }
  return out;
}

/** torch.istft(center=True) of a [frames, bins, 2] spectrum. */
export function isolatorIstft(spec: Float32Array, frames: number, length: number): Float64Array {
  const total = ISOLATOR_N_FFT + ISOLATOR_HOP * (frames - 1);
  const acc = new Float64Array(total);
  const env = new Float64Array(total);
  const re = new Float64Array(ISOLATOR_N_FFT);
  const im = new Float64Array(ISOLATOR_N_FFT);
  for (let t = 0; t < frames; t += 1) {
    const base = t * ISOLATOR_BINS * 2;
    for (let k = 0; k < ISOLATOR_BINS; k += 1) {
      re[k] = spec[base + 2 * k];
      im[k] = spec[base + 2 * k + 1];
    }
    // A real signal's DC and Nyquist bins are real.
    im[0] = 0;
    im[ISOLATOR_BINS - 1] = 0;
    for (let k = ISOLATOR_BINS; k < ISOLATOR_N_FFT; k += 1) {
      re[k] = re[ISOLATOR_N_FFT - k];
      im[k] = -im[ISOLATOR_N_FFT - k];
    }
    fft(re, im, 1);
    const offset = t * ISOLATOR_HOP;
    for (let n = 0; n < ISOLATOR_N_FFT; n += 1) {
      acc[offset + n] += (re[n] / ISOLATOR_N_FFT) * WINDOW[n];
      env[offset + n] += WINDOW[n] * WINDOW[n];
    }
  }
  const out = new Float64Array(length);
  const start = ISOLATOR_N_FFT / 2;
  for (let i = 0; i < length && start + i < total; i += 1) {
    const weight = env[start + i];
    out[i] = weight > 1e-11 ? acc[start + i] / weight : 0;
  }
  return out;
}

/** First sample of each window; the last window always ends at the clip end. */
export function isolatorWindowStarts(length: number): number[] {
  if (length <= ISOLATOR_CHUNK) return [0];
  const starts: number[] = [];
  const step = ISOLATOR_CHUNK - ISOLATOR_OVERLAP;
  for (let start = 0; start < length - ISOLATOR_CHUNK; start += step) starts.push(start);
  starts.push(length - ISOLATOR_CHUNK);
  return starts;
}

/** Voice for one window of at most ISOLATOR_CHUNK samples: x + istft(correction). */
export async function isolateVoiceWindow(
  samples: Float32Array,
  run: (spec: Float32Array, frames: number) => Promise<Float32Array>,
): Promise<Float32Array> {
  const frames = isolatorFrameCount(samples.length);
  const correction = await run(isolatorStft(samples), frames);
  const delta = isolatorIstft(correction, frames, samples.length);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) out[i] = samples[i] + delta[i];
  return out;
}

/**
 * Runs the isolated windows over a clip, crossfading overlaps the way the
 * offline checkpoint's `enhance` does. Single-pass for clips up to 8 s.
 */
export async function isolateVoice(
  samples: Float32Array,
  run: (spec: Float32Array, frames: number) => Promise<Float32Array>,
  onProgress: (fraction: number) => void = () => {},
  signal?: AbortSignal,
): Promise<Float32Array> {
  const length = samples.length;
  if (length === 0) return new Float32Array(0);
  const starts = isolatorWindowStarts(length);
  if (starts.length === 1) {
    onProgress(0);
    const voice = await isolateVoiceWindow(samples, run);
    onProgress(1);
    return voice;
  }
  const out = new Float32Array(length);
  const weight = new Float32Array(length);
  const ramp = (i: number): number => i / (ISOLATOR_OVERLAP - 1);
  const envelope = new Float32Array(ISOLATOR_CHUNK);
  for (let index = 0; index < starts.length; index += 1) {
    signal?.throwIfAborted();
    onProgress(index / starts.length);
    const start = starts[index];
    const end = start + ISOLATOR_CHUNK;
    envelope.fill(1);
    if (index > 0) {
      const fadeIn = starts[index - 1] + ISOLATOR_CHUNK - ISOLATOR_OVERLAP - start;
      for (let i = 0; i < fadeIn; i += 1) envelope[i] = 0;
      for (let i = 0; i < ISOLATOR_OVERLAP; i += 1) envelope[fadeIn + i] = ramp(i);
    }
    if (end < length) {
      for (let i = 0; i < ISOLATOR_OVERLAP; i += 1) envelope[ISOLATOR_CHUNK - ISOLATOR_OVERLAP + i] = 1 - ramp(i);
    }
    const voice = await isolateVoiceWindow(samples.subarray(start, end), run);
    for (let i = 0; i < ISOLATOR_CHUNK; i += 1) {
      out[start + i] += voice[i] * envelope[i];
      weight[start + i] += envelope[i];
    }
  }
  for (let i = 0; i < length; i += 1) out[i] /= Math.max(weight[i], 1e-6);
  onProgress(1);
  return out;
}

/**
 * Applies a maximum noise reduction in dB by blending the separated voice
 * with the removed background: 100 dB (or more) keeps the voice alone, while
 * smaller values let a scaled copy of the background back in.
 */
export function applyIsolatorStrength(input: Float32Array, voice: Float32Array, attenuationDb: number): Float32Array {
  const gain = attenuationDb >= 100 ? 0 : 10 ** (-Math.max(0, attenuationDb) / 20);
  if (gain === 0) return voice;
  const out = new Float32Array(voice.length);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = voice[i] + gain * ((input[i] ?? 0) - voice[i]);
  }
  return out;
}
