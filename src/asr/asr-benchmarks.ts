import english from './data/asr-benchmarks.json';
import portuguese from './data/asr-benchmarks-pt-br.json';
import { findModel, getVariant } from './catalog.ts';
import { MODEL_CHART_DATASETS } from '../app/model-chart-data.ts';

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const points = MODEL_CHART_DATASETS.find(dataset => dataset.id === 'asr')!.points;
const formats: Record<string, string> = {
  'fp32-decoder': 'FP32 decoder', w4a8: 'W4A8', compact: 'INT8', exact2x2: '2-bit + INT8',
  cq4: '4-bit', default: '',
};

type Run = typeof english.rows[number] & { language?: string };

// Aggregate the full set before calculating WER and throughput.
function measure(run: Run, words: number, audioSeconds: number) {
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
    release: Date.parse(model.release),
    seconds,
    error: 100 * errors / words,
    speed: audioSeconds / seconds,
    size: getVariant(model, run.variant).approxBytes,
    params: point.paramsB,
  };
}

function summarize(snapshot: typeof english) {
  const words = sum(snapshot.words);
  const seconds = sum(snapshot.seconds);
  return {
    clips: snapshot.clipIds.length, words, seconds,
    browser: snapshot.browser, cpu: snapshot.cpu, gpu: snapshot.gpu,
    models: snapshot.rows.map(run => measure(run, words, seconds)),
  };
}

export const benchmarks = { en: summarize(english), 'pt-BR': summarize(portuguese) };
export type BenchmarkLanguage = keyof typeof benchmarks;

export type Measure = 'error' | 'speed' | 'size' | 'params' | 'release';

export function compareMeasuredModels(language: BenchmarkLanguage, order: Measure, descending: boolean, backend: string) {
  return benchmarks[language].models
    .filter(row => backend === 'all' || row.backend === backend)
    .sort((a, b) => (descending ? b[order] - a[order] : a[order] - b[order])
      || a.errors - b.errors || a.seconds - b.seconds);
}
