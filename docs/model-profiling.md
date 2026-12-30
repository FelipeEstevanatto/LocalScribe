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
- Detector and recognizer tensors now use separable bilinear sampling written directly into the CHW planes. Real-document OCR results stayed identical, and crop preparation dropped to roughly 1.6 to 1.9 ms median.

Batched recognition was also tried: crops were width-sorted and padded into groups of eight. ONNX Runtime WebAssembly ran the padded batches slower (small median 290 ms versus 143.5 ms, CER 3.823% versus 3.501%), so batching was rejected and the sequential path kept.

### OCR regression baseline

The committed baseline is `bench/results/ocr-regression-baseline.json`, captured on Edge 159 with an RTX 3060 Ti over 22 real document crops from seven source images, one warm-up and three measured runs:

| Model | Wall median | p90 | Preprocess | Detect | Postprocess | Crop | Recognize | CTC | CER | Exact lines | Numbers |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PP-OCRv6 tiny | 50.2 ms | 93.9 ms | 3.88 ms | 19.4 ms | 2.76 ms | 1.62 ms | 20.6 ms | 1.64 ms | 4.238% | 9 / 22 | 40 / 51 |
| PP-OCRv6 small | 157.4 ms | 255.5 ms | 4.46 ms | 46.08 ms | 2.68 ms | 1.90 ms | 96.23 ms | 4.55 ms | 3.501% | 12 / 22 | 44 / 51 |

Recognition and detection dominate runtime. Postprocessing and crop preparation are each a few milliseconds, so further OCR speedups need a different recognizer or a runtime with faster batch support. `ocr-regression.mjs check` fails when median wall time exceeds the baseline by more than 15% plus 5 ms, p90 exceeds 25% plus 10 ms, or CER rises by more than 0.5 percentage points.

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

The default fixture is the committed `public/home-directory.jpg` screenshot (1440x900). Profiles now record requested device, actual device, precision, pipeline kind, and whether a WebGPU failure forced a CPU fallback. A two-run baseline on Edge 159 and an RTX 3060 Ti measured:

| Task | Model | Requested / actual | Wall median | p90 | Main stages | Output check |
| --- | --- | --- | ---: | ---: | --- | --- |
| Background removal | BiRefNet-lite 512, FP16 | WebGPU / WebGPU | 1334.5 ms | 1471.7 ms | preprocess 36.4 ms, network 1273.8 ms, postprocess 24.2 ms | digest stable; the UI screenshot's cutout is fully transparent |
| Object detection | D-FINE Nano, Q8 | WebGPU / WebGPU | 1281.3 ms | 1300.8 ms | inference 1281.2 ms | 1 keyboard box, score 0.717 |
| OCR | PP-OCRv6 small, FP32 | WebGPU / WebGPU | 2172.0 ms | 2450.6 ms | preprocess 29.0 ms, detect 357.8 ms, postprocess 28.2 ms, crop 28.1 ms, recognize 1668.0 ms, CTC 59.5 ms | 84 lines, stable text digest |

All three tasks are model-inference bound, and all stayed on the requested WebGPU path with no fallback. OCR recognition dominates the screenshot workload. Use `--image` with a product photo when evaluating background-removal quality specifically. `vision-regression.mjs check --runs 2` passed against the baseline with stable digests.

### Precision sweeps

`bench/vision-sweep.mjs` runs `profile-vision.mjs` across each task's available precision variants and compares speed and output fingerprints:

```sh
bun bench/vision-sweep.mjs --tasks object-detection,depth-estimation,image-classification,image-segmentation
```

Results are stored in `bench/results/vision-sweep.json`. On Edge 159 / RTX 3060 Ti:

| Task | FP32 | FP16 | Q8 | Decision |
| --- | ---: | ---: | ---: | --- |
| Object detection | 152.6 ms | falls back to FP32 WASM | 1707.1 ms | Q8 default kept; FP32 is faster but changes the detection boxes and cannot replace the baseline silently |
| Depth estimation | 219.4 ms | 225.6 ms | 2185.5 ms | FP32 default kept; FP16 output mean shifted from 111.5 to 116.9 |
| Image classification | 29.6 ms | 34.0 ms | 261.0 ms | FP32 default already fastest; Q8 misclassified the screenshot as a violin |
| Image segmentation | 647.5 ms | 588.1 ms | 1242.1 ms | FP16 default adopted: exact mask digest and labels match FP32 while 9% faster and half the download |

Only the segmentation change kept the exact same output fingerprint. Other precision defaults were left unchanged so the vision regression contract does not change silently.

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

Repair regression checks are stored in `bench/results/repair-regression-baseline.json`:

```sh
bun bench/repair-regression.mjs capture
bun bench/repair-regression.mjs check
bun bench/repair-regression.mjs capture --wer
```

