/**
 * Quick tools: change-speed through WebCodecs. FFmpeg WASM re-encoded the
 * whole video at source size on the CPU (10 s of 4K did not finish in 300 s,
 * 5 min of 1080p took 199 s).
 *
 * The video is re-encoded by Mediabunny with the GPU encoder at a constant
 * output frame rate: each source frame is placed on the output grid after
 * dividing its time by the speed (frames are skipped for a speed-up and
 * repeated for slow motion), so the file plays at the chosen fps like
 * FFmpeg's output did. The
 * sound still goes through FFmpeg's atempo (pitch kept), which is audio-only
 * and quick, and FFmpeg muxes the two without re-encoding.
 */
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  CanvasSink,
  CanvasSource,
  Conversion,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
  type EncodedPacket,
  type InputVideoTrack,
} from 'mediabunny';
import {
  blendOverlay,
  blitI420,
  createYuvScaler,
  fillI420,
  i420Size,
  prepareOverlay,
  rawFrameDecoding,
  rgbToYuv,
  roundedMask,
  transcodeRawFrames,
  type PendingI420,
  type TileMask,
} from '../video/yuv-frames.ts';
import type { Layer } from './quick-canvas.ts';
import { gifHeader, yuvToRgbFor } from './gif-encoder.ts';
import type { GifReply, GifRequest } from './gif-worker.ts';
import { audioInputName, type AudioFfmpeg, type MediaProbe } from '../audio/audio-ffmpeg.ts';
import { fitVideo, seconds, tempoFilters, type QuickVideoRun, type VideoOptions } from './quick-video.ts';
import { retimeSlots } from '../video/video-merge-args.ts';

/**
 * FFmpeg output options that clear the colour tags of an H.264 stream and
 * leave out the MP4 colr box. The browser encoder writes its own tags (BT.709
 * or BT.601); for a source without tags, the output must have none either, so
 * each player shows it the way it shows the source.
 */
const UNTAG_VIDEO = [
  '-bsf:v', 'h264_metadata=colour_primaries=2:transfer_characteristics=2:matrix_coefficients=2:video_full_range_flag=0',
  '-color_primaries', 'unspecified', '-color_trc', 'unspecified', '-colorspace', 'unspecified',
];

/** True when the file itself has no colour tags (the decoder then guesses). */
async function hasNoColourTags(track: InputVideoTrack): Promise<boolean> {
  const colorSpace = await track.getColorSpace();
  return !colorSpace.matrix && !colorSpace.primaries && !colorSpace.transfer;
}

/** Same bits-per-pixel curve as the exporter's browser encodes. */
function bitrateFor(width: number, height: number, fps: number, quality: number): number {
  const bpp = 0.003 + (Math.min(100, Math.max(1, quality)) / 100) ** 2 * 0.27;
  return Math.max(250_000, Math.round(width * height * fps * bpp));
}

/** Downscale factor from which change-speed reads raw frames (see retimedVideo). */
const YUV_RETIME_MIN_SCALE = 2.5;

interface RetimeJob {
  width: number;
  height: number;
  sourceFrame: number;
  totalSlots: number;
  outputFps: number;
  options: VideoOptions;
  signal: AbortSignal | undefined;
  onProgress: (ratio: number) => void;
}

/**
 * Change-speed from raw I420 frames: decoded planes are copied and scaled as
 * they are (no canvas), so the output keeps the source's colour values at any
 * output size, and the encoder gets the source file's colour description.
 * Returns null when the decoder hands out a format this path does not read.
 */
async function retimedVideoYuv(track: InputVideoTrack, job: RetimeJob): Promise<Blob | null> {
  const { width, height, outputFps, totalSlots, options, signal } = job;
  const { start, end } = options.range;
  const sink = new VideoSampleSink(track, { hardwareAcceleration: await rawFrameDecoding(track) });
  const scaler = createYuvScaler(width, height);
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const source = new VideoSampleSource({
    codec: 'avc',
    bitrate: bitrateFor(width, height, outputFps, options.quality),
    keyFrameInterval: 2,
    hardwareAcceleration: 'prefer-hardware',
  });
  output.addVideoTrack(source, { frameRate: outputFps });
  const colorSpace = await track.getColorSpace();
  // Frames being scaled while earlier ones are encoded.
  const queue: { pending: PendingI420; first: number; last: number }[] = [];
  let started = false;
  let nextSlot = 0;
  const encodeNext = async (): Promise<void> => {
    const { pending, first, last } = queue.shift()!;
    const data = await pending.result;
    for (let slot = first; slot < last; slot += 1) {
      const frame = new VideoSample(data, {
        format: 'I420',
        codedWidth: width,
        codedHeight: height,
        timestamp: slot / outputFps,
        duration: 1 / outputFps,
        colorSpace,
      });
      try {
        await source.add(frame);
      } finally {
        frame.close();
      }
    }
    job.onProgress(Math.min(1, last / totalSlots));
  };
  try {
    for await (const sample of sink.samples(start, end)) {
      try {
        signal?.throwIfAborted();
        const time = Math.max(0, sample.timestamp - start);
        const [first, last] = retimeSlots(time, sample.duration || job.sourceFrame, options.speed, outputFps, nextSlot, totalSlots);
        if (first >= last) continue;
        const pending = await scaler.add(sample);
        if (!pending) {
          if (started) throw new Error(`Unsupported decoded frame format ${sample.format}.`);
          return null;
        }
        if (!started) {
          await output.start();
          started = true;
        }
        nextSlot = last;
        queue.push({ pending, first, last });
      } finally {
        sample.close();
      }
      if (queue.length > 8) await encodeNext();
    }
    while (queue.length) await encodeNext();
  } catch (error) {
    if (started) await output.cancel().catch(() => undefined);
    throw error;
  } finally {
    scaler.close();
  }
  if (!started) return null;
  await output.finalize();
  return target.buffer ? new Blob([target.buffer], { type: 'video/mp4' }) : null;
}

