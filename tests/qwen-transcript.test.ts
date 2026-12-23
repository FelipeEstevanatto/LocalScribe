import { expect, test } from 'bun:test';
import { cleanQwenTranscript } from '../src/asr/qwen.ts';

const languages = ['Chinese', 'English', 'Portuguese', 'Norwegian Bokmål'];

test('a Unicode separator immediately before Mandarin speech does not swallow the transcript', () => {
  expect(cleanQwenTranscript('language Chinese。游猎活动，也许是非洲最吸引人的旅游活动。', languages))
    .toBe('游猎活动，也许是非洲最吸引人的旅游活动。');
});

test('cleanup handles a bare header and removes only the first language header', () => {
  expect(cleanQwenTranscript('language Portuguese', languages)).toBe('');
  expect(cleanQwenTranscript('language Norwegian Bokmål: Hei!', languages)).toBe('Hei!');
  expect(cleanQwenTranscript('language English<asr_text>Language English. Two words.', languages))
    .toBe('Language English. Two words.');
  expect(cleanQwenTranscript('Language preservation matters.', languages)).toBe('Language preservation matters.');
});

