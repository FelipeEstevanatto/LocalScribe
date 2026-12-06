/** Signed envelopes use a common source-time axis, including silent gaps. */
export interface WaveEnvelope {
  min: Float32Array;
  max: Float32Array;
}

export interface Waveform {
  duration: number;
  levels: WaveEnvelope[];
  loudest: number;
  /** Present only during an overview scan. Buckets past this time are unknown. */
  scannedUntil?: number;
}

export interface WaveformProgress extends WaveEnvelope {
  kind: 'progress';
  bucketCount: number;
  firstBucket: number;
}

export interface WaveformScanStats {
  kind: 'scan-stats';
  source: 'matroska-audio' | 'container';
  resumeSeconds: number;
  bytesRead: number;
  readMs: number;
  decodeAndReadMs: number;
  peakMs: number;
}

export type WaveformRequest =
  | { kind: 'overview'; file: Blob; track: number; duration: number; checkpoint?: WaveEnvelope; sparseRead?: boolean }
  | { kind: 'range'; file: Blob; track: number; start: number; end: number; buckets: number }
  | { kind: 'pcm'; channels: Float32Array<ArrayBuffer>[]; sampleRate: number; duration: number };

export function makeEnvelope(buckets: number): WaveEnvelope {
  return { min: new Float32Array(buckets), max: new Float32Array(buckets) };
}

export function overviewEnvelope(duration: number): WaveEnvelope {
  return makeEnvelope(Math.max(1, Math.min(524_288, Math.ceil(duration * 160))));
}

/** Walk bucket boundaries once per decoded plane and inspect every sample. */
export function addWavePlane(
  envelope: WaveEnvelope, samples: Float32Array, timestamp: number, sampleRate: number, start: number, end: number,
  firstBucket = 0,
): void {
  const { min, max } = envelope;
  const framesPerBucket = (end - start) * sampleRate / min.length;
  const startFrame = (start - timestamp) * sampleRate;
  const lastFrame = Math.min(samples.length, Math.ceil(startFrame + framesPerBucket * min.length));
  let frame = Math.max(0, Math.ceil(startFrame + firstBucket * framesPerBucket));
  if (frame >= lastFrame) return;
  let bucket = Math.max(firstBucket, Math.floor((frame - startFrame) / framesPerBucket));
  for (; frame < lastFrame && bucket < min.length; bucket += 1) {
    const stop = Math.min(lastFrame, Math.ceil(startFrame + (bucket + 1) * framesPerBucket));
    if (stop <= frame) continue;
    let low = min[bucket];
    let high = max[bucket];
    for (; frame < stop; frame += 1) {
      const sample = samples[frame];
      if (sample < low) low = sample;
      if (sample > high) high = sample;
    }
    min[bucket] = low;
    max[bucket] = high;
  }
}

/** Each coarser bucket merges two fine buckets without losing either extremum. */
export function buildWaveform(base: WaveEnvelope, duration: number): Waveform {
  const levels = [base];
  while (levels.at(-1)!.min.length > 1) {
    levels.push(makeEnvelope(Math.ceil(levels.at(-1)!.min.length / 2)));
  }
  const waveform = { duration, levels, loudest: 0 };
  updateWaveformLevels(waveform, 0, base.min.length);
  return waveform;
}

function updateWaveformLevels(waveform: Waveform, start: number, end: number): void {
  const { levels } = waveform;
  for (let level = 1; level < levels.length; level += 1) {
    const previous = levels[level - 1];
    const next = levels[level];
    start = Math.floor(start / 2);
    end = Math.ceil(end / 2);
    for (let index = start; index < end; index += 1) {
      const left = index * 2;
      const right = Math.min(left + 1, previous.min.length - 1);
      next.min[index] = Math.min(previous.min[left], previous.min[right]);
      next.max[index] = Math.max(previous.max[left], previous.max[right]);
    }
  }
  const top = levels.at(-1)!;
  waveform.loudest = Math.max(-top.min[0], top.max[0]);
}

/** Merge just the newly completed buckets and their parents. */
export function appendWaveformProgress(waveform: Waveform, progress: WaveformProgress): void {
  const base = waveform.levels[0];
  const end = progress.firstBucket + progress.min.length;
  base.min.set(progress.min, progress.firstBucket);
  base.max.set(progress.max, progress.firstBucket);
  updateWaveformLevels(waveform, progress.firstBucket, end);
  waveform.scannedUntil = end * waveform.duration / base.min.length;
}

/** Query the intersecting base buckets using the largest aligned blocks. */
export function readWaveColumn(
  waveform: Waveform, start: number, end: number, output: WaveEnvelope, column: number,
): void {
  const count = waveform.levels[0].min.length;
  const rate = count / waveform.duration;
  let from = Math.max(0, Math.floor(start * rate));
  const to = Math.min(count, Math.ceil(end * rate));
  let low = 0;
  let high = 0;
  while (from < to) {
    const available = 31 - Math.clz32(to - from);
    const alignment = from ? 31 - Math.clz32(from & -from) : available;
    const level = Math.min(available, alignment);
    const index = from >> level;
    const block = waveform.levels[level];
    low = Math.min(low, block.min[index]);
    high = Math.max(high, block.max[index]);
    from += 1 << level;
  }
  output.min[column] = low;
  output.max[column] = high;
}

export function readWaveRange(waveform: Waveform, start: number, end: number, buckets: number): WaveEnvelope {
  const output = makeEnvelope(buckets);
  const step = (end - start) / buckets;
  for (let column = 0; column < buckets; column += 1) {
    readWaveColumn(waveform, start + column * step, start + (column + 1) * step, output, column);
  }
  return output;
}
