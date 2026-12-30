/**
 * Speech to text through the real Transcribe view: cold download, warm run,
 * cached on disk after a reload, and speed on 30 s, 5 min and 30 min.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174     (or the production preview with BENCH_URL)
 *   bun bench/perf-fixtures.ts --set full
 *   bun bench/models-stt.mjs --model moonshine-tiny --variant q8 --device webgpu,cpu --runs 3
 *
 * One temporary profile per model and device (deleted at the end), so the
 * first run is a true cold download. Pass --profile-dir <dir> to keep a
 * persistent profile per device for repeated incremental scoring. Phases come
 * from the UI: download panel visible, inference panel visible, and the
 * run-stats line the app prints (decode time, real-time factor, backend,
 * model load time).
 */
const { chromium } = await import(process.env.BENCH_PLAYWRIGHT ?? 'playwright');
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { characterErrorRate, SAMPLE_TRANSCRIPT, wordErrorRate } from '../src/app/benchmark.ts';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
};
const BASE = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const model = opt('model', 'moonshine-tiny');
const variant = opt('variant', '');
const devices = opt('device', 'webgpu,cpu').split(',');
const runs = Number(opt('runs', '3'));
const lengths = opt('lengths', '30s,5min,30min').split(',');
const cpu = Number(opt('cpu', '1'));
const GPU_ARGS = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'];
const fixture = (length) => resolve(`temp/perf/fixtures/speech-${length}.wav`);
const warmup = argv.includes('--warmup');
const portuguese = argv.includes('--pt-br');
const persistentProfile = opt('profile-dir', '') ? resolve(opt('profile-dir', '')) : '';
const corpusPath = opt('corpus', '');
const metrics = {
  wer: wordErrorRate,
  cer: characterErrorRate,
  false_trigger: (_reference, hypothesis) => hypothesis.trim() ? 1 : 0,
};
const corpus = corpusPath === 'jfk'
  ? [{ file: resolve('public/samples/jfk.wav'), reference: SAMPLE_TRANSCRIPT, metric: 'wer' }]
  : corpusPath ? await loadCorpus(corpusPath) : null;

async function loadCorpus(path) {
  const cases = await Bun.file(path).json();
  if (!Array.isArray(cases) || !cases.length) throw new Error('The corpus must contain at least one clip.');
  return cases.map((clip) => {
    const metric = clip?.metric ?? 'wer';
    if (typeof clip?.file !== 'string' || typeof clip.reference !== 'string' || !Object.hasOwn(metrics, metric)
      || (clip.language !== undefined && typeof clip.language !== 'string')
      || (clip.languageOptions !== undefined &&
        (!Array.isArray(clip.languageOptions) || clip.languageOptions.some((name) => typeof name !== 'string')))) {
      throw new Error('Each corpus clip must have a file, reference, and a valid WER or CER metric.');
    }
    metrics[metric](clip.reference, '');
    return { ...clip, metric, file: resolve(dirname(resolve(path)), clip.file) };
  });
}

const POLL = () => {
  window.__phase = { t0: 0, downloadFirst: null, downloadLast: null, inferenceFirst: null, inferenceLast: null };
  const visible = (id) => { const el = document.getElementById(id); return el && !el.classList.contains('hidden') && el.offsetParent !== null; };
  setInterval(() => {
    const p = window.__phase;
    if (!p.t0) return;
    const now = performance.now() - p.t0;
    if (visible('download-progress')) { p.downloadFirst ??= now; p.downloadLast = now; }
    if (visible('inference-progress')) { p.inferenceFirst ??= now; p.inferenceLast = now; }
  }, 25);
};

