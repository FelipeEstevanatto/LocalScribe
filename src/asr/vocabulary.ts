/**
 * Custom vocabulary for transcripts. Users list names, products, acronyms, or
 * heard-to-wanted aliases; the finished transcript is checked whole-word and
 * phrase by phrase. Nothing is sent to a server or model.
 */

export interface VocabularyRule {
  /** Normalized tokens that trigger the rule. */
  heard: string[];
  /** Preferred spelling written into the transcript. */
  preferred: string;
  /** Explicit `heard = wanted` entries match exactly; plain terms allow typos. */
  alias: boolean;
}

export interface VocabularyChange {
  from: string;
  to: string;
  kind: 'alias' | 'term';
  offset: number;
}

export interface VocabularyResult {
  text: string;
  changes: VocabularyChange[];
}

const MAX_TERMS = 200;
const MAX_TERM_LENGTH = 80;

function tokens(text: string): Array<{ value: string; start: number; end: number }> {
  const out: Array<{ value: string; start: number; end: number }> = [];
  for (const match of text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)) {
    out.push({ value: match[0], start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  return out;
}

function normalizeToken(value: string): string {
  return value.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

function cleanTerm(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Parses one term or `heard = wanted` alias per line; commas split plain terms. */
export function parseVocabulary(input: string): VocabularyRule[] {
  const rules: VocabularyRule[] = [];
  const seen = new Set<string>();
  const add = (heardText: string, preferredText: string, alias: boolean): void => {
    const preferred = cleanTerm(preferredText);
    const heard = cleanTerm(heardText);
    if (!preferred || !heard || preferred.length > MAX_TERM_LENGTH || heard.length > MAX_TERM_LENGTH) return;
    const heardTokens = tokens(heard).map((token) => normalizeToken(token.value));
    if (!heardTokens.length) return;
    const key = `${alias ? 'a' : 't'}:${heardTokens.join(' ')}:${preferred.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase()}`;
    if (seen.has(key) || rules.length >= MAX_TERMS) return;
    seen.add(key);
    rules.push({ heard: heardTokens, preferred, alias });
  };
  for (const rawLine of input.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*[-*•]\s+/, '').trim();
    if (!line) continue;
    const alias = /^(.+?)\s*(?:=>|->|=)\s*(.+)$/.exec(line);
    if (alias) {
      add(alias[1], alias[2], true);
      continue;
    }
    for (const part of line.split(/[;,]/)) {
      const term = part.trim();
      if (term) add(term, term, false);
    }
  }
  return rules;
}

function levenshtein(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  if (a === b) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = new Array<number>(b.length + 1);
    current[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      current[j] = value;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length];
}

function fuzzyBudget(length: number): number {
  if (length >= 8) return 2;
  if (length >= 5) return 1;
  return 0;
}

/** Replaces aliases and close whole-word matches with preferred spellings. */
export function correctVocabulary(text: string, rules: readonly VocabularyRule[]): VocabularyResult {
  if (!text || !rules.length) return { text, changes: [] };
  const words = tokens(text);
  const replacements: Array<{ start: number; end: number; to: string; kind: 'alias' | 'term' }> = [];
  let index = 0;
  while (index < words.length) {
    let matched = false;
    for (const rule of rules) {
      const count = rule.heard.length;
      if (index + count > words.length) continue;
      const window = words.slice(index, index + count);
      const actual = window.map((word) => normalizeToken(word.value));
      const compactActual = actual.join('');
      const compactHeard = rule.heard.join('');
      let accepted = false;
      if (rule.alias) {
        accepted = actual.join(' ') === rule.heard.join(' ');
      } else {
        const distance = levenshtein(compactActual, compactHeard, fuzzyBudget(compactHeard.length));
        accepted = actual.join(' ') === rule.heard.join(' ') || distance <= fuzzyBudget(compactHeard.length);
      }
      if (!accepted) continue;
      const spanStart = window[0].start;
      const spanEnd = window[count - 1].end;
      const source = text.slice(spanStart, spanEnd);
      if (source !== rule.preferred) {
        replacements.push({ start: spanStart, end: spanEnd, to: rule.preferred, kind: rule.alias ? 'alias' : 'term' });
      }
      index += count;
      matched = true;
      break;
    }
    if (!matched) index += 1;
  }
  if (!replacements.length) return { text, changes: [] };
  let output = '';
  let cursor = 0;
  const changes: VocabularyChange[] = [];
  for (const replacement of replacements) {
    output += text.slice(cursor, replacement.start) + replacement.to;
    changes.push({
      from: text.slice(replacement.start, replacement.end),
      to: replacement.to,
      kind: replacement.kind,
      offset: replacement.start,
    });
    cursor = replacement.end;
  }
  output += text.slice(cursor);
  return { text: output, changes };
}

/** Groups changes by source and target for concise previews. */
export function summarizeVocabularyChanges(changes: readonly VocabularyChange[]): Array<{ from: string; to: string; count: number }> {
  const groups = new Map<string, { from: string; to: string; count: number }>();
  for (const change of changes) {
    const key = `${change.from}\u0000${change.to}`;
    const entry = groups.get(key);
    if (entry) entry.count += 1;
    else groups.set(key, { from: change.from, to: change.to, count: 1 });
  }
  return [...groups.values()];
}
