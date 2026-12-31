import snapshot from './data/tts-benchmarks.json';
import { MODEL_CHART_DATASETS } from '../app/model-chart-data.ts';
import { releaseDate } from '../app/model-releases.ts';
import type { BenchmarkLanguage, Measure } from '../asr/asr-benchmarks.ts';

export const voiceIds: Record<string, string> = {
  'pokka-mini-web': 'pokka', 'supertonic-3': 'supertonic', 'phonon-31m': 'phonon', kokoro: 'kokoro', 'tiny-voca': 'tiny-voca',
  woof: 'woof', reverb: 'reverb', kale: 'kale',
};
const labels: Record<string, string> = {
  'tiny-voca': 'F2 · Fast', woof: 'Juno', kokoro: 'Heart · FP32', phonon: 'Q8',
  kale: 'Kenzie', reverb: 'Supertonic F1 · 6 steps', supertonic: 'F1',
};
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const points = MODEL_CHART_DATASETS.find(d => d.id === 'tts')!.points;

export function voiceBenchmark(locale: BenchmarkLanguage, order: Measure | 'mos', descending: boolean) {
  const set = snapshot.sets[locale];
  const words = sum(set.words);
  const models = snapshot.rows.filter(row => row.locale === locale).map((row: typeof snapshot.rows[number] & { backend?: string; cpuMs?: number[]; firstMs?: Array<number | null> }) => {
    const point = points.find(p => voiceIds[p.id] === row.id)!;
    const errors = sum(row.errors);
    const seconds = sum(row.ms) / 1000;
    const duration = sum(row.seconds);
    const first = row.firstMs?.filter((value): value is number => typeof value === 'number' && Number.isFinite(value)) ?? [];
    return {
      id: row.id, point, name: point.name.replace(' (F2)', ''),
      voice: [row.id === 'pokka' ? (locale === 'en' ? 'Kyutai 3973' : 'FLEURS-R 1516') : labels[row.id], row.backend === 'Hybrid' ? 'WebGPU + CPU' : row.backend].filter(Boolean).join(' · '),
      cpuSeconds: row.cpuMs ? sum(row.cpuMs) / 1000 : undefined,
      firstAudioMs: first.length ? sum(first) / first.length : undefined,
      mos: sum(row.mos) / row.mos.length,
      errors, error: 100 * errors / words, seconds, duration, speed: duration / seconds,
      size: (row.id === 'kokoro' ? 325 : point.downloadMB!) * 1e6,
      release: Date.parse(releaseDate(point.id)), params: point.paramsB,
      language: ['supertonic', 'reverb', 'pokka'].includes(row.id) ? locale.slice(0, 2) : '',
    };
  }).sort((a, b) => (descending ? b[order] - a[order] : a[order] - b[order]) || b.speed - a.speed);
  return { models, words, clips: set.words.length, text: set.text, browser: 'Edge ' + snapshot.browser.split('.')[0] };
}
