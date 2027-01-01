# STT benchmark and profiling upgrades

This page covers the benchmark and profiling tools added alongside [Peel Listen 1](peel-listen-1.md). The goal is to separate correctness from speed, expose where time goes inside the engine, and catch optimizations that help one clip or model while hurting another.

## Vein and long recordings

[Vein's M4 Pro trial](https://github.com/AidenGeunGeun/Vein/blob/main/docs/evidence.md) took 10.3 seconds for a 55-minute Korean class with Cohere Transcribe 2. The engines were loaded and the audio was already in memory. Vein splits encoder work across Metal and the Apple Neural Engine. Its [decoder](https://github.com/AidenGeunGeun/Vein/blob/main/docs/metal-kernels.md) processes up to 16 independent segments together to reuse weights. The measured cost per token fell from 0.64 ms at one segment to 0.12 ms at 16.

LocalScribe defaults to **Automatic** for batch decoding on WebGPU with Cohere 2, Nano and the FP32 decoder variants of Parakeet Redux and Ultra. Phonon supports Automatic on CPU and WebGPU. Fluid Mini uses Automatic batching on WebGPU and offers manual batching on CPU. The [selection policy](../src/asr/batch-policy.ts) uses reported RAM, CPU cores, mobile status, adapter limits and shader support. These hints cannot establish available GPU memory or guarantee the fastest size. Automatic starts conservatively when hints are missing, caps Cohere at 16 and TDT models at eight, and stays serial on fallback adapters or very low memory devices. A failed batch retries only unfinished rows in smaller groups, down to one. The reduced limit lasts for that model in the current session. Manual settings override this behavior.

For Cohere, the [pinned Nano decoder](https://huggingface.co/onnx-community/cohere-transcribe-2.0-nano-ONNX/tree/772ddbc4c50b683b944afd58dc48e1bbc9040797/onnx) and the full decoder assume one segment. We [adapt the graphs in memory](../src/asr/cohere-batch.ts) at load time. The decoder comparisons below ran each encoder serially. The app now also [batches compatible encoder inputs](#cohere-and-parakeet-on-webgpu). GPU copies pack up to 16 outputs into one buffer, with a cross-attention mask to exclude padding. Each row has its own end token and token limit. Segment boundaries, order and resume checkpoints stay the same.

| Input | Model | Serial | Batch 2 | Batch 4 | Batch 8 | Speedup at 8 | WER in every run |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 24 clips | Full Q4F16 | 32.18 s | 21.74 s | 14.33 s | 10.00 s | 3.22× | 10/470 (2.13%) |
| 24 clips | Nano Q4 | 18.63 s | 11.56 s | 7.81 s | 5.71 s | 3.26× | 18/470 (3.83%) |
| 302.64 s file | Full Q4F16 | 36.70 s | 21.56 s | 14.17 s | 11.32 s | 3.24× | 27/651 (4.15%) |
| 302.64 s file | Nano Q4 | 21.22 s | 12.60 s | 8.16 s | 6.09 s | 3.49× | 42/651 (6.45%) |

Edge 159 on NVIDIA Ampere, automatic language detection, verbatim output. The first two rows average two passes with rotated batch sizes over 12 English and 12 Brazilian Portuguese FLEURS clips (226.94 s total). Other GPU work overlapped part of the first full-model pass. The last two rows use one pass over ten silence-split segments from the English long fixture. Times cover warm feature extraction through decoded text, excluding file I/O, segmentation, model loading and UI. On the long file, batching cut decoder calls from 974 to 202 for full and 962 to 203 for Nano. Every segment matched the original decoder text exactly. Other recordings, devices and settings may differ. Select Off on memory-constrained devices or for quicker first-segment feedback.

A separate pass compared the largest settings to a fresh serial baseline. All transcripts again matched exactly. With a limit of 16, the 24 clips ran in groups of 16 and eight. The long file fit into a single group of ten. Both models needed just 121 decoder calls for that file. The app only batches segments from the same file.

| Input | Model | Serial | Limit 8 | Limit 16 | Best speedup |
| --- | --- | ---: | ---: | ---: | ---: |
| 24 clips | Full Q4F16 | 30.97 s | 9.52 s | 8.54 s | 3.62× |
| 24 clips | Nano Q4 | 18.57 s | 5.76 s | 5.09 s | 3.65× |
| 302.64 s file | Full Q4F16 | 36.30 s | 11.30 s | 8.61 s | 4.22× |
| 302.64 s file | Nano Q4 | 20.79 s | 6.02 s | 4.29 s | 4.85× |

The benchmark tracked WebGPU buffers created and explicitly destroyed across both decoder sessions. The high-water mark on the long file rose from 1,985 to 2,288 MiB for full and from 1,120 to 1,405 MiB for Nano. These figures include pooled buffers and both decoder graphs. Physical GPU memory and the single-session app footprint may differ. The first 24-clip full-model run with a limit of 16 prewarmed both batch sizes. Subsequent wide runs warmed only the serial and two-segment paths.

### Transcription screen check

[The browser test](../tests/browser/browser-cohere-batch.mjs) ran the 302.64 s WAV through the transcription screen once with batching off and once with Automatic. It checked the worker request sizes and compared every timestamped row and the entire final transcript. All five models matched their own serial results exactly. The browser reported 16 logical cores, 32 GB of device memory, shader-f16 and a 2 GiB maximum buffer size.

| Model | Automatic limit | Actual batch sizes | Serial | Automatic | Speedup |
| --- | ---: | --- | ---: | ---: | ---: |
| Cohere 2 Q4F16 | 16 | 10 | 34.22 s | 10.40 s | 3.29× |
| Cohere Nano Q4 | 16 | 10 | 20.60 s | 5.75 s | 3.58× |
| Parakeet Redux FP32 decoder | 8 | 8, 2 | 5.49 s | 3.21 s | 1.71× |
| Parakeet Ultra FP32 decoder | 8 | 8, 2 | 5.66 s | 3.21 s | 1.76× |
| Phonon WebGPU | 8 | 8, 5 | 24.87 s | 22.16 s | 1.12× |

Fluid Mini on CPU matched all ten timestamped rows and the full transcript with groups of eight and two. Serial took 38.94 s and batching took 44.91 s. In reverse order batching took 44.39 s and serial took 44.36 s. With no consistent gain on the long file, Automatic stays serial for Mini on CPU. Manual batching is available.

These are app decode times after model preparation. They include streamed reads, segment planning, worker transfers and UI updates. The standalone benchmark decodes audio into memory first. Its cuts differ from the streaming path by up to 0.86 s on this fixture, so compare accuracy within each path. Two Nano rows differed when comparing across paths.

Run [the benchmark](../bench/cohere-batch.mjs) with the pinned catalog files under `temp/cohere-trial/full` and `temp/nano`, preserving the `onnx/` subdirectories. It reads the map manifests in `temp/perf/map/` or `en-long-5min` in `temp/stt-suite/corpus.json` and writes timings, per-segment text and differences to `temp/cohere-trial/`.

```sh
bun bench/cohere-batch.mjs full 24 2
bun bench/cohere-batch.mjs nano 24 2
bun bench/cohere-batch.mjs full long 1
bun bench/cohere-batch.mjs nano long 1
bun bench/cohere-batch.mjs full 24 1 wide
bun bench/cohere-batch.mjs nano 24 1 wide
bun bench/cohere-batch.mjs full long 1 wide
bun bench/cohere-batch.mjs nano long 1 wide
bun tests/browser/browser-cohere-batch.mjs
bun tests/browser/browser-cohere-batch.mjs full
```

### Other decoders

The [transducer benchmark](../bench/transducer-batch.mjs) uses the same map audio. It runs the app's batched implementation for Parakeet FP32 on WebGPU and for Fluid Mini and Phonon on both backends. For the other trials it groups requests at the ONNX session boundary in the benchmark only. Each segment keeps its own token history. This decoder benchmark keeps encoder calls serial. The [TDT implementation](../src/asr/tdt-batch.ts) packs recurrent state by layer and removes completed rows from subsequent decoder steps.

| Parakeet, WebGPU encoder and FP32 CPU decoder | Serial | 2 | 4 | 8 | Decoder calls, serial to 8 | WER |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Redux | 4.18 s | 3.14 s | 2.70 s | 2.60 s | 1,325 to 243 | 28/470 (5.96%) |
| Ultra | 4.13 s | 3.17 s | 2.72 s | 2.53 s | 1,151 to 216 | 20/470 (4.26%) |

Two passes in opposite order on the 24 English and Brazilian Portuguese clips, after a one-clip warm-up. Times cover feature extraction through decoded text. Every segment and word timing matched serial. These are local runs on the same Edge 159 and NVIDIA Ampere machine. Other work on the machine can affect timings, especially the first pass.

| Trial kept serial | Input | Serial | Batched | Reason |
| --- | --- | ---: | ---: | --- |
| Ultra W4A8, INT8 decoder | 24 clips, WebGPU encoder | 4.60 s | 3.60 s at 8 | Two transcripts and three word-timing lists changed. Errors fell from 20 to 19, but results depended on neighboring clips. |
| Peel Listen 71 MB | 8 English clips, CPU | 1.64 s | 1.21 s at 4 | One transcript changed, from 10 total errors to 9. The app already groups hypotheses within a clip. |
| Nemotron Streaming | 4 English clips, CPU | 27.56 s | 27.66 s at 4 | Decoder and joint time fell from 518 to 331 ms, but the encoder dominated. All transcripts matched. |
| Redux FP32 | 8 English clips, CPU | 8.93 s | 8.64 s at 8 | Total time varied from 8.36 to 9.42 s across sizes. No consistent gain. |
| Ultra W4A8 | 8 English clips, CPU | 8.98 s | 8.58 s at 8 | One timing list changed. |

The exploratory rows are single passes. Some CPU and WebGPU trials overlapped.

### Fluid Mini and Phonon

The [graph rewrite](../src/asr/tdt-graph.ts) changes the fixed dimension of one to a symbolic batch dimension at load time. Recurrent states use axis 1. Other tensors use axis 0. The app keeps the original cached files, weights, quantization and operators. Phonon has a fused decoder and joint. Mini runs the predictor only for segments that need a new token, then runs the joint for all active segments.

The benchmark compares the original fixed graphs with the app's batched graphs on the same warm encoder. It measures the total from feature extraction through text, plus time inside the decoder and joint sessions. Loading, warmup and audio file decoding are excluded. Mini uses the 12 English FLEURS clips (86.18 s). Phonon adds 12 Brazilian Portuguese clips (226.94 s total).

| Model and encoder | Serial | 2 | 4 | 8 | Decoder and joint time, serial to 8 | WER |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fluid Mini CPU | 13.88 s | 16.32 s | 14.24 s | 13.34 s | 0.56 to 0.20 s | 6/203 (2.96%) |
| Fluid Mini WebGPU | 24.05 s | 23.80 s | 23.24 s | 22.88 s | 0.63 to 0.18 s | 6/203 (2.96%) |
| Phonon CPU | 65.88 s | 63.11 s | 63.03 s | 61.64 s | 1.79 to 0.49 s | 24/470 (5.11%) |
| Phonon WebGPU | 18.30 s | 17.03 s | 16.56 s | 16.46 s | 2.07 to 0.57 s | 24/470 (5.11%) |

Tests ran in Edge 159 with NVIDIA Ampere and eight WASM threads. The Phonon CPU row is a single pass. Other rows average two passes in opposite order. Mini CPU times varied, especially at batch 2 (13.96 and 18.68 s). Batch 8 beat serial in both passes. Text and word timings matched the serial graphs on every clip. At eight segments, Mini made 220 decoder and joint calls instead of 879. Phonon made 316 instead of 1,720. Only a small fraction of Mini's total time was spent decoding, so the full transcription improved less than the decoder.

Use pinned app assets in the directories listed at the top of the script. The results include clip text, timings, decoder calls and all changed row indices.

```sh
bun bench/transducer-batch.mjs mini 12 2 webgpu
bun bench/transducer-batch.mjs phonon 24 2 webgpu
bun bench/transducer-batch.mjs mini 12 2
bun bench/transducer-batch.mjs phonon 24 1
bun tests/browser/browser-cohere-batch.mjs mini --cpu
bun tests/browser/browser-cohere-batch.mjs mini --cpu --reverse
bun tests/browser/browser-cohere-batch.mjs phonon
bun bench/transducer-batch.mjs redux 24 2 webgpu
bun bench/transducer-batch.mjs ultra-fp32 24 2 webgpu
bun bench/transducer-batch.mjs ultra 24 1 webgpu
bun bench/transducer-batch.mjs peel 8 1
bun bench/transducer-batch.mjs nemotron 4 1
bun bench/transducer-batch.mjs redux 8 1
bun bench/transducer-batch.mjs ultra 8 1
bun tests/browser/browser-cohere-batch.mjs redux
bun tests/browser/browser-cohere-batch.mjs ultra
```

### Encoder batching

[The encoder benchmark](../bench/encoder-batch.mjs) keeps decoder groups at eight segments and varies the encoder independently. Size 1 uses the original fixed encoder. Larger sizes group similar lengths within those eight clips, pad to the longest in each group and restore input order before decoding. Times cover feature extraction through final text. The runner warms each graph and records encoder calls, frame counts, text and word timestamps in `temp/encoder-trial/`.

| Model and device | Clips | Serial encoder | 2 | 4 | 8 | Word errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fluid Mini WebGPU | 12 | 28.81 s | 19.27 s | 16.92 s | 18.09 s | 6/203 |
| Fluid Mini CPU | 12 | 12.17 s | 10.96 s | 11.63 s | 12.77 s | 6/203 |
| Phonon WebGPU | 24 | 17.00 s | 17.34 s | 18.96 s | 23.08 s | 24/470 |
| Phonon CPU | 8 | 17.78 s | 14.50 s | 15.54 s | 17.46 s | 5/124 |

All transcripts, word timings, frame and token counts matched the original encoder. The 12-clip set is English FLEURS. Phonon used the first eight English clips on CPU and all 24 English and Brazilian Portuguese clips on WebGPU. These measurements are from Edge 159, NVIDIA Ampere and eight WASM threads. Mini WebGPU averages two passes in opposite order. Serial varied from 23.50 to 34.13 s, while batch 4 took 15.86 and 17.98 s. The other rows are single passes.

In the app, Mini took 54.67 s on the 302.64 s recording with batching off and 43.66 s with Automatic on WebGPU (20.1% less time). That comparison includes both encoder and decoder batching. On CPU, the same Mini recording took 39.97 s with batching off and 39.46 s with manual decoder limit 8 and encoder limit 2. The complete transcript and all ten timestamped rows matched on both devices. The small CPU difference leaves the default unchanged.

[Mini's graph](../src/asr/mini-encoder-graph.ts) uses the existing length mask and dynamic attention shapes. The app groups up to four encoder rows on WebGPU and two on CPU when batching is enabled. Its frontend still processes individual recordings. Phonon needs new masks after intermediate subsampling, before depthwise convolution and at attention scores. Padding added 43% more frames at batch 8 on WebGPU. Two follow-up CPU passes in opposite order put Phonon pairs at 16.84 and 14.62 s, versus 16.36 and 15.38 s serial. The average saving was under 1%, and the faster setting changed between passes. The [masked Phonon encoder](../bench/encoder-graphs.mjs) stays in the benchmark. The app retains serial Phonon encoding and batched decoding on both devices.

```sh
bun bench/encoder-batch.mjs mini 12 webgpu 2
bun bench/encoder-batch.mjs mini 12 wasm
bun bench/encoder-batch.mjs phonon 24 webgpu
bun bench/encoder-batch.mjs phonon 8 wasm
bun bench/encoder-batch.mjs phonon 8 wasm 2 1,2
bun tests/browser/browser-cohere-batch.mjs mini
bun tests/browser/browser-cohere-batch.mjs mini --cpu
```

#### Cohere and Parakeet on WebGPU

These runs isolate encoder batching. The decoder already processes up to 16 segments for [Cohere](../bench/cohere-batch.mjs) and eight for [Parakeet](../bench/encoder-batch.mjs). Times cover warm feature extraction through final text in Edge 159 on NVIDIA Ampere. They exclude loading, audio decoding, segmentation and UI. The short set averages two passes in opposite order on 12 English and 12 Brazilian Portuguese FLEURS clips (226.94 s). The long set uses ten segments from the same 302.64 s English WAV in a single pass. The app only combines segments from one file.

| Model | Input | Serial encoder | Up to 2 | Up to 4 | Up to 8 | Word errors at every size |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Cohere Nano Q4 | 24 clips | 4.368 s | 3.641 s | 3.396 s | 3.576 s | 18/470 |
| Cohere Full Q4F16 | 24 clips | 7.943 s | 7.101 s | 6.998 s | | 10/470 |
| Parakeet Redux FP32 decoder | 24 clips | 2.696 s | 2.418 s | 2.203 s | | 28/470 |
| Parakeet Ultra FP32 decoder | 24 clips | 2.669 s | 2.283 s | 2.327 s | | 20/470 |
| Cohere Nano Q4 | Long WAV | 4.892 s | 4.579 s | 4.228 s | 3.970 s | 42/651 |
| Cohere Full Q4F16 | Long WAV | 8.142 s | 7.716 s | | | 27/651 |
| Parakeet Redux FP32 decoder | Long WAV | 2.761 s | 2.836 s | 3.285 s | | 39/651 |
| Parakeet Ultra FP32 decoder | Long WAV | 2.752 s | 2.818 s | 3.144 s | | 41/651 |

All segment transcripts matched the serial encoder exactly. Parakeet word timestamps also matched. Cohere does not return word timestamps here. The checks cover these recordings and this device.

[The Cohere encoder rewrite](../src/asr/cohere-encoder.ts) masks padding before subsampling and depthwise convolutions and excludes padded attention keys. It keeps valid frames on the GPU and restores the original order for decoding. The app caps Nano at four (22.2% less time on short clips and 13.6% less on the WAV) and Full at two (10.6% and 5.2%). The adapter's storage buffer limit can lower both. Nano at eight saved another 0.26 s on the WAV but raised peak tracked buffers from 2,972 to 4,416 MiB. Full at four saved 0.10 s on short clips with about 820 MiB more tracked buffers on the first pass. These figures include both benchmark sessions and pooled allocations.

[Parakeet](../src/asr/parakeet-encoder.ts) already accepts a batch and valid lengths. Padding by length alone changed some transcripts and timestamps, even when the total error count stayed the same. The WebGPU softmax kernel chooses a vector width of one, two or four from the encoded length. Grouping only rows with the same width preserves the reduction order. The longest row can be at most 1.5 times the shortest. Redux used 14 encoder calls instead of 24 with a limit of four (18.3% less time). Ultra used 15 calls with a limit of two (14.5% less time).

The 26-33 s Parakeet segments took longer in pairs or groups of four. A second experiment started the first long encode during feature extraction for the other rows. Across two passes in opposite order, pairs still took 2.2% longer on Redux and 5.5% longer on Ultra. With the streamed cuts, pairs took 0.8% longer on Redux and 4.0% less time on Ultra. There was no consistent gain, so the app keeps serial encoding above 256 encoded steps (about 20.5 s). It still batches decoding. This cutoff separates the two tested length ranges and is a heuristic. With the normal 30 s segment target, most files will only use decoder batching on Parakeet.

Numeric Parakeet sizes bypass the duration cutoff for comparison. Use `app` to test the actual selection policy. Use `stream` for the app's streamed cuts, `--drift` to compare encoder outputs, or `--unaligned` to reproduce the unsafe padding experiment. A text or word timing difference fails the run.

```sh
bun bench/cohere-batch.mjs nano 24 2 encoder
bun bench/cohere-batch.mjs full 24 2 encoder 1,2,4
bun bench/cohere-batch.mjs nano long 1 encoder
bun bench/cohere-batch.mjs full long 1 encoder 1,2
bun bench/encoder-batch.mjs redux 24 webgpu 2 1,2,4
bun bench/encoder-batch.mjs ultra 24 webgpu 2 1,2,4
bun bench/encoder-batch.mjs redux long webgpu 1 1,2,4
bun bench/encoder-batch.mjs ultra long webgpu 1 1,2,4
bun bench/encoder-batch.mjs redux 24 webgpu 1 app
bun bench/encoder-batch.mjs ultra 24 webgpu 1 app
bun bench/encoder-batch.mjs redux stream webgpu 1 app
bun bench/encoder-batch.mjs ultra stream webgpu 1 app
```

#### Shorter Parakeet chunks

[The chunk benchmark](../bench/parakeet-chunks.mjs) changes the target silence cut while keeping the app's FP32 decoder limit at eight. It uses the normal WebGPU encoder policy for Redux and Ultra. Times include streamed reads, segmentation, feature extraction, encoding and decoding after warm-up. Model loading, the initial file fetch, worker transfers and UI are excluded. Each time is the mean of two passes in opposite order in Edge 159 on NVIDIA Ampere.

| Target | Segments | Redux calls | Redux time | Redux errors | Ultra calls | Ultra time | Ultra errors |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 s | 10 | 10 | 2.883 s | 40 | 10 | 2.746 s | 42 |
| 20 s | 15 | 13 | 2.973 s | 49 | 13 | 2.813 s | 57 |
| 18 s | 17 | 8 | 3.833 s | 41 | 10 | 2.611 s | 49 |
| 16 s | 19 | 9 | 2.932 s | 46 | 12 | 2.777 s | 56 |
| 15 s | 21 | 9 | 2.877 s | 48 | 14 | 2.823 s | 63 |
| 12 s | 27 | 13 | 3.186 s | 43 | 17 | 3.070 s | 43 |
| 10 s | 27 | 11 | 3.030 s | 59 | 17 | 3.116 s | 42 |
| 8 s | 33 | 13 | 2.935 s | 33 | 18 | 2.953 s | 36 |

Calls count encoder invocations. Errors count substitutions, insertions and deletions across all 651 reference words, ignoring case and punctuation. The 302.64 s WAV repeats 12 English FLEURS clips three times with 450 ms gaps. Actual cuts move with pauses. Redux at 18 s had a slow first run (4.69 s vs 2.98 s). Both runs are included.

No shorter target improved both time and error count at the default decoder limit. At 8 s, batching reduced Redux encoder calls from 33 to 13 and Ultra calls from 33 to 18. The corresponding serial encoder checks took 3.506 s and 3.379 s. The extra segments still cost enough to exceed the 30 s baseline.

A second sweep kept the default 30 s target at eight decoder rows and allowed up to 16 decoder rows for shorter targets. The encoder caps stayed at four for Redux and two for Ultra. These savings include the change in decoder limit.

| Target | Segments | Redux calls | Redux time | Redux errors | Ultra calls | Ultra time | Ultra errors |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 s | 10 | 10 | 2.819 s | 40 | 10 | 2.781 s | 42 |
| 19 s | 16 | 9 | 2.685 s | 31 | 11 | 2.525 s | 41 |
| 17 s | 18 | 8 | 2.782 s | 52 | 11 | 2.607 s | 57 |
| 14 s | 21 | 8 | 2.817 s | 45 | 13 | 2.683 s | 63 |
| 9 s | 30 | 10 | 2.602 s | 39 | 17 | 2.769 s | 60 |
| 8 s | 33 | 11 | 2.590 s | 33 | 18 | 2.758 s | 36 |

Redux saved 8.1% at 8 s. Ultra saved 9.2% at 19 s. Both had fewer errors on this file, though normalized transcripts differed from the 30 s results by 19 and 25 word edits respectively. For every fixed set of cuts in both sweeps, the batched and serial encoders produced identical transcripts and word timestamps.

Two further checks used the in-memory silence splitter on different recordings. Each joined 12 clips with 450 ms gaps. English used STT suite clips 12 through 23 (111.47 s, 256 words). Portuguese used the Brazilian Portuguese map set (145.71 s, 267 words). Cells show mean elapsed time and word errors. The decoder limit was eight at 30 s and 16 at shorter targets.

| Model and recording | 30 s | 19 s | 9 s | 8 s |
| --- | ---: | ---: | ---: | ---: |
| Redux English | 1.050 s / 8 | 1.112 s / 9 | 1.046 s / 10 | 0.969 s / 13 |
| Redux Portuguese | 1.332 s / 20 | 1.348 s / 19 | 1.208 s / 24 | 1.106 s / 22 |
| Ultra English | 1.048 s / 7 | 1.085 s / 6 | 1.077 s / 7 | 1.037 s / 10 |
| Ultra Portuguese | 1.356 s / 14 | 1.229 s / 17 | 1.242 s / 16 | 1.233 s / 18 |

**Keep the 30 s default for both models.** Redux at 8 s added five English and two Portuguese errors. Ultra at 19 s added three Portuguese errors. Shorter cuts changed the words even when the total error count improved. At fixed cuts, the serial and batched encoder outputs again matched in text and word timings.

Run the following commands for both `redux` and `ultra`. The benchmark uses the existing pinned FP32 decoder files and local STT suite and map fixtures. The `--verify` pass disables encoder batching at each target and fails if segment boundaries, text or word timings change at the same target. Results under `temp/encoder-trial/` include raw outputs, encoder group sizes, timings and error counts.

```sh
bun bench/parakeet-chunks.mjs redux stream 2 30,20,18,16,15,12,10,8 --verify
bun bench/parakeet-chunks.mjs redux stream 2 30,19,17,14,9,8 --wide --verify
bun bench/parakeet-chunks.mjs redux en 2 30,19,9,8 --wide --verify
bun bench/parakeet-chunks.mjs redux pt 2 30,19,9,8 --wide --verify
```

### Segment planning

One change applies across recognizers today. To reduce memory traffic during [segment planning](../src/asr/audio.ts), decoded recordings now compute energy only near candidate cuts and reuse one prefix array. A 55-minute recording at 16 kHz with a 30-second target needs about 4 KB of energy storage, down from 2.64 MB. The streamed WAV path already reads bounded windows. No audio is dropped.

Run [`bun bench/segment-planning.ts`](../bench/segment-planning.ts) on each revision. Bun 1.5.0, 55 minutes of seeded noise with quiet gaps, one warm-up and 11 timed plans per target. These medians cover planning alone. They do not measure inference or end-to-end transcription.

| Target | Segments | Before | Windowed |
| --- | ---: | ---: | ---: |
| 15 s | 236 | 41.8 ms | 14.3 ms |
| 25 s | 134 | 45.1 ms | 7.9 ms |
| 30 s | 118 | 42.6 ms | 7.3 ms |

The segment starts matched for every target on the synthetic input and the STT suite's three long English recordings. Very close energy ties may resolve differently because the new sums start at the search window.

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
