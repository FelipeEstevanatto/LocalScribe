/**
 * Browser smoke test of a built site: loads every route in headless Chromium
 * and fails on any console error or uncaught page error, or when the page is
 * not cross-origin isolated (multi-threaded WASM needs it).
 *
 *   bun run build
 *   bun run preview --port 4174 --strictPort   (in another shell)
 *   bun scripts/smoke.mjs                       (SMOKE_URL to point elsewhere)
 *
 * Exits 1 with the failures listed, 0 when every route is clean.
 */
import { chromium } from 'playwright';

const BASE = (process.env.SMOKE_URL ?? 'http://localhost:4174/').replace(/\/?$/, '/');
const ROUTES = [
  '#/home', '#/transcribe', '#/tts', '#/audio', '#/video', '#/record', '#/tools',
  '#/tools?tool=video-watermark', '#/tools?tool=image-converter', '#/vision', '#/documents',
  '#/converter', '#/models', '#/history', '#/settings',
];
// Messages that are not app failures (headless has no GPU adapter or install prompt).
const IGNORED = [/beforeinstallprompt/i, /webgpu/i, /gpu adapter/i, /Failed to load resource: the server responded with a status of 404 \(Not Found\).*favicon/i];

const browser = await chromium.launch();
const failures = [];
for (const route of ROUTES) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const problems = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && !IGNORED.some((pattern) => pattern.test(message.text()))) problems.push(`console: ${message.text().slice(0, 200)}`);
  });
  page.on('pageerror', (error) => problems.push(`page error: ${String(error).slice(0, 200)}`));
  try {
    await page.goto(`${BASE}?ui=en${route}`, { waitUntil: 'load', timeout: 60_000 });
    await page.waitForTimeout(1500);
    const state = await page.evaluate(() => ({ isolated: crossOriginIsolated, headings: document.querySelectorAll('h1').length }));
    if (!state.isolated) problems.push('not cross-origin isolated');
    if (!state.headings) problems.push('no h1 rendered');
  } catch (error) {
    problems.push(`load failed: ${String(error).split('\n')[0]}`);
  }
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${route}${problems.length ? '\n  ' + problems.join('\n  ') : ''}`);
  if (problems.length) failures.push(route);
  await page.close();
}
await browser.close();
if (failures.length) {
  console.error(`${failures.length} of ${ROUTES.length} routes failed.`);
  process.exit(1);
}
console.log(`All ${ROUTES.length} routes loaded cleanly.`);
