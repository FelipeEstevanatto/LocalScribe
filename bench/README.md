# Performance benchmarks

## Text-to-speech comparison

Use the local app on port 5174 with `BENCH_URL` set to its origin and
`BENCH_CHANNEL=msedge`. Run these commands from the repository root.

```sh
bun bench/tts-map.mjs
bun bench/tts-map.mjs manifest
bun bench/models-stt.mjs --model parakeet-ultra --device webgpu --corpus temp/perf/tts-map/corpus.json --runs 1 --output temp/perf/tts-map/scores.json
bun bench/tts-map.mjs naturalness
bun bench/tts-map.mjs report
```

Each model uses a fresh browser context, default voice and normal speed.
Generate Supertonic before Reverb. Reverb uses the separate Supertonic F1
warm-up in the same language as its synthetic voice reference. Kokoro uses
WebGPU FP32 on the benchmark desktop. Tiny-voca uses the fast phonemizer. The two multilingual
models use their Portuguese setting with Brazilian Portuguese text. Neither
offers an accent selector here.

One unscored warm-up covers model loading and reference preparation. Measure
one pass through 16 identical prompts per language, from Generate to WAV
ready, including UI work. The map also records first scheduled audio time
(`firstMs`) for every clip through the shared streaming player. Speed divides
total generated audio seconds by total elapsed seconds. It varies with the
device and voice's speaking rate. Set `TTS_MAP_PROFILE=temp/tts-suite/profile`
to reuse cached weights while regenerating the snapshot. The snapshot was
recorded on a Ryzen 7 5700X with an RTX 3060 Ti.

