import { createSubRoformer, subPass } from './subroformer.ts';
import { spectralGpu } from './spectral-gpu.ts';
import { scnetGpu } from './scnet-gpu.ts';
import { foldDemucsWindow } from './music-demucs.ts';
import { getOrt } from '../app/ort-runtime.ts';
import { analyzeTrack, type MusicEstimate } from './music-analysis.ts';
import type { EditorAudio } from './audio-edit.ts';
import { fetchWithProgress } from '../app/transfer.ts';
import { formats, spectralPass, type MusicSession } from './music-spectral.ts';
import { isSubRoformer, SPECTRAL_MODELS, MUSIC_MODEL_CACHE, MUSIC_MODEL_VARIANTS, type MusicModelVariant } from './music-model.ts';

export type MusicRequest =
  | { task: 'download'; variant: MusicModelVariant }
  | { task: 'analyze'; blob: Blob; audio: EditorAudio }
  | { task: 'vocals' | 'stems'; variant: MusicModelVariant; blob: Blob; audio: EditorAudio; passes?: number; webgpu?: boolean };
export interface SeparationProfile {
  totalMs: number;
  loadMs: number;
  passMs: number[];
  stages: Record<string, number>;
  backend: 'webgpu' | 'wasm';
  pipeline: string;
  gpuTransform: boolean;
  fallback: boolean;
}

export type MusicResponse =
  | { type: 'progress'; message: string; stage: 'download' | 'prepare' | 'separate'; fraction?: number; loaded?: number; total?: number }
  | { type: 'estimate'; estimate: MusicEstimate }
  | { type: 'downloaded' }
  | { type: 'stems'; stems: { name: string; blob: Blob }[]; profile?: SeparationProfile }
  | { type: 'error'; message: string };

const worker = self as unknown as Worker;
const SAMPLE_RATE = 44100;
const FRAMES = 343980;
const OVERLAP = Math.floor(FRAMES / 4);
const STEP = FRAMES - OVERLAP;

function post(message: MusicResponse): void {
  worker.postMessage(message);
}

async function loadWeights(variant: MusicModelVariant, requireCache = false): Promise<ArrayBuffer> {
  const { url, bytes: size } = MUSIC_MODEL_VARIANTS[variant];
  const cache = typeof caches === 'undefined' ? null : await caches.open(MUSIC_MODEL_CACHE).catch(() => null);
  if (requireCache && !cache) throw new Error('The browser cannot save model weights. You can still separate a track directly.');
  const cached = await cache?.match(url);
  if (cached) {
    const bytes = await cached.arrayBuffer().catch(() => null);
    if (bytes?.byteLength === size) return bytes;
    await cache?.delete(url);
  }
  const message = 'Downloading the separation model';
  post({ type: 'progress', stage: 'download', message, loaded: 0, total: size });
  let lastPost = 0;
  let bytes: ArrayBuffer;
  try {
    bytes = await fetchWithProgress(url, (loaded, total) => {
      const now = performance.now();
      if (now - lastPost < 150 && loaded < total) return;
      lastPost = now;
      post({ type: 'progress', stage: 'download', message, loaded, total: total || size });
    }, { expectedBytes: size });
  } catch (error) {
    throw new Error('Could not download the separation model. ' + (error instanceof Error ? error.message : ''));
  }
  if (bytes.byteLength !== size) throw new Error('The model download was incomplete.');
  try {
    await cache?.put(url, new Response(bytes));
  } catch {
    if (requireCache) throw new Error('The browser could not save the model. Check storage space or separate a track directly.');
  }
  return bytes;
}

function stereoWav(samples: Float32Array): Blob {
  const header = new DataView(new ArrayBuffer(44));
  header.setUint32(0, 0x52494646);
  header.setUint32(4, 36 + samples.byteLength, true);
  header.setUint32(8, 0x57415645);
  header.setUint32(12, 0x666d7420);
  header.setUint32(16, 16, true);
  header.setUint16(20, 3, true);
  header.setUint16(22, 2, true);
  header.setUint32(24, SAMPLE_RATE, true);
  header.setUint32(28, SAMPLE_RATE * 8, true);
  header.setUint16(32, 8, true);
  header.setUint16(34, 32, true);
  header.setUint32(36, 0x64617461);
  header.setUint32(40, samples.byteLength, true);
  return new Blob([header.buffer, samples.buffer as ArrayBuffer], { type: 'audio/wav' });
}

