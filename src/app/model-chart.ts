import { voiceBenchmark, voiceIds } from '../tts/tts-benchmarks.ts';
import { compareRelease, releaseDate, releaseLabel } from './model-releases.ts';
import { compareMeasuredModels, benchmarks, type BenchmarkLanguage, type Measure } from '../asr/asr-benchmarks.ts';
import { browserTrials } from './browser-trials.ts';
import { visionChart } from './vision-chart.ts';
import { separationTrials } from '../audio/separation-trials.ts';
import { MUSIC_MODEL_VARIANTS, type SpectralModel } from '../audio/music-model.ts';
import { RELEASE_BENCHMARKS, MODEL_CHART_DATASETS, type ModelChartPoint } from './model-chart-data.ts';
import { PADDLEOCR_VL_BYTES, paddlePrecision, convertPaddle } from '../ocr/paddleocr-vl-storage.ts';
import { getVariant, RESEARCH_MODELS, SUPPORTED_MODELS } from '../asr/catalog.ts';
import { formatBytes } from './transfer.ts';

interface ModelChartOptions {
  selectedModelId: string;
  selectedVoiceId: string;
  onOpenOcr(): void;
  onSeparate(mode: string, engine?: 'demucs' | SpectralModel): void;
  onTrial(id: string): void;
  onSelectModel(id: string, variant?: string, language?: string): void;
  onSelectVoice(id: string, language?: string): void;
}

function downloadSize(point: ModelChartPoint): number | undefined {
  const model = SUPPORTED_MODELS.find(entry => entry.id === point.catalogModelId);
  if (model) return getVariant(model, point.variant ?? model.defaultVariant).approxBytes;
  return point.downloadMB === undefined ? undefined : point.downloadMB * 1_000_000;
}

function parameters(point: ModelChartPoint): string {
  return point.paramsB < 1 ? Number((point.paramsB * 1000).toFixed(1)) + 'M' : point.paramsB + 'B';
}

function metric(value: string, fraction: number, detail?: string): string {
  const label = detail ? `<span class="bench-value">${value}<small>${detail}</small></span>` : value;
  return `<span class="map-metric"><span class="map-track" aria-hidden="true"><i style="width:${fraction * 100}%"></i></span>${label}</span>`;
}

