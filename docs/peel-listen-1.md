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
| Cohere Transcribe 2.0 Nano | q4 | WebGPU | 546 MB | 2.96% | 6/203 | 3.9x |
| Fluid Speech Mini | default | CPU/WASM | 300 MB | 2.96% | 6/203 | 6.7x |
| Parakeet Ultra | w4a8 | WebGPU | 402 MB | 3.45% | 7/203 | 45.7x |
| **Peel Listen 1** | **71mb** | **CPU/WASM** | **71 MB** | **4.93%** | **10/203** | **37.2x** |
| Rumble-2-Flash | int8 | WebGPU | 656 MB | 4.93% | 10/203 | 4.6x |
| Qwen3-ASR 0.6B | int8 | WebGPU | 987 MB | 4.93% | 10/203 | 3.1x |
| Moonshine Tiny | fp32 | CPU/WASM | 32 MB | 6.90% | 14/203 | 40.7x |
| Whistle | cq4 | CPU/WASM | 18 MB | 6.90% | 14/203 | 8.5x |
| Whisper Tiny English | fp32 | CPU/WASM | 120 MB | 11.82% | 24/203 | 11.1x |

Peel Listen 1 lands between the larger multilingual models and the compact English-only models on accuracy, while running at roughly 37 times real time on CPU. Its 2.31 seconds of total decode time for 86 seconds of audio is close to Parakeet Ultra's 1.88 seconds on WebGPU.

## Benchmark: extended 93-clip suite

The existing map has only 12 clean clips in each of two languages, which is too narrow to compare a new model reliably. [`bench/stt-suite.mjs`](../bench/stt-suite.mjs) adds a reproducible extended corpus and runner:

- **Clean English:** 24 FLEURS `en_us` validation clips (rows 0-23), 202 seconds, 473 reference words.
- **Noise:** 8 English clips with deterministic white noise at +10 dB SNR and 8 clips at 0 dB SNR.
- **Long form:** two 5-clip concatenations with 450 ms gaps, 84.88 seconds total, to exercise silence splitting and chunking.
- **Commands:** the publisher's `question-in-noise.wav` and `background-talker.wav` samples plus the bundled JFK clip.
- **Eight more languages:** 6 FLEURS clips each in Brazilian Portuguese, French, German, Japanese, Korean, Russian, Hindi, and Mandarin Chinese. Japanese and Mandarin use character error rate because their references are not word-spaced; the other languages use word error rate. The harness selects a matching language prompt when a model exposes one; models without language controls run with their default behavior.
- **Procedure:** `bun bench/stt-suite.mjs prepare`, then `bun bench/stt-suite.mjs run`, then `bun bench/stt-suite.mjs report` against a running Vite server. Raw files stay under `temp/stt-suite/`; the compact result snapshot is [`bench/results/stt-extended.json`](../bench/results/stt-extended.json).

### Peel Listen 1 results

| Model | English clean | +10 dB noise | 0 dB noise | Long form | Commands | English overall | Clean real-time speed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Peel Listen 1 71 MB | 4.02% (19/473) | 6.30% (8/127) | 21.91% (39/178) | 2.91% (5/172) | 0% (0/40) | 7.17% (71/990) | 38.9x |
| Peel Listen 1 46 MB | 4.23% (20/473) | 5.51% (7/127) | 23.60% (42/178) | 2.91% (5/172) | 0% (0/40) | 7.47% (74/990) | 27.3x |

The 8-bit build is the better default overall: fewer clean errors and fewer 0 dB noise errors, with about 40% higher throughput. Both builds stay near 3% WER on the long concatenations, and both reproduce the three publisher/JFK clips with zero normalized word errors. The command sample is not independent of the publisher, so treat it as an integration check, not a general noise ranking.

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

The same runner also measured two existing Whisper Tiny builds on CPU/WASM. Whisper Tiny timestamped supports 99 languages; Whisper Tiny English is English-only. Both used the same 93 clips and fresh browser profiles.

| Model | Clean English | +10 dB noise | 0 dB noise | Long form | Commands | English overall | Clean real-time speed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Peel Listen 1 71 MB | 4.02% (19/473) | 6.30% (8/127) | 21.91% (39/178) | 2.91% (5/172) | 0% (0/40) | 7.17% (71/990) | 38.9x |
| Whisper Tiny timestamped | 12.68% (60/473) | 31.50% (40/127) | 310.67% (553/178) | 27.33% (47/172) | 45.00% (18/40) | 72.53% (718/990) | 9.7x |
| Whisper Tiny English | 9.09% (43/473) | 34.65% (44/127) | 90.45% (161/178) | 23.84% (41/172) | 32.50% (13/40) | 30.51% (302/990) | 12.4x |

Entries above 100% come from insertions. Whisper Tiny remains the better multilingual choice in the language table, but on this suite both Whisper builds trail Peel Listen 1 substantially on clean, noisy, long-form, and command English. Peel's 8-bit build reduced clean English WER by 0.21 points and its 0 dB noise WER by 1.69 points over the 4-bit build while decoding about 40% faster; fresh-profile load including the in-browser transfer was 11.6 seconds for 71 MB and 9.7 seconds for 46 MB. The long-form clips show that the 25-second splitting path preserves the references closely: Peel makes 5 errors in 172 words, while Whisper Tiny English makes 41 and Whisper Tiny timestamped makes 47. Treat these as directional numbers from one desktop machine; all raw edit counts and timings are in [`bench/results/stt-extended.json`](../bench/results/stt-extended.json).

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
bun bench/stt-suite.mjs report
```

The extended suite needs network access the first time to fetch FLEURS audio and, unless cached, model weights. It deletes none of its temporary fixtures so later runs can reuse them. Timings depend on CPU, browser version, thermal state, and whether `crossOriginIsolated` is true, which controls the number of WASM threads.
