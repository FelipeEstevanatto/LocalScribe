/**
 * Cancels on the first range read of a real WAV in the Transcribe view.
 * Start the dev server on port 5174 and generate full performance fixtures.
 * Run `bun bench/stt-cancel.mjs baseline 12` with a distinct label per build.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const label = process.argv[2] ?? 'baseline';
const runs = Number(process.argv[3] ?? 12);
const fixture = resolve(process.argv[4] ?? 'temp/perf/fixtures/speech-2h.wav');
if (!/^[\w-]+$/.test(label) || !Number.isSafeInteger(runs) || runs < 1) {
  throw new Error('Provide an output label and a positive number of runs.');
}

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  mkdirSync('temp/perf/goal-audit', { recursive: true });
  await page.addInitScript((sourceName) => {
    let measurement;
    const trackedBlobs = new WeakSet();
    const slice = File.prototype.slice;
    const read = Blob.prototype.arrayBuffer;
    // Count the selected file's real reads and leave native I/O intact.
    window.beginCancelMeasurement = () => {
      window.cancelMeasurement = measurement = { reads: 0, readsAfterCancel: 0, cancelledAt: null };
    };
    File.prototype.slice = function (...args) {
      const blob = slice.apply(this, args);
      if (measurement && this.name === sourceName) trackedBlobs.add(blob);
      return blob;
    };
    Blob.prototype.arrayBuffer = function (...args) {
      if (measurement && trackedBlobs.has(this)) {
        measurement.reads += 1;
        if (measurement.cancelledAt !== null) measurement.readsAfterCancel += 1;
        if (measurement.reads === 1) {
          setTimeout(() => {
            const button = document.getElementById('cancel-btn');
            if (button.disabled || button.classList.contains('hidden')) return;
            measurement.cancelledAt = performance.now();
            button.click();
          }, 0);
        }
      }
      return read.apply(this, args);
    };
  }, basename(fixture));
  await page.goto(`${base}/?ui=en&model=moonshine-tiny&variant=q8&cpu=1#/transcribe`);
  await page.waitForFunction(() => document.querySelector('#variant-select').value === 'q8');
  const transcribe = page.locator('#transcribe-btn');
  const transcribeSample = async () => {
    await page.setInputFiles('#file-input', 'public/samples/jfk.wav');
    await transcribe.click();
    await page.waitForFunction(() => {
      const error = document.getElementById('error-banner');
      if (!error.classList.contains('hidden')) throw new Error(error.textContent);
      return !document.getElementById('run-stats').classList.contains('hidden')
        && document.getElementById('transcript').value.trim().length > 0;
    }, null, { timeout: 120000 });
    return page.locator('#transcript').inputValue();
  };
  const originalTranscript = await transcribeSample();
  await page.setInputFiles('#file-input', fixture);
  await page.waitForFunction(() => document.getElementById('status-line').textContent.startsWith('Ready to transcribe'), null, { timeout: 60000 });

  const samples = [];
  for (let run = 0; run <= runs; run += 1) {
    if (!run) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.start');
    }
    await page.evaluate(() => window.beginCancelMeasurement());
    await transcribe.click();
    const result = await page.waitForFunction(() => {
      if (window.cancelMeasurement.cancelledAt === null || document.getElementById('transcribe-btn').disabled) return;
      const elapsed = performance.now() - window.cancelMeasurement.cancelledAt;
      return { ...window.cancelMeasurement, elapsed, status: document.getElementById('status-line').textContent };
    }, null, { timeout: 8000, polling: 5 });
    const sample = await result.jsonValue();
    await result.dispose();
    if (!sample.status.startsWith('Transcription cancelled.')) throw new Error(sample.status);
    if (run) {
      samples.push(sample);
    } else {
      const { profile } = await cdp.send('Profiler.stop');
      writeFileSync(`temp/perf/goal-audit/stt-cancel-${label}.cpuprofile`, JSON.stringify(profile));
      await cdp.send('Profiler.disable');
    }
  }

  const quantile = (key, p) => {
    const values = samples.map((sample) => sample[key]).sort((a, b) => a - b);
    return +values[Math.ceil(values.length * p) - 1].toFixed(1);
  };
  const summary = Object.fromEntries(['elapsed', 'readsAfterCancel'].map((key) => [key, { p50: quantile(key, .5), p95: quantile(key, .95) }]));
  const retryTranscript = await transcribeSample();
  const retryStats = await page.locator('#run-stats').innerText();
  if (retryTranscript !== originalTranscript) throw new Error('The retry produced a different transcript.');
  const report = { base, browser: browser.version(), fixture, runs, summary, samples, retryStats };
  writeFileSync(`temp/perf/goal-audit/stt-cancel-${label}.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(summary));
} finally {
  await browser.close();
}