The committed 11-second `--wer` baseline on Edge 159 measured DeepFilterNet3 at 2348.9 ms (13.27 dB SI-SDR, WER 0%), DPDFNet2 at 3201.6 ms (14.70 dB, WER 0%), and Voice Isolator at 1746.1 ms (15.28 dB, WER 0%). Worker and model times are summed across parallel chunk workers, so they can exceed wall time. `check` compares wall speed, backend, SI-SDR within 0.5 dB, output RMS tolerance, and stored WER within 5 percentage points. `--wer` saves 11-second denoised JFK clips, scores them with the persistent ASR profile, and records WER in the baseline.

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

A 3-second SCNet run on WebGPU completed in 377.7 ms total (365.4 ms in the separation pass, 359.9 ms in the GPU pass, 5.5 ms overlap-add, 7.94x real time) with finite stems and valid lengths. With `--cpu-transforms`, the same 3-second clip was 3,141.3 ms: STFT 75.6 ms, standard ONNX Runtime inference 2,948.8 ms, and iSTFT 77.9 ms. The custom GPU transform path is therefore about 8x faster end to end on this machine; the CPU-transform mode exists to expose individual stages.

Profiles now record the actual backend, transform pipeline (`scnet-gpu`, `mel-spectral-gpu`, `ort-webgpu-cpu-transforms`, and so on), whether a custom GPU transform ran, and whether it fell back. Quality records finite samples, mix reconstruction error, and stem RMS. `bench/separation-regression.mjs capture` and `check` use `bench/results/separation-regression-baseline.json`; the SCNet WebGPU baseline is 388.1 ms with `scnet-gpu`, zero mix error, and a passing check that fails if fallback, speed, or stem RMS drifts.

## Documents and PDFs

[`bench/profile-documents.mjs`](../bench/profile-documents.mjs) profiles the direct PDF pipeline without the UI:

```sh
bun bench/profile-documents.mjs --pdf temp/perf/fixtures/docs/text-30p.pdf --pages 30 --runs 2 --ocr
```

It records PDF open, metadata read/preview, per-page rasterization (with page timings), image-to-PDF rebuild, metadata stripping, optional OCR handoff, heap, browser/GPU environment, histograms, and bootstrap confidence intervals for wall times. OCR is optional because rendering a text PDF to pixels and running OCR is much heavier than PDF rendering and metadata work; use the `temp/perf/fixtures/docs` fixtures generated by `bench/doc-fixtures.ts`. A 3-page text PDF trial measured 7.9 ms open, 269.4 ms metadata preview, 337.9 ms page rendering, 697.2 ms image-to-PDF rebuild, 5.3 ms metadata strip, and 2942.9 ms for optional OCR of 31 lines.

## Audio effects and DSP

[`bench/profile-audio-effects.mjs`](../bench/profile-audio-effects.mjs) profiles the non-model Audio studio paths directly on a deterministic stereo clip:

```sh
bun bench/profile-audio-effects.mjs --seconds 10 --runs 3
```

It reports wall time, real-time factor, output hash/RMS/duration, heap, histograms, and bootstrap median confidence intervals for gain/fades/loudness/limiter, denoise/reverb/voice/rumble, pitch/tempo, de-muffle, A-SPADE declipping, and waveform envelope generation. A 3-second trial measured 46.2 ms for gain/fades/loudness/limiter, 124.6 ms for denoise plus reverb, voice filter, and rumble, 39.4 ms for pitch and tempo, 35.0 ms for de-muffle, 25276.6 ms for A-SPADE on a heavily clipped 2-second segment, and 6.6 ms for waveform envelope generation. The profile makes the A-SPADE edge case visible; a follow-up optimization should cap iterations or detect dense clipping before running every frame.

## Shared reporting and interpretation

- New profilers emit `schema: 1`, a `host` block with OS, CPU model and memory, browser/GPU metadata, and usually a browser heap snapshot.
- Wall-time summaries include bootstrap 95% median confidence intervals, raw runs, and histograms so tails and drift are visible.
- `bench/ab.mjs --a "<command>" --b "<command>" --rounds N` interleaves two shell commands and reports paired median differences with confidence intervals for drift-resistant A/B checks.
- `bench/models-stt.mjs --profile-dir <dir>` keeps a persistent browser profile; `tts-suite score` uses it under `temp/tts-suite/asr-profile` so incremental scoring does not repeat the full Parakeet load and download.
- Regression checks use relative speed budgets and absolute floors to tolerate timer noise while catching regressions.
- Direct profilers exclude UI work, worker startup overhead where the profiler calls the engine in-page, and download time on warm runs. Use the UI-based map and suite tools for end-to-end timings.
