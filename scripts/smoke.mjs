/**
 * Browser smoke test of a built site: loads every route in a headless browser
 * and fails on any console error or uncaught page error, or when the page is
 * not cross-origin isolated (multi-threaded WASM needs it). Also prints the
 * media features the fast paths depend on, so a run in each engine shows
 * which tools fall back to FFmpeg there.
 *
 *   bun run build
 *   bun run preview --port 4174 --strictPort   (in another shell)
 *   bun scripts/smoke.mjs                       (SMOKE_URL to point elsewhere)
 *   SMOKE_BROWSER=firefox bun scripts/smoke.mjs (or webkit, for Safari's engine;
 *                                                bunx playwright install firefox webkit)
 *
 * Exits 1 with the failures listed, 0 when every route is clean.
 */
import { chromium, firefox, webkit } from 'playwright';

const BASE = (process.env.SMOKE_URL ?? 'http://localhost:4174/').replace(/\/?$/, '/');
const ROUTES = [
  '#/home', '#/transcribe', '#/tts', '#/audio', '#/video', '#/record', '#/tools',
  '#/tools?tool=video-watermark', '#/tools?tool=image-converter', '#/vision', '#/documents',
  '#/converter', '#/models', '#/history', '#/settings',
];
// Messages that are not app failures (headless has no GPU adapter or install prompt).
const IGNORED = [/beforeinstallprompt/i, /webgpu/i, /gpu adapter/i, /Failed to load resource: the server responded with a status of 404 \(Not Found\).*favicon/i];

const ENGINE = process.env.SMOKE_BROWSER ?? 'chromium';
const engines = { chromium, firefox, webkit };
if (!engines[ENGINE]) throw new Error(`SMOKE_BROWSER must be chromium, firefox or webkit, not ${ENGINE}.`);
const browser = await engines[ENGINE].launch();
console.log(`Browser: ${ENGINE} ${browser.version()}`);

// Features the fast paths use (missing ones fall back to FFmpeg or are hidden).
{
  const page = await browser.newPage();
  await page.goto(`${BASE}?ui=en#/home`, { waitUntil: 'load', timeout: 60_000 });
  const features = await page.evaluate(async () => {
    const video = async (codec) => typeof VideoEncoder !== 'undefined'
      && (await VideoEncoder.isConfigSupported({ codec, width: 1280, height: 720, bitrate: 2_000_000 }).catch(() => ({ supported: false }))).supported;
    const audio = async (codec) => typeof AudioEncoder !== 'undefined'
      && (await AudioEncoder.isConfigSupported({ codec, sampleRate: 48_000, numberOfChannels: 2, bitrate: 128_000 }).catch(() => ({ supported: false }))).supported;
    return {
      crossOriginIsolated,
      sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
      webgpu: 'gpu' in navigator,
      offscreenCanvas: typeof OffscreenCanvas !== 'undefined',
      fileSystemAccess: 'showSaveFilePicker' in window,
      opfs: Boolean(navigator.storage?.getDirectory),
      videoDecoder: typeof VideoDecoder !== 'undefined',
      'encode H.264': await video('avc1.42001f'),
      'encode H.265': await video('hvc1.1.6.L93.B0'),
      'encode VP9': await video('vp09.00.10.08'),
      'encode AV1': await video('av01.0.04M.08'),
      'encode AAC': await audio('mp4a.40.2'),
      'encode Opus': await audio('opus'),
    };
  }).catch((error) => ({ error: String(error).split(/\r?\n/)[0] }));
  console.log('Features: ' + Object.entries(features).map(([key, value]) => `${key} ${value === true ? 'yes' : value === false ? 'no' : value}`).join(' · '));
  await page.close();
}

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
