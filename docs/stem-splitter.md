# Stem Splitter browser benchmarks

## Method

Edge 159, Ryzen 7 5700X, RTX 3060 Ti, 44.1 kHz stereo, one unshifted
pass. The reference is commit `50bae48` on the same machine. No model
weights, stem definitions, overlap, precision choices or pass counts changed.
Each run uses the three [MUSDB18 sample mixtures](model-radar-2026-12.md#reproduce-locally)
and times the worker through WAV creation. The first request with local
weights warms the session. Times below are medians over the three subsequent
6.8 s clips. MDX crosses a section boundary. The other models fit the
clips into one section. Longer songs, cold starts and other GPUs may differ.

For each export we scored the vocal estimate against the reference vocals.
Music is the residual. Each stereo sample must reconstruct the mix to
within 0.00001. SDR is the mean of 10 log10(reference energy / squared
error) per clip, without alignment or rescaling. The comparison uses the
vocals + music mode even on the 4- and 6-stem exports. It does not score
each individual instrument. The reference includes backing vocals, which
penalizes karaoke models designed to retain them in the accompaniment.

| Export | Previous CPU (s) | WebGPU (s) | Speedup | Previous vocal SDR (dB) | New vocal SDR (dB) |
|---|---:|---:|---:|---:|---:|
| HTDemucs 4 FP16 | 5.6119 | 0.5996 | 9.36× | 9.8559 | 9.8556 |
| HTDemucs 4 FP32 | 4.6759 | 0.5984 | 7.81× | 9.8561 | 9.8558 |
| HTDemucs 6 FP16 | 4.7082 | 0.7071 | 6.66× | 10.5980 | 10.5976 |
| HTDemucs 6 FP32 | 4.6757 | 0.6908 | 6.77× | 10.5978 | 10.5974 |
| SCNet Small | 4.3139 | 3.2327 | 1.33× | 10.5363 | 10.5363 |
| Kim Vocal 2 | 12.1142 | 1.0311 | 11.75× | 12.1086 | 12.1086 |
| KARA 2 | 6.9395 | 0.727 | 9.55× | 5.6420 | 5.6420 |
| Mel-Band RoFormer | 32.5385 | 1.2606 | 25.81× | 13.0367 | 13.0343 |

The largest per-clip SDR change was 0.0054 dB on Mel-Band RoFormer.
The samples differ slightly. We did not conduct a listening test.

## Why these changes

- **HTDemucs**. The [four-stem](https://huggingface.co/StemSplitio/htdemucs-onnx) and
  [six-stem](https://huggingface.co/StemSplitio/htdemucs-6s-onnx) ONNX graphs
  include an inverse STFT normalization subgraph. Each pinned export
  reconstructs the same denominator for every section via 680 ScatterND
  nodes. Its double-precision ConstantOfShape blocked WebGPU initialization.
  Fold the fixed 340-window sum once, using the graph's squared window,
  1024-sample hop, center crop and final float32 rounding. The model's
  actual predictions and [shift averaging](https://github.com/facebookresearch/demucs)
  remain intact.
- **SCNet Small**. [SCNet](https://github.com/starrytong/SCNet) compresses
  frequency bands at different rates. This export contains 12 LSTM nodes.
  A WebGPU session still relies on CPU operators. Keep all 2049 frequency
  bins and normalized input, including zero padding, and reconstruct only
  the selected stems.
- **Kim Vocal 2** and **KARA 2**. The [MDX pipeline](https://github.com/nomadkaraoke/python-audio-separator/blob/main/audio_separator/separator/architectures/mdx_separator.py)
  expects model-specific FFT sizes and spectral planes.
  [Kim](https://huggingface.co/aaatmy/uvr-mdx-net-onnx) uses 7680 points
  and 3072 bins. Factor its FFT into 3 × 5 × 512. [KARA 2](https://huggingface.co/AI4future/RVC)
  uses 5120 points and 2048 bins in this app. Retain the existing 1.065
  accompaniment correction. Pack the two real stereo channels into one
  complex FFT, recover both spectra with conjugate symmetry and invert
  the pair together. Reuse scratch arrays across shifts.
- **Mel-Band RoFormer**. Its [overlapping mel bands](https://arxiv.org/abs/2310.01809)
  and attention layers remain unchanged. The local export contains 782
  MatMul and 168 Softmax nodes. Use WebGPU only with the
  [FP16 shader support required by this export](https://huggingface.co/Ryan5453/unblend).
  Keep the original 801 time frames and 441-sample hop.

## Reproduction

Use the fixture preparation in [the model notes](model-radar-2026-12.md).
The standard HTDemucs file goes in `temp/perf/models/htdemucs_fp16weights.onnx`.
Other files are `temp/sep/<variant>.onnx` with IDs from `src/music-model.ts`.
Run Vite and point BROWSER_PATH at the Edge executable. For example, in PowerShell

```powershell
$env:SEP_OUTPUT='temp/sep/results'
$env:SEP_DEVICE='webgpu'
bun bench/separation.mjs fp16 fp32 6s-fp16 6s-fp32 scnet kim kara mel
```

Use `SEP_DEVICE=wasm` and a separate output directory for CPU. The GPU
harness verifies queue submissions in each worker. The optional output
directory receives the vocal WAVs after timing. To compare with the
previous implementation use this same harness against a dev server
running the reference commit, with CPU selected. Each result starts with
the first run, followed by time, vocal SDR and accompaniment SDR for
So Easy, Siren and Borderline.
