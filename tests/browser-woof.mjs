import { chromium } from 'playwright';
import { resolve } from 'path';
import assert from 'node:assert/strict';

const browser = await chromium.launch({
  channel: 'msedge',
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
});
try {
  const page = await browser.newPage();
  const weights = resolve('temp/perf/models/woof_int8.npz');
  if (await Bun.file(weights).exists()) {
    await page.context().route('**/woof_int8.npz*', (r) =>
      r.fulfill({
        path: weights,
        headers: {
          'access-control-allow-origin': '*',
          'cross-origin-resource-policy': 'cross-origin',
        },
      }),
    );
  }
  await page.context().route('**/src/woof-worker.ts*', async (r) => {
    const response = await r.fetch();
    await r.fulfill({
      response,
      body:
        (await response.text()) +
        `
    const request = GPUAdapter.prototype.requestDevice;
    let device, remaining;
    const submit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function(...args) {
      if (remaining && --remaining === 0) device.destroy();
      return submit.apply(this, args);
    };
    GPUAdapter.prototype.requestDevice = async function(...args) {
      return device = await request.apply(this, args);
    };
    self.addEventListener('message', e => {
      if (e.data.type === 'drop') {
        if (e.data.ar) remaining = 8;
        else device.destroy();
      }
    });
  `,
    });
  });
  await page.goto(process.env.BASE_URL || 'http://localhost:5174/');
  for (const ar of [false, true]) {
    const result = await page.evaluate(async (ar) => {
      const w = new Worker('/src/woof-worker.ts', { type: 'module' });
      const send = (type) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error(type + ' timeout')), 60000);
          w.onerror = (e) => reject(Error(e.message));
          w.onmessage = ({ data }) => {
            if (data.type === 'progress') return;
            clearTimeout(timer);
            if (data.type === 'error') reject(Error(data.message));
            else resolve(data);
          };
          w.postMessage({
            type,
            id: 1,
            ar,
            webgpu: true,
            text: 'This is a voice test.',
            voice: 'mira',
            seed: 0,
          });
        });
      await send('load');
      const first = await send('synthesize');
      w.postMessage({ type: 'drop', ar });
      await send('load');
      const second = await send('synthesize');
      const cpu = ar ? await send('synthesize') : second;
      w.terminate();
      return {
        ar: first.ar,
        gpu: first.webgpu,
        fallback: !second.webgpu && !second.ar,
        length: first.samples.length,
        restored:
          cpu.samples.length === second.samples.length &&
          cpu.samples.every((x, i) => x === second.samples[i]),
        cpuLength: second.samples.length,
        maxDiff: first.samples.reduce((m, x, i) => Math.max(m, Math.abs(x - second.samples[i])), 0),
      };
    }, ar);
    console.log(result);
    assert.equal(result.ar, ar);
    assert.ok(result.restored);
    assert.ok(result.gpu && result.fallback && result.length > 0);
    assert.equal(result.length, result.cpuLength);
    assert.ok(result.maxDiff < (ar ? 1e-3 : 1e-4));
  }
} finally {
  await browser.close();
}
