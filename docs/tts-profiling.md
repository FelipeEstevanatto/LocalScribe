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

`score` caches ASR transcripts and UTMOS ratings by WAV content hash in `temp/tts-suite/score-cache.json` and keeps the ASR browser profile under `temp/tts-suite/asr-profile` for faster incremental scoring. Changing one engine only scores its new clips; unchanged clips reuse both results. Pass `--force` to ignore the cache and rescore everything. `run` accepts `--seed N` for deterministic Supertonic noise and `--shuffle [seed]` to randomize clip order within each engine while keeping the saved clip order canonical. The suite writes the browser version, WebGPU adapter, and hardware concurrency with every run. `bench/tts-map.mjs` also instruments first scheduled audio time for streaming engines and stores it as `firstMs`; set `TTS_MAP_PROFILE=temp/tts-suite/profile` to reuse cached weights during a map rerun.

## Direct engine profiling

[`bench/profile-tts.mjs`](../bench/profile-tts.mjs) runs each engine directly without the Text to speech UI. Options:

- `--engine tiny-voca|kokoro|woof|phonon|kale|supertonic|reverb`
- `--locale en|pt-BR` and `--voice <id>`
- `--text "..."` to use a custom prompt
- `--seed N` for deterministic Supertonic noise
- `--runs N` and `--warmups N` for repeated runs and medians/tails
- `--profile-dir <dir>` to reuse cached weights in a persistent browser profile
- `--trace <file>` to save a Chrome trace with V8 CPU samples
- `--output <json>` for the aggregated summary

Each measured run records load time, synthesis time, WAV encoding time, total wall time, first chunk latency, chunk count, output seconds, RMS and peak level, output SHA-256 prefix, browser heap, GPU buffer and submission counters, real-time factor, and median/p90 statistics. The summary also contains time histograms, browser and GPU adapter metadata, and whether repeated outputs were byte-identical. For Supertonic it wraps the ONNX sessions and reports the duration predictor, text encoder, vector estimator, and vocoder graph times separately.

The profiler calls engine or plugin `speak` methods directly, so it excludes UI updates and format conversion. Use `bench/tts-map.mjs` and `bench/tts-suite.mjs` for end-to-end UI timings. RMS and peak also let a regression fail when an accelerated backend produces clipped or distorted audio.

## Speed changes

- **Shared playback output and streaming.** `LivePlayer` keeps one Web Audio context per sample rate instead of creating and closing an `AudioContext` for every generation. The old lifecycle cost roughly 8 to 43 ms per generation (median about 24 ms) on the test machine; pushing chunks into a reused context costs about 0.02 ms. Starting a new generation stops the previous one, and a `pagehide` listener closes contexts on navigation. Kokoro, tiny-voca, Woof, and Reverb now push sentence or piece audio to the same player as soon as each part is synthesized, instead of waiting until the entire generation is ready.
- **Deterministic Supertonic noise.** Supertonic accepts an optional numeric seed for its latent noise. The UI leaves it unset for normal varied output; benchmarks pass `--seed` to make repeated runs comparable.
- **Woof frame batching.** The WebGPU transformer now reads stop positions in batches of 40 frames. The standalone Woof profiler (`bench/profile-woof.mjs`) separates transformer and waveform-decoder stages and compares batches with identical WAV hashes. In a 4-run sweep, 40-frame batches were about 6% faster than 32 frames (268.9 ms versus 286.3 ms); 48 and 64 frames were slower and rejected. A 16-frame reference WAV hash matched all batches exactly.
- **Reverb voice cache.** Built Reverb reference voices are cached by reference samples, sample rate, transcript, and language hash in `localscribe-reverb-voices-v1`, so reloading a page and rebuilding the same reference skips the roughly 250 to 300 ms voice encoder pass. Aborting or changing the reference bypasses or replaces the cached entry.
- **Wait for WebGPU detection.** TTS generation and voice previews now await the startup WebGPU probe before choosing backends. Previously a fast Generate click could race detection and fall back to CPU or the wrong engine mode.
- **Supertonic 3: 7 flow-matching steps.** The reference demo uses 8 steps. Seven matched 8-step UTMOS across English and Portuguese while removing one vector-estimator pass per chunk. Six steps looked acceptable on two English prompts but lowered Portuguese UTMOS on the wider set, and four steps dropped UTMOS further, so both were rejected. The join step now preallocates the exact output sample count.
- **Reverb-TTS: 6 flow-matching steps.** Two of eight transformer passes are removed per utterance. Four steps gave a larger speedup but lowered UTMOS on the full English and Portuguese prompt sets, so six steps kept the quality tradeoff within noise. Five steps matched English UTMOS but dropped Portuguese from 3.996 to 3.901 with a 2.853 outlier, so five was also rejected.
- **Phonon progress throttling.** Streaming progress callbacks update the status at most every 80 ms instead of on every generated chunk.
- **Kale backend decision.** WebGPU FP32 was faster in a direct probe (about 107 ms median versus about 127 ms for WASM INT8) but produced severely amplified, broken audio (RMS about 4.5 and peak about 797 on one clip, against RMS 0.089 and peak 0.66 for INT8). The app therefore keeps the verified INT8 CPU graph. WebGPU FP16 or quantized Kale graphs were not adopted.

Investigated and left alone:

