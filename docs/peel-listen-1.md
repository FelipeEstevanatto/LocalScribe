# Peel Listen 1

[Peel Listen 1](https://huggingface.co/BananaPeelLabs/peel-listen-1) is a 65M-parameter English Zipformer2 transducer. BananaPeelLabs trained it from SpeedASR-v1-65M for a local voice assistant and published it in [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) format under Apache 2.0. LocalScribe runs the 8-bit and 4-bit ONNX builds entirely in the browser on CPU/WASM. No audio leaves the tab.

The model card reports 93.5% average accuracy (6.49% WER) for the 8-bit build over seven public English sets and 93.2% (6.83% WER) for the 4-bit build. Those are publisher self-reported results. This page records our integration, checks, and independent browser benchmarks.

## Model study

- **Architecture:** Zipformer2 encoder, 65M parameters, 500-token BPE vocabulary. Input is 16 kHz mono audio converted to 80-bin Kaldi fbank features. The encoder subsamples by 4, so each output step is 40 ms.
- **Graphs:**
  - `encoder.int8.onnx`: `[1, T, 80]` features and `x_lens` produce `[1, T/4, 512]`.
  - `decoder.int8.onnx`: stateless 3-token context input `y [N, 3]` produces `[N, 512]`. Token 0 is blank; token 7 is unknown.
  - `joiner.int8.onnx`: encoder and decoder vectors produce 500 logits.
- **Variants:** `46mb` is the 4-bit build (45,976,185 bytes including config and tokens, using `MatMulNBits`). `71mb` is the 8-bit build (70,735,186 bytes, using `DynamicQuantizeMatMul`). We make `71mb` the default because it was both more accurate and notably faster in WASM in our runs.
- **Decoding:** sherpa-onnx modified beam search with `max_active_paths=4`, log-sum-exp merging for identical paths, and length-normalized final selection. The decoder is stateless, so the browser caches decoder vectors by the last three tokens.
- **Text:** the model emits `<cap>`, `<upp>`, `<.>`, `<,>`, and `<?>` markers instead of normal punctuation, and writes numbers as spoken words. The browser ports the publisher's `peel_listen.py` cleanup and number conversion; the publisher sample output is `How many liters are there in 53 tablespoons?` and `And what a coat sir. Set alarm for 7 am.`
- **Limits:** English only, no translation or language detection. The encoder is limited to 30 seconds per pass; the publisher splits longer audio at the quietest point between 15 and 25 seconds, pads pieces shorter than one second, and this implementation follows the same rule. The app's chunk planner also splits at silence with a 25-second target.
- **License:** Apache 2.0. The model is derived from SpeedASR-v1-65M by SpeedAudio, with speech and text sources credited in its model card. See [NOTICE](../NOTICE).

## Browser implementation

- [`src/asr/kaldi-fbank.ts`](../src/asr/kaldi-fbank.ts): a TypeScript Kaldi fbank using a Povey 25 ms window, 10 ms hop, DC removal, pre-emphasis 0.97, `snip_edges=false` reflection padding, 80 Kaldi-scale mel triangles from 20 Hz to 7600 Hz, and `ln(max(energy, FLT_EPSILON))`. It matches `kaldi-native-fbank` to within 0.004 on a synthetic fixture and 0.003 on 11 seconds of speech.
- [`src/asr/zipformer.ts`](../src/asr/zipformer.ts): ONNX Runtime WASM sessions for the three graphs, batched encoder/decoder/joiner calls, four-path modified beam search, decoder-context caching, abort handling, progress callbacks, and 15-25 second piece splitting. The encoder and joiner are batched across active paths; the decoder is only run for new contexts.
- [`src/asr/peel-text.ts`](../src/asr/peel-text.ts): marker cleanup (`<cap>`, `<upp>`, punctuation) and spoken-number conversion, including times, currency, percentages, ordinals, years, and lists.
- [`src/asr/catalog.ts`](../src/asr/catalog.ts): the `peel-listen-1` catalog entry with pinned revision `53107e98fa259856a11193e615781767f2d0a968`, both variants, and `WASM_ONLY_PIPELINES`.
- [`src/asr/model.ts`](../src/asr/model.ts): `loadZipformerSessions` opens the encoder, decoder, and joiner in the existing ASR worker; the picker, cache, model map, and language labels use the same catalog path as every other model.
- [`tests/peel-listen.test.ts`](../tests/peel-listen.test.ts): catalog sizes, pinned URLs, fbank numerical checks, token cleanup, number conversion, and long-audio splitting.
- [`tests/browser/browser-peel-listen.mjs`](../tests/browser/browser-peel-listen.mjs): manual check against the real Transcribe page. It downloads the default model once, verifies the transcript of the bundled JFK clip, checks both variants, and confirms a second run reads from cache without Hugging Face requests.

With cross-origin isolation disabled, so ONNX Runtime falls back to one WASM thread, the 11-second JFK clip decoded in 0.61 to 0.67 seconds warm (16x to 18x real time) with the 8-bit build and 1.13 to 1.28 seconds (8.6x to 9.8x) with the 4-bit build. Both builds stay comfortably interactive even without `SharedArrayBuffer`.

## Verification against sherpa-onnx

The browser engine was compared against Python `sherpa-onnx` 2.0.2 with the same three graphs and the same `modified_beam_search` settings. On the publisher's `question-in-noise.wav`, `background-talker.wav`, and `public/samples/jfk.wav`, the Python reference and the browser integration produce the same punctuation-cleaned transcript:

| Clip | Transcript |
| --- | --- |
| `question-in-noise.wav` | How many liters are there in 53 tablespoons? |
| `background-talker.wav` | And what a coat sir. Set alarm for 7 am. |
| `jfk.wav` | And so, my fellow Americans, ask not what your country can do for you, ask what you can do for your country. |

Greedy decoding differs on noisy clips (`tablespoles` instead of `tablespoons` with the 8-bit build), which is why the app uses beam width 4.

## Benchmark: 12-clip FLEURS map

This is the English suite used by the in-app Model map: 12 clean English FLEURS validation clips, 86.18 seconds of audio, 203 reference words. Peel Listen 1 71 MB was added to the same browser measurement used by the other models in `src/asr/data/asr-benchmarks.json`.

| Model | Variant | Backend | Download | WER | Errors | Real-time speed |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Cohere Transcribe 2.0 | q4f16 | WebGPU | 1619 MB | 1.97% | 4/203 | 8.7x |
| Parakeet Redux | fp32-decoder | WebGPU | 263 MB | 2.96% | 6/203 | 41.5x |
| Fluid Speech Pro | compact | WebGPU | 801 MB | 2.96% | 6/203 | 18.1x |
| Phonon-2.5 | exact2x2 | WebGPU | 380 MB | 2.96% | 6/203 | 12.1x |
| Cohere Transcribe 2.0 Nano | q4 | WebGPU | 546 MB | 2.96% | 6/203 | 11.6x |
| Granite Speech 5.0 2B | q4f16 | WebGPU | 1730 MB | 2.96% | 6/203 | 10.0x |
| Fluid Speech Mini | default | CPU/WASM | 300 MB | 2.96% | 6/203 | 7.0x |
| Parakeet Ultra | w4a8 | WebGPU | 402 MB | 3.45% | 7/203 | 51.1x |
| Qwen3-ASR 1.7B Preview | q4 | WebGPU | 1918 MB | 3.45% | 7/203 | 11.1x |
| **Peel Listen 1** | **71mb** | **CPU/WASM** | **71 MB** | **4.93%** | **10/203** | **42.8x** |
| Rumble-2-Flash | int8 | WebGPU | 656 MB | 4.93% | 10/203 | 4.8x |
| Qwen3-ASR 0.6B | int8 | WebGPU | 987 MB | 4.93% | 10/203 | 3.0x |
| Whisper Small timestamped | fp32 | CPU/WASM | 971 MB | 5.42% | 11/203 | 1.9x |
| Moonshine Base | fp32 | CPU/WASM | 251 MB | 6.40% | 13/203 | 22.1x |
| Moonshine Tiny | fp32 | CPU/WASM | 113 MB | 6.90% | 14/203 | 43.4x |
| Whistle | cq4 | CPU/WASM | 18 MB | 6.90% | 14/203 | 8.8x |
| Whisper Base timestamped | fp32 | CPU/WASM | 294 MB | 7.39% | 15/203 | 5.9x |
| Nemotron 3.5 ASR Streaming | int4 | CPU/WASM | 790 MB | 8.87% | 18/203 | 0.9x |
| Omnilingual ASR 300M | fp32 | CPU/WASM | 1305 MB | 9.36% | 19/203 | 3.8x |
| Whisper Tiny timestamped | fp32 | CPU/WASM | 154 MB | 11.33% | 23/203 | 10.4x |
| Whisper Tiny English | fp32 | CPU/WASM | 154 MB | 11.82% | 24/203 | 11.3x |

Peel Listen 1 sits with the compact models on accuracy and near the top on CPU speed: 4.93% WER at 42.8 times real time with a 71 MB download. Its 2.02 seconds of total decode time for 86 seconds of audio is close to Parakeet Ultra's 1.69 seconds on WebGPU and far ahead of the larger Whisper and Omni models. Cohere Transcribe 2.0 remains the accuracy leader on this tiny English set at 1.97% WER, but it needs a 1.6 GB download and a WebGPU-capable machine.

## Benchmark: extended 112-clip suite

The existing map has only 12 clean clips in each of two languages, which is too narrow to compare a new model reliably. [`bench/stt-suite.mjs`](../bench/stt-suite.mjs) adds a reproducible extended corpus and runner:

- **Clean English:** 24 FLEURS `en_us` validation clips (rows 0-23), 202 seconds, 473 reference words.
- **Noise and room effects:** 8 English clips with deterministic white noise at +10 dB SNR, 8 at 0 dB SNR, 8 with pink noise at +10 dB SNR, and 8 with light room echo.
- **Silence:** 1-second and 10-second digital silence clips, scored as false triggers instead of WER.
- **Long form:** two short concatenations and one five-minute concatenation with 450 ms gaps, 823 reference words total, to exercise silence splitting and chunking.
- **Commands:** the publisher's `question-in-noise.wav` and `background-talker.wav` samples plus the bundled JFK clip.
- **Eight more languages:** 6 FLEURS clips each in Brazilian Portuguese, French, German, Japanese, Korean, Russian, Hindi, and Mandarin Chinese. Japanese and Mandarin use character error rate because their references are not word-spaced; the other languages use word error rate. The harness selects a matching language prompt when a model exposes one; models without language controls run with their default behavior.
- **Procedure:** `bun bench/stt-suite.mjs prepare`, then `bun bench/stt-suite.mjs run`, then `bun bench/stt-suite.mjs report` against a running Vite server. Add `--runs N` for repeated-run percentiles. Raw files stay under `temp/stt-suite/`; the compact result snapshot is [`bench/results/stt-extended.json`](../bench/results/stt-extended.json).

The report now records micro and macro error rates, a bootstrap 95% confidence interval, substitution/deletion/insertion counts, exact numeric token recall, punctuation F1, and median/p90 timing. See [STT benchmark and profiling](stt-profiling.md) for the stage-level profiler and regression script.

### Peel Listen 1 results

| Model | Clean English | White +10 dB | White 0 dB | Pink +10 dB | Echo | Long form | Commands | Silence false triggers | English overall | Clean speed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Peel Listen 1 71 MB | 4.02% (19/473) | 6.30% (8/127) | 21.91% (39/178) | 2.36% (3/127) | 8.07% (13/161) | 7.90% (65/823) | 0% (0/40) | 0/2 | 7.62% (147/1929) | 40.56x |
| Peel Listen 1 46 MB | 4.23% (20/473) | 5.51% (7/127) | 23.60% (42/178) | 2.36% (3/127) | 12.42% (20/161) | 8.51% (70/823) | 0% (0/40) | 0/2 | 8.40% (162/1929) | 28.01x |

Clean English detail, showing the new metrics from the report:

| Model | Micro error | Macro error | 95% CI | Sub / Del / Ins | Numeric recall | Punctuation F1 | Median | p90 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Peel Listen 1 71 MB | 4.02% | 4.41% | 1.69% to 7.21% | 17 / 2 / 0 | 2/2 | 0.828 | 188 ms | 298 ms |
| Peel Listen 1 46 MB | 4.23% | 4.29% | 1.73% to 7.32% | 18 / 1 / 1 | 2/2 | 0.832 | 280 ms | 419 ms |

The 8-bit build is the better default: it has fewer clean errors, fewer 0 dB noise errors, fewer echo errors, and about 45% higher throughput than the 4-bit build. Pink noise at +10 dB SNR was less damaging than white noise at the same level on this set (2.36% versus 6.30%). Both builds returned empty text on the two digital silence clips (0/2 false triggers); that check exercises the engine's digital-silence short-circuit, not raw model hallucination on low-level noise. The long-form group totals 65 mistakes in 823 words for the 8-bit build across its three clips. Long-form speed stayed high: Peel 71 MB ran at 41.0x real time, Peel 46 MB at 29.1x, Whisper Tiny English at 27.7x, and Whisper Tiny timestamped at 21.4x. Fresh-profile load including transfer was 13.0 seconds for 71 MB and 10.9 seconds for 46 MB in these runs; local route-backed reload of the 71 MB build took 0.59 seconds after the first session.

### Language check

Peel Listen 1 is explicitly English only. Running it on the other eight FLEURS languages confirms that limit rather than producing useful transcriptions:

| Language | Metric | Peel 71 MB | Peel 46 MB | Whisper Tiny multilingual |
| --- | --- | ---: | ---: | ---: |
| Brazilian Portuguese | WER | 91.60% | 89.08% | 31.09% |
| French | WER | 93.55% | 91.61% | 51.61% |
| German | WER | 81.60% | 83.20% | 28.80% |
| Japanese | CER | 158.15% | 157.41% | 32.59% |
| Korean | WER | 101.56% | 103.13% | 48.44% |
| Russian | WER | 101.87% | 101.87% | 28.97% |
| Hindi | WER | 100.00% | 100.00% | 167.27% |
| Mandarin Chinese | CER | 123.70% | 164.74% | 31.79% |

### Whisper Tiny comparison on the same suite

The same runner also measured two existing Whisper Tiny builds on CPU/WASM. Whisper Tiny timestamped supports 99 languages; Whisper Tiny English is English-only. Both used the same 112 clips and fresh browser profiles.

| Model | Clean English | White +10 dB | White 0 dB | Pink +10 dB | Echo | Long form | Commands | Silence | English overall | Clean speed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Peel Listen 1 71 MB | 4.02% | 6.30% | 21.91% | 2.36% | 8.07% | 7.90% | 0.00% | 0/2 | 7.62% | 40.56x |
| Whisper Tiny timestamped | 12.68% | 31.50% | 310.67% | 22.05% | 78.88% | 42.77% | 45.00% | 0/2 | 61.07% | 10.73x |
| Whisper Tiny English | 9.09% | 34.65% | 90.45% | 11.81% | 81.37% | 47.87% | 32.50% | 0/2 | 41.52% | 12.77x |

Entries above 100% come from insertions. Whisper Tiny remains the better multilingual choice in the language table, but on this suite both Whisper builds trail Peel Listen 1 substantially on clean, noisy, echo, long-form, and command English. Treat these as directional numbers from one desktop machine; all raw edit counts, confidence intervals, per-language rows, and timings are in [`bench/results/stt-extended.json`](../bench/results/stt-extended.json).

## Reproduce locally

Start the dev server first:

```sh
bun run dev -- --host 127.0.0.1 --port 5174
```

Run the focused checks:

```sh
bun test tests/peel-listen.test.ts
SMOKE_URL=http://127.0.0.1:5174/ bun run check:peel-listen
```

Re-run the 12-clip map measurement through the Transcribe view:

```sh
bun bench/models-stt.mjs --model peel-listen-1 --variant 71mb --device cpu \
  --corpus temp/perf/map/english.json --warmup --runs 1 \
  --output temp/perf/results/warm-peel-listen-1-quality.json
```

Run the extended suite:

```sh
bun bench/stt-suite.mjs prepare
bun bench/stt-suite.mjs run peel-listen-1#71mb peel-listen-1#46mb
bun bench/stt-suite.mjs run all
bun bench/stt-suite.mjs report
```

The extended suite needs network access the first time to fetch FLEURS audio and, unless cached, model weights. It deletes none of its temporary fixtures so later runs can reuse them. Timings depend on CPU, browser version, thermal state, and whether `crossOriginIsolated` is true, which controls the number of WASM threads.
