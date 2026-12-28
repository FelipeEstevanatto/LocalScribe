# Browser checks

These Playwright scripts drive the real app in a browser. They are separate from `bun test`, which runs the unit suite in `tests/*.test.ts`.

## Running

Start the dev or preview server, then run a script with `SMOKE_URL` pointing at it:

```sh
bun run dev -- --host 127.0.0.1 --port 5174
SMOKE_URL=http://127.0.0.1:5174/ bun tests/browser/browser-directory.mjs
```

Set `BROWSER_PATH` to an installed Chromium, Chrome, or Edge executable to skip Playwright's bundled browser lookup:

```powershell
$env:SMOKE_URL='http://127.0.0.1:5174/'
$env:BROWSER_PATH='C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
bun tests/browser/browser-directory.mjs
```

## CI and local checks

`bun run smoke` and `bun run smoke:media` run in pull request and deployment checks. `bun run check:browser` runs the deterministic shell, converter, queue, settings, review, vocabulary, vision-map, and sample-DSP effects checks in sequence against a running server. The remaining scripts in this folder are manual checks because they need model downloads, WebGPU, local fixtures, or a visible browser window.

The scripts with hardcoded `/src/` imports run against the Vite dev server. Scripts that inspect the production shell, storage, routing, or SEO can run against a preview build.

`browser-speech-repair.mjs` (`bun run check:speech-repair`) is a manual check that needs a running dev server, WebGPU, and network access for model downloads: it verifies all three speech-repair denoisers, Voice Isolator v1.5 caching and abort cleanup, the keep-all-speakers control, and the disabled option without WebGPU.

`browser-peel-listen.mjs` (`bun run check:peel-listen`) is a manual check for Peel Listen 1. It needs a running dev server and downloads the 71 MB model once, then verifies the real Transcribe page transcript, both variant options, the CPU/WASM backend, and a cached second run that makes no Hugging Face requests.