async function retimedVideo(
  file: Blob,
  probe: MediaProbe,
  options: VideoOptions,
  outputFps: number,
  signal: AbortSignal | undefined,
  onProgress: (ratio: number) => void,
): Promise<{ blob: Blob; untagged: boolean } | null> {
  const speed = options.speed;
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) return null;
    const { width, height } = fitVideo(probe, options.resolution);
    const sourceFrame = 1 / (probe.fps || 30);
    const totalSlots = Math.max(1, Math.round(((options.range.end - options.range.start) / speed) * outputFps));
    // Large downscales (4K to 720p) run faster from raw frames: 3.3 s to 2.7 s
    // for 10 s of 4K at 2x. Smaller ones measured 3 to 14% slower that way, so
    // they stay on the Conversion below.
    if (track.displayWidth >= width * YUV_RETIME_MIN_SCALE && (await track.getRotation()) === 0) {
      const blob = await retimedVideoYuv(track, { width, height, sourceFrame, totalSlots, outputFps, options, signal, onProgress });
      if (blob) return { blob, untagged: await hasNoColourTags(track) };
    }
    let nextSlot = 0;
    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
    const conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      audio: { discard: true },
      trim: { start: options.range.start, end: options.range.end },
      video: {
        codec: 'avc',
        width,
        height,
        fit: 'contain',
        bitrate: bitrateFor(width, height, outputFps, options.quality),
        forceTranscode: true,
        hardwareAcceleration: 'prefer-hardware',
        process: (sample) => {
          // Output slots k / fps covered by this frame once retimed. The
          // sample is already rebased to the trim start.
          const [first, last] = retimeSlots(sample.timestamp, sample.duration || sourceFrame, speed, outputFps, nextSlot, totalSlots);
          if (first >= last) return null;
          const frames = [];
          for (let slot = first; slot < last; slot += 1) {
            const frame = slot === first ? sample : sample.clone();
            frame.setTimestamp(slot / outputFps);
            frame.setDuration(1 / outputFps);
            frames.push(frame);
          }
          nextSlot = last;
          return frames;
        },
      },
    });
    if (!conversion.isValid) return null;
    conversion.onProgress = (progress) => onProgress(progress);
    const stop = (): void => void conversion.cancel();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      signal?.throwIfAborted();
      await conversion.execute();
      signal?.throwIfAborted();
    } finally {
      signal?.removeEventListener('abort', stop);
    }
    if (!target.buffer) return null;
    // Frames go to the encoder as decoded (no canvas) when the size is kept,
    // so an untagged source keeps its values and only the tags need clearing.
    const sameSize = width === track.displayWidth && height === track.displayHeight;
    return { blob: new Blob([target.buffer], { type: 'video/mp4' }), untagged: sameSize && await hasNoColourTags(track) };
  } finally {
    input.dispose();
  }
}

/**
 * Change the speed with the browser encoder. Returns null when this browser or
 * file cannot take the path (the caller then uses FFmpeg).
 */
export async function changeSpeedInBrowser(
  ffmpeg: AudioFfmpeg,
  file: File,
  probe: MediaProbe,
  options: VideoOptions,
  run: QuickVideoRun,
): Promise<Blob | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') return null;
  const speed = options.speed;
  if (!Number.isFinite(speed) || speed < 0.1 || speed > 16) return null;
  const { start, end } = options.range;
  const span = end - start;
  const outputDuration = span / speed;
  const outputFps = options.fps || Math.min(60, Math.max(1, Math.round(probe.fps || 30)));
  const withAudio = probe.hasAudio && options.audio !== 'mute';
  const report = (ratio: number): void => run.onProgress?.({ ratio, time: ratio * outputDuration });
  const retimed = await retimedVideo(file, probe, options, outputFps, run.signal,
    (ratio) => report((withAudio ? 0.85 : 1) * ratio));
  if (!retimed) return null;
  const video = retimed.blob;
  const untag = retimed.untagged ? UNTAG_VIDEO : [];
  if (!withAudio) {
    if (!retimed.untagged) return video;
    return ffmpeg.run(video, ['-i', audioInputName(0), '-map', '0:v:0', '-c', 'copy', ...untag, '-movflags', '+faststart', 'video.mp4'],
      'video.mp4', 'video/mp4', { ...run, duration: outputDuration, onProgress: undefined });
  }
  const full = start === 0 && Math.abs(end - probe.duration) <= 0.005;
  const seek = [...(start > 0 ? ['-ss', seconds(start)] : []), ...(!full ? ['-t', seconds(span)] : [])];
  const audio = await ffmpeg.run(file, [...seek, '-i', 'input.media', '-map', '0:a:0', '-vn',
    '-af', ['asetpts=PTS-STARTPTS', ...tempoFilters(speed)].join(','), '-c:a', 'aac', '-b:a', '128k', 'audio.m4a'],
  'audio.m4a', 'audio/mp4', { ...run, duration: outputDuration, onProgress: undefined });
  run.signal?.throwIfAborted();
  report(0.95);
  return ffmpeg.run([video, audio], ['-i', audioInputName(0), '-i', audioInputName(1), '-map', '0:v:0', '-map', '1:a:0',
    '-c', 'copy', ...untag, '-shortest', '-movflags', '+faststart', 'video.mp4'],
  'video.mp4', 'video/mp4', { ...run, duration: outputDuration, onProgress: undefined });
}

/** Frames held per block while reversing: about 256 MB of RGBA at output size. */
export function reverseBlockFrames(width: number, height: number): number {
  return Math.max(4, Math.min(120, Math.floor(256_000_000 / (width * height * 4))));
}

