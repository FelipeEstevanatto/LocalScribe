// bun bench/parakeet-chunks.mjs redux|ultra [stream|memory|en|pt] [passes] [targets] [--verify] [--wide]
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { wordErrorDetails } from '../src/app/benchmark.ts';

const [, , key, mode = 'stream', repeats = '2', targets = '30,20,18,16,15,12,10,8'] = Bun.argv;
const wide = Bun.argv.includes('--wide');
const verify = Bun.argv.includes('--verify');
const order = targets.split(',').map(Number);
const passes = Number(repeats);
if (!['redux', 'ultra'].includes(key) || !['memory', 'stream', 'en', 'pt'].includes(mode) ||
    !Number.isInteger(passes) || passes < 1 || order[0] !== 30 ||
    !order.every(t => Number.isInteger(t) && t >= 5 && t <= 30) || new Set(order).size !== order.length) {
  throw Error('Expected redux or ultra, stream, memory, en or pt, positive passes and distinct chunk sizes starting at 30.');
}
const corpus = await Bun.file('temp/stt-suite/corpus.json').json();
// The five-minute fixture repeats English clips 0-11 three times. Check new
// cuts separately on unseen English clips and Brazilian Portuguese speech.
const clips = mode === 'en' ? corpus.filter(c => /^en_us-(1[2-9]|2[0-3])$/.test(c.id))
  : mode === 'pt' ? await Bun.file('temp/perf/map/pt-br.json').json()
  : [corpus.find(c => c.id === 'en-long-5min')];
