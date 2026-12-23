import { describe, expect, test } from 'bun:test';
import {
  DENOISE_DELAY,
  DENOISE_HOP,
  declipFrame,
  declipRange,
  denoiseChunk,
  findClipping,
  joinChunks,
  planDenoiseChunks,
} from '../src/audio/speech-repair.ts';

const RATE = 16_000;

/** A voice-like test signal: a few harmonics with a slow amplitude swell. */
function tone(seconds: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < out.length; i += 1) {
    const t = i / RATE;
    const swell = 0.6 + 0.4 * Math.sin(2 * Math.PI * 1.3 * t);
    out[i] = swell * (0.6 * Math.sin(2 * Math.PI * 180 * t) + 0.3 * Math.sin(2 * Math.PI * 360 * t + 1) + 0.1 * Math.sin(2 * Math.PI * 540 * t + 2));
  }
  return out;
}

function clip(samples: Float32Array, level: number): Float32Array {
  return samples.map((value) => Math.max(-level, Math.min(level, value)));
}

function sdr(reference: Float32Array, estimate: Float32Array): number {
  let signal = 0;
  let error = 0;
  for (let i = 0; i < reference.length; i += 1) {
    signal += reference[i] ** 2;
    error += (reference[i] - estimate[i]) ** 2;
  }
  return 10 * Math.log10(signal / error);
}

describe('findClipping', () => {
  test('counts plateaus at the peaks, not single peak samples', () => {
    expect(findClipping(new Float32Array([0, 0.5, 1, 0.5, 0, -0.5, -1, -0.5])).count).toBe(0);
    expect(findClipping(new Float32Array([0, 1, 1, 1, 0, -1, -1, 0])).count).toBe(5);
  });

  test('finds the clipping of a clipped signal', () => {
    const clipped = clip(tone(1), 0.5);
    const levels = findClipping(clipped);
    expect(levels.high).toBeCloseTo(0.495, 3);
    expect(levels.low).toBeCloseTo(-0.495, 3);
    expect(levels.count / clipped.length).toBeGreaterThan(0.1);
  });
});

describe('declipRange', () => {
  const clean = tone(1);
  const clipped = clip(clean, 0.5);
  const levels = findClipping(clipped);
  const frame = declipFrame(RATE);
  const whole = declipRange(clipped, 0, clipped.length, 0, clipped.length, levels, { frame });

  test('restores clipped peaks', () => {
    expect(sdr(clean, whole) - sdr(clean, clipped)).toBeGreaterThan(10);
  });

  test('keeps unclipped samples and pushes clipped ones past the clip level', () => {
    for (let i = 0; i < clipped.length; i += 1) {
      if (clipped[i] >= levels.high) expect(whole[i]).toBeGreaterThanOrEqual(clipped[i] - 1e-6);
      else if (clipped[i] <= levels.low) expect(whole[i]).toBeLessThanOrEqual(clipped[i] + 1e-6);
      else expect(Math.abs(whole[i] - clipped[i])).toBeLessThan(1e-5);
    }
  });

  test('ranges decoded apart match a whole pass', () => {
    const middle = 7_777;
    const first = declipRange(clipped.slice(0, middle + frame), 0, clipped.length, 0, middle, levels, { frame });
    const second = declipRange(clipped.slice(middle - frame), middle - frame, clipped.length, middle, clipped.length, levels, { frame });
    expect(Array.from(first)).toEqual(Array.from(whole.subarray(0, middle)));
    expect(Array.from(second)).toEqual(Array.from(whole.subarray(middle)));
  });
});

describe('denoise chunks', () => {
  test('cover the signal with crossfades that sum to one', async () => {
    const length = 200_000;
    const input = Float32Array.from({ length }, (_, i) => Math.sin(i / 37));
    const plans = planDenoiseChunks(length, 4, 20_000, 9_600, 2_400);
    expect(plans.length).toBe(4);
    for (const plan of plans) expect(plan.inputStart % DENOISE_HOP).toBe(0);
    // A stand-in model that returns its input DENOISE_DELAY samples late.
    const outputs = await Promise.all(plans.map((plan) => {
      const history = new Float32Array(DENOISE_DELAY + DENOISE_HOP);
      return denoiseChunk(input.slice(plan.inputStart, plan.inputEnd), plan, (frame) => {
        history.copyWithin(0, DENOISE_HOP);
        history.set(frame, DENOISE_DELAY);
        return history.slice(0, DENOISE_HOP);
      });
    }));
    const joined = joinChunks(length, plans, outputs);
    let worst = 0;
    for (let i = 0; i < length; i += 1) worst = Math.max(worst, Math.abs(joined[i] - input[i]));
    expect(worst).toBeLessThan(1e-5);
  });

  test('short audio stays one chunk', () => {
    expect(planDenoiseChunks(30_000, 8, 192_000, 96_000, 2_400)).toHaveLength(1);
  });
});
