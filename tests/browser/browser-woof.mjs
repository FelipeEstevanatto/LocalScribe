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
  await page.context().route('**/src/tts/woof-worker.ts*', async (r) => {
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
        if (e.data.ar) remaining = 3;
        else device.destroy();
      }
    });
  `,
    });
  });
  await page.goto(process.env.BASE_URL || 'http://localhost:5174/');
  for (const ar of [false, true]) {
    const result = await page.evaluate(async (ar) => {
      const w = new Worker('/src/tts/woof-worker.ts', { type: 'module' });
      const send = (type) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error(type + ' timeout')), 60000);
          w.onerror = (e) => reject(Error(e.message));
          w.onmessage = ({ data }) => {
            if (data.type === 'progress' || data.type === 'chunk') return;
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
  // Verify that overshooting EOS in a batch doesn't consume noise for the next piece.
  const counts = await page.evaluate(async () => {
    const { WoofEngine, TorchRandn, WEIGHTS_URL } = await import('/src/tts/woof.ts');
    const { transformer } = await import('/src/tts/woof-transformer.ts');
    const engine = WoofEngine.load(await (await fetch(WEIGHTS_URL)).arrayBuffer());
    const device = await (await navigator.gpu.requestAdapter()).requestDevice();
    try {
      const generate = await transformer(device, engine);
      const rng = new TorchRandn();
      const reference = new TorchRandn();
      rng.seed(42);
      reference.seed(42);
      const frames = [];
      for (const text of ['Welcome back.', 'A second sentence checks the noise stream.']) {
        const result = await generate(text, 'juno', rng);
        frames.push(result.frames);
        for (let i = 0; i < result.frames; i++) reference.randn(32);
        const expected = reference.randn(32);
        if (!rng.randn(32).every((v, i) => v === expected[i])) throw Error('Noise stream mismatch');
      }
      return frames;
    } finally {
      device.destroy();
    }
  });
  assert.ok(counts.some((n) => n % 16 !== 0));

  // Exercise Auto through the app, including startup without a GPU adapter.
  for (const available of [true, false]) {
    if (!available) await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined }));
    await page.goto(new URL('/text-to-speech/?ui=en', page.url()).href);
    await page.selectOption('#tts-model', 'woof', { force: true });
    assert.equal(await page.inputValue('#tts-woof-device'), 'auto');
    await page.selectOption('#tts-format', 'wav');
    await page.fill('#tts-text', 'This is a voice test.');
    await page.click('#tts-generate-btn');
    await page.waitForSelector('#tts-meta[data-backend]', { state: 'attached', timeout: 60000 });
    assert.equal(await page.getAttribute('#tts-meta', 'data-backend'), available ? 'WebGPU' : 'CPU');
  }
} finally {
  await browser.close();
}
