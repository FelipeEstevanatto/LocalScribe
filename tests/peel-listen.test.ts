import { expect, test } from 'bun:test';
import { getModel, resolveModelFiles, WASM_ONLY_PIPELINES } from '../src/asr/catalog.ts';
import { computeKaldiFbank } from '../src/asr/kaldi-fbank.ts';
import { peelRawText, peelTranscript, tidyPeelText, toDigits } from '../src/asr/peel-text.ts';
import { splitZipformerAudio } from '../src/asr/zipformer.ts';

test('Peel Listen exposes both pinned CPU variants and uses the 8-bit default', () => {
  const model = getModel('peel-listen-1');
  expect(model.pipeline).toBe('zipformer');
  expect(model.preferCpu).toBe(true);
  expect(WASM_ONLY_PIPELINES.has(model.pipeline)).toBe(true);
  expect(model.defaultVariant).toBe('71mb');
  expect(model.variants.map((variant) => variant.id)).toEqual(['71mb', '46mb']);
  for (const variant of model.variants) {
    const files = resolveModelFiles(model.id, variant.id, false);
    expect(files.map((file) => file.role)).toEqual(['config', 'encoderGraph', 'decoderGraph', 'jointGraph', 'vocab']);
    expect(files.every((file) => file.url.includes('/' + model.revision + '/'))).toBe(true);
    expect(files.reduce((sum, file) => sum + file.size, 0)).toBe(variant.approxBytes);
  }
});

test('the Kaldi fbank matches kaldi-native-fbank on a deterministic frame set', () => {
  const samples = new Float32Array(2000);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / 16_000) +
      0.2 * Math.sin((2 * Math.PI * 1000 * i) / 16_000) + 0.05 * ((i % 7) - 3);
  }
  const features = computeKaldiFbank(samples);
  expect(features.frames).toBe(13);
  expect(features.nMels).toBe(80);
  const expected: Record<number, number[]> = {
    0: [-5.201574, -4.673706, -0.8, 0.054391, 0.216572, -0.289765],
    1: [-13.231256, -11.860717, -5.863652, -11.84767, -11.405872, -9.141512],
    12: [-5.190436, -3.639712, -0.058602, -1.137978, -1.360538, -1.104195],
  };
  const bins = [0, 1, 10, 39, 40, 79];
  for (const [frame, values] of Object.entries(expected)) {
    values.forEach((value, index) => {
      expect(features.data[Number(frame) * 80 + bins[index]]).toBeCloseTo(value, 2);
    });
  }
});

test('Peel token cleanup applies case and punctuation markers and spoken numbers', () => {
  expect(peelRawText(['▁how', '▁', '<cap>', '▁many', '▁', 'li', 'ter', 's'])).toBe(' how <cap> many liters');
  expect(tidyPeelText('how<cap> many liters are there in fifty three tablespoons<?>'))
    .toBe('How many liters are there in fifty three tablespoons?');
  expect(peelTranscript(['▁how', '▁', '<cap>', '▁many', '▁', 'li', 'ter', 's', '▁', '<.>']))
    .toBe('How many liters.');
  expect(toDigits('How many liters are there in fifty three tablespoons?'))
    .toBe('How many liters are there in 53 tablespoons?');
  expect(toDigits('call me at five thirty pm on march third')).toBe('call me at 5:30 pm on march 3rd');
  expect(toDigits('one hundred and five dollars and fifty cents')).toBe('$105.50');
  expect(toDigits('two hundred and twenty two')).toBe('222');
});

test('long Peel recordings split into 15 to 25 second pieces without losing samples', () => {
  const samples = new Float32Array(16_000 * 61);
  for (let i = 0; i < samples.length; i += 1) samples[i] = Math.sin(i / 40) * 0.01;
  const pieces = splitZipformerAudio(samples);
  expect(pieces.length).toBe(3);
  expect(pieces.reduce((sum, piece) => sum + piece.length, 0)).toBe(samples.length);
  for (const piece of pieces.slice(0, -1)) {
    expect(piece.length).toBeGreaterThanOrEqual(16_000 * 15);
    expect(piece.length).toBeLessThanOrEqual(16_000 * 25);
  }
  expect(splitZipformerAudio(new Float32Array(16_000)).length).toBe(1);
});
