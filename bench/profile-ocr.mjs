/**
 * Direct PP-OCR profiler with stage timings and quality metrics.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   bun bench/profile-ocr.mjs --model tiny --runs 3
 *   bun bench/profile-ocr.mjs --model small --randomize 7 --trace temp/ocr-trace.json
 *
 * Uses the real document crops from bench/paddle-real.mjs by default. Pass
 * --source synthetic for generated text images that need no downloads.
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import sharp from 'sharp';
import { realDocuments } from './paddle-real.mjs';
import { metrics } from './paddle-metrics.mjs';

import { BENCH_SCHEMA, bootstrapMedianCi, hostInfo } from './lib/bench.mjs';
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const model = opt('model', 'small');
if (!['tiny', 'small'].includes(model)) throw new Error('Model must be tiny or small.');
const source = opt('source', 'real');
if (!['real', 'synthetic'].includes(source)) throw new Error('Source must be real or synthetic.');
const runs = Math.max(1, Number(opt('runs', '2')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const limit = Math.max(0, Number(opt('limit', '0')));
const randomizeArg = opt('randomize', '');
const randomizeSeed = randomizeArg === '' ? null : Number(randomizeArg);
if (randomizeSeed !== null && !Number.isFinite(randomizeSeed)) throw new Error('Randomize seed must be a number.');
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const channel = process.env.BENCH_CHANNEL ?? 'msedge';
const profileDir = resolve(opt('profile-dir', 'temp/perf/ocr-profile'));
const output = resolve(opt('output', `temp/perf/results/profile-ocr-${model}-${source}.json`));
const tracePath = opt('trace', '') ? resolve(opt('trace', '')) : '';
mkdirSync(profileDir, { recursive: true });

function makeSynthetic() {
  const documents = [
    {
      id: 'synthetic-invoice',
      language: 'en',
      kind: 'invoice',
      expected: 'INVOICE NO. 2516 DATE 01/10/2025 TOTAL 600.00 BALANCE DUE 0.00',
      lines: ['INVOICE NO. 2516   DATE 01/10/2025', 'TOTAL 600.00', 'BALANCE DUE 0.00'],
    },
    {
      id: 'synthetic-receipt',
      language: 'pt-BR',
      kind: 'receipt',
      expected: 'VALOR TOTAL R$ 32,90  QTD. TOTAL DE ITENS 003',
      lines: ['VALOR TOTAL R$ 32,90', 'QTD. TOTAL DE ITENS 003'],
    },
  ];
  return Promise.all(documents.map(async (doc) => {
    const width = 900;
    const height = 80 + doc.lines.length * 58;
    const text = doc.lines.map((line, index) =>
      `<text x="36" y="${72 + index * 58}" font-family="Arial, sans-serif" font-size="34" fill="#111">${line.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</text>`).join('');
    const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="white"/>${text}</svg>`;
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    return {
      id: doc.id,
      language: doc.language,
      kind: doc.kind,
      key: doc.id,
      expected: doc.expected,
      url: 'data:image/png;base64,' + png.toString('base64'),
    };
  }));
}

const samples = (source === 'real' ? await realDocuments() : await makeSynthetic()).map((sample, index) => ({
  ...sample,
  id: `${sample.key}-${index}`,
}));
if (limit > 0) samples.splice(limit);
if (randomizeSeed !== null) {
  let state = randomizeSeed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let index = samples.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [samples[index], samples[swap]] = [samples[swap], samples[index]];
  }
}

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
  const report = await page.evaluate(async ({ samples, model, runs, warmups }) => {
    const ocr = await import('/src/ocr/ocr.ts');
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    const env = {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: navigator.hardwareConcurrency,
      gpuAdapter: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture } : null,
    };
    const loadStart = performance.now();
    await ocr.loadOcr(model);
    const loadMs = performance.now() - loadStart;

    const images = [];
    for (const sample of samples) {
      const decodeStart = performance.now();
      const blob = await (await fetch(sample.url)).blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
      images.push({
        sample,
        image: { data: new Uint8ClampedArray(pixels.data), width: canvas.width, height: canvas.height, channels: 4 },
        decodeMs: performance.now() - decodeStart,
      });
    }

    const runOne = async (entry, profile) => {
      const started = performance.now();
      const lines = await ocr.runOcr(entry.image, { model, profile });
      const wallMs = performance.now() - started;
      return {
        wallMs: +wallMs.toFixed(1),
        lines: lines.length,
        text: lines.map((line) => line.text).join(' '),
        profile,
        heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
      };
    };
    for (let index = 0; index < warmups; index += 1) {
      for (const entry of images) await runOne(entry, {});
    }
    const rows = [];
    for (let run = 0; run < runs; run += 1) {
      for (const entry of images) {
        const profile = {};
        const result = await runOne(entry, profile);
        rows.push({
          id: entry.sample.id,
          expected: entry.sample.expected,
          language: entry.sample.language,
          kind: entry.sample.kind,
          run,
          imageDecodeMs: +entry.decodeMs.toFixed(1),
          ...result,
        });
      }
    }
    return { env, loadMs: +loadMs.toFixed(1), images: images.length, rows };
  }, { samples, model, runs, warmups });

  if (tracePath) {
    await cdp.send('Tracing.end');
    const events = await traceDone;
    mkdirSync(dirname(tracePath), { recursive: true });
    writeFileSync(tracePath, JSON.stringify({ traceEvents: events }));
  }

  const stats = (values) => {
    if (!values.length) return { n: 0, median: 0, p90: 0, mean: 0, min: 0, max: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return {
      n: values.length,
      median: +((sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2).toFixed(2),
      p90: +sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.9) - 1))].toFixed(2),
      mean: +mean.toFixed(2),
      min: +sorted[0].toFixed(2),
      max: +sorted.at(-1).toFixed(2),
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
  const rows = report.rows;
  const stageNames = ['preprocessMs', 'detectMs', 'postprocessMs', 'cropMs', 'recognizeMs', 'ctcMs'];
  const stages = Object.fromEntries(stageNames.map((name) => [
    name,
    stats(rows.map((row) => row.profile?.[name] ?? 0)),
  ]));
  const firstRuns = rows.filter((row) => row.run === 0);
  const qualityRows = firstRuns.map((row) => ({
    expected: row.expected,
    text: row.text,
    ms: row.wallMs,
    truncated: false,
  }));
  const quality = metrics(qualityRows);
  const byLanguage = {};
  for (const language of [...new Set(rows.map((row) => row.language))]) {
    byLanguage[language] = metrics(qualityRows.filter((_, index) => rows[index].language === language));
  }
  const wall = stats(rows.map((row) => row.wallMs));
  const summary = {
    schema: BENCH_SCHEMA,
    host: hostInfo(),
    benchmark: 'profile-ocr',
    model,
    source,
    env: report.env,
    loadMs: report.loadMs,
    images: report.images,
    runs,
    warmups,
    randomized: randomizeSeed,
    wallMs: wall,
    wallCi95Ms: bootstrapMedianCi(rows.map((row) => row.wallMs)).map((value) => +value.toFixed(2)),
    imageDecodeMs: stats(rows.map((row) => row.imageDecodeMs)),
    stages,
    quality: {
      cer: +quality.cer.toFixed(3),
      exact: quality.exact,
      edits: quality.edits,
      chars: quality.chars,
      numbers: quality.numbers,
      correct: quality.correct,
      byLanguage,
    },
    heapMB: stats(rows.map((row) => row.heapMB).filter((value) => value != null)),
    histograms: {
      wallMs: histogram(rows.map((row) => row.wallMs)),
      detectMs: histogram(rows.map((row) => row.profile?.detectMs ?? 0)),
      recognizeMs: histogram(rows.map((row) => row.profile?.recognizeMs ?? 0)),
    },
    rows,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({
    model,
    source,
    images: summary.images,
    wallMs: summary.wallMs,
    stages: summary.stages,
    quality: summary.quality,
  }, null, 2));
  if (tracePath) console.error(`Trace written to ${tracePath}`);
  console.error(`Wrote ${output}`);
} finally {
  await browser.close();
}
