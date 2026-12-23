// Run against Vite with BROWSER_PATH set to a WebGPU-capable browser.
// Return the input spectra unchanged to isolate windowing and reconstruction.
import { chromium } from 'playwright';
import { expect } from 'bun:test';

const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
});
try {
  const page = await browser.newPage();
  await page.goto(process.env.SMOKE_URL || 'http://localhost:5174/');
  const errors = await page.evaluate(async () => {
    const { gpuSpectralPass } = await import('/src/audio/music-gpu-fft.ts');
    const { formats, spectralPass } = await import('/src/audio/music-spectral.ts');
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice({
      requiredLimits: { maxComputeWorkgroupStorageSize: adapter.limits.maxComputeWorkgroupStorageSize },
    });
    const peaks = {};
    const ort = { Tensor: { fromGpuBuffer: gpuBuffer => ({ gpuBuffer, dispose() {} }) } };
    const identity = async feeds => ({ out_spec_real: feeds.spec_real, ...(feeds.spec_imag && { out_spec_imag: feeds.spec_imag }) });
    for (const id of ['mel', 'scnet', 'kim', 'kara']) {
      const { n, length } = formats[id];
      const mdx = id === 'kim' || id === 'kara';
      if (!mdx && device.limits.maxComputeWorkgroupStorageSize < n * 8) continue;
      const buffers = [];
      const allocate = (size, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) => {
        const b = device.createBuffer({ size, usage });
        buffers.push(b);
        return b;
      };
      device.pushErrorScope('validation');
      try {
        const names = { inputNames: ['spec_real'], outputNames: ['out_spec_real'] };
        const run = await gpuSpectralPass(id, device, ort, allocate, identity, names);
        class Tensor {
          constructor(type, data) { this.data = data; }
          dispose() {}
        }
        let peak = 0;
        // Reuse buffers for a short shifted input after a full section.
        for (const [size, base] of [[mdx ? length : length + 17, mdx ? 0 : 17], [4567, -333]]) {
          const pcm = Float32Array.from({ length: 2 * size }, (_, i) =>
            i % 2 ? 0.8 * Math.sin(i * 0.071) : 0.6 * Math.cos(i * 0.91));
          const samples = await run(pcm, base, [0]);
          if (samples.length !== length * 2) throw Error('Wrong section size');
          if (mdx) {
            // MDX drops low and high bins, and KARA subtracts the predicted
            // music. Compare with the CPU implementation of that same filter.
            const reference = new Float32Array(pcm.length);
            await spectralPass(id)({ ...names, run: identity }, { Tensor }, pcm, Math.max(0, -base),
              [0], 1, [reference], () => {});
            for (let i = 0; i < samples.length; i++) {
              const j = i + 2 * base;
              if (j >= 0 && j < reference.length) peak = Math.max(peak, Math.abs(samples[i] - reference[j]));
            }
            continue;
          }
          for (let i = 0; i < samples.length; i++) {
            peak = Math.max(peak, Math.abs(samples[i] - (pcm[i + 2 * base] ?? 0)));
          }
        }
        peaks[id] = peak;
      } finally {
        for (const b of buffers) b.destroy();
        const error = await device.popErrorScope();
        if (error) throw Error(error.message);
      }
    }
    device.destroy();
    return peaks;
  });
  console.log('GPU stereo round-trip peak errors', errors);
  expect(errors.kim).toBeLessThan(0.000002);
  expect(errors.kara).toBeLessThan(0.000002);
  expect(errors.mel).toBeLessThan(0.000002);
  if ('scnet' in errors) expect(errors.scnet).toBeLessThan(0.000002);
} finally {
  await browser.close();
}