interface ReverseJob {
  track: InputVideoTrack;
  width: number;
  height: number;
  fps: number;
  total: number;
  start: number;
  end: number;
  speed: number;
  quality: number;
  run: QuickVideoRun;
  /** Share of the progress bar the video takes (the sound takes the rest). */
  share: number;
  /** The source file's colour description (not the decoder's guess). */
  colorSpace: VideoColorSpaceInit;
}

/**
 * Source times for forward output frames [first, last): frame j shows source
 * time start + j * speed / fps. The small offset keeps a time that lands on a
 * frame boundary on that frame.
 */
function reverseTimes(job: ReverseJob, first: number, last: number): number[] {
  const times: number[] = [];
  for (let j = first; j < last; j += 1) times.push(Math.min(job.end - 1e-4, job.start + (j * job.speed) / job.fps + 1e-4));
  return times;
}

/**
 * Reverse from raw I420 frames: decoded planes are copied and scaled as they
 * are, and the encoder gets the source file's colour description. Returns null
 * when the decoder hands out a format this path does not read.
 *
 * Scaling runs in workers, and each block is encoded while the next one is
 * decoded, so two blocks are held at a time.
 */
async function reverseFramesYuv(job: ReverseJob): Promise<Blob | null> {
  const { width, height, fps, total, run } = job;
  const sink = new VideoSampleSink(job.track, { hardwareAcceleration: await rawFrameDecoding(job.track) });
  const scaler = createYuvScaler(width, height);
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const source = new VideoSampleSource({
    codec: 'avc',
    bitrate: bitrateFor(width, height, fps, job.quality),
    keyFrameInterval: 2,
    hardwareAcceleration: 'prefer-hardware',
  });
  output.addVideoTrack(source, { frameRate: fps });
  const block = Math.max(4, Math.min(120, Math.floor(128_000_000 / i420Size(width, height))));
  const colorSpace = job.colorSpace;
  let started = false;
  let written = 0;
  const encode = async (frames: (PendingI420 | null)[]): Promise<void> => {
    for (let index = frames.length - 1; index >= 0; index -= 1) {
      run.signal?.throwIfAborted();
      const pending = frames[index] ?? frames.find(Boolean);
      if (!pending) throw new Error('The video could not be decoded.');
      const data = await pending.result;
      const frame = new VideoSample(data, {
        format: 'I420',
        codedWidth: width,
        codedHeight: height,
        timestamp: written / fps,
        duration: 1 / fps,
        colorSpace,
      });
      try {
        await source.add(frame);
      } finally {
        frame.close();
      }
      written += 1;
    }
    run.onProgress?.({ ratio: job.share * (written / total), time: written / fps });
  };
  let encoding: Promise<void> = Promise.resolve();
  try {
    for (let last = total; last > 0;) {
      run.signal?.throwIfAborted();
      const first = Math.max(0, last - block);
      const frames: (PendingI420 | null)[] = [];
      for await (const sample of sink.samplesAtTimestamps(reverseTimes(job, first, last))) {
        if (!sample) {
          frames.push(null);
          continue;
        }
        try {
          const pending = await scaler.add(sample);
          if (!pending) {
            if (started) throw new Error(`Unsupported decoded frame format ${sample.format}.`);
            await output.cancel().catch(() => undefined);
            return null;
          }
          frames.push(pending);
        } finally {
          sample.close();
        }
      }
      if (!started) {
        await output.start();
        started = true;
      }
      await encoding;
      encoding = encode(frames);
      // Keep a failed block from going unnoticed while the next one decodes.
      encoding.catch(() => undefined);
      last = first;
    }
    await encoding;
  } finally {
    scaler.close();
  }
  await output.finalize();
  return target.buffer ? new Blob([target.buffer], { type: 'video/mp4' }) : null;
}

/** Reverse through a canvas (rotated sources, formats the YUV path does not read). */
async function reverseFramesCanvas(job: ReverseJob): Promise<Blob | null> {
  const { width, height, fps, total, run } = job;
  const sink = new CanvasSink(job.track, { width, height, fit: 'contain' });
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) return null;
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const source = new CanvasSource(canvas, {
    codec: 'avc',
    bitrate: bitrateFor(width, height, fps, job.quality),
    keyFrameInterval: 2,
    hardwareAcceleration: 'prefer-hardware',
  });
  output.addVideoTrack(source, { frameRate: fps });
  await output.start();
  const block = reverseBlockFrames(width, height);
  let written = 0;
  for (let last = total; last > 0;) {
    run.signal?.throwIfAborted();
    const first = Math.max(0, last - block);
    const frames: (ImageBitmap | null)[] = [];
    for await (const wrapped of sink.canvasesAtTimestamps(reverseTimes(job, first, last))) {
      frames.push(wrapped ? await createImageBitmap(wrapped.canvas) : null);
    }
    for (let index = frames.length - 1; index >= 0; index -= 1) {
      const frame = frames[index] ?? frames.find(Boolean) ?? null;
      context.fillStyle = '#000';
      context.fillRect(0, 0, width, height);
      if (frame) context.drawImage(frame, 0, 0, width, height);
      await source.add(written / fps, 1 / fps);
      written += 1;
    }
    for (const frame of frames) frame?.close();
    run.onProgress?.({ ratio: job.share * (written / total), time: written / fps });
    last = first;
  }
  await output.finalize();
  return target.buffer ? new Blob([target.buffer], { type: 'video/mp4' }) : null;
}

/**
 * Reverse with the browser decoder and encoder. The source is decoded in
 * blocks from the end (frames kept at output size), each block is written in
 * reverse order, and the sound (original or reversed, with the speed) comes
 * from FFmpeg's audio-only filters. FFmpeg WASM reversed and concatenated
 * re-encoded blocks on the CPU, which did not finish 5 minutes in 300 s.
 * Returns null when the browser or file cannot take this path.
 */
