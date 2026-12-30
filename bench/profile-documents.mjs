/**
 * Direct Documents and PDF pipeline profiler.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   bun bench/profile-documents.mjs --pdf temp/perf/fixtures/docs/text-30p.pdf --pages 30 --ocr
 *
 * Stages: PDF open, metadata read and preview, per-page rasterization,
 * image-to-PDF rebuild, metadata strip, and optional OCR handoff.
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { BENCH_SCHEMA, histogram, hostInfo, stats, withHost } from './lib/bench.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const fixture = resolve(opt('pdf', 'temp/perf/fixtures/docs/text-30p.pdf'));
if (!existsSync(fixture)) throw new Error(`Missing PDF fixture: ${fixture}. Run bun bench/doc-fixtures.ts first.`);
const pages = Math.max(1, Number(opt('pages', '30')));
const runs = Math.max(1, Number(opt('runs', '2')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const ocrEnabled = argv.includes('--ocr');
const maxSide = Math.max(600, Number(opt('max-side', '1800')));
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const channel = process.env.BENCH_CHANNEL ?? 'msedge';
const profileDir = resolve(opt('profile-dir', 'temp/perf/documents-profile'));
const output = resolve(opt('output', `temp/perf/results/profile-documents-${pages}p${ocrEnabled ? '-ocr' : ''}.json`));
mkdirSync(profileDir, { recursive: true });
const pdfBytes = readFileSync(fixture);

const browser = await chromium.launchPersistentContext(profileDir, {
  channel,
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
  viewport: { width: 1440, height: 1000 },
});
try {
  const page = browser.pages()[0] ?? await browser.newPage();
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message.slice(0, 300)));
  await page.route('https://bench.local/doc.pdf', (route) => route.fulfill({
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-length': String(pdfBytes.length),
      'access-control-allow-origin': '*',
    },
    body: pdfBytes,
  }));
  await page.goto(`${base}/?ui=en`, { waitUntil: 'load' });
  const report = await page.evaluate(async ({ pages, runs, warmups, ocrEnabled, maxSide }) => {
    const pdf = await import('/src/documents/pdf-doc.ts');
    const ocr = await import('/src/ocr/ocr.ts');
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
    const bytes = new Uint8Array(await (await fetch('https://bench.local/doc.pdf')).arrayBuffer());
    const loadStart = performance.now();
    let loadMs = 0;
    if (ocrEnabled) {
      await ocr.loadOcr('small');
      loadMs = performance.now() - loadStart;
    }
    const rows = [];
    for (let index = 0; index < warmups + runs; index += 1) {
      const started = performance.now();
      const file = new File([bytes], 'document.pdf', { type: 'application/pdf' });
      const openStart = performance.now();
      const doc = await pdf.openPdf(file);
      const openMs = performance.now() - openStart;
      const pageCount = doc.numPages;
      await doc.destroy?.();
      const metadataStart = performance.now();
      const metadata = await pdf.readPdfMetadata(file, { preview: true });
      const metadataMs = performance.now() - metadataStart;
      const renderStart = performance.now();
      const pageTimes = [];
      const rendered = await pdf.renderPdfPages(file, {
        maxPages: pages,
        maxSide,
        onPageTime: (_page, ms) => pageTimes.push(ms),
      });
      const renderMs = performance.now() - renderStart;
      const rebuildStart = performance.now();
      const rebuilt = await pdf.imagesToPdf(rendered.filter((page) => page.blob.size > 0));
      const rebuildMs = performance.now() - rebuildStart;
      const stripStart = performance.now();
      const stripped = await pdf.stripPdfMetadata(file);
      const stripMs = performance.now() - stripStart;
      let ocrResult = null;
      if (ocrEnabled && rendered[0]) {
        const decodeStart = performance.now();
        const bitmap = await createImageBitmap(rendered[0].blob);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
        const image = { data: new Uint8ClampedArray(pixels.data), width: canvas.width, height: canvas.height, channels: 4 };
        const decodeMs = performance.now() - decodeStart;
        const ocrStart = performance.now();
        const ocrProfile = {};
        const lines = await ocr.runOcr(image, { model: 'small', profile: ocrProfile });
        ocrResult = {
          decodeMs: +decodeMs.toFixed(1),
          wallMs: +(performance.now() - ocrStart).toFixed(1),
          lines: lines.length,
          textLength: lines.reduce((sum, line) => sum + line.text.length, 0),
          profile: ocrProfile,
        };
      }
      const wallMs = +(performance.now() - started).toFixed(1);
      rows.push({
        kind: index < warmups ? 'warmup' : 'measured',
        run: index + 1,
        wallMs,
        openMs: +openMs.toFixed(1),
        metadataMs: +metadataMs.toFixed(1),
        renderMs: +renderMs.toFixed(1),
        rebuildMs: +rebuildMs.toFixed(1),
        stripMs: +stripMs.toFixed(1),
        ocr: ocrResult,
        pageCount,
        renderedPages: rendered.filter((page) => page.blob.size > 0).length,
        pageMs: pageTimes.map((ms) => +ms.toFixed(1)),
        previewBytes: metadata.preview?.size ?? 0,
        rebuiltBytes: rebuilt.size,
        strippedBytes: stripped.size,
        heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
      });
    }
    return { env, loadMs: +loadMs.toFixed(1), rows };
  }, { pages, runs, warmups, ocrEnabled, maxSide });
  const measured = report.rows.filter((row) => row.kind === 'measured');
  const stageStats = Object.fromEntries(['openMs', 'metadataMs', 'renderMs', 'rebuildMs', 'stripMs'].map((name) => [
    name,
    stats(measured.map((row) => row[name]), 1),
  ]));
  if (ocrEnabled) {
    stageStats.ocrDecodeMs = stats(measured.map((row) => row.ocr?.decodeMs ?? 0), 1);
    stageStats.ocrMs = stats(measured.map((row) => row.ocr?.wallMs ?? 0), 1);
    stageStats.ocrDetectMs = stats(measured.map((row) => row.ocr?.profile?.detectMs ?? 0), 1);
    stageStats.ocrRecognizeMs = stats(measured.map((row) => row.ocr?.profile?.recognizeMs ?? 0), 1);
  }
  const wall = stats(measured.map((row) => row.wallMs), 1);
  const summary = {
    schema: BENCH_SCHEMA,
    benchmark: 'profile-documents',
    fixture: fixture.replaceAll('\\', '/'),
    pages,
    runs,
    warmups,
    ocr: ocrEnabled,
    env: withHost(report.env),
    host: hostInfo(),
    loadMs: report.loadMs,
    wallMs: wall,
    wallCi95Ms: wall.medianCi95,
    stages: stageStats,
    pageMs: stats(measured.flatMap((row) => row.pageMs), 1),
    heapMB: stats(measured.map((row) => row.heapMB).filter((value) => value != null), 1),
    histograms: {
      wallMs: histogram(measured.map((row) => row.wallMs)),
      renderMs: histogram(measured.map((row) => row.renderMs)),
      pageMs: histogram(measured.flatMap((row) => row.pageMs)),
    },
    results: measured,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({
    fixture: summary.fixture,
    pages: summary.pages,
    wallMs: summary.wallMs,
    stages: summary.stages,
    pageMs: summary.pageMs,
    ocr: summary.results[0]?.ocr ?? null,
  }, null, 2));
  console.error(`Wrote ${output}`);
} finally {
  await browser.close();
}
