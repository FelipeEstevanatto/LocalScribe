/**
 * Lightweight TTS speed and output regression check.
 *
 * Capture a baseline on the current machine, then compare after a change:
 *   bun bench/tts-regression.mjs capture
 *   bun bench/tts-regression.mjs check
 *   bun bench/tts-regression.mjs check supertonic reverb
 *
 * Runs each engine directly through bench/profile-tts.mjs. Timings use
 * relative tolerances plus a small floor, and output level and duration are
 * checked so an acceleration that breaks or truncates audio fails the check.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'check';
const optionNames = new Set(['baseline', 'runs', 'warmups', 'profile-root', 'seed']);
function opt(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
}
const optionValues = new Set([opt('baseline', ''), opt('runs', ''), opt('warmups', ''), opt('profile-root', ''), opt('seed', '')]);
const baselinePath = resolve(opt('baseline', 'bench/results/tts-regression-baseline.json'));
const runs = Math.max(1, Number(opt('runs', '3')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const seed = opt('seed', '0');
const profileRoot = resolve(opt('profile-root', 'temp/perf/tts-profiles'));
const warnOnly = argv.includes('--warn-only');
const targets = argv.slice(1).filter((value) => !value.startsWith('--') && !optionNames.has(value) && !optionValues.has(value));
const engines = ['tiny-voca', 'kokoro', 'woof', 'phonon', 'kale', 'supertonic', 'reverb'];
const selected = targets.length ? targets : engines;

for (const value of selected) {
  const [engine, locale = 'en'] = value.split(':');
  if (!engines.includes(engine)) throw new Error(`Unknown TTS engine: ${engine}`);
  if (!['en', 'pt-BR'].includes(locale)) throw new Error(`Unknown TTS locale: ${locale}`);
}

function profileTarget(target, output) {
  const [engine, locale = 'en'] = target.split(':');
  const args = [
    'bun', 'bench/profile-tts.mjs',
    '--engine', engine,
    '--locale', locale,
    '--runs', String(runs),
    '--warmups', String(warmups),
    ...(seed === '' ? [] : ['--seed', seed]),
    '--profile-dir', resolve(profileRoot, engine),
    '--output', output,
  ];
  const result = Bun.spawnSync(args, { stdout: 'ignore', stderr: 'pipe' });
  if (result.exitCode !== 0) {
    throw new Error(`Profile failed for ${target}:\n${result.stderr.toString()}`);
  }
  return JSON.parse(readFileSync(output, 'utf8'));
}

function compact(target, profile) {
  return {
    target,
    engine: profile.engine,
    locale: profile.locale,
    backend: profile.backend,
    loadMs: profile.loadMs,
    runs,
    wallMs: profile.wallMs,
    firstChunkMs: profile.firstChunkMs,
    audioSeconds: profile.seconds.median,
    rms: profile.rms.median,
    peak: profile.peak.median,
    hash: profile.hash ?? null,
    rtfx: profile.rtfx,
    stages: Object.fromEntries(
      Object.entries(profile.stages).map(([name, stage]) => [name, stage.ms.median]),
    ),
  };
}

if (command === 'capture') {
  const targetData = [];
  const temporary = resolve('temp/tts-regression');
  mkdirSync(temporary, { recursive: true });
  for (const target of selected) {
    const slug = target.replaceAll(':', '-');
    console.error(`Capturing ${target}...`);
    const profile = profileTarget(target, resolve(temporary, `${slug}.json`));
    targetData.push(compact(target, profile));
  }
  const baseline = {
    benchmark: 'tts-regression',
    capturedAt: new Date().toISOString(),
    runs,
    warmups,
    seed: seed === '' ? null : Number(seed),
    targets: targetData,
  };
  mkdirSync(resolve('bench/results'), { recursive: true });
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n');
  console.log(`Wrote ${baselinePath}`);
  for (const entry of targetData) {
    console.log(`${entry.target}: median ${entry.wallMs.median} ms, p90 ${entry.wallMs.p90} ms, ${entry.audioSeconds} s, RMS ${entry.rms}, ${entry.rtfx}x`);
  }
} else if (command === 'check') {
  if (!existsSync(baselinePath)) throw new Error(`Missing baseline: ${baselinePath}`);
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const temporary = resolve('temp/tts-regression');
  mkdirSync(temporary, { recursive: true });
  const regressions = [];
  for (const target of selected) {
    const expected = baseline.targets?.find((entry) => entry.target === target);
    if (!expected) throw new Error(`Baseline does not contain ${target}`);
    const slug = target.replaceAll(':', '-');
    console.error(`Checking ${target}...`);
    const profile = profileTarget(target, resolve(temporary, `${slug}-current.json`));
    const current = compact(target, profile);
    const variable = target.startsWith('supertonic');
    const speedBudget = expected.wallMs.median * (variable ? 1.7 : 1.25) + (variable ? 20 : 10);
    const tailBudget = expected.wallMs.p90 * (variable ? 2.0 : 1.5) + (variable ? 25 : 15);
    const notes = [];
    if (current.wallMs.median > speedBudget) {
      notes.push(`median ${current.wallMs.median} ms > ${speedBudget.toFixed(1)} ms (baseline ${expected.wallMs.median} ms)`);
    }
    if (current.wallMs.p90 > tailBudget) {
      notes.push(`p90 ${current.wallMs.p90} ms > ${tailBudget.toFixed(1)} ms (baseline ${expected.wallMs.p90} ms)`);
    }
    if (expected.firstChunkMs.median > 0) {
      const chunkBudget = expected.firstChunkMs.median * (variable ? 2.0 : 1.5) + (variable ? 25 : 15);
      if (current.firstChunkMs.median > chunkBudget) {
        notes.push(`first audio ${current.firstChunkMs.median} ms > ${chunkBudget.toFixed(1)} ms (baseline ${expected.firstChunkMs.median} ms)`);
      }
    }
    if (!(current.rms > 0)) {
      notes.push('silent output');
    } else if (current.rms < expected.rms * 0.5 || current.rms > expected.rms * 1.5) {
      notes.push(`RMS ${current.rms} outside 0.5-1.5x baseline ${expected.rms}`);
    }
    if (Math.abs(current.audioSeconds - expected.audioSeconds) > expected.audioSeconds * 0.1 + 0.05) {
      notes.push(`duration ${current.audioSeconds} s differs from baseline ${expected.audioSeconds} s`);
    }
    const hashChanged = Boolean(expected.hash && current.hash && expected.hash !== current.hash);
    const status = notes.length ? 'REGRESSION' : 'ok';
    console.log(`${target}: ${status} | median ${current.wallMs.median} ms (baseline ${expected.wallMs.median} ms) | ${current.audioSeconds} s | RMS ${current.rms}${hashChanged ? ' | hash changed' : ''}`);
    if (notes.length) regressions.push({ target, notes });
  }
  if (regressions.length) {
    for (const regression of regressions) console.error(`${regression.target}: ${regression.notes.join('; ')}`);
    if (!warnOnly) process.exitCode = 1;
  }
} else {
  throw new Error('Use capture or check.');
}
