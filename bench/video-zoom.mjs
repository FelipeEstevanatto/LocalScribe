/**
 * Profiles eight zoom steps in the real editor and records their frame times.
 * Use the fixture directory printed by `bun run bench:video`.
 * Run `bun bench/video-zoom.mjs baseline <fixture-directory> 12`.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const label = process.argv[2] ?? 'baseline';
const media = process.argv[3] ?? 'temp/perf/goal-audit/video-zoom-fixtures';
const runs = Number(process.argv[4] ?? 12);
if (!/^[\w-]+$/.test(label) || !Number.isSafeInteger(runs) || runs < 1) {
  throw new Error('Provide an output label and a positive number of runs.');
}
mkdirSync('temp/perf/goal-audit', { recursive: true });
const browser = await chromium.launch();
try {
  const samples = [];
  for (let run = 0; run <= runs; run += 1) {
    const context = await browser.newContext({ viewport: { width: 1480, height: 1000 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await page.goto(`${base}/?ui=en#/video`);
    await page.locator('#video-ruler').waitFor();
    await page.waitForFunction(() => document.getElementById('video-export-main').disabled);
    await page.setInputFiles('#video-media-input', ['clip-a.mp4', 'clip-b.mp4'].map((file) => join(media, file)));
    await page.waitForFunction(() => document.querySelectorAll('.vt-filmstrip').length >= 2 && document.querySelectorAll('.vt-clip-audio canvas:not(.vt-wave-detail)').length >= 2 && document.getElementById('video-preview').readyState >= 2);
    if (!run) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.start');
    }
    const sample = await page.evaluate(async () => {
      const button = document.querySelector('#video-zoom-in');
      const steps = [];
      const tasks = [];
      const observer = new PerformanceObserver((list) => tasks.push(...list.getEntries().map(({ duration }) => duration)));
      observer.observe({ type: 'longtask' });
      for (let index = 0; index < 8; index += 1) {
        const start = performance.now();
        button.click();
        const dispatchMs = performance.now() - start;
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        steps.push({ dispatchMs, frameMs: performance.now() - start });
      }
      observer.disconnect();
      return {
        steps, tasks,
        zoom: document.querySelector('#video-zoom')?.value,
        width: document.querySelector('#video-content')?.style.width,
        clips: document.querySelectorAll('.vt-clip').length,
      };
    });
    if (!run) {
      const { profile } = await cdp.send('Profiler.stop');
      writeFileSync(`temp/perf/goal-audit/video-zoom-${label}.cpuprofile`, JSON.stringify(profile));
      const nodes = new Map(profile.nodes.map((node) => [node.id, node.callFrame]));
      const self = new Map();
      for (const [index, id] of profile.samples.entries()) self.set(id, (self.get(id) ?? 0) + profile.timeDeltas[index]);
      const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([id, us]) => {
        const { functionName, url, lineNumber } = nodes.get(id);
        return { functionName, url: url.split('/').at(-1), line: lineNumber + 1, ms: +(us / 1000).toFixed(1) };
      });
      console.log(JSON.stringify({ top }));
    } else {
      samples.push(sample);
    }
    await context.close();
  }
  const summary = Object.fromEntries(['dispatchMs', 'frameMs'].map((key) => {
    const values = samples.map(({ steps }) => steps.reduce((sum, step) => sum + step[key], 0)).sort((a, b) => a - b);
    return [key, { p50: +values[Math.ceil(runs * .5) - 1].toFixed(1), p95: +values[Math.ceil(runs * .95) - 1].toFixed(1) }];
  }));
  writeFileSync(`temp/perf/goal-audit/video-zoom-${label}.json`, JSON.stringify({ base, browser: browser.version(), media, runs, summary, samples }, null, 2));
  console.log(JSON.stringify(summary));
} finally {
  await browser.close();
}
