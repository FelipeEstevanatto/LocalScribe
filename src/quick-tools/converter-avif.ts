import createEncoder from '@jsquash/avif/codec/enc/avif_enc.js';
import encoderWasm from '@jsquash/avif/codec/enc/avif_enc.wasm?url';
import createDecoder from '@jsquash/avif/codec/dec/avif_dec.js';
import decoderWasm from '@jsquash/avif/codec/dec/avif_dec.wasm?url';
import { defaultOptions } from '@jsquash/avif/meta.js';

let encoder: ReturnType<typeof createEncoder> | undefined;
let decoder: ReturnType<typeof createDecoder> | undefined;

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, { resolve: (blob: Blob) => void; reject: (error: Error) => void }>();

function avifWorker(): Worker {
  if (worker) return worker;
  const created = new Worker(new URL('./avif-worker.ts', import.meta.url), { type: 'module', name: 'avif' });
  created.onmessage = (event: MessageEvent<{ id: number; data?: Uint8Array<ArrayBuffer>; error?: string }>) => {
    const request = pending.get(event.data.id);
    if (!request) return;
    pending.delete(event.data.id);
    if (event.data.data) request.resolve(new Blob([event.data.data], { type: 'image/avif' }));
    else request.reject(new Error(event.data.error ?? 'Could not encode this AVIF image.'));
  };
  created.onerror = (event) => {
    event.preventDefault();
    created.terminate();
    if (worker === created) worker = null;
    for (const request of pending.values()) request.reject(new Error(event.message || 'The AVIF worker failed.'));
    pending.clear();
  };
  worker = created;
  return created;
}

/**
 * Encode in a worker (multi-threaded when the page is cross-origin isolated);
 * on the page thread only where workers are missing.
 */
export async function encodeAvif(image: ImageData, quality: number): Promise<Blob> {
  if (typeof Worker === 'undefined') return encodeAvifHere(image, quality);
  const target = avifWorker();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    target.postMessage({ id, data: image.data, width: image.width, height: image.height, quality }, [image.data.buffer]);
  });
}

async function encodeAvifHere(image: ImageData, quality: number): Promise<Blob> {
  encoder ??= createEncoder({ locateFile: () => encoderWasm }).catch((error: unknown) => {
    encoder = undefined;
    throw error;
  });
  const codec = await encoder;
  const output = codec.encode(image.data, image.width, image.height, { ...defaultOptions, quality });
  if (!output?.byteLength) throw new Error('Could not encode this AVIF image.');
  return new Blob([new Uint8Array(output)], { type: 'image/avif' });
}

export async function decodeAvif(file: Blob): Promise<ImageBitmap> {
  decoder ??= createDecoder({ locateFile: () => decoderWasm }).catch((error: unknown) => {
    decoder = undefined;
    throw error;
  });
  const codec = await decoder;
  const image = codec.decode(await file.arrayBuffer(), 8);
  if (!image) throw new Error('Could not decode this AVIF image.');
  return createImageBitmap(image);
}
