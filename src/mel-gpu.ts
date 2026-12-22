import type { OrtModule } from './ort-runtime';
import { gpuSpectralPass } from './music-gpu-fft';

export async function melGpu(ort: OrtModule, weights: Uint8Array) {
  // ORT owns both output spectra. Leave graph capture off: replay with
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
      runPcm = await gpuSpectralPass('mel', device, ort, allocate, (feeds) => session.run(feeds));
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
