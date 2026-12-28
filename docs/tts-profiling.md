# TTS benchmark and profiling upgrades

This page covers the benchmark, profiling, and regression tools added with the TTS speed pass. The goal is to separate synthesis speed from output quality, expose where time goes in each engine, and catch both slow paths and broken audio.

## What the benchmarks report

The extended suite in [`bench/tts-suite.mjs`](../bench/tts-suite.mjs) builds 57 clips under `temp/tts-suite/`:

- The 16 English and 16 Brazilian Portuguese conversation prompts shared with the model map in [`bench/tts-prompts.mjs`](../bench/tts-prompts.mjs).
- 8 English prompts with written-out numbers, prices, dates, and measurements.
- 6 English prompts covering quotes, questions, commas, colons, semicolons, and parentheses.
- 4 English prompts with names, places, acronyms, and technical terms.
- 3 English multi-sentence paragraphs for chunking and streaming.
- 4 short assistant-style English commands.

The 16-prompt conversation set is reused by [`bench/tts-map.mjs`](../bench/tts-map.mjs) so the app snapshot and the wider suite agree on the base prompts.

For every engine and group, `bun bench/tts-suite.mjs report` writes `bench/results/tts-extended.json` with:

- Micro word error rate (total edits divided by total reference words from Parakeet Ultra W4A8) and `macroErrorRate`, the mean per-clip error rate.
- A deterministic bootstrap 95% confidence interval over clips.
- Substitution, deletion, and insertion counts separately.
- Exact numeric token recall and punctuation mark overlap F1.
- Mean, median, and standard deviation of UTMOS22 Strong naturalness scores on 16 kHz mono audio.
- Median, p90, mean, and standard deviation of generation time, plus real-time factor.
- Median and p90 first-audio latency for streaming engines.
- Per-category summaries for conversation, numbers, punctuation, names, long-form, and commands.

Numbers and names are deliberately hard for an ASR-based check: the recognizer often writes digits where the reference has number words, or formats acronyms differently. Compare engines within the same category and use naturalness and listening checks for small differences. Utility and pronunciation scores in the extended JSON are not a general quality ranking.

## Direct engine profiling

[`bench/profile-tts.mjs`](../bench/profile-tts.mjs) runs each engine directly without the Text to speech UI. Options:

- `--engine tiny-voca|kokoro|woof|phonon|kale|supertonic|reverb`
- `--locale en|pt-BR` and `--voice <id>`
- `--text "..."` to use a custom prompt
- `--runs N` and `--warmups N` for repeated runs and medians/tails
- `--profile-dir <dir>` to reuse cached weights in a persistent browser profile
- `--output <json>` for the aggregated summary

Each measured run records load time, synthesis time, WAV encoding time, total wall time, first chunk latency, chunk count, output seconds, RMS and peak level, real-time factor, and median/p90 statistics. For Supertonic it wraps the ONNX sessions and reports the duration predictor, text encoder, vector estimator, and vocoder graph times separately.

The profiler calls engine or plugin `speak` methods directly, so it excludes UI updates and format conversion. Use `bench/tts-map.mjs` and `bench/tts-suite.mjs` for end-to-end UI timings. RMS and peak also let a regression fail when an accelerated backend produces clipped or distorted audio.

## Speed changes

