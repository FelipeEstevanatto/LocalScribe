# Stem Splitter browser benchmarks

## Method

Edge 159, Ryzen 7 5700X, RTX 3060 Ti, 44.1 kHz stereo, one unshifted
pass. The reference is commit `50bae48` on the same machine. No model
weights, stem definitions, overlap, precision choices or pass counts changed.
Each run uses the three [MUSDB18 sample mixtures](notes/model-radar-2026-12.md#reproduce-locally)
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

## SCNet follow-up

The first table records the original hybrid implementation. In a new
paired test against `e9f63ec` on the same hardware, the 12 bidirectional
LSTMs ran as FP32 WebGPU kernels. The weights and biases still come from
the pinned model. The input FFT, inverse FFT and window overlap-add also
ran on the GPU. The harness checked that all four pipelines were bound.
ORT may still run some operators on the CPU. The worker handles section
crossfades, pass averaging, residual subtraction and WAV encoding.

| Mode | Previous hybrid (s) | Updated (s) | Speedup |
|---|---:|---:|---:|
| Vocals + music, first request | 5.2642 | 3.2369 | 1.63× |
| Vocals + music, warm median | 3.0793 | 0.3643 | 8.45× |
| All four stems, warm median | 3.2455 | 0.3853 | 8.42× |
| Repeated So Easy clip, two passes, warm | 12.3498 | 1.4626 | 8.44× |

The last row is a single 13.6 s check across a section boundary.
Mean vocal SDR changed from 10.5363 to 10.5357 dB. The largest absolute
change on a single clip was 0.0044 dB. Comparing the four outputs to
the previous implementation over all three clips gave signal-to-difference
ratios of 56.08 dB for vocals, 50.49 for drums, 50.70 for bass and 51.96
for other. These measure agreement with the baseline. Only vocals and
the residual have reference scores. No listening test was performed.

On devices with less than 32 KiB of workgroup storage, the worker retains
CPU transforms. Without native half-float decoding or if kernel setup
fails it uses the original hybrid graph. A failed WebGPU job still
retries on CPU.

To reproduce, use the command below with just `scnet` and set
`SEP_VERIFY_SCNET=1`. Use `SEP_LEGACY=1` to force the hybrid fallback,
`SEP_STEMS=1` for four outputs, or `SEP_REPEAT=2 SEP_PASSES=2 SEP_QUICK=1`
for the boundary check. Keep output directories separate for each run.

## Mel-Band RoFormer follow-up

The baseline for this comparison is `fe369a7`, with WebGPU inference and
CPU transforms. The same pinned FP16 model now uses WebGPU for the
2048-point FFT, inverse FFT and Hann window overlap-add. Each section
keeps all 801 frames and the 441-sample hop. The CPU still prepares the
input PCM, blends sections, averages shifts, subtracts vocals from the mix
and writes WAVs. GPU graph capture is disabled because replay produced
incorrect vocals on two clips.

| Test | Previous (s) | Updated (s) | Time saved |
|---|---:|---:|---:|
| First request, local weights | 7.3203 | 7.4913 | -2.3% |
| Three clips, warm median | 1.1656 | 1.0900 | 6.5% |
| Repeated So Easy clip, two passes, warm | 5.1202 | 4.2211 | 17.6% |

The last row is one 13.6 s test across a section boundary. Startup times
vary. GPU readbacks per section dropped from two spectra of 6,568,208
bytes each to one stereo PCM buffer of 2,822,400 bytes. The benchmark
counts buffers mapped for reading, excluding uploads.

Mean vocal SDR went from 13.0343 to 13.0334 dB. The largest absolute
per-clip change was 0.0040 dB. The signal-to-difference ratio against
the old vocal output was 51.82 dB across all three clips. No listening
test was performed. With the model bypassed, the forward and inverse
transforms reproduced stereo samples within 0.00000036 of full scale.

Run `bun tests/browser/browser-music-fft.mjs` against Vite for the transform
check. For the model, use the command below with only `mel` and set
`SEP_VERIFY_MEL=1` and `SEP_TRANSFERS=1`. Add `SEP_LEGACY=1` to
force the original CPU transforms with WebGPU inference. The longer test
uses the same repeat and pass flags as SCNet.

## Kim Vocal 2 and KARA 2 follow-up

The reference is `8cdd916`, with WebGPU inference and CPU transforms.
The updated path uses the same FP32 weights, frame counts, frequency
cutoffs, 25% overlap and quality passes. WebGPU handles 512-point FFTs,
the 15-way or 10-way combination, stereo spectral packing, inverse FFT,
overlap-add and KARA's 1.065 correction and vocal subtraction. The worker
still blends sections and shifts, builds the residual and writes WAVs.

| Model | First request (s) | Warm median (s) | Speedup | Two passes (s) | Speedup |
|---|---:|---:|---:|---:|---:|
| Kim Vocal 2 | 2.8245 to 2.2997 | 1.0564 to 0.5840 | 1.81× | 3.4620 to 1.7501 | 1.98× |
| KARA 2 | 1.5869 to 1.4256 | 0.7034 to 0.3817 | 1.84× | 2.2876 to 1.0959 | 2.09× |

Each warm median uses three 6.8 s clips. The two-pass result is one warm
13.6 s run of So Easy repeated twice, with the original hybrid path forced
via the setup fallback for the baseline. Readbacks fell from 12,582,912
bytes per Kim section and 8,388,608 per KARA section to 2,088,960 each.

All per-clip vocal and music SDRs matched to four decimal places.
Across the three clips, the largest absolute vocal sample differences
were 2.74e-7 for Kim and 4.27e-7 for KARA. Signal-to-difference ratios
were 125.01 and 123.77 dB. No listening test was performed.

Use `SEP_VERIFY_MDX=1` and `SEP_TRANSFERS=1` with `bun bench/separation.mjs kim kara`.
Set the device and output directory as below. Use separate directories
for `SEP_LEGACY=1` and the updated path. The longer check uses the SCNet
repeat and pass flags. The browser FFT test compares each MDX transform
against its CPU filter on full and shifted short inputs.

## Newer four-stem models

[SubRoFormer Table II](https://arxiv.org/pdf/2611.08130#page=9) compares
single networks on MUSDB18-HQ with no extra songs. SubRoFormer-S (22.59M)
reports 10.29 dB mean SDR and 11.72 dB vocals. SubRoFormer-B (97.23M)
reports 10.19 and 12.10 dB. SCNet-large (41.2M) reports 9.69 and 10.86 dB.
The paper's 10.63 dB result uses four target-specific networks.

The [public Base checkpoints](https://github.com/ArchiMickey/SubRoformer/blob/main/docs/checkpoints.md)
use [500 additional songs](https://github.com/ArchiMickey/SubRoformer).
The original Base EMA averages 11.59 dB in that separate evaluation.
The [weights](https://huggingface.co/archimickey/SubRoformer) are MIT
licensed and include FP16 safetensors. The browser reads the weights
directly. The [license notice](../public/licenses/subroformer.txt) ships
with the app.

## SubRoFormer browser comparison

Both Base checkpoints use a custom WebGPU graph with FP32 calculations
and the upstream FP16 weights. Base EMA uses GELU for skip fusion and
Perceptual uses SiLU. The worker resamples stereo from 44.1 to 48 kHz,
processes two-second windows with a half-second hop, then returns 44.1 kHz
audio. This follows the [upstream inference settings](https://github.com/ArchiMickey/SubRoformer/blob/adb2424e99b00393602f365a22a3ed831fc276fe/subroformer/inference/engine.py).
The original CPU path handled resampling, analytic signal preparation, section blending
and WAV encoding. Both models require WebGPU. SCNet remains the default
on WebGPU and HTDemucs remains the default on CPU.

In the original comparison all four models ran in Edge on the same RTX 3060 Ti using the three
6.8 s clips above. Each used one pass and its own native window settings.
Times include worker processing and exclude downloading weights. Each
SubRoFormer job evaluated 11 overlapping sections per clip.

| Model | First (s) | Warm median (s) | Mean vocals (dB) | Mean residual music (dB) |
|---|---:|---:|---:|---:|
| SubRoFormer Base EMA | 11.3113 | 9.7221 | 14.2317 | 17.8693 |
| SubRoFormer Perceptual | 11.7063 | 10.1262 | 14.1546 | 17.7922 |
| Mel-Band RoFormer | 7.0534 | 1.0677 | 13.0334 | 16.6710 |
| SCNet Small | 3.1039 | 0.3722 | 10.5357 | 14.1732 |

A separate warm four-stem run on So Easy took 10.6996 s for EMA and
10.8204 s for Perceptual. Both returned finite, non-silent stereo vocals,
bass, drums and other at the original length. Each vocal WAV matched
its two-stem counterpart byte for byte. The other individual stems
were not scored. These short tests do not establish listening preference
or numerical parity with the upstream PyTorch implementation.

### WebGPU update

The GPU now resamples in both directions, builds analytic stereo windows
with a mixed-radix FFT and blends overlapping sections before readback.
The graph shares filter inputs, matrix tiles and attention data. The CPU
still handles scheduling, pass averaging, residual music and WAV encoding.

We reran commit `6a2787e` and the updated worker sequentially on the same
hardware and three clips, excluding runs with competing GPU work. First
run times include initialization. Warm medians exclude the first run.

| Model | Old warm (s) | New first (s) | New warm (s) | Speedup | Four stems, So Easy (s) |
|---|---:|---:|---:|---:|---:|
| Base EMA | 9.6370 | 7.1549 | 5.4937 | 1.75× | 6.0639 |
| Perceptual | 9.6236 | 7.0678 | 5.4871 | 1.75× | 6.1246 |

Vocal and residual SDR matched to four decimals on every clip. Vocal
signal-to-difference ratios across the clips were 128.68 and 113.75 dB
respectively. Across all four So Easy stems the maximum absolute sample
difference from the original was below 4.48e-7. These are numerical checks
on short excerpts. Run `bun tests/browser/browser-subroformer.mjs` with the dev
server running to check the GPU processing against the CPU reference.

To repeat, put the two FP16 files from the [pinned checkpoints](https://huggingface.co/archimickey/SubRoFormer/tree/52aec5eb034f06b897421de603b09622d83a9548/checkpoints)
under `temp/sep/sub/` with their original names. Use the setup below and
run `bun bench/separation.mjs subema subperc scnet mel`. Set `SEP_STEMS=1`
and `SEP_QUICK=1` for the separate check with just `subema subperc`.

## Reproduction

Use the fixture preparation in [the model notes](notes/model-radar-2026-12.md).
The standard HTDemucs file goes in `temp/perf/models/htdemucs_fp16weights.onnx`.
Other files are `temp/sep/<variant>.onnx` with IDs from `src/audio/music-model.ts`.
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
