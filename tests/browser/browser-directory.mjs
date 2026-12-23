/** Run with bun tests/browser/browser-directory.mjs against a running dev or preview server. */
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const base = process.env.SMOKE_URL || 'http://127.0.0.1:5173/';
  await page.goto(new URL('?model=moonshine-base#/home', base).href);
  await page.waitForSelector('.directory-open');
  expect(page.url()).toBe(base);
  async function middleClick(target, path) {
    const original = page.url();
    const [tab] = await Promise.all([
      page.context().waitForEvent('page', { timeout: 5000 }),
      target.click({ button: 'middle' }),
    ]);
    await tab.waitForURL(new URL(path, base).href);
    expect(page.url()).toBe(original);
    await tab.close();
  }
  await middleClick(page.locator('.sidebar-link[data-view-link="vision"] .sidebar-icon'), 'vision-studio/');
  await middleClick(page.locator('.directory-card[data-target="transcribe"] .directory-open'), 'transcribe/');

  const search = page.locator('#tool-search');
  const home = page.locator('.sidebar-link[data-view-link="home"]');
  const results = page.locator('.directory-open:visible');
  await page.locator('[data-filter="Audio"]').click();
  await search.fill('audio cutter');
  expect(await results.count()).toBe(1);
  await middleClick(results.locator('.directory-icon svg'), 'audio-cutter/');
  expect(await search.inputValue()).toBe('audio cutter');
  expect(await results.count()).toBe(1);
  await page.locator('.directory-star:visible').click();
  await page.reload();
  await page.locator('[data-filter="Favorites"]').click();
  expect(await results.allTextContents()).toEqual(['Audio cutter']);
  await results.click();
  await page.waitForSelector('[data-studio-tab="cutter"][aria-selected="true"]');

  for (const [query, selected] of [
    ['video trimmer', '[data-tool="video-trimmer"][aria-pressed="true"]'],
    ['depth map', '[data-vision-task="depth-estimation"][aria-pressed="true"]'],
    ['ocr & redaction', '[data-doc-tab="ocr"][aria-selected="true"]'],
    ['audio to text', '#session-model-select'],
  ]) {
    await page.keyboard.press('/');
    await search.fill(query);
    await search.press('Enter');
    await page.waitForSelector(selected);
  }

  expect(await page.isVisible('#transcript')).toBe(false);
  expect(await page.isVisible('#queue-list')).toBe(false);
  await page.click('#try-sample-inline');
  await page.waitForSelector('#transcribe-btn:enabled');
  await page.setInputFiles('#file-input', ['public/samples/jfk.wav', 'public/samples/jfk.wav']);
  await page.waitForSelector('#queue-list');
  expect(await page.locator('#queue-count').innerText()).toContain('2');
  await page.click('#queue-clear');
  await page.selectOption('#session-model-select', 'whisper-base-timestamped');
  await page.waitForSelector('#language-select');
  const [model] = await page.selectOption('#session-model-select', { index: 1 });
  await page.click('.model-options summary');
  await page.click('#session-strip a[data-view-link="models"]');
  expect(await page.inputValue('#model-select')).toBe(model);
  await home.click();
  expect(page.url()).toBe(base);
  await page.reload();
  await page.waitForSelector('.directory-open');
  expect(page.url()).toBe(base);
  await page.setViewportSize({ width: 375, height: 812 });
  await search.fill('video trimmer');
  await results.first().click();
  await page.waitForSelector('#quick-tool option[value="video-trimmer"]', { state: 'attached' });
  expect(await page.inputValue('#quick-tool')).toBe('video-trimmer');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  expect(page.url()).toBe(new URL('video-trimmer/', base).href);
  await page.reload();
  await page.waitForSelector('#quick-tool option[value="video-trimmer"]', { state: 'attached' });
  expect(await page.inputValue('#quick-tool')).toBe('video-trimmer');
  expect(await page.getAttribute('meta[property="og:url"]', 'content')).toEndWith('/video-trimmer/');
  expect(errors).toEqual([]);
  console.log('Tool directory and model selection passed.');
} finally {
  await browser.close();
}
