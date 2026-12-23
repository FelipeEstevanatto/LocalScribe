import sharp from 'sharp';
const dir = 'temp/ocr-real/';
const hashes = {
  pt1: 'd877cc7f3762eda09e986c7ad4c85df59934ad267bb4255784134a683506c042',
  pt2: '03a03a3abf01e17514e7b8955781762298962fbb141e0e17c37fec532cb8dfc2',
  pt3: '51ab7a51af8235b6ae9dc6571c55947a1a9cb8c596dda8d48f9bc9693087e4a6',
  uk: '1393f4cfdeee4b3046f066ef846b1c461a24c9ce9f34deb136d3f82b7b5a98e6',
  br: 'a9aa55b68497b6d7342c4002c141dd8bb4515c3b850072e4a88fbf8d810d2fc1',
  scan: '4f0bf949394bfbbc751a12571ad9608c312b6d1acc42b76005be308a669d2cbe',
  en1: 'b7e3aac880412b7967c49b0b3271fb58a333a614fab0abf58e2bd137de3482f3',
  en2: 'ca26ff9def88a52b9c64d7161036974fe6efd6843b4997e6415fc73f10fc3de8',
};
const urls = {
  br: 'https://controladoria.bc.sc.gov.br/wp-content/uploads/2019/11/Presta%C3%A7%C3%A3o-de-Contas-2%C2%AA-parcela-PAIS.pdf',
  uk: 'https://richmond.gov.uk/media/large/CDH9_redacted.pdf',
  pt1: 'https://raw.githubusercontent.com/ccasilva/ocr_captura_texto_cupom_fiscal/85c786217aca6d97ab644a016dff187f1dabbe3c/cut_2_sem_qr_code.png',
  en1: 'https://raw.githubusercontent.com/lmmx/page-dewarp/a62c15c8c1fba0bc78ed1e00398fdedf3db93add/example_input/boston_cooking_a.jpg',
  en2: 'https://raw.githubusercontent.com/lmmx/page-dewarp/a62c15c8c1fba0bc78ed1e00398fdedf3db93add/example_input/linguistics_thesis_a.jpg',
  pt2: 'https://raw.githubusercontent.com/ibmctobr/extract-ocr/f47c7adc3d6af091a0d6e58018f103163e618f89/ocr-recibos/controllers/images/recibo5.jpg',
  pt3: 'https://raw.githubusercontent.com/ibmctobr/extract-ocr/f47c7adc3d6af091a0d6e58018f103163e618f89/ocr-recibos/controllers/images/recibo6.jpg',
  scan: 'https://raw.githubusercontent.com/guillaumejaume/FUNSD/8905aca92b3181853307e2880e3d6f71dee8e9f3/img/form_example.png',
};
const rows = [
  ['en', 'invoice', 'uk108.png', 690, 454, 300, 115, 'INVOICE NO. 2516 DATE 01/10/2025 DUE DATE 01/10/2025'],
  [
    'en',
    'invoice',
    'uk110.png',
    537,
    927,
    516,
    216,
    'SUBTOTAL 500.00 VAT TOTAL 100.00 TOTAL 600.00 PAYMENT 600.00 BALANCE DUE £0.00',
  ],
  [
    'en',
    'invoice',
    'uk109.png',
    72,
    164,
    410,
    220,
    'TURK LAUNCHES LTD Townend Pier 68 High Street, Kingston Upon Thames Surrey KT1 1HN VAT Registration No.: 216453282',
  ],
  [
    'en',
    'scan',
    'scan',
    199,
    99,
    500,
    60,
    'STOUT INDUSTRIES, INC. 6425 W. FLORISSANT AVE., ST. LOUIS, MO. 63136 · (314) 385-2280',
  ],
  ['en', 'scan', 'scan', 379, 206, 303, 34, 'FOR Metal "Pack" Plaque DATE October 16, 1987'],
  ['en', 'scan', 'scan', 348, 578, 311, 51, 'One time tooling @ $3,015.00 Steel tips $1,045.00'],
  [
    'en',
    'photo',
    'book.png',
    500,
    357,
    1600,
    509,
    'Pour off liquid in pan in which chicken has been roasted. From liquid skim off four tablespoons fat; return fat to pan, and brown with four tablespoons flour; add two cups stock in which giblets, neck, and tips of wings have been cooked. Cook five minutes, season with salt and pepper, then strain. The remaining fat may be used, in place of butter, for fry- ing potatoes, or for basting when roasting another chicken.',
  ],
  [
    'en',
    'photo',
    'book.png',
    510,
    1126,
    1590,
    162,
    'Dress, clean, and truss a four-pound fowl. Try out two slices fat salt pork cut one-fourth inch thick; remove scraps,',
  ],
  [
    'en',
    'photo',
    'en2',
    940,
    774,
    1960,
    396,
    'Dusner phonology is allowing a word to phonologically consist of monosyllable, disyllable, and the polysyllable up to six syllables.',
  ],
  ['pt-BR', 'scan', 'br45.png', 294, 81, 349, 37, 'ESTADO DE SANTA CATARINA'],
  [
    'pt-BR',
    'invoice',
    'br55.png',
    818,
    73,
    271,
    142,
    'Número do RPS Número da nota 571.483 571062 Data da emissão da nota 20/02/2018 18:29 Data do fato gerador 20/02/2018 18:04',
  ],
  ['pt-BR', 'invoice', 'br45.png', 824, 662, 302, 88, 'VALOR DOS SERVIÇOS R$ 2.288,60'],
  [
    'pt-BR',
    'scan',
    'br48.png',
    202,
    488,
    823,
    195,
    'RECEBEMOS da ASSOCIAÇÃO DE PROTEÇÃO, ACOLHIMENTO E INCLUSÃO SOCIAL - pessoa jurídica de Direito privado inscrita no CNPJ/MF sob nº 10.213.178/0001-74, a importância supra de três mil trezentos e vinte e um reais, referente ao pagamento do aluguel da sala térrea da CASA 3 da Vila Social, relativo ao mês de FEVEREIRO/2018.',
  ],
  [
    'pt-BR',
    'scan',
    'br48.png',
    359,
    697,
    535,
    94,
    'Por ser verdade firmo o presente. Baln. Camboriú/SC, 28 de fevereiro de 2018.',
  ],
  [
    'pt-BR',
    'scan',
    'br55.png',
    147,
    954,
    484,
    123,
    'Códigos dos serviços: 11.02 - Vigilância, segurança ou monitoramento de bens e pessoas. CNAE: 8020001 - Atividades de monitoramento de sistemas de segurança eletrônico',
  ],
  [
    'pt-BR',
    'photo',
    'pt1',
    181,
    651,
    1574,
    205,
    'DOCUMENTO AUXILIAR DA NOTA FISCAL DE CONSUMIDOR ELETRÔNICA',
  ],
  ['pt-BR', 'photo', 'pt1', 167, 1393, 1630, 148, 'QTD. TOTAL DE ITENS 003 VALOR TOTAL R$ 32,90'],
  [
    'pt-BR',
    'photo',
    'pt2',
    37,
    218,
    435,
    52,
    'BATATA FRITA C/ BACON 1 21,50 21,50 CHOPP CLARO 3.760 6,99 26.282,40',
  ],
  ['pt-BR', 'photo', 'pt3', 1, 327, 320, 83, 'Conta 95,80 Dinheiro 15,80 Cheque 30,00 Cartao 30,00'],
  ['en', 'photo', 'book.png', 435, 89, 1490, 202, '248 BOSTON COOKING-SCHOOL COOK BOOK'],
  ['en', 'invoice', 'uk111.png', 690, 454, 300, 115, 'INVOICE NO. 2463 DATE 01/07/2025 DUE DATE 01/07/2025'],
  ['pt-BR', 'invoice', 'br42.png', 820, 653, 297, 95, 'VALOR DOS SERVIÇOS R$ 3.565,57'],
];
export async function realDocuments() {
  for (const [name, url] of Object.entries(urls)) {
    if (!Bun.file(dir + name).size) {
      const r = await fetch(url);
      if (!r.ok) throw Error(url);
      await Bun.write(dir + name, r);
    }
    if (
      new Bun.CryptoHasher('sha256').update(await Bun.file(dir + name).bytes()).digest('hex') !== hashes[name]
    )
      throw Error('Source changed: ' + name);
  }
  const samples = [];
  for (const [language, kind, key, left, top, width, height, expected] of rows) {
    const page = key.match(/^(uk|br)(\d+)\.png$/);
    if (page && !Bun.file(dir + key).size) {
      const p = Bun.spawnSync([
        'pdftoppm',
        '-f',
        page[2],
        '-singlefile',
        '-scale-to',
        '1600',
        '-png',
        dir + page[1],
        dir + key.slice(0, -4),
      ]);
      if (p.exitCode) throw Error(p.stderr.toString());
    }
    const image =
      key === 'book.png'
        ? sharp(
            await sharp(dir + 'en1')
              .rotate(90)
              .png()
              .toBuffer(),
          )
        : sharp(dir + key);
    const png = await image
      .extract({ left, top, width, height })
      .resize(784, 224, { fit: 'contain', background: 'white' })
      .png()
      .toBuffer();
    samples.push({ language, kind, key, expected, url: 'data:image/png;base64,' + png.toString('base64') });
  }
  return samples;
}
