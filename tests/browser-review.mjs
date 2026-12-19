import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(new URL('transcribe/', process.env.SMOKE_URL || 'http://localhost:5174/').href);
  await page.locator('#transcript-panel').evaluate(panel => panel.open = true);
  const original = 'Teh meeting was on on Friday. Contact sam@site.com for details.\n\nFriday ends here.';
  await page.fill('#transcript', original);
  const action = key => page.click('dialog [data-action="' + key + '"]');
  const mode = key => page.click('dialog [data-mode="' + key + '"]');
  await page.click('#review-btn');
  await page.click('#review-suggestion button');
  await action('new');
  await page.fill('#review-name', 'Alice');
  await page.press('#review-name', 'Enter');
  await mode('search');
  await page.fill('#review-find', 'Friday');
  await page.fill('#review-replace', 'Monday');
  await action('all');
  await mode('privacy');
  await action('mask');
  expect(await page.inputValue('#review-edit')).toContain('EMAIL');
  await action('undo');
  expect(await page.inputValue('#review-edit')).toContain('sam@site.com');
  await action('mask');
  const [download] = await Promise.all([page.waitForEvent('download'), action('download')]);
  const copy = await Bun.file(await download.path()).text();
  expect(copy).not.toMatch(/Alice|sam@site|Friday/);
  expect(copy.match(/Monday/g)).toHaveLength(2);
  await action('cancel');
  expect(await page.inputValue('#transcript')).toBe(original);
  await page.click('#review-btn');
  await action('flag');
  await action('apply');
  await page.setViewportSize({ width: 375, height: 700 });
  await page.click('#review-btn');
  await page.selectOption('#review-filter', 'flag');
  expect(await page.locator('#review-list button').count()).toBe(1);
  expect(await page.locator('dialog[open]').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(errors).toEqual([]);
} finally {
  await browser.close();
}
