// Start Vite on port 5174, then run bun bench/speech-repair.mjs [deepfilter|dpdf|isolator].
// Voice Isolator v1.5 runs on WebGPU, so pass BENCH_CHANNEL=msedge or chrome
// on machines where the bundled Chromium has no GPU adapter.
// BENCH_SECONDS and BENCH_SNR_DB run a single 2-pass case (cached and warm)
// at another clip length or input SNR; defaults match docs/notes benchmarks.
import { chromium } from 'playwright';

const arg = process.argv[2];
const denoiser = arg === 'dpdf' || arg === 'isolator' ? arg : 'deepfilter';
const secondsOverride = Number(process.env.BENCH_SECONDS);
const snrDb = Number(process.env.BENCH_SNR_DB ?? 0);
const seedOverride = Number(process.env.BENCH_SEED ?? 915663);
const browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL });
try {
  const page = await browser.newPage();
  const cores = Number(process.env.BENCH_CORES);
  if (cores > 0) {
    await page.addInitScript((value) => Object.defineProperty(navigator, 'hardwareConcurrency', { value }), cores);
  }
  await page.goto(process.env.BENCH_URL ?? 'http://127.0.0.1:5174');
  const report = await page.evaluate(async ({ denoiser, secondsOverride, snrDb, seedOverride }) => {
    const { repairSpeech } = await import('/src/audio/speech-repair-client.ts');
    const sampleRate = 48_000;
    const context = new OfflineAudioContext(1, sampleRate, sampleRate);
    const response = await fetch('/samples/jfk.wav');
    if (!response.ok) throw new Error(`Couldn't load the bundled speech sample (${response.status}).`);
    const original = (await context.decodeAudioData(await response.arrayBuffer())).getChannelData(0);

    // Track session creation through the real repair worker protocol.
    let sessions = 0;
    window.Worker = class extends window.Worker {
      postMessage(request, ...args) {
        if (request.type === 'load') sessions += 1;
        return super.postMessage(request, ...args);
      }
    };

    const power = (samples) => samples.reduce((sum, sample) => sum + sample * sample, 0);
    function score(reference, audio) {
      const referencePower = power(reference);
      const scale = reference.reduce((sum, sample, i) => sum + sample * audio[i], 0) / referencePower;
      const residual = audio.reduce((sum, sample, i) => sum + (sample - scale * reference[i]) ** 2, 0);
      return Number((10 * Math.log10(referencePower * scale ** 2 / residual)).toFixed(1));
    }

    const cases = secondsOverride > 0
      ? [[secondsOverride, 100], [secondsOverride, 100]]
      : [[3, 100], [3, 100], [3, 24], [3, 12], [9, 100]];
    const results = [];
    for (const [seconds, attenuation] of cases) {
      const clean = original.slice(0, seconds * sampleRate);
      let seed = seedOverride;
      const noise = clean.map(() => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed / 2 ** 32) * 2 - 1;
      });
      const gain = Math.sqrt(power(clean) / power(noise)) / 10 ** (snrDb / 20);
      const noisy = clean.map((sample, i) => sample + noise[i] * gain);

      const pcm = { channels: [noisy], frames: noisy.length, sampleRate, channelMask: 0 };
      sessions = 0;
      let downloaded = false;
      const start = performance.now();
      const result = await repairSpeech(pcm, {
        declip: false,
        denoise: true,
        denoiser,
        attenuation,
        resample: async () => { throw new Error('Benchmark input is already 48 kHz.'); },
      }, AbortSignal.timeout(300_000), ({ stage }) => { if (stage === 'download') downloaded = true; });
      results.push({
        seconds,
        attenuation,
        downloaded,
        sessions,
        ms: Math.round(performance.now() - start),
        frames: result.pcm.frames,
        inputSiSdr: score(clean, noisy),
        outputSiSdr: score(clean, result.pcm.channels[0]),
      });
    }
    return { cores: navigator.hardwareConcurrency, denoiser, snrDb, seed: seedOverride, results };
  }, { denoiser, secondsOverride, snrDb, seedOverride });
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
