import type { PluginProgress, PluginSpeakOptions, TtsPlugin } from './tts-plugins.ts';
import presets from './data/pokka-presets.json';

export const POKKA_CACHE = 'localscribe-pokka-mini-web-v1';
const languages: Record<string, string> = {
  en: 'English', ar: 'Arabic', zh: 'Chinese (Mandarin)', cs: 'Czech', fr: 'French',
  de: 'German', hi: 'Hindi', it: 'Italian', ja: 'Japanese', ko: 'Korean', fa: 'Persian',
  pt: 'Portuguese (Brazil)', ru: 'Russian', es: 'Spanish', uk: 'Ukrainian',
};

export type PokkaRequest =
  | { type: 'load'; runtime: string; gpu: boolean }
  | { type: 'speak'; text: string; voice: string; language: string; seed: number };
export type PokkaResponse =
  | { type: 'progress'; progress: PluginProgress }
  | { type: 'ready'; backend: string }
  | { type: 'pcm'; samples: Float32Array }
  | { type: 'done' }
  | { type: 'error'; message: string };

export class PokkaPlugin implements TtsPlugin {
  readonly id = 'pokka';
  readonly option = 'Pokka Mini Web · 15 languages · 143 MB';
  readonly title = 'Pokka Mini Web';
  readonly slug = 'pokka-mini-web';
  readonly description = 'Stream speech in 15 languages. Choose a language to see its preset voices.';
  readonly facts = [
    { label: 'Parameters', value: '120M with vocoder' },
    { label: 'Model size', value: '143 MB Q8' },
    { label: 'Output', value: '24 kHz mono' },
    { label: 'Voices', value: '30 presets' },
    { label: 'License', value: 'Apache 2.0' },
  ];
  readonly caveat = 'Fixed speed. This edition uses presets only. See voice credits for attribution, including CC BY 4.0 voices.';
  readonly link = { href: 'https://huggingface.co/bgub/pokka/blob/1d01f1defb43f71f35869675f0dd00be3a366ed1/pokka-mini-web/voices/ATTRIBUTION.md', text: 'Voice credits ↗' };
  readonly downloadHint = 'Downloads about 143 MB on first use and caches it locally. Uses WebGPU when available or CPU otherwise.';
  readonly streams = true;
  readonly usesSpeed = false;
  readonly defaultLanguage = 'en';
  runsOn = '';
  private worker?: Worker;
  private gpu = false;
  private cancel?: () => void;

  constructor(private readonly preferGpu: () => boolean) {}

  languages() {
    return Object.entries(languages).map(([id, label]) => ({ id, label }));
  }

  voices(language = 'en') {
    return presets.filter(v => v.lang === language).map(({ id, title, meta, license }) => ({
      id, title, label: title + ' · ' + meta, meta: meta + ' · ' + license,
    }));
  }

  private reset() {
    this.worker?.terminate();
    this.worker = undefined;
    this.runsOn = '';
  }

  private request(message: PokkaRequest, signal: AbortSignal | undefined, receive: (data: PokkaResponse) => void) {
    signal?.throwIfAborted();
    if (this.cancel) throw Error('Pokka is already busy.');
    const worker = this.worker ??= new Worker(new URL('./pokka-worker.ts', import.meta.url), { type: 'module' });
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        signal?.removeEventListener('abort', cancel);
        this.cancel = undefined;
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        if (error) {
          this.reset();
          reject(error);
        } else resolve();
      };
      // CPU synthesis is synchronous inside WASM. Terminating also stops ongoing downloads.
      const cancel = this.cancel = () => finish(new DOMException('Speech cancelled', 'AbortError'));
      signal?.addEventListener('abort', cancel, { once: true });
      worker.onerror = () => finish(Error('Pokka worker failed to start.'));
      worker.onmessageerror = () => finish(Error('Invalid Pokka worker response.'));
      worker.onmessage = ({ data }: MessageEvent<PokkaResponse>) => {
        if (data.type === 'error') return finish(Error(data.message));
        try {
          receive(data);
          if (data.type === 'done' || data.type === 'ready') finish();
        } catch (error) { finish(error as Error); }
      };
      worker.postMessage(message);
    });
  }

  async load(onProgress: (progress: PluginProgress) => void, signal?: AbortSignal) {
    const gpu = this.preferGpu();
    if (this.runsOn && gpu === this.gpu) return;
    this.gpu = gpu;
    const runtime = new URL('pokka-1.2.0/pokka_wasm.js', document.baseURI).href;
    await this.request({ type: 'load', runtime, gpu }, signal, data => {
      if (data.type === 'progress') onProgress(data.progress);
      if (data.type === 'ready') this.runsOn = data.backend;
    });
  }

  async speak({ text, voice, language = 'en', seed = 470, signal, onChunk, onProgress }: PluginSpeakOptions) {
    if (!this.runsOn) throw Error('Pokka is not loaded.');
    const chunks: Float32Array[] = [];
    let length = 0;
    await this.request({ type: 'speak', text, voice, language, seed }, signal, data => {
      if (data.type !== 'pcm') return;
      chunks.push(data.samples);
      length += data.samples.length;
      onChunk?.(data.samples, 24000);
      onProgress?.(null, `Speaking · ${(length / 24000).toFixed(1)} s generated`);
    });
    if (!length) throw Error('Pokka returned no audio.');
    const samples = new Float32Array(length);
    let offset = 0;
    for (const chunk of chunks) { samples.set(chunk, offset); offset += chunk.length; }
    return { samples, sampleRate: 24000 };
  }

  async clearCache() {
    this.cancel?.();
    this.reset();
    return typeof caches !== 'undefined' && caches.delete(POKKA_CACHE);
  }
}
