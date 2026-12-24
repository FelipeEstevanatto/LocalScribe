/** Types for the hand-written WebGPU engine in voice-isolator-v15-engine.js. */
export interface Vi15TensorInfo {
  offset: number;
  dtype: 'f16' | 'f32';
  shape: number[];
  bytes: number;
}

export interface Vi15Config {
  width: number;
  heads: number;
  bands: [number, number][];
  blocks: string[];
  inner: number;
  d_state: number;
  d_conv: number;
  dt_rank: number;
  excl_time: boolean;
  excl_band: boolean;
  bound: number;
  n_fft: number;
  hop: number;
  sample_rate: number;
  chunk_seconds: number;
  overlap_seconds: number;
  causal: boolean;
  lookahead: number;
  attn_window: number;
}

export interface Vi15Manifest {
  format: number;
  config: Vi15Config;
  tensors: Record<string, Vi15TensorInfo>;
  bytes: number;
}

export interface Vi15RunOptions {
  policy?: 'foreground' | 'both';
}

export interface Vi15Engine {
  run(spec: Float32Array, frames: number, options?: Vi15RunOptions): Promise<Float32Array>;
  profile(spec: Float32Array, frames: number, policy?: 'foreground' | 'both'): Promise<Record<string, { n: number; ms: number; flop: number }>>;
  info: { f16: boolean; rows: number; gpuBytes: number; dispatches: (frames: number, policy?: 'foreground' | 'both') => number; kt: number };
  destroy(): void;
}

export function bytesNeeded(
  manifest: Vi15Manifest,
  opts?: { f16?: boolean; rows?: number },
): { weights: number; fixed: number; rowBytes: number; total: number; Tmax: number };

export function createEngine(
  device: GPUDevice,
  manifest: Vi15Manifest,
  blob: ArrayBuffer,
  opts?: { f16?: boolean; budget?: number; mm?: number },
): Promise<Vi15Engine>;
