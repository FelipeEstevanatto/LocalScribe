/**
 * Interleaved A/B benchmark runner for two shell commands.
 *
 *   bun bench/ab.mjs --a "bun bench/profile-tts.mjs --engine supertonic --runs 1" ^
 *     --b "bun bench/profile-tts.mjs --engine supertonic --runs 1 --profile-dir temp/alt" --rounds 6
 *
 * Alternates A and B in each round so slow host drift affects both sides
 * similarly. Reports per-side medians with bootstrap CIs and paired
 * differences.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { BENCH_SCHEMA, bootstrapMedianCi, hostInfo, stats } from './lib/bench.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] ?? fallback : fallback;
};
const commandA = opt('a', '');
const commandB = opt('b', '');
if (!commandA || !commandB) throw new Error('Provide --a and --b commands.');
const rounds = Math.max(1, Number(opt('rounds', '6')));
const warmups = Math.max(0, Number(opt('warmups', '1')));
const output = opt('output', '') ? resolve(opt('output', '')) : '';

function runShell(command) {
  const started = performance.now();
  const result = process.platform === 'win32'
    ? Bun.spawnSync(['powershell', '-NoProfile', '-Command', command], { stdout: 'ignore', stderr: 'pipe' })
    : Bun.spawnSync(['sh', '-c', command], { stdout: 'ignore', stderr: 'pipe' });
  const wallMs = +(performance.now() - started).toFixed(1);
  if (result.exitCode !== 0) throw new Error(`Command failed: ${command}\n${result.stderr.toString().slice(0, 1000)}`);
  return wallMs;
}

for (let index = 0; index < warmups; index += 1) {
  runShell(commandA);
  runShell(commandB);
}
const a = [];
const b = [];
const paired = [];
for (let round = 0; round < rounds; round += 1) {
  const firstB = round % 2 === 1;
  let timeA;
  let timeB;
  if (firstB) {
    timeB = runShell(commandB);
    timeA = runShell(commandA);
  } else {
    timeA = runShell(commandA);
    timeB = runShell(commandB);
  }
  a.push(timeA);
  b.push(timeB);
  paired.push(timeA - timeB);
  console.error(`Round ${round + 1}/${rounds}: A ${timeA} ms, B ${timeB} ms, A-B ${(timeA - timeB).toFixed(1)} ms`);
}
const diffStats = stats(paired, 1);
const diffCi = bootstrapMedianCi(paired);
const summary = {
  schema: BENCH_SCHEMA,
  benchmark: 'interleaved-ab',
  host: hostInfo(),
  rounds,
  warmups,
  a: { command: commandA, wallMs: stats(a, 1), medianCi95Ms: stats(a, 1).medianCi95 },
  b: { command: commandB, wallMs: stats(b, 1), medianCi95Ms: stats(b, 1).medianCi95 },
  pairedDifference: { aMinusB: diffStats, medianCi95Ms: diffCi.map((value) => +value.toFixed(1)) },
};
if (output) {
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(summary, null, 2) + '\n');
}
console.log(JSON.stringify(summary, null, 2));
