/**
 * Movie-sized playback benchmark. Requires FFmpeg and a running built app.
 * Set BENCH_SECONDS and BENCH_VIDEO_BPS for a shorter local rehearsal.
 * Set BENCH_WAVEFORM_SOURCE=sparse to compare Matroska audio-only reads.
 */
import { mkdtemp, mkdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { installPreviewMeter } from './preview-meter.mjs';

const base = (process.env.SMOKE_URL ?? 'http://127.0.0.1:4174/').replace(/\/?$/, '/');
const seconds = Number(process.env.BENCH_SECONDS ?? 7200);
const videoBitrate = Number(process.env.BENCH_VIDEO_BPS ?? 6_000_000);
const reportPath = process.env.BENCH_REPORT ?? 'temp/perf/mkv-playback.json';
if (!Number.isFinite(seconds) || seconds < 8 || !Number.isInteger(videoBitrate) || videoBitrate < 200_000) {
  throw new Error('Use BENCH_SECONDS >= 8 and an integer BENCH_VIDEO_BPS >= 200000.');
}
const platform = process.platform;
if (platform !== 'linux' && platform !== 'win32') throw new Error('The RSS sampler supports Linux and Windows.');

const directory = await mkdtemp(join(tmpdir(), 'localscribe-movie-bench-'));
const seed = join(directory, 'seed.mkv');
const movie = join(directory, 'movie.mkv');
const timeLimit = 240_000;
const memoryIntervalMs = 1000;
let browser;
let sampler;
let sampling;

async function ffmpeg(args) {
  const child = Bun.spawn(['ffmpeg', '-nostdin', '-v', 'error', ...args], { stderr: 'inherit' });
  if (await child.exited) throw new Error('FFmpeg could not generate the movie benchmark fixture.');
}

async function browserRss(session) {
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  const pids = [...new Set(processInfo.map(({ id }) => id).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (platform === 'linux') {
    const rss = await Promise.all(pids.map(async (pid) => {
      const status = await Bun.file('/proc/' + pid + '/status').text().catch(() => '');
      return Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024;
    }));
    return rss.reduce((total, bytes) => total + bytes, 0);
  }
  if (!pids.length) return 0;
  const child = Bun.spawn([
    'powershell.exe', '-NoProfile', '-Command',
    '(Get-Process -Id ' + pids.join(',') + ' -ErrorAction SilentlyContinue | Measure-Object -Property WorkingSet64 -Sum).Sum',
  ], { stdout: 'pipe', stderr: 'ignore' });
  const output = await new Response(child.stdout).text();
  await child.exited;
  return Number(output.trim()) || 0;
}

try {
  await ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=24:d=12',
    '-f', 'lavfi', '-i', 'aevalsrc=0.45*sin(2*PI*440*t)|0.32*sin(2*PI*550*t):s=48000:d=12',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-threads', '2',
    '-b:v', String(videoBitrate), '-minrate', String(videoBitrate), '-maxrate', String(videoBitrate),
    '-bufsize', String(videoBitrate), '-x264-params', 'nal-hrd=cbr', '-g', '48',
    '-c:a', 'ac3', '-b:a', '640k', seed,
  ]);
  await ffmpeg(['-stream_loop', '-1', '-i', seed, '-t', String(seconds), '-c', 'copy', '-cluster_time_limit', '2000', movie]);
  const inputBytes = Bun.file(movie).size;
  console.log('Generated ' + Math.round(inputBytes / 1024 ** 2) + ' MiB of H.264 / AC-3 MKV media.');

  browser = await chromium.launch();
  const session = await browser.newBrowserCDPSession();
  const page = await browser.newPage({ viewport: { width: 1536, height: 1000 } });
  await installPreviewMeter(page);
  await page.addInitScript(() => {
    const marks = window.movieMarks = {};
    document.addEventListener('waveform-scan', (event) => { marks.waveformScan = event.detail; });
    document.addEventListener('change', (event) => {
      if (event.target.id === 'video-media-input') marks.importAt = performance.now();
    }, true);
    document.addEventListener('click', (event) => {
      if (event.target.closest('#video-play') && marks.playAt === undefined) marks.playAt = performance.now();
    }, true);
    document.addEventListener('pointerdown', (event) => {
      if (event.target.closest('#video-ruler')) marks.seekAt = performance.now();
    }, true);
    const frame = () => {
      if (marks.importAt !== undefined) {
        const now = performance.now();
        const video = document.getElementById('video-preview');
        if (video?.readyState >= 2 && video.videoWidth > 0) marks.pictureAt ??= now;
        const canvas = document.querySelector('.vt-clip-audio canvas');
        if (marks.waveformAt === undefined && canvas?.height >= 10 && canvas.width > 0) {
          const context = canvas.getContext('2d');
          const pixels = context?.getImageData(0, 0, Math.min(canvas.width, 300), 10).data;
          if (pixels?.some((value, index) => index % 4 === 3 && value > 120)) marks.waveformAt = now;
        }
        if (marks.playAt !== undefined && window.previewAudioPeak() > 0.08) marks.soundAt ??= now;
        if (marks.seekAt !== undefined && video?.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - marks.seekTarget) < 0.75) {
          marks.seekPictureAt ??= now;
          if (window.previewAudioPeak() > 0.08) marks.seekSoundAt ??= now;
        }
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  const scanOption = process.env.BENCH_WAVEFORM_SOURCE === 'sparse' ? '&waveform-sparse' : '';
  await page.goto(base + 'video-editor/?ui=en' + scanOption, { timeout: 60_000 });
  await page.waitForFunction(() => document.getElementById('video-export-main')?.disabled);
  const idleRss = await browserRss(session);
  let peakRss = idleRss;
  let samples = Number(idleRss > 0);
  sampler = setInterval(() => {
    sampling ??= browserRss(session).then((rss) => {
      if (rss) {
        peakRss = Math.max(rss, peakRss);
        samples += 1;
      }
    }).catch(() => undefined).finally(() => { sampling = undefined; });
  }, memoryIntervalMs);
  await page.setInputFiles('#video-media-input', movie);
  await page.locator('.vt-clip-video').first().waitFor({ timeout: timeLimit });
  await page.locator('#video-fit').click();
  await page.locator('#video-play').click();
  await page.waitForFunction(() => {
    const { pictureAt, waveformAt, soundAt } = window.movieMarks;
    return pictureAt !== undefined && waveformAt !== undefined && soundAt !== undefined;
  }, null, { timeout: timeLimit });
  const seek = await page.evaluate(() => {
    const video = document.getElementById('video-preview');
    const clip = document.querySelector('.vt-clip-video').getBoundingClientRect();
    const ruler = document.getElementById('video-ruler').getBoundingClientRect();
    const x = Math.min(clip.left + clip.width * 0.65, innerWidth - 10, ruler.right - 10);
    const fraction = (x - clip.left) / (clip.width + 2);
    window.movieMarks.seekTarget = video.duration * fraction;
    return { x, y: ruler.top + ruler.height / 2 };
  });
  await page.mouse.click(seek.x, seek.y);
  await page.waitForFunction(() => window.movieMarks.seekSoundAt !== undefined, null, { timeout: timeLimit });
  await page.waitForFunction(() => document.querySelector('.vt-clip-audio .vt-wave-loading')?.classList.contains('hidden'), null, { timeout: timeLimit });
  clearInterval(sampler);
  await sampling;
  if (!samples) throw new Error('The browser process RSS could not be sampled.');
  const marks = await page.evaluate(() => ({ ...window.movieMarks, waveformFinished: performance.now() }));
  const elapsed = (end, start) => Math.round(end - start);
  const report = {
    browser: browser.version(),
    platform, inputBytes, seconds, videoBitrate,
    importToPictureMs: elapsed(marks.pictureAt, marks.importAt),
    importToWaveformMs: elapsed(marks.waveformAt, marks.importAt),
    importToSoundMs: elapsed(marks.soundAt, marks.importAt),
    playToSoundMs: elapsed(marks.soundAt, marks.playAt),
    seekTargetSeconds: marks.seekTarget,
    seekToPictureMs: elapsed(marks.seekPictureAt, marks.seekAt),
    seekToSoundMs: elapsed(marks.seekSoundAt, marks.seekAt),
    observedWaveformCompleteMs: elapsed(marks.waveformFinished, marks.importAt),
    waveformScan: marks.waveformScan,
    memory: { metric: 'summed Chromium process RSS', intervalMs: memoryIntervalMs, samples, idleBytes: idleRss, peakBytes: peakRss },
  };
  await mkdir(dirname(reportPath), { recursive: true });
  await Bun.write(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  clearInterval(sampler);
  await sampling;
  await browser?.close();
  await unlink(movie).catch(() => undefined);
  await unlink(seed).catch(() => undefined);
  await rmdir(directory);
}
