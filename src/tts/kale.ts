import type { PluginProgress, PluginSpeakOptions, TtsPlugin } from './tts-plugins.ts';
import type { KaleTTS } from './vendor/kale/js/kale-tts.mjs';
import { KALE_ROOT, KALE_CACHE } from './kale-assets.ts';
import { getOrt } from '../app/ort-runtime.ts';
import voices from './data/kale-voices.json';

export class KalePlugin implements TtsPlugin {
  id = 'kale';
  option = 'Kale TTS 1 Tiny · English';
  title = 'Kale TTS 1 Tiny';
  slug = 'kale-tiny';
  description = 'Ten synthetic English voices. Plays each sentence as it finishes on the CPU.';
  facts = [{ label: 'Voices', value: '10' }, { label: 'Sample rate', value: '24 kHz' },
    { label: 'Parameters', value: '45.7M' }, { label: 'License', value: 'Apache 2.0' }];
  caveat = 'Fixed pace. The first run downloads the model and pronunciation data. Label generated speech as synthetic.';
  link = { href: 'https://huggingface.co/KaleComputer/kale-tts-1-tiny', text: 'Kale model card' };
  downloadHint = 'About 87 MB on first use';
  usesSpeed = false;
  streams = true;
  voices() { return voices; }
  private engine?: KaleTTS;

  async load(progress: (value: PluginProgress) => void, signal?: AbortSignal) {
    if (this.engine) return;
    const { KaleTTS } = await import('./vendor/kale/js/kale-tts.mjs');
    const ort = await getOrt('wasm');
    signal?.throwIfAborted();
    const engine = await KaleTTS.load(KALE_ROOT, {
      frontend: KALE_ROOT + 'frontend/', ort, graph: 'int8', executionProviders: ['wasm'],
      signal, progress: (loaded, total) => progress({ text: 'Loading Kale', loaded, total }),
    });
    if (signal?.aborted) {
      await engine.session.release();
      signal.throwIfAborted();
    }
    this.engine = engine;
  }

  async speak({ text, voice, onChunk, signal }: PluginSpeakOptions) {
    if (!this.engine) throw new Error('Kale has not loaded yet.');
    const chunks: Float32Array[] = [];
    for await (const part of this.engine.stream(text, { voice })) {
      signal?.throwIfAborted();
      if (chunks.length) {
        const gap = new Float32Array(2880);
        chunks.push(gap);
        onChunk?.(gap, 24000);
      }
      chunks.push(part.audio);
      onChunk?.(part.audio, 24000);
    }
    const samples = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      samples.set(chunk, offset);
      offset += chunk.length;
    }
    if (!offset) throw new Error('Enter English text to read aloud.');
    return { samples, sampleRate: 24000 };
  }

  async clearCache() {
    await this.engine?.session.release();
    this.engine = undefined;
    return typeof caches !== 'undefined' && caches.delete(KALE_CACHE);
  }
}
