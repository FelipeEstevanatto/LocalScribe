# Platform, runtime, privacy, and support

How models download and cache, how the service worker provides isolation and offline loading, how the privacy receipt works, browser support, troubleshooting, and credits.

## Build and deploy

Requirements: Bun 1.1 or newer and a modern browser. The repository uses `bun.lock`; do not use npm, npx, or node.

```sh
bun install
bun run dev
bun run build
bun run preview
bun test
bun run typecheck
```

`.github/workflows/deploy.yml` deploys to GitHub Pages on pushes to `main`: it runs `bun install --frozen-lockfile`, tests, typechecks, builds with `SITE_URL` set from the Pages base URL, smoke-tests the preview, and uploads `dist/`. In the repository settings, set **Pages → Build and deployment → Source** to **GitHub Actions**. `vite.config.ts` uses `base: './'`, so project paths work without editing the repository name.

See [FEATURES.md](../FEATURES.md) for local `SITE_URL` builds and canonical URL requirements.

## Offline and the privacy receipt

The production build registers a same-origin service worker. It adds COOP/COEP on hosts that
cannot send those headers, caches the app shell and the runtime assets actually used, and serves the
cached shell when the network is unavailable. A model that has been downloaded once can be used
offline. The browser may still evict cached weights under storage pressure; the storage panel shows
whether storage is persistent.

**Advanced → Privacy receipt** records the destination, method, and response size of every request
made while a transcription runs. Model weights appear under `huggingface.co`; other hosts are
labelled as site requests. Failed requests (for example metadata checks while offline) are counted
separately and never reported as received bytes. Audio and transcript text are not part of the
report. The receipt needs the service worker, so it is available in a production build, not the Vite
dev server.

## Benchmark and shareable state

**Test this device** loads the sample clip and measures model load plus decode time for WebGPU (when
available) and CPU/WASM, then reports the faster backend. It disposes the benchmark sessions when it
finishes; the next transcription reloads the model from cache.

The URL mirrors the selected model, variant, language, clean mode, CPU mode, and tab. For example
`?model=qwen3-asr-0.6b&lang=French&tab=tts` restores that state. `?sample=1` opens with the sample
clip loaded.

## Runtime, download, and threading performance

The app picks the smallest ONNX Runtime build for the job:

| Session | Runtime fetched | Approx. size |
| --- | --- | --- |
| CPU/WASM (`onnxruntime-web/wasm`) | `ort.wasm.bundle.min.mjs` + threaded SIMD WASM | 15 MB |
| WebGPU-enabled (`onnxruntime-web/webgpu`) | WebGPU bundle + asyncify WASM | 29 MB |

The runtime import and the model-file download run concurrently instead of waiting for one to finish.

On a static host without custom headers, `public/coi-serviceworker.js` adds `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` to same-origin responses. That makes the page cross-origin isolated, which unlocks `SharedArrayBuffer` and up to eight ONNX Runtime WASM threads. The service worker installs on the first visit and adds the headers on the next navigation; the first visit never reloads itself. Hosts that already send COOP/COEP skip the worker entirely. If a browser blocks service workers, the app still runs single-threaded.

Measured on this development machine with Fluid Speech Mini and the same 5.5-second clip:

| Path | Time |
| --- | --- |
| Single-threaded WASM | 3.6 s |
| 8-thread WASM | 1.0 s |
| Cached 300 MB model load | 1.3 s |

Model files are downloaded as 32 MB `Range` requests, four at a time, and successful chunks go straight into the selected folder or browser cache. A real `Content-Length`/`Content-Range` probe is used because several catalog sizes are rounded, and a warm cache reads chunks four at a time. On the same connection, a cold Fluid Speech Mini model setup fell from 22.0 s to 15.6 s. These numbers depend on the network, CPU, and browser; the direction is consistent, not the exact ratio.

## How it works