function releaseComparison(key: keyof typeof RELEASE_BENCHMARKS): string {
  const data = RELEASE_BENCHMARKS[key];
  const items = [...data.rows];
  const idFor = (row: typeof items[number]) => row.id ?? row.releaseId!;
  const byDate = key === 'asr' ? order === 'release' : extraOrder !== '';
  if (byDate) items.sort((a, b) => compareRelease(idFor(a), idFor(b), key === 'asr' ? descending : extraOrder === 'new'));
  const rows = items.map(row => {
    const model = RESEARCH_MODELS.find(entry => entry.id === row.id);
    const local = SUPPORTED_MODELS.find(entry => entry.id === row.id);
    if (row.id && row.id !== 'ocr-vl' && !model && !local) throw new Error('Missing research model: ' + row.id);
    const heading = `<span>#${row.rank}</span><strong>${row.name} ${releaseLabel(idFor(row))}</strong><b>${row.score}</b>`;
    if (!row.id) return `<div class="map-ranking">${heading}</div>`;
    const details = local ? `
      <div><p>${local.description}</p><p>${local.family} · ${local.languages} · ${local.license}</p>
      <p>Publisher score for the original model. The browser runs ${local.defaultVariant.toUpperCase()}.</p></div>
      <button type="button" class="btn-secondary" data-use="${local.id}">Select model →</button>` : model ? `
      <div><p>${model.reason}</p><p>${model.tags.join(' · ')} · ${model.license}</p>
      <a href="${model.url}" target="_blank" rel="noreferrer">Model details ↗</a></div>
      <span>External model</span>` : `
      <div><p>The full pipeline locates text, tables and formulas and reconstructs reading order.
      Vision Studio runs the 0.9B recognizer on a single cropped text region.</p>
      <p>${paddlePrecision.toUpperCase()} · ${formatBytes(PADDLEOCR_VL_BYTES)} cached${convertPaddle ? ' · 1.82 GB first download' : ''} · WebGPU with shader-f16 · Apache 2.0</p>
      <p>Q8 matched FP16 on 22 of 22 real crops after normalizing whitespace. One receipt had extra spaces.</p>
      <p>Character error rate · English 0.17% · Brazilian Portuguese 2.31% · 49 of 51 numeric tokens recovered by both.</p>
      <p>Warm median · Q8 1.33 s · FP16 1.49 s · Edge, RTX 3060 Ti. Invoices, scans and photos at 784 × 224.</p>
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

let speechScope = 'benchmark';
let voiceScope = 'benchmark';
let extraOrder = '';
let benchmarkLanguage: BenchmarkLanguage = 'en';
let hardware = 'all';
let datasetId = 'asr';
function separationMap(): string {
  const published = [
    ['subroformer', 'SubRoFormer-S', '11.72', '10.29'],
    ['subroformer', 'SubRoFormer-B', '12.10', '10.19'],
    ['scnet', 'SCNet-large', '10.86', '9.69'],
    ['scnet', 'SCNet', '9.89', '9.00'],
    ['fp16', 'HT Demucs', '7.93', '7.52'],
  ];
  if (extraOrder) published.sort(([a], [b]) => compareRelease(a, b, extraOrder === 'new'));
  const size = (key: keyof typeof MUSIC_MODEL_VARIANTS) =>
    Math.round(MUSIC_MODEL_VARIANTS[key].bytes / 1_000_000) + ' MB';
  return `
    ${separationTrials(extraOrder)}
    <section class="map-group">
      <div class="map-caption"><h3>HTDemucs</h3><a href="https://github.com/facebookresearch/demucs" target="_blank" rel="noreferrer">Demucs guide ↗</a></div>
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
      <div class="map-caption"><h3>Published results</h3><a href="https://arxiv.org/pdf/2611.08130#page=9" target="_blank" rel="noreferrer">SubRoFormer · Table II ↗</a></div>
      <p class="map-guide">MUSDB18-HQ · One model per mix · No extra training songs. Higher SDR is better. These are published scores, separate from the browser tests above.</p>
      <div class="trial-grid separation-grid">
        <b>Model</b><b>Vocals</b><b>4-stem avg.</b>
        ${published.map(([id, name, vocals, average]) =>
          `<span>${name} ${releaseLabel(id)}</span><span>${vocals} dB</span><span>${average} dB</span>`).join('')}
      </div>
      <p class="map-guide">Stem Splitter runs SCNet Small and two <a href="https://github.com/ArchiMickey/SubRoformer" target="_blank" rel="noreferrer">SubRoFormer Base checkpoints ↗</a> trained with 500 extra songs. Their browser results are above.</p>
    </section>`;
}

let includeExternal = false;
type SortKey = Measure | 'mos';
let order: SortKey = 'error';
let descending = false;

// Benchmark scores stay in their original test groups. The catalog supplies
// current download sizes, which can change separately from the reference model.
export function renderModelChart(container: HTMLElement, options: ModelChartOptions): void {
  container.innerHTML = `
    <div class="map-controls">
      <div class="map-datasets" role="group" aria-label="Model type">
        ${MODEL_CHART_DATASETS.map(data => `<button type="button" data-dataset="${data.id}">${data.label}</button>`).join('')}
        <button type="button" data-dataset="agents">Voice agents</button>
        <button type="button" data-dataset="ocr">Document OCR</button>
        <button type="button" data-dataset="vision">Vision models</button>
        <button type="button" data-dataset="music">Stem Splitter</button>
        <button type="button" data-dataset="trials">Browser trials</button>
      </div>
      <div class="map-filters">
        <select class="select" aria-label="Filter models" data-scope>
          <option value="benchmark">Browser benchmark</option>
          <option value="reference">Reference scores</option>
          <option value="specs">Model specifications</option>
          <option value="research">Research models</option>
          <option value="app">In this app</option><option value="all">All models</option>
        </select>
        <select class="select" aria-label="Sort models" data-order>
          <option value="mos-desc">UTMOS ↓</option><option value="mos">UTMOS ↑</option>
          <option value="error">Lowest error</option><option value="error-desc">Highest error</option>
          <option value="speed-desc">Fastest first</option><option value="speed">Slowest first</option>
          <option value="size">Smallest download</option><option value="size-desc">Largest download</option>
          <option value="release-desc">Newest first</option><option value="release">Oldest first</option>
          <option value="params">Fewest parameters</option><option value="params-desc">Most parameters</option>
        </select>
      </div>
      <select class="select map-extra-order" aria-label="Sort models" data-extra-order hidden>
        <option value="">Default order</option><option value="new">Newest first</option><option value="old">Oldest first</option>
      </select>
    </div>
    <div class="map-content"></div>`;
  const content = container.querySelector<HTMLElement>('.map-content')!;
  const scope = container.querySelector<HTMLSelectElement>('[data-scope]')!;
  const sort = container.querySelector<HTMLSelectElement>('[data-order]')!;
  const extra = container.querySelector<HTMLSelectElement>('[data-extra-order]')!;
  extra.value = extraOrder;
  extra.onchange = () => {
    extraOrder = extra.value;
    draw();
  };
  const sortValue = () => order + (descending ? '-desc' : '');
  sort.value = sortValue();
  const buttons = container.querySelectorAll<HTMLButtonElement>('[data-dataset]');
  for (const button of buttons) {
    button.onclick = () => {
      datasetId = button.dataset.dataset!;
      if (datasetId === 'tts' && voiceScope === 'benchmark') {
        order = 'mos';
        descending = true;
      }
      draw();
    };
  }
  scope.onchange = () => {
    if (datasetId === 'asr') {
      speechScope = scope.value;
    } else voiceScope = scope.value;
    includeExternal = scope.value === 'all';
    draw();
  };
  sort.onchange = () => {
    order = sort.value.split('-')[0] as SortKey;
    descending = sort.value.endsWith('-desc');
    draw();
  };

  function draw() {
    content.querySelector('audio')?.pause();
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.dataset === datasetId));
    const standalone = !MODEL_CHART_DATASETS.some(data => data.id === datasetId);
    container.querySelector<HTMLElement>('.map-filters')!.hidden = standalone;
    const showSpecs = datasetId === 'asr' && speechScope === 'specs';
    const research = datasetId === 'asr' && speechScope === 'research';
    document.getElementById('map-specifications')!.hidden = !showSpecs;
    extra.hidden = (!standalone && !research) || datasetId === 'ocr' || datasetId === 'vision';
    sort.hidden = showSpecs || research;
    if (datasetId === 'music') {
      content.innerHTML = separationMap();
      for (const button of content.querySelectorAll<HTMLButtonElement>('[data-separate], [data-trial-engine]')) {
        button.onclick = () => options.onSeparate(button.dataset.separate ?? 'vocals', button.dataset.trialEngine as SpectralModel | 'demucs' | undefined);
      }
      return;
    }
    if (datasetId === 'trials') {
      content.innerHTML = browserTrials(extraOrder);
      for (const button of content.querySelectorAll<HTMLButtonElement>('[data-trial]')) {
        const id = button.dataset.trial!;
        button.onclick = () => {
          if (id === 'kale' || id === 'tiny-voca') options.onSelectVoice(id);
          else if (SUPPORTED_MODELS.some(model => model.id === id)) options.onSelectModel(id, button.dataset.variant);
          else options.onTrial(id);
        };
      }
      return;
    }
    if (datasetId === 'vision') {
      content.innerHTML = visionChart();
      return;
    }
    if (datasetId === 'agents' || datasetId === 'ocr') {
      content.innerHTML = releaseComparison(datasetId);
      content.querySelector('[data-open-ocr]')?.addEventListener('click', options.onOpenOcr);
      return;
    }
    const data = MODEL_CHART_DATASETS.find(entry => entry.id === datasetId)!;
    const speech = data.id === 'asr';
    const measured = (speech ? speechScope : voiceScope) === 'benchmark';
    for (const option of scope.options) {
      option.hidden = option.value === 'app' ? speech : !speech && !['all', 'benchmark'].includes(option.value);
      option.disabled = option.hidden;
    }
    if (research) {
      scope.value = 'research';
      content.innerHTML = '<div class="mt-3 grid gap-2 sm:grid-cols-2">' + researchModels() + '</div>';
      return;
    }
    if (showSpecs) {
      scope.value = 'specs';
      content.replaceChildren();
      return;
    }
    scope.value = measured ? 'benchmark' : includeExternal ? 'all' : speech ? 'reference' : 'app';
    for (const option of sort.options) {
      option.hidden = (!measured && option.value.startsWith('speed')) ||
        ((!measured || speech) && option.value.startsWith('mos'));
      option.disabled = option.hidden;
    }
    if ((!measured && order === 'speed') || (order === 'mos' && (speech || !measured))) { order = 'error'; descending = false; }
    sort.value = sortValue();
    const current = speech ? options.selectedModelId : options.selectedVoiceId;
    const appId = (point: ModelChartPoint) => speech ? point.catalogModelId : voiceIds[point.id];
    const points = data.points.filter(point => includeExternal || appId(point));

    const sizeMax = Math.max(...points.map(point => downloadSize(point) ?? 0));
    const expanded = new Set(Array.from(content.querySelectorAll<HTMLDetailsElement>('.map-row[open]'), el => el.dataset.point));
    const releaseId = (point: ModelChartPoint) => point.catalogModelId ?? point.id;
    const value = (point: ModelChartPoint) => order === 'release' ? Date.parse(releaseDate(releaseId(point)))
      : order === 'size' ? downloadSize(point)
      : order === 'params' ? point.paramsB : point.score;

    function row(point: ModelChartPoint, errorMax: number) {
      const id = appId(point);
      const size = downloadSize(point);
      const publisher = point.source === 'publisher' || point.source === 'clarity';
      const score = (point.source === 'clarity' ? '≈' : '') + point.score.toFixed(2) + '%';
      const stats = [
        point.languages && `${point.languages} languages`,
        point.license,
        point.rtfx && `Benchmark throughput ${point.rtfx}×`,
        point.utmos && `UTMOS ${point.utmos}`,
      ].filter(Boolean).join(' · ');
      return `<details class="map-row" data-point="${point.id}"${expanded.has(point.id) ? ' open' : ''}>
        <summary>
          <span class="map-name"><span>${point.name}${id === current ? '<small>Selected</small>' : ''}${releaseLabel(releaseId(point))}
            ${point.evaluation ? `<span class="bench-engine">${point.evaluation}</span>` : ''}</span></span>
          ${publisher ? `<span class="map-metric">${score}</span>` : metric(score, point.score / errorMax)}
          ${size ? metric(formatBytes(size), size / sizeMax) : '<span class="map-metric">N/A</span>'}
          <span class="map-params">${parameters(point)}</span>
          <span class="map-date">${releaseLabel(releaseId(point))}</span>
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

    function column(key: SortKey, title: string) {
      const active = key === order;
      const direction = active ? (descending ? 'descending' : 'ascending') : 'none';
      const icon = !active ? 'M8 20V4m-5 5 5-5 5 5m3-5v16m-5-5 5 5 5-5'
        : descending ? 'M12 4v16m-7-7 7 7 7-7' : 'M12 20V4m-7 7 7-7 7 7';
      return `<button type="button" data-sort="${key}" data-direction="${direction}">
        <span>${title}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icon}"/></svg>
        ${active ? '<span class="sr-only">' + direction + '</span>' : ''}
      </button>`;
    }

    function benchmarkTable() {
      const asr = benchmarks[benchmarkLanguage];
      const voices = voiceBenchmark(benchmarkLanguage, order, descending);
      const suite = speech ? asr : voices;
      const measuredModels = suite.models;
      const rows = speech ? compareMeasuredModels(benchmarkLanguage, order === 'mos' ? 'error' : order, descending, hardware) : voices.models;
      const maxError = Math.max(...measuredModels.map(row => row.error), 1);
      const maxSpeed = Math.max(...measuredModels.map(row => row.speed));
      const helpOpen = content.querySelector('.bench-method[open]') ? ' open' : '';
      return `<section class="map-group map-benchmark${speech ? '' : ' voice-benchmark'}" data-source="benchmark">
        <div class="map-caption">
          <div class="bench-corpus">
            <select class="select" aria-label="Benchmark language" data-benchmark-language>
              <option value="en">English</option>
              <option value="pt-BR">Brazilian Portuguese</option>
            </select>
            <h3>${suite.clips} <span>clips</span> · ${speech ? asr.seconds.toFixed(2) + ' s · ' : ''}${suite.words} <span>words</span></h3>
          </div>
          ${speech ? `<div class="bench-devices" role="group" aria-label="Compute">
            ${['all', 'wasm', 'webgpu'].map(device => `<button type="button" data-backend="${device}" aria-pressed="${hardware === device}">${device === 'all' ? 'All' : device === 'wasm' ? 'CPU' : 'WebGPU'}</button>`).join('')}
          </div>` : '<audio preload="none" data-voice-sample></audio>'}
        </div>
        ${speech ? '<p class="map-guide">Lower error is better. Speed is measured against real time.</p>' :
          `<p class="map-guide">UTMOS estimates naturalness out of five. Lower word error is better. Listen to compare.</p>
          <p class="voice-prompt" data-no-i18n lang="${benchmarkLanguage}">“${voices.text}”</p>`}
        <details class="bench-method"${helpOpen}><summary>How we tested</summary>
          <p>${suite.browser} · ${asr.cpu} · ${asr.gpu}</p>
          ${speech ? `
          <p>${benchmarkLanguage === 'pt-BR' ? 'Same Brazilian Portuguese FLEURS clips in the same order. PT means Portuguese was selected. Auto means the model chose the language. One warm-up, then one timed pass per clip. Downloads and model loading excluded.' : 'Same English FLEURS recordings in the same order, with automatic language detection where available. One warm-up, then one pass per clip. Downloads and model loading excluded.'}</p>
          <p>Word error rate counts substitutions, insertions and deletions across all reference words. Case and punctuation are ignored. A speed of 2× means a minute of audio takes 30 seconds.</p>
          <a href="https://huggingface.co/datasets/google/fleurs" target="_blank" rel="noreferrer">FLEURS ↗</a>` :
            `<p>Same texts, default voices and normal speed. Reverb used a separate Supertonic F1 recording. Three engines support Portuguese here.</p>
            <p>Parakeet Ultra transcribed each WAV. Errors can come from either model. Speed is audio duration divided by generation time after warm-up.</p>
            <a href="https://huggingface.co/OpenVoiceOS-Model-Exports/utmos-onnx" target="_blank" rel="noreferrer">UTMOS22 strong ↗</a>
            <p data-no-i18n>Voice by Underdog Woof · NC · Reverb-TTS · CC BY-NC 4.0</p>
            <a href="/pokka-1.2.0/NOTICE" target="_blank" rel="noreferrer">Pokka · Kyutai 3973 · Google FLEURS-R 1516 · CC BY 4.0 ↗</a>`}
        </details>
        <div class="map-columns"><span>Model</span>${speech ? '' : column('mos', 'UTMOS')}${column('error', 'Error rate')}${column('speed', 'Speed')}${column('size', 'Download size')}${column('params', 'Parameters')}${column('release', 'Released')}</div>
        ${rows.map(run => `<details class="map-row" data-point="${run.point.id}"${expanded.has(run.point.id) ? ' open' : ''}>
          <summary>
            <span class="map-name">${'voice' in run ? `<button type="button" class="voice-play" aria-pressed="false" data-sample="${run.id}-${benchmarkLanguage}">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4v16l13-8z"/><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>
              <span class="sr-only"><span>Play sample</span> ${run.name}</span></button>` : ''}<span>${run.name}${run.id === current ? ' <small>Selected</small>' : ''}
              ${releaseLabel('voice' in run ? run.point.id : run.id)}<span class="bench-engine" data-no-i18n>${'voice' in run ? run.voice : `${run.backend === 'wasm' ? 'CPU' : 'WebGPU'}${run.format ? ' · ' + run.format : ''}${benchmarkLanguage === 'pt-BR' ? run.language ? ' · PT' : ' · Auto' : ''}`}</span>
            </span></span>
            ${'mos' in run ? metric(run.mos.toFixed(2), run.mos / 5) : ''}
            ${metric(run.error.toFixed(2) + '%', run.error / maxError, run.errors + ' / ' + suite.words)}
            ${metric(run.speed.toFixed(2) + '×', run.speed / maxSpeed, run.seconds.toFixed(2) + ' s')}
            <span class="bench-size">${formatBytes(run.size)}</span>
            <span class="map-params">${parameters(run.point)}</span>
            <span class="map-date">${releaseLabel('voice' in run ? run.point.id : run.id)}</span>
          </summary>
          <div class="map-details">
            <div>
              <p><strong>${run.errors} <span>word errors</span></strong> · ${run.seconds.toFixed(2)} ${'voice' in run ? 's → ' + run.duration.toFixed(2) + ' s' : '<span>s decode</span>'}</p>
              ${'cpuSeconds' in run && run.cpuSeconds ? `<p data-no-i18n>CPU · ${run.cpuSeconds.toFixed(2)} s · ${(run.duration / run.cpuSeconds).toFixed(2)}×</p>` : ''}
              <p>${formatBytes(run.size)} · ${parameters(run.point)} parameters · ${run.point.license ?? ''}</p>
            </div>
            <button type="button" class="btn-secondary" data-use="${run.id}" data-variant="${'variant' in run ? run.variant : ''}" data-language="${run.language ?? ''}"><span>Select model</span> →</button>
          </div>
        </details>`).join('')}
      </section>`;
    }

    function group(source: ModelChartPoint['source'], heading: string, guide: string, url?: string, label?: string) {
      const rows = points.filter(point => point.source === source);
      if (!rows.length) return '';
      const errorMax = Math.max(1, ...rows.map(point => point.score));
      rows.sort((a, b) => {
        const left = value(a), right = value(b);
        if (left === undefined) return right === undefined ? 0 : 1;
        if (right === undefined) return -1;
        return descending ? right - left : left - right;
      });
      return `<section class="map-group" data-source="${source}">
        <div class="map-caption"><h3>${heading}</h3>
          ${url ? `<a href="${url}" target="_blank" rel="noreferrer">${label} ↗</a>` : ''}
        </div>
        <p class="map-guide">${guide}</p>
        <div class="map-columns"><span>Model</span>${column('error', source === 'clarity' ? 'Unclear words' : 'Error rate')}${column('size', 'Download size')}${column('params', 'Parameters')}${column('release', 'Released')}</div>
        ${rows.map(point => row(point, errorMax)).join('')}
      </section>`;
    }

    const comparison = !speech ? '' : includeExternal ? releaseComparison('asr')
      : '<button class="map-compare" type="button">Cohere Transcribe 2.0 &amp; Nano · Show all models →</button>';
    content.innerHTML = measured ? benchmarkTable() : comparison +
      group('leaderboard', speech ? 'English word error rate' : 'English speech error rate',
        'Lower is better. Expand a row for details and model selection.', data.sourceUrl, data.sourceLabel + ' · Dec 2026') +
      group('whisper', 'Whisper · LibriSpeech test-clean', 'English word error rate with beam search. Original models.',
        'https://cdn.openai.com/papers/whisper.pdf#page=22', 'OpenAI · Table 9') +
      group('browser', 'Browser trials · English', 'Mean word error on three short clips in Edge on CPU. Small sample. Sizes reflect the tested variants.') +
      group('publisher', 'Publisher results', 'Different test sets. Scores cannot be ranked together.') +
      group('clarity', 'Speech clarity', 'Share of words flagged as unclear by forced alignment. This is a different metric from word error rate.') +
      group('archive', 'Earlier leaderboard results', 'November evaluation. Compare within this group only.', data.sourceUrl, data.sourceLabel + ' · Nov 2026');
    const player = content.querySelector<HTMLAudioElement>('audio[data-voice-sample]');
    if (player) {
      let active: HTMLButtonElement | undefined;
      const reset = () => active?.setAttribute('aria-pressed', 'false');
      player.onpause = reset;
      player.onended = reset;
      player.onplaying = () => active?.setAttribute('aria-pressed', 'true');
      for (const button of content.querySelectorAll<HTMLButtonElement>('[data-sample]')) {
        button.onclick = event => {
          event.preventDefault();
          if (active === button && !player.paused) return player.pause();
          reset();
          active = button;
          player.src = import.meta.env.BASE_URL + 'voice-samples/' + button.dataset.sample + '.mp3';
          void player.play().catch(() => {
            if (active === button && player.error) player.controls = true;
          });
        };
      }
    }
    const language = content.querySelector<HTMLSelectElement>('[data-benchmark-language]');
    if (language) {
      language.value = benchmarkLanguage;
      language.onchange = () => {
        benchmarkLanguage = language.value === 'pt-BR' ? 'pt-BR' : 'en';
        draw();
        content.querySelector<HTMLSelectElement>('[data-benchmark-language]')?.focus({ preventScroll: true });
      };
    }
    for (const button of content.querySelectorAll<HTMLButtonElement>('.bench-devices button')) {
      button.onclick = () => {
        hardware = button.dataset.backend!;
        draw();
        content.querySelector<HTMLButtonElement>('.bench-devices [aria-pressed="true"]')?.focus({ preventScroll: true });
      };
    }
    for (const button of content.querySelectorAll<HTMLButtonElement>('[data-sort]')) {
      button.onclick = () => {
        const key = button.dataset.sort as SortKey;
        const source = button.closest<HTMLElement>('[data-source]')!.dataset.source;
        descending = key === order ? !descending : key === 'mos' || key === 'speed' || key === 'release';
        order = key;
        sort.value = sortValue();
        draw();
        content.querySelector<HTMLButtonElement>(`[data-source="${source}"] [data-sort="${key}"]`)?.focus({ preventScroll: true });
      };
    }
    content.querySelector('.map-compare')?.addEventListener('click', () => {
      scope.value = 'all';
      includeExternal = true;
      draw();
      content.querySelector<HTMLElement>('.map-release summary')?.focus();
    });
    for (const button of content.querySelectorAll<HTMLButtonElement>('[data-use]')) {
      button.onclick = () => {
        const id = button.dataset.use!;
        if (speech) options.onSelectModel(id, button.dataset.variant ?? points.find(point => point.catalogModelId === id)?.variant, button.dataset.language);
        else options.onSelectVoice(id, button.dataset.language);
      };
    }
  }
  draw();
}

function researchModels() {
  const rows = RESEARCH_MODELS.filter(model => model.status !== 'wrong-task');
  if (extraOrder) rows.sort((a, b) => compareRelease(a.id, b.id, extraOrder === 'new'));
  return rows.map((model) => {
    return `
      <div class="rounded-xl border border-white/5 bg-white/[0.03] p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="text-xs font-medium text-white">${model.name}</p>
          <span class="badge badge-muted">${releaseLabel(model.id)}</span>
        </div>
        <p class="mt-1.5 text-[10px] leading-relaxed text-slate-400">${model.reason}</p>
        <div class="mt-2 flex flex-wrap gap-1">
          ${model.tags.map((tag) => `<span class="rounded-md bg-white/5 px-1.5 py-0.5 text-[9px] text-slate-400">${tag}</span>`).join('')}
        </div>
        <div class="mt-2 flex flex-wrap items-center gap-2 text-[9px] text-slate-400">
          ${model.size ? `<span>${model.size}</span>` : ''}
          ${model.license ? `<span>· ${model.license}</span>` : ''}
        </div>
        <a class="mt-2 inline-block text-[10px] font-medium text-indigo-300 underline decoration-indigo-300/30 underline-offset-2 transition hover:text-indigo-300" href="${model.url}" target="_blank" rel="noreferrer">
          Model details ↗
        </a>
      </div>
    `;
  }).join('');
}
