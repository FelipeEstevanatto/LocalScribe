# Compact browser OCR candidates

The app downloads 1,823,327,096 bytes for its [FP16 ONNX export](https://huggingface.co/cursedhelm/PaddleOCR-VL-1.8-ONNX/tree/main)
including the tokenizer. See `src/paddleocr-vl-storage.ts`. Vision Studio
recognizes a selected region. The published [PaddleOCR-VL 1.8](https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.8)
score of 97.44 on OmniDocBench v1.6 is for a full-page pipeline including layout.
The figures below are published results and download sizes. These candidates
have not been evaluated locally.

## Shortlist

| Candidate | Size | Evidence and limits |
|---|---:|---|
| [Xiaomi-OCR-0](https://github.com/xiaomi-research/Xiaomi-OCR-0) | 0.8B, [1.75 GB weights](https://huggingface.co/xiaomi-research/Xiaomi-OCR-0/tree/main) | September 2026. Its two-stage pipeline reports 96.83 on OmniDocBench v1.6, 95.24 on Real5 and 87.94 on Wild. Paddle reports 97.44, 94.67 and 91.18 respectively. Close overall, little download saving at native precision. [LiteRT INT8](https://huggingface.co/litert-community/Xiaomi-OCR-0) is about 1.27 to 1.31 GB and needs a different runtime. |
| [Hiro-MOSS-OCR](https://huggingface.co/PatSnap/Hiro-MOSS-OCR-0.3B) | 321M, [1.35 GB weights](https://huggingface.co/PatSnap/Hiro-MOSS-OCR-0.3B/tree/main) | May 2026. Cropped text, tables and formulas. English, Japanese and Chinese. Its 94.46 result uses supplied layout labels and cannot be ranked directly against end-to-end results. FP16 weights would take roughly 642 MB before packaging. |
| [PP-OCRv6 Small](https://www.paddleocr.ai/latest/en/version3.x/algorithm/PP-OCRv6/PP-OCRv6.html) | About 31 MB for [detection](https://huggingface.co/PaddlePaddle/PP-OCRv6_small_det_onnx/tree/main) and [recognition](https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx/tree/main) ONNX weights | Supports 50 languages. Strong first candidate for plain text and bounding boxes. It does not supply table or formula markup. Test Brazilian Portuguese accents and mixed scripts before making it a default. |
| [GLM-OCR INT8](https://huggingface.co/brad-agi/glm-ocr-onnx-webgpu) | About 1.22 GB for the basic browser path | The export lists separate prefill and decode graphs for faster cached decoding, increasing the download. The [original model's](https://huggingface.co/zai-org/GLM-OCR) 94.62 score is for OmniDocBench v1.5. |
| [Typhoon OCR 2](https://huggingface.co/typhoon-ai/typhoon-ocr2-0.8b) | 0.8B | Thai and English page parsing. Its reported 89.37 on OmniDocBench v1.6 trails the current pipeline. |

## Local PaddleOCR-VL 1.8 results

Edge 159 on an RTX 3060 Ti, using WebGPU with FP16 support. Each profile
ran in a fresh browser with local HTTP assets. We rendered the same 12
English and Brazilian Portuguese crops three times, then measured the last
24 calls. Load includes local transfer, browser storage and session setup.
It is a single observation per profile and excludes the first inference.

| Export | Bytes including tokenizer | Load | Warm median | Warm mean | Exact FP16 matches |
|---|---:|---:|---:|---:|---:|
| FP16 | 1,823,327,096 | 11.56 s | 1,033 ms | 1,082 ms | 36/36 |
| Q8 | 946,025,139 | 11.21 s | 1,009 ms | 1,027 ms | 36/36 |
| Q4 decoder + Q8 vision | 776,995,165 | 8.49 s | 1,026 ms | 1,042 ms | 27/36 |

All profiles matched 11 of 12 references after whitespace normalization.
All confused O/0 and l/1 in the same serial number. Q4 changed line breaks
or table spacing on three crops. Q8 saved 48.1% and preserved the exact
FP16 output. Q4 saved 57.4%. The small warm latency differences could be
run variation. These synthetic tests do not establish parity on real scans.

Q8 stores signed bytes in blocks of 64 with FP16 scales. Vision and Q8
decoder weights expand to FP16 when loaded, so peak memory can still be high.
The embedding table stays packed and expands only selected rows. Q4 uses
ONNX Runtime MatMulNBits with 32-weight blocks in the decoder. The model
still requires WebGPU, shader-f16 and browser Float16Array support.

### Reproduce locally

Run `bun bench/paddle-download.mjs` and `bun bench/paddle-pack.mjs`.
These verify and convert the pinned files under `temp/perf/paddleocr-vl/`.
Start `bun run dev --port 5174`. From another terminal run
`bun bench/paddle.mjs` with BROWSER_PATH set to the Edge executable.
JSON files contain raw texts and latencies. SMOKE_URL overrides the dev URL.

For Vision Studio in PowerShell, start a separate dev server with
`$env:VITE_PADDLE_LOCAL='q8'` followed by `bun run dev --port 5187`.
Open `/ocr-vl/`. Use `q4` for the smaller decoder. Each profile has its
own browser cache. Production builds keep the published FP16 export.
The Q8 app check covered English and Portuguese, text download and a
cache-only reload with all model requests blocked.

## Other compression options

For the same language coverage and tasks, try compressing PaddleOCR-VL 1.8.
The [community Q4 decoder and Q8 vision projection](https://huggingface.co/sinkect/PaddleOCR-VL-1.8-GGUF-Q4/tree/main)
total 897,785,440 bytes. This illustrates the size target. GGUF cannot
load through our ONNX pipeline. The [mixed INT8 ONNX export](https://huggingface.co/NeroUCH/PaddleOCR-VL-1.8-ONNX)
keeps some components in FP32 and is larger than our FP16 download.

Extend testing to real documents before changing the default.
Include Portuguese invoices, English receipts, small print, accented names,
rotated phone photos, tables and equations. Record character error rate,
exact numbers, table structure, first-load bytes, warm latency and peak GPU
memory. Use full-page scores only for pipelines with layout detection.
