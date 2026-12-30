/**
 * Lightweight Vision Studio speed and output regression check.
 *
 *   bun bench/vision-regression.mjs capture
 *   bun bench/vision-regression.mjs check
 *   bun bench/vision-regression.mjs check --tasks background-removal,ocr
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'check';
const optionNames = new Set(['baseline', 'tasks', 'image', 'device', 'runs', 'profile-dir']);
function opt(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
}
const optionValues = new Set([
  opt('baseline', ''), opt('tasks', ''), opt('image', ''), opt('device', ''), opt('runs', ''), opt('profile-dir', ''),
]);
const baselinePath = resolve(opt('baseline', 'bench/results/vision-regression-baseline.json'));
const tasks = opt('tasks', 'background-removal,object-detection,ocr');
const image = opt('image', '');
const device = opt('device', 'webgpu');
const runs = Math.max(1, Number(opt('runs', '3')));
const profileDir = opt('profile-dir', 'temp/perf/vision-profile');
const warnOnly = argv.includes('--warn-only');
const unknown = argv.slice(1).filter((value) => !value.startsWith('--') && !optionNames.has(value) && !optionValues.has(value));
if (unknown.length) throw new Error(`Unknown arguments: ${unknown.join(' ')}`);

function profileTarget(output) {
  const args = [
    'bun', 'bench/profile-vision.mjs',
    '--tasks', tasks,
    '--device', device,
    '--runs', String(runs),
    '--warmups', '1',
    '--profile-dir', profileDir,
    '--output', output,
    ...(image ? ['--image', image] : []),
  ];
  const result = Bun.spawnSync(args, { stdout: 'ignore', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`Vision profile failed:\n${result.stderr.toString()}`);
  return JSON.parse(readFileSync(output, 'utf8'));
}

function compact(profile) {
  return {
    image: profile.image,
    env: profile.env,
    runs,
    tasks: profile.tasks.map((task) => ({
      task: task.task,
      model: task.model,
      precision: task.precision,
      device: task.device,
      requestedDevice: task.requestedDevice,
      pipeline: task.pipeline,
      fallback: task.fallback,
      loadMs: task.loadMs,
      wallMs: task.wallMs,
      stages: Object.fromEntries(Object.entries(task.stages).map(([name, stage]) => [name, stage.median])),
      quality: task.quality,
    })),
  };
}

function normalizedText(value) {
  return String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

function qualityNotes(task, expected, current) {
  const notes = [];
  if (!expected || !current) return ['missing quality summary'];
  if (expected.kind !== current.kind) return [`output kind ${current.kind} != ${expected.kind}`];
  if (expected.digest && expected.digest !== current.digest) {
    notes.push(`digest changed (${expected.digest} -> ${current.digest})`);
  }
  if (expected.image) {
    const imageNotes = [];
    if (expected.image.width !== current.image.width || expected.image.height !== current.image.height) {
      imageNotes.push('image dimensions changed');
    }
    if (Math.abs(expected.image.mean - current.image.mean) > 1.5) {
      imageNotes.push(`mean ${current.image.mean} differs from ${expected.image.mean}`);
    }
    if (expected.image.alphaMean != null && Math.abs(expected.image.alphaMean - current.image.alphaMean) > 0.02) {
      imageNotes.push(`alpha mean ${current.image.alphaMean} differs from ${expected.image.alphaMean}`);
    }
    if (expected.image.opaqueFraction != null &&
        Math.abs(expected.image.opaqueFraction - current.image.opaqueFraction) > 0.02) {
      imageNotes.push(`opaque fraction ${current.image.opaqueFraction} differs from ${expected.image.opaqueFraction}`);
    }
    if (imageNotes.length) notes.push(...imageNotes);
  }
  if (expected.kind === 'boxes') {
    if (Math.abs(expected.count - current.count) > Math.max(1, Math.ceil(expected.count * 0.1))) {
      notes.push(`box count ${current.count} differs from ${expected.count}`);
    }
    const expectedTop = new Set(expected.items.map((item) => item.label));
    const currentTop = new Set(current.items.map((item) => item.label));
    const overlap = [...expectedTop].filter((label) => currentTop.has(label)).length;
    if (expectedTop.size && overlap / expectedTop.size < 0.7) {
      notes.push(`top detection labels overlap ${overlap}/${expectedTop.size}`);
    }
  }
  if (expected.kind === 'labels') {
    if (expected.items?.[0]?.label !== current.items?.[0]?.label) {
      notes.push(`top label ${current.items?.[0]?.label} != ${expected.items?.[0]?.label}`);
    }
    if (expected.items?.[0] && current.items?.[0] &&
        Math.abs(expected.items[0].score - current.items[0].score) > 0.15) {
      notes.push(`top score ${current.items[0].score} differs from ${expected.items[0].score}`);
    }
  }
  if (expected.kind === 'text' && normalizedText(expected.text) !== normalizedText(current.text)) {
    notes.push('caption text changed');
  }
  if (expected.kind === 'ocr' && normalizedText(expected.text) !== normalizedText(current.text)) {
    notes.push('OCR text changed');
  }
  if (expected.kind === 'mask') {
    if (expected.count !== current.count) notes.push(`segment count ${current.count} != ${expected.count}`);
  }
  if (expected.kind === 'select' && Math.abs(expected.areaFraction - current.areaFraction) > 0.02) {
    notes.push(`selection area ${current.areaFraction} differs from ${expected.areaFraction}`);
  }
  return notes;
}

if (command === 'capture') {
  const temporary = resolve('temp/vision-regression');
  mkdirSync(temporary, { recursive: true });
  const profile = profileTarget(resolve(temporary, 'capture.json'));
  const baseline = {
    benchmark: 'vision-regression',
    capturedAt: new Date().toISOString(),
    ...compact(profile),
  };
  mkdirSync(resolve('bench/results'), { recursive: true });
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n');
  console.log(`Wrote ${baselinePath}`);
  for (const task of baseline.tasks) {
    console.log(`${task.task}: median ${task.wallMs.median} ms, p90 ${task.wallMs.p90} ms (${task.model})`);
  }
} else if (command === 'check') {
  if (!existsSync(baselinePath)) throw new Error(`Missing baseline: ${baselinePath}`);
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const temporary = resolve('temp/vision-regression');
  mkdirSync(temporary, { recursive: true });
  const current = compact(profileTarget(resolve(temporary, 'check.json')));
  const regressions = [];
  for (const expected of baseline.tasks) {
    const actual = current.tasks.find((task) => task.task === expected.task && task.model === expected.model);
    if (!actual) {
      regressions.push({ task: expected.task, notes: ['task missing from current run'] });
      console.log(`${expected.task}: REGRESSION | missing`);
      continue;
    }
    const notes = [];
    if (actual.fallback) notes.push('unexpected CPU fallback');
    if (expected.requestedDevice === 'webgpu' && actual.device !== expected.device) {
      notes.push(`actual device ${actual.device} != baseline ${expected.device}`);
    }
    if (expected.pipeline && actual.pipeline !== expected.pipeline) {
      notes.push(`pipeline ${actual.pipeline} != baseline ${expected.pipeline}`);
    }
    if (expected.precision && actual.precision !== expected.precision) {
      notes.push(`precision ${actual.precision} != baseline ${expected.precision}`);
    }
    const speedBudget = expected.wallMs.median * 1.15 + 5;
    const tailBudget = expected.wallMs.p90 * 1.25 + 10;
    if (actual.wallMs.median > speedBudget) {
      notes.push(`median ${actual.wallMs.median} ms > ${speedBudget.toFixed(1)} ms (baseline ${expected.wallMs.median} ms)`);
    }
    if (actual.wallMs.p90 > tailBudget) {
      notes.push(`p90 ${actual.wallMs.p90} ms > ${tailBudget.toFixed(1)} ms (baseline ${expected.wallMs.p90} ms)`);
    }
    notes.push(...qualityNotes(expected.task, expected.quality, actual.quality));
    const status = notes.length ? 'REGRESSION' : 'ok';
    console.log(`${expected.task}: ${status} | median ${actual.wallMs.median} ms (baseline ${expected.wallMs.median} ms)`);
    if (notes.length) regressions.push({ task: expected.task, notes });
  }
  if (regressions.length) {
    for (const regression of regressions) console.error(`${regression.task}: ${regression.notes.join('; ')}`);
    if (!warnOnly) process.exitCode = 1;
  }
} else {
  throw new Error('Use capture or check.');
}