```text
File or recording
  │  Web Audio API: decode + downmix + OfflineAudioContext resample to 16 kHz
  ▼
Float32Array · mono
  │  split at the quietest point near the model's chunk length
  ▼
Model-specific frontend
  │
  ├─ Fluid Speech Pro / Parakeet Redux
  │    fused FastConformer encoder → fused TDT decoder_joint
  │
  ├─ Phonon-2.5
  │    NeMo log-mel → projected TDT encoder → decoder_joint
  │
  ├─ Fluid Speech Mini
  │    NeMo log-mel → conv frontend → encoder → decoder + joint
  │
  ├─ Rumble-2-Flash / Qwen3-ASR 0.6B
  │    Whisper log-mel → conv frontend → masked encoder
  │    → prompt with audio placeholders → KV-cache decoder
  │
  ├─ Qwen3-ASR 1.7B Preview
  │    Whisper log-mel → WebGPU encoder → token embeddings → WebGPU KV-cache decoder
  │
  ├─ Moonshine Tiny / Base
  │    Transformers.js feature extractor → encoder → decoder
  │
  ├─ Omnilingual ASR 300M
  │    raw 16 kHz waveform → wav2vec2 CTC encoder → greedy CTC
  │
  └─ Granite Speech 5.0 2B
       Transformers.js processor → WebGPU encoder → projector → LLM decoder
  ▼
Editable text

Text to speech
  text → fast JS lexicon/eSpeak or Pyodide/dizione → phoneme ids/stress
       → tiny-voca ONNX → 24 kHz waveform
       → MP3 (lamejs) or WAV, or Mediabunny/WebCodecs for FLAC/M4A/WebM/Opus
         (Ogg Vorbis falls back to FFmpeg)
```

## Download and caching behavior

The browser reports an estimated site quota. Privacy settings can mask the actual limit. LocalScribe tries the download even when the estimate looks too small.

To store more transcription models, open **Models > Storage > Choose folder** in a desktop browser that supports folder access, such as Chrome or Edge. Select a trusted local folder and allow read and write access. LocalScribe creates a **LocalScribe Models** subfolder. The browser remembers the parent folder handle in IndexedDB. Model files stay on the selected drive.

- New speech model downloads go to the folder. Existing browser downloads remain in place. The app checks both locations, so a resumed model may use both.
- **Move speech models to folder** transfers existing browser downloads, including partial speech models, without using the network. LocalScribe verifies the files before removing browser copies. If a folder file differs, the move stops and preserves both copies.
- **Disconnect** leaves files on disk. If permissions expire, use **Reconnect**. After clearing site data, choose the same parent folder to rediscover its models.
- When the folder is unavailable, downloads use browser storage. Voice, vision, other tools and runtimes continue using browser storage.
- **Clear browser cache** keeps the folder intact. To delete a speech model from both locations, use the trash button beside the model and confirm. This removes all its variants.
- Folder storage does not change GPU, memory or individual file limits.

- TDT and Qwen3 model files are downloaded with HTTP **Range** requests in 32 MB chunks and written to the folder or the Cache API (`fluid-speech-pro-cache`).
- Chunks are streamed, so the download card can show **% complete, bytes transferred, current MB/s, and an estimated time remaining** while a chunk is still arriving.
- Cached bytes are excluded from the throughput estimate, so a resumed download does not report a fake speed.
- A small completion manifest is written after the file size is verified.
- Interrupted downloads resume on the next attempt. Completed chunks are kept when you cancel.
- If browser Cache Storage itself is unreadable (`NotReadableError`), the app skips the old cache retry and downloads the weights once into a plain memory `Uint8Array`, so ONNX Runtime never reopens a browser-backed Blob. Chunks in that fallback are still fetched four at a time.
- A single ONNX file above roughly 2 GB cannot be allocated as one buffer in Chromium, so Fluid Speech Pro Full is rejected before download with a clear message. Compact is the supported large multilingual variant.
- Raw numeric ONNX Runtime aborts (for example `20384952`) are reported as a WebAssembly memory/operator failure instead of an unexplained number.
- Granite Speech, Moonshine and Whisper use the selected folder or the Transformers.js browser cache (`transformers-cache`). Its progress callback feeds the same speed/ETA card, and clearing the model removes its cached files.
- tiny-voca’s model and lexicon are static files in `public/`; the fast path fetches the 3.4 MB lexicon and lazily loads eSpeak. The accurate path also serves Pyodide and NumPy from `public/`. All are cached by the browser’s normal HTTP cache.
- The app requests persistent storage before the first download. Browsers may deny it; the UI then shows **Best effort**.
- If storage runs out mid-download, the current session keeps the chunks it already has and tries to continue without caching. A warning is shown.
- **Downloaded models** lists complete and partial downloads by location. The total counts shared files once.
- Model weights are never stored in `localStorage` or IndexedDB.

