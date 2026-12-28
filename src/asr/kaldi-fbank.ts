/**
 * Kaldi-compatible 80-bin log-mel fbank used by sherpa-onnx Zipformer models.
 *
 * Mirrors kaldi-native-fbank with the options sherpa-onnx uses for offline
 * transducers: 16 kHz, 25 ms Povey window, 10 ms hop, no dither, DC removal,
 * pre-emphasis 0.97, snip_edges=false (120-sample reflection padding), 80
 * Kaldi-scale mel triangles from 20 Hz to 7600 Hz, and ln(max(energy, eps)).
 */

import { buildFftPlan, fft } from './fft.ts';

const SAMPLE_RATE = 16_000;
const FRAME_LENGTH = 400;
const FRAME_SHIFT = 160;
const PADDED = 512;
const NUM_BINS = 80;
const LOW_FREQ = 20;
const HIGH_FREQ = 7_600;
const PREEMPHASIS = 0.97;
const MEL_FLOOR = 1.1920928955078125e-7;
const NUM_FFT_BINS = PADDED / 2;

const framePlan = (() => {
  const window = new Float64Array(FRAME_LENGTH);
  const step = (2 * Math.PI) / (FRAME_LENGTH - 1);
  for (let i = 0; i < FRAME_LENGTH; i += 1) {
    window[i] = (0.5 - 0.5 * Math.cos(step * i)) ** 0.85;
  }

  const fftPlan = buildFftPlan(PADDED);
  const offsets = new Int32Array(NUM_BINS + 1);
  const indices: number[] = [];
  const taps: number[] = [];

  const melScale = (frequency: number): number => 1127 * Math.log(1 + frequency / 700);
  const melLow = melScale(LOW_FREQ);
  const melHigh = melScale(HIGH_FREQ);
  const delta = (melHigh - melLow) / (NUM_BINS + 1);
  const binWidth = SAMPLE_RATE / PADDED;

  for (let bin = 0; bin < NUM_BINS; bin += 1) {
    offsets[bin] = taps.length;
    const left = melLow + bin * delta;
    const center = melLow + (bin + 1) * delta;
    const right = melLow + (bin + 2) * delta;
    for (let fftBin = 0; fftBin < NUM_FFT_BINS; fftBin += 1) {
      const mel = melScale(binWidth * fftBin);
      if (mel <= left || mel >= right) continue;
      const weight = mel <= center
        ? (mel - left) / (center - left)
        : (right - mel) / (right - center);
      if (weight === 0) continue;
      indices.push(fftBin);
      taps.push(weight);
    }
  }
  offsets[NUM_BINS] = taps.length;

  return {
    window,
    fftPlan,
    offsets,
    indices: Int32Array.from(indices),
    weights: Float32Array.from(taps),
  };
})();

export interface KaldiFbank {
  /** Time-major features [frames][80]. */
  data: Float32Array;
  frames: number;
  nMels: number;
}

export function computeKaldiFbank(samples: Float32Array): KaldiFbank {
  const sampleCount = samples.length;
  const frames = sampleCount > 0 ? Math.floor((sampleCount + FRAME_SHIFT / 2) / FRAME_SHIFT) : 0;
  if (frames <= 0) return { data: new Float32Array(0), frames: 0, nMels: NUM_BINS };

  const data = new Float32Array(frames * NUM_BINS);
  const window = new Float64Array(FRAME_LENGTH);
  const re = new Float64Array(PADDED);
  const im = new Float64Array(PADDED);
  const power = new Float64Array(NUM_FFT_BINS);
  const { window: taper, fftPlan, offsets, indices, weights } = framePlan;

  for (let frame = 0; frame < frames; frame += 1) {
    const start = frame * FRAME_SHIFT + FRAME_SHIFT / 2 - FRAME_LENGTH / 2;
    let sum = 0;
    for (let i = 0; i < FRAME_LENGTH; i += 1) {
      let index = start + i;
      while (index < 0 || index >= sampleCount) {
        index = index < 0 ? -index - 1 : 2 * sampleCount - 1 - index;
      }
      const value = Number.isFinite(samples[index]) ? samples[index] : 0;
      window[i] = value;
      sum += value;
    }
    const mean = sum / FRAME_LENGTH;
    for (let i = 0; i < FRAME_LENGTH; i += 1) window[i] -= mean;
    for (let i = FRAME_LENGTH - 1; i > 0; i -= 1) {
      window[i] -= PREEMPHASIS * window[i - 1];
    }
    window[0] -= PREEMPHASIS * window[0];

    for (let i = 0; i < FRAME_LENGTH; i += 1) {
      re[i] = window[i] * taper[i];
      im[i] = 0;
    }
    for (let i = FRAME_LENGTH; i < PADDED; i += 1) {
      re[i] = 0;
      im[i] = 0;
    }

    fft(re, im, fftPlan);
    power[0] = re[0] * re[0];
    for (let bin = 1; bin < NUM_FFT_BINS; bin += 1) {
      power[bin] = re[bin] * re[bin] + im[bin] * im[bin];
    }

    const base = frame * NUM_BINS;
    for (let mel = 0; mel < NUM_BINS; mel += 1) {
      let energy = 0;
      const from = offsets[mel];
      const to = offsets[mel + 1];
      for (let tap = from; tap < to; tap += 1) {
        energy += power[indices[tap]] * weights[tap];
      }
      data[base + mel] = Math.log(Math.max(energy, MEL_FLOOR));
    }
  }

  return { data, frames, nMels: NUM_BINS };
}
