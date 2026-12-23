import { describe, expect, test } from 'bun:test';
import { clampRange, formatPlayerTime } from '../src/audio/range-player.ts';
import { EtaEstimator, formatDuration } from '../src/app/transfer.ts';

describe('range player helpers', () => {
  test('formats player times to hundredths', () => {
    expect(formatPlayerTime(0)).toBe('0:00.00');
    expect(formatPlayerTime(65.4)).toBe('1:05.40');
    expect(formatPlayerTime(3725.07)).toBe('1:02:05.07');
    expect(formatPlayerTime(Number.NaN)).toBe('0:00.00');
  });

  test('keeps the selection inside the media and at least one frame long', () => {
    expect(clampRange(-3, 50, 10, 0.04)).toEqual({ start: 0, end: 10 });
    expect(clampRange(4, 2, 10, 0.5)).toEqual({ start: 4, end: 4.5 });
    expect(clampRange(9.9, 10, 10, 0.5)).toEqual({ start: 9.5, end: 10 });
    expect(clampRange(2, 6, 0, 0.04)).toEqual({ start: 0, end: 0 });
  });
});

describe('EtaEstimator', () => {
  test('waits for real progress, then predicts a steady job', () => {
    const eta = new EtaEstimator(0);
    // Two seconds of setup with no progress do not count against the pace.
    expect(eta.update(0, null, 2000).etaSeconds).toBeNull();
    expect(eta.update(0.1, 3, 3000).etaSeconds).toBeNull();
    // 10% per second from here on: 0.5 at 7 s leaves 5 s.
    const estimate = eta.update(0.5, 15, 7000);
    expect(estimate.etaSeconds).toBeCloseTo(5, 5);
    expect(estimate.speed).toBeCloseTo(3, 5);
    expect(estimate.elapsedSeconds).toBe(7);
  });

  test('eases toward a new estimate instead of jumping', () => {
    const eta = new EtaEstimator(0);
    eta.update(0.1, null, 0);
    expect(eta.update(0.2, null, 1000).etaSeconds).toBeCloseTo(8, 5);
    // The pace halves: the raw estimate is 30 s; shown 30% of the way from 8 s minus 1 s of countdown.
    const next = eta.update(0.25, null, 2000).etaSeconds!;
    expect(next).toBeGreaterThan(7);
    expect(next).toBeLessThan(30);
  });

  test('reports done at 100%', () => {
    const eta = new EtaEstimator(0);
    eta.update(0.5, null, 0);
    expect(eta.update(1, null, 1000).etaSeconds).toBe(0);
  });

  test('formats durations', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(42.4)).toBe('0:42');
    expect(formatDuration(3725)).toBe('1:02:05');
  });
});
