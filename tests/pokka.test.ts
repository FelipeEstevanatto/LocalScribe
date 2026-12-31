import { expect, test } from 'bun:test';
import { PokkaPlugin, type PokkaResponse } from '../src/tts/pokka.ts';

test('Pokka presets belong to exactly one language and expose their credits', () => {
  const plugin = new PokkaPlugin(() => false);
  const languages = plugin.languages();
  expect(languages).toHaveLength(15);
  const voices = languages.flatMap(({ id }) => {
    const group = plugin.voices(id);
    expect(group.length).toBeGreaterThan(0);
    expect(group.every(v => /CC0|CC-BY|Apache/.test(v.meta))).toBeTrue();
    return group;
  });
  expect(voices).toHaveLength(30);
  expect(new Set(voices.map(v => v.id)).size).toBe(30);
  expect(plugin.voices()[0].id).toBe('en-us-f');
  expect(plugin.voices('pt')[0].id).toBe('pt');
  expect(plugin.voices('unknown')).toEqual([]);
});

test('Pokka streams PCM in order and cancellation releases the worker for retry', async () => {
  const original = globalThis.Worker;
  let stopped = 0;
  let reply: (data: PokkaResponse) => void;
  class FakeWorker {
    onmessage?: (event: { data: PokkaResponse }) => void;
    constructor() { reply = data => this.onmessage?.({ data }); }
    postMessage() {}
    terminate() { stopped++; }
  }
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI: 'https://example.org/' } });
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  try {
    const plugin = new PokkaPlugin(() => false);
    const load = plugin.load(() => {});
    reply!({ type: 'ready', backend: 'CPU (WASM)' });
    await load;
    const opts = { text: 'Hello', voice: 'en-us-f', speed: 1 };
    const abort = new AbortController();
    const run = plugin.speak({ ...opts, signal: abort.signal });
    abort.abort();
    await expect(run).rejects.toHaveProperty('name', 'AbortError');
    expect(plugin.runsOn).toBe('');
    expect(stopped).toBe(1);
    const retry = plugin.load(() => {});
    reply!({ type: 'ready', backend: 'CPU (WASM)' });
    await retry;
    const chunks: number[] = [];
    const result = plugin.speak({ ...opts, onChunk: pcm => chunks.push(...pcm) });
    reply!({ type: 'pcm', samples: Float32Array.of(0, 0.5) });
    reply!({ type: 'pcm', samples: Float32Array.of(-0.5) });
    reply!({ type: 'done' });
    expect(chunks).toEqual([0, 0.5, -0.5]);
    expect(await result).toEqual({ samples: Float32Array.from(chunks), sampleRate: 24000 });
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    globalThis.Worker = original;
  }
});
