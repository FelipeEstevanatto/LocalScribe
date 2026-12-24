import { expect, test } from 'bun:test';
import { VISION_CHARTS, visionChart } from '../src/app/vision-chart.ts';

test('vision small multiples cover four tasks with sourced metrics', () => {
  expect(VISION_CHARTS.map((card) => card.id)).toEqual([
    'background-removal', 'object-detection', 'ocr', 'depth-estimation',
  ]);
  for (const card of VISION_CHARTS) {
    expect(card.sourceUrl.startsWith('https://')).toBe(true);
    expect(card.rows.length).toBeGreaterThan(0);
    for (const row of card.rows) {
      expect(row.name.length).toBeGreaterThan(0);
      expect(row.metric.length).toBeGreaterThan(0);
      expect(row.size.length).toBeGreaterThan(0);
      if (row.fraction !== null) {
        expect(row.fraction).toBeGreaterThanOrEqual(0);
        expect(row.fraction).toBeLessThanOrEqual(1);
      }
    }
  }
});

test('vision chart renders each task and leaves incomparable rows without a bar', () => {
  const html = visionChart();
  for (const card of VISION_CHARTS) expect(html).toContain(`data-vision-task="${card.id}"`);
  expect(html).toContain('D-FINE Nano');
  expect(html).toContain('42.8 AP');
  expect(html).toContain('PP-OCRv6 small');
  expect(html).toContain('PaddleOCR-VL 1.8');
  expect(html).toContain('Depth Anything V2 Small');
  expect(html).not.toContain('—');
});
