/**
 * Text cleanup for Peel Listen 1 / sherpa-onnx Zipformer tokens.
 *
 * The model emits SentencePiece word pieces plus explicit markers such as
 * `<cap>`, `<upp>`, `<.>`, `<,>` and `<?>`, and writes numbers as spoken words.
 * The cleanup and spoken-number conversion follow the publisher's
 * `peel_listen.py` (Apache 2.0, BananaPeelLabs/peel-listen-1).
 */

export function peelRawText(tokens: readonly string[]): string {
  let text = '';
  for (const token of tokens) {
    if (token === '<blk>' || token === '<sos/eos>') continue;
    text += token.split('▁').join(' ');
  }
  return text;
}

export function tidyPeelText(text: string): string {
  const out: string[] = [];
  const pieces = text.replace(/<[^<> ]+>/g, ' $& ').trim().split(/\s+/).filter(Boolean);
  for (const word of pieces) {
    if (word === '<cap>') {
      if (out.length) {
        const index = out.length - 1;
        out[index] = out[index].replace(/[a-z]/, (letter) => letter.toUpperCase());
      }
    } else if (word === '<upp>') {
      if (out.length) out[out.length - 1] = out[out.length - 1].toUpperCase();
    } else if (word === '<.>' || word === '<,>' || word === '<?>') {
      if (out.length) out[out.length - 1] += word[1];
    } else if (word !== '<unk>' && word !== '<cap>' && word !== '<upp>') {
      out.push(word);
    }
  }
  return out.join(' ');
}

const ONES = (
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen ' +
  'seventeen eighteen nineteen'
).split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');

const VALUE: Record<string, number> = {};
ONES.forEach((word, index) => { VALUE[word] = index; });
TENS.forEach((word, index) => { VALUE[word] = 20 + 10 * index; });

const SCALE: Record<string, number> = { thousand: 10 ** 3, million: 10 ** 6, billion: 10 ** 9 };

const PLACE: Record<string, number> = {};
(
  'first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth ' +
  'sixteenth seventeenth eighteenth nineteenth'
).split(' ').forEach((word, index) => { PLACE[word] = index + 1; });
for (const [word, value] of Object.entries(VALUE)) {
  if (TENS.includes(word)) {
    PLACE[word.slice(0, -1) + 'ieth'] = value;
  }
}

const DECADE: Record<string, number> = {};
for (const [word, value] of Object.entries(VALUE)) {
  if (TENS.includes(word)) DECADE[word.slice(0, -1) + 'ies'] = value;
}

const MONTHS = new Set(
  'january february march april may june july august september october november december'.split(' '),
);
const UNITS = new Set(
  ('seconds minutes hours degrees miles kilometers meters feet inches pounds ounces ' +
    'grams kilograms cups tablespoons teaspoons liters litres gallons quarts pints megabytes gigabytes minute ' +
    'hour second cents degree percent dollars').split(' '),
);
const CLOCK = new Set(["am", "pm", "o'clock"]);
const BEFORE_TIME = new Set(
  "at for to by until till from around about before after it's is".split(' '),
);
const LABELS = new Set(
  'number chapter episode season page room channel level step volume route highway'.split(' '),
);
const MATH = new Set('plus minus times divided multiplied'.split(' '));
const LINKS = new Set([...'and or to by plus minus times over than'.split(' '), 'divided by', 'multiplied by']);
const NAMES = new Set(['pilots', 'niners', 'something', 'somethings']);

const VALUE_HAS = (key: string): boolean => Object.hasOwn(VALUE, key);

