import { expect, test } from 'bun:test';
import { metrics } from '../bench/paddle-metrics.mjs';

test('OCR quality normalizes whitespace and Unicode while preserving digits and accents', () => {
  const score = metrics([
    { expected: 'São  30,00 30,00', text: 'Sa\u0303o\n30,00   30,01', ms: 40 },
    { expected: 'Valor R$ 2', text: 'Valor R$ 2', ms: 20 },
  ]);
  expect(score.exact).toBe(1);
  expect(score.edits).toBe(1);
  expect(score.correct).toBe(2);
  expect(score.numbers).toBe(3);
  expect(score.median).toBe(30);
});
test('truncation invalidates a match and added characters count as edits', () => {
  const score = metrics([
    { expected: 'a', text: 'a', truncated: true, ms: 1 },
    { expected: 'b', text: 'bb', ms: 2 },
  ]);
  expect(score.exact).toBe(0);
  expect(score.cer).toBe(50);
});
