// Run with bun tests/browser/browser-kokoro.mjs against the Vite dev server.
// Replace only the inference worker. Exercise the real retry, WAV assembly and device state.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge' });
try {
  const page = await browser.newPage();
  await page.goto(process.env.BENCH_URL ?? 'http://localhost:5174/');
  for (const failure of ['load', 'generate', 'both', 'none']) {
    const pattern = '**/src/tts/kokoro-worker.ts*';
    await page.context().route(pattern, async (route) => route.fulfill({
      response: await route.fetch(),
      contentType: 'application/javascript',
      body: `
        let device;
        self.onmessage = ({data}) => {
          if (data.type === 'load') device = data.device;
          const failure = ${JSON.stringify(failure)};
          if (failure === 'both' || (device === 'webgpu' && data.type === failure)) {
            postMessage({id:data.id,type:'error',name:'Error',message:'Simulated device failure'});
          } else {
            postMessage({id:data.id,type:'done',sampleRate:24000,audio:new Float32Array(2400).fill(0.25)});
          }
        };
      `,
    }));
    const result = await page.evaluate(async () => {
      const Original = window.Worker;
      window.events = [];
      window.Worker = class extends Original {
        postMessage(data, ...rest) {
          if (data.type === 'load') this.device = data.device;
          window.events.push(this.device + ':' + data.type);
          return super.postMessage(data, ...rest);
        }
      };
      const { KokoroEngine } = await import('/src/tts/tts.ts');
      const engine = new KokoroEngine('webgpu');
      try {
        const audio = await engine.speak('Hello.', 'af_heart', 1);
        URL.revokeObjectURL(audio.url);
        return { backend: engine.backend, duration: audio.duration };
      } catch (e) {
        return e.message;
      } finally {
        await engine.dispose();
        window.Worker = Original;
      }
    });
    if (failure === 'both') assert.equal(result, 'Simulated device failure');
    else assert.deepEqual(result, { backend: failure === 'none' ? 'webgpu' : 'wasm', duration: 0.1 });
    assert.deepEqual(await page.evaluate(() => window.events), [
      'webgpu:load',
      ...(['generate', 'none'].includes(failure) ? ['webgpu:generate'] : []),
      ...(failure === 'none' ? [] : ['wasm:load']),
      ...(['load', 'generate'].includes(failure) ? ['wasm:generate'] : []),
    ]);
    await page.context().unroute(pattern);
  }
  for (const forced of [false, true]) {
    const cpu = await browser.newPage();
    await cpu.addInitScript((force) => {
      if (force) localStorage.setItem('localscribe:force-cpu', '1');
      else Object.defineProperty(navigator, 'gpu', { value: undefined });
    }, forced);
    await cpu.goto(new URL('/text-to-speech/?ui=en', page.url()).href);
    await cpu.selectOption('#tts-model', 'kokoro', { force: true });
    assert.equal(await cpu.inputValue('#tts-kokoro-device'), 'auto');
    assert.match(await cpu.locator('#tts-kokoro-device option:checked').innerText(), /CPU/);
    assert.ok(await cpu.locator('#tts-kokoro-device option[value=webgpu]').isDisabled());
    await cpu.selectOption('#tts-kokoro-device', 'wasm-q8');
    assert.equal(await cpu.inputValue('#tts-kokoro-device'), 'wasm-q8');
    await cpu.close();
  }
  console.log('Kokoro device defaults and worker recovery passed.');
} finally {
  await browser.close();
}
