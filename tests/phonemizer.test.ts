import { beforeAll, expect, test } from 'bun:test';
import config from '../public/tiny-voca/config.json';
import { phonemizeFast, prepareFastPhonemizer } from '../src/tts/phonemizer.ts';

beforeAll(async () => {
  // Use the shipped lexicon, including the spaces that separate IPA phones.
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const baseURI = new URL('../public/', import.meta.url).href;
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI } });
  try {
    await prepareFastPhonemizer();
  } finally {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('fast tiny-voca matches Dizione word boundaries, phone IDs and stress', async () => {
  const result = await phonemizeFast('Morning music.', config);
  expect(result?.text).toBe('<bos> m ɔːɹ n ɪ ŋ <sp> m j uː z ɪ k . <eos>');
  expect(result?.ids).toEqual([1, 32, 67, 33, 47, 34, 3, 32, 37, 57, 28, 47, 21, 6, 2]);
  expect(result?.stress).toEqual([0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
});

test('punctuation separates words without extra pauses or syllable stress', async () => {
  const result = await phonemizeFast('Finally, fresh bread!', config);
  expect(result?.text).toBe('<bos> f aɪ n əl i , f ɹ ɛ ʃ <sp> b ɹ ɛ d ! <eos>');
  expect(result?.stress.filter(Boolean)).toEqual([1, 1, 1]);
});

test('eSpeak expansions keep boundaries between the words of a number', async () => {
  const result = await phonemizeFast('42', config);
  expect(result?.ids.filter(id => id === config.vocab['<sp>'])).toHaveLength(1);
  expect(result?.stress.filter(Boolean)).toEqual([1, 1]);
});
