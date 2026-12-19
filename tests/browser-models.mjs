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
  await page.click('[data-point="supertonic-3"] summary');
  await page.click('[data-use="supertonic"]');
  await page.waitForSelector('#tts-model');
  expect(await page.inputValue('#tts-model')).toBe('supertonic');
  await page.goto(link('tools/en/audio-studio/?ui=pt'));
  await page.waitForSelector('#view-audio');
  expect(page.url()).toBe(link('audio-studio/?ui=pt'));
  await page.click('.sidebar-link[data-view-link="models"]');
  expect(page.url()).toBe(link('models/?ui=pt'));
  await page.setViewportSize({ width: 375, height: 812 });
  await panel('att-extra');
  await page.waitForSelector('.map-row');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
  console.log('Model selection, comparison, storage and clean locale URLs passed.');
} finally {
  await browser.close();
}
