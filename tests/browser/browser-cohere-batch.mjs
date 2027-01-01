// Compare serial and batched transcription through the app's streamed WAV reader.
import { chromium } from 'playwright';
import { expect } from 'bun:test';
import { createServer } from 'vite';

const [model, root, variant] = {
  mini: ['fluid-mini', 'perf/models/fluid-mini', 'default'],
  phonon: ['phonon-2.5', 'asr-radar/models/phonon', 'exact2x2'],
  nano: ['cohere-transcribe-2-nano', 'nano', 'q4'],
  full: ['cohere-transcribe-2', 'cohere-trial/full', 'q4f16'],
  redux: ['parakeet-redux', 'perf/models/parakeet-redux', 'fp32-decoder'],
  ultra: ['parakeet-ultra', 'pokka-trial/parakeet', 'fp32-decoder'],
}[Bun.argv[2] ?? 'nano'];
const retry = Bun.argv.includes('--retry');
const fixture = (await Bun.file('temp/stt-suite/corpus.json').json()).find(c => c.id === 'en-long-5min');
const server = await createServer({
  server: { hmr: false, host: '127.0.0.1', port: 5190 },
  plugins: [{
    name: 'local-cohere-fixtures',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('/src/asr/asr-worker.ts') || id.includes('worker&url')) return;
      // Serve pinned weights through the normal model loader, including byte ranges.
      return code + `
        const localFetch = self.fetch.bind(self);
        self.fetch = (url, options) => {
          const [, file] = String(url).split('/resolve/');
          if (file) {
            return localFetch('/temp/${root}/' + file.split('/').slice(1).join('/'), options);
          }
          return localFetch(url, options);
        };
      `;
    },
  }],
});
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge' });
  const page = await browser.newPage();
  await page.route('https://huggingface.co/**', route => route.abort());
  await page.addInitScript(simulateFailure => {
    window.batches = [];
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.type === 'batch') {
        window.batches.push(message.clips.length);
        if (simulateFailure && window.batches.length === 1) {
          // Exercise the actual client termination and model reload without
          // exhausting the GPU or affecting any other application.
          queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
            data: { type: 'error', id: message.id, message: 'Simulated allocation failure' },
          })));
          return;
        }
      }
      return post.call(this, message, ...args);
    };
  }, retry);
  await page.goto(server.resolvedUrls.local[0] + 'transcribe/?ui=en&model=' + model + '&variant=' + variant);
  const device = Bun.argv.includes('--cpu') ? '#device-cpu' : '#device-webgpu';
  // The device controls can be inside the collapsed model settings panel.
  if (model === 'fluid-mini' || Bun.argv.includes('--cpu')) {
    await page.waitForSelector(device + ':enabled', { state: 'attached' });
    await page.locator(device).evaluate(button => button.click());
  }
  await page.waitForSelector(device + '[aria-pressed="true"]', { state: 'attached' });
  await page.waitForSelector('#cohere-batch:visible');
  expect(await page.inputValue('#cohere-batch')).toBe('auto');
  const manual = model === 'fluid-mini' && Bun.argv.includes('--cpu');
  const label = (await page.locator('#cohere-batch option:checked').textContent()).split(' · ').at(-1);
  if (manual) expect(label).toBe('Off');
  const limit = manual ? 8 : Number(label);
  expect([2, 4, 8, 16]).toContain(limit);
  console.log(manual ? 'Manual limit' : 'Automatic limit', limit);
  const setting = manual ? String(limit) : 'auto';
  const reverse = Bun.argv.includes('--reverse');
  await page.selectOption('#cohere-batch', reverse ? setting : '1');
  await page.setInputFiles('#file-input', 'temp/stt-suite/' + fixture.file);
  const run = async () => {
    await page.evaluate(() => { delete document.querySelector('#run-stats').dataset.decodeMs; });
    await page.click('#transcribe-btn');
    await page.waitForFunction(() =>
      !document.querySelector('#error-banner').classList.contains('hidden') ||
      (document.querySelector('#run-stats').dataset.decodeMs && !document.querySelector('#transcribe-btn').disabled),
      null, { timeout: 180000 });
    if (await page.isVisible('#error-banner')) throw Error(await page.innerText('#error-banner'));
    const segments = await page.locator('[data-segment-index]').allTextContents();
    const transcript = await page.inputValue('#transcript');
    console.log(await page.inputValue('#model-select'), 'ms', await page.getAttribute('#run-stats', 'data-decode-ms'),
      'segments', segments.length, 'batches', await page.evaluate(() => window.batches));
    expect(transcript.length).toBeGreaterThan(1000);
    return { segments, transcript };
  };
  const first = await run();
  const firstGroups = await page.evaluate(() => window.batches.splice(0));
  await page.selectOption('#cohere-batch', reverse ? '1' : setting);
  const second = await run();
  const secondGroups = await page.evaluate(() => window.batches);
  const [serial, parallel] = reverse ? [second, first] : [first, second];
  expect(reverse ? secondGroups : firstGroups).toEqual([]);
  const expected = [];
  let size = limit;
  if (retry) {
    expect(limit).toBe(8);
    expected.push(limit);
    size = 4;
    expect(await page.locator('#cohere-batch option:checked').textContent()).toContain(' · 4');
  }
  for (let left = serial.segments.length; left > 1; left -= size) expected.push(Math.min(left, size));
  expect(reverse ? firstGroups : secondGroups).toEqual(expected);
  expect(parallel.segments).toEqual(serial.segments);
  expect(parallel.transcript).toEqual(serial.transcript);
} finally {
  await browser?.close();
  await server.close();
}
