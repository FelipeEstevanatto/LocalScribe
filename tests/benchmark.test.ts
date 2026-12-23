import { expect, test } from 'bun:test';
import { characterErrorRate, SAMPLE_TRANSCRIPT, wordErrorRate } from '../src/app/benchmark.ts';
import { getModel, resolveModelFiles, STUDIO_WHISPER_MODEL_ID, STUDIO_WHISPER_VARIANT_ID } from '../src/asr/catalog.ts';

test('WER ignores formatting and counts insertions, deletions, substitutions and empty output', () => {
  expect(wordErrorRate(SAMPLE_TRANSCRIPT, SAMPLE_TRANSCRIPT.toUpperCase().replace(/[.,]/g, ''))).toBe(0);
  expect(wordErrorRate('one two three four', 'one two dog four five')).toBe(0.5);
  expect(wordErrorRate('one two three four', 'two four')).toBe(0.5);
  expect(wordErrorRate('one two', '')).toBe(1);
  expect(wordErrorRate('one', 'two three')).toBe(2);
});

test('CER scores unspaced Unicode text and counts empty output', () => {
  expect(characterErrorRate('游猎活动。', '游猎 活动！')).toBe(0);
  expect(characterErrorRate('游猎活动', '游猎行动')).toBe(0.25);
  expect(characterErrorRate('𠮷野家', '吉野家')).toBe(1 / 3);
  expect(characterErrorRate('游猎活动', '')).toBe(1);
});

test('WebGPU.Studio benchmark uses the FP32 encoder and Q8 decoder while the app defaults to FP32', () => {
  const model = getModel(STUDIO_WHISPER_MODEL_ID);
  expect(model.repo).toBe('onnx-community/whisper-tiny.en');
  expect(model.defaultVariant).toBe('fp32');
  const files = resolveModelFiles(model.id, STUDIO_WHISPER_VARIANT_ID, false);
  expect(files.find((file) => file.role === 'encoderGraph')?.name).toBe('onnx/encoder_model.onnx');
  expect(files.find((file) => file.role === 'decoderGraph')?.name).toBe('onnx/decoder_model_merged_quantized.onnx');
});