export async function reverseInBrowser(
  ffmpeg: AudioFfmpeg,
  file: File,
  probe: MediaProbe,
  options: VideoOptions,
  run: QuickVideoRun,
): Promise<Blob | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  const speed = options.speed;
  if (!Number.isFinite(speed) || speed < 0.1 || speed > 16) return null;
  const { start, end } = options.range;
  const span = end - start;
  const outputDuration = span / speed;
  const fps = options.fps || Math.min(30, probe.fps || 30);
  const total = Math.max(1, Math.ceil(outputDuration * fps - 1e-7));
  const withAudio = probe.hasAudio && options.audio !== 'mute';
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  let video: Blob | null = null;
  // The encoder writes its own colour tags (BT.601 for these frames); an
  // untagged source must give an untagged output, so the mux clears them.
  let keepUntagged = false;
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) return null;
    const { width, height } = fitVideo(probe, options.resolution);
    // What the file itself says about its colours. The decoder reports its own
    // guess (BT.709 for HD) when the file says nothing.
    const colorSpace = await track.getColorSpace();
    const untagged = await hasNoColourTags(track);
    const job: ReverseJob = {
      track, width, height, fps, total, start, end, speed, quality: options.quality, run,
      share: withAudio ? 0.9 : 1, colorSpace,
    };
    // A file without colour tags is shown with BT.709 by browsers (and mpv,
    // VLC) but BT.601 by FFmpeg-based tools. Drawing it through a canvas would
    // bake the browser's choice into the output; copying the YUV planes keeps
    // the source's values and leaves the output untagged too, so every player
    // shows it as it shows the source. Tagged files take the same path: it is
    // faster than the canvas (10 s of 1080p: 2.8 s to 2.5 s, of 4K: 4.8 s to 3.8 s) and skips a
    // YUV to RGB round trip. Rotated files and other formats use the canvas.
    if ((await track.getRotation()) === 0) {
      video = await reverseFramesYuv(job);
      keepUntagged = Boolean(video) && untagged;
    }
    video ??= await reverseFramesCanvas(job);
  } finally {
    input.dispose();
  }
  if (!video) return null;
  const untagVideo = keepUntagged ? UNTAG_VIDEO : [];
  if (!withAudio) {
    if (!keepUntagged) return video;
    return ffmpeg.run(video, ['-i', audioInputName(0), '-map', '0:v:0', '-c', 'copy', ...untagVideo, '-movflags', '+faststart', 'reverse.mp4'],
      'reverse.mp4', 'video/mp4', { ...run, duration: outputDuration, onProgress: undefined });
  }
  const full = start === 0 && Math.abs(end - probe.duration) <= 0.005;
  const seek = [...(start > 0 ? ['-ss', seconds(start)] : []), ...(!full ? ['-t', seconds(span)] : [])];
  const filters = ['asetpts=PTS-STARTPTS', ...(options.audio === 'reverse' ? ['areverse'] : []), ...tempoFilters(speed)];
  const audio = await ffmpeg.run(file, [...seek, '-i', 'input.media', '-map', '0:a:0', '-vn', '-af', filters.join(','),
    '-c:a', 'aac', '-b:a', '128k', 'audio.m4a'], 'audio.m4a', 'audio/mp4', { ...run, duration: outputDuration, onProgress: undefined });
  run.signal?.throwIfAborted();
  return ffmpeg.run([video, audio], ['-i', audioInputName(0), '-i', audioInputName(1), '-map', '0:v:0', '-map', '1:a:0',
    '-c', 'copy', ...untagVideo, '-shortest', '-movflags', '+faststart', 'reverse.mp4'],
  'reverse.mp4', 'video/mp4', { ...run, duration: outputDuration, onProgress: undefined });
}

/**
 * Put a browser-encoded video and another file's sound into one MP4 by
 * copying packets, without FFmpeg (its WASM core took 1 to 1.5 s to load on a
 * first run). The sound stops at the video's end, like FFmpeg's -shortest.
 * Null when the sound's codec cannot go into an MP4 as it is.
 */
/**
 * Packets from `offset` on, moved back by `offset`: for the sound of a part of
 * a file. Packet-accurate (about 20 ms for AAC); a packet that starts just
 * before the offset is kept with a small negative time, which players skip
 * like encoder priming.
 */
async function* shiftPackets(sink: EncodedPacketSink, offset: number): AsyncGenerator<EncodedPacket, void, unknown> {
  const first = offset > 0 ? await sink.getPacket(offset) : null;
  for await (const packet of sink.packets(first ?? undefined)) {
    if (packet.timestamp + packet.duration <= offset) continue;
    yield offset ? packet.clone({ timestamp: packet.timestamp - offset }) : packet;
  }
}