- **Shared playback output.** `LivePlayer` keeps one Web Audio context per sample rate instead of creating and closing an `AudioContext` for every generation. The old lifecycle cost roughly 8 to 43 ms per generation (median about 24 ms) on the test machine; pushing chunks into a reused context costs about 0.02 ms. Starting a new generation stops the previous one, and a `pagehide` listener closes contexts on navigation.
- **Wait for WebGPU detection.** TTS generation and voice previews now await the startup WebGPU probe before choosing backends. Previously a fast Generate click could race detection and fall back to CPU or the wrong engine mode.
- **Supertonic 3: 7 flow-matching steps.** The reference demo uses 8 steps. Seven matched 8-step UTMOS across English and Portuguese while removing one vector-estimator pass per chunk. Six steps looked acceptable on two English prompts but lowered Portuguese UTMOS on the wider set, and four steps dropped UTMOS further, so both were rejected. The join step now preallocates the exact output sample count.
- **Reverb-TTS: 6 flow-matching steps.** Two of eight transformer passes are removed per utterance. Four steps gave a larger speedup but lowered UTMOS on the full English and Portuguese prompt sets, so six steps kept the quality tradeoff within noise.
- **Phonon progress throttling.** Streaming progress callbacks update the status at most every 80 ms instead of on every generated chunk.
- **Kale backend decision.** WebGPU FP32 was faster in a direct probe (about 107 ms median versus about 127 ms for WASM INT8) but produced severely amplified, broken audio (RMS about 4.5 and peak about 797 on one clip, against RMS 0.089 and peak 0.66 for INT8). The app therefore keeps the verified INT8 CPU graph. WebGPU FP16 or quantized Kale graphs were not adopted.

Investigated and left alone:

- Tiny-voca is dominated by the model graph (about 43 to 71 ms per 3 to 4 second clip).
- Kokoro WebGPU FP16 was only about 5% faster than FP32, and Q4F16 was similar; Q8 was slower. The root Transformers.js v4 pipeline was also slower (about 942 ms versus 360 to 390 ms on a 4.7 second clip).
- Woof already keeps all neural stages on WebGPU; its hybrid waveform-only path was slower end to end.
- Supertonic duration and encoder runs cannot safely overlap on this ONNX Runtime build: parallel runs produced unaligned-access or out-of-bounds errors.

### Step reduction quality checks

UTMOS means on the 16-prompt conversation sets, before and after the step changes:

| Engine | Before | After | English UTMOS | Portuguese UTMOS |
| --- | ---: | ---: | --- | --- |
| Supertonic 3 | 8 steps | 7 steps | 4.480 -> 4.472 | 4.237 -> 4.207 |
| Reverb-TTS | 8 steps | 4 steps (rejected) | 4.452 -> 4.407 | 3.955 -> 3.855 |
| Reverb-TTS | 8 steps | 6 steps | 4.452 -> 4.471 | 3.955 -> 3.996 |

Supertonic at 6 steps scored 4.093 mean UTMOS on four Portuguese checks against 4.235 at 7 steps and 4.216 at 8 steps, so 7 was chosen. Reverb 4-step and 6-step comparisons used the same Supertonic F1 references and 16 prompts per language; word error rate stayed unchanged.

## Extended suite results

Final run on Edge 159 with a Ryzen 7 5700X and RTX 3060 Ti, default voices, speed 1, WebGPU enabled, with a warm-up excluded from timing. English has 41 clips and 600 words; Portuguese has 16 clips and 190 words.

| Engine | Backend | EN WER | 95% CI | EN UTMOS | EN median / p90 | EN speed | PT WER | PT UTMOS | PT speed |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Tiny-voca | CPU (WASM) | 15.17% | 7.06-24.32% | 4.408 | 74.6 / 159.9 ms | 52.51x | - | - | - |
| Kokoro-82M | WebGPU | 14.67% | 6.47-24.08% | 4.511 | 540.1 / 790.5 ms | 9.38x | - | - | - |
| Underdog Woof | WebGPU | 15.00% | 7.54-24.01% | 4.457 | 263.4 / 443.9 ms | 18.36x | - | - | - |
| Phonon 31M | WebGPU | 14.17% | 6.54-22.94% | 4.417 | 58.9 / 84.3 ms | 80.12x | - | - | - |
| Kale TTS 1 Tiny | CPU (WebAssembly) | 14.33% | 6.71-22.94% | 4.456 | 135.0 / 197.2 ms | 31.93x | - | - | - |
| Supertonic 3 | WebGPU | 14.67% | 7.24-23.12% | 4.478 | 217.4 / 249.7 ms | 26.81x | 0.53% | 4.207 | 25.21x |
| Reverb-TTS | WebGPU | 15.50% | 7.06-24.79% | 4.370 | 352.5 / 471.2 ms | 11.95x | 0.00% | 3.992 | 11.46x |

