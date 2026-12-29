/**
 * Browser check for Speech repair: all three noise-removal models run through
 * repairSpeech, Voice Isolator v1.5 caches its packed weights, abort releases
 * its worker, and devices without WebGPU disable the option.
 *
 * Manual check against a running dev server (downloads models on first run):
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   SMOKE_URL=http://127.0.0.1:5174/ BENCH_CHANNEL=msedge bun tests/browser/browser-speech-repair.mjs
 */
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const args = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'];
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH,
  channel: process.env.BROWSER_PATH ? undefined : (process.env.BENCH_CHANNEL ?? 'msedge'),
  args,
});
try {
  const base = process.env.SMOKE_URL || 'http://127.0.0.1:5174/';
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(new URL('audio-effects/', base).href);
  await page.waitForSelector('#studio-repair-model', { state: 'attached' });
  await page.waitForFunction(() => !document.querySelector('#studio-repair-model option[value="isolator"]').disabled, null, { timeout: 15000 });
  const gpu = await page.evaluate(async () => !!(await navigator.gpu?.requestAdapter()));
  expect(gpu).toBe(true);
  const optionState = await page.evaluate(() => {
    const select = document.querySelector('#studio-repair-model');
    const option = select.querySelector('option[value="isolator"]');
    return {
      disabled: option.disabled,
      text: option.textContent,
      allSpeakersHidden: document.querySelector('#studio-repair-all-speakers-field').classList.contains('hidden'),
    };
  });
  expect(optionState.disabled).toBe(false);
  expect(optionState.text).toContain('256 MB');
  expect(optionState.allSpeakersHidden).toBe(true);
  await page.evaluate(() => {
    const select = document.querySelector('#studio-repair-model');
    select.value = 'isolator';
    select.dispatchEvent(new Event('change'));
  });
  expect(await page.evaluate(() => document.querySelector('#studio-repair-all-speakers-field').classList.contains('hidden'))).toBe(false);
  expect(await page.evaluate(() => document.querySelector('#studio-repair-all-speakers').disabled)).toBe(false);

  const report = await page.evaluate(async () => {
    const { repairSpeech } = await import('/src/audio/speech-repair-client.ts');
    const sampleRate = 48_000;
    const context = new OfflineAudioContext(1, sampleRate, sampleRate);
    const response = await fetch('/samples/jfk.wav');
    if (!response.ok) throw new Error(`Couldn't load the bundled speech sample (${response.status}).`);
    const original = (await context.decodeAudioData(await response.arrayBuffer())).getChannelData(0);
    const power = (samples) => samples.reduce((sum, sample) => sum + sample * sample, 0);
    function score(reference, audio) {
      const referencePower = power(reference);
      const scale = reference.reduce((sum, sample, i) => sum + sample * audio[i], 0) / referencePower;
      const residual = audio.reduce((sum, sample, i) => sum + (sample - scale * reference[i]) ** 2, 0);
      return 10 * Math.log10((referencePower * scale ** 2) / residual);
    }
    function noisyClip(seconds) {
      const clean = original.slice(0, seconds * sampleRate);
      let seed = 915663;
      const noise = clean.map(() => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed / 2 ** 32) * 2 - 1;
      });
      const gain = Math.sqrt(power(clean) / power(noise));
      return { clean, noisy: clean.map((sample, i) => sample + noise[i] * gain) };
    }
    async function run(denoiser, keepAllSpeakers = false) {
      const { clean, noisy } = noisyClip(denoiser === 'isolator' ? 3 : 2);
      let downloaded = false;
      const started = performance.now();
      const result = await repairSpeech(
        { channels: [noisy], frames: noisy.length, sampleRate, channelMask: 0 },
        {
          declip: false,
          denoise: true,
          denoiser,
          attenuation: 100,
          keepAllSpeakers,
          demuffle: false,
          resample: async () => { throw new Error('Benchmark input is already 48 kHz.'); },
        },
        AbortSignal.timeout(300_000),
        ({ stage }) => { if (stage === 'download') downloaded = true; },
      );
      const output = result.pcm.channels[0];
      return {
        denoiser,
        frames: output.length === noisy.length,
        finite: output.every(Number.isFinite),
        downloaded,
        ms: Math.round(performance.now() - started),
        inputSdr: Number(score(clean, noisy).toFixed(2)),
        outputSdr: Number(score(clean, output).toFixed(2)),
      };
    }
    // Track every worker so the shared isolator worker and repair pools are covered.
    const workers = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        this.wasTerminated = false;
        workers.push(this);
      }
      terminate() {
        this.wasTerminated = true;
        return super.terminate();
      }
    };
    const results = [await run('deepfilter'), await run('dpdf'), await run('isolator')];
    const cached = await run('isolator', true);

    // Abort a running job and confirm its worker was terminated.
    const controller = new AbortController();
    const { noisy } = noisyClip(2);
    setTimeout(() => controller.abort(), 30);
    let aborted = false;
    try {
      await repairSpeech(
        { channels: [noisy], frames: noisy.length, sampleRate, channelMask: 0 },
        {
          declip: false, denoise: true, denoiser: 'isolator', attenuation: 100, demuffle: false,
          resample: async () => { throw new Error('Benchmark input is already 48 kHz.'); },
        },
        controller.signal,
        () => {},
      );
    } catch {
      aborted = true;
    }
    const abortSummary = {
      rejected: aborted,
      workers: workers.length,
      terminated: workers.every((worker) => worker.wasTerminated),
    };
    window.Worker = NativeWorker;

    // Two overlapping speakers: `both` keeps the quieter voice that
    // `foreground` removes, so its output energy stays near the input.
    const twoSpeakerUrl = 'https://raw.githubusercontent.com/inworld-ai/voice-isolator/cf61bfb874c7d1dfdda11b4a5b1ea1a67fc84a45/demo/examples/07_two_speakers_overlap.flac';
    const clipResponse = await fetch(twoSpeakerUrl);
    if (!clipResponse.ok) throw new Error(`Couldn't load the two-speaker sample (${clipResponse.status}).`);
    const twoContext = new OfflineAudioContext(1, 48_000, 48_000);
    const twoSpeakers = (await twoContext.decodeAudioData(await clipResponse.arrayBuffer())).getChannelData(0).slice();
    const isolate = async (keepAllSpeakers) => {
      const result = await repairSpeech(
        { channels: [twoSpeakers.slice()], frames: twoSpeakers.length, sampleRate, channelMask: 0 },
        {
          declip: false, denoise: true, denoiser: 'isolator', attenuation: 100, keepAllSpeakers, demuffle: false,
          resample: async () => { throw new Error('Benchmark input is already 48 kHz.'); },
        },
        AbortSignal.timeout(300_000), () => {},
      );
      return result.pcm.channels[0];
    };
    const twoForeground = await isolate(false);
    const twoBoth = await isolate(true);
    const rms = (samples) => Math.sqrt(power(samples) / Math.max(1, samples.length));
    let differenceEnergy = 0;
    for (let i = 0; i < twoBoth.length; i += 1) differenceEnergy += (twoBoth[i] - twoForeground[i]) ** 2;
    const twoSpeaker = {
      seconds: twoSpeakers.length / sampleRate,
      finite: twoForeground.every(Number.isFinite) && twoBoth.every(Number.isFinite),
      foregroundRms: rms(twoForeground),
      bothRms: rms(twoBoth),
      differenceRatio: Math.sqrt(differenceEnergy / Math.max(1, twoBoth.length)) / Math.max(1e-9, rms(twoForeground)),
    };

    return {
      results,
      cached,
      abort: abortSummary,
      twoSpeakers: twoSpeaker,
    };
  });
  for (const row of report.results) {
    expect(row.frames).toBe(true);
    expect(row.finite).toBe(true);
    expect(row.outputSdr).toBeGreaterThan(row.inputSdr + 6);
  }
  expect(report.results.find((row) => row.denoiser === 'isolator').downloaded).toBe(true);
  expect(report.cached.downloaded).toBe(false);
  expect(report.cached.outputSdr).toBeGreaterThan(report.cached.inputSdr + 6);
  expect(report.abort.rejected).toBe(true);
  expect(report.abort.workers).toBeGreaterThan(0);
  expect(report.abort.terminated).toBe(true);
  expect(report.twoSpeakers.finite).toBe(true);
  expect(report.twoSpeakers.seconds).toBeGreaterThan(10);
  expect(report.twoSpeakers.differenceRatio).toBeGreaterThan(0.1);
  expect(report.twoSpeakers.bothRms).toBeGreaterThan(report.twoSpeakers.foregroundRms * 1.05);

  // Without WebGPU the option is disabled and the extra control stays hidden.
  const context = await browser.newContext();
  const plain = await context.newPage();
  await plain.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined, configurable: true });
  });
  await plain.goto(new URL('audio-effects/', base).href);
  await plain.waitForSelector('#studio-repair-model', { state: 'attached' });
  await plain.waitForTimeout(500);
  const noGpu = await plain.evaluate(() => ({
    disabled: document.querySelector('#studio-repair-model option[value="isolator"]').disabled,
    hidden: document.querySelector('#studio-repair-all-speakers-field').classList.contains('hidden'),
  }));
  expect(noGpu.disabled).toBe(true);
  expect(noGpu.hidden).toBe(true);
  await context.close();

  expect(errors).toEqual([]);
  console.log(JSON.stringify({ gpu, option: optionState, ...report, noGpu }, null, 2));
} finally {
  await browser.close();
}
