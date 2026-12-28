import { expect, test } from 'bun:test';
import {
  characterErrorDetails,
  characterErrorRate,
  numericRecall,
  punctuationOverlap,
  SAMPLE_TRANSCRIPT,
  wordErrorDetails,
  wordErrorRate,
} from '../src/app/benchmark.ts';
import { ProfileRecorder } from '../src/asr/profile.ts';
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

test('error details split substitutions, deletions, and insertions', () => {
  expect(wordErrorDetails('one two three four', 'one dog three four')).toMatchObject({
    substitutions: 1, deletions: 0, insertions: 0, errors: 1, referenceLength: 4, hypothesisLength: 4,
  });
  expect(wordErrorDetails('one two three four', 'one three four extra')).toMatchObject({
    substitutions: 0, deletions: 1, insertions: 1, errors: 2,
  });
  expect(characterErrorDetails('abc', 'abxc')).toMatchObject({ insertions: 1, errors: 1 });
  expect(numericRecall('Total 53 and 12.50 and 53', 'Total 53, 12.50, 53')).toEqual({ matched: 3, total: 3 });
  expect(numericRecall('Total 53 and 12.50', 'Total 53 and 12.05')).toEqual({ matched: 1, total: 2 });
  expect(punctuationOverlap('one, two. three!', 'one, two three!')).toMatchObject({
    matched: 2, reference: 3, hypothesis: 2,
  });
});

test('ProfileRecorder collects stages, counters, and notes', async () => {
  const recorder = new ProfileRecorder();
  recorder.count('decoderRuns');
  recorder.count('decoderRuns', 2);
  recorder.add('encoder', 4);
  recorder.set('backend', 'wasm');
  await recorder.timeAsync('inference', () => Promise.resolve());
  const profile = recorder.finish();
  expect(profile.counters.decoderRuns).toBe(3);
  expect(profile.stages.encoder).toEqual({ calls: 1, ms: 4 });
  expect(profile.stages.inference?.calls).toBe(1);
  expect(profile.notes.backend).toBe('wasm');
  expect(profile.totalMs).toBeGreaterThanOrEqual(0);
});

test('WebGPU.Studio benchmark uses the FP32 encoder and Q8 decoder while the app defaults to FP32', () => {
  const model = getModel(STUDIO_WHISPER_MODEL_ID);
  expect(model.repo).toBe('onnx-community/whisper-tiny.en');
  expect(model.defaultVariant).toBe('fp32');
  const files = resolveModelFiles(model.id, STUDIO_WHISPER_VARIANT_ID, false);
  expect(files.find((file) => file.role === 'encoderGraph')?.name).toBe('onnx/encoder_model.onnx');
  expect(files.find((file) => file.role === 'decoderGraph')?.name).toBe('onnx/decoder_model_merged_quantized.onnx');
});
