/**
 * Extended text-to-speech benchmark: conversation, number words, punctuation,
 * names, long paragraphs and assistant commands in English, plus Portuguese
 * conversation prompts for the multilingual engines.
 *
 *   bun bench/tts-suite.mjs run all
 *   bun bench/tts-suite.mjs score
 *   bun bench/tts-suite.mjs report
 *
 * Optional run flags: --runs N, --limit N, --profile <dir>, --seed N for
 * deterministic Supertonic noise, and --shuffle [seed] for clip order.
 * `score` caches ASR transcripts and UTMOS ratings by WAV hash; add --force
 * to ignore the cache. Generated audio and raw results stay under
 * temp/tts-suite/ (ignored by git). The compact summary is written to
 * bench/results/tts-extended.json.
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  numericRecall, punctuationOverlap, referenceWords, SAMPLE_TRANSCRIPT, wordErrorDetails,
} from '../src/app/benchmark.ts';
import { prompts, warmup } from './tts-prompts.mjs';

const ROOT = resolve('temp/tts-suite');
const FILES = join(ROOT, 'files');
const RUNS = join(ROOT, 'runs');
const SUMMARY = resolve('bench/results/tts-extended.json');
const BASE = process.env.BENCH_URL ?? 'http://127.0.0.1:5174';
const CHANNEL = process.env.BENCH_CHANNEL ?? 'msedge';
const UTMOS_URL = 'https://huggingface.co/OpenVoiceOS-Model-Exports/utmos-onnx/resolve/ff41b8f440cb12ecda18261f9ff7326d058275ce/utmos22_strong.onnx';
const GPU_ARGS = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'];

const EXTRA_EN = [
  // Number words and tricky rhythm.
  ['numbers-0', 'numbers', 'The invoice total is four thousand two hundred fifty dollars and fifty cents, due on March seventeenth at nine forty-five in the morning.'],
  ['numbers-1', 'numbers', 'Flight two hundred four departs from Gate twelve at six oh five in the evening.'],
  ['numbers-2', 'numbers', 'Add three and a half cups of flour, half a teaspoon of salt, and bake at three hundred seventy-five degrees for twenty-two minutes.'],
  ['numbers-3', 'numbers', 'Call extension four hundred seven before five thirty on Friday, October ninth.'],
  ['numbers-4', 'numbers', 'The temperature fell from thirty-one degrees to minus four degrees overnight.'],
  ['numbers-5', 'numbers', 'The third-place runner finished the ten-kilometer race in forty-eight minutes and twelve seconds.'],
  ['numbers-6', 'numbers', 'Please send twenty-four hundred units by the first of next month.'],
  ['numbers-7', 'numbers', 'In nineteen ninety-eight, twenty-four students planted one hundred fifty trees along a one-point-seven-five-mile trail.'],
  // Punctuation, pauses and sentence boundaries.
  ['punct-0', 'punctuation', '"Wait!" she said. "Did you really read the whole chapter?"'],
  ['punct-1', 'punctuation', 'The recipe calls for basil, oregano, and thyme; I only had parsley.'],
  ['punct-2', 'punctuation', 'First, preheat the oven (to one hundred eighty degrees), then grease the pan.'],
  ['punct-3', 'punctuation', 'Well... I suppose we could try again tomorrow, could we not?'],
  ['punct-4', 'punctuation', 'Please bring the following items: bread, cheese, apples, and napkins.'],
  ['punct-5', 'punctuation', 'It was a long, quiet winter, and nobody complained.'],
  // Names, places and technical terms.
  ['names-0', 'names', 'Saoirse and Grzegorz met Doctor Priya Nair at the I B M office near the Thames.'],
  ['names-1', 'names', 'Use H T T P S, J S O N, S Q Lite, and TypeScript to build the A P I on GitHub.'],
  ['names-2', 'names', 'The train from Birmingham to Edinburgh stops at York and Newcastle.'],
  ['names-3', 'names', 'Maya Chen reviewed the Fourier transform notes in the Q3 report.'],
  // Long-form paragraphs exercise chunking and streaming.
  ['long-0', 'long-form', 'The morning train leaves after breakfast and arrives just before noon. Could you leave the blue umbrella beside the kitchen door? After three days of rain, the children finally played outside, and the garden felt fresh again.'],
  ['long-1', 'long-form', 'We crossed the old wooden bridge and followed the path along the river. My sister works at the library, but she studies music at night. First, open the window. Then turn off the fan and close the door.'],
  ['long-2', 'long-form', 'Although the forecast looked promising, thick fog delayed the flight to Edinburgh. The pharmacist carefully explained which prescription required refrigeration. Please record the address, check the receipt and return the borrowed equipment.'],
  // Short assistant-style commands.
  ['cmd-0', 'commands', 'Set the kitchen timer for ten minutes and turn off the porch light.'],
  ['cmd-1', 'commands', 'Remind me to call Mom at seven o clock and buy milk on the way home.'],
  ['cmd-2', 'commands', 'Play the next track, skip this one, and lower the volume by half.'],
  ['cmd-3', 'commands', 'Open the front door, close the blinds, and start the robot vacuum.'],
];

function corpus() {
  const clips = [];
  for (const [index, text] of prompts.en.entries()) {
    clips.push({ id: `conversation-en-${index}`, category: 'conversation-en', locale: 'en', language: 'English', text });
  }
  for (const [id, category, text] of EXTRA_EN) {
    clips.push({ id, category, locale: 'en', language: 'English', text });
  }
  for (const [index, text] of prompts['pt-BR'].entries()) {
    clips.push({ id: `conversation-pt-${index}`, category: 'conversation-pt', locale: 'pt-BR', language: 'Portuguese', text });
  }
  return clips;
}

const CONFIG = {
  'tiny-voca': { locales: ['en'], voices: { en: '0' } },
  kokoro: { locales: ['en'], voices: { en: 'af_heart' } },
  woof: { locales: ['en'], voices: { en: 'juno' } },
  phonon: { locales: ['en'], voices: { en: 'default' } },
  kale: { locales: ['en'], voices: { en: 's057b' } },
  pokka: { locales: ['en', 'pt-BR'], voices: { en: 'en-us-f', 'pt-BR': 'pt' } },
  supertonic: { locales: ['en', 'pt-BR'], voices: { en: 'F1', 'pt-BR': 'F1' } },
  reverb: { locales: ['en', 'pt-BR'], voices: { en: 'reference', 'pt-BR': 'reference' } },
};
const ENGINES = Object.keys(CONFIG);

function parseRunArgs(args) {
  let runs = 1;
  let limit = 0;
  let profile = resolve('temp/tts-suite/profile');
  let seed = null;
  let shuffleSeed = null;
  const targets = [];
  const number = (value, label) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new Error(`${label} must be a number.`);
    return parsed;
  };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--runs') {
      runs = Math.max(1, Math.round(Number(args[++index]) || 1));
    } else if (args[index] === '--limit') {
      limit = Math.max(0, Math.round(Number(args[++index]) || 0));
    } else if (args[index] === '--profile') {
      profile = resolve(args[++index] ?? 'temp/tts-suite/profile');
    } else if (args[index] === '--seed') {
      seed = number(args[++index], 'Seed');
    } else if (args[index] === '--shuffle') {
      shuffleSeed = nextArgIsNumber(args, index) ? Math.trunc(number(args[++index], 'Shuffle seed')) : 1;
    } else if (!args[index].startsWith('--')) {
      targets.push(args[index]);
    }
  }
  return { runs, limit, profile, seed, shuffleSeed, targets };
}

function nextArgIsNumber(args, index) {
  return index + 1 < args.length && /^-?\d+(?:\.\d+)?$/.test(args[index + 1]);
}

function shuffled(values, seed) {
  const random = mulberry32(seed);
  const out = values.slice();
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [out[index], out[swap]] = [out[swap], out[index]];
  }
  return out;
}

function references() {
  const directory = join(FILES, 'references');
  mkdirSync(directory, { recursive: true });
  return {
    supertonic: (locale) => join(directory, `supertonic-${locale}.wav`),
  };
}

function encodeWavFromBase64(result) {
  return Buffer.from(result.b64, 'base64');
}

const INIT_SCRIPT = () => {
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
};

async function speak(page, text, outputPath, saveData) {
  await page.fill('#tts-text', text);
  const result = await page.evaluate(async ({ saveData }) => {
    const button = document.getElementById('tts-generate-btn');
    const status = document.getElementById('tts-status');
    if (button.disabled) throw new Error(status?.textContent || 'Generation disabled');
    status.textContent = '';
    const start = performance.now();
    window.__ttsStart = start;
    window.__ttsFirst = null;
    button.click();
    while (button.disabled || !status.textContent) {
      if (performance.now() - start > 360_000) throw new Error(`Timed out: ${status.textContent}`);
      await new Promise((done) => setTimeout(done, 4));
    }
    const ms = performance.now() - start;
    if (!status.textContent.includes('audio is ready')) throw new Error(status.textContent.trim());
    const href = document.getElementById('tts-download').href;
    const bytes = new Uint8Array(await (await fetch(href)).arrayBuffer());
    const view = new DataView(bytes.buffer);
    if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(36, false) !== 0x64617461) {
      throw new Error('Unexpected WAV output');
    }
    const sampleRate = view.getUint32(24, true);
    const seconds = view.getUint32(40, true) / (sampleRate * 2);
    let b64 = null;
    if (saveData) {
      let text = '';
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        text += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      b64 = btoa(text);
    }
    return {
      ms: +ms.toFixed(1),
      firstAudioMs: window.__ttsFirst == null ? null : +window.__ttsFirst.toFixed(1),
      seconds: +seconds.toFixed(4),
      sampleRate,
      backend: document.getElementById('tts-meta').dataset.backend || '',
      b64,
    };
  }, { saveData });
  if (saveData) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, encodeWavFromBase64(result));
  }
  const { b64: _data, ...sample } = result;
  return sample;
}

async function generateEngine(engine, clips, runs, limit, profile, seed, canonicalOrder) {
  const config = CONFIG[engine];
  const engineFile = join(RUNS, `${engine}.json`);
  const previous = existsSync(engineFile) ? JSON.parse(readFileSync(engineFile, 'utf8')) : null;
  const data = previous?.clips?.length ? previous : {
    benchmark: 'tts-suite',
    engine,
    config,
    browser: '',
    env: {},
    warmupMs: {},
    clips: [],
  };
  if (seed === null) delete data.seed;
  else data.seed = seed;
  const selected = clips.filter((clip) => config.locales.includes(clip.locale));
  const limited = limit > 0 ? selected.slice(0, limit) : selected;
  const byId = new Map(data.clips.map((entry) => [entry.id, entry]));
  const referencesFor = references();

  const context = await chromium.launchPersistentContext(profile, {
    channel: CHANNEL,
    headless: true,
    args: GPU_ARGS,
    viewport: { width: 1440, height: 1000 },
  });
  try {
    await context.addInitScript(INIT_SCRIPT);
    data.browser = context.browser()?.version() ?? '';
    for (const locale of config.locales) {
      const localeClips = limited.filter((clip) => clip.locale === locale);
      if (!localeClips.length) continue;
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      page.on('pageerror', (error) => console.error('PAGEERROR', error.message.slice(0, 300)));
      page.on('dialog', (dialog) => dialog.accept());
      try {
        const query = new URLSearchParams({ ui: 'en' });
        if (seed !== null) query.set('tts-seed', String(seed));
        await page.goto(`${BASE}/text-to-speech/?${query}`, { waitUntil: 'load' });
        await page.waitForSelector('#tts-format option[value=wav]', { state: 'attached' });
        await page.selectOption('#tts-model', engine, { force: true });
        await page.selectOption('#tts-format', 'wav');
        if (engine === 'supertonic' || engine === 'pokka') await page.selectOption('#tts-language', locale === 'en' ? 'en' : 'pt');
        if (engine === 'kale') await page.selectOption('#tts-voice', config.voices[locale], { force: true });
        if (engine === 'phonon') await page.selectOption('#tts-voice', 'default', { force: true });
        if (!data.env.userAgent) {
          data.env = await page.evaluate(async () => {
            const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
            return {
              userAgent: navigator.userAgent,
              crossOriginIsolated,
              hardwareConcurrency: navigator.hardwareConcurrency,
              gpuAdapter: adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description } : null,
            };
          });
        }
        let referencePath = resolve('public/samples/jfk.wav');
        let referenceTranscript = SAMPLE_TRANSCRIPT;
        if (engine === 'reverb') {
          const generated = referencesFor.supertonic(locale);
          if (existsSync(generated)) {
            referencePath = generated;
            referenceTranscript = warmup[locale];
          } else if (locale !== 'en') {
            throw new Error('Run supertonic before reverb so the Portuguese reference exists.');
          }
          await page.selectOption('#tts-reverb-language', locale === 'en' ? 'en' : 'pt');
          await page.setInputFiles('#tts-reverb-clip', referencePath);
          await page.waitForFunction(() => !document.querySelector('#tts-reverb-clip-status').textContent.includes('Decoding'));
          await page.fill('#tts-reverb-transcript', referenceTranscript);
        }

        const warmupPath = engine === 'supertonic'
          ? referencesFor.supertonic(locale)
          : join(FILES, 'references', `${engine}-${locale}-warm.wav`);
        const warm = await speak(page, warmup[locale], warmupPath, engine === 'supertonic');
        data.warmupMs[locale] = warm.ms;
        console.error(`${engine}/${locale} warmup ${warm.ms} ms (${warm.backend || 'n/a'})`);

        for (const [index, clip] of localeClips.entries()) {
          const outputPath = join(FILES, engine, `${clip.id}.wav`);
          const entry = {
            id: clip.id,
            locale: clip.locale,
            language: clip.language,
            category: clip.category,
            reference: clip.text,
            wav: relative(ROOT, outputPath).replaceAll('\\', '/'),
            runs: [],
          };
          try {
            for (let run = 0; run < runs; run += 1) {
              const sample = await speak(page, clip.text, outputPath, run === 0);
              entry.runs.push(sample);
            }
            if (entry.runs[0]) entry.seconds = entry.runs[0].seconds;
            console.error(`${engine}/${locale} ${clip.id} ${entry.runs.map((run) => run.ms).join('/')} ms · ${entry.seconds?.toFixed(2)} s`);
          } catch (error) {
            entry.error = String(error instanceof Error ? error.message : error).slice(0, 400);
            console.error(`${engine}/${locale} ${clip.id} ERROR ${entry.error}`);
          }
          byId.set(clip.id, entry);
          data.clips = [...byId.values()].sort((left, right) =>
            (canonicalOrder.get(left.id) ?? 0) - (canonicalOrder.get(right.id) ?? 0));
          mkdirSync(dirname(engineFile), { recursive: true });
          writeFileSync(engineFile, JSON.stringify(data, null, 2) + '\n');
          if ((index + 1) % 8 === 0) console.error(`${engine}/${locale} ${index + 1}/${localeClips.length}`);
        }
      } finally {
        await page.close();
      }
    }
  } finally {
    await context.close();
  }
}

async function run(args) {
  mkdirSync(FILES, { recursive: true });
  mkdirSync(RUNS, { recursive: true });
  const { runs, limit, profile, seed, shuffleSeed, targets: parsed } = parseRunArgs(args);
  mkdirSync(profile, { recursive: true });
  const targets = parsed.length && parsed[0] !== 'all' ? parsed : ENGINES;
  const allClips = corpus();
  const canonicalOrder = new Map(allClips.map((clip, position) => [clip.id, position]));
  const clips = shuffleSeed === null ? allClips : shuffled(allClips, shuffleSeed);
  if (shuffleSeed !== null) console.error(`Shuffled clip order with seed ${shuffleSeed}`);
  for (const engine of targets) {
    if (!CONFIG[engine]) throw new Error(`Unknown TTS engine: ${engine}`);
    console.error(`\n=== ${engine} ===`);
    await generateEngine(engine, clips, runs, limit, profile, seed, canonicalOrder);
  }
}

const CACHE_PATH = join(ROOT, 'score-cache.json');
const CACHE_VERSION = 1;

function loadScoreCache() {
  if (!existsSync(CACHE_PATH)) return { version: CACHE_VERSION, asr: {}, utmos: {} };
  try {
    const data = JSON.parse(readFileSync(CACHE_PATH, 'utf8'));
    if (data.version === CACHE_VERSION) {
      data.asr ??= {};
      data.utmos ??= {};
      return data;
    }
  } catch {
    // A corrupt cache is rebuilt on this run.
  }
  return { version: CACHE_VERSION, asr: {}, utmos: {} };
}

function saveScoreCache(cache) {
  writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2) + '\n');
}

async function score(force = false) {
  const files = readdirSync(RUNS).filter((name) => name.endsWith('.json')).sort();
  if (!files.length) throw new Error('No generated runs found. Run `bun bench/tts-suite.mjs run all` first.');
  const lookup = [];
  for (const name of files) {
    const data = JSON.parse(readFileSync(join(RUNS, name), 'utf8'));
    for (const clip of data.clips ?? []) {
      if (clip.error || !clip.wav || !existsSync(join(ROOT, clip.wav))) continue;
      const bytes = await Bun.file(join(ROOT, clip.wav)).arrayBuffer();
      lookup.push({
        engine: data.engine,
        id: clip.id,
        file: clip.wav,
        reference: clip.reference,
        hash: Bun.hash(bytes).toString(),
      });
    }
  }
  if (!lookup.length) throw new Error('No generated WAV files to score.');

  const asrModel = process.env.TTS_ASR_MODEL ?? 'parakeet-ultra';
  const asrVariant = process.env.TTS_ASR_VARIANT ?? 'w4a8';
  const asrDevice = process.env.TTS_ASR_DEVICE ?? 'webgpu';
  const asrKey = `${asrModel}/${asrVariant}/${asrDevice}`;
  const cache = force ? { version: CACHE_VERSION, asr: {}, utmos: {} } : loadScoreCache();
  const asrCache = cache.asr[asrKey] ??= {};

  const recognized = {};
  const pendingAsr = [];
  for (const entry of lookup) {
    const key = `${entry.engine}:${entry.id}`;
    if (Object.hasOwn(asrCache, entry.hash)) recognized[key] = asrCache[entry.hash];
    else pendingAsr.push(entry);
  }
  const uniquePendingAsr = [...new Map(pendingAsr.map((entry) => [entry.hash, entry])).values()];
  if (uniquePendingAsr.length) {
    const corpusPath = join(ROOT, 'asr-corpus.json');
    writeFileSync(corpusPath, JSON.stringify(uniquePendingAsr.map((entry) => ({
      file: entry.file,
      reference: entry.reference,
      metric: 'wer',
    })), null, 2) + '\n');
    const scoresPath = join(ROOT, 'asr-scores.json');
    console.error(`Scoring ${uniquePendingAsr.length} new or changed clips with ${asrModel}/${asrVariant} (${lookup.length - pendingAsr.length} cache hits)`);
    const child = Bun.spawn([
      'bun', 'bench/models-stt.mjs',
      '--model', asrModel, '--variant', asrVariant, '--device', asrDevice,
      '--corpus', corpusPath, '--runs', '1', '--output', scoresPath,
      '--profile-dir', join(ROOT, 'asr-profile'),
    ], { stdout: 'ignore', stderr: 'inherit' });
    if (await child.exited) throw new Error('The ASR scorer failed.');
    const asr = JSON.parse(readFileSync(scoresPath, 'utf8')).results?.[0];
    if (!asr || asr.cases?.length !== uniquePendingAsr.length) throw new Error('Invalid ASR scores.');
    uniquePendingAsr.forEach((entry, index) => {
      const sample = asr.cases[index];
      if (sample.error) throw new Error(`ASR failed on ${entry.engine}/${entry.id}: ${sample.error}`);
      asrCache[entry.hash] = sample.text ?? '';
    });
    saveScoreCache(cache);
  } else {
    console.error(`ASR cache hit for all ${lookup.length} clips`);
  }
  for (const entry of lookup) {
    const key = `${entry.engine}:${entry.id}`;
    recognized[key] = Object.hasOwn(asrCache, entry.hash) ? asrCache[entry.hash] : '';
  }
  writeFileSync(join(ROOT, 'asr-text.json'), JSON.stringify(recognized, null, 2) + '\n');

  const ratings = {};
  const pendingUtmos = lookup.filter((entry) => !Object.hasOwn(cache.utmos, entry.hash));
  const uniquePendingUtmos = [...new Map(pendingUtmos.map((entry) => [entry.hash, entry])).values()];
  if (uniquePendingUtmos.length) {
    const modelPath = join(ROOT, 'utmos22_strong.onnx');
    if (!existsSync(modelPath)) {
      const response = await fetch(UTMOS_URL);
      if (!response.ok) throw new Error(`UTMOS download: ${response.status}`);
      await Bun.write(modelPath, response);
    }
    const { InferenceSession, Tensor } = await import('onnxruntime-node');
    const session = await InferenceSession.create(modelPath, { intraOpNumThreads: 4 });
    const browser = await chromium.launch({ channel: CHANNEL });
    try {
      const page = await browser.newPage();
      console.error(`Scoring ${uniquePendingUtmos.length} new or changed clips with UTMOS (${lookup.length - pendingUtmos.length} cache hits)`);
      for (const entry of uniquePendingUtmos) {
        const wav = await Bun.file(join(ROOT, entry.file)).arrayBuffer();
        const encoded = await page.evaluate(async (base64) => {
          const context = new OfflineAudioContext(1, 1, 16000);
          const audio = await context.decodeAudioData(Uint8Array.fromBase64(base64).buffer);
          return new Uint8Array(audio.getChannelData(0).buffer).toBase64();
        }, Buffer.from(wav).toString('base64'));
        const buffer = Buffer.from(encoded, 'base64');
        const samples = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
        const { mos } = await session.run({ wave: new Tensor('float32', samples, [1, samples.length]) });
        const rating = +mos.data[0].toFixed(5);
        cache.utmos[entry.hash] = rating;
        console.error(`UTMOS ${entry.engine}/${entry.id} ${rating.toFixed(4)}`);
      }
      saveScoreCache(cache);
    } finally {
      await browser.close();
      await session.release();
    }
  } else {
    console.error(`UTMOS cache hit for all ${lookup.length} clips`);
  }
  for (const entry of lookup) {
    ratings[entry.file] = { score: cache.utmos[entry.hash], hash: entry.hash };
  }
  writeFileSync(join(ROOT, 'mos.json'), JSON.stringify(ratings, null, 2) + '\n');
}

function round(value, places = 2) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function quantile(sorted, fraction) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))];
}

function timingStats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted.length ? (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2 : 0;
  const mean = sorted.length ? sorted.reduce((sum, value) => sum + value, 0) / sorted.length : 0;
  const variance = sorted.length ? sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / sorted.length : 0;
  return {
    n: sorted.length,
    medianMs: round(median, 1),
    p90Ms: round(quantile(sorted, 0.9), 1),
    meanMs: round(mean, 1),
    stdMs: round(Math.sqrt(variance), 1),
  };
}

function sampleStats(values) {
  if (!values.length) return { n: 0, mean: 0, median: 0, std: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return {
    n: values.length,
    mean: round(mean, 4),
    median: round((sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2, 4),
    std: round(Math.sqrt(variance), 4),
  };
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapCi(rows, iterations = 500) {
  if (!rows.length) return [0, 0];
  const random = mulberry32(0x7a7a0de);
  const values = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let errors = 0;
    let units = 0;
    for (let sample = 0; sample < rows.length; sample += 1) {
      const row = rows[Math.floor(random() * rows.length)];
      errors += row.errors;
      units += row.units;
    }
    values.push(units ? (100 * errors) / units : 0);
  }
  values.sort((a, b) => a - b);
  return [
    round(values[Math.floor(iterations * 0.025)], 2),
    round(values[Math.min(iterations - 1, Math.floor(iterations * 0.975))], 2),
  ];
}

function summarize(entries) {
  if (!entries.length) throw new Error('Cannot summarize an empty group.');
  let seconds = 0;
  let words = 0;
  let errors = 0;
  let substitutions = 0;
  let deletions = 0;
  let insertions = 0;
  let numericMatched = 0;
  let numericTotal = 0;
  let punctuationMatched = 0;
  let punctuationReference = 0;
  let punctuationHypothesis = 0;
  let macroSum = 0;
  let failed = 0;
  const times = [];
  const firstAudio = [];
  const mosValues = [];
  const rows = [];
  const runTotals = [];
  for (const entry of entries) {
    const first = entry.runs?.[0];
    if (!first) {
      failed += 1;
      const units = referenceWords(entry.reference).length;
      errors += units;
      macroSum += 1;
      rows.push({ errors: units, units });
      continue;
    }
    const text = entry.recognized ?? '';
    const details = wordErrorDetails(entry.reference, text);
    const numeric = numericRecall(entry.reference, text);
    const punctuation = punctuationOverlap(entry.reference, text);
    words += referenceWords(entry.reference).length;
    seconds += first.seconds;
    errors += details.errors;
    substitutions += details.substitutions;
    deletions += details.deletions;
    insertions += details.insertions;
    numericMatched += numeric.matched;
    numericTotal += numeric.total;
    punctuationMatched += punctuation.matched;
    punctuationReference += punctuation.reference;
    punctuationHypothesis += punctuation.hypothesis;
    const errorRate = details.errors / details.referenceLength;
    macroSum += errorRate;
    rows.push({ errors: details.errors, units: details.referenceLength });
    if (entry.mos !== undefined) mosValues.push(entry.mos);
    for (const [index, run] of entry.runs.entries()) {
      if (Number.isFinite(run.ms) && run.ms > 0) {
        times.push(run.ms);
        runTotals[index] = (runTotals[index] ?? 0) + run.ms;
      }
      if (Number.isFinite(run.firstAudioMs)) firstAudio.push(run.firstAudioMs);
    }
  }
  const totalUnits = rows.reduce((sum, row) => sum + row.units, 0);
  const timing = timingStats(times);
  const decodeSeconds = runTotals.length
    ? runTotals.reduce((sum, value) => sum + value, 0) / runTotals.length / 1000
    : 0;
  const precision = punctuationHypothesis ? punctuationMatched / punctuationHypothesis : 1;
  const recall = punctuationReference ? punctuationMatched / punctuationReference : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    clips: entries.length,
    failed,
    words,
    seconds: round(seconds, 2),
    units: totalUnits,
    errors,
    errorRate: totalUnits ? round((100 * errors) / totalUnits, 2) : 0,
    macroErrorRate: round((100 * macroSum) / entries.length, 2),
    ci95: bootstrapCi(rows),
    substitutions,
    deletions,
    insertions,
    numeric: {
      matched: numericMatched,
      total: numericTotal,
      recall: totalUnits ? round((100 * numericMatched) / Math.max(1, numericTotal), 2) : 0,
    },
    punctuation: {
      matched: punctuationMatched,
      reference: punctuationReference,
      hypothesis: punctuationHypothesis,
      f1: round(f1, 4),
    },
    mos: sampleStats(mosValues),
    ...timing,
    firstAudioMs: firstAudio.length ? (() => {
      const sorted = [...firstAudio].sort((a, b) => a - b);
      return {
        n: sorted.length,
        medianMs: round((sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2, 1),
        p90Ms: round(quantile(sorted, 0.9), 1),
      };
    })() : null,
    rtfx: decodeSeconds ? round(seconds / decodeSeconds, 2) : 0,
  };
}

async function report() {
  const files = readdirSync(RUNS).filter((name) => name.endsWith('.json')).sort();
  if (!files.length) throw new Error('No generated runs found.');
  const recognized = JSON.parse(readFileSync(join(ROOT, 'asr-text.json'), 'utf8'));
  const ratings = JSON.parse(readFileSync(join(ROOT, 'mos.json'), 'utf8'));
  const models = [];
  let corpusCount = 0;
  let englishCount = 0;
  let portugueseCount = 0;
  const categoryCounts = {};
  for (const name of files) {
    const run = JSON.parse(readFileSync(join(RUNS, name), 'utf8'));
    const entries = (run.clips ?? []).filter((clip) => clip.runs?.length || clip.error);
    if (!entries.length) continue;
    corpusCount = Math.max(corpusCount, entries.length);
    for (const entry of entries) {
      const key = `${run.engine}:${entry.id}`;
      if (entry.wav && !entry.error) {
        const path = join(ROOT, entry.wav);
        const rating = ratings[entry.wav];
        if (!Number.isFinite(rating?.score) || rating.hash !== Bun.hash(readFileSync(path)).toString()) {
          throw new Error(`Missing or stale UTMOS score for ${key}`);
        }
        if (!Object.hasOwn(recognized, key)) throw new Error(`Missing ASR score for ${key}`);
        entry.mos = rating.score;
        entry.recognized = recognized[key];
      } else {
        entry.recognized = '';
      }
      if (!entry.runs?.length) entry.runs = [];
    }
    englishCount = Math.max(englishCount, entries.filter((entry) => entry.locale === 'en').length);
    portugueseCount = Math.max(portugueseCount, entries.filter((entry) => entry.locale === 'pt-BR').length);
    for (const entry of entries) {
      categoryCounts[entry.category] = Math.max(categoryCounts[entry.category] ?? 0, entries.filter((item) => item.category === entry.category).length);
    }
    const categories = {};
    for (const category of [...new Set(entries.map((entry) => entry.category))].sort()) {
      categories[category] = summarize(entries.filter((entry) => entry.category === category));
    }
    models.push({
      engine: run.engine,
      browser: run.browser,
      env: run.env,
      backend: [...new Set(entries.flatMap((entry) => entry.runs.map((sample) => sample.backend)).filter(Boolean))],
      warmupMs: run.warmupMs ?? {},
      english: summarize(entries.filter((entry) => entry.locale === 'en')),
      portuguese: entries.some((entry) => entry.locale === 'pt-BR')
        ? summarize(entries.filter((entry) => entry.locale === 'pt-BR')) : null,
      overall: summarize(entries),
      categories,
    });
  }
  models.sort((left, right) => left.engine.localeCompare(right.engine));
  const summary = {
    benchmark: 'tts-extended',
    corpus: {
      clips: corpusCount,
      english: englishCount,
      portuguese: portugueseCount,
      categories: Object.fromEntries(Object.entries(categoryCounts).sort()),
      sources: {
        conversation: '16 FLEURS-style everyday English prompts and 16 Brazilian Portuguese prompts shared with the model map',
        numbers: '8 English prompts using written-out number words, dates, prices and measurements',
        punctuation: '6 English prompts covering quotes, questions, commas, colons, semicolons and parentheses',
        names: '4 English prompts with names, places, acronyms and technical terms',
        long: '3 English multi-sentence paragraphs for chunking and streaming',
        commands: '4 short assistant-style English commands',
      },
      metrics: {
        errorRate: 'Micro word error rate from Parakeet Ultra transcriptions.',
        macroErrorRate: 'Mean per-clip word error rate.',
        ci95: 'Bootstrap 95% confidence interval over clips.',
        mos: 'Mean UTMOS22 strong prediction on 16 kHz mono audio.',
        firstAudioMs: 'For streaming engines, time from Generate until the first audio buffer is scheduled.',
        rtfx: 'Generated audio seconds divided by synthesis seconds.',
      },
    },
    models,
  };
  mkdirSync(dirname(SUMMARY), { recursive: true });
  writeFileSync(SUMMARY, JSON.stringify(summary, null, 2) + '\n');
  for (const model of models) {
    console.log(
      model.engine.padEnd(12),
      (model.backend.join(',') || '-').padEnd(22),
      'EN', `${model.english.errorRate}%`,
      'MOS', model.english.mos.mean.toFixed(3),
      'rtfx', model.english.rtfx,
      model.portuguese ? `PT ${model.portuguese.errorRate}% MOS ${model.portuguese.mos.mean.toFixed(3)}` : '',
    );
  }
  console.log(`Wrote ${SUMMARY}`);
}

const args = process.argv.slice(2);
const command = args[0] ?? 'report';
if (command === 'run') await run(args.slice(1));
else if (command === 'score') await score(process.argv.slice(3).includes('--force'));
else if (command === 'report') await report();
else throw new Error('Use run, score, or report.');
