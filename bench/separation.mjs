// Run against an isolated Vite dev server. See docs/model-radar-2026-12.md for fixtures.
import { chromium } from 'playwright';
const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
try {
  const page = await browser.newPage();
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text().slice(0,360)); });
  const base = process.env.SMOKE_URL || 'http://localhost:5174/';
  await page.route('**/benchmark-page', route => route.fulfill({contentType:'text/html',body:'<main></main>',headers:{
    'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'
  }}));
  await page.goto(new URL('benchmark-page',base).href);
  // Use local files for direct reads if the temporary profile cannot cache a large response.
  await page.route('**/src/music-model.ts*', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/url: UNBLEND \+ ["']melband_roformer_kim_fp16.onnx["']/, 'url: "/temp/sep/mel.onnx"');
    await route.fulfill({response,body});
  });
  for (const id of process.argv.slice(2)) {
    console.log('testing',id);
    const results = await page.evaluate(async id => {
      const { MUSIC_MODEL_CACHE, MUSIC_MODEL_VARIANTS } = await import('/src/music-model.ts');
      const { url, bytes } = MUSIC_MODEL_VARIANTS[id];
      const cache = await caches.open(MUSIC_MODEL_CACHE);
      const file = id === 'fp16' ? 'perf/models/htdemucs_fp16weights.onnx' : 'sep/' + id + '.onnx';
      const weights = await fetch('/temp/' + file);
      if (Number(weights.headers.get('Content-Length')) !== bytes) throw Error('Missing local model ' + weights.status);
      if(id === 'mel') await weights.body.cancel();
      else await cache.put(url, new Response(weights.body));
      const worker = new Worker('/src/music-worker.ts', { type: 'module' });
      const rows = [];
      try {
        for (const clip of [1,1,2,3]) {
          const read = async stem => new Float32Array(await (await fetch('/temp/sep/' + stem + clip + '.raw')).arrayBuffer());
          const v = await read('v'), m = await read('m');
          if (v.length !== m.length || v.length < 44100) throw Error('Invalid fixture');
          const mix = v.map((x,i) => x + m[i]);
          const start = performance.now();
          const stems = await new Promise((resolve,reject) => {
            const timer = setTimeout(() => reject(Error('timeout')), 240000);
            worker.onerror = e => reject(Error(e.message));
            worker.onmessage = ({data}) => {
              if(data.type !== 'progress') clearTimeout(timer);
              if(data.type === 'error') reject(Error(data.message));
              if(data.type === 'stems') resolve(data.stems);
            };
            worker.postMessage({task:'vocals', blob:new Blob([mix]), variant:id, passes:1,
              audio:{channels:2,sampleRate:44100,dataOffset:0,duration:mix.length/88200}});
          });
          const seconds = (performance.now()-start)/1000;
          const pair = await Promise.all(stems.map(async s=>new Float32Array(await s.blob.arrayBuffer(),44)));
          let error=0, voice=0, music=0, residual=0;
          for(let i=0;i<v.length;i++){
            error += (v[i]-pair[0][i])**2;
            voice += v[i]**2;
            music += m[i]**2;
            residual=Math.max(residual,Math.abs(pair[0][i]+pair[1][i]-mix[i]));
          }
          if (!(residual < 1e-5 && error>0)) throw Error('Invalid stems');
          rows.push([seconds,10*Math.log10(voice/error),10*Math.log10(music/error)].map(x=>+x.toFixed(4)));
        }
      } finally { worker.terminate(); await cache.delete(url); }
      return rows;
    }, id).catch(error=>error.message.slice(0,450));
    console.log(id, JSON.stringify(results));
  }
} finally { await browser.close(); }
