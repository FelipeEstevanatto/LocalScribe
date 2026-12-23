import { chromium } from 'playwright';
import { PADDLEOCR_VL_GRAPH_BYTES } from '../src/ocr/paddleocr-vl-storage.ts';
const root = process.env.PADDLE_DIR || 'temp/perf/paddleocr-vl';
const origin = process.env.SMOKE_URL || 'http://localhost:5174/';
const samples = process.env.PADDLE_REAL
  ? await (await import('./paddle-real.mjs')).realDocuments()
  : undefined;
const rounds = Number(process.env.ROUNDS || 3);
const profiles = process.argv.slice(2);
if (!Number.isInteger(rounds) || rounds < (samples ? 1 : 2))
  throw Error('Use a warm-up and at least one timed round.');
if (profiles.some((p) => !['fp16', 'q8', 'q4'].includes(p))) throw Error('Expected fp16, q8 or q4.');
const results = new Map();
for (const profile of profiles.length ? profiles : ['fp16', 'q8', 'q4']) {
  const files = new Map();

  function asset(name, dir = 'assets') {
    const f = Bun.file(root + '/' + dir + '/' + name);
    if (!f.size) throw Error(name);
    files.set('/' + name, f);
    return f.size;
  }
  asset('tokenizer.json');
  asset('tokenizer_config.json');
  for (const name of Object.keys(PADDLEOCR_VL_GRAPH_BYTES)) {
    const stem = name + '_fp16.onnx';
    const q4 = name === 'decoder' && profile === 'q4';
    if (name !== 'embed_tokens' || profile === 'fp16') asset(stem, q4 ? 'q4' : 'assets');
    asset(stem + '_data', q4 ? 'q4' : profile === 'fp16' ? 'assets' : 'q8');
  }
  const bytes = [...files.values()].reduce((s, f) => s + f.size, 0);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const file = files.get(new URL(req.url).pathname);
      return new Response(file, {
        status: file ? 200 : 404,
        headers: {
          'Access-Control-Allow-Origin': new URL(origin).origin,
          'Cross-Origin-Resource-Policy': 'cross-origin',
        },
      });
    },
  });
  const browser = await chromium.launch({
    executablePath: process.env.BROWSER_PATH,
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'],
  });
  try {
    const page = await browser.newPage();
    page.on('console', (m) => {
      if (m.text().startsWith('crop ')) console.log(m.text());
      if (m.type() === 'error') console.error(m.text().slice(0, 350));
    });
    await page.goto(origin);
    const result = await page.evaluate(async (opts) => (await import('/bench/paddle-browser.js')).run(opts), {
      profile,
      source: String(server.url),
      samples,
      rounds,
    });
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    const errors = result.rows.filter((r) => r.truncated || norm(r.text) !== norm(r.expected));
    if (samples) {
      const { metrics } = await import('./paddle-metrics.mjs');
      for (const group of ['all', 'en', 'pt-BR', 'invoice', 'scan', 'photo']) {
        const rows = result.rows.filter((r) => group === 'all' || [r.language, r.kind].includes(group));
        console.log(group, JSON.stringify(metrics(rows)));
      }
    }
    results.set(profile, result);
    console.log(profile, bytes, result.load, errors.length, 'recognition errors');
    await Bun.write(
      root + (samples ? '/real-' : '/') + profile + '.json',
      JSON.stringify({ bytes, ...result }, null, 2),
    );
  } finally {
    await browser.close();
    server.stop(true);
  }
}

for (const [profile, { rows }] of results) {
  const baseline = results.get('fp16')?.rows;
  const warm = rows
    .slice(samples ? 0 : rows.length / rounds)
    .map((r) => r.ms)
    .sort((a, b) => a - b);
  const median = (warm[Math.floor((warm.length - 1) / 2)] + warm[Math.floor(warm.length / 2)]) / 2;
  const changed = baseline ? rows.filter((r, i) => r.text !== baseline[i].text) : undefined;
  console.log(profile, {
    median,
    mean: warm.reduce((a, b) => a + b, 0) / warm.length,
    changed: changed?.length,
  });
}
