/**
 * Browser check for Peel Listen 1 through the real Transcribe view.
 * Downloads the 71 MB model on first run, transcribes the bundled JFK clip,
 * verifies punctuation and number cleanup output, and checks the second run
 * reads the model from Cache Storage without contacting Hugging Face.
 *
 * Manual check against a running dev server:
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   SMOKE_URL=http://127.0.0.1:5174/ bun tests/browser/browser-peel-listen.mjs
 */
import { chromium } from 'playwright';
import { expect } from 'bun:test';
import { resolve } from 'node:path';

const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH,
  channel: process.env.BROWSER_PATH ? undefined : (process.env.BENCH_CHANNEL ?? 'msedge'),
});
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const modelRequests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.url().startsWith('https://huggingface.co/')) modelRequests.push(request.url());
  });
  const url = new URL('transcribe/', process.env.SMOKE_URL || 'http://127.0.0.1:5174/');
  url.search = new URLSearchParams({ ui: 'en', model: 'peel-listen-1', variant: '71mb', cpu: '1' }).toString();
  await page.goto(url.href, { waitUntil: 'load' });
  await page.waitForSelector('#model-select option', { state: 'attached' });
  await page.waitForFunction(() => document.getElementById('model-select').value === 'peel-listen-1');
  expect(await page.locator('#variant-select').inputValue()).toBe('71mb');
  const variants = await page.locator('#variant-select option').evaluateAll((options) => options.map((option) => option.value));
  expect(variants).toEqual(['71mb', '46mb']);
  await page.setInputFiles('#file-input', resolve('public/samples/jfk.wav'));
  await page.waitForFunction(() => !document.getElementById('transcribe-btn').disabled, null, { timeout: 30000 });

  const run = async () => {
    await page.evaluate(() => {
      const stats = document.getElementById('run-stats');
      stats.textContent = '';
      delete stats.dataset.decodeMs;
      delete stats.dataset.audioSeconds;
    });
    await page.click('#transcribe-btn');
    await page.waitForFunction(() => {
      const error = document.getElementById('error-banner');
      if (!error.classList.contains('hidden')) return 'error';
      const stats = document.getElementById('run-stats');
      return !document.getElementById('transcribe-btn').disabled && stats.dataset.decodeMs && stats.textContent.trim();
    }, null, { timeout: 120000, polling: 50 });
    return page.evaluate(() => ({
      text: document.getElementById('transcript').value ?? '',
      stats: document.getElementById('run-stats').textContent.trim(),
      decodeMs: Number(document.getElementById('run-stats').dataset.decodeMs),
      backend: document.getElementById('backend-badge').textContent.trim(),
      error: document.getElementById('error-banner').classList.contains('hidden')
        ? null : document.getElementById('error-banner').textContent.trim(),
    }));
  };

  const first = await run();
  expect(first.error).toBeNull();
  expect(first.backend).toMatch(/wasm/i);
  expect(first.text).toBe(
    'And so, my fellow Americans, ask not what your country can do for you, ask what you can do for your country.',
  );
  expect(first.decodeMs).toBeGreaterThan(0);
  expect(modelRequests.length).toBeGreaterThan(0);

  modelRequests.length = 0;
  const second = await run();
  expect(second.error).toBeNull();
  expect(second.text).toBe(first.text);
  expect(modelRequests).toEqual([]);
  expect(errors).toEqual([]);
  console.log(JSON.stringify({ variants, first: { decodeMs: Math.round(first.decodeMs * 10) / 10, text: first.text }, cached: modelRequests.length }, null, 2));
  await context.close();
} finally {
  await browser.close();
}
