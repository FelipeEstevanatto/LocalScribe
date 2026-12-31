/**
 * Direct, per-stage TTS profiling without the Text to speech UI.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   bun bench/profile-tts.mjs --engine supertonic --runs 3
 *   bun bench/profile-tts.mjs --engine reverb --profile-dir temp/perf/tts-profiles/reverb
 *   bun bench/profile-tts.mjs --engine supertonic --seed 0 --trace temp/tts-trace.json
 *
 * Each run reports load time, synthesis time, first chunk latency, audio
 * seconds, encode time, RMS/peak level, real-time throughput, heap use, and
 * WebGPU buffer/submission counts. Supertonic also records the time spent in
 * each ONNX graph by wrapping its sessions.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { SAMPLE_TRANSCRIPT } from '../src/app/benchmark.ts';
import { warmup } from './tts-prompts.mjs';
import { BENCH_SCHEMA, bootstrapMedianCi, hostInfo } from './lib/bench.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const engine = opt('engine', 'supertonic');
const locale = opt('locale', 'en');
const runs = Math.max(1, Number(opt('runs', '1')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const seedArg = opt('seed', '');
const seed = seedArg === '' ? null : Number(seedArg);
if (seed !== null && !Number.isFinite(seed)) throw new Error('Seed must be a finite number.');
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const channel = process.env.BENCH_CHANNEL ?? 'msedge';
const profileDir = resolve(opt('profile-dir', `temp/perf/tts-profiles/${engine}`));
const output = resolve(opt('output', `temp/perf/results/profile-tts-${engine}-${locale}.json`));
const tracePath = opt('trace', '') ? resolve(opt('trace', '')) : '';
const text = opt('text', warmup[locale] ?? warmup.en);
const voiceArg = opt('voice', '');
const engines = new Set(['tiny-voca', 'kokoro', 'woof', 'phonon', 'kale', 'supertonic', 'reverb', 'pokka']);
if (!engines.has(engine)) throw new Error(`Unknown engine: ${engine}`);
mkdirSync(profileDir, { recursive: true });

const browser = await chromium.launchPersistentContext(profileDir, {
  channel,
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
  viewport: { width: 1440, height: 1000 },
});
try {
  const page = browser.pages()[0] ?? await browser.newPage();
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message.slice(0, 300)));
  const cdp = await browser.newCDPSession(page);
  let traceDone = null;
  if (tracePath) {
    let events = [];
    cdp.on('Tracing.dataCollected', (event) => { events = events.concat(event.value); });
    traceDone = new Promise((resolveTrace) => {
      cdp.once('Tracing.tracingComplete', () => resolveTrace(events));
    });
    await cdp.send('Tracing.start', {
      categories: 'devtools.timeline,v8.execute,disabled-by-default-v8.cpu_profiler',
      transferMode: 'ReportEvents',
    });
  }
  await page.goto(`${base}/?ui=en`, { waitUntil: 'load' });
  const report = await page.evaluate(async ({ engine, locale, runs, warmups, text, voiceArg, reference, referenceText, seed }) => {
    const { TinyVocaEngine, KokoroEngine, ttsResultFromSamples } = await import('/src/tts/tts.ts');
    const { WoofTtsEngine } = await import('/src/tts/woof-tts.ts');
    const { ReverbEngine } = await import('/src/tts/reverb.ts');
    const { PhononPlugin, SupertonicPlugin } = await import('/src/tts/tts-plugins.ts');
    const { PokkaPlugin } = await import('/src/tts/pokka.ts');
    const { KalePlugin } = await import('/src/tts/kale.ts');

    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    const env = {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemoryGB: navigator.deviceMemory ?? null,
      gpuAdapter: adapter ? {
        vendor: adapter.info.vendor,
        architecture: adapter.info.architecture,
        description: adapter.info.description,
      } : null,
    };

    const gpuStats = { submissions: 0, buffersCreated: 0, buffersDestroyed: 0, liveBuffers: 0, liveBytes: 0, totalBytes: 0 };
    try {
      if (typeof GPUDevice !== 'undefined' && typeof GPUBuffer !== 'undefined' && typeof GPUQueue !== 'undefined') {
        const sizes = new WeakMap();
        const destroyed = new WeakSet();
        const createBuffer = GPUDevice.prototype.createBuffer;
        GPUDevice.prototype.createBuffer = function (descriptor) {
          const buffer = createBuffer.call(this, descriptor);
          const size = Number(descriptor?.size ?? 0);
          sizes.set(buffer, size);
          gpuStats.buffersCreated += 1;
          gpuStats.liveBuffers += 1;
          gpuStats.liveBytes += size;
          gpuStats.totalBytes += size;
          return buffer;
        };
        const destroy = GPUBuffer.prototype.destroy;
        GPUBuffer.prototype.destroy = function () {
          if (!destroyed.has(this) && sizes.has(this)) {
            destroyed.add(this);
            gpuStats.buffersDestroyed += 1;
            gpuStats.liveBuffers -= 1;
            gpuStats.liveBytes -= sizes.get(this) ?? 0;
          }
          return destroy.call(this);
        };
        const submit = GPUQueue.prototype.submit;
        GPUQueue.prototype.submit = function (...args) {
          gpuStats.submissions += 1;
          return submit.apply(this, args);
        };
      }
    } catch (error) {
      console.warn('GPU counters unavailable', error);
    }

    let plugin = null;
    let native = null;
    let backend = '';
    let speak;
    const voice = voiceArg || (engine === 'tiny-voca' ? '0'
      : engine === 'kokoro' ? 'af_heart'
        : engine === 'woof' ? 'juno'
          : engine === 'pokka' ? (locale === 'en' ? 'en-us-f' : 'pt')
          : engine === 'supertonic' ? 'F1'
            : engine === 'kale' ? 's057b' : 'default');
    const loadStart = performance.now();
    if (engine === 'tiny-voca') {
      native = new TinyVocaEngine('fast');
      await native.load();
      backend = 'CPU (WASM)';
      speak = () => native.speak(text, Number(voice), 1);
    } else if (engine === 'kokoro') {
      native = new KokoroEngine('webgpu');
      await native.load();
      backend = native.backend;
      speak = () => native.speak(text, voice, 1);
    } else if (engine === 'woof') {
      native = new WoofTtsEngine(true, true);
      await native.load();
      backend = native.backend;
      speak = () => native.speak(text, voice);
    } else if (engine === 'reverb') {
      native = new ReverbEngine();
      await native.load();
      const response = await fetch(reference);
      if (!response.ok) throw new Error(`Reference audio: ${response.status}`);
      const raw = await response.arrayBuffer();
      const context = new OfflineAudioContext(1, 1, 16000);
      const decoded = await context.decodeAudioData(raw);
      const samples = new Float32Array(decoded.length);
      for (let channelIndex = 0; channelIndex < decoded.numberOfChannels; channelIndex += 1) {
        const data = decoded.getChannelData(channelIndex);
        for (let i = 0; i < data.length; i += 1) samples[i] += data[i] / decoded.numberOfChannels;
      }
      const voiceStarted = performance.now();
      native.voice = await native.createVoice(samples, 16000, referenceText, locale === 'en' ? 'en' : 'pt');
      backend = `WebGPU (voice ${Math.round(performance.now() - voiceStarted)} ms)`;
      speak = () => native.speak(text, native.voice, { seed: 0 });
    } else {
      if (engine === 'phonon') plugin = new PhononPlugin(() => true);
      else if (engine === 'supertonic') plugin = new SupertonicPlugin(() => true);
      else if (engine === 'pokka') plugin = new PokkaPlugin(() => true);
      else plugin = new KalePlugin(() => true);
      await plugin.load(() => {});
      backend = plugin.runsOn ?? plugin.backend ?? '';
      speak = () => plugin.speak({
        text,
        voice,
        speed: 1,
        language: locale === 'en' ? 'en' : 'pt',
        ...(seed === null ? {} : { seed }),
      });
    }
    const loadMs = performance.now() - loadStart;

    const stages = {};
    if (engine === 'supertonic' && plugin.sessions) {
      for (const [name, session] of Object.entries(plugin.sessions)) {
        const original = session.run.bind(session);
        session.run = async (...args) => {
          const started = performance.now();
          try {
            return await original(...args);
          } finally {
            stages[name] = stages[name] ?? { ms: 0, calls: 0 };
            stages[name].ms += performance.now() - started;
            stages[name].calls += 1;
          }
        };
      }
    }

    const wavLevels = async (blob) => {
      const bytes = await blob.arrayBuffer();
      const view = new DataView(bytes);
      let offset = 12;
      while (offset + 8 <= bytes.byteLength) {
        const id = String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
        const size = view.getUint32(offset + 4, true);
        if (id === 'data') {
          const pcm = new Int16Array(bytes, offset + 8, Math.floor(size / 2));
          let sum = 0;
          let peak = 0;
          for (let index = 0; index < pcm.length; index += 1) {
            const value = pcm[index] / 32768;
            sum += value * value;
            peak = Math.max(peak, Math.abs(value));
          }
          const digest = await crypto.subtle.digest('SHA-256', bytes);
          const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
          return {
            rms: +(pcm.length ? Math.sqrt(sum / pcm.length) : 0).toFixed(4),
            peak: +peak.toFixed(4),
            hash,
          };
        }
        offset += 8 + size + (size & 1);
      }
      return { rms: 0, peak: 0, hash: '' };
    };
    const generate = async () => {
      for (const key of Object.keys(stages)) {
        stages[key].ms = 0;
        stages[key].calls = 0;
      }
      const gpuBefore = { ...gpuStats };
      let firstChunkMs = null;
      let chunks = 0;
      const started = performance.now();
      let audio;
      if (plugin) {
        audio = await plugin.speak({
          text,
          voice,
          speed: 1,
          language: locale === 'en' ? 'en' : 'pt',
          ...(seed === null ? {} : { seed }),
          onChunk: () => {
            if (firstChunkMs == null) firstChunkMs = performance.now() - started;
            chunks += 1;
          },
        });
      } else {
        const result = await speak();
        if (result.samples) audio = result;
        else {
          // TinyVoca, Kokoro and Woof already return an encoded TtsResult.
          const speakMs = performance.now() - started;
          const levels = await wavLevels(result.blob);
          return {
            speakMs: +speakMs.toFixed(1),
            encodeMs: 0,
            firstChunkMs,
            chunks,
            seconds: +result.duration.toFixed(3),
            sampleRate: result.sampleRate,
            ...levels,
            heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
            gpu: {
              submissions: gpuStats.submissions - gpuBefore.submissions,
              buffersCreated: gpuStats.buffersCreated - gpuBefore.buffersCreated,
              liveBuffers: gpuStats.liveBuffers,
              liveBytes: gpuStats.liveBytes,
              totalBytes: gpuStats.totalBytes - gpuBefore.totalBytes,
            },
            stages: Object.fromEntries(Object.entries(stages).map(([key, value]) => [key, { ms: +value.ms.toFixed(1), calls: value.calls }])),
            url: result.url,
          };
        }
      }
      const speakMs = performance.now() - started;
      const encodeStart = performance.now();
      const encoded = ttsResultFromSamples(audio.samples, audio.sampleRate);
      const encodeMs = performance.now() - encodeStart;
      const levels = await wavLevels(encoded.blob);
      return {
        speakMs: +speakMs.toFixed(1),
        encodeMs: +encodeMs.toFixed(1),
        firstChunkMs: firstChunkMs == null ? null : +firstChunkMs.toFixed(1),
        chunks,
        seconds: +(audio.samples.length / audio.sampleRate).toFixed(3),
        sampleRate: audio.sampleRate,
        ...levels,
        heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
        gpu: {
          submissions: gpuStats.submissions - gpuBefore.submissions,
          buffersCreated: gpuStats.buffersCreated - gpuBefore.buffersCreated,
          liveBuffers: gpuStats.liveBuffers,
          liveBytes: gpuStats.liveBytes,
          totalBytes: gpuStats.totalBytes - gpuBefore.totalBytes,
        },
        stages: Object.fromEntries(Object.entries(stages).map(([key, value]) => [key, { ms: +value.ms.toFixed(1), calls: value.calls }])),
        url: encoded.url,
      };
    };

    const cases = [];
    for (let index = 0; index < warmups; index += 1) {
      const result = await generate();
      if (result.url) URL.revokeObjectURL(result.url);
      cases.push({ kind: 'warmup', run: index + 1, ...result, url: undefined });
    }
    for (let index = 0; index < runs; index += 1) {
      const result = await generate();
      if (result.url) URL.revokeObjectURL(result.url);
      cases.push({ kind: 'measured', run: index + 1, ...result, url: undefined });
    }
    if (engine === 'woof' && native?.backend) backend = native.backend;
    if (native?.dispose) native.dispose();
    return { engine, locale, backend, loadMs: +loadMs.toFixed(1), text, env, cases };
  }, {
    engine, locale, runs, warmups, text, voiceArg, seed,
    reference: `${new URL(base).origin}/samples/jfk.wav`,
    referenceText: SAMPLE_TRANSCRIPT,
  });
  if (tracePath) {
    await cdp.send('Tracing.end');
    const events = await traceDone;
    mkdirSync(dirname(tracePath), { recursive: true });
    writeFileSync(tracePath, JSON.stringify({ traceEvents: events }));
  }
  const stats = (values, places = 1) => {
    if (!values.length) return { n: 0, median: 0, p90: 0, mean: 0, min: 0, max: 0 };
    const sorted = [...values].sort((left, right) => left - right);
    const mid = sorted[(sorted.length - 1) >> 1] / 2 + sorted[sorted.length >> 1] / 2;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const p90 = sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.9 * sorted.length) - 1))];
    return {
      n: values.length,
      median: +mid.toFixed(places),
      p90: +p90.toFixed(places),
      mean: +mean.toFixed(places),
      min: +sorted[0].toFixed(places),
      max: +sorted.at(-1).toFixed(places),
    };
  };
  const histogram = (values, buckets = 8) => {
    if (!values.length) return [];
    const min = Math.min(...values);
    const max = Math.max(...values);
    if (min === max) return [{ from: min, to: max, count: values.length }];
    const width = (max - min) / buckets;
    return Array.from({ length: buckets }, (_, index) => ({
      from: +(min + width * index).toFixed(1),
      to: +(min + width * (index + 1)).toFixed(1),
      count: values.filter((value) => value >= min + width * index && (index === buckets - 1 ? value <= max : value < min + width * (index + 1))).length,
    }));
  };
  const measured = report.cases.filter((entry) => entry.kind === 'measured');
  const wall = measured.map((entry) => entry.speakMs + entry.encodeMs);
  const stageNames = [...new Set(measured.flatMap((entry) => Object.keys(entry.stages ?? {})))];
  const stageSummary = Object.fromEntries(stageNames.map((name) => [name, {
    ms: stats(measured.map((entry) => entry.stages[name]?.ms ?? 0)),
    calls: stats(measured.map((entry) => entry.stages[name]?.calls ?? 0)),
  }]));
  const heap = measured.map((entry) => entry.heapMB).filter((value) => value != null);
  const summary = {
    schema: BENCH_SCHEMA,
    host: hostInfo(),
    benchmark: 'profile-tts',
    ...report,
    seed,
    wallMs: stats(wall),
    wallCi95Ms: bootstrapMedianCi(wall).map((value) => +value.toFixed(1)),
    seconds: stats(measured.map((entry) => entry.seconds), 3),
    rms: stats(measured.map((entry) => entry.rms ?? 0), 4),
    peak: stats(measured.map((entry) => entry.peak ?? 0), 4),
    hash: measured[0]?.hash ?? null,
    hashStable: new Set(measured.map((entry) => entry.hash)).size <= 1,
    rtfx: wall.length ? +(measured.reduce((sum, entry) => sum + entry.seconds, 0) / (wall.reduce((sum, value) => sum + value, 0) / 1000)).toFixed(2) : 0,
    speakMs: stats(measured.map((entry) => entry.speakMs)),
    encodeMs: stats(measured.map((entry) => entry.encodeMs)),
    firstChunkMs: stats(measured.map((entry) => entry.firstChunkMs).filter((value) => value != null)),
    chunks: stats(measured.map((entry) => entry.chunks)),
    heapMB: heap.length ? stats(heap) : null,
    gpu: {
      liveBuffers: stats(measured.map((entry) => entry.gpu?.liveBuffers ?? 0), 0),
      liveBytes: stats(measured.map((entry) => entry.gpu?.liveBytes ?? 0), 0),
      submissions: stats(measured.map((entry) => entry.gpu?.submissions ?? 0), 1),
      buffersCreated: stats(measured.map((entry) => entry.gpu?.buffersCreated ?? 0), 1),
      bytesAllocated: stats(measured.map((entry) => entry.gpu?.totalBytes ?? 0), 0),
    },
    histograms: {
      wallMs: histogram(wall),
      speakMs: histogram(measured.map((entry) => entry.speakMs)),
      encodeMs: histogram(measured.map((entry) => entry.encodeMs)),
      firstChunkMs: histogram(measured.map((entry) => entry.firstChunkMs).filter((value) => value != null)),
      heapMB: histogram(heap),
    },
    stages: stageSummary,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
  if (tracePath) console.error(`Trace written to ${tracePath}`);
  console.error(`Wrote ${output}`);
} finally {
  await browser.close();
}