Conversation-only WER is 0% for every engine except Supertonic Portuguese at 0.53% (one edit over 190 words). Most added errors are in names and numbers, where the recognizer's text normalization differs from the written-out prompts. Compare engines within the same category instead of treating the overall percentage as a general intelligibility score.

## Profile snapshots

Direct per-engine profiles from the regression baseline (one warm-up, three measured runs, `bench/profile-tts.mjs`) on the warm-up prompt with cached weights:

| Engine | Backend | Load | Wall median | p90 | First chunk | Audio | Speed |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Tiny-voca | CPU (WASM) | 771.7 ms | 106.6 ms | 107.6 ms | - | 5.216 s | 49.33x |
| Kokoro-82M | WebGPU | 1592.4 ms | 457.2 ms | 476.9 ms | - | 5.800 s | 12.59x |
| Underdog Woof | WebGPU | 461.5 ms | 339.9 ms | 340.6 ms | - | 5.760 s | 16.98x |
| Phonon 31M | WebGPU | 2429.8 ms | 66.0 ms | 112.5 ms | 6.5 ms | 5.200 s | 65.63x |
| Kale TTS 1 Tiny | CPU (WebAssembly) | 1119.2 ms | 150.0 ms | 154.6 ms | 148.7 ms | 5.125 s | 34.08x |
| Supertonic 3 | WebGPU | 1944.9 ms | 173.5 ms | 201.3 ms | 172.0 ms | 6.261 s | 34.54x |
| Reverb-TTS | WebGPU (voice 268 ms) | 6462.9 ms | 581.3 ms | 583.6 ms | - | 9.680 s | 16.67x |

Supertonic's stage medians are duration 9.7 ms, encoder 10.7 ms, estimator 133.9 ms, and vocoder 16.8 ms for this 6.26 second output. The vector estimator takes about 77% of synthesis time, so denoising steps are the main speed lever. Reverb's load time includes loading weights and building the reference voice; its non-streaming path returns all audio at once.

## Regression checks

[`bench/tts-regression.mjs`](../bench/tts-regression.mjs) captures and checks a per-engine timing and output baseline in `bench/results/tts-regression-baseline.json`:

```sh
bun bench/tts-regression.mjs capture
bun bench/tts-regression.mjs check
bun bench/tts-regression.mjs check supertonic reverb
```

By default it profiles all seven engines for 3 measured runs after one warm-up. `check` fails when median wall time exceeds the baseline by more than 15% plus 5 ms, p90 exceeds 25% plus 10 ms, first-audio latency exceeds 25% plus 10 ms, RMS falls outside 0.5 to 1.5 times baseline, or output duration changes by more than 10% plus 50 ms. Use `--warn-only` where host speed varies. The committed baseline is meant to be regenerated on the machine that runs the check.

## Useful commands

```sh
# Extended suite
bun bench/tts-suite.mjs run all
bun bench/tts-suite.mjs score
bun bench/tts-suite.mjs report

# One engine with repeated runs
bun bench/tts-suite.mjs run supertonic --runs 2 --profile temp/tts-suite/profile

# Direct profile
bun bench/profile-tts.mjs --engine supertonic --runs 3 --warmups 2 \
  --profile-dir temp/perf/tts-profiles/supertonic

# Regression capture and check
bun bench/tts-regression.mjs capture --runs 3
bun bench/tts-regression.mjs check --runs 3
```

Raw outputs and generated WAVs stay under `temp/tts-suite/` and `temp/perf/` and are ignored by git.
