import {
  getModel,
  getVariant,
  resolveModelFiles,
  SUPPORTED_MODELS,
  type ModelFileRole,
  type ModelId,
  type ResolvedModelFile,
  type SupportedModel,
  type ModelVariant,
} from './catalog.ts';
import { movableModelKey } from './move-models.ts';
import { MODEL_CACHE_NAME, folderFiles, modelFolder, openSpeechCache, type SpeechCache } from './model-folder.ts';
import { AppError, abortError, isAbortError } from '../app/errors.ts';
import { GraniteEngine, type GraniteProgressEvent } from './granite.ts';
import { CactusModel, WHISTLE_LANGUAGES } from './cactus.ts';
import { TransformersAsrEngine, type SpeechProgressEvent, type WordTiming } from './transformers-asr.ts';
import {
  decodeOmnilingualLogits,
  normalizeOmnilingualAudio,
  parseOmnilingualTokens,
  type OmnilingualTokens,
} from './omnilingual.ts';
import { computeNemoLogMel } from './mel.ts';
import { MUSIC_MODEL_CACHE, MUSIC_MODEL_VARIANTS } from '../audio/music-model.ts';
import {
  QwenTokenizer,
  cleanQwenTranscript,
  qwenAudioTokenLength,
  qwenPrompt,
} from './qwen.ts';
import { computeWhisperLogMel } from './whisper-mel.ts';
import { cpuBatchSupported, tdtBatchSupported } from './batch-policy.ts';
import type { BatchEncoder, TdtBatch } from './tdt-batch.ts';
import { getOrt, type OrtModule } from '../app/ort-runtime.ts';
import { clearPaddleOcrVlStorage, paddleOcrVlStorageBytes, PADDLEOCR_VL_BYTES, PADDLEOCR_VL_CACHE } from '../ocr/paddleocr-vl-storage.ts';
import type { QwenWebGpu } from './qwen-webgpu.ts';
import { ZipformerEngine } from './zipformer.ts';
import { ProfileRecorder, type TranscribeProfile } from './profile.ts';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * ONNX pipelines
 * ─────────────────────────────────────────────────────────────────────────────
 * Supported models use one of two NeMo-style transducer layouts:
 *
 * 1. FUSED TDT — Fluid Speech Pro and Parakeet Redux:
 *    encoder-model / decoder_joint-model, as used by onnx-asr. The decoder and
 *    joint network are one graph:
 *      encoder:      audio_signal [1,128,T], length [1]
 *                 →  outputs [1,1024,T/8], encoded_lengths
 *      decoder_joint: encoder_outputs [1,1024,1], targets [1,1],
 *                     target_length [1], input_states_1/2 [2,1,640]
 *                 →  outputs [1,1,1,8198] (8193 token + 5 duration logits)
 *                    output_states_1/2 [2,1,640]
 *
 * 2. FLUID MINI — split frontend/encoder/decoder/joint:
 *      frontend:     input_features [1,T,128], attention_mask [1,T]
 *                 →  hidden_states [1,T,1024]
 *      encoder:      hidden_states, length
 *                 →  encoder embeddings
 *      decoder:      token [1,1] int64, h_in/c_in [2,1,640]
 *                 →  dec_out, h, c
 *      joint:        encoder_frame, dec_out → 8198 logits
 *
 * 3. ZIPFORMER (Peel Listen 1, src/asr/zipformer.ts):
 *      encoder:      x [1,T,80] fbank, x_lens [1] -> encoder_out [1,T/4,512]
 *      decoder:      y [N,3] int64 -> decoder_out [N,512]
 *      joiner:       encoder_out [N,512], decoder_out [N,512] -> logit [N,500]
 *
 * Fluid Speech Pro is not a seq2seq encoder-decoder and does not use
 * `input_values` / `attention_mask` / a single `logits` output. TENSOR_ALIASES
 * below exists so a renamed export can be adapted without guessing. A true
 * seq2seq export needs a different decoder loop entirely.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export { MODEL_CACHE_NAME };

const CHUNK_SIZE = 32 * 1024 * 1024;
const DOWNLOAD_CONCURRENCY = 4;

const QUOTA_WARNING =
  'The model could not be fully cached because browser storage is full. It will work for this session, but you may need to download it again next time.';
const NO_CACHE_WARNING =
  'This browser does not allow Cache Storage here, so the model cannot be remembered between visits.';

export type Backend = 'webgpu' | 'wasm';

export interface WebGpuStatus {
  supported: boolean;
  maxBufferSize?: number;
  maxStorageBufferBindingSize?: number;
  fallback?: boolean;
  shaderF16?: boolean;
  reason?: string;
}

export interface CacheStatus {
  available: boolean;
  cached: boolean;
  bytes: number;
  filesCached: number;
  filesTotal: number;
  folderBytes: number;
}

export interface StorageInfo {
  available: boolean;
  usage: number;
  quota: number;
  persisted: boolean;
}

export interface DownloadProgress {
  file: string;
  fileLoaded: number;
  fileTotal: number;
  loaded: number;
  total: number;
  /** Bytes fetched from the network so far (cached chunks are excluded). */
  networkLoaded: number;
  /** Smoothed network throughput, or null until enough samples exist. */
  bytesPerSecond: number | null;
  /** Estimated seconds remaining, or null while the rate is unknown. */
  etaSeconds: number | null;
}

export type LoadPhase = 'storage' | 'download' | 'session' | 'ready';

export interface LoadProgress {
  phase: LoadPhase;
  message: string;
  download?: DownloadProgress;
}

export interface TranscribeProgress {
  framesDone: number;
  framesTotal: number;
}

/** FastConformer encoders subsample 10 ms mel frames by 8. */
const TDT_FRAME_SECONDS = 0.08;

export interface TranscribeOptions {
  signal?: AbortSignal;
  onProgress?: (progress: TranscribeProgress) => void;
  /** Partial text for the current segment, updated while decoding. */
  onPartial?: (text: string) => void;
  /** Return per-stage timing and model counters in TranscriptionResult.profile. */
  profile?: boolean;
  /** Internal collector used by nested engines when profiling is active. */
  profiler?: ProfileRecorder;
  /** Internal switch used by warmup to run a silent chunk through the graph. */
  allowSilence?: boolean;
}

export interface TranscriptionResult {
  text: string;
  tokenCount: number;
  frames: number;
  words?: WordTiming[];
  profile?: TranscribeProfile;
}

export interface EngineOptions {
  /** Use segment batching on supported model variants. */
  batchDecoding?: boolean;
  modelId: ModelId;
  variantId: string;
  clean: boolean;
  language?: string;
  useWebGPU: boolean;
  onProgress?: (progress: LoadProgress) => void;
  onWarning?: (message: string) => void;
}

/* -------------------------------------------------------------------------- */
/* Browser capability / storage helpers                                       */
/* -------------------------------------------------------------------------- */

export async function detectWebGPU(): Promise<WebGpuStatus> {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;

  if (!gpu) {
    return {
      supported: false,
      reason: 'This browser does not expose the WebGPU API (navigator.gpu).',
    };
  }

  try {
    // Chrome ignores powerPreference on Windows and logs a console warning for
    // it, so only ask for the high-performance adapter elsewhere.
    const windows = /Windows/i.test(navigator.userAgent);
    const adapter = await gpu.requestAdapter(
      windows ? undefined : { powerPreference: 'high-performance' },
    );
    if (!adapter) {
      return {
        supported: false,
        reason: 'No compatible GPU adapter was returned. The CPU (WASM) backend will be used.',
      };
    }
    return {
      supported: true, shaderF16: adapter.features.has('shader-f16'),
      maxBufferSize: adapter.limits?.maxBufferSize,
      maxStorageBufferBindingSize: adapter.limits?.maxStorageBufferBindingSize,
      fallback: adapter.info?.isFallbackAdapter,
    };
  } catch (error) {
    return {
      supported: false,
      reason: error instanceof Error ? error.message : 'The WebGPU adapter request failed.',
    };
  }
}

export async function requestPersistence(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function getStorageInfo(): Promise<StorageInfo> {
  try {
    if (!navigator.storage?.estimate) {
      return { available: false, usage: 0, quota: 0, persisted: false };
    }

    const estimate = await navigator.storage.estimate();
    const persisted = navigator.storage.persisted
      ? await navigator.storage.persisted()
      : false;

    return {
      available: true,
      usage: estimate.usage ?? 0,
      quota: estimate.quota ?? 0,
      persisted,
    };
  } catch {
    return { available: false, usage: 0, quota: 0, persisted: false };
  }
}

/** A cached model that is not one of the speech models in the catalog. */
export interface OtherCachedModel {
  id: string;
  label: string;
  bytes: number;
  cacheName: string;
  partial?: boolean;
  /** For entries inside transformers-cache: the Hugging Face repo prefix. */
  repo?: string;
  /** For a single file inside a shared cache (one Stem Splitter variant). */
  url?: string;
  /** Secondary line, such as the Hugging Face repo a row came from. */
  detail?: string;
}

const OTHER_CACHE_LABELS: Record<string, string> = {
  'localscribe-woof-v1': 'Underdog Woof voice',
  'localscribe-diarization-v1': 'Speaker detection',
  'localscribe-ocr-v1': 'PP-OCR text recognition',
  'localscribe-cactus-v1': 'Cactus engine',
  'localscribe-htdemucs-v1': 'Stem Splitter (HTDemucs)',
  'localscribe-kale-tiny-v1': 'Kale TTS 1 Tiny',
  'localscribe-layout-v4': 'PP-DocLayoutV4',
  'localscribe-dpdf-v1': 'Noise removal (DPDFNet2)',
  'localscribe-deepfilternet3-v1': 'Noise removal (DeepFilterNet3)',
  'localscribe-voice-isolator-v15-v1': 'Noise removal (Voice Isolator v1.5)',
  'localscribe-pokka-mini-web-v1': 'Pokka Mini Web voice',
  'localscribe-supertonic-v1': 'Supertonic 3 voice',
  'kokoro-voices': 'Kokoro voice styles',
};
const RETIRED_PHONON_REPO = 'tiyuvta/Phonon-2-ONNX';

async function responseBytes(response: Response | undefined): Promise<number> {
  if (!response) return 0;
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > 0) return length;
  return (await response.blob().catch(() => null))?.size ?? 0;
}

/**
 * List every cached model outside the speech catalog: vision, TTS, OCR,
 * separation, and other caches. Entries in the shared transformers-cache are
 * grouped by Hugging Face repo, skipping repos that belong to speech models
 * (those already appear in the downloaded speech models list).
 */
export async function listOtherCachedModels(): Promise<OtherCachedModel[]> {
  const storage = cacheStorage();
  const [names, ocrBytes] = await Promise.all([
    storage?.keys().catch(() => [] as string[]) ?? [],
    paddleOcrVlStorageBytes(),
  ]);
  const rows: OtherCachedModel[] = ocrBytes > 0 ? [{
    id: PADDLEOCR_VL_CACHE, label: 'PaddleOCR-VL 1.8', bytes: ocrBytes, cacheName: PADDLEOCR_VL_CACHE,
    detail: 'Vision Studio text recognition', partial: ocrBytes < PADDLEOCR_VL_BYTES,
  }] : [];
  if (!storage) return rows;
  const speechRepos = new Set(SUPPORTED_MODELS.map((model) => model.repo).filter(Boolean));
  for (const name of names) {
    if (name.startsWith('localscribe-app-')) continue;
    const cache = await storage.open(name).catch(() => null);
    if (!cache) continue;
    const keys = await cache.keys().catch(() => [] as readonly Request[]);
    if (!keys.length) continue;
    if (name === MODEL_CACHE_NAME) {
      const retired = keys.filter((request) =>
        new URL(request.url).pathname.startsWith(`/${RETIRED_PHONON_REPO}/resolve/`));
      if (retired.length) {
        let bytes = 0;
        for (const request of retired) bytes += await responseBytes(await cache.match(request).catch(() => undefined));
        rows.push({
          id: 'retired-phonon-2', label: 'Phonon-2 (retired)', bytes,
          cacheName: name, repo: RETIRED_PHONON_REPO,
        });
      }
      continue;
    }
    if (name === MUSIC_MODEL_CACHE) {
      // One row per separation variant, so each can be deleted on its own.
      for (const request of keys) {
        const variant = Object.values(MUSIC_MODEL_VARIANTS).find((spec) => spec.url === request.url);
        const bytes = await responseBytes(await cache.match(request).catch(() => undefined));
        rows.push({
          id: `${name}:${request.url}`,
          label: variant ? `Stem Splitter · ${variant.label}` : OTHER_CACHE_LABELS[name],
          bytes, cacheName: name, url: request.url, detail: variant && 'precision' in variant ? variant.precision : 'HTDemucs',
        });
      }
      continue;
    }
    if (name === 'transformers-cache') {
      const repos = new Map<string, number>();
      for (const request of keys) {
        const match = new URL(request.url).pathname.match(/^\/([^/]+\/[^/]+)\/resolve\//);
        const repo = match?.[1] ?? 'other';
        if (speechRepos.has(repo)) continue;
        repos.set(repo, (repos.get(repo) ?? 0) + await responseBytes(await cache.match(request).catch(() => undefined)));
      }
      for (const [repo, bytes] of repos) {
        const short = repo.split('/').pop() ?? repo;
        rows.push({ id: `transformers:${repo}`, label: short.replace(/[-_]+/g, ' '), detail: repo, bytes, cacheName: name, repo });
      }
      continue;
    }
    let bytes = 0;
    for (const request of keys) bytes += await responseBytes(await cache.match(request).catch(() => undefined));
    rows.push({ id: name, label: OTHER_CACHE_LABELS[name] ?? name, bytes, cacheName: name });
  }
  return rows.sort((a, b) => b.bytes - a.bytes);
}

/** Delete one row returned by listOtherCachedModels. */
export async function clearOtherCachedModel(row: Pick<OtherCachedModel, 'cacheName' | 'repo' | 'url'>): Promise<void> {
  if (row.cacheName === PADDLEOCR_VL_CACHE) return clearPaddleOcrVlStorage();
  const storage = cacheStorage();
  if (!storage) return;
  if (row.url) {
    const cache = await storage.open(row.cacheName).catch(() => null);
    await cache?.delete(row.url);
    return;
  }
  if (!row.repo) {
    await storage.delete(row.cacheName);
    return;
  }
  const cache = await storage.open(row.cacheName).catch(() => null);
  if (!cache) return;
  const prefix = `/${row.repo}/resolve/`;
  const keys = await cache.keys();
  await Promise.all(keys.filter((request) => new URL(request.url).pathname.startsWith(prefix)).map((request) => cache.delete(request)));
}

export async function clearModelCache(): Promise<void> {
  const storage = cacheStorage();
  if (!storage) return;
  await Promise.all([
    storage.delete(MODEL_CACHE_NAME),
    storage.delete('transformers-cache'),
    storage.delete(MUSIC_MODEL_CACHE),
    storage.delete('kokoro-voices'),
  ]);
}

/**
 * Remove one model family from the shared cache. All variants are included
 * because Fluid Speech Pro's clean graphs share the same weight files.
 */
export async function clearModelCacheFor(modelId: ModelId, folder: FileSystemDirectoryHandle | null = null): Promise<void> {
  const model = getModel(modelId);
  const transformers = usesTransformersCache(model);
  const cache = await openSpeechCache(transformers ? 'transformers' : 'speech', folder);
  if (!cache) return;
  const urls = new Set<string>();
  for (const clean of model.cleanMode ? [false, true] : [false]) {
    for (const variant of model.variants) {
      for (const file of resolveModelFiles(modelId, variant.id, clean)) urls.add(file.url);
    }
  }

  const keys = await cache.keys();
  const prefix = `https://huggingface.co/${model.repo}/resolve/`;
  await Promise.all(keys.filter(key => {
    if (transformers) return key.startsWith(prefix) || urls.has(key);
    return urls.has(key.replace(/::(?:complete|chunk:\d+)$/, ''));
  }).map(key => cache.delete(key)));
}

function usesTransformersCache(model: SupportedModel): boolean {
  return model.pipeline === 'granite-speech' || model.pipeline === 'moonshine' || model.pipeline === 'whisper';
}

export async function getModelCacheStatus(
  modelId: ModelId,
  variantId: string,
  clean: boolean,
): Promise<CacheStatus> {
  const { statuses } = await scanModelCaches([{ modelId, variantId, clean }]);
  return statuses[0];
}

export interface ModelCacheRequest {
  modelId: ModelId;
  variantId: string;
  clean: boolean;
}

// One snapshot per store. Count shared tokenizers and weights once in the
// library total, while each variant still shows everything it needs.
export async function scanModelCaches(requests: readonly ModelCacheRequest[]) {
  const { directory } = await modelFolder();
  const statuses: CacheStatus[] = new Array(requests.length);
  let total = 0;
  let folderBytes = 0;
  let canMove = false;
  await Promise.all((['speech', 'transformers'] as const).map(async store => {
    const transformers = store === 'transformers';
    const targets = requests.flatMap(({ modelId, variantId, clean }, index) =>
      usesTransformersCache(getModel(modelId)) === transformers
        ? [{ index, specs: resolveModelFiles(modelId, variantId, clean) }]
        : []);
    if (!targets.length) return;
    const cache = await openSpeechCache(store, directory);
    const browserKeys = new Set((await cache?.browser?.keys().catch(() => []) ?? []).map(key => key.url));
    if (directory && [...browserKeys].some(key => movableModelKey(store, key))) canMove = true;
    const files = directory ? await folderFiles(directory, store) : new Map<string, FileSystemFileHandle>();
    const sizes = new Map<string, number>();
    // A single model lookup should never stat every model on a large drive.
    const wanted = new Set(targets.flatMap(target => target.specs.map(spec => spec.url)));
    const entries = [...files].filter(([key]) => wanted.has(key.replace(/::chunk:\d+$/, '')));
    for (let i = 0; i < entries.length; i += 12) {
      await Promise.all(entries.slice(i, i + 12).map(async ([key, handle]) => {
        const file = await handle.getFile().catch(() => null);
        if (file?.size) sizes.set(key, file.size);
      }));
    }
    const has = (key: string) => files.has(key) || browserKeys.has(key);
    const counted = new Set<string>();
    for (const { specs, index } of targets) {
      const status: CacheStatus = {
        available: Boolean(cache), cached: false, bytes: 0, filesCached: 0, filesTotal: specs.length, folderBytes: 0,
      };
      statuses[index] = status;
      if (!cache) continue;
      const count = (key: string, bytes: number) => {
        status.bytes += bytes;
        status.folderBytes += sizes.get(key) ?? 0;
        if (!counted.has(key)) {
          counted.add(key);
          total += bytes;
          folderBytes += sizes.get(key) ?? 0;
        }
      };
      let weights = false;
      for (const spec of specs) {
        const url = spec.url;
        if (transformers) {
          if (!has(url)) continue;
          const bytes = sizes.get(url) ?? await responseBytes(await cache.match(url).catch(() => undefined));
          if (!bytes) continue;
          count(url, bytes);
          status.filesCached++;
          if (/\.onnx(?:_data)?(?:$|\?)/i.test(url)) weights = true;
          continue;
        }
        const manifest = has(completeKey(url)) ? await readManifest(cache, url) : null;
        if (manifest?.chunks === 0 && has(url)) {
          const bytes = sizes.get(url) ?? (browserKeys.has(url) ? manifest.size : 0);
          count(url, bytes);
          if (bytes === manifest.size) status.filesCached++;
          continue;
        }
        const size = manifest?.size ?? spec.size;
        const chunks = Math.ceil(size / CHUNK_SIZE);
        let complete = Boolean(manifest?.chunks);
        for (let i = 0; i < chunks; i++) {
          const key = chunkKey(url, i);
          const expected = Math.min(CHUNK_SIZE, size - i * CHUNK_SIZE);
          if (!has(key)) {
            complete = false;
            continue;
          }
          const bytes = sizes.get(key) ?? (manifest && browserKeys.has(key)
            ? expected
            : await responseBytes(await cache.match(key).catch(() => undefined)));
          count(key, bytes);
          if (bytes !== expected) complete = false;
        }
        if (complete) status.filesCached++;
      }
      status.cached = status.filesCached === specs.length;
      // Config files shared with another variant alone are not a partial download.
      if (transformers && !weights && !status.cached) {
        status.filesCached = status.bytes = status.folderBytes = 0;
      }
    }
  }));
  return { statuses, total, folderBytes, canMove };
}

/* -------------------------------------------------------------------------- */
/* Cache API + resumable model downloads                                      */
/* -------------------------------------------------------------------------- */

interface CachedManifest {
  size: number;
  chunkSize: number;
  chunks: number;
}

type ModelData = Blob | Uint8Array;

interface LoadedFile {
  data: ModelData;
  size: number;
  cached: boolean;
  /** Bytes fetched from the network for this file. */
  networkLoaded: number;
  warning?: string;
}

type FileProgress = (loaded: number, total: number, networkLoaded: number) => void;

async function modelDataToText(data: ModelData): Promise<string> {
  if (data instanceof Uint8Array) return new TextDecoder().decode(data);
  return data.text();
}

async function modelDataToArrayBuffer(data: ModelData): Promise<ArrayBuffer> {
  if (data instanceof Uint8Array) {
    return data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength,
    ) as ArrayBuffer;
  }
  return data.arrayBuffer();
}

