/** Run with bun tests/browser/browser-audio-studio.mjs against a running dev or preview server. */
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Capture the separation requests without fetching hundreds of MB of weights.
  await page.addInitScript(() => {
    window.separations = [];
    window.gpuAttempts = [];
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (data, ...args) {
      if (data?.task === 'vocals' || data?.task === 'stems') {
        const { task, variant, passes } = data;
        const requests = data.webgpu ? window.gpuAttempts : window.separations;
        requests.push({ task, variant, passes });
        this.dispatchEvent(new MessageEvent('message', { data: { type: 'error', message: 'Test stopped before inference' } }));
        return;
      }
      return send.call(this, data, ...args);
    };
  });
  const base = process.env.SMOKE_URL || 'http://localhost:5174/';
  await page.goto(new URL('vocal-remover/', base).href);
  const tool = id => page.click('[data-studio-tab="' + id + '"]');
  await page.waitForSelector('#studio-model-name:not(:empty)');
  expect(await page.locator('[data-studio-tab="remover"]').innerText()).toContain('Stem Splitter');
  expect(await page.isDisabled('#studio-separate')).toBe(true);
  const gpu = await page.evaluate(async () => !!(await navigator.gpu?.requestAdapter()));
  console.log('WebGPU available:', gpu);
  const defaultSize = gpu ? 27 : 166;
  if (gpu) await page.waitForFunction(() => document.querySelector('#studio-model-name').textContent === 'SCNet Small');
  const toggleCpu = () => page.locator('#force-cpu').evaluate(input => input.click());
  if (gpu) {
    await toggleCpu();
    expect(await page.innerText('#studio-model-name')).toBe('HTDemucs');
    await toggleCpu();
    expect(await page.innerText('#studio-model-name')).toBe('SCNet Small');
  }
  for (const [mode, count, size] of [['vocals', 2, defaultSize], ['stems', 4, defaultSize], ['stems6', 6, 136]]) {
    await page.click('[data-stem-mode="' + mode + '"]');
    expect(await page.locator('#studio-outputs span').count()).toBe(count);
    expect(await page.innerText('#studio-separate-size')).toBe(size + ' MB');
  }
  await page.click('[data-stem-mode="vocals"]');
  await tool('batch');
  await page.selectOption('#studio-batch-op', 'vocals');
  expect(await page.innerText('#studio-model-name')).toBe(gpu ? 'SCNet Small' : 'HTDemucs');
  await tool('remover');
  await page.click('[data-stem-mode="stems"]');
  await page.click('#studio-sample');
  await page.waitForSelector('#studio-separate:enabled');
  await page.click('#studio-separate');
  await page.waitForFunction(() => window.separations.length === 1);
  expect(await page.evaluate(() => window.separations[0].variant)).toBe('fp16');
  if (gpu) expect(await page.evaluate(() => window.gpuAttempts[0].variant)).toBe('scnet');
  expect(await page.innerText('#studio-model-name')).toBe('HTDemucs');
  await page.evaluate(() => { window.separations = []; window.gpuAttempts = []; });
  await page.click('[data-stem-mode="vocals"]');
  for (const id of ['scnet', 'kim', 'kara', 'mel', 'demucs']) {
    await page.click('#studio-model-toggle');
    await page.click('[data-engine="' + id + '"]');
    expect(await page.isVisible('#studio-model-variant')).toBe(id === 'demucs');
  }
  await page.click('[data-stem-mode="stems"]');
  await page.click('#studio-model-toggle');
  expect(await page.locator('#studio-model-options button').count()).toBe(4);
  for (const variant of ['subema', 'subperc']) {
    const option = page.locator('[data-engine="' + variant + '"]');
    expect(await option.isEnabled()).toBe(gpu);
    if (gpu) {
      await option.click();
      expect(await page.innerText('#studio-separate-size')).toBe('207 MB');
      expect(await page.locator('#studio-outputs span').allTextContents()).toEqual(['Vocals','Bass','Drums','Other']);
      await toggleCpu();
      expect(await page.isDisabled('#studio-separate')).toBe(true);
      await toggleCpu();
      expect(await page.isEnabled('#studio-separate')).toBe(true);
      await page.click('#studio-model-toggle');
    }
  }
  await page.click('[data-engine="scnet"]');
  expect(await page.innerText('#studio-separate-size')).toBe('27 MB');
  if (gpu) {
    await toggleCpu();
    expect(await page.innerText('#studio-model-name')).toBe('SCNet Small');
    await toggleCpu();
  }
  await page.click('[data-stem-mode="stems6"]');
  await page.selectOption('#studio-model-variant', 'fp32');
  await page.selectOption('#studio-passes', '3');
  expect(await page.innerText('#studio-model-name')).toBe('HTDemucs 6s');
  expect(await page.innerText('#studio-separate-size')).toBe('258 MB');
  await tool('pitch');
  await page.fill('#studio-pitch', '3');
  await tool('effects');
  await page.fill('#studio-gain', '4');
  await tool('lyrics');
  await page.selectOption('#studio-lyrics-model', 'whisper-tiny-en');
  expect(await page.inputValue('#session-model-select')).toBe('whisper-tiny-en');
  await tool('remover');
  await page.waitForSelector('#studio-separate:enabled');
  expect(await page.inputValue('#studio-pitch')).toBe('3');
  expect(await page.inputValue('#studio-gain')).toBe('4');
  await page.click('#studio-separate');
  await page.waitForFunction(() => window.separations.length === 1);
  await tool('batch');
  await page.selectOption('#studio-batch-op', 'vocals');
  await page.selectOption('#studio-format', 'wav');
  expect(await page.innerText('#studio-model-name')).toBe('HTDemucs');
  await page.setInputFiles('#studio-batch-input', 'public/samples/jfk.wav');
  await page.click('#studio-batch-run');
  await page.waitForFunction(() => window.separations.length === 2);
  expect(await page.evaluate(() => window.separations)).toEqual([
    { task: 'stems', variant: '6s-fp32', passes: 3 },
    { task: 'vocals', variant: 'fp32', passes: 3 },
  ]);
  if (gpu) {
    expect(await page.evaluate(() => window.gpuAttempts)).toEqual(await page.evaluate(() => window.separations));
  }
  await page.setViewportSize({ width: 375, height: 812 });
  for (const id of ['remover', 'pitch', 'cutter', 'effects', 'joiner', 'keybpm', 'record', 'lyrics', 'batch']) {
    await tool(id);
    expect(await page.isVisible('#studio-panel-' + id)).toBe(true);
    expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
  console.log('Audio Studio configuration, worker requests and mobile tools passed.');
} finally {
  await browser.close();
}
