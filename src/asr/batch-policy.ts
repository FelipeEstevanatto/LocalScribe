import type { ModelId } from './catalog.ts';
import type { DeviceProfile } from '../app/capabilities.ts';
import type { WebGpuStatus } from './model.ts';

const MiB = 1024 * 1024;

export function cpuBatchSupported(model: ModelId, variant: string): boolean {
  return (model === 'phonon-2.5' && variant === 'exact2x2') || (model === 'fluid-mini' && variant === 'default');
}

export function tdtBatchSupported(model: ModelId, variant: string): boolean {
  if (cpuBatchSupported(model, variant)) return true;
  return (model === 'parakeet-redux' || model === 'parakeet-ultra') && variant === 'fp32-decoder';
}

/**
 * Pick a starting limit without running a second transcription for calibration.
 * Adapter limits are per allocation, not free VRAM. Missing hints should not
 * put a device into the highest tier. A failed batch lowers this session's cap.
 */
export function batchDecodingLimit(profile: DeviceProfile, gpu: WebGpuStatus, model: ModelId, variant: string, cpu = false): number {
  const full = model === 'cohere-transcribe-2';
  const tdt = tdtBatchSupported(model, variant);
  if (!full && model !== 'cohere-transcribe-2-nano' && !tdt) return 1;
  if (cpu) {
    // Mini's small CPU decoder gains did not carry over to long recordings.
    // Keep explicit batch sizes available, but leave Automatic serial.
    if (!cpuBatchSupported(model, variant) || model === 'fluid-mini') return 1;
  } else if (!gpu.supported || gpu.fallback || (full && !gpu.shaderF16)) return 1;
  const ram = profile.memoryGB;
  const cores = profile.cores;
  const binding = gpu.maxStorageBufferBindingSize;
  const buffer = gpu.maxBufferSize;
  if ((!cpu && binding !== undefined && binding < 128 * MiB) || (ram !== null && ram <= 2)) return 1;
  // TDT models run their recurrent decoders on the CPU, even with a GPU encoder.
  if (tdt) {
    if (profile.mobile || (cores ?? 0) <= 4 || (ram ?? 0) <= 4) return 2;
    return (cores ?? 0) >= 8 && (ram ?? 0) >= 8 ? 8 : 4;
  }
  if (profile.mobile || (ram !== null && ram <= 4) || (cores !== null && cores <= 4)) {
    return full ? 2 : 4;
  }
  if (!ram || !cores || !binding || !buffer || !gpu.shaderF16) return full ? 2 : 4;
  if (ram >= 8 && cores >= 8 && buffer >= 1024 * MiB && binding >= 512 * MiB) return 16;
  return full && binding < 256 * MiB ? 4 : 8;
}

/** Retry only the unfinished rows. The caller reloads the worker before retrying. */
export async function decodeGroup<T, R>(
  rows: T[], limit: number, signal: AbortSignal,
  run: (part: T[], first: boolean) => Promise<R[]>,
  recover?: (smaller: number, error: unknown) => Promise<void>,
): Promise<R[]> {
  const results: R[] = [];
  while (results.length < rows.length) {
    signal.throwIfAborted();
    const part = rows.slice(results.length, results.length + limit);
    try {
      const next = await run(part, results.length === 0);
      if (!next.length || next.length !== part.length) throw Error('Incomplete transcription batch.');
      results.push(...next);
    } catch (error) {
      signal.throwIfAborted();
      if (!recover || part.length < 2 || (error instanceof Error && error.name === 'AbortError')) throw error;
      limit = 2 ** Math.floor(Math.log2(part.length / 2));
      await recover(limit, error);
    }
  }
  return results;
}