/**
 * Smoothed download rate over a rolling window. Progress events are frequent
 * enough (roughly 1 MB while a 32 MB chunk is streaming) that the estimate is
 * useful within a few seconds. Cached bytes are deliberately excluded by the
 * caller so a resumed download is not reported at a fake speed.
 */
class DownloadRateMeter {
  private samples: Array<{ time: number; bytes: number }> = [];
  private lastRate: number | null = null;
  private lastRateTime = 0;

  update(bytes: number): number | null {
    if (bytes <= 0) return this.lastRate;

    const now = performance.now();
    this.samples.push({ time: now, bytes });

    // Keep a 6-second window; at least two samples are needed for a delta.
    while (this.samples.length > 2 && now - this.samples[0].time > 6_000) {
      this.samples.shift();
    }

    const oldest = this.samples[0];
    const stable = this.samples.find((sample) => now - sample.time >= 1_000) ?? oldest;
    const elapsed = (now - stable.time) / 1_000;
    const delta = bytes - stable.bytes;

    if (elapsed >= 1 && delta > 0) {
      this.lastRate = delta / elapsed;
      this.lastRateTime = now;
    }

    // Keep the last useful number through a short stall instead of flickering.
    return this.lastRate && now - this.lastRateTime < 10_000 ? this.lastRate : null;
  }
}

function cacheStorage(): CacheStorage | null {
  try {
    return typeof caches === 'undefined' ? null : caches;
  } catch {
    return null;
  }
}

function completeKey(url: string): string {
  return `${url}::complete`;
}

function chunkKey(url: string, index: number): string {
  return `${url}::chunk:${index}`;
}

async function readManifest(cache: SpeechCache, url: string): Promise<CachedManifest | null> {
  try {
    const response = await cache.match(completeKey(url));
    if (!response) return null;
    const data = (await response.json()) as Partial<CachedManifest>;
    if (
      typeof data.size !== 'number' || !Number.isSafeInteger(data.size) ||
      typeof data.chunkSize !== 'number' || !Number.isSafeInteger(data.chunkSize) ||
      typeof data.chunks !== 'number' || !Number.isSafeInteger(data.chunks) ||
      data.size <= 0 || data.size >= 2_000_000_000 ||
      data.chunkSize <= 0 ||
      (data.chunks !== 0 && (data.chunkSize !== CHUNK_SIZE || data.chunks !== Math.ceil(data.size / CHUNK_SIZE)))
    ) {
      return null;
    }
    return { size: data.size, chunkSize: data.chunkSize, chunks: data.chunks };
  } catch {
    return null;
  }
}

/**
 * Chrome can throw `NotReadableError` when a Cache Storage entry is backed by
 * a file that was evicted, moved, or lost permission. The cache metadata still
 * exists, but reading the response body fails. Treat that (and the other
 * storage-read failures) as a corrupt cache entry rather than a model error.
 */
function isUnreadableStorageError(error: unknown): boolean {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    if (
      error.name === 'NotReadableError' ||
      error.name === 'DataError' ||
      error.name === 'InvalidStateError' ||
      error.name === 'UnknownError'
    ) {
      return true;
    }
  }

  return (
    error instanceof Error &&
    /could not be read|file was acquired|not readable/i.test(error.message)
  );
}

function hasUnreadableStorageCause(error: unknown, depth = 0): boolean {
  if (depth > 4 || !error) return false;
  if (isUnreadableStorageError(error)) return true;

  const cause = (error as { cause?: unknown }).cause;
  return cause ? hasUnreadableStorageCause(cause, depth + 1) : false;
}

async function readCachedFile(
  cache: SpeechCache,
  url: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<Blob | null> {
  try {
    const manifest = await readManifest(cache, url);
    if (!manifest) return null;

    // Whole-file fallback used when the host does not support Range requests.
    if (manifest.chunks === 0) {
      const blob = await cache.blob(url);
      if (!blob) return null;
      if (blob.size !== manifest.size) return null;
      onProgress?.(blob.size, blob.size);
      return blob;
    }

    const parts: Blob[] = [];
    const readChunk = async (index: number): Promise<Blob | null> => {
      const blob = await cache.blob(chunkKey(url, index));
      if (!blob) return null;
      const expected = Math.min(manifest.chunkSize, manifest.size - index * manifest.chunkSize);
      return blob.size === expected ? blob : null;
    };

    // Read a few chunks at a time. The Cache API can serve these in parallel,
    // and limiting the batch keeps a multi-GB model from materializing every
    // blob at once.
    for (let start = 0; start < manifest.chunks; start += 4) {
      const end = Math.min(start + 4, manifest.chunks);
      const batch = await Promise.all(
        Array.from({ length: end - start }, (_, offset) => readChunk(start + offset)),
      );
      if (batch.some((blob) => !blob)) return null;
      parts.push(...(batch as Blob[]));
    }

    const blob = new Blob(parts);
    if (blob.size !== manifest.size) return null;
    onProgress?.(blob.size, blob.size);
    return blob;
  } catch (error) {
    if (isUnreadableStorageError(error)) {
      // Drop the bad entry so the normal download path can replace it.
      await deleteCachedFile(cache, url);
    }
    return null;
  }
}

async function deleteCachedFile(cache: SpeechCache, url: string): Promise<void> {
  try {
    const requests = await cache.keys();
    const prefix = `${url}::`;
    await Promise.all(
      requests
        .filter(key => key.startsWith(prefix) || key === url)
        .map(key => cache.delete(key)),
    );
  } catch {
    // Cache eviction is best effort.
  }
}

async function fetchRemoteSize(url: string, signal?: AbortSignal): Promise<number | null> {
  try {
    const head = await fetch(url, {
      method: 'HEAD',
      credentials: 'omit',
      signal,
      cache: 'no-store',
    });

    if (head.ok) {
      const length = Number(head.headers.get('content-length'));
      if (Number.isFinite(length) && length > 0) return length;
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
  }

  try {
    const probe = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      credentials: 'omit',
      signal,
      cache: 'no-store',
    });

    if (probe.status === 206) {
      const contentRange = probe.headers.get('content-range');
      await probe.body?.cancel().catch(() => undefined);
      const match = contentRange?.match(/\/(\d+)\s*$/);
      if (match) {
        const size = Number(match[1]);
        if (Number.isFinite(size) && size > 0) return size;
      }
    } else {
      await probe.body?.cancel().catch(() => undefined);
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
  }

  return null;
}

async function loadFile(
  spec: ResolvedModelFile,
  cache: SpeechCache | null,
  onProgress: FileProgress,
  signal?: AbortSignal,
  memoryOnly = false,
): Promise<LoadedFile> {

  if (cache) {
    const cached = await readCachedFile(cache, spec.url, (loaded, total) => {
      onProgress(loaded, total, 0);
    });
    if (cached) {
      return { data: cached, size: cached.size, cached: true, networkLoaded: 0 };
    }
    // Do not delete partial chunks here. A file interrupted before its
    // completion manifest was written should resume from the chunks that are
    // already cached; downloadInChunks() verifies and fills only the gaps.
  }

  // Several catalog sizes are rounded (for example an 8,586-byte decoder
  // graph listed as 8,590), so the served length is authoritative. Resolve it
  // before choosing chunk boundaries.
  const total = (await fetchRemoteSize(spec.url, signal)) ?? spec.size;
  if (!Number.isFinite(total) || total <= 0) {
    throw new AppError(`Could not determine the size of ${spec.name}.`, {
      code: 'DOWNLOAD_BAD_SIZE',
      hint: 'Check your connection and try again.',
    });
  }

  onProgress(0, total, 0);

  try {
    if (memoryOnly) {
      return await downloadToMemory(spec.url, total, onProgress, signal);
    }
    return await downloadInChunks(cache, spec.url, total, onProgress, signal);
  } catch (error) {
    if (isAbortError(error) || error instanceof AppError) throw error;
    throw new AppError(`Could not download ${spec.name} from Hugging Face.`, {
      code: 'DOWNLOAD_FAILED',
      cause: error,
      hint: memoryOnly
        ? 'The browser could not keep the model in memory. Close other tabs and try a smaller model.'
        : 'Check your connection, allow huggingface.co through any ad blocker, then retry. Completed chunks are kept, so the download resumes where it stopped.',
    });
  }
}

/**
 * Read a Range response incrementally. Reading the 32 MB chunk as a stream
 * (instead of one arrayBuffer()) is what makes the speed and ETA update while
 * a chunk is arriving rather than jumping once per chunk.
 */
async function readRangeResponse(
  response: Response,
  onBytes: (received: number) => void,
  signal?: AbortSignal,
): Promise<{ blob: Blob; size: number }> {
  if (!response.body) {
    const blob = await response.blob();
    onBytes(blob.size);
    return { blob, size: blob.size };
  }

  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let size = 0;
  let reported = 0;
  let lastReportTime = 0;

  const report = (force = false) => {
    const now = performance.now();
    if (
      force ||
      size - reported >= 1_000_000 ||
      now - lastReportTime >= 250
    ) {
      reported = size;
      lastReportTime = now;
      onBytes(size);
    }
  };

  while (true) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => undefined);
      throw abortError();
    }

    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value as unknown as BlobPart);
    size += value.byteLength;
    report();
  }

  report(true);
  return { blob: new Blob(chunks), size };
}

async function readResponseBytes(
  response: Response,
  onBytes: (received: number) => void,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    onBytes(bytes.byteLength);
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  while (true) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => undefined);
      throw abortError();
    }

    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    onBytes(size);
  }

  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

class RangeUnsupportedError extends Error {}

/**
 * No-cache download used when Cache Storage is unreadable. The result is a
 * plain in-memory Uint8Array, so ONNX Runtime never has to open a browser-
 * backed blob. Chunks are fetched four at a time and written into the final
 * buffer, so there is no second contiguous copy at the end.
 */
async function downloadToMemory(
  url: string,
  total: number,
  onProgress: FileProgress,
  signal?: AbortSignal,
): Promise<LoadedFile> {
  const chunkCount = Math.ceil(total / CHUNK_SIZE);
  let data: Uint8Array;

  try {
    data = new Uint8Array(total);
  } catch {
    throw new AppError(
      `This model needs ${Math.round(total / 1_000_000)} MB of contiguous memory, which the browser could not allocate.`,
      {
        code: 'MODEL_TOO_LARGE',
        hint: 'Use the Compact variant or a smaller model, and close other tabs.',
      },
    );
  }

  const controller = new AbortController();
  const forwardAbort = () => controller.abort();

  if (signal) {
    if (signal.aborted) throw abortError();
    signal.addEventListener('abort', forwardAbort, { once: true });
  }

  let completedBytes = 0;
  let inFlightBytes = 0;

  const report = (): void => {
    const loaded = Math.min(total, completedBytes + inFlightBytes);
    onProgress(loaded, total, loaded);
  };

  const loadChunk = async (index: number): Promise<void> => {
    if (controller.signal.aborted) throw abortError();

    const expected = Math.min(CHUNK_SIZE, total - index * CHUNK_SIZE);
    if (expected <= 0) return;

    const start = index * CHUNK_SIZE;
    const end = start + expected - 1;
    const response = await fetch(url, {
      headers: { Range: `bytes=${start}-${end}` },
      credentials: 'omit',
      signal: controller.signal,
      cache: 'no-store',
    });

    if (response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 200) throw new RangeUnsupportedError();
      throw new AppError(`Hugging Face returned HTTP ${response.status}.`, {
        code: 'DOWNLOAD_HTTP_ERROR',
        hint: 'The model repository may be unavailable. Try again in a moment.',
      });
    }

    let receivedForChunk = 0;
    const bytes = await readResponseBytes(
      response,
      (received) => {
        inFlightBytes += received - receivedForChunk;
        receivedForChunk = received;
        report();
      },
      controller.signal,
    );

    inFlightBytes -= receivedForChunk;

    if (bytes.byteLength !== expected) {
      throw new AppError('A model download chunk was incomplete.', {
        code: 'DOWNLOAD_INCOMPLETE',
        hint: 'Retry the download.',
      });
    }

    data.set(bytes, index * CHUNK_SIZE);
    completedBytes += expected;
    report();
  };

  let nextIndex = 0;
  let rangeUnsupported = false;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= chunkCount) return;

      try {
        await loadChunk(index);
      } catch (error) {
        if (error instanceof RangeUnsupportedError) rangeUnsupported = true;
        controller.abort();
        throw error;
      }
    }
  };

  const concurrency = Math.min(DOWNLOAD_CONCURRENCY, chunkCount);
  const results = await Promise.allSettled(
    Array.from({ length: concurrency }, () => worker()),
  );

  signal?.removeEventListener('abort', forwardAbort);

  if (rangeUnsupported) {
    const whole = await fetch(url, {
      credentials: 'omit',
      signal,
      cache: 'no-store',
    });
    if (!whole.ok) {
      throw new AppError(`Hugging Face returned HTTP ${whole.status}.`, {
        code: 'DOWNLOAD_HTTP_ERROR',
        hint: 'The model repository may be unavailable. Try again in a moment.',
      });
    }
    const bytes = await readResponseBytes(
      whole,
      (received) => onProgress(received, received, received),
      signal,
    );
    return {
      data: bytes,
      size: bytes.byteLength,
      cached: false,
      networkLoaded: bytes.byteLength,
    };
  }

  if (signal?.aborted) throw abortError();

  const failure = results.find(
    (result) => result.status === 'rejected' && !isAbortError(result.reason),
  );
  if (failure?.status === 'rejected') throw failure.reason;

  if (results.some((result) => result.status === 'rejected')) {
    throw abortError();
  }

  return {
    data,
    size: data.byteLength,
    cached: false,
    networkLoaded: completedBytes,
  };
}

async function downloadInChunks(
  cache: SpeechCache | null,
  url: string,
  total: number,
  onProgress: FileProgress,
  signal?: AbortSignal,
): Promise<LoadedFile> {
  const chunkCount = Math.ceil(total / CHUNK_SIZE);
  const parts = new Array<Blob | null>(chunkCount).fill(null);
  let completedBytes = 0;
  let networkLoaded = 0;
  let inFlightBytes = 0;
  let cacheEnabled = cache !== null;
  let warning: string | undefined = cache ? undefined : NO_CACHE_WARNING;

  const controller = new AbortController();
  const forwardAbort = () => controller.abort();

  if (signal) {
    if (signal.aborted) throw abortError();
    signal.addEventListener('abort', forwardAbort, { once: true });
  }

  const report = (): void => {
    onProgress(
      Math.min(total, completedBytes + inFlightBytes),
      total,
      Math.min(total, networkLoaded + inFlightBytes),
    );
  };

  const loadChunk = async (index: number): Promise<void> => {
    if (controller.signal.aborted) throw abortError();

    const expected = Math.min(CHUNK_SIZE, total - index * CHUNK_SIZE);
    if (expected <= 0) return;

    let part: Blob | null = null;

    if (cache) {
      try {
        const candidate = await cache.blob(chunkKey(url, index));
        if (candidate) {
          if (candidate.size === expected) part = candidate;
          else await cache.delete(chunkKey(url, index)).catch(() => undefined);
        }
      } catch (error) {
        if (isUnreadableStorageError(error)) {
          await cache.delete(chunkKey(url, index)).catch(() => undefined);
        }
      }
    }

    let fromNetwork = false;

    if (!part) {
      const start = index * CHUNK_SIZE;
      const end = start + expected - 1;
      const response = await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        credentials: 'omit',
        signal: controller.signal,
        cache: 'no-store',
      });

      if (response.status !== 206) {
        await response.body?.cancel().catch(() => undefined);

        // The HF/Xet CDN supports Range today, but a proxy or a future mirror
        // may not. Fall back to one streaming request rather than failing.
        if (response.status === 200) throw new RangeUnsupportedError();
        throw new AppError(`Hugging Face returned HTTP ${response.status}.`, {
          code: 'DOWNLOAD_HTTP_ERROR',
          hint: 'The model repository may be unavailable. Try again in a moment.',
        });
      }

      let receivedForChunk = 0;
      const received = await readRangeResponse(
        response,
        (receivedBytes) => {
          inFlightBytes += receivedBytes - receivedForChunk;
          receivedForChunk = receivedBytes;
          report();
        },
        controller.signal,
      );

      inFlightBytes -= receivedForChunk;

      if (received.size !== expected) {
        throw new AppError('A model download chunk was incomplete.', {
          code: 'DOWNLOAD_INCOMPLETE',
          hint: 'Retry the download; completed chunks are kept.',
        });
      }

      part = received.blob;
      networkLoaded += received.size;
      fromNetwork = true;
    }

    parts[index] = part;
    completedBytes += expected;
    report();

    if (fromNetwork && cache && cacheEnabled) {
      try {
        await cache.put(chunkKey(url, index), new Response(part, { headers: { 'content-length': String(part.size) } }));
      } catch (error) {
        cacheEnabled = false;
        if (!cache.folder) warning = isQuotaError(error) ? QUOTA_WARNING : NO_CACHE_WARNING;
      }
    }
  };

  let nextIndex = 0;
  let rangeUnsupported = false;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= chunkCount) return;

      try {
        await loadChunk(index);
      } catch (error) {
        if (error instanceof RangeUnsupportedError) rangeUnsupported = true;
        controller.abort();
        throw error;
      }
    }
  };

  const concurrency = Math.min(DOWNLOAD_CONCURRENCY, chunkCount);
  const results = await Promise.allSettled(
    Array.from({ length: concurrency }, () => worker()),
  );

  signal?.removeEventListener('abort', forwardAbort);

  if (rangeUnsupported) {
    return downloadWholeFile(cache, url, total, onProgress, signal);
  }

  if (signal?.aborted) throw abortError();

  const failure = results.find(
    (result) => result.status === 'rejected' && !isAbortError(result.reason),
  );
  if (failure?.status === 'rejected') throw failure.reason;

  if (results.some((result) => result.status === 'rejected')) {
    throw abortError();
  }

  const ordered: Blob[] = [];
  for (const part of parts) {
    if (!part) {
      if (cache) await deleteCachedFile(cache, url);
      throw new AppError('The downloaded model file has the wrong size.', {
        code: 'DOWNLOAD_SIZE_MISMATCH',
        hint: 'Clear the cached model and try again.',
      });
    }
    ordered.push(part);
  }

  const blob = new Blob(ordered);

  if (blob.size !== total) {
    if (cache) await deleteCachedFile(cache, url);
    throw new AppError('The downloaded model file has the wrong size.', {
      code: 'DOWNLOAD_SIZE_MISMATCH',
      hint: 'Clear the cached model and try again.',
    });
  }

  if (cache && cacheEnabled) {
    try {
      const manifest: CachedManifest = {
        size: blob.size,
        chunkSize: CHUNK_SIZE,
        chunks: chunkCount,
      };
      await cache.put(completeKey(url), new Response(JSON.stringify(manifest)));
    } catch (error) {
      if (!cache.folder) warning = isQuotaError(error) ? QUOTA_WARNING : NO_CACHE_WARNING;
      cacheEnabled = false;
    }
  }

  return { data: blob, size: blob.size, cached: cacheEnabled, networkLoaded, warning };
}

/**
 * Fallback for servers that ignore Range headers. If Cache Storage is
 * available the response is streamed straight into it (never into a giant
 * ArrayBuffer); otherwise it is collected into memory as a best effort.
 */
async function downloadWholeFile(
  cache: SpeechCache | null,
  url: string,
  totalHint: number,
  onProgress: FileProgress,
  signal?: AbortSignal,
): Promise<LoadedFile> {
  const response = await fetch(url, {
    credentials: 'omit',
    signal,
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new AppError(`Hugging Face returned HTTP ${response.status}.`, {
      code: 'DOWNLOAD_HTTP_ERROR',
      hint: 'The model repository may be unavailable. Try again in a moment.',
    });
  }

  const total = Number(response.headers.get('content-length')) || totalHint;
  let loaded = 0;

  if (!response.body) {
    const blob = await response.blob();
    onProgress(blob.size, blob.size, blob.size);
    return {
      data: blob,
      size: blob.size,
      cached: false,
      networkLoaded: blob.size,
      warning: NO_CACHE_WARNING,
    };
  }

  if (!cache) {
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];

    while (true) {
      if (signal?.aborted) throw abortError();
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value as unknown as BlobPart);
      loaded += value.byteLength;
      onProgress(loaded, total, loaded);
    }

    const blob = new Blob(chunks);
    return {
      data: blob,
      size: blob.size,
      cached: false,
      networkLoaded: loaded,
      warning: NO_CACHE_WARNING,
    };
  }

  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        loaded += chunk.byteLength;
        onProgress(Math.min(loaded, total), total, loaded);
        controller.enqueue(chunk);
      },
    }),
  );

  try {
    await cache.put(url, new Response(counted, { headers: { 'content-type': 'application/octet-stream' } }));
    const blob = await cache.blob(url);
    if (!blob) throw new Error('The model response was not stored.');
    const manifest: CachedManifest = {
      size: blob.size,
      chunkSize: blob.size,
      chunks: 0,
    };
    await cache.put(completeKey(url), new Response(JSON.stringify(manifest)));

    return { data: blob, size: blob.size, cached: true, networkLoaded: loaded };
  } catch (error) {
    if (cache.folder) {
      throw new AppError('Could not save the model in the selected folder.', {
        code: 'CACHE_WRITE_FAILED', cause: error,
        hint: 'Check disk space or reconnect the folder in Models > Storage.',
      });
    }
    if (isQuotaError(error)) {
      throw new AppError('There is not enough browser storage for this model.', {
        code: 'QUOTA_EXCEEDED',
        cause: error,
        hint: 'Free up disk space, choose the Compact model, or clear the cached model and try again.',
      });
    }
    throw new AppError('The browser could not store the downloaded model.', {
      code: 'CACHE_WRITE_FAILED',
      cause: error,
      hint: 'Free up disk space or try a different browser.',
    });
  }
}

