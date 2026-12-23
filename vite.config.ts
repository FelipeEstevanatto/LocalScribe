import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { appDevPages, seoPages } from './scripts/seo-plugin';
import { ffmpegMultithread } from './scripts/ffmpeg-mt-plugin';
import { htmlViews } from './scripts/html-views-plugin';

/**
 * GitHub Pages-friendly config.
 *
 * `base: './'` keeps every generated asset URL relative, so the site works at
 * https://<user>.github.io/<repo>/ without hard-coding the repository name.
 *
 * ONNX Runtime Web is imported dynamically from its self-contained WebGPU
 * bundle. Vite emits that bundle's WASM asset next to the JS chunk and rewrites
 * the URL, so the runtime is served from this origin (no third-party CDN).
 */
export default defineConfig({
  base: './',
  plugins: [htmlViews(), tailwindcss(), seoPages(), ffmpegMultithread(), appDevPages()],
  worker: { format: 'es' },
  // Local dev and preview can send isolation headers directly. GitHub Pages
  // cannot, so public/coi-serviceworker.js provides the same headers there.
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    // Benchmarks write large exports under temp/; watching them crashed the
    // dev server with EBUSY on Windows while a file was still being written.
    watch: { ignored: ['**/temp/**', '**/output/**', '**/bench/results/**'] },
  },
  preview: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  optimizeDeps: {
    // ORT ships its own ESM loader and dynamic WASM asset URL. Pre-bundling it
    // can break that relative reference in dev.
    // phonon-tts finds its worker and WASM files next to itself via
    // import.meta.url, which pre-bundling would move.
    // The multi-threaded AVIF encoder starts its pthread workers the same way.
    exclude: ['onnxruntime-web', 'phonon-tts', '@jsquash/avif'],
    include: ['jassub'],
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 5000,
  },
});
