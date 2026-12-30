/** Shared statistics, environment and determinism helpers for benchmark tools. */
import os from 'node:os';

export const BENCH_SCHEMA = 1;

export function hostInfo() {
  const cpus = os.cpus();
  return {
    capturedAt: new Date().toISOString(),
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpuModel: cpus[0]?.model ?? '',
    cpuCount: cpus.length,
    totalMemoryGB: +(os.totalmem() / 2 ** 30).toFixed(1),
  };
}

export function withHost(env = {}) {
  return { ...env, host: hostInfo() };
}

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function quantileSorted(sorted, fraction) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))];
}

export function bootstrapMedianCi(values, iterations = 400, seed = 0x51a7) {
  if (!values.length) return [0, 0];
  const random = mulberry32(seed);
  const medians = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const sample = [];
    for (let index = 0; index < values.length; index += 1) {
      sample.push(values[Math.floor(random() * values.length)]);
    }
    sample.sort((left, right) => left - right);
    medians.push((sample[(sample.length - 1) >> 1] + sample[sample.length >> 1]) / 2);
  }
  medians.sort((left, right) => left - right);
  return [
    medians[Math.min(iterations - 1, Math.floor(iterations * 0.025))],
    medians[Math.min(iterations - 1, Math.floor(iterations * 0.975))],
  ];
}

export function stats(values, places = 2) {
  if (!values.length) return { n: 0, median: 0, p90: 0, mean: 0, min: 0, max: 0, std: 0, medianCi95: [0, 0] };
  const sorted = [...values].sort((left, right) => left - right);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  const median = (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
  const ci = bootstrapMedianCi(values);
  return {
    n: values.length,
    median: +median.toFixed(places),
    p90: +quantileSorted(sorted, 0.9).toFixed(places),
    mean: +mean.toFixed(places),
    min: +sorted[0].toFixed(places),
    max: +sorted.at(-1).toFixed(places),
    std: +Math.sqrt(variance).toFixed(places),
    medianCi95: [+ci[0].toFixed(places), +ci[1].toFixed(places)],
  };
}

export function histogram(values, buckets = 8) {
  if (!values.length) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === max) return [{ from: min, to: max, count: values.length }];
  const width = (max - min) / buckets;
  return Array.from({ length: buckets }, (_, index) => ({
    from: +(min + width * index).toFixed(2),
    to: +(min + width * (index + 1)).toFixed(2),
    count: values.filter((value) => value >= min + width * index &&
      (index === buckets - 1 ? value <= max : value < min + width * (index + 1))).length,
  }));
}
