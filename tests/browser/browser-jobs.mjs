/** Run with bun tests/browser/browser-jobs.mjs against the dev server. */
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  for (const method of ['reload', 'close']) {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.addInitScript(() => {
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (data, ...args) {
        if (data?.type === 'load' && data?.selection?.task) return;
        if (data?.task !== 'stems') return send.call(this, data, ...args);
        this.dispatchEvent(new MessageEvent('message', { data: {
          type: 'progress', stage: 'separate', fraction: 0.2,
          message: 'Pass 1 of 3 · Separating section 25 of 41',
        } }));
      };
    });
    await page.goto(new URL('vocal-remover/', process.env.SMOKE_URL || 'http://localhost:5174/').href);
    await page.setInputFiles('#studio-input', {
      name: 'Building Blocks - original recording with a long filename.wav',
      mimeType: 'audio/wav', buffer: Buffer.from(await Bun.file('public/samples/jfk.wav').arrayBuffer()),
    });
    await page.click('[data-stem-mode="stems6"]');
    await page.selectOption('#studio-passes', '3');
    await page.click('#studio-separate');
    const job = page.locator('.job').filter({hasText: 'Splitting into 6 stems'});
    await job.waitFor();
    expect(await job.innerText()).toContain('HTDemucs 6s · FP16 · 3 passes');
    expect(await job.innerText()).toContain('Building Blocks');
    expect(await job.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (process.env.JOB_SHOT) await page.locator('.job-tray').screenshot({ path: process.env.JOB_SHOT });
    const guarded = () => page.evaluate(() => !dispatchEvent(new Event('beforeunload', { cancelable: true })));
    expect(await guarded()).toBe(true);
    {
      await job.click();
      const warning = page.waitForEvent('dialog').then(async dialog => {
        expect(dialog.type()).toBe('beforeunload');
        await dialog.dismiss();
      });
      await Promise.all([warning, method === 'reload'
        ? page.evaluate(() => location.reload())
        : page.context().newCDPSession(page).then(client => client.send('Page.close'))]);
    }
    const vision = page.locator('.job').filter({ hasText: 'Loading model' });
    if (method === 'close') {
      await page.click('#sidebar [data-view-link="vision"]');
      await page.click('#vision-load');
      await vision.waitFor();
    }
    await page.click('#sidebar [data-view-link="settings"]');
    await page.waitForSelector('#webgpu-status');
    await job.locator('.job-cancel').click();
    expect(await page.isVisible('#webgpu-status')).toBe(true);
    await job.locator('.job-cancel').waitFor({state: 'hidden'});
    await page.waitForSelector('.job-failed');
    if (method === 'close') {
      expect(await guarded()).toBe(true);
      await vision.locator('.job-cancel').click();
      await vision.locator('.job-cancel').waitFor({ state: 'hidden' });
      expect(await page.isVisible('#webgpu-status')).toBe(true);
    }
    expect(await guarded()).toBe(false);
    expect(await page.locator('#sidebar .sidebar-footer').count()).toBe(0);
    expect(await page.isVisible('#build-info')).toBe(true);
    await page.close();
  }
  console.log('Job context, refresh, close, cancellation and settings passed.');
} finally {
  await browser.close();
}
