/**
 * Extended speech-to-text benchmark: clean English, noise at two SNRs,
 * long-form concatenations, publisher command samples, and eight more
 * languages. It runs through the real Transcribe page with bench/models-stt.mjs.
 *
 *   bun bench/stt-suite.mjs prepare
 *   bun bench/stt-suite.mjs run
 *   bun bench/stt-suite.mjs report
 *
 * Optional run targets: peel-listen-1#71mb, whisper-tiny-timestamped#fp32,
 * or `all` for every supported model's default variant.
 * Prepared audio and raw results stay in temp/stt-suite/ (ignored by git).
 * The compact summary is written to bench/results/stt-extended.json.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readFloatWav, writeFloatWav } from '../src/audio/pcm-audio.ts';
import {
  characterErrorDetails, numericRecall, punctuationOverlap, SAMPLE_TRANSCRIPT, wordErrorDetails,
} from '../src/app/benchmark.ts';
import { getModel, SUPPORTED_MODELS, WASM_ONLY_PIPELINES } from '../src/asr/catalog.ts';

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

  const addColoredNoise = async (source, snrDb, name, seed) => {
    const signal = await readFloat(join(FILES, source.file));
    const random = mulberry32(seed);
    const noise = new Float32Array(signal.length);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    let noisePower = 0;
    for (let i = 0; i < noise.length; i += 1) {
      const white = random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      const value = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
      b6 = white * 0.115926;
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
      category: 'pink-10db',
      language: 'en',
      languageOptions: ['English'],
      file: `files/${name}`,
      reference: source.reference,
    };
  };
  for (const [slot, index] of noise10.entries()) {
    clips.push(await addColoredNoise(english[index], 10, `en-pink10-${slot}.wav`, 3000 + index));
  }

  const addEcho = async (source, name, seed) => {
    const signal = await readFloat(join(FILES, source.file));
    const random = mulberry32(seed);
    const mixed = new Float32Array(signal.length);
    const firstDelay = Math.round(0.18 * 16000);
    const secondDelay = Math.round(0.42 * 16000);
    for (let i = 0; i < mixed.length; i += 1) {
      const jitter = (random() - 0.5) * 0.002;
      mixed[i] = Math.max(-1, Math.min(1,
        signal[i] + (i >= firstDelay ? 0.35 * signal[i - firstDelay] : 0) +
        (i >= secondDelay ? 0.18 * signal[i - secondDelay] : 0) + jitter));
    }
    await writeFloat(join(FILES, name), mixed);
    return {
      id: name.replace(/\.wav$/, ''),
      category: 'echo',
      language: 'en',
      languageOptions: ['English'],
      file: `files/${name}`,
      reference: source.reference,
    };
  };
  for (const [slot, index] of [1, 4, 7, 10, 13, 16, 19, 22].entries()) {
    clips.push(await addEcho(english[index], `en-echo-${slot}.wav`, 4000 + index));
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
  clips.push(await makeLong('en-long-5min.wav', [
    ...Array.from({ length: 12 }, (_, index) => index),
    ...Array.from({ length: 12 }, (_, index) => index),
    ...Array.from({ length: 12 }, (_, index) => index),
  ]));

  for (const [name, seconds] of [['silence-1s.wav', 1], ['silence-10s.wav', 10]]) {
    await writeFloat(join(FILES, name), new Float32Array(16_000 * seconds));
    clips.push({
      id: name.replace(/\.wav$/, ''),
      category: 'silence',
      language: 'en',
      languageOptions: ['English'],
      metric: 'false_trigger',
      file: `files/${name}`,
      reference: '',
    });
  }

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

function parseRunArgs(args) {
  let runs = 1;
  const targets = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--runs') {
      runs = Math.max(1, Math.round(Number(args[index + 1])));
      index += 1;
    } else {
      targets.push(args[index]);
    }
  }
  return { runs: Number.isFinite(runs) ? runs : 1, targets };
}

async function run() {
  if (!existsSync(CORPUS)) await prepare();
  mkdirSync(RESULTS, { recursive: true });
  const { runs, targets: requested } = parseRunArgs(process.argv.slice(3));
  const all = requested.includes('all');
  const explicit = requested.filter((value) => value !== 'all');
  const targets = all
    ? SUPPORTED_MODELS.map((model) => `${model.id}#${model.defaultVariant}`)
    : explicit.length ? explicit : DEFAULT_TARGETS;
  for (const value of targets) {
    const { model, variant } = parseTarget(value);
    const device = model.preferCpu || WASM_ONLY_PIPELINES.has(model.pipeline) ? 'cpu' : 'webgpu';
    const output = join(RESULTS, `${model.id}-${variant}.json`);
    console.error(`\n=== ${model.id} / ${variant} (${device}, runs=${runs}) ===`);
    const child = Bun.spawn([
      'bun', 'bench/models-stt.mjs',
      '--model', model.id,
      '--variant', variant,
      '--device', device,
      '--corpus', CORPUS,
      '--warmup',
      '--runs', String(runs),
      '--output', output,
    ], { stdout: 'ignore', stderr: 'inherit' });
    const code = await child.exited;
    if (code) throw new Error(`${model.id} / ${variant} failed with exit code ${code}`);
  }
}

function round(value, places = 2) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function percent(numerator, denominator) {
  return denominator ? round((100 * numerator) / denominator, 2) : 0;
}

function quantile(sorted, fraction) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

function timingStats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted.length
    ? (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2
    : 0;
  const mean = sorted.length ? sorted.reduce((sum, value) => sum + value, 0) / sorted.length : 0;
  const variance = sorted.length
    ? sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / sorted.length
    : 0;
  return {
    medianMs: round(median, 1),
    p90Ms: round(quantile(sorted, 0.9), 1),
    meanMs: round(mean, 1),
    stdMs: round(Math.sqrt(variance), 1),
  };
}

function bootstrapCi(rows, iterations = 500) {
  if (!rows.length) return [0, 0];
  const random = mulberry32(0x51a7c0de);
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

function clipOutcome(clip, result) {
  // A model error on one clip is scored as an empty hypothesis so one failed
  // clip does not hide the rest of the suite. The group summary reports how
  // many clips failed separately.
  const text = typeof result.text === 'string' ? result.text : '';
  let details;
  if (clip.metric === 'false_trigger') {
    const flagged = text.trim() ? 1 : 0;
    details = { substitutions: 0, deletions: 0, insertions: 0, errors: flagged, referenceLength: 1, hypothesisLength: flagged };
  } else if (clip.metric === 'cer') {
    details = characterErrorDetails(clip.reference, text);
  } else {
    details = wordErrorDetails(clip.reference, text);
  }
  const numeric = clip.metric === 'false_trigger'
    ? { matched: 0, total: 0 }
    : numericRecall(clip.reference, text);
  const punctuation = clip.metric === 'false_trigger'
    ? { matched: 0, reference: 0, hypothesis: 0, f1: 1 }
    : punctuationOverlap(clip.reference, text);
  return {
    errors: details.errors,
    units: details.referenceLength,
    errorRate: details.errors / details.referenceLength,
    details,
    numeric,
    punctuation,
  };
}

function summarize(entries) {
  if (!entries.length) throw new Error('Cannot summarize an empty group.');
  const repeats = entries[0].cases.length;
  if (!repeats) throw new Error('A clip has no measurement.');
  let seconds = 0;
  let units = 0;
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
  const metrics = new Set();
  const times = [];
  const rows = [];
  for (const { clip, cases } of entries) {
    if (cases.length !== repeats) throw new Error(`Inconsistent repeat count for ${clip.id}.`);
    const first = cases[0];
    const clipFailed = cases.some((result) => Boolean(result.error));
    if (clipFailed) failed += 1;
    const outcome = clipOutcome(clip, first);
    const metric = clip.metric ?? 'wer';
    metrics.add(metric);
    if (Number.isFinite(first.audioSeconds) && first.audioSeconds > 0) {
      seconds += first.audioSeconds;
    }
    units += outcome.units;
    errors += outcome.errors;
    substitutions += outcome.details.substitutions;
    deletions += outcome.details.deletions;
    insertions += outcome.details.insertions;
    numericMatched += outcome.numeric.matched;
    numericTotal += outcome.numeric.total;
    punctuationMatched += outcome.punctuation.matched;
    punctuationReference += outcome.punctuation.reference;
    punctuationHypothesis += outcome.punctuation.hypothesis;
    macroSum += outcome.errorRate;
    rows.push({ errors: outcome.errors, units: outcome.units });
    for (const result of cases) {
      if (Number.isFinite(result.decodeMs) && result.decodeMs > 0) {
        times.push(result.decodeMs);
      }
    }
  }
  const timings = timingStats(times);
  const decodeSeconds = times.length ? times.reduce((sum, value) => sum + value, 0) / 1000 / repeats : 0;
  const precision = punctuationHypothesis ? punctuationMatched / punctuationHypothesis : 1;
  const recall = punctuationReference ? punctuationMatched / punctuationReference : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const metric = metrics.size === 1 ? [...metrics][0] : 'mixed';
  return {
    clips: entries.length,
    repeats,
    failed,
    seconds: round(seconds, 2),
    metric,
    units,
    errors,
    errorRate: percent(errors, units),
    macroErrorRate: percent(macroSum, entries.length),
    ci95: bootstrapCi(rows),
    substitutions,
    deletions,
    insertions,
    numeric: {
      matched: numericMatched,
      total: numericTotal,
      recall: percent(numericMatched, numericTotal),
    },
    punctuation: {
      matched: punctuationMatched,
      reference: punctuationReference,
      hypothesis: punctuationHypothesis,
      f1: round(f1, 4),
    },
    ...timings,
    rtfx: decodeSeconds ? round(seconds / decodeSeconds, 2) : 0,
    ...(metric === 'false_trigger' ? { falseTriggers: errors } : {}),
  };
}

async function report() {
  const clips = JSON.parse(readFileSync(CORPUS, 'utf8'));
  const categories = [
    'clean-en', 'noise-10db', 'noise-0db', 'pink-10db', 'echo', 'silence', 'long', 'commands', 'multilingual',
  ];
  const files = readdirSync(RESULTS).filter((name) => name.endsWith('.json'));
  const models = [];
  for (const name of files) {
    const raw = JSON.parse(readFileSync(join(RESULTS, name), 'utf8'));
    const run = raw.results?.[0];
    if (!run) continue;
    const warmup = run.cases[0];
    const cases = run.cases.slice(1);
    if (cases.length === 0 || cases.length % clips.length !== 0) {
      console.error(`Skipping stale result ${name}: ${cases.length} cases for ${clips.length} clips.`);
      continue;
    }
    const repeats = cases.length / clips.length;
    const entries = clips.map((clip, index) => ({
      clip,
      cases: cases.slice(index * repeats, (index + 1) * repeats),
    }));
    const groups = {};
    for (const category of categories) {
      if (category === 'multilingual') continue;
      const subset = entries.filter((entry) => entry.clip.category === category);
      if (subset.length) groups[category] = summarize(subset);
    }
    const languages = {};
    for (const tag of [...new Set(clips.filter((clip) => clip.category === 'multilingual').map((clip) => clip.language))]) {
      languages[tag] = summarize(entries.filter((entry) => entry.clip.category === 'multilingual' && entry.clip.language === tag));
    }
    const english = summarize(entries.filter((entry) => entry.clip.language === 'en' && (entry.clip.metric ?? 'wer') !== 'false_trigger'));
    models.push({
      id: run.model,
      variant: run.variant,
      device: run.device,
      backend: warmup.backend,
      loadSeconds: warmup.loadS ?? null,
      groups,
      english,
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
          clips.filter((clip) => clip.language === tag &&
            (clip.category === 'clean-en' || clip.category === 'multilingual')).length,
        ]),
      ),
      sources: {
        clean: 'google/fleurs validation rows 0-23 for en_us and 0-5 for eight other languages',
        noise: 'white noise at +10 dB and 0 dB SNR; pink noise at +10 dB; light room echo',
        silence: '1 s and 10 s digital silence, scored as false triggers',
        long: 'two short concatenations and one five-minute concatenation with 450 ms gaps',
        commands: 'Peel publisher command samples and the bundled JFK clip',
      },
      metrics: {
        errorRate: 'Micro error rate over reference words or characters (false-trigger rate for silence).',
        macroErrorRate: 'Mean per-clip error rate.',
        ci95: 'Bootstrap 95% confidence interval over clips.',
        numeric: 'Exact numeric token recall with multiset matching.',
        punctuation: 'Punctuation mark overlap F1.',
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