function isQuotaError(error: unknown): boolean {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    return error.name === 'QuotaExceededError' || error.code === 22;
  }
  return error instanceof Error && /quota|storage/i.test(error.message);
}

/* -------------------------------------------------------------------------- */
/* Vocabulary / token decoding                                                */
/* -------------------------------------------------------------------------- */

const BYTE_TOKEN = /^<0x([0-9a-fA-F]{2})>$/;

export class VocabularyTokenizer {
  readonly tokens: string[];
  readonly size: number;
  readonly blankId: number;
  private readonly decoder = new TextDecoder();
  private readonly skipIds: ReadonlySet<number>;
  private readonly spaceReplacement: string;

  constructor(
    vocabText: string,
    options: {
      blankId?: number;
      skipIds?: Iterable<number>;
      spaceReplacement?: string;
    } = {},
  ) {
    const tokens: string[] = [];
    let blankId = options.blankId ?? -1;
    this.skipIds = new Set(options.skipIds ?? []);
    this.spaceReplacement = options.spaceReplacement ?? '\u2581';

    for (const rawLine of vocabText.split(/\r?\n/)) {
      const line = rawLine.replace(/\r$/, '');
      if (!line) continue;

      let token = line;
      let id = tokens.length;

      // The official vocab is "token id" separated by a single space.
      const lastSpace = line.lastIndexOf(' ');
      if (lastSpace > 0 && /^\d+$/.test(line.slice(lastSpace + 1))) {
        id = Number(line.slice(lastSpace + 1));
        token = line.slice(0, lastSpace);
      } else {
        // Be tolerant of an "id token" file too.
        const firstSpace = line.indexOf(' ');
        if (firstSpace > 0 && /^\d+$/.test(line.slice(0, firstSpace))) {
          id = Number(line.slice(0, firstSpace));
          token = line.slice(firstSpace + 1);
        }
      }

      while (tokens.length < id) tokens.push('');
      tokens[id] = token;

      if (token === '<blk>' && blankId < 0) blankId = id;
    }

    if (tokens.length < 2) {
      throw new AppError('The model vocabulary could not be read.', {
        code: 'VOCAB_INVALID',
        hint: 'The downloaded vocab.txt looks invalid. Clear the cached model and try again.',
      });
    }

    this.tokens = tokens;
    this.size = tokens.length;
    this.blankId = blankId >= 0 ? blankId : tokens.length - 1;
  }

  /**
   * Build a tokenizer from a Hugging Face tokenizer.json. Fluid Speech Mini
   * ships this format (Parakeet vocabulary) instead of a vocab.txt.
   */
  static fromTokenizerJson(
    text: string,
    options: { blankId: number; padId?: number },
  ): VocabularyTokenizer {
    try {
      const data = JSON.parse(text) as {
        model?: { vocab?: Record<string, number> };
        added_tokens?: Array<{ id: number; content: string; special?: boolean }>;
        decoder?: { replacement?: string };
      };
      const vocab = data.model?.vocab ?? {};
      const added = data.added_tokens ?? [];
      const maxId = Math.max(
        -1,
        ...Object.values(vocab).filter((id): id is number => Number.isInteger(id)),
        ...added.map((token) => token.id),
      );

      if (maxId < 1) throw new Error('empty tokenizer vocabulary');

      const tokens = new Array<string>(maxId + 1).fill('');
      for (const [token, id] of Object.entries(vocab)) {
        if (Number.isInteger(id) && id >= 0) tokens[id] = token;
      }

      const skipIds = new Set<number>([options.blankId]);
      if (options.padId !== undefined) skipIds.add(options.padId);
      for (const token of added) {
        tokens[token.id] = token.content;
        if (token.special) skipIds.add(token.id);
      }

      const lines = tokens
        .map((token, id) => (token ? `${token} ${id}` : ''))
        .filter(Boolean)
        .join('\n');

      return new VocabularyTokenizer(lines, {
        blankId: options.blankId,
        skipIds,
        spaceReplacement: data.decoder?.replacement ?? '\u2581',
      });
    } catch (error) {
      throw new AppError('The model tokenizer could not be read.', {
        code: 'VOCAB_INVALID',
        cause: error,
        hint: 'The downloaded tokenizer.json looks invalid. Clear the cached model and try again.',
      });
    }
  }

  /**
   * Word timings from TDT tokens and the encoder frame each was emitted at.
   * SentencePiece marks a word start with the space replacement character.
   */
  wordTimings(ids: readonly number[], frames: readonly number[], frameSeconds: number, lastFrame: number): WordTiming[] {
    const words: { ids: number[]; frame: number }[] = [];
    ids.forEach((id, index) => {
      if (this.skipIds.has(id)) return;
      const raw = this.tokens[id] ?? '';
      if (!raw || raw === '<blk>') return;
      const startsWord = raw.startsWith(this.spaceReplacement) || !words.length;
      if (startsWord) words.push({ ids: [id], frame: frames[index] ?? 0 });
      else words[words.length - 1].ids.push(id);
    });
    return words
      .map((word, index) => ({
        text: this.decode(word.ids).trim(),
        start: word.frame * frameSeconds,
        end: ((words[index + 1]?.frame ?? lastFrame) || word.frame + 1) * frameSeconds,
      }))
      .filter((word) => word.text.length > 0);
  }

  decode(ids: readonly number[]): string {
    let text = '';
    const pendingBytes: number[] = [];

    const flushBytes = () => {
      if (!pendingBytes.length) return;
      text += this.decoder.decode(Uint8Array.from(pendingBytes));
      pendingBytes.length = 0;
    };

    for (const id of ids) {
      if (this.skipIds.has(id)) continue;
      const raw = this.tokens[id];
      if (!raw) continue;

      const byte = raw.match(BYTE_TOKEN);
      if (byte) {
        pendingBytes.push(Number.parseInt(byte[1], 16));
        continue;
      }

      flushBytes();

      if (
        raw === '<blk>' ||
        raw === '<pad>' ||
        raw === '<s>' ||
        raw === '</s>' ||
        raw === '<unk>' ||
        (raw.startsWith('<|') && raw.endsWith('|>'))
      ) {
        continue;
      }

      text += this.spaceReplacement ? raw.split(this.spaceReplacement).join(' ') : raw;
    }

    flushBytes();
    return text.replace(/\s+/g, ' ').trim();
  }
}

/* -------------------------------------------------------------------------- */
/* ONNX Runtime setup                                                         */
/* -------------------------------------------------------------------------- */

type OrtSession = import('onnxruntime-web').InferenceSession;
type OrtTensor = import('onnxruntime-web').Tensor;
type SessionOptions = NonNullable<Parameters<OrtModule['InferenceSession']['create']>[1]>;

interface OrtNodeMetadata {
  name: string;
  type?: string;
  /** ONNX Runtime Web reports input shapes as `shape`; older builds use `dimensions`. */
  shape?: readonly (number | string)[];
  dimensions?: readonly (number | string)[];
}

/* -------------------------------------------------------------------------- */
/* Tensor names and configuration                                             */
/* -------------------------------------------------------------------------- */

interface TensorNames {
  encoderAudio: string;
  encoderLength?: string;
  encoderOut: string;
  encoderOutLengths?: string;
  decoderEncoder: string;
  decoderTargets: string;
  decoderTargetLength?: string;
  decoderState1: string;
  decoderState2: string;
  decoderOut: string;
  decoderState1Out: string;
  decoderState2Out: string;
}

/**
 * Change these aliases if the FluidVoice export renames tensors.
 *
 * `attention_mask` is only a name fallback. This TDT export uses a scalar
 * `length` [1], not a seq2seq attention mask [1, T]. If a future export really
 * expects `attention_mask`, makeLengthTensor() must build a mask instead.
 */
const TENSOR_ALIASES = {
  encoderAudio: ['audio_signal', 'input_values', 'input_features', 'features'],
  encoderLength: ['length', 'input_lengths', 'attention_mask'],
  encoderOut: ['outputs', 'logits', 'encoder_outputs'],
  encoderOutLengths: ['encoded_lengths', 'output_lengths'],
  decoderEncoder: ['encoder_outputs', 'encoder_out'],
  decoderTargets: ['targets', 'input_ids'],
  decoderTargetLength: ['target_length', 'target_lengths'],
  decoderState1: ['input_states_1', 'state_1'],
  decoderState2: ['input_states_2', 'state_2'],
  decoderOut: ['outputs', 'logits'],
  decoderState1Out: ['output_states_1', 'state_1_out'],
  decoderState2Out: ['output_states_2', 'state_2_out'],
} as const;

interface QwenNames {
  convFeatures: string;
  convOut: string;
  encoderFeatures: string;
  encoderMask: string;
  encoderOut: string;
  inputIds: string;
  audioFeatures: string;
  attentionMask: string;
  cachePosition: string;
  logits: string;
  cacheKeyInputs: string[];
  cacheValueInputs: string[];
  keyDeltas: string[];
  valueDeltas: string[];
}

function resolveQwenNames(
  conv: OrtSession,
  encoder: OrtSession,
  decoder: OrtSession,
): QwenNames {
  if (conv.outputNames.length < 1 || encoder.outputNames.length < 1) {
    throw new AppError('The Qwen3-ASR export has an unexpected output layout.', {
      code: 'TENSOR_MISMATCH',
      hint: 'Re-download the model or check the export revision.',
    });
  }

  const decoderInputs = decoder.inputNames;
  const decoderOutputs = decoder.outputNames;

  if (decoderInputs.length < 6 || (decoderInputs.length - 4) % 2 !== 0) {
    throw new AppError('The Qwen3-ASR decoder is missing its KV-cache inputs.', {
      code: 'TENSOR_MISMATCH',
      hint: `Expected 4 inputs plus key/value pairs, received: ${decoderInputs.join(', ')}.`,
    });
  }

  if (decoderOutputs.length < 3 || (decoderOutputs.length - 1) % 2 !== 0) {
    throw new AppError('The Qwen3-ASR decoder is missing its KV-cache outputs.', {
      code: 'TENSOR_MISMATCH',
      hint: `Expected logits plus key/value deltas, received: ${decoderOutputs.join(', ')}.`,
    });
  }

  const cacheInputs = decoderInputs.slice(4);
  const deltaOutputs = decoderOutputs.slice(1);

  return {
    convFeatures: pickName(
      conv.inputNames,
      ['input_features', 'features'],
      'conv frontend features input',
    ),
    convOut: conv.outputNames[0],
    encoderFeatures: pickName(
      encoder.inputNames,
      ['input_features', 'inputs_embeds'],
      'encoder features input',
    ),
    encoderMask: pickName(
      encoder.inputNames,
      ['feature_attention_mask', 'attention_mask'],
      'encoder mask input',
    ),
    encoderOut: encoder.outputNames[0],
    inputIds: pickName(decoder.inputNames, ['input_ids'], 'decoder input IDs'),
    audioFeatures: pickName(
      decoder.inputNames,
      ['audio_features', 'audio_embeds'],
      'decoder audio features',
    ),
    attentionMask: pickName(
      decoder.inputNames,
      ['attention_mask'],
      'decoder attention mask',
    ),
    cachePosition: pickName(
      decoder.inputNames,
      ['cache_position'],
      'decoder cache position',
    ),
    logits: decoderOutputs[0],
    cacheKeyInputs: cacheInputs.filter((_, index) => index % 2 === 0),
    cacheValueInputs: cacheInputs.filter((_, index) => index % 2 === 1),
    keyDeltas: deltaOutputs.filter((_, index) => index % 2 === 0),
    valueDeltas: deltaOutputs.filter((_, index) => index % 2 === 1),
  };
}

interface MiniNames {
  frontendFeatures: string;
  frontendMask: string;
  frontendOut: string;
  encoderHidden: string;
  encoderLength: string;
  encoderOut: string;
  decoderToken: string;
  decoderH: string;
  decoderC: string;
  decoderOut: string;
  decoderHOut: string;
  decoderCOut: string;
  jointEncoder: string;
  jointDecoder: string;
  jointOut: string;
}

function outputName(session: OrtSession, index: number, role: string): string {
  const name = session.outputNames[index];
  if (!name) {
    throw new AppError(`This ONNX export is missing its ${role} output.`, {
      code: 'TENSOR_MISMATCH',
      hint: `Expected at least ${index + 1} outputs, received: ${session.outputNames.join(', ') || '(none)'}.`,
    });
  }
  return name;
}

function resolveMiniNames(
  frontend: OrtSession,
  encoder: OrtSession,
  decoder: OrtSession,
  joint: OrtSession,
): MiniNames {
  if (frontend.outputNames.length < 1 || encoder.outputNames.length < 1 || joint.outputNames.length < 1) {
    throw new AppError('The Fluid Speech Mini export has an unexpected number of outputs.', {
      code: 'TENSOR_MISMATCH',
      hint: 'Re-download the model or check the export revision.',
    });
  }

  return {
    frontendFeatures: pickName(frontend.inputNames, ['input_features', 'features'], 'frontend features input'),
    frontendMask: pickName(frontend.inputNames, ['attention_mask', 'feature_attention_mask'], 'frontend mask input'),
    frontendOut: frontend.outputNames[0],
    encoderHidden: pickName(encoder.inputNames, ['hidden_states', 'encoder_hidden_states'], 'encoder hidden input'),
    encoderLength: pickName(encoder.inputNames, ['length', 'input_lengths'], 'encoder length input'),
    encoderOut: encoder.outputNames[0],
    decoderToken: pickName(decoder.inputNames, ['token', 'targets'], 'decoder token input'),
    decoderH: pickName(decoder.inputNames, ['h_in', 'input_states_1'], 'decoder h input'),
    decoderC: pickName(decoder.inputNames, ['c_in', 'input_states_2'], 'decoder c input'),
    decoderOut: outputName(decoder, 0, 'decoder'),
    decoderHOut: outputName(decoder, 1, 'decoder h'),
    decoderCOut: outputName(decoder, 2, 'decoder c'),
    jointEncoder: pickName(joint.inputNames, ['encoder_frame', 'encoder_outputs'], 'joint encoder input'),
    jointDecoder: pickName(joint.inputNames, ['decoder_out', 'decoder_outputs'], 'joint decoder input'),
    jointOut: joint.outputNames[0],
  };
}

function resolveTensorNames(encoder: OrtSession, decoder: OrtSession): TensorNames {
  return {
    encoderAudio: pickName(encoder.inputNames, TENSOR_ALIASES.encoderAudio, 'encoder audio input'),
    encoderLength: pickName(encoder.inputNames, TENSOR_ALIASES.encoderLength, 'encoder length input'),
    encoderOut: pickName(encoder.outputNames, TENSOR_ALIASES.encoderOut, 'encoder output'),
    encoderOutLengths: pickName(
      encoder.outputNames,
      TENSOR_ALIASES.encoderOutLengths,
      'encoder output lengths',
    ),
    decoderEncoder: pickName(
      decoder.inputNames,
      TENSOR_ALIASES.decoderEncoder,
      'decoder encoder input',
    ),
    decoderTargets: pickName(
      decoder.inputNames,
      TENSOR_ALIASES.decoderTargets,
      'decoder targets input',
    ),
    decoderTargetLength: pickName(
      decoder.inputNames,
      TENSOR_ALIASES.decoderTargetLength,
      'decoder target length input',
    ),
    decoderState1: pickName(
      decoder.inputNames,
      TENSOR_ALIASES.decoderState1,
      'decoder state 1 input',
    ),
    decoderState2: pickName(
      decoder.inputNames,
      TENSOR_ALIASES.decoderState2,
      'decoder state 2 input',
    ),
    decoderOut: pickName(decoder.outputNames, TENSOR_ALIASES.decoderOut, 'decoder logits output'),
    decoderState1Out: pickName(
      decoder.outputNames,
      TENSOR_ALIASES.decoderState1Out,
      'decoder state 1 output',
    ),
    decoderState2Out: pickName(
      decoder.outputNames,
      TENSOR_ALIASES.decoderState2Out,
      'decoder state 2 output',
    ),
  };
}

function pickName(available: readonly string[], aliases: readonly string[], role: string): string {
  const found = aliases.find((alias) => available.includes(alias));
  if (found) return found;

  throw new AppError(`This ONNX export is missing its ${role} tensor.`, {
    code: 'TENSOR_MISMATCH',
    hint: `Available tensors: ${available.join(', ') || '(none)'}. If this is a different Fluid Speech Pro export, update the aliases in src/asr/model.ts. A true seq2seq export needs a different decoder loop.`,
  });
}

interface CreateSessionArgs {
  ort: OrtModule;
  graph: ArrayBuffer | Uint8Array;
  data?: ModelData;
  dataName?: string;
  secondShard?: { path: string; data: ModelData };
  label: string;
  preferWebGPU: boolean;
  webgpuOnly?: boolean;
  preferredOutputLocation?: SessionOptions['preferredOutputLocation'];
  extra?: SessionOptions['extra'];
  onWarning: (message: string) => void;
}

async function createSession({
  ort,
  graph,
  data,
  dataName,
  secondShard,
  label,
  preferWebGPU,
  webgpuOnly,
  preferredOutputLocation = 'cpu',
  extra,
  onWarning,
}: CreateSessionArgs): Promise<{ session: OrtSession; backend: Backend }> {
  const graphBytes = graph instanceof Uint8Array ? graph : new Uint8Array(graph);
  const externalData: Array<{ path: string; data: ModelData }> = [];
  if (data) {
    const externalPaths = findExternalDataPaths(graphBytes);
    if (!externalPaths.length && dataName) {
      // If the protobuf scan missed the location string, provide the two common
      // spellings. ONNX Runtime only mounts the one the graph references.
      externalPaths.push(dataName, `./${dataName}`);
    }

    for (const path of externalPaths) {
      externalData.push({ path, data });
    }
  }

  if (secondShard) externalData.push(secondShard);

  const baseOptions: Record<string, unknown> = {
    executionProviders: webgpuOnly ? ['webgpu'] : preferWebGPU ? ['webgpu', 'wasm'] : ['wasm'],
    ...(externalData.length ? { externalData } : {}),
    graphOptimizationLevel: 'all',
    preferredOutputLocation: preferWebGPU ? preferredOutputLocation : 'cpu',
    extra,
  };

  try {
    const session = await ort.InferenceSession.create(
      graphBytes,
      baseOptions as SessionOptions,
    );
    return { session, backend: preferWebGPU ? 'webgpu' : 'wasm' };
  } catch (error) {
    if (!preferWebGPU || webgpuOnly) throw error;
    onWarning(
      `${label} could not initialize on WebGPU. Retrying on the CPU backend; this can be slower.`,
    );
    const fallbackOptions: Record<string, unknown> = {
      ...baseOptions,
      executionProviders: ['wasm'],
      preferredOutputLocation: 'cpu',
    };
    const session = await ort.InferenceSession.create(
      graphBytes,
      fallbackOptions as SessionOptions,
    );
    return { session, backend: 'wasm' };
  }
}

function findExternalDataPaths(graph: ArrayBuffer | Uint8Array): string[] {
  const bytes = graph instanceof Uint8Array ? graph : new Uint8Array(graph);
  const text = new TextDecoder('latin1').decode(bytes);
  const matches = text.match(/[A-Za-z0-9_./\\-]+\.onnx\.data/g) ?? [];
  return [...new Set(matches)];
}

function inputMetadata(session: OrtSession): OrtNodeMetadata[] | undefined {
  const metadata = (
    session as unknown as {
      inputMetadata?: OrtNodeMetadata[];
    }
  ).inputMetadata;

  if (!metadata) return undefined;

  return metadata.map((entry) => ({
    ...entry,
    dimensions: entry.dimensions ?? entry.shape,
  }));
}

function positiveDims(value: readonly (number | string)[] | undefined): number[] | null {
  if (!value || value.length === 0) return null;
  if (!value.every((dim) => typeof dim === 'number' && Number.isFinite(dim) && dim > 0)) {
    return null;
  }
  return value as number[];
}

function product(values: readonly number[]): number {
  return values.reduce((total, value) => total * value, 1);
}

/* -------------------------------------------------------------------------- */
/* Model configuration                                                        */
/* -------------------------------------------------------------------------- */

interface ResolvedConfig {
  featuresSize: number;
  subsampling: number;
  maxTokensPerStep: number;
  blankTokenId: number;
  padTokenId: number;
  eosTokenId: number;
  durations: number[];
  decoderLayers: number;
  decoderHidden: number;
  encoderHidden: number;
  samplingRate: number;
  nFft: number;
  hopLength: number;
  winLength: number;
  preemphasis: number;
  numMelBins: number;
  maxSinglePassSeconds: number;
  subsamplingKernel: number;
  subsamplingStride: number;
  subsamplingLayers: number;
  frontendChunkFrames: number;
}

