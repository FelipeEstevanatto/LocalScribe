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

- `featureExtraction`, `frontend`, `encoder`, `decoder`, `joint`, `decodeLoop`, and `postprocess` stage timings.
- `decoderRuns`, `decoderIterations`, `jointRuns`, `frontendRuns`, emitted token counts, beam frames and paths, decoder-context cache size, and KV-cache/audio-token notes.
- Pipeline, backend, sample count, and encoded frame count.
- Cold and cached loads (`loadMs`, `cachedLoadMs`), a cached first decode (`cachedDecodeMs`), and a cached engine profile.

The same profile flag works through `AsrClient` and the worker protocol.

## Findings from the first profile run

### Peel Listen 1 71 MB, 11-second JFK clip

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

### Fluid Speech Mini, 11-second JFK clip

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

## Speed changes in the engine

- `AsrEngine` now short-circuits digital silence before running any model graph. Silence returns an empty transcript in near-zero time instead of spending compute on empty audio.
- The generic TDT decoder reuses its frame, target, and target-length tensors across loop iterations instead of allocating and disposing three tensors per step.
- Fluid Speech Mini reuses one frame tensor and buffer instead of copying a new frame array on every decode step.
- Qwen3-ASR and Rumble-2-Flash reuse their per-token decoder input tensors and BigInt arrays instead of allocating new tensors on every generated token.
- Zipformer session creation now opens the encoder, decoder, and joiner in parallel after weights are available.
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
