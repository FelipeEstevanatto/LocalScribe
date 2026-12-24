# LocalScribe feature reference

LocalScribe is a privacy-first media studio that runs in the browser. There is no backend, no account, and no analytics; model weights are downloaded on first use and cached locally.

Setup, commands, and the repository layout live in the [README](../README.md). This file indexes the detailed reference by area:

| Area | Guide |
| --- | --- |
| Audio to text, speech models, exports, history, and the queue | [features/transcription.md](features/transcription.md) |
| Text to speech, phonemizers, voice cloning, and licenses | [features/text-to-speech.md](features/text-to-speech.md) |
| Audio studio, stem separation, effects, and speech repair | [features/audio-studio.md](features/audio-studio.md) |
| Video editor, timeline, captions, export, and screen recorder | [features/video.md](features/video.md) |
| Quick tools | [features/quick-tools.md](features/quick-tools.md) |
| Vision studio | [features/vision.md](features/vision.md) |
| Documents and privacy | [features/documents.md](features/documents.md) |
| Runtime, caching, privacy, browser support, troubleshooting, and credits | [features/platform.md](features/platform.md) |

## Suite pages and routing

The app is a static shell. Each view has its own path route, and legacy hash routes keep working:

| Route | Page |
| --- | --- |
| `/` | Home: searchable and filterable directory of every tool, with favorites |
| `/transcribe/` (legacy `#/transcribe`) | Audio to text: input, session strip, transcript, presets, history, and the batch queue |
| `/text-to-speech/` (legacy `#/tts`) | Text to speech: voice gallery, generation, exports |
| `/audio-studio/` (legacy `#/audio`) | Audio studio: Stem Splitter, pitch and tempo, cutter, effects, joiner, key and BPM, recorder |
| `/video-editor/` (legacy `#/video`) | Video editor: local projects, free multi-track timeline, filmstrip thumbnails, media pool, split, undo, stacked audio, collapsible inspector, captions, and export |
| `/file-converter/` (legacy `#/converter`) | File converter: batch audio, video, image, and document conversion |
| `/video-converter/` (legacy `#/tools`) | Quick tools: single-file video and image tools |
| `/vision-studio/` (legacy `#/vision`) | Vision studio: local image edits and analysis |
| `/document-tools/` (legacy `#/documents`) | Documents and privacy: OCR and redaction for images/PDFs, metadata inspection, batch metadata stripping, checksums, renaming, and ZIP packaging |
| `/screen-recorder/` (legacy `#/record`) | Screen, tab, and camera recorder with microphone and system audio, pause/resume, editor handoff, and transcription |
| `#/queue` | Legacy alias that opens the queue inside Audio to text |
| `/models/` (legacy `#/models`) | Model shelf, variants, downloads, comparison, research |
| `/history/` (legacy `#/history`) | Opt-in local transcripts, stored in IndexedDB |
| `/settings/` (legacy `#/settings`) | Device, storage, benchmark, force CPU/WASM, privacy receipt |

Audio studio tools, document tools, quick tools, and vision tasks also have dedicated public pages, for example `/stem-splitter/`, `/pdf-redaction/`, `/video-compressor/`, and `/background-removal/`.

The sidebar is fixed on desktop and becomes an off-canvas drawer with a top bar on mobile. The page header, active navigation item, and document URL update together. Model, variant, language, clean mode, CPU mode, and tab remain shareable through the query string.

## Programmatic pages and SEO

The production build generates 18 static use-case and language pages from [`seo/pages.ts`](../seo/pages.ts) through the Vite plugin in [`scripts/seo-plugin.ts`](../scripts/seo-plugin.ts):

- Use cases (10): `/audio-to-text/`, `/dictation/`, `/meetings/`, `/subtitles/`, `/podcast-transcription/`, `/interview-transcription/`, `/lecture-transcription/`, `/voice-notes/`, `/call-recordings/`, `/private-transcription/`
- Languages (8): `/languages/spanish/`, `/french/`, `/german/`, `/portuguese/`, `/japanese/`, `/chinese/`, `/hindi/`, `/arabic/`

Each page has its own title, description, intro, bullets, FAQ, model table, related links, canonical URL, Open Graph/Twitter tags, and JSON-LD (`SoftwareApplication`, `FAQPage`, `BreadcrumbList`). The calls to action link back to the app with a preset or an explicit model/language query, and the app lands on the transcriber with that state applied.

The same build writes `sitemap.xml` and `robots.txt`, injects the canonical/Open Graph tags into the app's `index.html`, and generates 144 localized Quick Tools pages (16 tools in 9 languages) plus 9 locale hubs. The sitemap includes `hreflang` alternates for those tool pages, and every page gets a shared 1200×630 social image. [`public/_headers`](../public/_headers) adds immutable caching for hashed assets and COOP/COEP on hosts that honor static header files (GitHub Pages ignores it). Set the deployment origin before building:

```sh
SITE_URL=https://your-domain.example bun run build
```

On GitHub Pages with a project path, include the path:

```sh
SITE_URL=https://<user>.github.io/<repo> bun run build
```

The default is `https://localscribe.app`. If you deploy elsewhere without setting `SITE_URL`, the canonical URLs and sitemap will point at the wrong origin. The Vite dev server does not serve the generated pages; run `bun run build && bun run preview` to inspect them locally.

## Not in this build

- **Models split into sub-2 GB shards** are not available. Fluid Speech Pro Full is a single 2.59 GB file, so it remains blocked with an explanation instead of failing mid-load.
- **Decoder-level phrase boosting** is not wired into the speech models yet. The Audio to text **Vocabulary** panel applies whole-word and phrase corrections (including aliases) to the finished transcript, with a preview before applying.
