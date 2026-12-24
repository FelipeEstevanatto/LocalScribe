# Audio studio, stem separation, and speech repair

Editing, separation, analysis, and repair tools in **Audio studio**. Detailed separation benchmark notes live in [stem-splitter.md](../stem-splitter.md).

## Audio studio

Open or drop a file in **Audio studio**, then pick a tool from the tab bar:

- **Stem Splitter** separates vocals and music, or splits into vocals, drums, bass, and other. Each stem has volume, mute, solo, and its own download; **Download mix** renders whatever you hear.
- **Pitch & tempo** previews key and speed changes live while playing (an AudioWorklet pitch shifter plus pitch-preserving playback), then renders them at full quality with FFmpeg. Detected key and BPM update to show the result.
- **Cutter** keeps or deletes a selection with optional fade in and fade out. Drag across the waveform, drag the handles, Shift-drag to move the selection, and Ctrl + scroll to zoom.
- **Stem Splitter** also offers a 6-stem model (adds guitar and piano) and High/Best quality, which average two or three shifted passes. **All stems (ZIP)** saves every stem at once.
- **Effects** plays rumble removal, voice clarity, reverb, mono, volume, and EQ live; **Render a 10 s preview** lets you hear noise reduction, loudness, and the limiter before applying.
- **Lyrics** transcribes the words with the model chosen in Audio to text (cleanest after separating the vocals), shows them on the waveform, highlights the current line, saves .lrc or .srt, and drives the karaoke lyrics display.
- **Batch** converts, normalizes, trims silence, applies the current effects or pitch, or separates vocals for many files and downloads them as one ZIP.
- **Joiner**, **Key & BPM**, and **Recorder & karaoke** cover crossfaded joins, tap tempo, and singing over the current track.
- Press **M** to drop markers while listening, **[ ]** to jump between them, and **R** or double-click to select the part between two markers. After each result, suggested next steps appear under the status line.

Each applied change becomes a new version: Ctrl+Z and Ctrl+Shift+Z step through them, and **Revert to original** is itself undoable. Downloads include unapplied pitch and effect settings, so the file matches what you hear. Long jobs show a progress bar with time left; the separation model shows download size, speed, and time left on first use, and the FFmpeg fallback shows its size only when an effect or format actually needs it.

The Mediabunny fast path decodes common formats without the FFmpeg core. Simple cuts, gain, fades, mono, reverse, 10 s previews, recording decode, and batch silence trimming also stay in the browser/PCM path. FFmpeg runs locally for the effects that need a full DSP graph and for fallback formats, preserving the sample rate and channels while editing. When the page is cross-origin isolated it uses the multithreaded FFmpeg build (thread counts are capped to avoid the fixed thread-pool deadlock); if a job crashes or reports nothing for 30 seconds, it restarts single-threaded and retries automatically.

## Audio Intelligence

Open an audio or video file, join an ordered list of files, or record from your microphone. The editor supports waveform selection, cuts, independent pitch and tempo controls, EQ, fades, reverb, loudness normalization, and ten export formats. Key and BPM estimates use up to the first minute of each selected file. Tap Tempo works without a file.

Stem Splitter uses [HTDemucs](https://huggingface.co/StemSplitio/htdemucs-onnx) (vocals and music, four or six stems), SCNet Small, Kim Vocal 2, KARA 2, Mel-Band RoFormer, and SubRoFormer Base EMA or Perceptual. SCNet is the default on WebGPU and HTDemucs the default on CPU; SubRoFormer requires WebGPU. Select a model before importing audio, or use the model map to compare measured timings and scores. Preview and save stems individually, adjust their gains for a remix, or open the instrumental as backing for karaoke. Karaoke combines the accompaniment and recorded voice with adjustable level, pitch, and timing. HTDemucs defaults to the 166 MB "standard" download, which stores the weights at FP16 and still runs inference in FP32; the 316 MB FP32 weights are available as "full precision". Either variant can be cached before opening a file. Audio processing takes place in the browser. See [stem-splitter.md](../stem-splitter.md) for measurements and per-model details.

**Repair speech** (in Effects) fixes clipped peaks with A-SPADE, a sparse-spectrum declipper that needs no model, then removes background noise with one of three local models: DeepFilterNet3 (16 MB, MIT or Apache-2.0), DPDFNet2 (10.5 MB), or Inworld Voice Isolator v1.5 on WebGPU (64M-parameter foreground speech network, Apache-2.0; downloads its 524 MB checkpoint once and keeps a 130 MB packed copy cached). The first two run in a pool of ONNX workers and take about 0.1x to 0.2x the audio's length on a 16-thread CPU; Voice Isolator v1.5 runs in a WebGPU worker, keeps the room in the recording, and blends back a scaled background for the 24 dB and 12 dB strength settings. See [Voice Isolator v1.5](../voice-isolator-v15.md) for the architecture, benchmarks, and cache details. **Fix muffled sound** matches the speech's long-term spectrum to the average spectrum of speech (boosts capped at +12 dB) and, when the audio has a hard upper cutoff such as phone audio, rebuilds the missing band from the octave below it. It needs no model: a neural bandwidth extender was too heavy for the browser (MossFormer2 SR is about 440 MB; HiFi-GAN-BWE needs about 100 GMAC per second of audio). Heavy distortion cannot be fully undone.
