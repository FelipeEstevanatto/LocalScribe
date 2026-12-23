import { PreTrainedTokenizer, type RawImage } from '@huggingface/transformers';
import type { InferenceSession, Tensor } from 'onnxruntime-web';
import { getOrt, type OrtModule } from '../app/ort-runtime.ts';
import {
  localPaddleProfile, paddlePrecision, packedSource, convertPaddle, paddleDownload, PADDLEOCR_VL_CACHE, PADDLEOCR_VL_CONFIG_BYTES as TOKENIZER_CONFIG_BYTES,
  PADDLEOCR_VL_GRAPH_BYTES as GRAPH_BYTES, PADDLEOCR_VL_TOKENIZER_BYTES as TOKENIZER_BYTES,
} from './paddleocr-vl-storage.ts';
import type { VisionProgress } from '../vision/vision.ts';

// FP16 ONNX conversion of PaddlePaddle/PaddleOCR-VL-1.8 (Apache 2.0).
const SOURCE = 'https://huggingface.co/cursedhelm/PaddleOCR-VL-1.8-ONNX/resolve/4bc7b4fc79c2194e25c4bcfac78e51e3730d36f7/';

const IMAGE_TOKEN = 100295;
const EOS = 2;
const WIDTH = 1024;
const PATCH = 14;
const MERGE = 2;
const GRID = 27;
const ROPE = 72;
const MAX_OUTPUT = 512;
const CACHE_NAMES = Array.from({ length: 18 }, (_, layer) => [`key_${layer}`, `value_${layer}`]).flat();

function regionSize(width: number, height: number): [number, number] {
  if (Math.max(width, height) > 200 * Math.min(width, height)) {
    throw new Error('This image is too narrow. Use a wider crop around the text.');
  }
  const step = PATCH * MERGE;
  const min = 112_896;
  const max = 1_003_520;
  let w = Math.max(step, Math.round(width / step) * step);
  let h = Math.max(step, Math.round(height / step) * step);
  if (w * h > max) {
    const scale = Math.sqrt(max / (width * height));
    w = Math.max(step, Math.floor(width * scale / step) * step);
    h = Math.max(step, Math.floor(height * scale / step) * step);
  } else if (w * h < min) {
    const scale = Math.sqrt(min / (width * height));
    w = Math.ceil(width * scale / step) * step;
    h = Math.ceil(height * scale / step) * step;
  }
  return [w, h];
}

