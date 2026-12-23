// bun bench/woof.mjs [path to woof_int8.npz] [--scalar]
// Single worker equivalent, to isolate each stage from pool scheduling.
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge' });
try {
  const page = await browser.newPage();
  await page.route('**/profile-woof.npz', route => route.fulfill({
    path: resolve(process.argv.slice(2).find(arg => arg !== '--scalar') ?? 'temp/perf/models/woof_int8.npz'),
  }));
  await page.goto(process.env.BENCH_URL ?? 'http://localhost:5174/');
  page.on('console', message => { if (message.type() === 'log') console.log(message.text()); });
  await page.evaluate(async scalar => {
    const { WoofEngine, TorchRandn, enableWoofSimd } = await import('/src/tts/woof.ts');
    if (!scalar && !await enableWoofSimd()) throw Error('Woof SIMD unavailable');
    console.log('SIMD ' + !scalar);
    const weights = await (await fetch('/profile-woof.npz')).arrayBuffer();
    const engine = WoofEngine.load(weights);
    for (let run = 0; run < 2; run++) {
      const rng = new TorchRandn();
      rng.seed(0);
      const start = performance.now();
      const lat = engine.generateLatents('The morning train leaves after breakfast and arrives just before noon.', 'juno', rng);
      const generated = performance.now();
      const frames = lat.length / engine.mean.length;
      const hidden = engine.dec.hidden(lat, frames, engine.mean, engine.std);
      const transformed = performance.now();
      const samples = engine.dec.seanetRange(hidden, 0, frames);
      const done = performance.now();
      console.log(JSON.stringify({frames, context: engine.dec.seanetContext,
        speech: generated - start, transformer: transformed - generated, decoder: done - transformed,
        samples: samples.length, peak: samples.reduce((v, x) => Math.max(v, Math.abs(x)), 0)}));
    }
  }, process.argv.includes('--scalar'));
} finally { await browser.close(); }
