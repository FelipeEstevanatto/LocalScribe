import { RawImage } from '@huggingface/transformers';
import { loadPaddleOcrVl } from '../src/ocr/paddleocr-vl.ts';
import { quantizedExport } from '../src/ocr/paddleocr-quant.ts';
export async function run({ profile, source, rounds, samples }) {
  const options =
    profile === 'fp16'
      ? {
          source,
          cache: 'ocr-benchmark',
          sizes: (await import('../src/ocr/paddleocr-vl-storage.ts')).PADDLEOCR_VL_GRAPH_BYTES,
        }
      : quantizedExport(source, profile);
  const start = performance.now();
  const model = await loadPaddleOcrVl(undefined, options);
  const load = Math.round(performance.now() - start);
  const rows = [];
  try {
    if (samples) {
      const images = await Promise.all(samples.map((s) => RawImage.read(s.url)));
      await model(images[0]);
      for (let r = 0; r < rounds; r++)
        for (const [i, image] of images.entries()) {
          const { language, kind, key, expected } = samples[i];
          const t = performance.now();
          console.info('crop', i, key);
          const result = await model(image);
          rows.push({ language, kind, key, expected, ...result, ms: Math.round(performance.now() - t) });
        }
      return { load, rows };
    }
    for (let r = 0; r < rounds; r++)
      for (const [text, font, angle = 0] of [
        ['Invoice 4821\nTotal due: $125.00', '32px Arial'],
        ['São Paulo, 18 de março de 2026\nPreço: R$ 1.249,90', '27px Arial'],
        ['Referência 073829\nVencimento 03/09/2026', '18px Courier New'],
        ['Order ID: AB-0198-Z\nTax: 7.25%', '22px Georgia', -0.025],
        ['Ação, açúcar, café e pão.\nJoão recebeu três cartões.', '25px Georgia', 0.018],
        ['Route 45, Building B\nSuite 604, Boston MA 02110', '16px Arial'],
        ['Código   Produto   Valor\n1024     Balão     18,50\n2871     Maçã       4,99', '21px Courier New'],
        ['CNPJ 12.345.678/0001-90\nInscrição nº 005.712-3', '15px Arial', 0.014],
        ['São Luís (MA)\nR$ 0,79 × 12 = R$ 9,48', '24px Georgia'],
        ['Serial: B8O0-I1l5-S5Z2\nCode: 090064320781', '19px Courier New'],
        ['Crédito à vista • 14:35\nAutorização 00005762', '17px Arial', -0.025],
        ['Batch 00851 / Lot 47\nExpiry 2028-11-30', 'bold 28px Arial'],
      ]) {
        const c = document.createElement('canvas');
        c.width = 560;
        c.height = 135;
        const ctx = c.getContext('2d');
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.rotate(angle);
        ctx.fillStyle = '#222';
        ctx.font = font;
        text.split('\n').forEach((l, i) => ctx.fillText(l, 20, 42 + 36 * i));
        const image = new RawImage(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height, 4);
        const t = performance.now();
        const result = await model(image);
        rows.push({ expected: text, ...result, ms: Math.round(performance.now() - t) });
      }
    return { load, rows };
  } finally {
    await model.dispose();
  }
}
