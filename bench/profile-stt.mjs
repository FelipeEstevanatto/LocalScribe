/**
 * Direct, stage-level speech recognition profiler.
 *
 * Runs AsrEngine without the Transcribe UI so timing comes from the engine
 * itself, with optional per-stage profiles from the engine's profile mode.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   bun bench/profile-stt.mjs --model peel-listen-1 --variant 71mb --device cpu --local temp/peel-listen --threads 8 --runs 3
 *   bun bench/profile-stt.mjs --model fluid-mini --device cpu --corpus temp/stt-suite/corpus.json --limit 8 --runs 2
 *   bun bench/profile-stt.mjs --model peel-listen-1 --variant 71mb --device cpu --corpus temp/stt-suite/corpus.json --limit 4 --trace temp/profile-trace.json
 *
 * Options:
 *   --model, --variant, --device cpu|webgpu, --threads N, --no-isolation,
 *   --corpus <json|jfk>, --limit N, --runs N, --warmups N, --local <dir>,
 *   --profile-dir <dir>, --output <json>, --trace <json>
 */
import { chromium } from 'playwright';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  characterErrorRate, characterErrorDetails, numericRecall, punctuationOverlap,
  SAMPLE_TRANSCRIPT, wordErrorDetails, wordErrorRate,
} from '../src/app/benchmark.ts';
import { getModel, getVariant } from '../src/asr/catalog.ts';
import { BENCH_SCHEMA, bootstrapMedianCi, hostInfo } from './lib/bench.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? (argv[index + 1] ?? fallback) : fallback;
};
const flag = (name) => argv.includes(`--${name}`);
const BASE = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const modelId = opt('model', 'peel-listen-1');
const model = getModel(modelId);
const variant = getVariant(model, opt('variant', model.defaultVariant));
const variantId = variant.id;
const device = opt('device', model.preferCpu || model.pipeline === 'zipformer' ? 'cpu' : 'webgpu');
const useWebGPU = device === 'webgpu';
const threads = Number(opt('threads', '0'));
const noIsolation = flag('no-isolation');
const runs = Math.max(1, Number(opt('runs', '1')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const limit = Math.max(0, Number(opt('limit', '0')));
const reload = !flag('no-reload');
const localDir = opt('local', '') ? resolve(opt('local', '')) : '';
const suppliedProfile = opt('profile-dir', '') ? resolve(opt('profile-dir', '')) : '';
const tracePath = opt('trace', '') ? resolve(opt('trace', '')) : '';
const corpusArg = opt('corpus', 'jfk');
const outputPath = resolve(opt(
  'output',
  `temp/perf/results/profile-${modelId}-${variant.id}-${device}${threads ? `-t${threads}` : ''}.json`,
));

function loadClips() {
  if (corpusArg === 'jfk') {
    return [{
      id: 'jfk',
      file: resolve('public/samples/jfk.wav'),
      reference: SAMPLE_TRANSCRIPT,
      metric: 'wer',
      language: '',
      languageOptions: [],
    }];
  }
  const manifestPath = resolve(corpusArg);
  const directory = dirname(manifestPath);
  const rows = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const clips = rows.map((row) => ({
    ...row,
    file: resolve(directory, row.file),
    metric: row.metric ?? 'wer',
    language: row.language ?? '',
    languageOptions: row.languageOptions ?? [],
  }));
  return limit ? clips.slice(0, limit) : clips;
}

const clips = loadClips();
if (!clips.length) throw new Error('No clips selected.');

const MIME = { '.json': 'application/json', '.js': 'text/javascript', '.txt': 'text/plain' };
function localModelFile(pathname) {
  const match = /\/resolve\/[^/]+\/(.+)$/.exec(pathname);
  if (!match) return null;
  const file = join(localDir, match[1]);
  return existsSync(file) && statSync(file).isFile() ? file : null;
}

const profileDir = suppliedProfile || mkdtempSync(join(tmpdir(), 'ls-stt-profile-'));
const cleanupProfile = !suppliedProfile;
const browser = await chromium.launchPersistentContext(profileDir, {
  channel: process.env.BENCH_CHANNEL ?? 'msedge',
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
  viewport: { width: 1440, height: 900 },
});
try {
  if (localDir) {
    await browser.route('https://huggingface.co/**', async (route) => {
      const file = localModelFile(new URL(route.request().url()).pathname);
      if (!file) {
        await route.fulfill({ status: 404, body: 'missing local model file' });
        return;
      }
      const data = readFileSync(file);
      const headers = {
        'content-type': MIME[file.slice(file.lastIndexOf('.')).toLowerCase()] ?? 'application/octet-stream',
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'content-length, content-range, accept-ranges',
        'cross-origin-resource-policy': 'cross-origin',
        'accept-ranges': 'bytes',
      };
      if (route.request().method() === 'HEAD') {
        await route.fulfill({ status: 200, headers: { ...headers, 'content-length': String(data.length) } });
        return;
      }
      const range = route.request().headers()['range'];
      if (range) {
        const match = /bytes=(\d+)-(\d*)/.exec(range);
        if (!match) {
          await route.fulfill({ status: 416, headers });
          return;
        }
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
        await route.fulfill({
          status: 206,
          headers: {
            ...headers,
            'content-range': `bytes ${start}-${end}/${data.length}`,
            'content-length': String(end - start + 1),
          },
          body: data.subarray(start, end + 1),
        });
        return;
      }
      await route.fulfill({ status: 200, headers: { ...headers, 'content-length': String(data.length) }, body: data });
    });
  }
  if (noIsolation) {
    await browser.route(`${BASE.replace(/\/$/, '')}/**`, async (route) => {
      const request = route.request();
      if (request.resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      const headers = { ...response.headers() };
      delete headers['cross-origin-opener-policy'];
      delete headers['cross-origin-embedder-policy'];
      await route.fulfill({ response, headers });
    });
  }
  await browser.route('https://bench.local/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const index = Number(path.slice('/audio/'.length));
    const clip = clips[index];
    if (!clip || !clip.file) {
      await route.fulfill({ status: 404, body: 'missing clip' });
      return;
    }
    const data = readFileSync(clip.file);
    await route.fulfill({
      status: 200,
      headers: {
        'content-type': 'audio/wav',
        'access-control-allow-origin': '*',
        'content-length': String(data.length),
      },
      body: data,
    });
  });

  const page = browser.pages()[0] ?? await browser.newPage();
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message));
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

  await page.goto(new URL('transcribe/', BASE).href, { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean(document.querySelector('#model-select')));
  const report = await page.evaluate(async ({
    modelId, variantId, useWebGPU, threads, clipCount, warmups, runs, reload,
  }) => {
    const { getOrt } = await import('/src/app/ort-runtime.ts');
    const { AsrEngine, getModelCacheStatus } = await import('/src/asr/model.ts');
    const ort = await getOrt(useWebGPU ? 'webgpu' : 'wasm');
    if (!useWebGPU && threads > 0) ort.env.wasm.numThreads = threads;
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    const env = {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: navigator.hardwareConcurrency,
      gpuAdapter: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture } : null,
      threads: useWebGPU ? null : ort.env.wasm.numThreads,
    };
    const cacheBefore = await getModelCacheStatus(modelId, variantId, false);
    const warnings = [];
    const engine = new AsrEngine({
      modelId,
      variantId,
      clean: false,
      language: '',
      useWebGPU,
      onProgress: () => {},
      onWarning: (message) => warnings.push(message),
    });
    const loadStart = performance.now();
    await engine.load();
    const loadMs = performance.now() - loadStart;

    const decodeClip = async (index) => {
      const response = await fetch(`https://bench.local/audio/${index}`);
      if (!response.ok) throw new Error(`clip ${index}: ${response.status}`);
      const context = new OfflineAudioContext(1, 1, 16000);
      const buffer = await context.decodeAudioData(await response.arrayBuffer());
      const samples = new Float32Array(buffer.length);
      for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
        const data = buffer.getChannelData(channel);
        for (let i = 0; i < data.length; i += 1) samples[i] += data[i] / buffer.numberOfChannels;
      }
      return samples;
    };
    const audio = [];
    for (let index = 0; index < clipCount; index += 1) audio.push(await decodeClip(index));
    const warmupStart = performance.now();
    for (let index = 0; index < warmups; index += 1) {
      await engine.transcribe(audio[index % audio.length], {});
    }
    const warmupMs = performance.now() - warmupStart;
    const results = [];
    for (let index = 0; index < clipCount; index += 1) {
      for (let run = 0; run < runs; run += 1) {
        const started = performance.now();
        const result = await engine.transcribe(audio[index], { profile: true });
        const wallMs = performance.now() - started;
        results.push({
          clip: index,
          run,
          wallMs,
          text: result.text,
          tokenCount: result.tokenCount,
          frames: result.frames,
          profile: result.profile,
          heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
        });
      }
    }
    await engine.dispose();
    let cachedLoadMs = null;
    let cachedDecodeMs = null;
    let cachedProfile = null;
    if (reload) {
      const second = new AsrEngine({
        modelId,
        variantId,
        clean: false,
        language: '',
        useWebGPU,
        onProgress: () => {},
        onWarning: (message) => warnings.push(message),
      });
      const cachedStart = performance.now();
      await second.load();
      cachedLoadMs = performance.now() - cachedStart;
      const cachedDecodeStart = performance.now();
      const cachedResult = await second.transcribe(audio[0], { profile: true });
      cachedDecodeMs = performance.now() - cachedDecodeStart;
      cachedProfile = cachedResult.profile;
      await second.dispose();
    }
    return { env, cacheBefore, loadMs, warmupMs, cachedLoadMs, cachedDecodeMs, cachedProfile, warnings, results };
  }, {
    modelId, variantId, useWebGPU, threads, clipCount: clips.length, warmups, runs, reload,
  });

  if (tracePath) {
    await cdp.send('Tracing.end');
    const events = await traceDone;
    writeFileSync(tracePath, JSON.stringify({ traceEvents: events }));
  }

  const metricValue = (clip, text) => {
    if (clip.metric === 'false_trigger') return text.trim() ? 1 : 0;
    return clip.metric === 'cer' ? characterErrorRate(clip.reference, text) : wordErrorRate(clip.reference, text);
  };
  const results = report.results.map((row) => {
    const clip = clips[row.clip];
    const errorRate = metricValue(clip, row.text);
    const details = clip.metric === 'false_trigger'
      ? { errors: errorRate, referenceLength: 1 }
      : clip.metric === 'cer' ? characterErrorDetails(clip.reference, row.text) : wordErrorDetails(clip.reference, row.text);
    return {
      ...row,
      clipId: clip.id ?? `clip-${row.clip}`,
      language: clip.language ?? '',
      metric: clip.metric,
      errorRate: Math.round(errorRate * 1e6) / 1e6,
      details,
      numeric: clip.metric === 'false_trigger' ? { matched: 0, total: 0 } : numericRecall(clip.reference, row.text),
      punctuation: clip.metric === 'false_trigger' ? null : punctuationOverlap(clip.reference, row.text),
    };
  });

  const percentile = (sorted, p) => sorted.length
    ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] : 0;
  const stats = (values) => {
    if (!values.length) return { n: 0, median: 0, mean: 0, p90: 0, std: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    return {
      n: values.length,
      median: +((sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2).toFixed(3),
      mean: +mean.toFixed(3),
      p90: +percentile(sorted, 0.9).toFixed(3),
      std: +Math.sqrt(variance).toFixed(3),
    };
  };

  const stageNames = [...new Set(results.flatMap((row) => Object.keys(row.profile?.stages ?? {})))];
  const stages = Object.fromEntries(stageNames.map((name) => {
    const rows = results.filter((row) => row.profile?.stages[name]);
    const ms = rows.map((row) => row.profile.stages[name].ms);
    return [name, {
      ...stats(ms),
      totalMs: +ms.reduce((sum, value) => sum + value, 0).toFixed(3),
      calls: rows.reduce((sum, row) => sum + row.profile.stages[name].calls, 0),
    }];
  }).sort((left, right) => right[1].median - left[1].median));
  const counterNames = [...new Set(results.flatMap((row) => Object.keys(row.profile?.counters ?? {})))];
  const counters = Object.fromEntries(counterNames.map((name) => {
    const values = results.map((row) => row.profile?.counters[name] ?? 0);
    return [name, { ...stats(values), sum: +values.reduce((sum, value) => sum + value, 0).toFixed(3) }];
  }));
  const notes = results[0]?.profile?.notes ?? {};
  const wall = stats(results.map((row) => row.wallMs));
  const profileTotal = stats(results.map((row) => row.profile?.totalMs ?? 0));
  const byClip = clips.map((clip, index) => {
    const rows = results.filter((row) => row.clip === index);
    return {
      id: clip.id ?? `clip-${index}`,
      language: clip.language ?? '',
      metric: clip.metric,
      errorRate: rows[0]?.errorRate ?? null,
      wallMs: stats(rows.map((row) => row.wallMs)).median,
      profileTotalMs: stats(rows.map((row) => row.profile?.totalMs ?? 0)).median,
    };
  });

  const summary = {
    schema: BENCH_SCHEMA,
    host: hostInfo(),
    benchmark: 'profile-stt',
    model: modelId,
    variant: variantId,
    device,
    requestedThreads: threads || null,
    noIsolation,
    env: report.env,
    cacheBefore: report.cacheBefore,
    loadMs: +report.loadMs.toFixed(1),
    cachedLoadMs: report.cachedLoadMs == null ? null : +report.cachedLoadMs.toFixed(1),
    cachedDecodeMs: report.cachedDecodeMs == null ? null : +report.cachedDecodeMs.toFixed(1),
    warmupMs: +report.warmupMs.toFixed(1),
    warnings: report.warnings,
    clipCount: clips.length,
    runs,
    warmups,
    wallMs: wall,
    wallCi95Ms: bootstrapMedianCi(results.map((row) => row.wallMs)).map((value) => +value.toFixed(3)),
    profileTotalMs: profileTotal,
    stages,
    counters,
    notes,
    cachedProfile: report.cachedProfile,
    clips: byClip,
    results: results.map(({ profile, ...row }) => ({
      ...row,
      profile: profile ? {
        totalMs: profile.totalMs,
        stages: profile.stages,
        counters: profile.counters,
        notes: profile.notes,
      } : null,
    })),
  };
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({
    model: summary.model,
    variant: summary.variant,
    device: summary.device,
    env: summary.env,
    cacheBefore: summary.cacheBefore,
    loadMs: summary.loadMs,
    cachedLoadMs: summary.cachedLoadMs,
    cachedDecodeMs: summary.cachedDecodeMs,
    wallMs: summary.wallMs,
    profileTotalMs: summary.profileTotalMs,
    stages: summary.stages,
    counters: summary.counters,
    notes: summary.notes,
    clips: summary.clips,
  }, null, 2));
  if (tracePath) console.error(`Trace written to ${tracePath}`);
  console.error(`Wrote ${outputPath}`);
} finally {
  await browser.close();
  if (cleanupProfile) {
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
