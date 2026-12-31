import { expect, test } from 'bun:test';
import snapshot from '../src/tts/data/tts-benchmarks.json';
import { voiceBenchmark, voiceIds } from '../src/tts/tts-benchmarks.ts';

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
for (const locale of ['en', 'pt-BR'] as const) {
  test(locale + ' synthesis covers each supported voice and the full text set', async () => {
    const suite = voiceBenchmark(locale, 'error', false);
    const expected = locale === 'en' ? Object.values(voiceIds) : ['reverb', 'supertonic', 'pokka'];
    expect(suite.models.map(m => m.id).sort()).toEqual(expected.sort());
    expect(suite.clips).toBe(16);
    for (const m of suite.models) {
      const row = snapshot.rows.find(r => r.id === m.id && r.locale === locale)!;
      for (const values of [row.ms, row.seconds, row.errors, row.mos]) expect(values.length).toBe(suite.clips);
      expect([...row.ms, ...row.seconds].every(n => n > 0)).toBeTrue();
      if (row.cpuMs) {
        expect(row.cpuMs.length).toBe(suite.clips);
        expect(row.cpuMs.every(n => n > 0)).toBeTrue();
        expect(m.cpuSeconds).toBeCloseTo(sum(row.cpuMs) / 1000, 6);
      }
      expect(row.errors.every(n => Number.isInteger(n) && n >= 0)).toBeTrue();
      expect(m.mos).toBeCloseTo(sum(row.mos) / suite.clips, 6);
      expect(m.speed).toBeCloseTo(1000 * sum(row.seconds) / sum(row.ms), 6);
      expect(m.error).toBeCloseTo(100 * sum(row.errors) / suite.words, 6);
      expect(Bun.file('public/voice-samples/' + m.id + '-' + locale + '.mp3').size).toBeGreaterThan(10000);
    }
  });
  test(locale + ' synthesis sorts by measured results and model metadata', () => {
    for (const key of ['mos', 'error', 'speed', 'size', 'release', 'params'] as const) {
      const values = voiceBenchmark(locale, key, false).models.map(m => m[key]);
      expect(values.every(Number.isFinite)).toBeTrue();
      expect(values).toEqual([...values].sort((a, b) => a - b));
      expect(voiceBenchmark(locale, key, true).models.map(m => m[key])).toEqual(values.reverse());
    }
  });
}
