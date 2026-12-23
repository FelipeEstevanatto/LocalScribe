/**
 * AVIF encoding off the page thread. The encoder is WASM and ran on the page
 * thread, freezing it for the whole encode (7.6 s for a 1 MP image). When the
 * page is cross-origin isolated the multi-threaded build is used; otherwise,
 * or if it fails to start, the single-threaded one.
 */
import encoderWasm from '@jsquash/avif/codec/enc/avif_enc.wasm?url';
import encoderMtWasm from '@jsquash/avif/codec/enc/avif_enc_mt.wasm?url';
// The multi-threaded build is loaded from its own file (not bundled), so its
// pthread workers can import the same module by URL.
import encoderMtScript from '@jsquash/avif/codec/enc/avif_enc_mt.js?url';
import encoderMtWorker from '@jsquash/avif/codec/enc/avif_enc_mt.worker.mjs?url&no-inline';
import { defaultOptions } from '@jsquash/avif/meta.js';

interface AvifEncoder {
  encode(data: Uint8ClampedArray, width: number, height: number, options: typeof defaultOptions): Uint8Array | null;
}

const scope = self as unknown as {
  crossOriginIsolated: boolean;
  postMessage: (message: { id: number; data?: Uint8Array; threads?: boolean; error?: string }, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<{ id: number; data: Uint8ClampedArray; width: number; height: number; quality: number }>) => void) | null;
};

let encoder: Promise<{ codec: AvifEncoder; threads: boolean }> | undefined;

async function loadEncoder(): Promise<{ codec: AvifEncoder; threads: boolean }> {
  if (scope.crossOriginIsolated) {
    try {
      const { default: create } = await import(/* @vite-ignore */ new URL(encoderMtScript, self.location.href).href) as {
        default: (options: Record<string, unknown>) => Promise<unknown>;
      };
      const codec = await create({
        locateFile: (path: string) => (path.endsWith('.wasm') ? encoderMtWasm : encoderMtWorker),
        mainScriptUrlOrBlob: new URL(encoderMtScript, self.location.href).href,
      }) as AvifEncoder;
      return { codec, threads: true };
    } catch (error) {
      console.warn('Multi-threaded AVIF encoder unavailable; using one thread.', error);
    }
  }
  const { default: create } = await import('@jsquash/avif/codec/enc/avif_enc.js');
  const codec = await create({ locateFile: () => encoderWasm }) as unknown as AvifEncoder;
  return { codec, threads: false };
}

scope.onmessage = async (event) => {
  const { id, data, width, height, quality } = event.data;
  try {
    encoder ??= loadEncoder().catch((error: unknown) => {
      encoder = undefined;
      throw error;
    });
    const { codec, threads } = await encoder;
    const output = codec.encode(data, width, height, { ...defaultOptions, quality });
    if (!output?.byteLength) throw new Error('Could not encode this AVIF image.');
    const copy = new Uint8Array(output);
    scope.postMessage({ id, data: copy, threads }, [copy.buffer]);
  } catch (error) {
    scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