/** One separation pass over `pcm` (interleaved stereo), accumulating into `output`. */
async function separatePass(
  session: MusicSession,
  ort: Awaited<ReturnType<typeof getOrt>>,
  pcm: Float32Array,
  shift: number,
  picks: number[],
  stemCount: number,
  output: Float32Array[],
  report: (fraction: number, message: string) => void,
  profile?: Record<string, number>,
): Promise<void> {
  // Shifting the input by a fraction of a second and averaging passes
  // ("shift trick") reduces chunk-boundary artefacts.
  const total = pcm.length / 2 + shift;
  const chunk = new Float32Array(FRAMES * 2);
  const count = Math.max(1, 1 + Math.ceil((total - FRAMES) / STEP));
  for (let segment = 0; segment < count; segment += 1) {
    report(segment / count, 'Separating section ' + (segment + 1) + ' of ' + count);
    const start = segment * STEP;
    const valid = Math.min(FRAMES, total - start);
    const prepareStart = performance.now();
    chunk.fill(0);
    for (let i = 0; i < valid; i += 1) {
      const source = start + i - shift;
      if (source < 0) continue;
      chunk[i] = pcm[source * 2];
      chunk[FRAMES + i] = pcm[source * 2 + 1];
    }
    if (profile) profile.prepareMs = (profile.prepareMs ?? 0) + performance.now() - prepareStart;
    const inferStart = performance.now();
    const input = new ort.Tensor('float32', chunk, [1, 2, FRAMES]);
    const result = await session.run({ mix: input });
    if (profile) profile.inferMs = (profile.inferMs ?? 0) + performance.now() - inferStart;
    try {
      const stems = result.stems?.data;
      if (!(stems instanceof Float32Array) || stems.length !== stemCount * 2 * FRAMES) {
        throw new Error('HTDemucs returned an unexpected stem shape.');
      }
      const overlapStart = performance.now();
      for (let i = 0; i < valid; i += 1) {
        const target = start + i - shift;
        if (target < 0) continue;
        let weight = 1;
        if (segment && i < OVERLAP) weight = i / OVERLAP;
        if (segment < count - 1 && i >= STEP) weight = (FRAMES - i) / OVERLAP;
        for (let out = 0; out < picks.length; out++) {
          const offset = 2 * FRAMES * picks[out];
          output[out][target * 2] += stems[offset + i] * weight;
          output[out][target * 2 + 1] += stems[offset + FRAMES + i] * weight;
        }
      }
      if (profile) profile.overlapMs = (profile.overlapMs ?? 0) + performance.now() - overlapStart;
    } finally {
      for (const tensor of Object.values(result)) tensor.dispose();
      input.dispose();
    }
  }
}

let subCache: {variant:MusicModelVariant; full:boolean; session:Awaited<ReturnType<typeof createSubRoformer>>} | undefined;
let sessionCache: { variant: MusicModelVariant; backend: 'webgpu' | 'wasm'; session: MusicSession } | null = null;

/** Reuse the ONNX session while the same separation model stays selected. */
async function getSession(variant: MusicModelVariant, backend: 'webgpu' | 'wasm'): Promise<MusicSession> {
  if (sessionCache?.variant === variant && sessionCache.backend === backend) return sessionCache.session;
  if (sessionCache) {
    await sessionCache.session.release().catch(() => undefined);
    sessionCache = null;
  }
  const ort = await getOrt(backend);
  const raw = await loadWeights(variant);
  const weights = variant in SPECTRAL_MODELS ? new Uint8Array(raw) : foldDemucsWindow(raw);
  post({ type: 'progress', stage: 'prepare', message: 'Starting the separation engine…' });
  // Fold the fixed HTDemucs window before asking ORT to optimize the graph.
  let session: MusicSession | undefined;
  if (variant === 'scnet' && backend === 'webgpu' && 'getFloat16' in DataView.prototype) {
    try {
      session = await scnetGpu(ort, weights);
    } catch (error) {
      console.warn('SCNet GPU setup failed, using the standard ONNX graph', error);
    }
  }
  if ((variant === 'mel' || variant === 'kim' || variant === 'kara') && backend === 'webgpu') {
    try {
      session = await spectralGpu(variant, ort, weights);
    } catch (error) {
      console.warn(variant + ' GPU transform setup failed, using CPU transforms with WebGPU inference', error);
    }
  }
  session ??= await ort.InferenceSession.create(weights, {
    executionProviders: [backend],
    graphOptimizationLevel: 'all',
  });
  sessionCache = { variant, backend, session };
  return session;
}