async function transcribe(page, file) {
  const importStart = Date.now();
  await page.setInputFiles('#file-input', file);
  const ready = await page.waitForFunction(() => {
    if (!document.getElementById('error-banner').classList.contains('hidden')) return 'error';
    if (!document.getElementById('transcribe-btn').disabled) return 'ready';
  }, null, { timeout: 60000 });
  if (await ready.jsonValue() === 'error') {
    return { text: '', stats: '', backend: null, words: 0, wallMs: Date.now() - importStart,
      error: (await page.locator('#error-banner').innerText()).trim().slice(0, 300) };
  }
  await page.evaluate(() => {
    const stats = document.getElementById('run-stats');
    stats.textContent = '';
    delete stats.dataset.decodeMs;
    delete stats.dataset.audioSeconds;
    window.__lt = [];
    window.__phase.downloadFirst = window.__phase.downloadLast = window.__phase.inferenceFirst = window.__phase.inferenceLast = null;
    window.__phase.t0 = performance.now();
    window.__usage0 = null;
    navigator.storage.estimate().then((e) => { window.__usage0 = e.usage; });
  });
  const start = Date.now();
  await page.click('#transcribe-btn');
  await page.waitForFunction(() => {
    const stats = document.getElementById('run-stats');
    const error = document.getElementById('error-banner');
    const status = document.getElementById('status-line');
    return !document.getElementById('transcribe-btn').disabled
      && ((!stats.classList.contains('hidden') && stats.textContent.trim())
      || !error.classList.contains('hidden') || status.textContent.startsWith('No speech was detected.'));
  }, null, { timeout: warmup ? 900_000 : 3 * 3600_000, polling: 100 });
  const wallMs = Date.now() - start;
  return page.evaluate(async (wallMs) => {
    const text = document.getElementById('transcript').value ?? '';
    const error = document.getElementById('error-banner');
    const backendLabel = document.getElementById('backend-badge').textContent;
    const usage = (await navigator.storage.estimate()).usage;
    const tasks = window.__lt ?? [];
    return {
      wallMs,
      decodeMs: Number(document.getElementById('run-stats').dataset.decodeMs),
      audioSeconds: Number(document.getElementById('run-stats').dataset.audioSeconds),
      stats: document.getElementById('run-stats').textContent.trim(),
      backend: /webgpu/i.test(backendLabel) ? 'webgpu' : /wasm/i.test(backendLabel) ? 'wasm' : null,
      error: error && !error.classList.contains('hidden') ? error.textContent.trim().slice(0, 300) : null,
      phase: { ...window.__phase, t0: undefined },
      words: (text.match(/\S+/g) ?? []).length,
      text,
      head: text.slice(0, 160),
      storageDeltaMB: window.__usage0 != null ? +((usage - window.__usage0) / 1048576).toFixed(1) : null,
      longTasks: tasks.length,
      longTaskMs: Math.round(tasks.reduce((s, t) => s + t, 0)),
      heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
    };
  }, wallMs);
}

function parseStats(stats) {
  const decode = /([\d.]+) s decode/.exec(stats)?.[1];
  const rtf = /([\d.]+)× real time/.exec(stats)?.[1];
  const load = /([\d.]+) s model load/.exec(stats)?.[1];
  return { decodeS: decode ? Number(decode) : null, realtimeX: rtf ? Number(rtf) : null, loadS: load ? Number(load) : null };
}

