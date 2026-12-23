import { chromium } from 'playwright';
import { expect } from 'bun:test';
import { QUICK_TOOLS } from '../../src/quick-tools/quick-catalog.ts';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
  page.setDefaultTimeout(8000);
  const base = process.env.SMOKE_URL || 'http://localhost:5174/';
  await page.goto(new URL('video-converter/', base).href);
  const cards = page.locator('#quick-tool-grid button:visible');
  const shot = async name => {
    if (process.env.QUICK_SHOT) await page.screenshot({ path: 'temp/ui-' + name + '.png', animations: 'disabled' });
  };
  await cards.first().waitFor();
  expect(await cards.count()).toBe(16);
  await shot('quick');
  await page.click('.quick-categories [data-kind="image"]');
  expect(await cards.count()).toBe(5);
  await page.fill('#quick-search', 'nothing here');
  await page.click('#quick-empty button');
  await page.fill('#quick-search', 'mp3');
  await page.press('#quick-search', 'Enter');
  expect(await page.inputValue('#quick-tool')).toBe('extract-audio');
  async function choose(id) {
    if (!await page.isVisible('#quick-library')) await page.click('#quick-browse');
    await page.click('#quick-tool-grid [data-tool="' + id + '"]');
    expect(await page.inputValue('#quick-tool')).toBe(id);
    expect(new URL(page.url()).pathname).toEndWith('/' + id + '/');
    expect(await page.locator('#quick-controls :is(input,select):visible').count()).toBeGreaterThan(0);
  }
  for (const [id] of QUICK_TOOLS) await choose(id);
  await choose('video-compressor');
  await page.selectOption('#q-target', 'custom');
  expect(await page.isVisible('#q-target-size')).toBe(true);
  await page.click('[data-section="Advanced"] summary');
  expect(await page.isVisible('#q-fps')).toBe(true);
  await page.click('#quick-reset');
  expect(await page.inputValue('#q-target')).toBe('0');
  await shot('compress');
  await choose('image-converter');
  const file = { name: 'sample.png', mimeType: 'image/png', buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 180, height: 120 } }) };
  await page.setInputFiles('#quick-input', file);
  await page.waitForSelector('#quick-run:enabled');
  await page.selectOption('#q-scale', 'custom');
  expect(await page.inputValue('#q-width')).toBe('180');
  expect(await page.inputValue('#q-height')).toBe('120');
  await choose('grid-maker');
  await page.waitForSelector('#quick-canvas:visible');
  await choose('image-converter');
  await page.selectOption('#q-scale', 'custom');
  await page.fill('#q-width', '90');
  expect(await page.inputValue('#q-height')).toBe('60');
  await page.click('#quick-run');
  await page.waitForFunction(() => document.querySelector('#quick-output img')?.naturalWidth === 90);
  expect(await page.locator('#quick-output img').evaluate(img => img.naturalHeight)).toBe(60);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.click('#quick-browse');
  await shot('quick-mobile');
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
  await choose('image-collage');
  await page.setInputFiles('#quick-input', [file, { ...file, name: 'photo.png' }]);
  await page.click('[data-section="Crop"] summary');
  await page.fill('#q-layer-top', '10');
  await page.selectOption('#q-layer', '0');
  expect(await page.isVisible('#q-layer-left')).toBe(true);
  await page.goto(new URL('video-converter/?ui=pt', base).href);
  await cards.first().waitFor();
  await page.fill('#quick-search', 'vídeo');
  expect(await cards.count()).toBeGreaterThan(1);
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
  await shot('quick-pt');
  expect(errors).toEqual([]);
  console.log('Quick Tools search, 16 routes, settings, source reuse, image export, mobile and collage controls passed.');
} finally {
  await browser.close();
}
