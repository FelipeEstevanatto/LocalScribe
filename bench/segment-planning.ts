// bun bench/segment-planning.ts [minutes] [runs]
// Time only the decoded-audio planning stage, before any model runs.
import { splitAtSilence, TARGET_SAMPLE_RATE as rate } from '../src/asr/audio.ts';

const minutes = Number(Bun.argv[2] ?? 55);
const runs = Number(Bun.argv[3] ?? 11);
if (!Number.isFinite(minutes) || minutes <= 0 || !Number.isInteger(runs) || runs < 1) {
  throw new Error('Expected positive minutes and a positive integer run count.');
}
const samples = new Float32Array(Math.round(minutes * 60 * rate));
let seed = 42;
for (let i = 0; i < samples.length; i++) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  samples[i] = seed / 2 ** 32 - 0.5;
}
// A mix of quiet gaps and continuous sound in the search windows.
for (let i = 7 * rate; i < samples.length; i += 7 * rate) {
  samples.fill(0, i, i + rate / 4);
}

for (const target of [15, 25, 30]) {
  const plan = () => splitAtSilence(samples, rate, target);
  const expected = plan().map(chunk => chunk.startSample);
  const times = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const chunks = plan();
    times.push(performance.now() - start);
    if (chunks.length !== expected.length || chunks.some((chunk, j) => chunk.startSample !== expected[j])) {
      throw new Error('Segment boundaries changed between runs.');
    }
  }
  times.sort((a, b) => a - b);
  console.log({ minutes, runs, target, segments: expected.length,
    cuts: Bun.hash(JSON.stringify(expected)).toString(16),
    medianMs: (times[Math.floor(runs / 2)] + times[Math.ceil(runs / 2) - 1]) / 2 });
}
