// Run against the Vite dev server. Use an isolated Chromium filesystem in
// place of the OS picker so this test never touches a user's real folders.
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  await page.addInitScript(() => {
    navigator.storage.estimate = async () => ({ quota: 2 ** 31, usage: 2 ** 31 });
    window.showDirectoryPicker = async () => (await navigator.storage.getDirectory())
      .getDirectoryHandle('Test drive', { create: true });
  });
  let downloads = 0;
  await page.route('https://huggingface.co/**', async route => {
    const head = route.request().method() === 'HEAD';
    if (!head) downloads++;
    await route.fulfill({
      status: head ? 200 : 206,
      headers: { 'access-control-allow-origin': '*', 'content-length': '4', 'content-type': 'application/octet-stream' },
      body: head ? '' : 'a\nb\n',
    });
  });
  await page.goto(new URL('models/', process.env.SMOKE_URL || 'http://localhost:5174/').href);
  const storage = () => page.click('[data-model-section="engine-storage"]');
  const location = page.locator('#model-folder-location');
  const folder = async () => page.waitForFunction(() =>
    document.querySelector('#model-folder-location').textContent.includes('Test drive / LocalScribe Models'));
  const choose = async () => {
    await page.click('#model-folder-choose');
    await folder();
  };
  await storage();
  await choose();
  await page.reload();
  await storage();
  await folder();
  expect(await page.innerText('#engine-storage-summary')).toContain('2.15 GB');

  // Fake model bytes fail at inference initialization. All download, cache
  // and worker paths before that point are real, with zero reported space.
  const download = async () => {
    await page.click('[data-model-section="models"]');
    await page.evaluate(() => {
      const select = document.querySelector('#model-select');
      select.value = 'parakeet-redux';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.click('#preload-btn');
    await page.waitForSelector('#preload-btn:enabled');
    await storage();
    await page.waitForSelector('[data-clear-model="parakeet-redux"]');
  };
  await download();
  expect(downloads).toBe(5);
  expect(await location.innerText()).toContain('20 B');
  expect(await page.evaluate(async () => (await (await caches.open('fluid-speech-pro-cache')).keys()).length)).toBe(0);
  await page.reload();
  await download();
  expect(downloads).toBe(5);

  // Simulate access expiring between visits. Only a click can renew it.
  await page.evaluate(() => {
    const prototype = FileSystemDirectoryHandle.prototype;
    const query = prototype.queryPermission;
    prototype.queryPermission = async () => 'prompt';
    prototype.requestPermission = async () => {
      prototype.queryPermission = query;
      return 'granted';
    };
  });
  await storage();
  await page.click('#model-folder-reconnect');
  await folder();
  await page.waitForSelector('[data-clear-model="parakeet-redux"]');
  const inventory = await page.evaluate(async () => {
    const { modelFolder, openSpeechCache } = await import('/src/asr/model-folder.ts');
    const { resolveModelFiles } = await import('/src/asr/catalog.ts');
    const { scanModelCaches } = await import('/src/asr/model.ts');
    const { directory } = await modelFolder();
    const cache = await openSpeechCache('transformers', directory);
    const specs = resolveModelFiles('moonshine-tiny', 'fp32', false);
    await cache.browser.put(specs[0].url, new Response('config'));
    for (const spec of specs.slice(1)) await cache.put(spec.url, new Response('file'));
    const request = { modelId: 'moonshine-tiny', variantId: 'fp32', clean: false };
    const scan = await scanModelCaches([request, request]);
    const other = await directory.getFileHandle('unrelated.txt', { create: true });
    return [scan.total, scan.folderBytes, scan.statuses[0].cached, await (await cache.match(specs[0].url)).text(), other.name];
  });
  expect(inventory).toEqual([30, 24, true, 'config', 'unrelated.txt']);
  await page.click('#model-folder-disconnect');
  await page.waitForFunction(() => document.querySelector('#model-folder-location').textContent === 'Browser storage');
  await page.waitForSelector('[data-clear-model="parakeet-redux"]', { state: 'detached' });
  await choose();
  await page.waitForSelector('[data-clear-model="parakeet-redux"]');
  page.once('dialog', dialog => dialog.accept());
  await page.click('#clear-all-cache-btn');
  await page.waitForFunction(() => !document.querySelector('#clear-all-cache-btn').disabled);
  await page.waitForSelector('[data-clear-model="parakeet-redux"]');
  page.once('dialog', dialog => dialog.accept());
  await page.click('[data-clear-model="parakeet-redux"]');
  await page.waitForSelector('[data-clear-model="parakeet-redux"]', { state: 'detached' });
  expect(await page.evaluate(async () => {
    const { modelFolder, folderFiles } = await import('/src/asr/model-folder.ts');
    const { directory } = await modelFolder();
    return [(await folderFiles(directory, 'speech')).size, (await folderFiles(directory, 'transformers')).size,
      (await directory.getFileHandle('unrelated.txt')).name];
  })).toEqual([0, 6, 'unrelated.txt']);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.locator('#engine-storage').scrollIntoViewIfNeeded();
  if (process.env.STORAGE_SHOT) await page.screenshot({ path: 'temp/folder-small.png' });
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.click('#model-folder-disconnect');
  await page.waitForFunction(() => document.querySelector('#model-folder-location').textContent === 'Browser storage');
  await page.evaluate(() => { window.showDirectoryPicker = undefined; });
  await storage();
  await page.waitForSelector('#model-folder-choose', { state: 'hidden' });
  expect(await page.innerText('#model-folder-note')).toContain('unavailable');
  await download();
  expect(downloads).toBe(10);
  expect(await page.evaluate(async () => (await (await caches.open('fluid-speech-pro-cache')).keys()).length)).toBe(10);
  // Move real cached chunks and a Transformers file. A same-length conflict
  // must preserve both the original browser data and the different disk copy.
  await page.reload();
  await storage();
  await choose();
  await page.evaluate(async () => {
    const { modelFolder, openSpeechCache } = await import('/src/asr/model-folder.ts');
    const { resolveModelFiles } = await import('/src/asr/catalog.ts');
    const { directory } = await modelFolder();
    const cache = await openSpeechCache('transformers', directory);
    const [config, conflict] = resolveModelFiles('moonshine-tiny', 'fp32', false);
    const partial = resolveModelFiles('cohere-transcribe-2', 'q4f16', false)[1];
    const browser = await caches.open('fluid-speech-pro-cache');
    await browser.put(partial.url + '::chunk:0', new Response('partial'));
    await cache.browser.put(config.url, new Response('config'));
    await cache.browser.put(conflict.url, new Response('diff'));
    await cache.browser.put('https://example.org/runtime.wasm', new Response('runtime'));
  });
  const move = '#model-folder-move';
  const moveStatus = '#model-folder-move-status';
  page.once('dialog', dialog => dialog.dismiss());
  await page.click(move);
  expect(await page.isVisible(moveStatus)).toBe(false);
  page.once('dialog', dialog => dialog.accept());
  await page.click(move);
  await page.waitForFunction(id => document.querySelector(id).textContent.includes('incomplete'), moveStatus);
  expect(await page.evaluate(async () => {
    const { modelFolder, openSpeechCache } = await import('/src/asr/model-folder.ts');
    const { resolveModelFiles } = await import('/src/asr/catalog.ts');
    const { directory } = await modelFolder();
    const cache = await openSpeechCache('transformers', directory);
    const key = resolveModelFiles('moonshine-tiny', 'fp32', false)[1].url;
    const disk = await (await cache.match(key)).text();
    const source = await (await cache.browser.match(key)).text();
    await cache.browser.put(key, new Response(disk));
    return [disk, source, (await (await caches.open('fluid-speech-pro-cache')).keys()).length];
  })).toEqual(['file', 'diff', 11]);
  page.once('dialog', dialog => dialog.accept());
  await page.click(move);
  await page.waitForFunction(id => document.querySelector(id).textContent.includes('Moved to folder'), moveStatus);
  await page.waitForSelector(move, { state: 'hidden' });
  expect(await page.evaluate(async () => {
    const speech = await caches.open('fluid-speech-pro-cache');
    const transformers = await caches.open('transformers-cache');
    return [(await speech.keys()).length, (await transformers.keys()).map(key => key.url)];
  })).toEqual([0, ['https://example.org/runtime.wasm']]);
  await page.reload();
  await download();
  expect(downloads).toBe(10);
  expect(await page.evaluate(async () => {
    const { getModelCacheStatus } = await import('/src/asr/model.ts');
    const partial = await getModelCacheStatus('cohere-transcribe-2', 'q4f16', false);
    return [partial.cached, partial.folderBytes];
  })).toEqual([false, 7]);
  expect(errors).toEqual([]);
  console.log('Model storage, worker downloads, offline reuse, totals and scoped deletion passed.');
} finally {
  await browser.close();
}
