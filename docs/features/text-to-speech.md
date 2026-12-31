# Text to speech and voice cloning

The eight local speech engines, phonemizers, output formats, and license terms.

## Text to speech and voice cloning

The TTS tab has eight engines. **Pokka Mini Web** streams 24 kHz audio in 15 languages. Choose a language to see its presets. It uses WebGPU when available and falls back to WASM. **Kale TTS 1 Tiny** offers ten English voices on CPU. **tiny-voca** is bundled and starts immediately. **Kokoro-82M** runs through kokoro-js on WASM or WebGPU. **Underdog Woof** is a 41 MB NumPy model with no ONNX graph; a typed-array port runs in a worker, and the weights are cached with the Cache API. **Reverb-TTS** is a 297M zero-shot cloner that runs on WebGPU through Software Mansion's `runntime` runtime. **Phonon 31M** (Gradium, Apache 2.0, ~65 MB) streams English speech while it generates, from a WebAssembly build in its own worker. **Supertonic 3** (Supertone, ~398 MB) speaks 31 languages with 10 preset voices and plays each sentence as soon as it is ready; its weights use OpenRAIL-M, which forbids some uses such as impersonation without consent. New engines plug in through one `TtsPlugin` interface in `src/tts/tts-plugins.ts`.

For Reverb, choose a clean 3-20 second clip of one speaker, type exactly what the clip says, and press **Build voice**. The reference is decoded locally, encoded into codec frames on the GPU, and reused for any text in the selected language. Built voices are cached in the browser keyed by the reference samples, transcript, and language, so a reload can reuse the encoder result. The first load downloads the int4 model and codec and caches them in OPFS.

Playback reuses one Web Audio context per sample rate instead of creating and closing one for every generation, and a new generation cancels the previous one while it is still playing. Backend selection waits for the startup WebGPU check so automatic device choices do not race it. All engines stream sentence or piece audio to the same player as soon as each part is synthesized, and report their active backend in the model metadata.

Supertonic 3 uses 7 flow-matching steps instead of the reference demo's 8, Reverb-TTS uses 6 steps instead of 8, and Woof batches 40 transformer frames per GPU readback. Checks on the extended prompt set kept UTMOS and word error rate within run-to-run variation; six and four Supertonic steps and four or five Reverb steps lowered scores on the larger Portuguese and English sets. Woof's 40-frame output matches the 16-frame output hash exactly. Built Reverb voices are cached locally so rebuilds with the same reference and transcript skip voice encoding. Kale stays on its INT8 CPU graph because the FP32 WebGPU graph produced broken audio in the current ONNX Runtime build. See [TTS benchmark and profiling](../tts-profiling.md) for the measured tradeoffs and per-engine profiles.

Woof and Reverb are **non-commercial** models. Woof requires the credit "Voice by Underdog Woof" and Reverb requires "Reverb-TTS by Software Mansion". See `NOTICE` for the full license text and links.

## Text to speech

The **Text to speech** tab has eight engines. Pokka Mini Web has 30 preset voices. Kale, tiny-voca, Kokoro, Underdog Woof and Phonon speak English; Reverb-TTS clones voices in seven languages and Supertonic 3 speaks 31. Markup such as SSML tags is removed before synthesis, and English-only engines refuse text that is mostly in another script.

**tiny-voca** by Muhammed Nazeem:

| Property | Value |
| --- | --- |
| Parameters | 4.5M |
| Model | 21 MB ONNX, bundled with the site |
| Voices | F2 (female) and M2 (male), American English |
| Output | 24 kHz mono; WAV or a selected export format |
| Language | English |
| License | Apache 2.0 |

**Fast phonemizer (default).** The default path uses dizione's 125k-word IPA lexicon plus [eSpeak NG](https://github.com/espeak-ng/espeak-ng) for unknown words. It needs about 3 MB, no Pyodide, and no NumPy, so the voice starts almost immediately. It is context-free for the small homograph set, so unusual names and noun/verb stress pairs are less reliable.

