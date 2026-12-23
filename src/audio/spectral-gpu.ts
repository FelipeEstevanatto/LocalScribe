import type { OrtModule } from '../app/ort-runtime.ts';
import { gpuSpectralPass } from './music-gpu-fft.ts';

export async function spectralGpu(id: 'mel' | 'kim' | 'kara', ort: OrtModule, weights: Uint8Array) {
  // ORT owns the output spectra. Leave graph capture off: replay with
  // transient output bindings returned stale audio on alternating sections.
  const session = await ort.InferenceSession.create(weights, {
    executionProviders: ['webgpu'],
    graphOptimizationLevel: 'all',
    preferredOutputLocation: 'gpu-buffer',
  });
  const buffers: GPUBuffer[] = [];
  async function release() {
    for (const b of buffers) b.destroy();
    await session.release();
  }
  try {
    const device = await ort.env.webgpu.device;
    function allocate(
      size: number,
      usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    ) {
      const buffer = device.createBuffer({ size, usage });
      buffers.push(buffer);
      return buffer;
    }
    device.pushErrorScope('out-of-memory');
    let runPcm;
    try {
      runPcm = await gpuSpectralPass(id, device, ort, allocate, (feeds) => session.run(feeds), session);
    } finally {
      const allocationError = await device.popErrorScope();
      if (allocationError) throw Error(allocationError.message);
    }
    return {
      inputNames: session.inputNames,
      outputNames: session.outputNames,
      run: session.run.bind(session),
      runPcm,
      release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}