The naturalness step downloads the pinned [UTMOS22 strong ONNX export](https://huggingface.co/OpenVoiceOS-Model-Exports/utmos-onnx)
to the temporary benchmark folder. Decode each WAV to mono 16 kHz in Edge
and run the predictor separately on each unpadded clip using Bun and the
installed ONNX Runtime binding. Average those predictions per voice. These
are estimates, especially for Portuguese. Compare within a language and
listen before interpreting small differences.

Parakeet Ultra W4A8 reads the WAVs back in automatic mode. Sum word edits
and divide by all prompt words in that language. This is a small intelligibility
test. The recognizer can make mistakes, and equal scores do not imply equally
natural speech. The first sentence from each run is encoded at 96 kbps for
on-demand listening. The compressed copies are excluded from scoring.
Voice by Underdog Woof (non-commercial). Reverb-TTS is CC BY-NC 4.0.

### Kokoro FP32 comparison

Edge 159 on the same Ryzen 7 5700X and RTX 3060 Ti. Heart, normal speed,
16 English prompts, 177 words and 73.10 s of audio on both devices.
One warm-up per fresh browser context, excluded from elapsed time.

| Backend | Elapsed | Real time | Word errors | Mean UTMOS |
| --- | ---: | ---: | ---: | ---: |
| WASM CPU | 61.69 s | 1.19x | 0/177 | 4.5068 |
| WebGPU | 7.98 s | 9.17x | 0/177 | 4.5062 |

The GPU run confirmed queue submissions for every measured clip. ONNX
Runtime can still place individual operators on CPU. A first GPU pass
without instrumentation took 9.03 s. Initial requests including downloads
and setup took 41.67 s on CPU and 39.82 s on the verified GPU run.
All durations matched. These automatic scores cannot establish perceptual
equivalence. The Model map shows the verified WebGPU run with the matched CPU timing
in the expanded row. Run the CPU comparison before generating the map
report to include that timing.

With the Vite dev server running, repeat for both devices in a POSIX shell.
The worker instrumentation uses Vite source URLs.

```sh
for device in wasm webgpu; do
  dir=temp/perf/kokoro-$device
  KOKORO_DEVICE=$device bun bench/tts-map.mjs kokoro
  bun bench/models-stt.mjs --model parakeet-ultra --device webgpu --corpus "$dir/corpus.json" --runs 1 --output "$dir/scores.json"
  KOKORO_DEVICE=$device bun bench/tts-map.mjs naturalness
done
bun tests/browser/browser-kokoro.mjs
```

### Underdog Woof CPU performance

Run `bun bench/woof.mjs` and `bun bench/woof.mjs --scalar` against the dev
server with the Juno/Mira weights at `temp/perf/models/woof_int8.npz`.
The microbenchmark runs the three stages serially twice. The app runs the
SEANet stage in parallel, so use `bun bench/tts-map.mjs woof` to measure
end-to-end performance. Repeat the manifest, scoring and report steps above.

The SIMD path interleaves quantized weights and uses double precision
for the speech model's dot products. SEANet multiplies in float32. For
16 English prompts with Juno and seed zero, the original and SIMD WAVs
matched in length. Of 1,728,960 PCM samples, 599 changed by one 16-bit step.
Generation took 43.63 s versus 125.78 s for 72.04 s of speech. WER stayed
at zero and mean UTMOS rounded to 4.46 on both runs.

The binary lives next to its C source. To rebuild, set `ZIG` to a Zig
compiler path and run `bun bench/build-woof.mjs`. Browsers without WebAssembly
SIMD use the original JavaScript loops. Voice by Underdog Woof (non-commercial).

### Tiny-voca word boundaries

The fast phonemizer previously treated Dizione's space-separated phones
as separate words. This inserted pauses within words and promoted extra
vowels to primary stress. Keeping each lexicon entry together reduced
Parakeet Ultra's word edits from 28 to zero on the same 177 English words
with F2 at normal speed. Average UTMOS rose from 3.73 to 4.41. Total audio
duration fell from 86.17 to 61.57 seconds, so compare generation time and
real-time factor separately. The accurate Dizione worker was unchanged.

## Model map comparison

Run the app on port 5174. Set `BENCH_URL` to its origin and `BENCH_CHANNEL` to
`msedge` for Edge. Set `BENCH_CPU` and `BENCH_GPU` to the actual device names
before generating the report. Use the same machine, browser and power settings
for all runs. Each model gets a fresh profile and downloads its own weights.
The complete suite downloads roughly 14 GB.

```sh
bun bench/model-map.mjs prepare
bun bench/model-map.mjs run
bun bench/model-map.mjs report
```

For Brazilian Portuguese, use the same environment and run the following.

```sh
bun bench/model-map.mjs prepare --pt-br
bun bench/model-map.mjs run --pt-br
bun bench/model-map.mjs report --pt-br
```

This selects the 15 Portuguese-capable models and 12 fixed FLEURS `pt_br`
validation recordings (140.76 seconds, 267 words). The runner selects
Portuguese wherever Transcribe exposes it. Other models use automatic
recognition. The report checks each clip's language setting and writes
`src/asr/data/asr-benchmarks-pt-br.json` from `pt-br-warm-stt-*-quality.json`.
Both suites use a separate JFK warm-up. Compare models within a language.
The two sets have different speakers, sentences and durations. One edit
moves Portuguese WER by 0.37 percentage points.

### Interpreting the results

Nemotron 3.5 INT4 previously passed prompt 0 (US English) on every chunk.
On the same 267 Portuguese words it made 110 edits (41.20%). Using the
[NVIDIA prompt dictionary](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b/blob/main/processor_config.json)
reduced that to 23 with Brazilian Portuguese (12) and 22 with automatic
detection (101). The map uses the explicit locale, consistent with the
other configurable models. The English JFK warm-up completed inference but
emitted no text with the Brazilian prompt. It is excluded from scoring.
Nine edits in each corrected run came from one cricket report with names
and numbers. Our scorer treats digits and spelled-out numbers differently.

Omnilingual 300M FP32 originally produced 132 word edits in 203 English
words (65.02% WER). The quietest inputs accounted for many errors. Matching
[Meta's waveform normalization](https://github.com/facebookresearch/omnilingual-asr/blob/main/src/omnilingual_asr/datasets/utils/audio.py#L21-L23)
before ONNX inference reduced this to 19 edits (9.36%) with the same model,
backend and recordings. Nine clips improved and three were unchanged.
The earlier three-clip INT8 trial predates this fix.

In automatic mode Whisper Tiny and Base sometimes produced English text
for Portuguese speech. Selecting Portuguese reduced their WER from 143.07%
and 99.25% to 26.59% and 13.86%, respectively. Insertions can push WER
above 100%. Only the explicit Portuguese runs enter the comparison.

### English benchmark

The first English command prepares 12 distinct [FLEURS](https://huggingface.co/datasets/google/fleurs)
English validation recordings. The fixed rows come from the first 24 entries,
keeping the first recording per sentence between 4 and 16 seconds. The suite
uses the raw transcriptions, automatic language selection when supported,
and a separate JFK warm-up before each model. It runs the clips sequentially
through the Transcribe page. Use `bun bench/model-map.mjs run whistle` to retry
one model. Check the raw reports in `temp/perf/results/warm-stt-*.json` for
errors or backend changes before publishing.

The report writes `src/asr/data/asr-benchmarks.json` with clip IDs, word counts, durations,
edit counts and timings. Word error rate is the sum of edit distances divided
by the total reference word count. A missed clip counts as deletions. Speed is
total audio seconds divided by total processing seconds. The app timer starts
after model loading and includes segmentation, recognition and transcript
assembly. Downloads, model initialization, file import and warm-up are excluded.
The map shows the backend reported by the app. WebGPU engines may also use
CPU stages. These short English recordings cannot establish performance for
long audio, other languages or other devices.

## Speech-to-text accuracy

Start the dev server and run a model on the bundled JFK sample or on a corpus
with reference transcripts. Set `BENCH_CHANNEL=msedge` to use installed Edge
for WebGPU. Use `--device cpu` for WASM.

```sh
bun run dev -- --host 127.0.0.1 --port 5174
bun bench/models-stt.mjs --model phonon-2.5 --device webgpu --runs 1 --corpus jfk
bun bench/models-stt.mjs --model rumble-2-flash --device webgpu --runs 1 --corpus ./clips.json
```

Each entry in the JSON corpus identifies an audio file relative to the manifest.
The metric defaults to WER. Use CER for unspaced text such as Mandarin. Both
metrics ignore punctuation and case. The optional `language` must match a model
language setting. Omit it for automatic detection. An optional
`languageOptions` array lists candidate language prompt names; the runner picks
the first one that the selected model exposes and leaves models without
language controls alone.

```json
[
  { "file": "english.wav", "reference": "This is an English test." },
  { "file": "mandarin.wav", "reference": "这是测试。", "metric": "cer" }
]
```

Reports under `temp/perf/results/` show the backend, whether it matched the
requested device, and an outcome for each clip. Empty results score 100% error.
App errors have no accuracy score. Omit `--corpus` to run the cold, warm, and
disk-cached speed suite with the generated performance fixtures.

For a wider quality check, `bun bench/stt-suite.mjs prepare`, `run`, and
`report` build a 112-clip suite under `temp/stt-suite/`: 24 clean English FLEURS
clips, white and pink noise, light room echo, digital silence, three long-form
concatenations, three command samples, and six clips each in eight other
languages. It runs selected models through the same Transcribe view and writes
the compact summary to `bench/results/stt-extended.json`. Add `--runs N` to
`run` for repeated-run medians and tails, or pass `all` to run every supported
model with its default variant (with WebGPU available, set
`$env:BENCH_CHANNEL = "msedge"` on Windows so Playwright uses Edge). See
[Peel Listen 1](../docs/peel-listen-1.md)
and [STT benchmark and profiling](../docs/stt-profiling.md) for results and
interpretation.

For stage-level profiling without the UI, use `bun bench/profile-stt.mjs`
(see `--help`-style options at the top of the file): it reports per-stage
timings, counters, percentiles, optional threads and isolation controls, and
optional Chrome traces. `bun bench/stt-regression.mjs capture` and `check`
compare median speed and accuracy against
`bench/results/stt-regression-baseline.json`; see
[STT benchmark and profiling](../docs/stt-profiling.md).

These are local, reproducible checks for the parts that dominate the app:
the Qwen/Rumble log-mel frontend, video timeline interaction, media import,
export, and ASR load/cancel behavior.

## Log-mel frontend

```sh
bun run bench:mel
```

30 seconds of 16 kHz test audio, five runs after warmup, median reported.

| Revision | Median | Realtime factor |
| --- | ---: | ---: |
| Direct 400-point DFT | 202.38 ms | 148.2x |
| Exact 400-point mixed-radix FFT | 74.60 ms | 402.1x |

The FFT change is 2.7x faster in the pure frontend. The mixed-radix plan lives
in `src/asr/mixed-fft.ts`; `tests/mixed-fft.test.ts` compares it with a direct DFT
at 5, 6, 10, 25, 200, and 400 points. Zero-padding to 512 was rejected because
it would change the bin spacing and the resulting mel features.

## Video editor and export

### November 2026 optimization pass

Matched before and after runs on Windows with headless Edge 158. Each timing
is the median of three runs using the same generated fixtures, fresh browser
contexts, and a separate Vite dependency cache for each checkout. Both
checkouts include the same working-tree UI edits. [Raw results](../bench/results/video-editor-optimization.json)

| Case | Before | After |
| --- | ---: | ---: |
| 10 s matching join, click to download | 717 ms | **93 ms** |
| 6 s split join with soundtrack mix | 656 ms | 661 ms |
| 15 s mixed video and still export | 1,948 ms | 2,046 ms |
| 2× retime export, trimmed input | 1,089 ms | **469 ms** |
| 0.5× retime export, trimmed input | 1,925 ms | **472 ms** |
| LUT, tone curve and blur export | 1,114 ms | **999 ms** |
| 4K timeline seek p50 / p95 | 453 / 1,793 ms | **12 / 23 ms** |
| Two-video import, first decoded preview frame | 205 ms | **165 ms** |
| Two-video import, filmstrips and waveforms ready | 461 ms | **433 ms** |
| Eight zoom steps | 116 ms | 122 ms |
| 45 s preview audio, offline stereo frames allocated | 2,160,000 | **0** |

The 4K seek test uses 12 timeline clicks per run. The after run waits for the
automatic 720p proxy, which took 3.29 s median from import while the original
was available for preview. Presented frame timestamps were within one 30 fps
frame of the requested time in both builds. Full quality switched back to
2160p, and Auto switched back to the proxy. The long-audio case played through
a streaming media element after the change.

All 36 exports decoded end to end. Trimmed speed tests met the expected
duration tolerance, and the checked effects export matched decoded frames
(SSIM 1.000). Untouched compatible linked audio was copied without requesting
FFmpeg WASM. The mix and split scenarios continued to use the mix path.
Measured drag and scrub runs had zero main-thread tasks over 50 ms on both
versions. Mixed export and zoom were about 5% slower at the median with
overlapping ranges across the three runs. Headless browser runs do not measure
display refresh pacing.

Run the updated editor harness with `BENCH_RUNS=3` and `BENCH_4K=1`. Set
`BENCH_EXPECT_PROXY=1` for the optimized checkout to check automatic proxy
selection and audio packet copy. Run with `BENCH_ENGINE_ONLY=1` and
`BENCH_4K=0` for the retime, effects, and preview-audio cases. Each checkout
should use its own Vite dependency cache and disable HMR during timed runs.
FFmpeg and ffprobe must be on PATH.

### Earlier timeline and export measurements

Start the dev server, install Playwright if needed, then run:

```sh
bun run dev -- --host 127.0.0.1 --port 5174
bun add -D playwright          # only needed for this benchmark
bunx playwright install chromium
bun run bench:video
```

Set `BENCH_CHROME` to an existing Chromium/Chrome executable to skip the
Playwright browser download.

The script generates two short H.264 clips, two halves of one clip, and an
image with ffmpeg, then measures:

- importing two videos until filmstrips and audio peaks exist
- eight zoom-in steps (rAF-paced)
- a 300 px clip drag, reported as wall time and main-thread long tasks
- a ruler scrub across 60% of the timeline
- exporting two videos plus one image as MP4 (the safe re-encode path)
- exporting two split halves that share one H.264 configuration (the copy path)

Every exported file is decoded with `ffmpeg -v error -i <file> -f null -`;
`decodeErrors` is the number of error lines and must be zero.

Headless Chromium, Windows, 1480 x 1000, two runs each. Values are observed
ranges across clean runs.

| Case | Baseline | Current |
| --- | ---: | ---: |
| Two-video import | 1.15-1.40 s | 1.1-1.9 s |
| Eight zoom steps | 150-201 ms | 87-152 ms |
| Ruler/grid nodes at max zoom | 1,432 | 130 |
| Drag long tasks | 0 | 0 |
| Scrub long tasks | 0 | 0 |
| MP4 export, 15 s mixed timeline | 2.73-2.84 s | 2.6-3.1 s |
| MP4 export, 6 s split copy (sound mixed) | not measured | 0.56-0.72 s |
| MP4 export, 10 s copy (sound copied) | not measured | 0.05-0.19 s |
| Mixed export output | 1.3 MB | 1.3 MB |
| Copy export output | not measured | 1.1 MB |

The zoom path is roughly 24-42% faster and creates 91% fewer ruler/grid nodes.
Import time is flat because the benchmark clips are short; the filmstrip and
peak work is now stored as Blobs and streams audio for long files instead of
decoding the whole track into one `AudioBuffer`. Drag and scrub still produce
no long tasks.

### Video copy and streaming export

The exporter builds the timeline as work segments, then decides whether the
whole timeline can take the packet-copy path. Exact copy is only used when
every segment is an untrimmed, untransformed video clip at the output size,
its rotation is zero, and all source clips share one decoder configuration
(codec, coded size, and SPS/PPS bytes). The comparison respects each
description view's offset and length: reading the underlying `ArrayBuffer`
directly made identical H.264 configurations compare unequal whenever
Mediabunny returned a subarray.

This all-or-nothing rule is required because Mediabunny's MP4/WebM muxer
stores one decoder configuration per video track and reads it from the first
packet. Mixing a copied segment with a WebCodecs-encoded segment produces
different SPS/PPS and corrupts playback; an earlier mixed-copy attempt failed
`ffmpeg` decode with `reference count overflow`, `no frame!`, and `valid data
not found`. When the configurations differ, every segment is re-encoded.

On the copy path no intermediate file is created: exact packets go straight to
the final mux, and audio packets are copied when the codecs and durations also
match. On the encode path only one temporary segment is alive at a time and it
is disposed as soon as its packets are in the final mux, so peak memory no
longer grows by one intermediate file per segment.

The 10 s pure-copy case (6 s + 4 s clips, video and audio copied) takes
0.05-0.19 s from click to downloaded file and decodes cleanly. A 6 s split-clip
case takes 0.56-0.72 s because its soundtrack has to be mixed; the video still
copies. Overlapping timelines, gaps, image segments, and configuration changes
were all checked with `ffprobe` plus a full decode.

## SEO and initial load

The static SEO pages are generated separately from the app shell, so this
section measures two different things: the generated page inventory/metadata,
and the cold app-shell load.

```sh
bun run build
bun run preview -- --host 127.0.0.1 --port 4173
bun run bench:seo
bun run bench:load          # BENCH_CPU=4 for a slower mobile-class CPU
```

`bench:seo` audits every generated `dist/**/index.html` for social images,
JSON-LD, canonical URLs, heading counts, title/description length, broken
internal links, and thin Quick Tools pages. `bench:load` opens the production
build with service workers blocked, so it measures a true first visit.

Before is the previous build at `48db12c`; after is the current build. Load
numbers are medians of three runs on headless Chromium.

| Metric | Before | After |
| --- | ---: | ---: |
| Initial JS | 344.2 KB gzip / 1.03 MB decoded | **123.7 KB gzip / 353 KB decoded** |
| Initial JS + CSS | 369.2 KB gzip | **148.7 KB gzip** |
| DOMContentLoaded, desktop CPU | 290 ms | **171 ms** |
| Startup long task, desktop CPU | 177 ms | **100 ms** |
| Largest Contentful Paint, desktop CPU | 623 ms | **613 ms** |
| DOMContentLoaded, 4x CPU | 827 ms | **676 ms** |
| Startup long task, 4x CPU | 492 ms | **354 ms** |
| Generated pages | 165 | **174** |
| Quick Tools hubs | 0 | **9** |
| Pages with `og:image` / `twitter:image` | 0 / 165 | **174 / 174** |
| Quick pages with JSON-LD | 0 / 144 | **144 / 144** |
| Median Quick Tools page words | 68 | **251** |
| Quick pages under 150 words | 131 | **0** |
| Titles over 60 chars | 7 | **0** |
| Descriptions over 160 chars | 8 | **0** |
| Pages with heading-count issues | 1 | **0** |
| Duplicate titles | 1 | **0** |
| Broken internal links | 0 | **0** |

The initial JS reduction comes from loading only the selected language pack,
splitting out Audio Studio, Video Editor, Quick Tools, Diarization, the model
chart, and the MP3 encoder, and setting those up on first use. The first visit
also no longer reloads the page to enable COOP/COEP; the service worker adds
isolation on the next navigation, and the cache name now includes the build
hash.

Route chunks load on first use: Audio Studio is 47.6 KB minified, Video Editor
is 83.3 KB, Quick Tools is 52.7 KB, the selected language pack is 29-54 KB, and
the MP3 encoder is 169 KB. None of them are part of the initial script.

`_headers` is included for hosts that support static header files (Cloudflare
Pages, Netlify): hashed assets get an immutable one-year cache and the app gets
COOP/COEP response headers. GitHub Pages ignores it.

## Media fast-path gaps

```sh
bun run dev -- --host 127.0.0.1 --port 5174
bun add -D playwright
bunx playwright install chromium
bun run bench:media
```

The script generates its own 6 s and 15 s H.264 clips, a 30 s MP3, a 10 s
Opus recording, and a 24 s MP3 with silence at both ends. Each scenario uses a
fresh browser context so the FFmpeg core is cold. Every exported video is
decoded end to end with `ffmpeg -f null -`; any decode error fails the run.

"Before" is the previous FFmpeg path. "After" is the current path, measured
three times; the table shows the observed range and median.

| Scenario | Before | After | Change |
| --- | ---: | ---: | ---: |
| Quick Video converter, 6 s 640x360 | 1.65 s | 0.83-1.43 s (1.01 s) | ~1.6x |
| Quick Video compressor, 15 s 720p to 3 MB | 8.78 s | 2.62-2.95 s (2.84 s) | 3.1x |
| Quick Video exact trim, 4 s | 1.22 s | 0.83-1.01 s (0.97 s) | 1.3x |
| Extract 12 frames | 0.67 s | 0.14-0.18 s (0.15 s) | 4.4x |
| Extract AAC, 6 s | 0.47 s | 0.034-0.037 s | 12.7x |
| Video editor audio-only, 6 s | 0.93 s | 0.10-0.13 s | 8.3x |
| Audio Studio 10 s effects preview | 0.54 s | 0.16-0.17 s | 3.2x |
| ASR forced browser decode fallback, 30 s | 0.44 s | 0.22-0.24 s | 1.9x |
| Recording decode, 10 s Opus/WebM | 0.41 s | 0.086-0.103 s | ~4.5x |
| Batch trim silence, 24 s to 20.2 s | 0.40 s | 0.27-0.37 s | 1.2-1.5x |

No Quick Video re-encode, frame extraction, AAC extraction, audio-only export,
audio preview, ASR fallback, or batch trim in this run requested the FFmpeg
core (`ffmpegCore: false`). Exact trims decode the trimmed audio in the browser
and encode one AAC track; the old path loaded a fresh FFmpeg worker for the
same work.

The compressor now lands at 2.86 MB for a 3 MB target. The batch trim result
is encoded at 128 kbps CBR instead of FFmpeg's VBR MP3, so a pure-tone test file
is larger even though it processes faster; real speech/music files are close.

## Compact device defaults

No timing is involved; this is a download and memory check. With a 4 GB or
mobile profile, a fresh install now selects:

| Default | Before | After |
| --- | ---: | ---: |
| Speech model | Fluid Speech Mini, ~300 MB | Whisper Tiny multilingual Q8, ~44 MB |
| Kokoro without WebGPU | FP32, ~325 MB | Q8, ~88 MB |

Kokoro Auto uses WebGPU FP32 when available unless CPU-only mode is on. Saved user choices and URL `model`/`variant` parameters always win.

## ASR load, warmup, and cancellation

Measured with the bundled `jfk.wav` and the local model cache:

- **Cancellation:** after loading Whistle, cancelling a long transcription and
  starting again reports `0.0 s model load`. The previous behavior terminated
  the worker, and the next run paid a ~3.8 s cache reload for the same model.
- The client tags each request with an id, keeps the loaded worker and ONNX
  sessions alive, sends a per-request cancel, and ignores late partials and
  results from a cancelled run.
- **Warmup:** on WebGPU models, load now runs one second of silence through the
  engine before reporting ready. Fluid Speech Mini loaded with WebGPU + WASM
  and the first real 11 s clip then decoded in 3.0 s. WASM-only warmup was
  removed after it made load slower without improving the first real chunk.
- Cactus (WASM-only) and Granite (large Transformers.js model) skip warmup.



### Underdog Woof WebGPU comparison

With the other voice runs present, run these in order and repeat the manifest,
scoring, naturalness and report steps above. The second run replaces the WAVs.
Save a copy after the first run to compare PCM or score both sets separately.

```sh
WOOF_DEVICE=cpu bun bench/tts-map.mjs woof
WOOF_DEVICE=webgpu bun bench/tts-map.mjs woof
```

The previous 43.63 s included rebuilding the CPU worker pool and unpacking
weights for every prompt. Reusing the loaded engine reduced this to 28.95 s
(2.49x real time) with identical PCM. Moving the SEANet waveform decoder to
WebGPU FP32 reduced it to 22.11 s (3.26x). Seeded generation and the decoder
transformer still run on CPU. These are single warm passes on the machine above.

Juno, seed zero, produced 72.04 s in both runs. Of 1,728,960 samples, 489
differed by one PCM16 step. All 16 durations matched. Both runs measured
zero errors over 177 words and 4.46 mean UTMOS rounded to two decimals.
Run `bun tests/browser/browser-woof.mjs` with the Vite dev server running to check
Mira output and CPU recovery after destroying the GPU device in Edge.

### Woof WebGPU speech generation

Auto selects WebGPU when available and falls back to CPU. The GPU runs
the transformer, conditioning, flow head, latent projection, end-of-speech
test, Mimi decoder transformer and waveform decoder. The CPU prepares text
and seeded noise, submits commands and reads the first stop index every
16 frames. A partial batch restores the noise stream for the next piece.
Hidden states pass directly to the waveform decoder on the device. Device
failure restores the random stream and retries that piece on CPU.

Same hardware, browser, 16 English prompts, Juno, seed zero and warm-up as
above. Times include WAV generation and exclude the first request.

| Mode | Elapsed | Speech | Real time | Word errors | Mean UTMOS |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU waveform only | 22.11 s | 72.04 s | 3.26x | 0/177 | 4.4596 |
| WebGPU autoregressive transformer (f0b0f75) | 10.37 s | 72.08 s | 6.95x | 0/177 | 4.4598 |
| WebGPU all neural stages | 4.15 s | 72.04 s | 17.36x | 0/177 | 4.4600 |

The 8-frame prototype took 4.21 s and produced byte-identical WAVs to the
16-frame run. This small timing difference includes both the batching change
and removal of the hidden-state readback. The first request took 8.04 s
including setup and warm-up speech, excluded from the table.

Compared with f0b0f75, the first recording shortened by one 40 ms frame and
the remaining durations matched. None of the WAVs were byte-identical to
that version. GPU reductions change rounding and the differences can accumulate across
frames. The automatic scores cannot rule out changes in delivery or timbre.
Choose WebGPU + CPU for waveform-only acceleration (`WOOF_DEVICE=hybrid`).
The Model map uses the all-stage WebGPU run. A separate Auto verification
took 4.90 s and reproduced all 16 WAVs byte for byte.

Run the WebGPU baseline above first. The following commands use an
isolated output directory and leave the Model map snapshot unchanged.

```sh
WOOF_DEVICE=ar bun bench/tts-map.mjs woof
bun bench/models-stt.mjs --model parakeet-ultra --device webgpu --corpus temp/perf/tts-woof-ar/corpus.json --runs 1 --output temp/perf/tts-woof-ar/scores.json
WOOF_DEVICE=ar bun bench/tts-map.mjs naturalness
```

### Extended TTS suite, profiling and regression

For a broader quality check, `bun bench/tts-suite.mjs run`, `score`, and
`report` cover 57 prompts under `temp/tts-suite/`: the 16 English and 16
Brazilian Portuguese conversation prompts shared with the model map, plus 25
English prompts for number words, punctuation, names, multi-sentence
paragraphs, and short assistant commands. `run` accepts engine names, `--runs
N`, `--limit N`, `--profile <dir>`, `--seed N` for deterministic Supertonic
noise, and `--shuffle [seed]` for randomized clip order; `score` uses Parakeet
Ultra W4A8 and UTMOS22 Strong and caches both by WAV hash in
`temp/tts-suite/score-cache.json` (use `score --force` to rescore everything);
`report` writes `bench/results/tts-extended.json` with micro and macro word
error rate, a bootstrap 95% confidence interval, numeric recall, punctuation
F1, UTMOS, first-audio latency, median and p90 synthesis time, real-time
factor, and per-category summaries.

For direct per-stage timing without the UI, `bun bench/profile-tts.mjs`
reports load time, synthesis and WAV encoding time, first-chunk latency, output
seconds, RMS/peak level, output hash, browser/GPU metadata, heap and WebGPU
buffer counts, time histograms, real-time factor, and median/p90 statistics,
with `--seed N` and `--trace <file>` options. It also records Supertonic's
duration, encoder, vector-estimator, and vocoder graph times.
`bun bench/tts-regression.mjs capture` and `check` compare speed, output level,
and duration against `bench/results/tts-regression-baseline.json`; see
[TTS benchmark and profiling](../docs/tts-profiling.md) for results and
commands. Both tools default to `http://127.0.0.1:5174`; set `BENCH_URL` and
`BENCH_CHANNEL=msedge` on Windows.

### OCR, vision, speech repair and separation profilers

Direct profilers for the remaining model families use the same stage-timing,
heap, histogram, environment, and regression patterns:

```sh
# OCR: model stages, CER, exact lines, numeric recall; real documents by default
bun bench/profile-ocr.mjs --model small --runs 3 --trace temp/ocr-trace.json
bun bench/ocr-regression.mjs capture
bun bench/ocr-regression.mjs check

# Vision Studio: background removal, detection, OCR with output fingerprints
bun bench/profile-vision.mjs --tasks background-removal,object-detection,ocr
bun bench/vision-regression.mjs capture
bun bench/vision-regression.mjs check

# Speech repair: declip, resample, denoise, worker and model timings
bun bench/profile-repair.mjs --denoiser deepfilter,dpdf,isolator --runs 2

# Stem separation: pass/load times and transform/infer/overlap stages
bun bench/profile-separation.mjs --variant scnet --device webgpu --runs 2
bun bench/profile-separation.mjs --variant scnet --device wasm --cpu-transforms

bun bench/separation-regression.mjs capture
bun bench/separation-regression.mjs check
bun bench/repair-regression.mjs capture
bun bench/repair-regression.mjs check
bun bench/repair-regression.mjs capture --wer

# Documents/PDF and pure DSP effects
bun bench/profile-documents.mjs --pdf temp/perf/fixtures/docs/text-30p.pdf --pages 30 --ocr
bun bench/profile-audio-effects.mjs --seconds 10 --runs 3

# Vision precision sweep and Woof stage/batch sweep
bun bench/vision-sweep.mjs --tasks object-detection,depth-estimation
bun bench/profile-woof.mjs --sweep 24,32,40 --runs 2

# Interleaved A/B comparison with paired confidence intervals
bun bench/ab.mjs --a "bun bench/profile-tts.mjs --engine supertonic --runs 1" --b "bun bench/profile-tts.mjs --engine supertonic --runs 1 --profile-dir temp/alt" --rounds 6

# Reuse a persistent browser profile with the ASR scorer
bun bench/models-stt.mjs --model parakeet-ultra --device webgpu --corpus temp/tts-suite/asr-corpus.json --profile-dir temp/tts-suite/asr-profile
```

`--profile-dir` keeps cached weights between scorer runs; omit it for true cold-download measurements. Profilers emit `schema: 1`, host metadata, bootstrap wall-time confidence intervals, histograms, and raw samples. Use `bench/ab.mjs` for interleaved A/B command comparisons.

See [Model profiling: OCR, vision, repair and separation](../docs/model-profiling.md)
for measured results, output checks, and interpretation.
