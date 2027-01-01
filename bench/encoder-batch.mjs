// bun bench/encoder-batch.mjs mini|phonon|redux|ultra [clips|long|stream] [webgpu|wasm] [passes] [sizes|app] [--drift] [--unaligned]
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { referenceWords, wordErrorDetails } from '../src/app/benchmark.ts';
import { phononEncoderGraph } from './encoder-graphs.mjs';

const [, , key, countArg, backend = 'webgpu', repeats = '1', sizesArg = '1,2,4,8'] = Bun.argv;
const [modelId, variantId, root, file] = {
  redux: ['parakeet-redux', 'fp32-decoder', 'perf/models/parakeet-redux', 'w2a8/encoder-model.w2a8.onnx'],
  ultra: ['parakeet-ultra', 'fp32-decoder', 'pokka-trial/parakeet', 'w4a8/encoder-model.w4a8.onnx'],
  mini: ['fluid-mini', 'default', 'perf/models/fluid-mini', 'encoder.onnx'],
  phonon: ['phonon-2.5', 'exact2x2', 'asr-radar/models/phonon', 'encoder.exact2x2.onnx'],
}[key];
const webgpu = backend === 'webgpu';
const langs = key === 'mini' ? ['english'] : ['english', 'pt-br'];
const aligned = !Bun.argv.includes('--unaligned');
const trace = Bun.argv.includes('--drift');
const stream = countArg === 'stream';
const long = stream || countArg === 'long';
const clips = long ? (await Bun.file('temp/stt-suite/corpus.json').json()).filter(c => c.id === 'en-long-5min') : (await Promise.all(langs.map(lang => Bun.file('temp/perf/map/' + lang + '.json').json())))
  .flat().slice(0, Number(countArg || 8));
const app = sizesArg === 'app';
if (app && (!['redux', 'ultra'].includes(key) || !aligned || trace || !webgpu)) throw Error('App mode expects WebGPU Parakeet without diagnostic flags');
const sizes = app ? [1, key === 'redux' ? 4 : 2] : sizesArg.split(',').map(Number);
if (sizes[0] !== 1 || !sizes.every(n => [1, 2, 4, 8].includes(n)) || (long ? !clips.length : clips.length < 2) ||
    !['webgpu', 'wasm'].includes(backend) || !(Number(repeats) > 0)) throw Error('Invalid arguments');
