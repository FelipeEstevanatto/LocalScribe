/**
 * One speech repair worker: declips sample ranges, or runs DeepFilterNet3 over
 * a chunk. The client runs several of these in parallel; each holds its own
 * single-threaded ONNX session, since one model step is too small to split.
 */
import { getOrt, type OrtModule } from '../app/ort-runtime.ts';
import { demuffle } from './speech-demuffle.ts';
import {
  DENOISE_HOP,
  DENOISE_STATE_SIZE,
  declipRange,
  denoiseChunk,
  type ChunkPlan,
  type ClipLevels,
} from './speech-repair.ts';

export type RepairWorkerRequest =
  | { type: 'declip'; id: number; input: Float32Array; offset: number; length: number; from: number; to: number; levels: ClipLevels; frame: number }
  | { type: 'load'; id: number; model: ArrayBuffer }
  | { type: 'denoise'; id: number; input: Float32Array; plan: ChunkPlan; attenuation: number }
  | { type: 'demuffle'; id: number; input: Float32Array; sampleRate: number; strength: number };

export type RepairWorkerResponse =
  | { type: 'progress'; id: number; done: number; total: number }
  | { type: 'result'; id: number; samples?: Float32Array; info?: { cutoff: number; boost: number }; workerMs?: number; modelMs?: number }
  | { type: 'error'; id: number; message: string };

type Session = Awaited<ReturnType<OrtModule['InferenceSession']['create']>>;

const scope = self as unknown as {
  postMessage: (message: RepairWorkerResponse, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<RepairWorkerRequest>) => void) | null;
};

let model: { ort: OrtModule; session: Session; initial?: Float32Array } | null = null;

async function load(bytes: ArrayBuffer): Promise<void> {
  const ort = await getOrt('wasm');
  ort.env.wasm.numThreads = 1;
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
  const initial = session.inputNames.includes('spec') ? (await import('./dpdfnet.ts')).initialState(bytes) : undefined;
  model = { ort, session, initial };
}

async function denoise(id: number, input: Float32Array, plan: ChunkPlan, attenuation: number): Promise<{ samples: Float32Array; modelMs: number }> {
  if (!model) throw new Error('The noise removal model is not loaded.');
  const { ort, session } = model;
  if (model.initial) {
    const { denoiseDpdf } = await import('./dpdfnet.ts');
    const started = performance.now();
    const samples = await denoiseDpdf(ort, session, model.initial, input, plan, attenuation,
      (done, total) => scope.postMessage({ type: 'progress', id, done, total }));
    return { samples, modelMs: performance.now() - started };
  }
  let states: InstanceType<OrtModule['Tensor']> = new ort.Tensor('float32', new Float32Array(DENOISE_STATE_SIZE), [DENOISE_STATE_SIZE]);
  const limit = new ort.Tensor('float32', new Float32Array([attenuation]), []);
  let modelMs = 0;
  try {
    const samples = await denoiseChunk(input, plan, async (frame) => {
      const feeds = { input_frame: new ort.Tensor('float32', frame, [DENOISE_HOP]), states, atten_lim_db: limit };
      const started = performance.now();
      const result = await session.run(feeds);
      modelMs += performance.now() - started;
      states.dispose();
      states = result.new_states;
      result.lsnr?.dispose();
      const output = result.enhanced_audio_frame;
      const samples = (output.data as Float32Array).slice();
      output.dispose();
      return samples;
    }, (done, total) => scope.postMessage({ type: 'progress', id, done, total }));
    return { samples, modelMs };
  } finally {
    states.dispose();
  }
}

scope.onmessage = (event) => {
  const request = event.data;
  void (async () => {
    const started = performance.now();
    try {
      if (request.type === 'load') {
        await load(request.model);
        scope.postMessage({ type: 'result', id: request.id });
      } else if (request.type === 'demuffle') {
        const result = demuffle(request.input, request.sampleRate, { strength: request.strength });
        scope.postMessage({ type: 'result', id: request.id, samples: result.samples, info: { cutoff: result.cutoff, boost: result.boost }, workerMs: performance.now() - started }, [result.samples.buffer]);
      } else if (request.type === 'declip') {
        const samples = declipRange(request.input, request.offset, request.length, request.from, request.to, request.levels, { frame: request.frame });
        scope.postMessage({ type: 'result', id: request.id, samples, workerMs: performance.now() - started }, [samples.buffer]);
      } else {
        const { samples, modelMs } = await denoise(request.id, request.input, request.plan, request.attenuation);
        scope.postMessage({ type: 'result', id: request.id, samples, workerMs: performance.now() - started, modelMs }, [samples.buffer]);
      }
    } catch (error) {
      scope.postMessage({ type: 'error', id: request.id, message: error instanceof Error ? error.message : String(error) });
    }
  })();
};
