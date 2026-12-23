const local = import.meta.env?.DEV && import.meta.env.VITE_PADDLE_LOCAL;
export const localPaddleProfile = local === 'q4' || local === 'q8' ? local : undefined;
export const quantizedCache = (profile: 'q4' | 'q8') => 'localscribe-paddle-local-' + profile + '-v1';
export const quantizedSizes = (profile: 'q4' | 'q8') => ({
  vision: [350_835, 452_664_548],
  embed_tokens: [0, 109_215_744],
  decoder: profile === 'q4' ? [412_887, 202_975_232] : [396_685, 372_021_408],
});
export const PADDLEOCR_VL_CACHE = localPaddleProfile
  ? quantizedCache(localPaddleProfile)
  : 'localscribe-paddleocr-vl-v1';
export const PADDLEOCR_VL_GRAPH_BYTES = {
  vision: [350_835, 877_894_880],
  embed_tokens: [361, 211_812_352],
  decoder: [396_685, 721_496_064],
};
export const PADDLEOCR_VL_TOKENIZER_BYTES = 11_189_060;
export const PADDLEOCR_VL_CONFIG_BYTES = 186_859;
export const paddlePrecision =
  localPaddleProfile || (typeof globalThis.Float16Array === 'function' ? 'q8' : 'fp16');
export const packedSource = import.meta.env?.VITE_PADDLE_Q8_URL as string | undefined;
const totalBytes = (sizes: typeof PADDLEOCR_VL_GRAPH_BYTES) =>
  Object.values(sizes)
    .flat()
    .reduce((sum, size) => sum + size, PADDLEOCR_VL_TOKENIZER_BYTES + PADDLEOCR_VL_CONFIG_BYTES);

export const PADDLEOCR_VL_BYTES = totalBytes(
  paddlePrecision === 'fp16' ? PADDLEOCR_VL_GRAPH_BYTES : quantizedSizes(paddlePrecision),
);
export const convertPaddle = paddlePrecision === 'q8' && !localPaddleProfile && !packedSource;
export const paddleDownload = convertPaddle ? totalBytes(PADDLEOCR_VL_GRAPH_BYTES) - 361 : PADDLEOCR_VL_BYTES;

export async function paddleOcrVlStorageBytes(): Promise<number> {
  try {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle(PADDLEOCR_VL_CACHE);
    const graphs = Object.keys(PADDLEOCR_VL_GRAPH_BYTES).flatMap((name) => [
      `${name}_fp16.onnx`,
      `${name}_fp16.onnx_data`,
    ]);
    const names = ['tokenizer.json', 'tokenizer_config.json', ...graphs];
    const sizes = await Promise.all(
      names.map(async (name) => {
        const file = await directory
          .getFileHandle(name)
          .then((handle) => handle.getFile())
          .catch(() => null);
        return file?.size ?? 0;
      }),
    );
    return sizes.reduce((sum, size) => sum + size, 0);
  } catch {
    return 0;
  }
}

export async function clearPaddleOcrVlStorage(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  try {
    await root.removeEntry(PADDLEOCR_VL_CACHE, { recursive: true });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
  }
}
