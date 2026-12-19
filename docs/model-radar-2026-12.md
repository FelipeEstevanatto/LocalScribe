# Browser model trials, December 2026

## Cohere Transcribe 2.0 Nano

**Keep Nano as an option for multilingual dictation.** Nano produced slightly fewer errors in the Transcribe page trial. Parakeet Ultra finished much faster. This small sample cannot establish which model wins across all languages.

The [original model](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano) supports 14 languages. LocalScribe uses the [pinned Q4 ONNX conversion](https://huggingface.co/onnx-community/cohere-transcribe-2.0-nano-ONNX/tree/772ddbc4c50b683b944afd58dc48e1bbc9040797), about 546 MB. The [browser decoder](../src/cohere-nano.ts) supports automatic or manual language selection and verbatim or clean output. It returns segment timestamps. The model's separate word alignment outputs are unused.

### Transcribe page comparison

I ran [the app benchmark](../bench/models-stt.mjs) in headless Edge with WebGPU on the same NVIDIA Ampere device. Each model transcribed the same 24 clean FLEURS clips once with automatic language detection. All 48 runs returned transcripts on the requested backend. The two language columns show the mean word error rate per clip.

| Model | English | Brazilian Portuguese | Decode time for 226.94 s of audio | Initial model load |
| --- | ---: | ---: | ---: | ---: |
| Cohere Nano Q4 | 3.20% | 4.21% | 65.9 s | 67.9 s |
| Parakeet Ultra W4A8 | 4.03% | 4.97% | 3.9 s | 49.9 s |

Decode times sum the app's individually rounded timings. Initial load includes downloading weights and depends on the connection. A separate CPU/WASM run of Nano transcribed the 11-second JFK sample in 4.6 seconds after loading, with zero normalized word errors.

### Direct engine comparison

Use this table for the broader comparison. It bypasses the Transcribe page and has different results even for some of the same files. Compare models within a table.

Mean per-clip word error rate, lower is better. Speed is total clean audio duration divided by total inference time. It excludes model loading. A value of 3.5× means roughly 17 seconds of processing per minute of audio.

| Model | English, 12 clips | Brazilian Portuguese, 12 clips | Added noise, 8 clips | Longer audio, 2 clips | Clean speed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cohere Nano Q4 | 3.64% | 5.05% | 5.53% | 5.48% | 3.5× |
| Parakeet Ultra | 3.20% | 6.48% | 5.10% | 6.10% | 57.3× |
| Phonon-2.5 | 3.20% | 7.70% | 10.60% | 6.10% | 12.3× |
| Qwen3-ASR 0.6B | 6.53% | 13.36% | 10.82% | 11.67% | 2.8× |
| Qwen3-ASR 1.7B | 4.03% | 5.53% | 10.11% | 12.73% | 7.8× |

Nano ran in headless Edge on an NVIDIA Ampere adapter using WebGPU, automatic language detection and verbatim output. This trial used a direct ONNX prototype before integration. Other rows use previous local browser runs with matching reference strings and audio durations. Phonon used a WASM decoder. Warmup and session conditions can differ, so speed comparisons are approximate. The figures are separate from [Cohere's English leaderboard results](https://cohere.com/blog/transcribe-2).

**Test material.** From the [FLEURS validation set](https://huggingface.co/datasets/google/fleurs), English rows 0, 2–12 and Brazilian Portuguese rows 0–9, 11, 13. Score raw references with [wordErrorRate](../src/benchmark.ts). For noise tests, add uniform noise at +10 dB SNR to clips 1, 4, 7 and 10 in each language. For longer audio, join the first eight clips per language with 450 ms gaps. These variations reuse the clean clips. Two additional checks used ten seconds of silence and the bundled JFK sample. Nano returned no text on silence and matched the normalized JFK reference.

**Repeat the end-to-end smoke test** with the dev server running. Use a Playwright browser channel installed on the test machine. Run one device at a time. The first pass downloads weights.

```powershell
$env:BENCH_CHANNEL = "msedge"
$env:BENCH_URL = "http://localhost:5174/transcribe/"
bun bench/models-stt.mjs --model cohere-transcribe-2-nano --device cpu --corpus jfk --runs 1
bun bench/models-stt.mjs --model cohere-transcribe-2-nano --device webgpu --corpus jfk --runs 1
```

For a custom corpus, replace `jfk` with a JSON file containing an array of objects with `file` and `reference` fields. Paths are relative to that file. Save the result before the next run overwrites it.

## Browser trials

Open Models > Model map > Browser trials to compare and select these models. These are local Edge CPU measurements. The small samples are useful for checking integration and estimating speed. Keep the existing defaults pending broader tests.

| Test | Existing model | Candidate | Interpretation |
| --- | --- | --- | --- |
| JFK and FLEURS English validation en_us-0 and en_us-2 | Parakeet Ultra, 3.17% mean WER in 4.3 s | Nemotron 3.5 INT4, 7.62% in 29.0 s | Mean of three clip error rates, total decode time excluding download. Both read JFK correctly. Nemotron shows partial results on files. Live microphone latency is untested. |
| “The quick brown fox jumps over the lazy dog.” | tiny-voca, 58 ms for 3.49 s of audio | Kale INT8, 103 ms for 3.10 s | Warm synthesis. Voice quality needs listening tests. |
| First four seconds of JFK at 48 kHz with seeded noise (77), input SNR 9.97 dB | DeepFilterNet3, 13.45 dB in 1.43 s | DPDFNet2, 20.63 dB in 1.77 s | Full strength with cached weights. Test real calls for loss of speech detail. |
| 800 × 800 canvas, title and two columns of eight identical lines at x=50 and x=425 | PP-OCRv6 Tiny read 17 lines in 0.30 s | PP-DocLayoutV4 found 9 regions in 1.18 s | Warm runs. The detector merged both columns on each row. Use Page layout separately and inspect regions before cropping. |

## Vocal removal

The [HTDemucs](https://github.com/facebookresearch/demucs) worker runs on CPU via WASM. Two tracks and four stems share the [same model](https://huggingface.co/StemSplitio/htdemucs-onnx). The [six-stem export](https://huggingface.co/StemSplitio/htdemucs-6s-onnx) adds guitar and piano. Compare all candidates against FP16, one pass. Download size alone says little about processing time.

| Test order | Candidate | Why try it |
| --- | --- | --- |
| 1 | [SCNet](https://arxiv.org/html/2401.13276v1) | Four stems. The authors report 48% of HT Demucs CPU time. Table 2 compares research runs with and without additional songs. The map uses only runs without extra songs. Verify permission before shipping the [SCNet Small ONNX export](https://huggingface.co/Ryan5453/unblend), which the uploader marks unlicensed. |
| 2 | [Kim Vocal 2 and UVR MDXNET KARA 2](https://github.com/incidentist/web-audio-separation) | Smaller ONNX downloads with a browser implementation. Test lead and backing removal separately. KARA 2 aims to leave backing vocals in the mix. |
| 3 | [Mel-Band RoFormer Kim](https://huggingface.co/Ryan5453/unblend) | A two-track quality comparison. Check breath sounds, reverb tails and cymbal leakage. The browser export uses FP16 computation, so check device support. |

For a local comparison, mix known vocal and accompaniment stems at 44.1 kHz stereo. Record download and startup separately, then time three warm runs on the same clips and report median seconds per minute of music. Score both outputs against the original stems and listen for bleed. Keep browser results separate from the paper.

## Sources and further tests

| Priority | Candidate | Where it fits | What to measure |
| --- | --- | --- | --- |
| 1 | [PP-DocLayoutV4 ONNX](https://huggingface.co/PaddlePaddle/PP-DocLayoutV4_onnx) | Detect and order page regions before sending crops to the existing PaddleOCR-VL recognizer. | Compare two-column reading order, skipped regions, and peak memory against manual cropping. Start with one page at a time. |
| 2 | [Kale TTS 1 Tiny](https://huggingface.co/KaleComputer/kale-tts-1-tiny) | English TTS with ten voices. The publisher offers a 79.9 MB INT8 CPU model and a 183.2 MB WebGPU model. | Compare first audible output, names, numbers and long-text stability against Kokoro and tiny-voca. |
| 3 | [Nemotron 3.5 ASR Streaming 0.6B INT4](https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4) | Live captions with a streaming encoder and 40 language locales. Distinct from the existing Nemotron diarizer. | Measure first partial text, revisions to displayed words, lag over ten minutes and language switching. |
| 4 | [DPDFNet](https://huggingface.co/Ceva-IP/DPDFNet) | Single-channel noise suppression for calls and the audio editor. Includes 8, 16 and 48 kHz variants. | Compare with DeepFilterNet3 and untreated audio. Check speech loss, latency and transcription errors on noisy calls. |
