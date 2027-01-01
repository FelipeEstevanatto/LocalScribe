import { SUPPORTED_MODELS, resolveModelFiles } from './catalog.ts';
import { MODEL_CACHE_NAME, SpeechCache, type SpeechStore } from './model-folder.ts';

// The Transformers cache also contains runtimes and models for other tools.
const speechUrls = new Set<string>();
const transformerPrefixes = new Set<string>();
for (const model of SUPPORTED_MODELS) {
  if (['granite-speech', 'moonshine', 'whisper'].includes(model.pipeline)) {
    transformerPrefixes.add(`https://huggingface.co/${model.repo}/resolve/${model.revision}/`);
    continue;
  }
  for (const variant of model.variants) {
    for (const clean of model.cleanMode ? [true, false] : [false]) {
      for (const file of resolveModelFiles(model.id, variant.id, clean)) speechUrls.add(file.url);
    }
  }
}

export function movableModelKey(store: SpeechStore, url: string): boolean {
  if (store === 'speech') return speechUrls.has(url.replace(/::(?:chunk:\d+|complete)$/, ''));
  for (const prefix of transformerPrefixes) if (url.startsWith(prefix)) return true;
  return false;
}

// Compare bounded slices, including for whole-file downloads over 1 GB.
async function identical(source: Blob, target: Blob): Promise<boolean> {
  if (!source.size || source.size !== target.size) return false;
  const block = 4 * 1024 * 1024;
  for (let start = 0; start < source.size; start += block) {
    const [a, b] = await Promise.all([source, target].map(async blob =>
      new Uint8Array(await blob.slice(start, start + block).arrayBuffer())));
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function moveBrowserModels(
  directory: FileSystemDirectoryHandle,
  progress: (done: number, total: number) => void,
): Promise<number> {
  const items: { source: Cache; destination: SpeechCache; key: string }[] = [];
  for (const store of ['speech', 'transformers'] as const) {
    const name = store === 'speech' ? MODEL_CACHE_NAME : 'transformers-cache';
    if (!await caches.has(name)) continue;
    const source = await caches.open(name);
    // Never allow browser fallback when verifying the destination.
    const destination = new SpeechCache(store, null, directory);
    for (const { url } of await source.keys()) {
      if (movableModelKey(store, url)) items.push({ source, destination, key: url });
    }
  }
  // Publish completion records last. A retry reuses already verified files.
  items.sort((a, b) => Number(a.key.endsWith('::complete')) - Number(b.key.endsWith('::complete')));
  let bytes = 0;
  progress(0, items.length);
  for (const [index, { source, destination, key }] of items.entries()) {
    const blob = await (await source.match(key))?.blob();
    if (!blob?.size) throw new Error('Missing browser model data');
    let saved = await destination.blob(key);
    if (!saved) {
      await destination.put(key, new Response(blob));
      saved = await destination.blob(key);
    }
    if (!saved || !await identical(blob, saved)) throw new Error('Model file mismatch');
    if (!key.endsWith('::complete')) bytes += blob.size;
    progress(index + 1, items.length);
  }
  // No browser entries are removed if copying or verification fails.
  for (const { source, key } of items) await source.delete(key);
  return bytes;
}
