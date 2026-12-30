/**
 * Direct speech repair profiler for A-SPADE, DeepFilterNet3, DPDFNet2 and
 * Inworld Voice Isolator v1.5.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   bun bench/profile-repair.mjs --denoiser deepfilter,dpdf --runs 3 --seconds 9
 *   bun bench/profile-repair.mjs --denoiser isolator --runs 2
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { BENCH_SCHEMA, bootstrapMedianCi, hostInfo } from './lib/bench.mjs';
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const requested = opt('denoiser', 'deepfilter').split(',').map((value) => value.trim()).filter(Boolean);
const denoisers = requested[0] === 'all' ? ['deepfilter', 'dpdf', 'isolator'] : requested;
for (const name of denoisers) {
  if (!['deepfilter', 'dpdf', 'isolator'].includes(name)) throw new Error(`Unknown denoiser: ${name}`);
}
const runs = Math.max(1, Number(opt('runs', '2')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const seconds = Math.max(1, Number(opt('seconds', '9')));
const snrDb = Number(opt('snr', '0'));
const attenuation = Number(opt('attenuation', '100'));
const seed = Number(opt('seed', '915663'));
const declip = argv.includes('--declip');
const saveDir = opt('save-wav', '') ? resolve(opt('save-wav', '')) : '';
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const channel = process.env.BENCH_CHANNEL ?? 'msedge';
const profileDir = resolve(opt('profile-dir', 'temp/perf/audio-repair-profile'));
const output = resolve(opt('output', 'temp/perf/results/profile-repair.json'));
const tracePath = opt('trace', '') ? resolve(opt('trace', '')) : '';
mkdirSync(profileDir, { recursive: true });

const browser = await chromium.launchPersistentContext(profileDir, {
  channel,
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
  viewport: { width: 1440, height: 1000 },
});
try {
  const page = browser.pages()[0] ?? await browser.newPage();
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message.slice(0, 300)));
  const cdp = await browser.newCDPSession(page);
  let traceDone = null;
  if (tracePath) {
    let events = [];
    cdp.on('Tracing.dataCollected', (event) => { events = events.concat(event.value); });
    traceDone = new Promise((resolveTrace) => {
      cdp.once('Tracing.tracingComplete', () => resolveTrace(events));
    });
    await cdp.send('Tracing.start', {
      categories: 'devtools.timeline,v8.execute,disabled-by-default-v8.cpu_profiler',
      transferMode: 'ReportEvents',
    });
  }
  await page.goto(`${base}/?ui=en`, { waitUntil: 'load' });
  const report = await page.evaluate(async ({
    denoisers, runs, warmups, seconds, snrDb, attenuation, seed, declip, saveWav,
  }) => {
    const { repairSpeech } = await import('/src/audio/speech-repair-client.ts');
    const cores = navigator.hardwareConcurrency;
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    const env = {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: cores,
      deviceMemoryGB: navigator.deviceMemory ?? null,
      gpuAdapter: adapter ? {
        vendor: adapter.info.vendor,
        architecture: adapter.info.architecture,
        description: adapter.info.description,
      } : null,
    };
    const sampleRate = 48_000;
    const context = new OfflineAudioContext(1, sampleRate, sampleRate);
    const response = await fetch('/samples/jfk.wav');
    if (!response.ok) throw new Error(`Couldn't load the bundled speech sample (${response.status}).`);
    const decoded = await context.decodeAudioData(await response.arrayBuffer());
    const original = decoded.getChannelData(0);
    const clean = new Float32Array(seconds * sampleRate);
    for (let index = 0; index < clean.length; index += 1) clean[index] = original[index % original.length];
    const power = (samples) => samples.reduce((sum, sample) => sum + sample * sample, 0);
    let noiseSeed = seed >>> 0;
    const noise = clean.map(() => {
      noiseSeed = (Math.imul(noiseSeed, 1664525) + 1013904223) >>> 0;
      return (noiseSeed / 2 ** 32) * 2 - 1;
    });
    const gain = Math.sqrt(power(clean) / power(noise)) / 10 ** (snrDb / 20);
    const noisy = clean.map((sample, index) => sample + noise[index] * gain);
    const score = (reference, audio) => {
      const referencePower = power(reference);
      const scale = reference.reduce((sum, sample, index) => sum + sample * audio[index], 0) / referencePower;
      const residual = audio.reduce((sum, sample, index) => sum + (sample - scale * reference[index]) ** 2, 0);
      return +(10 * Math.log10((referencePower * scale ** 2) / residual)).toFixed(2);
    };
    const inputSiSdr = score(clean, noisy);
    const pcm = { channels: [noisy], frames: noisy.length, sampleRate, channelMask: 0 };
    const encodeWav = (samples, rate) => {
      const buffer = new ArrayBuffer(44 + samples.length * 2);
      const view = new DataView(buffer);
      const write = (offset, text) => { for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i)); };
      write(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); write(8, 'WAVE'); write(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
      write(36, 'data'); view.setUint32(40, samples.length * 2, true);
      for (let i = 0; i < samples.length; i += 1) {
        const value = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
      }
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(binary);
    };
    const cases = {};
    for (const denoiser of denoisers) {
      const rows = [];
      let downloaded = false;
      for (let index = 0; index < warmups + runs; index += 1) {
        downloaded = false;
        const started = performance.now();
        const result = await repairSpeech(pcm, {
          declip,
          denoise: true,
          denoiser,
          attenuation,
          resample: async () => { throw new Error('Benchmark input is already 48 kHz.'); },
        }, AbortSignal.timeout(300_000), ({ stage }) => { if (stage === 'download') downloaded = true; });
        const output = result.pcm.channels[0];
        let sum = 0;
        for (let i = 0; i < output.length; i += 1) sum += output[i] * output[i];
        const digest = await crypto.subtle.digest('SHA-256', output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength));
        const outputHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
        const measured = index >= warmups;
        rows.push({
          kind: measured ? 'measured' : 'warmup',
          run: index + 1,
          wallMs: +(performance.now() - started).toFixed(1),
          downloaded,
          outputSiSdr: score(clean, output),
          outputRms: +(Math.sqrt(sum / Math.max(1, output.length))).toFixed(5),
          outputHash,
          ...(measured && saveWav ? { wavBase64: encodeWav(output, sampleRate) } : {}),
          frames: result.pcm.frames,
          heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
          profile: result.profile,
        });
      }
      cases[denoiser] = rows;
    }
    return { env, sampleRate, seconds, snrDb, attenuation, seed, declip, inputSiSdr, cases };
  }, { denoisers, runs, warmups, seconds, snrDb, attenuation, seed, declip, saveWav: Boolean(saveDir) });
  if (tracePath) {
    await cdp.send('Tracing.end');
    const events = await traceDone;
    mkdirSync(dirname(tracePath), { recursive: true });
    writeFileSync(tracePath, JSON.stringify({ traceEvents: events }));
  }
  const stats = (values, places = 1) => {
    if (!values.length) return { n: 0, median: 0, p90: 0, mean: 0, min: 0, max: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return {
      n: values.length,
      median: +((sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2).toFixed(places),
      p90: +sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.9) - 1))].toFixed(places),
      mean: +mean.toFixed(places),
      min: +sorted[0].toFixed(places),
      max: +sorted.at(-1).toFixed(places),
    };
  };
  const histogram = (values, buckets = 8) => {
    if (!values.length) return [];
    const min = Math.min(...values);
    const max = Math.max(...values);
    if (min === max) return [{ from: min, to: max, count: values.length }];
    const width = (max - min) / buckets;
    return Array.from({ length: buckets }, (_, index) => ({
      from: +(min + width * index).toFixed(1),
      to: +(min + width * (index + 1)).toFixed(1),
      count: values.filter((value) => value >= min + width * index && (index === buckets - 1 ? value <= max : value < min + width * (index + 1))).length,
    }));
  };
  const models = Object.entries(report.cases).map(([denoiser, rows]) => {
    const measured = rows.filter((row) => row.kind === 'measured');
    if (saveDir) {
      mkdirSync(saveDir, { recursive: true });
      let first = true;
      for (const row of measured) {
        if (!row.wavBase64) continue;
        const bytes = Buffer.from(row.wavBase64, 'base64');
        writeFileSync(resolve(saveDir, `${denoiser}-${row.run}.wav`), bytes);
        if (first) {
          writeFileSync(resolve(saveDir, `${denoiser}.wav`), bytes);
          first = false;
        }
      }
    }
    for (const row of measured) delete row.wavBase64;
    const wall = measured.map((row) => row.wallMs);
    const stageNames = ['downloadMs', 'declipMs', 'resampleMs', 'denoiseMs', 'demuffleMs', 'workerMs', 'modelMs', 'requests', 'workers', 'channels'];
    const stages = Object.fromEntries(stageNames.map((name) => [
      name,
      stats(measured.map((row) => row.profile?.[name] ?? 0), name === 'requests' || name === 'workers' || name === 'channels' ? 0 : 1),
    ]));
    const frames = measured[0]?.frames ?? 0;
    const totalMs = wall.reduce((sum, value) => sum + value, 0);
    return {
      denoiser,
      backend: denoiser === 'isolator' ? 'WebGPU' : 'CPU (WASM)',
      wallMs: stats(wall),
      wallCi95Ms: bootstrapMedianCi(wall).map((value) => +value.toFixed(1)),
      rtfx: totalMs ? +((frames / report.sampleRate) * measured.length / (totalMs / 1000)).toFixed(2) : 0,
      outputSiSdr: stats(measured.map((row) => row.outputSiSdr), 2),
      outputRms: stats(measured.map((row) => row.outputRms), 5),
      outputHash: measured[0]?.outputHash ?? null,
      heapMB: stats(measured.map((row) => row.heapMB).filter((value) => value != null), 1),
      stages,
      histograms: { wallMs: histogram(wall) },
      runs: measured,
    };
  });
  const summary = {
    schema: BENCH_SCHEMA,
    host: hostInfo(),
    benchmark: 'profile-repair',
    env: report.env,
    seconds: report.seconds,
    snrDb: report.snrDb,
    attenuation: report.attenuation,
    seed: report.seed,
    declip: report.declip,
    inputSiSdr: report.inputSiSdr,
    runs,
    warmups,
    models,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({
    env: summary.env,
    inputSiSdr: summary.inputSiSdr,
    models: models.map((model) => ({
      denoiser: model.denoiser,
      wallMs: model.wallMs,
      rtfx: model.rtfx,
      outputSiSdr: model.outputSiSdr,
      stages: model.stages,
    })),
  }, null, 2));
  if (tracePath) console.error(`Trace written to ${tracePath}`);
  console.error(`Wrote ${output}`);
} finally {
  await browser.close();
}
