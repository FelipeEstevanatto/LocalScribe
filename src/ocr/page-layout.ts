import type { RawImage } from '@huggingface/transformers';
import { getOrt } from '../app/ort-runtime.ts';
import { fetchWithProgress } from '../app/transfer.ts';

const LABELS = [
  'Abstract', 'Algorithm', 'Aside', 'Chart', 'Contents', 'Formula', 'Document title',
  'Figure caption', 'Footer', 'Footer image', 'Footnote', 'Formula number', 'Header',
  'Header image', 'Image', 'Inline formula', 'Number', 'Paragraph title', 'Reference',
  'References', 'Seal', 'Table', 'Text', 'Vertical text', 'Vision footnote',
];

export async function loadPageLayout(progress: (loaded: number, total: number) => void) {
  const url = 'https://huggingface.co/PaddlePaddle/PP-DocLayoutV4_onnx/resolve/beb3488e0d7f3a3610d5dc9c2277de8fbdf40d1c/inference.onnx';
  const cache = typeof caches === 'undefined' ? null : await caches.open('localscribe-layout-v4').catch(() => null);
  const hit = await cache?.match(url);
  const expectedBytes = 136832715;
  const bytes = hit ? await hit.arrayBuffer() : await fetchWithProgress(url, progress, { expectedBytes });
  if (bytes.byteLength !== expectedBytes) {
    await cache?.delete(url);
    throw new Error('Incomplete layout model. Try again.');
  }
  if (!hit) await cache?.put(url, new Response(bytes)).catch(() => undefined);
  const ort = await getOrt('wasm');
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
  const float = (data: Float32Array, dims: number[]) => new ort.Tensor('float32', data, dims);
  const predict = async (source: RawImage, { threshold }: { threshold: number }) => {
    const resized = await source.rgb().resize(800, 800);
    const pixels = new Float32Array(3 * 640000);
    for (let i = 0; i < pixels.length; i++) pixels[i] = resized.data[(i % 640000) * 3 + Math.floor(i / 640000)] / 255;
    const results = await session.run({
      image: float(pixels, [1, 3, 800, 800]),
      im_shape: float(Float32Array.of(800, 800), [1, 2]),
      scale_factor: float(Float32Array.of(1, 1), [1, 2]),
    }, ['fetch_name_0']);
    const boxes = results.fetch_name_0.data as Float32Array;
    const items = [];
    for (let i = 0; i < boxes.length; i += 10) {
      const score = boxes[i + 1];
      if (score < threshold) continue;
      const xs = [2, 4, 6, 8].map(j => boxes[i + j] / 800);
      const ys = [3, 5, 7, 9].map(j => boxes[i + j] / 800);
      items.push({
        score, label: LABELS[boxes[i]] ?? 'Region',
        box: {
          xmin: Math.max(0, Math.min(...xs)), xmax: Math.min(1, Math.max(...xs)),
          ymin: Math.max(0, Math.min(...ys)), ymax: Math.min(1, Math.max(...ys)),
        },
      });
    }
    results.fetch_name_0.dispose();
    return items;
  };
  return Object.assign(predict, { dispose: () => session.release() });
}