export function toDigits(text: string): string {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const parts: Array<[string, string]> = words.map((word) => {
    const match = /^(.*?)([.,?!]*)$/.exec(word)!;
    return [match[1], match[2]];
  });
  const lower = parts.map(([word]) => word.toLowerCase()).concat(['', '', '', '']);
  const ending = parts.map(([, punctuation]) => punctuation.length > 0).concat([true, true, true, true]);

  const follows = (index: number): string => (ending[index - 1] ? '' : lower[index] ?? '');
  const valueOf = (word: string): number => VALUE[word] ?? 0;

  type Small = [number, number] | null;
  function small(index: number): Small {
    const value = VALUE[lower[index]];
    if (value !== undefined && value >= 20) {
      const nextValue = VALUE[follows(index + 1)] ?? 0;
      if (nextValue > 0 && nextValue < 10) return [value + nextValue, index + 2];
    }
    return value === undefined ? null : [value, index + 1];
  }

  function after(index: number): Small {
    const next = index + ((!ending[index] && follows(index) === 'and') ? 1 : 0);
    if (ending[index - 1]) return null;
    const more = small(next);
    return more && more[0] && follows(more[1]) !== 'hundred' ? more : null;
  }

  function number(index: number): [number, number] | null {
    let total = 0;
    let cursor = index;
    let limit = 10 ** 12;
    while (true) {
      let part = cursor === index || !ending[cursor - 1] ? small(cursor) : null;
      if (cursor > index && !part && !ending[cursor] && follows(cursor) === 'and') {
        part = small(cursor + 1);
        if (part && follows(part[1]) === 'hundred') part = null;
      }
      if (!part) return cursor > index ? [total, cursor] : null;
      let [value, next] = part;
      if (value && follows(next) === 'hundred') {
        value *= 100;
        next += 1;
        const more = after(next);
        if (more) {
          value += more[0];
          next = more[1];
        }
      }
      const scale = SCALE[follows(next)] ?? 0;
      if (value && scale > 0 && scale < limit) {
        total += value * scale;
        cursor = next + 1;
        limit = scale;
        continue;
      }
      if (value < limit && (value !== 0 || total === 0)) return [total + value, next];
      return [total, cursor];
    }
  }

  function write(value: number): string {
    for (const name of ['billion', 'million']) {
      const scale = SCALE[name];
      if (value >= scale && value % scale === 0) return `${value / scale} ${name}`;
    }
    return value >= 10_000 ? value.toLocaleString('en-US') : String(value);
  }

  function place(value: number): string {
    const lastTwo = value % 100;
    const suffix = lastTwo >= 11 && lastTwo <= 13
      ? 'th'
      : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[value % 10] ?? 'th';
    return `${value}${suffix}`;
  }

  type Found = [string, number, number, boolean | null];
  type FindResult = [string, number, boolean | null];

  function find(index: number): FindResult | null {
    const before = index === 0 || ending[index - 1] ? '' : lower[index - 1];
    const dated = MONTHS.has(before) ||
      (before === 'the' && Object.hasOwn(PLACE, lower[index]) && follows(index + 1) === 'of' &&
        MONTHS.has(lower[index + 2]));
    if (Object.hasOwn(PLACE, lower[index]) && (dated || PLACE[lower[index]] >= 10)) {
      return [place(PLACE[lower[index]]), index + 1, true];
    }
    const followingPlace = PLACE[follows(index + 1)] ?? 0;
    if (TENS.includes(lower[index]) && followingPlace > 0 && followingPlace < 10) {
      if (lower[index + 1] !== 'second' || MONTHS.has(before) ||
          (before === 'the' && (ending[index + 1] || lower[index + 2] === 'of'))) {
        return [place(VALUE[lower[index]] + PLACE[lower[index + 1]]), index + 2, true];
      }
    }

    let run = index;
    while (ONES.slice(0, 10).includes(lower[run]) || (run > index && lower[run] === 'oh')) {
      run += 1;
      if (ending[run - 1]) break;
    }
    const said = lower.slice(index, run).map((word) => (word === 'oh' ? 0 : VALUE[word]));
    const sums = MATH.has(before) ||
      (before === 'by' && index > 1 && MATH.has(lower[index - 2]));
    const followingRun = follows(run);
    const sequential = said.length > 0 && said.every((value, offset) => value === said[0] + offset);
    if (said.length > 2 && (
      (said.length === 3 && said[0] === 9 && said[1] === 1 && said[2] === 1) ||
      UNITS.has(followingRun) ||
      (said.length > 3 && !sequential)
    )) {
      return [said.join(''), run, true];
    }

    const few = lower[index] === 'a' && (follows(index + 1) === 'hundred' || Object.hasOwn(SCALE, follows(index + 1)));
    if (few) lower[index] = 'one';
    const got = number(index);
    if (few) lower[index] = 'a';
    if (!got) return null;

    let [value, next] = got;
    let nextWord = follows(next);
    let two: Small = ending[next - 1] ? null : small(next);
    if (lower[next] === 'oh' && !ending[next - 1] && !ending[next] && valueOf(lower[next + 1]) > 0 &&
        valueOf(lower[next + 1]) < 10) {
      two = [valueOf(lower[next + 1]), next + 2];
    }
    if (value >= 17 && value <= 20 && next === index + 1 && Object.hasOwn(DECADE, nextWord)) {
      return [`${value}${DECADE[nextWord]}s`, next + 1, true];
    }
    if (value >= 11 && value <= 20 && nextWord === 'hundreds') {
      return [`${value}00s`, next + 1, true];
    }
    if (two && next === index + 1 && (two[0] >= 10 || lower[next] === 'oh') &&
        !VALUE_HAS(follows(two[1]))) {
      const afterTwo = follows(two[1]);
      const clock = CLOCK.has(afterTwo);
      const measured = UNITS.has(afterTwo);
      if (value >= 1 && value <= 12 && two[0] < 60 &&
          (clock || (BEFORE_TIME.has(before) && !measured && !sums))) {
        return [`${value}:${String(two[0]).padStart(2, '0')}`, two[1], true];
      }
      if (value >= 1 && value <= 9 && (measured || sums || MATH.has(afterTwo))) {
        value = value * 100 + two[0];
        next = two[1];
        two = null;
        nextWord = follows(next);
      } else if (value >= 17 && value <= 20 && !measured) {
        return [`${value}${String(two[0]).padStart(2, '0')}`, two[1], true];
      }
    }
    if (two || NAMES.has(nextWord)) {
      while (two) {
        next = two[1];
        two = ending[next - 1] ? null : small(next);
      }
      return [parts.slice(index, next).map(([word]) => word).join(' '), next, null];
    }

    let out = write(value);
    let sure = value >= 10 || LABELS.has(before) || CLOCK.has(nextWord) ||
      (UNITS.has(nextWord) && value !== 1);
    if ((nextWord === 'point' || nextWord === 'dot') && !ending[next]) {
      let cursor = next + 1;
      let tail = '';
      while (ONES.slice(0, 10).includes(lower[cursor]) || lower[cursor] === 'oh') {
        tail += lower[cursor] === 'oh' ? '0' : String(VALUE[lower[cursor]]);
        cursor += 1;
        if (ending[cursor - 1]) break;
      }
      if (!tail) {
        const extra = small(cursor);
        if (extra) {
          tail = String(extra[0]);
          cursor = extra[1];
        }
      }
      if (tail) {
        out = `${out}.${tail}`;
        next = cursor;
        sure = true;
        if (Object.hasOwn(SCALE, follows(next))) {
          out = `${out} ${lower[next]}`;
          next += 1;
        }
      }
    }
    if (follows(next) === 'percent') return [`${out}%`, next + 1, true];
    if (follows(next) === 'dollars' || follows(next) === 'dollar') {
      next += 1;
      const more = after(next);
      if (more && (follows(more[1]) === 'cents' || follows(more[1]) === 'cent') &&
          /^[\d,]+$/.test(out)) {
        return [`$${out}.${String(more[0]).padStart(2, '0')}`, more[1] + 1, true];
      }
      return [`$${out}`, next, true];
    }
    if (few && next === index + 2) {
      return [`${parts[index][0]} ${parts[index + 1][0]}`, next, null];
    }
    return [out, next, sure];
  }

  const found: Found[] = [];
  for (let i = 0; i < parts.length;) {
    const got = find(i);
    if (got) {
      found.push([got[0], i, got[1], got[2]]);
      i = got[1];
    } else {
      found.push([parts[i][0], i, i + 1, null]);
      i += 1;
    }
  }

  const numbers = found.filter((entry) => entry[3] !== null);
  for (const order of [numbers, [...numbers].reverse()]) {
    for (let index = 0; index + 1 < order.length; index += 1) {
      const a = order[index];
      const b = order[index + 1];
      const [first, last] = a[1] < b[1] ? [a, b] : [b, a];
      const between = lower.slice(first[2], last[1]);
      const linked = LINKS.has(between.join(' ')) ||
        (between.length > 0 && UNITS.has(between[0]) &&
          (between.length === 1 || (between.length === 2 && between[1] === 'and')));
      const noPunctuation = ending.slice(first[2] - 1, last[1]).every((value) => !value);
      if (a[3] && !b[3] && linked && noPunctuation) b[3] = true;
    }
  }

  return found.map(([textOut, start, next, sure]) => {
    const punctuation = parts[next - 1]?.[1] ?? '';
    const original = parts.slice(start, next).map(([word]) => word).join(' ');
    return (sure === false ? original : textOut) + punctuation;
  }).join(' ');
}

export function peelTranscript(tokens: readonly string[], digits = true): string {
  const tidy = tidyPeelText(peelRawText(tokens));
  return digits ? toDigits(tidy) : tidy;
}
