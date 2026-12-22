// Run against an isolated Vite dev server. See docs/model-radar-2026-12.md for fixtures.
import { chromium } from 'playwright';
const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
try {
  const page = await browser.newPage();
  if (process.env.SEP_OUTPUT) await page.exposeFunction('saveStem', (file, data) =>
    Bun.write(process.env.SEP_OUTPUT + '/' + file, Buffer.from(data, 'base64')));
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text().slice(0,360)); });
  const base = process.env.SMOKE_URL || 'http://localhost:5174/';
  await page.route('**/benchmark-page', route => route.fulfill({contentType:'text/html',body:'<main></main>',headers:{
    'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'
  }}));
  await page.goto(new URL('benchmark-page',base).href);
  // Use local files for direct reads if the temporary profile cannot cache a large response.
  await page.route('**/src/music-model.ts*', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/url: UNBLEND \+ ["']melband_roformer_kim_fp16.onnx["']/, 'url: "/temp/sep/mel.onnx"')
      .replace(/url: MODEL_BASE \+ ["']htdemucs.onnx["']/, 'url: "/temp/sep/fp32.onnx"');
    await route.fulfill({response,body});
  });
  const webgpu = process.env.SEP_DEVICE === 'webgpu';
  // Simulate an unavailable custom kernel to exercise the original hybrid path.
  if (process.env.SEP_LEGACY) await page.context().route('**/src/scnet-gpu.ts*', route =>
    route.fulfill({contentType:'text/javascript',body:'export function scnetGpu(){throw Error("Benchmark fallback")}'}));
  if (webgpu) await page.context().route('**/src/music-worker.ts*', async route => {
    const response = await route.fetch();
    await route.fulfill({response,body: await response.text() + `
      const pipeline = GPUComputePassEncoder.prototype.setPipeline;
      const seen = new Set();
      GPUComputePassEncoder.prototype.setPipeline = function(p) {
        if (p.label?.startsWith('SCNet ') && !seen.has(p.label)) {
          seen.add(p.label);
          console.log(p.label);
        }
        return pipeline.call(this,p);
      };
      const submit = GPUQueue.prototype.submit;
      let reported = false;
      GPUQueue.prototype.submit = function(...args) {
        const result = submit.apply(this, args);
        if (!reported) console.log('GPU submission');
        reported = true;
        return result;
      };
    `});
  });
  const kernels = new Set();
  page.on('console', m => { if (m.text().startsWith('SCNet ')) kernels.add(m.text()); });
  let submitted = false;
  page.on('console', m => { if (m.text() === 'GPU submission') submitted = true; });
  for (const id of process.argv.slice(2)) {
    console.log('testing',id);
    submitted = false;
    kernels.clear();
    const results = await page.evaluate(async ({ id, quick, webgpu, full, passes, repeat }) => {
      const { MUSIC_MODEL_CACHE, MUSIC_MODEL_VARIANTS } = await import('/src/music-model.ts');
      const { url, bytes } = MUSIC_MODEL_VARIANTS[id];
      const cache = await caches.open(MUSIC_MODEL_CACHE);
      const file = id === 'fp16' ? 'perf/models/htdemucs_fp16weights.onnx' : 'sep/' + id + '.onnx';
      const weights = await fetch('/temp/' + file);
      if (Number(weights.headers.get('Content-Length')) !== bytes) throw Error('Missing local model ' + weights.status);
      if(id === 'mel' || id === 'fp32') await weights.body.cancel();
      else await cache.put(url, new Response(weights.body));
      const worker = new Worker('/src/music-worker.ts', { type: 'module' });
      const rows = [];
      try {
        for (const clip of quick ? [1,1] : [1,1,2,3]) {
          const read = async stem => new Float32Array(await (await fetch('/temp/sep/' + stem + clip + '.raw')).arrayBuffer());
          const extend = samples => {
            const result = new Float32Array(samples.length * repeat);
            for (let i=0;i<repeat;i++) result.set(samples,i*samples.length);
            return result;
          };
          const v = extend(await read('v')), m = extend(await read('m'));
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
            worker.postMessage({task:full ? 'stems' : 'vocals', webgpu, blob:new Blob([mix]), variant:id, passes,
              audio:{channels:2,sampleRate:44100,dataOffset:0,duration:mix.length/88200}});
          });
          const seconds = (performance.now()-start)/1000;
          if (full) {
            const names = MUSIC_MODEL_VARIANTS[id].stems;
            if (stems.length !== names.length || stems.some((s,i)=>s.name !== names[i])) throw Error('Unexpected stem order');
          }
          const audio = await Promise.all(stems.map(async s=>new Float32Array(await s.blob.arrayBuffer(),44)));
          if (audio.some(samples => samples.length !== mix.length || !samples.every(Number.isFinite))) throw Error('Invalid audio');
          const index = full ? MUSIC_MODEL_VARIANTS[id].stems.indexOf('Vocals') : 0;
          const pair = full ? [audio[index], mix.map((x,i) => x-audio[index][i])] : audio;
          if (window.saveStem && rows.length) for (const [i, stem] of stems.entries()) {
            if (!full && i !== index) continue;
            const reader = new FileReader();
            const data = await new Promise(resolve => {
              reader.onload = () => resolve(reader.result.split(',')[1]);
              reader.readAsDataURL(stem.blob);
            });
            await window.saveStem(id + (i === index ? '' : '-' + stem.name) + '-' + clip + '.wav', data);
          }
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
    }, { id, webgpu, passes: Number(process.env.SEP_PASSES || 1), repeat: Number(process.env.SEP_REPEAT || 1), full: !!process.env.SEP_STEMS, quick: !!process.env.SEP_QUICK }).catch(error=>error.message.slice(0,450));
    console.log(id, JSON.stringify(results));
    const verify = id === 'scnet' && webgpu && process.env.SEP_VERIFY_SCNET;
    const expected = process.env.SEP_LEGACY ? 0 : 4;
    if ((verify && kernels.size !== expected) || !Array.isArray(results) || (webgpu && !submitted)) {
      console.error('Unverified separation run:', id);
      process.exitCode = 1;
    }
  }
} finally { await browser.close(); }