async function muxWithSound(video: Blob, sound: Blob, signal?: AbortSignal, offset = 0): Promise<Blob | null> {
  const videoInput = new Input({ source: new BlobSource(video), formats: ALL_FORMATS });
  const soundInput = new Input({ source: new BlobSource(sound), formats: ALL_FORMATS });
  try {
    const videoTrack = await videoInput.getPrimaryVideoTrack();
    const soundTrack = await soundInput.getPrimaryAudioTrack();
    const format = new Mp4OutputFormat({ fastStart: 'in-memory' });
    const videoCodec = await videoTrack?.getCodec();
    const soundCodec = await soundTrack?.getCodec();
    if (!videoTrack || !soundTrack || !videoCodec || !soundCodec || !format.getSupportedAudioCodecs().includes(soundCodec)) return null;
    const end = await videoTrack.computeDuration();
    const target = new BufferTarget();
    const output = new Output({ format, target });
    const videoSource = new EncodedVideoPacketSource(videoCodec);
    const soundSource = new EncodedAudioPacketSource(soundCodec);
    output.addVideoTrack(videoSource, { rotation: await videoTrack.getRotation() });
    output.addAudioTrack(soundSource);
    await output.start();
    const videoConfig = await videoTrack.getDecoderConfig();
    const soundConfig = await soundTrack.getDecoderConfig();
    const videoPackets = new EncodedPacketSink(videoTrack).packets();
    const soundPackets = shiftPackets(new EncodedPacketSink(soundTrack), offset);
    let nextVideo = await videoPackets.next();
    let nextSound = await soundPackets.next();
    let firstVideo = true;
    let firstSound = true;
    // Interleaved by time so the muxer can write as it goes.
    while (!nextVideo.done || !nextSound.done) {
      signal?.throwIfAborted();
      // Source times are kept, including a negative start (encoder priming
      // that players skip), so the sound stays in sync with the picture.
      const soundTime = nextSound.done ? Infinity : nextSound.value.timestamp;
      if (!nextSound.done && soundTime >= end - 1e-6) {
        nextSound = { done: true, value: undefined };
        continue;
      }
      if (!nextVideo.done && (nextSound.done || nextVideo.value.timestamp <= soundTime)) {
        await videoSource.add(nextVideo.value, firstVideo ? { decoderConfig: videoConfig ?? undefined } : undefined);
        firstVideo = false;
        nextVideo = await videoPackets.next();
      } else if (!nextSound.done) {
        await soundSource.add(nextSound.value, firstSound ? { decoderConfig: soundConfig ?? undefined } : undefined);
        firstSound = false;
        nextSound = await soundPackets.next();
      }
    }
    await videoPackets.return(undefined);
    await soundPackets.return(undefined);
    await output.finalize();
    return target.buffer ? new Blob([target.buffer], { type: 'video/mp4' }) : null;
  } finally {
    videoInput.dispose();
    soundInput.dispose();
  }
}

/** Audio codecs an MP4 can carry as they are (copied instead of re-encoded). */
const MP4_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac', 'alac', 'ac3', 'eac3']);

/**
 * Watermark with the browser decoder and encoder. The overlay is converted to
 * YUV once and blended into the decoded frames, so every pixel outside it keeps
 * the source's value (and an untagged source stays untagged). The sound is
 * copied. FFmpeg WASM re-encoded on the CPU: 13 s for 10 s of 1080p, and 4K
 * did not finish in 300 s. Returns null when this browser or file cannot take
 * the path (rotated sources, formats the YUV path does not read).
 */
export async function watermarkInBrowser(
  ffmpeg: AudioFfmpeg,
  file: File,
  probe: MediaProbe,
  options: VideoOptions,
  run: QuickVideoRun,
): Promise<Blob | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  if (!options.overlay) return null;
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  let video: Blob | null = null;
  let untagged = false;
  let duration = probe.duration;
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode()) || (await track.getRotation()) !== 0) return null;
    const width = track.displayWidth & ~1;
    const height = track.displayHeight & ~1;
    if (width < 2 || height < 2) return null;
    // The overlay is drawn at the preview's size: put it on the frame grid.
    const bitmap = await createImageBitmap(options.overlay);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const colorSpace = await track.getColorSpace();
    const overlay = prepareOverlay(context.getImageData(0, 0, width, height).data, width, height, colorSpace);
    untagged = await hasNoColourTags(track);
    // The selected part only; frames come out starting at 0.
    const total = await track.computeDuration();
    const start = Math.max(0, Math.min(options.range.start, total));
    const end = Math.min(total, options.range.end || total);
    duration = end - start;
    const withAudio = probe.hasAudio && options.audio !== 'mute';
    video = await transcodeRawFrames(track, {
      start,
      end,
      width,
      height,
      bitrate: bitrateFor(width, height, probe.fps || 30, options.quality),
      signal: run.signal,
      onProgress: (ratio) => run.onProgress?.({ ratio: (withAudio || untagged ? 0.95 : 1) * ratio, time: ratio * duration }),
      edit: overlay ? (frame) => blendOverlay(frame, width, height, overlay) : undefined,
    });
  } finally {
    input.dispose();
  }
  if (!video) return null;
  run.signal?.throwIfAborted();
  const withAudio = probe.hasAudio && options.audio !== 'mute';
  if (!withAudio && !untagged) return video;
  if (withAudio && !untagged) {
    const muxed = await muxWithSound(video, file, run.signal, options.range.start);
    if (muxed) return muxed;
  }
  const untag = untagged ? UNTAG_VIDEO : [];
  const audio = withAudio
    ? ['-map', '1:a:0', '-c:a', MP4_AUDIO.has(probe.audioCodec ?? '') ? 'copy' : 'aac', ...(MP4_AUDIO.has(probe.audioCodec ?? '') ? [] : ['-b:a', '192k'])]
    : [];
  const inputs = withAudio ? [video, file] : [video];
  // The sound input starts where the selected part does.
  const sources = inputs.flatMap((_, index) => [...(index === 1 && options.range.start > 0 ? ['-ss', String(options.range.start)] : []), '-i', audioInputName(index)]);
  return ffmpeg.run(inputs, [...sources, '-map', '0:v:0', '-c:v', 'copy', ...untag, ...audio, '-shortest', '-movflags', '+faststart', 'watermark.mp4'],
    'watermark.mp4', 'video/mp4', { ...run, duration, onProgress: undefined });
}

/**
 * Rotate and mirror (and trim to the selected part) with a Mediabunny
 * conversion. A vertical mirror is a horizontal one plus a half turn. The
 * frames are re-encoded, so the cut is exact; the orientation may still be
 * written as metadata, which every player honours.
 */
