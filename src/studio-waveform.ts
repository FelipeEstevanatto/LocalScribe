// Each bucket covers a fixed number of frames except the final partial one.
// Keep both polarities across channels. Summing stereo first can hide a transient.
export function createEnvelope(frames: number, limit = 131072) {
  const stride = Math.max(1, Math.ceil(frames / limit));
  const count = Math.ceil(frames / stride);
  return {
    frames, stride,
    upper: new Float32Array(count),
    lower: new Float32Array(count),
    energy: new Float32Array(count),
  };
}

export type Envelope = ReturnType<typeof createEnvelope>;

export function bufferEnvelope(buffer: AudioBuffer): Envelope {
  const env = createEnvelope(buffer.length, 8192);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const samples = buffer.getChannelData(ch);
    for (let b = 0; b < env.upper.length; b++) {
      const end = Math.min(samples.length, (b + 1) * env.stride);
      let hi = env.upper[b], lo = env.lower[b], sum = 0;
      for (let i = b * env.stride; i < end; i++) {
        const value = samples[i];
        if (!Number.isFinite(value)) continue;
        if (value > hi) hi = value;
        if (value < lo) lo = value;
        sum += value * value;
      }
      env.upper[b] = hi;
      env.lower[b] = lo;
      env.energy[b] += sum / buffer.numberOfChannels;
    }
  }
  return env;
}

// Aggregate whole buckets at pixel boundaries. Never skip a transient, even
// when many thousands of samples map to a single physical screen pixel.
export function visibleEnvelope(env: Envelope, offset: number, span: number, width: number) {
  const upper = new Float32Array(width), lower = new Float32Array(width);
  const rms = new Float32Array(width);
  const step = span / width;
  for (let x = 0; x < width; x++) {
    const first = Math.max(0, Math.floor((offset + x * step) / env.stride));
    const boundary = offset + (x + 1) * step;
    const end = boundary >= env.frames - 1e-6 ? env.upper.length :
      Math.max(first + 1, Math.floor(boundary / env.stride));
    let energy = 0;
    for (let i = first; i < end; i++) {
      upper[x] = Math.max(upper[x], env.upper[i]);
      lower[x] = Math.min(lower[x], env.lower[i]);
      energy += env.energy[i];
    }
    const frames = Math.min(env.frames, end * env.stride) - first * env.stride;
    if (frames > 0) rms[x] = Math.sqrt(energy / frames);
  }
  return { upper, lower, rms };
}

export interface WaveSource {
  blob: Blob;
  dataOffset: number;
  channels: number;
}

// At high zoom the overview can span several pixels per bucket. Read only
// the visible float WAV frames so cuts line up with the actual transients.
export async function detailedEnvelope(source: WaveSource, offset: number, span: number, width: number) {
  const { blob, dataOffset, channels } = source;
  const start = Math.max(0, Math.floor(offset));
  const end = Math.ceil(offset + span);
  const bytes = channels * 4;
  const view = new DataView(await blob.slice(dataOffset + start * bytes, dataOffset + end * bytes).arrayBuffer());
  const frames = Math.floor(view.byteLength / bytes);
  const upper = new Float32Array(width), lower = new Float32Array(width), rms = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const from = Math.max(0, Math.floor(offset + x * span / width) - start);
    const to = Math.min(frames, Math.max(from + 1, Math.floor(offset + (x + 1) * span / width) - start));
    let energy = 0;
    for (let i = from * channels; i < to * channels; i++) {
      const sample = view.getFloat32(i * 4, true);
      if (!Number.isFinite(sample)) continue;
      upper[x] = Math.max(upper[x], sample);
      lower[x] = Math.min(lower[x], sample);
      energy += sample * sample;
    }
    if (to > from) rms[x] = Math.sqrt(energy / ((to - from) * channels));
  }
  return { upper, lower, rms };
}

// The studio and timeline use the same signed peak outline and RMS core.
// Group the two passes so canvas state changes stay constant per viewport.
export function paintEnvelope(
  ctx: CanvasRenderingContext2D, upper: Float32Array, lower: Float32Array, rms: Float32Array,
  width: number, center: number, radius: number, gain: number,
  peakFill: CanvasRenderingContext2D['fillStyle'], coreFill: CanvasRenderingContext2D['fillStyle'],
): void {
  const step = width / upper.length;
  const alpha = ctx.globalAlpha;
  ctx.fillStyle = peakFill;
  ctx.globalAlpha = alpha * 0.48;
  for (let x = 0; x < upper.length; x++) {
    const hi = Math.min(1, upper[x] * gain) * radius;
    const lo = Math.min(1, -lower[x] * gain) * radius;
    ctx.fillRect(x * step, center - hi, step, hi + lo);
  }
  ctx.fillStyle = coreFill;
  ctx.globalAlpha = alpha;
  for (let x = 0; x < upper.length; x++) {
    const level = Math.min(1, rms[x] * gain * 1.65);
    const hi = Math.min(upper[x] * gain, level) * radius;
    const lo = Math.min(-lower[x] * gain, level) * radius;
    ctx.fillRect(x * step, center - hi, step, hi + lo);
  }
}
