export const SAMPLE_TRANSCRIPT =
  'And so, my fellow Americans, ask not what your country can do for you. Ask what you can do for your country.';

export function referenceWords(text: string): string[] {
  return text.normalize('NFKC').replaceAll('’', "'").toLowerCase().match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? [];
}

export interface ErrorCounts {
  substitutions: number;
  deletions: number;
  insertions: number;
  errors: number;
  referenceLength: number;
  hypothesisLength: number;
}

function errorCounts(expected: string[], actual: string[]): ErrorCounts {
  if (!expected.length) throw new Error('Error rate requires a reference transcript.');
  const rows = expected.length + 1;
  const cols = actual.length + 1;
  const distances = Array.from({ length: rows }, () => new Uint32Array(cols));
  const operations = Array.from({ length: rows }, () => new Uint8Array(cols));
  for (let j = 1; j < cols; j += 1) {
    distances[0][j] = j;
    operations[0][j] = 3; // insertion
  }
  for (let i = 1; i < rows; i += 1) {
    distances[i][0] = i;
    operations[i][0] = 2; // deletion
    for (let j = 1; j < cols; j += 1) {
      const substitution = distances[i - 1][j - 1] + Number(expected[i - 1] !== actual[j - 1]);
      const deletion = distances[i - 1][j] + 1;
      const insertion = distances[i][j - 1] + 1;
      const best = Math.min(substitution, deletion, insertion);
      distances[i][j] = best;
      operations[i][j] = best === substitution ? (expected[i - 1] === actual[j - 1] ? 0 : 1)
        : best === deletion ? 2 : 3;
    }
  }
  let substitutions = 0;
  let deletions = 0;
  let insertions = 0;
  let i = expected.length;
  let j = actual.length;
  while (i > 0 || j > 0) {
    const operation = operations[i][j];
    if (operation === 1) {
      substitutions += 1;
      i -= 1;
      j -= 1;
    } else if (operation === 2) {
      deletions += 1;
      i -= 1;
    } else if (operation === 3) {
      insertions += 1;
      j -= 1;
    } else {
      i -= 1;
      j -= 1;
    }
  }
  return {
    substitutions,
    deletions,
    insertions,
    errors: substitutions + deletions + insertions,
    referenceLength: expected.length,
    hypothesisLength: actual.length,
  };
}

export function wordErrorDetails(reference: string, hypothesis: string): ErrorCounts {
  return errorCounts(referenceWords(reference), referenceWords(hypothesis));
}

/** Word error rate ignores casing and punctuation. It can exceed 100%. */
export function wordErrorRate(reference: string, hypothesis: string): number {
  const details = wordErrorDetails(reference, hypothesis);
  return details.errors / details.referenceLength;
}

function characterArray(text: string): string[] {
  return Array.from(
    text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, ''),
  );
}

export function characterErrorDetails(reference: string, hypothesis: string): ErrorCounts {
  return errorCounts(characterArray(reference), characterArray(hypothesis));
}

/** Character error rate uses Unicode code points and ignores punctuation and whitespace. */
export function characterErrorRate(reference: string, hypothesis: string): number {
  const details = characterErrorDetails(reference, hypothesis);
  return details.errors / details.referenceLength;
}

export function numericTokens(text: string): string[] {
  return text.normalize('NFKC').match(/\d+(?:[.,:/-]\d+)*/g) ?? [];
}

export function numericRecall(reference: string, hypothesis: string): { matched: number; total: number } {
  const expected = numericTokens(reference);
  const found = numericTokens(hypothesis);
  let matched = 0;
  for (const token of expected) {
    const index = found.indexOf(token);
    if (index >= 0) {
      matched += 1;
      found.splice(index, 1);
    }
  }
  return { matched, total: expected.length };
}

export function punctuationTokens(text: string): string[] {
  return text.normalize('NFKC').match(/[.,!?;:]/g) ?? [];
}

export function punctuationOverlap(reference: string, hypothesis: string): {
  matched: number;
  reference: number;
  hypothesis: number;
  f1: number;
} {
  const expected = punctuationTokens(reference);
  const found = punctuationTokens(hypothesis);
  const hypothesisCount = found.length;
  let matched = 0;
  for (const mark of expected) {
    const index = found.indexOf(mark);
    if (index >= 0) {
      matched += 1;
      found.splice(index, 1);
    }
  }
  const precision = hypothesisCount ? matched / hypothesisCount : 1;
  const recall = expected.length ? matched / expected.length : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    matched,
    reference: expected.length,
    hypothesis: hypothesisCount,
    f1,
  };
}
