# Quick tools

Single-purpose video and image tools, the compressor, converter, preview comparisons, and locale coverage. See [quick-tools-verification.md](../quick-tools-verification.md) for compatibility notes.

## Quick tools

Open **Quick tools** in the sidebar or link directly to `#/tools?tool=video-converter`.
The workspace includes video conversion, compression, precise trimming, audio and frame extraction,
rotation and mirroring, speed, reverse, GIFs, watermarks, image resizing and conversion, drawing grids,
manual background cleanup, and image and video collages. From Vision Studio, **Refine mask** opens
an AI cutout in the erase/restore editor with the original image available behind the mask.

Every single-file video tool has a small player whose timeline shows what is loaded, the playhead, and yellow start and end markers. Drag the markers (or press **I** and **O**) to set the part a tool processes; hover the timeline for a thumbnail. Exports show the percent, time left, elapsed time, and speed.

The **video compressor** writes MP4, WebM, MKV, or MOV with H.264, H.265, VP9, or AV1 (codecs the browser cannot encode are disabled). **Quality mode** keeps a share of the source's own bitrate, and its size estimate comes from a 6-second test encode. A **size target** (8 MB to 100 MB, or a custom size down to 0.1 MB) is shared between audio and video, and **Auto** resolution and frame rate pick the largest picture that still looks clean; resolution goes down to 144p, frame rate to 5 fps, and audio can be lowered, made mono, or removed. Several files can be compressed in one batch. The **converter** uses the same engine with a codec choice and keeps most of the quality. Compressor and converter results open in a **before/after viewer**: a wipe slider, side by side, or a **difference** view that lights up what changed, with synced playback and zoom up to 8x (pixel-exact from 2x).

The tool picker and settings are available in nine languages from the top-right language menu, with public pages under
`/tools/<language>/<tool>/`. Files are processed locally. A browser that cannot preview a particular
container can still export it when the local codec supports it. [Verification and compatibility notes](../quick-tools-verification.md)
