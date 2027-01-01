import { expect, test } from 'bun:test';
import { batchDecodingLimit, cpuBatchSupported, decodeGroup } from '../src/asr/batch-policy.ts';
import { segmentBatches } from '../src/asr/segment-batches.ts';

const desktop = { cores: 16, memoryGB: 32, mobile: false, webgpu: true };
const gpu = { supported: true, shaderF16: true, maxBufferSize: 2 ** 31, maxStorageBufferBindingSize: 2 ** 30 };
const full = 'cohere-transcribe-2', nano = 'cohere-transcribe-2-nano';

test('Auto scales Cohere limits down for mobile, limited adapters and unavailable hints', () => {
  expect(batchDecodingLimit(desktop, gpu, full, 'q4f16')).toBe(16);
  expect(batchDecodingLimit(desktop, gpu, nano, 'q4')).toBe(16);
  expect(batchDecodingLimit({ ...desktop, mobile: true }, gpu, full, 'q4f16')).toBe(2);
  expect(batchDecodingLimit({ ...desktop, cores: 4 }, gpu, nano, 'q4')).toBe(4);
  expect(batchDecodingLimit(desktop, { ...gpu, maxBufferSize: 2 ** 29 }, nano, 'q4')).toBe(8);
  expect(batchDecodingLimit(desktop, { ...gpu, maxStorageBufferBindingSize: 2 ** 27 }, full, 'q4f16')).toBe(4);
  expect(batchDecodingLimit({ ...desktop, memoryGB: null }, gpu, full, 'q4f16')).toBe(2);
  expect(batchDecodingLimit(desktop, { supported: true }, nano, 'q4')).toBe(4);
  expect(batchDecodingLimit(desktop, { supported: true }, full, 'q4f16')).toBe(1);
  expect(batchDecodingLimit(desktop, { ...gpu, fallback: true }, nano, 'q4')).toBe(1);
  expect(batchDecodingLimit(desktop, { supported: false }, nano, 'q4')).toBe(1);
  expect(batchDecodingLimit({ ...desktop, memoryGB: 2 }, gpu, nano, 'q4')).toBe(1);
});

test('only the verified Parakeet decoder variants can use automatic batching', () => {
  for (const id of ['parakeet-redux', 'parakeet-ultra'] as const) {
    expect(batchDecodingLimit(desktop, gpu, id, 'fp32-decoder')).toBe(8);
    expect(batchDecodingLimit({ ...desktop, mobile: true }, gpu, id, 'fp32-decoder')).toBe(2);
    for (const variant of ['w2a8', 'w4a8', 'webgpu-int4']) {
      expect(batchDecodingLimit(desktop, gpu, id, variant)).toBe(1);
    }
  }
  expect(batchDecodingLimit(desktop, gpu, 'peel-listen-1', '71mb')).toBe(1);
});

test('only the pinned Mini and Phonon graphs support CPU batching', () => {
  const absent = { supported: false };
  for (const [model, variant] of [['fluid-mini', 'default'], ['phonon-2.5', 'exact2x2']] as const) {
    expect(batchDecodingLimit(desktop, gpu, model, variant)).toBe(8);
    expect(cpuBatchSupported(model, variant)).toBe(true);
    expect(cpuBatchSupported(model, 'other')).toBe(false);
    expect(batchDecodingLimit(desktop, absent, model, variant, true)).toBe(model === 'fluid-mini' ? 1 : 8);
    expect(batchDecodingLimit(desktop, absent, model, variant)).toBe(1);
    expect(batchDecodingLimit(desktop, gpu, model, 'other')).toBe(1);
    expect(batchDecodingLimit(desktop, absent, model, 'other', true)).toBe(1);
    expect(batchDecodingLimit({ ...desktop, memoryGB: 2 }, absent, model, variant, true)).toBe(1);
    expect(batchDecodingLimit({ ...desktop, mobile: true }, absent, model, variant, true)).toBe(model === 'fluid-mini' ? 1 : 2);
  }
  expect(batchDecodingLimit(desktop, gpu, 'parakeet-redux', 'fp32-decoder', true)).toBe(1);
  expect(batchDecodingLimit(desktop, gpu, nano, 'q4', true)).toBe(1);
});

test('failed batches shrink without repeating finished rows or sending their partials', async () => {
  const calls: [number[], boolean][] = [];
  const limits: number[] = [];
  const result = await decodeGroup([1, 2, 3, 4], 4, new AbortController().signal, async (rows, first) => {
    calls.push([rows, first]);
    if (rows.length > 2 || rows.join() === '3,4') throw Error('out of memory');
    return rows.map(x => x * 2);
  }, async limit => { limits.push(limit); });
  expect(result).toEqual([2, 4, 6, 8]);
  expect(limits).toEqual([2, 1]);
  expect(calls).toEqual([[[1, 2, 3, 4], true], [[1, 2], true], [[3, 4], false], [[3], false], [[4], false]]);
});

test('automatic limits can change between streamed groups', async () => {
  let size = 4;
  const entries = [];
  for await (const { chunk, batch } of segmentBatches([0, 1, 2, 3, 4, 5, 6, 7], () => size, 1)) {
    if (batch) entries.push(batch);
    if (chunk === 1) size = 2;
  }
  expect(entries).toEqual([[1, 2, 3, 4], [5, 6]]);
});

test('manual settings, serial failures and cancellation do not silently retry', async () => {
  const abort = new AbortController();
  const fail = async () => { throw Error('failed'); };
  let retries = 0;
  const retry = async () => { retries++; };
  await expect(decodeGroup([1, 2], 2, abort.signal, fail)).rejects.toThrow('failed');
  await expect(decodeGroup([1], 1, abort.signal, fail, retry)).rejects.toThrow('failed');
  await expect(decodeGroup([1, 2], 2, abort.signal, async () => {
    abort.abort();
    throw Error('failed');
  }, retry)).rejects.toHaveProperty('name', 'AbortError');
  expect(retries).toBe(0);
});
