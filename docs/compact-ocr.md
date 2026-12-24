# Compact browser OCR candidates

The app downloads 1,823,327,096 bytes for its [FP16 ONNX export](https://huggingface.co/cursedhelm/PaddleOCR-VL-1.8-ONNX/tree/main)
including the tokenizer. See `src/ocr/paddleocr-vl-storage.ts`. Vision Studio
recognizes a selected region. The published [PaddleOCR-VL 1.8](https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.8)
score of 97.44 on OmniDocBench v1.6 is for a full-page pipeline including layout.
The figures below are published results and download sizes. Most candidates
have not been evaluated locally; PP-OCRv6 Small has and is now the default
PP-OCRv6 pair.

## Shortlist

| Candidate | Size | Evidence and limits |
|---|---:|---|
| [Xiaomi-OCR-0](https://github.com/xiaomi-research/Xiaomi-OCR-0) | 0.8B, [1.75 GB weights](https://huggingface.co/xiaomi-research/Xiaomi-OCR-0/tree/main) | September 2026. Its two-stage pipeline reports 96.83 on OmniDocBench v1.6, 95.24 on Real5 and 87.94 on Wild. Paddle reports 97.44, 94.67 and 91.18 respectively. Close overall, little download saving at native precision. [LiteRT INT8](https://huggingface.co/litert-community/Xiaomi-OCR-0) is about 1.27 to 1.31 GB and needs a different runtime. |
| [Hiro-MOSS-OCR](https://huggingface.co/PatSnap/Hiro-MOSS-OCR-0.3B) | 321M, [1.35 GB weights](https://huggingface.co/PatSnap/Hiro-MOSS-OCR-0.3B/tree/main) | May 2026. Cropped text, tables and formulas. English, Japanese and Chinese. Its 94.46 result uses supplied layout labels and cannot be ranked directly against end-to-end results. FP16 weights would take roughly 642 MB before packaging. |
| [PP-OCRv6 Small](https://www.paddleocr.ai/latest/en/version3.x/algorithm/PP-OCRv6/PP-OCRv6.html) | About 31 MB for [detection](https://huggingface.co/PaddlePaddle/PP-OCRv6_small_det_onnx/tree/main) and [recognition](https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx/tree/main) ONNX weights | Supports 50 languages. Now the default PP-OCRv6 pair in Vision Studio and Documents, with tiny available as a smaller alternative. It does not supply table or formula markup. See the local benchmark below. |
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
own browser cache. Production defaults to Q8 when Float16Array is available.
The Q8 app check covered English and Portuguese, text download and a
cache-only reload with all model requests blocked.

## Real document benchmark

Both profiles produced identical text on 21 of 22 crops. Q8 inserted extra
spaces between fields on one Brazilian receipt. After NFC and whitespace
normalization both produced 25 edits in 2,171 reference characters (1.15%).
The manually transcribed references include punctuation and reading order.
One Brazilian form had an alternative field order. Both readers merged
overlapping prices on a receipt. Numeric recall counts exact tokens per
crop, including repeated occurrences and separators. It does not verify
that a value belongs to the right field.

| Group | Crops | CER, both | Numbers, both | FP16 median | Q8 median |
|---|---:|---:|---:|---:|---:|
| English | 11 | 0.17% | 24/24 | 1,502 ms | 1,602 ms |
| Brazilian Portuguese | 11 | 2.31% | 25/27 | 1,431 ms | 1,237 ms |
| Invoices | 7 | 3.35% | 23/23 | 1,661 ms | 1,621 ms |
| Scans | 7 | 0.91% | 15/15 | 1,431 ms | 1,237 ms |
| Photos | 8 | 0.22% | 11/13 | 1,447 ms | 1,293 ms |
| Overall | 22 | 1.15% | 49/51 | 1,493 ms | 1,329 ms |

These are regions, with multiple crops from some pages. The first variable-size
FP16 run lost its WebGPU device. For the paired run we preserved aspect ratio
and padded both inputs to 784 × 224. Each profile ran in a fresh Edge browser
on an RTX 3060 Ti, with one warm-up then one timed pass. Treat timings as
observations. Full pages, arbitrary resolutions and wider document collections
remain untested.

Sources include [Richmond invoices](https://richmond.gov.uk/media/large/CDH9_redacted.pdf#page=108),
[Brazilian municipal records](https://controladoria.bc.sc.gov.br/wp-content/uploads/2019/11/Presta%C3%A7%C3%A3o-de-Contas-2%C2%AA-parcela-PAIS.pdf#page=45),
[FUNSD](https://github.com/guillaumejaume/FUNSD), [page-dewarp](https://github.com/lmmx/page-dewarp),
[a Brazilian fiscal receipt](https://github.com/ccasilva/ocr_captura_texto_cupom_fiscal)
and [IBM Brazil receipt images](https://github.com/ibmctobr/extract-ocr).
The fixtures are downloaded on demand and checked against SHA-256 digests.
Install pdftoppm, prepare the models as above, then set PADDLE_REAL=1
and ROUNDS=1 before running `bun bench/paddle.mjs fp16 q8`.

### PP-OCRv6 tiny and small

Both pairs ran in WASM on CPU in Edge on the same 22 English and Brazilian
Portuguese document crops after one warm-up call per model. The set includes
7 invoice crops and 4 crops from three Brazilian receipts. Small improved
overall CER from 4.24% to 3.50%, matched more crops exactly, and recovered
more numeric tokens, at about twice the warm latency.

| Model | Bytes | Load | Exact | Overall CER | Numbers | Warm median |
|---|---:|---:|---:|---:|---:|---:|
| PP-OCRv6 tiny | 6,243,229 | 3.43 s | 9/22 | 4.24% | 40/51 | 78 ms |
| PP-OCRv6 small | 31,039,890 | 3.55 s | 12/22 | 3.50% | 44/51 | 163 ms |

| Crops | n | CER, tiny | CER, small | Numbers, tiny | Numbers, small | Median, tiny | Median, small |
|---|---:|---:|---:|---:|---:|---:|---:|
| English | 11 | 4.84% | 4.08% | 22/24 | 24/24 | 79 ms | 185 ms |
| Brazilian Portuguese | 11 | 3.52% | 2.82% | 18/27 | 20/27 | 69 ms | 155 ms |
| Invoices | 7 | 1.67% | 0.42% | 22/23 | 23/23 | 79 ms | 176 ms |
| Receipts | 4 | 4.05% | 7.66% | 5/12 | 6/12 | 62 ms | 148 ms |
| Receipts and invoices | 11 | 2.43% | 2.71% | 27/35 | 29/35 | 69 ms | 155 ms |

Small is much stronger on invoice fields and on both languages overall. On
the four noisy Portuguese receipt crops tiny had lower CER, though small
recovered one more numeric token. Small remains the default for stronger
overall and invoice accuracy; choose tiny in Documents or Vision Studio for
the 5x smaller download and faster CPU latency. Load timings include transfer
and session setup and vary with network and machine. Reproduce with
`bun bench/ocr-models.mjs` against a running dev server; raw results live in
`bench/results/pp-ocrv6-models.json`.

### Delivery

The default loader converts original weights to Q8 in bounded chunks while
writing the browser cache. Existing FP16 files are converted locally on
first use. This saves storage, but fresh installs still transfer 1.82 GB.
To serve the 946 MB package directly, set VITE_PADDLE_Q8_URL to an asset
directory with the two tokenizer JSON files and original vision and decoder
graphs from assets/ plus the three packed data files from q8/. The browser
must have permission to read those files across origins. Browsers lacking
Float16Array use FP16. All versions require WebGPU with shader-f16.

## Other compression options

For the same language coverage and tasks, try compressing PaddleOCR-VL 1.8.
The [community Q4 decoder and Q8 vision projection](https://huggingface.co/sinkect/PaddleOCR-VL-1.8-GGUF-Q4/tree/main)
total 897,785,440 bytes. This illustrates the size target. GGUF cannot
load through our ONNX pipeline. The [mixed INT8 ONNX export](https://huggingface.co/NeroUCH/PaddleOCR-VL-1.8-ONNX)
keeps some components in FP32 and is larger than our FP16 download.

Expand the sample set before considering Q4.
Include Portuguese invoices, English receipts, small print, accented names,
rotated phone photos, tables and equations. Record character error rate,
exact numbers, table structure, first-load bytes, warm latency and peak GPU
memory. Use full-page scores only for pipelines with layout detection.
