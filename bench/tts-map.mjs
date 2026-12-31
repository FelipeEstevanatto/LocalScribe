// Generate WAVs through the real UI, then score them with models-stt.mjs.
import { chromium } from 'playwright';
import { resolve } from 'node:path';
import { referenceWords } from '../src/app/benchmark.ts';
import { Mp3Encoder } from '@breezystack/lamejs';
import { prompts, warmup } from './tts-prompts.mjs';

const experimental = process.env.WOOF_DEVICE === 'ar';
const kokoro = process.env.KOKORO_DEVICE;
if (kokoro && (process.argv.length !== 3 || !['webgpu', 'wasm'].includes(kokoro) ||
    !['kokoro', 'naturalness'].includes(process.argv[2]) || experimental)) {
  throw Error('Use KOKORO_DEVICE=webgpu or wasm with kokoro or naturalness.');
}
const root = kokoro ? 'temp/perf/kokoro-' + kokoro : experimental ? 'temp/perf/tts-woof-ar' : 'temp/perf/tts-map';
if (experimental && !['woof', 'naturalness'].includes(process.argv[2])) {
  throw Error('Use WOOF_DEVICE=ar only for woof generation or naturalness scoring.');
}
const models = ['tiny-voca', 'kokoro', 'woof', 'phonon', 'kale', 'supertonic', 'reverb', 'pokka'];
const locales = id => ['supertonic', 'reverb', 'pokka'].includes(id) ? ['en', 'pt-BR'] : ['en'];

async function speak(page, text, file) {
  await page.fill('#tts-text', text);
  const result = await page.evaluate(async () => {
    const button = document.querySelector('#tts-generate-btn');
    const status = document.querySelector('#tts-status');
    if (button.disabled) throw Error(status.textContent || 'Generation disabled');
    status.textContent = '';
    const start = performance.now();
    window.__ttsStart = start;
    window.__ttsFirst = null;
    button.click();
    while (button.disabled || !status.textContent) {
      if (performance.now() - start > 360000) throw Error('Timed out: ' + status.textContent);
      await new Promise(done => setTimeout(done, 5));
    }
    const ms = performance.now() - start;
    if (!status.textContent.includes('audio is ready')) throw Error(status.textContent);
    const blob = await (await fetch(document.querySelector('#tts-download').href)).blob();
    const wav = await blob.arrayBuffer();
    const header = new DataView(wav);
    if (header.getUint32(0) !== 0x52494646 || header.getUint32(36) !== 0x64617461) throw Error('Unexpected WAV');
    const seconds = header.getUint32(40, true) / header.getUint32(28, true);
    const data = await new Promise(done => {
      const reader = new FileReader();
      reader.onload = () => done(reader.result.split(',')[1]);
      reader.readAsDataURL(blob);
    });
    return {
      ms: Math.round(ms * 10) / 10,
      firstAudioMs: window.__ttsFirst == null ? null : Math.round(window.__ttsFirst * 10) / 10,
      seconds,
      data,
    };
  });
  await Bun.write(root + '/' + file, Buffer.from(result.data, 'base64'));
  console.log(file, result.ms, result.seconds.toFixed(2));
  return { file, reference: text, ms: result.ms, firstAudioMs: result.firstAudioMs, seconds: result.seconds };
}

