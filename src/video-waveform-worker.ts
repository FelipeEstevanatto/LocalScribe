import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from 'mediabunny';
import {
  addWavePlane, buildWaveform, makeEnvelope, overviewEnvelope,
  type WaveEnvelope, type Waveform, type WaveformProgress, type WaveformRequest,
} from './video-waveform';

function progressiveOverview(envelope: WaveEnvelope, duration: number): (timestamp: number) => void {
  const bucketCount = envelope.min.length;
  let firstBucket = 0;
  let nextUpdate = performance.now() + 80;
  return (timestamp) => {
    const now = performance.now();
    if (now < nextUpdate) return;
    const end = Math.min(bucketCount, Math.floor(timestamp * bucketCount / duration));
    if (end <= firstBucket) return;
    const min = envelope.min.slice(firstBucket, end);
    const max = envelope.max.slice(firstBucket, end);
    const progress: WaveformProgress = { kind: 'progress', bucketCount, firstBucket, min, max };
    self.postMessage(progress, { transfer: [min.buffer, max.buffer] });
    firstBucket = end;
    nextUpdate = now + (timestamp < 10 ? 150 : 500);
  };
}

async function calculate(request: WaveformRequest): Promise<Waveform | WaveEnvelope | null> {
  if (request.kind === 'pcm') {
    const envelope = overviewEnvelope(request.duration);
    for (const channel of request.channels) {
      addWavePlane(envelope, channel, 0, request.sampleRate, 0, request.duration);
    }
    return buildWaveform(envelope, request.duration);
  }

  const input = new Input({ source: new BlobSource(request.file), formats: ALL_FORMATS });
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
    const publish = request.kind === 'overview' && (end > 120 || request.file.size > 256 * 1024 * 1024)
      ? progressiveOverview(envelope, end) : null;
    // AC-3's overlap uses the preceding frames. Decode a short lead-in when seeking.
    const decodeStart = dolby ? Math.max(0, start - 0.25) : start;
    let plane = new Float32Array(0);
    for await (const sample of new AudioSampleSink(track).samples(decodeStart, end, { skipLiveWait: true })) {
      try {
        if (sample.numberOfFrames > plane.length) plane = new Float32Array(sample.numberOfFrames);
        const frames = sample.numberOfFrames === plane.length ? plane : plane.subarray(0, sample.numberOfFrames);
        for (let channel = 0; channel < sample.numberOfChannels; channel += 1) {
          sample.copyTo(frames, { format: 'f32-planar', planeIndex: channel });
          addWavePlane(envelope, frames, sample.timestamp, sample.sampleRate, start, end);
        }
        publish?.(sample.timestamp);
      } finally {
        sample.close();
      }
    }
    return request.kind === 'range' ? envelope : buildWaveform(envelope, end);
  } finally {
    input.dispose();
  }
}

self.onmessage = async (event: MessageEvent<WaveformRequest>) => {
  try {
    const result = await calculate(event.data);
    const levels = result ? 'levels' in result ? result.levels : [result] : [];
    self.postMessage(result, { transfer: levels.flatMap(({ min, max }) => [min.buffer, max.buffer]) });
  } catch {
    self.postMessage(null);
  }
};
