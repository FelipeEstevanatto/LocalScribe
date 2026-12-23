/** Cap preview outputs well below the memory needed by movie-sized sources. */
export const COMPATIBILITY_PREVIEW_MAX_BYTES = 192 * 1024 * 1024;
export const PREVIEW_AUDIO_BITRATE = 96_000;
export const PREVIEW_PROXY_SECTION_SECONDS = 20;

export function previewProxySection(duration: number, time: number): number {
  return Math.max(0, Math.min(Math.ceil(duration / PREVIEW_PROXY_SECTION_SECONDS) - 1,
    Math.floor(time / PREVIEW_PROXY_SECTION_SECONDS)));
}

export function compatibilityProxySettings(
  source: { width: number; height: number; duration: number },
  requestedAudioBitrate = 0,
): { width: number; height: number; bitrate: number; audioBitrate: number } {
  // Leave room for muxing overhead and the encoder's rate-control buffer.
  const budget = Math.floor(COMPATIBILITY_PREVIEW_MAX_BYTES * 6 / Math.max(1, source.duration));
  const audioBitrate = Math.min(requestedAudioBitrate, Math.floor(budget * 0.4));
  const bitrate = Math.min(2_500_000, Math.max(1, budget - audioBitrate));
  const maxHeight = bitrate >= 1_000_000 ? 720 : bitrate >= 350_000 ? 480 : bitrate >= 130_000 ? 360 : 240;
  const width = source.width || 1280;
  const height = source.height || 720;
  const scale = Math.min(1, 1280 / width, maxHeight / height);
  return {
    width: Math.max(2, Math.round(width * scale / 2) * 2),
    height: Math.max(2, Math.round(height * scale / 2) * 2),
    bitrate,
    audioBitrate,
  };
}
