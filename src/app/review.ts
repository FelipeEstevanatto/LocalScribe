import type { ExportSegment } from './exports.ts';

export type Decision = 'flag' | 'done';
export type Turn = ExportSegment & { decision?: Decision };
export interface Finding {
  index: number;
  offset: number;
  value: string;
  label: string;
  suggestion?: string;
}

const corrections = new Map(Object.entries({
  teh: 'the', recieve: 'receive', seperate: 'separate', occured: 'occurred',
  adress: 'address', definately: 'definitely', thier: 'their', becuase: 'because',
  wierd: 'weird', accomodate: 'accommodate', alot: 'a lot', untill: 'until',
}));

export function scanTurn(text: string, index: number, privacy = false): Finding[] {
  const findings: Finding[] = [];
  const pattern = privacy
    ? /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\+?\d(?:[ ().-]*\d){6,18}/gi
    : /\b([a-z]+)(?:[ \t]+\1\b)?\b/gi;
  for (const match of text.matchAll(pattern)) {
    const value = match[0];
    const item = { index, offset: match.index, value };
    if (privacy) {
      findings.push({ ...item, label: value.includes('@') ? 'EMAIL' : 'NUMBER' });
    } else if (value !== match[1]) {
      findings.push({ ...item, label: 'Repeated word', suggestion: match[1] });
    } else {
      const fix = corrections.get(value.toLowerCase());
      if (fix) findings.push({ ...item, label: 'Spelling', suggestion: /^[A-Z]/.test(value) ? fix[0].toUpperCase() + fix.slice(1) : fix });
    }
  }
  return findings;
}

export function findText(turns: Turn[], query: string, exact: boolean): Finding[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'), exact ? 'gu' : 'giu');
  return turns.flatMap(({ text }, index) => Array.from(text.matchAll(pattern), m => ({
    index, offset: m.index, value: m[0], label: 'Match',
  })));
}

export function changeTurn(turn: Turn, text: string, speaker = turn.speaker): Turn {
  if (turn.text === text && turn.speaker === speaker) return turn;
  return { ...turn, text, speaker, words: text === turn.text ? turn.words : undefined,
    decision: turn.decision === 'flag' ? 'flag' : undefined };
}

export function replaceFindings(turns: Turn[], findings: Finding[], replacement: string): Turn[] {
  const result = turns.slice();
  for (const { index, offset, value } of [...findings].reverse()) {
    const turn = result[index];
    if (turn.text.slice(offset, offset + value.length) !== value) throw new Error('Review selection changed.');
    result[index] = changeTurn(turn, turn.text.slice(0, offset) + replacement + turn.text.slice(offset + value.length));
  }
  return result;
}

export function reviewText(turns: Turn[], anonymize = false): string {
  const names = new Map<string, number>();
  return turns.map(turn => {
    if (!turn.speaker) return turn.text;
    if (!names.has(turn.speaker)) names.set(turn.speaker, names.size + 1);
    return (anonymize ? 'Speaker ' + names.get(turn.speaker) : turn.speaker) + ': ' + turn.text;
  }).join('\n\n');
}
