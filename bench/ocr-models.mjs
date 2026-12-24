// Compares PP-OCRv6 tiny and small on the real document crops used by the
// PaddleOCR-VL benchmark. Requires temp/ocr-real fixtures (see
// bench/paddle-real.mjs) and a running Vite dev server. Run:
//   bun bench/ocr-models.mjs
import { chromium } from 'playwright';
import { realDocuments } from './paddle-real.mjs';
import { metrics } from './paddle-metrics.mjs';

const samples = await realDocuments();
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH,
  channel: process.env.BROWSER_PATH ? undefined : (process.env.BENCH_CHANNEL ?? 'msedge'),
});
try {
  const page = await browser.newPage();
  const base = process.env.SMOKE_URL || 'http://127.0.0.1:5174/';
  await page.goto(base);
  const models = await page.evaluate(async (samples) => {
    const ocr = await import('/src/ocr/ocr.ts');
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const images = [];
    for (const sample of samples) {
      const blob = await (await fetch(sample.url)).blob();
      const bitmap = await createImageBitmap(blob);
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
      images.push({ data: new Uint8ClampedArray(pixels.data), width: canvas.width, height: canvas.height, channels: 4 });
    }
    const results = {};
    for (const model of ['tiny', 'small']) {
      const loadStart = performance.now();
      await ocr.loadOcr(model);
      const loadMs = performance.now() - loadStart;
      await ocr.runOcr(images[0], { model });
      const rows = [];
      for (let i = 0; i < samples.length; i += 1) {
        const started = performance.now();
        const lines = await ocr.runOcr(images[i], { model });
        const ms = performance.now() - started;
        rows.push({
          language: samples[i].language,
          kind: samples[i].kind,
          key: samples[i].key,
          expected: samples[i].expected,
          text: lines.map((line) => line.text).join(' '),
          ms,
        });
      }
      results[model] = { loadMs, rows };
    }
    return results;
  }, samples);
  const report = {};
  for (const [model, result] of Object.entries(models)) {
    const isReceipt = (row) => /^pt\d+$/.test(row.key);
    const groups = {
      all: metrics(result.rows),
      en: metrics(result.rows.filter((row) => row.language === 'en')),
      pt: metrics(result.rows.filter((row) => row.language === 'pt-BR')),
      invoices: metrics(result.rows.filter((row) => row.kind === 'invoice')),
      receipts: metrics(result.rows.filter(isReceipt)),
      receiptsInvoices: metrics(result.rows.filter((row) => row.kind === 'invoice' || isReceipt(row))),
    };
    report[model] = { loadMs: Math.round(result.loadMs), ...groups };
    console.log(model, JSON.stringify({ loadMs: report[model].loadMs, ...groups }));
  }
  await Bun.write('bench/results/pp-ocrv6-models.json', JSON.stringify(report, null, 2) + '\n');
} finally {
  await browser.close();
}
