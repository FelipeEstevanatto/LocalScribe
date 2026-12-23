import { ALL_FORMATS, AppendOnlyStreamTarget, BlobSource, canEncodeAudio, Conversion, Input, Mp4OutputFormat, Output } from 'mediabunny';
import { COMPATIBILITY_PREVIEW_MAX_BYTES } from './video-preview-proxy.ts';

self.onmessage = async ({ data }: MessageEvent<{
  file: File; width: number; height: number; bitrate: number; audioBitrate: number;
  range?: { start: number; end: number; maxBytes: number };
}>) => {
  const { file, width, height, bitrate, audioBitrate, range } = data;
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getAudioTracks();
    if (!video || (!range && audio.length > 1)) {
      self.postMessage(null);
      return;
    }
    if (!range && audio[0]) {
      const codec = await audio[0].getCodec();
      if ((codec === 'ac3' || codec === 'eac3') && !(await audio[0].canDecode())) {
        const { registerAc3Decoder } = await import('@mediabunny/ac3');
        registerAc3Decoder();
      }
      if (!(await audio[0].canDecode())) {
        self.postMessage(null);
        return;
      }
      if (!(await canEncodeAudio('aac', { bitrate: audioBitrate }))) {
        const { registerAacEncoder } = await import('@mediabunny/aac-encoder');
        registerAacEncoder();
      }
    }
    let size = 0;
    const chunks: Blob[] = [];
    const target = new AppendOnlyStreamTarget(new WritableStream<Uint8Array<ArrayBuffer>>({
      write(bytes) {
        size += bytes.byteLength;
        if (size > (range?.maxBytes ?? COMPATIBILITY_PREVIEW_MAX_BYTES)) throw new Error('The preview exceeds its output budget.');
        chunks.push(new Blob([bytes]));
      },
    }));
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'fragmented' }), target });
    const conversion = await Conversion.init({
      input, output, tracks: 'primary',
      trim: range && { start: range.start, end: range.end },
      video: { codec: 'avc', width, height, fit: 'contain', bitrate, keyFrameInterval: 0.5, forceTranscode: Boolean(range) },
      audio: range ? { discard: true } : audio.length
        ? { codec: 'aac', sampleRate: 48_000, numberOfChannels: 2, bitrate: audioBitrate } : undefined,
    });
    if (!conversion.isValid || conversion.discardedTracks.some((track) => track.track === video || (!range && track.track === audio[0]))) {
      self.postMessage(null);
      return;
    }
    await conversion.execute();
    self.postMessage(new Blob(chunks, { type: 'video/mp4' }));
  } catch (error) {
    console.warn('Automatic preview proxy could not be built.', error);
    self.postMessage(null);
  } finally {
    input.dispose();
  }
};
