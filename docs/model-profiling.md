# Model profiling: OCR, vision, speech repair and separation

This page covers the direct profilers and regression checks added for the non-speech model tools. They follow the same pattern as the STT and TTS profilers: run the engine directly without UI overhead where possible, record per-stage timings and repeated-run percentiles, include browser and GPU metadata, and write a compact JSON summary under `temp/perf/results/`.

## OCR

[`bench/profile-ocr.mjs`](../bench/profile-ocr.mjs) profiles PP-OCRv6 tiny or small on the real document crops from `bench/paddle-real.mjs` by default, or on generated text images with `--source synthetic`.

```sh
bun bench/profile-ocr.mjs --model small --runs 3 --trace temp/ocr-trace.json
bun bench/profile-ocr.mjs --model tiny --source synthetic --runs 2
bun bench/ocr-regression.mjs capture
bun bench/ocr-regression.mjs check
```

`runOcr` now fills an optional `OcrProfile` record with preprocessing, detection, region postprocessing, crop preparation, recognition, and CTC decoding times, plus box and line counts. The profiler also records image decode time, JavaScript heap, wall percentiles, histograms, and a quality summary: CER, exact line count, numeric token matches, and CER by language. `--randomize <seed>` shuffles image order. `--trace <file>` saves a Chrome trace with V8 CPU samples.

Two safe hot-path changes came out of this profile:

- `findTextRegions` previously allocated `[dx, dy]` pair arrays inside the per-pixel flood fill. Explicit neighbor checks remove that allocation while preserving the same scan order and geometry.
- Detector tensor construction now precomputes bilinear source coordinates once per x and y and writes the three CHW planes directly. It preserves the original sampling and normalization math (verified by zero-edit OCR on real crops).

### OCR regression baseline

The committed baseline is `bench/results/ocr-regression-baseline.json`, captured on Edge 159 with an RTX 3060 Ti over 22 real document crops from seven source images, one warm-up and three measured runs:

| Model | Wall median | p90 | Preprocess | Detect | Postprocess | Crop | Recognize | CTC | CER | Exact lines | Numbers |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PP-OCRv6 tiny | 52.0 ms | 81.6 ms | 4.48 ms | 19.09 ms | 3.19 ms | 3.01 ms | 20.38 ms | 1.75 ms | 4.238% | 9 / 22 | 40 / 51 |
| PP-OCRv6 small | 143.5 ms | 255.2 ms | 4.54 ms | 44.44 ms | 2.72 ms | 3.08 ms | 84.78 ms | 4.58 ms | 3.501% | 12 / 22 | 44 / 51 |

Recognition and detection dominate runtime. Postprocessing and crop preparation are each a few milliseconds, so further OCR speedups would need batched crop recognition or a different model rather than more geometry cleanup. `ocr-regression.mjs check` fails when median wall time exceeds the baseline by more than 15% plus 5 ms, p90 exceeds 25% plus 10 ms, or CER rises by more than 0.5 percentage points.

## Vision Studio

[`bench/profile-vision.mjs`](../bench/profile-vision.mjs) runs Transformers.js tasks directly through `runVision` without the worker or UI:

```sh
bun bench/profile-vision.mjs --tasks background-removal,object-detection,ocr --runs 2 --trace temp/vision-trace.json
bun bench/vision-regression.mjs capture --runs 2
bun bench/vision-regression.mjs check
```

`runOnce` accepts an optional `VisionProfile` with total, load, and inference times plus detailed stages. Background removal records processor, network, and mask postprocessing times; OCR passes its `OcrProfile` through; generic Transformers.js pipelines report load and total inference time. The profiler also records image decode time, heap, GPU buffer and submission counters, per-run quality fingerprints, and output histograms.

Quality fingerprints differ by task:

- Background removal and depth: image dimensions, channel mean, alpha statistics, and a SHA-256 prefix of the pixels.
- Object detection: item count, top labels and scores, and a label/score digest.
- OCR: text, line count, and text digest.
- Classification: top labels and scores.
- Segmentation: label/mask summaries.
- Captioning, selection, and scene descriptions: text or mask/area summaries.

`vision-regression.mjs check` enforces the same 15% plus 5 ms median and 25% plus 10 ms p90 budgets, compares output kind and dimensions, requires stable digest output, keeps image means and alpha coverage within tolerance, requires OCR text equality, and checks detection label overlap and class scores. The baseline is stored in `bench/results/vision-regression-baseline.json`.

The default fixture is the committed `public/home-directory.jpg` screenshot (1440x900). A two-run baseline on Edge 159 and an RTX 3060 Ti measured:

