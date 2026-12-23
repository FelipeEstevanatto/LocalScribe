import { buildFftPlan, fft } from '../asr/fft.ts';
import type { OrtModule } from '../app/ort-runtime.ts';
import type { ChunkPlan } from './speech-repair.ts';
import type { InferenceSession } from 'onnxruntime-web';

// Ceva-IP DPDFNet2 48 kHz, 50% overlap. The network looks ahead four
// hops, and overlap-add introduces one more hop.
const N = 960;
const HOP = 480;
export const DPDF_DELAY = 5 * HOP;
const window = Float64Array.from({ length: N }, (_, i) =>
  Math.sin(Math.PI / 2 * Math.sin(Math.PI * (i + 0.5) / N) ** 2));
const plan = buildFftPlan(64);
const angles = Float64Array.from({ length: N * 15 }, (_, i) => -2 * Math.PI * (i % 15) * Math.floor(i / 15) / N);
const cos = angles.map(Math.cos);
const sin = angles.map(Math.sin);

// Factor the 960-point transform into 15 interleaved power-of-two FFTs.
export function frameTransform(x: Float64Array, y: Float64Array, inverse: boolean) {
  const re = new Float64Array(N), im = new Float64Array(N);
  const a = new Float64Array(64), b = new Float64Array(64);
  for (let r = 0; r < 15; r++) {
    for (let j = 0; j < 64; j++) {
      a[j] = x[j * 15 + r];
      b[j] = y[j * 15 + r] * (inverse ? -1 : 1);
    }
    fft(a, b, plan);
    for (let k = 0; k < N; k++) {
      const c = cos[k * 15 + r], s = sin[k * 15 + r];
      re[k] += a[k % 64] * c - b[k % 64] * s;
      im[k] += a[k % 64] * s + b[k % 64] * c;
    }
  }
  return { re, im };
}

// The pinned graph stores both initial normalization vectors in its ONNX metadata.
export function initialState(bytes: ArrayBuffer) {
  const metadata = new TextDecoder().decode(bytes.slice(-12000));
  const state = new Float32Array(56436);
  let offset = 0;
  for (const [key, length] of [['erb_norm_init', 481], ['spec_norm_init', 96]] as const) {
    const values = metadata.split(key)[1]?.match(/-?\d+\.\d+(?:e[+-]?\d+)?(?:,[-+.\de]+)*/i)?.[0].split(',').map(Number);
    if (values?.length !== length || !values.every(Number.isFinite)) throw new Error('Invalid DPDFNet normalization data.');
    state.set(values, offset);
    offset += length;
  }
  return state;
}

export async function denoiseDpdf(
  ort: OrtModule, session: InferenceSession, initial: Float32Array,
  samples: Float32Array, chunk: ChunkPlan, attenuation: number,
  progress: (done: number, total: number) => void,
) {
  let state = new ort.Tensor('float32', initial, [initial.length]);
  const offset = chunk.outputStart - chunk.inputStart;
  const output = new Float32Array(chunk.outputEnd - chunk.outputStart);
  const frames = Math.ceil((offset + output.length + DPDF_DELAY) / HOP);
  const dry = attenuation >= 100 ? 0 : 10 ** (-attenuation / 20);
  const x = new Float64Array(N), y = new Float64Array(N);
  for (let frame = 0; frame < frames; frame++) {
    const pos = frame * HOP;
    for (let i = 0; i < N; i++) x[i] = window[i] * (samples[Math.abs(pos + i - HOP)] ?? 0);
    y.fill(0);
    const { re, im } = frameTransform(x, y, false);
    const bins = new Float32Array(962);
    for (let i = 0; i <= HOP; i++) {
      bins[2 * i] = re[i];
      bins[2 * i + 1] = im[i];
    }
    const spec = new ort.Tensor('float32', bins, [1, 1, 481, 2]);
    const result = await session.run({ spec, state_in: state });
    state.dispose();
    spec.dispose();
    state = result.state_out as typeof state;
    const enhanced = result.spec_e.data as Float32Array;
    for (let i = 0; i < N; i++) {
      const k = i > HOP ? N - i : i;
      x[i] = enhanced[2 * k];
      y[i] = enhanced[2 * k + 1] * (i > HOP ? -1 : 1);
    }
    result.spec_e.dispose();
    const signal = frameTransform(x, y, true).re;
    const start = pos - offset - DPDF_DELAY;
    for (let i = Math.max(0, -start); i < N && start + i < output.length; i++) {
      output[start + i] += signal[i] * window[i] / N;
    }
    if (frame % 25 === 0 || frame === frames - 1) progress(frame + 1, frames);
  }
  state.dispose();
  if (dry) for (let i = 0; i < output.length; i++) output[i] = output[i] * (1 - dry) + samples[i + offset] * dry;
  return output;
}
