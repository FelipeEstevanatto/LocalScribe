import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  await page.goto(new URL('file-converter/', process.env.SMOKE_URL || 'http://localhost:5174/').href);
  const shot = async id => {
    if (process.env.CONVERTER_SHOT) await page.screenshot({ path: 'temp/ui-' + id + '.png', animations: 'disabled' });
  };
  const input = '#converter-file-input';
  const search = '#converter-format-search';
  const apply = '#converter-settings-form button[type=submit]';
  await page.click('#converter-default');
  await page.fill(search, '.webp');
  await page.press(search, 'Enter');
  const buffer = await page.screenshot({ clip: { x: 0, y: 0, width: 60, height: 40 } });
  const png = name => ({ name, mimeType: 'image/png', buffer });
  const audio = { name: 'Interview.wav', mimeType: 'audio/wav', buffer: Buffer.from(await Bun.file('public/samples/jfk.wav').arrayBuffer()) };
  await page.setInputFiles(input, [png('Cover.png'), png('Photo.png'), audio]);
  const rows = page.locator('#converter-queue-list .cv-row');
  expect(await rows.locator('.btn-target').allTextContents()).toEqual(['WebP','WebP','MP3']);
  await page.click('#converter-batch-target-btn');
  await shot('formats');
  await page.click('[data-format="jpg"]');
  expect(await rows.locator('.btn-target').allTextContents()).toEqual(['JPG','JPG','MP3']);
  await page.click('#converter-batch-settings');
  await page.selectOption('#conv-i-resize', 'custom');
  await page.fill('#conv-width', '30');
  await page.fill('#conv-height', '20');
  await shot('batch');
  await page.click(apply);
  await rows.nth(1).locator('.btn-settings').click();
  expect(await page.inputValue('#conv-width')).toBe('30');
  await page.fill('#conv-width', '15');
  await page.click(apply);
  expect(await rows.first().innerText()).toContain('30×20');
  expect(await rows.nth(1).innerText()).toContain('15×20');
  await shot('queue');
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
  await shot('queue-mobile');
  await page.click('#converter-batch-settings');
  await page.check('#conv-i-grayscale');
  await page.selectOption('#converter-settings-group', 'audio-mp3');
  await page.selectOption('#conv-a-bitrate', '128k');
  await page.click(apply);
  expect(await rows.last().innerText()).toContain('128k');
  expect(await rows.nth(1).innerText()).toContain('15×20');
  expect(await rows.first().innerText()).toContain('Grayscale');
  expect(await rows.nth(1).innerText()).toContain('Grayscale');
  await rows.last().locator('.btn-remove').click();
  await page.click('#converter-convert-all');
  await page.waitForFunction(() => document.querySelectorAll('.btn-download').length === 2);
  expect(await page.isEnabled('#converter-download-zip')).toBe(true);
  for (const [index, width] of [30, 15].entries()) {
    const download = page.waitForEvent('download');
    await rows.nth(index).locator('.btn-download').click();
    const bytes = await Bun.file(await (await download).path()).arrayBuffer();
    const dimensions = await page.evaluate(async data => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(data)]));
      return [bitmap.width, bitmap.height];
    }, Array.from(new Uint8Array(bytes)));
    expect(dimensions).toEqual([width, width * 2 / 3]);
  }
  await rows.first().locator('.btn-target').click();
  await page.click('[data-format="jpg"]');
  expect(await page.locator('.btn-download').count()).toBe(2);
  await rows.first().locator('.btn-settings').click();
  await page.click('#converter-reset');
  await page.click(apply);
  expect(await page.locator('.btn-download').count()).toBe(1);
  await page.click('#converter-clear-all');
  // Only exercise configuration for these two inputs, without decoding them.
  await page.setInputFiles(input, [
    { name: 'Clip.mp4', mimeType: 'video/mp4', buffer },
    { name: 'Invoice.pdf', mimeType: 'application/pdf', buffer },
  ]);
  await rows.first().locator('.btn-settings').click();
  await page.selectOption('#conv-v-res', '720p');
  await page.click(apply);
  expect(await rows.first().innerText()).toContain('720p');
  await rows.last().locator('.btn-target').click();
  await page.click('[data-format="png"]');
  await rows.last().locator('.btn-settings').click();
  await page.selectOption('#conv-d-pages', 'range');
  await page.fill('#conv-d-range', '1-3');
  await page.click(apply);
  await rows.last().locator('.btn-settings').click();
  expect(await page.inputValue('#conv-d-range')).toBe('1-3');
  await page.keyboard.press('Escape');
  expect(await page.isVisible('#converter-settings-modal')).toBe(false);
  expect(errors).toEqual([]);
  console.log('Format search, mixed batches, per-file settings, conversion, result retention and mobile layout passed.');
} finally {
  await browser.close();
}