async function generate(browser, id, locale) {
  const page = await browser.newPage();
  let submissions = 0;
  if (kokoro === 'webgpu') {
    // Dev server only. Confirm execution inside the worker, independently of the UI label.
    page.on('console', m => { if (m.text() === 'Kokoro GPU submit') submissions++; });
    await page.context().route('**/src/tts/kokoro-worker.ts*', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: await response.text() + `
        const submit = GPUQueue.prototype.submit;
        let reported = false;
        self.addEventListener('message', e => { if (e.data.type === 'generate') reported = false; });
        GPUQueue.prototype.submit = function(...args) {
          const result = submit.apply(this, args);
          if (!reported) console.log('Kokoro GPU submit');
          reported = true;
          return result;
        };
      ` });
    });
  }
  page.setDefaultTimeout(15000);
  page.on('pageerror', console.error);
  page.on('dialog', d => d.accept());
  page.on('console', m => { if (/fallback|using WebAssembly|Woof WebGPU|shader module/i.test(m.text())) console.warn(m.text()); });
  try {
    await page.addInitScript(() => {
    window.__ttsStart = 0;
    window.__ttsFirst = null;
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (window.__ttsStart && window.__ttsFirst == null) {
        const delay = Math.max(0, (args[0] ?? this.context.currentTime) - this.context.currentTime) * 1000;
        window.__ttsFirst = performance.now() - window.__ttsStart + delay;
      }
      return start.apply(this, args);
    };
  });
  await page.goto((process.env.BENCH_URL ?? 'http://localhost:5174') + '/text-to-speech/?ui=en');
    await page.waitForSelector('#tts-format option[value=wav]', { state: 'attached' });
    await page.selectOption('#tts-model', id, { force: true });
    await page.selectOption('#tts-format', 'wav');
    if (kokoro === 'wasm') await page.selectOption('#tts-kokoro-device', kokoro);
    if (kokoro === 'webgpu' && await page.inputValue('#tts-kokoro-device') !== 'auto') throw Error('Kokoro must default to Auto');
    if (id === 'woof') await page.selectOption('#tts-woof-device', experimental ? 'webgpu' : process.env.WOOF_DEVICE ?? 'auto');
    const lang = locale === 'en' ? 'en' : 'pt';
    if (id === 'supertonic' || id === 'pokka') await page.selectOption('#tts-language', lang);
    if (id === 'reverb') {
      await page.selectOption('#tts-reverb-language', lang);
      await page.setInputFiles('#tts-reverb-clip', resolve(root, 'supertonic-' + locale + '-warm.wav'));
      await page.waitForFunction(() => !document.querySelector('#tts-reverb-clip-status').textContent.includes('Decoding'));
      await page.fill('#tts-reverb-transcript', warmup[locale]);
    }
    const key = id + '-' + locale;
    const settings = await page.evaluate(() => Object.fromEntries(['model','voice','woof-device','kokoro-device','phonemizer','speed'].map(k =>
      [k, document.getElementById('tts-' + k)?.value])));
    console.log(key, settings);
    await speak(page, warmup[locale], key + '-warm.wav');
    if (id === 'kokoro') console.log('Kokoro warm-up backend', await page.getAttribute('#tts-meta', 'data-backend'));
    const clips = [];
    for (const [i, text] of prompts[locale].entries()) {
      const before = submissions;
      clips.push(await speak(page, text, key + '-' + i + '.wav'));
      if (id === 'kokoro') {
        const actual = await page.getAttribute('#tts-meta', 'data-backend');
        if (actual !== (kokoro ?? 'webgpu')) throw Error('Unexpected Kokoro backend for clip ' + i);
        settings.backend = actual === 'webgpu' ? 'WebGPU' : 'CPU';
      }
      if (kokoro === 'webgpu' && submissions === before) throw Error('No GPU submission for clip ' + i);
    }
    if (id === 'woof') {
      settings.backend = await page.getAttribute('#tts-meta', 'data-backend');
      console.log('Woof backend', settings.backend);
      if (settings['woof-device'] !== 'auto' && settings['woof-device'] !== settings.backend.toLowerCase()) throw Error('Unexpected Woof backend');
    } else if (id !== 'kokoro') {
      settings.backend = await page.getAttribute('#tts-meta', 'data-backend');
    }
    const run = JSON.stringify({ id, locale, settings, browser: browserVersion, clips });
    await Bun.write(root + '/' + key + '.json', run);
    if (experimental || kokoro) await Bun.write(root + '/corpus.json', JSON.stringify(clips));
    if (id === 'woof' && settings.backend === 'CPU') await Bun.write(root + '/woof-cpu.json', run);
  } finally { await page.close(); }
}

