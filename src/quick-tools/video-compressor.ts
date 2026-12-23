/**
 * Video compressor: plans the output (codec, size, frame rate, video and
 * audio bitrate) for a quality level or a size target, then encodes it with
 * a Mediabunny conversion (WebCodecs). The plan is pure so it can be tested;
 * the caller falls back to the editor export or FFmpeg when this browser
 * cannot encode the plan.
 */
import type { MediaProbe } from '../audio/audio-ffmpeg.ts';

export type CompressFormat = 'mp4' | 'webm' | 'mkv' | 'mov';
export type CompressCodec = 'avc' | 'hevc' | 'vp9' | 'av1';
export type CompressAudioCodec = 'aac' | 'opus';

export const COMPRESS_FORMATS: Record<CompressFormat, { label: string; mime: string; codecs: CompressCodec[]; audio: CompressAudioCodec }> = {
  mp4: { label: 'MP4', mime: 'video/mp4', codecs: ['avc', 'hevc', 'vp9', 'av1'], audio: 'aac' },
  webm: { label: 'WebM', mime: 'video/webm', codecs: ['vp9', 'av1'], audio: 'opus' },
  mkv: { label: 'MKV', mime: 'video/x-matroska', codecs: ['avc', 'hevc', 'vp9', 'av1'], audio: 'opus' },
  mov: { label: 'MOV', mime: 'video/quicktime', codecs: ['avc', 'hevc'], audio: 'aac' },
};

export const COMPRESS_CODECS: Record<CompressCodec, { label: string; /** Bits needed relative to H.264 for the same quality. */ efficiency: number }> = {
  avc: { label: 'H.264', efficiency: 1 },
  hevc: { label: 'H.265 (HEVC)', efficiency: 0.7 },
  vp9: { label: 'VP9', efficiency: 0.72 },
  av1: { label: 'AV1', efficiency: 0.55 },
};

/** The most compatible codec for a format, used for "Auto". */
export function defaultCodec(format: CompressFormat): CompressCodec {
  return format === 'webm' ? 'vp9' : 'avc';
}

export interface CompressChoice {
  format: CompressFormat;
  codec: CompressCodec;
  /** Size target in MB; 0 for quality mode. */
  targetMB: number;
  /** 1-100, used in quality mode. */
  quality: number;
  /** Short edge in pixels; 0 keeps the source size, -1 chooses for the target. */
  resolution: number;
  /** Frames per second; 0 chooses (the source rate, lowered for tight targets). */
  fps: number;
  /** Audio bitrate in kbps; 0 chooses, -1 removes the audio. */
  audioKbps: number;
  range: { start: number; end: number };
  /**
   * Lowest AAC bitrate (kbps) this browser's own encoder accepts; Windows only
   * takes 96 and up. Lower AAC rates still work, through FFmpeg, so a plan
   * only rises to this when it costs little.
   */
  aacFloorKbps?: number;
  /** A converter keeps the quality (most of the source bitrate); a compressor trades it for size. */
  purpose?: 'compress' | 'convert';
}

export interface CompressPlan {
  format: CompressFormat;
  codec: CompressCodec;
  width: number;
  height: number;
  /** Output frame rate; 0 keeps the source's. */
  fps: number;
  videoBitrate: number;
  audio: { codec: CompressAudioCodec; bitrate: number; channels: number } | null;
  /** Expected size in MB. */
  expectedMB: number;
  /** True when `expectedMB` is a limit the file must fit. */
  limit: boolean;
}

/** Below this many bits per pixel and frame, H.264 turns to mush; better codecs need less. */
const MIN_BPP = 0.045;
const MIN_VIDEO_BITRATE = 24_000;
const CONTAINER_MARGIN = 0.95;
const SHORT_EDGES = [2160, 1440, 1080, 720, 540, 480, 360, 240, 144];
const AUDIO_STEPS = [24, 32, 48, 64, 96, 128];

function sourceEfficiency(codec: string | null): number {
  const name = (codec ?? '').toLowerCase();
  if (name.includes('av1') || name.includes('av01')) return COMPRESS_CODECS.av1.efficiency;
  if (name.includes('hevc') || name.includes('h265') || name.includes('hvc') || name.includes('hev')) return COMPRESS_CODECS.hevc.efficiency;
  if (name.includes('vp9') || name.includes('vp09')) return COMPRESS_CODECS.vp9.efficiency;
  return 1;
}

