import { expect, test } from 'bun:test';
import { getModel, resolveModelFiles, SUPPORTED_MODELS } from '../src/catalog';
import { modelNeedsWebGpu } from '../src/capabilities';
import { MODEL_CHART_DATASETS } from '../src/model-chart-data';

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