**Accurate phonemizer.** Selecting *Accurate* uses dizione inside a bundled Pyodide + NumPy worker. That path keeps dizione's context, homograph, number, and text-normalization rules. The first run loads about 25 MB of runtime files plus the 21 MB voice model and 5 MB phonemizer data; later generations start immediately. Typing starts the selected phonemizer in the background.

Both paths run locally; no text or audio is uploaded.

**Kokoro-82M** by hexgrad:

| Property | Value |
| --- | --- |
| Parameters | 82M |
| Model | ~325 MB FP32 or ~88 MB Q8, downloaded from Hugging Face and cached |
| Voices | 28 American and British English voices |
| Output | 24 kHz mono; WAV or a selected export format |
| Language | English (the bundled kokoro-js phonemizer) |
| Compute | CPU FP32 or Q8, WebGPU FP32 |
| License | Apache 2.0 |

Kokoro uses FP32 on CPU/WASM by default and also supports FP32 on WebGPU. Select the smaller Q8 CPU option to reduce the download from about 325 MB to 88 MB. The model and voice files are cached locally after the first generation.

## TTS output formats

The format selector defaults to **MP3 · 128 kbps**. WAV is written directly by the app. MP3 is encoded in the browser with `@breezystack/lamejs`. FLAC, M4A/AAC, WebM/Opus, and Opus/Ogg use Mediabunny with WebCodecs or a lazy extension encoder, so they do **not** load FFmpeg. Ogg Vorbis uses the FFmpeg fallback. The 32 MB FFmpeg core is emitted by Vite and is loaded from the app's origin only when a fallback format or DSP effect is used. Audio and text still never leave the browser.

The download button uses the selected extension (`tiny-voca.mp3`, `kokoro.flac`, and so on), and the player previews the encoded file rather than a hidden WAV.

## Voice engines and licenses

- **Kale TTS 1 Tiny**  -  ~45.7M-parameter model, about 87 MB download, ten synthetic English voices, 24 kHz output, CPU/WebAssembly streaming, Apache 2.0. Notices for its bundled third-party work ships in `public/licenses/kale/`.
- **tiny-voca**  -  4.5M params, 21 MB ONNX bundled with the site, two English voices, Apache 2.0.
- **Kokoro-82M**  -  82M params, ~325 MB FP32 on CPU or WebGPU, ~88 MB Q8 on CPU, Apache 2.0, 28 English voices, 24 kHz output.
- **Underdog Woof**  -  38.2M params, 41 MB NumPy weights, two English voices. A typed-array port runs in a worker. Non-commercial under the Underdog Non-Commercial License 1.0; credit "Voice by Underdog Woof".
- **Pokka Mini Web** uses [Q8 weights](https://huggingface.co/bgub/pokka/tree/1d01f1defb43f71f35869675f0dd00be3a366ed1/pokka-mini-web) and pronunciation dictionaries, about 143 MB downloaded on first use. The worker caches them and fetches each selected voice separately. Fixed speed, no cloning. The [runtime](https://github.com/bgub/pokka/releases/tag/v1.2.0) uses Apache 2.0. See the [credits](../../public/pokka-1.2.0/NOTICE) for the codec, dictionaries, presets and sample clips.
- **Reverb-TTS**  -  297M voice-cloning model, int4 weights plus the Higgs Audio v2 codec, seven languages, WebGPU through runntime. Non-commercial under CC BY-NC 4.0; credit "Reverb-TTS by Software Mansion".
- **Phonon 31M**  -  Gradium's 31M English model, ~65 MB Q8, streams while it speaks, Apache 2.0, through `phonon-tts` (MIT OR Apache-2.0).
- **Supertonic 3**  -  Supertone's flow-matching model, ~398 MB FP32, 31 languages, 10 preset voices, 44.1 kHz. OpenRAIL-M: allowed for commercial use, but with use-based restrictions (no impersonation without consent, no deceptive content, and others). Read the license before publishing audio.

Woof and Reverb-TTS are explicitly non-commercial. Supertonic 3 is OpenRAIL-M with use-based restrictions. See [`NOTICE`](../../NOTICE) for links and full terms.
