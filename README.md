# LocalScribe

![LocalScribe, a local media studio](public/og.jpg)

[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-fbf0df.svg?logo=bun)](https://bun.sh)
[![Processing: local](https://img.shields.io/badge/processing-local-green.svg)](docs/FEATURES.md)

A privacy-first media studio that runs in the browser. Transcribe speech, edit audio, cut video, clone a voice, and process images on your own device. There is no backend, no account, and no analytics.

**[Open LocalScribe in your browser](https://felipeestevanatto.github.io/LocalScribe/)** · Built with TypeScript and Bun

The app shell and runtimes ship with the site. Model weights download once into browser cache, after which the tools work offline.

## What is inside

| Tool | What it does |
| --- | --- |
| Audio to text | Local speech recognition, streaming transcript, segment list, language presets, batch queue, and editable exports |
| Text to speech | Seven local engines, voice gallery, streaming playback, and MP3, WAV, OGG, FLAC, M4A, WebM, or Opus output |
| Audio studio | Vocal removal, stem separation, pitch, tempo, cuts, effects, lyrics, joiner, recorder, and multi-step undo |
| Video editor | Multi-track timeline, filmstrips, waveforms, captions, effects, keyframes, proxies, project save and load, and local export |
| Screen recorder | Screen, tab, or camera capture with microphone and system audio |
| Quick tools | Local converters, trims, frame extraction, image edits, and batch jobs |
| Vision studio | Background removal, depth, detection, segmentation, classification, and captioning |
| Documents and privacy | OCR, redaction, metadata stripping, checksums, and clean file batches |
| Models and storage | Model picker, cache state, device fit, quota view, and cache controls |

Every job runs in the tab or in a local worker. The service worker caches the app for repeat visits, and a privacy receipt shows request destinations and response sizes without logging media or text.

![LocalScribe home shows a searchable directory of every tool, grouped by category](public/home-directory.jpg)

## Quick start

Bun is the only supported runtime. Do not use npm, npx, or node.

```sh
bun install
bun run dev
```

Open the local URL printed by Vite. To check a production build:

```sh
bun run build
bun run preview
```

Run the checks before sending changes:

```sh
bun test
bun run typecheck
```

## Repository layout

- `src/`: app entry (`main.ts`), feature folders (`app`, `asr`, `tts`, `audio`, `video`, `vision`, `ocr`, `documents`, `quick-tools`), HTML view partials (`views/`), and split styles (`styles/`)
- `tests/`: Bun unit tests; `tests/browser/`: Playwright browser checks
- `bench/`: reproducible load, media, video, and model benchmarks
- `bench/results/`: saved benchmark results, golden images, and reports
- `docs/`: feature guide (`docs/features/`), current benchmark notes, and dated research notes (`docs/notes/`)
- `public/`: static assets, sample media, model files, and social images
- `scripts/`: build, SEO, and HTML view expansion helpers
- `seo/`: generated page sources
- `.github/workflows/`: GitHub Pages deployment
- `AGENTS.md`: contributor rules

## Documentation

**Current reference**

- [Detailed feature guide](docs/FEATURES.md)
- [Browser check guide](tests/browser/README.md)
- [Media engine plan](docs/notes/media-engine-plan.md)
- [Stem Splitter benchmarks](docs/stem-splitter.md)
- [Voice Isolator v1.5 in Speech repair](docs/voice-isolator-v15.md)
- [Peel Listen 1](docs/peel-listen-1.md)
- [STT benchmark and profiling](docs/stt-profiling.md)
- [TTS benchmark and profiling](docs/tts-profiling.md)
- [Model profiling: OCR, vision, repair and separation](docs/model-profiling.md)
- [Compact OCR candidates](docs/compact-ocr.md)
- [Quick tools verification](docs/quick-tools-verification.md)
- [Media engine benchmark results](bench/results/README.md)
- [Performance benchmarks](bench/README.md)
- [Performance runbook](bench/PERF-RUNBOOK.md)
- [Benchmark acceptance criteria](bench/results/ACCEPTANCE.md)
- [Third-party notices](NOTICE)

**Dated research notes** (snapshots, not current behavior)

- [Model radar, November 2026](docs/notes/model-radar-2026-11.md)
- [Browser model trials, December 2026](docs/notes/model-radar-2026-12.md)
- [Browser video editors, November 2026](docs/notes/browser-video-editors-2026-11.md)
- [Similar software and transcript review ideas](docs/notes/similar-software.md)

## Benchmarks

The benchmark scripts live in `bench/` and are run with Bun. See the runbook for setup and baselines.

```sh
bun run bench:load
bun run bench:video
bun run bench:media
bun run bench:mel
bun run bench:seo
```

## Privacy and licenses

LocalScribe is MIT licensed. Some models and runtimes carry their own terms, including non-commercial voice models. Those credits and license links are collected in [NOTICE](NOTICE).

No upload path exists in the app. Only model weight downloads go to external hosts, and the receipt view reports them by destination and size.
