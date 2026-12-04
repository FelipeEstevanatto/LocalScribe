export const PADDLEOCR_VL_CACHE = 'localscribe-paddleocr-vl-v1';
export const PADDLEOCR_VL_GRAPH_BYTES = { vision: [350_835, 877_894_880], embed_tokens: [361, 211_812_352], decoder: [396_685, 721_496_064] };
export const PADDLEOCR_VL_TOKENIZER_BYTES = 11_189_060;
export const PADDLEOCR_VL_CONFIG_BYTES = 186_859;
export const PADDLEOCR_VL_BYTES = Object.values(PADDLEOCR_VL_GRAPH_BYTES).flat()
  .reduce((sum, size) => sum + size, PADDLEOCR_VL_TOKENIZER_BYTES + PADDLEOCR_VL_CONFIG_BYTES);

export async function paddleOcrVlStorageBytes(): Promise<number> {
  try {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle(PADDLEOCR_VL_CACHE);
    const graphs = Object.keys(PADDLEOCR_VL_GRAPH_BYTES).flatMap((name) => [`${name}_fp16.onnx`, `${name}_fp16.onnx_data`]);
    const names = ['tokenizer.json', 'tokenizer_config.json', ...graphs];
    const sizes = await Promise.all(names.map(async (name) => {
      const file = await directory.getFileHandle(name).then((handle) => handle.getFile()).catch(() => null);
      return file?.size ?? 0;
    }));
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
