/**
 * Direct Vision Studio profiler with stage timings and output fingerprints.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   bun bench/profile-vision.mjs --tasks background-removal,object-detection --runs 2
 *   bun bench/profile-vision.mjs --task ocr --model PaddlePaddle/PP-OCRv6_small_det_onnx
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { BENCH_SCHEMA, bootstrapMedianCi, hostInfo } from './lib/bench.mjs';
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const tasks = opt('tasks', opt('task', 'background-removal,object-detection,ocr'))
  .split(',').map((value) => value.trim()).filter(Boolean);
const requestedModel = opt('model', '');
const requestedPrecision = opt('precision', '');
const device = opt('device', 'webgpu');
if (!['webgpu', 'wasm'].includes(device)) throw new Error('Device must be webgpu or wasm.');
const runs = Math.max(1, Number(opt('runs', '2')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const channel = process.env.BENCH_CHANNEL ?? 'msedge';
const profileDir = resolve(opt('profile-dir', 'temp/perf/vision-profile'));
const imagePath = resolve(opt('image', existsSync('public/home-directory.jpg') ? 'public/home-directory.jpg' : 'temp/perf/fixtures/image-1mp.jpg'));
const output = resolve(opt('output', `temp/perf/results/profile-vision-${device}.json`));
const tracePath = opt('trace', '') ? resolve(opt('trace', '')) : '';
if (!existsSync(imagePath)) throw new Error(`Missing image: ${imagePath}`);
const imageBase64 = readFileSync(imagePath).toString('base64');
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
  const report = await page.evaluate(async ({ tasks, requestedModel, requestedPrecision, device, runs, warmups, imageBase64 }) => {
    const { getVisionTask } = await import('/src/vision/vision.ts');
    const { runOnce, preloadVisionModel, decodeVisionImage } = await import('/src/vision/vision-run.ts');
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
    const gpuStats = { submissions: 0, buffersCreated: 0, liveBuffers: 0, liveBytes: 0, totalBytes: 0 };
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
    const sha256 = async (bytes) => [...new Uint8Array(
      await crypto.subtle.digest('SHA-256', bytes),
    )].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
    const summarizeImage = async (image) => {
      const data = image.data;
      let sum = 0;
      let min = Infinity;
      let max = -Infinity;
      for (let index = 0; index < data.length; index += 1) {
        const value = data[index];
        sum += value;
        if (value < min) min = value;
        if (value > max) max = value;
      }
      const result = {
        width: image.width,
        height: image.height,
        channels: image.channels,
        mean: +(sum / data.length).toFixed(4),
        min,
        max,
        digest: await sha256(data),
      };
      if (image.channels === 4) {
        let alpha = 0;
        let opaque = 0;
        for (let index = 3; index < data.length; index += 4) {
          alpha += data[index];
          if (data[index] > 127) opaque += 1;
        }
        const samples = data.length / 4;
        result.alphaMean = +(alpha / samples).toFixed(4);
        result.opaqueFraction = +(opaque / samples).toFixed(4);
      }
      return result;
    };
    const summarizeResult = async (task, result) => {
      if (result.kind === 'image' || result.kind === 'depth') {
        return { kind: result.kind, label: result.label, image: await summarizeImage(result.image) };
      }
      if (result.kind === 'boxes') {
        return {
          kind: result.kind,
          count: result.items.length,
          items: result.items.slice(0, 12).map((item) => ({
            label: item.label,
            score: +item.score.toFixed(4),
            xmin: +item.xmin.toFixed(4), ymin: +item.ymin.toFixed(4),
            xmax: +item.xmax.toFixed(4), ymax: +item.ymax.toFixed(4),
          })),
          digest: await sha256(new TextEncoder().encode(JSON.stringify(result.items.map((item) => [item.label, +item.score.toFixed(3)])))),
        };
      }
      if (result.kind === 'mask') {
        const items = [];
        for (const item of result.items.slice(0, 8)) {
          items.push({
            label: item.label,
            score: item.score == null ? null : +item.score.toFixed(4),
            mask: await summarizeImage(item.mask),
          });
        }
        return { kind: result.kind, count: result.items.length, items };
      }
      if (result.kind === 'labels') {
        return { kind: result.kind, items: result.items.slice(0, 5).map((item) => ({ label: item.label, score: +item.score.toFixed(4) })) };
      }
      if (result.kind === 'ocr') {
        const text = result.lines.map((line) => line.text).join(' ');
        return {
          kind: result.kind,
          lines: result.lines.length,
          text,
          digest: await sha256(new TextEncoder().encode(text)),
        };
      }
      if (result.kind === 'text') return { kind: result.kind, text: result.text };
      if (result.kind === 'select') {
        return {
          kind: result.kind,
          score: +result.score.toFixed(4),
          width: result.width,
          height: result.height,
          areaFraction: +(result.mask.reduce((sum, value) => sum + (value ? 1 : 0), 0) / result.mask.length).toFixed(4),
          digest: await sha256(result.mask),
        };
      }
      if (result.kind === 'scene') {
        const text = JSON.stringify(result.scene);
        return {
          kind: result.kind,
          objects: result.scene.objects?.length ?? 0,
          summary: result.scene.summary ?? '',
          digest: await sha256(new TextEncoder().encode(text)),
        };
      }
      return { kind: result.kind ?? task };
    };

    const imageBlob = new Blob([Uint8Array.fromBase64(imageBase64)], { type: 'image/jpeg' });
    const decodeStart = performance.now();
    const image = await decodeVisionImage(imageBlob);
    const imageDecodeMs = +(performance.now() - decodeStart).toFixed(2);
    const rows = [];
    for (const task of tasks) {
      const definition = getVisionTask(task);
      const model = requestedModel || definition.defaultModel;
      const option = definition.models.find((entry) => entry.id === model);
      const precision = requestedPrecision || option?.defaultPrecision || 'fp32';
      const selection = { task, model, device, precision };
      const loadStart = performance.now();
      await preloadVisionModel(selection);
      const loadMs = +(performance.now() - loadStart).toFixed(1);
      for (let index = 0; index < warmups; index += 1) {
        await runOnce({ ...selection, image });
      }
      const measured = [];
      for (let run = 0; run < runs; run += 1) {
        const profile = { detail: {}, ...(task === 'ocr' ? { ocr: {} } : {}) };
        const gpuBefore = { ...gpuStats };
        const started = performance.now();
        const result = await runOnce({ ...selection, image, profile });
        const wallMs = +(performance.now() - started).toFixed(1);
        const quality = await summarizeResult(task, result);
        measured.push({
          run,
          wallMs,
          profile: {
            totalMs: +profile.totalMs.toFixed(1),
            loadMs: +profile.loadMs.toFixed(1),
            inferMs: +profile.inferMs.toFixed(1),
            requestedDevice: profile.requestedDevice,
            device: profile.device,
            precision: profile.precision,
            pipeline: profile.pipeline,
            fallback: Boolean(profile.fallback),
            detail: Object.fromEntries(Object.entries(profile.detail).map(([key, value]) => [key, +value.toFixed(1)])),
            ocr: profile.ocr ? {
              preprocessMs: +profile.ocr.preprocessMs.toFixed(1),
              detectMs: +profile.ocr.detectMs.toFixed(1),
              postprocessMs: +profile.ocr.postprocessMs.toFixed(1),
              cropMs: +profile.ocr.cropMs.toFixed(1),
              recognizeMs: +profile.ocr.recognizeMs.toFixed(1),
              ctcMs: +profile.ocr.ctcMs.toFixed(1),
              totalMs: +profile.ocr.totalMs.toFixed(1),
            } : null,
          },
          heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
          gpu: {
            submissions: gpuStats.submissions - gpuBefore.submissions,
            buffersCreated: gpuStats.buffersCreated - gpuBefore.buffersCreated,
            liveBuffers: gpuStats.liveBuffers,
            liveBytes: gpuStats.liveBytes,
            totalBytes: gpuStats.totalBytes - gpuBefore.totalBytes,
          },
          quality,
        });
      }
      rows.push({ task, model, precision, device, loadMs, runs: measured });
    }
    return { env, image: imagePathInfo(), imageDecodeMs, rows };
    function imagePathInfo() {
      return { width: image.width, height: image.height, channels: image.channels };
    }
  }, { tasks, requestedModel, requestedPrecision, device, runs, warmups, imageBase64 });

  if (tracePath) {
    await cdp.send('Tracing.end');
    const events = await traceDone;
    mkdirSync(dirname(tracePath), { recursive: true });
    writeFileSync(tracePath, JSON.stringify({ traceEvents: events }));
  }
  const stats = (values, places = 2) => {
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
  const taskRows = report.rows.map((entry) => {
    const runsData = entry.runs;
    const stageNames = new Set(['totalMs', 'loadMs', 'inferMs']);
    for (const run of runsData) {
      for (const name of Object.keys(run.profile.detail)) stageNames.add(`detail.${name}`);
      if (run.profile.ocr) for (const name of Object.keys(run.profile.ocr)) stageNames.add(`ocr.${name}`);
    }
    const stages = {};
    for (const name of stageNames) {
      const values = runsData.map((run) => {
        if (name.startsWith('detail.')) return run.profile.detail[name.slice(7)] ?? 0;
        if (name.startsWith('ocr.')) return run.profile.ocr?.[name.slice(4)] ?? 0;
        return run.profile[name];
      });
      stages[name] = stats(values, 1);
    }
    return {
      task: entry.task,
      model: entry.model,
      precision: runsData[0]?.profile?.precision ?? entry.precision,
      device: runsData[0]?.profile?.device ?? entry.device,
      requestedDevice: runsData[0]?.profile?.requestedDevice ?? entry.device,
      pipeline: runsData[0]?.profile?.pipeline ?? entry.task,
      fallback: Boolean(runsData[0]?.profile?.fallback),
      loadMs: entry.loadMs,
      wallMs: stats(runsData.map((run) => run.wallMs), 1),
      wallCi95Ms: bootstrapMedianCi(runsData.map((run) => run.wallMs)).map((value) => +value.toFixed(1)),
      heapMB: stats(runsData.map((run) => run.heapMB).filter((value) => value != null), 1),
      gpu: {
        submissions: stats(runsData.map((run) => run.gpu.submissions), 1),
        buffersCreated: stats(runsData.map((run) => run.gpu.buffersCreated), 1),
        liveBuffers: stats(runsData.map((run) => run.gpu.liveBuffers), 0),
        liveBytes: stats(runsData.map((run) => run.gpu.liveBytes), 0),
        bytesAllocated: stats(runsData.map((run) => run.gpu.totalBytes), 0),
      },
      stages,
      histograms: { wallMs: histogram(runsData.map((run) => run.wallMs)) },
      quality: runsData[0]?.quality ?? null,
      runs: runsData,
    };
  });
  const summary = {
    schema: BENCH_SCHEMA,
    host: hostInfo(),
    benchmark: 'profile-vision',
    env: report.env,
    imagePath: imagePath,
    image: report.image,
    imageDecodeMs: report.imageDecodeMs,
    runs,
    warmups,
    tasks: taskRows,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({
    env: summary.env,
    image: summary.image,
    imageDecodeMs: summary.imageDecodeMs,
    tasks: taskRows.map((task) => ({
      task: task.task,
      model: task.model,
      precision: task.precision,
      device: task.device,
      pipeline: task.pipeline,
      fallback: task.fallback,
      loadMs: task.loadMs,
      wallMs: task.wallMs,
      stages: task.stages,
      quality: task.quality,
    })),
  }, null, 2));
  if (tracePath) console.error(`Trace written to ${tracePath}`);
  console.error(`Wrote ${output}`);
} finally {
  await browser.close();
}
