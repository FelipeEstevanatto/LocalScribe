/**
 * Lightweight OCR speed and quality regression check.
 *
 *   bun bench/ocr-regression.mjs capture
 *   bun bench/ocr-regression.mjs check
 *   bun bench/ocr-regression.mjs check tiny
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'check';
const optionNames = new Set(['baseline', 'runs', 'source', 'randomize']);
function opt(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
}
const optionValues = new Set([opt('baseline', ''), opt('runs', ''), opt('source', ''), opt('randomize', '')]);
const baselinePath = resolve(opt('baseline', 'bench/results/ocr-regression-baseline.json'));
const runs = Math.max(1, Number(opt('runs', '3')));
const source = opt('source', 'real');
const randomize = opt('randomize', '1');
const warnOnly = argv.includes('--warn-only');
const targets = argv.slice(1).filter((value) => !value.startsWith('--') && !optionNames.has(value) && !optionValues.has(value));
const selected = targets.length ? targets : ['tiny', 'small'];
for (const target of selected) {
  if (!['tiny', 'small'].includes(target)) throw new Error(`Unknown OCR model: ${target}`);
}

function profileTarget(model, output) {
  const args = [
    'bun', 'bench/profile-ocr.mjs',
    '--model', model,
    '--runs', String(runs),
    '--warmups', '1',
    '--source', source,
    '--randomize', randomize,
    '--output', output,
  ];
  const result = Bun.spawnSync(args, { stdout: 'ignore', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`OCR profile failed for ${model}:\n${result.stderr.toString()}`);
  return JSON.parse(readFileSync(output, 'utf8'));
}

function compact(model, profile) {
  return {
    model,
    env: profile.env,
    images: profile.images,
    runs,
    wallMs: profile.wallMs,
    imageDecodeMs: profile.imageDecodeMs,
    stages: Object.fromEntries(Object.entries(profile.stages).map(([name, stage]) => [name, stage.median])),
    quality: {
      cer: profile.quality.cer,
      exact: profile.quality.exact,
      edits: profile.quality.edits,
      chars: profile.quality.chars,
      numbers: profile.quality.numbers,
      correct: profile.quality.correct,
    },
  };
}

if (command === 'capture') {
  const temporary = resolve('temp/ocr-regression');
  mkdirSync(temporary, { recursive: true });
  const data = [];
  for (const target of selected) {
    console.error(`Capturing OCR ${target}...`);
    data.push(compact(target, profileTarget(target, resolve(temporary, `${target}.json`))));
  }
  const baseline = {
    benchmark: 'ocr-regression',
    capturedAt: new Date().toISOString(),
    runs,
    source,
    randomize: Number(randomize),
    models: data,
  };
  mkdirSync(resolve('bench/results'), { recursive: true });
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n');
  console.log(`Wrote ${baselinePath}`);
  for (const entry of data) {
    console.log(`${entry.model}: median ${entry.wallMs.median} ms, p90 ${entry.wallMs.p90} ms, CER ${entry.quality.cer}%`);
  }
} else if (command === 'check') {
  if (!existsSync(baselinePath)) throw new Error(`Missing baseline: ${baselinePath}`);
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const temporary = resolve('temp/ocr-regression');
  mkdirSync(temporary, { recursive: true });
  const regressions = [];
  for (const target of selected) {
    const expected = baseline.models?.find((entry) => entry.model === target);
    if (!expected) throw new Error(`Baseline does not contain ${target}`);
    console.error(`Checking OCR ${target}...`);
    const current = compact(target, profileTarget(target, resolve(temporary, `${target}-current.json`)));
    const speedBudget = expected.wallMs.median * 1.15 + 5;
    const tailBudget = expected.wallMs.p90 * 1.25 + 10;
    const notes = [];
    if (current.wallMs.median > speedBudget) {
      notes.push(`median ${current.wallMs.median} ms > ${speedBudget.toFixed(1)} ms (baseline ${expected.wallMs.median} ms)`);
    }
    if (current.wallMs.p90 > tailBudget) {
      notes.push(`p90 ${current.wallMs.p90} ms > ${tailBudget.toFixed(1)} ms (baseline ${expected.wallMs.p90} ms)`);
    }
    if (current.quality.cer > expected.quality.cer + 0.5) {
      notes.push(`CER ${current.quality.cer}% > ${(expected.quality.cer + 0.5).toFixed(3)}% (baseline ${expected.quality.cer}%)`);
    }
    const status = notes.length ? 'REGRESSION' : 'ok';
    console.log(`${target}: ${status} | median ${current.wallMs.median} ms (baseline ${expected.wallMs.median} ms) | CER ${current.quality.cer}% (baseline ${expected.quality.cer}%)`);
    if (notes.length) regressions.push({ target, notes });
  }
  if (regressions.length) {
    for (const regression of regressions) console.error(`${regression.target}: ${regression.notes.join('; ')}`);
    if (!warnOnly) process.exitCode = 1;
  }
} else {
  throw new Error('Use capture or check.');
}
