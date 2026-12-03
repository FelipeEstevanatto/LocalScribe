import { describe, expect, test } from 'bun:test';
import type { MediaProbe } from '../src/audio-ffmpeg';
import { compressorTargetMB } from '../src/quick-video';
import { clampPan, zoomAround } from '../src/video-compare';

const probe: MediaProbe = {
  duration: 180, hasVideo: true, hasAudio: true, videoCodec: 'h264', audioCodec: 'aac', width: 1920, height: 1080, fps: 30,
};
const fileBytes = 90_000_000; // 4 Mbps over 3 minutes
const whole = { start: 0, end: 180 };

describe('compressor quality mode', () => {
  test('always aims below the source size', () => {
    for (const quality of [1, 40, 55, 80, 95, 100]) {
      const mb = compressorTargetMB(fileBytes, probe, { range: whole, quality, resolution: 0, audio: 'keep' });
      expect(mb * 1_000_000).toBeLessThan(fileBytes);
    }
  });

  test('higher quality keeps more of the bitrate', () => {
    const at = (quality: number) => compressorTargetMB(fileBytes, probe, { range: whole, quality, resolution: 0, audio: 'keep' });
    expect(at(55)).toBeLessThan(at(80));
    expect(at(80)).toBeLessThan(at(95));
    // Medium keeps a bit over half of a 4 Mbps source's video.
    expect(at(80) / 90).toBeGreaterThan(0.5);
    expect(at(80) / 90).toBeLessThan(0.7);
  });

  test('scales with the selected range and a smaller output', () => {
    const full = compressorTargetMB(fileBytes, probe, { range: whole, quality: 80, resolution: 0, audio: 'keep' });
    const half = compressorTargetMB(fileBytes, probe, { range: { start: 30, end: 120 }, quality: 80, resolution: 0, audio: 'keep' });
    expect(half / full).toBeCloseTo(0.5, 5);
    const smaller = compressorTargetMB(fileBytes, probe, { range: whole, quality: 80, resolution: 720, audio: 'keep' });
    expect(smaller).toBeLessThan(full);
    const muted = compressorTargetMB(fileBytes, probe, { range: whole, quality: 80, resolution: 0, audio: 'mute' });
    expect(muted).toBeLessThan(full);
  });

  test('a very high bitrate source is capped by the bits-per-pixel rate', () => {
    const heavy = compressorTargetMB(900_000_000, probe, { range: whole, quality: 80, resolution: 0, audio: 'keep' });
    // About 11 Mbps of video at 1080p30 and 80%, plus the soundtrack.
    expect(heavy).toBeLessThan(260);
  });
});

describe('comparison zoom', () => {
  test('keeps a zoomed picture covering its frame', () => {
    expect(clampPan(500, -500, 2, 400, 200)).toEqual({ x: 200, y: -100 });
    expect(clampPan(30, 40, 1, 400, 200)).toEqual({ x: 0, y: 0 });
  });

  test('zooms around the pointer', () => {
    // The point under the pointer stays put: (point - pan) / zoom is unchanged.
    const point = { x: 100, y: -50 };
    const pan = zoomAround({ x: 0, y: 0 }, 1, 2, point);
    expect(pan).toEqual({ x: -100, y: 50 });
    expect((point.x - pan.x) / 2).toBe(point.x);
  });
});
