// bun bench/transducer-batch.mjs [redux|ultra-fp32|ultra|peel|nemotron|mini|phonon|all] [clip count] [passes] [webgpu]
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { referenceWords, wordErrorDetails } from '../src/app/benchmark.ts';

const configs = {
  mini: ['fluid-mini', 'default', 'perf/models/fluid-mini'],
  phonon: ['phonon-2.5', 'exact2x2', 'asr-radar/models/phonon'],
  redux: ['parakeet-redux', 'fp32-decoder', 'perf/models/parakeet-redux'],
  'ultra-fp32': ['parakeet-ultra', 'fp32-decoder', 'pokka-trial/parakeet'],
  ultra: ['parakeet-ultra', 'w4a8', 'pokka-trial/parakeet'],
  peel: ['peel-listen-1', '71mb', 'peel-listen'],
  nemotron: ['nemotron-streaming', 'int4', 'perf/models/nemotron'],
};
const selected = Bun.argv[2] || 'all';
const webgpu = Bun.argv[5] === 'webgpu';
const count = Number(Bun.argv[3] || 8);
const passes = Number(Bun.argv[4] || 1);
const [english, portuguese] = await Promise.all(['english', 'pt-br'].map(lang =>
  Bun.file('temp/perf/map/' + lang + '.json').json()));
