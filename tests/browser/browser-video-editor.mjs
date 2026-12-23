/** Run with bun tests/browser/browser-video-editor.mjs against a dev or preview server. */
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const base = process.env.SMOKE_URL || 'http://localhost:5174/';
  await page.goto(new URL('video-editor/', base).href);
  await page.waitForSelector('.edit-project-links button');
  await page.click('.edit-project-links button:nth-child(3)');
  await page.waitForSelector('[data-project-settings-tab="captions"][aria-selected="true"]');
  await page.click('#video-ps-cancel');
  const timelineBounds = () => page.locator('#video-timeline-box .vt-shell').boundingBox();
  const handle = page.locator('#video-timeline-resize');
  const grip = await handle.boundingBox();
  const editor = await page.locator('#video-editor').boundingBox();
  expect(grip.width).toBe(editor.width);
  expect((await page.locator('#video-timeline-box').boundingBox()).width).toBe(editor.width);
  expect(await handle.evaluate(el => {
    const style = getComputedStyle(el, '::after');
    return style.marginTop === style.marginBottom && parseFloat(style.marginTop) > 0;
  })).toBe(true);
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 35, { steps: 4 });
  await page.mouse.up();
  expect((await handle.boundingBox()).y).toBeLessThan(grip.y);
  const before = await timelineBounds();
  await page.click('[data-tool="linked"]');
  await page.waitForSelector('#video-status:not(:empty)');
  expect(await timelineBounds()).toEqual(before);
  await page.click('[data-tool="linked"]');
  expect(await page.isVisible('#video-timeline-box #video-volume')).toBe(true);
  await page.click('#video-timeline-box #video-mute');
  expect(await page.getAttribute('#video-mute', 'aria-pressed')).toBe('true');
  await page.click('#video-mute');
  const width = () => page.locator('#video-preview-card').evaluate(node => node.clientWidth);
  const initial = await width();
  await page.click('#video-inspector-toggle');
  await page.click('[data-rail="media"]');
  expect(await width()).toBeGreaterThan(initial);
  await page.click('#video-inspector-open');
  expect(await page.isVisible('#video-inspector-open')).toBe(false);
  expect(await page.isVisible('.app-footer')).toBe(false);
  expect(await page.evaluate(() => [document.documentElement, document.querySelector('.app-main')]
    .every(el => el.scrollHeight <= el.clientHeight))).toBe(true);
  await page.click('[data-rail="media"]');
  expect(await width()).toBe(initial);

  await page.setInputFiles('#video-media-input', process.env.VIDEO_FIXTURE || 'public/icon-512.png');
  await page.waitForSelector('.vt-clip-video');
  await page.click('[popovertarget="video-view-options"]');
  await page.click('#video-grid-toggle');
  expect(await page.isVisible('#video-composition-grid')).toBe(true);
  await page.keyboard.press('Escape');
  await page.click('[data-inspector-section="transform"] summary');
  await page.click('[data-video-side="effects"]');
  await page.click('[data-video-side="video"]');
  expect(await page.locator('[data-inspector-section="transform"]').evaluate(node => node.open)).toBe(false);
  await page.click('[popovertarget="video-edit-options"]');
  await page.click('[data-tool="duplicate"]');
  await page.waitForSelector('.vt-clip-video ~ .vt-clip-video');
  await page.click('[data-tool="undo"]');
  expect(await page.locator('.vt-clip-video').count()).toBe(1);
  await page.click('#video-maximize');
  expect(await page.isVisible('#video-timeline-box')).toBe(false);
  await page.click('#video-maximize');
  await page.waitForSelector('#video-timeline-box');

  await page.setViewportSize({ width: 375, height: 812 });
  for (const name of ['text', 'graphics', 'effects', 'transitions', 'captions', 'audio', 'media']) {
    await page.click('[data-rail="' + name + '"]');
    expect(await page.isVisible('[data-video-library-panel="' + name + '"]')).toBe(true);
    expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
  console.log('Video editor panels, preview controls, clip edits and mobile tools passed.');
} finally {
  await browser.close();
}