async function encodeImage(ort: OrtModule, session: InferenceSession, image: RawImage) {
  const [width, height] = regionSize(image.width, image.height);
  const resized = await image.resize(width, height);
  const { data, channels } = resized;
  const rows = height / PATCH;
  const cols = width / PATCH;
  const patches = rows * cols;
  const pixels = new Float32Array(patches * 3 * PATCH * PATCH);
  const indices = new BigInt64Array(patches * 4);
  const weights = new Float32Array(patches * 4);
  const cos = new Float32Array(patches * ROPE);
  const sin = new Float32Array(patches * ROPE);
  // The graph interpolates its 27 × 27 learned position grid using these indices and weights.
  const position = (index: number, size: number) => Math.max(0, Math.min(GRID - 1, (index + 0.5) * GRID / size - 0.5));

  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const patch = row * cols + col;
      let out = patch * 3 * PATCH * PATCH;
      for (let channel = 0; channel < 3; channel += 1) {
        for (let y = 0; y < PATCH; y += 1) {
          for (let x = 0; x < PATCH; x += 1) {
            const index = ((row * PATCH + y) * width + col * PATCH + x) * channels;
            const value = data[index + (channels < 3 ? 0 : channel)] / 255;
            const alpha = channels === 2 || channels === 4 ? data[index + channels - 1] / 255 : 1;
            pixels[out++] = 1 - 2 * alpha * (1 - value);
          }
        }
      }
      const y = position(row, rows);
      const x = position(col, cols);
      const y0 = Math.floor(y);
      const x0 = Math.floor(x);
      const y1 = Math.min(y0 + 1, GRID - 1);
      const x1 = Math.min(x0 + 1, GRID - 1);
      const fy = y - y0;
      const fx = x - x0;
      indices.set([BigInt(y0 * GRID + x0), BigInt(y0 * GRID + x1), BigInt(y1 * GRID + x0), BigInt(y1 * GRID + x1)], patch * 4);
      weights.set([(1 - fy) * (1 - fx), (1 - fy) * fx, fy * (1 - fx), fy * fx], patch * 4);
      for (let k = 0; k < ROPE; k += 1) {
        const angle = (k % 36 < 18 ? row : col) / 10_000 ** (k % 18 / 18);
        cos[patch * ROPE + k] = Math.cos(angle);
        sin[patch * ROPE + k] = Math.sin(angle);
      }
    }
  }

  const mergedRows = rows / MERGE;
  const mergedCols = cols / MERGE;
  const output = await session.run({
    pixel_values: new ort.Tensor('float32', pixels, [patches, 3, PATCH, PATCH]),
    pos_idx: new ort.Tensor('int64', indices, [patches, 4]),
    pos_w: new ort.Tensor('float32', weights, [patches, 4]),
    rope_cos: new ort.Tensor('float32', cos, [patches, ROPE]),
    rope_sin: new ort.Tensor('float32', sin, [patches, ROPE]),
    merge_grid: new ort.Tensor('float32', new Float32Array(mergedRows * mergedCols), [mergedRows, mergedCols]),
  });
  return { embeddings: output.image_embeds, rows: mergedRows, cols: mergedCols };
}

async function recognize(ort: OrtModule, sessions: {vision: InferenceSession; decoder: InferenceSession; embed: (ids:number[])=>Promise<Tensor>}, tokenizer: PreTrainedTokenizer, input: RawImage) {
  const image = await encodeImage(ort, sessions.vision, input);
  const prompt = `<|begin_of_sentence|>User: <|IMAGE_START|>${'<|IMAGE_PLACEHOLDER|>'.repeat(image.rows * image.cols)}<|IMAGE_END|>OCR:\nAssistant:\n`;
  let ids = tokenizer.encode(prompt, { add_special_tokens: false });
  const sequence = ids.length;
  let positions = new BigInt64Array(sequence * 3);
  let position = 0;
  let patch = 0;
  const tokens: number[] = [];
  let cache: Record<string, Tensor> = Object.fromEntries(CACHE_NAMES.map((name) => [name, new ort.Tensor('float16', new Uint16Array(0), [1, 2, 0, 128])]));
  try {
    // The three axes agree for text. Image positions use the merged row and column.
    for (let index = 0; index < sequence; index += 1) {
      const isImage = ids[index] === IMAGE_TOKEN;
      positions[index] = BigInt(position);
      positions[sequence + index] = BigInt(position + (isImage ? Math.floor(patch / image.cols) : 0));
      positions[2 * sequence + index] = BigInt(position + (isImage ? patch % image.cols : 0));
      if (isImage) {
        patch += 1;
        if (patch === image.rows * image.cols) position += Math.max(image.rows, image.cols);
      } else position += 1;
    }
    if (patch !== image.rows * image.cols) throw new Error('Could not prepare the model’s image tokens.');

    for (let step = 0; step < MAX_OUTPUT; step += 1) {
      const embedding = await sessions.embed(ids);
      const feeds: Record<string, Tensor> = {
        inputs_embeds: embedding,
        position_ids: new ort.Tensor('int64', positions, [3, 1, ids.length]),
        attention_mask: new ort.Tensor('int64', new BigInt64Array(sequence + step).fill(1n), [1, sequence + step]),
      };
      for (const name of CACHE_NAMES) feeds[`past_${name}`] = cache[name];
      let output: InferenceSession.ReturnType;
      try {
        if (step === 0) {
          let row = 0;
          const textData = embedding.data as Float32Array;
          const imageData = image.embeddings.data as Float32Array;
          ids.forEach((id, index) => {
            if (id === IMAGE_TOKEN) textData.set(imageData.subarray(row * WIDTH, ++row * WIDTH), index * WIDTH);
          });
        }
        output = await sessions.decoder.run(feeds);
      } finally {
        embedding.dispose();
      }
      for (const entry of Object.values(cache)) entry.dispose();
      cache = Object.fromEntries(CACHE_NAMES.map((name) => [name, output[`present_${name}`]]));
      const logits = output.logits.data as Float32Array;
      let token = 0;
      for (let i = 1; i < logits.length; i += 1) if (logits[i] > logits[token]) token = i;
      const score = logits[token];
      output.logits.dispose();
      if (!Number.isFinite(score)) throw new Error('PaddleOCR-VL returned invalid scores on this GPU.');
      if (token === EOS) return { text: tokenizer.decode(tokens, { skip_special_tokens: true }).trim(), truncated: false };
      tokens.push(token);
      ids = [token];
      positions = new BigInt64Array(3).fill(BigInt(position++));
    }
    return { text: tokenizer.decode(tokens, { skip_special_tokens: true }).trim(), truncated: true };
  } finally {
    image.embeddings.dispose();
    for (const entry of Object.values(cache)) entry.dispose();
  }
}

