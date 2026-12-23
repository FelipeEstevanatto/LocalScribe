import { describe, expect, test } from 'bun:test';
import type { MediaProbe } from '../src/audio/audio-ffmpeg.ts';
import { describePlan, minimumTargetMB, planCompression, scaledSize, type CompressChoice } from '../src/quick-tools/video-compressor.ts';
import { clampPan, zoomAround } from '../src/video/video-compare.ts';

const probe: MediaProbe = {
  duration: 180, hasVideo: true, hasAudio: true, videoCodec: 'h264', audioCodec: 'aac', width: 1920, height: 1080, fps: 30,
};
const fileBytes = 90_000_000; // 4 Mbps over 3 minutes
const base: CompressChoice = {
  format: 'mp4', codec: 'avc', targetMB: 0, quality: 80, resolution: -1, fps: 0, audioKbps: 0, range: { start: 0, end: 180 },
};
const plan = (choice: Partial<CompressChoice>, source = probe) => planCompression(fileBytes, source, { ...base, ...choice });

describe('compressor quality mode', () => {
  test('always aims below the source size', () => {
    for (const quality of [1, 10, 30, 55, 80, 95, 100]) {
      expect(plan({ quality }).expectedMB * 1_000_000).toBeLessThan(fileBytes);
    }
  });

  test('higher quality keeps more of the bitrate; the bottom of the scale is extreme', () => {
    const at = (quality: number) => plan({ quality }).expectedMB;
    expect(at(55)).toBeLessThan(at(80));
    expect(at(80)).toBeLessThan(at(95));
    expect(at(80) / 90).toBeGreaterThan(0.45);
    expect(at(80) / 90).toBeLessThan(0.65);
    expect(at(10) / 90).toBeLessThan(0.08);
  });

  test('better codecs, smaller pictures, fewer frames and less audio need fewer bits', () => {
    const avc = plan({});
    expect(plan({ codec: 'av1' }).videoBitrate).toBeLessThan(avc.videoBitrate);
    expect(plan({ codec: 'hevc' }).videoBitrate).toBeLessThan(avc.videoBitrate);
    expect(plan({ resolution: 720 }).videoBitrate).toBeLessThan(avc.videoBitrate);
    expect(plan({ fps: 15 }).videoBitrate).toBeLessThan(avc.videoBitrate);
    expect(plan({ audioKbps: -1 }).audio).toBeNull();
    expect(plan({ audioKbps: 32 }).audio).toEqual({ codec: 'aac', bitrate: 32_000, channels: 1 });
    // Quality mode keeps the source size and rate unless asked.
    expect([avc.width, avc.height, avc.fps]).toEqual([1920, 1080, 0]);
  });

  test('scales with the selected range', () => {
    expect(plan({ range: { start: 30, end: 120 } }).expectedMB / plan({}).expectedMB).toBeCloseTo(0.5, 5);
  });

  test('WebM and MKV use Opus audio', () => {
    expect(plan({ format: 'webm', codec: 'vp9' }).audio?.codec).toBe('opus');
    expect(plan({ format: 'mkv' }).audio?.codec).toBe('opus');
  });
});