const clips = [...english, ...portuguese].slice(0, count);
if (!clips.length || !Number.isInteger(passes) || passes < 1) throw Error('Invalid benchmark arguments');
const server = await createServer({ server: { host: '127.0.0.1', hmr: false, port: 5192 } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge' });
  const keys = selected === 'all' ? Object.keys(configs).filter(key => !webgpu || !['nemotron', 'peel'].includes(key)) : [selected];
  for (const key of keys) {
    const [modelId, variantId, root] = configs[key];
    const samples = key === 'mini' ? english.slice(0, count) : clips;
    const page = await browser.newPage();
    try {
      await page.goto(server.resolvedUrls.local[0] + 'robots.txt');
      const info = await page.evaluate(async ({ modelId, variantId, root, clips, webgpu }) => {
        const { AsrEngine } = await import('/src/asr/model.ts');
        const { getOrt } = await import('/src/app/ort-runtime.ts');
        const { Tensor, env, InferenceSession } = await getOrt(webgpu ? 'webgpu' : 'wasm');
        const request = fetch.bind(window);
        window.fetch = (url, opts) => {
          const [, path] = String(url).split('/resolve/');
          if (path) return request('/temp/' + root + '/' + path.split('/').slice(1).join('/'), opts);
          return request(url, opts);
        };
        const rewrite = modelId === 'fluid-mini' || modelId === 'phonon-2.5';
        const integrated = rewrite || (webgpu && variantId === 'fp32-decoder');
        const engine = new AsrEngine({ modelId, variantId, clean: false, useWebGPU: webgpu, batchDecoding: integrated });
        await engine.load();
        // Isolate decoder speed. Use encoder-batch.mjs for encoder grouping.
        engine.batchEncoder = undefined;
        const context = new OfflineAudioContext(1, 1, 16000);
        const audio = await Promise.all(clips.map(async c =>
          (await context.decodeAudioData(await (await fetch('/temp/perf/map/' + c.file)).arrayBuffer())).getChannelData(0)));
        const owner = engine.nemotron ?? engine.zipformer ?? engine;
        if (webgpu && engine.backend !== 'webgpu') throw Error('WebGPU unavailable');
        // ORT's WASM runtime cannot run overlapping sessions, even when the
        // streaming encoder and joint network are on different segments.
        let queue = Promise.resolve();
        function serialized(session) {
          const run = session.run.bind(session);
          return (...args) => queue = queue.then(() => run(...args));
        }
        if (!integrated) owner.encoder.run = serialized(owner.encoder);
        // Compare against the original fixed-shape sessions on the same warm
        // encoder. In the app path engine.load() already applied the rewrite.
        const original = new Map();
        if (rewrite) {
          for (const [session, file, kind] of modelId === 'fluid-mini'
            ? [[owner.decoder, 'decoder.onnx', 'mini'], [owner.joint, 'joint.onnx', 'joint']]
            : [[owner.decoder, 'decoder_joint.int8.onnx', 'phonon']]) {
            const graph = await (await request('/temp/' + root + '/' + file)).arrayBuffer();
            const next = await InferenceSession.create(new Uint8Array(graph), {
              executionProviders: ['wasm'], graphOptimizationLevel: 'all',
              extra: kind === 'phonon' ? { session: { disable_quant_qdq: '1' } } : undefined,
            });
            original.set(session, next);
          }
        }
        const sessions = [owner.decoder, owner.joint ?? owner.joiner].filter(Boolean);
        let calls = 0, decoderMs = 0;
        // Combine decoder requests at a barrier. Recurrent states are [layers,B,H].
        // Beam search can supply several rows per utterance. Split them back out
        // before the unmodified app decoder applies token and timestamp rules.
        const axis = name => /states_|^[hc]_(in|out)$/.test(name) ? 1 : 0;
        const merge = (list, dim) => {
          const first = list[0], shape = [...first.dims];
          const layers = dim ? shape[0] : 1;
          shape[dim] = list.reduce((n, t) => n + t.dims[dim], 0);
          const data = new first.data.constructor(list.reduce((n, t) => n + t.size, 0));
          let at = 0;
          for (let k = 0; k < layers; k++) for (const t of list) {
            const stride = t.size / layers;
            data.set(t.data.subarray(k * stride, (k + 1) * stride), at);
            at += stride;
          }
          return new Tensor(first.type, data, shape);
        };
        function part(t, dim, start, count, total) {
          const shape = [...t.dims];
          if (shape[dim] !== total) throw Error('Unexpected output shape ' + shape);
          const layers = dim ? shape[0] : 1;
          const stride = t.size / layers / total;
          const data = new t.data.constructor(count * stride * layers);
          for (let k = 0; k < layers; k++) {
            const offset = (k * total + start) * stride;
            data.set(t.data.subarray(offset, offset + count * stride), k * count * stride);
          }
          shape[dim] = count;
          return new Tensor(t.type, data, shape);
        }
        let active = 0, pending = [], busy = false;
        async function flush() {
          if (busy || !active || pending.length !== active) return;
          busy = true;
          const waiting = pending;
          pending = [];
          try {
            for (const run of new Set(waiting.map(r => r.run))) {
              const group = waiting.filter(r => r.run === run);
              const inputs = Object.keys(group[0].feeds);
              const sizes = group.map(({ feeds }) => feeds[inputs[0]].dims[axis(inputs[0])]);
              const total = sizes.reduce((n, s) => n + s, 0);
              const start = performance.now();
              calls++;
              if (group.length === 1) group[0].resolve(await run(group[0].feeds));
              else {
                const feeds = Object.fromEntries(inputs.map(n => [n, merge(group.map(r => r.feeds[n]), axis(n))]));
                const outputs = await run(feeds);
                let offset = 0;
                for (const [i, row] of group.entries()) {
                  row.resolve(Object.fromEntries(Object.entries(outputs).map(([n, t]) =>
                    [n, part(t, axis(n), offset, sizes[i], total)])));
                  offset += sizes[i];
                }
                for (const t of [...Object.values(feeds), ...Object.values(outputs)]) t.dispose();
              }
              decoderMs += performance.now() - start;
            }
          } catch (error) {
            for (const row of waiting) row.reject(error);
          } finally { busy = false; void flush(); }
        }
        let parallel = false;
        for (const session of [...sessions, ...original.values()]) {
          const run = integrated ? session.run.bind(session) : serialized(session);
          session.run = async (feeds, ...args) => {
            if (parallel) return new Promise((resolve, reject) => {
              pending.push({ run, feeds, resolve, reject });
              void flush();
            });
            const t = performance.now();
            calls++;
            const outputs = await run(feeds, ...args);
            decoderMs += performance.now() - t;
            return outputs;
          };
        }
        window.run = async (size, limit) => {
          if (original.size) {
            owner.decoder = size === 1 ? original.get(sessions[0]) : sessions[0];
            if (sessions[1]) owner.joint = size === 1 ? original.get(sessions[1]) : sessions[1];
          }
          const start = performance.now(), out = [];
          calls = decoderMs = 0;
          parallel = size > 1 && !integrated;
          for (let i = 0; i < limit; i += size) {
            const batch = audio.slice(i, Math.min(limit, i + size));
            active = batch.length;
            if (integrated && batch.length > 1) {
              out.push(...await engine.transcribeBatch(batch, {}));
              continue;
            }
            out.push(...await Promise.all(batch.map(x => engine.transcribe(x).finally(() => {
              active--;
              void flush();
            }))));
          }
          return { size, ms: performance.now() - start, decoderMs, calls, out };
        };
        return { integrated, backend: engine.backend, threads: env.wasm.numThreads, seconds: audio.reduce((n,x) => n + x.length, 0)/16000 };
      }, { modelId, variantId, root, clips: samples, webgpu });
      console.log(key, info);
      const suffix = info.integrated ? (webgpu ? '-app' : '-cpu-app') : (webgpu ? '-gpu' : '');
      const run = (size, limit) => page.evaluate(([s, n]) => window.run(s, n), [size, limit]);
      await run(1, 1);
      if (key === 'mini' || key === 'phonon') await run(2, Math.min(2, samples.length));
      const results = [], sizes = [1, 2, 4, 8].filter(s => s <= samples.length);
      for (let p = 0; p < passes; p++) {
        for (const size of sizes) {
          const result = await run(size, samples.length);
          const serial = results[0] ?? result;
          const changed = [], timings = [];
          let errors = 0;
          result.out.forEach(({ text, words }, i) => {
            if (text !== serial.out[i].text) changed.push(i);
            if (JSON.stringify(words) !== JSON.stringify(serial.out[i].words)) timings.push(i);
            errors += wordErrorDetails(samples[i].reference, text).errors;
          });
          const { ms, decoderMs, calls } = result;
          console.log(key, size, Math.round(ms), Math.round(decoderMs), calls, errors, changed, timings);
          results.push({ ...result, errors, changed, timings });
          if (info.integrated && (changed.length || timings.length)) process.exitCode = 1;
          await Bun.write('temp/cohere-trial/' + key + suffix + '-tdt-' + samples.length + '.json', JSON.stringify({
            info, modelId, variantId, browser: browser.version(), clips: samples, results,
            words: samples.reduce((n, c) => n + referenceWords(c.reference).length, 0),
          }));
        }
        sizes.reverse();
      }
    } catch (error) { console.error(key, error.message.slice(0, 800)); process.exitCode = 1; }
    finally { await page.close(); }
  }
} finally {
  await browser?.close();
  await server.close();
}
