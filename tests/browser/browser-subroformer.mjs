// Exercise WebGPU resampling, analytic stereo and streaming reconstruction
// against the original CPU path without downloading a checkpoint.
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
    const { SubGraph } = await import('/src/audio/subroformer-gpu.ts');
    const { gpuInput, gpuOutput } = await import('/src/audio/subroformer-dsp.ts');
    const { subPass } = await import('/src/audio/subroformer.ts');
    const reference = await import('/tests/subroformer-reference.ts');
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice();
    const graph = new SubGraph(device, () => {
      throw Error('Unexpected weight');
    });
    device.pushErrorScope('validation');
    const { input, valid, upload } = gpuInput(graph);
    // Replace the separator with two heads returning the original stereo
    // channels and their quadrature components, respectively.
    const heads = ['xz', 'yw'].map((pair) =>
      graph.op(192000, { a: input }, 'out[i]=a[i+24000u].' + pair + ';', undefined, {
        a: 'vec4f',
        out: 'vec2f',
      }),
    );
    const { history, sums, audio } = gpuOutput(graph, heads, valid);
    graph.seal();
    const staging = device.createBuffer({
      size: 2 * 88347 * 8,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const gpu = {
      async segment(pcm, origin, count, first, start, size, outputs, target) {
        upload(pcm, origin, count);
        const cmd = device.createCommandEncoder();
        if (first) for (const h of history) cmd.clearBuffer(h);
        graph.execute(cmd);
        for (const [i, b] of audio.entries()) {
          cmd.copyBufferToBuffer(sums[i], 24000 * 16, history[i], 0, history[i].size);
          cmd.copyBufferToBuffer(b, start * 8, staging, i * size * 8, size * 8);
        }
        device.queue.submit([cmd.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        const samples = new Float32Array(staging.getMappedRange());
        for (const [i, out] of outputs.entries())
          out.set(samples.subarray(i * size * 2, (i + 1) * size * 2), target * 2);
        staging.unmap();
      },
    };
    const analytic = reference.analyticStereo();
    const cpu = {
      async segment(pcm) {
        const data = new Float32Array(384000);
        data.set(pcm);
        const q = analytic(pcm);
        for (let i = 0; i < 96000; i++) {
          data[192000 + i * 2] = q[(24000 + i) * 4 + 1];
          data[192000 + i * 2 + 1] = q[(24000 + i) * 4 + 3];
        }
        return data;
      },
    };
    const errors = [];
    for (const [frames, shift] of [
      [88200, 0],
      [129004, 11025],
      [301, 0],
      [88201, 0],
    ]) {
      const x = Float32Array.from(
        { length: frames * 2 },
        (_, i) => 0.6 * Math.sin(i * 0.073) + 0.2 * Math.cos(i * 0.83),
      );
      const outputs = () => [new Float32Array(x.length), new Float32Array(x.length)];
      const a = outputs(),
        b = outputs();
      await reference.subPass(cpu, x, shift, [0, 1], a, () => {});
      await subPass(gpu, x, shift, b, () => {});
      let peak = 0;
      for (let j = 0; j < 2; j++)
        for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(a[j][i] - b[j][i]));
      errors.push(peak);
    }
    const error = await device.popErrorScope();
    graph.destroy();
    if (error) throw Error(error.message);
    return errors;
  });
  console.log('SubRoFormer GPU vs CPU peak differences', errors);
  for (const peak of errors) expect(peak).toBeLessThan(0.000005);
} finally {
  await browser.close();
}
