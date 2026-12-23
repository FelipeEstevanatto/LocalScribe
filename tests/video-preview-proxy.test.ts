import { expect, test } from 'bun:test';
import { remuxVideoPreview } from '../src/audio/mediabunny-engine.ts';
import { COMPATIBILITY_PREVIEW_MAX_BYTES, PREVIEW_AUDIO_BITRATE, compatibilityProxySettings, previewProxySection } from '../src/video/video-preview-proxy.ts';

test('the playhead selects the right proxy section even at trim and duration boundaries', () => {
  expect([-1, 19.999, 20, 41, 60, 62].map((time) => previewProxySection(60, time))).toEqual([0, 0, 1, 2, 2, 2]);
  expect(previewProxySection(61.25, 61.25)).toBe(3);
});

test('a two-hour widescreen compatibility proxy budgets its whole output and preserves aspect ratio', () => {
  const duration = 7157;
  const plan = compatibilityProxySettings({ width: 3840, height: 1640, duration });
  expect(plan.bitrate * duration / 8).toBeLessThan(COMPATIBILITY_PREVIEW_MAX_BYTES);
  expect(plan.width % 2).toBe(0);
  expect(plan.height % 2).toBe(0);
  expect(plan.width / plan.height).toBeCloseTo(3840 / 1640, 2);
  expect(plan.height).toBeLessThanOrEqual(360);
});

test('audio and video share the proxy budget on a movie-length source', () => {
  const duration = 2 * 60 * 60;
  const plan = compatibilityProxySettings({ width: 3840, height: 1640, duration }, PREVIEW_AUDIO_BITRATE);
  expect(plan.audioBitrate).toBeGreaterThan(0);
  expect(plan.audioBitrate).toBeLessThan(PREVIEW_AUDIO_BITRATE);
  expect((plan.bitrate + plan.audioBitrate) * duration / 8).toBeLessThan(COMPATIBILITY_PREVIEW_MAX_BYTES);
});

test('movie-sized inputs skip the compatibility path that buffers the remux', async () => {
  class Movie extends Blob {
    override get size(): number { return COMPATIBILITY_PREVIEW_MAX_BYTES * 10; }
    override slice(): Blob { throw new Error('The in-memory remux tried to read a large source.'); }
  }
  const signal = new AbortController().signal;
  expect(await remuxVideoPreview(new Movie(), signal)).toBeNull();
});