async function preview(file) {
  const wav = await Bun.file(root + '/' + file).arrayBuffer();
  const header = new DataView(wav);
  if (header.getUint16(22, true) !== 1 || header.getUint16(34, true) !== 16) throw Error(file);
  const encoder = new Mp3Encoder(1, header.getUint32(24, true), 96);
  const samples = new Int16Array(wav, 44);
  const parts = [];
  for (let i = 0; i < samples.length; i += 1152) parts.push(encoder.encodeBuffer(samples.subarray(i, i + 1152)));
  parts.push(encoder.flush());
  await Bun.write('public/voice-samples/' + file.replace('-0.wav', '.mp3'), new Blob(parts));
}

// Run separately from synthesis timing. See the pinned export's model card
// for the single-utterance, mono 16 kHz input and already scaled MOS output.
async function naturalness() {
  const { InferenceSession, Tensor } = await import('onnxruntime-node');
  const model = root + '/utmos22_strong.onnx';
  if (!await Bun.file(model).exists()) {
    const response = await fetch('https://huggingface.co/OpenVoiceOS-Model-Exports/utmos-onnx/resolve/ff41b8f440cb12ecda18261f9ff7326d058275ce/utmos22_strong.onnx');
    if (!response.ok) throw Error('UTMOS download: ' + response.status);
    await Bun.write(model, response);
  }
  const session = await InferenceSession.create(resolve(model), { intraOpNumThreads: 4 });
  const browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge' });
  const scores = {};
  try {
    const page = await browser.newPage();
    for (const { file } of await Bun.file(root + '/corpus.json').json()) {
      const wav = await Bun.file(root + '/' + file).arrayBuffer();
      const encoded = await page.evaluate(async base64 => {
        const context = new OfflineAudioContext(1, 1, 16000);
        const audio = await context.decodeAudioData(Uint8Array.fromBase64(base64).buffer);
        return new Uint8Array(audio.getChannelData(0).buffer).toBase64();
      }, Buffer.from(wav).toString('base64'));
      const buffer = Buffer.from(encoded, 'base64');
      const samples = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
      const { mos } = await session.run({ wave: new Tensor('float32', samples, [1, samples.length]) });
      scores[file] = { score: +mos.data[0].toFixed(5), hash: Bun.hash(wav).toString() };
      console.log(file, scores[file].score);
    }
    await Bun.write(root + '/mos.json', JSON.stringify(scores));
  } finally {
    await browser.close();
    await session.release();
  }
}

