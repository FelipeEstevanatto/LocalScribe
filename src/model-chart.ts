import { browserTrials } from './browser-trials';
import { MUSIC_MODEL_VARIANTS } from './music-model';
import { RELEASE_BENCHMARKS, MODEL_CHART_DATASETS, type ModelChartPoint } from './model-chart-data';
import { PADDLEOCR_VL_BYTES } from './paddleocr-vl-storage';
import { getVariant, RESEARCH_MODELS, SUPPORTED_MODELS } from './catalog';
import { formatBytes } from './transfer';

interface ModelChartOptions {
  selectedModelId: string;
  selectedVoiceId: string;
  onOpenOcr(): void;
  onSeparate(mode: string): void;
  onTrial(id: string): void;
  onSelectModel(id: string): void;
  onSelectVoice(id: string): void;
}

const voiceIds: Record<string, string> = {
  'supertonic-3': 'supertonic', 'phonon-31m': 'phonon', kokoro: 'kokoro', 'tiny-voca': 'tiny-voca', woof: 'woof',
};

function downloadSize(point: ModelChartPoint): number | undefined {
  const model = SUPPORTED_MODELS.find(entry => entry.id === point.catalogModelId);
  if (model) return getVariant(model, model.defaultVariant).approxBytes;
  return point.downloadMB === undefined ? undefined : point.downloadMB * 1_000_000;
}

function parameters(point: ModelChartPoint): string {
  return point.paramsB < 1 ? Number((point.paramsB * 1000).toFixed(1)) + 'M' : point.paramsB + 'B';
}

function metric(value: string, fraction: number): string {
  return `<span class="map-metric"><span class="map-track" aria-hidden="true"><i style="width:${fraction * 100}%"></i></span>${value}</span>`;
}

function releaseComparison(key: keyof typeof RELEASE_BENCHMARKS): string {
  const data = RELEASE_BENCHMARKS[key];
  const rows = data.rows.map(row => {
    const model = RESEARCH_MODELS.find(entry => entry.id === row.id);
    const local = SUPPORTED_MODELS.find(entry => entry.id === row.id);
    if (row.id && row.id !== 'ocr-vl' && !model && !local) throw new Error('Missing research model: ' + row.id);
    const heading = `<span>#${row.rank}</span><strong>${row.name}</strong><b>${row.score}</b>`;
    if (!row.id) return `<div class="map-ranking">${heading}</div>`;
    const details = local ? `
      <div><p>${local.description}</p><p>${local.family} · ${local.languages} · ${local.license}</p>
      <p>Publisher score for the original model. The browser runs Q4.</p></div>
      <button type="button" class="btn-secondary" data-use="${local.id}">Select model →</button>` : model ? `
      <div><p>${model.reason}</p><p>${model.tags.join(' · ')} · ${model.license}</p>
      <a href="${model.url}" target="_blank" rel="noreferrer">Model details ↗</a></div>
      <span>External model</span>` : `
      <div><p>The full pipeline locates text, tables and formulas and reconstructs reading order.
      Vision Studio runs the 0.9B recognizer on a single cropped text region.</p>
      <p>${formatBytes(PADDLEOCR_VL_BYTES)} · WebGPU with shader-f16 · Apache 2.0</p>
      <a href="https://huggingface.co/spaces/PaddlePaddle/PaddleOCR-VL-1.8_Online_Demo" target="_blank" rel="noreferrer">External full-page demo ↗</a></div>
      <button type="button" class="btn-secondary" data-open-ocr>Open Vision Studio →</button>`;
    return `<details open class="map-release" data-point="${row.id}">
      <summary class="map-ranking">${heading}</summary><div class="map-details">${details}</div>
    </details>`;
  }).join('');
  return `<section class="map-group">
    <div class="map-caption"><h3>${data.title}</h3>
      <a href="${data.url}" target="_blank" rel="noreferrer">${data.source} · Dec 2026 ↗</a>
    </div>
    <p class="map-guide">${data.guide}</p>${rows}
  </section>`;
}

