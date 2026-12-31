// Standalone trial, no app integration. See docs/notes/model-radar-2026-12.md for inputs.
import { chromium } from 'playwright';
import { prompts, warmup } from './tts-prompts.mjs';
import { writeFloatWav } from '../src/audio/pcm-audio.ts';

const backend = Bun.argv[2] ?? 'wasm';
if (!['webgpu', 'wasm'].includes(backend)) throw Error('Expected wasm or webgpu');
const root = 'temp/pokka-trial';
const runtime = 'https://github.com/bgub/pokka/releases/download/v1.2.0/';
const weights = 'https://huggingface.co/bgub/pokka/resolve/1d01f1defb43f71f35869675f0dd00be3a366ed1/pokka-mini-web/';
const files = new Map([
  ['pokka_wasm.js', '5645e3e2a7a3a348d509351d3bdc7d8760225c27a74fe442d9a51b7090aa830b'],
  ['pokka_wasm_bg.wasm', 'a3f132d54e511e04314ed84657e9bedfe4680731f8ce53aac7bff1a53dc0eba2'],
  ['model.safetensors', '647b5af7b272f89126df65df1a14357ea8bb700e1f035920a89a11964a8d5c4b'],
  ['tokenizer-v5.json', '631b948cc618319785a833f1d210b2d4c4278e7a2690cc0d559578e771036b46'],
  ['config.json', '27f4f4d1e6686a7740a7aa7f78506fdac951789d31c6d67e7138cbc0cc7ed98f'],
  ['assets/en_us.json.gz', '321b89f9cb51f374bee52c06d29a12af8bace6319266568d37c61185163f99b0'],
  ['assets/en_pos.bin.gz', 'bc01b62dbef62ebc5620f0b43671598dd4b2543bba663fc7e4ff4c46a21f5327'],
  ['voices/presets/en-us-f.safetensors', 'be449ded6dae9556589dde9accdc56328596982e68df619246ee73a526fd2989'],
  ['voices/presets/pt.safetensors', 'aa40e47ef166b881b024610d92178f53052787a0915748ae0533231f1c4d0fee'],
  ['voices/ATTRIBUTION.md', '17b1ce618419fe2aa438b66138e4d65997b3bfd3c0bc01f5ea571c72f81e836a'],
]);
for (const [file, digest] of files) {
  const local = Bun.file(root + '/' + file);
  const cached = await local.exists();
  const source = cached ? local : await fetch((file.startsWith('pokka_wasm') ? runtime : weights) + file);
  if (source instanceof Response && !source.ok) throw Error(file + ' HTTP ' + source.status);
  const bytes = await source.bytes();
  if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== digest) throw Error('Hash mismatch: ' + file);
  if (!cached) await Bun.write(local, bytes);
}
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname.slice(1);
    if (!path) return new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } });
    return files.has(path) ? new Response(Bun.file(root + '/' + path)) : new Response(null, { status: 404 });
  },
});
let browser;
try {
  browser = await chromium.launch({ channel: process.env.BENCH_CHANNEL ?? 'msedge' });
  const page = await browser.newPage();
  await page.route('**/*', route => route.request().url().startsWith(server.url.href) ? route.continue() : route.abort());
  await page.goto(server.url.href);
  const info = await page.evaluate(async backend => {
    const { default: init, PokkaWasm, has_simd128, pokka_version } = await import('/pokka_wasm.js');
    await init();
    const bytes = async file => new Uint8Array(await (await fetch(file)).arrayBuffer());
    const text = async file => (await fetch(file)).text();
    const config = await text('config.json');
    const model = new PokkaWasm(config, await bytes('model.safetensors'), await text('tokenizer-v5.json'));
    model.load_en_us_dict(await bytes('assets/en_us.json.gz'));
    model.load_en_pos(await bytes('assets/en_pos.bin.gz'));
    for (const voice of ['en-us-f', 'pt']) model.add_voice(voice, await bytes('voices/presets/' + voice + '.safetensors'));
    const adapter = backend === 'webgpu' ? await model.init_webgpu() : null;
    if (backend === 'webgpu' && !model.has_webgpu()) throw Error('WebGPU unavailable');
    window.speak = async (locale, prompt) => {
      const english = locale === 'en';
      const chunks = [];
      let firstMs;
      const start = performance.now();
      const method = backend === 'wasm' ? 'stream_text_cpu' : 'stream_text_gpu';
      await model[method](prompt, english ? 'en' : 'pt', english ? 'en-us-f' : 'pt',
        english ? 'en-US' : 'pt-BR', 0.25, 4, 470, pcm => {
          if (pcm.length) firstMs ??= performance.now() - start;
          chunks.push(pcm.slice());
        });
      const ms = performance.now() - start;
      const pcm = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
      let offset = 0;
      for (const chunk of chunks) { pcm.set(chunk, offset); offset += chunk.length; }
      if (!pcm.every(Number.isFinite) || !pcm.some(x => Math.abs(x) > 0.001)) throw Error('Invalid PCM');
      return { ms, firstMs, seconds: pcm.length / 24000, audio: new Uint8Array(pcm.buffer).toBase64() };
    };
    return { version: pokka_version(), model: JSON.parse(config).version, simd: has_simd128(), adapter };
  }, backend);
  console.log(browser.version(), backend, info);
  const corpus = [];
  for (const locale of ['en', 'pt-BR']) {
    const speak = prompt => page.evaluate(([lang, text]) => window.speak(lang, text), [locale, prompt]);
    await speak(warmup[locale]);
    for (const [i, reference] of prompts[locale].entries()) {
      const { audio, ...metrics } = await speak(reference);
      const file = `${locale}-${i}.wav`;
      const pcm = Uint8Array.fromBase64(audio);
      await Bun.write(`${root}/${backend}/${file}`, writeFloatWav([new Float32Array(pcm.buffer)], 24000));
      corpus.push({ file, reference, locale, ...metrics });
    }
    const rows = corpus.filter(row => row.locale === locale);
    const sum = key => rows.reduce((s, row) => s + row[key], 0);
    console.log(locale, { clips: rows.length, firstMs: sum('firstMs') / rows.length,
      seconds: sum('seconds'), ms: sum('ms'), speed: sum('seconds') * 1000 / sum('ms') });
  }
  await Bun.write(`${root}/${backend}/corpus.json`, JSON.stringify(corpus, null, 2));
} finally {
  server.stop();
  await browser?.close();
}
