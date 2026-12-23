/**
 * Repeatable local-weight ASR benchmark through the real Transcribe view.
 *
 * Routes Hugging Face model file requests to a local directory so runs do not
 * depend on the network. Use the same fixture, browser, device and runs before
 * and after a change, then compare `decodeMs` and the exact transcript.
 *
 *   bun bench/asr-local.mjs --model cohere-transcribe-2-nano --local temp/nano \
 *     --fixture temp/perf/fixtures/speech-30s.wav --runs 3 --output temp/perf/results/asr-local-cohere.json
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
};
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const model = opt('model', 'cohere-transcribe-2-nano');
const local = resolve(opt('local', 'temp/nano'));
const fixture = resolve(opt('fixture', 'temp/perf/fixtures/speech-30s.wav'));
const runs = Number(opt('runs', '3'));
const warmups = Number(opt('warmups', '1'));
const variant = opt('variant', '');
const cpu = argv.includes('--cpu');
const label = opt('label', 'run');
const output = opt('output', `temp/perf/results/asr-local-${model}-${label}.json`);
const channel = process.env.BENCH_CHANNEL ?? 'msedge';
const args = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'];

const MIME = { '.json': 'application/json', '.js': 'text/javascript' };
function localFile(pathname) {
  const match = /\/resolve\/[^/]+\/(.+)$/.exec(pathname);
  if (!match) return null;
  const file = join(local, match[1].replaceAll('/', '\\'));
  return existsSync(file) && statSync(file).isFile() ? file : null;
}

const browser = await chromium.launch({ channel, headless: true, args });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.route('https://huggingface.co/**', async (route) => {
    const request = route.request();
    const file = localFile(new URL(request.url()).pathname);
    if (!file) {
      await route.fulfill({ status: 404, body: 'missing local model file' });
      return;
    }
    const data = readFileSync(file);
    const headers = {
      'content-type': MIME[file.slice(file.lastIndexOf('.')).toLowerCase()] ?? 'application/octet-stream',
      'access-control-allow-origin': '*',
      'access-control-expose-headers': 'content-length, content-range, accept-ranges',
      'cross-origin-resource-policy': 'cross-origin',
      'accept-ranges': 'bytes',
    };
    if (request.method() === 'HEAD') {
      await route.fulfill({ status: 200, headers: { ...headers, 'content-length': String(data.length) } });
      return;
    }
    const range = request.headers()['range'];
    if (range) {
      const match = /bytes=(\d+)-(\d*)/.exec(range);
      if (!match) {
        await route.fulfill({ status: 416, headers });
        return;
      }
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
      await route.fulfill({
        status: 206,
        headers: {
          ...headers,
          'content-range': `bytes ${start}-${end}/${data.length}`,
          'content-length': String(end - start + 1),
        },
        body: data.subarray(start, end + 1),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: { ...headers, 'content-length': String(data.length) },
      body: data,
    });
  });
  const page = await context.newPage();
  page.on('dialog', (dialog) => dialog.accept());
  const url = new URL('/transcribe/', base);
  url.search = new URLSearchParams({
    ui: 'en',
    model,
    ...(variant && { variant }),
    ...(cpu && { cpu: '1' }),
  }).toString();
  await page.goto(url.href, { waitUntil: 'load' });
  await page.waitForSelector('#model-select option', { state: 'attached' });
  await page.waitForFunction(({ model, variant }) => {
    const select = document.getElementById('model-select');
    const variantSelect = document.getElementById('variant-select');
    return select?.value === model && (!variant || variantSelect?.value === variant);
  }, { model, variant }, { timeout: 15000 });
  await page.setInputFiles('#file-input', fixture);
  await page.waitForFunction(() => !document.getElementById('transcribe-btn').disabled, null, { timeout: 60000 });

  const settings = await page.evaluate(() => ({
    model: document.getElementById('model-select').value,
    variant: document.getElementById('variant-select').value,
    cpu: document.getElementById('force-cpu').checked,
    language: document.getElementById('language-select').value,
  }));
  const env = await page.evaluate(async () => {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    return {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: navigator.hardwareConcurrency,
      gpuAdapter: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description } : null,
    };
  });

  async function transcribe() {
    const wallStart = Date.now();
    await page.evaluate(() => {
      const stats = document.getElementById('run-stats');
      stats.textContent = '';
      delete stats.dataset.decodeMs;
      delete stats.dataset.audioSeconds;
    });
    await page.click('#transcribe-btn');
    await page.waitForFunction(() => {
      const error = document.getElementById('error-banner');
      if (!error.classList.contains('hidden')) return 'error';
      const stats = document.getElementById('run-stats');
      return !document.getElementById('transcribe-btn').disabled && stats.dataset.decodeMs && stats.textContent.trim() ? 'done' : false;
    }, null, { timeout: 600000, polling: 50 });
    const wallMs = Date.now() - wallStart;
    return page.evaluate((wallMs) => {
      const stats = document.getElementById('run-stats');
      const error = document.getElementById('error-banner');
      return {
        wallMs,
        decodeMs: Number(stats.dataset.decodeMs),
        audioSeconds: Number(stats.dataset.audioSeconds),
        stats: stats.textContent.trim(),
        transcript: document.getElementById('transcript').value ?? '',
        backend: document.getElementById('backend-badge').textContent.trim(),
        error: !error.classList.contains('hidden') ? error.textContent.trim().slice(0, 400) : null,
        heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
      };
    }, wallMs);
  }

  const cases = [];
  for (let i = 0; i < warmups; i += 1) {
    const result = await transcribe();
    cases.push({ kind: 'warmup', run: i + 1, ...result });
    console.error(`warmup ${i + 1}: ${result.decodeMs} ms${result.error ? ' ERROR ' + result.error : ''}`);
  }
  for (let i = 0; i < runs; i += 1) {
    const result = await transcribe();
    cases.push({ kind: 'measured', run: i + 1, ...result });
    console.error(`run ${i + 1}: ${result.decodeMs} ms, ${result.transcript.length} chars${result.error ? ' ERROR ' + result.error : ''}`);
  }

  const report = {
    benchmark: 'asr-local',
    label,
    model,
    variant,
    fixture,
    fixtureBytes: statSync(fixture).size,
    local,
    base,
    browser: browser.version(),
    runs,
    warmups,
    env,
    settings,
    cases,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
