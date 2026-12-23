export const normalize = (s) => s.normalize('NFC').trim().replace(/\s+/g, ' ');
function distance(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const old = d[j];
      d[j] = Math.min(prev + Number(a[i - 1] !== b[j - 1]), old + 1, d[j - 1] + 1);
      prev = old;
    }
  }
  return d[b.length];
}
export function metrics(rows) {
  let edits = 0,
    chars = 0,
    exact = 0,
    numbers = 0,
    correct = 0;
  const digits = (s) => s.match(/\d+(?:[.,:/-]\d+)*/g) || [];
  for (const r of rows) {
    const ref = normalize(r.expected),
      out = normalize(r.text);
    edits += distance(ref, out);
    chars += ref.length;
    exact += Number(ref === out && !r.truncated);
    const found = digits(out);
    for (const n of digits(ref)) {
      numbers++;
      const i = found.indexOf(n);
      if (i >= 0) {
        correct++;
        found.splice(i, 1);
      }
    }
  }
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  return {
    n: rows.length,
    exact,
    edits,
    chars,
    cer: (100 * edits) / chars,
    numbers,
    correct,
    median: (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2,
    mean: times.reduce((a, b) => a + b) / rows.length,
  };
}
