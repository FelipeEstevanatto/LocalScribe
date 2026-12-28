# STT benchmark and profiling upgrades

This page covers the benchmark and profiling tools added alongside [Peel Listen 1](peel-listen-1.md). The goal is to separate correctness from speed, expose where time goes inside the engine, and catch optimizations that help one clip or model while hurting another.

## What the benchmarks now report

The extended suite in [`bench/stt-suite.mjs`](../bench/stt-suite.mjs) now prepares 112 clips:

- 24 clean English FLEURS clips.
- 8 English clips with white noise at +10 dB SNR and 8 at 0 dB SNR.
- 8 English clips with pink noise at +10 dB SNR.
- 8 English clips with light room echo.
- 1-second and 10-second digital silence clips, scored as false triggers instead of WER.
- Two short long-form concatenations and one five-minute concatenation with 450 ms gaps.
- Three publisher/JFK command samples.
- Six clips in each of eight additional languages.

For every model and group, `report` now emits:

- Micro error rate (total edits divided by total reference words or characters), plus `macroErrorRate`, the mean per-clip error rate.
- A deterministic bootstrap 95% confidence interval over clips.
- Substitution, deletion, and insertion counts separately.
- Exact numeric token recall with multiset matching.
- Punctuation mark overlap F1.
- Median, p90, mean, and standard deviation of decode time.
- Real-time speed, with repeated-run support through `--runs N`.

`bench/models-stt.mjs` also saves each clip's comment-free transcript in its JSON result now, so reports can compute numeric and punctuation metrics without another model run. A clip can set `metric: "false_trigger"` for silence checks and `languageOptions` for picking a matching model language prompt.

## Direct engine profiling

[`bench/profile-stt.mjs`](../bench/profile-stt.mjs) runs `AsrEngine` directly without the Transcribe UI or Playwright file-import overhead. It supports:

- `--model`, `--variant`, `--device cpu|webgpu`.
- `--threads N` and `--no-isolation` to test WASM thread scaling.
- `--profile-dir <dir>` to compare cold and cached loads; `--no-reload` skips the cached reload measurement.
- `--runs N` and `--warmups N` for medians and tails.
- `--corpus <manifest|jfk>`, `--limit N`, `--local <dir>` for offline weights.
- `--trace <file>` to capture a Chrome trace with V8 CPU samples.
- `--output <json>` for the aggregated stage and counter summary.

The engine's `profile: true` mode is lightweight and inactive unless requested. It records:

- `featureExtraction`, `frontend`, `encoder`, `decoder`, `decoderPrefill`, `joint`, `decodeLoop`, `embedding`, `preprocess`, `generate`, `splitAudio`, `tokenDecode`, and `postprocess` stage timings as each engine exposes them.
- Stage coverage now includes the Cohere, Nemotron, Qwen WebGPU, and Granite paths, not just TDT, Mini, Zipformer, and the CPU Qwen path. Cohere reports split, feature, encoder, and decoder timings; Nemotron reports feature, encoder, decoder, joint, and decode-loop timings; Qwen WebGPU reports feature, encoder, embedding, decoder, and decode-loop timings; Granite reports preprocess, generate, and postprocess timings.
- `decoderRuns`, `decoderIterations`, `jointRuns`, `encoderRuns`, `embeddingRuns`, `frontendRuns`, generated and emitted token counts, segments, audio frames, beam frames and paths, decoder-context cache size, and KV-cache/audio-token notes.
- Pipeline, backend, sample count, and encoded frame count.
- Cold and cached loads (`loadMs`, `cachedLoadMs`), a cached first decode (`cachedDecodeMs`), and a cached engine profile.

The same profile flag works through `AsrClient` and the worker protocol.

## Profiles across the model set

The same 11-second JFK clip was profiled with direct engine timings on Edge 159, an RTX 3060 Ti, and eight WASM threads. Times are decode milliseconds after warm-up, so load and download time are excluded.