export async function rotateInBrowser(file: File, probe: MediaProbe, options: VideoOptions, run: QuickVideoRun): Promise<Blob | null> {
  if (typeof VideoEncoder === 'undefined') return null;
  const angle = ((options.rotation + (options.flipY ? 180 : 0)) % 360 + 360) % 360 as 0 | 90 | 180 | 270;
  const flip = options.flipX !== options.flipY;
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const length = Math.max(0, options.range.end - options.range.start);
  try {
    const turned = angle === 90 || angle === 270;
    const width = turned ? probe.height : probe.width;
    const height = turned ? probe.width : probe.height;
    const conversion = await Conversion.init({
      input,
      output,
      trim: { start: options.range.start, end: options.range.end },
      video: {
        codec: 'avc',
        rotate: angle,
        flip,
        forceTranscode: true,
        bitrate: bitrateFor(width & ~1, height & ~1, probe.fps || 30, options.quality),
      },
      audio: options.audio === 'mute' ? { discard: true } : { codec: 'aac', bitrate: 192_000 },
    });
    if (!conversion.isValid) return null;
    if (options.audio !== 'mute' && probe.hasAudio && conversion.discardedTracks.some((entry) => entry.track.type === 'audio')) return null;
    conversion.onProgress = (ratio) => run.onProgress?.({ ratio, time: ratio * length });
    const stop = () => void conversion.cancel();
    run.signal?.addEventListener('abort', stop, { once: true });
    try {
      await conversion.execute();
    } finally {
      run.signal?.removeEventListener('abort', stop);
    }
    run.signal?.throwIfAborted();
    return target.buffer ? new Blob([target.buffer], { type: 'video/mp4' }) : null;
  } finally {
    input.dispose();
  }
}

const evenSize = (value: number): number => Math.max(2, Math.round(value / 2) * 2);

/** Same colour description (or both untagged). */
function sameColour(a: VideoColorSpaceInit, b: VideoColorSpaceInit): boolean {
  return (a.matrix ?? null) === (b.matrix ?? null) && (a.primaries ?? null) === (b.primaries ?? null)
    && (a.transfer ?? null) === (b.transfer ?? null) && Boolean(a.fullRange) === Boolean(b.fullRange);
}

interface CollageLayer {
  input: Input;
  samples: AsyncGenerator<VideoSample | null>;
  width: number;
  height: number;
  x: number;
  y: number;
  crop: { x: number; y: number; width: number; height: number };
  mask: TileMask | null;
  /** The tile for the source frame shown last, reused while it is held. */
  last: { timestamp: number; pending: PendingI420 } | null;
}

/** A layer's decoder hands out a frame format the YUV path does not read. */
class UnreadableFrames extends Error {}

/**
 * Opaque video collage with the browser decoder and encoder, with the same
 * layout as the FFmpeg graph (crop, scale, rounded corners, freeze or loop,
 * sound from one layer). Each layer is cropped while it is copied out of the
 * decoded frame, scaled in the worker pool and blended into an I420 frame, so
 * the source values are kept as FFmpeg's overlay kept them. FFmpeg WASM took
 * 14.4 s for four 1080p tiles and 30.5 s for four 4K ones. Returns null for
 * what this path does not cover (rotated sources, unreadable frame formats).
 */
