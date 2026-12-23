import { fetchWithProgress } from '../app/transfer.ts';
export const KALE_ROOT = 'https://huggingface.co/KaleComputer/kale-tts-1-tiny/resolve/ceb608294c99428dafb093b4a12613415b215720/';
export const KALE_CACHE = 'localscribe-kale-tiny-v1';

export async function readKaleBytes(url: string, signal?: AbortSignal, progress?: (loaded: number, total: number) => void) {
  if (!url.startsWith(KALE_ROOT)) throw new Error('Unexpected Kale asset.');
  const cache = typeof caches === 'undefined' ? null : await caches.open(KALE_CACHE).catch(() => null);
  const hit = await cache?.match(url);
  if (hit) return hit.arrayBuffer();
  const bytes = await fetchWithProgress(url, progress ?? (() => {}), { signal });
  await cache?.put(url, new Response(bytes)).catch(() => undefined);
  return bytes;
}
