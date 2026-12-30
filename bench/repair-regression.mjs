/**
 * Speech repair speed and quality regression check.
 *
 *   bun bench/repair-regression.mjs capture
 *   bun bench/repair-regression.mjs check
 *   bun bench/repair-regression.mjs capture --wer
 *
 * --wer saves denoised 11-second JFK clips and scores them with the ASR
 * scorer so speech-damaging denoiser changes also fail the check.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SAMPLE_TRANSCRIPT } from '../src/app/benchmark.ts';

const argv = process.argv.slice(2);
const command = argv[0] ?? 'check';
const optionNames = new Set(['baseline', 'denoisers', 'runs', 'seconds', 'snr', 'profile-dir', 'asr-model', 'asr-variant', 'asr-device']);
function opt(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
}
const optionValues = new Set(['baseline', 'denoisers', 'runs', 'seconds', 'snr', 'profile-dir', 'asr-model', 'asr-variant', 'asr-device']
  .map((name) => opt(name, '')));
const baselinePath = resolve(opt('baseline', 'bench/results/repair-regression-baseline.json'));
const denoisers = opt('denoisers', 'deepfilter,dpdf,isolator');
const runs = Math.max(1, Number(opt('runs', '2')));
const wer = argv.includes('--wer');
const seconds = Number(opt('seconds', wer ? '11' : '3'));
const snr = Number(opt('snr', '0'));
const profileDir = opt('profile-dir', 'temp/perf/audio-repair-profile');
const asrModel = opt('asr-model', 'parakeet-ultra');
const asrVariant = opt('asr-variant', 'w4a8');
const asrDevice = opt('asr-device', 'webgpu');
const warnOnly = argv.includes('--warn-only');
const unknown = argv.slice(1).filter((value) => !value.startsWith('--') && !optionNames.has(value) && !optionValues.has(value));
if (unknown.length) throw new Error(`Unknown arguments: ${unknown.join(' ')}`);

function profileTarget(output, saveWav) {
  const args = [
    'bun', 'bench/profile-repair.mjs',
    '--denoiser', denoisers,
    '--runs', String(runs),
    '--warmups', '1',
    '--seconds', String(seconds),
    '--snr', String(snr),
    '--profile-dir', profileDir,
    '--output', output,
  ];
  if (saveWav) args.push('--save-wav', saveWav);
  const result = Bun.spawnSync(args, { stdout: 'ignore', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`Repair profile failed:\n${result.stderr.toString()}`);
  return JSON.parse(readFileSync(output, 'utf8'));
}

function scoreWer(wavDir) {
  const names = denoisers.split(',').map((value) => value.trim()).filter(Boolean);
  const clips = names.map((name) => ({
    file: `${name}.wav`,
    reference: SAMPLE_TRANSCRIPT,
    metric: 'wer',
  }));
  const corpusPath = resolve(wavDir, 'corpus.json');
  const scoresPath = resolve(wavDir, 'scores.json');
  writeFileSync(corpusPath, JSON.stringify(clips, null, 2) + '\n');
  const result = Bun.spawnSync([
    'bun', 'bench/models-stt.mjs',
    '--model', asrModel, '--variant', asrVariant, '--device', asrDevice,
    '--corpus', corpusPath, '--runs', '1', '--output', scoresPath,
    '--profile-dir', resolve('temp/repair-regression/asr-profile'),
  ], { stdout: 'ignore', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`WER scoring failed:\n${result.stderr.toString()}`);
  const cases = JSON.parse(readFileSync(scoresPath, 'utf8')).results?.[0]?.cases ?? [];
  if (cases.length !== clips.length) throw new Error('Invalid repair WER scores.');
  const scores = {};
  cases.forEach((sample, index) => {
    if (sample.error) throw new Error(`ASR failed on ${names[index]}: ${sample.error}`);
    scores[names[index]] = +((sample.errorRate ?? 0) * 100).toFixed(2);
  });
  return scores;
}

function compact(profile, werScores) {
  return {
    inputSiSdr: profile.inputSiSdr,
    seconds: profile.seconds,
    snrDb: profile.snrDb,
    models: profile.models.map((model) => ({
      denoiser: model.denoiser,
      backend: model.backend,
      wallMs: model.wallMs,
      outputSiSdr: model.outputSiSdr,
      outputRms: model.outputRms,
      outputHash: model.outputHash,
      rtfx: model.rtfx,
      stages: Object.fromEntries(['declipMs', 'resampleMs', 'denoiseMs', 'demuffleMs', 'workerMs', 'modelMs']
        .map((name) => [name, model.stages[name]?.median ?? 0])),
      ...(werScores && Object.hasOwn(werScores, model.denoiser) ? { wer: werScores[model.denoiser] } : {}),
    })),
  };
}

function runProfile(output, withWer) {
  const wavDir = resolve('temp/repair-regression/wavs');
  if (withWer) mkdirSync(wavDir, { recursive: true });
  const profile = profileTarget(output, withWer ? wavDir : '');
  return { ...compact(profile, withWer ? scoreWer(wavDir) : null), profile };
}

if (command === 'capture') {
  const temporary = resolve('temp/repair-regression');
  mkdirSync(temporary, { recursive: true });
  const result = runProfile(resolve(temporary, 'capture.json'), wer);
  const baseline = {
    benchmark: 'repair-regression',
    capturedAt: new Date().toISOString(),
    runs,
    seconds,
    snrDb: snr,
    werChecked: wer,
    ...result,
  };
  delete baseline.profile;
  mkdirSync(resolve('bench/results'), { recursive: true });
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n');
  console.log(`Wrote ${baselinePath}`);
  for (const model of baseline.models) {
    console.log(`${model.denoiser}: median ${model.wallMs.median} ms | SI-SDR ${model.outputSiSdr.median} dB${model.wer != null ? ` | WER ${model.wer}%` : ''}`);
  }
} else if (command === 'check') {
  if (!existsSync(baselinePath)) throw new Error(`Missing baseline: ${baselinePath}`);
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const temporary = resolve('temp/repair-regression');
  mkdirSync(temporary, { recursive: true });
  const current = runProfile(resolve(temporary, 'check.json'), wer || baseline.werChecked);
  const regressions = [];
  for (const expected of baseline.models) {
    const actual = current.models.find((model) => model.denoiser === expected.denoiser);
    if (!actual) {
      regressions.push({ denoiser: expected.denoiser, notes: ['denoiser missing from current run'] });
      continue;
    }
    const notes = [];
    const speedBudget = expected.wallMs.median * 1.35 + 15;
    const tailBudget = expected.wallMs.p90 * 1.6 + 20;
    if (actual.wallMs.median > speedBudget) {
      notes.push(`median ${actual.wallMs.median} ms > ${speedBudget.toFixed(1)} ms (baseline ${expected.wallMs.median} ms)`);
    }
    if (actual.wallMs.p90 > tailBudget) {
      notes.push(`p90 ${actual.wallMs.p90} ms > ${tailBudget.toFixed(1)} ms (baseline ${expected.wallMs.p90} ms)`);
    }
    if (actual.backend !== expected.backend) notes.push(`backend ${actual.backend} != ${expected.backend}`);
    if (expected.outputSiSdr?.median != null && actual.outputSiSdr.median < expected.outputSiSdr.median - 0.5) {
      notes.push(`SI-SDR ${actual.outputSiSdr.median} dB below baseline ${expected.outputSiSdr.median} dB`);
    }
    if (expected.outputRms?.median && (actual.outputRms.median < expected.outputRms.median * 0.7 || actual.outputRms.median > expected.outputRms.median * 1.4)) {
      notes.push(`output RMS ${actual.outputRms.median} outside tolerance of ${expected.outputRms.median}`);
    }
    if (expected.wer != null && actual.wer != null && actual.wer > expected.wer + 5) {
      notes.push(`WER ${actual.wer}% > ${(expected.wer + 5).toFixed(2)}%`);
    }
    const status = notes.length ? 'REGRESSION' : 'ok';
    console.log(`${expected.denoiser}: ${status} | median ${actual.wallMs.median} ms (baseline ${expected.wallMs.median} ms) | SI-SDR ${actual.outputSiSdr.median} dB${actual.wer != null ? ` | WER ${actual.wer}%` : ''}`);
    if (notes.length) regressions.push({ denoiser: expected.denoiser, notes });
  }
  if (regressions.length) {
    for (const regression of regressions) console.error(`${regression.denoiser}: ${regression.notes.join('; ')}`);
    if (!warnOnly) process.exitCode = 1;
  }
} else {
  throw new Error('Use capture or check.');
}