export async function collageInBrowser(
  ffmpeg: AudioFfmpeg,
  layers: Layer[],
  size: { width: number; height: number },
  color: string,
  audio: Layer | undefined,
  signal: AbortSignal,
  onProgress?: (progress: { ratio: number | null; time: number }) => void,
): Promise<Blob | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') return null;
  const { width, height } = size;
  if (width % 2 || height % 2 || width < 2 || height < 2 || !layers.length) return null;
  const duration = Math.max(...layers.map((layer) => layer.probe!.duration));
  const fps = Math.min(30, Math.max(15, Math.round(Math.max(...layers.map((layer) => layer.probe!.fps || 24)))));
  const total = Math.max(1, Math.round(duration * fps));
  const opened: CollageLayer[] = [];
  const scaler = createYuvScaler(width, height);
  try {
    const colours: VideoColorSpaceInit[] = [];
    for (const layer of layers) {
      const input = new Input({ source: new BlobSource(layer.file), formats: ALL_FORMATS });
      const track = await input.getPrimaryVideoTrack();
      if (!track || !(await track.canDecode()) || (await track.getRotation()) !== 0) {
        input.dispose();
        return null;
      }
      colours.push(await track.getColorSpace());
      const layerDuration = await track.computeDuration();
      const loop = layer.end === 'loop' && layerDuration < duration;
      // Source time for each output frame: looped, or held on the last frame.
      const times = function* (): Generator<number> {
        for (let k = 0; k < total; k += 1) {
          const time = k / fps;
          yield loop ? time % layerDuration : Math.min(time, Math.max(0, layerDuration - 1e-4));
        }
      };
      const sink = new VideoSampleSink(track, { hardwareAcceleration: await rawFrameDecoding(track) });
      const sourceWidth = track.codedWidth;
      const sourceHeight = track.codedHeight;
      const cropX = Math.floor((sourceWidth * layer.left) / 2) * 2;
      const cropY = Math.floor((sourceHeight * layer.top) / 2) * 2;
      const tileWidth = evenSize(layer.width * width);
      const tileHeight = evenSize(layer.height * height);
      opened.push({
        input,
        samples: sink.samplesAtTimestamps(times()),
        width: tileWidth,
        height: tileHeight,
        x: Math.round(layer.x * width),
        y: Math.round(layer.y * height),
        crop: {
          x: cropX,
          y: cropY,
          width: Math.max(2, Math.min(sourceWidth - cropX, Math.floor((sourceWidth * (1 - layer.left - layer.right)) / 2) * 2)),
          height: Math.max(2, Math.min(sourceHeight - cropY, Math.floor((sourceHeight * (1 - layer.top - layer.bottom)) / 2) * 2)),
        },
        mask: roundedMask(tileWidth, tileHeight, Math.min(tileWidth, tileHeight) * layer.radius),
        last: null,
      });
    }
    // Sources with one shared description keep it; mixed ones are copied as
    // they are and the output is untagged, as FFmpeg's overlay did.
    const shared = colours.every((colour) => sameColour(colour, colours[0]));
    const colorSpace: VideoColorSpaceInit = shared ? colours[0] : {};
    const untagged = !colorSpace.matrix && !colorSpace.primaries && !colorSpace.transfer;
    const hex = /^#?([0-9a-f]{6})$/i.exec(color)?.[1] ?? '000000';
    const background = rgbToYuv(parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16), colorSpace);

    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
    const source = new VideoSampleSource({
      codec: 'avc',
      bitrate: bitrateFor(width, height, fps, 80),
      keyFrameInterval: 2,
      hardwareAcceleration: 'prefer-hardware',
    });
    output.addVideoTrack(source, { frameRate: fps });
    await output.start();
    // Frames whose tiles are being scaled while earlier frames are encoded.
    const queue: { index: number; tiles: (PendingI420 | null)[] }[] = [];
    const encodeNext = async (): Promise<void> => {
      const { index, tiles } = queue.shift()!;
      const frame = new Uint8Array(i420Size(width, height));
      fillI420(frame, width, height, background);
      for (const [layerIndex, entry] of opened.entries()) {
        const tile = tiles[layerIndex];
        if (tile) blitI420(frame, width, height, await tile.result, entry.width, entry.height, entry.x, entry.y, entry.mask);
      }
      const sample = new VideoSample(frame, {
        format: 'I420', codedWidth: width, codedHeight: height, timestamp: index / fps, duration: 1 / fps, colorSpace,
      });
      try {
        await source.add(sample);
      } finally {
        sample.close();
      }
      onProgress?.({ ratio: 0.95 * ((index + 1) / total), time: (index + 1) / fps });
    };
    try {
      for (let index = 0; index < total; index += 1) {
        signal.throwIfAborted();
        const tiles: (PendingI420 | null)[] = [];
        for (const entry of opened) {
          const next = await entry.samples.next();
          const sample = next.done ? null : next.value;
          if (!sample) {
            tiles.push(entry.last?.pending ?? null);
            continue;
          }
          try {
            if (entry.last && entry.last.timestamp === sample.timestamp) {
              tiles.push(entry.last.pending);
              continue;
            }
            const pending = await scaler.add(sample, { width: entry.width, height: entry.height, crop: entry.crop });
            if (!pending) throw new UnreadableFrames();
            entry.last = { timestamp: sample.timestamp, pending };
            tiles.push(pending);
          } finally {
            sample.close();
          }
        }
        queue.push({ index, tiles });
        if (queue.length > 4) await encodeNext();
      }
      while (queue.length) await encodeNext();
      await output.finalize();
    } catch (error) {
      await output.cancel().catch(() => undefined);
      if (error instanceof UnreadableFrames) return null;
      throw error;
    }
    if (!target.buffer) return null;
    const video = new Blob([target.buffer], { type: 'video/mp4' });
    const withAudio = Boolean(audio?.probe?.hasAudio);
    if (!withAudio && !untagged) return video;
    const loopAudio = Boolean(audio && audio.end === 'loop' && audio.probe!.duration < duration);
    if (withAudio && !untagged && !loopAudio) {
      const muxed = await muxWithSound(video, audio!.file, signal);
      if (muxed) return muxed;
    }
    const inputs = withAudio ? [video, audio!.file] : [video];
    return await ffmpeg.run(inputs, [
      '-i', audioInputName(0),
      ...(withAudio
        ? [...(loopAudio ? ['-stream_loop', '-1'] : []), '-i', audioInputName(1), '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac']
        : ['-map', '0:v:0']),
      '-c:v', 'copy', ...(untagged ? UNTAG_VIDEO : []), '-t', seconds(duration), '-movflags', '+faststart', 'collage.mp4',
    ], 'collage.mp4', 'video/mp4', { signal, duration });
  } finally {
    scaler.close();
    for (const entry of opened) {
      void entry.samples.return(undefined);
      entry.input.dispose();
    }
  }
}

/** Decoded GIF frames kept for the second step; above this they are decoded twice. */
const GIF_FRAME_BUDGET = 320_000_000;

/**
 * Video to GIF without FFmpeg, with the same graph as before (frame rate,
 * size, one palette from changed pixels, Sierra-2-4A dithering, changed
 * rectangles with transparency). Frames come from the raw-frame path and are
 * converted to RGB with the file's colour matrix (BT.601 when untagged), as
 * FFmpeg converted them. Palette statistics and encoding run in workers.
 * FFmpeg WASM took 6 to 7 s for 10 s of 1080p and 9 to 10 s for 4K. Returns
 * null for what this path does not cover (rotated sources, unreadable frame
 * formats).
 */
