# Transcription, models, and exports

Speech recognition in **Audio to text**, plus the model catalog and export pipeline. Setup and the quick start live in the [README](../../README.md); the [feature index](../FEATURES.md) lists the other areas.

## Recording and dictation

**Record from microphone** asks for permission, shows a live level meter and timer, and turns the
recording into the same `File` the upload path uses. The clip is decoded by the Web Audio API and
never uploaded. Stopping a recording starts transcription automatically. `Esc` cancels a recording.
Microphone access requires HTTPS or `localhost`.

**Clean up dictated punctuation and numbers** is opt-in. It is applied to the final transcript:
“comma”, “full stop”, “question mark”, and number words become punctuation and digits. The parser
deliberately leaves ambiguous sequences alone (for example “ten thirty” is not turned into 40).

## Vocabulary

The **Vocabulary** panel in Audio to text keeps a local glossary of names, products, acronyms, and phrases. Enter one term per line (commas separate several terms on a line) or add a heard-to-wanted alias as `heard = wanted`. After transcription, whole words and phrases are matched and replaced with the preferred spelling; plain terms also fix close typos and casing. **Check transcript** previews grouped suggestions on the current text, and **Apply corrections** writes them into the editable transcript. The list is saved in this browser and never uploaded.

## Presets, model fit, and the session strip

The preset row chooses a model for a job: voice note (Moonshine Tiny), English dictation (Fluid
Speech Mini), multilingual (Parakeet Ultra), meeting (Qwen3-ASR 0.6B), compact multilingual transcription (Phonon-2.5),
translation (Granite Speech, WebGPU only), and long-tail languages (Omnilingual). Every preset is
just a model, language, and clean-mode selection; it can be changed afterwards.

The session strip above the input shows the selected model, variant, estimated fit for this device,
cache state, and backend. Model cards carry a **Best for** label and a **Runs here** / **WebGPU
required** / **Heavy on mobile** label. A model that cannot run is still inspectable, but the app
explains why before a download starts.

## Exports, history, and the queue

The transcript can be downloaded as TXT, SRT, VTT, Markdown, JSON, or CSV. SRT, VTT, JSON, and CSV
include segment times. JSON and Markdown also include model and recording details.

**History on this device** is off by default. When enabled, finished transcripts are stored in
IndexedDB (text and segment timings only; audio is never persisted). Turning the switch off deletes
the database. History entries can be reopened, deleted individually, or cleared together.

**The batch queue** lives in **Audio to text**, below the recorder. It accepts multiple audio or
video files and processes them one at a time using the model, language, backend, and clean mode
shown in its settings row; **Change settings** jumps to the model controls above. Completed rows
offer a TXT download. Failed and cancelled rows can be retried, and pausing leaves the remaining
files queued. Turn on history to keep completed transcripts after closing the app.

Speech recognition runs in a dedicated worker. Imports of 16 kHz mono, 16-bit PCM WAV files at
least two minutes long read audio in bounded blocks and retain waveform peaks for seeking.
Other inputs use the browser’s Web Audio decoder, which loads the full decoded audio into memory.

## Supported models