- Tiny-voca is dominated by the model graph (about 43 to 71 ms per 3 to 4 second clip).
- Kokoro WebGPU FP16 was only about 5% faster than FP32, and Q4F16 was similar; Q8 was slower. The root Transformers.js v4 pipeline was also slower (about 942 ms versus 360 to 390 ms on a 4.7 second clip).
- Woof already keeps all neural stages on WebGPU; its hybrid waveform-only path was slower end to end.
- Supertonic duration and encoder runs cannot safely overlap on this ONNX Runtime build: parallel runs produced unaligned-access or out-of-bounds errors.
- An FP16 conversion of Supertonic's vector estimator passed UTMOS and zero-WER checks on four clips after conversion with `onnxruntime.transformers.float16`, but did not speed up WebGPU synthesis (about 220 ms per clip on both FP16 and FP32). The `onnxconverter-common` converter produced a graph that ONNX Runtime refused to load, so FP16 was not adopted.
- Supertonic already keeps encoder and estimator outputs in WebGPU buffers and reuses the estimator step tensor. Requesting `wav_tts` as a GPU buffer makes ONNX Runtime throw when reading the tensor data, and graph-capture options are not exposed by this runtime build, so the existing CPU readback for the vocoder stays.

### Step reduction quality checks

UTMOS means on the 16-prompt conversation sets, before and after the step changes:

| Engine | Before | After | English UTMOS | Portuguese UTMOS |
| --- | ---: | ---: | --- | --- |
| Supertonic 3 | 8 steps | 7 steps | 4.480 -> 4.472 | 4.237 -> 4.207 |
| Reverb-TTS | 8 steps | 5 steps (rejected) | 4.452 -> 4.458 | 3.955 -> 3.901 |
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

Direct per-engine profiles from the deterministic regression baseline (one warm-up, three measured runs with `--seed 0`, `bench/profile-tts.mjs`) on the warm-up prompt with cached weights:

| Engine | Backend | Load | Wall median | p90 | First chunk | Audio | Speed |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Tiny-voca | CPU (WASM) | 938.7 ms | 105.0 ms | 110.0 ms | - | 5.216 s | 49.47x |
| Kokoro-82M | WebGPU | 2358.3 ms | 465.4 ms | 478.6 ms | - | 5.800 s | 12.39x |
| Underdog Woof | WebGPU | 839.8 ms | 355.2 ms | 357.6 ms | - | 5.760 s | 16.30x |
| Phonon 31M | WebGPU | 3247.6 ms | 57.5 ms | 125.6 ms | 5.7 ms | 5.200 s | 64.84x |
| Kale TTS 1 Tiny | CPU (WebAssembly) | 1718.2 ms | 167.7 ms | 180.6 ms | 165.8 ms | 5.125 s | 29.94x |
| Supertonic 3 | WebGPU | 3581.6 ms | 260.9 ms | 295.9 ms | 258.9 ms | 6.261 s | 23.07x |
| Reverb-TTS | WebGPU (voice 265 ms) | 8179.1 ms | 584.1 ms | 584.5 ms | - | 9.680 s | 16.60x |

Supertonic's stage medians in this capture are duration 13.2 ms, encoder 17.4 ms, estimator 214.3 ms, and vocoder 13.6 ms for this 6.26 second output. The vector estimator dominates synthesis time, so denoising steps are the main speed lever. Reverb's load time includes loading weights and building the reference voice; its non-streaming path returns all audio at once.

## Regression checks

[`bench/tts-regression.mjs`](../bench/tts-regression.mjs) captures and checks a per-engine timing and output baseline in `bench/results/tts-regression-baseline.json`:

```sh
bun bench/tts-regression.mjs capture
bun bench/tts-regression.mjs check
bun bench/tts-regression.mjs check supertonic reverb
```

By default it profiles all seven engines for 3 measured runs after one warm-up with `--seed 0` for deterministic Supertonic noise. `check` fails when median wall time exceeds the baseline by more than 25% plus 10 ms (Supertonic uses a wider 70% plus 20 ms budget because headless WebGPU timing varies), p90 exceeds 50% plus 15 ms (100% plus 25 ms for Supertonic), first-audio latency exceeds 50% plus 15 ms (100% plus 25 ms for Supertonic), RMS falls outside 0.5 to 1.5 times baseline, or output duration changes by more than 10% plus 50 ms. The output SHA-256 prefix is recorded on each run and changes are reported for inspection; some engines vary slightly between runs, so it is not treated as a failure. Use `--warn-only` where host speed varies. The committed baseline is meant to be regenerated on the machine that runs the check.

## Useful commands

```sh
# Extended suite with deterministic seed, shuffled order and cached scoring
bun bench/tts-suite.mjs run all --seed 0 --shuffle 7
bun bench/tts-suite.mjs score
bun bench/tts-suite.mjs score --force
bun bench/tts-suite.mjs report

# One engine with repeated runs
bun bench/tts-suite.mjs run supertonic --runs 2 --profile temp/tts-suite/profile

# Direct profile with seed, trace and GPU counters
bun bench/profile-tts.mjs --engine supertonic --runs 3 --warmups 2 --seed 0 \
  --trace temp/tts-trace.json --profile-dir temp/perf/tts-profiles/supertonic

# Regression capture and check
bun bench/tts-regression.mjs capture --runs 3
bun bench/tts-regression.mjs check --runs 3
```

Raw outputs and generated WAVs stay under `temp/tts-suite/` and `temp/perf/` and are ignored by git.
