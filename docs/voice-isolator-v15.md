# Voice Isolator v1.5 in Speech repair

Inworld released [Voice Isolator v1.5](https://huggingface.co/inworld/voice-isolator-v1.5)
on December 22, 2026 under Apache-2.0. This note records the model study, the
benchmark against the speech-repair denoisers already in the app, and how the
model is wired into Audio Studio.

## What the model is

- Offline, full-band 48 kHz speech isolation and source separation. The
  offline checkpoint has 130.9M parameters and a voice-policy knob:
  `foreground` (main speaker), `both` (everyone talking), and `vocals` (sung
  voice plus accompaniment). The speech network is 64.0M parameters; the
  vocals policy adds a gated 66.8M branch.
- A band-split dual-path network over the 48 kHz STFT (`n_fft` 2048, hop
  480, 10 ms frames). Each frame is split into 46 bands, narrow at low
  frequency and wide at the top, with width 512 tokens. Seven blocks alternate
  time attention with rotary positions and exclusive self-attention, and
  Mamba along time plus Mamba across bands (state 16). Per-band heads predict
  a bounded complex mask and a bounded residual added to the input spectrum.
- Offline speech policies render 8 s windows overlapping by 2 s. The output is
  `input + iSTFT(correction)`, so it keeps the room and timing of the voice.
- Known limit from the model card: this is denoising, not restoration. It
  removes what surrounds the voice and does not rebuild lost high
  frequencies. Vocals can lose brightness under loud drums or drop out on
  sustained notes.
- The checkpoint is a 523.7 MB safetensors file. The realtime causal
  checkpoint is a separate release and was not integrated; this app's Speech
  repair is an offline, per-file tool.

## Benchmarks

All runs used the real `repairSpeech` path in headless Edge on Windows with
an NVIDIA Ampere GPU (16 logical cores), cached weights after the first pass.
Timing includes worker startup, cached model load, processing, and writing
back the channel. The CPU denoisers run on ONNX Runtime WASM; Voice Isolator
v1.5 runs on WebGPU through the hand-written engine described below.

Reproduce on port 5174 with:

```sh
$env:BENCH_CHANNEL = "msedge"
bun bench/speech-repair.mjs deepfilter
bun bench/speech-repair.mjs dpdf
bun bench/speech-repair.mjs isolator
```

### Four seconds of JFK, synthetic noise at 10 dB

Metric: scale-invariant SDR of the output against the clean clip. Input SDR is
10.0 dB. `BENCH_SECONDS=4 BENCH_SNR_DB=10 BENCH_SEED=77` uses the same
protocol as the Browser trials panel.

| Model | Output SDR | Warm time | First use |
| --- | ---: | ---: | --- |
| DeepFilterNet3 (CPU WASM) | 17.0 dB | 1.46 s | 16 MB download |
| DPDFNet2 (CPU WASM) | 20.6 dB | 1.66 s | 10.5 MB download |
| Voice Isolator v1.5 (WebGPU) | **22.0 dB** | **0.82 s** | 256 MB speech weights, then 130 MB cached |

### Longer clips and strength

Three-second and nine-second JFK clips at 0 dB input SDR (default
`bench/speech-repair.mjs` run, seed 915663). Strength values show the effect
of the same attenuation setting used by the existing denoisers.

| Model | 3 s, full (100 dB) | 3 s, 24 dB | 3 s, 12 dB | 9 s, full |
| --- | ---: | ---: | ---: | ---: |
| DeepFilterNet3 | 14.5 dB, 1.13 s | 13.1 dB | 4.5 dB | 13.7 dB, 2.32 s |
| DPDFNet2 | 16.1 dB, 1.46 s | 15.6 dB | 10.7 dB | 15.2 dB, 2.96 s |
| Voice Isolator v1.5 | **16.7 dB, 0.75 s** | **16.0 dB** | **10.7 dB** | **15.7 dB, 1.98 s** |

On the same clip PyTorch produced 16.70 dB and 15.69 dB at 3 s and 9 s, so the
browser engine and repacked float16 weights match the reference closely. The
first Voice Isolator v1.5 run reads only the speech-network tensors from the
safetensors file with HTTP Range requests: 256 MB instead of the full 524 MB
checkpoint, in one contiguous range for the official file. At about 10 MB/s
the first run took about 30 s end to end in the browser check, down from about
54 s for the full-file download. Servers or proxies that ignore Range requests
fall back to the full download automatically. Later jobs read the 130 MB
packed blob from Cache Storage; GPU memory during a job is about 780 MB and
is released when the worker ends.

## Stem Splitter check

The same checkpoint also carries a `vocals` policy for songs: a gated 66.8M
branch adds stereo cross-channel adapters, four refiner blocks, and separate
vocals and accompaniment decoders, and renders 12 s stereo windows with 2 s
crossfades. To see whether it belongs in Stem Splitter, I ran the official
PyTorch implementation (CPU, float32, `policy="vocals"`) on the same three
6.8 s SigSep MUSDB18 clips used by the [Stem Splitter benchmarks](stem-splitter.md),
resampling 44.1 kHz to 48 kHz and back with the library's `kaiser_best`
resampler and scoring each clip the same way: vocal SDR against the reference
vocals, music SDR against the shared error energy. The comparison column uses
the values already published in that document.

| Model | Vocals SDR | Music SDR | Stems | Notes |
| --- | ---: | ---: | ---: | --- |
| Mel-Band RoFormer Kim | 13.04 dB | 16.67 dB | 2 | WebGPU, 474 MB |
| SubRoFormer Base EMA | 14.23 dB | 17.87 dB | 4 | WebGPU, 97M params |
| Kim Vocal 2 | 12.11 dB | 15.75 dB | 2 | WebGPU, 67 MB |
| SCNet Small | 10.54 dB | 14.17 dB | 4 | Default on WebGPU, 27 MB |
| Voice Isolator v1.5, `vocals` policy | 10.19 dB | 13.83 dB | 2 | Official PyTorch, CPU |
| HTDemucs 4-stem | 9.86 dB | 13.49 dB | 4 | Default on CPU |
| KARA 2 | 5.64 dB | 9.28 dB | 2 | Karaoke model, keeps backing vocals |

Per-clip Voice Isolator v1.5 vocal SDR was 15.17 dB on So Easy, 6.99 dB on
Siren, and 8.40 dB on Borderline. Each clip took about 67 s on 12 CPU threads,
and the stereo checkpoint would need about 260 MB of packed weights (versus
130 MB for the foreground speech network).

The vocals policy is usable, slightly ahead of HTDemucs on these clips, but it
does not beat the existing WebGPU stem models (SCNet Small, Kim Vocal 2,
Mel-Band RoFormer) and it produces only vocals and accompaniment. Adding the
stereo cross-channel branch, refiner blocks, and two decoders to the WebGPU
engine would be a large change for no quality win over the current Stem
Splitter set, so this integration keeps it scoped to Speech repair.

## Implementation

| File | Role |
| --- | --- |
| `src/audio/voice-isolator-v15-dsp.ts` | Pure STFT/iSTFT (periodic Hann, reflect/constant padding like `torch.stft`), 8 s window planning with 2 s crossfades, strength blend. Tested on Bun. |
| `src/audio/voice-isolator-v15-pack.ts` | Browser repack of the official safetensors checkpoint: reads the header, plans the Range requests for the speech tensors, transposes matrices for the engine, folds the band embedding and both speech policy rows (`foreground`, `both`) into two encoder bias tables, and stores matrices as float16 and norms/biases/Mamba parameters as float32. Repacking took about 0.3 s in Bun. |
| `src/audio/voice-isolator-v15-engine.js` | Hand-written WebGPU engine adapted from [mrfakename/voice-isolator-webgpu](https://huggingface.co/spaces/mrfakename/voice-isolator-webgpu) (Apache-2.0). Arithmetic is float32; float16 is only weight storage. |
| `src/audio/voice-isolator-v15-worker.ts` | Owns the GPU device and engine. Downloads the needed tensor ranges once (falling back to the full file), packs and caches the blob, runs windows with the chosen speech policy, blends strength, returns one channel. |
| `src/audio/voice-isolator-v15.ts` | Client wrapper used by `speech-repair-client.ts`; terminates the worker on abort to free GPU memory. |
| `src/audio/voice-isolator-v15-manifest.json` | Band edges, architecture and packed tensor offsets, derived from the pinned checkpoint `14391577db79d697cd9128bf04d0cb8ce511c2b9`. |
| `src/audio/voice-isolator-v15-config.ts` | Pinned source URL, expected sizes, cache name and key. |

Integration choices:

- Audio Studio's existing **Speech repair** panel gains a third **Noise
  removal model** option, `Voice Isolator v1.5 · WebGPU · 256 MB first use`.
  It is disabled when WebGPU is unavailable in the current session. The
  default remains DeepFilterNet3, so small devices and CPU-only mode do not
  pay for a larger download.
- Both speech policies are wired. `foreground` is the default (main speaker);
  **Keep all speakers** switches to the checkpoint's `both` policy, which keeps
  quieter and overlapping voices too. The `vocals` policy and its stereo
  branch are not packed into the cached blob.
- The existing strength selector is honored by blending the separated voice
  with the removed background: `voice + 10^(-dB/20) * (input - voice)`.
  Full (100 dB) returns the model's voice alone; 24 dB and 12 dB let a scaled
  copy of the background back in.
- The first use reads the speech tensors from the official safetensors file on
  Hugging Face with Range requests and keeps the 130 MB packed blob in the
  `localscribe-voice-isolator-v15-v2` cache. The old v1 cache is deleted after
  a successful load. The cache appears in the Models and storage list and is
  cleared by **Delete all cached model files**.
- The model card, the checkpoint NOTICE (training-data credits), and the
  WebGPU engine attribution are recorded in [NOTICE](../NOTICE).

## Tests

`tests/voice-isolator-v15.test.ts` covers the STFT/iSTFT round trip, frame
counts, window planning, crossfade identity, abort handling, strength blend,
float32 to float16 rounding (including subnormals and ties), manifest
alignment and coverage, the tensor Range plan, the `both` policy bias table,
and the packing layout for every tensor family with a synthetic safetensors
checkpoint. `tests/browser/browser-speech-repair.mjs` runs all three denoisers
through `repairSpeech` in Edge, checks the cached second Voice Isolator run,
abort cleanup, the keep-all-speakers controls, and the disabled option without
WebGPU.
