/**
 * Direct Audio studio DSP effects profiler.
 *
 *   bun run dev -- --host 127.0.0.1 --port 5174
 *   bun bench/profile-audio-effects.mjs --seconds 10 --runs 3
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { BENCH_SCHEMA, histogram, hostInfo, stats, withHost } from './lib/bench.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const seconds = Math.max(1, Number(opt('seconds', '10')));
const runs = Math.max(1, Number(opt('runs', '2')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const channel = process.env.BENCH_CHANNEL ?? 'msedge';
const output = resolve(opt('output', `temp/perf/results/profile-audio-effects-${seconds}s.json`));

const browser = await chromium.launch({ channel, headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
try {
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message.slice(0, 300)));
  await page.goto(`${base}/?ui=en`, { waitUntil: 'load' });
  const report = await page.evaluate(async ({ seconds, runs, warmups }) => {
    const { renderFastEdit } = await import('/src/audio/audio-dsp.ts');
    const { writeFloatWav, readFloatWav } = await import('/src/audio/pcm-audio.ts');
    const { demuffle } = await import('/src/audio/speech-demuffle.ts');
    const { declipFrame, declipRange, findClipping } = await import('/src/audio/speech-repair.ts');
    const { bufferEnvelope } = await import('/src/audio/studio-waveform.ts');
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    const env = {
      userAgent: navigator.userAgent,
      crossOriginIsolated,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemoryGb: navigator.deviceMemory ?? null,
      gpuAdapter: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture } : null,
    };
    const sampleRate = 48000;
    const frames = Math.round(seconds * sampleRate);
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    let seed = 0x1234567;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296 * 2 - 1;
    };
    for (let i = 0; i < frames; i += 1) {
      const t = i / sampleRate;
      const envelope = 0.35 + 0.25 * Math.sin(2 * Math.PI * 0.23 * t);
      left[i] = envelope * (0.42 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 660 * t)) + 0.03 * random();
      right[i] = envelope * (0.42 * Math.sin(2 * Math.PI * 330 * t) + 0.2 * Math.sin(2 * Math.PI * 880 * t)) + 0.03 * random();
    }
    const source = writeFloatWav([left, right], sampleRate);
    const clipped = new Float32Array(Math.min(frames, sampleRate * 2));
    for (let i = 0; i < clipped.length; i += 1) clipped[i] = Math.max(-0.65, Math.min(0.65, left[i] * 3.2));
    const levels = findClipping(clipped);
    const frame = declipFrame(sampleRate);
    const hashBytes = async (bytes) => {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
    };
    const summarizeBlob = async (blob) => {
      const bytes = await blob.arrayBuffer();
      const pcm = await readFloatWav(new Blob([bytes]));
      let sum = 0;
      let count = 0;
      for (const samples of pcm.channels) {
        for (let i = 0; i < samples.length; i += 1) {
          sum += samples[i] * samples[i];
          count += 1;
        }
      }
      return {
        bytes: bytes.byteLength,
        duration: +(pcm.frames / pcm.sampleRate).toFixed(3),
        rms: +(Math.sqrt(sum / Math.max(1, count))).toFixed(5),
        hash: await hashBytes(bytes),
      };
    };
    const cases = {
      'gain-fades-loudness-limiter': async () => {
        const output = await renderFastEdit(source, {
          start: 0, end: seconds, cut: 'keep', gain: -2, loudness: -16, ceiling: -1,
          effect: 'fades', fadeIn: 0.25, fadeOut: 0.5,
        });
        return summarizeBlob(output);
      },
      'denoise-reverb-voice': async () => {
        const output = await renderFastEdit(source, {
          start: 0, end: seconds, cut: 'none', gain: 0, loudness: null, ceiling: null,
          effect: 'denoise', denoise: 12, effects: ['reverb', 'voice', 'rumble'],
        });
        return summarizeBlob(output);
      },
      'pitch-tempo': async () => {
        const output = await renderFastEdit(source, {
          start: 0, end: seconds, cut: 'none', gain: 0, loudness: null, ceiling: null,
          effect: '', pitch: 4, tempo: 1.25,
        });
        return summarizeBlob(output);
      },
      demuffle: async () => {
        const result = demuffle(left, sampleRate, { strength: 1, rebuildHighs: true });
        const bytes = new Uint8Array(result.samples.buffer, result.samples.byteOffset, result.samples.byteLength);
        let sum = 0;
        for (let i = 0; i < result.samples.length; i += 1) sum += result.samples[i] * result.samples[i];
        return {
          bytes: result.samples.byteLength,
          duration: +(result.samples.length / sampleRate).toFixed(3),
          rms: +(Math.sqrt(sum / result.samples.length)).toFixed(5),
          cutoff: result.cutoff,
          boost: result.boost,
          hash: await hashBytes(bytes),
        };
      },
      declip: async () => {
        const result = declipRange(clipped, 0, clipped.length, 0, clipped.length, levels, { frame });
        let sum = 0;
        for (let i = 0; i < result.length; i += 1) sum += result[i] * result[i];
        const bytes = new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
        return {
          bytes: result.byteLength,
          duration: +(result.length / sampleRate).toFixed(3),
          rms: +(Math.sqrt(sum / result.length)).toFixed(5),
          clippedShare: +(levels.count / clipped.length).toFixed(4),
          hash: await hashBytes(bytes),
        };
      },
      'waveform-envelope': async () => {
        const buffer = new AudioBuffer({ length: frames, numberOfChannels: 2, sampleRate });
        buffer.copyToChannel(left, 0);
        buffer.copyToChannel(right, 1);
        const envelope = bufferEnvelope(buffer);
        return {
          buckets: envelope.upper.length,
          stride: envelope.stride,
          peak: +Math.max(...envelope.upper).toFixed(4),
        };
      },
    };
    const rows = {};
    for (const [name, runCase] of Object.entries(cases)) {
      const samples = [];
      for (let index = 0; index < warmups + runs; index += 1) {
        const started = performance.now();
        const quality = await runCase();
        const wallMs = +(performance.now() - started).toFixed(1);
        if (index >= warmups) {
          samples.push({
            wallMs,
            quality,
            heapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
          });
        }
      }
      rows[name] = samples;
    }
    return { env, rows };
  }, { seconds, runs, warmups });

  const cases = Object.entries(report.rows).map(([name, rows]) => {
    const wall = stats(rows.map((row) => row.wallMs), 1);
    const duration = rows[0]?.quality?.duration ?? 0;
    return {
      name,
      wallMs: wall,
      wallCi95Ms: wall.medianCi95,
      rtfx: wall.median ? +(duration / (wall.median / 1000)).toFixed(2) : 0,
      heapMB: stats(rows.map((row) => row.heapMB).filter((value) => value != null), 1),
      quality: rows[0]?.quality ?? null,
      histograms: { wallMs: histogram(rows.map((row) => row.wallMs)) },
      runs: rows,
    };
  });
  const summary = {
    schema: BENCH_SCHEMA,
    benchmark: 'profile-audio-effects',
    seconds,
    sampleRate: 48000,
    runs,
    warmups,
    env: withHost(report.env),
    host: hostInfo(),
    cases,
  };
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({
    seconds,
    cases: cases.map((entry) => ({
      name: entry.name,
      wallMs: entry.wallMs,
      rtfx: entry.rtfx,
      quality: entry.quality,
    })),
  }, null, 2));
  console.error(`Wrote ${output}`);
} finally {
  await browser.close();
}
