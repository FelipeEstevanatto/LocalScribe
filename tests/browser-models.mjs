/** Run with bun tests/browser-models.mjs against a dev or preview server. */
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const base = process.env.SMOKE_URL || 'http://localhost:5174/';
  const link = path => new URL(path, base).href;
  const panel = name => page.click('[data-model-section="' + name + '"]');
  await page.goto(link('tools/en/models/'));
  await page.waitForSelector('#model-picker button');
  expect(page.url()).toBe(link('models/'));
  await page.selectOption('#model-sort', 'size');
  expect(await page.locator('#model-picker button').first().getAttribute('data-model-id')).toBe('whistle');
  await page.fill('#model-search', 'moonshine base');
  await page.press('#model-search', 'Enter');
  expect(await page.inputValue('#model-select')).toBe('moonshine-base');
  await panel('att-extra');
  await page.waitForSelector('.map-row');
  expect(await page.locator('.map-group').count()).toBe(2);
  expect(await page.locator('.map-name small').innerText()).toBe('Selected');
  await page.selectOption('[data-order]', 'size');
  expect(await page.locator('.map-row').first().getAttribute('data-point')).toBe('phonon-25');
  await page.click('[data-point="parakeet-ultra"] summary');
  await page.click('[data-use="parakeet-ultra"]');
  await page.waitForSelector('#model-inspector');
  expect(await page.inputValue('#model-select')).toBe('parakeet-ultra');
  await panel('engine-storage');
  await page.waitForSelector('#engine-storage');
  await panel('att-extra');
  await page.click('[data-dataset="tts"]');
  expect(await page.locator('.map-row').count()).toBe(5);
  await page.selectOption('[data-scope]', 'all');
  expect(await page.locator('.map-row').count()).toBe(22);
  await page.selectOption('[data-scope]', 'app');
  await page.click('[data-dataset="asr"]');
  await page.click('.map-compare');
  expect(await page.inputValue('[data-scope]')).toBe('all');
  for (const [id, score] of [['cohere-transcribe-2', '4.39%'], ['cohere-transcribe-2-nano', '5.22%']]) {
    expect(await page.locator('[data-point="' + id + '"] b').innerText()).toBe(score);
  }
  await page.click('.map-release [data-use="cohere-transcribe-2-nano"]');
  expect(await page.inputValue('#model-select')).toBe('cohere-transcribe-2-nano');
  expect(await page.locator('#language-select option').count()).toBe(15);
  expect(await page.isVisible('#clean-mode-field')).toBe(true);
  await panel('att-extra');
  await page.click('[data-dataset="trials"]');
  expect(await page.locator('[data-trial]').count()).toBe(8);
  await page.click('[data-dataset="agents"]');
  expect(await page.locator('[data-point="fish-realtime1-mini"] summary').innerText()).toContain('#3');
  expect(await page.isVisible('[data-scope]')).toBe(false);
  await page.click('[data-dataset="ocr"]');
  expect(await page.locator('[data-point="ocr-vl"] b').innerText()).toBe('97.44');
  await page.click('[data-open-ocr]');
  await page.waitForSelector('#view-vision');
  expect(page.url()).toContain('ocr-vl');
  await page.click('.sidebar-link[data-view-link="models"]');
  await panel('att-extra');
  await page.click('[data-dataset="tts"]');
  await page.click('[data-point="supertonic-3"] summary');
  await page.click('[data-use="supertonic"]');
  await page.waitForSelector('#tts-model');
  expect(await page.inputValue('#tts-model')).toBe('supertonic');
  for (const [id, target] of [['kale', '#tts-model'], ['dpdf', '#studio-repair-model'], ['page-layout', '#view-vision'], ['nemotron-streaming', '#model-select']]) {
    await page.goto(link('models/'));
    await panel('att-extra');
    await page.click('[data-dataset="trials"]');
    await page.click('[data-trial="' + id + '"]');
    if (id === 'page-layout') expect(page.url()).toContain('page-layout');
    else await page.waitForFunction(([selector, value]) => document.querySelector(selector)?.value === value, [target, id], { timeout: 5000 });
  }
  await page.goto(link('models/'));
  await panel('att-extra');
  await page.click('[data-dataset="music"]');
  await page.locator('.sep-row').filter({hasText:'Kim Vocal 2'}).locator('summary').click();
  await page.click('[data-trial-engine="kim"]');
  await page.waitForFunction(() => document.querySelector('#studio-model-name')?.textContent === 'Kim Vocal 2');
  for (const [mode, size] of [['stems6', '136 MB'], ['stems', '166 MB'], ['vocals', '166 MB']]) {
    await page.goto(link('models/'));
    await panel('att-extra');
    await page.click('[data-dataset="music"]');
    await page.click('[data-separate="' + mode + '"]:not([data-trial-engine])');
    await page.waitForSelector('[data-stem-mode="' + mode + '"][aria-pressed="true"]', { timeout: 5000 });
    expect(page.url()).toContain('vocal-remover');
    await page.waitForSelector('#studio-separate-size:not(:empty)');
    expect(await page.innerText('#studio-separate-size')).toBe(size);
  }
  await page.goto(link('tools/en/audio-studio/?ui=pt'));
  await page.waitForSelector('#view-audio');
  expect(page.url()).toBe(link('audio-studio/?ui=pt'));
  await page.click('.sidebar-link[data-view-link="models"]');
  expect(page.url()).toBe(link('models/?ui=pt'));
  await page.setViewportSize({ width: 375, height: 812 });
  await panel('att-extra');
  await page.waitForSelector('.map-row');
  await page.click('[data-dataset="music"]');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
  console.log('Model selection, comparison, storage and clean locale URLs passed.');
} finally {
  await browser.close();
}
