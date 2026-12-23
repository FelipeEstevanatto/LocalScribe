/**
 * Woof audio decoder (SEANet stage) for one range of frames. The Woof worker
 * splits each piece's hidden frames into ranges and decodes them in a pool of
 * these; each range carries its left context, so the samples equal a single
 * whole-piece decode (see WoofDecoder.seanetRange).
 */
import { enableWoofSimd, loadWoofDecoder, type WoofDecoder } from './woof.ts';

export type WoofDecoderRequest =
  | { type: 'init'; buffer: ArrayBuffer }
  | { type: 'range'; id: number; hidden: Float32Array; start: number; end: number };

export type WoofDecoderResponse =
  | { type: 'ready' }
  | { type: 'range'; id: number; samples: Float32Array }
  | { type: 'error'; id?: number; message: string };

const scope = self as unknown as {
  postMessage: (message: WoofDecoderResponse, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<WoofDecoderRequest>) => void) | null;
};

let decoder: WoofDecoder | null = null;

scope.onmessage = async (event) => {
  const request = event.data;
  try {
    if (request.type === 'init') {
      await enableWoofSimd();
      decoder = loadWoofDecoder(request.buffer);
      scope.postMessage({ type: 'ready' });
      return;
    }
    if (!decoder) throw new Error('The Woof decoder is not loaded.');
    const samples = decoder.seanetRange(request.hidden, request.start, request.end);
    scope.postMessage({ type: 'range', id: request.id, samples }, [samples.buffer]);
  } catch (error) {
    scope.postMessage({ type: 'error', id: request.type === 'range' ? request.id : undefined, message: error instanceof Error ? error.message : String(error) });
  }
};