/** Even output size with the source's aspect ratio and `shortEdge` on its shorter side (never upscaled). */
export function scaledSize(width: number, height: number, shortEdge: number): { width: number; height: number } {
  const scale = shortEdge > 0 ? Math.min(1, shortEdge / Math.max(1, Math.min(width, height))) : 1;
  const even = (value: number) => Math.max(2, Math.round((value * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

function bitsPerPixel(bitrate: number, size: { width: number; height: number }, fps: number): number {
  return bitrate / Math.max(1, size.width * size.height * fps);
}

/** The smallest size target that can hold this range at all, in MB. */
export function minimumTargetMB(seconds: number, withAudio: boolean): number {
  return ((MIN_VIDEO_BITRATE + (withAudio ? AUDIO_STEPS[0] * 1000 : 0)) * seconds) / (8_000_000 * CONTAINER_MARGIN);
}

export function planCompression(fileBytes: number, probe: MediaProbe, choice: CompressChoice): CompressPlan {
  const seconds = Math.max(0.1, choice.range.end - choice.range.start);
  const sourceFps = probe.fps || 30;
  const efficiency = COMPRESS_CODECS[choice.codec].efficiency;
  const withAudio = probe.hasAudio && choice.audioKbps !== -1;
  const audioCodec = COMPRESS_FORMATS[choice.format].audio;
  const floor = audioCodec === 'aac' ? choice.aacFloorKbps ?? 0 : 0;
  const audioFor = (kbps: number) => ({ codec: audioCodec, bitrate: kbps * 1000, channels: kbps <= 48 ? 1 : 2 });

  if (!choice.targetMB) {
    // Quality mode: a share of the source's own video bitrate (about half
    // at 80%, a few percent at the bottom of the scale), adjusted for the
    // codec, a smaller picture and a lower frame rate, and never more than a
    // generous bits-per-pixel rate.
    const size = scaledSize(probe.width, probe.height, Math.max(0, choice.resolution));
    const fps = choice.fps > 0 ? Math.min(choice.fps, sourceFps) : 0;
    const outFps = fps || sourceFps;
    const sourceTotal = (fileBytes * 8) / Math.max(0.1, probe.duration);
    const sourceVideo = Math.max(150_000, sourceTotal - (probe.hasAudio ? 128_000 : 0));
    const pixelShare = Math.min(1, (size.width * size.height) / Math.max(1, probe.width * probe.height));
    const quality = Math.min(100, Math.max(1, choice.quality || 80)) / 100;
    const share = choice.purpose === 'convert' ? 0.3 + 0.7 * quality : 0.03 + 0.77 * quality * quality;
    const relative = efficiency / sourceEfficiency(probe.videoCodec);
    const ceiling = (0.003 + quality * quality * 0.27) * size.width * size.height * outFps * efficiency;
    const videoBitrate = Math.round(Math.max(MIN_VIDEO_BITRATE, Math.min(
      sourceVideo * share * pixelShare ** 0.75 * relative * (outFps / sourceFps) ** 0.6,
      ceiling,
    )));
    const chosen = choice.audioKbps > 0 ? choice.audioKbps : quality >= 0.7 ? 128 : quality >= 0.45 ? 96 : quality >= 0.25 ? 64 : 32;
    // Without a size limit, a few more audio bits are worth the fast path.
    const kbps = choice.audioKbps > 0 ? chosen : Math.max(chosen, floor);
    const audio = withAudio ? audioFor(kbps) : null;
    const expectedMB = ((videoBitrate + (audio?.bitrate ?? 0)) * seconds) / (8_000_000 * CONTAINER_MARGIN);
    return { format: choice.format, codec: choice.codec, ...size, fps, videoBitrate, audio, expectedMB, limit: false };
  }

  // Size target: the whole budget, less a container margin, shared between
  // audio and video. Audio takes about a tenth (mono when small), then the
  // largest picture and frame rate that keep enough bits per pixel.
  const budget = (choice.targetMB * 8_000_000 * CONTAINER_MARGIN) / seconds;
  let audio = null as CompressPlan['audio'];
  if (withAudio) {
    let kbps = choice.audioKbps > 0
      ? choice.audioKbps
      : [...AUDIO_STEPS].reverse().find((step) => step * 1000 <= budget * 0.1) ?? AUDIO_STEPS[0];
    if (choice.audioKbps <= 0 && kbps < floor && floor * 1000 <= budget * 0.2) kbps = floor;
    audio = audioFor(kbps);
  }
  const videoBitrate = Math.round(budget - (audio?.bitrate ?? 0));
  if (videoBitrate < MIN_VIDEO_BITRATE) {
    const minimum = minimumTargetMB(seconds, withAudio);
    throw new Error(`This size target is too small for ${seconds.toFixed(1)} s. Use at least ${Math.ceil(minimum * 10) / 10} MB, remove the audio, or shorten the range.`);
  }
  const shortSource = Math.min(probe.width, probe.height);
  const candidates = choice.resolution >= 0
    ? [choice.resolution]
    : [0, ...SHORT_EDGES.filter((edge) => edge < shortSource)];
  const minimumBpp = MIN_BPP * efficiency;
  let size = scaledSize(probe.width, probe.height, candidates[candidates.length - 1]);
  let fps = choice.fps > 0 ? Math.min(choice.fps, sourceFps) : 0;
  const rateOf = () => fps || sourceFps;
  // Above 30 fps, halve the rate first when the budget is tight.
  if (!choice.fps && sourceFps > 31 && bitsPerPixel(videoBitrate, scaledSize(probe.width, probe.height, choice.resolution > 0 ? choice.resolution : 0), sourceFps) < minimumBpp * 1.5) {
    fps = 30;
  }
  for (const edge of candidates) {
    const option = scaledSize(probe.width, probe.height, edge);
    if (bitsPerPixel(videoBitrate, option, rateOf()) >= minimumBpp) {
      size = option;
      break;
    }
  }
  // Still starved at the smallest picture: lower the frame rate too.
  if (!choice.fps) {
    for (const rate of [24, 15, 10]) {
      if (rate >= rateOf() || bitsPerPixel(videoBitrate, size, rateOf()) >= minimumBpp) continue;
      fps = rate;
    }
  }
  return { format: choice.format, codec: choice.codec, ...size, fps, videoBitrate, audio, expectedMB: choice.targetMB, limit: true };
}

/** "AV1 · 854×480 · 24 fps · 32 kbps mono" for the result note. */
export function describePlan(plan: CompressPlan, sourceFps: number): string {
  const parts = [COMPRESS_CODECS[plan.codec].label, `${plan.width}×${plan.height}`, `${Math.round(plan.fps || sourceFps)} fps`,
    `${Math.round(plan.videoBitrate / 1000)} kbps`];
  parts.push(plan.audio ? `${plan.audio.codec.toUpperCase()} ${Math.round(plan.audio.bitrate / 1000)} kbps${plan.audio.channels === 1 ? ' mono' : ''}` : 'no audio');
  return parts.join(' · ');
}

export interface CompressRun {
  signal?: AbortSignal;
  onProgress?: (progress: { ratio: number | null; time: number }) => void;
  disk?: FileSystemFileHandle;
}

let aacFloor: Promise<number> | null = null;

/** Lowest stereo AAC bitrate (kbps) the browser's own encoder takes; 0 when it takes any. */
export function nativeAacFloor(): Promise<number> {
  aacFloor ??= (async () => {
    if (typeof AudioEncoder === 'undefined') return 0;
    for (const kbps of [...AUDIO_STEPS, 160, 192]) {
      const config = { codec: 'mp4a.40.2', sampleRate: 48_000, numberOfChannels: kbps <= 48 ? 1 : 2, bitrate: kbps * 1000 };
      const { supported } = await AudioEncoder.isConfigSupported(config).catch(() => ({ supported: false }));
      if (supported) return kbps === AUDIO_STEPS[0] ? 0 : kbps;
    }
    return 0;
  })();
  return aacFloor;
}

/** Codecs this browser can encode at a given size, for the codec menu. */
export async function encodableCodecs(width: number, height: number): Promise<Set<CompressCodec>> {
  const { canEncodeVideo } = await import('mediabunny');
  const found = new Set<CompressCodec>();
  await Promise.all((Object.keys(COMPRESS_CODECS) as CompressCodec[]).map(async (codec) => {
    try {
      if (await canEncodeVideo(codec, { width, height, bitrate: 1_000_000 })) found.add(codec);
    } catch {
      /* not encodable here */
    }
  }));
  return found;
}

/**
 * Encode `plan` with WebCodecs. Returns null when this browser cannot encode
 * the planned codecs (the caller falls back).
 */
export async function compressInBrowser(file: File, plan: CompressPlan, range: { start: number; end: number }, run: CompressRun): Promise<Blob | null> {
  // Rotated sources (most phone videos) are fine: sizes are in display
  // orientation, and Mediabunny keeps the rotation as metadata.
  if (typeof VideoEncoder === 'undefined') return null;
  const mediabunny = await import('mediabunny');
  const { ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input, Output, StreamTarget, canEncodeAudio, canEncodeVideo } = mediabunny;
  if (!(await canEncodeVideo(plan.codec, { width: plan.width, height: plan.height, bitrate: plan.videoBitrate }).catch(() => false))) return null;
  if (plan.audio && plan.audio.codec === 'aac' && !(await canEncodeAudio('aac').catch(() => false))) {
    const { ensureAac } = await import('../audio/mediabunny-engine.ts');
    await ensureAac();
  }
  if (plan.audio && !(await canEncodeAudio(plan.audio.codec).catch(() => false))) return null;
  const format = plan.format === 'webm'
    ? new mediabunny.WebMOutputFormat()
    : plan.format === 'mkv'
      ? new mediabunny.MkvOutputFormat()
      : plan.format === 'mov'
        ? new mediabunny.MovOutputFormat({ fastStart: run.disk ? false : 'in-memory' })
        : new mediabunny.Mp4OutputFormat({ fastStart: run.disk ? false : 'in-memory' });
  const writable = run.disk ? await run.disk.createWritable() : null;
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const buffer = writable ? null : new BufferTarget();
  const target = writable ? new StreamTarget(writable, { chunked: true, chunkSize: 2 * 1024 * 1024 }) : buffer!;
  const output = new Output({ format, target });
  const length = Math.max(0, range.end - range.start);
  try {
    const conversion = await Conversion.init({
      input,
      output,
      trim: { start: range.start, end: range.end },
      video: {
        codec: plan.codec,
        bitrate: plan.videoBitrate,
        width: plan.width,
        height: plan.height,
        fit: 'contain',
        ...(plan.fps ? { frameRate: plan.fps } : {}),
        forceTranscode: true,
      },
      audio: plan.audio
        ? { codec: plan.audio.codec, bitrate: plan.audio.bitrate, numberOfChannels: plan.audio.channels, forceTranscode: true }
        : { discard: true },
    });
    if (!conversion.isValid) return null;
    // A dropped audio track would silently make a mute file: let the caller fall back.
    if (plan.audio && conversion.discardedTracks.some((entry) => entry.track.type === 'audio')) return null;
    conversion.onProgress = (ratio) => run.onProgress?.({ ratio, time: ratio * length });
    const stop = () => void conversion.cancel();
    run.signal?.addEventListener('abort', stop, { once: true });
    try {
      await conversion.execute();
    } finally {
      run.signal?.removeEventListener('abort', stop);
    }
    run.signal?.throwIfAborted();
    const bytes = run.disk ? await run.disk.getFile() : buffer!.buffer!;
    return new Blob([bytes], { type: COMPRESS_FORMATS[plan.format].mime });
  } finally {
    input.dispose();
    await writable?.abort().catch(() => undefined);
  }
}

/**
 * Size estimate from a short test encode: how much a given picture
 * compresses depends on its content (noise and motion cost far more), so a
 * sample from the middle of the range, encoded with the plan,
 * predicts quality mode much better than the bitrate alone. Six seconds:
 * shorter samples over-weight the first keyframe and the encoder's settling
 * (2 s: H.264 +10%, AV1 -16%; 6 s: +4% and -1%, about 2 to 3 s of work at
 * 1080p). Returns the
 * expected MB for the whole range, or null when the sample cannot be made.
 */
export async function measurePlan(file: File, plan: CompressPlan, range: { start: number; end: number }, signal?: AbortSignal, seconds = 6): Promise<number | null> {
  const length = range.end - range.start;
  if (length <= 0) return null;
  const sample = Math.min(seconds, length);
  const middle = range.start + (length - sample) / 2;
  // The audio is known exactly; only the picture is measured.
  const blob = await compressInBrowser(file, { ...plan, audio: null }, { start: middle, end: middle + sample }, { signal });
  if (!blob) return null;
  const videoBits = (blob.size * 8) / sample;
  return ((videoBits + (plan.audio?.bitrate ?? 0)) * length) / 8_000_000;
}
