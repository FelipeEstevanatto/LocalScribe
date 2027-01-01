// bun bench/cohere-batch.mjs nano|full [clip count|long] [runs] [wide|encoder] [encoder sizes]
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { referenceWords, wordErrorDetails } from '../src/app/benchmark.ts';

if (!['nano', 'full'].includes(Bun.argv[2])) throw Error('Choose nano or full.');
const full = Bun.argv[2] === 'full';
const root = full ? 'temp/cohere-trial/full' : 'temp/nano';
const measureEncoder = Bun.argv[5] === 'encoder';
const sizesArg = measureEncoder && Bun.argv[6];
const candidates = sizesArg ? sizesArg.split(',').map(Number) : [1, 2, 4, 8];
if (candidates[0] !== 1 || !candidates.every(n => [1, 2, 4, 8].includes(n))) throw Error('Invalid sizes');
const wide = Bun.argv[5] === 'wide';
const long = Bun.argv[3] === 'long';
const count = Number(Bun.argv[3] || 24);
const runs = Number(Bun.argv[4] || 3);
const clips = long
  ? (await Bun.file('temp/stt-suite/corpus.json').json()).filter(c => c.id === 'en-long-5min')
  : (await Promise.all(['english', 'pt-br'].map(lang =>
  Bun.file('temp/perf/map/' + lang + '.json').json()))).flat().slice(0, count);
