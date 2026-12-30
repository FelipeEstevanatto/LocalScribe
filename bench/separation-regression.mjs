/**
 * Stem separation speed, pipeline and output regression check.
 *
 *   bun bench/separation-regression.mjs capture
 *   bun bench/separation-regression.mjs check
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'check';
const optionNames = new Set(['baseline', 'variant', 'device', 'runs', 'seconds', 'profile-dir']);
function opt(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
}
const optionValues = new Set([...optionNames].map((name) => opt(name, '')));
const baselinePath = resolve(opt('baseline', 'bench/results/separation-regression-baseline.json'));
const variant = opt('variant', 'scnet');
const device = opt('device', 'webgpu');
const runs = Math.max(1, Number(opt('runs', '2')));
const seconds = Math.max(1, Number(opt('seconds', '3')));
const profileDir = opt('profile-dir', 'temp/perf/separation-profile');
const warnOnly = argv.includes('--warn-only');
const unknown = argv.slice(1).filter((value) => !value.startsWith('--') && !optionNames.has(value) && !optionValues.has(value));
if (unknown.length) throw new Error(`Unknown arguments: ${unknown.join(' ')}`);

function profileTarget(output) {
  const args = [
    'bun', 'bench/profile-separation.mjs',
    '--variant', variant,
    '--device', device,
    '--runs', String(runs),
    '--warmups', '1',
    '--seconds', String(seconds),
    '--profile-dir', profileDir,
    '--output', output,
  ];
  const result = Bun.spawnSync(args, { stdout: 'ignore', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`Separation profile failed:\n${result.stderr.toString()}`);
  return JSON.parse(readFileSync(output, 'utf8'));
}

function compact(profile) {
  return {
    variant: profile.variant,
    device: profile.device,
    backend: profile.backend,
    pipeline: profile.pipeline,
    gpuTransform: profile.gpuTransform,
    fallback: profile.fallback,
    seconds: profile.seconds,
    runs,
    wallMs: profile.wallMs,
    loadMs: profile.loadMs,
    passMs: profile.passMs,
    rtfx: profile.rtfx,
    stages: Object.fromEntries(Object.entries(profile.stages).map(([name, stage]) => [name, stage.median])),
    stems: profile.stems,
    quality: profile.quality,
  };
}

if (command === 'capture') {
  const temporary = resolve('temp/separation-regression');
  mkdirSync(temporary, { recursive: true });
  const baseline = {
    benchmark: 'separation-regression',
    capturedAt: new Date().toISOString(),
    ...compact(profileTarget(resolve(temporary, 'capture.json'))),
  };
  mkdirSync(resolve('bench/results'), { recursive: true });
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n');
  console.log(`Wrote ${baselinePath}`);
  console.log(`${baseline.variant}: ${baseline.pipeline} median ${baseline.wallMs.median} ms | mix error ${baseline.quality?.mixMaxError}`);
} else if (command === 'check') {
  if (!existsSync(baselinePath)) throw new Error(`Missing baseline: ${baselinePath}`);
  const expected = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const temporary = resolve('temp/separation-regression');
  mkdirSync(temporary, { recursive: true });
  const current = compact(profileTarget(resolve(temporary, 'check.json')));
  const notes = [];
  const speedBudget = expected.wallMs.median * 1.35 + 15;
  const tailBudget = expected.wallMs.p90 * 1.6 + 20;
  if (current.wallMs.median > speedBudget) {
    notes.push(`median ${current.wallMs.median} ms > ${speedBudget.toFixed(1)} ms (baseline ${expected.wallMs.median} ms)`);
  }
  if (current.wallMs.p90 > tailBudget) {
    notes.push(`p90 ${current.wallMs.p90} ms > ${tailBudget.toFixed(1)} ms (baseline ${expected.wallMs.p90} ms)`);
  }
  if (current.backend !== expected.backend) notes.push(`backend ${current.backend} != ${expected.backend}`);
  if (current.pipeline !== expected.pipeline) notes.push(`pipeline ${current.pipeline} != ${expected.pipeline}`);
  if (expected.gpuTransform && (!current.gpuTransform || current.fallback)) notes.push('GPU transform missing or fell back');
  if (expected.fallback !== current.fallback) notes.push(`fallback ${current.fallback} != ${expected.fallback}`);
  if (!current.quality?.finite) notes.push('non-finite stem samples');
  if ((current.quality?.mixMaxError ?? Infinity) > 1e-4) {
    notes.push(`mix residual ${current.quality?.mixMaxError} > 1e-4`);
  }
  if (current.stems.length !== expected.stems.length) {
    notes.push(`stem count ${current.stems.length} != ${expected.stems.length}`);
  }
  for (const stem of current.stems) {
    const before = expected.stems.find((item) => item.name === stem.name);
    if (!before) notes.push(`unexpected stem ${stem.name}`);
    else if (stem.samples !== before.samples) notes.push(`${stem.name} samples ${stem.samples} != ${before.samples}`);
    else if (before.rms > 1e-4 && (stem.rms < before.rms * 0.7 || stem.rms > before.rms * 1.4)) {
      notes.push(`${stem.name} RMS ${stem.rms} differs from ${before.rms}`);
    }
  }
  const status = notes.length ? 'REGRESSION' : 'ok';
  console.log(`${variant}: ${status} | ${current.pipeline} | median ${current.wallMs.median} ms (baseline ${expected.wallMs.median} ms) | mix error ${current.quality?.mixMaxError}`);
  if (notes.length) {
    console.error(notes.join('; '));
    if (!warnOnly) process.exitCode = 1;
  }
} else {
  throw new Error('Use capture or check.');
}
