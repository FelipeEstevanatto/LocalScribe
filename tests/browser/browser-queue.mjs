// Run against Vite with bun tests/browser/browser-queue.mjs. Only recognition is stubbed.
import { chromium } from 'playwright';
import { expect } from 'bun:test';
import { readZip } from '../../src/app/zip.ts';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    window.alerts = [];
    window.Notification = class {
      static permission = 'granted';
      constructor(title) { window.alerts.push(title); }
    };
    Object.defineProperty(document, 'hidden', { value: true });
  });
  await page.goto(new URL('transcribe/', process.env.SMOKE_URL || 'http://127.0.0.1:5173/').href);
  await page.waitForSelector('#queue-add');
  await page.evaluate(async () => {
    const { state, runtime } = await import('/src/main.ts');
    const picker = await import('/src/app/model-picker.ts');
    await runtime.webgpuReady;
    picker.currentModel().chunkSeconds = 5;
    let call = 0;
    state.engine = {
      backend: 'wasm', modelId: picker.currentModel().id, variantId: picker.currentVariant().id,
      clean: picker.currentClean(), language: state.language,
      useWebGPU: state.webgpu.supported && !picker.modelRunsOnCpu(),
      batchDecoding: picker.currentBatchSize() > 1,
      async transcribe() {
        if (call === 0) await new Promise(resolve => setTimeout(resolve, 1300));
        if (call === 2) await new Promise(resolve => { window.resumeQueue = resolve; });
        return { text: 'Passage ' + (++call) };
      },
      async dispose() {},
    };
    document.querySelector('#queue-recovery').click();
  });
  async function addFiles(dates) {
    await page.evaluate(dates => {
      const bytes = new Uint8Array(44 + 10 * 32000);
      const view = new DataView(bytes.buffer);
      const label = (offset, text) => bytes.set(new TextEncoder().encode(text), offset);
      label(0, 'RIFF'); label(8, 'WAVEfmt '); label(36, 'data');
      for (const [offset, value] of [[4, bytes.length - 8], [16, 16], [24, 16000], [28, 32000], [40, bytes.length - 44]]) view.setUint32(offset, value, true);
      for (const [offset, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) view.setUint16(offset, value, true);
      const transfer = new DataTransfer();
      for (const lastModified of dates) transfer.items.add(new File([bytes], 'meeting.wav', { type: 'audio/wav', lastModified }));
      const input = document.querySelector('#queue-input');
      input.files = transfer.files;
      input.dispatchEvent(new Event('change'));
    }, dates);
  }
  await addFiles([1, 2]);
  expect(await page.innerText('#queue-add-count')).toBe('(2)');
  expect(await page.innerText('#queue-count')).toContain('0/2');
  await page.click('#queue-start');
  await page.click('[data-queue-view="0"]');
  expect(await page.innerText('.queue-passages')).toContain('Passage 1');
  await page.click('.queue-passages [data-segment-index="1"]');
  await page.waitForFunction(() => document.querySelector('.queue-preview audio').currentTime >= 4);
  await page.waitForFunction(() => !document.querySelector('.queue-preview audio').paused);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !!window.resumeQueue);
  expect(await page.evaluate(() => window.alerts)).toHaveLength(0);
  await page.evaluate(() => window.resumeQueue());
  await page.waitForSelector('#queue-zip:enabled');
  expect(await page.evaluate(() => window.alerts)).toHaveLength(1);
  expect(await page.innerText('#queue-count')).toContain('2/2');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#queue-zip')]);
  const entries = await readZip(Bun.file(await download.path()));
  expect(entries.map(e => e.name)).toEqual(['meeting.txt', 'meeting (2).txt']);
  expect(await entries[0].blob.text()).toContain('Passage 1');
  expect(await entries[1].blob.text()).toContain('Passage 3');
  await page.setViewportSize({ width: 375, height: 740 });
  await page.waitForFunction(() => document.querySelector('#queue-list').clientWidth > 220);
  expect(await page.locator('#queue-list').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.reload();
  await page.click('[data-queue-view="1"]');
  expect(await page.innerText('.queue-passages')).toContain('Passage 3');
  expect(await page.locator('.queue-passages button').count()).toBe(2);
  expect(await page.locator('.queue-preview audio').count()).toBe(0);
  await page.keyboard.press('Escape');
  await addFiles([2]);
  expect(await page.locator('.queue-row').count()).toBe(2);
  await page.click('[data-queue-view="1"]');
  expect(await page.locator('.queue-preview audio').count()).toBe(1);
  expect(errors).toEqual([]);
  console.log('Queue review, playback, notification, ZIP and recovery passed.');
} finally {
  await browser.close();
}
