/**
 * Repeatable Supertonic benchmark through the real TTS view.
 * Overrides Math.random with a fixed seed so PCM output can be compared exactly.
 * Uses a persistent browser profile so the app's Cache API copy of the model is
 * reused across runs (the first run downloads ~398 MB from Hugging Face).
 *
 *   bun bench/tts-supertonic-local.mjs --runs 3 \
 *     --profile temp/perf/models/supertonic-profile \
 *     --output temp/perf/results/tts-supertonic-local.json
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
};
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const profile = resolve(opt('profile', 'temp/perf/models/supertonic-profile'));
const runs = Number(opt('runs', '3'));
const warmups = Number(opt('warmups', '1'));
const text = opt('text', 'The morning train leaves after breakfast and arrives just before noon. Could you leave the blue umbrella beside the kitchen door? After three days of rain, the children finally played outside.');
const label = opt('label', 'run');
const output = opt('output', `temp/perf/results/tts-supertonic-${label}.json`);
const channel = process.env.BENCH_CHANNEL ?? 'msedge';

mkdirSync(profile, { recursive: true });
const context = await chromium.launchPersistentContext(profile, {
  channel,
  headless: true,
  viewport: { width: 1440, height: 1000 },
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
});
try {
  await context.addInitScript(() => {
    let state = 0x12345678;
    Math.random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    Object.defineProperty(globalThis, '__resetRandom', {
      value: () => { state = 0x12345678; },
    });
  });
  const page = context.pages()[0] ?? await context.newPage();
  page.on('dialog', (dialog) => dialog.accept());
  page.on('crash', () => console.error('page crashed'));
  page.on('pageerror', (error) => console.error('page error:', error.message.slice(0, 300)));
  page.on('console', (message) => {
    if (message.type() === 'error' || /fallback|failed/i.test(message.text())) {
      const text = message.text();
      if (!text.includes('VerifyEachNodeIsAssignedToAnEp')) console.error('page:', text.slice(0, 300));
    }
  });
  await page.goto(`${base}/text-to-speech/?ui=en`, { waitUntil: 'load' });
  await page.waitForSelector('#tts-model option[value=supertonic]', { state: 'attached' });
  await page.selectOption('#tts-model', 'supertonic', { force: true });
  await page.selectOption('#tts-format', 'wav');
  await page.selectOption('#tts-language', 'en');
  const voice = await page.locator('#tts-voice option').first().getAttribute('value');
  if (voice) await page.selectOption('#tts-voice', voice, { force: true });
  const env = await page.evaluate(async () => {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    return {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: navigator.hardwareConcurrency,
      gpuAdapter: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description } : null,
    };
  });

  async function generate() {
    await page.fill('#tts-text', text);
    return page.evaluate(async () => {
      const button = document.getElementById('tts-generate-btn');
      const status = document.getElementById('tts-status');
      if (button.disabled) throw new Error(status.textContent || 'Generate disabled');
      window.__resetRandom?.();
      status.textContent = '';
      const start = performance.now();
      button.click();
      while (button.disabled || !status.textContent) {
        if (performance.now() - start > 600000) throw new Error('Timed out: ' + status.textContent);
        await new Promise((done) => setTimeout(done, 5));
      }
      const ms = performance.now() - start;
      const statusText = status.textContent.trim();
      if (!statusText.includes('audio is ready')) throw new Error(statusText);
      const href = document.getElementById('tts-download').href;
      const bytes = new Uint8Array(await (await fetch(href)).arrayBuffer());
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (value) => value.toString(16).padStart(2, '0')).join('');
      const view = new DataView(bytes.buffer);
      const sampleRate = view.getUint32(24, true);
      const samples = (bytes.byteLength - 44) / 2;
      return { ms: +ms.toFixed(1), status: statusText, bytes: bytes.byteLength, sampleRate, seconds: samples / sampleRate, sha256: digest };
    });
  }

  const cases = [];
  for (let i = 0; i < warmups; i += 1) {
    const result = await generate();
    cases.push({ kind: 'warmup', run: i + 1, ...result });
    console.error(`warmup ${i + 1}: ${result.ms} ms, ${result.seconds.toFixed(2)} s, ${result.sha256.slice(0, 12)}`);
  }
  for (let i = 0; i < runs; i += 1) {
    const result = await generate();
    cases.push({ kind: 'measured', run: i + 1, ...result });
    console.error(`run ${i + 1}: ${result.ms} ms, ${result.seconds.toFixed(2)} s, ${result.sha256.slice(0, 12)}`);
  }
  const report = {
    benchmark: 'tts-supertonic',
    label,
    model: 'supertonic',
    text,
    profile,
    base,
    browser: context.browser()?.version() ?? '',
    runs,
    warmups,
    env,
    cases,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await context.close();
}
