/**
 * Measures Phonon streaming and the browser's Web Audio context lifecycle.
 * The player keeps one shared AudioContext per sample rate, so the
 * `liveAfterDrain` summary should be 1 after the first generation rather than
 * dropping to 0. Run `bun bench/tts-stream.mjs baseline 5` against the dev
 * server on port 5174. Use a different label for the follow-up run.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const label = process.argv[2] ?? 'baseline';
const runs = Number(process.argv[3] ?? 5);
if (!/^[\w-]+$/.test(label) || !Number.isSafeInteger(runs) || runs < 1) {
  throw new Error('Provide an output label and a positive number of runs.');
}
mkdirSync('temp/perf/goal-audit', { recursive: true });

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(error.message));
  const cdp = await context.newCDPSession(page);
  const contexts = new Map();
  cdp.on('WebAudio.contextCreated', ({ context }) => contexts.set(context.contextId, context.contextState));
  cdp.on('WebAudio.contextChanged', ({ context }) => contexts.set(context.contextId, context.contextState));
  cdp.on('WebAudio.contextWillBeDestroyed', ({ contextId }) => contexts.delete(contextId));
  await cdp.send('WebAudio.enable');
  await cdp.send('Performance.enable');

  await page.addInitScript(() => {
    window.streamProbe = null;
    document.addEventListener('click', (event) => {
      if (event.target.closest('#tts-generate-btn')) window.streamProbe = { start: performance.now(), sources: [], longTasks: [] };
    }, true);
    new PerformanceObserver((list) => {
      for (const { startTime, duration } of list.getEntries()) {
        if (startTime >= window.streamProbe?.start) window.streamProbe.longTasks.push(duration);
      }
    }).observe({ type: 'longtask' });
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      const probe = window.streamProbe;
      if (probe) {
        const delay = Math.max(0, (args[0] ?? 0) - this.context.currentTime) * 1000;
        const source = { scheduledMs: performance.now() - probe.start + delay, ended: false };
        probe.sources.push(source);
        this.addEventListener('ended', () => { source.ended = true; }, { once: true });
      }
      return start.apply(this, args);
    };
  });

  await page.goto(`${base}/?ui=en#/tts`, { waitUntil: 'load' });
  await page.selectOption('#tts-model', 'phonon');
  await page.selectOption('#tts-format', 'wav');
  const samples = [];
  for (let run = 0; run <= runs; run += 1) {
    await page.fill('#tts-text', 'Local speech tools help me edit recordings and keep every file on my device.');
    await page.evaluate(() => { document.getElementById('tts-status').textContent = ''; });
    console.error(`Starting generation ${run}`);
    await page.locator('#tts-generate-btn').click();
    try {
      await page.waitForFunction(() => /audio is ready|error|failed|could not|not available/i.test(document.getElementById('tts-status').textContent), null, { timeout: 90000 });
    } catch (error) {
      const progress = await page.locator('#tts-progress-label').textContent();
      const status = await page.locator('#tts-status').textContent();
      throw new Error(`Generation ${run}: ${status || progress}`, { cause: error });
    }
    const ready = await page.evaluate(async () => {
      const ms = performance.now() - window.streamProbe.start;
      const status = document.querySelector('#tts-status').textContent;
      const audio = document.querySelector('#tts-audio');
      if (!/audio is ready/i.test(status)) throw new Error(status);
      const buffer = await (await fetch(audio.src)).arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
      return { ms, bytes: buffer.byteLength, sha256: [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('') };
    });
    await page.waitForFunction(() => window.streamProbe.sources.length && window.streamProbe.sources.every((source) => source.ended), null, { timeout: 30000 });
    await page.waitForTimeout(200);
    const audio = await page.evaluate(() => window.streamProbe);
    const metrics = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
    samples.push({ run, ready, audio, openContexts: [...contexts.values()].filter((state) => state !== 'closed').length, heapMB: +(metrics.JSHeapUsedSize / 1048576).toFixed(1) });
  }
  const quantile = (values, p) => {
    const sorted = values.slice().sort((a, b) => a - b);
    return +sorted[Math.ceil(sorted.length * p) - 1].toFixed(1);
  };
  const warm = samples.slice(1);
  const summary = Object.fromEntries(Object.entries({ readyMs: warm.map(({ ready }) => ready.ms), firstScheduledMs: warm.map(({ audio }) => audio.sources[0].scheduledMs), liveAfterDrain: warm.map(({ openContexts }) => openContexts) }).map(([metric, values]) => [metric, { p50: quantile(values, .5), p95: quantile(values, .95) }]));
  if (label === 'baseline') {
    const download = page.waitForEvent('download');
    await page.locator('#tts-download').click();
    await (await download).saveAs('temp/perf/goal-audit/tts-reference.wav');
  }
  writeFileSync(`temp/perf/goal-audit/tts-stream-${label}.json`, JSON.stringify({ base, browser: browser.version(), runs, summary, samples }, null, 2));
  console.log(JSON.stringify(summary));
} finally {
  await browser.close();
}
