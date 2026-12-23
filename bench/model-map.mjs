/** Prepare the fixed English or Brazilian Portuguese set, run it through /transcribe, or build the offline Model map snapshot. */
import { basename, resolve } from 'node:path';
import { referenceWords } from '../src/app/benchmark.ts';
import { SUPPORTED_MODELS, WASM_ONLY_PIPELINES } from '../src/asr/catalog.ts';

const root = 'temp/perf/map';
const portuguese = process.argv.includes('--pt-br');
const args = process.argv.slice(3).filter(arg => arg !== '--pt-br');
const locale = portuguese ? 'pt_br' : 'en_us';
const manifest = root + (portuguese ? '/pt-br.json' : '/english.json');
const models = SUPPORTED_MODELS.filter(model => !portuguese ||
  model.languagesDetail.includes('Portuguese') || model.pipeline === 'omnilingual');
// google/fleurs validation. One recording per sentence, 4 to 16 seconds.
const clips = portuguese ? [
  [0, 1565, 189120], [1, 1550, 233280], [2, 1578, 106560], [3, 1609, 222720],
  [4, 1590, 190080], [5, 1621, 119040], [6, 1639, 184320], [7, 1561, 144000],
  [8, 1581, 136320], [9, 1653, 253440], [11, 1574, 225600], [13, 1617, 247680],
] : [
  // Dataset row, sentence ID, samples at 16 kHz.
  [0, 1548, 104640], [2, 1510, 126720], [3, 1578, 66240], [4, 1652, 78720],
  [5, 1531, 71040], [6, 1528, 109440], [7, 1595, 160320], [8, 1559, 149120],
  [9, 1633, 151680], [10, 1560, 117120], [11, 1536, 130560], [12, 1619, 113280],
];

async function prepare() {
  const res = await fetch('https://datasets-server.huggingface.co/rows?dataset=google%2Ffleurs&config=' + locale + '&split=validation&offset=0&length=24');
  if (!res.ok) throw new Error('FLEURS metadata: ' + res.status);
  const { rows } = await res.json();
  const corpus = [];
  for (const [index, id, samples] of clips) {
    const row = rows.find(entry => entry.row_idx === index)?.row;
    if (row?.id !== id || row.num_samples !== samples) throw new Error('Changed FLEURS row ' + index);
    const file = locale + '-' + index + '.wav';
    const audio = await fetch(row.audio[0].src);
    if (!audio.ok) throw new Error(file + ': ' + audio.status);
    await Bun.write(root + '/' + file, audio);
    corpus.push({ file, reference: row.raw_transcription });
  }
  await Bun.write(manifest, JSON.stringify(corpus, null, 2));
}

async function run() {
  const targets = args;
  for (const id of targets) if (!models.some(model => model.id === id)) throw new Error(id);
  for (const model of models) {
    if (targets.length && !targets.includes(model.id)) continue;
    const device = model.preferCpu || WASM_ONLY_PIPELINES.has(model.pipeline)
      ? 'cpu' : 'webgpu';
    const child = Bun.spawn(['bun', 'bench/models-stt.mjs', '--model', model.id, '--device', device,
      '--corpus', manifest, '--warmup', '--runs', '1', ...(portuguese ? ['--pt-br'] : [])], { stdout: 'inherit', stderr: 'inherit' });
    if (await child.exited) throw new Error('Failed: ' + model.id);
  }
}

async function report() {
  const corpus = await Bun.file(args[0] ?? manifest).json();
  if (corpus.length !== clips.length) throw new Error('Incomplete test set');
  const words = corpus.map(clip => referenceWords(clip.reference).length);
  const rows = [];
  let environment;
  for (const model of models) {
    const language = portuguese
      ? ['Brazilian Portuguese', 'Portuguese'].find(name => model.languageOptions?.includes(name)) ?? ''
      : '';
    const path = 'temp/perf/results/' + (portuguese ? 'pt-br-' : '') + 'warm-stt-' + model.id + '-default-quality.json';
    const raw = await Bun.file(path).json();
    const [run] = raw.results;
    const [warmup, ...cases] = run.cases;
    environment ??= run.env;
    // A forced Portuguese prompt can suppress the English JFK warm-up.
    // Require a completed decode even when no words were emitted.
    const warmed = !warmup.error && warmup.decodeMs > 0 &&
      (warmup.outcome === 'transcript' || (language && warmup.outcome === 'empty'));
    if (raw.results.length !== 1 || run.model !== model.id || run.cpuThrottle !== 1 ||
        JSON.stringify(run.env) !== JSON.stringify(environment) || warmup.label !== 'warmup' ||
        !warmed || cases.length !== clips.length ||
        !model.variants.some(v => v.id === run.variant)) throw new Error('Invalid run: ' + path);
    const errors = [], ms = [];
    for (const [i, sample] of cases.entries()) {
      const [index, , frames] = clips[i];
      const edits = sample.errorRate * words[i];
      if (sample.label !== 'quality' || sample.metric !== 'wer' || sample.language !== language ||
          basename(sample.length) !== locale + '-' + index + '.wav' ||
          resolve(sample.length) !== resolve(raw.corpus, '..', corpus[i].file) ||
          sample.error || sample.backend !== warmup.backend || !['webgpu', 'wasm'].includes(sample.backend) ||
          !Number.isFinite(sample.errorRate) || sample.errorRate < 0 || Math.abs(Math.round(edits) - edits) > 1e-6 ||
          sample.audioSeconds !== frames / 16000 || !(sample.decodeMs > 0)) {
        throw new Error('Invalid measurement: ' + model.id + ' clip ' + index);
      }
      errors.push(Math.round(edits));
      ms.push(Math.round(sample.decodeMs * 10) / 10);
    }
    rows.push({ id: model.id, variant: run.variant, backend: warmup.backend, ...(language && { language }), errors, ms });
  }
  const snapshot = {
    browser: environment.userAgent.match(/Edg\/\d+/)?.[0].replace('Edg/', 'Edge ') ??
      environment.userAgent.match(/Chrome\/\d+/)?.[0],
    cpu: process.env.BENCH_CPU ?? environment.hardwareConcurrency + ' logical CPUs',
    gpu: process.env.BENCH_GPU ?? environment.gpuAdapter?.architecture ?? 'Unknown GPU',
    clipIds: clips.map(([, id]) => id),
    seconds: clips.map(([, , frames]) => frames / 16000),
    words, rows,
  };
  // Keep each measurement vector on one line, without absolute paths, transcripts or audio.
  await Bun.write(portuguese ? 'src/asr/data/asr-benchmarks-pt-br.json' : 'src/asr/data/asr-benchmarks.json', JSON.stringify(snapshot, null, 2)
    .replace(/\[\s+([\d.,\s]+)\]/g, (_, values) => '[' + values.trim().replace(/\s+/g, ' ') + ']') + '\n');
}

switch (process.argv[2]) {
  case 'prepare': await prepare(); break;
  case 'run': await run(); break;
  case 'report': await report(); break;
  default: throw new Error('Use prepare, run [model IDs], or report. Add --pt-br for Brazilian Portuguese.');
}
