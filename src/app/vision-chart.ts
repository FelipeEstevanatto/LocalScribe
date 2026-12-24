/**
 * Vision model map: small multiples per task instead of one mixed scatter.
 * Figures are publisher-reported on task-specific sets; rows that are not
 * directly comparable show their own note instead of a shared bar.
 */
export interface VisionChartRow {
  name: string;
  /** Value shown after the model name; the bar fraction is optional. */
  metric: string;
  /** 0–1 bar length when the value belongs to this card's metric. */
  fraction: number | null;
  size: string;
  note: string;
}

export interface VisionChartCard {
  id: string;
  title: string;
  metric: string;
  source: string;
  sourceUrl: string;
  guide: string;
  rows: VisionChartRow[];
}

export const VISION_CHARTS: VisionChartCard[] = [
  {
    id: 'background-removal',
    title: 'Background removal',
    metric: 'Reported matting score',
    source: 'BiRefNet · MODNet papers',
    sourceUrl: 'https://github.com/ZhengPeng7/BiRefNet',
    guide: 'General object cutouts and portrait matting use different datasets, so only the shared DIS5K figure is charted.',
    rows: [
      {
        name: 'BiRefNet-lite 512',
        metric: '0.911 DIS5K maxF',
        fraction: 0.911,
        size: '98.5 MB FP16',
        note: 'Best general matte; MT licensed. Source: BiRefNet model zoo.',
      },
      {
        name: 'RMBG 1.4',
        metric: 'general objects',
        fraction: null,
        size: '88.2 MB FP16',
        note: 'Trained on 12k proprietary images; the card publishes no shared DIS score. Non-commercial weights.',
      },
      {
        name: 'MODNet',
        metric: '0.0086 MAD · PPM-100',
        fraction: null,
        size: '13 MB FP16',
        note: 'Portrait-only matting; small and fast for people and headshots.',
      },
    ],
  },
  {
    id: 'object-detection',
    title: 'Object detection',
    metric: 'COCO 2017 AP',
    source: 'Model cards',
    sourceUrl: 'https://huggingface.co/ustc-community/dfine-nano-coco',
    guide: 'COCO validation average precision. Higher is better; D-FINE Nano is the small modern default.',
    rows: [
      { name: 'D-FINE Nano', metric: '42.8 AP', fraction: 42.8 / 50, size: '15.4 MB FP32 / 4.8 MB Q8', note: 'Apache 2.0; our default detector.' },
      { name: 'DETR ResNet-50', metric: '42.0 AP', fraction: 42.0 / 50, size: '166.8 MB FP32', note: 'Larger COCO detector with stronger recall at higher cost.' },
      { name: 'YOLOS Tiny', metric: '28.7 AP', fraction: 28.7 / 50, size: '26.2 MB FP32', note: 'Fast legacy detector with lower accuracy.' },
    ],
  },
  {
    id: 'ocr',
    title: 'Read text (OCR)',
    metric: 'Recognition accuracy',
    source: 'PaddleOCR PP-OCRv6',
    sourceUrl: 'https://github.com/PaddlePaddle/PaddleOCR/blob/main/docs/version3.x/algorithm/PP-OCRv6/PP-OCRv6.en.md',
    guide: 'PP-OCRv6 in-house multi-scenario recognition accuracy. PaddleOCR-VL uses a different document benchmark.',
    rows: [
      { name: 'PP-OCRv6 tiny', metric: '73.5% · 6.2 MB', fraction: 0.735, size: '6.2 MB', note: 'Already in Vision Studio; 80.6% detection Hmean.' },
      { name: 'PP-OCRv6 small', metric: '81.3% · 31 MB', fraction: 0.813, size: '31 MB', note: 'Candidate upgrade; 84.1% detection Hmean.' },
      { name: 'PP-OCRv6 medium', metric: '83.2%', fraction: 0.832, size: '34.5M params', note: 'Not in the catalogue yet; 86.2% detection Hmean.' },
      { name: 'PaddleOCR-VL 1.8', metric: '97.44 OmniDocBench', fraction: null, size: '776 MB Q8 cached', note: 'Full-page document pipeline; not the same benchmark as PP-OCRv6 in-house.' },
    ],
  },
  {
    id: 'depth-estimation',
    title: 'Depth estimation',
    metric: 'Published depth accuracy',
    source: 'Depth Anything V2',
    sourceUrl: 'https://github.com/DepthAnything/Depth-Anything-V2',
    guide: 'Depth Anything V2 Small outputs relative depth. AbsRel depends on the evaluation dataset, so no single value is charted for this export.',
    rows: [
      { name: 'Depth Anything V2 Small', metric: 'Relative depth · 24.8M', fraction: null, size: '99 MB FP32 / 50 MB FP16', note: 'Apache 2.0; the app default for depth maps. Metric-depth fine-tunes exist for NYUv2 and KITTI.' },
    ],
  },
];

export function visionChart(): string {
  const cards = VISION_CHARTS.map((card) => {
    const rows = card.rows.map((row) => {
      const track = row.fraction === null
        ? '<span class="map-track" aria-hidden="true"></span>'
        : `<span class="map-track" aria-hidden="true"><i style="width:${Math.round(Math.min(1, Math.max(0, row.fraction)) * 100)}%"></i></span>`;
      return `<div class="vision-row">
        <div class="vision-head"><strong>${row.name}</strong><span>${row.metric}</span></div>
        <span class="map-metric">${track}</span>
        <p>${row.note} · ${row.size}</p>
      </div>`;
    }).join('');
    return `<section class="map-group vision-card" data-vision-task="${card.id}">
      <div class="map-caption"><h3>${card.title}</h3><a href="${card.sourceUrl}" target="_blank" rel="noreferrer">${card.source} ↗</a></div>
      <p class="vision-metric">${card.metric}</p>
      <p class="map-guide">${card.guide}</p>
      <div class="vision-rows">${rows}</div>
    </section>`;
  }).join('');
  return `<p class="map-guide vision-intro">Per-task published metrics. Scores from different benchmarks are not combined into one ranking.</p><div class="vision-charts">${cards}</div>`;
}