const files = clips.map(c => (mode === 'pt' ? '/temp/perf/map/' : '/temp/stt-suite/') + c.file);
const reference = clips.map(c => c.reference).join(' ');
if (!reference) throw Error('Missing reference transcript');
const suffix = (wide ? '-wide' : '') + (verify ? '-verify' : '');
const path = 'temp/encoder-trial/' + key + '-' + mode + '-chunks-' + order.join('x') + suffix + '.json';
const server = await createServer({ server: { host: '127.0.0.1', hmr: false, port: 5194 } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge' });
  const page = await browser.newPage();
  await page.goto(server.resolvedUrls.local[0] + 'robots.txt');
  const info = await page.evaluate(async ({ key, mode, files, wide }) => {
    const { AsrEngine } = await import('/src/asr/model.ts');
    const { splitAtSilence } = await import('/src/asr/audio.ts');
    const { streamWaveChunks, openWaveSource } = await import('/src/audio/wave-source.ts');
    const { segmentBatches } = await import('/src/asr/segment-batches.ts');
    const root = key === 'redux' ? 'perf/models/parakeet-redux' : 'pokka-trial/parakeet';
    const request = fetch.bind(window);
    window.fetch = (url, opts) => {
      const [, path] = String(url).split('/resolve/');
      if (path) return request('/temp/' + root + '/' + path.split('/').slice(1).join('/'), opts);
      return request(url, opts);
    };
    const engine = new AsrEngine({
      modelId: 'parakeet-' + key, variantId: 'fp32-decoder', useWebGPU: true, batchDecoding: true, clean: false,
    });
    await engine.load();
    if (engine.backend !== 'webgpu' || !engine.batchEncoder) throw Error('Expected batched WebGPU Parakeet');
    const appEncoder = engine.batchEncoder;
    const signal = new AbortController().signal;
    let source, pcm;
    if (mode === 'stream') {
      const blob = await (await fetch(files[0])).blob();
      source = await openWaveSource(blob) ?? await (await import('/src/video/media-wave-source.ts')).openMediaWaveSource(blob, signal);
      if (!source) throw Error('Missing WAV fixture');
    } else {
      const context = new OfflineAudioContext(1, 1, 16000);
      const parts = await Promise.all(files.map(async url =>
        (await context.decodeAudioData(await (await fetch(url)).arrayBuffer())).getChannelData(0)));
      const gap = 7200; // 450 ms between utterances, as in the suite.
      pcm = new Float32Array(parts.reduce((n, part) => n + part.length, 0) + gap * (parts.length - 1));
      let offset = 0;
      for (const part of parts) {
        pcm.set(part, offset);
        offset += part.length + gap;
      }
    }
    const sampleCount = pcm?.length ?? source.sampleCount;
    const run = engine.encoder.run.bind(engine.encoder);
    const batches = [];
    engine.encoder.run = feeds => {
      batches.push(feeds.audio_signal.dims[0]);
      return run(feeds);
    };
    window.trial = async (seconds, serial) => {
      engine.batchEncoder = serial ? undefined : appEncoder;
      batches.length = 0;
      // Always compare with the current eight-row decoder at the default target.
      const limit = wide && seconds < 30 ? 16 : 8;
      const start = performance.now();
      const chunks = pcm ? splitAtSilence(pcm, 16000, seconds) : streamWaveChunks(source, seconds, signal);
      const out = [], cuts = [];
      let pending = [], samples = 0;
      for await (const { batch, chunk } of segmentBatches(chunks, limit, 0)) {
        if (chunk.startSample !== samples) throw Error('Gap or overlap in chunk plan');
        samples += chunk.samples.length;
        cuts.push(samples);
        if (batch) {
          pending = await engine.transcribeBatch(batch.map(c => c.samples), { signal });
          if (pending.length !== batch.length) throw Error('Incomplete decoder group');
        }
        out.push(pending.shift() ?? await engine.transcribe(chunk.samples, { signal }));
      }
      const ms = performance.now() - start;
      if (samples !== sampleCount || pending.length || !out.length ||
          out.some(r => !r || (r.text && !r.words?.length))) throw Error('Incomplete transcription');
      return { seconds, serial, limit, ms, batches: [...batches], cuts, out };
    };
    const { info } = await navigator.gpu.requestAdapter();
    return { gpu: info.vendor + ' ' + info.architecture, duration: sampleCount / 16000 };
  }, { key, mode, files, wide });
  console.log(key, mode, info);
  const trial = (seconds, serial = false) => page.evaluate(([s, off]) => window.trial(s, off), [seconds, serial]);
  await trial(30);
  if (order.length > 1) await trial(order.at(-1));
  const results = [];
  const transcript = r => r.out.map(row => row.text).join(' ').trim();
  const signature = r => JSON.stringify([r.cuts, r.out.map(({ text, words }) => [text, words])]);
  async function measure(seconds, serial, pass) {
    const r = await trial(seconds, serial);
    const same = results.find(x => x.seconds === seconds);
    const exact = !same || signature(same) === signature(r);
    const score = wordErrorDetails(reference, transcript(r));
    const changedWords = wordErrorDetails(transcript(results[0] ?? r), transcript(r)).errors;
    console.log(key, mode, pass, seconds, serial ? 'serial' : 'app', Math.round(r.ms), r.cuts.length, r.batches.length, score.errors, changedWords, exact);
    results.push({ ...r, pass, score, changedWords, exact });
    await Bun.write(path, JSON.stringify({ info, browser: browser.version(), key, mode, files, wide, results }));
    if (!exact) process.exitCode = 1;
  }
  for (let pass = 1; pass <= passes; pass++) {
    for (const seconds of order) await measure(seconds, false, pass);
    order.reverse();
  }
  if (verify) for (const seconds of order) await measure(seconds, true, 0);
  function meanMs(seconds) {
    const rows = results.filter(r => r.seconds === seconds && !r.serial);
    return rows.reduce((sum, r) => sum + r.ms, 0) / rows.length;
  }
  const baseline = meanMs(30);
  console.table(order.sort((a, b) => b - a).map(seconds => {
    const rows = results.filter(r => r.seconds === seconds);
    const { cuts, batches, limit, score, changedWords } = rows[0];
    const mean = meanMs(seconds);
    return {
      seconds, limit, segments: cuts.length, encoderCalls: batches.length,
      ms: Math.round(mean), savedPercent: Math.round((1 - mean / baseline) * 1000) / 10,
      errors: score.errors, werPercent: Math.round(score.errors / score.referenceLength * 10000) / 100,
      changedWords, exactSameCuts: rows.length > 1 ? rows.every(r => r.exact) : 'unchecked',
    };
  }));
  console.log(path);
} finally {
  await browser?.close();
  await server.close();
}
