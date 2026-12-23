# Browser model trials, December 2026

## Model map review, December 21

The map uses the December 18 [Open ASR](https://huggingface.co/spaces/hf-audio/open_asr_leaderboard) and [Open TTS](https://huggingface.co/spaces/hf-audio/open_tts_leaderboard) English tables. Entries only present in the November snapshot stay separate. TTS uses the six default English test suites, with the F2 row for tiny-voca. Leaderboard throughput is measured on the benchmark hardware.

| Candidate | Evidence | Decision |
| --- | --- | --- |
| [Cohere Transcribe 2.0](https://huggingface.co/onnx-community/cohere-transcribe-2.0-ONNX/tree/03597dd031704c6ca168d70cfe7026176dd952b5) | Apache 2.0. The original 2B model scored 4.97% WER against Nano's 5.77% on nine sets. [Cohere's seven public sets](https://cohere.com/blog/transcribe-2) give 4.39% and 5.22%. | Added the 1.62 GB Q4F16 export for WebGPU with shader-f16. It uses segment timestamps, like Nano. |
| [Fish Realtime1-Mini](https://fish.audio/realtime1-mini/) | 84.9 on the speech-to-speech index. Community license, 35B total parameters. | Keep under voice agents. It targets full-duplex conversation on server hardware. |
| [Fluid Speech Pico](https://fluidvoice.com/labs) | Listed in the Mac app. No public browser weights or license found in the [publisher catalog](https://huggingface.co/FluidVoice-Labs). | Revisit when a redistributable export is available. |
| [MOSS](https://huggingface.co/OpenMOSS-Team/MOSS-Transcribe-Diarize) | Apache 2.0, 6.91% Open ASR WER. The [INT4 trial](model-radar-2026-11.md) matched existing speaker labels on six turns and transcribed silence. | Hold until silence handling and speaker accuracy improve. |
| [Oruk Fourier 2B](https://huggingface.co/oruk/oruk-fourier-2b) | 5.52% Open ASR WER. The separate noisy CPU trial yielded 41.2% on four clips. | CC BY-NC. Both the 2.19 GB browser model and 2.41 GB INT8 package exceed the picker limit. |

The four Whisper rows use [OpenAI Table 9](https://cdn.openai.com/papers/whisper.pdf#page=22), LibriSpeech test-clean with beam search. The JFK sample alone produced zero normalized errors on all four. [Kale](https://huggingface.co/KaleComputer/kale-tts-1-tiny) reports an unclear-word rate based on forced alignment. Its approximate 7.22% comes from 5.82% plus 1.4 percentage points. Keep this outside TTS error rankings.

The three-clip English trials use the bundled JFK clip and FLEURS en_us rows 0 and 2. Average the three normalized WERs equally. Whistle CQ4 averaged 9.84% and Omnilingual INT8 averaged 29.13% on CPU. Both Cohere models averaged 3.17% on WebGPU. Decode time totaled 15.0 seconds for full and 9.5 seconds for Nano. Results on these short clips are sensitive to a single error.

The 24-clip run used the same files, reference strings and automatic language detection as the Nano test below. All 24 full-model runs returned transcripts on NVIDIA Ampere WebGPU. The Q4F16 run loaded pinned weights locally, so its loading time is excluded. A separate three-clip run tested the normal download path.

## Cohere Transcribe 2.0 and Nano

**Keep Nano as an option for multilingual dictation.** Nano produced slightly fewer errors in the Transcribe page trial. Parakeet Ultra finished much faster. This small sample cannot establish which model wins across all languages.

The [original model](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano) supports 14 languages. LocalScribe uses the [pinned Q4 ONNX conversion](https://huggingface.co/onnx-community/cohere-transcribe-2.0-nano-ONNX/tree/772ddbc4c50b683b944afd58dc48e1bbc9040797), about 546 MB. The [browser decoder](../../src/asr/cohere-asr.ts) supports automatic or manual language selection and verbatim or clean output. It returns segment timestamps. The model's separate word alignment outputs are unused.

### Transcribe page comparison

I ran [the app benchmark](../../bench/models-stt.mjs) in headless Edge with WebGPU on the same NVIDIA Ampere device. Each model transcribed the same 24 clean FLEURS clips once with automatic language detection. All 72 runs returned transcripts on the requested backend. The two language columns show the mean word error rate per clip.

| Model | English | Brazilian Portuguese | Decode time for 226.94 s of audio | Initial model load |
| --- | ---: | ---: | ---: | ---: |
| Cohere 2 Q4F16 | 2.07% | 2.77% | 122.7 s | Local files |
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

**Test material.** From the [FLEURS validation set](https://huggingface.co/datasets/google/fleurs), English rows 0, 2–12 and Brazilian Portuguese rows 0–9, 11, 13. Score raw references with [wordErrorRate](../../src/app/benchmark.ts). For noise tests, add uniform noise at +10 dB SNR to clips 1, 4, 7 and 10 in each language. For longer audio, join the first eight clips per language with 450 ms gaps. These variations reuse the clean clips. Two additional checks used ten seconds of silence and the bundled JFK sample. Nano returned no text on silence and matched the normalized JFK reference.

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

See the [Stem Splitter benchmarks](../stem-splitter.md) for updated WebGPU results.

All five models ran locally in Edge using ONNX Runtime Web on CPU. HTDemucs remains the default. Select **Models > Model map > Stem Splitter** for individual track results and model links.

| Model | Download | First run | Warm median | Vocal SDR | Music SDR |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Mel-Band RoFormer Kim](https://huggingface.co/Ryan5453/unblend) | 474 MB | 37.54 s | 32.75 s | 13.04 dB | 16.67 dB |
| [Kim Vocal 2](https://huggingface.co/Blane187/all_public_uvr_models) | 67 MB | 12.39 s | 11.96 s | 12.11 dB | 15.75 dB |
| [SCNet Small](https://huggingface.co/Ryan5453/unblend) | 27 MB | 5.51 s | 4.53 s | 10.54 dB | 14.17 dB |
| [HTDemucs](https://huggingface.co/StemSplitio/htdemucs-onnx) | 166 MB | 16.31 s | 4.74 s | 9.86 dB | 13.49 dB |
| [KARA 2](https://huggingface.co/AI4future/RVC) | 53 MB | 7.69 s | 7.19 s | 5.64 dB | 9.28 dB |

Each run used one pass. First run includes session creation with weights on disk. The temporary browser profile failed to cache RoFormer, so that file was read from localhost. Timing excludes external downloads. Each warm time is the median of three clips, one pass each. Short clips favor graphs that fit a clip in one window. MDX needs two windows here. These numbers cannot predict full-song throughput.

Scores are mean per-clip SDR, calculated as 10 log10(reference energy / error energy) across both channels with no rescaling or alignment. Music is the mix minus the estimated voice, so both scores share the same error energy. The reference groups backing vocals with lead vocals, penalizing KARA 2 for its intended behavior. This small check is separate from the [SCNet paper](https://arxiv.org/html/2401.13276v1). The [Unblend model card](https://huggingface.co/Ryan5453/unblend) lists SCNet Small weights as unlicensed. Confirm distribution rights before bundling weights. The app downloads them on demand. See [MDX browser reference](https://github.com/incidentist/web-audio-separation) for the model conventions.

### Reproduce locally

1. Get the [SigSep seven-second samples](https://github.com/sigsep/sigsep-mus-db/releases/tag/v0.4.0). Use test files Cristina Vane - So Easy, Georgia Wonder - Siren and Secretariat - Borderline in that order. Keep samples outside the build.
2. For i = 1, 2, 3 decode stream 4 as temp/sep/vi.raw and sum streams 1, 2 and 3 without normalization as temp/sep/mi.raw. Replace i with its number. Use stereo 44.1 kHz interleaved little-endian float32 PCM. The harness adds the two references to form the mix.
3. Download the pinned files from src/audio/music-model.ts into temp/sep/{scnet,kim,kara,mel}.onnx and temp/perf/models/htdemucs_fp16weights.onnx.
4. Start the development server, set BROWSER_PATH to Edge and run **bun bench/separation.mjs scnet kara kim fp16 mel**. Each result starts with the cold run of So Easy. Subsequent rows contain seconds, vocal SDR and music SDR.

## Sources and further tests

| Priority | Candidate | Where it fits | What to measure |
| --- | --- | --- | --- |
| 1 | [PP-DocLayoutV4 ONNX](https://huggingface.co/PaddlePaddle/PP-DocLayoutV4_onnx) | Detect and order page regions before sending crops to the existing PaddleOCR-VL recognizer. | Compare two-column reading order, skipped regions, and peak memory against manual cropping. Start with one page at a time. |
| 2 | [Kale TTS 1 Tiny](https://huggingface.co/KaleComputer/kale-tts-1-tiny) | English TTS with ten voices. The publisher offers a 79.9 MB INT8 CPU model and a 183.2 MB WebGPU model. | Compare first audible output, names, numbers and long-text stability against Kokoro and tiny-voca. |
| 3 | [Nemotron 3.5 ASR Streaming 0.6B INT4](https://huggingface.co/onnx-community/nemotron-3.5-asr-streaming-0.6b-onnx-int4) | Live captions with a streaming encoder and 40 language locales. Distinct from the existing Nemotron diarizer. | Measure first partial text, revisions to displayed words, lag over ten minutes and language switching. |
| 4 | [DPDFNet](https://huggingface.co/Ceva-IP/DPDFNet) | Single-channel noise suppression for calls and the audio editor. Includes 8, 16 and 48 kHz variants. | Compare with DeepFilterNet3 and untreated audio. Check speech loss, latency and transcription errors on noisy calls. |
