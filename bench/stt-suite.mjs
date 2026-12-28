/**
 * Extended speech-to-text benchmark: clean English, noise at two SNRs,
 * long-form concatenations, publisher command samples, and eight more
 * languages. It runs through the real Transcribe page with bench/models-stt.mjs.
 *
 *   bun bench/stt-suite.mjs prepare
 *   bun bench/stt-suite.mjs run
 *   bun bench/stt-suite.mjs report
 *
 * Optional run targets: peel-listen-1#71mb, whisper-tiny-timestamped#fp32.
 * Prepared audio and raw results stay in temp/stt-suite/ (ignored by git).
 * The compact summary is written to bench/results/stt-extended.json.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readFloatWav, writeFloatWav } from '../src/audio/pcm-audio.ts';
import { referenceWords, SAMPLE_TRANSCRIPT } from '../src/app/benchmark.ts';
import { getModel, WASM_ONLY_PIPELINES } from '../src/asr/catalog.ts';

const ROOT = resolve('temp/stt-suite');
const FILES = join(ROOT, 'files');
const CORPUS = join(ROOT, 'corpus.json');
const RESULTS = join(ROOT, 'results');
const SUMMARY = resolve('bench/results/stt-extended.json');
const PEEL_REVISION = '53107e98fa259856a11193e615781767f2d0a968';

const LANGUAGES = [
  { config: 'en_us', tag: 'en', prompt: ['English'], count: 24 },
  { config: 'pt_br', tag: 'pt-BR', prompt: ['Brazilian Portuguese', 'Portuguese'], count: 6 },
  { config: 'fr_fr', tag: 'fr', prompt: ['French'], count: 6 },
  { config: 'de_de', tag: 'de', prompt: ['German'], count: 6 },
  { config: 'ja_jp', tag: 'ja', prompt: ['Japanese'], count: 6, metric: 'cer' },
  { config: 'ko_kr', tag: 'ko', prompt: ['Korean'], count: 6 },
  { config: 'ru_ru', tag: 'ru', prompt: ['Russian'], count: 6 },
  { config: 'hi_in', tag: 'hi', prompt: ['Hindi'], count: 6 },
  { config: 'cmn_hans_cn', tag: 'zh', prompt: ['Chinese', 'Mandarin'], count: 6, metric: 'cer' },
];

const DEFAULT_TARGETS = [
  'peel-listen-1#71mb',
  'peel-listen-1#46mb',
  'whisper-tiny-timestamped#fp32',
  'whisper-tiny-en#fp32',
];

const COMMAND_SAMPLES = [
  {
    name: 'question-in-noise.wav',
    url: `https://huggingface.co/BananaPeelLabs/peel-listen-1/resolve/${PEEL_REVISION}/samples/question-in-noise.wav`,
    reference: 'How many liters are there in 53 tablespoons?',
  },
  {
    name: 'background-talker.wav',
    url: `https://huggingface.co/BananaPeelLabs/peel-listen-1/resolve/${PEEL_REVISION}/samples/background-talker.wav`,
    reference: 'And what a coat sir. Set alarm for 7 am.',
  },
];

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

async function download(url, destination) {
  if (existsSync(destination) && Bun.file(destination).size > 0) return;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  await Bun.write(destination, response);
}

async function readFloat(path) {
  const bytes = await Bun.file(path).arrayBuffer();
  const audio = await readFloatWav(new Blob([bytes], { type: 'audio/wav' }));
  return audio.channels[0];
}

async function writeFloat(path, samples, sampleRate = 16000) {
  await Bun.write(path, writeFloatWav([samples], sampleRate));
}

async function prepare() {
  mkdirSync(FILES, { recursive: true });
  const fetched = new Map();
  for (const language of LANGUAGES) {
    const response = await fetch(
      `https://datasets-server.huggingface.co/rows?dataset=google%2Ffleurs&config=${language.config}` +
      `&split=validation&offset=0&length=${language.count}`,
    );
    if (!response.ok) throw new Error(`FLEURS ${language.config}: ${response.status}`);
    const { rows } = await response.json();
    if (rows.length < language.count) throw new Error(`FLEURS ${language.config} returned too few rows`);
    const clips = [];
    for (let index = 0; index < language.count; index += 1) {
      const row = rows.find((entry) => entry.row_idx === index)?.row;
      if (!row?.audio?.[0]?.src || !row.raw_transcription) throw new Error(`Missing FLEURS row ${language.config} ${index}`);
      const file = `${language.config}-${index}.wav`;
      await download(row.audio[0].src, join(FILES, file));
      clips.push({ file, reference: row.raw_transcription, index });
    }
    fetched.set(language.config, clips);
  }

  const clips = [];
  const english = fetched.get('en_us');
  for (const language of LANGUAGES) {
    const items = fetched.get(language.config);
    for (const item of items) {
      clips.push({
        id: `${language.config}-${item.index}`,
        category: language.tag === 'en' ? 'clean-en' : 'multilingual',
        language: language.tag,
        languageOptions: language.prompt,
        metric: language.metric ?? 'wer',
        file: `files/${item.file}`,
        reference: item.reference,
      });
    }
  }

  const addNoise = async (source, snrDb, name, seed) => {
    const signal = await readFloat(join(FILES, source.file));
    const random = mulberry32(seed);
    const noise = new Float32Array(signal.length);
    let noisePower = 0;
    for (let i = 0; i < noise.length; i += 1) {
      const value = random() * 2 - 1;
      noise[i] = value;
      noisePower += value * value;
    }
    let signalPower = 0;
    for (const value of signal) signalPower += value * value;
    const signalRms = Math.sqrt(signalPower / Math.max(1, signal.length));
    const noiseRms = Math.sqrt(noisePower / Math.max(1, noise.length));
    const scale = (signalRms / 10 ** (snrDb / 20)) / Math.max(1e-9, noiseRms);
    const mixed = new Float32Array(signal.length);
    for (let i = 0; i < mixed.length; i += 1) {
      mixed[i] = Math.max(-1, Math.min(1, signal[i] + noise[i] * scale));
    }
    await writeFloat(join(FILES, name), mixed);
    return {
      id: name.replace(/\.wav$/, ''),
      category: `noise-${snrDb}db`,
      language: 'en',
      languageOptions: ['English'],
      file: `files/${name}`,
      reference: source.reference,
    };
  };

  const noise10 = [0, 2, 4, 6, 8, 10, 12, 14];
  const noise0 = [1, 3, 5, 7, 9, 11, 13, 15];
  for (const [slot, index] of noise10.entries()) {
    clips.push(await addNoise(english[index], 10, `en-noise10-${slot}.wav`, 1000 + index));
  }
  for (const [slot, index] of noise0.entries()) {
    clips.push(await addNoise(english[index], 0, `en-noise0-${slot}.wav`, 2000 + index));
  }

  const makeLong = async (name, indexes) => {
    const gap = new Float32Array(Math.round(0.45 * 16000));
    const parts = [];
    let total = 0;
    for (const index of indexes) {
      const signal = await readFloat(join(FILES, english[index].file));
      parts.push(signal, gap);
      total += signal.length + gap.length;
    }
    const joined = new Float32Array(total);
    let offset = 0;
    for (const part of parts) {
      joined.set(part, offset);
      offset += part.length;
    }
    await writeFloat(join(FILES, name), joined);
    return {
      id: name.replace(/\.wav$/, ''),
      category: 'long',
      language: 'en',
      languageOptions: ['English'],
      file: `files/${name}`,
      reference: indexes.map((index) => english[index].reference).join(' '),
    };
  };
  clips.push(await makeLong('en-long-1.wav', [0, 2, 4, 6, 8]));
  clips.push(await makeLong('en-long-2.wav', [10, 12, 14, 16, 18]));

  for (const sample of COMMAND_SAMPLES) {
    await download(sample.url, join(FILES, `command-${sample.name}`));
    clips.push({
      id: `command-${sample.name}`,
      category: 'commands',
      language: 'en',
      languageOptions: ['English'],
      file: `files/command-${sample.name}`,
      reference: sample.reference,
    });
  }
  const jfkPath = join(FILES, 'jfk.wav');
  if (!existsSync(jfkPath)) await Bun.write(jfkPath, Bun.file('public/samples/jfk.wav'));
  clips.push({
    id: 'jfk',
    category: 'commands',
    language: 'en',
    languageOptions: ['English'],
    file: 'files/jfk.wav',
    reference: SAMPLE_TRANSCRIPT,
  });

  writeFileSync(CORPUS, JSON.stringify(clips, null, 2) + '\n');
  console.log(`Prepared ${clips.length} clips across ${LANGUAGES.length} languages in ${ROOT}`);
}

function parseTarget(value) {
  const [id, variant = ''] = value.split('#');
  const model = getModel(id);
  return { model, variant: variant || model.defaultVariant };
}

async function run() {
  if (!existsSync(CORPUS)) await prepare();
  mkdirSync(RESULTS, { recursive: true });
  const args = process.argv.slice(3);
  const targets = args.length ? args : DEFAULT_TARGETS;
  for (const value of targets) {
    const { model, variant } = parseTarget(value);
    const device = model.preferCpu || WASM_ONLY_PIPELINES.has(model.pipeline) ? 'cpu' : 'webgpu';
    const slug = model.id === 'peel-listen-1' ? `${model.id}-${variant}` : `${model.id}-${variant}`;
    const output = join(RESULTS, `${slug}.json`);
    console.error(`\n=== ${model.id} / ${variant} (${device}) ===`);
    const child = Bun.spawn([
      'bun', 'bench/models-stt.mjs',
      '--model', model.id,
      '--variant', variant,
      '--device', device,
      '--corpus', CORPUS,
      '--warmup',
      '--runs', '1',
      '--output', output,
    ], { stdout: 'ignore', stderr: 'inherit' });
    const code = await child.exited;
    if (code) throw new Error(`${model.id} / ${variant} failed with exit code ${code}`);
  }
}

function referenceLength(clip) {
  if (clip.metric === 'cer') {
    return Array.from(
      clip.reference.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, ''),
    ).length;
  }
  return referenceWords(clip.reference).length;
}

function summarize(clips, cases) {
  if (clips.length !== cases.length) throw new Error('Result case count does not match the corpus.');
  let seconds = 0;
  let words = 0;
  let errors = 0;
  const times = [];
  const metrics = new Set(clips.map((clip) => clip.metric ?? 'wer'));
  for (let index = 0; index < clips.length; index += 1) {
    const clip = clips[index];
    const result = cases[index];
    if (result.error) throw new Error(`Failed clip ${clip.id}: ${result.error}`);
    const length = referenceLength(clip);
    const edits = result.errorRate * length;
    if (Math.abs(Math.round(edits) - edits) > 1e-4) throw new Error(`Non-integer edits for ${clip.id}`);
    seconds += result.audioSeconds;
    words += length;
    errors += Math.round(edits);
    times.push(result.decodeMs);
  }
  times.sort((a, b) => a - b);
  const median = times.length
    ? (times[(times.length - 1) >> 1] + times[times.length >> 1]) / 2
    : 0;
  const decodeSeconds = times.reduce((sum, value) => sum + value, 0) / 1000;
  return {
    clips: clips.length,
    seconds: Math.round(seconds * 100) / 100,
    metric: metrics.size === 1 ? [...metrics][0] : 'mixed',
    units: words,
    errors,
    errorRate: words ? Math.round((10000 * errors) / words) / 100 : 0,
    medianMs: Math.round(median * 10) / 10,
    rtfx: decodeSeconds ? Math.round((seconds / decodeSeconds) * 100) / 100 : 0,
  };
}

async function report() {
  const clips = JSON.parse(readFileSync(CORPUS, 'utf8'));
  const categories = ['clean-en', 'noise-10db', 'noise-0db', 'long', 'commands', 'multilingual'];
  const files = readdirSync(RESULTS).filter((name) => name.endsWith('.json'));
  const models = [];
  for (const name of files) {
    const raw = JSON.parse(readFileSync(join(RESULTS, name), 'utf8'));
    const run = raw.results?.[0];
    if (!run) continue;
    const warmup = run.cases[0];
    const cases = run.cases.slice(1);
    if (cases.length !== clips.length) throw new Error(`Corrupt result ${name}`);
    const groups = {};
    for (const category of categories) {
      if (category === 'multilingual') continue;
      const indexes = clips.flatMap((clip, index) => clip.category === category ? [index] : []);
      if (!indexes.length) continue;
      groups[category] = summarize(indexes.map((index) => clips[index]), indexes.map((index) => cases[index]));
    }
    const englishIndexes = clips.flatMap((clip, index) => clip.language === 'en' ? [index] : []);
    const languages = {};
    for (const clip of clips) {
      if (clip.category === 'multilingual') languages[clip.language] ??= [];
    }
    for (const tag of Object.keys(languages)) {
      const indexes = clips.flatMap((clip, index) => clip.category === 'multilingual' && clip.language === tag ? [index] : []);
      languages[tag] = summarize(indexes.map((index) => clips[index]), indexes.map((index) => cases[index]));
    }
    models.push({
      id: run.model,
      variant: run.variant,
      device: run.device,
      backend: warmup.backend,
      loadSeconds: warmup.loadS ?? null,
      groups,
      english: summarize(englishIndexes.map((index) => clips[index]), englishIndexes.map((index) => cases[index])),
      languages,
    });
  }
  models.sort((a, b) => a.id.localeCompare(b.id) || a.variant.localeCompare(b.variant));
  const summary = {
    corpus: {
      clips: clips.length,
      categories: categories.map((category) => ({
        id: category,
        clips: clips.filter((clip) => clip.category === category).length,
      })),
      languages: Object.fromEntries(
        [...new Set(clips.map((clip) => clip.language))].map((tag) => [
          tag,
          (clips.filter((clip) => clip.language === tag &&
            (clip.category === 'clean-en' || clip.category === 'multilingual')).length),
        ]),
      ),
      sources: {
        clean: 'google/fleurs validation rows 0-23 for en_us and 0-5 for eight other languages',
        noise: 'white noise at +10 dB and 0 dB SNR on 8 English clips each',
        long: 'two 5-clip concatenations with 450 ms gaps',
        commands: 'Peel publisher command samples and the bundled JFK clip',
      },
    },
    models,
  };
  writeFileSync(SUMMARY, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
}

const command = process.argv[2] ?? 'report';
if (command === 'prepare') await prepare();
else if (command === 'run') await run();
else if (command === 'report') await report();
else throw new Error('Use prepare, run, or report.');