Why not one giant `ArrayBuffer`? Cached model files are assembled into a `Blob` and handed to ONNX Runtime, so a normal cached model is not materialized in the JS heap. If the browser cannot reopen that Blob (`NotReadableError`), the fallback downloads into one plain `Uint8Array`. A single file above roughly 2 GB cannot be allocated as one Chromium buffer, which is why the fp32 encoder (2.59 GB) is blocked.

## Privacy
- Audio is decoded, resampled, and transcribed in the tab. It is never uploaded.
- No backend, analytics, cookies, font CDN, or runtime CDN.
- The only external requests are Hugging Face model weights when you choose to download a model, plus links you click.
- Hugging Face sees normal request metadata (IP address, user agent) when weights are downloaded, but never audio or transcript content.
- `localStorage` holds preferences only: model, variant, preset, language, clean mode, history and speaker-detection switches, UI language, sidebar and studio layout, preview compositor, the last video project id, seen tips, AI editor provider settings (never the API key), and the names of running jobs so a reload can report what it interrupted. Transcripts, audio and file contents are never stored there.

## Browser support and limitations

- **WebGPU** varies by browser/OS. Chrome/Edge desktop and recent Chromium are the best-tested. Without WebGPU, TDT and Qwen3 models run on multi-threaded WASM; on GitHub Pages the isolation service worker supplies the COOP/COEP headers.
- **Granite Speech requires WebGPU** and will not run on the CPU. It is blocked before download when no adapter is available.
- **Fluid Speech Mini** is English-only.
- **Parakeet Redux**, **Fluid Speech Pro**, **Rumble-2-Flash**, and **Qwen3-ASR** cover different multilingual sets; see the table and the exact language list in the picker.
- **Phonon-2.5** uses the in-app NeMo log-mel frontend and the shared TDT decoder loop. The decoder runs on WASM, and the encoder can use WebGPU or WASM.
- **Qwen3-ASR 1.7B Preview** keeps its decoder cache on the GPU and needs a WebGPU adapter with shader-f16. Use Qwen3-ASR 0.6B on CPU.
- **Fluid Speech Pro on CPU is slow.** In a one-thread WASM test, a 5.5-second clip took about 65 seconds. Use WebGPU for Pro, or choose Mini/Redux on CPU.
- **Qwen3-ASR 0.6B is slower on CPU than Rumble.** Its int8 KV-cache decoder runs on WASM. With eight WASM threads, a 30-second clip took about 12 seconds with Qwen3-ASR and about 9 seconds with Rumble-2-Flash. The decoder reserve was tightened to match realistic speech token rates, which reduces the cache copied per token.
- **The full-precision Pro model** stores its weights in one 2.59 GB external-data file. Chromium cannot allocate a single buffer that large, so the app blocks it before downloading and points to Compact.
- **Clean mode** is available for Fluid Speech Pro, Cohere Transcribe 2.0, and Cohere Transcribe 2.0 Nano.
- There is no fixed duration or file-size cap. Long audio uses more memory while it is decoded and resampled; very large recordings are limited by the browser and the machine’s available memory. Long audio is split at silence for inference; Qwen3 models use 15-second chunks to bound their KV cache.
- **tiny-voca is English only**. Unknown words are handled by dizione’s small G2P model, so unusual names can be mispronounced.
- OGG and M4A decoding depends on browser codecs. WAV/MP3 are the most portable.
- Streaming transcripts are model-dependent; segment or word timestamps, speaker diarization, and translation (Granite Speech preset) are available only where the selected model and workflow support them.
- Accuracy claims are the model publishers’ reported numbers; test on your own audio, accents, and noise.

## Troubleshooting

