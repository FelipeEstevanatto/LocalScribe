/**
 * Deterministic browser checks for the Vocabulary panel, the Vision model map
 * small multiples, and the sample-DSP audio effects path (no FFmpeg worker or
 * core request). Runs without model downloads:
 *   SMOKE_URL=http://127.0.0.1:5174/ bun tests/browser/browser-features.mjs
 */
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const base = process.env.SMOKE_URL || 'http://localhost:5174/';
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__workers = [];
    window.__fetches = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        window.__workers.push(String(url));
      }
    };
    const nativeFetch = window.fetch;
    window.fetch = (input, init) => {
      window.__fetches.push(typeof input === 'string' ? input : input.url);
      return nativeFetch.call(window, input, init);
    };
  });

  // Vocabulary: preview, apply, and persistence.
  await page.goto(new URL('transcribe/', base).href);
  await page.locator('#vocabulary-panel').evaluate((node) => {
    let current = node;
    while (current) {
      if (current.tagName === 'DETAILS') current.open = true;
      current = current.parentElement?.closest('details');
    }
  });
  await page.locator('#transcript-panel').evaluate((panel) => { panel.open = true; });
  await page.fill('#vocabulary-terms', 'Kubernetes\ncooper netties = Kubernetes\nGitHub');
  await page.fill('#transcript', 'we deployed cooper netties and github with kubernets yesterday.');
  await page.evaluate(() => document.querySelector('#transcript').dispatchEvent(new Event('input', { bubbles: true })));
  await page.click('#vocabulary-check');
  await page.waitForSelector('#vocabulary-apply:not(.hidden)');
  expect(await page.locator('#vocabulary-preview').innerText()).toContain('cooper netties → Kubernetes');
  await page.click('#vocabulary-apply');
  expect(await page.inputValue('#transcript')).toBe('we deployed Kubernetes and GitHub with Kubernetes yesterday.');
  expect(await page.locator('#vocabulary-status').innerText()).toContain('Applied 3 corrections');
  await page.reload();
  expect(await page.inputValue('#vocabulary-terms')).toContain('cooper netties = Kubernetes');

  // Vision model map small multiples.
  await page.goto(new URL('models/', base).href);
  await page.click('[data-model-section="att-extra"]');
  await page.waitForSelector('[data-dataset="vision"]');
  await page.click('[data-dataset="vision"]');
  await page.waitForSelector('.vision-card');
  expect(await page.locator('.vision-card').count()).toBe(4);
  expect(await page.locator('.vision-card[data-vision-task="ocr"] .vision-row').count()).toBe(4);
  const visionText = await page.locator('.vision-charts').innerText();
  expect(visionText).toContain('D-FINE Nano');
  expect(visionText).toContain('42.8 AP');
  expect(visionText).toContain('PP-OCRv6 small');
  expect(visionText).toContain('Depth Anything V2 Small');

  // Audio effects: EQ, pitch/tempo, denoise, reverb, loudness, and limiter render without FFmpeg.
  await page.goto(new URL('audio-effects/', base).href);
  await page.waitForSelector('#studio-sample');
  await page.click('#studio-sample');
  await page.waitForFunction(() => /is ready/.test(document.querySelector('#studio-status')?.textContent ?? ''), null, { timeout: 20000 });
  await page.evaluate(() => {
    window.__workers = [];
    window.__fetches = [];
    const set = (id, value, event = 'input') => {
      const input = document.getElementById(id);
      input.value = value;
      input.dispatchEvent(new Event(event, { bubbles: true }));
    };
    set('studio-bass', '3');
    set('studio-loudness', '-16', 'change');
    set('studio-ceiling', '-1', 'change');
    set('studio-pitch', '2');
    set('studio-tempo', '110');
    set('studio-denoise', '12');
    const reverb = document.querySelector('[data-effect="reverb"]');
    reverb.checked = true;
    reverb.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForFunction(() => !document.querySelector('#studio-effects-apply').disabled, null, { timeout: 5000 });
  await page.click('#studio-effects-apply');
  await page.waitForFunction(() => /Effects applied/.test(document.querySelector('#studio-status')?.textContent ?? ''), null, { timeout: 30000 });
  const audio = await page.evaluate(() => ({ workers: window.__workers, fetches: window.__fetches }));
  expect(audio.workers.filter((url) => /ffmpeg/i.test(url))).toEqual([]);
  expect(audio.fetches.filter((url) => /ffmpeg/i.test(url))).toEqual([]);

  expect(errors).toEqual([]);
  console.log(JSON.stringify({ vocabulary: 'ok', visionCards: 4, audioWorkers: audio.workers.length }, null, 2));
} finally {
  await browser.close();
}