const words = clips.reduce((sum, c) => sum + referenceWords(c.reference).length, 0);
if (!words || !Number.isInteger(runs) || runs < 1) throw Error('Invalid corpus or run count.');
const server = await createServer({ server: { hmr: false, host: '127.0.0.1', port: 5188 } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge' });
  const page = await browser.newPage();
  page.on('requestfailed', r => console.error(r.url(), r.failure()));
  page.on('console', m => { if (m.type() === 'error' && !m.text().includes('[W:onnxruntime:')) console.error(m.text().slice(0, 700)); });
  await page.goto(server.resolvedUrls.local[0] + 'robots.txt');
  const info = await page.evaluate(async ({ root, full, clips, long, measureEncoder }) => {
    // Counts API-level buffers retained by both benchmark sessions, including
    // allocator pools. This does not measure physical memory on the adapter.
    const tracked = new WeakSet();
    let live = 0, peak = 0;
    const createBuffer = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function (descriptor) {
      const buffer = createBuffer.call(this, descriptor);
      tracked.add(buffer);
      live += buffer.size;
      peak = Math.max(peak, live);
      return buffer;
    };
    const destroy = GPUBuffer.prototype.destroy;
    GPUBuffer.prototype.destroy = function () {
      if (tracked.delete(this)) live -= this.size;
      return destroy.call(this);
    };
    const { getOrt } = await import('/src/app/ort-runtime.ts');
    const { CohereAsr, cohereDecoderOutputLocations, cohereEncoderOutputLocations } = await import('/src/asr/cohere-asr.ts');
    const { cohereEncoderGraph } = await import('/src/asr/cohere-encoder.ts');
    const { batchDecoder } = await import('/src/asr/cohere-batch.ts');
    const ort = await getOrt('webgpu');
    const { info } = await navigator.gpu.requestAdapter();
    const read = async path => {
      const res = await fetch('/' + root + '/' + path);
      if (!res.ok) throw Error('Missing ' + path);
      return res;
    };
    // Both encoder sessions reference the same large weight shards.
    const shards = new Map();
    async function shard(name) {
      if (!shards.has(name)) {
        const url = '/' + root + '/onnx/' + name;
        const meta = await fetch(url, { method: 'HEAD' });
        const length = Number(meta.headers.get('content-length'));
        if (!meta.ok || !length) throw Error('Missing weight shard ' + name);
        const parts = [];
        const chunk = 256 * 1024 * 1024;
        for (let start = 0; start < length; start += chunk) {
          const end = Math.min(start + chunk, length);
          const response = await fetch(url, { headers: { Range: 'bytes=' + start + '-' + (end - 1) } });
          if (!response.ok) throw Error('Could not load ' + name + ' at ' + start);
          parts.push(await response.blob());
          if (response.status === 200) break;
        }
        const blob = new Blob(parts);
        if (blob.size !== length) throw Error('Incomplete ' + name);
        shards.set(name, blob);
      }
      return shards.get(name);
    }
    const open = async (encoder, batch = false) => {
      const stem = (encoder ? 'encoder_model_' : 'decoder_model_merged_') + (full ? 'q4f16' : 'q4') + '.onnx';
      const original = await (await read('onnx/' + stem)).arrayBuffer();
      const graph = batch ? (encoder ? cohereEncoderGraph(original, full) : batchDecoder(original, full)) : original;
      const externalData = [];
      for (const suffix of full && encoder ? ['_data', '_data_1'] : ['_data']) {
        externalData.push({ path: stem + suffix, data: await shard(stem + suffix) });
      }
      return ort.InferenceSession.create(new Uint8Array(graph), {
        externalData, executionProviders: ['webgpu'], graphOptimizationLevel: 'all',
        preferredOutputLocation: encoder ? cohereEncoderOutputLocations(graph) : cohereDecoderOutputLocations(graph),
      });
    };
    const encoder = await open(true);
    const config = await Promise.all(['preprocessor_config', 'tokenizer', 'tokenizer_config'].map(async name =>
      (await read(name + '.json')).text()));
    const make = async batch => new CohereAsr(ort, encoder, await open(false, batch), ...config, '', false);
    const serial = measureEncoder ? null : await make(false);
    const parallel = await make(true);
    const dynamic = measureEncoder ? await open(true, true) : null;
    shards.clear();
    const context = new OfflineAudioContext(1, 1, 16000);
    const files = await Promise.all(clips.map(async clip => {
      const res = await fetch((long ? '/temp/stt-suite/' : '/temp/perf/map/') + clip.file);
      return (await context.decodeAudioData(await res.arrayBuffer())).getChannelData(0);
    }));
    const { splitAtSilence } = await import('/src/asr/audio.ts');
    const audio = long ? splitAtSilence(files[0]).map(c => c.samples) : files;
    window.runBatch = async (size, limit) => {
      const out = [];
      peak = live;
      const started = performance.now();
      let decoderMs = 0, calls = 0, encoderCalls = 0;
      if (measureEncoder) {
        parallel.encoder = size === 1 ? encoder : dynamic;
        parallel.encoderBatchSize = size;
      }
      const profiler = {
        count(key) { if (key === 'encoderRuns') encoderCalls++; },
        add(key, ms) { if (key === 'decoder') { decoderMs += ms; calls++; } },
      };
      const group = measureEncoder ? 16 : size;
      for (let i = 0; i < limit; i += group) {
        const batch = audio.slice(i, Math.min(i + group, limit));
        if (group === 1) out.push(await serial.transcribe(batch[0], { profiler }));
        else out.push(...await parallel.transcribeBatch(batch, { profiler }));
      }
      if (measureEncoder && encoderCalls !== Math.ceil(limit / size)) throw Error('Unexpected encoder run count ' + encoderCalls);
      return { size, encoderCalls, ms: performance.now() - started, decoderMs, calls, out, peakBufferMiB: Math.round(peak / 1048576) };
    };
    return { segments: audio.length, gpu: info.vendor + ' ' + info.architecture, seconds: audio.reduce((s, c) => s + c.length, 0) / 16000 };
  }, { root, full, clips, long, measureEncoder });
  console.log(browser.version(), root, info);
  const sizes = (wide ? [1, 8, 16] : candidates).filter(size => size <= info.segments || (wide && info.segments > 8));
  const results = [];
  const run = (size, limit) => page.evaluate(([s, l]) => window.runBatch(s, l), [size, limit]);
  for (const size of measureEncoder || long || wide ? [1, 2] : sizes) await run(size, Math.min(Math.max(2, size), info.segments));
  for (let i = 0; i < runs; i++) {
    for (const size of sizes) {
      const result = await run(size, info.segments);
      const baseline = results.find(r => r.size === 1) ?? result;
      const changed = [], errors = [];
      for (const [j, row] of result.out.entries()) {
        if (row.text !== baseline.out[j].text) changed.push(j);
        if (!long) errors.push(wordErrorDetails(clips[j].reference, row.text).errors);
      }
      if (long) errors.push(wordErrorDetails(clips[0].reference, result.out.map(r => r.text).join(' ')).errors);
      if (result.out.length !== info.segments || !result.out.some(r => r.text)) throw Error('Missing transcripts.');
      const wer = errors.reduce((a, b) => a + b) / words;
      results.push({ ...result, errors, wer, changed });
      console.log({ size, ms: Math.round(result.ms), decoderMs: Math.round(result.decoderMs),
        encoderCalls: result.encoderCalls, calls: result.calls, peakBufferMiB: result.peakBufferMiB, errors: errors.reduce((a, b) => a + b), changed });
      await Bun.write('temp/cohere-trial/' + Bun.argv[2] + (long ? '-long' : '') + (measureEncoder ? '-encoder-' + info.segments + (sizesArg ? '-' + sizesArg.replaceAll(',', 'x') : '') : wide ? '-wide' : '') + '-results.json', JSON.stringify({ info, words, clips, results }, null, 2));
    }
    if (measureEncoder) sizes.reverse();
    else sizes.push(sizes.shift());
  }
  for (const size of sizes.sort((a, b) => a - b)) {
    const rows = results.filter(r => r.size === size);
    const speedup = results.filter(r => r.size === 1).reduce((s, r) => s + r.ms, 0) / rows.reduce((s, r) => s + r.ms, 0);
    console.log({ size, speedup, wer: rows.map(r => r.wer), exact: rows.every(r => !r.changed.length) });
  }
  if (results.some(r => r.changed.length)) throw Error('Transcript mismatch. Inspect the changed segment indices.');
} finally {
  await browser?.close();
  await server.close();
}