| Symptom | What to try |
| --- | --- |
| “WebGPU unavailable” | Use a recent Chrome/Edge desktop build. Check `chrome://gpu`. TDT/Qwen fall back to WASM; Granite does not. |
| Granite says “requires WebGPU” | Open the app in a WebGPU-capable desktop browser, or choose Rumble-2-Flash / Qwen3-ASR. |
| Download is slow | The card shows speed and ETA. A wired connection or a smaller model helps. Completed chunks resume. |
| "Not enough browser storage" | Clear a cached model, free disk space, or choose Mini/Redux. Full Pro is blocked in Chromium because one weight file is larger than the browser's single-buffer limit; Granite needs about 1.73 GB. |
| Fluid Speech Pro is very slow | It is running on the CPU fallback. Use WebGPU, or switch to Mini/Redux. Check that `crossOriginIsolated` is `true` so the CPU path gets multiple WASM threads. |
| Qwen3-ASR 0.6B is slow | Its int8 KV-cache decoder runs on CPU. Rumble-2-Flash is much faster for the same engine. |
| Redux output looks wrong | Try Fluid Speech Mini for English. The Redux int8 decoder is a compression trade-off. |
| OGG/M4A will not decode | Try Chrome/Firefox or convert to WAV/MP3. |
| "The requested file could not be read" / `NotReadableError` | The browser lost access to a cached or Blob-backed model file. The app retries once without Cache Storage, downloading the weights into a plain memory buffer. If it repeats, close other tabs and try a smaller model. |
| "Chromium cannot allocate a single buffer this large" | Fluid Speech Pro Full packs 2.59 GB into one file, above Chromium's single-buffer limit. Choose Compact. |
| ONNX Runtime shows a raw number such as `20384952` | That is a release-build WASM abort with no message. The app now labels it as a memory/operator failure; use Compact or a smaller model. |
| The page is not cross-origin isolated on the very first visit | The isolation service worker starts adding COOP/COEP headers on the next navigation or reload. If it is blocked, the app continues single-threaded. |
| CPU transcription is slower than the README numbers | Check `crossOriginIsolated` in DevTools. If it is `false`, the service worker or the host's headers are missing, so ONNX Runtime is limited to one thread. |
| Text to speech is slow the first time | Fast mode loads the 3.4 MB lexicon and eSpeak; Accurate mode loads the Pyodide + NumPy runtime. Later generations reuse them. |
| The first OGG Vorbis/AIFF/CAF export is slow | Those use the lazy 32 MB FFmpeg fallback. FLAC, M4A/AAC, WebM/Opus, and Opus/Ogg use the fast encoder; MP3 and WAV never load FFmpeg. |
| A TTS format fails to export | MP3 and WAV need no extra codecs. If an ffmpeg format fails, try MP3 or WAV; the error text comes from the local encoder worker. |
| tiny-voca mispronounces a word | Fast mode is lexicon-based with an eSpeak fallback. Switch Phonemizer to Accurate for dizione’s context and homograph rules, or spell names phonetically. |
| Cache says “Best effort” | The browser denied persistent storage; it may evict the cache under pressure. Re-downloading works. |
| Need to compare or roll back the media engine | Append `?mediaEngine=ffmpeg` to force the FFmpeg path, or `?mediaEngine=mediabunny` to prefer the fast path. The default is `auto` with a lazy FFmpeg fallback. |
| Want to change a model revision | Edit the revision in `src/asr/catalog.ts`. Cache keys include the revision. |
| Want to add a fused TDT model | Add an entry and file specs to `src/asr/catalog.ts`; the existing fused TDT path can handle the same I/O. |
| Want to add another Qwen3-ASR export | Add a `qwen3-asr` entry with `conv_frontend.onnx`, `encoder*.onnx`, `decoder*.onnx`, and the tokenizer directory. |
| Console says nodes were not assigned to the preferred execution provider | That was a benign ONNX Runtime WebGPU shape-node message; the app now sets the ORT log level to `error` so it no longer floods the console. |
| Language is wrong on a short clip | Choose the language explicitly in the model card instead of Auto-detect. |

## Credits and license

Setup, deployment, and the current repository layout live in the [README](../../README.md). [`NOTICE`](../../NOTICE) is the authoritative model and runtime license list.