| Model | Download | Languages | Reported accuracy | Pipeline |
| --- | --- | --- | --- | --- |
| **Fluid Speech Mini** *(default)* | **~300 MB** | English | 4.53% average on 8 public English sets (self-reported) | Split frontend → encoder → decoder + joint |
| **Moonshine Tiny** | **~113 MB FP32 / 32 MB Q8** | English | 12.66% average on 8 English sets (Moonshine) | Transformers.js / WASM |
| **Moonshine Base** | **~251 MB FP32 / 67 MB Q8** | English | 10.07% average on 8 English sets (Moonshine) | Transformers.js / WASM |
| **Whisper Tiny / Base / Small Timestamped** | **~154 / 294 / 971 MB FP32** | 99 languages | Use the local benchmark | Transformers.js / WASM, optional Q8, estimated words in JSON |
| **Fluid Speech Pro  -  Compact** | **~801 MB** | 25 European languages | 6.06 average WER on the Open ASR Leaderboard (model card) | Fused FastConformer-TDT |
| **Fluid Speech Pro  -  Full** | **~2.67 GB** | 25 European languages | Same model, fp32 weights | Fused FastConformer-TDT · **blocked in Chromium** |
| **Parakeet Redux** | **~263 MB FP32 decoder / 208 MB INT8 decoder** | 25 European languages | 5.69% average on 7 English sets (Moondream) | Fused 2-bit Parakeet TDT |
| **Parakeet Ultra** | **402 MB (4-bit encoder) / 456 MB FP32 decoder / 497 MB WebGPU int4** | 25 European languages | 5.80% on 7 English sets, 9.55% on FLEURS (Redux 6.26% / 11.62%, same harness) | Fused 4-bit Parakeet TDT |
| **Phonon-2.5** | **380 MB** | 25 European languages | 5.06% average WER on 7 English sets (Fermion) | Projected TDT encoder + INT8 decoder with word timestamps |
| **Rumble-2-Flash** | **~656 MB** | 45 languages, auto-detected | 6.60 average English WER on 9 sets (Reson8) | Qwen3 conv frontend + encoder + KV-cache decoder |
| **Cohere Transcribe 2.0** | **~1.62 GB** | 14 languages, auto-detected | 4.39% English WER across 7 datasets (Cohere) | WebGPU with shader-f16, 4-bit, 30 s chunks, clean mode or verbatim |
| **Cohere Transcribe 2.0 Nano** | **~546 MB** | 14 languages, auto-detected | 5.22% English WER across 7 datasets (Cohere) | 4-bit, WebGPU or CPU, 30 s chunks, clean mode or verbatim |
| **Nemotron 3.5 ASR Streaming** | **~790 MB INT4** | 19 locales, auto-detected | 11.09% English WER on Open ASR (NVIDIA) | CPU streaming in 560 ms steps, 19 transcription-ready locales |
| **Qwen3-ASR 0.6B** | **~987 MB** | 30 languages + 22 Chinese dialects | 2.11% / 4.55% WER on LibriSpeech clean / other (Qwen) | Qwen3 conv frontend + encoder + KV-cache decoder |
| **Qwen3-ASR 1.7B Preview** | **1.92 GB** | 30 languages + 22 Chinese dialects | 4.3% WER on 22 Brazilian Portuguese clips (LocalScribe) | WebGPU with shader-f16, 4-bit decoder, 15-second chunks |
| **Omnilingual ASR 300M** | **~1.30 GB FP32 / 328 MB INT8** | 1,600+ languages | Meta: CER < 10 for 78% of languages | OmniASR CTC · raw waveform |
| **Granite Speech 5.0 2B** | **~1.73 GB** | 6 languages + English translation | 2.43% WER on the 73-utterance LibriSpeech dummy set (4-bit ONNX) | Transformers.js / WebGPU |
| **Whistle** | **~18 MB** (17 MB model + 1.3 MB engine) | English, German, French, Spanish, Italian, Dutch, Polish | Not published on the model card | Cactus WebAssembly engine · word timestamps |
| **Peel Listen 1** | **46 MB 4-bit / 71 MB 8-bit** | English | 6.49% average WER on 7 English sets (8-bit, model card); 4.93% on our 12 FLEURS clips | TypeScript Kaldi fbank + Zipformer2 transducer on CPU/WASM, 4-path beam search, digits and punctuation |

Fluid Speech Mini is the default English dictation model. Vision, Kokoro, Moonshine, Whisper, and Omnilingual default to FP32. Parakeet Redux defaults to the FP32 decoder with its losslessly packed ternary encoder. Choose a compact variant for lower download and memory requirements. Some browser exports have a single precision, and Fluid Speech Pro’s FP32 package exceeds the loader’s single-file limit.