async function separate(blob: Blob, audio: EditorAudio, vocalsOnly: boolean, variant: MusicModelVariant, passes: number, webgpu: boolean): Promise<void> {
  if (audio.channels !== 2 || audio.sampleRate !== SAMPLE_RATE) throw new Error('The separator needs stereo audio at 44.1 kHz.');
  const started = performance.now();
  const profile: SeparationProfile = {
    totalMs: 0, loadMs: 0, passMs: [], stages: {},
    backend: webgpu ? 'webgpu' : 'wasm', pipeline: '', gpuTransform: false, fallback: false,
  };
  const backend = webgpu ? 'webgpu' : 'wasm';
  const sub=isSubRoformer(variant);
  if(sub && !webgpu) throw Error('SubRoFormer requires WebGPU.');
  if(subCache && (subCache.variant!==variant || subCache.full===vocalsOnly)){
    await subCache.session.release();
    subCache=undefined;
  }
  if(sub && sessionCache){await sessionCache.session.release();sessionCache=null;}
  const loadStart = performance.now();
  const ort = sub ? null : await getOrt(backend);
  const session = sub ? null : await getSession(variant, backend);
  try {
    const total = Math.round(audio.duration * SAMPLE_RATE);
    const pcm = new Float32Array(await blob.slice(audio.dataOffset, audio.dataOffset + total * 8).arrayBuffer());
    const all = MUSIC_MODEL_VARIANTS[variant].stems;
    const vocalIndex = all.indexOf('Vocals');
    const names = vocalsOnly ? ['Vocals', 'Instrumental'] : all;
    const picks = vocalsOnly ? [vocalIndex] : all.map((_, i) => i);
    const output = names.map(() => new Float32Array(pcm.length));
    const count = Math.max(1, Math.round(passes));
    if(sub && !subCache){
      const weights = new Uint8Array(await loadWeights(variant));
      post({ type: 'progress', stage: 'prepare', message: 'Preparing SubRoFormer on WebGPU' });
      subCache={variant,full:!vocalsOnly,session:await createSubRoformer(weights,variant==='subperc',picks)};
    }
    profile.loadMs = performance.now() - loadStart;
    profile.gpuTransform = Boolean(session?.runPcm);
    if (sub) profile.pipeline = `subroformer-${backend}`;
    else if (session?.runPcm) profile.pipeline = variant === 'scnet' ? 'scnet-gpu' : `${variant}-spectral-gpu`;
    else profile.pipeline = `ort-${backend}${variant in formats ? '-cpu-transforms' : ''}`;
    profile.fallback = backend === 'webgpu' && variant in formats && !profile.gpuTransform;
    const run = variant in formats ? spectralPass(variant as keyof typeof formats, !!session?.runPcm) : separatePass;
    for (let pass = 0; pass < count; pass += 1) {
      // Spread the shifts over half a second; the first pass is unshifted.
      const shift = pass === 0 ? 0 : Math.round((SAMPLE_RATE / 2) * (pass / count));
      const report = (fraction:number, message:string) => {
        post({
          type: 'progress', stage: 'separate', fraction: (pass + fraction) / count,
          message: count > 1 ? `Pass ${pass + 1} of ${count} · ${message}` : message,
        });
      };
      const passStart = performance.now();
      if(subCache) await subPass(subCache.session,pcm,shift,output,report);
      else if (session && ort) await run(session,ort,pcm,shift,picks,all.length,output,report,profile.stages);
      else throw Error('The separation session is unavailable.');
      profile.passMs.push(performance.now() - passStart);
    }
    for (const stem of output) {
      for (let i = 0; i < stem.length; i++) {
        if (!Number.isFinite(stem[i])) throw Error('Invalid audio returned by separator.');
        if (count > 1) stem[i] /= count;
      }
    }
    post({ type: 'progress', stage: 'separate', message: 'Writing stems', fraction: 1 });
    if (vocalsOnly) {
      for (let i = 0; i < pcm.length; i += 1) output[1][i] = pcm[i] - output[0][i];
    }
    profile.totalMs = performance.now() - started;
    for (const key of Object.keys(profile.stages)) profile.stages[key] = +profile.stages[key].toFixed(2);
    post({ type: 'stems', stems: names.map((name, i) => ({ name, blob: stereoWav(output[i]) })), profile });
  } catch (error) {
    // An inference failure may leave the session in a bad state; rebuild it
    // on the next run instead of reusing it.
    sessionCache = null;
    if(subCache){await subCache.session.release();subCache=undefined;}
    await session?.release().catch(() => undefined);
    throw error;
  }
}

worker.onmessage = async ({ data }: MessageEvent<MusicRequest>) => {
  try {
    if (data.task === 'download') {
      await loadWeights(data.variant, true);
      post({ type: 'downloaded' });
    } else if (data.task === 'analyze') {
      post({ type: 'estimate', estimate: await analyzeTrack(data.blob, data.audio) });
    } else {
      await separate(data.blob, data.audio, data.task === 'vocals', data.variant, data.passes ?? 1, !!data.webgpu);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    post({
      type: 'error',
      message: /bad_alloc|out of memory/i.test(message)
        ? 'The browser ran out of memory during separation. Close other tabs or try a smaller model.'
        : message,
    });
  }
};