- **Fluid Speech Pro** and **Fluid Speech Mini** by FluidVoice  -  **CC BY 4.0**. Fluid Speech Mini is built on NVIDIA Parakeet TDT 0.6B v3 and Moondream Parakeet Ultra.
- **Parakeet Redux** by Moondream, based on NVIDIA Parakeet TDT 0.6B v3  -  **CC BY 4.0**.
- **Parakeet Ultra** by Moondream, based on NVIDIA Parakeet TDT 0.6B v3  -  **CC BY 4.0**.
- **Rumble-2-Flash** by Reson8  -  **Apache 2.0**.
- **Cohere Transcribe 2.0 and 2.0 Nano** by Cohere  -  **Apache 2.0**; ONNX exports by onnx-community.
- **Nemotron 3.5 ASR Streaming** by NVIDIA  -  **NVIDIA Open Model License**; ONNX export by onnx-community.
- **Qwen3-ASR 0.6B and 1.7B** by Alibaba Cloud  -  **Apache 2.0**. SubtitleKing provides the 1.7B preview ONNX export.
- **Phonon-2.5** by Fermion Research, ONNX export by Enriqueag  -  **CC BY 4.0**.
- **Granite Speech 5.0 2B** by IBM  -  **Apache 2.0**.
- **Moonshine Tiny/Base** by Useful Sensors / Moonshine AI  -  **MIT**.
- **Omnilingual ASR 300M** by Meta AI, ONNX export by OpenVoiceOS  -  **Apache 2.0**.
- **Whistle** and **Mirage** by Cactus Compute, with the **Cactus** WebAssembly runtime  -  **Apache 2.0**.
- **Nemotron 3 Diarization** by NVIDIA, ONNX export by onnx-community  -  **OpenMDW-1.1**. Used by **Detect speakers**.
- **SAM 3 tracker** by Meta, ONNX export by onnx-community  -  **SAM License**.
- **PP-OCRv6 tiny** by PaddlePaddle  -  **Apache 2.0**.
- **Phonon 31M** by Gradium  -  **Apache 2.0**.
- **Pokka Mini Web** by Ben Gubler uses Apache 2.0. See [codec, dictionary and voice credits](../../public/pokka-1.2.0/NOTICE) for separate asset licenses.
- **Supertonic 3** by Supertone  -  **OpenRAIL-M** (use-based restrictions).
- **Kale TTS 1 Tiny** by KaleComputer  -  **Apache 2.0**; third-party notices are bundled under `public/licenses/kale/`.
- **tiny-voca** by Muhammed Nazeem  -  **Apache 2.0**.
- **Kokoro-82M** by hexgrad, via **kokoro-js**  -  **Apache 2.0**.
- **dizione** by Muhammed Nazeem  -  **Apache 2.0**; its data derives from CMUdict and the Wikipedia Homograph Data.
- **phonemizer** by Xenova  -  **Apache 2.0**; the bundled **eSpeak NG** engine is **GPL-3.0-or-later**. It is loaded lazily only by the Fast tiny-voca path.
- **@breezystack/lamejs**  -  **LGPL-3.0**. MP3 encoding is loaded as a JavaScript module; its source is available on npm.
- **Mediabunny** by David Vanilagy  -  **MPL-2.0**. Fast media path and video export. The optional encoder extensions are lazy-loaded: MP3 (LAME), AAC (libavcodec), and FLAC (libFLAC). See [`NOTICE`](../../NOTICE).
- **fix-webm-duration** by Yury Sitnikov  -  **MIT**. Adds the duration metadata MediaRecorder omits from WebM recordings.
- **ffmpeg.wasm** (`@ffmpeg/core`) - **GPL-2.0-or-later**. The core runs in a separate WebAssembly worker built from `src/audio/ffmpeg-worker.js`; see [`NOTICE`](../../NOTICE) for the distribution note.
- **Transformers.js** by Hugging Face - **Apache 2.0**.
- **PDF.js** (`pdfjs-dist`) - **Apache-2.0**. Renders PDF preview and redaction pages and reads PDF Info/XMP metadata; the worker is lazy-loaded.
- **pdf-lib** - **MIT**. Builds redacted PDFs and removes PDF metadata.
- **@cantoo/pdf-lib** - **MIT**. Fork of pdf-lib used to unlock PDFs and add AES-256 password protection.
- **exifr** - **MIT**. Reads EXIF, GPS, XMP, IPTC, ICC, and image metadata in the metadata viewer.
- **spark-md5** - **WTFPL OR MIT**. Computes the MD5 checksum shown in the metadata viewer.
- **Mammoth** - **BSD-2-Clause**. Extracts plain text from DOCX files in the Word viewer.
- **Pyodide** - **MPL-2.0**; **NumPy** - **BSD-3-Clause**.
- **ONNX Runtime Web**  -  MIT.
- **Application code**  -  MIT. See [`LICENSE`](../../LICENSE) and [`NOTICE`](../../NOTICE).

This is an independent demo and is not affiliated with FluidVoice, NVIDIA, Moondream, Reson8, Alibaba Cloud, IBM, Hugging Face, or Fermion Research.
