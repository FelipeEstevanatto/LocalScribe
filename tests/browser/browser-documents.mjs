import { expect } from 'bun:test';
import { chromium } from 'playwright';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  const base = process.env.SMOKE_URL || 'http://127.0.0.1:5173/';
  await page.goto(new URL('document-tools/', base).href);
  await page.waitForSelector('.doc-catalog button');
  const image = { name: 'sample.png', mimeType: 'image/png', buffer: await page.screenshot() };
  async function choose(query) {
    if (!await page.isVisible('#doc-find')) await page.click('#doc-browse');
    await page.fill('#doc-find', query);
    expect(await page.locator('.doc-catalog button:visible').count()).toBe(1);
    await page.press('#doc-find', 'Enter');
    expect(await page.isVisible('#doc-directory')).toBe(false);
  }
  await choose('rotate');
  await page.setInputFiles('#doc-metadata-input', image);
  await page.waitForSelector('#doc-image-rotate.doc-target');
  await choose('pdf links');
  expect(await page.isVisible('#doc-metadata-workspace')).toBe(false);
  await page.setInputFiles('#doc-metadata-input', image);
  await page.waitForSelector('#doc-file-error:visible');
  await choose('flip');
  expect(await page.isVisible('#doc-image-flip.doc-target')).toBe(true);
  await choose('rename zip');
  expect(await page.inputValue('#doc-privacy-action')).toBe('rename');
  await choose('ocr');
  await page.setInputFiles('#doc-input', image);
  await page.waitForSelector('#doc-draw:enabled');
  await page.setViewportSize({ width: 375, height: 760 });
  await page.click('#doc-browse');
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
  await page.press('#doc-find', 'Escape');
  expect(await page.isVisible('#doc-directory')).toBe(false);
  console.log('Document shortcuts, file selection and mobile navigation passed.');
} finally {
  await browser.close();
}
