import type { AudioSampleSink, Input } from 'mediabunny';

export function supportsWindowedPreview(file: File, rate: number): boolean {
  // Keep the media element's pitch-preserving playback path for retimed clips.
  return Math.abs(rate - 1) < 0.001 && /\.mk[va]$/i.test(file.name);
}

const WINDOW_SECONDS = 2;

/** Schedule original PCM around the playhead with at most two decoded windows. */
export class WindowedPreviewAudio {
  private input?: Input;
  private readonly buffers = new Map<number, AudioBuffer>();
  private readonly nodes = new Map<number, AudioBufferSourceNode>();
  private read?: (start: number, signal: AbortSignal) => Promise<AudioBuffer>;
  private pending?: { start: number; controller: AbortController };
  private anchor?: { source: number; clock: number };
  private wanted = 0;
  private active = false;
  private failed = false;
  private disposed = false;

  constructor(
    private readonly context: AudioContext,
    private readonly gain: GainNode,
    file: File,
    ordinal: number,
  ) {
    void this.open(file, ordinal).catch(() => {
      if (!this.disposed) this.fail();
    });
  }

  private async open(file: File, ordinal: number): Promise<void> {
    const { ALL_FORMATS, AudioSampleSink, BlobSource, Input } = await import('mediabunny');
    if (this.disposed) return;
    const input = this.input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
    const track = (await input.getAudioTracks())[ordinal];
    if (!track) throw new Error('The preview audio track is missing.');
    const codec = await track.getCodec();
    let supported = await track.canDecode();
    if (!supported && (codec === 'ac3' || codec === 'eac3')) {
      const { registerAc3Decoder } = await import('@mediabunny/ac3');
      registerAc3Decoder();
      supported = await track.canDecode();
    }
    if (!supported) throw new Error('The preview audio codec is unavailable.');
    const [sampleRate, channels, firstTimestamp] = await Promise.all([
      track.getSampleRate(), track.getNumberOfChannels(), input.getFirstTimestamp(),
    ]);
    if (this.disposed) return;
    const sink = new AudioSampleSink(track);
    const origin = Math.max(0, firstTimestamp);
    this.read = (start, signal) => this.readWindow(sink, origin + start, sampleRate, channels, signal);
    this.prefetch();
  }

  private async readWindow(
    sink: AudioSampleSink, from: number, sampleRate: number, channels: number, signal: AbortSignal,
  ): Promise<AudioBuffer> {
    const count = Math.round(WINDOW_SECONDS * sampleRate);
    const output = this.context.createBuffer(channels, count, sampleRate);
    const to = from + count / sampleRate;
    let scratch = new Float32Array();
    let written = 0;
    const bounds = { skipLiveWait: true };
    for await (const sample of sink.samples(Math.max(0, from - 0.25), to, bounds)) {
      try {
        signal.throwIfAborted();
        if (sample.sampleRate !== sampleRate || sample.numberOfChannels !== channels) {
          throw new Error('The preview track changed sample format.');
        }
        const at = Math.round((sample.timestamp - from) * sampleRate);
        const start = Math.max(0, written - at);
        const end = Math.min(sample.numberOfFrames, count - at);
        if (end <= start) continue;
        if (scratch.length < sample.numberOfFrames) scratch = new Float32Array(sample.numberOfFrames);
        const plane = scratch.subarray(0, sample.numberOfFrames);
        for (let channel = 0; channel < channels; channel += 1) {
          sample.copyTo(plane, { format: 'f32-planar', planeIndex: channel });
          output.copyToChannel(plane.subarray(start, end), channel, at + start);
        }
        written = at + end;
      } finally {
        sample.close();
      }
    }
    signal.throwIfAborted();
    return output;
  }

  /** True while this decoder owns preview playback, including while it is buffering. */
  sync(sourceTime: number, active: boolean): boolean {
    if (this.failed || this.disposed) return false;
    const at = Math.max(0, sourceTime);
    const now = this.context.currentTime;
    this.active = active;
    if (!active || (this.anchor && Math.abs(at - this.anchor.source - (now - this.anchor.clock)) > 0.1)) this.stop();
    this.wanted = Math.floor(at / WINDOW_SECONDS) * WINDOW_SECONDS;
    const next = this.wanted + WINDOW_SECONDS;
    if (this.pending && this.pending.start !== this.wanted && this.pending.start !== next) {
      this.pending.controller.abort();
    }
    for (const start of this.buffers.keys()) {
      if (start !== this.wanted && start !== next) this.buffers.delete(start);
    }
    this.prefetch();
    if (!active || !this.buffers.has(this.wanted)) return true;

    this.anchor ??= { source: at, clock: now + 0.015 };
    for (const start of [this.wanted, next]) {
      const buffer = this.buffers.get(start);
      if (!buffer || this.nodes.has(start)) continue;
      const begin = this.anchor.clock + start - this.anchor.source;
      const playAt = Math.max(now, begin);
      const offset = playAt - begin;
      if (offset >= buffer.duration) continue;
      const node = this.context.createBufferSource();
      node.buffer = buffer;
      node.connect(this.gain);
      node.onended = () => {
        node.disconnect();
        if (this.nodes.get(start) === node) this.nodes.delete(start);
      };
      this.nodes.set(start, node);
      node.start(playAt, offset);
    }
    return true;
  }

  private prefetch(): void {
    if (!this.read || this.pending || this.failed || this.disposed) return;
    const start = this.buffers.has(this.wanted) ? this.wanted + WINDOW_SECONDS : this.wanted;
    if (this.buffers.has(start) || (!this.active && start !== this.wanted)) return;
    const controller = new AbortController();
    this.pending = { start, controller };
    void this.read(start, controller.signal).then((buffer) => {
      if (!this.disposed && !controller.signal.aborted) this.buffers.set(start, buffer);
    }).catch(() => {
      if (!this.disposed && !controller.signal.aborted) this.fail();
    }).finally(() => {
      this.pending = undefined;
      this.prefetch();
    });
  }

  pause(): void {
    this.active = false;
    this.stop();
  }

  private stop(): void {
    this.anchor = undefined;
    for (const node of this.nodes.values()) {
      node.stop();
      node.disconnect();
    }
    this.nodes.clear();
  }

  private fail(): void {
    this.failed = true;
    this.stop();
    this.buffers.clear();
    this.input?.dispose();
    this.input = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.pending?.controller.abort();
    this.fail();
  }
}