| Task | Model | Wall median | p90 | Main stages | Output check |
| --- | --- | ---: | ---: | --- | --- |
| Background removal | BiRefNet-lite 512, FP16 | 1328.5 ms | 1405.4 ms | preprocess 34.3 ms, network 1270.0 ms, postprocess 24.1 ms | digest stable; the UI screenshot's cutout is fully transparent (0% opaque) |
| Object detection | D-FINE Nano, Q8 | 1281.6 ms | 1285.5 ms | inference 1281.6 ms | 1 keyboard box, score 0.717 |
| OCR | PP-OCRv6 small | 1575.8 ms | 1576.6 ms | preprocess 24.1 ms, detect 248.6 ms, postprocess 23.1 ms, crop 38.2 ms, recognize 1188.1 ms, CTC 52.4 ms | 84 lines, stable text digest |

All three tasks are model-inference bound. The OCR task processes dozens of text lines sequentially and recognition dominates; batching recognition crops would be the most plausible vision-side improvement. Use `--image` with a product photo when evaluating background-removal quality specifically. `vision-regression.mjs check --runs 2` passed against the baseline with stable digests.

## Speech repair

[`bench/profile-repair.mjs`](../bench/profile-repair.mjs) exercises A-SPADE declipping, DeepFilterNet3, DPDFNet2, and Inworld Voice Isolator v1.5 directly through `repairSpeech`:

```sh
bun bench/profile-repair.mjs --denoiser deepfilter,dpdf --runs 3 --seconds 9
bun bench/profile-repair.mjs --denoiser isolator --runs 2
```

The profiler injects deterministic white noise at a chosen SNR, reports input and output SI-SDR, and records download, declip, resample, denoise, and demuffle times. Worker protocol results now carry worker elapsed time and model inference time separately, so the profiler can distinguish transfer and scheduling from model work.

A 3-second DeepFilterNet3 run on Edge 159 showed:

| Stage | Median |
| --- | ---: |
| Download (first request) | 4,296.5 ms |
| Denoise wall time | 1,253.2 ms |
| Worker elapsed | 982.8 ms |
| Model inference | 976.0 ms |
| Output SI-SDR | 14.52 dB |

Model inference accounts for nearly all of the worker time. The first request also included the one-time model download.

Voice Isolator v1.5 now keeps its WebGPU worker warm across jobs for 45 seconds instead of creating a worker and reloading the packed 130 MB weights for every repair pass. Aborting still terminates the worker immediately and clears its GPU memory. Subsequent requests reuse the same GPU engine, while simultaneous jobs get separate workers. After one warm-up on the same 3-second clip, two measured Voice Isolator jobs took 265.0 ms median (264.3 to 265.6 ms), with 229.0 ms inside the model and 16.70 dB output SI-SDR, confirming that the worker stayed loaded across calls.

## Stem separation

[`bench/profile-separation.mjs`](../bench/profile-separation.mjs) runs the music worker directly on a deterministic stereo test signal and captures the worker's stage profile:

```sh
bun bench/profile-separation.mjs --variant scnet --device webgpu --runs 2
bun bench/profile-separation.mjs --variant scnet --device wasm --cpu-transforms
bun bench/profile-separation.mjs --variant fp16 --device webgpu --stems --passes 2
```

The worker reports total time, model load time, per-pass times, and stages:

- For CPU spectral transforms, `forwardMs` covers STFT analysis, `inferMs` covers `session.run`, and `inverseMs` covers inverse FFT and overlap-add.
- For GPU transform paths, `gpuRunMs` measures the combined custom GPU transform and model pass, and `overlapMs` measures overlap-add.
- HTDemucs reports `prepareMs`, `inferMs`, and `overlapMs`.

A 3-second SCNet run on WebGPU completed in 377.7 ms total (365.4 ms in the separation pass, 359.9 ms in the GPU pass, 5.5 ms overlap-add, 7.94x real time) with finite stems and valid lengths. With `--cpu-transforms`, the same 3-second clip was 3,141.3 ms: STFT 75.6 ms, standard ONNX Runtime inference 2,948.8 ms, and iSTFT 77.9 ms. The custom GPU transform path is therefore about 8x faster end to end on this machine; the CPU-transform mode exists to expose individual stages. Profiling also records stem RMS and length so a broken or silent separator is obvious.

## Shared reporting and interpretation

- All new profilers record browser user agent, cross-origin isolation, hardware concurrency, GPU adapter details where available, and JavaScript heap when the browser exposes `performance.memory`.
- TTS, OCR, vision, repair, and separation summaries include raw runs plus histograms so tails and outliers are visible.
- Regression checks use relative speed budgets and absolute floors to tolerate timer noise while catching regressions.
- Direct profilers exclude UI work, worker startup overhead where the profiler calls the engine in-page, and download time on warm runs. Use the UI-based map and suite tools for end-to-end timings.
