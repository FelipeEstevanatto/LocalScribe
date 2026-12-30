# Vision studio

Local image tools for background removal, depth, detection, segmentation, classification, captioning, OCR, layout, object selection, and scene descriptions.

## Vision studio

Vision studio uses BiRefNet-lite 512 (MIT, FP16 by default on WebGPU) for background removal; it gives much cleaner edges on hair and fur. BRIA RMBG 1.4 (non-commercial weights) and MODNet (Apache 2.0, portraits) remain available. Object detection defaults to D-FINE Nano (4.5 MB at Q8, 42.8 COCO AP), with YOLOS Tiny and DETR as alternatives. **Click to select** uses SAM 3 tracker (4-bit, about 300 MB): click an object to cut it out, Shift-click or right-click to remove an area; the image is encoded once, so each extra click takes under a second. Its weights use Meta's SAM License. **Read text** runs PP-OCRv6 tiny (6.2 MB, Apache 2.0) for rotated and multi-line text, with copy and read-aloud buttons. **Describe scene** runs Cactus Compute's 22 MB Mirage on a 1.3 MB WebAssembly engine and returns objects with boxes and attributes, relations, readable text, and a summary as JSON; it is fast but can confuse similar animals. Other tasks include depth estimation, segmentation, ImageNet classification, and captioning. Use **Load model** to prepare the selected variant before adding an image. Results can be downloaded as PNG or read as labels and scores.

In **Settings → Benchmark this device**, compare the selected speech model against a written reference for the bundled JFK clip. The report shows word error rate, model load time including any required downloads, and median inference time over three warm runs. The optional WebGPU.Studio WASM preset runs its Whisper Tiny English model and FP32 encoder/Q8 decoder locally on the same audio. This is a one-clip comparison and does not measure hardware WebGPU, live dictation, or general accuracy.

SegFormer B0 clothes segmentation defaults to FP16 on WebGPU: its mask output matches FP32 while using half the download and running about 9% faster in the precision sweep. Other tasks keep their verified default precision where a change altered output fingerprints. Direct per-stage timings and quality regression checks live under `bench/profile-vision.mjs` and `bench/vision-regression.mjs`.

The **Models > Model map > Vision models** tab shows per-task small multiples for background removal, object detection, OCR accuracy, and depth, using published task-specific metrics where available and leaving incomparable rows unbarred.

Every model is lazy-loaded and cached by the browser after the first run. Images are decoded in the tab and never sent anywhere.