// Custom exports may store block-scaled weights and use a separate cache.
export interface PaddleExport {
  source: string | ((name: string) => string);
  cache: string;
  sizes: typeof GRAPH_BYTES;
  lookup?: (data: ArrayBuffer,width:number)=>(ids:number[])=>Float32Array;
  unpack?: (name: keyof typeof GRAPH_BYTES, data: ArrayBuffer) => ArrayBuffer;
}

export async function loadPaddleOcrVl(onProgress?: (progress: VisionProgress) => void, variant?: PaddleExport) {
  const convert = !variant && convertPaddle;
  if (!variant && paddlePrecision === 'q8' && !localPaddleProfile) {
    const {quantizedExport} = await import('./paddleocr-quant.ts');
    variant = quantizedExport(packedSource ? packedSource.replace(/\/?$/, '/') : SOURCE, 'q8');
    variant.cache = PADDLEOCR_VL_CACHE;
  }
  if (import.meta.env.DEV && localPaddleProfile && !variant) {
    const {quantizedExport} = await import('./paddleocr-quant.ts');
    variant = quantizedExport('', localPaddleProfile);
    variant.source = (name) => {
      const directory = name.startsWith('decoder_') && localPaddleProfile === 'q4'
        ? 'q4' : name.endsWith('_data') ? 'q8' : 'assets';
      return '/temp/perf/paddleocr-vl/' + directory + '/' + name;
    };
  }
  const sizes = variant?.sizes ?? GRAPH_BYTES;
  const total = convert ? paddleDownload : TOKENIZER_BYTES + TOKENIZER_CONFIG_BYTES +
    Object.values(sizes).flat().reduce((sum, size) => sum + size, 0);
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter?.features.has('shader-f16')) throw new Error('PaddleOCR-VL requires WebGPU with shader-f16 support.');
  const ort = await getOrt('webgpu');
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle(variant?.cache ?? PADDLEOCR_VL_CACHE, { create: true });
  let downloaded = 0;
  let lastProgress = 0;
  const asset = async (name: string, expected: number): Promise<File> => {
    const handle = await directory.getFileHandle(name, { create: true });
    let file = await handle.getFile();
    const graph = name.split('_fp16.')[0] as keyof typeof GRAPH_BYTES;
    const pack = convert && name.endsWith('.onnx_data');
    const sourceBytes = pack ? GRAPH_BYTES[graph][1] : expected;
    if (file.size !== expected) {
      const source = variant?.source ?? SOURCE;
      const cached = pack && file.size === sourceBytes;
      const fetched = cached ? new Response(file) : await fetch(typeof source === 'string' ? source + name : source(name));
      if (!fetched.ok || !fetched.body) throw new Error(`OCR model download failed (HTTP ${fetched.status}).`);
      let received = 0;
      const body = fetched.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller) {
          received += bytes.byteLength;
          const now = performance.now();
          if (onProgress && (now - lastProgress >= 100 || received === sourceBytes)) {
            const loaded = downloaded + received;
            onProgress({ phase: 'loading', text: cached ? 'Converting cached PaddleOCR-VL to Q8' : 'Downloading PaddleOCR-VL', percent: 100 * loaded / total, loaded, total });
            lastProgress = now;
          }
          controller.enqueue(bytes);
        },
        flush() {
          if (received !== sourceBytes) throw new Error(`Incomplete OCR model file (${name}).`);
        },
      }));
      try {
        if (pack) {
          const {packStream} = await import('./paddleocr-quant.ts');
          await packStream(body, await handle.createWritable(), sourceBytes);
        } else await body.pipeTo(await handle.createWritable());
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error;
        throw new Error(`There is not enough browser storage for the ${(total / 1e9).toFixed(2)} GB PaddleOCR-VL model.`);
      }
      file = await handle.getFile();
    }
    if (file.size !== expected) throw Error('Unexpected OCR model size: ' + name);
    downloaded += sourceBytes;
    return file;
  };

  const loaded: InferenceSession[] = [];
  const open = async (graph: keyof typeof GRAPH_BYTES) => {
    const stem = `${graph}_fp16.onnx`;
    const [graphBytes, dataBytes] = sizes[graph];
    const bytes = await (await asset(stem, graphBytes)).arrayBuffer();
    const stored = await (await asset(`${stem}_data`, dataBytes)).arrayBuffer();
    onProgress?.({ phase: 'loading', text: 'Preparing PaddleOCR-VL on the GPU', percent: 100 * downloaded / total });
    const handle = await ort.InferenceSession.create(bytes, {
      executionProviders: ['webgpu', 'wasm'],
      externalData: [{ path: `${stem}_data`, data: new Uint8Array(variant?.unpack?.(graph, stored) ?? stored) }],
      preferredOutputLocation: graph === 'decoder' ? {
        logits: 'cpu',
        ...Object.fromEntries(CACHE_NAMES.map((name) => [`present_${name}`, 'gpu-buffer' as const])),
      } : undefined,
    });
    loaded.push(handle);
    return handle;
  };

  try {
    const vocabulary = JSON.parse(await (await asset('tokenizer.json', TOKENIZER_BYTES)).text());
    const settings = JSON.parse(await (await asset('tokenizer_config.json', TOKENIZER_CONFIG_BYTES)).text());
    const tokenizer = new PreTrainedTokenizer(vocabulary, settings);
    const vision = await open('vision');
    const lookup = variant?.lookup;
    const embed = await (async () => {
      if (lookup) {
        const table = await asset('embed_tokens_fp16.onnx_data', sizes.embed_tokens[1]);
        const rows = lookup(await table.arrayBuffer(), WIDTH);
        return async (ids: number[]) => new ort.Tensor('float32', rows(ids), [1, ids.length, WIDTH]);
      }
      const session = await open('embed_tokens');
      return async (ids: number[]) => (await session.run({
        input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
      })).inputs_embeds;
    })();
    const sessions = { vision, embed, decoder: await open('decoder') };
    return Object.assign((image: RawImage) => recognize(ort, sessions, tokenizer, image), {
      dispose: async () => { await Promise.allSettled(loaded.map((handle) => handle.release())); },
    });
  } catch (error) {
    await Promise.allSettled(loaded.map((handle) => handle.release()));
    if (error instanceof Error) throw error;
    throw new Error('PaddleOCR-VL could not initialize on this GPU.');
  }
}
