// Run against Vite with BROWSER_PATH pointing to desktop Brave.
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const base = process.env.SMOKE_URL || 'http://localhost:5174/';
if (!process.env.BROWSER_PATH) throw new Error('Set BROWSER_PATH to the Brave executable.');
for (const enabled of [false, true]) {
  const browser = await chromium.launch({
    executablePath: process.env.BROWSER_PATH,
    args: enabled ? ['--enable-features=FileSystemAccessAPI'] : [],
  });
  try {
    const page = await browser.newPage();
    // Capture the copy action without replacing the system clipboard.
    await page.addInitScript(() => {
      navigator.clipboard.writeText = async value => { window.copied = value; };
    });
    await page.goto(new URL('models/', base).href);
    await page.click('[data-model-section="engine-storage"]');
    await page.waitForSelector(enabled ? '#model-folder-choose' : '#brave-folder-help', { timeout: 8000 });
    expect(await page.isVisible('#brave-folder-help')).toBe(!enabled);
    expect(await page.isVisible('#model-folder-choose')).toBe(enabled);
    if (!enabled) {
      await page.click('#brave-folder-copy');
      expect(await page.evaluate(() => window.copied)).toBe('brave://flags/#file-system-access-api');
      await page.setViewportSize({ width: 375, height: 812 });
      await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
    }
    console.log('Brave folder access', enabled ? 'enabled' : 'disabled', 'passed');
  } finally {
    await browser.close();
  }
}
