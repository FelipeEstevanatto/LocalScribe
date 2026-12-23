import { releaseDate, compareRelease } from '../src/app/model-releases.ts';
import { expect, test } from 'bun:test';
import { getModel, resolveModelFiles, SUPPORTED_MODELS } from '../src/asr/catalog.ts';
import { modelNeedsWebGpu } from '../src/app/capabilities.ts';
import { MODEL_CHART_DATASETS } from '../src/app/model-chart-data.ts';
import { compareMeasuredModels, benchmarks } from '../src/asr/asr-benchmarks.ts';
import english from '../src/asr/data/asr-benchmarks.json';
import portuguese from '../src/asr/data/asr-benchmarks-pt-br.json';

for (const language of ['en', 'pt-BR'] as const) {
  const suite = benchmarks[language];
  const measuredModels = suite.models;
  const snapshot = language === 'en' ? english : portuguese;
  const supported = SUPPORTED_MODELS.filter(model => language === 'en' ||
    model.languagesDetail.includes('Portuguese') || model.pipeline === 'omnilingual');

  test(language + ' browser results cover the same complete set of clips for every recognizer', () => {
    expect(measuredModels.map(row => row.id).sort()).toEqual(supported.map(model => model.id).sort());
    expect(new Set(snapshot.clipIds).size).toBe(12);
    expect(suite.seconds).toBeCloseTo(language === 'en' ? 86.18 : 140.76, 5);
    expect(suite.words).toBe(language === 'en' ? 203 : 267);
    for (const row of snapshot.rows) {
      const model = SUPPORTED_MODELS.find(entry => entry.id === row.id)!;
      expect(model.variants.some(v => v.id === row.variant)).toBe(true);
      expect(row.errors).toHaveLength(suite.clips);
      expect(row.ms).toHaveLength(suite.clips);
      expect(row.ms.every(ms => Number.isFinite(ms) && ms > 0)).toBe(true);
      expect(row.errors.every(errors => Number.isInteger(errors) && errors >= 0)).toBe(true);
      expect(['wasm', 'webgpu']).toContain(row.backend);
      const result = measuredModels.find(item => item.id === row.id)!;
      const prompt = model.pipeline === 'nemotron' ? 'Brazilian Portuguese' : 'Portuguese';
      expect(result.language ?? '').toBe(language === 'pt-BR' && model.languageOptions?.includes(prompt) ? prompt : '');
      expect(result.error).toBeCloseTo(100 * row.errors.reduce((a, b) => a + b) / suite.words, 6);
      expect(result.speed).toBeCloseTo(suite.seconds * 1000 / row.ms.reduce((a, b) => a + b), 6);
    }
  });

  test(language + ' device filters partition the browser results and sort numeric measurements both ways', () => {
    for (const key of ['error', 'speed', 'size', 'params', 'release'] as const) {
      const ascending = compareMeasuredModels(language, key, false, 'all').map(row => row[key]);
      expect(ascending).toEqual([...ascending].sort((a, b) => a - b));
      expect(compareMeasuredModels(language, key, true, 'all').map(row => row[key])).toEqual([...ascending].reverse());
    }
    for (const backend of ['webgpu', 'wasm']) {
      const rows = compareMeasuredModels(language, 'error', false, backend);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every(row => row.backend === backend)).toBe(true);
      expect(rows).toEqual(compareMeasuredModels(language, 'error', false, 'all').filter(row => row.backend === backend));
    }
  });
}

test('all map rows have dates and missing research dates stay last', () => {
  for (const dataset of MODEL_CHART_DATASETS) {
    for (const point of dataset.points) {
      expect(Number.isFinite(Date.parse(releaseDate(point.catalogModelId ?? point.id)))).toBe(true);
    }
  }
  for (const descending of [true, false]) {
    expect(compareRelease('fluid-pico', 'kokoro', descending)).toBeGreaterThan(0);
  }
});

test('every supported recognizer has exactly one scored row and a valid variant', () => {
  const rows = MODEL_CHART_DATASETS.find(data => data.id === 'asr')!.points;
  const ids = rows.flatMap(row => row.catalogModelId ? [row.catalogModelId] : []);
  expect(ids.sort()).toEqual(SUPPORTED_MODELS.map(model => model.id).sort());
  for (const model of SUPPORTED_MODELS) {
    const row = rows.find(point => point.catalogModelId === model.id)!;
    expect(row.status).toBe('shipping');
    expect(model.variants.map(v => v.id)).toContain(row.variant ?? model.defaultVariant);
  }
});

test('scores use distinct rows and positive parameter counts', () => {
  for (const { points } of MODEL_CHART_DATASETS) {
    expect(new Set(points.map(row => row.id)).size).toBe(points.length);
    for (const row of points) {
      expect(Number.isFinite(row.score) && row.score >= 0).toBe(true);
      expect(row.paramsB).toBeGreaterThan(0);
    }
  }
});

test('Cohere 2 Q4F16 uses two pinned encoder shards and requires shader-f16', () => {
  const model = getModel('cohere-transcribe-2');
  const files = resolveModelFiles(model.id, model.defaultVariant, false);
  expect(files).toEqual(resolveModelFiles(model.id, model.defaultVariant, true));
  expect(files.filter(file => file.role.startsWith('encoderData')).map(file => file.name)).toEqual([
    'onnx/encoder_model_q4f16.onnx_data',
    'onnx/encoder_model_q4f16.onnx_data_1',
  ]);
  expect(files.every(file => file.url.includes('/' + model.revision + '/'))).toBe(true);
  expect(model.variants[0].approxBytes).toBe(files.reduce((sum, file) => sum + file.size, 0));
  expect(model.variants[0].approxBytes).toBeLessThan(2_000_000_000);
  expect(modelNeedsWebGpu(model, { supported: true, shaderF16: false })).toBe(true);
  expect(modelNeedsWebGpu(model, { supported: true, shaderF16: true })).toBe(false);
});
