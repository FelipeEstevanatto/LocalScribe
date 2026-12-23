import { describe, expect, test } from 'bun:test';
import { LTASS, correctionGains, demuffle, detectCutoff } from '../src/audio/speech-demuffle.ts';
import { buildFftPlan, fft } from '../src/asr/fft.ts';

const RATE = 48_000;

/** Noise shaped like speech: pink-ish, with a pause every half second. */
function speechLike(seconds: number, seed = 1): Float32Array {
  let state = seed;
  const random = () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x7fffffff - 0.5; };
  const out = new Float32Array(seconds * RATE);
  let b0 = 0; let b1 = 0; let b2 = 0;
  for (let i = 0; i < out.length; i += 1) {
    const white = random();
    b0 = 0.99765 * b0 + white * 0.099046;
    b1 = 0.963 * b1 + white * 0.2965164;
    b2 = 0.57 * b2 + white * 1.0526913;
    const talking = (i / RATE) % 0.5 < 0.4 ? 1 : 0.01;
    out[i] = (b0 + b1 + b2 + white * 0.1848) * 0.1 * talking;
  }
  return out;
}

/** One-pole low-pass, run several times: a muffled microphone. */
function muffle(input: Float32Array, hz: number, passes = 4): Float32Array {
  const a = Math.exp((-2 * Math.PI * hz) / RATE);
  let out = input;
  for (let p = 0; p < passes; p += 1) {
    const next = new Float32Array(out.length);
    let y = 0;
    for (let i = 0; i < out.length; i += 1) { y = (1 - a) * out[i] + a * y; next[i] = y; }
    out = next;
  }
  return out;
}

/** Band-limited "speech": many sines below `hz`, louder at the bottom (like 8 kHz phone audio). */
function sinesBelow(seconds: number, hz: number): Float32Array {
  const out = new Float32Array(seconds * RATE);
  let state = 5;
  const random = () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x7fffffff; };
  for (let n = 0; n < 120; n += 1) {
    const f = 100 + random() * (hz - 150);
    const phase = random() * 2 * Math.PI;
    const amplitude = 0.02 * Math.sqrt(300 / f);
    for (let i = 0; i < out.length; i += 1) out[i] += amplitude * Math.sin(phase + (2 * Math.PI * f * i) / RATE);
  }
  return out;
}

/** Share of energy above `hz`. */
function highShare(input: Float32Array, hz: number): number {
  const size = 4096;
  const plan = buildFftPlan(size);
  let high = 0; let all = 0;
  for (let start = 0; start + size <= input.length; start += size) {
    const re = Float64Array.from(input.subarray(start, start + size));
    const im = new Float64Array(size);
    fft(re, im, plan);
    for (let k = 1; k < size / 2; k += 1) {
      const p = re[k] ** 2 + im[k] ** 2;
      all += p;
      if ((k * RATE) / size >= hz) high += p;
    }
  }
  return high / all;
}

describe('de-muffle', () => {
  test('brings back the highs of a muffled recording', () => {
    const clean = speechLike(3);
    const muffled = muffle(clean, 1500);
    const result = demuffle(muffled, RATE, { strength: 1 });
    expect(result.boost).toBeGreaterThan(6);
    expect(highShare(result.samples, 3000)).toBeGreaterThan(highShare(muffled, 3000) * 4);
    expect(result.samples.length).toBe(muffled.length);
  });

  test('leaves a balanced recording nearly alone at low strength', () => {
    const clean = speechLike(2, 7);
    const result = demuffle(clean, RATE, { strength: 0.2, rebuildHighs: false });
    let error = 0; let energy = 0;
    for (let i = 0; i < clean.length; i += 1) { error += (result.samples[i] - clean[i]) ** 2; energy += clean[i] ** 2; }
    expect(10 * Math.log10(energy / error)).toBeGreaterThan(6);
  });

  test('rebuilds the band above a hard cutoff', () => {
    const limited = sinesBelow(2, 4000);
    const result = demuffle(limited, RATE, { strength: 1 });
    expect(result.cutoff).toBeGreaterThan(3500);
    expect(result.cutoff).toBeLessThan(4600);
    expect(highShare(result.samples, 4500)).toBeGreaterThan(highShare(limited, 4500) * 50);
  });

  test('silence stays silence', () => {
    const result = demuffle(new Float32Array(RATE), RATE, { strength: 1 });
    expect(result.samples.every((v) => v === 0)).toBe(true);
  });

  test('gains are levelled in the middle, capped, and skip empty bands', () => {
    const flat = LTASS.map(([, ref]) => ref);
    expect(correctionGains(flat, 1).every((g) => Math.abs(g) < 1e-9)).toBe(true);
    const dull = LTASS.map(([hz, ref]) => (hz > 2000 ? ref - 30 : ref));
    const gains = correctionGains(dull, 1);
    expect(Math.max(...gains)).toBeLessThanOrEqual(12);
    expect(gains[LTASS.findIndex(([hz]) => hz === 8000)]).toBeGreaterThan(8);
    const empty = LTASS.map(([hz, ref]) => (hz > 2000 ? ref - 60 : ref));
    expect(correctionGains(empty, 1)[LTASS.findIndex(([hz]) => hz === 8000)]).toBe(0);
  });

  test('no cutoff for full-band audio', () => {
    const power = new Float64Array(1025).fill(1);
    expect(detectCutoff(power, RATE)).toBe(0);
  });
});