| Model | Backend | Total | Main stage | Headroom |
| --- | --- | ---: | --- | --- |
| Nemotron Streaming | WASM | 11,922 ms | Encoder 11,680 ms (98%) | Graph-bound |
| Whisper Small timestamped | WASM | 4,227 ms | Transformers.js pipeline (one call) | Graph-bound |
| Omnilingual 300M | WASM | 3,087 ms | Encoder 3,075 ms (99%) | Graph-bound |
| Qwen3-ASR 0.6B | WebGPU | 3,498 -> 3,059 ms | Decoder 2,581 -> 2,246 ms | KV-cache copies |
| Rumble-2-Flash | WebGPU | 2,295 -> 2,060 ms | Decoder 1,487 -> 1,222 ms | KV-cache copies |
| Fluid Speech Mini | WASM | 1,382 ms | Encoder 1,282 ms (93%) | Graph-bound |
| Cohere Transcribe 2.0 | WebGPU | 1,180 -> 903 ms | Decoder 933 -> 669 ms | Cross-attention outputs |
| Granite Speech 5.0 | WebGPU | 1,089 ms | Generate 1,047 ms (96%) | Graph-bound |
| Phonon-2.5 | WebGPU | 887 ms | Encoder 761 ms (86%) | Graph-bound |
| Qwen3-ASR 1.7B | WebGPU | 787 ms | Decoder 629 ms (80%) | GPU graph-bound |
| Cohere Transcribe 2.0 Nano | WebGPU | 677 -> 541 ms | Decoder 531 -> 405 ms | Cross-attention outputs |
| Peel Listen 1 71 MB | WASM | 273 ms | Encoder 209 ms (76%) | Graph-bound |
| Parakeet Redux | WebGPU | 226 ms | Encoder 115 ms, decoder 76 ms | Small decoder loop |

The important result is that most models are already dominated by their encoder or generation graph. JavaScript loops and tensor plumbing are a small share of time for Nemotron, Omnilingual, Fluid Mini, Phonon, Whisper, and Granite. The two exceptions with real code-level overhead were the Cohere decoder, which recomputed and returned every cross-attention cache tensor for each generated token, and the CPU Qwen decoder, which copied a full `max_total_len` KV cache into WASM on every token.

### Findings from the first profile run

#### Peel Listen 1 71 MB, 11-second JFK clip

Stage timings from `bench/profile-stt.mjs` on CPU/WASM at 8 threads:

| Stage | Median time | Calls per clip |
| --- | ---: | ---: |
| Encoder | 199 ms | 1 |
| Feature extraction (Kaldi fbank) | 26 ms | 1 |
| Joiner | 20 ms | 273 |
| Decoder | 9 ms | 77 |
| Text cleanup | 0.1 ms | 1 |
| **Total** | **265 ms** | |

The encoder accounts for roughly three quarters of decode time. The decoder-context cache reduced decoder runs from 273 frames to 77 calls, and the joiner runs in batches of active beam paths. Thread scaling:

| WASM threads | Median total | Encoder | Feature extraction |
| ---: | ---: | ---: | ---: |
| 1 | 575 ms | 514 ms | 21 ms |
| 2 | 397 ms | 335 ms | 23 ms |
| 4 | 289 ms | 232 ms | 23 ms |
| 8 | 265 ms | 199 ms | 26 ms |

Four to eight threads is the useful range on this machine. The 8-thread result is about twice as fast as one thread; the single-thread path still runs at roughly 19x real time on this clip, or 16x to 18x through the UI check. With local route-backed weights, a first load including file reads and session creation took about 2.1 seconds; a cached reload took 0.59 seconds and the first decode after reload took 0.26 seconds.

#### Fluid Speech Mini, 11-second JFK clip

| Stage | Median time | Calls per clip |
| --- | ---: | ---: |
| Encoder | 1,293 ms | 1 |
| Decode loop | 49 ms | 1 |
| Frontend chunks | 33 ms | 3 |
| Decoder | 29 ms | 39 |
| Joint | 20 ms | 46 |
| Feature extraction (NeMo log-mel) | 15 ms | 1 |
| Postprocess | 0.1 ms | 1 |
| **Total** | **1,392 ms** | |