describe('compressor size targets', () => {
  test('a roomy target keeps the source size and good audio', () => {
    // 50 MB for 3 min of 1080p is ~2 Mbps: H.264 is better off at 720p there.
    expect(plan({ targetMB: 50 }).height).toBe(720);
    const roomy = plan({ targetMB: 80 });
    expect(roomy.limit).toBe(true);
    expect([roomy.width, roomy.height]).toEqual([1920, 1080]);
    expect(roomy.audio?.bitrate).toBeGreaterThanOrEqual(96_000);
    // Video plus audio fill the budget less a 5% margin.
    const total = (roomy.videoBitrate + roomy.audio!.bitrate) * 180 / 8_000_000;
    expect(total).toBeCloseTo(80 * 0.95, 1);
  });

  test('a tight target lowers the picture, the frame rate and the audio', () => {
    const tight = plan({ targetMB: 1.5 });
    expect(Math.min(tight.width, tight.height)).toBeLessThan(480);
    expect(tight.audio).toEqual({ codec: 'aac', bitrate: 24_000, channels: 1 });
    expect(tight.fps).toBeGreaterThan(0);
    expect(tight.fps).toBeLessThan(30);
  });

  test('AV1 keeps a larger picture than H.264 for the same target', () => {
    const avc = plan({ targetMB: 8 });
    const av1 = plan({ targetMB: 8, codec: 'av1' });
    expect(av1.width * av1.height).toBeGreaterThanOrEqual(avc.width * avc.height);
  });

  test('a fixed resolution and frame rate are kept', () => {
    const fixed = plan({ targetMB: 8, resolution: 720, fps: 24 });
    expect([fixed.width, fixed.height, fixed.fps]).toEqual([1280, 720, 24]);
  });

  test('60 fps sources drop to 30 when the budget is tight', () => {
    expect(plan({ targetMB: 10 }, { ...probe, fps: 60 }).fps).toBe(30);
    expect(plan({ targetMB: 400 }, { ...probe, fps: 60 }).fps).toBe(0);
  });

  test('AAC rises to the native floor only when it costs little', () => {
    // Quality mode: always (the fast path is worth 64 kbps of audio).
    expect(plan({ quality: 30, aacFloorKbps: 96 }).audio?.bitrate).toBe(96_000);
    // A roomy target: yes. A tight one: keep the low rate (FFmpeg encodes it).
    expect(plan({ targetMB: 25, aacFloorKbps: 96 }).audio?.bitrate).toBe(96_000);
    expect(plan({ targetMB: 2, range: { start: 0, end: 60 }, aacFloorKbps: 96 }).audio?.bitrate).toBe(24_000);
    // Opus has no floor.
    expect(plan({ targetMB: 2, range: { start: 0, end: 60 }, format: 'webm', codec: 'vp9', aacFloorKbps: 96 }).audio?.codec).toBe('opus');
    // An explicit choice is kept.
    expect(plan({ audioKbps: 32, aacFloorKbps: 96 }).audio?.bitrate).toBe(32_000);
  });

  test('an impossible target explains the minimum', () => {
    expect(() => plan({ targetMB: 0.5 })).toThrow(/at least/);
    expect(minimumTargetMB(180, true)).toBeGreaterThan(0.5);
    expect(() => plan({ targetMB: 0.5, range: { start: 0, end: 5 } })).not.toThrow();
  });

  test('describes the plan', () => {
    expect(describePlan(plan({ targetMB: 2, codec: 'av1' }), 30)).toMatch(/^AV1 · \d+×\d+ · \d+ fps · \d+ kbps · AAC 24 kbps mono$/);
    expect(describePlan(plan({ audioKbps: -1 }), 30)).toMatch(/no audio$/);
  });

  test('scales to even sizes without upscaling', () => {
    expect(scaledSize(1920, 1080, 480)).toEqual({ width: 854, height: 480 });
    expect(scaledSize(1080, 1920, 144)).toEqual({ width: 144, height: 256 });
    expect(scaledSize(640, 360, 1080)).toEqual({ width: 640, height: 360 });
  });
});

describe('comparison zoom', () => {
  test('keeps a zoomed picture covering its frame', () => {
    expect(clampPan(500, -500, 2, 400, 200)).toEqual({ x: 200, y: -100 });
    expect(clampPan(30, 40, 1, 400, 200)).toEqual({ x: 0, y: 0 });
  });

  test('zooms around the pointer', () => {
    const point = { x: 100, y: -50 };
    const pan = zoomAround({ x: 0, y: 0 }, 1, 2, point);
    expect(pan).toEqual({ x: -100, y: 50 });
    expect((point.x - pan.x) / 2).toBe(point.x);
  });
});