const results = [];
for (const device of devices) {
  const profile = persistentProfile ? join(persistentProfile, device) : mkdtempSync(join(tmpdir(), 'ls-stt-'));
  if (persistentProfile) mkdirSync(profile, { recursive: true });
  const context = await chromium.launchPersistentContext(profile, { channel: process.env.BENCH_CHANNEL, headless: true, args: GPU_ARGS, viewport: { width: 1440, height: 1000 } });
  try {
    if (warmup) await context.routeWebSocket('**/*', () => {}); // Ignore dev server reloads during the suite.
    await context.addInitScript(POLL);
    await context.addInitScript(() => {
      window.__lt = [];
      try { new PerformanceObserver((list) => window.__lt.push(...list.getEntries().map((e) => e.duration))).observe({ type: 'longtask' }); } catch {}
    });
    const page = context.pages()[0] ?? await context.newPage();
    page.on('dialog', (d) => d.accept());
    const cdp = await context.newCDPSession(page);
    if (cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
    const open = async (reload = false) => {
      const url = new URL(BASE);
      url.search = new URLSearchParams({ ui: 'en', model, ...(variant && { variant }), ...(device === 'cpu' && { cpu: '1' }) });
      url.hash = '/transcribe';
      if (reload) await page.reload({ waitUntil: 'load' });
      else await page.goto(url.href, { waitUntil: 'load' });
      await page.locator('#model-select option').first().waitFor({ state: 'attached' });
      await page.waitForFunction(({ model, variant }) => document.getElementById('model-select').value === model
        && (!variant || document.getElementById('variant-select').value === variant), { model, variant }, { timeout: 10000 });
    };
    await open();
    const env = await page.evaluate(async () => {
      const a = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
      return { userAgent: navigator.userAgent, crossOriginIsolated, hardwareConcurrency: navigator.hardwareConcurrency, gpuAdapter: a ? { vendor: a.info.vendor, architecture: a.info.architecture } : null };
    });
    const row = { model, variant: await page.locator('#variant-select').inputValue(), device, env, cpuThrottle: cpu, cases: [] };
    const record = async (label, length, clip) => {
      const { text, ...sample } = await transcribe(page, clip?.file ?? fixture(length));
      Object.assign(sample, parseStats(sample.stats));
      sample.outcome = sample.error ? 'error' : text.trim() ? 'transcript' : 'empty';
      sample.deviceMatched = sample.backend ? sample.backend === (device === 'cpu' ? 'wasm' : device) : null;
      if (clip) {
        sample.language = clip.language ?? '';
        sample.metric = clip.metric;
        sample.errorRate = sample.error ? null : metrics[clip.metric](clip.reference, text);
      }
      row.cases.push({ label, length, ...sample, text });
      console.error(`${model}/${row.variant} ${device} ${label} ${length}: wall ${sample.wallMs} ms · ${sample.stats || sample.outcome}${sample.error ? ' · ERROR ' + sample.error : ''}`);
      return sample;
    };
    if (corpus) {
      const language = portuguese ? await page.locator('#language-select').evaluate(select =>
        ['Brazilian Portuguese', 'Portuguese'].find(name => Array.from(select.options).some(o => o.value === name))
      ) : undefined;
      if (language) await page.selectOption('#language-select', language, { force: true });
      if (warmup) {
        const sample = await record('warmup', 'jfk', {
          file: resolve('public/samples/jfk.wav'), reference: SAMPLE_TRANSCRIPT, metric: 'wer',
        });
        if (sample.error) throw new Error(sample.error);
      }
      const promptOptions = await page.locator('#language-select option')
        .evaluateAll((options) => options.map((option) => option.value));
      for (const item of corpus) {
        const clip = language ? { ...item, language } : item;
        if (promptOptions.length) {
          const prompt = clip.languageOptions?.find((name) => promptOptions.includes(name))
            ?? (clip.language && promptOptions.includes(clip.language) ? clip.language : '');
          if (await page.inputValue('#language-select') !== prompt) {
            await page.selectOption('#language-select', prompt, { force: true });
          }
        }
        for (let run = 0; run < runs; run += 1) await record('quality', clip.file, clip);
      }
    } else {
      const cold = await record('cold', '30s');
      if (!cold.error) {
        await record('warm', '30s');
        await open(true);
        await record('disk-cached', '30s');
        for (const length of lengths) {
          for (let run = 0; run < (length === '30min' ? Math.min(runs, 3) : runs); run += 1) await record('speed', length);
        }
      }
    }
    results.push(row);
  } finally {
    await context.close();
    if (!persistentProfile) {
      try { rmSync(profile, { recursive: true, force: true }); } catch { await new Promise((r) => setTimeout(r, 2000)); try { rmSync(profile, { recursive: true, force: true }); } catch { console.error('could not delete', profile); } }
    }
  }
}

mkdirSync('temp/perf/results', { recursive: true });
const name = `temp/perf/results/${portuguese ? 'pt-br-' : ''}${warmup ? 'warm-' : ''}stt-${model}-${variant || 'default'}${corpus ? '-quality' : ''}${cpu > 1 ? `-cpu${cpu}` : ''}.json`;
writeFileSync(opt('output', name), JSON.stringify({ benchmark: 'stt', corpus: corpusPath || null, base: BASE, results }, null, 2));
console.log(JSON.stringify(results.map((r) => ({ device: r.device, cases: r.cases.map(({ phase, head, text, storageDeltaMB, longTasks, longTaskMs, heapMB, stats, ...sample }) => sample) })), null, 2));
