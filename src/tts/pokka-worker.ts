import { fetchWithProgress } from '../app/transfer.ts';
import { POKKA_CACHE, type PokkaRequest, type PokkaResponse } from './pokka.ts';
import presets from './data/pokka-presets.json';

const base = 'https://huggingface.co/bgub/pokka/resolve/1d01f1defb43f71f35869675f0dd00be3a366ed1/pokka-mini-web/';
const worker = self as unknown as Worker;
function send(message: PokkaResponse) {
  worker.postMessage(message, message.type === 'pcm' ? [message.samples.buffer as ArrayBuffer] : []);
}

type Stream = (text: string, lang: string, voice: string, variety: string | undefined,
  temp: number, frames: number, seed: number, emit: (pcm: Float32Array) => void) => void | Promise<void>;
interface Pokka {
  add_voice(id: string, data: Uint8Array): void;
  load_en_us_dict(bytes: Uint8Array): void;
  load_en_gb_dict(bytes: Uint8Array): void;
  load_en_pos(bytes: Uint8Array): void;
  load_fr_dict(bytes: Uint8Array): void;
  load_ru_dict(bytes: Uint8Array): void;
  load_zh_dict(bytes: Uint8Array): void;
  init_webgpu(): Promise<string>;
  has_webgpu(): boolean;
  stream_text_gpu: Stream;
  stream_text_cpu: Stream;
  free(): void;
}

let model: Pokka;
let gpu = false;
let cache: Cache | undefined;
const voices = new Set<string>();
async function asset(path: string, size?: number) {
  const url = base + path;
  const hit = await cache?.match(url).catch(() => undefined);
  if (hit) {
    const data = await hit.arrayBuffer();
    if (!size || size === data.byteLength) return new Uint8Array(data);
  }
  const data = await fetchWithProgress(url, (loaded, total) => {
    if (path === 'model.safetensors') send({ type: 'progress', progress: { text: 'Downloading Pokka', loaded, total } });
  }, { expectedBytes: size });
  if (size && data.byteLength !== size) throw Error('Incomplete Pokka download: ' + path);
  await cache?.put(url, new Response(data, { headers: { 'Content-Length': String(data.byteLength) } })).catch(() => {});
  return new Uint8Array(data);
}

async function load(request: Extract<PokkaRequest, { type: 'load' }>) {
  if (!model) {
    send({ type: 'progress', progress: { text: 'Loading Pokka Mini Web…' } });
    const runtime = await import(/* @vite-ignore */ request.runtime);
    await runtime.default();
    if (typeof caches !== 'undefined') cache = await caches.open(POKKA_CACHE).catch(() => undefined);
    const [config, weights, tokenizer] = await Promise.all([
      asset('config.json', 1702), asset('model.safetensors', 131976892), asset('tokenizer-v5.json', 961201),
    ]);
    const decoder = new TextDecoder();
    model = new runtime.PokkaWasm(decoder.decode(config), weights, decoder.decode(tokenizer));
    const dictionaries = [
      ['en_us.json.gz', 'load_en_us_dict', 1347651], ['en_gb.json.gz', 'load_en_gb_dict', 1425942],
      ['en_pos.bin.gz', 'load_en_pos', 1217674], ['fr_ipa.json.gz', 'load_fr_dict', 1087353],
      ['ru_stress.json.gz', 'load_ru_dict', 2319790], ['zh_phrases.json.gz', 'load_zh_dict', 1803247],
    ] as const;
    await Promise.all(dictionaries.map(async ([file, method, size]) => {
      model[method](await asset('assets/' + file, size));
    }));
  }
  gpu = false;
  if (request.gpu) {
    try {
      if (!model.has_webgpu()) await model.init_webgpu();
      gpu = model.has_webgpu();
    } catch { /* The same Q8 weights also support the WASM CPU path. */ }
  }
  send({ type: 'ready', backend: gpu ? 'WebGPU' : 'CPU (WASM)' });
}

async function speak({ language, voice, text, seed }: Extract<PokkaRequest, { type: 'speak' }>) {
  const preset = presets.find(v => v.id === voice && v.lang === language);
  if (!preset) throw Error('Choose a Pokka voice for this language.');
  if (!voices.has(voice)) {
    model.add_voice(voice, await asset('voices/presets/' + voice + '.safetensors'));
    voices.add(voice);
  }
  const method = gpu ? 'stream_text_gpu' : 'stream_text_cpu';
  await model[method](text, language, voice, preset.meta === language ? undefined : preset.meta, 0.25, 4, seed, pcm => {
    if (!pcm.every(Number.isFinite)) throw Error('Pokka generated invalid audio.');
    if (pcm.length) send({ type: 'pcm', samples: pcm.slice() });
  });
  send({ type: 'done' });
}

worker.onmessage = async ({ data }: MessageEvent<PokkaRequest>) => {
  try {
    if (data.type === 'load') await load(data);
    else await speak(data);
  } catch (error) {
    send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
