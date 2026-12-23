export const QUICK_TOOLS = [
  ['video-converter', 'Video converter', 'Convert a video or copy compatible streams to a new container.'],
  ['video-compressor', 'Video compressor', 'Compress a video to a quality or file-size target.'],
  ['video-trimmer', 'Video trimmer', 'Set an exact range or copy it at the nearest keyframe.'],
  ['extract-audio', 'Extract audio', 'Save an audio track from a video.'],
  ['rotate-video', 'Rotate and flip', 'Correct orientation or mirror the picture.'],
  ['change-speed', 'Change video speed', 'Adjust video speed with synchronized audio or mute.'],
  ['reverse-video', 'Reverse video', 'Reverse a selected part of the video.'],
  ['extract-frames', 'Extract frames', 'Save still images from a video individually or as a ZIP.'],
  ['video-to-gif', 'Video to GIF', 'Turn part of a video into a looping animation.'],
  ['video-watermark', 'Video watermark', 'Place text or a logo over a video.'],
  ['video-collage', 'Video collage', 'Arrange several playing videos on one canvas.'],
  ['image-converter', 'Image converter', 'Resize an image and change its format.'],
  ['image-watermark', 'Image watermark', 'Place text or a logo over an image.'],
  ['grid-maker', 'Drawing grid', 'Add a labeled grid for drawing from a reference.'],
  ['background-remover', 'Refine background', 'Remove a background color or refine an AI cutout with brushes.'],
  ['image-collage', 'Image collage', 'Crop and arrange several images on one canvas.'],
] as const;

export type QuickTool = typeof QUICK_TOOLS[number][0];

// Include common descriptions of tasks that don't occur in their titles.
export const QUICK_KEYWORDS: Record<QuickTool, string> = {
  'video-converter': 'mp4 mov mkv webm avi codec transcode',
  'video-compressor': 'compress reduce shrink smaller file size mb bitrate resolution',
  'video-trimmer': 'trim cut split clip shorten start end',
  'extract-audio': 'soundtrack mp3 wav flac audio from video',
  'rotate-video': 'rotate flip mirror upside down orientation',
  'change-speed': 'slow motion faster playback rate',
  'reverse-video': 'backwards rewind',
  'extract-frames': 'screenshot snapshot jpg png still frame',
  'video-to-gif': 'animated animation loop',
  'video-watermark': 'logo text overlay branding',
  'video-collage': 'combine split screen layout canvas layers',
  'image-converter': 'photo picture jpg jpeg png webp resize scale dimensions',
  'image-watermark': 'photo logo text overlay branding',
  'grid-maker': 'drawing reference cells print paper',
  'background-remover': 'erase transparent remove background cutout refine',
  'image-collage': 'photos pictures combine layout canvas layers crop',
};

export function quickTool(id: string | null | undefined): QuickTool {
  return QUICK_TOOLS.find(([key]) => key === id)?.[0] ?? QUICK_TOOLS[0][0];
}

export function isImageTool(id: QuickTool): boolean {
  return ['image-converter', 'image-watermark', 'grid-maker', 'background-remover', 'image-collage'].includes(id);
}

export function toolIcon(id: QuickTool): string {
  const paths: Record<QuickTool, string> = {
    'video-converter': '<rect x="3" y="5" width="13" height="14" rx="2.5"/><path d="m16 10 5-3v10l-5-3"/>',
    'video-compressor': '<path d="M4 8h16M4 16h16M9 12h6"/><path d="m8 4 4 4 4-4M8 20l4-4 4 4"/>',
    'video-trimmer': '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"/>',
    'extract-audio': '<path d="M4 10v4M8 7v10M12 5v14M16 8v8M20 11v2"/>',
    'rotate-video': '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
    'change-speed': '<path d="M4 14a8 8 0 1 1 16 0"/><path d="m12 14 4-5"/><path d="M4 18h16"/>',
    'reverse-video': '<path d="M3 12a9 9 0 1 0 9-9"/><path d="M3 3v5h5"/><path d="M10 9v6l5-3z"/>',
    'extract-frames': '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 15h18M8 5v10M16 5v10"/>',
    'video-to-gif': '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/>',
    'video-watermark': '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11Z"/>',
    'video-collage': '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    'image-converter': '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m21 16-5-5L6 21"/>',
    'image-watermark': '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11Z"/>',
    'grid-maker': '<path d="M4 4h16v16H4zM4 10h16M4 16h16M10 4v16M16 4v16"/>',
    'background-remover': '<path d="m7 20 12-12a2.8 2.8 0 0 0-4-4L3 16v4h4Z"/><path d="m14 7 3 3"/>',
    'image-collage': '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  };
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[id]}</svg>`;
}