const CONFIG_DEFAULTS: ResolvedConfig = {
  featuresSize: 128,
  subsampling: 8,
  maxTokensPerStep: 10,
  blankTokenId: 8192,
  padTokenId: 2,
  eosTokenId: 3,
  durations: [0, 1, 2, 3, 4],
  decoderLayers: 2,
  decoderHidden: 640,
  encoderHidden: 1024,
  samplingRate: 16_000,
  nFft: 512,
  hopLength: 160,
  winLength: 400,
  preemphasis: 0.97,
  numMelBins: 128,
  maxSinglePassSeconds: 40,
  subsamplingKernel: 3,
  subsamplingStride: 2,
  subsamplingLayers: 3,
  frontendChunkFrames: 50,
};

function resolveConfig(text: string): ResolvedConfig {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const durationsRaw = Array.isArray(raw.durations) ? raw.durations : null;
    const durations = durationsRaw
      ?.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      .map((value) => Math.max(0, Math.round(value)));

    return {
      featuresSize: intInRange(
        raw.features_size ?? raw.num_mel_bins,
        CONFIG_DEFAULTS.featuresSize,
        8,
        512,
      ),
      subsampling: intInRange(
        raw.subsampling_factor,
        CONFIG_DEFAULTS.subsampling,
        1,
        64,
      ),
      maxTokensPerStep: intInRange(
        raw.max_tokens_per_step ?? raw.max_symbols_per_step ?? raw.max_tokens_per_frame,
        CONFIG_DEFAULTS.maxTokensPerStep,
        1,
        100,
      ),
      blankTokenId: intInRange(
        raw.blank_token_id,
        CONFIG_DEFAULTS.blankTokenId,
        0,
        1_000_000,
      ),
      padTokenId: intInRange(raw.pad_token_id, CONFIG_DEFAULTS.padTokenId, 0, 1_000_000),
      eosTokenId: intInRange(raw.eos_token_id, CONFIG_DEFAULTS.eosTokenId, 0, 1_000_000),
      durations: durations && durations.length ? durations : CONFIG_DEFAULTS.durations,
      decoderLayers: intInRange(raw.decoder_layers, CONFIG_DEFAULTS.decoderLayers, 1, 64),
      decoderHidden: intInRange(
        raw.decoder_hidden_size,
        CONFIG_DEFAULTS.decoderHidden,
        1,
        8192,
      ),
      encoderHidden: intInRange(
        raw.encoder_hidden_size,
        CONFIG_DEFAULTS.encoderHidden,
        1,
        8192,
      ),
      samplingRate: intInRange(raw.sampling_rate, CONFIG_DEFAULTS.samplingRate, 8000, 48000),
      nFft: intInRange(raw.n_fft, CONFIG_DEFAULTS.nFft, 64, 4096),
      hopLength: intInRange(raw.hop_length, CONFIG_DEFAULTS.hopLength, 1, 1024),
      winLength: intInRange(raw.win_length, CONFIG_DEFAULTS.winLength, 16, 4096),
      preemphasis:
        typeof raw.preemphasis === 'number' && Number.isFinite(raw.preemphasis)
          ? raw.preemphasis
          : CONFIG_DEFAULTS.preemphasis,
      numMelBins: intInRange(
        raw.num_mel_bins ?? raw.features_size,
        CONFIG_DEFAULTS.numMelBins,
        8,
        512,
      ),
      maxSinglePassSeconds:
        typeof raw.max_single_pass_seconds === 'number' &&
        Number.isFinite(raw.max_single_pass_seconds)
          ? raw.max_single_pass_seconds
          : CONFIG_DEFAULTS.maxSinglePassSeconds,
      subsamplingKernel: intInRange(
        raw.subsampling_kernel,
        CONFIG_DEFAULTS.subsamplingKernel,
        1,
        64,
      ),
      subsamplingStride: intInRange(
        raw.subsampling_stride,
        CONFIG_DEFAULTS.subsamplingStride,
        1,
        8,
      ),
      subsamplingLayers: intInRange(
        raw.subsampling_layers,
        CONFIG_DEFAULTS.subsamplingLayers,
        1,
        8,
      ),
      frontendChunkFrames: intInRange(
        raw.frontend_chunk_frames,
        CONFIG_DEFAULTS.frontendChunkFrames,
        1,
        4096,
      ),
    };
  } catch {
    return { ...CONFIG_DEFAULTS };
  }
}

function intInRange(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) return fallback;
  return rounded;
}

/* -------------------------------------------------------------------------- */
/* Engine                                                                     */
/* -------------------------------------------------------------------------- */

export class AsrEngine {
  readonly modelId: ModelId;
  readonly variantId: string;
  readonly model: SupportedModel;
  readonly variant: ModelVariant;
  readonly clean: boolean;
  readonly language: string;

  backend: Backend | null = null;
  warning: string | null = null;

  private readonly useWebGPU: boolean;
  private readonly onProgress?: (progress: LoadProgress) => void;
  private readonly onWarning?: (message: string) => void;

  private ort: OrtModule | null = null;
  private encoder: OrtSession | null = null;
  private decoder: OrtSession | null = null;
  private embedding: OrtSession | null = null;
  private nemotron: import('./nemotron.ts').Nemotron | null = null;
  private readonly batchDecoding: boolean;
  private batchEncoder?: (clips: Float32Array[]) => BatchEncoder | undefined;
  private cohere: import('./cohere-asr.ts').CohereAsr | null = null;
  private qwenWebGpu: QwenWebGpu | null = null;
  private frontend: OrtSession | null = null;
  private joint: OrtSession | null = null;
  private convFrontend: OrtSession | null = null;
  private preprocessor: OrtSession | null = null;
  private granite: GraniteEngine | null = null;
  private transformersAsr: TransformersAsrEngine | null = null;
  private cactus: CactusModel | null = null;
  private zipformer: ZipformerEngine | null = null;
  private omnilingualSession: OrtSession | null = null;
  private omnilingualTokens: OmnilingualTokens | null = null;
  private tokenizer: VocabularyTokenizer | null = null;
  private qwenTokenizer: QwenTokenizer | null = null;
  private config: ResolvedConfig = { ...CONFIG_DEFAULTS };
  private names: TensorNames | null = null;
  private miniNames: MiniNames | null = null;
  private qwenNames: QwenNames | null = null;
  private qwenKvCache: {
    kvType: 'float32' | 'float16';
    layers: number;
    kvHeads: number;
    headDim: number;
    perPosition: number;
    backingCapacity: number;
    dirty: number;
    arrays: Array<{ key: Float32Array | Uint16Array; value: Float32Array | Uint16Array }>;
  } | null = null;
  private qwenPrompt: { before: number[]; after: number[] } | null = null;
  private featuresFirst = true;
  private frontendTimeFirst = true;
  private encoderTimeFirst = true;
  private jointEncoderDims: number[] = [1, 1024];
  private jointDecoderDims: number[] | null = null;
  private decoderHidden = 1024;
  private stateDims: [number[], number[]] = [
    [2, 1, 640],
    [2, 1, 640],
  ];
  private lengthDtype: 'int64' | 'int32' = 'int64';
  private miniTokenDtype: 'int64' | 'int32' = 'int64';
  private loading: Promise<void> | null = null;
  private memoryOnly = false;
  private disposed = false;

  constructor(options: EngineOptions) {
    this.model = getModel(options.modelId);
    this.variant = getVariant(this.model, options.variantId);
    this.modelId = this.model.id;
    this.variantId = this.variant.id;
    this.clean = this.model.cleanMode ? options.clean : false;
    this.language = this.model.languageOptions?.includes(options.language ?? '')
      ? options.language ?? ''
      : '';
    this.useWebGPU = options.useWebGPU && this.model.pipeline !== 'nemotron';
    this.batchDecoding = Boolean(options.batchDecoding && (this.useWebGPU
      ? this.model.pipeline === 'cohere-asr' || tdtBatchSupported(this.modelId, this.variantId)
      : cpuBatchSupported(this.modelId, this.variantId)));
    this.onProgress = options.onProgress;
    this.onWarning = options.onWarning;
  }

  get isLoaded(): boolean {
    if (this.model.pipeline === 'granite-speech') {
      return Boolean(this.granite?.isLoaded);
    }

    if (this.model.pipeline === 'moonshine' || this.model.pipeline === 'whisper') {
      return Boolean(this.transformersAsr?.isLoaded);
    }

    if (this.model.pipeline === 'omnilingual') {
      return Boolean(this.omnilingualSession && this.omnilingualTokens);
    }

    if (this.model.pipeline === 'cactus') return Boolean(this.cactus);
    if (this.model.pipeline === 'zipformer') return Boolean(this.zipformer);
    if (this.model.pipeline === 'nemotron') return Boolean(this.nemotron);
    if (this.model.pipeline === 'cohere-asr') return Boolean(this.cohere);
    if (this.model.pipeline === 'qwen3-asr-webgpu') return Boolean(this.qwenWebGpu);

    if (!this.ort) return false;

    if (this.model.pipeline === 'qwen3-asr') {
      return Boolean(
        this.convFrontend &&
          this.encoder &&
          this.decoder &&
          this.qwenTokenizer &&
          this.qwenNames,
      );
    }

    if (!this.encoder || !this.decoder || !this.tokenizer) return false;
    if (this.model.pipeline === 'fluid-mini-tdt') {
      return Boolean(this.frontend && this.joint && this.miniNames);
    }
    return Boolean(this.names);
  }

  async load(signal?: AbortSignal): Promise<void> {
    if (this.isLoaded) return;
    if (this.loading) return this.loading;

    this.loading = this.loadWithCacheRecovery(signal).finally(() => {
      this.loading = null;
    });

    return this.loading;
  }

  /**
   * Run a short silent chunk so WebGPU shader and kernel compilation happens
   * before the first real transcription. Best effort: a model that dislikes
   * the input simply skips the warmup.
   */
  async warmup(signal?: AbortSignal): Promise<void> {
    if (this.backend !== 'webgpu' || !this.isLoaded) return;
    if (this.model.pipeline === 'cactus' || this.model.pipeline === 'granite-speech') return;
    const silence = new Float32Array(16_000);
    await this.transcribe(silence, { signal, allowSilence: true });
  }

