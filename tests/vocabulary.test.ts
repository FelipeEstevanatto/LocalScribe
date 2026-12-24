import { expect, test } from 'bun:test';
import { correctVocabulary, parseVocabulary, summarizeVocabularyChanges } from '../src/asr/vocabulary.ts';

test('parses terms, comma lists and aliases', () => {
  const rules = parseVocabulary('Kubernetes\nGitHub, Postgres; São Paulo\ncooper netties = Kubernetes\nGit Hub -> GitHub\n\n');
  expect(rules.map((rule) => [rule.heard.join(' '), rule.preferred, rule.alias])).toEqual([
    ['kubernetes', 'Kubernetes', false],
    ['github', 'GitHub', false],
    ['postgres', 'Postgres', false],
    ['sao paulo', 'São Paulo', false],
    ['cooper netties', 'Kubernetes', true],
    ['git hub', 'GitHub', true],
  ]);
});

test('corrects casing, aliases and close whole-word typos', () => {
  const rules = parseVocabulary('Kubernetes\nGitHub\ncooper netties = Kubernetes\nAPI');
  const source = 'we deployed kubernets and cooper netties with github, but not the apl.';
  const result = correctVocabulary(source, rules);
  expect(result.text).toBe('we deployed Kubernetes and Kubernetes with GitHub, but not the apl.');
  expect(result.changes.map((change) => change.to)).toEqual(['Kubernetes', 'Kubernetes', 'GitHub']);
  expect(summarizeVocabularyChanges(result.changes)).toEqual([
    { from: 'kubernets', to: 'Kubernetes', count: 1 },
    { from: 'cooper netties', to: 'Kubernetes', count: 1 },
    { from: 'github', to: 'GitHub', count: 1 },
  ]);
});

test('keeps punctuation and does not replace short words or parts of words', () => {
  const rules = parseVocabulary('API\nKubernetes');
  const source = 'The apis are fine, and kubernets!';
  expect(correctVocabulary(source, rules).text).toBe('The apis are fine, and Kubernetes!');
  expect(correctVocabulary('Kubernetes', rules).changes).toEqual([]);
  expect(correctVocabulary('nothing here', rules).text).toBe('nothing here');
});

test('multiword terms match across spaces and preserve sentence spacing', () => {
  const rules = parseVocabulary('São Paulo\nNew York');
  const result = correctVocabulary('sao paulo and new york', rules);
  expect(result.text).toBe('São Paulo and New York');
  expect(correctVocabulary('São Paulo', rules).changes).toEqual([]);
});

test('empty input and blank rules leave text untouched', () => {
  expect(correctVocabulary('hello', [])).toEqual({ text: 'hello', changes: [] });
  expect(correctVocabulary('', parseVocabulary('GitHub'))).toEqual({ text: '', changes: [] });
  expect(parseVocabulary(' \n , ; \n ')).toEqual([]);
});
