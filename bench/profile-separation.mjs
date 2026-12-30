/**
 * Direct stem separation profiler with per-stage timings.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   bun bench/profile-separation.mjs --variant scnet --device webgpu --runs 2
 *   bun bench/profile-separation.mjs --variant mel --device webgpu --cpu-transforms --runs 2
 *
 * --cpu-transforms forces the standard ORT session with CPU STFT/iSTFT, which
 * exposes forward, inference, and inverse timings separately. The default GPU
 * transform path reports its combined GPU run time and overlap-add time.
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { MUSIC_MODEL_VARIANTS } from '../src/audio/music-model.ts';

import { BENCH_SCHEMA, bootstrapMedianCi, hostInfo } from './lib/bench.mjs';
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const variant = opt('variant', 'scnet');
if (!Object.hasOwn(MUSIC_MODEL_VARIANTS, variant)) {
  throw new Error(`Unknown separation variant: ${variant}`);
}
const requestedDevice = opt('device', 'webgpu');
if (!['webgpu', 'wasm'].includes(requestedDevice)) throw new Error('Device must be webgpu or wasm.');
if (requestedDevice === 'wasm' && variant.startsWith('sub')) throw new Error('SubRoFormer requires WebGPU.');
const webgpu = requestedDevice === 'webgpu';
const cpuTransforms = argv.includes('--cpu-transforms');
const fullStems = argv.includes('--stems');
const passes = Math.max(1, Math.round(Number(opt('passes', '1'))));
const seconds = Math.max(1, Number(opt('seconds', '6')));
const runs = Math.max(1, Number(opt('runs', '2')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const channel = process.env.BENCH_CHANNEL ?? 'msedge';
const profileDir = resolve(opt('profile-dir', 'temp/perf/separation-profile'));
const output = resolve(opt('output', `temp/perf/results/profile-separation-${variant}-${requestedDevice}${cpuTransforms ? '-cpu-fft' : ''}.json`));
const tracePath = opt('trace', '') ? resolve(opt('trace', '')) : '';
mkdirSync(profileDir, { recursive: true });

const localModels = {
  scnet: 'temp/sep/scnet.onnx',
  kim: 'temp/sep/kim.onnx',
  kara: 'temp/sep/kara.onnx',
  mel: 'temp/sep/mel.onnx',
  fp32: 'temp/sep/fp32.onnx',
  fp16: 'temp/perf/models/htdemucs_fp16weights.onnx',
  '6s-fp32': 'temp/sep/6s-fp32.onnx',
  '6s-fp16': 'temp/sep/6s-fp16.onnx',
};

const browser = await chromium.launchPersistentContext(profileDir, {
  channel,
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
  viewport: { width: 1440, height: 1000 },
});
try {
  const page = browser.pages()[0] ?? await browser.newPage();
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message.slice(0, 300)));
  const modelUrl = MUSIC_MODEL_VARIANTS[variant].url;
  const localPath = localModels[variant] ? resolve(localModels[variant]) : '';
  if (localPath && existsSync(localPath)) {
    const bytes = readFileSync(localPath);
    await page.route(modelUrl, async (route) => {
      await route.fulfill({
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.length),
          'access-control-allow-origin': '*',
          'cross-origin-resource-policy': 'cross-origin',
        },
        body: bytes,
      });
    });
  }
  if (cpuTransforms) {
    await page.route('**/src/audio/scnet-gpu.ts*', (route) =>
      route.fulfill({ contentType: 'text/javascript', body: 'export function scnetGpu(){throw Error("Benchmark CPU transforms")}' }));
    await page.route('**/src/audio/spectral-gpu.ts*', (route) =>
      route.fulfill({ contentType: 'text/javascript', body: 'export function spectralGpu(){throw Error("Benchmark CPU transforms")}' }));
  }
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
  const report = await page.evaluate(async ({ variant, webgpu, fullStems, passes, seconds, runs, warmups }) => {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    const env = {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: navigator.hardwareConcurrency,
      gpuAdapter: adapter ? {
        vendor: adapter.info.vendor,
        architecture: adapter.info.architecture,
        description: adapter.info.description,
      } : null,
    };
    const sampleRate = 44100;
    const frames = Math.round(seconds * sampleRate);
    const pcm = new Float32Array(frames * 2);
    let state = 0x12345678;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296 * 2 - 1;
    };
    for (let i = 0; i < frames; i += 1) {
      const t = i / sampleRate;
      pcm[i * 2] = 0.35 * Math.sin(2 * Math.PI * 220 * t) + 0.08 * random();
      pcm[i * 2 + 1] = 0.35 * Math.sin(2 * Math.PI * 330 * t) + 0.08 * random();
    }
    const blob = new Blob([pcm.buffer]);
    const audio = { channels: 2, sampleRate, dataOffset: 0, duration: seconds };
    const worker = new Worker('/src/audio/music-worker.ts', { type: 'module' });
    let nextId = 1;
    const runOnce = () => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error('Separation timed out')), 240_000);
      worker.onerror = (error) => { clearTimeout(timer); reject(new Error(error.message)); };
      worker.onmessage = async ({ data }) => {
        if (data.type === 'progress') return;
        clearTimeout(timer);
        if (data.type === 'error') {
          reject(new Error(data.message));
          return;
        }
        if (data.type !== 'stems') { reject(new Error('Unexpected worker response')); return; }
        const stems = [];
        const arrays = [];
        let finite = true;
        for (const stem of data.stems) {
          const bytes = await stem.blob.arrayBuffer();
          const view = new Float32Array(bytes, 44);
          arrays.push(view);
          let sum = 0;
          for (let index = 0; index < view.length; index += 1) {
            sum += view[index] * view[index];
            if (!Number.isFinite(view[index])) finite = false;
          }
          stems.push({
            name: stem.name,
            bytes: bytes.byteLength,
            samples: view.length,
            rms: +(Math.sqrt(sum / Math.max(1, view.length))).toFixed(5),
            finite,
          });
        }
        let mixMaxError = 0;
        let mixErrorSum = 0;
        let mixFrames = 0;
        if (arrays.length && arrays[0].length === pcm.length) {
          for (let index = 0; index < pcm.length; index += 1) {
            let sum = 0;
            for (const array of arrays) sum += array[index] ?? 0;
            const error = Math.abs(sum - pcm[index]);
            if (error > mixMaxError) mixMaxError = error;
            mixErrorSum += error * error;
          }
          mixFrames = pcm.length;
        }
        const quality = {
          finite,
          channels: arrays[0]?.length / 2 ?? 0,
          mixMaxError: +mixMaxError.toFixed(6),
          mixRmsError: +(Math.sqrt(mixErrorSum / Math.max(1, mixFrames))).toFixed(6),
        };
        resolve({ stems, quality, profile: data.profile });
      };
      worker.postMessage({ task: fullStems ? 'stems' : 'vocals', variant, webgpu, blob, audio, passes, id });
    });
    const rows = [];
    for (let index = 0; index < warmups + runs; index += 1) {
      const started = performance.now();
      const result = await runOnce();
      rows.push({
        kind: index < warmups ? 'warmup' : 'measured',
        run: index + 1,
        wallMs: +(performance.now() - started).toFixed(1),
        heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
        ...result,
      });
    }
    worker.terminate();
    return { env, variant, seconds, passes, fullStems, rows };
  }, { variant, webgpu, fullStems, passes, seconds, runs, warmups });
  if (tracePath) {
    await cdp.send('Tracing.end');
    const events = await traceDone;
    mkdirSync(dirname(tracePath), { recursive: true });
    writeFileSync(tracePath, JSON.stringify({ traceEvents: events }));
  }
  const stats = (values, places = 1) => {
    if (!values.length) return { n: 0, median: 0, p90: 0, mean: 0, min: 0, max: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return {
      n: values.length,
      median: +((sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2).toFixed(places),
      p90: +sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.9) - 1))].toFixed(places),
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
  const measured = report.rows.filter((row) => row.kind === 'measured');
  const wall = measured.map((row) => row.wallMs);
  const stageNames = [...new Set(measured.flatMap((row) => Object.keys(row.profile?.stages ?? {})))];
  const stages = Object.fromEntries(stageNames.map((name) => [
    name,
    stats(measured.map((row) => row.profile?.stages[name] ?? 0)),
  ]));
  const summary = {
    schema: BENCH_SCHEMA,
    host: hostInfo(),
    benchmark: 'profile-separation',
    env: report.env,
    variant,
    device: requestedDevice,
    cpuTransforms,
    fullStems,
    seconds: report.seconds,
    audioSeconds: report.seconds * report.passes,
    passes,
    runs,
    warmups,
    backend: measured[0]?.profile?.backend ?? '',
    pipeline: measured[0]?.profile?.pipeline ?? '',
    gpuTransform: measured[0]?.profile?.gpuTransform ?? false,
    fallback: measured[0]?.profile?.fallback ?? false,
    wallMs: stats(wall),
    wallCi95Ms: bootstrapMedianCi(wall).map((value) => +value.toFixed(1)),
    loadMs: stats(measured.map((row) => row.profile?.loadMs ?? 0)),
    passMs: stats(measured.flatMap((row) => row.profile?.passMs ?? [])),
    rtfx: wall.length ? +((report.seconds * report.passes * measured.length) / (wall.reduce((sum, value) => sum + value, 0) / 1000)).toFixed(2) : 0,
    heapMB: stats(measured.map((row) => row.heapMB).filter((value) => value != null)),
    stages,
    histograms: { wallMs: histogram(wall) },
    stems: measured[0]?.stems ?? [],
    quality: measured[0]?.quality ?? null,
    rows: measured,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({
    variant,
    device: requestedDevice,
    backend: summary.backend,
    pipeline: summary.pipeline,
    gpuTransform: summary.gpuTransform,
    fallback: summary.fallback,
    cpuTransforms,
    wallMs: summary.wallMs,
    loadMs: summary.loadMs,
    passMs: summary.passMs,
    stages: summary.stages,
    rtfx: summary.rtfx,
    stems: summary.stems,
    quality: summary.quality,
  }, null, 2));
  if (tracePath) console.error(`Trace written to ${tracePath}`);
  console.error(`Wrote ${output}`);
} finally {
  await browser.close();
}
