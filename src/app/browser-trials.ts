import { compareRelease, releaseLabel } from './model-releases.ts';

// Browser measurements. Keep speed, noise suppression, layout and WER in separate groups.
export function browserTrials(order = '') {
  function group(rows: [string, string][]) {
    if (order) rows.sort(([a], [b]) => compareRelease(a, b, order === 'new'));
    return rows.map(([id, row]) => row.replace('</button>', '<small>' + releaseLabel(id) + '</small></button>')).join('');
  }
  return `
    <section class="map-group">
      <div class="map-caption"><h3>Transcription · WebGPU</h3><a target="_blank" rel="noreferrer" href="https://huggingface.co/datasets/google/fleurs">FLEURS ↗</a></div>
      <p class="map-guide">12 English and 12 Brazilian Portuguese clips in Edge. Mean word error per language and total decode time for 227 seconds of speech.</p>
      <div class="trial-grid trial-languages">
        <b>Model</b><b>EN</b><b>PT-BR</b><b>Decode</b>
        ${group([
          ['cohere-transcribe-2', '<button data-trial="cohere-transcribe-2">Cohere 2 Q4F16 →</button><span>2.07%</span><span>2.77%</span><span>122.7 s</span>'],
          ['cohere-transcribe-2-nano', '<button data-trial="cohere-transcribe-2-nano">Nano Q4 →</button><span>3.20%</span><span>4.21%</span><span>65.9 s</span>'],
          ['parakeet-ultra', '<button data-trial="parakeet-ultra">Parakeet Ultra →</button><span>4.03%</span><span>4.97%</span><span>3.9 s</span>'],
        ])}
      </div>
    </section>
    <section class="map-group">
      <div class="map-caption"><h3>Transcription · CPU</h3><a target="_blank" rel="noreferrer" href="https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4">Nemotron model ↗</a></div>
      <p class="map-guide">Three English clips in Edge, including JFK. Lower word error and decode time are better. Downloads excluded.</p>
      <div class="trial-grid">
        <b>Model</b><b>Mean error</b><b>Decode</b>
        ${group([
          ['parakeet-ultra', '<button data-trial="parakeet-ultra">Parakeet Ultra →</button><span>3.17%</span><span>4.3 s</span>'],
          ['nemotron-streaming', '<button data-trial="nemotron-streaming">Nemotron 3.5 →</button><span>7.62%</span><span>29.0 s</span>'],
          ['whistle', '<button data-trial="whistle">Whistle →</button><span>9.84%</span><span>2.9 s</span>'],
          ['omnilingual-300m', '<button data-trial="omnilingual-300m" data-variant="int8">Omnilingual INT8 →</button><span>29.13%</span><span>9.8 s</span>'],
          ['peel-listen-1', '<button data-trial="peel-listen-1">Peel Listen 1 →</button><span>4.76%</span><span>0.6 s</span>'],
        ])}
      </div>
    </section>
    <section class="map-group">
      <div class="map-caption"><h3>Speech generation · CPU</h3><a target="_blank" rel="noreferrer" href="https://huggingface.co/KaleComputer/kale-tts-1-tiny">Kale model ↗</a></div>
      <p class="map-guide">One English sentence. Average of two warm runs, excluding loading. Speed only, voice quality was not rated.</p>
      <div class="trial-grid">
        <b>Model</b><b>Generated</b><b>Time</b>
        ${group([
          ['tiny-voca', '<button data-trial="tiny-voca">tiny-voca →</button><span>3.49 s</span><span>58 ms</span>'],
          ['kale', '<button data-trial="kale">Kale TTS 1 Tiny →</button><span>3.10 s</span><span>103 ms</span>'],
        ])}
      </div>
    </section>
    <section class="map-group">
      <div class="map-caption"><h3>Speech repair</h3><a target="_blank" rel="noreferrer" href="https://huggingface.co/inworld/voice-isolator-v1.5">Voice Isolator v1.5 ↗</a></div>
      <p class="map-guide">Four seconds of speech with synthetic noise at 10 dB. Higher output signal-to-noise ratio is better. Full strength, cached weights. The first two run on CPU (WASM); Voice Isolator v1.5 runs on WebGPU and downloads 256 MB of speech weights on first use.</p>
      <div class="trial-grid">
        <b>Model</b><b>Output SNR</b><b>Time</b>
        ${group([
          ['dpdf', '<button data-trial="dpdf">DPDFNet2 →</button><span>20.6 dB</span><span>1.77 s</span>'],
          ['isolator', '<button data-trial="isolator">Voice Isolator v1.5 →</button><span>22.0 dB</span><span>0.82 s</span>'],
          ['deepfilter', '<button data-trial="deepfilter">DeepFilterNet3 →</button><span>13.4 dB</span><span>1.43 s</span>'],
        ])}
      </div>
    </section>
    <section class="map-group">
      <div class="map-caption"><h3>Page analysis · CPU</h3><a target="_blank" rel="noreferrer" href="https://huggingface.co/PaddlePaddle/PP-DocLayoutV4_onnx">Layout model ↗</a></div>
      <p class="map-guide">One 800 × 800 test page. OCR read 17 lines. Layout detected a heading and merged the two columns across eight rows. Different tasks, no shared accuracy rank.</p>
      <div class="trial-grid">
        <b>Model</b><b>Output</b><b>Warm run</b>
        ${group([
          ['ocr', '<button data-trial="ocr">PP-OCRv6 Tiny →</button><span>17 lines</span><span>0.30 s</span>'],
          ['page-layout', '<button data-trial="page-layout">PP-DocLayoutV4 →</button><span>9 regions</span><span>1.18 s</span>'],
        ])}
      </div>
    </section>`;
}