type Order = 'error' | 'size' | 'params';
let datasetId = 'asr';
function separationMap(): string {
  const size = (key: keyof typeof MUSIC_MODEL_VARIANTS) =>
    Math.round(MUSIC_MODEL_VARIANTS[key].bytes / 1_000_000) + ' MB';
  return `
    <section class="map-group">
      <div class="map-caption"><h3>Vocal remover</h3><a href="https://github.com/facebookresearch/demucs" target="_blank" rel="noreferrer">Demucs guide ↗</a></div>
      <p class="map-guide">Choose a split to open Audio Studio. For the quickest start, use FP16 and one pass. Extra passes repeat the separation and average the results.</p>
      <div class="trial-grid separation-grid">
        <b>Output</b><b>FP16</b><b>FP32</b>
        <button data-separate="vocals">Vocals + music →<small>HTDemucs</small></button><span>${size('fp16')}</span><span>${size('fp32')}</span>
        <button data-separate="stems">4 stems →<small>HTDemucs</small></button><span>${size('fp16')}</span><span>${size('fp32')}</span>
        <button data-separate="stems6">6 stems →<small>HTDemucs 6s</small></button><span>${size('6s-fp16')}</span><span>${size('6s-fp32')}</span>
      </div>
      <p class="map-guide">The first two modes share one download per precision. Both compute vocals, drums, bass and other. Choose 6 stems for guitar and piano. Piano may contain other instruments.</p>
    </section>
    <section class="map-group">
      <div class="map-caption"><h3>Published results</h3><a href="https://arxiv.org/html/2401.13276v1#S4.T2" target="_blank" rel="noreferrer">SCNet paper ↗</a></div>
      <p class="map-guide">MUSDB18-HQ · No extra training songs. Higher SDR means cleaner separation. These research models differ from the downloads above.</p>
      <div class="trial-grid separation-grid">
        <b>Model</b><b>Vocals</b><b>4-stem avg.</b>
        <span>SCNet-large</span><span>10.86 dB</span><span>9.69 dB</span>
        <span>SCNet</span><span>9.89 dB</span><span>9.00 dB</span>
        <span>HT Demucs</span><span>7.93 dB</span><span>7.52 dB</span>
      </div>
      <p class="map-guide">SCNet took 48% of HT Demucs’ CPU time in the authors’ test. Browser speed is unverified.</p>
    </section>
    <section class="map-group">
      <div class="map-caption"><h3>Two-track alternatives</h3><a href="https://github.com/incidentist/web-audio-separation" target="_blank" rel="noreferrer">Browser examples ↗</a></div>
      <p class="map-guide">Research only · UVR KARA 2 (~30 MB) keeps backing vocals for karaoke. Kim Vocal 2 (~67 MB) targets lead and backing vocals together.</p>
    </section>`;
}

let includeExternal = false;
let order: Order = 'error';

