export const SAMPLE_TRANSCRIPT =
  'And so, my fellow Americans, ask not what your country can do for you. Ask what you can do for your country.';

/** Word error rate ignores casing and punctuation. It can exceed 100%. */
export function wordErrorRate(reference: string, hypothesis: string): number {
  const words = (text: string) =>
    text.normalize('NFKC').replaceAll('’', "'").toLowerCase().match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? [];
  return errorRate(words(reference), words(hypothesis));
}

/** Character error rate uses Unicode code points and ignores punctuation and whitespace. */
export function characterErrorRate(reference: string, hypothesis: string): number {
  const characters = (text: string) => Array.from(
    text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, ''),
  );
  return errorRate(characters(reference), characters(hypothesis));
}

function errorRate(expected: string[], actual: string[]): number {
  if (!expected.length) throw new Error('Error rate requires a reference transcript.');

  let previous = Array.from({ length: actual.length + 1 }, (_, index) => index);
  for (const [index, word] of expected.entries()) {
    const row = [index + 1];
    for (const [position, candidate] of actual.entries()) {
      row.push(Math.min(previous[position + 1] + 1, row[position] + 1, previous[position] + Number(word !== candidate)));
    }
    previous = row;
  }
  return previous[actual.length] / expected.length;
}
