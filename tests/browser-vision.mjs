import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.type !== 'run' || message.selection?.task !== 'image-to-text') {
        return send.call(this, message, ...args);
      }
      const data = { id: message.id, type: 'done', loaded: [], result: { kind: 'text', text: 'Test caption' } };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
    };
  });
  const shot = async name => {
    if (process.env.VISION_SHOT) await page.screenshot({ path: 'temp/ui-' + name + '.png', animations: 'disabled' });
  };
  await page.goto(new URL('vision-studio/', process.env.SMOKE_URL || 'http://localhost:5174/').href);
  await page.waitForSelector('[data-vision-task="background-removal"]');
  const tasks = page.locator('[data-vision-task]:visible');
  expect(await tasks.count()).toBe(11);
  await shot('vision');
  await page.click('#vision-picker-toggle');
  await shot('vmodels');
  await page.click('#vision-all-models');
  expect(await page.locator('#vision-model-options button').count()).toBe(17);
  await page.fill('#vision-model-search', 'MODNet');
  await page.press('#vision-model-search', 'Enter');
  expect(await page.textContent('#vision-selected-name')).toContain('MODNet');
  const browse = async () => {
    if (!await page.isVisible('#vision-library')) await page.click('#vision-browse');
  };
  await browse();
  await page.fill('#vision-search', 'D-FINE');
  await page.press('#vision-search', 'Enter');
  expect(await page.isVisible('#vision-threshold')).toBe(true);
  await browse();
  await page.fill('#vision-search', '');
  await page.click('[data-vision-task="image-to-text"]');
  const buffer = await page.screenshot({ clip: { x: 0, y: 0, width: 100, height: 70 } });
  await page.setInputFiles('#vision-input', { name: 'demo.png', mimeType: 'image/png', buffer });
  await page.click('#vision-run:enabled');
  await page.waitForSelector('#vision-caption');
  expect(await page.textContent('#vision-caption')).toContain('Test caption');
  await page.click('#vision-source-view');
  expect(await page.isVisible('#vision-caption')).toBe(false);
  await page.click('#vision-result-view');
  await page.setViewportSize({ width: 375, height: 812 });
  await browse();
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
  await shot('vmobile');
  expect(errors).toEqual([]);
  console.log('Vision Studio passed');
} finally {
  await browser.close();
}