// Benchmark scores stay in their original test groups. The catalog supplies
// current download sizes, which can change separately from the reference model.
export function renderModelChart(container: HTMLElement, options: ModelChartOptions): void {
  container.innerHTML = `
    <div class="map-controls">
      <div class="map-datasets" role="group" aria-label="Model type">
        ${MODEL_CHART_DATASETS.map(data => `<button type="button" data-dataset="${data.id}">${data.label}</button>`).join('')}
        <button type="button" data-dataset="agents">Voice agents</button>
        <button type="button" data-dataset="ocr">Document OCR</button>
        <button type="button" data-dataset="music">Vocal remover</button>
        <button type="button" data-dataset="trials">Browser trials</button>
      </div>
      <div class="map-filters">
        <select class="select" aria-label="Filter models" data-scope>
          <option value="app">In this app</option><option value="all">All models</option>
        </select>
        <select class="select" aria-label="Sort models" data-order>
          <option value="error">Lowest error</option><option value="size">Smallest download</option><option value="params">Fewest parameters</option>
        </select>
      </div>
    </div>
    <div class="map-content"></div>`;
  const content = container.querySelector<HTMLElement>('.map-content')!;
  const scope = container.querySelector<HTMLSelectElement>('[data-scope]')!;
  const sort = container.querySelector<HTMLSelectElement>('[data-order]')!;
  scope.value = includeExternal ? 'all' : 'app';
  sort.value = order;
  const buttons = container.querySelectorAll<HTMLButtonElement>('[data-dataset]');
  for (const button of buttons) {
    button.onclick = () => {
      datasetId = button.dataset.dataset!;
      draw();
    };
  }
  scope.onchange = () => { includeExternal = scope.value === 'all'; draw(); };
  sort.onchange = () => { order = sort.value as Order; draw(); };

  function draw() {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.dataset === datasetId));
    const standalone = !MODEL_CHART_DATASETS.some(data => data.id === datasetId);
    container.querySelector<HTMLElement>('.map-filters')!.hidden = standalone;
    if (datasetId === 'music') {
      content.innerHTML = separationMap();
      for (const button of content.querySelectorAll<HTMLButtonElement>('[data-separate]')) {
        button.onclick = () => options.onSeparate(button.dataset.separate!);
      }
      return;
    }
    if (datasetId === 'trials') {
      content.innerHTML = browserTrials();
      for (const button of content.querySelectorAll<HTMLButtonElement>('[data-trial]')) {
        const id = button.dataset.trial!;
        button.onclick = () => {
          if (id === 'kale' || id === 'tiny-voca') options.onSelectVoice(id);
          else if (id === 'nemotron-streaming' || id === 'parakeet-ultra') options.onSelectModel(id);
          else options.onTrial(id);
        };
      }
      return;
    }
    if (datasetId === 'agents' || datasetId === 'ocr') {
      content.innerHTML = releaseComparison(datasetId);
      content.querySelector('[data-open-ocr]')?.addEventListener('click', options.onOpenOcr);
      return;
    }
    const data = MODEL_CHART_DATASETS.find(entry => entry.id === datasetId)!;
    const speech = data.id === 'asr';
    const current = speech ? options.selectedModelId : options.selectedVoiceId;
    const appId = (point: ModelChartPoint) => speech ? point.catalogModelId : voiceIds[point.id];
    const points = data.points.filter(point => includeExternal || appId(point));

    const sizeMax = Math.max(...points.map(point => downloadSize(point) ?? 0));
    const errorMax = Math.max(...data.points.filter(point => point.source === 'leaderboard').map(point => point.score));
    const value = (point: ModelChartPoint) => order === 'size' ? downloadSize(point) ?? Infinity
      : order === 'params' ? point.paramsB : point.score;
    const missing = speech
      ? SUPPORTED_MODELS.filter(model => !points.some(point => appId(point) === model.id)).map(model => model.name)
      : ['Reverb-TTS', 'Kale TTS 1 Tiny'];

    function row(point: ModelChartPoint) {
      const id = appId(point);
      const size = downloadSize(point);
      const publisher = point.source === 'publisher';
      const score = point.score.toFixed(2) + '%';
      const stats = [
        point.languages && `${point.languages} languages`,
        point.license,
        point.rtfx && `Benchmark throughput ${point.rtfx}×`,
        point.utmos && `UTMOS ${point.utmos}`,
      ].filter(Boolean).join(' · ');
      return `<details class="map-row" data-point="${point.id}">
        <summary>
          <span class="map-name">${point.name}${id === current ? '<small>Selected</small>' : ''}</span>
          ${publisher ? `<span class="map-metric">${score}</span>` : metric(score, point.score / errorMax)}
          ${size ? metric(formatBytes(size), size / sizeMax) : '<span class="map-metric">N/A</span>'}
          <span class="map-params">${parameters(point)}</span>
        </summary>
        <div class="map-details">
          <div>
            <p>${point.note ?? ''}</p>
            <p>${parameters(point)} parameters · ${stats}</p>
            ${point.url ? `<a href="${point.url}" target="_blank" rel="noreferrer">Model card ↗</a>` : ''}
          </div>
          ${id ? `<button type="button" class="btn-secondary" data-use="${id}"><span>${speech ? 'Select model' : 'Text to speech'}</span> →</button>` : '<span>External model</span>'}
        </div>
      </details>`;
    }

    function group(publisher: boolean) {
      const rows = points.filter(point => {
        if (speech && includeExternal && RELEASE_BENCHMARKS.asr.rows.some(row => row.id && row.id === appId(point))) {
          return false;
        }
        return (point.source === 'publisher') === publisher;
      });
      if (!rows.length) return '';
      if (!publisher || order !== 'error') rows.sort((a, b) => value(a) - value(b));
      return `<section class="map-group">
        <div class="map-caption">
          <h3>${publisher ? 'Publisher results' : speech ? 'English word error rate' : 'English speech error rate'}</h3>
          ${publisher ? '<p>Different test sets. Scores cannot be ranked together.</p>' :
            `<a href="${data.sourceUrl}" target="_blank" rel="noreferrer">${data.sourceLabel} · Nov 2026 ↗</a>`}
        </div>
        ${publisher ? '' : '<p class="map-guide">Lower is better. Expand a row for details and model selection.</p>'}
        <div class="map-columns"><span>Model</span><span>Error rate</span><span>Download size</span><span>Parameters</span></div>
        ${rows.map(row).join('')}
      </section>`;
    }

    const comparison = !speech ? '' : includeExternal ? releaseComparison('asr')
      : '<button class="map-compare" type="button">Cohere Transcribe 2.0 &amp; Nano · Show all models →</button>';
    content.innerHTML = comparison + group(false) + group(true) +
      `<details class="map-missing"><summary><span>Without a benchmark score</span> (${missing.length})</summary><p>${missing.join(', ')}</p></details>`;
    content.querySelector('.map-compare')?.addEventListener('click', () => {
      scope.value = 'all';
      includeExternal = true;
      draw();
      content.querySelector<HTMLElement>('.map-release summary')?.focus();
    });
    for (const button of content.querySelectorAll<HTMLButtonElement>('[data-use]')) {
      button.onclick = () => (speech ? options.onSelectModel : options.onSelectVoice)(button.dataset.use!);
    }
  }
  draw();
}