Fluid Speech Mini is encoder-bound on CPU as well. The TDT decoder loop is only about 3.5% of total time, so further decoder micro-optimization has limited return unless the encoder is moved to a faster backend or a smaller model is selected.

## Extended suite across all models

The final 112-clip run covered every supported catalog model at its default variant, plus Peel Listen 1 46 MB for comparison. Error rates are percentages; lower is better. Clean speed is real-time throughput on the 24 clean English clips. All models returned zero false triggers on the two digital silence clips.

| Model | Variant | Clean EN | White +10 | White 0 | Pink +10 | Echo | Long | Commands | English overall | Clean speed |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cohere Transcribe 2.0 | q4f16 | 2.11% | 1.57% | 11.80% | 1.57% | 4.97% | 3.52% | 10.00% | 3.94% | 7.07x |
| Cohere Transcribe 2.0 Nano | q4 | 2.75% | 2.36% | 16.85% | 1.57% | 8.70% | 6.44% | 12.50% | 6.22% | 11.65x |
| Qwen3-ASR 1.7B Preview | q4 | 3.17% | 0.79% | 21.91% | 1.57% | 6.21% | 16.52% | 7.50% | 10.68% | 9.99x |
| Parakeet Redux | fp32-decoder | 3.38% | 3.15% | 29.78% | 2.36% | 15.53% | 5.59% | 25.00% | 8.14% | 41.32x |
| Fluid Speech Mini | default | 3.81% | 6.30% | 23.03% | 1.57% | 9.94% | 22.11% | 30.00% | 14.46% | 7.08x |
| Fluid Speech Pro | compact | 3.81% | 2.36% | 23.03% | 1.57% | 11.18% | 27.46% | 27.50% | 16.54% | 18.31x |
| Parakeet Ultra | w4a8 | 3.81% | 2.36% | 23.03% | 1.57% | 9.94% | 5.47% | 22.50% | 6.95% | 48.38x |
| Phonon-2.5 | exact2x2 | 3.81% | 1.57% | 21.35% | 1.57% | 14.29% | 6.93% | 22.50% | 7.72% | 12.27x |
| Peel Listen 1 | 71mb | 4.02% | 6.30% | 21.91% | 2.36% | 8.07% | 7.90% | 0.00% | 7.62% | 40.56x |
| Granite Speech 5.0 2B | q4f16 | 4.23% | 1.57% | 9.55% | 1.57% | 9.94% | 5.22% | 15.00% | 5.50% | 8.77x |
| Peel Listen 1 | 46mb | 4.23% | 5.51% | 23.60% | 2.36% | 12.42% | 8.51% | 0.00% | 8.40% | 28.01x |
| Qwen3-ASR 0.6B | int8 | 4.86% | 8.66% | 28.65% | 5.51% | 13.04% | 6.32% | 10.00% | 8.76% | 2.98x |
| Rumble-2-Flash | int8 | 4.86% | 3.15% | 23.03% | 2.36% | 14.91% | 5.10% | 5.00% | 7.21% | 4.61x |
| Whisper Small timestamped | fp32 | 5.50% | 5.51% | 40.45% | 4.72% | 16.15% | 45.32% | 15.00% | 26.75% | 2.06x |
| Moonshine Base | fp32 | 6.34% | 18.11% | 71.91% | 25.98% | 44.72% | 26.97% | 37.50% | 27.11% | 21.32x |
| Whisper Base timestamped | fp32 | 7.82% | 26.77% | 131.46% | 12.60% | 53.42% | 41.56% | 32.50% | 39.50% | 6.10x |
| Nemotron 3.5 ASR Streaming | int4 | 8.03% | 11.02% | 57.87% | 13.39% | 49.07% | 14.46% | 22.50% | 19.65% | 0.87x |
| Whistle | cq4 | 8.46% | 25.98% | 58.99% | 14.96% | 45.96% | 21.51% | 15.00% | 23.54% | 8.69x |
| Moonshine Tiny | fp32 | 8.88% | 22.83% | 69.66% | 21.26% | 65.22% | 47.02% | 37.50% | 37.79% | 41.90x |
| Whisper Tiny English | fp32 | 9.09% | 34.65% | 90.45% | 11.81% | 81.37% | 47.87% | 32.50% | 41.52% | 12.77x |
| Whisper Tiny timestamped | fp32 | 12.68% | 31.50% | 310.67% | 22.05% | 78.88% | 42.77% | 45.00% | 61.07% | 10.73x |
| Omnilingual ASR 300M | fp32 | 12.90% | 26.77% | 60.11% | 22.83% | 45.34% | 21.63% | 77.50% | 26.59% | 3.60x |

