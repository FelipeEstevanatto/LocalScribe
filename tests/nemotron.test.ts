import { expect, test } from 'bun:test';
import { getModel } from '../src/asr/catalog.ts';
import { nemotronPrompt } from '../src/asr/nemotron-languages.ts';
import { Nemotron } from '../src/asr/nemotron.ts';

test('Nemotron exposes 19 distinct locale prompts and reserves 101 for automatic detection', () => {
  const options = getModel('nemotron-streaming').languageOptions!;
  const ids = options.map(nemotronPrompt);
  expect(new Set(ids).size).toBe(19);
  expect(ids).not.toContain(101);
  expect(nemotronPrompt('')).toBe(101);
  expect(nemotronPrompt('unsupported')).toBe(101);
  expect(nemotronPrompt('English (US)')).toBe(0);
  expect(nemotronPrompt('Brazilian Portuguese')).toBe(12);
  expect(nemotronPrompt('Portuguese (Portugal)')).toBe(13);
});

test('Nemotron passes the chosen prompt on every encoder chunk including the flush', async () => {
  class Tensor {
    constructor(readonly type: string, readonly data: Float32Array | BigInt64Array) {}
  }
  const prompts: bigint[] = [];
  const encoder = {
    async run(input: { lang_id: { data: BigInt64Array } }) {
      prompts.push(input.lang_id.data[0]);
      return { outputs: { data: new Float32Array(7 * 1024) } };
    },
  };
  const decoder = { run: async () => ({ decoder_output: { data: new Float32Array(640) } }) };
  const logits = new Float32Array(13088);
  logits[13087] = 1;
  const joint = { run: async () => ({ joint_output: { data: logits } }) };
  const args = [{ Tensor }, encoder, decoder, joint, '\n'.repeat(13087) + '<blank>', 'Brazilian Portuguese'];
  const engine = new Nemotron(...args as unknown as ConstructorParameters<typeof Nemotron>);
  await engine.transcribe(new Float32Array(16000).fill(0.1), {});
  expect(prompts).toEqual([12n, 12n, 12n]);
});