  /**
   * Chrome can keep valid Cache Storage metadata while losing the backing
   * file. Reads then throw NotReadableError. Clear only this model once and
   * retry; if it still fails, load the weights into memory without touching
   * Cache Storage at all.
   */
  private async loadWithCacheRecovery(signal?: AbortSignal): Promise<void> {
    const recoverable = (error: unknown): boolean =>
      !this.disposed &&
      !isAbortError(error) &&
      hasUnreadableStorageCause(error);

    try {
      await this.doLoad(signal);
      return;
    } catch (error) {
      if (!recoverable(error)) throw error;
    }

    // A cache-backed Blob can become unreadable after the browser evicts or
    // locks its backing file. Clearing and retrying through Cache Storage can
    // fail the same way and forces another multi-hundred-MB download. Go
    // straight to the memory-backed path, which needs one download and never
    // asks ONNX Runtime to reopen a Cache Storage blob.
    this.memoryOnly = true;
    this.recordWarning(
      'The cached model files could not be read. The model will be downloaded once and held in memory for this session.',
    );
    this.emit({
      phase: 'storage',
      message: 'Cached model files were unreadable; retrying in memory…',
    });

    await this.releaseSessions();
    await clearModelCacheFor(this.modelId);

    try {
      await this.doLoad(signal);
    } catch (error) {
      if (recoverable(error)) {
        throw new AppError('The browser could not read the model files.', {
          code: 'CACHE_UNREADABLE',
          cause: error,
          hint: 'The model was retried without Cache Storage but the browser still could not read it. Close other tabs to free memory, or try a smaller model. If this is an in-private window, open a normal window.',
        });
      }
      throw error;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.releaseSessions();
  }

  async transcribe(
    samples: Float32Array,
    options: TranscribeOptions = {},
  ): Promise<TranscriptionResult> {
    const existing = options.profiler;
    if (!existing && !options.profile) return this.transcribeInternal(samples, options);
    const recorder = existing ?? new ProfileRecorder();
    const { profile: _profile, ...rest } = options;
    const result = await this.transcribeInternal(samples, { ...rest, profiler: recorder });
    if (!existing) result.profile = recorder.finish();
    return result;
  }

  private async timed<T>(
    profiler: ProfileRecorder | undefined,
    name: string,
    action: () => Promise<T>,
  ): Promise<T> {
    return profiler ? profiler.timeAsync(name, action) : action();
  }

  async transcribeBatch(samples: Float32Array[], options: TranscribeOptions): Promise<TranscriptionResult[]> {
    if (!this.batchDecoding || !this.backend ||
        (this.backend === 'wasm' && !cpuBatchSupported(this.modelId, this.variantId))) throw Error('Batch decoding unavailable.');
    if (this.cohere) return this.cohere.transcribeBatch(samples, options);
    if (!this.ort || !this.decoder || !tdtBatchSupported(this.modelId, this.variantId) ||
        !samples.length || samples.length > 16) throw Error('Invalid TDT batch.');
    const { TdtBatch } = await import('./tdt-batch.ts');
    const batch = new TdtBatch(this.ort, this.decoder, samples.length, this.batchEncoder?.(samples));
    return Promise.all(samples.map((clip, i) =>
      this.transcribeInternal(clip, i ? { signal: options.signal } : options, batch).finally(() => batch.finish())));
  }

  private async transcribeInternal(
    samples: Float32Array,
    options: TranscribeOptions = {},
    batch?: TdtBatch,
  ): Promise<TranscriptionResult> {
    if (!this.isLoaded) {
      throw new AppError('The model is not loaded yet.', {
        code: 'MODEL_NOT_READY',
        hint: 'Load the model first, then try again.',
      });
    }
    const profiler = options.profiler;
    profiler?.set('pipeline', this.model.pipeline);
    profiler?.set('backend', this.backend ?? 'unknown');
    profiler?.set('samples', samples.length);
    if (!options.allowSilence && !samples.some((value) => Number.isFinite(value) && Math.abs(value) > 1e-5)) {
      profiler?.set('silent', true);
      return { text: '', tokenCount: 0, frames: 0 };
    }

    if (this.model.pipeline === 'granite-speech') {
      return this.timed(profiler, 'inference', () => this.transcribeGranite(samples, options));
    }

    if (this.model.pipeline === 'moonshine' || this.model.pipeline === 'whisper') {
      return this.timed(profiler, 'inference', () => this.transcribeWithTransformers(samples, options));
    }

    if (this.model.pipeline === 'omnilingual') {
      return this.transcribeOmnilingual(samples, options);
    }

    if (this.model.pipeline === 'cactus') {
      return this.timed(profiler, 'inference', () => this.transcribeCactus(samples, options));
    }

    if (this.model.pipeline === 'qwen3-asr') {
      return this.transcribeQwen(samples, options);
    }

    if (this.nemotron) return this.timed(profiler, 'inference', () => this.nemotron!.transcribe(samples, options));
    if (this.cohere) return this.timed(profiler, 'inference', () => this.cohere!.transcribe(samples, options));
    if (this.qwenWebGpu) return this.timed(profiler, 'inference', () => this.qwenWebGpu!.transcribe(samples, options));
    if (this.zipformer) return this.zipformer.transcribe(samples, options);

    if (this.model.pipeline === 'fluid-mini-tdt') {
      return this.transcribeMini(samples, options, batch);
    }

    const ort = this.ort;
    const encoder = this.encoder;
    const decoder = this.decoder;
    const tokenizer = this.tokenizer;
    const names = this.names;

    if (!ort || !encoder || !decoder || !tokenizer || !names) {
      throw new AppError('The model is not loaded yet.', {
        code: 'MODEL_NOT_READY',
        hint: 'Load the model first, then try again.',
      });
    }

    if (options.signal?.aborted) throw abortError();
    await yieldToUi();

    const featureStart = profiler ? performance.now() : 0;
    const padded = samples.length < 160 ? padSamples(samples, 160) : samples;
    let featureData: Float32Array;
    let featureFrames: number;
    let featureLength: number;
    let featureNMels: number;

    if (this.preprocessor) {
      const waveform = new ort.Tensor('float32', padded, [1, padded.length]);
      const waveformLens = new ort.Tensor(
        'int64',
        BigInt64Array.of(BigInt(padded.length)),
        [1],
      );
      const preprocessed = await this.preprocessor.run({
        waveforms: waveform,
        waveforms_lens: waveformLens,
      });
      const featuresTensor = preprocessed.features;
      const featuresLengthTensor = preprocessed.features_lens;

      if (
        !featuresTensor ||
        !(featuresTensor.data instanceof Float32Array) ||
        featuresTensor.dims.length !== 3
      ) {
        throw new AppError('The model preprocessor did not return features.', {
          code: 'PREPROCESSOR_OUTPUT_MISSING',
          hint: `Returned tensors: ${Object.keys(preprocessed).join(', ') || '(none)'}.`,
        });
      }

      featureData = featuresTensor.data;
      featureNMels = Number(featuresTensor.dims[1]);
      featureFrames = Number(featuresTensor.dims[2]);
      featureLength = featureFrames;

      if (featuresLengthTensor) {
        const value = Number(
          (featuresLengthTensor.data as ArrayLike<number | bigint>)[0],
        );
        if (Number.isFinite(value) && value > 0) {
          featureLength = Math.min(featureFrames, Math.floor(value));
        }
      }
    } else {
      const features = computeNemoLogMel(padded, {
        nMels: this.config.featuresSize,
      });

      if (features.frames <= 0) {
        return { text: '', tokenCount: 0, frames: 0 };
      }

      featureData = this.featuresFirst
        ? features.data
        : transposeFeatures(features.data, features.nMels, features.frames);
      featureFrames = features.frames;
      featureLength = features.frames;
      featureNMels = features.nMels;
    }

    if (featureFrames <= 0 || featureLength <= 0) {
      return { text: '', tokenCount: 0, frames: 0 };
    }
    profiler?.add('featureExtraction', performance.now() - featureStart);

    const featureDims: [number, number, number] = this.featuresFirst
      ? [1, featureNMels, featureFrames]
      : [1, featureFrames, featureNMels];

    const audioTensor = new ort.Tensor('float32', featureData, featureDims);
    const encoderFeeds: Record<string, OrtTensor> = { [names.encoderAudio]: audioTensor };
    if (names.encoderLength) {
      encoderFeeds[names.encoderLength] = this.makeLengthTensor(ort, featureLength);
    }
    const encoderStart = profiler ? performance.now() : 0;
    const runEncoder = () => {
      options.signal?.throwIfAborted();
      return encoder.run(encoderFeeds);
    };
    const encoderOutputs = await (batch ? batch.encodeFrames(runEncoder, encoderFeeds) : runEncoder()).finally(() => {
      Object.values(encoderFeeds).forEach(disposeTensor);
    });
    profiler?.add('encoder', performance.now() - encoderStart);

    const encoderTensor = encoderOutputs[names.encoderOut];
    if (!encoderTensor) {
      throw new AppError('The encoder did not return its expected output tensor.', {
        code: 'ENCODER_OUTPUT_MISSING',
        hint: `Returned tensors: ${Object.keys(encoderOutputs).join(', ') || '(none)'}.`,
      });
    }

    if (!(encoderTensor.data instanceof Float32Array)) {
      throw new AppError('The encoder output is not float32.', {
        code: 'ENCODER_DTYPE',
        hint: 'This export uses a different precision. Try the Compact or Full preset again.',
      });
    }

    const encoded = this.readEncoderOutput(encoderTensor);
    const encodedLengthTensor = names.encoderOutLengths
      ? encoderOutputs[names.encoderOutLengths]
      : undefined;

    let encodedFrames = encoded.frames;
    if (encodedLengthTensor) {
      const value = Number((encodedLengthTensor.data as ArrayLike<number | bigint>)[0]);
      if (Number.isFinite(value) && value > 0) {
        encodedFrames = Math.min(encodedFrames, Math.floor(value));
      }
    }



    if (encodedFrames <= 0) {
      disposeTensor(encoderTensor);
      disposeTensor(encodedLengthTensor);
      return { text: '', tokenCount: 0, frames: 0 };
    }

    const tokenIds: number[] = [];
    const maxTokens = this.config.maxTokensPerStep;
    const blankId = Math.min(tokenizer.blankId, tokenizer.size - 1);

    let state1: OrtTensor = new ort.Tensor(
      'float32',
      new Float32Array(product(this.stateDims[0])),
      this.stateDims[0],
    );
    let state2: OrtTensor = new ort.Tensor(
      'float32',
      new Float32Array(product(this.stateDims[1])),
      this.stateDims[1],
    );

    let frame = 0;
    let emitted = 0;
    let lastToken = blankId;
    const tokenFrames: number[] = [];
    let iterations = 0;
    let lastReportedFrame = -1;
    let lastReportTime = 0;
    let lastPartialTime = 0;
    const guard = encodedFrames * (maxTokens + 2) + 128;
    const projected = this.model.pipeline === 'projected-tdt';
    const frameDims = projected ? [1, encoded.hidden] : [1, encoded.hidden, 1];
    const tokenDims = projected ? [1] : [1, 1];
    const frameData = new Float32Array(encoded.hidden);
    const frameTensor = new ort.Tensor('float32', frameData, frameDims);
    const targetData = new Int32Array(1);
    const targetTensor = new ort.Tensor('int32', targetData, tokenDims);
    const targetLengthTensor = names.decoderTargetLength
      ? new ort.Tensor('int32', Int32Array.of(1), [1])
      : undefined;
    profiler?.set('encodedFrames', encodedFrames);
    profiler?.set('vocabSize', tokenizer.size);
    profiler?.set('maxTokensPerStep', maxTokens);
    const loopStart = profiler ? performance.now() : 0;

    try {
      while (frame < encodedFrames) {
        if (options.signal?.aborted) throw abortError();
        iterations += 1;
        profiler?.count('decoderIterations');
        if (iterations > guard) {
          throw new AppError('The decoder did not make progress.', {
            code: 'DECODE_STALLED',
            hint: 'Try a shorter recording or the Compact preset.',
          });
        }

        frameData.set(encoded.data.subarray(frame * encoded.hidden, (frame + 1) * encoded.hidden));
        targetData[0] = lastToken;
        const decoderFeeds: Record<string, OrtTensor> = {
          [names.decoderEncoder]: frameTensor,
          [names.decoderTargets]: targetTensor,
          [names.decoderState1]: state1,
          [names.decoderState2]: state2,
        };
        if (names.decoderTargetLength && targetLengthTensor) {
          decoderFeeds[names.decoderTargetLength] = targetLengthTensor;
        }
        const decoderStart = profiler ? performance.now() : 0;
        const decoderOutputs = await (batch ? batch.decode(decoderFeeds) : decoder.run(decoderFeeds));
        profiler?.add('decoder', performance.now() - decoderStart);
        profiler?.count('decoderRuns');

        const logitsTensor = decoderOutputs[names.decoderOut];
        if (!logitsTensor || !(logitsTensor.data instanceof Float32Array)) {
          throw new AppError('The decoder did not return float32 logits.', {
            code: 'DECODER_OUTPUT_MISSING',
            hint: `Returned tensors: ${Object.keys(decoderOutputs).join(', ') || '(none)'}.`,
          });
        }

        const logits = logitsTensor.data;
        const durationBins = logits.length - tokenizer.size;

        if (durationBins <= 0) {
          throw new AppError('This export does not include TDT duration logits.', {
            code: 'NOT_TDT',
            hint: 'This app implements the FastConformer-TDT export. A CTC or seq2seq export needs a different decoder.',
          });
        }

        const token = argmax(logits, 0, tokenizer.size);
        // The argmax over the duration logits is an absolute index (8193..8197);
        // the frame advance is the index within those five bins.
        const step = argmax(logits, tokenizer.size, logits.length) - tokenizer.size;

        if (token !== blankId) {
          tokenIds.push(token);
          tokenFrames.push(frame);
          lastToken = token;
          emitted += 1;
          profiler?.count('emittedTokens');

          const partialNow = performance.now();
          if (options.onPartial && partialNow - lastPartialTime >= 80) {
            lastPartialTime = partialNow;
            options.onPartial(tokenizer.decode(tokenIds));
          }

          const nextState1 = decoderOutputs[names.decoderState1Out];
          const nextState2 = decoderOutputs[names.decoderState2Out];

          if (!nextState1 || !nextState2) {
            throw new AppError('The decoder did not return its recurrent state.', {
              code: 'DECODER_STATE_MISSING',
              hint: 'This export is incompatible with the TDT decoder in src/asr/model.ts.',
            });
          }

          // The recurrent states live into the next iteration; everything else
          // (including the previous states and the logits) can be released now.
          const oldState1 = state1;
          const oldState2 = state2;
          state1 = nextState1;
          state2 = nextState2;
          disposeTensor(oldState1);
          disposeTensor(oldState2);
        }

        for (const tensor of Object.values(decoderOutputs)) {
          if (tensor === state1 || tensor === state2) continue;
          disposeTensor(tensor);
        }

        if (step > 0) {
          frame += step;
          emitted = 0;
        } else if (token === blankId || emitted >= maxTokens) {
          frame += 1;
          emitted = 0;
        }

        const now = performance.now();
        if (
          options.onProgress &&
          (frame - lastReportedFrame >= 8 || now - lastReportTime >= 60)
        ) {
          options.onProgress({ framesDone: Math.min(frame, encodedFrames), framesTotal: encodedFrames });
          lastReportedFrame = frame;
          lastReportTime = now;
        }
      }

      options.onProgress?.({ framesDone: encodedFrames, framesTotal: encodedFrames });
      options.onPartial?.(tokenizer.decode(tokenIds));
    } finally {
      disposeTensor(state1);
      disposeTensor(state2);
      disposeTensor(frameTensor);
      disposeTensor(targetTensor);
      disposeTensor(targetLengthTensor);
      disposeTensor(encoderTensor);
      disposeTensor(encodedLengthTensor);
    }
    profiler?.add('decodeLoop', performance.now() - loopStart);
    const postStart = profiler ? performance.now() : 0;
    const text = tokenizer.decode(tokenIds);
    const words = tokenizer.wordTimings(tokenIds, tokenFrames, TDT_FRAME_SECONDS, encodedFrames);
    profiler?.add('postprocess', performance.now() - postStart);

    return {
      text,
      tokenCount: tokenIds.length,
      frames: encodedFrames,
      // Each encoder frame is 8 mel frames of 10 ms.
      words,
    };
  }

  private async transcribeOmnilingual(
    samples: Float32Array,
    options: TranscribeOptions,
  ): Promise<TranscriptionResult> {
    const ort = this.ort;
    const session = this.omnilingualSession;
    const tokens = this.omnilingualTokens;

    if (!ort || !session || !tokens) {
      throw new AppError('The model is not loaded yet.', {
        code: 'MODEL_NOT_READY',
        hint: 'Load the model first, then try again.',
      });
    }

    if (options.signal?.aborted) throw abortError();
    await yieldToUi();

    const profiler = options.profiler;
    const featureStart = profiler ? performance.now() : 0;
    const input = new ort.Tensor('float32', normalizeOmnilingualAudio(samples), [1, samples.length]);
    profiler?.add('featureExtraction', performance.now() - featureStart);
    options.onProgress?.({ framesDone: 1, framesTotal: 4 });

    try {
      const encoderStart = profiler ? performance.now() : 0;
      const outputs = await session.run({ x: input });
      profiler?.add('encoder', performance.now() - encoderStart);
      const logits = outputs.logits;

      if (
        !logits ||
        !(logits.data instanceof Float32Array) ||
        logits.dims.length !== 3
      ) {
        throw new AppError('The Omnilingual model did not return CTC logits.', {
          code: 'DECODER_OUTPUT_MISSING',
          hint: `Returned tensors: ${Object.keys(outputs).join(', ') || '(none)'}.`,
        });
      }

      if (options.signal?.aborted) throw abortError();
      options.onProgress?.({ framesDone: 4, framesTotal: 4 });

      const decodeStart = profiler ? performance.now() : 0;
      const decoded = decodeOmnilingualLogits(
        logits.data,
        Number(logits.dims[1]),
        Number(logits.dims[2]),
        tokens,
      );
      profiler?.add('decode', performance.now() - decodeStart);
      profiler?.set('encodedFrames', Number(logits.dims[1]));
      const frames = Number(logits.dims[1]);
      disposeTensor(logits);
      options.onPartial?.(decoded.text);

      return {
        text: decoded.text,
        tokenCount: decoded.tokenCount,
        frames,
      };
    } finally {
      disposeTensor(input);
    }
  }

  /** Whistle runs synchronously in WebAssembly inside the ASR worker. */
  private async transcribeCactus(
    samples: Float32Array,
    options: TranscribeOptions,
  ): Promise<TranscriptionResult> {
    const engine = this.cactus;
    if (!engine) {
      throw new AppError('The model is not loaded yet.', {
        code: 'MODEL_NOT_READY',
        hint: 'Load the model first, then try again.',
      });
    }
    if (options.signal?.aborted) throw abortError();
    options.onProgress?.({ framesDone: 1, framesTotal: 4 });
    await yieldToUi();
    const result = engine.transcribe(samples, WHISTLE_LANGUAGES[this.language] || undefined);
    if (options.signal?.aborted) throw abortError();
    options.onProgress?.({ framesDone: 4, framesTotal: 4 });
    options.onPartial?.(result.text);
    return {
      text: result.text,
      tokenCount: result.words.length,
      frames: Math.round(samples.length / 160),
      words: result.words,
    };
  }

  private async transcribeWithTransformers(
    samples: Float32Array,
    options: TranscribeOptions,
  ): Promise<TranscriptionResult> {
    const engine = this.transformersAsr;
    if (!engine?.isLoaded) {
      throw new AppError('The model is not loaded yet.', {
        code: 'MODEL_NOT_READY',
        hint: 'Load the model first, then try again.',
      });
    }

    if (options.signal?.aborted) throw abortError();
    await yieldToUi();
    options.onProgress?.({ framesDone: 1, framesTotal: 4 });

    const result = await engine.transcribe(samples);

    if (options.signal?.aborted) throw abortError();
    options.onProgress?.({ framesDone: 4, framesTotal: 4 });
    options.onPartial?.(result.text);

    return result;
  }

  /**
   * Granite Speech is driven by Transformers.js. Its generate() call is not
   * streamed, so progress is shown as an indeterminate final step.
   */
  private async transcribeGranite(
    samples: Float32Array,
    options: TranscribeOptions,
  ): Promise<TranscriptionResult> {
    const engine = this.granite;

    if (!engine?.isLoaded) {
      throw new AppError('The model is not loaded yet.', {
        code: 'MODEL_NOT_READY',
        hint: 'Load the model first, then try again.',
      });
    }

    if (options.signal?.aborted) throw abortError();
    await yieldToUi();

    options.onProgress?.({ framesDone: 1, framesTotal: 10 });
    const result = await engine.transcribe(samples, options.profiler);

    if (options.signal?.aborted) throw abortError();
    options.onProgress?.({ framesDone: 10, framesTotal: 10 });
    options.onPartial?.(result.text);

    return {
      text: result.text,
      tokenCount: result.tokenCount,
      frames: result.frames,
    };
  }

  /**
   * Qwen3-ASR: Whisper log-mel → conv frontend → masked encoder → prompt with
   * audio placeholders → decoder with a per-layer KV cache. The decoder emits
   * key/value deltas, which are copied into the preallocated caches after each
   * run. The cache tensors must be passed at their full `max_total_len`; the
   * export rejects shorter slices even though the dimension is symbolic.
   */
  private async transcribeQwen(
    samples: Float32Array,
    options: TranscribeOptions,
  ): Promise<TranscriptionResult> {
    const ort = this.ort;
    const conv = this.convFrontend;
    const encoder = this.encoder;
    const decoder = this.decoder;
    const tokenizer = this.qwenTokenizer;
    const names = this.qwenNames;

    if (!ort || !conv || !encoder || !decoder || !tokenizer || !names) {
      throw new AppError('The model is not loaded yet.', {
        code: 'MODEL_NOT_READY',
        hint: 'Load the model first, then try again.',
      });
    }

    if (options.signal?.aborted) throw abortError();
    await yieldToUi();

    const profiler = options.profiler;
    const featureStart = profiler ? performance.now() : 0;
    const features = computeWhisperLogMel(samples);

    if (features.frames < 2) {
      return { text: '', tokenCount: 0, frames: 0 };
    }
    profiler?.add('featureExtraction', performance.now() - featureStart);

    const convTensor = new ort.Tensor('float32', features.data, [
      1,
      features.frames,
      features.nMels,
    ]);
    const convStart = profiler ? performance.now() : 0;
    const convOutputs = await conv.run({ [names.convFeatures]: convTensor });
    profiler?.add('frontend', performance.now() - convStart);
    const convOutput = convOutputs[names.convOut];

    if (!convOutput || !(convOutput.data instanceof Float32Array)) {
      throw new AppError('The Qwen audio frontend did not return float32 features.', {
        code: 'FRONTEND_OUTPUT_MISSING',
        hint: `Returned tensors: ${Object.keys(convOutputs).join(', ') || '(none)'}.`,
      });
    }

    const convDims = convOutput.dims;
    if (convDims.length !== 3) {
      disposeTensor(convOutput);
      throw new AppError('The Qwen audio frontend returned an unexpected shape.', {
        code: 'FRONTEND_SHAPE',
        hint: `Expected [1, frames, hidden], received [${convDims.join(', ')}].`,
      });
    }

    const convFrames = Number(convDims[1]);
    const audioTokens = Math.min(
      qwenAudioTokenLength(features.frames),
      convFrames,
    );

    if (convFrames <= 0 || audioTokens <= 0) {
      disposeTensor(convOutput);
      return { text: '', tokenCount: 0, frames: 0 };
    }

    const mask = new Uint8Array(convFrames);
    mask.fill(1, 0, audioTokens);
    const encoderStart = profiler ? performance.now() : 0;
    const encoderOutputs = await encoder.run({
      [names.encoderFeatures]: convOutput,
      [names.encoderMask]: new ort.Tensor('bool', mask, [1, convFrames]),
    });
    profiler?.add('encoder', performance.now() - encoderStart);
    disposeTensor(convOutput);

    const audioTensor = encoderOutputs[names.encoderOut];
    if (!audioTensor || !(audioTensor.data instanceof Float32Array)) {
      throw new AppError('The Qwen encoder did not return float32 audio features.', {
        code: 'ENCODER_OUTPUT_MISSING',
        hint: `Returned tensors: ${Object.keys(encoderOutputs).join(', ') || '(none)'}.`,
      });
    }

    const audioDims = audioTensor.dims;
    if (audioDims.length !== 3) {
      disposeTensor(audioTensor);
      throw new AppError('The Qwen encoder returned an unexpected shape.', {
        code: 'ENCODER_SHAPE',
        hint: `Expected [1, tokens, hidden], received [${audioDims.join(', ')}].`,
      });
    }

    const encodedTokens = Number(audioDims[1]);
    const audioHidden = Number(audioDims[2]);

    if (encodedTokens < audioTokens || audioHidden <= 0) {
      disposeTensor(audioTensor);
      throw new AppError('The Qwen encoder returned too few audio features.', {
        code: 'ENCODER_LENGTH',
        hint: `Needed ${audioTokens} tokens, received ${encodedTokens}.`,
      });
    }

    const audioData = (audioTensor.data as Float32Array).subarray(
      0,
      audioTokens * audioHidden,
    );

    this.qwenPrompt ??= qwenPrompt(tokenizer, this.language);
    const { before, after } = this.qwenPrompt;
    const source = [
      ...before,
      ...new Array<number>(audioTokens).fill(tokenizer.audioPadId),
      ...after,
    ];
    const contextLength = source.length;

    // The decoder receives the full KV cache on every token, and ORT copies
    // that cache into WASM each step. Keep the reserve proportional to speech
    // (roughly 4-5 text tokens per second) instead of the much higher audio
    // token rate; the EOS token normally stops generation well before this.
    const maxNewTokens = Math.min(
      512,
      Math.max(48, Math.ceil(audioTokens * 0.5) + 16),
    );

    const metadata = inputMetadata(decoder);
    const keyMetadata = metadata?.find(
      (entry) => entry.name === names.cacheKeyInputs[0],
    );
    const keyDims = keyMetadata?.dimensions;

    if (!keyDims || keyDims.length < 4) {
      console.info(
        '[LocalScribe] qwen decoder metadata ' +
          JSON.stringify(metadata?.slice(0, 6)),
      );
      disposeTensor(audioTensor);
      throw new AppError('The Qwen decoder KV-cache shape is not recognized.', {
        code: 'TENSOR_MISMATCH',
        hint: 'Re-download the model or check the export revision.',
      });
    }

    const kvHeads = typeof keyDims[2] === 'number' ? keyDims[2] : 8;
    const headDim = typeof keyDims[3] === 'number' ? keyDims[3] : 128;
    const staticMax =
      typeof keyDims[1] === 'number' && keyDims[1] > 0 ? keyDims[1] : null;
    const maxTotalLen = staticMax
      ? Math.min(staticMax, contextLength + maxNewTokens + 4)
      : contextLength + maxNewTokens + 4;

    if (maxTotalLen <= contextLength) {
      disposeTensor(audioTensor);
      throw new AppError('The Qwen decoder KV cache is too small for this audio.', {
        code: 'CONTEXT_TOO_LONG',
        hint: 'Try a shorter recording or split the file into smaller parts.',
      });
    }

    const kvType = keyMetadata?.type === 'float16' ? 'float16' : 'float32';
    const layers = names.cacheKeyInputs.length;
    const perPosition = kvHeads * headDim;
    const initialReserve = Math.max(1, Math.min(maxNewTokens + 4, 32));
    let cacheCapacity = Math.min(maxTotalLen, contextLength + initialReserve);
    let cache = this.qwenKvCache;
    const compatible = cache
      && cache.kvType === kvType
      && cache.layers === layers
      && cache.kvHeads === kvHeads
      && cache.headDim === headDim;
    if (!compatible) {
      cache = null;
      this.qwenKvCache = null;
    }
    if (cache && cache.backingCapacity >= maxTotalLen) {
      if (cache.dirty > 0) {
        const clear = Math.min(cache.dirty, cache.backingCapacity) * perPosition;
        for (const entry of cache.arrays) {
          entry.key.fill(0, 0, clear);
          entry.value.fill(0, 0, clear);
        }
      }
      cache.dirty = 0;
    } else {
      const makeArray = (): Float32Array | Uint16Array =>
        kvType === 'float16'
          ? new Uint16Array(maxTotalLen * perPosition)
          : new Float32Array(maxTotalLen * perPosition);
      cache = {
        kvType,
        layers,
        kvHeads,
        headDim,
        perPosition,
        backingCapacity: maxTotalLen,
        dirty: 0,
        arrays: Array.from({ length: layers }, () => ({
          key: makeArray(),
          value: makeArray(),
        })),
      };
      this.qwenKvCache = cache;
    }
    const activeCache = cache as NonNullable<typeof cache>;
    const caches = activeCache.arrays;
    const cacheViews = (capacity: number) => ({
      keys: caches.map(
        (entry) =>
          new ort.Tensor(kvType, entry.key.subarray(0, capacity * perPosition), [
            1,
            capacity,
            kvHeads,
            headDim,
          ]),
      ),
      values: caches.map(
        (entry) =>
          new ort.Tensor(kvType, entry.value.subarray(0, capacity * perPosition), [
            1,
            capacity,
            kvHeads,
            headDim,
          ]),
      ),
    });
    let { keys: keyTensors, values: valueTensors } = cacheViews(cacheCapacity);

    const sourceIds = new BigInt64Array(contextLength);
    for (let index = 0; index < contextLength; index += 1) {
      sourceIds[index] = BigInt(source[index]);
    }

    const sourceMask = new BigInt64Array(contextLength);
    sourceMask.fill(1n);
    const sourcePositions = new BigInt64Array(contextLength);
    for (let index = 0; index < contextLength; index += 1) {
      sourcePositions[index] = BigInt(index);
    }

    const audioFeaturesTensor = new ort.Tensor('float32', audioData, [
      1,
      audioTokens,
      audioHidden,
    ]);

    const feeds: Record<string, OrtTensor> = {
      [names.inputIds]: new ort.Tensor('int64', sourceIds, [1, contextLength]),
      [names.audioFeatures]: audioFeaturesTensor,
      [names.attentionMask]: new ort.Tensor(
        'int64',
        sourceMask,
        [1, contextLength],
      ),
      [names.cachePosition]: new ort.Tensor('int64', sourcePositions, [
        contextLength,
      ]),
    };

    for (let layer = 0; layer < caches.length; layer += 1) {
      feeds[names.cacheKeyInputs[layer]] = keyTensors[layer];
      feeds[names.cacheValueInputs[layer]] = valueTensors[layer];
    }

    const copyDeltas = (
      outputs: Record<string, OrtTensor>,
      position: number,
      length: number,
    ): void => {
      for (let layer = 0; layer < caches.length; layer += 1) {
        const key = outputs[names.keyDeltas[layer]];
        const value = outputs[names.valueDeltas[layer]];

        if (!key || !value) {
          throw new AppError('The Qwen decoder did not return its KV deltas.', {
            code: 'DECODER_OUTPUT_MISSING',
            hint: `Returned tensors: ${Object.keys(outputs).join(', ') || '(none)'}.`,
          });
        }

        const keyData = key.data as Float32Array | Uint16Array;
        const valueData = value.data as Float32Array | Uint16Array;
        caches[layer].key.set(
          keyData.subarray(0, length * perPosition),
          position * perPosition,
        );
        caches[layer].value.set(
          valueData.subarray(0, length * perPosition),
          position * perPosition,
        );

        disposeTensor(key);
        disposeTensor(value);
      }
      activeCache.dirty = Math.max(activeCache.dirty, position + length);
    };

    const generated: number[] = [];
    let currentLength = contextLength;
    let nextToken = -1;
    const stepIds = new BigInt64Array(1);
    const stepMask = BigInt64Array.of(1n);
    const stepPosition = new BigInt64Array(1);
    const stepIdTensor = new ort.Tensor('int64', stepIds, [1, 1]);
    const stepMaskTensor = new ort.Tensor('int64', stepMask, [1, 1]);
    const stepPositionTensor = new ort.Tensor('int64', stepPosition, [1]);

    const prefillStart = profiler ? performance.now() : 0;
    const prefill = await decoder.run(feeds);
    profiler?.add('decoder', performance.now() - prefillStart);
    profiler?.add('decoderPrefill', performance.now() - prefillStart);
    profiler?.count('decoderRuns');
    const prefillLogits = prefill[names.logits];

    if (!prefillLogits || !(prefillLogits.data instanceof Float32Array)) {
      throw new AppError('The Qwen decoder did not return float32 logits.', {
        code: 'DECODER_OUTPUT_MISSING',
        hint: `Returned tensors: ${Object.keys(prefill).join(', ') || '(none)'}.`,
      });
    }

    const vocabulary = Number(prefillLogits.dims[2]);
    if (vocabulary <= tokenizer.audioPadId) {
      throw new AppError('The Qwen decoder vocabulary is not recognized.', {
        code: 'VOCAB_SIZE',
        hint: `The decoder returned ${vocabulary} logits per token.`,
      });
    }

    const lastOffset = (contextLength - 1) * vocabulary;
    nextToken =
      argmax(prefillLogits.data, lastOffset, lastOffset + vocabulary) -
      lastOffset;
    disposeTensor(prefillLogits);
    copyDeltas(prefill, 0, contextLength);

    const progressTotal = Math.max(
      8,
      Math.min(maxNewTokens, Math.ceil(audioTokens * 0.3) + 8),
    );
    let lastReportTime = 0;
    let lastPartialTime = 0;

    try {
      while (generated.length < maxNewTokens) {
        if (options.signal?.aborted) throw abortError();

        if (nextToken === tokenizer.eosId) break;

        generated.push(nextToken);

        options.onProgress?.({
          framesDone: Math.min(generated.length, progressTotal),
          framesTotal: progressTotal,
        });

        const partialNow = performance.now();
        if (options.onPartial && partialNow - lastPartialTime >= 80) {
          lastPartialTime = partialNow;
          options.onPartial(cleanQwenTranscript(tokenizer.decode(generated), this.model.languageOptions));
        }

        if (currentLength >= maxTotalLen || generated.length >= maxNewTokens) {
          break;
        }

        if (cacheCapacity <= currentLength) {
          const margin = cacheCapacity - contextLength;
          const nextMargin = Math.min(
            maxNewTokens + 4,
            Math.max(margin + 1, margin * 2),
          );
          cacheCapacity = Math.min(
            maxTotalLen,
            Math.max(contextLength + Math.max(1, nextMargin), currentLength + 1),
          );
          ({ keys: keyTensors, values: valueTensors } = cacheViews(cacheCapacity));
        }

        stepIds[0] = BigInt(nextToken);
        stepPosition[0] = BigInt(currentLength);
        const stepFeeds: Record<string, OrtTensor> = {
          [names.inputIds]: stepIdTensor,
          [names.audioFeatures]: audioFeaturesTensor,
          [names.attentionMask]: stepMaskTensor,
          [names.cachePosition]: stepPositionTensor,
        };

        for (let layer = 0; layer < caches.length; layer += 1) {
          stepFeeds[names.cacheKeyInputs[layer]] = keyTensors[layer];
          stepFeeds[names.cacheValueInputs[layer]] = valueTensors[layer];
        }

        const decoderStart = profiler ? performance.now() : 0;
        const step = await decoder.run(stepFeeds);
        profiler?.add('decoder', performance.now() - decoderStart);
        profiler?.count('decoderRuns');
        profiler?.count('generatedTokens');
        const logits = step[names.logits];

        if (!logits || !(logits.data instanceof Float32Array)) {
          throw new AppError('The Qwen decoder stopped returning logits.', {
            code: 'DECODER_OUTPUT_MISSING',
            hint: `Returned tensors: ${Object.keys(step).join(', ') || '(none)'}.`,
          });
        }

        const offset = (Number(logits.dims[1]) - 1) * vocabulary;
        nextToken =
          argmax(logits.data, offset, offset + vocabulary) - offset;
        disposeTensor(logits);
        copyDeltas(step, currentLength, 1);
        currentLength += 1;

        const now = performance.now();
        if (now - lastReportTime >= 80) {
          lastReportTime = now;
          await yieldToUi();
        }
      }

      options.onProgress?.({
        framesDone: progressTotal,
        framesTotal: progressTotal,
      });
      const postStart = profiler ? performance.now() : 0;
      const text = cleanQwenTranscript(tokenizer.decode(generated), this.model.languageOptions);
      profiler?.add('postprocess', performance.now() - postStart);
      profiler?.set('kvCacheLength', maxTotalLen);
      profiler?.set('audioTokens', audioTokens);
      options.onPartial?.(text);

      return {
        text,
        tokenCount: generated.length,
        frames: audioTokens,
      };
    } finally {
      disposeTensor(audioFeaturesTensor);
      disposeTensor(stepIdTensor);
      disposeTensor(stepMaskTensor);
      disposeTensor(stepPositionTensor);
    }
  }

  /**
   * Fluid Speech Mini uses a split frontend/encoder/decoder/joint graph. The
   * conv frontend is run in time chunks (as in the model's reference
   * transcribe.py) to keep activations bounded.
   */
  private async transcribeMini(
    samples: Float32Array,
    options: TranscribeOptions,
    batch?: TdtBatch,
  ): Promise<TranscriptionResult> {
    const ort = this.ort;
    const frontend = this.frontend;
    const encoder = this.encoder;
    const decoder = this.decoder;
    const joint = this.joint;
    const tokenizer = this.tokenizer;
    const names = this.miniNames;

    if (!ort || !frontend || !encoder || !decoder || !joint || !tokenizer || !names) {
      throw new AppError('The model is not loaded yet.', {
        code: 'MODEL_NOT_READY',
        hint: 'Load the model first, then try again.',
      });
    }

    if (options.signal?.aborted) throw abortError();
    await yieldToUi();

    const profiler = options.profiler;
    const featureStart = profiler ? performance.now() : 0;
    const padded = samples.length < 160 ? padSamples(samples, 160) : samples;
    const features = computeNemoLogMel(padded, {
      nMels: this.config.numMelBins,
      sampleRate: this.config.samplingRate,
      nFft: this.config.nFft,
      winLength: this.config.winLength,
      hopLength: this.config.hopLength,
      preemphasis: this.config.preemphasis,
      trailingFrame: true,
      layout: 'time-first',
    });

    if (features.validFrames <= 0) {
      return { text: '', tokenCount: 0, frames: 0 };
    }
    profiler?.add('featureExtraction', performance.now() - featureStart);

    const frames = features.frames;
    const nMels = features.nMels;
    const mask = new BigInt64Array(frames);
    mask.fill(1n, 0, features.validFrames);

    const validEncoderFrames = this.subsampled(features.validFrames);
    const total = this.subsampled(frames);
    const factor = this.config.subsamplingStride ** this.config.subsamplingLayers;
    const chunkFrames = this.config.frontendChunkFrames;
    const encoderHidden = this.config.encoderHidden;
    const hiddenStates = new Float32Array(total * encoderHidden);

    for (let a = 0; a < total; a += chunkFrames) {
      if (options.signal?.aborted) throw abortError();

      const b = Math.min(a + chunkFrames, total);
      const count = b - a;
      const start = a ? factor * (a - 1) : 0;
      const end = Math.min(frames, factor * (b + 1));
      const skip = a ? 1 : 0;
      const featureSlice = features.data.subarray(start * nMels, end * nMels);
      const frontendData = this.frontendTimeFirst
        ? featureSlice
        : transposeEncoder(featureSlice, end - start, nMels);
      const frontendTensor = new ort.Tensor(
        'float32',
        frontendData,
        this.frontendTimeFirst
          ? [1, end - start, nMels]
          : [1, nMels, end - start],
      );
      const maskTensor = new ort.Tensor('int64', mask.slice(start, end), [1, end - start]);
      const frontendStart = profiler ? performance.now() : 0;
      const runFrontend = () => frontend.run({
        [names.frontendFeatures]: frontendTensor,
        [names.frontendMask]: maskTensor,
      });
      const frontendOutputs = await (batch ? batch.encode(runFrontend) : runFrontend());
      profiler?.add('frontend', performance.now() - frontendStart);
      profiler?.count('frontendRuns');
      const frontendTensorOut = frontendOutputs[names.frontendOut];

      if (!frontendTensorOut || !(frontendTensorOut.data instanceof Float32Array)) {
        throw new AppError('The audio frontend did not return float32 features.', {
          code: 'FRONTEND_OUTPUT_MISSING',
          hint: `Returned tensors: ${Object.keys(frontendOutputs).join(', ') || '(none)'}.`,
        });
      }

      const yDims = frontendTensorOut.dims;
      if (yDims.length < 2) {
        throw new AppError('The audio frontend returned an unexpected shape.', {
          code: 'FRONTEND_SHAPE',
          hint: `Expected [1, frames, hidden] or [1, hidden, frames], received [${yDims.join(', ')}].`,
        });
      }

      const timeFirst = yDims[yDims.length - 1] === encoderHidden;
      const outHidden = timeFirst
        ? yDims[yDims.length - 1]
        : yDims[yDims.length - 2];
      const timeDim = timeFirst
        ? yDims[yDims.length - 2]
        : yDims[yDims.length - 1];

      if (outHidden !== encoderHidden) {
        throw new AppError('The audio frontend hidden size does not match the encoder.', {
          code: 'FRONTEND_HIDDEN_MISMATCH',
          hint: `Frontend outputs ${outHidden}, encoder expects ${encoderHidden}.`,
        });
      }

      const yData = frontendTensorOut.data;

      for (let i = 0; i < count; i += 1) {
        const sourceFrame = Math.min(skip + i, Math.max(0, timeDim - 1));
        const destination = (a + i) * encoderHidden;

        if (timeFirst) {
          hiddenStates.set(
            yData.subarray(sourceFrame * encoderHidden, (sourceFrame + 1) * encoderHidden),
            destination,
          );
        } else {
          for (let hidden = 0; hidden < encoderHidden; hidden += 1) {
            hiddenStates[destination + hidden] =
              yData[hidden * timeDim + sourceFrame];
          }
        }
      }
      disposeTensor(frontendTensor);
      disposeTensor(maskTensor);
      disposeTensor(frontendTensorOut);
    }

    const encoderData = this.encoderTimeFirst
      ? hiddenStates
      : transposeEncoder(hiddenStates, total, encoderHidden);
    const encoderTensor = new ort.Tensor(
      'float32',
      encoderData,
      this.encoderTimeFirst
        ? [1, total, encoderHidden]
        : [1, encoderHidden, total],
    );
    const lengthTensor = this.makeLengthTensor(ort, validEncoderFrames);
    const encoderStart = profiler ? performance.now() : 0;
    const encoderFeeds = {
      [names.encoderHidden]: encoderTensor,
      [names.encoderLength]: lengthTensor,
    };
    const runEncoder = () => encoder.run(encoderFeeds);
    const encoderOutputs = await (batch ? batch.encodeFrames(runEncoder, encoderFeeds) : runEncoder()).finally(() => {
      disposeTensor(encoderTensor);
      disposeTensor(lengthTensor);
    });
    profiler?.add('encoder', performance.now() - encoderStart);
    const encoderTensorOut = encoderOutputs[names.encoderOut];

    if (!encoderTensorOut || !(encoderTensorOut.data instanceof Float32Array)) {
      throw new AppError('The encoder did not return float32 embeddings.', {
        code: 'ENCODER_OUTPUT_MISSING',
        hint: `Returned tensors: ${Object.keys(encoderOutputs).join(', ') || '(none)'}.`,
      });
    }

    const encoded = this.readEncoderOutput(encoderTensorOut);
    const encodedFrames = Math.min(encoded.frames, validEncoderFrames);

    if (encodedFrames <= 0) {
      disposeTensor(encoderTensorOut);
      return { text: '', tokenCount: 0, frames: 0 };
    }

    let state1: OrtTensor = new ort.Tensor(
      'float32',
      new Float32Array(product(this.stateDims[0])),
      this.stateDims[0],
    );
    let state2: OrtTensor = new ort.Tensor(
      'float32',
      new Float32Array(product(this.stateDims[1])),
      this.stateDims[1],
    );
    let decoderState1: OrtTensor = state1;
    let decoderState2: OrtTensor = state2;

    const firstDecoderStart = profiler ? performance.now() : 0;
    const predict = (feeds: Record<string, OrtTensor>) => batch ? batch.decode(feeds) : decoder.run(feeds);
    const join = (feeds: Record<string, OrtTensor>) => batch ? batch.decode(feeds, joint) : joint.run(feeds);
    const firstDecode = await predict({
      [names.decoderToken]: this.makeMiniTokenTensor(ort, this.config.blankTokenId),
      [names.decoderH]: decoderState1,
      [names.decoderC]: decoderState2,
    });
    profiler?.add('decoder', performance.now() - firstDecoderStart);
    profiler?.count('decoderRuns');
    let decoderOut = firstDecode[names.decoderOut];
    decoderState1 = firstDecode[names.decoderHOut];
    decoderState2 = firstDecode[names.decoderCOut];

    if (!decoderOut || !decoderState1 || !decoderState2) {
      disposeTensor(encoderTensorOut);
      throw new AppError('The Mini decoder did not return its expected tensors.', {
        code: 'DECODER_OUTPUT_MISSING',
        hint: `Returned tensors: ${Object.keys(firstDecode).join(', ') || '(none)'}.`,
      });
    }

    const tokenIds: number[] = [];
    const miniFrames: number[] = [];
    const maxTokens = this.config.maxTokensPerStep;
    const budget = Math.max(1, encodedFrames * maxTokens - 1);
    const guard = encodedFrames * (maxTokens + 2) + 128;
    let frame = 0;
    let iterations = 0;
    let lastReportedFrame = -1;
    let lastReportTime = 0;
    let lastPartialTime = 0;
    const frameDims =
      product(this.jointEncoderDims) === encoded.hidden
        ? this.jointEncoderDims
        : [1, encoded.hidden];
    const frameData = new Float32Array(encoded.hidden);
    const frameTensor = new ort.Tensor('float32', frameData, frameDims);
    profiler?.set('encodedFrames', encodedFrames);
    profiler?.set('vocabSize', tokenizer.size);
    profiler?.set('maxTokensPerStep', maxTokens);
    const loopStart = profiler ? performance.now() : 0;

    try {
      while (frame < encodedFrames) {
        if (options.signal?.aborted) throw abortError();
        iterations += 1;
        profiler?.count('decoderIterations');
        if (iterations > guard) {
          throw new AppError('The decoder did not make progress.', {
            code: 'DECODE_STALLED',
            hint: 'Try a shorter recording.',
          });
        }

        frameData.set(encoded.data.subarray(frame * encoded.hidden, (frame + 1) * encoded.hidden));

        const decoderOutData = decoderOut.data as Float32Array;
        const decoderDims =
          this.jointDecoderDims &&
          product(this.jointDecoderDims) === decoderOutData.length
            ? this.jointDecoderDims
            : decoderOut.dims;
        const decoderTensor =
          decoderOut.dims.join(',') === decoderDims.join(',')
            ? decoderOut
            : new ort.Tensor('float32', decoderOutData, decoderDims);

        const jointStart = profiler ? performance.now() : 0;
        const jointOutputs = await join({
          [names.jointEncoder]: frameTensor,
          [names.jointDecoder]: decoderTensor,
        });
        profiler?.add('joint', performance.now() - jointStart);
        profiler?.count('jointRuns');
        if (decoderTensor !== decoderOut) disposeTensor(decoderTensor);
        const logitsTensor = jointOutputs[names.jointOut];

        if (!logitsTensor || !(logitsTensor.data instanceof Float32Array)) {
          throw new AppError('The joint network did not return float32 logits.', {
            code: 'DECODER_OUTPUT_MISSING',
            hint: `Returned tensors: ${Object.keys(jointOutputs).join(', ') || '(none)'}.`,
          });
        }

        const logits = logitsTensor.data;
        const vocabulary = tokenizer.size;

        if (logits.length <= vocabulary) {
          throw new AppError('This Mini export does not include duration logits.', {
            code: 'NOT_TDT',
            hint: 'Use the Fluid Speech Mini ONNX export from the catalog revision.',
          });
        }

        const token = argmax(logits, 0, vocabulary);
        const durationBin = argmax(logits, vocabulary, logits.length) - vocabulary;
        const step = this.config.durations[durationBin] ?? 0;
        const advance =
          token === this.config.blankTokenId && step === 0 ? 1 : step;

        for (const tensor of Object.values(jointOutputs)) disposeTensor(tensor);

        tokenIds.push(token);
        miniFrames.push(frame);
        frame += advance;

        const partialNow = performance.now();
        if (options.onPartial && partialNow - lastPartialTime >= 80) {
          lastPartialTime = partialNow;
          options.onPartial(tokenizer.decode(tokenIds));
        }

        if (
          frame >= encodedFrames ||
          tokenIds.length >= budget ||
          token === this.config.eosTokenId
        ) {
          break;
        }

        if (token !== this.config.blankTokenId) {
          const tokenTensor = this.makeMiniTokenTensor(ort, token);
          const oldOut = decoderOut;
          const oldState1 = decoderState1;
          const oldState2 = decoderState2;
          const decoderStart = profiler ? performance.now() : 0;
          const next = await predict({
            [names.decoderToken]: tokenTensor,
            [names.decoderH]: decoderState1,
            [names.decoderC]: decoderState2,
          });
          profiler?.add('decoder', performance.now() - decoderStart);
          profiler?.count('decoderRuns');
          decoderOut = next[names.decoderOut];
          decoderState1 = next[names.decoderHOut];
          decoderState2 = next[names.decoderCOut];

          if (!decoderOut || !decoderState1 || !decoderState2) {
            throw new AppError('The Mini decoder lost its recurrent state.', {
              code: 'DECODER_STATE_MISSING',
              hint: 'Re-download the model or check the export revision.',
            });
          }

          disposeTensor(tokenTensor);
          disposeTensor(oldOut);
          disposeTensor(oldState1);
          disposeTensor(oldState2);
          for (const tensor of Object.values(next)) {
            if (tensor === decoderOut || tensor === decoderState1 || tensor === decoderState2) continue;
            disposeTensor(tensor);
          }
        }

        const now = performance.now();
        if (
          options.onProgress &&
          (frame - lastReportedFrame >= 8 || now - lastReportTime >= 60)
        ) {
          options.onProgress({
            framesDone: Math.min(frame, encodedFrames),
            framesTotal: encodedFrames,
          });
          lastReportedFrame = frame;
          lastReportTime = now;
        }
      }

      options.onProgress?.({ framesDone: encodedFrames, framesTotal: encodedFrames });
      options.onPartial?.(tokenizer.decode(tokenIds));
    } finally {
      disposeTensor(decoderOut);
      disposeTensor(decoderState1);
      disposeTensor(decoderState2);
      disposeTensor(state1);
      disposeTensor(state2);
      disposeTensor(frameTensor);
      disposeTensor(encoderTensorOut);
    }
    profiler?.add('decodeLoop', performance.now() - loopStart);
    const postStart = profiler ? performance.now() : 0;
    const text = tokenizer.decode(tokenIds);
    const words = tokenizer.wordTimings(tokenIds, miniFrames, TDT_FRAME_SECONDS, encodedFrames);
    profiler?.add('postprocess', performance.now() - postStart);

    return {
      text,
      tokenCount: tokenIds.length,
      frames: encodedFrames,
      words,
    };
  }

  private subsampled(frames: number): number {
    const { subsamplingKernel, subsamplingStride, subsamplingLayers } = this.config;
    const padding = ((subsamplingKernel - 1) >> 1) * 2 - subsamplingKernel;
    let value = frames;

    for (let layer = 0; layer < subsamplingLayers; layer += 1) {
      value = Math.floor((value + padding) / subsamplingStride + 1);
    }

    return value;
  }

  private makeMiniTokenTensor(ort: OrtModule, token: number): OrtTensor {
    if (this.miniTokenDtype === 'int32') {
      return new ort.Tensor('int32', Int32Array.of(token), [1, 1]);
    }
    return new ort.Tensor('int64', BigInt64Array.of(BigInt(token)), [1, 1]);
  }

  private async doLoad(signal?: AbortSignal): Promise<void> {
    this.emit({ phase: 'storage', message: 'Preparing local storage…' });

    if (signal?.aborted) throw abortError();

    try {
      const folder = this.memoryOnly ? null : await modelFolder();
      if (folder?.parent && !folder.directory) {
        this.recordWarning('Model folder unavailable. Using browser storage until you reconnect it in Models > Storage.');
      }
      const transformers = usesTransformersCache(this.model);
      const cache = this.memoryOnly ? null : await openSpeechCache(
        transformers ? 'transformers' : 'speech', folder?.directory ?? null,
        message => this.recordWarning(message),
      );
      if (this.model.pipeline === 'granite-speech') {
        await this.loadGranite(cache, signal);

        if (this.disposed) throw abortError('Model loading was cancelled.');
        this.emit({ phase: 'ready', message: 'Model ready.' });
        return;
      }

      if (this.model.pipeline === 'moonshine' || this.model.pipeline === 'whisper') {
        await this.loadTransformersAsr(cache, signal);

        if (this.disposed) throw abortError('Model loading was cancelled.');
        this.emit({ phase: 'ready', message: 'Model ready.' });
        return;
      }

      if (this.model.requiresWebGPU === 'shader-f16') {
        const gpu = this.useWebGPU ? await detectWebGPU() : null;
        if (!gpu?.supported || !gpu.shaderF16) {
          throw new AppError(this.model.name + ' requires WebGPU with shader-f16 support.', {
            code: 'WEBGPU_REQUIRED',
            hint: this.model.pipeline === 'cohere-asr' ? 'Choose Cohere Transcribe 2.0 Nano on this device.' : 'Choose Qwen3-ASR 0.6B on this device.',
          });
        }
      }

      const specs = resolveModelFiles(this.modelId, this.variantId, this.clean);

      // A single file above ~2 GB cannot be allocated as a contiguous buffer
      // in Chromium, and ONNX Runtime's external-data path needs one buffer per
      // file. Fail before downloading 2.6 GB that cannot be loaded.
      const oversizedFile = specs.find((spec) => spec.size >= 2_000_000_000);
      if (oversizedFile) {
        throw new AppError(
          `The ${oversizedFile.name} file is ${Math.round(oversizedFile.size / 1_000_000)} MB. Chromium cannot allocate a single buffer this large in a tab.`,
          {
            code: 'MODEL_FILE_TOO_LARGE',
            hint: 'Choose the Compact variant. Full precision needs a runtime that can memory-map the external weights.',
          },
        );
      }

      const ortPromise = getOrt(this.useWebGPU ? 'webgpu' : 'wasm');
      // If the download fails before we await this, the import must not surface
      // as an unhandled rejection.
      void ortPromise.catch(() => undefined);

      const totalBytes = specs.reduce((sum, spec) => sum + spec.size, 0);
      const blobs = new Map<ModelFileRole, ModelData>();
      const rateMeter = new DownloadRateMeter();
      let loadedBytes = 0;
      let networkLoadedBytes = 0;

      for (const spec of specs) {
        if (signal?.aborted) throw abortError();
        if (this.disposed) throw abortError('Model loading was cancelled.');

        this.emit({
          phase: 'download',
          message: `Downloading ${spec.name}…`,
          download: {
            file: spec.name,
            fileLoaded: 0,
            fileTotal: spec.size,
            loaded: loadedBytes,
            total: totalBytes,
            networkLoaded: networkLoadedBytes,
            bytesPerSecond: null,
            etaSeconds: null,
          },
        });

        const file = await loadFile(
          spec,
          cache,
          (fileLoaded, fileTotal, fileNetworkLoaded) => {
            const loaded = Math.min(totalBytes, loadedBytes + fileLoaded);
            const networkLoaded = networkLoadedBytes + fileNetworkLoaded;
            const bytesPerSecond = rateMeter.update(networkLoaded);
            const etaSeconds =
              bytesPerSecond && bytesPerSecond > 0
                ? Math.max(0, (totalBytes - loaded) / bytesPerSecond)
                : null;

            this.emit({
              phase: 'download',
              message: `Downloading ${spec.name}…`,
              download: {
                file: spec.name,
                fileLoaded,
                fileTotal,
                loaded,
                total: totalBytes,
                networkLoaded,
                bytesPerSecond,
                etaSeconds,
              },
            });
          },
          signal,
          this.memoryOnly,
        );

        blobs.set(spec.role, file.data);
        loadedBytes += file.size;
        networkLoadedBytes += file.networkLoaded;

        if (file.warning) this.recordWarning(file.warning);
      }

      if (signal?.aborted) throw abortError();
      if (this.disposed) throw abortError('Model loading was cancelled.');

      const ort = await ortPromise;
      this.ort = ort;

      this.emit({ phase: 'download', message: 'Model files ready.' });

      if (this.model.pipeline === 'cactus') {
        const script = blobs.get('cactusScript');
        const wasm = blobs.get('cactusWasm');
        const weights = blobs.get('cactusModel');
        if (!script || !wasm || !weights) {
          throw new AppError('The model download is incomplete.', {
            code: 'MODEL_FILES_MISSING',
            hint: 'Clear the cached model and try again.',
          });
        }
        this.emit({ phase: 'session', message: 'Starting the Cactus engine…' });
        this.cactus = await CactusModel.create(
          await modelDataToText(script),
          await modelDataToArrayBuffer(wasm),
          new Uint8Array(await modelDataToArrayBuffer(weights)),
        );
        this.backend = 'wasm';
        if (this.disposed) throw abortError('Model loading was cancelled.');
        this.emit({ phase: 'ready', message: 'Model ready.' });
        return;
      }

      if (this.model.pipeline === 'omnilingual') {
        await this.loadOmnilingualSession(ort, blobs, signal);

        if (this.disposed) throw abortError('Model loading was cancelled.');
        this.emit({ phase: 'ready', message: 'Model ready.' });
        return;
      }

      if (this.model.pipeline === 'qwen3-asr') {
        await this.loadQwenSessions(ort, blobs, signal);

        if (this.disposed) throw abortError('Model loading was cancelled.');
        this.emit({ phase: 'ready', message: 'Model ready.' });
        return;
      }

      if (this.model.pipeline === 'qwen3-asr-webgpu' || this.model.pipeline === 'cohere-asr' || this.model.pipeline === 'nemotron') {
        await this.loadExternalAsrSessions(ort, blobs, specs, signal);
        this.emit({ phase: 'ready', message: 'Model ready.' });
        return;
      }

      const configBlob = blobs.get('config');
      const vocabBlob = blobs.get('vocab');
      const tokenizerBlob = blobs.get('tokenizer');

      if (!configBlob || (!vocabBlob && !tokenizerBlob)) {
        throw new AppError('The model download is incomplete.', {
          code: 'MODEL_FILES_MISSING',
          hint: 'Clear the cached model and try again.',
        });
      }

      this.config = resolveConfig(await modelDataToText(configBlob));

      if (tokenizerBlob) {
        this.tokenizer = VocabularyTokenizer.fromTokenizerJson(
          await modelDataToText(tokenizerBlob),
          {
            blankId: this.config.blankTokenId,
            padId: this.config.padTokenId,
          },
        );
      } else if (vocabBlob) {
        const vocab = await modelDataToText(vocabBlob);
        // The projected export omits the TDT blank from vocab.txt.
        this.tokenizer = new VocabularyTokenizer(this.model.pipeline === 'projected-tdt'
          ? `${vocab}\n<blk> ${this.config.blankTokenId}`
          : vocab);
      }

      const dataNameFor = (role: ModelFileRole): string | undefined =>
        specs.find((spec) => spec.role === role)?.name;

      if (this.model.pipeline === 'fluid-mini-tdt') {
        await this.loadMiniSessions(ort, blobs, dataNameFor, signal);
      } else if (this.model.pipeline === 'zipformer') {
        await this.loadZipformerSessions(ort, blobs, signal);
      } else {
        await this.loadFusedSessions(ort, blobs, dataNameFor, signal);
      }

      if (this.disposed) throw abortError('Model loading was cancelled.');

      this.emit({ phase: 'ready', message: 'Model ready.' });
    } catch (error) {
      await this.releaseSessions();

      if (isAbortError(error) || error instanceof AppError) throw error;

      const storageFailure = hasUnreadableStorageCause(error);
      if (!storageFailure) {
        console.error('[LocalScribe] model load failed', error);
      }

      const numericAbort = typeof error === 'number';
      const detail = numericAbort
        ? `ONNX Runtime aborted with code ${error}. Release builds of the WebAssembly runtime omit the underlying message.`
        : error instanceof Error
          ? error.message
          : String(error);

      throw new AppError('The model could not be loaded on this device.', {
        code: 'MODEL_LOAD_FAILED',
        cause: error,
        hint:
          (numericAbort
            ? 'This usually means the model exceeded the browser’s roughly 4 GB WebAssembly limit or used an operator this backend cannot run. Try the Compact variant or a smaller model. '
            : '') +
          `Underlying error: ${detail}${detail.endsWith('.') ? '' : '.'} ` +
          'If this repeats, close other tabs to free memory and use a recent desktop build of Chrome or Edge.' +
          (this.model.requiresWebGPU ? '' : ' A failed WebGPU attempt already falls back to CPU.'),
      });
    }
  }

  private async loadTransformersAsr(cache: SpeechCache | null, signal?: AbortSignal): Promise<void> {
    const specs = resolveModelFiles(this.modelId, this.variantId, this.clean);
    const totalBytes = this.variant.approxBytes;
    const loadedByFile = new Map<string, number>();
    const meter = new DownloadRateMeter();
    let loadedBytes = 0;

    const onProgress = (event: SpeechProgressEvent): void => {
      if (event.status !== 'progress' && event.status !== 'done') return;

      const rawFile = event.file ?? event.name ?? 'model file';
      const spec = specs.find(
        (entry) => rawFile === entry.name || rawFile.endsWith(`/${entry.name}`),
      );
      const key = spec?.name ?? rawFile;
      const fileTotal = Number(event.total) || spec?.size || 0;
      const loaded =
        event.status === 'done'
          ? fileTotal
          : Math.min(Number(event.loaded) || 0, fileTotal || Infinity);
      const previous = loadedByFile.get(key) ?? 0;

      if (loaded <= previous) return;

      loadedByFile.set(key, loaded);
      loadedBytes += loaded - previous;

      const total = Math.max(totalBytes, loadedBytes);
      const bytesPerSecond = meter.update(loadedBytes);
      const etaSeconds =
        bytesPerSecond && bytesPerSecond > 0
          ? Math.max(0, (total - loadedBytes) / bytesPerSecond)
          : null;

      this.emit({
        phase: 'download',
        message: `Downloading ${spec?.name ?? rawFile}…`,
        download: {
          file: spec?.name ?? rawFile,
          fileLoaded: loaded,
          fileTotal: fileTotal || loaded,
          loaded: loadedBytes,
          total,
          networkLoaded: loadedBytes,
          bytesPerSecond,
          etaSeconds,
        },
      });
    };

    this.emit({ phase: 'storage', message: 'Preparing local storage…' });

    const engine = new TransformersAsrEngine({
      repo: this.model.repo,
      revision: this.model.revision,
      dtype: this.variant.id === 'fp32-q8'
        ? { encoder_model: 'fp32', decoder_model_merged: 'q8' }
        : this.variant.id === 'q8' ? 'q8' : 'fp32',
      timestamps: this.model.timestamps,
      language: this.language.toLowerCase() || undefined,
      memoryOnly: this.memoryOnly,
      customCache: cache?.folder ? cache : null,
      onProgress,
    });

    this.transformersAsr = engine;

    if (signal?.aborted) throw abortError();

    this.emit({
      phase: 'session',
      message: `Loading ${this.model.name} with Transformers.js…`,
    });

    await engine.load();

    if (signal?.aborted) throw abortError();
    this.backend = engine.device;
  }

  private async loadGranite(cache: SpeechCache | null, signal?: AbortSignal): Promise<void> {
    if (!this.useWebGPU) {
      throw new AppError('Granite Speech requires WebGPU.', {
        code: 'WEBGPU_REQUIRED',
        hint:
          'Its 4-bit GatherBlockQuantized embedding has no CPU kernel. Use a WebGPU-capable Chrome or Edge, or choose Rumble-2-Flash, Qwen3-ASR, Fluid Speech, or Parakeet Redux.',
      });
    }

    const specs = resolveModelFiles(this.modelId, this.variantId, this.clean);
    const totalBytes = this.variant.approxBytes;
    const loadedByFile = new Map<string, number>();
    const meter = new DownloadRateMeter();
    let loadedBytes = 0;

    const onProgress = (event: GraniteProgressEvent): void => {
      if (event.status !== 'progress' && event.status !== 'done') return;

      const rawFile = event.file ?? event.name ?? 'model file';
      const spec = specs.find(
        (entry) => rawFile === entry.name || rawFile.endsWith(`/${entry.name}`),
      );
      const key = spec?.name ?? rawFile;
      const fileTotal = Number(event.total) || spec?.size || 0;
      const loaded =
        event.status === 'done'
          ? fileTotal
          : Math.min(Number(event.loaded) || 0, fileTotal || Infinity);
      const previous = loadedByFile.get(key) ?? 0;

      if (loaded <= previous) return;

      loadedByFile.set(key, loaded);
      loadedBytes += loaded - previous;

      const total = Math.max(totalBytes, loadedBytes);
      const bytesPerSecond = meter.update(loadedBytes);
      const etaSeconds =
        bytesPerSecond && bytesPerSecond > 0
          ? Math.max(0, (total - loadedBytes) / bytesPerSecond)
          : null;

      this.emit({
        phase: 'download',
        message: `Downloading ${spec?.name ?? rawFile}…`,
        download: {
          file: spec?.name ?? rawFile,
          fileLoaded: loaded,
          fileTotal: fileTotal || loaded,
          loaded: loadedBytes,
          total,
          networkLoaded: loadedBytes,
          bytesPerSecond,
          etaSeconds,
        },
      });
    };

    this.emit({ phase: 'storage', message: 'Preparing local storage…' });

    const engine = new GraniteEngine({
      repo: this.model.repo,
      revision: this.model.revision,
      useWebGPU: this.useWebGPU,
      memoryOnly: this.memoryOnly,
      customCache: cache?.folder ? cache : null,
      onProgress,
      onWarning: (message) => this.recordWarning(message),
    });

    this.granite = engine;

    if (signal?.aborted) throw abortError();

    this.emit({
      phase: 'session',
      message: 'Loading Granite Speech with Transformers.js…',
    });

    await engine.load();

    if (signal?.aborted) throw abortError();
    this.backend = engine.device;
  }

  private async loadOmnilingualSession(
    ort: OrtModule,
    blobs: Map<ModelFileRole, ModelData>,
    signal?: AbortSignal,
  ): Promise<void> {
    const modelBlob = blobs.get('encoderGraph');
    const tokensBlob = blobs.get('vocab');

    if (!modelBlob || !tokensBlob) {
      throw new AppError('The model download is incomplete.', {
        code: 'MODEL_FILES_MISSING',
        hint: 'Clear the cached model and try again.',
      });
    }

    if (signal?.aborted) throw abortError();

    this.emit({
      phase: 'session',
      message: `Loading ${this.model.name} into ONNX Runtime…`,
    });

    const result = await createSession({
      ort,
      graph: await modelDataToArrayBuffer(modelBlob),
      label: this.model.name,
      preferWebGPU: false,
      onWarning: (message) => this.recordWarning(message),
    });
    this.omnilingualSession = result.session;
    this.backend = result.backend;
    this.omnilingualTokens = parseOmnilingualTokens(
      await modelDataToText(tokensBlob),
    );

    if (signal?.aborted) throw abortError();
  }

  private async loadQwenSessions(
    ort: OrtModule,
    blobs: Map<ModelFileRole, ModelData>,
    signal?: AbortSignal,
  ): Promise<void> {
    const convBlob = blobs.get('convFrontend');
    const encoderGraphBlob = blobs.get('encoderGraph');
    const decoderGraphBlob = blobs.get('decoderGraph');
    const vocabBlob = blobs.get('tokenizerVocab');
    const mergesBlob = blobs.get('tokenizerMerges');
    const tokenizerConfigBlob = blobs.get('tokenizerConfig');

    if (
      !convBlob ||
      !encoderGraphBlob ||
      !decoderGraphBlob ||
      !vocabBlob ||
      !mergesBlob ||
      !tokenizerConfigBlob
    ) {
      throw new AppError('The model download is incomplete.', {
        code: 'MODEL_FILES_MISSING',
        hint: 'Clear the cached model and try again.',
      });
    }

    this.emit({
      phase: 'session',
      message: `Loading the ${this.model.name} audio frontend…`,
    });

    const convResult = await createSession({
      ort,
      graph: await modelDataToArrayBuffer(convBlob),
      label: `${this.model.name} conv frontend`,
      preferWebGPU: this.useWebGPU,
      onWarning: (message) => this.recordWarning(message),
    });
    this.convFrontend = convResult.session;

    if (signal?.aborted) throw abortError();
    if (this.disposed) throw abortError('Model loading was cancelled.');

    this.emit({
      phase: 'session',
      message: `Loading the ${this.model.name} encoder into ONNX Runtime…`,
    });

    const encoderResult = await createSession({
      ort,
      graph: await modelDataToArrayBuffer(encoderGraphBlob),
      label: `${this.model.name} encoder`,
      preferWebGPU: this.useWebGPU,
      onWarning: (message) => this.recordWarning(message),
    });
    this.encoder = encoderResult.session;
    this.backend = encoderResult.backend;

    if (signal?.aborted) throw abortError();
    if (this.disposed) throw abortError('Model loading was cancelled.');

    this.emit({
      phase: 'session',
      message: `Loading the ${this.model.name} KV-cache decoder…`,
    });

    // The int8 decoder uses dynamic-quantized matmuls that are not a good fit
    // for WebGPU, and its KV cache is passed as CPU tensors. Keep it on WASM.
    const decoderResult = await createSession({
      ort,
      graph: await modelDataToArrayBuffer(decoderGraphBlob),
      label: `${this.model.name} decoder`,
      preferWebGPU: false,
      onWarning: (message) => this.recordWarning(message),
    });
    this.decoder = decoderResult.session;

    this.qwenNames = resolveQwenNames(
      this.convFrontend,
      this.encoder,
      this.decoder,
    );

    try {
      this.qwenTokenizer = new QwenTokenizer(
        await modelDataToText(vocabBlob),
        await modelDataToText(mergesBlob),
        await modelDataToText(tokenizerConfigBlob),
      );
    } catch (error) {
      throw new AppError('The Qwen tokenizer could not be read.', {
        code: 'VOCAB_INVALID',
        cause: error,
        hint: 'Clear the cached model and try again.',
      });
    }

    console.info(`[LocalScribe] ${this.model.name} Qwen3 tensors`, {
      convInputs: this.convFrontend.inputNames,
      convOutputs: this.convFrontend.outputNames,
      encoderInputs: this.encoder.inputNames,
      encoderOutputs: this.encoder.outputNames,
      decoderInputs: this.decoder.inputNames,
      decoderOutputs: this.decoder.outputNames,
      backend: this.backend,
    });
  }

  private async loadExternalAsrSessions(
    ort: OrtModule,
    blobs: Map<ModelFileRole, ModelData>,
    specs: ResolvedModelFile[],
    signal?: AbortSignal,
  ): Promise<void> {
    const cohere = this.model.pipeline === 'cohere-asr';
    const requireFile = (role: ModelFileRole): ModelData => {
      const data = blobs.get(role);
      if (data) return data;
      throw new AppError('The model download is incomplete.', {
        code: 'MODEL_FILES_MISSING',
        hint: 'Clear the cached model and try again.',
      });
    };
    const assertActive = () => {
      signal?.throwIfAborted();
      if (this.disposed) throw abortError('Model loading was cancelled.');
    };
    const open = async (
      graphRole: ModelFileRole,
      dataRole: ModelFileRole,
      preferredOutputLocation?:
        | SessionOptions['preferredOutputLocation']
        | ((graph: ArrayBuffer) => SessionOptions['preferredOutputLocation']),
    ) => {
      assertActive();
      const spec = specs.find((file) => file.role === dataRole);
      const shard = graphRole === 'encoderGraph' && specs.find(file => file.role === 'encoderData2');
      this.emit({ phase: 'session', message: `Loading ${spec?.name ?? graphRole}…` });
      let graph = await modelDataToArrayBuffer(requireFile(graphRole));
      if (cohere && this.batchDecoding && graphRole === 'decoderGraph') {
        const { batchDecoder } = await import('./cohere-batch.ts');
        graph = batchDecoder(graph, this.variant.id === 'q4f16');
      } else if (cohere && this.batchDecoding && graphRole === 'encoderGraph' && preferredOutputLocation) {
        const { cohereEncoderGraph } = await import('./cohere-encoder.ts');
        graph = cohereEncoderGraph(graph, this.variant.id === 'q4f16');
      }
      const outputLocation = typeof preferredOutputLocation === 'function'
        ? preferredOutputLocation(graph)
        : preferredOutputLocation;
      const { session, backend } = await createSession({
        ort,
        graph,
        data: requireFile(dataRole),
        dataName: spec?.name.split('/').at(-1),
        label: this.model.name,
        preferWebGPU: this.useWebGPU,
        secondShard: shard ? { path: shard.name.split('/').at(-1)!, data: requireFile(shard.role) } : undefined,
        webgpuOnly: Boolean(this.model.requiresWebGPU),
        preferredOutputLocation: outputLocation,
        onWarning: (message) => this.recordWarning(message),
      });
      if (graphRole === 'encoderGraph' || backend === 'wasm') this.backend = backend;
      blobs.delete(graphRole);
      blobs.delete(dataRole);
      if (shard) blobs.delete(shard.role);
      return { session, backend };
    };

    if (this.model.pipeline === 'nemotron') {
      const { Nemotron } = await import('./nemotron.ts');
      this.encoder = (await open('encoderGraph', 'encoderData')).session;
      this.decoder = (await open('decoderGraph', 'decoderData')).session;
      this.joint = (await open('jointGraph', 'jointData')).session;
      const vocab = await modelDataToText(requireFile('vocab'));
      assertActive();
      this.nemotron = new Nemotron(ort, this.encoder, this.decoder, this.joint, vocab, this.language);
      return;
    }

    if (cohere) {
      const { CohereAsr, cohereDecoderOutputLocations, cohereEncoderOutputLocations } = await import('./cohere-asr.ts');
      // Keep decoder KV caches on the GPU only when both sessions run there.
      const decoderResult = await open('decoderGraph', 'decoderData', cohereDecoderOutputLocations).catch(error => {
        if (!this.batchDecoding || isAbortError(error) || hasUnreadableStorageCause(error)) throw error;
        throw new AppError('Could not load the batched Cohere decoder.', {
          code: 'BATCH_DECODER_LOAD', cause: error, hint: 'Try turning off batch decoding.',
        });
      });
      const decoderGpu = decoderResult.backend === 'webgpu';
      this.decoder = decoderResult.session;
      const encoderResult = await open('encoderGraph', 'encoderData', decoderGpu ? cohereEncoderOutputLocations : undefined)
        .catch(error => {
          if (!this.batchDecoding || !decoderGpu || isAbortError(error) || hasUnreadableStorageCause(error)) throw error;
          throw new AppError('Could not load the batched Cohere encoder.', {
            code: 'BATCH_DECODER_LOAD', cause: error, hint: 'Try turning off batch decoding.',
          });
        });
      this.encoder = encoderResult.session;
      if (!decoderGpu) this.backend = 'wasm';
      const features = await modelDataToText(requireFile('preprocessor'));
      const tokenizer = await modelDataToText(requireFile('tokenizer'));
      const config = await modelDataToText(requireFile('tokenizerConfig'));
      assertActive();
      this.cohere = new CohereAsr(ort, this.encoder, this.decoder, features, tokenizer, config, this.language, this.clean,
        this.variant.id === 'q4f16' ? 2 : 4);
      return;
    }

    const { QwenWebGpu, qwenWebGpuOutputLocations } = await import('./qwen-webgpu.ts');
    const vocab = await modelDataToText(requireFile('tokenizerVocab'));
    const merges = await modelDataToText(requireFile('tokenizerMerges'));
    const config = await modelDataToText(requireFile('tokenizerConfig'));
    const preprocessor = JSON.parse(await modelDataToText(requireFile('preprocessor')));
    const tokenizer = new QwenTokenizer(vocab, merges, config);
    this.encoder = (await open('encoderGraph', 'encoderData')).session;
    this.embedding = (await open('embedTokens', 'embedTokensData')).session;
    this.decoder = (await open('decoderGraph', 'decoderData', qwenWebGpuOutputLocations())).session;
    assertActive();
    this.qwenWebGpu = new QwenWebGpu(
      ort, this.encoder, this.embedding, this.decoder, tokenizer, preprocessor, this.language,
      this.model.languageOptions,
    );
    this.backend = 'webgpu';
  }

  private async loadZipformerSessions(
    ort: OrtModule,
    blobs: Map<ModelFileRole, ModelData>,
    signal?: AbortSignal,
  ): Promise<void> {
    const encoderBlob = blobs.get('encoderGraph');
    const decoderBlob = blobs.get('decoderGraph');
    const joinerBlob = blobs.get('jointGraph');
    const vocabBlob = blobs.get('vocab');

    if (!encoderBlob || !decoderBlob || !joinerBlob || !vocabBlob) {
      throw new AppError('The model download is incomplete.', {
        code: 'MODEL_FILES_MISSING',
        hint: 'Clear the cached model and try again.',
      });
    }

    const open = async (blob: ModelData, role: string) => createSession({
      ort,
      graph: await modelDataToArrayBuffer(blob),
      label: `${this.model.name} ${role}`,
      preferWebGPU: false,
      onWarning: (message) => this.recordWarning(message),
    });

    this.emit({ phase: 'session', message: 'Loading the Zipformer encoder, decoder, and joiner…' });
    const [encoderResult, decoderResult, joinerResult] = await Promise.all([
      open(encoderBlob, 'encoder'),
      open(decoderBlob, 'decoder'),
      open(joinerBlob, 'joiner'),
    ]);
    this.encoder = encoderResult.session;
    this.decoder = decoderResult.session;
    this.joint = joinerResult.session;
    this.backend = encoderResult.backend;

    if (signal?.aborted) throw abortError();
    if (this.disposed) throw abortError('Model loading was cancelled.');

    this.zipformer = new ZipformerEngine(
      ort,
      this.encoder,
      this.decoder,
      this.joint,
      await modelDataToText(vocabBlob),
    );
  }

  private async loadTdtSession(
    blob: ModelData, kind: 'mini' | 'joint' | 'phonon' | 'mini-encoder' | null, options: Omit<CreateSessionArgs, 'graph'>,
  ) {
    const graph = await modelDataToArrayBuffer(blob);
    if (!this.batchDecoding || !kind) return createSession({ ...options, graph });
    try {
      if (kind === 'mini-encoder') {
        const { miniEncoderGraph } = await import('./mini-encoder-graph.ts');
        return await createSession({ ...options, graph: miniEncoderGraph(graph) });
      }
      const { tdtBatchGraph } = await import('./tdt-graph.ts');
      return await createSession({ ...options, graph: tdtBatchGraph(graph, kind) });
    } catch (error) {
      if (isAbortError(error) || hasUnreadableStorageCause(error)) throw error;
      throw new AppError('Could not load the batched ' + options.label + '.', {
        code: 'BATCH_DECODER_LOAD', cause: error, hint: 'Try turning off batch decoding.',
      });
    }
  }

  private async loadFusedSessions(
    ort: OrtModule,
    blobs: Map<ModelFileRole, ModelData>,
    dataNameFor: (role: ModelFileRole) => string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const encoderGraphBlob = blobs.get('encoderGraph');
    const decoderGraphBlob = blobs.get('decoderGraph');
    const preprocessorBlob = blobs.get('preprocessorGraph');

    if (!encoderGraphBlob || !decoderGraphBlob) {
      throw new AppError('The model download is incomplete.', {
        code: 'MODEL_FILES_MISSING',
        hint: 'Clear the cached model and try again.',
      });
    }

    if (preprocessorBlob) {
      this.emit({
        phase: 'session',
        message: `Loading the ${this.model.name} audio preprocessor…`,
      });

      const preprocessorResult = await createSession({
        ort,
        graph: await modelDataToArrayBuffer(preprocessorBlob),
        label: `${this.model.name} preprocessor`,
        preferWebGPU: false,
        onWarning: (message) => this.recordWarning(message),
      });
      this.preprocessor = preprocessorResult.session;
    }

    this.emit({
      phase: 'session',
      message: `Loading the ${this.model.name} encoder into ONNX Runtime…`,
    });

    const encoderResult = await createSession({
      ort,
      graph: await modelDataToArrayBuffer(encoderGraphBlob),
      data: blobs.get('encoderData'),
      dataName: dataNameFor('encoderData'),
      label: `${this.model.name} encoder`,
      preferWebGPU: this.useWebGPU,
      onWarning: (message) => this.recordWarning(message),
    });

    this.encoder = encoderResult.session;
    this.backend = encoderResult.backend;

    if (signal?.aborted) throw abortError();
    if (this.disposed) throw abortError('Model loading was cancelled.');

    this.emit({ phase: 'session', message: 'Loading the TDT decoder…' });

    const projected = this.model.pipeline === 'projected-tdt';
    if ((this.modelId === 'parakeet-redux' || this.modelId === 'parakeet-ultra') &&
        this.batchDecoding && this.backend === 'webgpu' && this.variantId === 'fp32-decoder') {
      const { encodeParakeetRows, canGroupParakeet } = await import('./parakeet-encoder.ts');
      const limit = this.modelId === 'parakeet-ultra' ? 2 : 4;
      this.batchEncoder = clips => canGroupParakeet(clips)
        ? rows => encodeParakeetRows(ort, encoderResult.session, rows, limit)
        : undefined;
    }
    const decoderResult = await this.loadTdtSession(decoderGraphBlob, projected ? 'phonon' : null, {
      ort,
      data: blobs.get('decoderData'),
      dataName: dataNameFor('decoderData'),
      label: `${this.model.name} decoder`,
      preferWebGPU: false,
      extra: projected ? { session: { disable_quant_qdq: '1' } } : undefined,
      onWarning: (message) => this.recordWarning(message),
    });

    this.decoder = decoderResult.session;
    this.names = projected ? {
      encoderAudio: 'features',
      encoderOut: 'encoded',
      decoderEncoder: 'encoded',
      decoderTargets: 'token',
      decoderState1: 'h',
      decoderState2: 'c',
      decoderOut: 'logits',
      decoderState1Out: 'h_out',
      decoderState2Out: 'c_out',
    } : resolveTensorNames(this.encoder, this.decoder);
    if (projected) this.featuresFirst = false;
    else this.readEncoderLayout(this.encoder);
    this.readDecoderMetadata(this.decoder);
    this.readLengthDtype(this.encoder);

    // Keep the console useful when adapting to a different export. The app
    // itself never logs audio or transcript content.
    console.info(`[LocalScribe] ${this.model.name} encoder tensors`, {
      inputs: this.encoder.inputNames,
      outputs: this.encoder.outputNames,
      backend: this.backend,
    });
    console.info(`[LocalScribe] ${this.model.name} decoder tensors`, {
      inputs: this.decoder.inputNames,
      outputs: this.decoder.outputNames,
    });
  }

  private async loadMiniSessions(
    ort: OrtModule,
    blobs: Map<ModelFileRole, ModelData>,
    dataNameFor: (role: ModelFileRole) => string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const frontendBlob = blobs.get('frontend');
    const encoderGraphBlob = blobs.get('encoderGraph');
    const decoderGraphBlob = blobs.get('decoderGraph');
    const jointGraphBlob = blobs.get('jointGraph');

    if (!frontendBlob || !encoderGraphBlob || !decoderGraphBlob || !jointGraphBlob) {
      throw new AppError('The model download is incomplete.', {
        code: 'MODEL_FILES_MISSING',
        hint: 'Clear the cached model and try again.',
      });
    }

    this.emit({ phase: 'session', message: 'Loading the audio frontend…' });

    const frontendResult = await createSession({
      ort,
      graph: await modelDataToArrayBuffer(frontendBlob),
      label: `${this.model.name} frontend`,
      preferWebGPU: this.useWebGPU,
      onWarning: (message) => this.recordWarning(message),
    });
    this.frontend = frontendResult.session;

    if (signal?.aborted) throw abortError();
    if (this.disposed) throw abortError('Model loading was cancelled.');

    this.emit({ phase: 'session', message: 'Loading the encoder into ONNX Runtime…' });

    const encoderResult = await this.loadTdtSession(encoderGraphBlob, 'mini-encoder', {
      ort,
      data: blobs.get('encoderData'),
      dataName: dataNameFor('encoderData'),
      label: `${this.model.name} encoder`,
      preferWebGPU: this.useWebGPU,
      onWarning: (message) => this.recordWarning(message),
    });
    this.encoder = encoderResult.session;
    this.backend = encoderResult.backend;
    if (this.batchDecoding) {
      const { encodeMiniRows } = await import('./mini-encoder.ts');
      // More padding outweighed the savings above four on WebGPU and two on CPU.
      const limit = this.backend === 'webgpu' ? 4 : 2;
      this.batchEncoder = () => rows => encodeMiniRows(ort, encoderResult.session, rows, limit);
    }

    if (signal?.aborted) throw abortError();
    if (this.disposed) throw abortError('Model loading was cancelled.');

    this.emit({ phase: 'session', message: 'Loading the TDT decoder…' });

    const decoderResult = await this.loadTdtSession(decoderGraphBlob, 'mini', {
      ort,
      label: `${this.model.name} decoder`,
      preferWebGPU: false,
      onWarning: (message) => this.recordWarning(message),
    });
    this.decoder = decoderResult.session;

    this.emit({ phase: 'session', message: 'Loading the joint network…' });

    const jointResult = await this.loadTdtSession(jointGraphBlob, 'joint', {
      ort,
      label: `${this.model.name} joint network`,
      preferWebGPU: false,
      onWarning: (message) => this.recordWarning(message),
    });
    this.joint = jointResult.session;

    this.miniNames = resolveMiniNames(
      this.frontend,
      this.encoder,
      this.decoder,
      this.joint,
    );
    this.readMiniMetadata();

    console.info(`[LocalScribe] ${this.model.name} frontend tensors`, {
      inputs: this.frontend.inputNames,
      outputs: this.frontend.outputNames,
    });
    console.info(`[LocalScribe] ${this.model.name} encoder tensors`, {
      inputs: this.encoder.inputNames,
      outputs: this.encoder.outputNames,
      backend: this.backend,
    });
    console.info(`[LocalScribe] ${this.model.name} decoder/joint tensors`, {
      decoderInputs: this.decoder.inputNames,
      decoderOutputs: this.decoder.outputNames,
      jointInputs: this.joint.inputNames,
      jointOutputs: this.joint.outputNames,
    });
  }

  private readMiniMetadata(): void {
    const frontend = this.frontend;
    const encoder = this.encoder;
    const decoder = this.decoder;
    const joint = this.joint;
    const names = this.miniNames;

    if (!frontend || !encoder || !decoder || !joint || !names) return;

    const frontendInputs = inputMetadata(frontend);
    const featureDims = positiveDims(
      frontendInputs?.find((entry) => entry.name === names.frontendFeatures)?.dimensions,
    );
    this.frontendTimeFirst = !(
      featureDims &&
      featureDims.length >= 3 &&
      featureDims[1] === this.config.featuresSize
    );

    const encoderInputs = inputMetadata(encoder);
    const hiddenDims = positiveDims(
      encoderInputs?.find((entry) => entry.name === names.encoderHidden)?.dimensions,
    );
    this.encoderTimeFirst = !(
      hiddenDims &&
      hiddenDims.length >= 2 &&
      hiddenDims[1] === this.config.encoderHidden
    );

    const lengthMeta = encoderInputs?.find((entry) => entry.name === names.encoderLength);
    this.lengthDtype = lengthMeta?.type === 'int32' ? 'int32' : 'int64';

    const decoderInputs = inputMetadata(decoder);
    const tokenMeta = decoderInputs?.find((entry) => entry.name === names.decoderToken);
    this.miniTokenDtype = tokenMeta?.type === 'int32' ? 'int32' : 'int64';

    const hDims = positiveDims(
      decoderInputs?.find((entry) => entry.name === names.decoderH)?.dimensions,
    );
    const cDims = positiveDims(
      decoderInputs?.find((entry) => entry.name === names.decoderC)?.dimensions,
    );
    this.stateDims = [
      hDims ?? [this.config.decoderLayers, 1, this.config.decoderHidden],
      cDims ?? [this.config.decoderLayers, 1, this.config.decoderHidden],
    ];

    const jointInputs = inputMetadata(joint);
    const frameDims = positiveDims(
      jointInputs?.find((entry) => entry.name === names.jointEncoder)?.dimensions,
    );
    this.jointEncoderDims =
      frameDims && product(frameDims) === this.config.encoderHidden
        ? frameDims
        : [1, this.config.encoderHidden];

    const decoderDims = positiveDims(
      jointInputs?.find((entry) => entry.name === names.jointDecoder)?.dimensions,
    );
    this.jointDecoderDims =
      decoderDims && product(decoderDims) === this.config.decoderHidden
        ? decoderDims
        : null;

    this.decoderHidden = this.config.encoderHidden;
  }

  private emit(progress: LoadProgress): void {
    this.onProgress?.(progress);
  }

  private recordWarning(message: string): void {
    if (this.warning) return;
    this.warning = message;
    this.onWarning?.(message);
  }

  private makeLengthTensor(ort: OrtModule, frameCount: number): OrtTensor {
    if (this.lengthDtype === 'int32') {
      return new ort.Tensor('int32', Int32Array.of(frameCount), [1]);
    }
    return new ort.Tensor('int64', BigInt64Array.of(BigInt(frameCount)), [1]);
  }

  private readEncoderLayout(session: OrtSession): void {
    const meta = inputMetadata(session)?.find(
      (entry) => entry.name === this.names?.encoderAudio,
    );
    const dims = meta?.dimensions;
    // [1, 128, T] is the official export. [1, T, 128] is accepted too.
    this.featuresFirst = !(dims && dims.length >= 3 && dims[2] === this.config.featuresSize);
  }

  private readDecoderMetadata(session: OrtSession): void {
    const meta = inputMetadata(session);
    const first = positiveDims(
      meta?.find((entry) => entry.name === this.names?.decoderState1)?.dimensions,
    );
    const second = positiveDims(
      meta?.find((entry) => entry.name === this.names?.decoderState2)?.dimensions,
    );
    const width = meta?.find((entry) => entry.name === this.names?.decoderEncoder)?.dimensions?.[1];

    this.stateDims = [first ?? [2, 1, 640], second ?? [2, 1, 640]];

    if (typeof width === 'number' && width > 0) {
      this.decoderHidden = width;
    }
  }

  private readLengthDtype(session: OrtSession): void {
    const meta = inputMetadata(session)?.find(
      (entry) => entry.name === this.names?.encoderLength,
    );
    this.lengthDtype = meta?.type === 'int32' ? 'int32' : 'int64';
  }

  private readEncoderOutput(tensor: OrtTensor): {
    data: Float32Array;
    frames: number;
    hidden: number;
  } {
    const dims = tensor.dims;
    if (dims.length !== 3) {
      throw new AppError('The encoder output has an unexpected shape.', {
        code: 'ENCODER_SHAPE',
        hint: `Expected three dimensions, received [${dims.join(', ')}].`,
      });
    }

    const data = tensor.data as Float32Array;
    const second = Number(dims[1]);
    const third = Number(dims[2]);
    let result: { data: Float32Array; frames: number; hidden: number };

    // The decode loops slice one contiguous frame vector at a time, so always
    // hand them time-major [T, hidden] data. For the official exports the
    // encoder is already [1, T, hidden]; [1, hidden, T] is transposed.
    if (third === this.decoderHidden) {
      result = { data, frames: second, hidden: third };
    } else if (second === this.decoderHidden) {
      result = {
        data: transposeFeatures(data, second, third),
        frames: third,
        hidden: second,
      };
    } else if (data.length % this.decoderHidden === 0) {
      result = {
        data,
        frames: data.length / this.decoderHidden,
        hidden: this.decoderHidden,
      };
    } else {
      throw new AppError('The encoder output feature size is not recognized.', {
        code: 'ENCODER_FEATURE_SIZE',
        hint: `Encoder output shape: [${dims.join(', ')}]. This app expects a channel-major [1, hidden, frames] or time-major [1, frames, hidden] output.`,
      });
    }

    if (result.hidden !== this.decoderHidden) {
      throw new AppError('The encoder and decoder feature sizes do not match.', {
        code: 'ENCODER_DECODER_MISMATCH',
        hint: `The encoder outputs ${result.hidden} features, but the decoder expects ${this.decoderHidden}. This export is not compatible with the TDT pipeline in src/asr/model.ts.`,
      });
    }

    return result;
  }

  private async releaseSessions(): Promise<void> {
    const encoder = this.encoder;
    const decoder = this.decoder;
    const embedding = this.embedding;
    const frontend = this.frontend;
    const joint = this.joint;
    const convFrontend = this.convFrontend;
    const preprocessor = this.preprocessor;
    const granite = this.granite;
    const transformersAsr = this.transformersAsr;
    const omnilingualSession = this.omnilingualSession;

    this.encoder = null;
    this.decoder = null;
    this.embedding = null;
    this.zipformer = null;
    this.nemotron = null;
    this.cohere = null;
    this.qwenWebGpu = null;
    this.frontend = null;
    this.joint = null;
    this.convFrontend = null;
    this.preprocessor = null;
    this.granite = null;
    this.transformersAsr = null;
    this.cactus = null;
    this.omnilingualSession = null;
    this.omnilingualTokens = null;
    this.tokenizer = null;
    this.qwenTokenizer = null;
    this.qwenNames = null;
    this.qwenKvCache = null;
    this.qwenPrompt = null;
    this.names = null;
    this.miniNames = null;
    this.batchEncoder = undefined;
    this.backend = null;

    await granite?.dispose().catch(() => undefined);
    await transformersAsr?.dispose().catch(() => undefined);

    for (const session of [encoder, decoder, embedding, frontend, joint, convFrontend, preprocessor, omnilingualSession]) {
      if (!session) continue;
      try {
        const release = (session as unknown as { release?: () => Promise<void> }).release;
        if (typeof release === 'function') await release.call(session);
      } catch {
        // Disposal is best effort; freeing the reference is enough for GC.
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

function transposeFeatures(data: Float32Array, nMels: number, frames: number): Float32Array {
  const out = new Float32Array(data.length);
  for (let mel = 0; mel < nMels; mel += 1) {
    for (let frame = 0; frame < frames; frame += 1) {
      out[frame * nMels + mel] = data[mel * frames + frame];
    }
  }
  return out;
}

function transposeEncoder(data: Float32Array, frames: number, hidden: number): Float32Array {
  const out = new Float32Array(data.length);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < hidden; channel += 1) {
      out[channel * frames + frame] = data[frame * hidden + channel];
    }
  }
  return out;
}

function argmax(values: Float32Array, start: number, end: number): number {
  let bestIndex = start;
  let bestValue = Number.NEGATIVE_INFINITY;

  for (let index = start; index < end; index += 1) {
    const value = values[index];
    if (value > bestValue) {
      bestValue = value;
      bestIndex = index;
    }
  }

  return bestIndex;
}

function padSamples(samples: Float32Array, length: number): Float32Array {
  const out = new Float32Array(length);
  out.set(samples.subarray(0, length));
  return out;
}

function disposeTensor(tensor: unknown): void {
  if (!tensor) return;
  const disposable = tensor as { dispose?: () => void };
  if (typeof disposable.dispose === 'function') {
    try {
      disposable.dispose();
    } catch {
      // Ignore: GC still owns the object.
    }
  }
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
