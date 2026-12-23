import { expect, test } from 'bun:test';
import { changeTurn, findText, replaceFindings, reviewText, scanTurn, type Turn } from '../src/app/review.ts';
import { frameTransform } from '../src/audio/dpdfnet.ts';
import { getModel } from '../src/asr/catalog.ts';

const turn: Turn = { text: 'Call Call Jo at jo@company.net or +1 (312) 555-0123.',
  start: 2, end: 6, speaker: 'Jane', decision: 'done', words: [] };

test('privacy scans preserve offsets and private copy excludes names and stale timing data', () => {
  const items = scanTurn(turn.text, 0, true);
  expect(items.map(m => m.value)).toEqual(['jo@company.net', '+1 (312) 555-0123']);
  const edited = replaceFindings([turn], items, '[PRIVATE]');
  expect(reviewText(edited, true)).toBe('Speaker 1: Call Call Jo at [PRIVATE] or [PRIVATE].');
  expect(edited[0].words).toBeUndefined();
  expect(edited[0].decision).toBeUndefined();
  expect(turn.words).toEqual([]);
});

test('literal case-aware replacement handles punctuation, Unicode and replacement symbols', () => {
  const rows = [changeTurn(turn, '日 A.+ a.+')];
  expect(findText(rows, 'A.+', true)).toHaveLength(1);
  expect(replaceFindings(rows, findText(rows, 'a.+', false), '$&')[0].text).toBe('日 $& $&');
  expect(findText(rows, '', false)).toEqual([]);
});

test('proofreading reports repeated words and common slips and preserves flags after edits', () => {
  expect(scanTurn('Teh test test', 1).map(issue => issue.suggestion)).toEqual(['The', 'test']);
  expect(changeTurn({ ...turn, decision: 'flag' }, 'new').decision).toBe('flag');
  const assigned = changeTurn(turn, turn.text, 'Lee');
  expect(assigned.words).toEqual([]);
  expect(assigned.decision).toBeUndefined();
  expect(reviewText([assigned, turn], true)).toContain('Speaker 2:');
});

test('DPDFNet frame transform round trips a real signal at the native frame size', () => {
  const input = Float64Array.from({ length: 960 }, (_, i) => Math.cos(i * 0.218));
  const { re, im } = frameTransform(input, new Float64Array(960), false);
  const output = frameTransform(re, im, true).re;
  expect(Math.max(...input.map((x, i) => Math.abs(x - output[i] / 960)))).toBeLessThan(1e-10);
});

test('Nemotron includes all three session data files in its download budget', () => {
  const model = getModel('nemotron-streaming');
  const variant = model.variants[0];
  expect(variant.files(false).filter(f => f.name.endsWith('.data'))).toHaveLength(3);
  expect(variant.files(false).reduce((sum, f) => sum + f.size, 0)).toBe(variant.approxBytes);
});
