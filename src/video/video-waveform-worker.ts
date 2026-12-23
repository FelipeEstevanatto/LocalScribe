import { ALL_FORMATS, AudioSampleSink, BlobSource, CustomSource, Input, ReadableStreamSource } from 'mediabunny';
import { matroskaAudioBytes } from './matroska-subtitles.ts';
import {
  addWavePlane, buildWaveform, makeEnvelope, overviewEnvelope,
  type WaveEnvelope, type Waveform, type WaveformProgress, type WaveformRequest, type WaveformScanStats,
} from './video-waveform.ts';

function progressiveOverview(envelope: WaveEnvelope, duration: number, firstBucket: number): (timestamp: number) => void {
  const bucketCount = envelope.min.length;
  let nextUpdate = performance.now() + 80;
  return (timestamp) => {
    const now = performance.now();
    if (now < nextUpdate) return;
    const end = Math.min(bucketCount, Math.floor(timestamp * bucketCount / duration));
    if (end <= firstBucket) return;
    const min = envelope.min.slice(firstBucket, end);
    const max = envelope.max.slice(firstBucket, end);
    const power = envelope.power.slice(firstBucket, end);
    const progress: WaveformProgress = { power, kind: 'progress', bucketCount, firstBucket, min, max };
    self.postMessage(progress, { transfer: [min.buffer, max.buffer, power.buffer] });
    firstBucket = end;
    nextUpdate = now + (timestamp < 10 ? 150 : 500);
  };
}

async function calculate(request: WaveformRequest): Promise<Waveform | WaveEnvelope | null> {
  if (request.kind === 'pcm') {
    const envelope = overviewEnvelope(request.duration);
    for (const channel of request.channels) {
      addWavePlane(envelope, channel, 0, request.sampleRate, 0, request.duration, 0, request.channels.length);
    }
    return buildWaveform(envelope, request.duration);
  }

  const measured = request.kind === 'overview' && request.file.size > 256 * 1024 * 1024;
  const sparse = measured && request.sparseRead && !request.checkpoint?.min.length;
  const stats: WaveformScanStats = { kind: 'scan-stats', source: sparse ? 'matroska-audio' : 'container',
    resumeSeconds: 0, bytesRead: 0, readMs: 0, decodeAndReadMs: 0, peakMs: 0 };
  const onRead = (bytes: number, ms: number) => { stats.bytesRead += bytes; stats.readMs += ms; };
  const packets = sparse ? matroskaAudioBytes(request.file, request.track, onRead) : null;
  const source = sparse ? new ReadableStreamSource(new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await packets!.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() { await packets?.return(undefined); },
  }), { maxCacheSize: 8 * 1024 * 1024, handleUnhandledError: () => undefined }) : measured ? new CustomSource({
    getSize: () => request.file.size,
    prefetchProfile: 'fileSystem',
    async read(start, end) {
      const before = performance.now();
      const bytes = new Uint8Array(await request.file.slice(start, end).arrayBuffer());
      onRead(bytes.length, performance.now() - before);
      return bytes;
    },
  }) : new BlobSource(request.file);
  const input = new Input({ source, formats: ALL_FORMATS });
  try {
    const track = (await input.getAudioTracks())[request.track];
    if (!track) return null;
    const codec = await track.getCodec();
    const dolby = codec === 'ac3' || codec === 'eac3';
    if (dolby && !(await track.canDecode())) {
      const { registerAc3Decoder } = await import('@mediabunny/ac3');
      registerAc3Decoder();
    }
    if (!(await track.canDecode())) return null;
    const start = request.kind === 'range' ? request.start : 0;
    const end = request.kind === 'range' ? request.end : request.duration;
    if (!(end > start)) return null;
    const envelope = request.kind === 'range' ? makeEnvelope(request.buckets) : overviewEnvelope(end);
    const checkpoint = request.kind === 'overview' ? request.checkpoint : undefined;
    const first = checkpoint && checkpoint.min.length === checkpoint.max.length && checkpoint.min.length < envelope.min.length
      ? checkpoint.min.length : 0;
    if (first && checkpoint) {
      envelope.power.set(checkpoint.power);
      envelope.min.set(checkpoint.min);
      envelope.max.set(checkpoint.max);
    }
    const publish = request.kind === 'overview' && (end > 120 || request.file.size > 256 * 1024 * 1024)
      ? progressiveOverview(envelope, end, first) : null;
    // AC-3's overlap uses the preceding frames. Decode a short lead-in when seeking.
    const resumeAt = start + first * (end - start) / envelope.min.length;
    stats.resumeSeconds = resumeAt;
    const decodeStart = Math.max(0, resumeAt - (dolby || first ? 0.25 : 0));
    let plane = new Float32Array(0);
    let decoded = false;
    const scanStarted = performance.now();
    for await (const sample of new AudioSampleSink(track).samples(decodeStart, end, { skipLiveWait: !sparse })) {
      try {
        decoded = true;
        const beforePeaks = measured ? performance.now() : 0;
        if (sample.numberOfFrames > plane.length) plane = new Float32Array(sample.numberOfFrames);
        const frames = sample.numberOfFrames === plane.length ? plane : plane.subarray(0, sample.numberOfFrames);
        for (let channel = 0; channel < sample.numberOfChannels; channel += 1) {
          sample.copyTo(frames, { format: 'f32-planar', planeIndex: channel });
          addWavePlane(envelope, frames, sample.timestamp, sample.sampleRate, start, end, first, sample.numberOfChannels);
        }
        if (measured) stats.peakMs += performance.now() - beforePeaks;
        publish?.(sample.timestamp);
      } finally {
        sample.close();
      }
    }
    if (sparse && !decoded) throw new Error('Matroska audio stream produced no samples.');
    if (measured) {
      stats.decodeAndReadMs = performance.now() - scanStarted - stats.peakMs;
      self.postMessage(stats);
    }
    return request.kind === 'range' ? envelope : buildWaveform(envelope, end);
  } finally {
    input.dispose();
  }
}

self.onmessage = async (event: MessageEvent<WaveformRequest>) => {
  try {
    const request = event.data;
    let result: Waveform | WaveEnvelope | null;
    if (request.kind === 'overview' && request.sparseRead) {
      result = await calculate(request).catch(() => null);
      result ??= await calculate({ ...request, sparseRead: false });
    } else {
      result = await calculate(request);
    }
    const levels = result ? 'levels' in result ? result.levels : [result] : [];
    self.postMessage(result, { transfer: levels.flatMap(({ min, max, power }) => [min.buffer, max.buffer, power.buffer]) });
  } catch {
    self.postMessage(null);
  }
};
