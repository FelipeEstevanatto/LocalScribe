/** Cap preview outputs well below the memory needed by movie-sized sources. */
export const COMPATIBILITY_PREVIEW_MAX_BYTES = 192 * 1024 * 1024;

export function compatibilityProxySettings(
  source: { width: number; height: number; duration: number },
): { width: number; height: number; bitrate: number } {
  // Leave room for muxing overhead and the encoder's rate-control buffer.
  const bitrate = Math.min(2_500_000, Math.max(1, Math.floor(COMPATIBILITY_PREVIEW_MAX_BYTES * 6 / Math.max(1, source.duration))));
  const maxHeight = bitrate >= 1_000_000 ? 720 : bitrate >= 350_000 ? 480 : bitrate >= 130_000 ? 360 : 240;
  const width = source.width || 1280;
  const height = source.height || 720;
  const scale = Math.min(1, 1280 / width, maxHeight / height);
  return {
    width: Math.max(2, Math.round(width * scale / 2) * 2),
    height: Math.max(2, Math.round(height * scale / 2) * 2),
    bitrate,
  };
}