Whisper Base timestamped had one app failure on a Hindi clip (`hi_in-1`, empty `token_ids`); that clip is scored as an empty hypothesis (100% WER) and recorded as `failed: 1` in that language group of the JSON summary. All other models and clips completed.

## Speed changes in the engine

- `AsrEngine` short-circuits digital silence before running any model graph. Silence returns an empty transcript in near-zero time instead of spending compute on empty audio.
- Cohere Transcribe 2.0 and Nano now request only logits and self-attention cache updates after the prompt pass. Encoder cross-attention caches are produced once and remain resident on the GPU; the decoder no longer allocates and copies those full encoder caches on every generated token. On the JFK profile this cut Cohere 2 from 1,180 ms to 903 ms (-23%) and Nano from 677 ms to 541 ms (-20%) with identical transcripts.
- Qwen3-ASR and Rumble-2-Flash keep a persistent KV-cache buffer per engine, clear only the previously written prefix, pass cache views sized to the current context plus a small reserve, and grow capacity as generation continues. Prompt tokenization is cached per engine. On JFK this cut Qwen3-ASR 0.6B from 3,498 ms to 3,059 ms (-13%) and Rumble-2-Flash from 2,295 ms to 2,060 ms (-10%) with identical transcripts.
- The generic TDT decoder reuses its frame, target, and target-length tensors across loop iterations instead of allocating and disposing three tensors per step.
- Fluid Speech Mini reuses one frame tensor and buffer instead of copying a new frame array on every decode step, and disposes frontend tensors per chunk.
- Qwen3-ASR, Rumble-2-Flash, and Qwen3-ASR 1.7B reuse per-token tensors and BigInt arrays instead of allocating new tensors on every generated token.
- Zipformer session creation opens the encoder, decoder, and joiner in parallel after weights are available.
- Peel Listen 1 remains the fastest small English model on the map, and profiling confirms its remaining bottleneck is the encoder graph itself, not JavaScript decoding overhead.

## Regression checks

[`bench/stt-regression.mjs`](../bench/stt-regression.mjs) captures and checks a small timing and accuracy baseline on the first eight clean English extended-suite clips:

```sh
bun bench/stt-regression.mjs capture peel-listen-1#71mb
bun bench/stt-regression.mjs check peel-listen-1#71mb
```

`check` fails when median time exceeds the baseline by more than 15% plus 5 ms, p90 exceeds 25% plus 10 ms, or mean clip error rises by more than 0.5 percentage points. Use `--warn-only` in shared CI where host speed varies. The committed baseline lives at `bench/results/stt-regression-baseline.json`; regenerate it on the machine that will run the check.

## Useful commands

```sh
# Extended suite, with optional repeated runs
bun bench/stt-suite.mjs prepare
bun bench/stt-suite.mjs run --runs 2
bun bench/stt-suite.mjs run all
bun bench/stt-suite.mjs report

# Direct profile on a local model directory
bun bench/profile-stt.mjs --model peel-listen-1 --variant 71mb --device cpu \
  --local temp/peel-listen --threads 8 --runs 3

# Profile a larger model on the suite, limited to eight clips
bun bench/profile-stt.mjs --model fluid-mini --variant default --device cpu \
  --corpus temp/stt-suite/corpus.json --limit 8 --runs 2

# Compare cached loads by reusing a browser profile directory
bun bench/profile-stt.mjs --model peel-listen-1 --variant 71mb --local temp/peel-listen \
  --profile-dir temp/peel-profile --runs 1
```

Profiles and traces are written under `temp/` and are ignored by git. Timing still depends on the host, browser version, power state, and whether `crossOriginIsolated` is true.
