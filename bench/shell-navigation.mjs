/**
 * Sidebar click dispatch and double-rAF latency on the production app.
 * Start `bun run preview --host 127.0.0.1 --port 4173` after building.
 * Run `bun bench/shell-navigation.mjs baseline 20` on each build with a distinct label.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const base = process.env.BENCH_URL ?? 'http://127.0.0.1:4173';
const label = process.argv[2] ?? 'baseline';
const runs = Number(process.argv[3] ?? 12);
if (!/^[\w-]+$/.test(label) || !Number.isSafeInteger(runs) || runs < 1) {
  throw new Error('Provide an output label and a positive number of runs.');
}
const browser = await chromium.launch({
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
});
const samples = [];
try {
  for (let run = 0; run <= runs; run += 1) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}/?ui=en#/home`, { waitUntil: 'load' });
    await page.locator('#sidebar [data-view-link="home"][aria-current="page"]').waitFor();
    await page.evaluate(() => {
      window.measureRoute = Promise.resolve(null);
      let dispatchStart = 0;
      let dispatchMs = 0;
      document.addEventListener('click', (event) => {
        const link = event.target.closest('#sidebar [data-view-link]');
        if (!link) return;
        const start = performance.now();
        dispatchStart = start;
        const from = window.scrollY;
        window.measureRoute = new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve({
            view: document.body.dataset.view,
            frameMs: performance.now() - start,
            dispatchMs,
            from,
            to: window.scrollY,
          })));
        });
      }, true);
      document.addEventListener('click', (event) => {
        if (event.target.closest('#sidebar [data-view-link]')) dispatchMs = performance.now() - dispatchStart;
      });
    });
    for (const [index, route] of ['models', 'history', 'settings', 'models', 'home'].entries()) {
      await page.locator(`#sidebar [data-view-link="${route}"]`).click();
      const sample = await page.evaluate(() => window.measureRoute);
      if (sample?.view !== route) throw new Error(`Navigation to ${route} did not render.`);
      if (route === 'models') await page.locator('#downloaded-models').filter({ hasText: 'Nothing downloaded yet' }).waitFor();
      if (index === 3) {
        await page.evaluate(() => window.scrollTo({ top: 300, behavior: 'instant' }));
        await page.waitForFunction(() => window.scrollY > 0);
      }
      if (route === 'home') await page.waitForFunction(() => window.scrollY === 0);
      if (run) samples.push({ run, ...sample });
    }
    if (errors.length) throw new Error(errors.join('\n'));
    await context.close();
  }
  const percentile = (values, p) => {
    const sorted = values.slice().sort((a, b) => a - b);
    return +sorted[Math.ceil(sorted.length * p) - 1].toFixed(1);
  };
  const journeys = ['cold-models', 'history', 'settings', 'warm-models', 'home'];
  const summary = journeys.map((journey, index) => {
    const group = samples.filter((_, sampleIndex) => sampleIndex % journeys.length === index);
    const times = group.map(({ frameMs }) => frameMs);
    const dispatch = group.map(({ dispatchMs }) => dispatchMs);
    return { journey, p50: percentile(times, .5), p95: percentile(times, .95), dispatchP50: percentile(dispatch, .5), dispatchP95: percentile(dispatch, .95), scrolled: group.filter(({ from }) => from > 0).length };
  });
  const report = { browser: browser.version(), base, runs, summary, samples };
  mkdirSync('temp/perf/goal-audit', { recursive: true });
  writeFileSync(`temp/perf/goal-audit/navigation-${label}.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(summary));
} finally {
  await browser.close();
}