const dir = 'temp/encoder-trial/';
const original = 'temp/' + root + '/' + file;
const graphPath = key === 'mini' ? original : dir + 'phonon.onnx';
const suffix = app ? '-app' : sizesArg === '1,2,4,8' ? '' : '-' + sizes.join('x');
if (key === 'phonon') await Bun.write(graphPath, await phononEncoderGraph(original));
const server = await createServer({ server: { host: '127.0.0.1', hmr: false, port: 5194 } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge' });
  const page = await browser.newPage();
  await page.goto(server.resolvedUrls.local[0] + 'robots.txt');
  const info = await page.evaluate(async ({ modelId, variantId, root, clips, key, webgpu, graphPath, long, stream, trace, aligned, app }) => {
    const { AsrEngine } = await import('/src/asr/model.ts');
    const { getOrt } = await import('/src/app/ort-runtime.ts');
    const { Tensor, env, InferenceSession } = await getOrt(webgpu ? 'webgpu' : 'wasm');
    const request = fetch.bind(window);
    window.fetch = (url, opts) => {
      const [, path] = String(url).split('/resolve/');
      if (path) return request('/temp/' + root + '/' + path.split('/').slice(1).join('/'), opts);
      return request(url, opts);
    };
    const engine = new AsrEngine({ modelId, variantId, clean: false, useWebGPU: webgpu, batchDecoding: true });
    await engine.load();
    if (webgpu && engine.backend !== 'webgpu') throw Error('WebGPU unavailable');
    const mini = key === 'mini';
    const externalData = mini ? [{ path: 'encoder.onnx.data', data: await (await fetch('/temp/' + root + '/encoder.onnx.data')).blob() }] : [];
    // Include long rows to measure whether the app's duration cap still helps.
    const groupOptions = { aligned, maxSteps: Infinity };
    const parakeet = key === 'redux' || key === 'ultra';
    const { encodeParakeetRows, parakeetGroups } = await import('/src/asr/parakeet-encoder.ts');
    if (!parakeet && Boolean(engine.batchEncoder) !== mini) throw Error('Unexpected app encoder configuration');
    const session = parakeet ? engine.encoder : await InferenceSession.create(new Uint8Array(await (await fetch('/' + graphPath)).arrayBuffer()), {
      executionProviders: webgpu ? ['webgpu', 'wasm'] : ['wasm'], graphOptimizationLevel: 'all', externalData,
    });
    const audio = [];
    if (stream) {
      const { openWaveSource, streamWaveChunks } = await import('/src/audio/wave-source.ts');
      const file = await (await fetch('/temp/stt-suite/' + clips[0].file)).blob();
      const signal = new AbortController().signal;
      const source = await openWaveSource(file) ?? await (await import('/src/video/media-wave-source.ts')).openMediaWaveSource(file, signal);
      if (!source) throw Error('Expected a streamable WAV fixture');
      try {
        for await (const chunk of streamWaveChunks(source, engine.model.chunkSeconds ?? 30, signal)) audio.push(chunk.samples);
      } finally {
        source.dispose?.();
      }
    } else {
      const context = new OfflineAudioContext(1, 1, 16000);
      const files = await Promise.all(clips.map(async c =>
        (await context.decodeAudioData(await (await fetch((long ? '/temp/stt-suite/' : '/temp/perf/map/') + c.file)).arrayBuffer())).getChannelData(0)));
      const { splitAtSilence } = await import('/src/asr/audio.ts');
      audio.push(...(long ? splitAtSilence(files[0]).map(c => c.samples) : files));
    }
    const { encodeMiniRows } = await import('/src/asr/mini-encoder.ts');
    // Mini loads the dynamic graph in the app. Phonon's rewrite is benchmark-only.
    const [fixed, dynamic] = engine.batchEncoder ? [session, engine.encoder] : [engine.encoder, session];
    const input = parakeet ? 'audio_signal' : mini ? 'hidden_states' : 'features';
    const time = parakeet ? 2 : 1;
    let encoderMs, calls, padded, valid, activeSize;
    const appEncoder = engine.batchEncoder;
    if (app && !appEncoder) throw Error('Missing Parakeet app encoder');
    let serialFrames;
    const refs = new Map();
    const drift = [];
    const rowKey = row => row.audio_signal.dims[2] + ':' + row.audio_signal.data.slice(0, 6).join();
    function compare(row, output, paddedSteps) {
      const frames = row.audio_signal.dims[2];
      const ref = refs.get(rowKey(row));
      if (!ref) return;
      const data = output.outputs.data;
      let delta = 0, energy = 0;
      for (let i = 0; i < data.length; i++) {
        delta += (data[i] - ref[i]) ** 2;
        energy += ref[i] ** 2;
      }
      drift.push([frames, Math.ceil(frames / 8), paddedSteps, Math.round(Math.sqrt(delta / energy) * 1e5)]);
    }
    for (const encoder of new Set([fixed, dynamic])) {
      const run = encoder.run.bind(encoder);
      encoder.run = async feeds => {
        calls++;
        padded += feeds[input].dims[0] * feeds[input].dims[time];
        const start = performance.now();
        const output = await run(feeds);
        encoderMs += performance.now() - start;
        if (trace && parakeet && activeSize === 1) refs.set(rowKey(feeds), output.outputs.data.slice());
        return output;
      };
    }
    async function phononBatch(feeds, limit) {
      const sorted = feeds.map((row, index) => ({ row, index, frames: row.features.dims[1] }))
        .sort((a, b) => b.frames - a.frames);
      const outputs = [];
      for (let at = 0; at < sorted.length; at += limit) {
        const rows = sorted.slice(at, at + limit);
        const size = rows.length, max = rows[0].frames, steps = Math.ceil(max / 8);
        const data = new Float32Array(size * max * 128);
        rows.forEach(({ row }, i) => data.set(row.features.data, i * max * 128));
        const inputs = { features: new Tensor('float32', data, [size, max, 128]) };
        for (const [name, factor] of [['mask2', 2], ['mask4', 4], ['conv_mask', 8], ['attention_bias', 8]]) {
          const t = Math.ceil(max / factor);
          const bias = name === 'attention_bias';
          const dims = factor < 8 ? [size, 1, t, 1] : bias ? [size, 1, 1, t] : [size, 1, t];
          const values = new Float32Array(size * t);
          rows.forEach((r, i) => {
            const end = i * t + Math.ceil(r.frames / factor);
            if (bias) values.fill(-1e9, end, (i + 1) * t);
            else values.fill(1, i * t, end);
          });
          inputs[name] = new Tensor('float32', values, dims);
        }
        const { encoded } = await dynamic.run(inputs);
        if (encoded.dims.join() !== [size, steps, 640].join()) throw Error('Unexpected shape ' + encoded.dims);
        rows.forEach(({ index, frames }, i) => {
          const length = Math.ceil(frames / 8);
          const view = encoded.data.subarray(i * steps * 640, (i * steps + length) * 640);
          outputs[index] = { encoded: new Tensor('float32', view, [1, length, 640]) };
        });
        for (const t of [...Object.values(inputs), encoded]) t.dispose();
      }
      return outputs;
    }

    // Keep eight-row decoder groups, token history and order identical.
    window.run = async (size, count) => {
      activeSize = size;
      drift.length = 0;
      calls = encoderMs = valid = padded = 0;
      engine.encoder = fixed;
      engine.batchEncoder = size === 1 ? undefined : app ? appEncoder : () => rows => {
        for (const row of rows) valid += row[input].dims[time];
        if (parakeet) return encodeParakeetRows({ Tensor }, dynamic, rows, size, groupOptions).then(outputs => {
          if (trace) {
            for (const group of parakeetGroups(rows, size, groupOptions)) {
              for (const { row, index } of group) compare(row, outputs[index], Math.ceil(group[0].frames / 8));
            }
          }
          return outputs;
        });
        return mini ? encodeMiniRows({ Tensor }, dynamic, rows, size) : phononBatch(rows, size);
      };
      const start = performance.now(), out = [];
      for (let i = 0; i < count; i += 8) {
        const parts = audio.slice(i, Math.min(i + 8, count));
        out.push(...await engine.transcribeBatch(parts, {}));
      }
      if (size === 1) serialFrames = valid = padded;
      else if (app) valid = serialFrames;
      if (calls < Math.ceil(count / size) || calls > count || (!parakeet && calls !== Math.ceil(count / size))) throw Error('Unexpected encoder call count ' + calls);
      return { size, drift, ms: performance.now() - start, encoderMs, calls, padded, valid, out };
    };
    return { segments: audio.length, backend: engine.backend, threads: env.wasm.numThreads, seconds: audio.reduce((n,x) => n + x.length, 0)/16000 };
  }, { modelId, variantId, root, clips, key, webgpu, graphPath, long, stream, trace, aligned, app });
  console.log(key, info);
  const run = (size, count) => page.evaluate(([s, n]) => window.run(s, n), [size, count]);
  await run(1, 2);
  await run(2, 2);
  const results = [];
  const words = clips.reduce((n, c) => n + referenceWords(c.reference).length, 0);
  for (let p = 0; p < Number(repeats); p++) {
    for (const size of sizes) {
      const result = await run(size, info.segments);
      const serial = results[0] ?? result;
      const changed = [], timings = [];
      let errors = 0;
      result.out.forEach(({ text, words }, i) => {
        if (!words?.length && text) throw Error('Missing word timings for row ' + i);
        if (text !== serial.out[i].text) changed.push(i);
        if (JSON.stringify(words) !== JSON.stringify(serial.out[i].words)) timings.push(i);
        if (!long) errors += wordErrorDetails(clips[i].reference, text).errors;
      });
      if (long) errors = wordErrorDetails(clips[0].reference, result.out.map(r => r.text).join(' ')).errors;
      const { ms, encoderMs, calls, valid, padded } = result;
      console.log(key, size, Math.round(ms), Math.round(encoderMs), calls, padded, valid, errors, changed, timings);
      results.push({ ...result, errors, changed, timings });
      if (changed.length || timings.length) process.exitCode = 1;
      await Bun.write(dir + key + '-' + backend + '-' + (long ? countArg : clips.length) + suffix + (aligned && ['redux', 'ultra'].includes(key) ? '-aligned' : '') + (trace ? '-drift' : '') + '.json', JSON.stringify({
        info, modelId, variantId, browser: browser.version(), clips, words, results,
      }));
    }
    sizes.reverse();
  }
} finally {
  await browser?.close();
  await server.close();
}
