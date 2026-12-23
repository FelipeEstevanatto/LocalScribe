/** Browser regression for Matroska import, AC-3 waveforms and original PGS pixels. */
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { writePgsTrack } from '../../src/video/pgs-subtitles.ts';
import { matroskaAudioBytes } from '../../src/video/matroska-subtitles.ts';
import { installPreviewMeter } from '../../bench/preview-meter.mjs';

const base = (process.env.SMOKE_URL ?? 'http://127.0.0.1:4174/').replace(/\/?$/, '/');
const directory = await mkdtemp(join(tmpdir(), 'localscribe-mkv-'));
const subtitles = join(directory, 'captions.sup');
const movie = join(directory, 'ac3-pgs.mkv');
const audioOnly = join(directory, 'selected-audio.mka');
let browser;
try {
  const rle = new Uint8Array(26 * 6);
  for (let row = 0; row < 26; row += 1) rle.set([0, 0xc0, 120, 1, 0, 0], row * 6);
  const track = writePgsTrack([{
    start: 0.6, end: 2.2,
    pgs: {
      data: new Blob([rle]),
      frame: {
        start: 0.6, end: 2.2, width: 320, height: 180,
        palette: [1, 235, 128, 128, 255],
        images: [{ x: 100, y: 130, width: 120, height: 26, chunks: [[0, rle.length]] }],
      },
    },
  }]);
  await Bun.write(subtitles, track.blob);
  const result = Bun.spawnSync([
    'ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=24:d=4',
    '-f', 'lavfi', '-i', 'aevalsrc=0.45*sin(2*PI*440*t):s=48000:d=4', '-i', subtitles,
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0', '-c:v', 'libx264', '-threads', '2',
    '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-c:s', 'copy',
    '-metadata:s:s:0', 'language=eng', '-metadata:s:s:0', 'title=SDH', movie,
  ]);
  if (result.exitCode !== 0) throw new Error('Could not create the MKV fixture. ' + result.stderr.toString());
  const selectedAudio = [];
  for await (const chunk of matroskaAudioBytes(Bun.file(movie), 0, () => {})) selectedAudio.push(chunk);
  await Bun.write(audioOnly, new Blob(selectedAudio));
  const audioHash = (file) => {
    const hash = Bun.spawnSync(['ffmpeg', '-nostdin', '-v', 'error', '-i', file, '-map', '0:a:0', '-f', 'hash', '-hash', 'sha256', '-']);
    if (hash.exitCode) throw new Error(hash.stderr.toString());
    return hash.stdout.toString();
  };
  if (audioHash(movie) !== audioHash(audioOnly)) throw new Error('The track-selective read changed decoded audio samples.');

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1480, height: 1000 } });
  await installPreviewMeter(page);
  await page.addInitScript(() => {
    const NativeWorker = Worker;
    window.Worker = class extends NativeWorker {
      postMessage(request, ...rest) {
        if (request?.diskOutput) {
          this.addEventListener('message', ({ data }) => {
            if (data.type === 'disk-done' && data.id === request.id) window.diskExportBytes = data.size;
          });
        }
        return super.postMessage(request, ...rest);
      }
    };
    window.showOpenFilePicker = async () => {
      const root = await navigator.storage.getDirectory();
      const replacement = await root.getFileHandle('moved-source.mkv').catch(() => null);
      return [replacement ?? await root.getFileHandle('linked-source.mkv')];
    };
    window.showSaveFilePicker = async ({ suggestedName }) => {
      const root = await navigator.storage.getDirectory();
      return root.getFileHandle(suggestedName, { create: true });
    };
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(base + 'video-editor/?ui=en', { timeout: 60_000 });
  await page.waitForFunction(() => document.getElementById('video-export-main')?.disabled);
  await page.setInputFiles('#video-media-input', movie);
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.vt-clip-audio canvas');
    const context = canvas?.getContext('2d');
    if (!context || !canvas.width || canvas.height < 10) return false;
    // The zero line is in the middle. Pixels near the top require decoded audio.
    return context.getImageData(0, 0, canvas.width, 10).data.some((value, index) => index % 4 === 3 && value > 120);
  }, null, { timeout: 30_000 });

  await page.getByRole('tab', { name: 'File', exact: true }).click();
  const picker = page.getByRole('combobox', { name: 'Embedded subtitle track' });
  const option = picker.getByRole('option', { name: /SDH/ });
  await option.waitFor({ state: 'attached' });
  if (await option.isDisabled()) throw new Error('The embedded PGS track is disabled.');
  await picker.selectOption({ label: await option.textContent() });
  await page.getByRole('button', { name: 'Import subtitle track', exact: true }).click();
  const cue = page.locator('.vt-cue').first();
  await cue.waitFor();
  const start = Number(await cue.getAttribute('data-cue-start'));
  if (Math.abs(start - 0.6) > 0.05) throw new Error('PGS timing drifted from its authored start.');
  await cue.click();
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.video-pgs-subtitles');
    const context = canvas?.getContext('2d');
    if (!context || canvas.hidden) return false;
    const pixel = context.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height * 0.8), 1, 1).data;
    return pixel[0] > 240 && pixel[3] > 240;
  });
  await page.locator('#video-play').click();
  await page.waitForFunction(() => window.previewAudioPeak() > 0.08, null, { timeout: 5000 });

  await page.evaluate(() => {
    // Exercise the editor's actual FFmpeg fallback and save-to-file entry point.
    Object.defineProperty(window, 'VideoEncoder', { value: undefined, configurable: true });
    window.showSaveFilePicker = async () => {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle('smoke-export.mp4', { create: true });
      window.smokeExportHandle = handle;
      return handle;
    };
  });
  await page.locator('#video-export-main').click();
  const status = page.locator('#video-status');
  await status.filter({ hasText: /^Saved .*FFmpeg encoder/ }).waitFor({ timeout: 45_000 }).catch(async (error) => {
    throw new Error(`FFmpeg export status: ${await status.textContent()}`, { cause: error });
  });
  const mp4 = await page.evaluate(async () => {
    const file = await window.smokeExportHandle.getFile();
    const root = await navigator.storage.getDirectory();
    const staging = await root.getDirectoryHandle('localscribe-ffmpeg-exports');
    const stagingEntries = [];
    for await (const entry of staging.keys()) stagingEntries.push(entry);
    const bytes = new Uint8Array(await file.slice(0, 256).arrayBuffer());
    const header = new TextDecoder().decode(bytes);
    return { size: file.size, diskBytes: window.diskExportBytes, stagingEntries,
      ftyp: header.indexOf('ftyp'), moov: header.indexOf('moov'), mdat: header.indexOf('mdat') };
  });
  if (mp4.size !== mp4.diskBytes || mp4.stagingEntries.length || mp4.ftyp < 0 || mp4.moov < 0 || (mp4.mdat >= 0 && mp4.moov > mp4.mdat)) {
    throw new Error('The disk-backed FFmpeg export did not write a fast-start MP4. ' + JSON.stringify(mp4));
  }

  await page.goto(base + '?ui=en#/converter');
  await page.evaluate(() => Object.defineProperty(window, 'VideoEncoder', { value: undefined, configurable: true }));
  await page.setInputFiles('#converter-file-input', movie);
  await page.getByRole('button', { name: 'Convert to file…' }).click();
  await page.waitForFunction(() => window.diskExportBytes > 0 && document.querySelector('.btn-download'), null, { timeout: 45_000 })
    .catch(async (error) => { throw new Error(await page.locator('#converter-queue-list').textContent().catch(() => 'Converter did not complete.'), { cause: error }); });
  const converted = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    return (await (await root.getFileHandle('ac3-pgs.mp4')).getFile()).size === window.diskExportBytes;
  });
  if (!converted) throw new Error('The Converter did not save its disk-backed FFmpeg output.');

  await page.goto(base + '?ui=en&smoke=quick#/tools?tool=video-trimmer');
  await page.waitForFunction(() => document.querySelector('#quick-tool')?.value === 'video-trimmer');
  await page.evaluate(() => Object.defineProperty(window, 'VideoEncoder', { value: undefined, configurable: true }));
  await page.setInputFiles('#quick-input', movie);
  await page.locator('#quick-direct-save').click({ timeout: 20_000 })
    .catch(async (error) => { throw new Error(await page.locator('#quick-status').textContent(), { cause: error }); });
  await page.waitForFunction(() => window.diskExportBytes > 0 && !document.querySelector('#quick-run')?.disabled, null, { timeout: 45_000 })
    .catch(async (error) => { throw new Error(await page.locator('#quick-status').textContent().catch(() => 'Quick Tools did not complete.'), { cause: error }); });
  const trimmed = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    return (await (await root.getFileHandle('ac3-pgs-video-trimmer.mp4')).getFile()).size === window.diskExportBytes;
  });
  if (!trimmed) throw new Error('Quick Tools did not save its disk-backed FFmpeg output.');

  await page.goto(base + 'video-editor/?ui=en');
  await page.waitForFunction(() => document.getElementById('video-export-main')?.disabled);
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.id = 'linked-fixture';
    input.type = 'file';
    document.body.append(input);
  });
  await page.locator('#linked-fixture').setInputFiles(movie);
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const source = await root.getFileHandle('linked-source.mkv', { create: true });
    await document.querySelector('#linked-fixture').files[0].stream().pipeTo(await source.createWritable());
  });
  await page.locator('#video-project-open').click();
  await page.locator('#video-project-link').click();
  await page.locator('.vt-clip-video').first().waitFor();
  await page.locator('#video-project-name').fill('Linked smoke project');
  await page.locator('#video-project-save').click();
  const projectStatus = page.locator('#video-status');
  await projectStatus.filter({ hasText: /Project saved locally/ }).waitFor()
    .catch(async (error) => { throw new Error(await projectStatus.textContent(), { cause: error }); });
  const storedOriginal = await page.evaluate(async () => {
    const request = indexedDB.open('localscribe.video-projects');
    const db = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const media = db.transaction('media').objectStore('media').getAll();
        media.onsuccess = () => resolve(media.result.some(({ blob }) => blob.name === 'linked-source.mkv'));
        media.onerror = () => reject(media.error);
      });
    } finally {
      db.close();
    }
  });
  if (storedOriginal) throw new Error('The linked project copied the source into IndexedDB.');
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const source = await (await root.getFileHandle('linked-source.mkv')).getFile();
    const replacement = await root.getFileHandle('moved-source.mkv', { create: true });
    await source.stream().pipeTo(await replacement.createWritable());
    await root.removeEntry('linked-source.mkv');
  });
  await page.reload();
  await page.locator('#video-project-open').click();
  await page.locator('#video-project-list').getByRole('button', { name: /^Linked smoke project/ }).click();
  await page.locator('#video-status').filter({ hasText: /Relink.*linked-source/ }).waitFor();
  await page.locator('#video-project-relink').click();
  await page.locator('.vt-clip-video').first().waitFor();
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('MKV import, AC-3 playback, PGS preview, disk-backed exports, and project media relinking passed.');
} finally {
  await browser?.close();
  await unlink(subtitles).catch(() => undefined);
  await unlink(movie).catch(() => undefined);
  await unlink(audioOnly).catch(() => undefined);
  await rmdir(directory);
}
