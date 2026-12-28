/**
 * Lightweight STT speed and accuracy regression check.
 *
 * Capture a baseline on the current machine, then compare after a change:
 *   bun bench/stt-regression.mjs capture
 *   bun bench/stt-regression.mjs check
 *   bun bench/stt-regression.mjs check peel-listen-1#71mb fluid-mini#default
 *
 * Defaults to eight clean English clips from the extended suite. Timings are
 * compared with relative tolerances, plus a small floor for timer noise.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'check';
const baselinePath = resolve(opt('baseline', 'bench/results/stt-regression-baseline.json'));
const corpus = resolve(opt('corpus', 'temp/stt-suite/corpus.json'));
const limit = Math.max(1, Number(opt('limit', '8')));
const runs = Math.max(1, Number(opt('runs', '2')));
const device = opt('device', '');
const warnOnly = argv.includes('--warn-only');
const targets = argv.slice(1).filter((value) => !value.startsWith('--') && value !== opt('baseline', '') &&
  value !== opt('corpus', '') && value !== opt('limit', '') && value !== opt('runs', '') && value !== opt('device', ''));
const selected = targets.length ? targets : ['peel-listen-1#71mb'];

function opt(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
}

if (!existsSync(corpus)) throw new Error('Prepare the extended suite first: bun bench/stt-suite.mjs prepare');

function targetParts(value) {
  const [model, variant = ''] = value.split('#');
  return { model, variant };
}

function profileTarget(value, output) {
  const { model, variant } = targetParts(value);
  const args = [
    'bun', 'bench/profile-stt.mjs',
    '--model', model,
    ...(variant ? ['--variant', variant] : []),
    ...(device ? ['--device', device] : []),
    '--corpus', corpus,
    '--limit', String(limit),
    '--runs', String(runs),
    '--warmups', '1',
    '--no-reload',
    '--output', output,
  ];
  const result = Bun.spawnSync(args, { stdout: 'ignore', stderr: 'pipe' });
  if (result.exitCode !== 0) {
    throw new Error(`Profile failed for ${value}:\n${result.stderr.toString()}`);
  }
  return JSON.parse(readFileSync(output, 'utf8'));
}

function compact(value, profile) {
  const clipErrors = new Map();
  for (const row of profile.results) {
    if (!clipErrors.has(row.clipId)) clipErrors.set(row.clipId, row.errorRate);
  }
  const meanErrorRate = profile.clips.length
    ? profile.clips.reduce((sum, clip) => sum + (clipErrors.get(clip.id) ?? 0), 0) / profile.clips.length
    : 0;
  const stages = Object.fromEntries(
    Object.entries(profile.stages).map(([name, stage]) => [name, stage.median]),
  );
  return {
    target: value,
    model: profile.model,
    variant: profile.variant,
    device: profile.device,
    env: profile.env,
    clips: profile.clips.length,
    runs,
    medianMs: profile.wallMs.median,
    p90Ms: profile.wallMs.p90,
    meanErrorRate: +meanErrorRate.toFixed(6),
    errors: Object.fromEntries(clipErrors),
    stages,
  };
}

if (command === 'capture') {
  const targetsData = [];
  const temporary = resolve('temp/stt-regression');
  mkdirSync(temporary, { recursive: true });
  for (const value of selected) {
    const slug = value.replaceAll('#', '-').replaceAll('/', '-');
    console.error(`Capturing ${value}...`);
    const profile = profileTarget(value, resolve(temporary, `${slug}.json`));
    targetsData.push(compact(value, profile));
  }
  const baseline = {
    benchmark: 'stt-regression',
    corpus: { path: opt('corpus', 'temp/stt-suite/corpus.json'), limit, runs },
    capturedAt: new Date().toISOString(),
    targets: targetsData,
  };
  mkdirSync(resolve('bench/results'), { recursive: true });
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n');
  console.log(`Wrote ${baselinePath}`);
  for (const target of targetsData) {
    console.log(`${target.target}: median ${target.medianMs} ms, p90 ${target.p90Ms} ms, mean error ${(target.meanErrorRate * 100).toFixed(2)}%`);
  }
} else if (command === 'check') {
  if (!existsSync(baselinePath)) throw new Error(`Missing baseline: ${baselinePath}`);
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const temporary = resolve('temp/stt-regression');
  mkdirSync(temporary, { recursive: true });
  const regressions = [];
  for (const value of selected) {
    const expected = baseline.targets?.find((entry) => entry.target === value);
    if (!expected) throw new Error(`Baseline does not contain ${value}`);
    const slug = value.replaceAll('#', '-').replaceAll('/', '-');
    console.error(`Checking ${value}...`);
    const profile = profileTarget(value, resolve(temporary, `${slug}-current.json`));
    const current = compact(value, profile);
    const speedBudget = expected.medianMs * 1.15 + 5;
    const tailBudget = expected.p90Ms * 1.25 + 10;
    const accuracyBudget = expected.meanErrorRate + 0.005;
    const notes = [];
    if (current.medianMs > speedBudget) {
      notes.push(`median ${current.medianMs} ms > ${speedBudget.toFixed(1)} ms (baseline ${expected.medianMs} ms)`);
    }
    if (current.p90Ms > tailBudget) {
      notes.push(`p90 ${current.p90Ms} ms > ${tailBudget.toFixed(1)} ms (baseline ${expected.p90Ms} ms)`);
    }
    if (current.meanErrorRate > accuracyBudget) {
      notes.push(`mean clip error ${(current.meanErrorRate * 100).toFixed(2)}% > ${(accuracyBudget * 100).toFixed(2)}%`);
    }
    const status = notes.length ? 'REGRESSION' : 'ok';
    console.log(`${value}: ${status} | median ${current.medianMs} ms (baseline ${expected.medianMs} ms) | mean error ${(current.meanErrorRate * 100).toFixed(2)}%`);
    if (notes.length) regressions.push({ target: value, notes });
  }
  if (regressions.length) {
    for (const regression of regressions) console.error(`${regression.target}: ${regression.notes.join('; ')}`);
    if (!warnOnly) process.exitCode = 1;
  }
} else {
  throw new Error('Use capture or check.');
}
