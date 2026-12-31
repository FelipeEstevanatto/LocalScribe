import { afterEach, expect, test } from 'bun:test';
import { AsrClient, type AsrRequest, type AsrResponse } from '../src/asr/asr-client.ts';

const originalWorker = globalThis.Worker;

class TestWorker {
  static latest: TestWorker;
  terminated = false;
  request?: AsrRequest;
  messages: AsrRequest[] = [];
  onmessage: ((event: { data: AsrResponse }) => void) | null = null;

  constructor() {
    TestWorker.latest = this;
  }

  postMessage(request: AsrRequest, transfer: Transferable[]): void {
    const clone = structuredClone(request, { transfer });
    this.request = clone;
    this.messages.push(clone);
  }

  reply(data: AsrResponse): void {
    this.onmessage?.({ data });
  }

  terminate(): void {
    this.terminated = true;
  }
}

afterEach(() => { globalThis.Worker = originalWorker; });

test('worker inference preserves the source buffer and the loaded engine across cancel', async () => {
  globalThis.Worker = TestWorker as unknown as typeof Worker;
  const client = new AsrClient({ modelId: 'moonshine-tiny', variantId: 'q8', clean: false, useWebGPU: false });
  const loaded = client.load();
  const worker = TestWorker.latest;
  worker.reply({ type: 'loaded', backend: 'wasm' });
  await loaded;

  const samples = Float32Array.of(1, 2, 3);
  const controller = new AbortController();
  let partial = '';
  const run = client.transcribe(samples.subarray(1), {
    signal: controller.signal,
    onPartial: (text) => { partial = text; },
  });
  expect(worker.request).toEqual({ type: 'transcribe', id: 1, samples: Float32Array.of(2, 3) });
  expect([...samples]).toEqual([1, 2, 3]);
  worker.reply({ type: 'partial', id: 1, text: 'kept' });
  controller.abort();
  await expect(run).rejects.toHaveProperty('name', 'AbortError');
  expect(partial).toBe('kept');
  expect(worker.messages).toContainEqual({ type: 'cancel', id: 1 });
  // Cancelling keeps the worker and its ONNX sessions alive.
  expect(worker.terminated).toBe(false);
  expect(client.backend).toBe('wasm');

  const same = client.transcribe(samples);
  expect(TestWorker.latest).toBe(worker);
  expect(worker.request).toEqual({ type: 'transcribe', id: 2, samples: Float32Array.of(1, 2, 3) });
  worker.reply({ type: 'partial', id: 1, text: 'stale' });
  expect(partial).toBe('kept');
  worker.reply({ type: 'result', id: 2, result: { text: 'done', frames: 1, tokenCount: 1 } });
  await expect(same).resolves.toHaveProperty('text', 'done');

  const profiled = client.transcribe(samples, { profile: true });
  expect(worker.request).toEqual({ type: 'transcribe', id: 3, samples: Float32Array.of(1, 2, 3), profile: true });
  worker.reply({ type: 'result', id: 3, result: { text: 'profiled', frames: 1, tokenCount: 1, profile: { totalMs: 1, stages: {}, counters: {}, notes: {} } } });
  await expect(profiled).resolves.toHaveProperty('profile.totalMs', 1);
  await client.dispose();
  expect(worker.terminated).toBe(true);
});

test('batched worker requests preserve audio views and ignore cancelled batches', async () => {
  globalThis.Worker = TestWorker as unknown as typeof Worker;
  const client = new AsrClient({
    modelId: 'cohere-transcribe-2-nano', variantId: 'q4', clean: false, useWebGPU: true, batchDecoding: true,
  });
  const loaded = client.load();
  const worker = TestWorker.latest;
  worker.reply({ type: 'loaded', backend: 'webgpu' });
  await loaded;
  const source = Float32Array.of(1, 2, 3);
  const clips = [source.subarray(0, 1), source.subarray(1)];
  const abort = new AbortController();
  const first = client.transcribeBatch(clips, { signal: abort.signal });
  expect(worker.request).toEqual({ type: 'batch', id: 1, clips });
  expect([...source]).toEqual([1, 2, 3]);
  abort.abort();
  await expect(first).rejects.toHaveProperty('name', 'AbortError');
  expect(worker.request).toEqual({ type: 'cancel', id: 1 });
  const retry = client.transcribeBatch(clips, {});
  worker.reply({ type: 'batchResult', id: 1, results: [] });
  const results = ['first', 'second'].map(text => ({ text, tokenCount: 1, frames: 1 }));
  worker.reply({ type: 'batchResult', id: 2, results });
  await expect(retry).resolves.toEqual(results);
  await client.dispose();
});
