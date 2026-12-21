import snapshot from './asr-benchmarks.json';
import { findModel, getVariant } from './catalog';
import { MODEL_CHART_DATASETS } from './model-chart-data';

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const points = MODEL_CHART_DATASETS.find(dataset => dataset.id === 'asr')!.points;
export const suite = {
  clips: snapshot.clipIds.length,
  words: sum(snapshot.words),
  seconds: sum(snapshot.seconds),
  browser: snapshot.browser,
  cpu: snapshot.cpu,
  gpu: snapshot.gpu,
};

// Sum first: a one-word mistake counts equally on a short and a long clip.
// Similarly, throughput is audio duration / decode time across the entire set.
const formats: Record<string, string> = {
  'fp32-decoder': 'FP32 decoder', w4a8: 'W4A8', compact: 'INT8', exact2x2: '2-bit + INT8',
  cq4: '4-bit', default: '',
};

export const measuredModels = snapshot.rows.map(run => {
  const model = findModel(run.id)!;
  const point = points.find(entry => entry.catalogModelId === run.id)!;
  const errors = sum(run.errors);
  const seconds = sum(run.ms) / 1000;
  return {
    ...run,
    point,
    name: model.name.replace(' · Word timestamps', ''),
    format: formats[run.variant] ?? run.variant.toUpperCase(),
    errors,
    seconds,
    error: 100 * errors / suite.words,
    speed: suite.seconds / seconds,
    size: getVariant(model, run.variant).approxBytes,
    params: point.paramsB,
  };
});

export type Measure = 'error' | 'speed' | 'size' | 'params';

export function compareMeasuredModels(order: Measure, descending: boolean, backend: string) {
  return measuredModels
    .filter(row => backend === 'all' || row.backend === backend)
    .sort((a, b) => (descending ? b[order] - a[order] : a[order] - b[order])
      || a.errors - b.errors || a.seconds - b.seconds);
}
