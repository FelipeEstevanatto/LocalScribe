import { mkdir, rename } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

const model =
  'https://huggingface.co/cursedhelm/PaddleOCR-VL-1.8-ONNX/resolve/4bc7b4fc79c2194e25c4bcfac78e51e3730d36f7/';
const files = {
  ...{
    'tokenizer.json': 'c8a215a59183d0d0781adc33bacd3ce6162716f7fd568fb30234a74d69803a7d',
    'tokenizer_config.json': 'f4be4fb3a4d848b56cf973c5e5ad95223c7ac7b929761d472c9cfbc11b05a27b',
  },
  'vision_fp16.onnx': '320b37a31eec536f92d28cb18732f7452e368c34faa12c8fec908995e08e1870',
  'vision_fp16.onnx_data': '6eb73544eac844840ff4161f65ad740fef19813234a46aad536129680d35d912',
  'embed_tokens_fp16.onnx': '90edda2a1009b4639518465b4b4bcec1bd00b5d2bc4ee4825c5cacdea399295e',
  'embed_tokens_fp16.onnx_data': 'c3a359d664b08bf1fa3bec7783a9094bd43d6c6fe021bc3a1d4dcf6f46df73eb',
  'decoder_fp16.onnx': '6f02240a531fc65ad7f96533ac88034052660b37fcc8c84f1d35f6a85bdbb2ef',
  'decoder_fp16.onnx_data': '6bea084d0d3baf0a9f0fd22b06a24865a28e8516c4d50794a6d556c3c3fcb407',
};
const hash = async (file) => {
  const digest = new Bun.CryptoHasher('sha256');
  for await (const bytes of Bun.file(file).stream()) digest.update(bytes);
  return digest.digest('hex');
};
for (const [name, expected] of Object.entries(files)) {
  const destination = (process.env.PADDLE_DIR || 'temp/perf/paddleocr-vl') + '/assets/' + basename(name);
  await mkdir(dirname(destination), { recursive: true });
  if ((await Bun.file(destination).exists()) && (await hash(destination)) === expected) continue;
  const response = await fetch(model + name, { signal: AbortSignal.timeout(600000) });
  if (!response.ok || !response.body) throw new Error(`${name}: HTTP ${response.status}`);
  const partial = destination + '.download';
  await Bun.write(partial, response.body);
  if ((await hash(partial)) !== expected) throw new Error(`${name}: SHA-256 mismatch`);
  await rename(partial, destination);
  console.log(name, Bun.file(destination).size);
}