export async function gifInBrowser(file: File, probe: MediaProbe, options: VideoOptions, run: QuickVideoRun): Promise<Blob | null> {
  if (typeof VideoDecoder === 'undefined' || typeof Worker === 'undefined') return null;
  const { start, end } = options.range;
  const fps = options.fps || 15;
  const count = Math.max(1, Math.round((end - start) * fps));
  const { width, height } = fitVideo(probe, options.resolution);
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const workerCount = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 2));
  const workers: Worker[] = [];
  const newWorker = (): Worker => {
    const worker = new Worker(new URL('./gif-worker.ts', import.meta.url), { type: 'module', name: 'gif' });
    workers.push(worker);
    return worker;
  };
  const ask = (worker: Worker, message: GifRequest, transfer: Transferable[] = []): Promise<GifReply> => new Promise((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<GifReply>) => resolve(event.data);
    worker.onerror = (event) => {
      event.preventDefault();
      reject(new Error(event.message || 'The GIF worker failed.'));
    };
    worker.postMessage(message, transfer);
  });
  const report = (ratio: number): void => run.onProgress?.({ ratio, time: ratio * (end - start) });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode()) || (await track.getRotation()) !== 0) return null;
    const convert = yuvToRgbFor(await track.getColorSpace());
    const times = (): number[] => Array.from({ length: count }, (_, k) => Math.min(end - 1e-4, start + k / fps + 1e-4));
    /** Decode every GIF frame at the output size, in order. False for an unreadable format. */
    const decode = async (onFrame: (frame: Uint8Array, index: number) => void | Promise<void>, share: number, offset: number): Promise<boolean> => {
      const sink = new VideoSampleSink(track, { hardwareAcceleration: await rawFrameDecoding(track) });
      const scaler = createYuvScaler(width, height);
      const pending: Promise<Uint8Array>[] = [];
      let index = 0;
      const flush = async (keep: number): Promise<void> => {
        while (pending.length > keep) {
          await onFrame(await pending.shift()!, index);
          index += 1;
          report(offset + share * (index / count));
        }
      };
      try {
        let last: PendingI420 | null = null;
        for await (const sample of sink.samplesAtTimestamps(times())) {
          run.signal?.throwIfAborted();
          if (sample) {
            try {
              const next = await scaler.add(sample);
              if (!next) return false;
              last = next;
            } finally {
              sample.close();
            }
          }
          if (!last) return false;
          pending.push(last.result);
          await flush(8);
        }
        await flush(0);
        return true;
      } finally {
        scaler.close();
      }
    };

    // Step 1: palette statistics, keeping the frames when they fit in memory.
    const statsWorker = newWorker();
    statsWorker.onerror = (event) => event.preventDefault();
    const frameBytes = i420Size(width, height);
    const keep = count * frameBytes <= GIF_FRAME_BUDGET;
    const kept: Uint8Array[] = [];
    const readable = await decode((frame) => {
      statsWorker.postMessage({ type: 'stats', frame, width, height, convert } satisfies GifRequest);
      if (keep) kept.push(frame);
    }, keep ? 0.5 : 0.35, 0);
    if (!readable) return null;
    const paletteReply = await ask(statsWorker, { type: 'palette', id: 0 });
    if ('error' in paletteReply) throw new Error(paletteReply.error);
    if (!('palette' in paletteReply)) throw new Error('The GIF palette is missing.');
    const palette = paletteReply.palette;

    // Step 2: encode runs of frames in parallel. Each run also gets the frame
    // before it, so its first frame can store only what changed.
    const encoders = Array.from({ length: workerCount }, (_, i) => (i === 0 ? statsWorker : newWorker()));
    const runLength = Math.max(6, Math.ceil(count / (workerCount * 4)));
    const encoded: Uint8Array<ArrayBuffer>[][] = [];
    const free = [...encoders];
    const waiting: ((worker: Worker) => void)[] = [];
    const jobs: Promise<void>[] = [];
    let done = 0;
    const takeWorker = (): Promise<Worker> => free.length ? Promise.resolve(free.pop()!) : new Promise((resolve) => waiting.push(resolve));
    const releaseWorker = (worker: Worker): void => {
      const next = waiting.shift();
      if (next) next(worker);
      else free.push(worker);
    };
    const encodeRun = async (first: number, frames: Uint8Array[], previous: Uint8Array | null): Promise<void> => {
      const worker = await takeWorker();
      try {
        const reply = await ask(worker, { type: 'encode', id: first, frames, previous, first, width, height, fps, convert, palette });
        if ('error' in reply) throw new Error(reply.error);
        if (!('frames' in reply)) throw new Error('A GIF frame run is missing.');
        encoded[first / runLength] = reply.frames;
        done += frames.length;
        report((keep ? 0.5 : 0.7) + (keep ? 0.5 : 0.3) * (done / count));
      } finally {
        releaseWorker(worker);
      }
    };
    const queueRuns = async (frames: Uint8Array[], previous: Uint8Array | null, first: number): Promise<void> => {
      jobs.push(encodeRun(first, frames, previous));
      // Keep a few runs in flight when frames stream in from a second decode.
      if (jobs.length >= workerCount * 2) await Promise.race(jobs.slice(-workerCount * 2));
    };
    if (keep) {
      for (let first = 0; first < count; first += runLength) {
        jobs.push(encodeRun(first, kept.slice(first, first + runLength), first > 0 ? kept[first - 1] : null));
      }
    } else {
      let batch: Uint8Array[] = [];
      let previous: Uint8Array | null = null;
      const ok = await decode(async (frame, index) => {
        batch.push(frame);
        if (batch.length === runLength || index === count - 1) {
          const first = index + 1 - batch.length;
          await queueRuns(batch, previous, first);
          previous = batch[batch.length - 1];
          batch = [];
        }
      }, 0.35, 0.35);
      if (!ok) throw new Error('The video could not be decoded a second time.');
    }
    await Promise.all(jobs);
    run.signal?.throwIfAborted();
    const parts: BlobPart[] = [gifHeader(width, height, palette, options.loop)];
    for (const frames of encoded) for (const frame of frames) parts.push(frame);
    parts.push(new Uint8Array([0x3b]));
    return new Blob(parts, { type: 'image/gif' });
  } finally {
    for (const worker of workers) worker.terminate();
    input.dispose();
  }
}
