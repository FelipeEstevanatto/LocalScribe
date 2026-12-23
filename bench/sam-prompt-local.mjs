/**
 * Repeatable SAM 3 click-to-select benchmark through the Vision view.
 * Uses a persistent browser profile so the model is cached across runs.
 *
 *   bun bench/sam-prompt-local.mjs --runs 3 \
 *     --profile temp/perf/models/sam-profile \
 *     --output temp/perf/results/sam-prompt.json
 */
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
};
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const profile = resolve(opt('profile', 'temp/perf/models/sam-profile'));
const image = resolve(opt('image', 'temp/perf/fixtures/image-1mp.jpg'));
const runs = Number(opt('runs', '3'));
const label = opt('label', 'run');
const output = opt('output', `temp/perf/results/sam-prompt-${label}.json`);
const channel = process.env.BENCH_CHANNEL ?? 'msedge';

mkdirSync(profile, { recursive: true });
const context = await chromium.launchPersistentContext(profile, {
  channel,
  headless: true,
  viewport: { width: 1480, height: 1000 },
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
});
try {
  const page = context.pages()[0] ?? await context.newPage();
  page.on('dialog', (dialog) => dialog.accept());
  page.on('pageerror', (error) => console.error('page error:', error.message.slice(0, 300)));
  await page.goto(`${base}/?ui=en#/vision`, { waitUntil: 'load' });
  await page.waitForSelector('[data-vision-task="select-object"]');
  await page.click('[data-vision-task="select-object"]');
  await page.setInputFiles('#vision-input', image);
  await page.waitForFunction(() => /Image ready|Could not/.test(document.getElementById('vision-status')?.textContent ?? ''), null, { timeout: 30000 });
  const env = await page.evaluate(async () => {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    return {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: navigator.hardwareConcurrency,
      gpuAdapter: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture } : null,
    };
  });

  async function measure(action) {
    await page.evaluate(() => { document.getElementById('vision-status').textContent = ''; });
    const start = Date.now();
    await action();
    await page.waitForFunction(() => /Result ready|failed|Timed out/.test(document.getElementById('vision-status')?.textContent ?? ''), null, { timeout: 600000, polling: 10 });
    const ms = Date.now() - start;
    const result = await page.evaluate((ms) => ({
      ms,
      status: document.getElementById('vision-status')?.textContent?.trim() ?? '',
      summary: document.getElementById('vision-summary')?.textContent?.trim() ?? '',
      caption: document.getElementById('vision-caption')?.textContent?.trim() ?? '',
    }), ms);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 60000 }),
      page.click('#vision-download'),
    ]);
    const path = await download.path();
    const data = path ? readFileSync(path) : Buffer.alloc(0);
    return {
      ...result,
      download: {
        filename: download.suggestedFilename(),
        bytes: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      },
    };
  }

  const cases = [];
  const initial = await measure(() => page.click('#vision-run'));
  cases.push({ kind: 'cold', ...initial });
  console.error(`cold: ${initial.ms} ms ${initial.summary} ${initial.download.sha256.slice(0, 12)}`);

  const box = await page.locator('#vision-canvas').boundingBox();
  if (!box) throw new Error('Missing vision canvas');
  const positions = [[0.42, 0.48], [0.58, 0.52], [0.5, 0.4], [0.46, 0.55]];
  for (let i = 0; i < runs; i += 1) {
    const [fx, fy] = positions[i % positions.length];
    const result = await measure(() => page.mouse.click(box.x + box.width * fx, box.y + box.height * fy));
    cases.push({ kind: 'click', run: i + 1, ...result });
    console.error(`click ${i + 1}: ${result.ms} ms ${result.summary} ${result.download.sha256.slice(0, 12)}`);
  }
  const report = {
    benchmark: 'sam-prompt',
    label,
    profile,
    image,
    base,
    browser: context.browser()?.version() ?? '',
    runs,
    env,
    cases,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await context.close();
}