async function score(report) {
  const corpus = [];
  const runs = [];
  for (const id of models) for (const locale of locales(id)) {
    const run = await Bun.file(root + '/' + id + '-' + locale + '.json').json();
    if (run.settings.model !== id || run.locale !== locale || run.clips.length !== prompts[locale].length ||
        run.settings.speed !== '1' || (runs.length && runs[0].browser !== run.browser) ||
        (id === 'kokoro' && (run.settings.backend !== 'WebGPU' || !['auto', 'webgpu'].includes(run.settings['kokoro-device']))) ||
        run.clips.some((c, i) => c.reference !== prompts[locale][i] || c.file !== id + '-' + locale + '-' + i + '.wav' ||
          !(c.ms > 0 && c.seconds > 0))) throw Error('Invalid synthesis run: ' + id);
    runs.push(run);
    corpus.push(...run.clips);
  }
  if (!report) {
    await Bun.write(root + '/corpus.json', JSON.stringify(corpus));
    return;
  }
  const [asr] = (await Bun.file(root + '/scores.json').json()).results;
  if (asr.model !== 'parakeet-ultra' || asr.variant !== 'w4a8' || asr.cases.length !== corpus.length) throw Error('Invalid recognizer run');
  let index = 0;
  const ratings = await Bun.file(root + '/mos.json').json();
  for (const {file} of corpus) {
    const rating = ratings[file];
    if (!Number.isFinite(rating?.score) || rating.hash !== Bun.hash(await Bun.file(root + '/' + file).arrayBuffer()).toString()) {
      throw Error('Missing or stale UTMOS result: ' + file);
    }
  }
  const baselines = new Map();
  for (const [id, path] of [['woof', root + '/woof-cpu.json'], ['kokoro', 'temp/perf/kokoro-wasm/kokoro-en.json']]) {
    const file = Bun.file(path);
    if (await file.exists()) baselines.set(id, await file.json());
  }
  const rows = runs.map(({id, locale, settings, clips, browser}) => {
    const cpu = baselines.get(id);
    const paired = ['WebGPU', 'Hybrid'].includes(settings.backend) && cpu?.id === id &&
      cpu.browser === browser && cpu.locale === locale &&
      (id === 'kokoro' ? cpu.settings['kokoro-device'] === 'wasm' : cpu.settings.backend === 'CPU') &&
      cpu.settings.voice === settings.voice && cpu.settings.speed === settings.speed &&
      cpu.clips.length === clips.length && cpu.clips.every((c, i) => c.ms > 0 &&
        c.reference === clips[i].reference && c.seconds === clips[i].seconds);
    const errors = clips.map(c => {
      const sample = asr.cases[index++];
      const edits = sample.errorRate * referenceWords(c.reference).length;
      if (sample.error || sample.language || sample.label !== 'quality' || sample.metric !== 'wer' || !Number.isFinite(sample.errorRate) ||
          Math.abs(edits - Math.round(edits)) > 1e-6 || sample.length !== resolve(root, c.file)) throw Error(c.file);
      return Math.round(edits);
    });
    return { id, locale, voice: settings.voice, backend: settings.backend,
      cpuMs: paired ? cpu.clips.map(c => c.ms) : undefined, errors, mos: clips.map(c => ratings[c.file].score), ms: clips.map(c => c.ms),
      firstMs: clips.some(c => c.firstAudioMs != null) ? clips.map(c => c.firstAudioMs ?? null) : undefined,
      seconds: clips.map(c => +c.seconds.toFixed(4)) };
  });
  for (const run of runs) await preview(run.clips[0].file);
  const sets = Object.fromEntries(Object.entries(prompts).map(([locale, texts]) =>
    [locale, { text: texts[0], words: texts.map(t => referenceWords(t).length) }]));
  await Bun.write('src/tts/data/tts-benchmarks.json', JSON.stringify({ browser: runs[0].browser, sets, rows }, null, 2)
    .replace(/\[\s+([\d.,\s]+)\]/g, (_, values) => '[' + values.trim().replace(/\s+/g, ' ') + ']') + '\n');
}

if (process.argv[2] === 'naturalness') {
  await naturalness();
  process.exit(0);
}
if (['manifest', 'report'].includes(process.argv[2])) {
  await score(process.argv[2] === 'report');
  process.exit(0);
}

const mapProfile = process.env.TTS_MAP_PROFILE ? resolve(process.env.TTS_MAP_PROFILE) : '';
const browser = mapProfile
  ? await chromium.launchPersistentContext(mapProfile, {
    channel: process.env.BENCH_CHANNEL ?? 'msedge',
    headless: true,
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
  })
  : await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge',
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
const browserVersion = typeof browser.version === 'function'
  ? browser.version()
  : browser.browser()?.version() ?? '';
try {
  for (const id of models) for (const locale of locales(id)) {
    if (process.argv.length > 2 && !process.argv.slice(2).includes(id)) continue;
    try { await generate(browser, id, locale); }
    catch (error) { console.error(id, locale, error); process.exitCode = 1; }
  }
} finally { await browser.close(); }
