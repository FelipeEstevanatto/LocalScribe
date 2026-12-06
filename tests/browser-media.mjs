/** Browser regression for Matroska import, AC-3 waveforms and original PGS pixels. */
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { writePgsTrack } from '../src/pgs-subtitles';

const base = (process.env.SMOKE_URL ?? 'http://127.0.0.1:4174/').replace(/\/?$/, '/');
const directory = await mkdtemp(join(tmpdir(), 'localscribe-mkv-'));
const subtitles = join(directory, 'captions.sup');
const movie = join(directory, 'ac3-pgs.mkv');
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

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1480, height: 1000 } });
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
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('MKV import, AC-3 waveform, and timed PGS preview passed.');
} finally {
  await browser?.close();
  await unlink(subtitles).catch(() => undefined);
  await unlink(movie).catch(() => undefined);
  await rmdir(directory);
}
