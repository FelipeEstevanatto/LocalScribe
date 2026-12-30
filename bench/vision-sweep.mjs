/**
 * Precision sweep for Vision Studio tasks.
 *
 *   bun bench/vision-sweep.mjs --tasks object-detection,image-classification
 *   bun bench/vision-sweep.mjs --tasks background-removal --precisions fp16,fp32
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { VISION_TASKS } from '../src/vision/vision.ts';
import { BENCH_SCHEMA, hostInfo } from './lib/bench.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const requestedTasks = opt('tasks', 'object-detection,depth-estimation,image-segmentation,image-classification,background-removal')
  .split(',').map((value) => value.trim()).filter(Boolean);
const requestedPrecisions = opt('precisions', '').split(',').map((value) => value.trim()).filter(Boolean);
const runs = Math.max(1, Number(opt('runs', '1')));
const image = opt('image', 'public/home-directory.jpg');
const profileDir = opt('profile-dir', 'temp/perf/vision-profile');
const output = resolve(opt('output', 'temp/perf/results/vision-sweep.json'));
const scratch = resolve('temp/vision-sweep');
mkdirSync(scratch, { recursive: true });

function candidates(task) {
  const definition = VISION_TASKS.find((entry) => entry.id === task);
  if (!definition) throw new Error(`Unknown vision task: ${task}`);
  const model = definition.defaultModel;
  const option = definition.models.find((entry) => entry.id === model);
  if (requestedPrecisions.length) return { model, precisions: requestedPrecisions };
  const set = new Set([option?.defaultPrecision ?? 'fp32']);
  if (option?.halfBytes) set.add('fp16');
  if (option?.compactBytes) set.add('q8');
  if (option?.approxBytes) set.add('fp32');
  return { model, precisions: [...set] };
}

function runProfile(task, model, precision) {
  const file = resolve(scratch, `${task}-${model.replaceAll('/', '_')}-${precision}.json`);
  const result = Bun.spawnSync([
    'bun', 'bench/profile-vision.mjs',
    '--tasks', task,
    '--model', model,
    '--precision', precision,
    '--runs', String(runs),
    '--warmups', '1',
    '--image', image,
    '--profile-dir', profileDir,
    '--output', file,
  ], { stdout: 'ignore', stderr: 'pipe' });
  if (result.exitCode !== 0) {
    return { task, model, requestedPrecision: precision, error: result.stderr.toString().slice(-300) };
  }
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const row = data.tasks?.[0];
  if (!row) return { task, model, requestedPrecision: precision, error: 'missing task row' };
  return {
    task,
    model,
    requestedPrecision: precision,
    actualPrecision: row.precision,
    device: row.device,
    fallback: row.fallback,
    pipe: row.pipeline,
    wallMedianMs: row.wallMs.median,
    wallP90Ms: row.wallMs.p90,
    stages: Object.fromEntries(Object.entries(row.stages).map(([name, value]) => [name, value.median])),
    quality: row.quality,
    runs,
  };
}

const results = [];
for (const task of requestedTasks) {
  const { model, precisions } = candidates(task);
  for (const precision of precisions) {
    console.error(`Sweeping ${task} / ${precision}...`);
    results.push(runProfile(task, model, precision));
  }
}
const groups = {};
for (const row of results) {
  const key = `${row.task}:${row.model}`;
  (groups[key] ??= []).push(row);
}
for (const rows of Object.values(groups)) {
  const ok = rows.filter((row) => !row.error);
  const baseline = ok.find((row) => row.requestedPrecision === (VISION_TASKS.find((task) => task.id === rows[0].task)?.models
    .find((model) => model.id === rows[0].model)?.defaultPrecision ?? 'fp32')) ?? ok[0];
  for (const row of rows) {
    if (!row.error) {
      row.sameQualityAsDefault = Boolean(baseline && JSON.stringify(row.quality) === JSON.stringify(baseline.quality));
      row.sameStages = Boolean(baseline && JSON.stringify(row.stages) === JSON.stringify(baseline.stages));
    }
  }
}
const summary = {
  schema: BENCH_SCHEMA,
  benchmark: 'vision-precision-sweep',
  host: hostInfo(),
  image,
  runs,
  results,
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
for (const row of results) {
  if (row.error) console.log(`${row.task.padEnd(22)} ${row.requestedPrecision.padEnd(5)} ERROR ${row.error.split('\n')[0]}`);
  else console.log(`${row.task.padEnd(22)} ${row.requestedPrecision.padEnd(5)} -> ${row.actualPrecision.padEnd(5)} ${row.device.padEnd(6)} ${String(row.wallMedianMs).padStart(8)} ms qualitySame=${row.sameQualityAsDefault}`);
}
console.error(`Wrote ${output}`);
