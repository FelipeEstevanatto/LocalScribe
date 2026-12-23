import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from 'mediabunny';
import { readFloatWav, resampleMono, TARGET_SAMPLE_RATE } from '../asr/audio.ts';
import { AudioFfmpeg } from '../audio/audio-ffmpeg.ts';
import { isAbortError } from '../app/errors.ts';
import type { WaveSource } from '../audio/wave-source.ts';

const WINDOW_SAMPLES = 60 * TARGET_SAMPLE_RATE;

/** Keep a seekable demuxer open and decode only the requested ASR window. */
export async function openMediaWaveSource(file: Blob, signal?: AbortSignal, minimumDuration = 120): Promise<WaveSource | null> {
  signal?.throwIfAborted();
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  const stop = () => input.dispose();
  signal?.addEventListener('abort', stop, { once: true });
  let retain = false;
  try {
    if (!(await input.canRead())) return null;
    const [track] = await input.getAudioTracks();
    if (!track) return null;
    const origin = Math.max(0, await input.getFirstTimestamp());
    const metadataEnd = await track.getDurationFromMetadata({ skipLiveWait: true });
    const end = metadataEnd && Number.isFinite(metadataEnd)
      ? metadataEnd : await track.computeDuration({ skipLiveWait: true });
    const duration = end - origin;
    if (!Number.isFinite(duration) || duration < minimumDuration) return null;
    const sampleRate = await track.getSampleRate();
    const channels = await track.getNumberOfChannels();
    if (!(sampleRate > 0 && channels > 0)) return null;
    const codec = await track.getCodec();
    let native = channels <= 2 && await track.canDecode();
    if (!native && channels <= 2 && (codec === 'ac3' || codec === 'eac3')) {
      try {
        const { registerAc3Decoder } = await import('@mediabunny/ac3');
        registerAc3Decoder();
        native = await track.canDecode();
      } catch {
        // FFmpeg can read the same windows when a browser codec is unavailable.
      }
    }
    signal?.throwIfAborted();

    const sampleCount = Math.round(duration * TARGET_SAMPLE_RATE);
    let fallback: AudioFfmpeg | undefined;
    // Align both sample grids before resampling so adjacent reads share the same phase.
    let divisor = sampleRate, remainder = TARGET_SAMPLE_RATE;
    while (remainder) [divisor, remainder] = [remainder, divisor % remainder];
    const alignment = TARGET_SAMPLE_RATE / divisor;

    async function readNative(start: number, end: number, signal?: AbortSignal) {
      const aligned = Math.floor(start / alignment) * alignment;
      const first = Math.round(aligned * sampleRate / TARGET_SAMPLE_RATE);
      const last = Math.ceil(end * sampleRate / TARGET_SAMPLE_RATE) + 1;
      const mono = new Float32Array(last - first);
      const from = origin + first / sampleRate;
      const to = origin + last / sampleRate;
      const sink = new AudioSampleSink(track);
      let scratch = new Float32Array(0);
      let written = 0;
      // Lead-in keeps the decoder state warm for overlapping compressed frames.
      for await (const sample of sink.samples(Math.max(0, from - 0.25), to, { skipLiveWait: true })) {
        try {
          signal?.throwIfAborted();
          if (sample.sampleRate !== sampleRate || sample.numberOfChannels !== channels) {
            throw new Error('The audio format changed during the window.');
          }
          const offset = Math.round((sample.timestamp - origin) * sampleRate) - first;
          const sourceFrom = Math.max(0, -offset, written - offset);
          const sourceTo = Math.min(sample.numberOfFrames, mono.length - offset);
          if (sourceTo <= sourceFrom) continue;
          if (scratch.length < sample.numberOfFrames) scratch = new Float32Array(sample.numberOfFrames);
          const plane = scratch.subarray(0, sample.numberOfFrames);
          for (let channel = 0; channel < channels; channel += 1) {
            sample.copyTo(plane, { planeIndex: channel, format: 'f32-planar' });
            for (let index = sourceFrom; index < sourceTo; index += 1) mono[offset + index] += plane[index] / channels;
          }
          written = offset + sourceTo;
        } finally {
          sample.close();
        }
      }
      signal?.throwIfAborted();
      const resampled = resampleMono([mono], sampleRate);
      return resampled.subarray(start - aligned, end - aligned);
    }

    async function readWindow(start: number, end: number, signal?: AbortSignal) {
      if (native) {
        try {
          return await readNative(start, end, signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (isAbortError(error)) throw error;
          native = false;
        }
      }
      fallback ??= new AudioFfmpeg({ singleThread: true });
      const output = await fallback.run(file, [
        '-ss', String(start / TARGET_SAMPLE_RATE), '-i', 'input.media',
        '-t', String((end - start) / TARGET_SAMPLE_RATE), '-map', '0:a:0', '-vn',
        '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(TARGET_SAMPLE_RATE),
        '-c:a', 'pcm_f32le', 'wave-window.wav',
      ], 'wave-window.wav', 'audio/wav', { signal, requireMountedInputs: file.size > 128 * 1024 * 1024 });
      signal?.throwIfAborted();
      return readFloatWav(await output.arrayBuffer());
    }

    retain = true;
    return {
      samples: null,
      sampleCount,
      duration: sampleCount / TARGET_SAMPLE_RATE,
      originalSampleRate: sampleRate,
      originalChannels: channels,
      async read(start, end, readSignal) {
        readSignal?.throwIfAborted();
        const pcm = new Float32Array(end - start);
        for (let from = start; from < end; from += WINDOW_SAMPLES) {
          const to = Math.min(end, from + WINDOW_SAMPLES);
          pcm.set((await readWindow(from, to, readSignal)).subarray(0, to - from), from - start);
        }
        return pcm;
      },
      dispose() {
        input.dispose();
        fallback?.dispose();
      },
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (isAbortError(error)) throw error;
    return null;
  } finally {
    signal?.removeEventListener('abort', stop);
    if (!retain) input.dispose();
  }
}
