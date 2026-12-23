// Granite 5 ONNX emits an extra window at exact multiples of 15 frame pairs.
// Finish one more pair with silence so the processor reserves matching tokens.
export function alignGraniteAudio(samples: Float32Array): Float32Array {
  const hop = 160;
  const pairs = Math.floor((Math.floor(samples.length / hop) + 1) / 2);
  if (!pairs || pairs % 15 !== 0) return samples;
  const padded = new Float32Array((2 * pairs + 1) * hop);
  padded.set(samples);
  return padded;
}
