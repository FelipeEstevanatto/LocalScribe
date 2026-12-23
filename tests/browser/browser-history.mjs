/** Run with bun tests/browser/browser-history.mjs against the dev server. */
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  const url = new URL('history/', process.env.SMOKE_URL || 'http://localhost:5174/').href;
  await page.addInitScript(() => {
    // Stub just the neural inference so a rerun does not download model weights.
    const post = Worker.prototype.postMessage;
    window.requests = [];
    Worker.prototype.postMessage = function (data, ...args) {
      if (data?.type === 'load' && data.options?.modelId) {
        window.asr = data.options;
        this.dispatchEvent(new MessageEvent('message', { data: { type: 'loaded', backend: 'wasm' } }));
        return;
      }
      if (data?.type === 'transcribe' && data.samples) {
        this.dispatchEvent(new MessageEvent('message', { data: {
          type: 'result', id: data.id, result: { text: 'Fresh result', tokenCount: 2, frames: 12 },
        } }));
        return;
      }
      if (data?.task !== 'stems') return post.call(this, data, ...args);
      window.requests.push([data.variant, data.passes]);
      this.dispatchEvent(new MessageEvent('message', { data: {
        type: 'stems', stems: [{ name: 'vocals', blob: data.blob }],
      } }));
    };
  });
  await page.goto(url);
  await page.waitForSelector('.history-empty');
  await page.evaluate(async () => {
    const request = indexedDB.open('localscribe-history', 2);
    request.onupgradeneeded = () => request.result.createObjectStore('entries', { keyPath: 'id' }).createIndex('createdAt', 'createdAt');
    await new Promise((resolve, reject) => {
      request.onerror = reject;
      request.onsuccess = () => {
        const tx = request.result.transaction('entries', 'readwrite');
        tx.objectStore('entries').put({
          id: 'old', createdAt: Date.now() - 86400000, fileName: 'Team meeting.wav', modelId: 'whisper-tiny-en',
          variantId: 'fp32', modelName: 'Whisper Tiny', backend: 'wasm', text: 'A unique phrase', duration: 15, segments: [],
        });
        tx.oncomplete = () => { request.result.close(); resolve(); };
      };
    });
  });
  await page.check('#history-enabled');
  await page.waitForSelector('[data-history-id="old"]');
  const nav = view => page.click('#sidebar [data-view-link="' + view + '"]');
  await nav('converter');
  const png = await page.screenshot({ clip: { x: 0, y: 0, width: 32, height: 32 } });
  const file = { name: 'Cover art.png', mimeType: 'image/png', buffer: png };
  await page.setInputFiles('#converter-file-input', file);
  await page.click('#converter-convert-all');
  await nav('history');
  await page.waitForSelector('.history-row[data-kind="converter"]');
  await page.reload();
  const row = page.locator('.history-row[data-kind="converter"]').first();
  await row.locator('summary').click();
  expect(await row.innerText()).toContain('WEBP');
  const picker = page.waitForEvent('filechooser');
  await row.locator('[data-repeat]').click();
  await (await picker).setFiles({ ...file, name: 'New cover.png' });
  await page.waitForSelector('#view-converter:visible');
  await nav('history');
  await page.waitForSelector('.history-row[data-kind="converter"]:nth-of-type(2)');
  await page.fill('#history-search', 'unique whisper');
  expect(await page.locator('.history-row').count()).toBe(1);
  await page.fill('#history-search', '');
  await page.selectOption('#history-period', '1');
  expect(await page.locator('.history-row').count()).toBe(2);
  await page.selectOption('#history-period', '0');
  await page.selectOption('#history-tool', 'transcribe');
  expect(await page.locator('.history-row').count()).toBe(1);
  await page.selectOption('#history-tool', '');
  if (process.env.JOB_SHOT) await page.screenshot({ path: 'temp/ui-history.png' });
  await page.setViewportSize({ width: 375, height: 780 });
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  await page.click('[data-history-id="old"]');
  await page.waitForSelector('#view-transcribe:visible');
  await page.setViewportSize({ width: 1280, height: 800 });
  const audio = { name: 'Song.wav', mimeType: 'audio/wav', buffer: Buffer.from(await Bun.file('public/samples/jfk.wav').arrayBuffer()) };
  await nav('history');
  const speech = page.waitForEvent('filechooser');
  await page.click('[data-repeat="old"]');
  await (await speech).setFiles(audio);
  await page.waitForFunction(() => document.querySelector('#transcript').value.includes('Fresh result'));
  expect(await page.evaluate(() => window.asr)).toMatchObject({ modelId: 'whisper-tiny-en', variantId: 'fp32' });
  await nav('audio');
  await page.setInputFiles('#studio-input', audio);
  await page.click('[data-studio-tab="remover"]');
  await page.click('[data-stem-mode="stems6"]');
  await page.selectOption('#studio-passes', '3');
  await page.click('#studio-separate');
  await nav('history');
  await page.waitForSelector('.history-row[data-kind="audio"]');
  const original = await page.evaluate(() => window.requests[0]);
  await page.reload();
  const again = page.waitForEvent('filechooser');
  await page.click('.history-row[data-kind="audio"] [data-repeat]');
  await (await again).setFiles(audio);
  await page.waitForFunction(() => window.requests.length === 1);
  expect(await page.evaluate(() => window.requests[0])).toEqual(original);
  await nav('history');
  await page.waitForFunction(() => document.querySelectorAll('.history-row[data-kind="audio"]').length === 2);
  page.once('dialog', dialog => dialog.accept());
  await page.uncheck('#history-enabled');
  await page.waitForSelector('.history-empty');
  await page.check('#history-enabled');
  await page.waitForSelector('.history-empty');
  expect(await page.locator('.history-row').count()).toBe(0);
  expect(errors).toEqual([]);
  console.log('History migration, filters, mobile width, transcript reopening, conversion, ASR and stem reruns, and deletion passed.');
} finally {
  await browser.close();
}
