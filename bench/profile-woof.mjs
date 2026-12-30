/**
 * Direct Underdog Woof stage profiler and transformer batch sweep.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   bun bench/profile-woof.mjs --batch 32 --runs 3
 *   bun bench/profile-woof.mjs --sweep 24,32,40 --runs 2
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { BENCH_SCHEMA, bootstrapMedianCi, histogram, hostInfo, stats, withHost } from './lib/bench.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const sweep = opt('sweep', '');
const batches = sweep
  ? sweep.split(',').map(Number).filter((value) => Number.isInteger(value) && value > 0)
  : [Math.max(1, Number(opt('batch', '32')))];
if (!batches.length) throw new Error('No valid batch sizes.');
const runs = Math.max(1, Number(opt('runs', '2')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const text = opt('text', 'The morning train leaves after breakfast and arrives just before noon.');
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const channel = process.env.BENCH_CHANNEL ?? 'msedge';
const profileDir = resolve(opt('profile-dir', 'temp/perf/woof-profile'));
const output = resolve(opt('output', `temp/perf/results/profile-woof${sweep ? '-sweep' : ''}.json`));
mkdirSync(profileDir, { recursive: true });
const localWeights = resolve('temp/perf/models/woof_int8.npz');

const browser = await chromium.launchPersistentContext(profileDir, {
  channel,
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
});
try {
  const page = browser.pages()[0] ?? await browser.newPage();
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message.slice(0, 300)));
  if (existsSync(localWeights)) {
    const bytes = readFileSync(localWeights);
    await page.route('https://huggingface.co/ConwayResearch/Underdog-Woof/**/woof_int8.npz*', (route) => route.fulfill({
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(bytes.length),
        'access-control-allow-origin': '*',
      },
      body: bytes,
    }));
  }
  await page.goto(`${base}/?ui=en`, { waitUntil: 'load' });
  const report = await page.evaluate(async ({ batches, runs, warmups, text }) => {
    const { WoofEngine, TorchRandn, WEIGHTS_URL } = await import('/src/tts/woof.ts');
    const { transformer } = await import('/src/tts/woof-transformer.ts');
    const { WoofGpuDecoder } = await import('/src/tts/woof-webgpu.ts');
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    const env = {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemoryGb: navigator.deviceMemory ?? null,
      gpuAdapter: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture } : null,
    };
    const gpuStats = { submissions: 0 };
    try {
      const submit = GPUQueue.prototype.submit;
      GPUQueue.prototype.submit = function (...args) {
        gpuStats.submissions += 1;
        return submit.apply(this, args);
      };
    } catch (error) {
      console.warn('GPU counters unavailable', error);
    }
    const weights = await (await fetch(WEIGHTS_URL)).arrayBuffer();
    const engine = WoofEngine.load(weights);
    const gpu = await WoofGpuDecoder.create(engine.dec);
    const results = [];
    for (const batch of batches) {
      const createStart = performance.now();
      const generate = await transformer(gpu.device, engine, batch);
      const createMs = +(performance.now() - createStart).toFixed(1);
      const rows = [];
      for (let index = 0; index < warmups + runs; index += 1) {
        const rng = new TorchRandn();
        rng.seed(0);
        const beforeSubmissions = gpuStats.submissions;
        const stepStart = performance.now();
        const { hidden, frames } = await generate(text, 'juno', rng);
        const stepMs = +(performance.now() - stepStart).toFixed(1);
        const decodeStart = performance.now();
        const samples = await gpu.decode(hidden, frames);
        const decodeMs = +(performance.now() - decodeStart).toFixed(1);
        let sum = 0;
        let finite = true;
        for (let i = 0; i < samples.length; i += 1) {
          sum += samples[i] * samples[i];
          if (!Number.isFinite(samples[i])) finite = false;
        }
        const digest = await crypto.subtle.digest('SHA-256', samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength));
        const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
        if (index >= warmups) {
          rows.push({
            stepMs,
            decodeMs,
            wallMs: +(stepMs + decodeMs).toFixed(1),
            frames,
            samples: samples.length,
            rms: +(Math.sqrt(sum / Math.max(1, samples.length))).toFixed(5),
            finite,
            hash,
            submissions: gpuStats.submissions - beforeSubmissions,
            heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
          });
        }
      }
      results.push({ batch, createMs, rows });
    }
    return { env, results };
  }, { batches, runs, warmups, text });
  const summaries = report.results.map((entry) => {
    const wall = stats(entry.rows.map((row) => row.wallMs), 1);
    const step = stats(entry.rows.map((row) => row.stepMs), 1);
    const decode = stats(entry.rows.map((row) => row.decodeMs), 1);
    return {
      batch: entry.batch,
      createMs: entry.createMs,
      wallMs: wall,
      wallCi95Ms: bootstrapMedianCi(entry.rows.map((row) => row.wallMs)).map((value) => +value.toFixed(1)),
      stepMs: step,
      decodeMs: decode,
      submissions: stats(entry.rows.map((row) => row.submissions), 1),
      quality: {
        frames: entry.rows[0]?.frames,
        samples: entry.rows[0]?.samples,
        rms: entry.rows[0]?.rms,
        finite: entry.rows.every((row) => row.finite),
        hash: entry.rows[0]?.hash,
        hashStable: new Set(entry.rows.map((row) => row.hash)).size <= 1,
      },
      histograms: { wallMs: histogram(entry.rows.map((row) => row.wallMs)) },
      runs: entry.rows,
    };
  });
  const summary = {
    schema: BENCH_SCHEMA,
    benchmark: 'profile-woof',
    host: hostInfo(),
    env: withHost(report.env),
    text,
    runs,
    warmups,
    batches: summaries,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summaries.map((entry) => ({
    batch: entry.batch,
    wallMs: entry.wallMs,
    stepMs: entry.stepMs,
    decodeMs: entry.decodeMs,
    quality: entry.quality,
  })), null, 2));
  console.error(`Wrote ${output}`);
} finally {
  await browser.close();
}