**Batch decoding (experimental)** defaults to Automatic on WebGPU for both Cohere models and the FP32 decoder variants of Parakeet Redux and Ultra. Phonon supports Automatic on CPU and WebGPU. Fluid Mini uses Automatic batching on WebGPU. With batching enabled, the encoder can process smaller groups within a decoder batch. On WebGPU, Cohere Nano groups up to four segments and Cohere 2 up to two, subject to GPU buffer limits. Parakeet groups compatible segments up to about 20 seconds long, with a limit of four for Redux and two for Ultra. Typical 30-second segments use serial encoding and batched decoding. Mini groups up to four segments on WebGPU or two on CPU. On CPU, Automatic keeps Mini serial because batching did not consistently speed up long recordings. You can still select a batch size manually. The number beside Automatic is the maximum segments processed together from one file. The app picks a limit using device capabilities and retries smaller groups if a batch fails. Choose Off for the earliest first-segment result, or set the group size manually. Larger groups use more memory. [See the speed and accuracy tests](../stt-profiling.md#vein-and-long-recordings).

The picker also shows model family, the **exact language names**, release date, license, accuracy notes, and a per-variant size. The comparison table lists every model’s exact languages; Qwen3-ASR also lists its 22 Chinese dialects. A language override appears for Rumble-2-Flash, Cohere Transcribe 2.0, Cohere Transcribe 2.0 Nano, Nemotron 3.5 ASR Streaming, and Qwen3-ASR, with **Auto-detect** as the default.

## Speaker detection

**Detect speakers** labels who spoke when with **Nemotron 3 Diarization** (Streaming Sortformer, about 80 MB, downloaded once and cached). It supports up to 8 speakers and can run automatically after each transcription. Speaker labels are stored with the local history entry when history is enabled. Nemotron is a diarization model only; transcription still uses the selected speech model.

### Granite Speech requires WebGPU

Granite Speech’s 4-bit `embed_tokens` uses `GatherBlockQuantized`, which ONNX Runtime only implements for WebGPU. On a browser without a WebGPU adapter the app shows a clear error and does **not** download the 1.7 GB of weights. Use a WebGPU-capable desktop Chrome or Edge for Granite; all other models have a CPU/WASM path.

## Researched but not selectable

- **Fluid Speech Pico**  -  159 MB announced, not released yet.

## Fluid Speech Pro / Parakeet Redux I/O

Both use the `onnx-asr` fused layout:

```text
encoder-model*.onnx
  audio_signal      float32 [1, 128, T]
  length            int64   [1]
  outputs           float32 [1, 1024, T/8]
  encoded_lengths   int64   [1]

decoder_joint-model*.onnx
  encoder_outputs   float32 [1, 1024, 1]
  targets           int32   [1, 1]       previous token (blank first)
  target_length     int32   [1]
  input_states_1    float32 [2, 1, 640]
  input_states_2    float32 [2, 1, 640]
  outputs           float32 [1, 1, 1, 8198]  8193 token + 5 duration logits
  output_states_1   float32 [2, 1, 640]
  output_states_2   float32 [2, 1, 640]
```

## Fluid Speech Mini I/O

```text
frontend.onnx   input_features float32 [1, T, 128], attention_mask int64 [1, T]
             →  hidden_states  float32 [1, T', 1024]
encoder.onnx    hidden_states  float32 [1, T', 1024], length int64 [1]
             →  encoder_out    float32 [1, T', 1024]
decoder.onnx    token int64 [1, 1], h_in/c_in float32 [2, 1, 640]
             →  decoder_out float32 [1, 640], h_out/c_out float32 [2, 1, 640]
joint.onnx      encoder_frame float32 [1, 1024], decoder_out float32 [1, 640]
             →  logits float32 [1, 8198]
```

Fluid Speech Mini’s tokenizer is a `tokenizer.json` (BPE, 8193 entries, `<blank>` at id 8192), not a `vocab.txt`.

## Qwen3-ASR I/O

Rumble-2-Flash and Qwen3-ASR 0.6B use the sherpa-onnx Qwen3 export:

```text
conv_frontend.onnx
  input_features          float32 [1, frames, 128]     Whisper log-mel
  conv_output             float32 [1, tokens, 896]

encoder.int8.onnx
  input_features          float32 [1, tokens, 896]
  feature_attention_mask  bool    [1, tokens]
  audio_features          float32 [1, tokens, 1024]

decoder.int8.onnx
  input_ids               int64   [1, seq]
  audio_features          float32 [1, tokens, 1024]
  attention_mask          int64   [1, seq]
  cache_position          int64   [seq]
  cache_key_i/value_i     float32 [1, max_total_len, 8, 128] × 14 or 28 layers
  logits                  float32 [1, seq, vocab]
  key_delta_i/value_delta_i float32 [1, seq, 8, 128]
```

The decoder emits KV **deltas**, which are copied into preallocated caches. The cache tensors must be passed at their full `max_total_len`; the export rejects shorter slices even though the dimension is symbolic. The int8 decoder stays on WASM because its dynamic-quantized matmuls and KV cache are not a good fit for WebGPU.

Whisper log-mel is implemented in [`src/asr/whisper-mel.ts`](../../src/asr/whisper-mel.ts): 25 ms Hann window, 10 ms hop, 400-point FFT, 128 Slaney mel bins, `log10`, clamp, and `(x + 4) / 4`. The frame offset is Kaldi’s `t * 160 - 120`, not OpenAI Whisper’s `t * 160 - 200`.

## Peel Listen 1 I/O

```text
encoder.int8.onnx   x        float32 [1, T, 80]    Kaldi 80-bin fbank
                    x_lens   int64   [1]           valid fbank frames
                 -> encoder_out       float32 [1, T/4, 512]
                    encoder_out_lens  int64   [1]

decoder.int8.onnx   y        int64   [N, 3]        last 3 tokens, padded with -1
                 -> decoder_out float32 [N, 512]

joiner.int8.onnx    encoder_out float32 [N, 512], decoder_out float32 [N, 512]
                 -> logit       float32 [N, 500]
```

The frontend is a TypeScript port of kaldi-native-fbank: 16 kHz, 25 ms Povey window, 10 ms hop, no dither, DC removal, pre-emphasis 0.97, `snip_edges=false` with 120-sample reflection padding, 80 Kaldi-scale mel triangles from 20 Hz to 7600 Hz, and `ln(max(energy, FLT_EPSILON))`. Encoder frames advance every 40 ms. Decoding uses sherpa-onnx modified beam search with `max_active_paths=4`, log-sum-exp merging of identical paths, and length-normalized final selection. Token 0 is blank, token 7 is unknown (`<unk>`), and markers such as `<cap>`, `<upp>`, `<.>`, `<,>`, `<?>` are cleaned up after decoding; spoken numbers use the model's digit conversion. The 46 MB build uses 4-bit `MatMulNBits`; the 71 MB build uses 8-bit `DynamicQuantizeMatMul` and runs faster on WASM in our measurements.

## Granite Speech I/O

Granite is loaded through Transformers.js:

```js
AutoProcessor.from_pretrained(repo);
GraniteSpeechForConditionalGeneration.from_pretrained(repo, {
  dtype: { audio_encoder: 'q4', embed_tokens: 'q4f16', decoder_model_merged: 'q4f16' },
  device: 'webgpu',
});
```

The prompt is `<|audio|>transcribe the speech with proper punctuation and capitalization.` The model files and runtime use the `transformers-cache` Cache Storage bucket. The app configures Transformers.js to load ONNX Runtime WASM from the site itself, not a CDN.

## Tensor-name adaptation

- Fused exports: adjust `TENSOR_ALIASES` in [`src/asr/model.ts`](../../src/asr/model.ts).
- Fluid Speech Mini: adjust `resolveMiniNames()` in the same file.
- Qwen3: adjust `resolveQwenNames()` and the prompt in `transcribeQwen()`.
- The TDT decoder loops use the actual TDT rule: emit a non-blank token, advance the prediction state, and advance the encoder frame by the predicted duration. If duration is 0 and the token is blank, advance one frame; if duration is 0 and the token is non-blank, stay on the frame up to 10 symbols.
- Qwen3’s auto-detect output starts with `language <Name>.`; the app strips only that leading scaffold.
